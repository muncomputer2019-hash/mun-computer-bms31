import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { AddressInfo } from 'node:net';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store } from '../server/phase03Store';
import { ErpStore } from '../server/erpStore';
import { FinanceStore } from '../server/finance/financeStore';
import { ReportStore } from '../server/reports/reportStore';
import { Phase08Store } from '../server/phase08/phase08Store';
import { createTestUser, performFourLayerLogin, postJson, seedLegacyTestUser } from './testAuthHelper';

const MASTER_ADMIN_UID = 'Tdzhlv7hycUNYItrcI9G0nAWf112';
const MASTER_ADMIN_EMAIL = 'sarminakhatun482@gmail.com';
const MANAGER_UID = 'fVhllWK74PaSS8Hr6ZzSltsx0Az2';
const MANAGER_EMAIL = 'mamunreja482@gmail.com';
const LEGACY_UID = '1ftA1pw2Q5b1wxciGoSsNUqQPmF2';
const LEGACY_EMAILS = [
  'muncomputer2019@gmail.com',
  'muncomputer786@gmail.com',
  'mamunreja335@gmail.com',
  'mamunreja324@gmail.com',
  'maishamart514@gmail.com',
  'mamunreja05@gmail.com',
  'mamunreja861@gmail.com',
];

async function reqApi(
  baseUrl: string,
  method: string,
  urlPath: string,
  body?: unknown,
  cookies: Record<string, string> = {}
) {
  const cookieHeader = Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      ...(cookies.mun_csrf ? { 'X-CSRF-Token': cookies.mun_csrf } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, text, json };
}

function createIsolatedHarness() {
  const store = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(store, phase03Store);
  const financeStore = new FinanceStore(store, phase03Store, erpStore);
  const reportStore = new ReportStore();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mun-phase12-test-'));
  const phase08Store = new Phase08Store(store, phase03Store, erpStore, financeStore, reportStore, {
    primaryBackupDir: path.join(tmpRoot, 'primary'),
    secondaryBackupDir: path.join(tmpRoot, 'secondary'),
  });

  const tokenDirectory = new Map<
    string,
    { uid: string; email?: string; emailVerified: boolean }
  >([
    ['fb-master-verified', { uid: MASTER_ADMIN_UID, email: MASTER_ADMIN_EMAIL, emailVerified: true }],
    ['fb-master-unverified', { uid: MASTER_ADMIN_UID, email: MASTER_ADMIN_EMAIL, emailVerified: false }],
    ['fb-manager-verified', { uid: MANAGER_UID, email: MANAGER_EMAIL, emailVerified: true }],
    ['fb-manager-unverified', { uid: MANAGER_UID, email: MANAGER_EMAIL, emailVerified: false }],
    ['fb-legacy-uid', { uid: LEGACY_UID, email: 'muncomputer2019@gmail.com', emailVerified: true }],
    ['fb-unknown-signed-in', { uid: 'uid-random-unprovisioned', email: 'stranger@gmail.com', emailVerified: true }],
  ]);

  const app = createApp(store, {
    enableRateLimit: false,
    enableReportScheduler: false,
    enableBackupScheduler: false,
    phase03Store,
    erpStore,
    financeStore,
    reportStore,
    phase08Store,
    verifyFirebaseToken: async (idToken: string) => tokenDirectory.get(idToken) ?? null,
    fetchFirestoreUserDoc: async () => null,
  });
  const server = http.createServer(app);
  return { store, phase03Store, erpStore, financeStore, reportStore, phase08Store, tmpRoot, server };
}

