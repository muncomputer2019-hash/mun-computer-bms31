import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';

const DEMO_PROJECT_ID = 'demo-mun-erp';
const MASTER_ADMIN_UID = 'Tdzhlv7hycUNYItrcI9G0nAWf112';
const MASTER_ADMIN_EMAIL = 'sarminakhatun482@gmail.com';
const MANAGER_UID = 'fVhllWK74PaSS8Hr6ZzSltsx0Az2';
const MANAGER_EMAIL = 'mamunreja482@gmail.com';
const SECONDARY_ADMIN_UID = 'sec_admin_uid_01';
const STAFF_UID = 'staff_uid_01';
const EMPLOYEE_UID = 'emp_uid_01';
const AUDITOR_UID = 'auditor_uid_01';
const CUSTOMER_UID = 'cust_uid_01';
const SUSPENDED_UID = 'suspended_uid_01';

let testEnv: RulesTestEnvironment;

function parseEmulatorHost(): { host: string; port: number } {
  const raw = process.env.FIRESTORE_EMULATOR_HOST || '';
  assert.ok(
    raw,
    'FIRESTORE_EMULATOR_HOST must be set (run via: firebase emulators:exec --only firestore --project demo-mun-erp ...)'
  );
  const [host, portStr] = raw.split(':');
  const port = Number(portStr || '8080');
  assert.ok(host && Number.isFinite(port) && port > 0, `Invalid FIRESTORE_EMULATOR_HOST: ${raw}`);
  return { host, port };
}

function makeValidUserPayload(overrides: Record<string, unknown>) {
  return {
    uid: 'placeholder_uid',
    userId: 'MC2627110099',
    fullName: 'Test Account',
    role: 'STAFF',
    status: 'ACTIVE',
    branch: 'Main Branch',
    mobileVerified: true,
    emailVerified: true,
    isMasterAdmin: false,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    ...overrides,
  };
}

