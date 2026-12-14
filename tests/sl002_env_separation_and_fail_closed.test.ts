import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import type { Firestore } from 'firebase-admin/firestore';
import {
  getServerSecret,
  hasConfiguredServerSecret,
  isUsingDevServerSecretFallback,
} from '../server/captchaCrypto';
import { hashPassword, validateEncryptionConfiguration } from '../server/crypto';
import { createApp } from '../server/app';
import {
  checkFirebaseConnectionHealth,
  FirestorePersistenceError,
  hydrateAuthStateFromFirebase,
  invalidateAuthHydrationCache,
  isFirebaseAdminActive,
  PRODUCTION_FIREBASE_PROJECT_ID,
  resetFirebaseAdminInitStateForTests,
  setFirestoreTestAdapter,
  syncUserRecordToFirebase,
} from '../server/firebaseAdminDb';
import {
  claimIdempotencyKey,
  commitDomainToFirestore,
  deleteDocInFirestore,
  upsertEntityWithRevision,
} from '../server/firestoreRepo';
import {
  getRuntimeEnvironment,
  isEphemeralDevAuthAllowed,
} from '../server/runtimeEnv';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store } from '../server/phase03Store';
import { Phase08Store } from '../server/phase08/phase08Store';
import { ErpStore } from '../server/erpStore';
import { CscStore } from '../server/cscStore';
import { AnnapurnaStore } from '../server/annapurnaStore';
import { FinanceStore } from '../server/finance/financeStore';
import { ReportStore } from '../server/reports/reportStore';
import { QaStore } from '../server/phase09/qaStore';
import type { ServerUser } from '../server/types';
import { performFourLayerLogin } from './testAuthHelper';

function createMemoryFirestoreDb(initialDocs?: Record<string, Record<string, Record<string, unknown>>>) {
  const docsByCol: Record<string, Map<string, Record<string, unknown>>> = {};
  if (initialDocs) {
    for (const [col, entries] of Object.entries(initialDocs)) {
      const m = new Map<string, Record<string, unknown>>();
      for (const [id, data] of Object.entries(entries)) {
        m.set(id, { ...data });
      }
      docsByCol[col] = m;
    }
  }
  const makeSnapshot = (colMap: Map<string, Record<string, unknown>>) => {
    const entries = Array.from(colMap.entries());
    return {
      empty: entries.length === 0,
      size: entries.length,
      docs: entries.map(([id, data]) => ({ id, data: () => ({ ...data }) })),
      forEach: (cb: (d: { id: string; data: () => Record<string, unknown> }) => void) => {
        for (const [id, data] of entries) cb({ id, data: () => ({ ...data }) });
      },
    };
  };
  return {
    docsByCol,
    db: {
      collection: (name: string) => {
        const colMap = docsByCol[name] ?? new Map<string, Record<string, unknown>>();
        docsByCol[name] = colMap;
        return {
          doc: (id: string) => ({
            id,
            path: `${name}/${id}`,
            get: async () => {
              const val = colMap.get(id);
              return { exists: val !== undefined, id, data: () => (val ? { ...val } : undefined) };
            },
            set: async (data: Record<string, unknown>) => {
              colMap.set(id, { ...data });
            },
            delete: async () => {
              colMap.delete(id);
            },
          }),
          limit: () => ({ get: async () => makeSnapshot(colMap) }),
          orderBy: () => ({
            limit: () => ({ get: async () => makeSnapshot(colMap) }),
            get: async () => makeSnapshot(colMap),
          }),
          get: async () => makeSnapshot(colMap),
        };
      },
      batch: () => {
        const ops: Array<() => void> = [];
        return {
          set: (ref: { path?: string; id: string }, data: Record<string, unknown>) => {
            ops.push(() => {
              const col = (ref.path || '').split('/')[0];
              if (col) {
                const colMap = docsByCol[col] ?? new Map<string, Record<string, unknown>>();
                docsByCol[col] = colMap;
                colMap.set(ref.id, { ...data });
              }
            });
          },
          delete: (ref: { path?: string; id: string }) => {
            ops.push(() => {
              const col = (ref.path || '').split('/')[0];
              if (col) docsByCol[col]?.delete(ref.id);
            });
          },
          commit: async () => {
            for (const op of ops) op();
          },
        };
      },
      runTransaction: async <T>(
        fn: (tx: {
          get: (ref: { path?: string; id: string }) => Promise<{ exists: boolean; data: () => Record<string, unknown> | undefined }>;
          set: (ref: { path?: string; id: string }, data: Record<string, unknown>) => void;
        }) => Promise<T>
      ): Promise<T> => {
        const writes: Array<() => void> = [];
        const out = await fn({
          get: async (ref) => {
            const col = (ref.path || '').split('/')[0];
            const val = col ? docsByCol[col]?.get(ref.id) : undefined;
            return { exists: val !== undefined, data: () => (val ? { ...val } : undefined) };
          },
          set: (ref, data) => {
            writes.push(() => {
              const col = (ref.path || '').split('/')[0];
              if (col) {
                const colMap = docsByCol[col] ?? new Map<string, Record<string, unknown>>();
                docsByCol[col] = colMap;
                colMap.set(ref.id, { ...data });
              }
            });
          },
        });
        for (const w of writes) w();
        return out;
      },
    } as unknown as Firestore,
  };
}

