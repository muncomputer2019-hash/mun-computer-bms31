import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Firestore } from 'firebase-admin/firestore';

import { createApp } from '../server/app.js';
import { SecurityStore } from '../server/securityStore.js';
import { Phase03Store } from '../server/phase03Store.js';
import { ErpStore } from '../server/erpStore.js';
import { CscStore } from '../server/cscStore.js';
import { AnnapurnaStore } from '../server/annapurnaStore.js';
import { FinanceStore } from '../server/finance/financeStore.js';
import { ReportStore } from '../server/reports/reportStore.js';
import { Phase08Store } from '../server/phase08/phase08Store.js';
import { QaStore } from '../server/phase09/qaStore.js';
import { hashPassword } from '../server/crypto.js';
import {
  setFirestoreTestAdapter,
  hydratePhase03IntegrationsFromFirebase,
  verifyActiveSessionInFirebase,
  purgeDemoDataFromFirebaseAdmin,
  syncSessionRecordToFirebase,
  syncUserRecordToFirebase,
} from '../server/firebaseAdminDb.js';
import { hydrateAllStoresFromFirestore, type StoreBundle } from '../server/firestoreRepo.js';
import { performFourLayerLogin } from './testAuthHelper.js';

class AuditMockFirestore {
  private readonly cols = new Map<string, Map<string, Record<string, unknown>>>();
  public failReadCols = new Set<string>();

  private getCol(name: string): Map<string, Record<string, unknown>> {
    let m = this.cols.get(name);
    if (!m) {
      m = new Map();
      this.cols.set(name, m);
    }
    return m;
  }

  public setDocRaw(col: string, id: string, data: Record<string, unknown>): void {
    this.getCol(col).set(id, structuredClone(data));
  }

  public docRef(colName: string, docId: string) {
    return {
      id: docId,
      path: `${colName}/${docId}`,
      get: async () => {
        if (this.failReadCols.has(colName)) {
          throw new Error(`Simulated transient Firestore outage on ${colName}/${docId}`);
        }
        const d = this.getCol(colName).get(docId);
        return {
          exists: Boolean(d),
          id: docId,
          data: () => (d ? structuredClone(d) : undefined),
        };
      },
      set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
        const map = this.getCol(colName);
        const prev = opts?.merge ? map.get(docId) ?? {} : {};
        map.set(docId, structuredClone({ ...prev, ...data }));
      },
      delete: async () => {
        this.getCol(colName).delete(docId);
      },
    };
  }

  public collection(colName: string) {
    return {
      doc: (docId: string) => this.docRef(colName, docId),
      limit: (n: number) => ({
        get: async () => {
          if (this.failReadCols.has(colName)) {
            throw new Error(`Simulated transient Firestore outage on ${colName}`);
          }
          const entries = Array.from(this.getCol(colName).entries()).slice(0, n);
          return {
            empty: entries.length === 0,
            forEach: (cb: (d: { id: string; data: () => Record<string, unknown> }) => void) => {
              for (const [id, data] of entries) {
                cb({ id, data: () => structuredClone(data) });
              }
            },
          };
        },
      }),
      get: async () => {
        if (this.failReadCols.has(colName)) {
          throw new Error(`Simulated transient Firestore outage on ${colName}`);
        }
        const entries = Array.from(this.getCol(colName).entries());
        return {
          empty: entries.length === 0,
          forEach: (cb: (d: { id: string; data: () => Record<string, unknown> }) => void) => {
            for (const [id, data] of entries) {
              cb({ id, data: () => structuredClone(data) });
            }
          },
        };
      },
    };
  }

  public batch() {
    const ops: Array<() => void> = [];
    return {
      set: (ref: ReturnType<AuditMockFirestore['docRef']>, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
        ops.push(() => {
          const [col, id] = ref.path.split('/');
          const map = this.getCol(col);
          const prev = opts?.merge ? map.get(id) ?? {} : {};
          map.set(id, structuredClone({ ...prev, ...data }));
        });
      },
      delete: (ref: ReturnType<AuditMockFirestore['docRef']>) => {
        ops.push(() => {
          const [col, id] = ref.path.split('/');
          this.getCol(col).delete(id);
        });
      },
      commit: async () => {
        for (const op of ops) op();
      },
    };
  }

  public async listCollections() {
    return Array.from(this.cols.keys()).map((id) => ({ id }));
  }
}

