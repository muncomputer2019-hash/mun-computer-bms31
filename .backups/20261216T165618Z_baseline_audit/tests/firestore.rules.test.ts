/**
 * Hardened Firestore Security Rules Test Suite for MUN COMPUTER ERP
 * Target ruleset: docs/MUN_FINAL_ROLE_BASED_FIRESTORE_RULES.rules
 * Executes directly against Firestore Emulator via @firebase/rules-unit-testing.
 */

import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';

const PROJECT_ID = 'appmuncomputerorg';
const ROOT_ADMIN_UID = 'Tdzhlv7hycUNYItrcI9G0nAWf112';
const ROOT_ADMIN_EMAIL = 'sarminakhatun482@gmail.com';
const MANAGER_UID = 'fVhllWK74PaSS8Hr6ZzSltsx0Az2';
const MANAGER_EMAIL = 'mamunreja482@gmail.com';
const OTHER_MANAGER_UID = 'manager_uid_02';
const STAFF_UID = 'staff_uid_01';
const STAFF_TWO_UID = 'staff_uid_02';
const SUSPENDED_UID = 'suspended_uid_01';
const AUDITOR_UID = 'auditor_legacy_01';
const CUSTOMER_UID = 'customer_legacy_01';
const ROGUE_ADMIN_UID = 'rogue_admin_uid_01';

let testEnv: RulesTestEnvironment;

function parseEmulatorHost(): { host: string; port: number } {
  const raw = process.env.FIRESTORE_EMULATOR_HOST || 'localhost:8080';
  const [host, portStr] = raw.split(':');
  const port = Number(portStr || '8080');
  assert.ok(host && Number.isFinite(port) && port > 0, `Invalid FIRESTORE_EMULATOR_HOST: ${raw}`);
  return { host, port };
}

function adminDb() {
  return testEnv
    .authenticatedContext(ROOT_ADMIN_UID, {
      email: ROOT_ADMIN_EMAIL,
      email_verified: true,
    })
    .firestore();
}

function managerDb(uid = MANAGER_UID, email = MANAGER_EMAIL) {
  return testEnv
    .authenticatedContext(uid, {
      email,
      email_verified: true,
    })
    .firestore();
}

function staffDb(uid = STAFF_UID, email = 'staff1@muncomputer.local') {
  return testEnv
    .authenticatedContext(uid, {
      email,
      email_verified: true,
    })
    .firestore();
}

before(async () => {
  const { host, port } = parseEmulatorHost();
  const here = path.dirname(fileURLToPath(import.meta.url));
  // ARCHIVED LEGACY DRAFT ONLY — For active root firestore.rules / DRAFT_firestore.rules,
  // run: firebase emulators:exec --only firestore --project demo-mun-erp "npx tsx --test tests/firestore.rules.emulator.test.ts"
  console.warn(
    '[LEGACY TEST NOTICE] tests/firestore.rules.test.ts evaluates archived docs/MUN_FINAL_ROLE_BASED_FIRESTORE_RULES.rules, NOT active root firestore.rules.'
  );
  const rulesPath = path.resolve(here, '../docs/MUN_FINAL_ROLE_BASED_FIRESTORE_RULES.rules');
  const rules = fs.readFileSync(rulesPath, 'utf8');
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { rules, host, port },
  });
});

