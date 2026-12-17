import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import type { Firestore } from 'firebase-admin/firestore';
import { createApp } from '../server/app';
import { BackupMetadataStore } from '../server/backup/backupMetadataStore';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store } from '../server/phase03Store';
import { ErpStore } from '../server/erpStore';
import { CscStore } from '../server/cscStore';
import { AnnapurnaStore } from '../server/annapurnaStore';
import { FinanceStore } from '../server/finance/financeStore';
import { ReportStore } from '../server/reports/reportStore';
import { Phase08Store } from '../server/phase08/phase08Store';
import { QaStore } from '../server/phase09/qaStore';
import { seedTestFixtures } from '../server/testFixtures';
import { addDaysIstDate, getTodayIstDate } from '../server/appointmentRoutes';
import {
  FirestorePersistenceError,
  invalidateAuthHydrationCache,
  resetFirebaseAdminInitStateForTests,
  setFirestoreTestAdapter,
} from '../server/firebaseAdminDb';
import {
  commitDomainToFirestore,
  hydrateAllStoresFromFirestore,
  resolveDomainsForApiPath,
} from '../server/firestoreRepo';
import { performFourLayerLogin } from './testAuthHelper';

interface MemoryFirestoreOptions {
  failSetCollections?: Set<string>;
  failBatchCollections?: Set<string>;
}