function clearEnvRuntimeMarkers(): void {
  delete process.env.APP_ENV;
  delete process.env.VITE_APP_ENV;
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL;
  delete process.env.K_SERVICE;
  delete process.env.AI_STUDIO_PREVIEW;
  delete process.env.APP_URL;
  delete process.env.FRONTEND_URL;
  delete process.env.ALLOW_EPHEMERAL_DEV_AUTH;
  delete process.env.NODE_TEST_CONTEXT;
  delete process.env.FIRESTORE_EMULATOR_HOST;
}

test('SL-002 (1): Strict environment separation & ALLOW_EPHEMERAL_DEV_AUTH confinement across Production, Staging, Preview, Local Dev, and Test', () => {
  const originalEnv = { ...process.env };
  try {
    // 1. Default node:test runtime
    assert.equal(getRuntimeEnvironment(), 'test');
    assert.equal(isEphemeralDevAuthAllowed(), true);
    process.env.ALLOW_EPHEMERAL_DEV_AUTH = 'false';
    assert.equal(isEphemeralDevAuthAllowed(), false, 'test runner can explicitly disable ephemeral auth via ALLOW_EPHEMERAL_DEV_AUTH=false');
    process.env.ALLOW_EPHEMERAL_DEV_AUTH = 'true';
    assert.equal(isEphemeralDevAuthAllowed(), true);

    // 2. AI Studio Preview (even when NODE_ENV=development and ALLOW_EPHEMERAL_DEV_AUTH=true)
    clearEnvRuntimeMarkers();
    process.env.NODE_ENV = 'development';
    process.env.K_SERVICE = 'ais-dev-preview-service';
    process.env.APP_URL = 'https://ais-dev-demo-123.asia-east1.run.app';
    process.env.ALLOW_EPHEMERAL_DEV_AUTH = 'true';
    assert.equal(getRuntimeEnvironment(), 'preview');
    assert.equal(isEphemeralDevAuthAllowed(), false);

    // 3. Explicit preview flags
    clearEnvRuntimeMarkers();
    process.env.NODE_ENV = 'development';
    process.env.APP_ENV = 'preview';
    process.env.ALLOW_EPHEMERAL_DEV_AUTH = 'true';
    assert.equal(getRuntimeEnvironment(), 'preview');
    assert.equal(isEphemeralDevAuthAllowed(), false);

    // 4. Staging environment
    clearEnvRuntimeMarkers();
    process.env.NODE_ENV = 'production';
    process.env.APP_ENV = 'staging';
    process.env.ALLOW_EPHEMERAL_DEV_AUTH = 'true';
    assert.equal(getRuntimeEnvironment(), 'staging');
    assert.equal(isEphemeralDevAuthAllowed(), false);

    // 5. Explicit Production environment
    clearEnvRuntimeMarkers();
    process.env.NODE_ENV = 'production';
    process.env.VERCEL = '1';
    process.env.VERCEL_ENV = 'production';
    process.env.ALLOW_EPHEMERAL_DEV_AUTH = 'true';
    assert.equal(getRuntimeEnvironment(), 'production');
    assert.equal(isEphemeralDevAuthAllowed(), false);

    // 6. Isolated local_dev: off by default, enabled ONLY with explicit opt-in
    clearEnvRuntimeMarkers();
    process.env.NODE_ENV = 'development';
    assert.equal(getRuntimeEnvironment(), 'local_dev');
    assert.equal(isEphemeralDevAuthAllowed(), false);
    process.env.ALLOW_EPHEMERAL_DEV_AUTH = 'true';
    assert.equal(isEphemeralDevAuthAllowed(), true);
  } finally {
    process.env = originalEnv;
  }
});

