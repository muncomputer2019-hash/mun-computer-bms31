import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { AddressInfo } from 'node:net';

import {
  CORE_USER_PROFILES,
  connectCloudDatabaseInteractive,
  getCloudSyncSnapshot,
  initCloudSyncMonitor,
  resolveCanonicalCoreProfile,
  resolveCloudSessionUid,
} from '../frontend/services/cloudSync';
import {
  assertAuthenticatedApiSession,
  hasActiveApiSession,
  setActiveServerApiSession,
} from '../frontend/services/realtimeApiSync';
import {
  exchangeFirebaseIdTokenForExpressSession,
  FirebaseSessionBridgeError,
  refreshExpressSessionFromFirebaseAuth,
} from '../frontend/services/firebaseSessionBridge';
import {
  getAuthToken,
  getCsrfToken,
  setAuthToken,
  setCsrfToken,
} from '../frontend/services/authTokenStorage';
import { runSafeAdditiveLocalMigration } from '../frontend/services/localMigrationService';
import {
  saveCustomerToFirestore,
  saveNewCustomerToFirestore,
} from '../frontend/services/customerFirestore';
import {
  saveApplicationToFirestore,
  savePaymentToFirestore,
} from '../frontend/services/erpFirestore';
import { saveCscOrderToFirestore } from '../frontend/services/cscFirestore';
import { saveFinanceRecordToFirestore } from '../frontend/services/financeFirestore';
import { UserProfile } from '../frontend/modules/types';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store } from '../server/phase03Store';
import { ErpStore } from '../server/erpStore';
import { CscStore } from '../server/cscStore';
import { AnnapurnaStore } from '../server/annapurnaStore';
import { FinanceStore } from '../server/finance/financeStore';
import { ReportStore } from '../server/reports/reportStore';
import { Phase08Store } from '../server/phase08/phase08Store';
import { QaStore } from '../server/phase09/qaStore';
import { hashPassword } from '../server/crypto';
import { setFirestoreTestAdapter } from '../server/firebaseAdminDb';
import {
  commitDomainToFirestore,
  hydrateAllStoresFromFirestore,
  hydrateLazyGroupFromFirestore,
  isLazyGroupHydrated,
  type StoreBundle,
} from '../server/firestoreRepo';
import { performFourLayerLogin } from './testAuthHelper';
import type { Firestore } from 'firebase-admin/firestore';

function makeUserProfile(overrides: Partial<UserProfile> = {}): UserProfile {
  return {
    id: 1,
    userId: 'MC2627110001',
    fullName: 'SARMINA KHATUN',
    email: 'sarminakhatun482@gmail.com',
    role: 'ADMIN',
    isMasterAdmin: true,
    mobile: '+919735407045',
    address: 'Vill Mamudpur, PO Juginda, PS Domkal, Dist Murshidabad, West Bengal 742406',
    branch: 'Main Service Center',
    status: 'ACTIVE',
    mobileVerified: true,
    emailVerified: true,
    totpEnabled: true,
    mustChangePassword: false,
    avatarInitials: 'SK',
    permissions: {},
    ...overrides,
  };
}

test('Task 1: Admin and Manager role alignment enforces canonical IDs, emails, and UID conflict guard', async () => {
  assert.equal(CORE_USER_PROFILES.ADMIN.userId, 'MC2627110001');
  assert.equal(CORE_USER_PROFILES.ADMIN.email, 'sarminakhatun482@gmail.com');
  assert.equal(CORE_USER_PROFILES.ADMIN.role, 'ADMIN');
  assert.equal(CORE_USER_PROFILES.ADMIN.isMasterAdmin, true);
  assert.equal(CORE_USER_PROFILES.ADMIN.mobile, '+919735407045');

  assert.equal(CORE_USER_PROFILES.MANAGER.userId, 'MC2627110002');
  assert.equal(CORE_USER_PROFILES.MANAGER.email, 'mamunreja482@gmail.com');
  assert.equal(CORE_USER_PROFILES.MANAGER.role, 'MANAGER');
  assert.equal(CORE_USER_PROFILES.MANAGER.isMasterAdmin, false);
  assert.equal(CORE_USER_PROFILES.MANAGER.mobile, '+918101352105');

  const resolvedAdmin = resolveCanonicalCoreProfile(
    '1ftA1pw2Q5b1wxciGoSsNUqQPmF2',
    'SarminaKhatun482@gmail.com',
    'mc2627110001'
  );
  assert.equal(resolvedAdmin?.role, 'ADMIN');
  assert.equal(resolvedAdmin?.userId, 'MC2627110001');

  const resolvedManager = resolveCanonicalCoreProfile(
    'some-manager-uid',
    'MamunReja482@gmail.com',
    'mc2627110002'
  );
  assert.equal(resolvedManager?.role, 'MANAGER');
  assert.equal(resolvedManager?.userId, 'MC2627110002');
  assert.equal(resolvedManager?.isMasterAdmin, false);

  // Conflict guard: even if Firebase UID matches legacy MASTER_ADMIN_UID, Manager email NEVER promotes to ADMIN
  const conflictManager = resolveCanonicalCoreProfile(
    '1ftA1pw2Q5b1wxciGoSsNUqQPmF2',
    'mamunreja482@gmail.com',
    null
  );
  assert.equal(conflictManager?.role, 'MANAGER');
  assert.equal(conflictManager?.userId, 'MC2627110002');
  assert.equal(conflictManager?.isMasterAdmin, false);

  // Backend SecurityStore + /api/auth/firebase-session validation
  const store = new SecurityStore();
  const serverAdmin = store.findUserByUserId('MC2627110001');
  const serverManager = store.findUserByUserId('MC2627110002');
  assert.equal(serverAdmin?.role, 'ADMIN');
  assert.equal((serverAdmin?.email || '').toLowerCase(), 'sarminakhatun482@gmail.com');
  assert.equal(serverManager?.role, 'MANAGER');
  assert.equal((serverManager?.email || '').toLowerCase(), 'mamunreja482@gmail.com');

  const app = createApp(store, { enableRateLimit: false });
  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

  try {
    const missingTokenRes = await fetch(`${baseUrl}/api/auth/firebase-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rememberMe: true }),
    });
    assert.equal(missingTokenRes.status, 410);

    const invalidTokenRes = await fetch(`${baseUrl}/api/auth/firebase-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ firebaseIdToken: 'not-a-valid-firebase-jwt', rememberMe: true }),
    });
    assert.equal(invalidTokenRes.status, 410);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test('Task 2: Firebase session bridge helpers fail closed (410) without issuing tokens or touching sessionStorage', async () => {
  setAuthToken(null);
  setCsrfToken(null);

  let networkCalled = false;
  await assert.rejects(
    () =>
      exchangeFirebaseIdTokenForExpressSession({
        firebaseUser: {
          uid: 'uid-admin-1',
          isAnonymous: false,
          getIdToken: async () => 'mock-firebase-id-token-123',
        },
        rememberMe: true,
        fetchImpl: (async () => {
          networkCalled = true;
          return new Response('{}', { status: 200 });
        }) as typeof fetch,
      }),
    (err: unknown) =>
      err instanceof FirebaseSessionBridgeError &&
      err.status === 410 &&
      err.code === 'firebase_session_bridge_disabled'
  );
  assert.equal(networkCalled, false);
  assert.equal(getAuthToken(), null);
  assert.equal(getCsrfToken(), null);

  await assert.rejects(
    () =>
      refreshExpressSessionFromFirebaseAuth({
        firebaseUser: {
          uid: 'uid-admin-1',
          isAnonymous: false,
          getIdToken: async () => 'refreshed-firebase-token-456',
        },
        fetchImpl: (async () => {
          networkCalled = true;
          return new Response('{}', { status: 200 });
        }) as typeof fetch,
      }),
    (err: unknown) =>
      err instanceof FirebaseSessionBridgeError &&
      err.status === 410 &&
      err.code === 'firebase_session_bridge_disabled'
  );
  assert.equal(networkCalled, false);
});