function createFullMemoryFirestoreDb(
  initialDocs?: Record<string, Record<string, Record<string, unknown>>>,
  options?: MemoryFirestoreOptions
) {
  const docsByCol: Record<string, Map<string, Record<string, unknown>>> = {};
  if (initialDocs) {
    for (const [col, entries] of Object.entries(initialDocs)) {
      const m = new Map<string, Record<string, unknown>>();
      for (const [id, data] of Object.entries(entries)) {
        m.set(id, structuredClone(data));
      }
      docsByCol[col] = m;
    }
  }

  const getColMap = (name: string) => {
    const existing = docsByCol[name];
    if (existing) return existing;
    const created = new Map<string, Record<string, unknown>>();
    docsByCol[name] = created;
    return created;
  };

  const makeQuery = (
    name: string,
    filters: Array<{ field: string; op: string; val: unknown }> = [],
    maxLimit?: number
  ) => {
    const exec = () => {
      const colMap = getColMap(name);
      let entries = Array.from(colMap.entries()).filter(([, data]) => {
        for (const f of filters) {
          const v = data[f.field];
          if (f.op === '==' && v !== f.val) return false;
          if (f.op === '<=' && !(typeof v === typeof f.val && Number(v) <= Number(f.val))) {
            return false;
          }
          if (f.op === '<' && !(typeof v === typeof f.val && Number(v) < Number(f.val))) {
            return false;
          }
        }
        return true;
      });
      if (typeof maxLimit === 'number' && maxLimit >= 0) {
        entries = entries.slice(0, maxLimit);
      }
      return {
        empty: entries.length === 0,
        size: entries.length,
        docs: entries.map(([id, data]) => ({ id, data: () => structuredClone(data) })),
        forEach: (cb: (d: { id: string; data: () => Record<string, unknown> }) => void) => {
          for (const [id, data] of entries) cb({ id, data: () => structuredClone(data) });
        },
      };
    };

    const queryObj: Record<string, unknown> = {
      where: (field: string, op: string, val: unknown) =>
        makeQuery(name, [...filters, { field, op, val }], maxLimit),
      orderBy: () => makeQuery(name, filters, maxLimit),
      limit: (n: number) => makeQuery(name, filters, n),
      get: async () => exec(),
    };
    return queryObj;
  };

  const db = {
    collection: (name: string) => {
      const colMap = getColMap(name);
      const baseQuery = makeQuery(name);
      return {
        ...baseQuery,
        doc: (id: string) => ({
          id,
          path: `${name}/${id}`,
          get: async () => {
            const val = colMap.get(id);
            return {
              exists: val !== undefined,
              id,
              data: () => (val ? structuredClone(val) : undefined),
            };
          },
          set: async (data: Record<string, unknown>, setOpts?: { merge?: boolean }) => {
            if (options?.failSetCollections?.has(name)) {
              throw new Error(`Simulated Firestore set failure on ${name}/${id}`);
            }
            const existing = setOpts?.merge ? colMap.get(id) : undefined;
            colMap.set(
              id,
              existing ? { ...existing, ...structuredClone(data) } : structuredClone(data)
            );
          },
          delete: async () => {
            colMap.delete(id);
          },
        }),
      };
    },
    batch: () => {
      const ops: Array<{ col: string; fn: () => void }> = [];
      return {
        set: (
          ref: { path?: string; id: string },
          data: Record<string, unknown>,
          setOpts?: { merge?: boolean }
        ) => {
          const col = (ref.path || '').split('/')[0];
          ops.push({
            col,
            fn: () => {
              if (!col) return;
              const colMap = getColMap(col);
              const existing = setOpts?.merge ? colMap.get(ref.id) : undefined;
              colMap.set(
                ref.id,
                existing ? { ...existing, ...structuredClone(data) } : structuredClone(data)
              );
            },
          });
        },
        delete: (ref: { path?: string; id: string }) => {
          const col = (ref.path || '').split('/')[0];
          ops.push({
            col,
            fn: () => {
              if (col) docsByCol[col]?.delete(ref.id);
            },
          });
        },
        commit: async () => {
          for (const op of ops) {
            if (options?.failBatchCollections?.has(op.col)) {
              throw new Error(`Simulated Firestore batch failure on ${op.col}`);
            }
          }
          for (const op of ops) op.fn();
        },
      };
    },
    runTransaction: async <T>(
      fn: (tx: {
        get: (ref: { path?: string; id: string }) => Promise<{
          exists: boolean;
          data: () => Record<string, unknown> | undefined;
        }>;
        set: (
          ref: { path?: string; id: string },
          data: Record<string, unknown>,
          setOpts?: { merge?: boolean }
        ) => void;
        delete: (ref: { path?: string; id: string }) => void;
      }) => Promise<T>
    ): Promise<T> => {
      const writes: Array<() => void> = [];
      const out = await fn({
        get: async (ref) => {
          const col = (ref.path || '').split('/')[0];
          const val = col ? docsByCol[col]?.get(ref.id) : undefined;
          return {
            exists: val !== undefined,
            data: () => (val ? structuredClone(val) : undefined),
          };
        },
        set: (ref, data, setOpts) => {
          writes.push(() => {
            const col = (ref.path || '').split('/')[0];
            if (!col) return;
            if (options?.failSetCollections?.has(col) || options?.failBatchCollections?.has(col)) {
              throw new Error(`Simulated tx failure on ${col}/${ref.id}`);
            }
            const colMap = getColMap(col);
            const existing = setOpts?.merge ? colMap.get(ref.id) : undefined;
            colMap.set(
              ref.id,
              existing ? { ...existing, ...structuredClone(data) } : structuredClone(data)
            );
          });
        },
        delete: (ref) => {
          writes.push(() => {
            const col = (ref.path || '').split('/')[0];
            if (!col) return;
            if (options?.failSetCollections?.has(col) || options?.failBatchCollections?.has(col)) {
              throw new Error(`Simulated tx failure on ${col}/${ref.id}`);
            }
            docsByCol[col]?.delete(ref.id);
          });
        },
      });
      for (const w of writes) w();
      return out;
    },
  } as unknown as Firestore;

  return { docsByCol, db };
}

