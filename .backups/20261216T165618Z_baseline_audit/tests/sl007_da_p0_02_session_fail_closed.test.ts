import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Firestore } from 'firebase-admin/firestore';

import { createApp } from '../server/app.js';
import { SecurityStore } from '../server/securityStore.js';
import { Phase03Store } from '../server/phase03Store.js';
import { ErpStore } from '../server/erpStore.js';
import { FinanceStore } from '../server/finance/financeStore.js';
import { ReportStore } from '../server/reports/reportStore.js';
import { Phase08Store } from '../server/phase08/phase08Store.js';
import { hashPassword } from '../server/crypto.js';
import {
  setFirestoreTestAdapter,
  syncSessionRecordToFirebase,
  syncUserRecordToFirebase,
  verifyActiveSessionInFirebase,
} from '../server/firebaseAdminDb.js';
import { performFourLayerLogin } from './testAuthHelper.js';

const FAKE_PEM = [
  '-----BEGIN PRIVATE KEY-----',
  'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCtestFakeKeyBody',
  '-----END PRIVATE KEY-----',
].join('\n');
const FAKE_BEARER = 'Bearer fake_super_secret_token_987654';
const FAKE_API_KEY = 'AIzaSyFakeSecretKeyForRedactionTest999';
const FAKE_SVC_JSON = '{"type":"service_account","private_key":"-----BEGIN PRIVATE KEY-----\\nABC\\n-----END PRIVATE KEY-----"}';

class OutageMockFirestore {
  private readonly cols = new Map<string, Map<string, Record<string, unknown>>>();
  public failCols = new Set<string>();
  public secretFailureMessage: string | null = null;

  private getCol(name: string): Map<string, Record<string, unknown>> {
    let m = this.cols.get(name);
    if (!m) {
      m = new Map();
      this.cols.set(name, m);
    }
    return m;
  }