after(async () => {
  await testEnv?.cleanup();
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    const now = serverTimestamp();

    await setDoc(doc(db, 'users', ROOT_ADMIN_UID), {
      uid: ROOT_ADMIN_UID,
      userId: 'MC2627110001',
      fullName: 'SARMINA KHATUN',
      role: 'ADMIN',
      status: 'ACTIVE',
      email: ROOT_ADMIN_EMAIL,
      isMasterAdmin: true,
      createdAt: now,
      updatedAt: now,
    });
    await setDoc(doc(db, 'users', MANAGER_UID), {
      uid: MANAGER_UID,
      userId: 'MC2627110002',
      fullName: 'MAMUN REJA',
      role: 'MANAGER',
      status: 'ACTIVE',
      email: MANAGER_EMAIL,
      isMasterAdmin: false,
      createdAt: now,
      updatedAt: now,
    });
    await setDoc(doc(db, 'users', OTHER_MANAGER_UID), {
      uid: OTHER_MANAGER_UID,
      userId: 'MC2627110008',
      fullName: 'Branch Manager Two',
      role: 'MANAGER',
      status: 'ACTIVE',
      email: 'manager2@muncomputer.local',
      isMasterAdmin: false,
      createdAt: now,
      updatedAt: now,
    });
    await setDoc(doc(db, 'users', STAFF_UID), {
      uid: STAFF_UID,
      userId: 'MC2627110010',
      fullName: 'Staff One',
      role: 'STAFF',
      status: 'ACTIVE',
      email: 'staff1@muncomputer.local',
      isMasterAdmin: false,
      createdAt: now,
      updatedAt: now,
    });
    await setDoc(doc(db, 'users', STAFF_TWO_UID), {
      uid: STAFF_TWO_UID,
      userId: 'MC2627110011',
      fullName: 'Staff Two',
      role: 'STAFF',
      status: 'ACTIVE',
      email: 'staff2@muncomputer.local',
      isMasterAdmin: false,
      createdAt: now,
      updatedAt: now,
    });
    await setDoc(doc(db, 'users', SUSPENDED_UID), {
      uid: SUSPENDED_UID,
      userId: 'MC2627110012',
      fullName: 'Suspended Staff',
      role: 'STAFF',
      status: 'SUSPENDED',
      email: 'suspended@muncomputer.local',
      isMasterAdmin: false,
      createdAt: now,
      updatedAt: now,
    });
    // Legacy/invalid ERP roles must have zero Firestore access
    await setDoc(doc(db, 'users', AUDITOR_UID), {
      uid: AUDITOR_UID,
      userId: 'MC2627110013',
      fullName: 'Legacy Auditor',
      role: 'AUDITOR',
      status: 'ACTIVE',
      email: 'auditor@muncomputer.local',
      createdAt: now,
      updatedAt: now,
    });
    await setDoc(doc(db, 'users', CUSTOMER_UID), {
      uid: CUSTOMER_UID,
      userId: 'MC2627110014',
      fullName: 'Legacy Customer',
      role: 'CUSTOMER',
      status: 'ACTIVE',
      email: 'customer@muncomputer.local',
      createdAt: now,
      updatedAt: now,
    });
    await setDoc(doc(db, 'users', ROGUE_ADMIN_UID), {
      uid: ROGUE_ADMIN_UID,
      userId: 'MC2627110099',
      fullName: 'Rogue Admin',
      role: 'ADMIN',
      status: 'ACTIVE',
      email: 'rogue@evil.local',
      createdAt: now,
      updatedAt: now,
    });

    await setDoc(doc(db, 'test', 'connection'), { ok: true });
  });
});

test('1. Unauthenticated, anonymous, unverified, suspended, and non-3-role accounts are denied', async () => {
  const unauthDb = testEnv.unauthenticatedContext().firestore();
  const anonDb = testEnv
    .authenticatedContext('anon_1', {
      email: 'anon@muncomputer.local',
      email_verified: true,
      firebase: { sign_in_provider: 'anonymous' },
    })
    .firestore();
  const unverifiedAdminDb = testEnv
    .authenticatedContext(ROOT_ADMIN_UID, {
      email: ROOT_ADMIN_EMAIL,
      email_verified: false,
    })
    .firestore();
  const unverifiedStaffDb = testEnv
    .authenticatedContext(STAFF_UID, {
      email: 'staff1@muncomputer.local',
      email_verified: false,
    })
    .firestore();
  const suspendedDb = staffDb(SUSPENDED_UID, 'suspended@muncomputer.local');
  const auditorDb = staffDb(AUDITOR_UID, 'auditor@muncomputer.local');
  const customerDb = staffDb(CUSTOMER_UID, 'customer@muncomputer.local');
  const rogueAdminDb = staffDb(ROGUE_ADMIN_UID, 'rogue@evil.local');

  for (const db of [
    unauthDb,
    anonDb,
    unverifiedAdminDb,
    unverifiedStaffDb,
    suspendedDb,
    auditorDb,
    customerDb,
    rogueAdminDb,
  ]) {
    await assertFails(getDoc(doc(db, 'customers', 'cust_any')));
    await assertFails(getDoc(doc(db, 'test', 'connection')));
    await assertFails(getDoc(doc(db, 'users', STAFF_UID)));
    await assertFails(getDocs(collection(db, 'users')));
  }

  // Verified ADMIN, MANAGER, STAFF can probe connection
  await assertSucceeds(getDoc(doc(adminDb(), 'test', 'connection')));
  await assertSucceeds(getDoc(doc(managerDb(), 'test', 'connection')));
  await assertSucceeds(getDoc(doc(staffDb(), 'test', 'connection')));
});