async function httpJson(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  cookies: Record<string, string> = {}
) {
  const cookieHeader = Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      ...(cookies.mun_csrf ? { 'X-CSRF-Token': cookies.mun_csrf } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
}

test('SL-004 (AUD-P0-04a): BackupMetadataStore fails closed without Firestore and rolls back RAM on write errors', async () => {
  const originalEnv = { ...process.env };
  setFirestoreTestAdapter(null);
  resetFirebaseAdminInitStateForTests();

  try {
    // Preview environment without Firestore -> must fail closed (503) instead of silent RAM fallback
    delete process.env.NODE_TEST_CONTEXT;
    process.env.NODE_ENV = 'development';
    process.env.K_SERVICE = 'ais-dev-backup-fail-closed';
    delete process.env.FIRESTORE_EMULATOR_HOST;

    const previewStore = new BackupMetadataStore({
      persistencePath: null,
      useAdminFirestore: true,
    });
    const origBackupEnabled = previewStore.config.automaticBackupEnabled;

    await assert.rejects(
      () =>
        previewStore.saveConfig({
          ...previewStore.config,
          automaticBackupEnabled: !origBackupEnabled,
        }),
      (err: unknown) => err instanceof FirestorePersistenceError && err.statusCode === 503
    );
    assert.equal(
      previewStore.config.automaticBackupEnabled,
      origBackupEnabled,
      'RAM config must roll back when Firestore is unavailable'
    );

    await assert.rejects(
      () => previewStore.tryAcquireFirestoreLock('FIRESTORE_BACKUP', 'host-a', 60_000),
      (err: unknown) => err instanceof FirestorePersistenceError && err.statusCode === 503
    );
    assert.equal(previewStore.locks.size, 0, 'Must never insert RAM lock fallback when Firestore fails closed');

    await assert.rejects(
      () => previewStore.getRestorePreview('PREVIEW-1'),
      (err: unknown) => err instanceof FirestorePersistenceError && err.statusCode === 503
    );

    // Connected Firestore that rejects writes -> config and stale preview caches must stay consistent
    const failSetCols = new Set(['system_backup_config', 'system_backup_alerts']);
    const { db } = createFullMemoryFirestoreDb(undefined, { failSetCollections: failSetCols });
    setFirestoreTestAdapter(db);

    const storeWithDb = new BackupMetadataStore({
      persistencePath: null,
      useAdminFirestore: true,
    });
    storeWithDb.restorePreviews.set('STALE-1', {
      previewId: 'STALE-1',
      manifestId: 'MAN-STALE',
      backupType: 'FIRESTORE',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      warnings: [],
    } as any);

    // Missing preview doc in Firestore clears stale RAM cache and returns undefined
    const fetchedPreview = await storeWithDb.getRestorePreview('STALE-1');
    assert.equal(fetchedPreview, undefined);
    assert.equal(storeWithDb.restorePreviews.has('STALE-1'), false);

    // Failed config write rolls back RAM state
    const prevBucket = storeWithDb.config.backupBucket;
    await assert.rejects(
      () =>
        storeWithDb.saveConfig({
          ...storeWithDb.config,
          backupBucket: 'should-rollback-bucket',
        }),
      (err: unknown) => err instanceof FirestorePersistenceError && err.statusCode === 503
    );
    assert.equal(storeWithDb.config.backupBucket, prevBucket);
  } finally {
    setFirestoreTestAdapter(null);
    resetFirebaseAdminInitStateForTests();
    process.env = originalEnv;
  }
});

test('SL-004 (AUD-P0-04b & AUD-P2-06): App mutations fail closed / roll back Firestore + registration approval on persistence failure', async () => {
  const originalEnv = { ...process.env };
  invalidateAuthHydrationCache();
  const failBatchCollections = new Set<string>();
  const { db, docsByCol } = createFullMemoryFirestoreDb(undefined, { failBatchCollections });
  setFirestoreTestAdapter(db);

  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  seedTestFixtures({ phase03Store, erpStore });

  const app = createApp(securityStore, {
    enableRateLimit: false,
    phase03Store,
    erpStore,
  });
  const srv = http.createServer(app);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

  try {
    const adminLogin = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105');

    // Create a pending registration request in store so approve route can exercise rollback
    securityStore.registrationRequests.unshift({
      id: 901,
      requestId: 'REG-901',
      applicantName: 'Rollback Candidate',
      requestedRole: 'STAFF',
      mobile: '+919800112233',
      email: 'rollback.staff@muncomputer.org',
      address: 'Domkal',
      designation: 'Operator',
      departmentCode: 'DEPT-CSC',
      joiningDate: '2026-12-10',
      mobileVerified: true,
      useStandardDefaultPassword: true,
      passwordHash: '',
      status: 'PENDING',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as any);

    const prevUserCount = securityStore.users.length;
    const prevSeqNext = securityStore.sequenceService.exportState().nextSequence;

    // Force post-route Firestore batch commit to fail when writing auth_audit_logs / domain bundle
    failBatchCollections.add('auth_audit_logs');
    const approveFail = await httpJson(
      baseUrl,
      'POST',
      '/api/registration-requests/REG-901/approve',
      { notes: 'Should rollback on batch commit failure' },
      adminLogin.cookies
    );
    assert.equal(approveFail.status, 503, `Expected 503 rollback, got ${approveFail.status}: ${JSON.stringify(approveFail.body)}`);
    assert.equal(securityStore.users.length, prevUserCount, 'New user must be rolled back from RAM');
    assert.equal(securityStore.sequenceService.exportState().nextSequence, prevSeqNext, 'User sequence must roll back');
    const regReq = securityStore.registrationRequests.find((r) => r.requestId === 'REG-901');
    assert.equal(regReq?.status, 'PENDING', 'Registration request status must roll back to PENDING');

    // Confirm onFirestoreRollback cleaned up auth_users in Firestore (only admin user exists)
    const authUsersInDb = Array.from(docsByCol.auth_users?.keys() || []);
    const orphanStaff = authUsersInDb.find((uid) => uid !== 'MC2627110001' && uid !== 'MC2627110002' && docsByCol.auth_users?.get(uid)?.email === 'rollback.staff@muncomputer.org');
    assert.equal(orphanStaff, undefined, 'Rolled back registration approval must delete orphan auth_users doc in Firestore');

    // Now test fail-closed when Firestore adapter disappears completely under authoritative mode
    failBatchCollections.clear();
    setFirestoreTestAdapter(null);
    delete process.env.NODE_TEST_CONTEXT;
    process.env.NODE_ENV = 'development';
    process.env.K_SERVICE = 'ais-dev-mutation-fail-closed';
    process.env.ALLOW_EPHEMERAL_DEV_AUTH = 'false';
    const settingsFail = await httpJson(
      baseUrl,
      'PUT',
      '/api/master-settings/company-profile',
      { companyName: 'MUTATED WITHOUT DB' },
      adminLogin.cookies
    );
    assert.equal(settingsFail.status, 503);
    assert.notEqual(phase03Store.companyProfile.companyName, 'MUTATED WITHOUT DB');
  } finally {
    setFirestoreTestAdapter(null);
    invalidateAuthHydrationCache();
    process.env = originalEnv;
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('SL-004 (AUD-P1-01): Multi-instance public appointment OTP verify & single-use booking token via Firestore', async () => {
  const { db, docsByCol } = createFullMemoryFirestoreDb();
  setFirestoreTestAdapter(db);
  invalidateAuthHydrationCache();

  const secA = new SecurityStore();
  const p3A = new Phase03Store();
  const erpA = new ErpStore(secA, p3A);
  seedTestFixtures({ phase03Store: p3A, erpStore: erpA });

  const secB = new SecurityStore();
  const p3B = new Phase03Store();
  const erpB = new ErpStore(secB, p3B);
  seedTestFixtures({ phase03Store: p3B, erpStore: erpB });

  // Configure Fast2SMS on both instances
  for (const p3 of [p3A, p3B]) {
    p3.saveIntegrationCredential('SMS', 'multi-instance-f2s-key');
    const smsInt = p3.apiIntegrations.find((i) => i.channel === 'SMS');
    if (smsInt) {
      smsInt.smsRoute = 'dlt';
      smsInt.senderOrFrom = 'MUNCMP';
      smsInt.dltTemplateId = '1707170000000000001';
      smsInt.dltTemplates = { PORTAL_LOGIN_OTP: '1707170000000000001' };
      smsInt.isConfigured = true;
      smsInt.hasSecret = true;
    }
  }

  const appA = createApp(secA, { enableRateLimit: false, phase03Store: p3A, erpStore: erpA });
  const appB = createApp(secB, { enableRateLimit: false, phase03Store: p3B, erpStore: erpB });
  const srvA = http.createServer(appA);
  const srvB = http.createServer(appB);
  await new Promise<void>((r) => srvA.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => srvB.listen(0, '127.0.0.1', r));
  const baseUrlA = `http://127.0.0.1:${(srvA.address() as AddressInfo).port}`;
  const baseUrlB = `http://127.0.0.1:${(srvB.address() as AddressInfo).port}`;

  const originalFetch = globalThis.fetch;
  const capturedOtps: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('https://www.fast2sms.com/')) {
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : {};
      if (parsedBody.variables_values && /^\d{6}$/.test(String(parsedBody.variables_values))) {
        capturedOtps.push(String(parsedBody.variables_values));
      }
      return new Response(JSON.stringify({ return: true, request_id: 'f2s_multi_1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  try {
    // Cold hydrate by hitting a read endpoint first so mutations satisfy coldHydrationStatus === 'ready'
    const cfgA = await httpJson(baseUrlA, 'GET', '/api/public/appointments/config');
    assert.equal(cfgA.status, 200);
    const serviceId = cfgA.body.data.services[0].serviceId as string;

    const bookingSessionId = 'multi_inst_session_123';
    // Step 1: Send OTP on Instance A
    const sendRes = await httpJson(baseUrlA, 'POST', '/api/public/appointments/otp/send', {
      mobile: '9832998877',
      serviceId,
      bookingSessionId,
    });
    assert.equal(sendRes.status, 200);
    const challengeId = sendRes.body.data.challengeId as string;
    const otp = capturedOtps[0];
    assert.ok(challengeId && otp);
    assert.ok(docsByCol.appointment_otp_challenges?.has(challengeId), 'Challenge must be stored in Firestore');

    // Step 2: Verify OTP on Instance B (different serverless instance!) -> returns bookingToken + slotSessionToken
    const verifyRes = await httpJson(baseUrlB, 'POST', '/api/public/appointments/otp/verify', {
      challengeId,
      mobile: '9832998877',
      otp,
      bookingSessionId,
    });
    assert.equal(verifyRes.status, 200, `Multi-instance verify failed: ${JSON.stringify(verifyRes.body)}`);
    const bookingToken = verifyRes.body.data.bookingToken as string;
    const slotSessionToken = verifyRes.body.data.slotSessionToken as string;
    assert.ok(bookingToken);
    assert.ok(slotSessionToken && slotSessionToken.startsWith('aptslot_'));
    assert.equal(docsByCol.appointment_otp_challenges?.get(challengeId)?.consumed, true);

    // Find next bookable date on Instance A using the slotSessionToken minted on Instance B
    const today = getTodayIstDate();
    let targetDate = '';
    let slotTime = '';
    for (let i = 1; i <= 12; i += 1) {
      const d = addDaysIstDate(today, i);
      const slotsRes = await httpJson(
        baseUrlA,
        'GET',
        `/api/public/appointments/slots?date=${d}&slotSessionToken=${encodeURIComponent(slotSessionToken)}&mobile=9832998877`
      );
      if (slotsRes.status === 200 && slotsRes.body.data.isWorkingDay) {
        const avail = slotsRes.body.data.slots.filter((s: any) => s.status === 'AVAILABLE');
        if (avail.length > 0) {
          targetDate = d;
          slotTime = avail[0].slotStartTime;
          break;
        }
      }
    }
    assert.ok(targetDate && slotTime);

    // Step 3: Warm Instance A books appointment using token minted by Instance B
    const bookRes = await httpJson(baseUrlA, 'POST', '/api/public/appointments/book', {
      serviceId,
      appointmentDate: targetDate,
      slotStartTime: slotTime,
      customerName: 'Multi Instance Citizen',
      mobile: '9832998877',
      bookingSessionId,
      bookingToken,
    });
    assert.equal(bookRes.status, 201, `Multi-instance booking failed: ${JSON.stringify(bookRes.body)}`);

    // Step 4: Replay with same bookingToken on Instance B MUST fail (401) because consumed atomically
    const replayRes = await httpJson(baseUrlB, 'POST', '/api/public/appointments/book', {
      serviceId,
      appointmentDate: targetDate,
      slotStartTime: slotTime,
      customerName: 'Replay Attempt',
      mobile: '9832998877',
      bookingSessionId,
      bookingToken,
    });
    assert.equal(replayRes.status, 401);
  } finally {
    globalThis.fetch = originalFetch;
    setFirestoreTestAdapter(null);
    invalidateAuthHydrationCache();
    await new Promise<void>((r) => srvA.close(() => r()));
    await new Promise<void>((r) => srvB.close(() => r()));
  }
});

test('SL-004 (AUD-P1-02 & AUD-P1-03): /api/erp/services commits both erp+phase03 & holidays atomically roll back on Firestore failure', async () => {
  // Verify resolveDomainsForApiPath routing directly
  const svcDomains = resolveDomainsForApiPath('POST', '/api/erp/services');
  assert.ok(svcDomains.includes('erp'));
  assert.ok(svcDomains.includes('phase03'));

  const failBatchCollections = new Set<string>();
  const { db, docsByCol } = createFullMemoryFirestoreDb(undefined, { failBatchCollections });
  setFirestoreTestAdapter(db);
  invalidateAuthHydrationCache();

  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  seedTestFixtures({ phase03Store, erpStore });

  const app = createApp(securityStore, {
    enableRateLimit: false,
    phase03Store,
    erpStore,
  });
  const srv = http.createServer(app);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

  try {
    const adminLogin = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105');

    // Create an active appointment on targetDate so adding a holiday triggers conflict notification in the same batch
    const today = getTodayIstDate();
    let targetDate = '';
    for (let i = 2; i <= 15; i += 1) {
      const candidate = addDaysIstDate(today, i);
      const slotsRes = await httpJson(baseUrl, 'GET', `/api/appointments/slots?date=${candidate}`, undefined, adminLogin.cookies);
      if (slotsRes.status === 200 && slotsRes.body.data.isWorkingDay) {
        const avail = slotsRes.body.data.slots.find((s: any) => s.status === 'AVAILABLE');
        if (avail) {
          targetDate = candidate;
          const staffCreate = await httpJson(
            baseUrl,
            'POST',
            '/api/appointments',
            {
              serviceId: erpStore.services[0].serviceId,
              appointmentDate: candidate,
              slotStartTime: avail.slotStartTime,
              customerName: 'Holiday Conflict Citizen',
              mobile: '9832445566',
              bookingSource: 'COUNTER',
            },
            adminLogin.cookies
          );
          assert.equal(staffCreate.status, 201);
          break;
        }
      }
    }
    assert.ok(targetDate);

    // 1. Force batch failure on `notifications` during POST /api/appointments/holidays
    failBatchCollections.add('notifications');
    const prevHolidayCount = (erpStore.appointmentSettings.holidays || []).length;
    const prevNotifCount = erpStore.notifications.length;

    const holFail = await httpJson(
      baseUrl,
      'POST',
      '/api/appointments/holidays',
      {
        date: targetDate,
        name: 'Failed Batch Holiday',
        type: 'OFFICE_HOLIDAY',
      },
      adminLogin.cookies
    );
    assert.equal(holFail.status, 503);
    assert.equal((erpStore.appointmentSettings.holidays || []).length, prevHolidayCount, 'Holiday must roll back');
    assert.equal(erpStore.notifications.length, prevNotifCount, 'Conflict notification must roll back');

    // 2. Allow batch to succeed -> both settings/appointmentSettings and notifications/* persist together
    failBatchCollections.clear();
    const holOk = await httpJson(
      baseUrl,
      'POST',
      '/api/appointments/holidays',
      {
        date: targetDate,
        name: 'Atomic Holiday',
        type: 'OFFICE_HOLIDAY',
      },
      adminLogin.cookies
    );
    assert.equal(holOk.status, 201);
    assert.ok(docsByCol.settings?.get('appointmentSettings'));
    assert.equal(erpStore.appointmentSettings.holidays?.some((h) => h.name === 'Atomic Holiday'), true);
  } finally {
    setFirestoreTestAdapter(null);
    invalidateAuthHydrationCache();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('SL-004 (AUD-P1-08 & AUD-P2-05): Audit certificate probe is read-only & >500 items shard/reconstruct without truncation', async () => {
  const { db } = createFullMemoryFirestoreDb();
  setFirestoreTestAdapter(db);

  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const cscStore = new CscStore();
  const annapurnaStore = new AnnapurnaStore();
  const financeStore = new FinanceStore(securityStore, phase03Store, erpStore);
  const reportStore = new ReportStore();
  const phase08Store = new Phase08Store(securityStore, phase03Store, erpStore, financeStore, reportStore, {
    cscStore,
    annapurnaStore,
  });
  const qaStore = new QaStore();
  const bundle = {
    securityStore,
    phase03Store,
    erpStore,
    cscStore,
    annapurnaStore,
    financeStore,
    reportStore,
    phase08Store,
    qaStore,
  };

  try {
    // 1. AUD-P1-08: runSelfAuditVerification must not mutate backupLogs or nextBackupId
    const backupLogsBefore = phase03Store.backupLogs.length;
    const nextBackupIdBefore = phase03Store.nextBackupId;
    const cert = financeStore.runSelfAuditVerification('MC2627110001');
    assert.equal(phase03Store.backupLogs.length, backupLogsBefore);
    assert.equal(phase03Store.nextBackupId, nextBackupIdBefore);
    const chk09 = cert.checks.find((c) => c.checkId === 'CHK-09');
    assert.equal(chk09?.passed, true);

    // 2. AUD-P2-05: >500 items across settingsHistory, security.logs, and erp.activities survive full commit+hydrate intact
    const initialHistCount = phase03Store.settingsHistory.length;
    for (let i = 0; i < 620; i += 1) {
      phase03Store.settingsHistory.push({
        id: 10_000 + i,
        settingKey: `bulk.setting.${i}`,
        previousValue: 'old',
        newValue: 'new',
        changedBy: 'MC2627110001',
        changedAt: new Date(Date.now() - i * 1000).toISOString(),
      } as any);
    }
    const expectedHistCount = phase03Store.settingsHistory.length;
    assert.ok(expectedHistCount > 600);

    for (let i = 0; i < 550; i += 1) {
      securityStore.securityLogs.push({
        id: 20_000 + i,
        actorUserId: 'MC2627110001',
        eventType: 'LOGIN_SUCCESS',
        ipAddress: '127.0.0.1',
        details: `Bulk test entry ${i}`,
        createdAt: new Date(Date.now() - i * 1000).toISOString(),
      });
      erpStore.activities.push({
        id: 30_000 + i,
        actorUserId: 'MC2627110001',
        actorRole: 'ADMIN',
        action: `BULK_ACT_${i}`,
        ipAddress: '127.0.0.1',
        createdAt: new Date().toISOString(),
      });
    }
    const expectedLogCount = securityStore.securityLogs.length;
    const expectedActCount = erpStore.activities.length;

    await commitDomainToFirestore('phase03', bundle);
    await commitDomainToFirestore('security', bundle);
    await commitDomainToFirestore('erp', bundle);

    // Hydrate into completely fresh empty stores
    const freshSec = new SecurityStore();
    const freshP3 = new Phase03Store();
    freshP3.settingsHistory = [];
    const freshErp = new ErpStore(freshSec, freshP3);
    const freshCsc = new CscStore();
    const freshAnna = new AnnapurnaStore();
    const freshFin = new FinanceStore(freshSec, freshP3, freshErp);
    const freshRep = new ReportStore();
    const freshP8 = new Phase08Store(freshSec, freshP3, freshErp, freshFin, freshRep, {
      cscStore: freshCsc,
      annapurnaStore: freshAnna,
    });
    const freshBundle = {
      securityStore: freshSec,
      phase03Store: freshP3,
      erpStore: freshErp,
      cscStore: freshCsc,
      annapurnaStore: freshAnna,
      financeStore: freshFin,
      reportStore: freshRep,
      phase08Store: freshP8,
      qaStore: new QaStore(),
    };

    await hydrateAllStoresFromFirestore(freshBundle, { includeDeferredArchives: true });
    assert.equal(freshP3.settingsHistory.length, expectedHistCount, `Expected all ${expectedHistCount} sharded settingsHistory entries without truncation (initial=${initialHistCount})`);
    assert.equal(freshSec.securityLogs.length, expectedLogCount);
    assert.equal(freshErp.activities.length, expectedActCount);
  } finally {
    setFirestoreTestAdapter(null);
  }
});

test('SL-004 (AUD-P1-04): Scheduled report retry route hydrates lazy report_blobs before executing', async () => {
  const { db } = createFullMemoryFirestoreDb();
  setFirestoreTestAdapter(db);
  invalidateAuthHydrationCache();

  // Seed a blob into Firestore using one report store instance, then hydrate a fresh app on /retry
  const secSeed = new SecurityStore();
  const p3Seed = new Phase03Store();
  const erpSeed = new ErpStore(secSeed, p3Seed);
  const cscSeed = new CscStore();
  const annaSeed = new AnnapurnaStore();
  const finSeed = new FinanceStore(secSeed, p3Seed, erpSeed);
  const repSeed = new ReportStore();
  const p8Seed = new Phase08Store(secSeed, p3Seed, erpSeed, finSeed, repSeed, {
    cscStore: cscSeed,
    annapurnaStore: annaSeed,
  });
  const createdArchive = repSeed.saveToArchive({
    reportKey: 'DAILY_COLLECTION',
    reportTitle: 'Lazy Hydration Probe',
    category: 'FINANCIAL',
    financialYear: '2026-27',
    exportFormat: 'CSV',
    rowCount: 1,
    filtersSnapshot: {},
    fileBuffer: Buffer.from('col1,col2\n1,2\n', 'utf8'),
    passwordProtected: false,
    generatedBy: 'MC2627110001',
    generatedRole: 'ADMIN',
  });
  await commitDomainToFirestore('reports', {
    securityStore: secSeed,
    phase03Store: p3Seed,
    erpStore: erpSeed,
    cscStore: cscSeed,
    annapurnaStore: annaSeed,
    financeStore: finSeed,
    reportStore: repSeed,
    phase08Store: p8Seed,
    qaStore: new QaStore(),
  });

  // Fresh app instance where encryptedArchiveBlobs starts empty -> hitting retry triggers lazy hydration of report_blobs
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const reportStore = new ReportStore();
  assert.equal(
    Boolean(reportStore.exportSnapshot().encryptedArchiveBlobs[createdArchive.storageFileName]),
    false
  );

  const app = createApp(securityStore, {
    enableRateLimit: false,
    phase03Store,
    erpStore,
    reportStore,
  });
  const srv = http.createServer(app);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

  try {
    const adminLogin = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105');
    const retryRes = await httpJson(
      baseUrl,
      'POST',
      '/api/reports/schedule-runs/NONEXISTENT-RUN/retry',
      {},
      adminLogin.cookies
    );
    // Route runs cleanly (404 run not found) after lazy-hydrating report_blobs into reportStore!
    assert.equal(retryRes.status, 404);
    assert.equal(
      Boolean(reportStore.exportSnapshot().encryptedArchiveBlobs[createdArchive.storageFileName]),
      true,
      'Expected /api/reports/schedule-runs/:runCode/retry to hydrate lazy report_blobs'
    );
  } finally {
    setFirestoreTestAdapter(null);
    invalidateAuthHydrationCache();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});