async function reqApi(
  baseUrl: string,
  method: string,
  reqPath: string,
  body?: unknown,
  cookies?: Record<string, string>,
  extraHeaders?: Record<string, string>
) {
  const headers: Record<string, string> = { ...(extraHeaders || {}) };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (cookies && Object.keys(cookies).length > 0) {
    headers.Cookie = Object.entries(cookies)
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('; ');
    if (cookies.mun_csrf) headers['X-CSRF-Token'] = cookies.mun_csrf;
  }
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

test('AUD-006: Purge guards reject full mode, missing confirmation phrase, expired step-up reauth, and non-demo calls', async () => {
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const financeStore = new FinanceStore();

  assert.throws(() => erpStore.purgeDemoRecords(false), /blocked/i);
  assert.throws(() => financeStore.purgeDemoData(false), /blocked/i);
  await assert.rejects(() => purgeDemoDataFromFirebaseAdmin({ demoOnly: false }), /DESTRUCTIVE_PURGE_BLOCKED|Prohibited/i);

  const app = createApp(securityStore, { erpStore, financeStore, enableRateLimit: false });
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const login = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105');

    // Missing mode / full mode / wrong confirmation -> 422
    const rEmpty = await reqApi(baseUrl, 'POST', '/api/v1/security/purge-demo-data', {}, login.cookies);
    assert.equal(rEmpty.status, 422);

    const rFull = await reqApi(
      baseUrl,
      'POST',
      '/api/v1/security/purge-demo-data',
      { mode: 'full', confirmationText: 'CLEAR DEMO DATA' },
      login.cookies
    );
    assert.equal(rFull.status, 422);

    const rBadPhrase = await reqApi(
      baseUrl,
      'POST',
      '/api/v1/security/purge-demo-data',
      { mode: 'demo_only', confirmationText: 'YES' },
      login.cookies
    );
    assert.equal(rBadPhrase.status, 422);

    // Expire step-up reauth -> 403 STEP_UP_REAUTH_REQUIRED
    for (const s of securityStore.sessions.values()) {
      if (s.userId === 'MC2627110001' && s.status === 'ACTIVE') {
        s.reauthenticatedUntil = Date.now() - 10_000;
      }
    }
    const rExpired = await reqApi(
      baseUrl,
      'POST',
      '/api/v1/security/purge-demo-data',
      { mode: 'demo_only', confirmationText: 'CLEAR DEMO DATA' },
      login.cookies
    );
    assert.equal(rExpired.status, 403);
    assert.equal(rExpired.json?.errors?.code?.[0], 'STEP_UP_REAUTH_REQUIRED');

    // AUD-010: Restore execute also requires fresh step-up reauth
    const rRestoreExpired = await reqApi(
      baseUrl,
      'POST',
      '/api/v1/security/restore/execute',
      { backupCode: 'BKP-TEST', previewId: 'PREV-TEST', scope: 'FULL', confirmationText: 'CONFIRM RESTORE' },
      login.cookies
    );
    assert.equal(rRestoreExpired.status, 403);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('AUD-003: verifyActiveSessionInFirebase fails closed on missing docs, mismatched deviceId, and transient device read failures', async () => {
  const mockDb = new AuditMockFirestore();
  setFirestoreTestAdapter(mockDb as unknown as Firestore);
  try {
    const sec = new SecurityStore();
    const adm = sec.findUserByUserId('MC2627110001')!;
    adm.passwordHash = hashPassword('VerifyPass#2026');
    await syncUserRecordToFirebase(adm);

    // Missing session doc fails closed (valid: false)
    const missingSess = await verifyActiveSessionInFirebase('hash-missing', 'MC2627110001', 'DEV-1');
    assert.equal(missingSess.checked, true);
    assert.equal(missingSess.valid, false);

    // Sync valid session
    await syncSessionRecordToFirebase({
      id: 'S-1',
      tokenHash: 'hash-valid-1',
      userId: 'MC2627110001',
      role: 'ADMIN',
      ipAddress: '127.0.0.1',
      deviceInfo: 'Test',
      deviceId: 'DEV-A',
      lastActiveAt: new Date().toISOString(),
      rememberMe: false,
      maxAllowedExpiresAt: Date.now() + 60_000,
      status: 'ACTIVE',
      createdAt: new Date().toISOString(),
      expiresAt: Date.now() + 60_000,
    });

    const okRes = await verifyActiveSessionInFirebase('hash-valid-1', 'MC2627110001', 'DEV-A');
    assert.equal(okRes.checked, true);
    assert.equal(okRes.valid, true);

    // Mismatched deviceId fails closed
    const badDevRes = await verifyActiveSessionInFirebase('hash-valid-1', 'MC2627110001', 'DEV-EVIL');
    assert.equal(badDevRes.checked, true);
    assert.equal(badDevRes.valid, false);

    // Simulated Firestore outage on registeredDevices must throw rather than failing open
    mockDb.failReadCols.add('registeredDevices');
    await assert.rejects(
      () => verifyActiveSessionInFirebase('hash-valid-1', 'MC2627110001', 'DEV-A'),
      /Simulated transient Firestore outage/
    );
  } finally {
    setFirestoreTestAdapter(null);
  }
});

test('AUD-001 & SecurityLogs & AUD-013: Cold hydration loads Phase03 integrations + securityLogs/auth_audit_logs and CRON endpoint enforces CRON_SECRET', async () => {
  const mockDb = new AuditMockFirestore();
  setFirestoreTestAdapter(mockDb as unknown as Firestore);
  const prevCronSecret = process.env.CRON_SECRET;

  try {
    const seedP03 = new Phase03Store();
    seedP03.saveIntegrationCredential('SMS', 'F2S-TEST-KEY-999');
    const smsItem = seedP03.apiIntegrations.find((i) => i.channel === 'SMS')!;
    smsItem.senderOrFrom = 'MUNCSC';
    smsItem.dltTemplateId = '170799999999';
    smsItem.isConfigured = true;
    smsItem.hasSecret = true;
    mockDb.setDocRaw('masterSettings', 'integrationsConfig', seedP03.exportIntegrationsSnapshot());
    mockDb.setDocRaw('masterSettings', 'maintenanceSettings', {
      maintenanceMode: false,
      maintenanceMessage: 'Custom hydrated maintenance notice',
    });
    mockDb.setDocRaw('securityLogs', 'AUD-HYDRATED-01', {
      id: 'AUD-HYDRATED-01',
      actorUserId: 'MC2627110001',
      eventType: 'LOGIN_SUCCESS',
      result: 'SUCCESS',
      ipAddress: '127.0.0.1',
      deviceInfo: 'Browser',
      summary: 'Hydrated audit record',
      createdAt: '2026-12-01T10:00:00.000Z',
    });
    mockDb.setDocRaw('auth_audit_logs', 'REG-HYDRATED-02', {
      id: 'REG-HYDRATED-02',
      actorUserId: 'MC2627110001',
      eventType: 'SENSITIVE_ACTION',
      result: 'SUCCESS',
      ipAddress: '127.0.0.1',
      deviceInfo: 'Browser',
      summary: 'Hydrated auth audit log',
      createdAt: '2026-12-02T10:00:00.000Z',
    });

    const p03 = new Phase03Store();
    const hydratedInt = await hydratePhase03IntegrationsFromFirebase(p03);
    assert.equal(hydratedInt, true);
    const hydratedSms = p03.apiIntegrations.find((i) => i.channel === 'SMS');
    assert.equal(hydratedSms?.senderOrFrom, 'MUNCSC');
    assert.equal(hydratedSms?.isConfigured, true);
    assert.equal(p03.getIntegrationCredential('SMS'), 'F2S-TEST-KEY-999');
    assert.equal(p03.maintenanceSettings.maintenanceMessage, 'Custom hydrated maintenance notice');

    const bundleSec = new SecurityStore();
    const bundleP03 = new Phase03Store();
    const bundleErp = new ErpStore(bundleSec, bundleP03);
    const bundleFin = new FinanceStore();
    const bundleRep = new ReportStore();
    const bundle: StoreBundle = {
      securityStore: bundleSec,
      phase03Store: bundleP03,
      erpStore: bundleErp,
      cscStore: new CscStore(),
      annapurnaStore: new AnnapurnaStore(),
      financeStore: bundleFin,
      reportStore: bundleRep,
      phase08Store: new Phase08Store(
        bundleSec,
        bundleP03,
        bundleErp,
        bundleFin,
        bundleRep
      ),
      qaStore: new QaStore(),
    };
    await hydrateAllStoresFromFirestore(bundle);
    assert.ok(bundle.securityStore.securityLogs.some((l) => l.id === 'AUD-HYDRATED-01'));
    assert.ok(bundle.securityStore.securityLogs.some((l) => l.id === 'REG-HYDRATED-02'));

    // AUD-013 cron endpoint auth
    process.env.CRON_SECRET = 'SuperSecretCronToken#2026';
    const sec = new SecurityStore();
    const app = createApp(sec, { enableRateLimit: false });
    const srv = http.createServer(app);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    try {
      const unauth = await reqApi(url, 'POST', '/api/system/cron/run-schedulers', {});
      assert.equal(unauth.status, 401);

      const wrongSecret = await reqApi(url, 'POST', '/api/system/cron/run-schedulers', {}, undefined, {
        'x-cron-secret': 'wrong-token',
      });
      assert.equal(wrongSecret.status, 403);

      const validSecret = await reqApi(url, 'POST', '/api/system/cron/run-schedulers', {}, undefined, {
        Authorization: 'Bearer SuperSecretCronToken#2026',
      });
      assert.equal(validSecret.status, 200);
      assert.equal(validSecret.json.data.ok, true);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  } finally {
    if (prevCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevCronSecret;
    setFirestoreTestAdapter(null);
  }
});