test('Phase 12 Rules Audit: DRAFT_firestore.rules enforces pinned identities, zero legacy grants, ESLint compliance, and strict backend-only lockouts', () => {
  const root = process.cwd();
  const draftRules = fs.readFileSync(path.join(root, 'DRAFT_firestore.rules'), 'utf8');
  const draftStorage = fs.readFileSync(path.join(root, 'DRAFT_storage.rules'), 'utf8');

  // 1. Verify ESLint @firebase/eslint-plugin-security-rules validation passes cleanly
  execFileSync('npx', ['eslint', 'DRAFT_firestore.rules'], { cwd: root, stdio: 'pipe' });

  // 2. Verify pinned Master Admin and Manager identities, and absence of legacy UIDs/emails
  assert.ok(draftRules.includes(`request.auth.uid == '${MASTER_ADMIN_UID}'`));
  assert.ok(draftRules.includes(`authEmailLower() == '${MASTER_ADMIN_EMAIL}'`));
  assert.ok(draftRules.includes(`request.auth.uid == '${MANAGER_UID}'`));
  assert.ok(draftRules.includes(`authEmailLower() == '${MANAGER_EMAIL}'`));
  assert.equal(draftRules.includes(LEGACY_UID), false, 'Legacy UID must not appear in DRAFT_firestore.rules');
  for (const legacyEmail of LEGACY_EMAILS) {
    assert.equal(
      draftRules.toLowerCase().includes(legacyEmail),
      false,
      `Legacy email ${legacyEmail} must not appear in DRAFT_firestore.rules`
    );
  }

  // 3. Verify zero broad wildcard/role-assumed helper shortcuts remain in active rule logic
  const draftRulesNoComments = draftRules
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join('\n');
  for (const forbiddenHelper of [
    'isBootstrappedAdmin',
    'isCoreAdminEmail',
    'isAdminOrManager',
    'isActiveTeamMember',
    'isActiveOperator',
    'isManagerOnly',
    'isAuditorOrAdmin',
  ]) {
    assert.equal(
      draftRulesNoComments.includes(forbiddenHelper),
      false,
      `Broad helper ${forbiddenHelper} must not exist in DRAFT_firestore.rules`
    );
  }

  // 4. Verify Manager identity is explicitly excluded from isMasterAdmin & secondary admin
  assert.match(draftRules, /function isMasterAdmin\(\)[\s\S]*?!isPinnedManagerIdentity\(\)/);
  assert.match(draftRules, /function isVerifiedSecondaryAdmin\(\)[\s\S]*?!isPinnedManagerIdentity\(\)/);
  assert.match(draftRules, /match \/admins\/\{userId\}[\s\S]*?!isPinnedManagerTarget\(userId, incoming\(\)\)/);

  // 5. Verify users/{userId} strict protections (no password hashes, no permissions, Master-Admin-only list, delete disabled)
  assert.match(draftRules, /match \/users\/\{userId\}[\s\S]*?allow get: if isValidId\(userId\) && \(isOwner\(userId\) \|\| isMasterAdmin\(\)\);/);
  assert.match(draftRules, /match \/users\/\{userId\}[\s\S]*?allow list: if isMasterAdmin\(\);/);
  assert.match(draftRules, /match \/users\/\{userId\}[\s\S]*?allow delete: if false;/);
  assert.match(draftRules, /!?\('passwordHash' in data\)/);
  assert.match(draftRules, /!\('permissions' in data\)/);
  assert.match(draftRules, /!\('customPermissions' in data\)/);

  // 6. Verify strict `allow read, write: if false;` on TOTP/OTP/sessions, finance, logs, backups, RBAC, and permission-gated ERP collections
  const backendOnlyCollections = [
    'private/{docId}',
    'otpChallenges/{challengeId}',
    'sessions/{sessionId}',
    'auth_users/{docId}',
    'auth_sessions/{docId}',
    'auth_challenges/{docId}',
    'auth_rate_limits/{docId}',
    'auth_audit_logs/{docId}',
    'sequences/{seqId}',
    'masterSettings/{docId}',
    'system_runtime_state/{docId}',
    'storedMediaFiles/{docId}',
    'erp_customers/{docId}',
    'erp_customer_tombstones/{docId}',
    'departments/{departmentCode}',
    'managerServiceAssignments/{assignmentId}',
    'staffServiceRequests/{requestId}',
    'staffServicePermissions/{permissionId}',
    'serviceApprovalLogs/{logId}',
    'settingsProposals/{proposalId}',
    'financeAccounts/{docId}',
    'financeVouchers/{docId}',
    'financePeriods/{docId}',
    'pnbCspLedger/{docId}',
    'financeSuppliers/{docId}',
    'financeSupplierBills/{docId}',
    'financeBankStatements/{docId}',
    'financeAssetsLoans/{docId}',
    'financeVaultDocs/{docId}',
    'financeTasks/{docId}',
    'financeFraudAlerts/{docId}',
    'payments/{transactionId}',
    'expenses/{voucherNo}',
    'refunds/{refundId}',
    'dailyCashClosings/{closingCode}',
    'invoices/{invoiceNo}',
    'receipts/{receiptNo}',
    'income/{incomeNo}',
    'employees/{empId}',
    'payrollRuns/{runId}',
    'attendance/{attendanceId}',
    'securityLogs/{logId}',
    'auditLogs/{auditUuid}',
    'reportAuditLogs/{logId}',
    'rewardAuditLogs/{auditId}',
    'systemSecurity/{docId}',
    'securityAlerts/{alertCode}',
    'securityIncidents/{incidentCode}',
    'registeredDevices/{deviceDocId}',
    'deletedRecords/{deletionCode}',
    'systemBackups/{backupCode}',
    'systemRestoreHistory/{restoreCode}',
    'phase08_backup_bundles/{docId}',
    'system_backup_config/{docId}',
    'system_backup_jobs/{jobId}',
    'system_backup_history/{backupId}',
    'system_backup_manifests/{manifestId}',
    'system_restore_history/{restoreId}',
    'system_backup_alerts/{alertId}',
    'system_backup_audit_logs/{logId}',
    'system_backup_locks/{lockId}',
    'reportTemplates/{templateCode}',
    'reportArchives/{archiveCode}',
    'reportArchiveBlobs/{docId}',
    'reportSchedules/{scheduleCode}',
    'reportScheduleRuns/{runCode}',
    'qaTestCases/{caseCode}',
    'qaExecutions/{executionCode}',
    'qaBugs/{bugCode}',
    'qaReconciliations/{reconciliationCode}',
    'qaBackupDrills/{drillCode}',
    'qaUatSessions/{uatCode}',
    'qaReleases/{releaseCode}',
    'qaRegistry/{docId}',
    'rewardSettings/{settingId}',
    'rewardScratchCards/{cardId}',
    'rewardReferralEarnings/{earningId}',
    'rewardLedger/{ledgerId}',
    'customers/{customerId}',
    'applications/{applicationNo}',
    'serviceCategories/{categoryId}',
    'serviceSubcategories/{subId}',
    'services/{serviceId}',
    'deleted_services/{docId}',
    'products/{productId}',
    'serviceRates/{rateId}',
    'branches/{branchCode}',
    'counters/{counterCode}',
    'uploadedDocuments/{docId}',
    'deliveryRecords/{deliveryId}',
    'feedbacks/{feedbackId}',
    'appointments/{appointmentId}',
    'cscCustomCategories/{catId}',
    'cscServiceOverrides/{serviceId}',
    'cscRateHistory/{entryId}',
    'pvcSlabs/{slabId}',
    'pvcRateHistory/{entryId}',
    'wholesaleShops/{shopId}',
    'cscOrders/{orderId}',
    'pvcOrders/{orderId}',
    'cscGrievances/{trackingId}',
    'cscDocuments/{docId}',
    'annapurnaCases/{caseId}',
    'otp_challenges/{docId}',
    'idempotencyKeys/{docId}',
    'system_restore_previews/{docId}',
    'financeConfig/{docId}',
    'financeConfigChunks/{docId}',
    'systemSecurityConfig/{docId}',
    'systemSecurityChunks/{docId}',
    'qaRegistryShards/{docId}',
    'phase08_backup_bundle_chunks/{docId}',
    'reportArchiveBlobChunks/{docId}',
  ];

  for (const colMatch of backendOnlyCollections) {
    const escaped = colMatch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(
      draftRules,
      new RegExp(`match \\/${escaped} \\{[\\s\\S]{0,80}?allow read, write: if false;`),
      `Collection ${colMatch} must strictly enforce allow read, write: if false;`
    );
  }

  // Notification rules must separate allow get (with isValidId) and allow list (without isValidId)
  assert.match(
    draftRules,
    /match \/notifications\/\{notificationId\}[\s\S]*?allow get: if isValidId\(notificationId\)[\s\S]*?allow list: if isMasterAdmin\(\) \|\| \(/,
    'Notification rules must split allow get and allow list cleanly'
  );

  // 7. Verify Storage remains explicitly disabled in DRAFT_storage.rules
  assert.match(draftStorage, /match \/\{allPaths=\*\*\}[\s\S]*?allow read, write: if false;/);
});

test('Phase 12 Role Matrix (Master Admin, Secondary Admin, Manager, Staff): Dynamic Permission & Identity Enforcement', async () => {
  const h = createIsolatedHarness();
  await new Promise<void>((resolve) => h.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(h.server.address() as AddressInfo).port}`;

  try {
    // 1. Firebase Session Bridge is permanently disabled (410 Gone across all inputs)
    for (const token of ['fb-master-unverified', 'fb-manager-unverified', 'fb-legacy-uid', 'fb-unknown-signed-in', 'fb-master-verified', 'fb-manager-verified']) {
      const bridgeAttempt = await postJson(baseUrl, '/api/auth/firebase-session', {
        firebaseIdToken: token,
        role: 'ADMIN',
        isMasterAdmin: true,
      });
      assert.equal(bridgeAttempt.status, 410, `/api/auth/firebase-session must return 410 Gone for ${token}`);
    }

    // 2. Full 4-layer logins for Master Admin, Secondary Admin, Manager, and Staff
    const master = await performFourLayerLogin(baseUrl, h.store, 'MC2627110001', '8101352105');
    const manager = await performFourLayerLogin(baseUrl, h.store, 'MC2627110002', 'Manager@2026!');

    // Verify POST /api/users strictly blocks secondary ADMIN, MASTER_ADMIN, and legacy login roles
    for (const blockedRole of ['ADMIN', 'MASTER_ADMIN', 'AUDITOR', 'CUSTOMER', 'EMPLOYEE']) {
      const blockedCreate = await postJson(
        baseUrl,
        '/api/users',
        {
          fullName: `Blocked ${blockedRole}`,
          role: blockedRole,
          mobile: `+91987654${Math.floor(1000 + Math.random() * 8999)}`,
          email: `blocked.${blockedRole.toLowerCase()}@muncomputer.local`,
          address: 'Domkal Branch',
          departmentCode: 'DEPT-ADM',
          password: 'SecondaryAdmin@2026!',
          confirmPassword: 'SecondaryAdmin@2026!',
        },
        {
          Cookie: Object.entries(master.cookies).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; '),
          'X-CSRF-Token': master.cookies.mun_csrf,
        }
      );
      assert.equal(blockedCreate.status, 403, `POST /api/users must block creating ${blockedRole}`);
    }

    // Seed pre-existing secondary ADMIN record directly in store to verify Master Admin protection boundaries
    const secAdminPwd = 'SecondaryAdmin@2026!';
    const secAdminSeeded = seedLegacyTestUser(h.store, {
      role: 'ADMIN',
      fullName: 'Legacy Secondary Admin',
      mobile: '+919876543219',
      email: 'sec.admin@muncomputer.local',
      password: secAdminPwd,
      departmentCode: 'DEPT-ADM',
    });
    const secondaryAdminId = secAdminSeeded.userId;
    const secondaryAdmin = await performFourLayerLogin(baseUrl, h.store, secondaryAdminId, secAdminPwd);

    const staffCreated = await createTestUser(baseUrl, master.cookies, { role: 'STAFF' });
    const staff = await performFourLayerLogin(baseUrl, h.store, staffCreated.userId, staffCreated.password);

    // 3. MASTER_ADMIN tests: exclusive governance & full operational access
    const masterFinance = await reqApi(baseUrl, 'GET', '/api/finance/overview', undefined, master.cookies);
    assert.equal(masterFinance.status, 200);

    const masterUsers = await reqApi(baseUrl, 'GET', '/api/users', undefined, master.cookies);
    assert.equal(masterUsers.status, 200);

    const masterAssign = await reqApi(
      baseUrl,
      'POST',
      '/api/service-permissions/manager-assignments',
      {
        managerUserId: 'MC2627110002',
        serviceId: 'SRV-PAN-01',
        serviceName: 'PAN Card New',
        departmentCode: 'DEPT-CSC',
        permissions: ['VIEW', 'ADD', 'EDIT', 'ASSIGN', 'EXECUTE'],
      },
      master.cookies
    );
    assert.equal(masterAssign.status, 201);
    const assignmentCode = masterAssign.json.data.assignmentCode;

    // 4. Secondary ADMIN tests: Master Admin protected from tampering;
    //    Backend compatibility observation: non-Master ADMIN currently retains role==='ADMIN' bypass
    const secModMasterPerms = await reqApi(
      baseUrl,
      'PUT',
      '/api/users/MC2627110001/permissions',
      { permissions: { 'users.VIEW': false } },
      secondaryAdmin.cookies
    );
    assert.equal(secModMasterPerms.status, 403, 'Secondary ADMIN cannot modify Master Admin permissions');

    const secSetMasterPwd = await reqApi(
      baseUrl,
      'POST',
      '/api/users/MC2627110001/set-password',
      { useStandardDefaultPassword: true },
      secondaryAdmin.cookies
    );
    assert.equal(secSetMasterPwd.status, 403, 'Secondary ADMIN cannot reset Master Admin password');

    const secSuspendMaster = await reqApi(
      baseUrl,
      'PATCH',
      '/api/users/MC2627110001/status',
      { status: 'SUSPENDED' },
      secondaryAdmin.cookies
    );
    assert.equal(secSuspendMaster.status, 403, 'Secondary ADMIN cannot suspend Master Admin');

    // Secondary ADMIN has NO blanket permission bypass and respects Master Admin grants/revocations
    const secAdminTargetObj = h.store.findUserByUserId(secondaryAdminId)!;
    assert.equal(secAdminTargetObj.isMasterAdmin, false);
    assert.equal(
      h.store.hasPermission(secAdminTargetObj, 'finance_engine', 'FINANCIAL'),
      false,
      'Secondary ADMIN must NOT receive unconditional finance_engine.FINANCIAL bypass'
    );
    assert.equal(
      h.store.hasPermission(secAdminTargetObj, 'permissions', 'EDIT'),
      false,
      'Secondary ADMIN must NOT receive unconditional permissions.EDIT bypass'
    );
    const secAdminUsersDeniedCheck = await reqApi(
      baseUrl,
      'PUT',
      `/api/users/${secondaryAdminId}/permissions`,
      { permissions: { 'customers.VIEW': false } },
      secondaryAdmin.cookies
    );
    assert.equal(secAdminUsersDeniedCheck.status, 403, 'Secondary ADMIN cannot self-grant permissions');
    const revokeSecCustomers = await reqApi(
      baseUrl,
      'PUT',
      `/api/users/${secondaryAdminId}/permissions`,
      { permissions: { 'customers.VIEW': false } },
      master.cookies
    );
    assert.equal(revokeSecCustomers.status, 200);
    assert.equal(
      h.store.hasPermission(secAdminTargetObj, 'customers', 'VIEW'),
      false,
      'Master Admin revocation of customers.VIEW must enforce on Secondary ADMIN'
    );

    // 5. MANAGER (MC2627110002) tests: no automatic admin privileges & honors explicit revocation
    const mgrGrantPerm = await reqApi(
      baseUrl,
      'PUT',
      `/api/users/${staffCreated.userId}/permissions`,
      { permissions: { 'customers.DELETE': true } },
      manager.cookies
    );
    assert.equal(mgrGrantPerm.status, 403, 'MANAGER must be blocked from granting/revoking user permissions');

    const mgrAssignService = await reqApi(
      baseUrl,
      'POST',
      '/api/service-permissions/manager-assignments',
      { managerUserId: 'MC2627110002', serviceId: 'SRV-AADHAAR-01' },
      manager.cookies
    );
    assert.equal(mgrAssignService.status, 403, 'MANAGER cannot self-assign services');

    const mgrCustomRole = await reqApi(
      baseUrl,
      'POST',
      '/api/v1/security/custom-roles',
      { roleName: 'Rogue Role', baseRole: 'STAFF', permissions: { 'settings.EDIT': true } },
      manager.cookies
    );
    assert.equal(mgrCustomRole.status, 403, 'MANAGER cannot create Phase 08 custom roles');

    const mgrIntegrations = await reqApi(baseUrl, 'GET', '/api/integrations', undefined, manager.cookies);
    assert.equal(mgrIntegrations.status, 403, 'MANAGER cannot access admin integrations config');

    const mgrBackups = await reqApi(baseUrl, 'GET', '/api/backups', undefined, manager.cookies);
    assert.equal(mgrBackups.status, 403, 'MANAGER cannot access backup downloads/triggers');

    const mgrDeleteUser = await reqApi(baseUrl, 'DELETE', `/api/users/${staffCreated.userId}`, undefined, manager.cookies);
    assert.equal(mgrDeleteUser.status, 403, 'MANAGER cannot delete user accounts');

    // Explicit dynamic permission revocation enforced on Manager MC2627110002
    const revokeMgrPerms = await reqApi(
      baseUrl,
      'PUT',
      '/api/users/MC2627110002/permissions',
      { permissions: { 'customers.VIEW': false, 'users.VIEW': false } },
      master.cookies
    );
    assert.equal(revokeMgrPerms.status, 200);

    const mgrCustomersAfterRevoke = await reqApi(baseUrl, 'GET', '/api/erp/customers', undefined, manager.cookies);
    assert.equal(mgrCustomersAfterRevoke.status, 403, 'Revoked customers.VIEW blocks MANAGER on /api/erp/customers');

    const mgrUsersAfterRevoke = await reqApi(baseUrl, 'GET', '/api/users', undefined, manager.cookies);
    assert.equal(mgrUsersAfterRevoke.status, 403, 'Revoked users.VIEW blocks MANAGER on /api/users');

    // Verification: GET /api/finance/overview enforces finance_engine.VIEW check (403 for Staff)
    const staffFinanceOverview = await reqApi(baseUrl, 'GET', '/api/finance/overview', undefined, staff.cookies);
    assert.equal(
      staffFinanceOverview.status,
      403,
      'Staff without finance_engine.VIEW blocked from GET /api/finance/overview'
    );

    // Restore Manager customers.VIEW
    await reqApi(
      baseUrl,
      'PUT',
      '/api/users/MC2627110002/permissions',
      { permissions: { 'customers.VIEW': true } },
      master.cookies
    );
    const mgrCustomersRestored = await reqApi(baseUrl, 'GET', '/api/erp/customers', undefined, manager.cookies);
    assert.equal(mgrCustomersRestored.status, 200);

    // Manager 3-tier service execution: assigned service allowed, unassigned service denied
    const mgrAssignedExec = await reqApi(
      baseUrl,
      'POST',
      '/api/service-permissions/execute',
      { serviceId: 'SRV-PAN-01', permission: 'EXECUTE' },
      manager.cookies
    );
    assert.equal(mgrAssignedExec.status, 200);

    const mgrUnassignedExec = await reqApi(
      baseUrl,
      'POST',
      '/api/service-permissions/execute',
      { serviceId: 'SRV-UNASSIGNED-99', permission: 'EXECUTE' },
      manager.cookies
    );
    assert.equal(mgrUnassignedExec.status, 403, 'Default-Deny blocks unassigned service for MANAGER');

    // 6. STAFF tests: strict explicit permissions + 3-tier Master Admin approval + cascade revocation
    const staffUsers = await reqApi(baseUrl, 'GET', '/api/users', undefined, staff.cookies);
    assert.equal(staffUsers.status, 403, 'STAFF blocked from /api/users');

    const staffLogs = await reqApi(baseUrl, 'GET', '/api/security-logs', undefined, staff.cookies);
    assert.equal(staffLogs.status, 403, 'STAFF blocked from /api/security-logs');

    const staffFinanceWrite = await reqApi(
      baseUrl,
      'POST',
      '/api/finance/vouchers',
      { voucherType: 'Journal', narration: 'Unauthorized Staff test' },
      staff.cookies
    );
    assert.equal(staffFinanceWrite.status, 403, 'STAFF blocked from mutating finance vouchers');
    assert.equal(
      h.store.hasPermission(h.store.findUserByUserId(staffCreated.userId)!, 'finance_engine', 'FINANCIAL'),
      false
    );

    const staffPreExec = await reqApi(
      baseUrl,
      'POST',
      '/api/service-permissions/execute',
      { serviceId: 'SRV-PAN-01', permission: 'EXECUTE' },
      staff.cookies
    );
    assert.equal(staffPreExec.status, 403, 'STAFF blocked before 3-tier service approval');

    // Manager submits Staff request -> Manager CANNOT approve it -> Master Admin approves it
    const ssrRes = await reqApi(
      baseUrl,
      'POST',
      '/api/service-permissions/staff-requests',
      {
        staffUserId: staffCreated.userId,
        serviceId: 'SRV-PAN-01',
        requestedPermissions: ['VIEW', 'EXECUTE'],
        reason: 'Counter intake',
      },
      manager.cookies
    );
    assert.equal(ssrRes.status, 201);
    const requestCode = ssrRes.json.data.requestCode;

    const mgrSelfApprove = await reqApi(
      baseUrl,
      'POST',
      `/api/service-permissions/staff-requests/${requestCode}/decide`,
      { decision: 'APPROVE' },
      manager.cookies
    );
    assert.equal(mgrSelfApprove.status, 403, 'MANAGER cannot approve own Staff service request');

    const masterApproveSsr = await reqApi(
      baseUrl,
      'POST',
      `/api/service-permissions/staff-requests/${requestCode}/decide`,
      { decision: 'APPROVE', notes: 'Approved by Master Admin' },
      master.cookies
    );
    assert.equal(masterApproveSsr.status, 200);

    const staffApprovedExec = await reqApi(
      baseUrl,
      'POST',
      '/api/service-permissions/execute',
      { serviceId: 'SRV-PAN-01', permission: 'EXECUTE' },
      staff.cookies
    );
    assert.equal(staffApprovedExec.status, 200, 'STAFF allowed after Master Admin 3-tier approval');

    // Master Admin suspends parent Manager assignment -> cascades to block BOTH Manager and Staff
    const suspendMsa = await reqApi(
      baseUrl,
      'PATCH',
      `/api/service-permissions/manager-assignments/${assignmentCode}/status`,
      { status: 'SUSPENDED', reason: 'Audit hold' },
      master.cookies
    );
    assert.equal(suspendMsa.status, 200);
    assert.equal(suspendMsa.json.data.cascadedStaffCount, 1);

    const mgrAfterSuspend = await reqApi(
      baseUrl,
      'POST',
      '/api/service-permissions/execute',
      { serviceId: 'SRV-PAN-01', permission: 'EXECUTE' },
      manager.cookies
    );
    assert.equal(mgrAfterSuspend.status, 403);

    const staffAfterCascade = await reqApi(
      baseUrl,
      'POST',
      '/api/service-permissions/execute',
      { serviceId: 'SRV-PAN-01', permission: 'EXECUTE' },
      staff.cookies
    );
    assert.equal(staffAfterCascade.status, 403);

    // Explicit Staff module permission grant + revocation via Phase 08 Temporary Permission
    const grantTemp = await reqApi(
      baseUrl,
      'POST',
      '/api/v1/security/temporary-permissions',
      {
        userId: staffCreated.userId,
        permissionKey: 'reports.VIEW',
        durationHours: 2,
        reason: 'Temporary report audit',
      },
      master.cookies
    );
    assert.equal(grantTemp.status, 201);
    const grantCode = grantTemp.json.data.grantCode;
    assert.equal(h.store.hasPermission(h.store.findUserByUserId(staffCreated.userId)!, 'reports', 'VIEW'), true);

    const revokeTemp = await reqApi(
      baseUrl,
      'POST',
      `/api/v1/security/temporary-permissions/${grantCode}/revoke`,
      { reason: 'Audit finished' },
      master.cookies
    );
    assert.equal(revokeTemp.status, 200);
    assert.equal(h.store.hasPermission(h.store.findUserByUserId(staffCreated.userId)!, 'reports', 'VIEW'), false);
  } finally {
    await new Promise<void>((resolve) => h.server.close(() => resolve()));
    fs.rmSync(h.tmpRoot, { recursive: true, force: true });
  }
});

test('Phase 12 Part 2.2 Backend RBAC & Remote Session Hardening: Auditor/Employee/Customer blocks, CSC perms, strong portal password, and session-status revocation', async () => {
  const h = createIsolatedHarness();
  let remoteValid = true;
  let remotePasswordChangedAt: string | undefined;

  const remoteAuthApp = createApp(h.store, {
    enableRateLimit: false,
    enableReportScheduler: false,
    enableBackupScheduler: false,
    phase03Store: h.phase03Store,
    erpStore: h.erpStore,
    financeStore: h.financeStore,
    reportStore: h.reportStore,
    phase08Store: h.phase08Store,
    verifyRemoteSession: async () => ({
      checked: true,
      valid: remoteValid,
      reason: remoteValid ? undefined : 'Session revoked on peer instance.',
      remotePasswordChangedAt,
    }),
  });
  const server = http.createServer(remoteAuthApp);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const master = await performFourLayerLogin(baseUrl, h.store, 'MC2627110001', '8101352105');

    const staffCreated = await createTestUser(baseUrl, master.cookies, {
      role: 'STAFF',
      password: 'StaffSec@2026#9',
    });
    const auditorCreated = seedLegacyTestUser(h.store, {
      role: 'AUDITOR',
      password: 'AuditorSec@2026#9',
    });
    const custCreated = seedLegacyTestUser(h.store, {
      role: 'CUSTOMER',
      password: 'CustSec@2026#9',
    });
    const empSeeded = seedLegacyTestUser(h.store, {
      role: 'EMPLOYEE',
      fullName: 'Phase12 EMPLOYEE',
      mobile: '+919831000103',
      email: 'phase12.employee.103@muncomputer.local',
      password: 'EmpSec@2026#9',
    });

    const staff = await performFourLayerLogin(baseUrl, h.store, staffCreated.userId, staffCreated.password);
    const auditor = await performFourLayerLogin(baseUrl, h.store, auditorCreated.userId, auditorCreated.password);
    const emp = await performFourLayerLogin(baseUrl, h.store, empSeeded.userId, 'EmpSec@2026#9');
    const cust = await performFourLayerLogin(baseUrl, h.store, custCreated.userId, custCreated.password);

    // 1. POST /api/erp/customers/sync: AUDITOR & CUSTOMER denied (403); STAFF allowed (200)
    const auditorSync = await reqApi(
      baseUrl,
      'POST',
      '/api/erp/customers/sync',
      { customers: [{ customerId: 'MCC-2026-9901', fullName: 'Audit Blocked', mobile: '9831999001' }] },
      auditor.cookies
    );
    assert.equal(auditorSync.status, 403);

    const custSync = await reqApi(
      baseUrl,
      'POST',
      '/api/erp/customers/sync',
      { customers: [{ customerId: 'MCC-2026-9902', fullName: 'Cust Blocked', mobile: '9831999002' }] },
      cust.cookies
    );
    assert.equal(custSync.status, 403);

    const staffSync = await reqApi(
      baseUrl,
      'POST',
      '/api/erp/customers/sync',
      { customers: [{ customerId: 'MCC-2026-9903', fullName: 'Staff Allowed', mobile: '9831999003' }] },
      staff.cookies
    );
    assert.equal(staffSync.status, 200);

    // 2. POST /api/erp/services/audit-log: CUSTOMER & AUDITOR denied (403)
    const custAudit = await reqApi(
      baseUrl,
      'POST',
      '/api/erp/services/audit-log',
      { summary: 'Injected audit' },
      cust.cookies
    );
    assert.equal(custAudit.status, 403);

    const auditorAudit = await reqApi(
      baseUrl,
      'POST',
      '/api/erp/services/audit-log',
      { summary: 'Auditor injected audit' },
      auditor.cookies
    );
    assert.equal(auditorAudit.status, 403);

    // 3. POST /api/document-sequences/next & GET /api/branches & GET /api/departments
    const custSeq = await reqApi(baseUrl, 'POST', '/api/document-sequences/next', { docType: 'RECEIPT' }, cust.cookies);
    assert.equal(custSeq.status, 403);
    const auditorSeq = await reqApi(baseUrl, 'POST', '/api/document-sequences/next', { docType: 'RECEIPT' }, auditor.cookies);
    assert.equal(auditorSeq.status, 403);
    const staffSeq = await reqApi(baseUrl, 'POST', '/api/document-sequences/next', { docType: 'RECEIPT' }, staff.cookies);
    assert.equal(staffSeq.status, 200);

    const custBranches = await reqApi(baseUrl, 'GET', '/api/branches', undefined, cust.cookies);
    assert.equal(custBranches.status, 403);
    const custDepts = await reqApi(baseUrl, 'GET', '/api/departments', undefined, cust.cookies);
    assert.equal(custDepts.status, 403);

    // 4. POST /api/system/runtime-snapshot/restore: STAFF denied (403)
    const staffSnap = await reqApi(
      baseUrl,
      'POST',
      '/api/system/runtime-snapshot/restore',
      { snapshot: { version: 1, erp: {} } },
      staff.cookies
    );
    assert.equal(staffSnap.status, 403);

    // 5. CSC / PVC endpoint hardening & disabled customer portal-account rejection (403)
    const staffPvcReports = await reqApi(baseUrl, 'GET', '/api/csc/pvc/reports', undefined, staff.cookies);
    assert.equal(staffPvcReports.status, 403);
    const empCscOrders = await reqApi(baseUrl, 'GET', '/api/csc/orders', undefined, emp.cookies);
    assert.equal(empCscOrders.status, 403);
    const empShopUpdate = await reqApi(
      baseUrl,
      'PUT',
      '/api/csc/pvc/shops/SHOP-ANY',
      { shopName: 'Tamper' },
      emp.cookies
    );
    assert.equal(empShopUpdate.status, 403);

    const cscCust = await reqApi(
      baseUrl,
      'POST',
      '/api/csc/customers',
      { fullName: 'Portal Policy Test', mobile: '9831888777', village: 'Domkal', address: 'Domkal' },
      master.cookies
    );
    assert.equal(cscCust.status, 201);
    const disabledPortal = await reqApi(
      baseUrl,
      'POST',
      `/api/csc/customers/${cscCust.json.data.customerId}/portal-account`,
      { password: 'StrongPortal@2026!' },
      master.cookies
    );
    assert.equal(disabledPortal.status, 403);

    // 6. Cross-instance /api/auth/session-status remote Firebase revocation
    const activeStatus = await reqApi(baseUrl, 'GET', '/api/auth/session-status', undefined, staff.cookies);
    assert.equal(activeStatus.status, 200);
    assert.equal(activeStatus.json.data.authenticated, true);

    remoteValid = false;
    const revokedStatus = await reqApi(baseUrl, 'GET', '/api/auth/session-status', undefined, staff.cookies);
    assert.equal(revokedStatus.status, 200);
    assert.equal(revokedStatus.json.data.authenticated, false);

    // Also verify subsequent authenticated API call is blocked after remote revocation
    const afterRevokeCall = await reqApi(baseUrl, 'GET', '/api/branches', undefined, staff.cookies);
    assert.equal(afterRevokeCall.status, 401);

    // And password-change timestamp invalidation across instances
    remoteValid = true;
    remotePasswordChangedAt = new Date(Date.now() + 60_000).toISOString();
    const auditorStatusAfterPwdChange = await reqApi(baseUrl, 'GET', '/api/auth/session-status', undefined, auditor.cookies);
    assert.equal(auditorStatusAfterPwdChange.status, 200);
    assert.equal(auditorStatusAfterPwdChange.json.data.authenticated, false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => h.server.close(() => resolve()));
    fs.rmSync(h.tmpRoot, { recursive: true, force: true });
  }
});