test('Task 3: Automatic legacy migration is disabled and localStorage customer auto-upload triggers are removed', async () => {
  const adminUser = makeUserProfile({ role: 'ADMIN', userId: 'MC2627110001' });
  const managerUser = makeUserProfile({
    id: 2,
    role: 'MANAGER',
    userId: 'MC2627110002',
    email: 'mamunreja482@gmail.com',
    isMasterAdmin: false,
  });

  const autoAttempt = await runSafeAdditiveLocalMigration(adminUser);
  assert.match(autoAttempt.skippedReason || '', /Automatic legacy migration is disabled/i);
  assert.equal(autoAttempt.migrated.customers, 0);

  const partialForceAttempt = await runSafeAdditiveLocalMigration(adminUser, { force: true });
  assert.match(partialForceAttempt.skippedReason || '', /Automatic legacy migration is disabled/i);

  const managerAttempt = await runSafeAdditiveLocalMigration(managerUser, {
    force: true,
    manualAdminTrigger: true,
  });
  assert.match(managerAttempt.skippedReason || '', /restricted to Master Admin/i);

  const root = process.cwd();
  const appSrc = fs.readFileSync(path.join(root, 'frontend/App.tsx'), 'utf8');
  assert.equal(appSrc.includes('runSafeAdditiveLocalMigration'), false);
  assert.equal(appSrc.includes('loadCachedCustomers'), false);

  const crmSrc = fs.readFileSync(path.join(root, 'frontend/pages/erp/CustomersCrmPage.tsx'), 'utf8');
  assert.equal(crmSrc.includes('missingOnServer'), false);
  assert.equal(/syncCustomers\s*\(\s*(cached|fallbackCached|loadCachedCustomers)/.test(crmSrc), false);

  const wizardSrc = fs.readFileSync(path.join(root, 'frontend/pages/erp/ApplicationCreateWizard.tsx'), 'utf8');
  assert.equal(wizardSrc.includes('missingOnServer'), false);
  assert.equal(/syncCustomers\s*\(\s*(cached|localCached|loadCachedCustomers)/.test(wizardSrc), false);
});

test('Task 4 & Task 5: Silent Firestore write fallbacks are removed and critical writes fail loudly without client auth', async () => {
  const root = process.cwd();
  const servicesDir = path.join(root, 'frontend/services');
  const serviceFiles = fs
    .readdirSync(servicesDir)
    .filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'));

  for (const file of serviceFiles) {
    const content = fs.readFileSync(path.join(servicesDir, file), 'utf8');
    assert.equal(
      content.includes('fallbackIfNoClientAuth'),
      false,
      `frontend/services/${file} must not contain fallbackIfNoClientAuth`
    );
  }

  // Critical writes must reject cleanly rather than pretending success when unauthenticated/unconfigured
  await assert.rejects(() =>
    saveCustomerToFirestore({
      id: 1,
      customerId: 'MCC-2026-27-000001',
      fullName: 'Test Customer',
      fatherOrHusbandName: '',
      dob: '',
      gender: 'Male',
      mobile: '9830112233',
      whatsapp: '9830112233',
      email: '',
      village: 'Domkal',
      postOffice: '',
      policeStation: '',
      district: 'Murshidabad',
      pinCode: '742303',
      presentAddress: 'Domkal',
      permanentAddress: 'Domkal',
      sameAsPresent: true,
      segment: 'Regular',
      crmTag: 'New',
      status: 'Active',
      verificationStatus: 'Consent Verified',
      mobileOtpVerifiedAt: null,
      consents: [],
      consentHistory: [],
      contactHistory: [],
      notesAndFollowUps: [],
      deletedAt: null,
      isArchived: false,
      createdBy: 'MC2627110001',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
  );

  await assert.rejects(() =>
    saveNewCustomerToFirestore({
      id: 1,
      customerId: 'MCC-2026-27-000002',
      fullName: 'Test New Customer',
      fatherOrHusbandName: '',
      dob: '',
      gender: 'Male',
      mobile: '9830112244',
      whatsapp: '9830112244',
      email: '',
      village: 'Domkal',
      postOffice: '',
      policeStation: '',
      district: 'Murshidabad',
      pinCode: '742303',
      presentAddress: 'Domkal',
      permanentAddress: 'Domkal',
      sameAsPresent: true,
      segment: 'Regular',
      crmTag: 'New',
      status: 'Active',
      verificationStatus: 'Consent Verified',
      mobileOtpVerifiedAt: null,
      consents: [],
      consentHistory: [],
      contactHistory: [],
      notesAndFollowUps: [],
      deletedAt: null,
      isArchived: false,
      createdBy: 'MC2627110001',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
  );

  await assert.rejects(() =>
    saveApplicationToFirestore({
      id: 1,
      applicationNo: 'MCA-2026-27-000001',
      customerId: 'MCC-2026-27-000001',
      serviceId: 'SRV-01',
      formData: {},
      status: 'Submitted',
      createdBy: 'MC2627110001',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as unknown as Parameters<typeof saveApplicationToFirestore>[0])
  );

  await assert.rejects(() =>
    savePaymentToFirestore({
      id: 1,
      transactionId: 'TXN-2026-27-000001',
      receiptNo: 'RCP-0001',
      applicationNo: 'MCA-2026-27-000001',
      customerId: 'MCC-2026-27-000001',
      customerName: 'Test Customer',
      serviceId: 'SRV-01',
      serviceName: 'PAN Card',
      counterCode: 'CNT-01',
      collectedBy: 'MC2627110001',
      paymentType: 'Full',
      paymentMethod: 'Cash',
      amount: 200,
      verificationStatus: 'Confirmed',
      verifiedBy: 'MC2627110001',
      recordedAt: new Date().toISOString(),
      notes: '',
    })
  );

  await assert.rejects(() =>
    saveCscOrderToFirestore({
      id: 'CSC-0001',
      orderId: 'CSC-0001',
      customerId: 'MCC-2026-27-000001',
      customerName: 'Test Customer',
      mobile: '9830112233',
      serviceCode: 'CSC-TEST',
      serviceName: 'Test Service',
      category: 'CSC',
      govtFee: 50,
      cscFee: 50,
      discount: 0,
      totalAmount: 100,
      paidAmount: 100,
      dueAmount: 0,
      paymentMode: 'Cash',
      status: 'Submitted',
      operatorId: 'MC2627110001',
      operatorName: 'SARMINA KHATUN',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as never)
  );

  await assert.rejects(() =>
    saveFinanceRecordToFirestore('vouchers', 'VCH-0001', {
      voucherNo: 'VCH-0001',
      amount: 500,
    })
  );

  // Phase 3: .env.example documents optional blank override keys without hardcoded secrets,
  // while firebase-applet-config.json, client resolvedFirebaseConfig, and server Admin config target appmuncomputerorg / (default)
  const envExample = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  for (const key of [
    'FIREBASE_PROJECT_ID',
    'FIREBASE_DATABASE_ID',
    'FIREBASE_STORAGE_BUCKET',
    'VITE_FIREBASE_PROJECT_ID',
    'VITE_FIREBASE_DATABASE_ID',
    'VITE_FIREBASE_STORAGE_BUCKET',
  ]) {
    assert.match(
      envExample,
      new RegExp(`^${key}=\\s*$`, 'm'),
      `.env.example must declare ${key}= as an optional blank override`
    );
  }
  const nonCommentLines = envExample
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
  assert.ok(nonCommentLines.length > 0, '.env.example must declare template entries');
  for (const line of nonCommentLines) {
    assert.match(
      line,
      /^[A-Z][A-Z0-9_]*=$/,
      `.env.example entry "${line}" must keep an empty override value without secrets or hardcoded IDs`
    );
  }
  assert.equal(
    /-----BEGIN [A-Z ]*PRIVATE KEY-----|AIza[0-9A-Za-z_-]{20,}/i.test(envExample),
    false,
    '.env.example must never contain private keys or API key values'
  );

  const rawAppletConfig = fs.readFileSync(path.join(root, 'firebase-applet-config.json'), 'utf8');
  const appletConfig = JSON.parse(rawAppletConfig) as Record<string, string>;
  assert.ok(appletConfig.projectId && !appletConfig.projectId.includes('placeholder'), 'firebase-applet-config.json projectId must be populated');
  assert.ok(appletConfig.authDomain && appletConfig.authDomain.includes('.firebaseapp.com'), 'firebase-applet-config.json authDomain must be valid');
  assert.ok(appletConfig.storageBucket, 'firebase-applet-config.json storageBucket must be populated');
  assert.ok(appletConfig.firestoreDatabaseId && appletConfig.firestoreDatabaseId !== 'remixed-firestore-database-id', 'firebase-applet-config.json firestoreDatabaseId must be valid');
  assert.ok(appletConfig.apiKey, 'firebase-applet-config.json apiKey must be populated');
  assert.ok(appletConfig.messagingSenderId, 'firebase-applet-config.json messagingSenderId must be populated');
  assert.ok(appletConfig.appId, 'firebase-applet-config.json appId must be populated');

  const expectedBucket = appletConfig.storageBucket || `${appletConfig.projectId}.firebasestorage.app`;

  // Verify old project/database IDs are removed from active runtime configuration files
  const activeRuntimeFiles = [
    'firebase-applet-config.json',
    'frontend/services/firebase.ts',
    'server/firebaseAdminDb.ts',
    'server/app.ts',
  ];
  for (const rel of activeRuntimeFiles) {
    const content = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.equal(
      /graphic-tea-xlczw|ai-studio-remixmuncomputer|725274783581/i.test(content),
      false,
      `${rel} must not contain old project/database runtime references`
    );
  }

  // Verify only frontend/services/firebase.ts initializes Firebase App or Firestore on frontend
  for (const file of serviceFiles) {
    if (file === 'firebase.ts') continue;
    const content = fs.readFileSync(path.join(servicesDir, file), 'utf8');
    assert.equal(
      /\b(getFirestore|initializeApp)\s*\(/.test(content),
      false,
      `frontend/services/${file} must reuse db/firebaseApp from ./firebase rather than calling getFirestore/initializeApp`
    );
  }

  const {
    db: clientDb,
    firebaseApp: clientApp,
    getFirebaseRuntimeDiagnostics,
    resolvedFirebaseConfig,
  } = await import('../frontend/services/firebase');
  const { getResolvedFirebaseAdminConfig } = await import('../server/firebaseAdminDb');

  assert.equal(resolvedFirebaseConfig.projectId, appletConfig.projectId);
  assert.equal(resolvedFirebaseConfig.firestoreDatabaseId, appletConfig.firestoreDatabaseId);
  assert.ok(clientApp, 'Primary FirebaseApp must be initialized');
  assert.ok(clientDb, 'Default Firestore instance must be initialized');
  assert.equal(clientDb.app, clientApp, 'Firestore instance must bind to primary FirebaseApp');

  const clientDiag = getFirebaseRuntimeDiagnostics();
  assert.equal(clientDiag.projectId, appletConfig.projectId);
  assert.equal(clientDiag.firestoreDatabaseId, appletConfig.firestoreDatabaseId);

  const adminDiag = getResolvedFirebaseAdminConfig();
  assert.equal(adminDiag.projectId, appletConfig.projectId);
  assert.equal(adminDiag.firestoreDatabaseId, appletConfig.firestoreDatabaseId);
  assert.equal(adminDiag.storageBucket, expectedBucket);
  assert.equal(clientDiag.projectId, adminDiag.projectId);
  assert.equal(clientDiag.firestoreDatabaseId, adminDiag.firestoreDatabaseId);
});

test('Task 6: Applet config fallback works when env vars are empty, explicit env overrides work, and client/admin align', () => {
  const root = process.cwd();
  const appletConfig = JSON.parse(fs.readFileSync(path.join(root, 'firebase-applet-config.json'), 'utf8')) as Record<string, string>;
  const expectedBucket = appletConfig.storageBucket || `${appletConfig.projectId}.firebasestorage.app`;

  const runProbe = (envOverrides: Record<string, string>) => {
    const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const k of [
      'FIREBASE_PROJECT_ID',
      'FIREBASE_DATABASE_ID',
      'FIREBASE_STORAGE_BUCKET',
      'FIREBASE_SERVICE_ACCOUNT_JSON',
      'FIREBASE_CLIENT_EMAIL',
      'FIREBASE_PRIVATE_KEY',
      'GOOGLE_CLOUD_PROJECT',
      'GCP_PROJECT',
      'VITE_FIREBASE_PROJECT_ID',
      'VITE_FIREBASE_DATABASE_ID',
      'VITE_FIREBASE_STORAGE_BUCKET',
    ]) {
      cleanEnv[k] = '';
    }
    Object.assign(cleanEnv, envOverrides);
    const script = [
      "import { getResolvedFirebaseAdminConfig } from './server/firebaseAdminDb';",
      "import { getFirebaseRuntimeDiagnostics, resolvedFirebaseConfig } from './frontend/services/firebase';",
      'const admin = getResolvedFirebaseAdminConfig();',
      'const client = getFirebaseRuntimeDiagnostics();',
      'console.log(JSON.stringify({ admin, client, resolvedFirebaseConfig }));',
    ].join(' ');
    const out = execFileSync(process.execPath, ['--import', 'tsx', '-e', script], {
      cwd: root,
      env: cleanEnv,
      encoding: 'utf8',
    });
    return JSON.parse(out.trim()) as {
      admin: { projectId: string; firestoreDatabaseId: string; storageBucket: string };
      client: { projectId: string; firestoreDatabaseId: string; storageBucket: string };
      resolvedFirebaseConfig: { projectId: string; firestoreDatabaseId: string; storageBucket: string };
    };
  };

  // 1. Empty env vars fall back to firebase-applet-config.json with aligned client/admin config
  const fallback = runProbe({});
  assert.equal(fallback.admin.projectId, appletConfig.projectId);
  assert.equal(fallback.admin.firestoreDatabaseId, appletConfig.firestoreDatabaseId);
  assert.equal(fallback.admin.storageBucket, expectedBucket);
  assert.equal(fallback.resolvedFirebaseConfig.projectId, appletConfig.projectId);
  assert.equal(fallback.resolvedFirebaseConfig.firestoreDatabaseId, appletConfig.firestoreDatabaseId);
  assert.equal(fallback.client.projectId, fallback.admin.projectId);
  assert.equal(fallback.client.firestoreDatabaseId, fallback.admin.firestoreDatabaseId);
  assert.equal(fallback.client.storageBucket, fallback.admin.storageBucket);

  // 2. Explicit "(default)" env value resolves cleanly to "(default)"
  const explicitDefaultDb = runProbe({
    FIREBASE_DATABASE_ID: '(default)',
  });
  assert.equal(explicitDefaultDb.admin.projectId, appletConfig.projectId);
  assert.equal(explicitDefaultDb.admin.firestoreDatabaseId, '(default)');

  // 3. Explicit FIREBASE_* environment overrides still take precedence over firebase-applet-config.json
  const adminOverride = runProbe({
    FIREBASE_PROJECT_ID: 'custom-erp-override',
    FIREBASE_DATABASE_ID: 'custom-erp-db',
    FIREBASE_STORAGE_BUCKET: 'custom-erp-override.firebasestorage.app',
  });
  assert.equal(adminOverride.admin.projectId, 'custom-erp-override');
  assert.equal(adminOverride.admin.firestoreDatabaseId, 'custom-erp-db');
  assert.equal(adminOverride.admin.storageBucket, 'custom-erp-override.firebasestorage.app');

  // 4. Secondary VITE_FIREBASE_* fallback env overrides work in Admin config when FIREBASE_* is blank
  const viteEnvOverride = runProbe({
    VITE_FIREBASE_PROJECT_ID: 'vite-override-proj',
    VITE_FIREBASE_DATABASE_ID: 'vite-override-db',
  });
  assert.equal(viteEnvOverride.admin.projectId, 'vite-override-proj');
  assert.equal(viteEnvOverride.admin.firestoreDatabaseId, 'vite-override-db');
  assert.equal(viteEnvOverride.admin.storageBucket, 'vite-override-proj.firebasestorage.app');
});

class GateBMockFirestore {
  public readonly cols = new Map<string, Map<string, Record<string, unknown>>>();
  public readonly readCounts = new Map<string, number>();
  public readonly limitCalls = new Map<string, number>();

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

  public countDocs(col: string): number {
    return this.getCol(col).size;
  }

  public docRef(colName: string, docId: string) {
    return {
      id: docId,
      path: `${colName}/${docId}`,
      get: async () => {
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
    const buildSnap = (cursorId?: string, limitCount?: number) => {
      this.readCounts.set(colName, (this.readCounts.get(colName) || 0) + 1);
      let all = Array.from(this.getCol(colName).entries()).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0
      );
      if (cursorId !== undefined) {
        const idx = all.findIndex(([id]) => id === cursorId);
        all = idx >= 0 ? all.slice(idx + 1) : [];
      }
      const sliced = typeof limitCount === 'number' ? all.slice(0, limitCount) : all;
      const docs = sliced.map(([id, data]) => ({
        id,
        exists: true,
        ref: { path: `${colName}/${id}`, id },
        data: () => structuredClone(data),
      }));
      return {
        empty: docs.length === 0,
        size: docs.length,
        docs,
        forEach: (cb: (d: { id: string; data: () => Record<string, unknown> }) => void) => {
          for (const docItem of docs) {
            cb(docItem);
          }
        },
      };
    };
    const makeQuery = (state: { cursorId?: string; limitN?: number }) => {
      const q: Record<string, unknown> = {
        get: async () => buildSnap(state.cursorId, state.limitN),
      };
      q.orderBy = () => makeQuery(state);
      q.startAfter = (cursor: unknown) => {
        const cursorId =
          typeof cursor === 'string'
            ? cursor
            : cursor && typeof cursor === 'object' && 'id' in cursor
              ? String((cursor as { id: string }).id)
              : undefined;
        return makeQuery({ ...state, cursorId });
      };
      q.limit = (n: number) => {
        this.limitCalls.set(colName, n);
        return makeQuery({ ...state, limitN: n });
      };
      return q;
    };
    return {
      ...makeQuery({}),
      doc: (docId: string) => this.docRef(colName, docId),
    };
  }

  public batch() {
    const ops: Array<() => void> = [];
    return {
      set: (
        ref: ReturnType<GateBMockFirestore['docRef']>,
        data: Record<string, unknown>,
        opts?: { merge?: boolean }
      ) => {
        ops.push(() => {
          const [col, id] = ref.path.split('/');
          const map = this.getCol(col);
          const prev = opts?.merge ? map.get(id) ?? {} : {};
          map.set(id, structuredClone({ ...prev, ...data }));
        });
      },
      delete: (ref: ReturnType<GateBMockFirestore['docRef']>) => {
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

test('Gate B Task 1-3: Cookie-backed reload restoration, CSRF enforcement, and server-session cloudSync/hasActiveApiSession without Firebase client auth', async () => {
  const store = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(store, phase03Store);
  const cscStore = new CscStore();
  const financeStore = new FinanceStore(store, phase03Store, erpStore);
  const reportStore = new ReportStore();
  const phase08Store = new Phase08Store(store, phase03Store, erpStore, financeStore, reportStore, {
    cscStore,
  });

  const adm = store.findUserByUserId('MC2627110001')!;
  adm.passwordHash = hashPassword('GateBAdmin!2026');
  adm.mustChangePassword = false;
  adm.passwordMigrationRequired = false;
  adm.isFirstLogin = false;

  const app = createApp(store, {
    phase03Store,
    erpStore,
    cscStore,
    financeStore,
    reportStore,
    phase08Store,
    enableRateLimit: false,
  });
  const srv = http.createServer(app);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

  try {
    const login = await performFourLayerLogin(baseUrl, store, 'MC2627110001', 'GateBAdmin!2026', {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/131.0',
      deviceName: 'GateB Primary Counter',
    });
    const cookieHeader = `mun_session=${encodeURIComponent(login.cookies.mun_session)}; mun_csrf=${encodeURIComponent(login.cookies.mun_csrf)}`;

    // 1. Cookie-only reload restoration (no Bearer token, no Firebase Client Auth)
    const statusRes = await fetch(`${baseUrl}/api/auth/session-status`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(statusRes.status, 200);
    const statusBody = (await statusRes.json()) as any;
    assert.equal(statusBody.data.authenticated, true);
    assert.equal(statusBody.data.user.userId, 'MC2627110001');
    assert.equal(statusBody.data.accessToken, null, 'HttpOnly session token must never leak on session-status');
    assert.ok(statusBody.data.csrfToken, 'session-status must restore csrfToken for cookie sessions');

    // 1b. Self-heal missing mun_csrf cookie during cookie-only session restoration
    const sessionOnlyCookie = `mun_session=${encodeURIComponent(login.cookies.mun_session)}`;
    const healRes = await fetch(`${baseUrl}/api/auth/session-status`, {
      headers: { Cookie: sessionOnlyCookie },
    });
    assert.equal(healRes.status, 200);
    const healBody = (await healRes.json()) as any;
    assert.equal(healBody.data.authenticated, true);
    assert.equal(healBody.data.accessToken, null);
    assert.ok(healBody.data.csrfToken, 'session-status must regenerate csrfToken when mun_csrf cookie is absent');
    const setCookies = healRes.headers.getSetCookie ? healRes.headers.getSetCookie() : [];
    assert.ok(
      setCookies.some((c) => c.startsWith('mun_csrf=') && c.includes(encodeURIComponent(healBody.data.csrfToken))),
      'session-status must re-issue mun_csrf Set-Cookie when self-healing CSRF'
    );
    const healedPostRes = await fetch(`${baseUrl}/api/erp/customers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `mun_session=${encodeURIComponent(login.cookies.mun_session)}; mun_csrf=${encodeURIComponent(healBody.data.csrfToken)}`,
        'X-CSRF-Token': healBody.data.csrfToken,
      },
      body: JSON.stringify({
        fullName: 'Healed CSRF Citizen',
        mobile: '9830011224',
        village: 'Domkal',
        district: 'Murshidabad',
        pinCode: '742406',
      }),
    });
    assert.notEqual(healedPostRes.status, 403, 'Self-healed CSRF token must authorize state-changing POSTs');

    // 2. Protected GET route works with cookie only
    const custListRes = await fetch(`${baseUrl}/api/erp/customers`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(custListRes.status, 200);

    // 3. CSRF enforcement on cookie-backed state-changing requests
    const missingCsrfRes = await fetch(`${baseUrl}/api/erp/customers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookieHeader,
      },
      body: JSON.stringify({
        fullName: 'CSRF Check Customer',
        mobile: '9830011223',
        village: 'Domkal',
        district: 'Murshidabad',
        pinCode: '742406',
      }),
    });
    assert.equal(missingCsrfRes.status, 403);

    const unauthCustRes = await fetch(`${baseUrl}/api/erp/customers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fullName: 'Blocked', mobile: '9830011223', village: 'Domkal' }),
    });
    assert.equal(unauthCustRes.status, 401);

    // 4. Frontend hasActiveApiSession() and initCloudSyncMonitor() work with null bearer token & null Firebase Client Auth
    setAuthToken(null);
    setActiveServerApiSession({ authenticated: false });
    assert.equal(hasActiveApiSession(), false);
    assert.throws(() => assertAuthenticatedApiSession('save record'), /\[unauthenticated\]/);

    const profile = makeUserProfile({ userId: 'MC2627110001', firebaseUid: undefined });
    initCloudSyncMonitor(profile);
    assert.equal(hasActiveApiSession(), true);
    assert.equal(getAuthToken(), null);

    const snap = getCloudSyncSnapshot();
    assert.equal(snap.appAuthenticated, true);
    assert.equal(snap.sessionUserId, 'MC2627110001');
    assert.equal(snap.userUid, 'MC2627110001');
    assert.equal(snap.emailVerified, true);
    assert.equal(snap.authMode, 'verified');
    assert.equal(resolveCloudSessionUid(snap, profile), 'MC2627110001');

    // connectCloudDatabaseInteractive with unconfigured/absent client auth must NOT wipe active server session UID
    await connectCloudDatabaseInteractive(profile).catch(() => null);
    const snapAfterProbe = getCloudSyncSnapshot();
    assert.equal(snapAfterProbe.sessionUserId, 'MC2627110001');
    assert.equal(snapAfterProbe.userUid, 'MC2627110001');

    // Explicit logout resets session state cleanly
    initCloudSyncMonitor(null);
    assert.equal(hasActiveApiSession(), false);
    assert.equal(getCloudSyncSnapshot().sessionUserId, null);
  } finally {
    initCloudSyncMonitor(null);
    setActiveServerApiSession({ authenticated: false });
    setAuthToken(null);
    setCsrfToken(null);
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('Gate B Task 4-5: Non-blocking PENDING_VERIFICATION device handling vs enforced REVOKED/SUSPICIOUS lock and preserved 3-layer login + TOTP status', async () => {
  const store = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(store, phase03Store);
  const cscStore = new CscStore();
  const financeStore = new FinanceStore(store, phase03Store, erpStore);
  const reportStore = new ReportStore();
  const phase08Store = new Phase08Store(store, phase03Store, erpStore, financeStore, reportStore, {
    cscStore,
  });

  const adm = store.findUserByUserId('MC2627110001')!;
  adm.passwordHash = hashPassword('GateBDevice!2026');
  adm.mustChangePassword = false;
  adm.passwordMigrationRequired = false;
  adm.isFirstLogin = false;

  const app = createApp(store, {
    phase03Store,
    erpStore,
    cscStore,
    financeStore,
    reportStore,
    phase08Store,
    enableRateLimit: false,
  });
  const srv = http.createServer(app);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

  try {
    const cfgRes = await fetch(`${baseUrl}/api/auth/config`);
    assert.equal(cfgRes.status, 200);
    const cfgBody = (await cfgRes.json()) as any;
    assert.equal(cfgBody.data.authMode, '4-layer-sequential');

    const login = await performFourLayerLogin(baseUrl, store, 'MC2627110001', 'GateBDevice!2026', {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/131.0',
      deviceName: 'Device Policy PC',
    });
    const cookieHeader = `mun_session=${encodeURIComponent(login.cookies.mun_session)}; mun_csrf=${encodeURIComponent(login.cookies.mun_csrf)}`;
    const deviceId = login.verifyData.device.deviceId as string;
    const regDevice = phase08Store.registeredDevices.get(`MC2627110001:${deviceId}`)!;
    assert.ok(regDevice, 'Device record must exist under composite userId:deviceId key');

    // 1. Legacy PENDING_VERIFICATION status MUST NOT block session-status, refresh, or protected routes
    regDevice.verificationStatus = 'PENDING_VERIFICATION';
    const pendingStatusRes = await fetch(`${baseUrl}/api/auth/session-status`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(pendingStatusRes.status, 200);
    const pendingStatusBody = (await pendingStatusRes.json()) as any;
    assert.equal(pendingStatusBody.data.authenticated, true);

    const pendingCustRes = await fetch(`${baseUrl}/api/erp/customers`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(pendingCustRes.status, 200);

    // TOTP management status remains reachable post-login
    const totpStatusRes = await fetch(`${baseUrl}/api/auth/totp/status`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(totpStatusRes.status, 200);

    // 2. Re-touch auto-trusts PENDING_VERIFICATION without clobbering REVOKED
    phase08Store.registerOrTouchDevice({
      userId: 'MC2627110001',
      deviceId,
      deviceName: 'Device Policy PC',
      browserInfo: 'Chrome 131',
      osInfo: 'Windows',
      ipAddress: '127.0.0.1',
    });
    assert.equal(regDevice.verificationStatus, 'TRUSTED');

    // 3. Explicit REVOKED lock remains strictly enforced on session-status, protected routes, and re-touch
    regDevice.verificationStatus = 'REVOKED';
    phase08Store.registerOrTouchDevice({
      userId: 'MC2627110001',
      deviceId,
      deviceName: 'Device Policy PC',
      browserInfo: 'Chrome 131',
      osInfo: 'Windows',
      ipAddress: '127.0.0.1',
    });
    assert.equal(regDevice.verificationStatus, 'REVOKED');

    const revokedStatusRes = await fetch(`${baseUrl}/api/auth/session-status`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(revokedStatusRes.status, 200);
    const revokedStatusBody = (await revokedStatusRes.json()) as any;
    assert.equal(revokedStatusBody.data.authenticated, false);
    assert.equal(revokedStatusBody.data.reason, 'REVOKED_DEVICE');

    const revokedCustRes = await fetch(`${baseUrl}/api/erp/customers`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(revokedCustRes.status, 401);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('Gate B Task 6-8: Non-blocking health endpoints, bounded deferred/lazy Firestore hydration without deleting deferred archives, and visible Promise.allSettled/ERP session wiring', async () => {
  const mockDb = new GateBMockFirestore();
  setFirestoreTestAdapter(mockDb as unknown as Firestore);

  const root = process.cwd();
  const store = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(store, phase03Store);
  const cscStore = new CscStore();
  const annapurnaStore = new AnnapurnaStore();
  const financeStore = new FinanceStore(store, phase03Store, erpStore);
  const reportStore = new ReportStore();
  const qaStore = new QaStore();
  const phase08Store = new Phase08Store(store, phase03Store, erpStore, financeStore, reportStore, {
    cscStore,
    annapurnaStore,
    qaStore,
  });
  const bundle: StoreBundle = {
    securityStore: store,
    phase03Store,
    erpStore,
    cscStore,
    annapurnaStore,
    financeStore,
    reportStore,
    phase08Store,
    qaStore,
  };

  // Seed core customer record + deferred lazy records in mock Firestore
  mockDb.setDocRaw('erp_customers', 'MCC-2026-27-000901', {
    id: 901,
    customerId: 'MCC-2026-27-000901',
    fullName: 'Hydrated Citizen',
    mobile: '9830099887',
    village: 'Juginda',
    district: 'Murshidabad',
    pinCode: '742406',
    status: 'Active',
    createdBy: 'MC2627110001',
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
  });
  mockDb.setDocRaw('reportArchiveBlobs', 'ARC-BLOB-1', {
    archiveCode: 'ARC-1',
    mimeType: 'application/pdf',
    base64: Buffer.from('PDF-ARCHIVE').toString('base64'),
  });
  mockDb.setDocRaw('phase08_backup_bundles', 'BAK-1', {
    backupCode: 'BAK-1',
    sha256: 'abc123',
    bundleJson: '{}',
  });
  mockDb.setDocRaw('qaTestCases', 'TC-GATEB-01', {
    caseCode: 'TC-GATEB-01',
    title: 'Sample QA Item',
  });

  try {
    // 1. Health endpoints respond immediately without waiting for cold-start Firestore reads
    const app = createApp(store, {
      phase03Store,
      erpStore,
      cscStore,
      annapurnaStore,
      financeStore,
      reportStore,
      phase08Store,
      qaStore,
      enableRateLimit: false,
    });
    const srv = http.createServer(app);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    try {
      const guardedCols = [
        'erp_customers',
        'applications',
        'payments',
        'financeVouchers',
        'reportArchiveBlobs',
        'phase08_backup_bundles',
        'qaTestCases',
      ];
      const beforeByCol = new Map(guardedCols.map((c) => [c, mockDb.readCounts.get(c) || 0]));
      for (const healthPath of ['/api/health', '/api/v1/health', '/api/system/health']) {
        const res = await fetch(`${baseUrl}${healthPath}`);
        assert.equal(res.status, 200, `${healthPath} must return 200`);
      }
      for (const c of guardedCols) {
        assert.equal(
          mockDb.readCounts.get(c) || 0,
          beforeByCol.get(c) || 0,
          `Health probes must not trigger 93-collection or deferred hydration read on ${c}`
        );
      }
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }

    // 2. Eager hydration with includeDeferredArchives: false loads core ERP data and skips lazy groups
    const eagerOk = await hydrateAllStoresFromFirestore(bundle, {
      includeDeferredArchives: false,
      concurrency: 6,
    });
    assert.equal(eagerOk, true);
    assert.ok(erpStore.customers.some((c) => c.customerId === 'MCC-2026-27-000901'));
    assert.equal(isLazyGroupHydrated(bundle, 'report_blobs'), false);
    assert.equal(isLazyGroupHydrated(bundle, 'backup_bundles'), false);
    assert.equal(isLazyGroupHydrated(bundle, 'qa_registry'), false);
    assert.equal(mockDb.readCounts.get('reportArchiveBlobs') || 0, 0);
    assert.equal(mockDb.readCounts.get('phase08_backup_bundles') || 0, 0);
    assert.equal(mockDb.readCounts.get('qaTestCases') || 0, 0);

    // Committing reports/phase08 domains before lazy hydration MUST NOT delete deferred archive/backup collections
    await commitDomainToFirestore('reports', bundle);
    await commitDomainToFirestore('phase08', bundle);
    assert.equal(mockDb.countDocs('reportArchiveBlobs'), 1);
    assert.equal(mockDb.countDocs('phase08_backup_bundles'), 1);

    // 3. On-demand lazy hydration applies bounded pagination page size by default and respects explicit maxDocsPerCollection
    await hydrateLazyGroupFromFirestore(bundle, 'report_blobs');
    assert.equal(
      mockDb.limitCalls.get('reportArchiveBlobs'),
      500,
      'Lazy hydration must apply bounded pagination page size (DEFAULT_COLLECTION_PAGE_SIZE = 500) when maxDocsPerCollection is omitted'
    );
    await hydrateLazyGroupFromFirestore(bundle, 'backup_bundles', { maxDocsPerCollection: 10 });
    await hydrateLazyGroupFromFirestore(bundle, 'qa_registry', { maxDocsPerCollection: 10 });
    assert.equal(isLazyGroupHydrated(bundle, 'report_blobs'), true);
    assert.equal(isLazyGroupHydrated(bundle, 'backup_bundles'), true);
    assert.equal(isLazyGroupHydrated(bundle, 'qa_registry'), true);
    assert.ok((mockDb.readCounts.get('reportArchiveBlobs') || 0) >= 1);
    assert.ok((mockDb.readCounts.get('phase08_backup_bundles') || 0) >= 1);
    assert.ok((mockDb.readCounts.get('qaTestCases') || 0) >= 1);

    const serverAppSrc = fs.readFileSync(path.join(root, 'server/app.ts'), 'utf8');
    assert.ok(
      serverAppSrc.includes('await hydrateLazyGroupFromFirestore(storeBundle, group)'),
      'server/app.ts ensureLazyGroupHydrated must delegate to paginated hydrateLazyGroupFromFirestore without silent truncation'
    );

    // 4. Frontend source checks: Promise.allSettled failures are surfaced visibly, and no ERP/report module gates on cloudSync.userUid
    const appSrc = fs.readFileSync(path.join(root, 'frontend/App.tsx'), 'utf8');
    assert.ok(appSrc.includes('workspaceLoadError'));
    assert.ok(appSrc.includes('role="alert"'));
    assert.ok(appSrc.includes('Workspace Sync Alert:'));

    const apptSrc = fs.readFileSync(
      path.join(root, 'frontend/pages/erp/AppointmentsWorkspacePage.tsx'),
      'utf8'
    );
    assert.ok(
      apptSrc.includes('Appointments Lookup Load Issue'),
      'AppointmentsWorkspacePage must surface rejected Promise.allSettled lookups'
    );

    const dashSrc = fs.readFileSync(path.join(root, 'frontend/pages/DashboardPage.tsx'), 'utf8');
    assert.ok(
      dashSrc.includes('Dashboard Refresh Partial Error'),
      'DashboardPage handleRefresh must surface rejected Promise.allSettled refresh failures'
    );

    const erpPages = [
      'frontend/pages/erp/CustomersCrmPage.tsx',
      'frontend/pages/erp/ServicesCatalogPage.tsx',
      'frontend/pages/erp/ApplicationsWorkspacePage.tsx',
      'frontend/pages/erp/FinancialLedgerPage.tsx',
      'frontend/pages/erp/ProductsInventoryPage.tsx',
      'frontend/pages/erp/PayrollEmployeesPage.tsx',
      'frontend/pages/erp/BillsReceiptsPage.tsx',
      'frontend/pages/erp/AppointmentsWorkspacePage.tsx',
      'frontend/pages/master-settings/MasterSettingsHub.tsx',
      'frontend/pages/ReportsPage.tsx',
      'frontend/pages/reports/ScheduledReportsPage.tsx',
      'frontend/pages/reports/ReportArchiveAuditPage.tsx',
      'frontend/pages/reports/CustomReportBuilderPage.tsx',
    ];
    for (const rel of erpPages) {
      const content = fs.readFileSync(path.join(root, rel), 'utf8');
      assert.equal(
        content.includes('cloudSync.userUid'),
        false,
        `${rel} must not depend on cloudSync.userUid`
      );
    }
  } finally {
    setFirestoreTestAdapter(null);
  }
});
