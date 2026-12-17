import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { AddressInfo } from 'node:net';

import {
  assertAllowedStorageFolder,
  clearActiveCloudUserContext,
  resolveFirestoreListenerScope,
  setActiveCloudUserContext,
} from '../frontend/services/firestoreAccess';
import { isBootstrappedAdminIdentity } from '../frontend/services/clientAuth';
import { resolveCanonicalCoreProfile } from '../frontend/services/cloudSync';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';

const LEGACY_EMAILS = [
  'muncomputer2019@gmail.com',
  'muncomputer786@gmail.com',
  'mamunreja335@gmail.com',
  'maishamart514@gmail.com',
  'mamunreja05@gmail.com',
  'mamunreja861@gmail.com',
];
const LEGACY_ADMIN_UID = '1ftA1pw2Q5b1wxciGoSsNUqQPmF2';

test('Phase 5 Task 1: Legacy unauthorized emails and UID privileges are stripped from active runtime code', () => {
  for (const email of LEGACY_EMAILS) {
    assert.equal(
      isBootstrappedAdminIdentity(LEGACY_ADMIN_UID, email),
      false,
      `Legacy email ${email} must NOT receive admin bootstrap privilege`
    );
    assert.equal(
      resolveCanonicalCoreProfile(LEGACY_ADMIN_UID, email, null),
      null,
      `Legacy email ${email} must NOT resolve a canonical core profile`
    );
  }
  assert.equal(isBootstrappedAdminIdentity('admin-uid', 'sarminakhatun482@gmail.com'), true);
  assert.equal(isBootstrappedAdminIdentity('mgr-uid', 'mamunreja482@gmail.com'), false);

  const root = process.cwd();
  const activeAuthAndAccessFiles = [
    'server/app.ts',
    'server/authRoutes.ts',
    'server/securityStore.ts',
    'frontend/services/clientAuth.ts',
    'frontend/services/cloudSync.ts',
    'frontend/services/usersFirestore.ts',
    'frontend/services/firestoreAccess.ts',
    'frontend/services/masterSettingsFirestore.ts',
  ];

  for (const rel of activeAuthAndAccessFiles) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.equal(
      src.includes(LEGACY_ADMIN_UID),
      false,
      `${rel} must not contain legacy hardcoded admin UID`
    );
    for (const email of LEGACY_EMAILS) {
      assert.equal(
        src.toLowerCase().includes(email),
        false,
        `${rel} must not contain legacy email ${email}`
      );
    }
  }
});