test('SL-002 (2): Preview and Local Dev block initializing Production Firebase (appmuncomputerorg) when no emulator is configured', async () => {
  const originalEnv = { ...process.env };
  setFirestoreTestAdapter(null);
  resetFirebaseAdminInitStateForTests();

  try {
    for (const envSetup of [
      () => {
        clearEnvRuntimeMarkers();
        process.env.NODE_ENV = 'development';
        process.env.K_SERVICE = 'ais-dev-preview-blocker';
        process.env.FIREBASE_PROJECT_ID = PRODUCTION_FIREBASE_PROJECT_ID;
        process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({
          type: 'service_account',
          project_id: PRODUCTION_FIREBASE_PROJECT_ID,
          client_email: 'firebase-adminsdk@appmuncomputerorg.iam.gserviceaccount.com',
          private_key: '-----BEGIN PRIVATE KEY-----\nTESTKEY\n-----END PRIVATE KEY-----\n',
        });
      },
      () => {
        clearEnvRuntimeMarkers();
        process.env.NODE_ENV = 'development';
        process.env.FIREBASE_PROJECT_ID = PRODUCTION_FIREBASE_PROJECT_ID;
        process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({
          type: 'service_account',
          project_id: PRODUCTION_FIREBASE_PROJECT_ID,
          client_email: 'firebase-adminsdk@appmuncomputerorg.iam.gserviceaccount.com',
          private_key: '-----BEGIN PRIVATE KEY-----\nTESTKEY\n-----END PRIVATE KEY-----\n',
        });
      },
    ]) {
      resetFirebaseAdminInitStateForTests();
      envSetup();
      assert.equal(isFirebaseAdminActive(), false);
      const health = await checkFirebaseConnectionHealth();
      assert.equal(health.adminInitialized, false);
      assert.equal(health.firestoreConnected, false);
      assert.match(String(health.error || ''), /Blocked connection to Production Firebase/i);
    }
  } finally {
    resetFirebaseAdminInitStateForTests();
    process.env = originalEnv;
  }
});