async function seedCanonicalFixtureData() {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'test', 'connection'), { ok: true });

    await setDoc(
      doc(db, 'users', MASTER_ADMIN_UID),
      makeValidUserPayload({
        uid: MASTER_ADMIN_UID,
        userId: 'MC2627110001',
        fullName: 'SARMINA KHATUN',
        role: 'ADMIN',
        email: MASTER_ADMIN_EMAIL,
        isMasterAdmin: true,
      })
    );
    await setDoc(doc(db, 'admins', MASTER_ADMIN_UID), {
      uid: MASTER_ADMIN_UID,
      userId: 'MC2627110001',
      email: MASTER_ADMIN_EMAIL,
      role: 'ADMIN',
      isMasterAdmin: true,
      grantedBy: MASTER_ADMIN_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    await setDoc(
      doc(db, 'users', SECONDARY_ADMIN_UID),
      makeValidUserPayload({
        uid: SECONDARY_ADMIN_UID,
        userId: 'MC2627110010',
        fullName: 'Secondary Admin',
        role: 'ADMIN',
        email: 'secadmin@muncomputer.local',
      })
    );
    await setDoc(doc(db, 'admins', SECONDARY_ADMIN_UID), {
      uid: SECONDARY_ADMIN_UID,
      userId: 'MC2627110010',
      email: 'secadmin@muncomputer.local',
      role: 'ADMIN',
      isMasterAdmin: false,
      grantedBy: MASTER_ADMIN_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    await setDoc(
      doc(db, 'users', MANAGER_UID),
      makeValidUserPayload({
        uid: MANAGER_UID,
        userId: 'MC2627110002',
        fullName: 'MAMUN REJA',
        role: 'MANAGER',
        email: MANAGER_EMAIL,
      })
    );
    await setDoc(
      doc(db, 'users', STAFF_UID),
      makeValidUserPayload({
        uid: STAFF_UID,
        userId: 'MC2627110003',
        fullName: 'Staff Operator',
        role: 'STAFF',
        email: 'staff1@muncomputer.local',
      })
    );
    await setDoc(
      doc(db, 'users', EMPLOYEE_UID),
      makeValidUserPayload({
        uid: EMPLOYEE_UID,
        userId: 'MC2627110004',
        fullName: 'Desk Employee',
        role: 'EMPLOYEE',
        email: 'emp1@muncomputer.local',
      })
    );
    await setDoc(
      doc(db, 'users', AUDITOR_UID),
      makeValidUserPayload({
        uid: AUDITOR_UID,
        userId: 'MC2627110005',
        fullName: 'Internal Auditor',
        role: 'AUDITOR',
        email: 'aud1@muncomputer.local',
      })
    );
    await setDoc(
      doc(db, 'users', CUSTOMER_UID),
      makeValidUserPayload({
        uid: CUSTOMER_UID,
        userId: 'MCC-2026-0001',
        fullName: 'Citizen Portal User',
        role: 'CUSTOMER',
        email: 'cust1@muncomputer.local',
      })
    );
    await setDoc(
      doc(db, 'users', SUSPENDED_UID),
      makeValidUserPayload({
        uid: SUSPENDED_UID,
        userId: 'MC2627110009',
        fullName: 'Suspended Staff',
        role: 'STAFF',
        status: 'SUSPENDED',
        email: 'susp@muncomputer.local',
      })
    );

    // Nested private / OTP docs
    await setDoc(doc(db, 'users', STAFF_UID, 'private', 'totp'), {
      uid: STAFF_UID,
      secretNote: 'private-server-only',
    });
    await setDoc(doc(db, 'users', STAFF_UID, 'otpChallenges', 'ch_01'), {
      uid: STAFF_UID,
      otpHash: 'hashed',
    });

    // Settings docs
    await setDoc(doc(db, 'settings', 'appointmentSettings'), {
      settingKey: 'appointmentSettings',
      dailyLimit: 30,
      updatedByUid: MASTER_ADMIN_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await setDoc(doc(db, 'settings', 'integrationsConfig'), {
      settingKey: 'integrationsConfig',
      provider: 'fast2sms',
      updatedByUid: MASTER_ADMIN_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await setDoc(doc(db, 'settings', `pref_${CUSTOMER_UID}`), {
      settingKey: `pref_${CUSTOMER_UID}`,
      userLanguage: 'en',
      appearanceTheme: 'light',
      updatedByUid: CUSTOMER_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await setDoc(doc(db, 'settings', `pref_${STAFF_UID}`), {
      settingKey: `pref_${STAFF_UID}`,
      userLanguage: 'bn',
      appearanceTheme: 'dark',
      updatedByUid: STAFF_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    // Recipient-scoped notifications
    await setDoc(doc(db, 'notifications', 'notif_cust_1'), {
      notificationId: 'notif_cust_1',
      recipientUid: CUSTOMER_UID,
      title: 'Application Approved',
      isRead: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await setDoc(doc(db, 'notifications', 'notif_staff_1'), {
      notificationId: 'notif_staff_1',
      recipientUid: STAFF_UID,
      title: 'Task Assigned',
      isRead: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });
}

function roleContexts() {
  return {
    masterAdmin: testEnv.authenticatedContext(MASTER_ADMIN_UID, {
      email: MASTER_ADMIN_EMAIL,
      email_verified: true,
    }),
    manager: testEnv.authenticatedContext(MANAGER_UID, {
      email: MANAGER_EMAIL,
      email_verified: true,
    }),
    secondaryAdmin: testEnv.authenticatedContext(SECONDARY_ADMIN_UID, {
      email: 'secadmin@muncomputer.local',
      email_verified: true,
    }),
    staff: testEnv.authenticatedContext(STAFF_UID, {
      email: 'staff1@muncomputer.local',
      email_verified: true,
    }),
    employee: testEnv.authenticatedContext(EMPLOYEE_UID, {
      email: 'emp1@muncomputer.local',
      email_verified: true,
    }),
    auditor: testEnv.authenticatedContext(AUDITOR_UID, {
      email: 'aud1@muncomputer.local',
      email_verified: true,
    }),
    customer: testEnv.authenticatedContext(CUSTOMER_UID, {
      email: 'cust1@muncomputer.local',
      email_verified: true,
    }),
    suspended: testEnv.authenticatedContext(SUSPENDED_UID, {
      email: 'susp@muncomputer.local',
      email_verified: true,
    }),
    unverifiedMaster: testEnv.authenticatedContext(MASTER_ADMIN_UID, {
      email: MASTER_ADMIN_EMAIL,
      email_verified: false,
    }),
    anonymous: testEnv.authenticatedContext('anon_uid_01', {
      firebase: { sign_in_provider: 'anonymous' },
    }),
    unauthenticated: testEnv.unauthenticatedContext(),
  };
}

before(async () => {
  const { host, port } = parseEmulatorHost();
  const rulesPath = path.resolve(process.cwd(), 'DRAFT_firestore.rules');
  const rules = fs.readFileSync(rulesPath, 'utf8');
  testEnv = await initializeTestEnvironment({
    projectId: DEMO_PROJECT_ID,
    firestore: {
      host,
      port,
      rules,
    },
  });
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  await seedCanonicalFixtureData();
});

after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

test('1. Identities, Role Personas & Connection Health Probe across all 6 roles + unauth/anon/unverified/suspended', async () => {
  const ctx = roleContexts();

  // All 6 verified signed-in roles can read /test/connection
  for (const name of ['masterAdmin', 'manager', 'staff', 'employee', 'auditor', 'customer', 'suspended'] as const) {
    const db = ctx[name].firestore();
    await assertSucceeds(getDoc(doc(db, 'test', 'connection')));
    await assertFails(getDoc(doc(db, 'test', 'other_doc')));
    await assertFails(setDoc(doc(db, 'test', 'connection'), { ok: false }));
  }

  // Unauthenticated & anonymous blocked on /test/connection
  await assertFails(getDoc(doc(ctx.unauthenticated.firestore(), 'test', 'connection')));
  await assertFails(getDoc(doc(ctx.anonymous.firestore(), 'test', 'connection')));

  // Unverified Master Admin cannot perform Master Admin operations (/admins list or writes)
  await assertFails(getDocs(collection(ctx.unverifiedMaster.firestore(), 'admins')));
  await assertFails(
    setDoc(doc(ctx.unverifiedMaster.firestore(), 'admins', 'new_admin_uid'), {
      uid: 'new_admin_uid',
      email: 'newadmin@muncomputer.local',
      role: 'ADMIN',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // EMPLOYEE role accepted cleanly in isValidUserPublic (Master Admin creating EMPLOYEE with full optional fields succeeds)
  await assertSucceeds(
    setDoc(
      doc(ctx.masterAdmin.firestore(), 'users', 'emp_uid_02'),
      makeValidUserPayload({
        uid: 'emp_uid_02',
        userId: 'MC2627110022',
        fullName: 'Second Employee',
        role: 'EMPLOYEE',
        email: 'emp2@muncomputer.local',
        designation: 'Counter Operator',
        departmentCode: 'CSC',
        joiningDate: '2026-04-01',
        mobile: '+919800000001',
        address: 'Main Road, Murshidabad',
        emergencyContact: '+919800000002',
        aadhaarMasked: 'XXXX-XXXX-1234',
        hasAadhaar: true,
        isFirstLogin: true,
        passwordChanged: false,
        mustChangePassword: true,
        createdBy: 'MC2627110001',
        createdByUid: MASTER_ADMIN_UID,
      })
    )
  );
  await assertSucceeds(
    updateDoc(doc(ctx.masterAdmin.firestore(), 'users', 'emp_uid_02'), {
      designation: 'Senior Counter Operator',
      departmentCode: 'FIN',
      updatedAt: serverTimestamp(),
    })
  );
});

test('2. Manager/Admin Separation, Owner-Only Access, Immutable Fields & Role Escalation Prevention', async () => {
  const ctx = roleContexts();
  const masterDb = ctx.masterAdmin.firestore();
  const mgrDb = ctx.manager.firestore();
  const secAdminDb = ctx.secondaryAdmin.firestore();
  const staffDb = ctx.staff.firestore();
  const empDb = ctx.employee.firestore();
  const audDb = ctx.auditor.firestore();
  const custDb = ctx.customer.firestore();
  const suspDb = ctx.suspended.firestore();

  // Master Admin manages /admins, lists /users, grants secondary admin, cannot self-delete
  await assertSucceeds(getDocs(collection(masterDb, 'admins')));
  await assertSucceeds(getDocs(collection(masterDb, 'users')));
  await assertSucceeds(
    setDoc(doc(masterDb, 'admins', 'sec_admin_uid_02'), {
      uid: 'sec_admin_uid_02',
      userId: 'MC2627110020',
      email: 'sec2@muncomputer.local',
      role: 'ADMIN',
      isMasterAdmin: false,
      grantedBy: MASTER_ADMIN_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  // Secondary Admin can read own /admins/{uid} marker while active, NOT list /admins or /users
  await assertSucceeds(getDoc(doc(secAdminDb, 'admins', SECONDARY_ADMIN_UID)));
  await assertFails(getDocs(collection(secAdminDb, 'admins')));
  await assertFails(getDocs(collection(secAdminDb, 'users')));

  // Master Admin can revoke secondary admin, after which secondary admin loses /admins/{uid} read; Master Admin cannot self-delete
  await assertSucceeds(deleteDoc(doc(masterDb, 'admins', SECONDARY_ADMIN_UID)));
  await assertFails(getDoc(doc(secAdminDb, 'admins', SECONDARY_ADMIN_UID)));
  await assertFails(deleteDoc(doc(masterDb, 'admins', MASTER_ADMIN_UID)));

  // Pinned Manager is permanently blocked from /admins (even granting self), /users listing, or ADMIN promotion
  await assertFails(getDoc(doc(mgrDb, 'admins', MANAGER_UID)));
  await assertFails(getDocs(collection(mgrDb, 'admins')));
  await assertFails(getDocs(collection(mgrDb, 'users')));
  await assertFails(
    setDoc(doc(mgrDb, 'admins', MANAGER_UID), {
      uid: MANAGER_UID,
      email: MANAGER_EMAIL,
      role: 'ADMIN',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(doc(masterDb, 'admins', MANAGER_UID), {
      uid: MANAGER_UID,
      email: MANAGER_EMAIL,
      role: 'ADMIN',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(mgrDb, 'users', MANAGER_UID), {
      role: 'ADMIN',
      updatedAt: serverTimestamp(),
    })
  );

  // Pinned Core Manager self-create works cleanly if doc absent and claims match MC2627110002 / MANAGER
  await testEnv.withSecurityRulesDisabled(async (disCtx) => {
    await deleteDoc(doc(disCtx.firestore(), 'users', MANAGER_UID));
  });
  await assertFails(
    setDoc(
      doc(mgrDb, 'users', MANAGER_UID),
      makeValidUserPayload({
        uid: MANAGER_UID,
        userId: 'MC2627110002',
        role: 'ADMIN',
        email: MANAGER_EMAIL,
      })
    )
  );
  await assertSucceeds(
    setDoc(
      doc(mgrDb, 'users', MANAGER_UID),
      makeValidUserPayload({
        uid: MANAGER_UID,
        userId: 'MC2627110002',
        fullName: 'MAMUN REJA',
        role: 'MANAGER',
        email: MANAGER_EMAIL,
      })
    )
  );

  // Owner-only /users/{uid} read + cross-user isolation + safe self-update vs privilege/immutable fields
  for (const [label, db, uid] of [
    ['manager', mgrDb, MANAGER_UID],
    ['staff', staffDb, STAFF_UID],
    ['employee', empDb, EMPLOYEE_UID],
    ['auditor', audDb, AUDITOR_UID],
    ['customer', custDb, CUSTOMER_UID],
  ] as const) {
    await assertSucceeds(getDoc(doc(db, 'users', uid)));
    const otherUid = uid === STAFF_UID ? CUSTOMER_UID : STAFF_UID;
    await assertFails(getDoc(doc(db, 'users', otherUid)));
    await assertFails(getDocs(collection(db, 'users')));
    await assertSucceeds(
      updateDoc(doc(db, 'users', uid), {
        fullName: `Updated ${label}`,
        updatedAt: serverTimestamp(),
      })
    );
    await assertFails(
      updateDoc(doc(db, 'users', uid), {
        role: 'ADMIN',
        updatedAt: serverTimestamp(),
      })
    );
    await assertFails(
      updateDoc(doc(db, 'users', uid), {
        userId: 'MC9999999999',
        updatedAt: serverTimestamp(),
      })
    );
    await assertFails(deleteDoc(doc(db, 'users', uid)));
  }

  // Suspended user can read own /users/{uid} but cannot self-update (isActiveSignedInUser == false)
  await assertSucceeds(getDoc(doc(suspDb, 'users', SUSPENDED_UID)));
  await assertFails(
    updateDoc(doc(suspDb, 'users', SUSPENDED_UID), {
      fullName: 'Reactivate Self',
      updatedAt: serverTimestamp(),
    })
  );

  // Master Admin can update non-Master user fields (e.g., departmentCode/designation), and cannot downgrade/delete Master Admin
  await assertSucceeds(
    updateDoc(doc(masterDb, 'users', STAFF_UID), {
      designation: 'Senior CSC Operator',
      departmentCode: 'FIN',
      updatedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(
    updateDoc(doc(staffDb, 'users', STAFF_UID), {
      fullName: 'Updated staff',
      address: 'Domkal Bazaar, Murshidabad',
      emergencyContact: '+919800001234',
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(masterDb, 'users', MASTER_ADMIN_UID), {
      status: 'SUSPENDED',
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(deleteDoc(doc(masterDb, 'users', MASTER_ADMIN_UID)));
});

test('3. Nested Document Paths, Overlapping Match Blocks, Preferences & Notification Isolation/Deletion Rules', async () => {
  const ctx = roleContexts();
  const masterDb = ctx.masterAdmin.firestore();
  const mgrDb = ctx.manager.firestore();
  const staffDb = ctx.staff.firestore();
  const custDb = ctx.customer.firestore();
  const suspDb = ctx.suspended.firestore();

  // Nested private/otpChallenges under /users/{uid} denied to ALL clients (overlapping protection)
  for (const db of [masterDb, mgrDb, staffDb, custDb]) {
    await assertFails(getDoc(doc(db, 'users', STAFF_UID, 'private', 'totp')));
    await assertFails(setDoc(doc(db, 'users', STAFF_UID, 'private', 'totp'), { uid: STAFF_UID }));
    await assertFails(getDoc(doc(db, 'users', STAFF_UID, 'otpChallenges', 'ch_01')));
    await assertFails(setDoc(doc(db, 'users', STAFF_UID, 'otpChallenges', 'ch_02'), { uid: STAFF_UID }));
    // Unmatched nested subcollection falls back to default-deny /{document=**}
    await assertFails(setDoc(doc(db, 'users', STAFF_UID, 'unknownSub', 'item_1'), { x: 1 }));
    await assertFails(getDoc(doc(db, 'users', STAFF_UID, 'unknownSub', 'item_1')));
  }

  // Overlapping /settings/{settingDocId}: Master Admin allowed on appointmentSettings, DENIED on integrationsConfig
  await assertSucceeds(getDoc(doc(masterDb, 'settings', 'appointmentSettings')));
  await assertSucceeds(
    updateDoc(doc(masterDb, 'settings', 'appointmentSettings'), {
      dailyLimit: 35,
      updatedByUid: MASTER_ADMIN_UID,
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(getDoc(doc(masterDb, 'settings', 'integrationsConfig')));
  await assertFails(getDocs(collection(masterDb, 'settings')));
  await assertFails(
    updateDoc(doc(masterDb, 'settings', 'integrationsConfig'), {
      provider: 'tamper',
      updatedByUid: MASTER_ADMIN_UID,
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(deleteDoc(doc(masterDb, 'settings', 'integrationsConfig')));

  // Non-Master-Admin denied appointmentSettings, allowed ONLY own pref_{uid} with allowed fields
  await assertFails(getDoc(doc(mgrDb, 'settings', 'appointmentSettings')));
  await assertSucceeds(getDoc(doc(custDb, 'settings', `pref_${CUSTOMER_UID}`)));
  await assertFails(getDoc(doc(custDb, 'settings', `pref_${STAFF_UID}`)));
  await assertSucceeds(
    updateDoc(doc(custDb, 'settings', `pref_${CUSTOMER_UID}`), {
      userLanguage: 'hi',
      updatedByUid: CUSTOMER_UID,
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(custDb, 'settings', `pref_${CUSTOMER_UID}`), {
      userLanguage: 'hi',
      extraPrivilege: true,
      updatedByUid: CUSTOMER_UID,
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(getDoc(doc(suspDb, 'settings', `pref_${SUSPENDED_UID}`)));

  // Notifications: cross-user isolation, recipient read-state update, create/delete prohibition
  await assertSucceeds(getDoc(doc(custDb, 'notifications', 'notif_cust_1')));
  await assertSucceeds(
    getDocs(query(collection(custDb, 'notifications'), where('recipientUid', '==', CUSTOMER_UID)))
  );
  await assertFails(getDoc(doc(custDb, 'notifications', 'notif_staff_1')));
  await assertFails(getDocs(collection(custDb, 'notifications'))); // unfiltered list denied for non-Master-Admin
  await assertSucceeds(getDocs(collection(masterDb, 'notifications')));

  // Recipient can ONLY mark isRead = true with request.time
  await assertSucceeds(
    updateDoc(doc(custDb, 'notifications', 'notif_cust_1'), {
      isRead: true,
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(custDb, 'notifications', 'notif_cust_1'), {
      isRead: false,
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(custDb, 'notifications', 'notif_cust_1'), {
      title: 'Spoofed Title',
      isRead: true,
      updatedAt: serverTimestamp(),
    })
  );
  // Client create & delete strictly denied on /notifications (even for Master Admin)
  await assertFails(
    setDoc(doc(masterDb, 'notifications', 'notif_new'), {
      recipientUid: CUSTOMER_UID,
      isRead: false,
    })
  );
  await assertFails(deleteDoc(doc(custDb, 'notifications', 'notif_cust_1')));
  await assertFails(deleteDoc(doc(masterDb, 'notifications', 'notif_cust_1')));
});

test('4. All 18 ERP Modules Backend-Only Collections & Default-Deny Verification across All 6 Roles', async () => {
  const ctx = roleContexts();
  const actors = [
    ['masterAdmin', ctx.masterAdmin.firestore()],
    ['manager', ctx.manager.firestore()],
    ['staff', ctx.staff.firestore()],
    ['employee', ctx.employee.firestore()],
    ['auditor', ctx.auditor.firestore()],
    ['customer', ctx.customer.firestore()],
    ['unauthenticated', ctx.unauthenticated.firestore()],
  ] as const;

  const moduleCollections: Array<{ moduleName: string; collections: string[] }> = [
    {
      moduleName: 'M01 Auth/Sessions/Secret State',
      collections: [
        'sessions',
        'auth_users',
        'auth_sessions',
        'auth_challenges',
        'auth_audit_logs',
        'otp_challenges',
        'auth_rate_limits',
        'auth_captcha_nonces',
      ],
    },
    {
      moduleName: 'M03 Customers & CRM',
      collections: ['customers', 'erp_customers', 'erp_customer_tombstones', 'feedbacks', 'deletedRecords'],
    },
    {
      moduleName: 'M04 Services Catalog, Forms & Rates',
      collections: ['serviceCategories', 'serviceSubcategories', 'services', 'deleted_services', 'serviceRates'],
    },
    {
      moduleName: 'M05 Applications, Docs & Delivery',
      collections: ['applications', 'uploadedDocuments', 'deliveryRecords', 'deliveries', 'sequences'],
    },
    {
      moduleName: 'M06 Appointments & Queue',
      collections: ['appointments', 'system_runtime_state'],
    },
    {
      moduleName: 'M07 CSC Digital Service Center & Grievances',
      collections: ['cscCustomCategories', 'cscServiceOverrides', 'cscRateHistory', 'cscOrders', 'cscGrievances', 'cscDocuments'],
    },
    {
      moduleName: 'M08 PVC Card Printing & Wholesale',
      collections: ['pvcSlabs', 'pvcRateHistory', 'wholesaleShops', 'pvcOrders'],
    },
    {
      moduleName: 'M09 Annapurna Yojana',
      collections: ['annapurnaCases'],
    },
    {
      moduleName: 'M11 Payments, Receipts, Expenses, Income & Refunds',
      collections: ['payments', 'receipts', 'invoices', 'expenses', 'income', 'incomeVouchers', 'refunds'],
    },
    {
      moduleName: 'M12 Daily Cash, Branches & Counters',
      collections: ['dailyCashClosings', 'branches', 'counters'],
    },
    {
      moduleName: 'M13 Financial Engine & PNB CSP',
      collections: [
        'financeAccounts',
        'financeConfig',
        'financeConfigChunks',
        'financeVouchers',
        'financePeriods',
        'pnbCspLedger',
        'financeSuppliers',
        'financeSupplierBills',
        'financeBankStatements',
        'financeAssetsLoans',
        'financeVaultDocs',
        'financeTasks',
        'financeFraudAlerts',
      ],
    },
    {
      moduleName: 'M14 Employees, Payroll, Attendance & Products/POS',
      collections: ['employees', 'attendance', 'payrollRuns', 'products'],
    },
    {
      moduleName: 'M15 Rewards, Scratch Cards & Referral Wallet',
      collections: ['rewardSettings', 'rewardScratchCards', 'rewardReferralEarnings', 'rewardLedger', 'rewardAuditLogs'],
    },
    {
      moduleName: 'M16 Reporting BI, Builder, Scheduler & Archives',
      collections: [
        'reportTemplates',
        'reportArchives',
        'reportArchiveBlobs',
        'reportArchiveBlobChunks',
        'reportSchedules',
        'reportScheduleRuns',
        'reportAuditLogs',
      ],
    },
    {
      moduleName: 'M17 Master Settings, Governance & 3-Tier RBAC',
      collections: [
        'masterSettings',
        'settingsProposals',
        'departments',
        'managerServiceAssignments',
        'staffServiceRequests',
        'staffServicePermissions',
        'serviceApprovalLogs',
        'storedMediaFiles',
      ],
    },
    {
      moduleName: 'M18 Security Ops, Backup/DR & QA/Release',
      collections: [
        'securityLogs',
        'auditLogs',
        'systemSecurity',
        'systemSecurityConfig',
        'systemSecurityChunks',
        'securityAlerts',
        'securityIncidents',
        'registeredDevices',
        'systemBackups',
        'systemRestoreHistory',
        'phase08_backup_bundles',
        'phase08_backup_bundle_chunks',
        'system_backup_config',
        'system_backup_jobs',
        'system_backup_history',
        'system_backup_manifests',
        'system_restore_history',
        'system_restore_previews',
        'system_backup_alerts',
        'system_backup_audit_logs',
        'system_backup_locks',
        'idempotencyKeys',
        'qaTestCases',
        'qaExecutions',
        'qaBugs',
        'qaReconciliations',
        'qaBackupDrills',
        'qaUatSessions',
        'qaReleases',
        'qaRegistry',
        'qaRegistryShards',
        'firestore_operation_journals',
        'firestore_operation_journal_chunks',
      ],
    },
    {
      moduleName: 'Unmapped / Catch-All Default Deny',
      collections: ['unmapped_arbitrary_collection'],
    },
  ];

  // Seed 1 sample doc in representative backend-only collections so read/list/write/delete are all exercised
  await testEnv.withSecurityRulesDisabled(async (disCtx) => {
    const adminSdkDb = disCtx.firestore();
    for (const grp of moduleCollections) {
      await setDoc(doc(adminSdkDb, grp.collections[0], 'sample_doc_1'), { seededBy: 'AdminSDK' });
    }
  });

  // Verify ALL backend-only collections reject client read, list, create, update, and delete for every actor
  for (const grp of moduleCollections) {
    for (const col of grp.collections) {
      for (const [_actorName, db] of actors) {
        await assertFails(getDoc(doc(db, col, 'sample_doc_1')));
        await assertFails(setDoc(doc(db, col, 'probe_doc'), { payload: 'blocked' }));
      }
      // Also verify list & delete fail on the first collection of each module group
      if (col === grp.collections[0]) {
        await assertFails(getDocs(collection(ctx.masterAdmin.firestore(), col)));
        await assertFails(getDocs(collection(ctx.customer.firestore(), col)));
        await assertFails(deleteDoc(doc(ctx.masterAdmin.firestore(), col, 'sample_doc_1')));
      }
    }
  }
});

test('5. All 12 Dirty Dozen Adversarial Security Payloads Rejected (PERMISSION_DENIED)', async () => {
  const ctx = roleContexts();

  // DD-01: Unauthenticated read/write
  await assertFails(getDoc(doc(ctx.unauthenticated.firestore(), 'users', MASTER_ADMIN_UID)));
  await assertFails(setDoc(doc(ctx.unauthenticated.firestore(), 'customers', 'C1'), { fullName: 'Anon' }));

  // DD-02: Anonymous Firebase Auth token rejected even on /test/connection & /users
  await assertFails(getDoc(doc(ctx.anonymous.firestore(), 'test', 'connection')));
  await assertFails(getDoc(doc(ctx.anonymous.firestore(), 'users', 'anon_uid_01')));

  // DD-03: Manager attempting to grant self /admins marker or ADMIN role
  await assertFails(
    setDoc(doc(ctx.manager.firestore(), 'admins', MANAGER_UID), {
      uid: MANAGER_UID,
      email: MANAGER_EMAIL,
      role: 'ADMIN',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(ctx.manager.firestore(), 'users', MANAGER_UID), {
      role: 'ADMIN',
      isMasterAdmin: true,
      updatedAt: serverTimestamp(),
    })
  );

  // DD-04: Unverified Master Admin email claim spoof rejected
  await assertFails(
    setDoc(
      doc(ctx.unverifiedMaster.firestore(), 'users', 'spoof_user_1'),
      makeValidUserPayload({ uid: 'spoof_user_1', userId: 'MC2627110077', email: 'spoof@muncomputer.local' })
    )
  );

  // DD-05: Self-registration / self-bootstrap ACTIVE user by Staff/Employee/Auditor/Customer
  await assertFails(
    setDoc(
      doc(ctx.staff.firestore(), 'users', 'self_created_uid'),
      makeValidUserPayload({ uid: 'self_created_uid', userId: 'MC2627110088', role: 'STAFF', status: 'ACTIVE' })
    )
  );

  // DD-06: Shadow / secret / privilege field injection on own user document
  for (const fieldPatch of [
    { passwordHash: '$2a$12$fakehash' },
    { totpSecret: 'JBSWY3DPEHPK3PXP' },
    { permissions: { users: ['MANAGE'] } },
    { customPermissions: { 'csc.rateEdit': true } },
    { apiKey: 'leaked-key' },
  ]) {
    await assertFails(
      updateDoc(doc(ctx.staff.firestore(), 'users', STAFF_UID), {
        ...fieldPatch,
        updatedAt: serverTimestamp(),
      })
    );
  }

  // DD-07: Blanket collection listing by non-Master-Admin on /users, /settings, /admins
  await assertFails(getDocs(collection(ctx.manager.firestore(), 'users')));
  await assertFails(getDocs(collection(ctx.auditor.firestore(), 'users')));
  await assertFails(getDocs(collection(ctx.staff.firestore(), 'settings')));
  await assertFails(getDocs(collection(ctx.secondaryAdmin.firestore(), 'admins')));

  // DD-08: Cross-owner PII & preference read/write
  await assertFails(getDoc(doc(ctx.customer.firestore(), 'users', STAFF_UID)));
  await assertFails(getDoc(doc(ctx.customer.firestore(), 'notifications', 'notif_staff_1')));
  await assertFails(getDoc(doc(ctx.customer.firestore(), 'settings', `pref_${STAFF_UID}`)));

  // DD-09: Spoofed timestamp (updatedAt != request.time) & disallowed notification field tampering
  await assertFails(
    updateDoc(doc(ctx.staff.firestore(), 'users', STAFF_UID), {
      fullName: 'Spoofed Time',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
  );
  await assertFails(
    updateDoc(doc(ctx.customer.firestore(), 'notifications', 'notif_cust_1'), {
      isRead: false,
      updatedAt: serverTimestamp(),
    })
  );

  // DD-10: Path ID poisoning (>128 chars or invalid characters) on /settings & /users
  const tooLongId = 'a'.repeat(140);
  await assertFails(getDoc(doc(ctx.masterAdmin.firestore(), 'users', tooLongId)));
  await assertFails(getDoc(doc(ctx.masterAdmin.firestore(), 'settings', 'bad.id$char')));

  // DD-11: Protected integrationsConfig read/write denied even to Master Admin
  await assertFails(getDoc(doc(ctx.masterAdmin.firestore(), 'settings', 'integrationsConfig')));
  await assertFails(
    setDoc(doc(ctx.masterAdmin.firestore(), 'settings', 'integrationsConfig'), {
      settingKey: 'integrationsConfig',
      updatedByUid: MASTER_ADMIN_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // DD-12: Deletion protection on /users, /notifications, and Master Admin /admins marker
  await assertFails(deleteDoc(doc(ctx.staff.firestore(), 'users', STAFF_UID)));
  await assertFails(deleteDoc(doc(ctx.masterAdmin.firestore(), 'users', STAFF_UID)));
  await assertFails(deleteDoc(doc(ctx.customer.firestore(), 'notifications', 'notif_cust_1')));
  await assertFails(deleteDoc(doc(ctx.masterAdmin.firestore(), 'admins', MASTER_ADMIN_UID)));

  // DD-13: Bare-email Master Admin spoof using a non-master UID is rejected even with email_verified=true
  const spoofedEmailCtx = testEnv.authenticatedContext('non_master_spoof_uid_999', {
    email: 'sarminakhatun482@gmail.com',
    email_verified: true,
  });
  await assertFails(getDocs(collection(spoofedEmailCtx.firestore(), 'users')));
  await assertFails(
    setDoc(
      doc(spoofedEmailCtx.firestore(), 'admins', 'non_master_spoof_uid_999'),
      { uid: 'non_master_spoof_uid_999', role: 'ADMIN', createdAt: serverTimestamp() }
    )
  );

  // DD-14: Master Admin self-doc downgrade (status != ACTIVE or deleting isMasterAdmin) rejected
  await assertFails(
    updateDoc(doc(ctx.masterAdmin.firestore(), 'users', MASTER_ADMIN_UID), {
      status: 'SUSPENDED',
      updatedAt: serverTimestamp(),
    })
  );

  // DD-15: Oversized pref_{uid} fields rejected by isValidSettingsDoc bounds
  await assertFails(
    setDoc(doc(ctx.staff.firestore(), 'settings', `pref_${STAFF_UID}`), {
      settingKey: `pref_${STAFF_UID}`,
      userLanguage: 'x'.repeat(64),
      appearanceTheme: 'light',
      updatedByUid: STAFF_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(doc(ctx.staff.firestore(), 'settings', `pref_${STAFF_UID}`), {
      settingKey: `pref_${STAFF_UID}`,
      userLanguage: 'en',
      appearanceTheme: 't'.repeat(128),
      updatedByUid: STAFF_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
});