test('Phase 5 Task 3: Role-based Firestore listener scopes restrict STAFF/CUSTOMER and preserve valid workflows', () => {
  clearActiveCloudUserContext();

  // Unauthenticated or non-ACTIVE users are denied all listeners
  assert.equal(resolveFirestoreListenerScope('customers', { role: 'STAFF', status: 'PENDING', uid: 'u1' }).allowed, false);
  assert.equal(resolveFirestoreListenerScope('customers', { role: null, status: 'ACTIVE', uid: 'u1' }).allowed, false);

  // ADMIN gets full team + integrations + backup access
  const adminOpts = { role: 'ADMIN' as const, status: 'ACTIVE' as const, uid: 'uid-admin' };
  assert.deepEqual(resolveFirestoreListenerScope('users', adminOpts), { allowed: true, scope: 'ALL' });
  assert.deepEqual(resolveFirestoreListenerScope('settings_integrations', adminOpts), { allowed: true, scope: 'ALL' });
  assert.deepEqual(resolveFirestoreListenerScope('systemBackups', adminOpts), { allowed: true, scope: 'ALL' });
  assert.deepEqual(resolveFirestoreListenerScope('employees', adminOpts), { allowed: true, scope: 'ALL' });
  assert.deepEqual(resolveFirestoreListenerScope('financeAccounts', adminOpts), { allowed: true, scope: 'ALL' });
  assert.deepEqual(resolveFirestoreListenerScope('user_self', adminOpts), {
    allowed: true,
    scope: 'SELF_UID',
    filterValue: 'uid-admin',
  });

  // MANAGER gets management + finance + payroll + users access, but NOT settings_integrations or systemBackups
  const mgrOpts = { role: 'MANAGER' as const, status: 'ACTIVE' as const, uid: 'uid-mgr' };
  assert.deepEqual(resolveFirestoreListenerScope('users', mgrOpts), { allowed: true, scope: 'ALL' });
  assert.deepEqual(resolveFirestoreListenerScope('employees', mgrOpts), { allowed: true, scope: 'ALL' });
  assert.deepEqual(resolveFirestoreListenerScope('payrollRuns', mgrOpts), { allowed: true, scope: 'ALL' });
  assert.deepEqual(resolveFirestoreListenerScope('financeVouchers', mgrOpts), { allowed: true, scope: 'ALL' });
  assert.equal(resolveFirestoreListenerScope('settings_integrations', mgrOpts).allowed, false);
  assert.equal(resolveFirestoreListenerScope('systemBackups', mgrOpts).allowed, false);

  // STAFF is blocked from users, finance engine, payroll, expenses, audit/security logs, and backups
  const staffOpts = { role: 'STAFF' as const, status: 'ACTIVE' as const, uid: 'uid-staff-42' };
  for (const denied of [
    'users',
    'employees',
    'payrollRuns',
    'expenses',
    'financeAccounts',
    'financeVouchers',
    'financePeriods',
    'pnbCspLedger',
    'financeSuppliers',
    'financeSupplierBills',
    'financeBankStatements',
    'financeAssetsLoans',
    'financeVaultDocs',
    'financeFraudAlerts',
    'settings_integrations',
    'securityLogs',
    'auditLogs',
    'systemBackups',
    'reportTemplates',
  ] as const) {
    const scope = resolveFirestoreListenerScope(denied, staffOpts);
    assert.equal(scope.allowed, false, `STAFF must be blocked from ${denied}`);
    assert.equal(scope.scope, 'NONE');
  }

  // STAFF receives owner-scoped CREATED_BY_UID filter on payments, refunds, dailyCashClosings, income, attendance, financeTasks
  for (const ownerScoped of [
    'payments',
    'refunds',
    'dailyCashClosings',
    'income',
    'attendance',
    'financeTasks',
  ] as const) {
    assert.deepEqual(resolveFirestoreListenerScope(ownerScoped, staffOpts), {
      allowed: true,
      scope: 'CREATED_BY_UID',
      filterField: 'createdByUid',
      filterValue: 'uid-staff-42',
    });
  }

  // STAFF preserves operational CRM/Application/Appointment/CSC workflows
  for (const operational of [
    'customers',
    'applications',
    'cscOrders',
    'appointments',
    'services',
    'products',
  ] as const) {
    assert.deepEqual(resolveFirestoreListenerScope(operational, staffOpts), {
      allowed: true,
      scope: 'ALL',
    });
  }

  // CUSTOMER gets strictly UID-scoped access only on customer portal collections + public catalogs
  const custOpts = { role: 'CUSTOMER' as const, status: 'ACTIVE' as const, uid: 'uid-cust-99' };
  assert.deepEqual(resolveFirestoreListenerScope('cscOrders', custOpts), {
    allowed: true,
    scope: 'CUSTOMER_UID',
    filterField: 'customerUid',
    filterValue: 'uid-cust-99',
  });
  assert.deepEqual(resolveFirestoreListenerScope('appointments', custOpts), {
    allowed: true,
    scope: 'CREATED_BY_UID',
    filterField: 'createdByUid',
    filterValue: 'uid-cust-99',
  });
  assert.deepEqual(resolveFirestoreListenerScope('services', custOpts), {
    allowed: true,
    scope: 'ALL',
  });
  for (const staffOnly of ['customers', 'applications', 'users', 'employees', 'financeAccounts'] as const) {
    assert.equal(resolveFirestoreListenerScope(staffOnly, custOpts).allowed, false);
  }

  // Active context fallback works seamlessly and clears cleanly
  setActiveCloudUserContext({ role: 'STAFF', status: 'ACTIVE', uid: 'ctx-staff' });
  assert.deepEqual(resolveFirestoreListenerScope('payments'), {
    allowed: true,
    scope: 'CREATED_BY_UID',
    filterField: 'createdByUid',
    filterValue: 'ctx-staff',
  });
  clearActiveCloudUserContext();
  assert.equal(resolveFirestoreListenerScope('payments').allowed, false);
});

test('Phase 5 Task 4: Frontend does not access secret-bearing masterSettings/overview or VITE_FAST2SMS keys', () => {
  const root = process.cwd();
  const walkFiles = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(...walkFiles(full));
      } else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) {
        out.push(full);
      }
    }
    return out;
  };

  const frontendFiles = walkFiles(path.join(root, 'frontend'));
  for (const filePath of frontendFiles) {
    const rel = path.relative(root, filePath);
    const content = fs.readFileSync(filePath, 'utf8');
    assert.equal(
      content.includes('VITE_FAST2SMS'),
      false,
      `${rel} must never reference VITE_FAST2SMS_API_KEY in browser code`
    );
    assert.equal(
      /doc\s*\([^)]*['"]masterSettings['"]\s*,\s*['"]overview['"]/.test(content),
      false,
      `${rel} must not access secret-bearing Firestore doc masterSettings/overview`
    );
    assert.equal(
      /fetch\s*\([^)]*fast2sms\.com/i.test(content),
      false,
      `${rel} must not call Fast2SMS directly from the browser`
    );
  }
});