test('SL-002 (3): AI Studio Preview, Production, Staging, and non-opted-in Local Dev fail closed with HTTP 503 AUTH_PERSISTENCE_UNAVAILABLE when Firestore is unavailable', async () => {
  const originalEnv = { ...process.env };
  setFirestoreTestAdapter(null);
  resetFirebaseAdminInitStateForTests();

  const store = new SecurityStore();
  const app = createApp(store, { enableRateLimit: false });
  const srv = http.createServer(app);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

  try {
    // A. AI Studio Preview (even with ALLOW_EPHEMERAL_DEV_AUTH=true) -> fails closed with 503
    clearEnvRuntimeMarkers();
    process.env.NODE_ENV = 'development';
    process.env.K_SERVICE = 'ais-dev-uyksgoytcxcyptpfxcyw6a';
    process.env.APP_URL = 'https://ais-dev-test.asia-east1.run.app';
    process.env.ALLOW_EPHEMERAL_DEV_AUTH = 'true';

    // Public endpoints keep responding cleanly
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as { data: Record<string, unknown> };
    assert.equal(healthJson.data.runtimeEnvironment, 'preview');
    assert.equal(healthJson.data.ephemeralDevAuthAllowed, false);
    assert.equal(healthJson.data.authPersistenceRequired, true);
    assert.equal(healthJson.data.authPersistenceAvailable, false);
    assert.equal(healthJson.data.sessionSecretConfigured, false);
    assert.equal(healthJson.data.sessionSecretUsingDevFallback, true);

    const cfgRes = await fetch(`${baseUrl}/api/auth/config`);
    assert.equal(cfgRes.status, 200);
    const cfgJson = (await cfgRes.json()) as { data: Record<string, unknown> };
    assert.equal(cfgJson.data.runtimeEnvironment, 'preview');
    assert.equal(cfgJson.data.authPersistenceRequired, true);
    assert.equal(cfgJson.data.authPersistenceAvailable, false);
    assert.equal(cfgJson.data.ephemeralDevAuthAllowed, false);

    const capRes = await fetch(`${baseUrl}/api/auth/captcha`);
    assert.equal(capRes.status, 200);

    const anonStatus = await fetch(`${baseUrl}/api/auth/session-status`);
    assert.equal(anonStatus.status, 200);
    const anonStatusJson = (await anonStatus.json()) as { data: { authenticated: boolean } };
    assert.equal(anonStatusJson.data.authenticated, false);

    // Authenticated session-status probe fails closed
    const authedStatus = await fetch(`${baseUrl}/api/auth/session-status`, {
      headers: { Authorization: 'Bearer fake-token' },
    });
    assert.equal(authedStatus.status, 503);
    const authedStatusJson = (await authedStatus.json()) as Record<string, unknown>;
    assert.equal(authedStatusJson.code, 'AUTH_PERSISTENCE_UNAVAILABLE');

    // Protected route (requireAuth) fails closed
    const meRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: 'Bearer fake-token' },
    });
    assert.equal(meRes.status, 503);
    assert.equal(((await meRes.json()) as Record<string, unknown>).code, 'AUTH_PERSISTENCE_UNAVAILABLE');

    // Login & forgot-password fail closed with structured code
    const loginPreview = await fetch(`${baseUrl}/api/auth/login-credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'MC2627110001', password: 'AnyPassword#123' }),
    });
    assert.equal(loginPreview.status, 503);
    const loginPreviewJson = (await loginPreview.json()) as {
      code?: string;
      error?: { code?: string };
    };
    assert.equal(loginPreviewJson.code, 'AUTH_PERSISTENCE_UNAVAILABLE');
    assert.equal(loginPreviewJson.error?.code, 'AUTH_PERSISTENCE_UNAVAILABLE');

    const forgotPreview = await fetch(`${baseUrl}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'MC2627110001' }),
    });
    assert.equal(forgotPreview.status, 503);
    assert.equal(((await forgotPreview.json()) as { code?: string }).code, 'AUTH_PERSISTENCE_UNAVAILABLE');

    // B. Local Dev WITHOUT ALLOW_EPHEMERAL_DEV_AUTH=true -> fails closed
    clearEnvRuntimeMarkers();
    process.env.NODE_ENV = 'development';
    const loginLocalDenied = await fetch(`${baseUrl}/api/auth/login-credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'MC2627110001', password: 'AnyPassword#123' }),
    });
    assert.equal(loginLocalDenied.status, 503);
    assert.equal(((await loginLocalDenied.json()) as { code?: string }).code, 'AUTH_PERSISTENCE_UNAVAILABLE');

    // C. Production without Firestore -> fails closed
    clearEnvRuntimeMarkers();
    process.env.NODE_ENV = 'production';
    process.env.VERCEL = '1';
    process.env.SESSION_SECRET = 'prod-fail-closed-test-secret-0123456789abcdef';
    const loginProdDenied = await fetch(`${baseUrl}/api/auth/login-credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'MC2627110001', password: 'AnyPassword#123' }),
    });
    assert.equal(loginProdDenied.status, 503);
    assert.equal(((await loginProdDenied.json()) as { code?: string }).code, 'AUTH_PERSISTENCE_UNAVAILABLE');

    // D. Staging without Firestore -> fails closed
    clearEnvRuntimeMarkers();
    process.env.NODE_ENV = 'production';
    process.env.APP_ENV = 'staging';
    process.env.SESSION_SECRET = 'staging-fail-closed-test-secret-0123456789abcdef';
    const loginStagingDenied = await fetch(`${baseUrl}/api/auth/login-credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'MC2627110001', password: 'AnyPassword#123' }),
    });
    assert.equal(loginStagingDenied.status, 503);
    assert.equal(((await loginStagingDenied.json()) as { code?: string }).code, 'AUTH_PERSISTENCE_UNAVAILABLE');

    // E. Isolated Local Dev WITH explicit ALLOW_EPHEMERAL_DEV_AUTH=true -> succeeds cleanly
    clearEnvRuntimeMarkers();
    process.env.NODE_ENV = 'development';
    process.env.ALLOW_EPHEMERAL_DEV_AUTH = 'true';
    const localOptInRes = await fetch(`${baseUrl}/api/auth/login-credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'MC2627110002', password: 'Manager@2026!' }),
    });
    assert.equal(localOptInRes.status, 200);
    assert.equal(((await localOptInRes.json()) as { data?: { nextStep?: string } }).data?.nextStep, 'CAPTCHA');
  } finally {
    process.env = originalEnv;
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('SL-002 (4): No silent Firestore persistence no-op in firestoreRepo when authoritative Firestore is required', async () => {
  const originalEnv = { ...process.env };
  setFirestoreTestAdapter(null);
  resetFirebaseAdminInitStateForTests();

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
  const bundle = {
    securityStore,
    phase03Store,
    erpStore,
    cscStore,
    annapurnaStore,
    financeStore,
    reportStore,
    phase08Store,
    qaStore: new QaStore(),
  };

  try {
    clearEnvRuntimeMarkers();
    process.env.NODE_ENV = 'development';
    process.env.K_SERVICE = 'ais-dev-repo-fail-closed';

    await assert.rejects(
      () => upsertEntityWithRevision('erp_customers', 'CUST-1', { id: 'CUST-1' }),
      (err: unknown) => err instanceof FirestorePersistenceError && err.statusCode === 503 && err.code === 'AUTH_PERSISTENCE_UNAVAILABLE'
    );
    await assert.rejects(
      () => deleteDocInFirestore('erp_customers', 'CUST-1'),
      (err: unknown) => err instanceof FirestorePersistenceError && err.statusCode === 503 && err.code === 'AUTH_PERSISTENCE_UNAVAILABLE'
    );
    await assert.rejects(
      () => claimIdempotencyKey('k-1', 'POST /api/erp/customers', 'h-1', 'MC2627110001'),
      (err: unknown) => err instanceof FirestorePersistenceError && err.statusCode === 503 && err.code === 'AUTH_PERSISTENCE_UNAVAILABLE'
    );
    await assert.rejects(
      () => commitDomainToFirestore(bundle, 'erp'),
      (err: unknown) => err instanceof FirestorePersistenceError && err.statusCode === 503 && err.code === 'AUTH_PERSISTENCE_UNAVAILABLE'
    );
  } finally {
    process.env = originalEnv;
  }
});

test('SL-002 (5): Email & mobile authoritative lookup, warm-instance password update propagation, and change-password/reauth refresh from Firestore', async () => {
  const originalEnv = { ...process.env };
  invalidateAuthHydrationCache();

  const sharedNow = '2026-12-10T10:00:00.000Z';
  const staffPwd1 = 'OldStaff#Pass1';
  const staffPwd2 = 'NewStaff14Ch#9'; // 14-character password
  const staffRecord: ServerUser = {
    id: 99,
    userId: 'MC2627120099',
    isMasterAdmin: false,
    fullName: 'Remote Firestore Operator',
    role: 'STAFF',
    mobile: '+919876543210',
    email: 'Operator.Live@MunComputer.org',
    address: 'Kolkata',
    branch: 'Main Service Center',
    designation: 'Operator',
    departmentCode: 'DEPT-CSC',
    status: 'ACTIVE',
    mobileVerified: true,
    emailVerified: true,
    passwordHash: hashPassword(staffPwd1),
    passwordAlgo: 'bcrypt-12',
    mustChangePassword: false,
    failedLoginAttempts: 0,
    lockedUntil: null,
    createdBy: 'MC2627110001',
    createdAt: sharedNow,
    updatedAt: sharedNow,
    passwordChangedAt: sharedNow,
    totpEnabled: true,
    totpVerified: true,
    totpSecretEncrypted: '',
    customPermissions: {},
  };

  const { db } = createMemoryFirestoreDb();
  setFirestoreTestAdapter(db);

  try {
    // Sync staff user directly to Firestore ONLY (NOT added to local SecurityStore instances)
    await syncUserRecordToFirebase(staffRecord);

    // Instance A: empty local SecurityStore discovers remote user via Email and Mobile (+91 & 10-digit)
    const storeA = new SecurityStore();
    assert.equal(storeA.findUserByUserId('MC2627120099'), undefined);
    const appA = createApp(storeA, { enableRateLimit: false });
    const srvA = http.createServer(appA);
    await new Promise<void>((r) => srvA.listen(0, '127.0.0.1', r));
    const baseUrlA = `http://127.0.0.1:${(srvA.address() as AddressInfo).port}`;

    // Instance B: warm instance caches staffRecord with staffPwd1
    const storeB = new SecurityStore();
    const appB = createApp(storeB, { enableRateLimit: false });
    const srvB = http.createServer(appB);
    await new Promise<void>((r) => srvB.listen(0, '127.0.0.1', r));
    const baseUrlB = `http://127.0.0.1:${(srvB.address() as AddressInfo).port}`;

    try {
      // 1. Login on Instance A using lowercase email
      const emailRes = await fetch(`${baseUrlA}/api/auth/login-credentials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: 'operator.live@muncomputer.org', password: staffPwd1 }),
      });
      assert.equal(emailRes.status, 200);
      assert.equal(((await emailRes.json()) as { data?: { nextStep?: string } }).data?.nextStep, 'CAPTCHA');

      // 2. Login on Instance B (warms storeB cache) using 10-digit mobile AND +91 mobile
      const mobile10Res = await fetch(`${baseUrlB}/api/auth/login-credentials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: '9876543210', password: staffPwd1 }),
      });
      assert.equal(mobile10Res.status, 200);

      // 3. Forgot-password lookup via email discovers remote user cleanly
      const forgotEmailRes = await fetch(`${baseUrlA}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: 'operator.live@muncomputer.org' }),
      });
      assert.equal(forgotEmailRes.status, 200);
      const forgotJson = (await forgotEmailRes.json()) as { data?: { challengeId?: string } };
      assert.ok(forgotJson.data?.challengeId, 'Expected forgot-password email lookup to find remote Firestore user');

      // 4. Simulate remote password change in Firestore WITH SAME passwordChangedAt timestamp
      const rotatedUser: ServerUser = {
        ...staffRecord,
        passwordHash: hashPassword(staffPwd2),
        passwordChangedAt: sharedNow, // exact same ms tests cache overwrite resilience
        updatedAt: '2026-12-10T10:00:05.000Z',
      };
      await syncUserRecordToFirebase(rotatedUser);
      invalidateAuthHydrationCache();

      // Warm Instance B MUST reject old password and accept the new 14-character password!
      const staleOldRes = await fetch(`${baseUrlB}/api/auth/login-credentials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: 'MC2627120099', password: staffPwd1 }),
      });
      assert.equal(staleOldRes.status, 401);

      const rotatedLoginRes = await fetch(`${baseUrlB}/api/auth/login-credentials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: '+919876543210', password: staffPwd2 }),
      });
      assert.equal(rotatedLoginRes.status, 200);

      // 5. Log in as Manager on Instance B, update Manager's Firestore password externally,
      // and confirm /api/auth/reauthenticate & /api/users/:id/change-password refresh Firestore hash first
      const mgrSession = await performFourLayerLogin(baseUrlB, storeB, 'MC2627110002', 'Manager@2026!');
      const mgrCurrent = storeB.findUserByUserId('MC2627110002')!;
      const mgrRotatedPwd = 'MgrRotated#14C';
      await syncUserRecordToFirebase({
        ...mgrCurrent,
        passwordHash: hashPassword(mgrRotatedPwd),
        updatedAt: '2026-12-10T10:01:00.000Z',
      });
      invalidateAuthHydrationCache();

      const reauthOld = await fetch(`${baseUrlB}/api/auth/reauthenticate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `mun_session=${encodeURIComponent(mgrSession.cookies.mun_session)}; mun_csrf=${encodeURIComponent(mgrSession.cookies.mun_csrf)}`,
          'X-CSRF-Token': mgrSession.cookies.mun_csrf,
        },
        body: JSON.stringify({ password: 'Manager@2026!' }),
      });
      assert.equal(reauthOld.status, 401, 'Stale cached password must not pass reauthenticate once Firestore rotated');

      const reauthNew = await fetch(`${baseUrlB}/api/auth/reauthenticate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `mun_session=${encodeURIComponent(mgrSession.cookies.mun_session)}; mun_csrf=${encodeURIComponent(mgrSession.cookies.mun_csrf)}`,
          'X-CSRF-Token': mgrSession.cookies.mun_csrf,
        },
        body: JSON.stringify({ password: mgrRotatedPwd }),
      });
      assert.equal(reauthNew.status, 200);
    } finally {
      await new Promise<void>((r) => srvA.close(() => r()));
      await new Promise<void>((r) => srvB.close(() => r()));
    }
  } finally {
    setFirestoreTestAdapter(null);
    invalidateAuthHydrationCache();
    process.env = originalEnv;
  }
});

test('SL-002 (6): Accurate SESSION_SECRET vs development fallback reporting across captchaCrypto, validateEncryptionConfiguration, and HTTP config endpoints', () => {
  const originalEnv = { ...process.env };
  try {
    clearEnvRuntimeMarkers();
    delete process.env.SESSION_SECRET;
    delete process.env.JWT_SECRET;
    process.env.NODE_ENV = 'development';

    assert.equal(hasConfiguredServerSecret(), false);
    assert.equal(isUsingDevServerSecretFallback(), true);
    assert.ok(getServerSecret().length >= 32);
    const devEnc = validateEncryptionConfiguration();
    assert.equal(devEnc.sessionSecretConfigured, false);
    assert.equal(devEnc.usingDevFallback, true);
    assert.equal(devEnc.runtimeEnvironment, 'local_dev');

    // Configure real secret
    process.env.SESSION_SECRET = 'sl002-configured-session-secret-0123456789';
    assert.equal(hasConfiguredServerSecret(), true);
    assert.equal(isUsingDevServerSecretFallback(), false);
    const prodEnc = validateEncryptionConfiguration();
    assert.equal(prodEnc.sessionSecretConfigured, true);
    assert.equal(prodEnc.usingDevFallback, false);

    // Production without SESSION_SECRET throws instead of falling back
    delete process.env.SESSION_SECRET;
    process.env.NODE_ENV = 'production';
    process.env.VERCEL = '1';
    assert.equal(hasConfiguredServerSecret(), false);
    assert.equal(isUsingDevServerSecretFallback(), false);
    assert.throws(() => getServerSecret(), /security secret is missing: configure SESSION_SECRET/i);
  } finally {
    process.env = originalEnv;
  }
});

test('SL-002 (7): Non-canonical auth_users docs (UID/auto-ID), missing passwordChangedAt sync, same-ms admin reset, and change-password old-token revocation', async () => {
  const originalEnv = { ...process.env };
  invalidateAuthHydrationCache();

  const docsByCol: Record<string, Map<string, Record<string, unknown>>> = {};
  let authUsersFullScans = 0;
  const makeSnap = (entries: Array<[string, Record<string, unknown>]>) => ({
    empty: entries.length === 0,
    size: entries.length,
    docs: entries.map(([id, data]) => ({ id, data: () => ({ ...data }) })),
    forEach: (cb: (d: { id: string; data: () => Record<string, unknown> }) => void) => {
      for (const [id, data] of entries) cb({ id, data: () => ({ ...data }) });
    },
  });
  const queryAwareDb = {
    collection: (name: string) => {
      const colMap = docsByCol[name] ?? new Map<string, Record<string, unknown>>();
      docsByCol[name] = colMap;
      return {
        doc: (id: string) => ({
          id,
          path: `${name}/${id}`,
          get: async () => {
            const val = colMap.get(id);
            return { exists: val !== undefined, id, data: () => (val ? { ...val } : undefined) };
          },
          set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
            const prev = opts?.merge ? colMap.get(id) ?? {} : {};
            colMap.set(id, { ...prev, ...data });
          },
          delete: async () => {
            colMap.delete(id);
          },
        }),
        where: (field: string, _op: string, val: unknown) => {
          const runQuery = async (limitN?: number) => {
            const matched = Array.from(colMap.entries()).filter(([, d]) => d[field] === val);
            return makeSnap(typeof limitN === 'number' ? matched.slice(0, limitN) : matched);
          };
          return {
            limit: (n: number) => ({ get: () => runQuery(n) }),
            get: () => runQuery(),
          };
        },
        limit: (n: number) => ({
          get: async () => makeSnap(Array.from(colMap.entries()).slice(0, n)),
        }),
        orderBy: () => ({
          limit: (n: number) => ({
            get: async () => makeSnap(Array.from(colMap.entries()).slice(0, n)),
          }),
          get: async () => makeSnap(Array.from(colMap.entries())),
        }),
        get: async () => {
          if (name === 'auth_users') {
            authUsersFullScans += 1;
          }
          return makeSnap(Array.from(colMap.entries()));
        },
      };
    },
    batch: () => {
      const ops: Array<() => void> = [];
      return {
        set: (ref: { path?: string; id: string }, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
          ops.push(() => {
            const col = (ref.path || '').split('/')[0];
            if (col) {
              const colMap = docsByCol[col] ?? new Map<string, Record<string, unknown>>();
              docsByCol[col] = colMap;
              const prev = opts?.merge ? colMap.get(ref.id) ?? {} : {};
              colMap.set(ref.id, { ...prev, ...data });
            }
          });
        },
        delete: (ref: { path?: string; id: string }) => {
          ops.push(() => {
            const col = (ref.path || '').split('/')[0];
            if (col) docsByCol[col]?.delete(ref.id);
          });
        },
        commit: async () => {
          for (const op of ops) op();
        },
      };
    },
    runTransaction: async <T>(
      fn: (tx: {
        get: (ref: { path?: string; id: string }) => Promise<{ exists: boolean; data: () => Record<string, unknown> | undefined }>;
        set: (ref: { path?: string; id: string }, data: Record<string, unknown>, opts?: { merge?: boolean }) => void;
      }) => Promise<T>
    ): Promise<T> => {
      const writes: Array<() => void> = [];
      const out = await fn({
        get: async (ref) => {
          const col = (ref.path || '').split('/')[0];
          const val = col ? docsByCol[col]?.get(ref.id) : undefined;
          return { exists: val !== undefined, data: () => (val ? { ...val } : undefined) };
        },
        set: (ref, data, opts) => {
          writes.push(() => {
            const col = (ref.path || '').split('/')[0];
            if (col) {
              const colMap = docsByCol[col] ?? new Map<string, Record<string, unknown>>();
              docsByCol[col] = colMap;
              const prev = opts?.merge ? colMap.get(ref.id) ?? {} : {};
              colMap.set(ref.id, { ...prev, ...data });
            }
          });
        },
      });
      for (const w of writes) w();
      return out;
    },
  } as unknown as Firestore;

  setFirestoreTestAdapter(queryAwareDb);

  try {
    const seedStore = new SecurityStore();
    const adminBase = structuredClone(seedStore.findUserByUserId('MC2627110001')!);
    const mgrBase = structuredClone(seedStore.findUserByUserId('MC2627110002')!);

    const rotatedAdminPwd = 'RotatedAdmin#2026!';
    const rotatedMgrPwd = 'RotatedMgr#2026!';

    const storeA = new SecurityStore();
    await hydrateAuthStateFromFirebase(storeA);
    authUsersFullScans = 0;

    // Store Admin ONLY under Firebase UID doc ID, and Manager ONLY under non-canonical auto-ID doc without passwordChangedAt
    const authUsersMap = new Map<string, Record<string, unknown>>();
    authUsersMap.set('Tdzhlv7hycUNYItrcI9G0nAWf112', {
      ...adminBase,
      userId: 'MC2627110001',
      passwordHash: hashPassword(rotatedAdminPwd),
      mustChangePassword: false,
      passwordMigrationRequired: false,
      isFirstLogin: false,
      passwordChanged: true,
      passwordChangedAt: '2026-12-10T11:00:00.000Z',
      updatedAt: '2026-12-10T11:00:00.000Z',
    });
    const mgrWithoutPwdChangedAt: Record<string, unknown> = {
      ...mgrBase,
      userId: 'MC2627110002',
      passwordHash: hashPassword(rotatedMgrPwd),
      mustChangePassword: false,
      passwordMigrationRequired: false,
      isFirstLogin: false,
      passwordChanged: true,
      updatedAt: '2026-12-10T11:05:00.000Z',
    };
    delete mgrWithoutPwdChangedAt.passwordChangedAt;
    authUsersMap.set('legacy-mgr-auto-id', mgrWithoutPwdChangedAt);
    docsByCol['auth_users'] = authUsersMap;

    const appA = createApp(storeA, { enableRateLimit: false });
    const srvA = http.createServer(appA);
    await new Promise<void>((r) => srvA.listen(0, '127.0.0.1', r));
    const baseUrlA = `http://127.0.0.1:${(srvA.address() as AddressInfo).port}`;

    try {
      // 1. Stale seeded default password must NOT work when non-canonical Firestore doc holds rotated password
      const staleAdminRes = await fetch(`${baseUrlA}/api/auth/login-credentials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: 'MC2627110001', password: '8101352105' }),
      });
      assert.equal(staleAdminRes.status, 401);

      const rotatedAdminRes = await fetch(`${baseUrlA}/api/auth/login-credentials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: 'MC2627110001', password: rotatedAdminPwd }),
      });
      assert.equal(rotatedAdminRes.status, 200);

      // 2. Auto-ID doc without passwordChangedAt (only newer updatedAt) refreshes Manager cache cleanly
      const rotatedMgrRes = await fetch(`${baseUrlA}/api/auth/login-credentials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: 'MC2627110002', password: rotatedMgrPwd }),
      });
      assert.equal(rotatedMgrRes.status, 200);
      assert.equal(authUsersFullScans, 0, 'Non-canonical user lookups must never trigger full auth_users scan');

      // 3. Session rotation on change-password (revokeCurrentSession: false) invalidates old tokenHash in RAM & Firestore
      // Ensure Admin local & canonical record match for full 4-layer login
      const adminAuth = await performFourLayerLogin(baseUrlA, storeA, 'MC2627110001', rotatedAdminPwd);
      const oldAccessToken = adminAuth.cookies.mun_session;
      const oldCsrf = adminAuth.cookies.mun_csrf;
      assert.ok(oldAccessToken);

      const nextPersonalPwd = 'RotatedPersonalAdmin#2026';
      const changePwdRes = await fetch(`${baseUrlA}/api/users/MC2627110001/change-password`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `mun_session=${encodeURIComponent(oldAccessToken)}; mun_csrf=${encodeURIComponent(oldCsrf)}`,
          'X-CSRF-Token': oldCsrf,
        },
        body: JSON.stringify({
          currentPassword: rotatedAdminPwd,
          newPassword: nextPersonalPwd,
          confirmPassword: nextPersonalPwd,
          revokeCurrentSession: false,
        }),
      });
      assert.equal(changePwdRes.status, 200);
      const changePwdJson = (await changePwdRes.json()) as {
        data?: { accessToken?: string; csrfToken?: string };
      };
      const newAccessToken = String(changePwdJson.data?.accessToken || '');
      const newCsrf = String(changePwdJson.data?.csrfToken || '');
      assert.ok(newAccessToken && newAccessToken !== oldAccessToken);

      // Replay of the pre-rotation token MUST fail with 401
      const replayOldRes = await fetch(`${baseUrlA}/api/auth/me`, {
        headers: {
          Cookie: `mun_session=${encodeURIComponent(oldAccessToken)}; mun_csrf=${encodeURIComponent(oldCsrf)}`,
        },
      });
      assert.equal(replayOldRes.status, 401);

      // New rotated token MUST succeed with 200
      const activeNewRes = await fetch(`${baseUrlA}/api/auth/me`, {
        headers: {
          Cookie: `mun_session=${encodeURIComponent(newAccessToken)}; mun_csrf=${encodeURIComponent(newCsrf)}`,
        },
      });
      assert.equal(activeNewRes.status, 200);

      // Verify Firestore auth_sessions has REVOKED status for at least one old session doc & ACTIVE for new one
      const sessionRecords = Array.from((docsByCol['auth_sessions'] ?? new Map()).values());
      assert.ok(
        sessionRecords.some((s) => s.status === 'REVOKED' && s.userId === 'MC2627110001'),
        'Old tokenHash must be persisted as REVOKED in Firestore auth_sessions'
      );
      assert.ok(
        sessionRecords.some((s) => s.status === 'ACTIVE' && s.userId === 'MC2627110001'),
        'Rotated tokenHash must be persisted as ACTIVE in Firestore auth_sessions'
      );
    } finally {
      await new Promise<void>((r) => srvA.close(() => r()));
    }
  } finally {
    setFirestoreTestAdapter(null);
    invalidateAuthHydrationCache();
    process.env = originalEnv;
  }
});