test('2. Root ADMIN identity pinning & self-protection rules', async () => {
  const wrongEmailRootDb = testEnv
    .authenticatedContext(ROOT_ADMIN_UID, {
      email: 'spoofed@evil.local',
      email_verified: true,
    })
    .firestore();
  const wrongUidRootEmailDb = testEnv
    .authenticatedContext(STAFF_UID, {
      email: ROOT_ADMIN_EMAIL,
      email_verified: true,
    })
    .firestore();

  await assertFails(getDocs(collection(wrongEmailRootDb, 'users')));
  await assertFails(getDocs(collection(wrongUidRootEmailDb, 'users')));

  // Root ADMIN cannot delete own doc, downgrade own role, change own status, or inject customPermissions
  const rootDb = adminDb();
  await assertFails(deleteDoc(doc(rootDb, 'users', ROOT_ADMIN_UID)));
  await assertFails(
    updateDoc(doc(rootDb, 'users', ROOT_ADMIN_UID), {
      role: 'MANAGER',
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(rootDb, 'users', ROOT_ADMIN_UID), {
      status: 'SUSPENDED',
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(rootDb, 'users', ROOT_ADMIN_UID), {
      customPermissions: { anything: true },
      updatedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(
    updateDoc(doc(rootDb, 'users', ROOT_ADMIN_UID), {
      fullName: 'SARMINA KHATUN (DIRECTOR)',
      updatedAt: serverTimestamp(),
    })
  );
});

test('3. User creation strictly enforces ADMIN -> MANAGER/STAFF (no duplicate ADMIN) & MANAGER -> STAFF only', async () => {
  const rootDb = adminDb();
  const mgrDb = managerDb();
  const sDb = staffDb();

  // Root ADMIN cannot create duplicate ADMIN or set isMasterAdmin: true or inject passwordHash
  await assertFails(
    setDoc(doc(rootDb, 'users', 'dup_admin_01'), {
      uid: 'dup_admin_01',
      userId: 'MC2627110090',
      fullName: 'Duplicate Admin',
      role: 'ADMIN',
      status: 'ACTIVE',
      isMasterAdmin: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(doc(rootDb, 'users', 'bad_master_01'), {
      uid: 'bad_master_01',
      userId: 'MC2627110091',
      fullName: 'Fake Master',
      role: 'MANAGER',
      status: 'ACTIVE',
      isMasterAdmin: true,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(doc(rootDb, 'users', 'bad_hash_01'), {
      uid: 'bad_hash_01',
      userId: 'MC2627110092',
      fullName: 'Bad Secret',
      role: 'STAFF',
      status: 'ACTIVE',
      passwordHash: '$2b$12$fake',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // Root ADMIN can create valid MANAGER and STAFF
  await assertSucceeds(
    setDoc(doc(rootDb, 'users', 'new_mgr_01'), {
      uid: 'new_mgr_01',
      userId: 'MC2627110030',
      fullName: 'New Branch Manager',
      role: 'MANAGER',
      status: 'ACTIVE',
      isMasterAdmin: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(
    setDoc(doc(rootDb, 'users', 'new_staff_01'), {
      uid: 'new_staff_01',
      userId: 'MC2627110031',
      fullName: 'New Branch Staff',
      role: 'STAFF',
      status: 'ACTIVE',
      isMasterAdmin: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // MANAGER can create STAFF only (cannot create ADMIN, MANAGER, AUDITOR, or spoof timestamps/permissions)
  await assertFails(
    setDoc(doc(mgrDb, 'users', 'mgr_admin_attempt'), {
      uid: 'mgr_admin_attempt',
      userId: 'MC2627110032',
      fullName: 'Mgr Fake Admin',
      role: 'ADMIN',
      status: 'ACTIVE',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(doc(mgrDb, 'users', 'mgr_mgr_attempt'), {
      uid: 'mgr_mgr_attempt',
      userId: 'MC2627110033',
      fullName: 'Mgr Fake Manager',
      role: 'MANAGER',
      status: 'ACTIVE',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(doc(mgrDb, 'users', 'mgr_perm_attempt'), {
      uid: 'mgr_perm_attempt',
      userId: 'MC2627110034',
      fullName: 'Mgr Perm Inject',
      role: 'STAFF',
      status: 'ACTIVE',
      customPermissions: { 'settings.EDIT': true },
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(
    setDoc(doc(mgrDb, 'users', 'mgr_staff_ok'), {
      uid: 'mgr_staff_ok',
      userId: 'MC2627110035',
      fullName: 'Manager Created Staff',
      role: 'STAFF',
      status: 'ACTIVE',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // STAFF cannot create any user
  await assertFails(
    setDoc(doc(sDb, 'users', 'staff_user_attempt'), {
      uid: 'staff_user_attempt',
      userId: 'MC2627110036',
      fullName: 'Staff Hacker',
      role: 'STAFF',
      status: 'ACTIVE',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
});

test('4. User read, update, and delete isolation across ADMIN, MANAGER, and STAFF', async () => {
  const rootDb = adminDb();
  const mgrDb = managerDb();
  const sDb = staffDb();

  // Only Root ADMIN can list /users
  await assertSucceeds(getDocs(collection(rootDb, 'users')));
  await assertFails(getDocs(collection(mgrDb, 'users')));
  await assertFails(getDocs(collection(sDb, 'users')));

  // MANAGER can read & edit STAFF profile fields only (never role/status/permissions, never other MANAGER or ADMIN)
  await assertSucceeds(getDoc(doc(mgrDb, 'users', STAFF_UID)));
  await assertFails(getDoc(doc(mgrDb, 'users', OTHER_MANAGER_UID)));
  await assertFails(getDoc(doc(mgrDb, 'users', ROOT_ADMIN_UID)));
  await assertSucceeds(
    updateDoc(doc(mgrDb, 'users', STAFF_UID), {
      mobile: '9876501234',
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(mgrDb, 'users', STAFF_UID), {
      role: 'MANAGER',
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(mgrDb, 'users', STAFF_UID), {
      status: 'SUSPENDED',
      updatedAt: serverTimestamp(),
    })
  );
  // Manager cannot change own role/status or promote self
  await assertFails(
    updateDoc(doc(mgrDb, 'users', MANAGER_UID), {
      role: 'ADMIN',
      updatedAt: serverTimestamp(),
    })
  );

  // STAFF can read/update own profile fields only; cannot change role/status or read peers
  await assertSucceeds(getDoc(doc(sDb, 'users', STAFF_UID)));
  await assertFails(getDoc(doc(sDb, 'users', STAFF_TWO_UID)));
  await assertSucceeds(
    updateDoc(doc(sDb, 'users', STAFF_UID), {
      address: 'Domkal Main Road',
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(sDb, 'users', STAFF_UID), {
      role: 'MANAGER',
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(sDb, 'users', STAFF_UID), {
      customPermissions: { 'users.ADD': true },
      updatedAt: serverTimestamp(),
    })
  );

  // Client deletion on /users is blocked for everyone (Auth/Firestore consistency)
  await assertFails(deleteDoc(doc(rootDb, 'users', STAFF_UID)));
  await assertFails(deleteDoc(doc(mgrDb, 'users', STAFF_UID)));
});

test('5. OTP challenges, private TOTP secrets, and auth_* internal collections deny all client access', async () => {
  const rootDb = adminDb();
  const sDb = staffDb();

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, `users/${STAFF_UID}/private/totp`), { totpSecret: 'JBSWY3DPEHPK3PXP' });
    await setDoc(doc(db, `users/${STAFF_UID}/otpChallenges/chal_1`), { otpHash: 'abc' });
    await setDoc(doc(db, 'otp_challenges', 'chal_global'), { otpHash: 'xyz' });
    await setDoc(doc(db, 'auth_users', 'MC2627110001'), { passwordHash: 'hash' });
  });

  for (const db of [sDb, rootDb]) {
    await assertFails(getDoc(doc(db, `users/${STAFF_UID}/private/totp`)));
    await assertFails(setDoc(doc(db, `users/${STAFF_UID}/private/totp`), { totpSecret: 'hack' }));
    await assertFails(getDoc(doc(db, `users/${STAFF_UID}/otpChallenges/chal_1`)));
    await assertFails(setDoc(doc(db, `users/${STAFF_UID}/otpChallenges/chal_2`), { otpHash: '1' }));
    await assertFails(getDoc(doc(db, 'otp_challenges', 'chal_global')));
    await assertFails(setDoc(doc(db, 'otpChallenges', 'c1'), { otpHash: '1' }));
    await assertFails(getDoc(doc(db, 'auth_users', 'MC2627110001')));
    await assertFails(setDoc(doc(db, 'auth_sessions', 's1'), { userId: STAFF_UID }));
    await assertFails(setDoc(doc(db, 'auth_challenges', 'c1'), { otp: '123456' }));
  }
});

test('6. Session security blocks client create, ownership tampering, status/expiry modification, and delete', async () => {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'sessions', 'sess_staff_1'), {
      sessionId: 'sess_staff_1',
      userId: STAFF_UID,
      status: 'REVOKED',
      expiresAt: '2026-12-01T00:00:00Z',
    });
    await setDoc(doc(db, 'sessions', 'sess_mgr_1'), {
      sessionId: 'sess_mgr_1',
      userId: MANAGER_UID,
      status: 'ACTIVE',
      expiresAt: '2026-12-01T00:00:00Z',
    });
  });

  const sDb = staffDb();
  const rootDb = adminDb();

  // Owner & ADMIN can read own/any session; peer session read denied
  await assertSucceeds(getDoc(doc(sDb, 'sessions', 'sess_staff_1')));
  await assertFails(getDoc(doc(sDb, 'sessions', 'sess_mgr_1')));
  await assertSucceeds(getDoc(doc(rootDb, 'sessions', 'sess_mgr_1')));

  // Direct client session creation, self-reactivation, expiry extension, ownership hijack, delete all DENIED
  await assertFails(
    setDoc(doc(sDb, 'sessions', 'sess_forged'), {
      sessionId: 'sess_forged',
      userId: STAFF_UID,
      status: 'ACTIVE',
      expiresAt: '2099-01-01T00:00:00Z',
    })
  );
  await assertFails(
    updateDoc(doc(sDb, 'sessions', 'sess_staff_1'), {
      status: 'ACTIVE',
      expiresAt: '2099-01-01T00:00:00Z',
    })
  );
  await assertFails(
    updateDoc(doc(sDb, 'sessions', 'sess_staff_1'), {
      userId: ROOT_ADMIN_UID,
    })
  );
  await assertFails(deleteDoc(doc(sDb, 'sessions', 'sess_staff_1')));
  await assertFails(deleteDoc(doc(rootDb, 'sessions', 'sess_staff_1')));
});

test('7. Notifications block spoofing/delete and only allow recipient marking isRead=true', async () => {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'notifications', 'notif_staff_1'), {
      recipientUid: STAFF_UID,
      senderUid: ROOT_ADMIN_UID,
      message: 'Please review application MCA-1',
      isRead: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await setDoc(doc(db, 'notifications', 'notif_mgr_1'), {
      recipientUid: MANAGER_UID,
      senderUid: ROOT_ADMIN_UID,
      message: 'Manager alert',
      isRead: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });

  const sDb = staffDb();
  const mgrDb = managerDb();
  const rootDb = adminDb();

  await assertSucceeds(getDoc(doc(sDb, 'notifications', 'notif_staff_1')));
  await assertFails(getDoc(doc(sDb, 'notifications', 'notif_mgr_1')));

  // Client create & delete denied even for ADMIN/MANAGER
  await assertFails(
    setDoc(doc(mgrDb, 'notifications', 'notif_spoof'), {
      recipientUid: STAFF_UID,
      senderUid: MANAGER_UID,
      message: 'Spoofed',
      isRead: false,
    })
  );
  await assertFails(deleteDoc(doc(rootDb, 'notifications', 'notif_staff_1')));

  // Recipient cannot tamper message or mark unread; can ONLY set isRead: true
  await assertFails(
    updateDoc(doc(sDb, 'notifications', 'notif_staff_1'), {
      message: 'Altered text',
      isRead: true,
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(sDb, 'notifications', 'notif_staff_1'), {
      isRead: false,
      updatedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(
    updateDoc(doc(sDb, 'notifications', 'notif_staff_1'), {
      isRead: true,
      readAt: new Date().toISOString(),
      updatedAt: serverTimestamp(),
    })
  );
});

test('8. All audit, security, backup, and rate history logs are immutable to clients', async () => {
  const rootDb = adminDb();
  const mgrDb = managerDb();
  const sDb = staffDb();

  const logCollections = [
    'audit_logs',
    'auditLogs',
    'security_logs',
    'securityLogs',
    'auth_audit_logs',
    'rewardAuditLogs',
    'serviceApprovalLogs',
    'reportAuditLogs',
    'system_backup_audit_logs',
    'cscRateHistory',
    'pvcRateHistory',
  ];

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    for (const col of logCollections) {
      await setDoc(doc(db, col, 'log_001'), { eventType: 'SEEDED', summary: 'Immutable' });
    }
  });

  // Even Root ADMIN cannot create, update, or delete any log collection
  for (const col of logCollections) {
    await assertFails(addDoc(collection(rootDb, col), { eventType: 'FORGED' }));
    await assertFails(updateDoc(doc(rootDb, col, 'log_001'), { summary: 'Tampered' }));
    await assertFails(deleteDoc(doc(rootDb, col, 'log_001')));
    await assertFails(getDoc(doc(sDb, col, 'log_001')));
  }

  // High-sensitivity logs: ADMIN only, MANAGER denied
  for (const secCol of [
    'security_logs',
    'securityLogs',
    'auth_audit_logs',
    'reportAuditLogs',
    'system_backup_audit_logs',
  ]) {
    await assertSucceeds(getDoc(doc(rootDb, secCol, 'log_001')));
    await assertFails(getDoc(doc(mgrDb, secCol, 'log_001')));
  }

  // Operational logs: ADMIN & MANAGER read allowed, STAFF denied
  for (const opLogCol of ['audit_logs', 'auditLogs', 'serviceApprovalLogs', 'rewardAuditLogs', 'cscRateHistory', 'pvcRateHistory']) {
    await assertSucceeds(getDoc(doc(mgrDb, opLogCol, 'log_001')));
    await assertFails(getDoc(doc(sDb, opLogCol, 'log_001')));
  }
});

test('9. ERP customers, applications, subcollections, batch writes, and transactions enforce RBAC & integrity', async () => {
  const rootDb = adminDb();
  const mgrDb = managerDb();
  const s1Db = staffDb(STAFF_UID);
  const s2Db = staffDb(STAFF_TWO_UID, 'staff2@muncomputer.local');

  // STAFF creates customer with valid schema and own createdByUid
  await assertSucceeds(
    setDoc(doc(s1Db, 'customers', 'cust_001'), {
      customerId: 'cust_001',
      fullName: 'Ramesh Mondal',
      mobile: '9830112233',
      status: 'Active',
      createdByUid: STAFF_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  // STAFF cannot spoof createdByUid or store aadhaarEncrypted
  await assertFails(
    setDoc(doc(s1Db, 'customers', 'cust_spoof'), {
      customerId: 'cust_spoof',
      fullName: 'Spoofed Creator',
      mobile: '9830112234',
      status: 'Active',
      createdByUid: MANAGER_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(doc(s1Db, 'customers', 'cust_secret'), {
      customerId: 'cust_secret',
      fullName: 'Secret Leak',
      mobile: '9830112235',
      status: 'Active',
      aadhaarEncrypted: 'cipher',
      createdByUid: STAFF_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  // STAFF cannot delete customers; ADMIN can
  await assertFails(deleteDoc(doc(s1Db, 'customers', 'cust_001')));
  await assertSucceeds(
    updateDoc(doc(mgrDb, 'customers', 'cust_001'), {
      fullName: 'Ramesh Mondal Updated',
      updatedAt: serverTimestamp(),
    })
  );

  // Batch write: STAFF atomically creates application + subcollection document
  const goodBatch = writeBatch(s1Db);
  goodBatch.set(doc(s1Db, 'applications', 'MCA_001'), {
    applicationNo: 'MCA_001',
    customerId: 'cust_001',
    serviceId: 'SRV_PAN_01',
    status: 'Submitted',
    createdByUid: STAFF_UID,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  goodBatch.set(doc(s1Db, 'applications', 'MCA_001', 'documents', 'doc_1'), {
    originalName: 'pan_form.pdf',
    createdByUid: STAFF_UID,
  });
  await assertSucceeds(goodBatch.commit());

  // Mixed batch attempting to forge an audit log fails atomically
  const badBatch = writeBatch(rootDb);
  badBatch.set(doc(rootDb, 'applications', 'MCA_002'), {
    applicationNo: 'MCA_002',
    customerId: 'cust_001',
    serviceId: 'SRV_PAN_01',
    status: 'Submitted',
    createdByUid: ROOT_ADMIN_UID,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  badBatch.set(doc(rootDb, 'audit_logs', 'forged_in_batch'), { action: 'FORGE' });
  await assertFails(badBatch.commit());

  // Other STAFF cannot update MCA_001 unless assigned; MANAGER can update via transaction
  await assertFails(
    updateDoc(doc(s2Db, 'applications', 'MCA_001'), {
      status: 'Completed',
      updatedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(
    runTransaction(mgrDb, async (tx) => {
      const ref = doc(mgrDb, 'applications', 'MCA_001');
      const snap = await tx.get(ref);
      assert.ok(snap.exists());
      tx.update(ref, { status: 'Under Review', updatedAt: serverTimestamp() });
    })
  );
});

test('10. Financial, payroll, admin settings, sharded system internals, and unknown collections block unauthorized roles', async () => {
  const rootDb = adminDb();
  const mgrDb = managerDb();
  const sDb = staffDb();

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'payments', 'pay_001'), {
      amount: 500,
      createdByUid: ROOT_ADMIN_UID,
    });
    await setDoc(doc(db, 'payrollRuns', 'run_001'), { total: 45000 });
    await setDoc(doc(db, 'settings', 'integrationsConfig'), { fast2smsKey: 'secret' });
    await setDoc(doc(db, 'settings', 'companyProfile'), { companyName: 'MUN COMPUTER' });
    await setDoc(doc(db, 'financeFraudAlerts', 'fa_001'), { severity: 'HIGH' });
    await setDoc(doc(db, 'systemSecurityConfig', 'cfg_01'), { key: 'x' });
    await setDoc(doc(db, 'arbitrary_unknown_collection', 'x1'), { test: 1 });
  });

  // STAFF blocked from financial, payroll, governance, secrets, backups, unknown collections
  await assertFails(getDoc(doc(sDb, 'payments', 'pay_001')));
  await assertFails(getDoc(doc(sDb, 'payrollRuns', 'run_001')));
  await assertFails(getDoc(doc(sDb, 'financeFraudAlerts', 'fa_001')));
  await assertFails(getDoc(doc(sDb, 'settings', 'integrationsConfig')));
  await assertFails(setDoc(doc(sDb, 'settings', 'companyProfile'), { companyName: 'Hacked' }));
  await assertFails(getDoc(doc(sDb, 'systemSecurityConfig', 'cfg_01')));
  await assertFails(getDoc(doc(sDb, 'arbitrary_unknown_collection', 'x1')));

  // MANAGER can read payments, cannot delete payments, cannot read payrollRuns or financeFraudAlerts or edit settings
  await assertSucceeds(getDoc(doc(mgrDb, 'payments', 'pay_001')));
  await assertFails(deleteDoc(doc(mgrDb, 'payments', 'pay_001')));
  await assertFails(getDoc(doc(mgrDb, 'payrollRuns', 'run_001')));
  await assertFails(getDoc(doc(mgrDb, 'financeFraudAlerts', 'fa_001')));
  await assertFails(setDoc(doc(mgrDb, 'settings', 'companyProfile'), { companyName: 'MgrOverride' }));

  // Even Root ADMIN cannot read locked integration secrets or sharded systemSecurityConfig directly
  await assertFails(getDoc(doc(rootDb, 'settings', 'integrationsConfig')));
  await assertFails(getDoc(doc(rootDb, 'systemSecurityConfig', 'cfg_01')));
  await assertFails(getDoc(doc(rootDb, 'arbitrary_unknown_collection', 'x1')));
  await assertSucceeds(getDoc(doc(rootDb, 'payrollRuns', 'run_001')));
});