test('Phase 5 Tasks 2, 4, 5, 6: Legacy Firebase/SMS routes return 410 Gone, overview RBAC enforced, and storage upload fails closed', async () => {
  const { createTestUser, performFourLayerLogin } = await import('./testAuthHelper');
  const store = new SecurityStore();

  const app = createApp(store, {
    enableRateLimit: false,
  });
  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

  try {
    const postJson = async (endpoint: string, body: unknown, headers: Record<string, string> = {}) => {
      const resp = await fetch(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
      const json = (await resp.json().catch(() => null)) as Record<string, any> | null;
      return { status: resp.status, json };
    };

    // 1. Removed Firebase Session Bridge returns 410 Gone cleanly across all inputs
    for (const tok of ['tok-legacy-admin', 'tok-unprovisioned', 'tok-verified-core-admin']) {
      const res = await postJson('/api/auth/firebase-session', { firebaseIdToken: tok });
      assert.equal(res.status, 410);
    }

    // 2. Removed /api/sms/send-login-otp client relay returns 410 Gone cleanly
    const smsRes = await postJson('/api/sms/send-login-otp', {
      mobile: '9735407045',
      otp: '482913',
      purpose: 'LOGIN_OTP',
    });
    assert.equal(smsRes.status, 410);

    // 3. Authenticate Admin and Staff through mandatory 4-layer login
    const adminLogin = await performFourLayerLogin(baseUrl, store, 'MC2627110001', '8101352105');
    const staffCreated = await createTestUser(baseUrl, adminLogin.cookies, { role: 'STAFF' });
    const staffLogin = await performFourLayerLogin(baseUrl, store, staffCreated.userId, staffCreated.password);

    const adminCookieHeader = Object.entries(adminLogin.cookies)
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('; ');
    const staffCookieHeader = Object.entries(staffLogin.cookies)
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('; ');

    // 4. Protected GET /api/master-settings/overview enforces auth & reveals zero Fast2SMS keys
    const unauthOverview = await fetch(`${baseUrl}/api/master-settings/overview`);
    assert.equal(unauthOverview.status, 401);

    const staffOverview = await fetch(`${baseUrl}/api/master-settings/overview`, {
      headers: { Cookie: staffCookieHeader },
    });
    assert.equal(staffOverview.status, 200);
    const staffOverviewText = await staffOverview.text();
    assert.equal(staffOverviewText.toLowerCase().includes('apikey'), false);

    // 5. Storage folder validator & backend /api/erp/storage/upload RBAC
    assert.equal(assertAllowedStorageFolder('customers/MCC-1'), 'customers/MCC-1');
    assert.throws(() => assertAllowedStorageFolder('arbitraryRoot/file'), /not permitted/i);

    const samplePngBase64 = Buffer.from('fake-png-content').toString('base64');

    const staffFinanceUpload = await postJson(
      '/api/erp/storage/upload',
      {
        base64: samplePngBase64,
        folder: 'financeAttachments/VCH-1',
        fileName: 'statement.png',
        contentType: 'image/png',
        imageOnly: true,
      },
      { Cookie: staffCookieHeader, 'X-CSRF-Token': staffLogin.cookies.mun_csrf }
    );
    assert.equal(staffFinanceUpload.status, 403);

    const staffCustomerPhotoUpload = await postJson(
      '/api/erp/storage/upload',
      {
        base64: samplePngBase64,
        folder: 'customers/MCC-2627-0001',
        fileName: 'photo.png',
        contentType: 'image/png',
        imageOnly: true,
      },
      { Cookie: staffCookieHeader, 'X-CSRF-Token': staffLogin.cookies.mun_csrf }
    );
    assert.equal(staffCustomerPhotoUpload.status, 503);
    assert.equal(staffCustomerPhotoUpload.json?.data?.code, 'STORAGE_NOT_ENABLED');

    const adminCompanyAssetUpload = await postJson(
      '/api/erp/storage/upload',
      {
        base64: samplePngBase64,
        folder: 'companyAssets',
        fileName: 'logo.png',
        contentType: 'image/png',
        imageOnly: true,
      },
      { Cookie: adminCookieHeader, 'X-CSRF-Token': adminLogin.cookies.mun_csrf }
    );
    assert.equal(adminCompanyAssetUpload.status, 503);
    assert.equal(adminCompanyAssetUpload.json?.data?.code, 'STORAGE_NOT_ENABLED');
    assert.equal(
      fs.existsSync(path.resolve(process.cwd(), 'storage', 'uploads')),
      false,
      'Local disk fallback storage directory must never be created'
    );
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});