  public docRef(colName: string, docId: string) {
    return {
      id: docId,
      path: `${colName}/${docId}`,
      get: async () => {
        if (this.failCols.has(colName)) {
          throw new Error(
            this.secretFailureMessage ||
              `Transient outage on ${colName}/${docId} (${FAKE_BEARER} apiKey=${FAKE_API_KEY} FIREBASE_PRIVATE_KEY="${FAKE_PEM}" serviceAccountJson=${FAKE_SVC_JSON})`
          );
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
          if (this.failCols.has(colName)) {
            throw new Error(this.secretFailureMessage || `Outage on ${colName}`);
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
        if (this.failCols.has(colName)) {
          throw new Error(this.secretFailureMessage || `Outage on ${colName}`);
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

  public async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const staged: Array<() => void> = [];
    const tx = {
      get: async (ref: ReturnType<OutageMockFirestore['docRef']>) => ref.get(),
      set: (ref: ReturnType<OutageMockFirestore['docRef']>, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
        staged.push(() => {
          const [col, id] = ref.path.split('/');
          const map = this.getCol(col);
          const prev = opts?.merge ? map.get(id) ?? {} : {};
          map.set(id, structuredClone({ ...prev, ...data }));
        });
      },
      delete: (ref: ReturnType<OutageMockFirestore['docRef']>) => {
        staged.push(() => {
          const [col, id] = ref.path.split('/');
          this.getCol(col).delete(id);
        });
      },
    };
    const res = await fn(tx);
    for (const op of staged) op();
    return res;
  }

  public batch() {
    const ops: Array<() => void> = [];
    return {
      set: (ref: ReturnType<OutageMockFirestore['docRef']>, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
        ops.push(() => {
          const [col, id] = ref.path.split('/');
          const map = this.getCol(col);
          const prev = opts?.merge ? map.get(id) ?? {} : {};
          map.set(id, structuredClone({ ...prev, ...data }));
        });
      },
      delete: (ref: ReturnType<OutageMockFirestore['docRef']>) => {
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
}

async function reqApi(
  baseUrl: string,
  method: string,
  reqPath: string,
  body?: unknown,
  cookies?: Record<string, string>
) {
  const headers: Record<string, string> = {};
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
  return { status: res.status, text };
}

test('DA-P0-02: Session verification, requireAuth, session-status, and refresh fail closed (503) on Firestore outage with zero private key/secret leakage in logs', async () => {
  const mockDb = new OutageMockFirestore();
  setFirestoreTestAdapter(mockDb as unknown as Firestore);

  const origWarn = console.warn;
  const origError = console.error;
  const capturedLogs: string[] = [];
  console.warn = (...args: unknown[]) => {
    capturedLogs.push(args.map((a) => (a instanceof Error ? `${a.message}\n${a.stack || ''}` : String(a))).join(' '));
  };
  console.error = (...args: unknown[]) => {
    capturedLogs.push(args.map((a) => (a instanceof Error ? `${a.message}\n${a.stack || ''}` : String(a))).join(' '));
  };

  let server: http.Server | null = null;
  try {
    const securityStore = new SecurityStore();
    const adm = securityStore.findUserByUserId('MC2627110001')!;
    adm.passwordHash = hashPassword('FailClosed#2026');
    adm.passwordAlgo = 'bcrypt-12';
    adm.mustChangePassword = false;
    adm.passwordMigrationRequired = false;
    adm.isFirstLogin = false;
    adm.passwordChanged = true;
    await syncUserRecordToFirebase(adm);

    const phase03Store = new Phase03Store();
    const erpStore = new ErpStore(securityStore, phase03Store);
    const financeStore = new FinanceStore(securityStore, phase03Store, erpStore);
    const reportStore = new ReportStore();
    const phase08Store = new Phase08Store(securityStore, phase03Store, erpStore, financeStore, reportStore);

    const app = createApp(securityStore, {
      phase03Store,
      erpStore,
      financeStore,
      reportStore,
      phase08Store,
      enableRateLimit: false,
    });
    server = http.createServer(app);
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const login = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', 'FailClosed#2026');
    const activeSess = Array.from(securityStore.sessions.values()).find(
      (s) => s.userId === 'MC2627110001' && s.status === 'ACTIVE'
    );
    assert.ok(activeSess, 'Active session expected after 4-layer login');

    await syncSessionRecordToFirebase(activeSess);

    // Direct unit outage checks on registeredDevices, auth_sessions, auth_users
    for (const col of ['registeredDevices', 'auth_sessions', 'auth_users'] as const) {
      mockDb.failCols.clear();
      mockDb.failCols.add(col);
      await assert.rejects(
        () => verifyActiveSessionInFirebase(activeSess.tokenHash, activeSess.userId, activeSess.deviceId),
        /Transient outage/
      );
    }

    // Endpoint fail-closed checks on registeredDevices outage
    mockDb.failCols.clear();
    mockDb.failCols.add('registeredDevices');

    const statusRes = await reqApi(baseUrl, 'GET', '/api/auth/session-status', undefined, login.cookies);
    assert.equal(statusRes.status, 503);

    const refreshRes = await reqApi(baseUrl, 'POST', '/api/auth/refresh', {}, login.cookies);
    assert.equal(refreshRes.status, 503);

    const protectedRes = await reqApi(baseUrl, 'GET', '/api/users', undefined, login.cookies);
    assert.equal(protectedRes.status, 503);

    // Verify captured logs & HTTP responses contain zero leaked private keys, bearer tokens, or API keys
    const combinedLogs = capturedLogs.join('\n');
    for (const secretFragment of [
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCtestFakeKeyBody',
      'fake_super_secret_token_987654',
      FAKE_API_KEY,
    ]) {
      assert.equal(combinedLogs.includes(secretFragment), false, `Captured logs leaked secret fragment: ${secretFragment}`);
      assert.equal(statusRes.text.includes(secretFragment), false);
      assert.equal(refreshRes.text.includes(secretFragment), false);
      assert.equal(protectedRes.text.includes(secretFragment), false);
    }
    assert.equal(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i.test(combinedLogs), false, 'PEM header leaked in logs');
  } finally {
    console.warn = origWarn;
    console.error = origError;
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    setFirestoreTestAdapter(null);
  }
});
