/**
 * SL-20 — Firebase Storage Security Rules Emulator Test Suite
 *
 * Requires Java JDK 21+ and the Firebase Emulator Suite (`firestore` + `storage`):
 *   firebase emulators:exec --only firestore,storage --project demo-mun-erp \
 *     "npx tsx --test tests/storage.rules.emulator.test.ts"
 *
 * Tests BOTH:
 *   Part A: Active `storage.rules` (global deny-all while Firebase Storage is disabled by policy).
 *   Part B: Staging activation candidate `DRAFT_storage_activation.rules` across ALL 20 SL-20 cases:
 *     1. Unauthenticated upload denied
 *     2. Unauthenticated download denied
 *     3. Authorized customer upload allowed
 *     4. Authorized customer download allowed
 *     5. Customer A cannot read Customer B's file
 *     6. Customer A cannot overwrite Customer B's file
 *     7. Customer A cannot delete Customer B's file
 *     8. Unauthorized Staff access denied (unassigned customer/app)
 *     9. Authorized Staff access follows verified role policy
 *    10. Manager access follows verified role policy
 *    11. Master Admin access follows verified policy
 *    12. Unauthorized finance attachment access denied (Customer & Staff)
 *    13. Unauthorized application document access denied
 *    14. Unauthorized file listing denied
 *    15. Forged customerId denied
 *    16. Forged UID or privilege metadata denied
 *    17. Path traversal / path manipulation denied
 *    18. Unauthorized overwrite denied
 *    19. Unauthorized delete denied
 *    20. Disallowed MIME type, executable extension, and >size cap denied
 */
import test, { describe, before, after } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  ref,
  uploadBytes,
  getBytes,
  deleteObject,
  listAll,
} from 'firebase/storage';
import { doc, setDoc } from 'firebase/firestore';

const PROJECT_ID = 'demo-mun-erp';
const ROOT = process.cwd();
const ACTIVE_STORAGE_RULES = fs.readFileSync(path.join(ROOT, 'storage.rules'), 'utf8');
const CANDIDATE_STORAGE_RULES = fs.readFileSync(
  path.join(ROOT, 'DRAFT_storage_activation.rules'),
  'utf8'
);
const FIRESTORE_RULES = fs.readFileSync(path.join(ROOT, 'firestore.rules'), 'utf8');

const MASTER_UID = 'Tdzhlv7hycUNYItrcI9G0nAWf112';
const MASTER_EMAIL = 'sarminakhatun482@gmail.com';
const MANAGER_UID = 'fVhllWK74PaSS8Hr6ZzSltsx0Az2';
const MANAGER_EMAIL = 'mamunreja482@gmail.com';
const STAFF_A_UID = 'staff-uid-alpha';
const STAFF_B_UID = 'staff-uid-beta';
const AUDITOR_UID = 'auditor-uid-01';
const CUST_A_UID = 'customer-uid-a';
const CUST_B_UID = 'customer-uid-b';

const TINY_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
const TINY_PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a]);

function parseHostPort(envVal: string | undefined, defaultHost: string, defaultPort: number) {
  if (!envVal) return { host: defaultHost, port: defaultPort };
  const [host, portStr] = envVal.split(':');
  return { host: host || defaultHost, port: Number(portStr) || defaultPort };
}

describe('Part A — Active storage.rules global deny-all enforcement', () => {
  test('Active storage.rules enforces global deny-all while Storage is disabled', async () => {
    const fsHp = parseHostPort(process.env.FIRESTORE_EMULATOR_HOST, '127.0.0.1', 8080);
    const stHp = parseHostPort(process.env.FIREBASE_STORAGE_EMULATOR_HOST, '127.0.0.1', 9199);

    const env = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: { host: fsHp.host, port: fsHp.port, rules: FIRESTORE_RULES },
      storage: { host: stHp.host, port: stHp.port, rules: ACTIVE_STORAGE_RULES },
    });

    try {
      const anonStorage = env.unauthenticatedContext().storage();
      const adminStorage = env
        .authenticatedContext(MASTER_UID, { email: MASTER_EMAIL, email_verified: true })
        .storage();

      await assertFails(uploadBytes(ref(anonStorage, 'customers/MCC-1/photo.png'), TINY_PNG, { contentType: 'image/png' }));
      await assertFails(uploadBytes(ref(adminStorage, 'customers/MCC-1/photo.png'), TINY_PNG, { contentType: 'image/png' }));
      await assertFails(getBytes(ref(adminStorage, 'customers/MCC-1/photo.png')));
      await assertFails(listAll(ref(adminStorage, 'customers')));
    } finally {
      await env.cleanup();
    }
  });
});

describe('Part B — Candidate DRAFT_storage_activation.rules SL-20 policy matrix', () => {
let testEnv: RulesTestEnvironment;

before(async () => {
  const fsHp = parseHostPort(process.env.FIRESTORE_EMULATOR_HOST, '127.0.0.1', 8080);
  const stHp = parseHostPort(process.env.FIREBASE_STORAGE_EMULATOR_HOST, '127.0.0.1', 9199);

  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { host: fsHp.host, port: fsHp.port, rules: FIRESTORE_RULES },
    storage: { host: stHp.host, port: stHp.port, rules: CANDIDATE_STORAGE_RULES },
  });

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'users', MASTER_UID), {
      uid: MASTER_UID,
      userId: 'MC2627110001',
      role: 'ADMIN',
      status: 'ACTIVE',
      email: MASTER_EMAIL,
      isMasterAdmin: true,
    });
    await setDoc(doc(db, 'users', MANAGER_UID), {
      uid: MANAGER_UID,
      userId: 'MC2627110002',
      role: 'MANAGER',
      status: 'ACTIVE',
      email: MANAGER_EMAIL,
    });
    await setDoc(doc(db, 'users', STAFF_A_UID), {
      uid: STAFF_A_UID,
      userId: 'MC2627110003',
      role: 'STAFF',
      status: 'ACTIVE',
    });
    await setDoc(doc(db, 'users', STAFF_B_UID), {
      uid: STAFF_B_UID,
      userId: 'MC2627110004',
      role: 'STAFF',
      status: 'ACTIVE',
    });
    await setDoc(doc(db, 'users', AUDITOR_UID), {
      uid: AUDITOR_UID,
      userId: 'MC2627110005',
      role: 'AUDITOR',
      status: 'ACTIVE',
    });
    await setDoc(doc(db, 'users', CUST_A_UID), {
      uid: CUST_A_UID,
      userId: 'CUST-A',
      role: 'CUSTOMER',
      status: 'ACTIVE',
    });
    await setDoc(doc(db, 'users', CUST_B_UID), {
      uid: CUST_B_UID,
      userId: 'CUST-B',
      role: 'CUSTOMER',
      status: 'ACTIVE',
    });

    await setDoc(doc(db, 'customers', 'MCC-A'), {
      customerId: 'MCC-A',
      portalUid: CUST_A_UID,
      createdByUid: STAFF_A_UID,
    });
    await setDoc(doc(db, 'customers', 'MCC-B'), {
      customerId: 'MCC-B',
      portalUid: CUST_B_UID,
      createdByUid: STAFF_B_UID,
    });

    await setDoc(doc(db, 'applications', 'APP-A-1'), {
      applicationNo: 'APP-A-1',
      customerId: 'MCC-A',
      assignedStaffUid: STAFF_A_UID,
      createdByUid: STAFF_A_UID,
    });
    await setDoc(doc(db, 'applications', 'APP-B-1'), {
      applicationNo: 'APP-B-1',
      customerId: 'MCC-B',
      assignedStaffUid: STAFF_B_UID,
      createdByUid: STAFF_B_UID,
    });

    // Pre-seed objects for Customer B, App B, and Finance attachment
    const st = ctx.storage();
    await uploadBytes(ref(st, 'customers/MCC-B/profile.png'), TINY_PNG, {
      contentType: 'image/png',
      customMetadata: { uploadedByUid: CUST_B_UID, customerId: 'MCC-B' },
    });
    await uploadBytes(ref(st, 'applications/MCC-B/APP-B-1/aadhaar.pdf'), TINY_PDF, {
      contentType: 'application/pdf',
      customMetadata: { uploadedByUid: STAFF_B_UID, customerId: 'MCC-B' },
    });
    await uploadBytes(ref(st, 'financeAttachments/VCH-001/bank_stmt.pdf'), TINY_PDF, {
      contentType: 'application/pdf',
      customMetadata: { uploadedByUid: MASTER_UID },
    });
  });
});

after(async () => {
  await testEnv?.cleanup();
});

test('SL-20 [1,2]: Unauthenticated upload and download denied', async () => {
  const anon = testEnv.unauthenticatedContext().storage();
  await assertFails(
    uploadBytes(ref(anon, 'customers/MCC-A/anon.png'), TINY_PNG, {
      contentType: 'image/png',
      customMetadata: { uploadedByUid: 'anon', customerId: 'MCC-A' },
    })
  );
  await assertFails(getBytes(ref(anon, 'customers/MCC-B/profile.png')));
  await assertFails(getBytes(ref(anon, 'financeAttachments/VCH-001/bank_stmt.pdf')));
});

test('SL-20 [3,4]: Authorized Customer A upload and download allowed', async () => {
  const custA = testEnv.authenticatedContext(CUST_A_UID).storage();
  const r = ref(custA, 'customers/MCC-A/avatar.png');
  await assertSucceeds(
    uploadBytes(r, TINY_PNG, {
      contentType: 'image/png',
      customMetadata: { uploadedByUid: CUST_A_UID, customerId: 'MCC-A' },
    })
  );
  await assertSucceeds(getBytes(r));
});

test('SL-20 [5,6,7]: Customer A cannot read, overwrite, or delete Customer B files', async () => {
  const custA = testEnv.authenticatedContext(CUST_A_UID).storage();
  const victimRef = ref(custA, 'customers/MCC-B/profile.png');
  await assertFails(getBytes(victimRef));
  await assertFails(
    uploadBytes(victimRef, TINY_PNG, {
      contentType: 'image/png',
      customMetadata: { uploadedByUid: CUST_A_UID, customerId: 'MCC-B' },
    })
  );
  await assertFails(deleteObject(victimRef));
});

test('SL-20 [8,9,13]: Staff A denied unassigned Customer B & App B; allowed assigned App A', async () => {
  const staffA = testEnv.authenticatedContext(STAFF_A_UID).storage();
  await assertFails(getBytes(ref(staffA, 'customers/MCC-B/profile.png')));
  await assertFails(getBytes(ref(staffA, 'applications/MCC-B/APP-B-1/aadhaar.pdf')));
  await assertFails(
    uploadBytes(ref(staffA, 'applications/MCC-B/APP-B-1/evil.pdf'), TINY_PDF, {
      contentType: 'application/pdf',
      customMetadata: { uploadedByUid: STAFF_A_UID, customerId: 'MCC-B' },
    })
  );
  await assertSucceeds(
    uploadBytes(ref(staffA, 'applications/MCC-A/APP-A-1/proof.pdf'), TINY_PDF, {
      contentType: 'application/pdf',
      customMetadata: { uploadedByUid: STAFF_A_UID, customerId: 'MCC-A' },
    })
  );
  await assertSucceeds(getBytes(ref(staffA, 'applications/MCC-A/APP-A-1/proof.pdf')));
});

test('SL-20 [10,11,12]: Finance attachments restricted to Admin/Manager/Auditor; Customer & Staff denied', async () => {
  const custA = testEnv.authenticatedContext(CUST_A_UID).storage();
  const staffA = testEnv.authenticatedContext(STAFF_A_UID).storage();
  const auditor = testEnv.authenticatedContext(AUDITOR_UID).storage();
  const manager = testEnv
    .authenticatedContext(MANAGER_UID, { email: MANAGER_EMAIL, email_verified: true })
    .storage();
  const master = testEnv
    .authenticatedContext(MASTER_UID, { email: MASTER_EMAIL, email_verified: true })
    .storage();

  await assertFails(getBytes(ref(custA, 'financeAttachments/VCH-001/bank_stmt.pdf')));
  await assertFails(getBytes(ref(staffA, 'financeAttachments/VCH-001/bank_stmt.pdf')));
  await assertFails(
    uploadBytes(ref(staffA, 'financeAttachments/VCH-002/bill.pdf'), TINY_PDF, {
      contentType: 'application/pdf',
      customMetadata: { uploadedByUid: STAFF_A_UID },
    })
  );
  await assertSucceeds(getBytes(ref(auditor, 'financeAttachments/VCH-001/bank_stmt.pdf')));
  await assertFails(
    uploadBytes(ref(auditor, 'financeAttachments/VCH-002/aud.pdf'), TINY_PDF, {
      contentType: 'application/pdf',
      customMetadata: { uploadedByUid: AUDITOR_UID },
    })
  );
  await assertSucceeds(
    uploadBytes(ref(manager, 'financeAttachments/VCH-002/mgr_receipt.pdf'), TINY_PDF, {
      contentType: 'application/pdf',
      customMetadata: { uploadedByUid: MANAGER_UID },
    })
  );
  await assertSucceeds(getBytes(ref(master, 'financeAttachments/VCH-001/bank_stmt.pdf')));
});

test('SL-20 [14]: Unauthorized file listing denied across all roles', async () => {
  const custA = testEnv.authenticatedContext(CUST_A_UID).storage();
  const staffA = testEnv.authenticatedContext(STAFF_A_UID).storage();
  const manager = testEnv
    .authenticatedContext(MANAGER_UID, { email: MANAGER_EMAIL, email_verified: true })
    .storage();
  const master = testEnv
    .authenticatedContext(MASTER_UID, { email: MASTER_EMAIL, email_verified: true })
    .storage();

  await assertFails(listAll(ref(custA, 'customers/MCC-A')));
  await assertFails(listAll(ref(staffA, 'applications/MCC-A/APP-A-1')));
  await assertFails(listAll(ref(manager, 'financeAttachments/VCH-001')));
  await assertFails(listAll(ref(master, 'customers')));
});

test('SL-20 [15,16,17]: Forged customerId, forged UID/privilege metadata, and path traversal denied', async () => {
  const custA = testEnv.authenticatedContext(CUST_A_UID).storage();
  const staffA = testEnv.authenticatedContext(STAFF_A_UID).storage();

  // Forged customerId mismatch in application path
  await assertFails(
    uploadBytes(ref(custA, 'applications/MCC-A/APP-B-1/spoof.pdf'), TINY_PDF, {
      contentType: 'application/pdf',
      customMetadata: { uploadedByUid: CUST_A_UID, customerId: 'MCC-A' },
    })
  );
  // Forged uploadedByUid metadata
  await assertFails(
    uploadBytes(ref(custA, 'customers/MCC-A/forged_uid.png'), TINY_PNG, {
      contentType: 'image/png',
      customMetadata: { uploadedByUid: MASTER_UID, customerId: 'MCC-A' },
    })
  );
  // Privilege escalation metadata field injection
  await assertFails(
    uploadBytes(ref(staffA, 'applications/MCC-A/APP-A-1/escalate.pdf'), TINY_PDF, {
      contentType: 'application/pdf',
      customMetadata: {
        uploadedByUid: STAFF_A_UID,
        customerId: 'MCC-A',
        role: 'ADMIN',
        isMasterAdmin: 'true',
      },
    })
  );
  // Path traversal / double-dot / unknown root
  await assertFails(
    uploadBytes(ref(custA, 'customers/MCC-A/..evil.png'), TINY_PNG, {
      contentType: 'image/png',
      customMetadata: { uploadedByUid: CUST_A_UID, customerId: 'MCC-A' },
    })
  );
  await assertFails(
    uploadBytes(ref(staffA, 'unpermittedRoot/secret.pdf'), TINY_PDF, {
      contentType: 'application/pdf',
      customMetadata: { uploadedByUid: STAFF_A_UID },
    })
  );
});

test('SL-20 [18,19]: Unauthorized overwrite and delete denied; only Master Admin may delete', async () => {
  const custA = testEnv.authenticatedContext(CUST_A_UID).storage();
  const staffA = testEnv.authenticatedContext(STAFF_A_UID).storage();
  const manager = testEnv
    .authenticatedContext(MANAGER_UID, { email: MANAGER_EMAIL, email_verified: true })
    .storage();
  const master = testEnv
    .authenticatedContext(MASTER_UID, { email: MASTER_EMAIL, email_verified: true })
    .storage();

  // Customer A cannot overwrite or delete even their own uploaded file
  const ownRef = ref(custA, 'customers/MCC-A/avatar.png');
  await assertFails(
    uploadBytes(ownRef, TINY_PNG, {
      contentType: 'image/png',
      customMetadata: { uploadedByUid: CUST_A_UID, customerId: 'MCC-A' },
    })
  );
  await assertFails(deleteObject(ownRef));

  // Staff & Manager cannot delete finance or customer objects
  await assertFails(deleteObject(ref(staffA, 'applications/MCC-A/APP-A-1/proof.pdf')));
  await assertFails(deleteObject(ref(manager, 'financeAttachments/VCH-001/bank_stmt.pdf')));
  await assertFails(deleteObject(ref(manager, 'customers/MCC-B/profile.png')));

  // Manager cannot overwrite immutable finance attachment
  await assertFails(
    uploadBytes(ref(manager, 'financeAttachments/VCH-001/bank_stmt.pdf'), TINY_PDF, {
      contentType: 'application/pdf',
      customMetadata: { uploadedByUid: MANAGER_UID },
    })
  );

  // Master Admin may delete
  await assertSucceeds(deleteObject(ref(master, 'customers/MCC-A/avatar.png')));
});

test('SL-20 [20]: Disallowed file types, executable extensions, and oversized files denied', async () => {
  const custA = testEnv.authenticatedContext(CUST_A_UID).storage();
  const staffA = testEnv.authenticatedContext(STAFF_A_UID).storage();

  // Executable / HTML / JS / SVG denied
  await assertFails(
    uploadBytes(ref(custA, 'customers/MCC-A/payload.html'), new Uint8Array([60, 115, 62]), {
      contentType: 'text/html',
      customMetadata: { uploadedByUid: CUST_A_UID, customerId: 'MCC-A' },
    })
  );
  await assertFails(
    uploadBytes(ref(staffA, 'applications/MCC-A/APP-A-1/malware.exe'), TINY_PDF, {
      contentType: 'application/octet-stream',
      customMetadata: { uploadedByUid: STAFF_A_UID, customerId: 'MCC-A' },
    })
  );
  // Empty 0-byte upload denied
  await assertFails(
    uploadBytes(ref(custA, 'customers/MCC-A/empty.png'), new Uint8Array([]), {
      contentType: 'image/png',
      customMetadata: { uploadedByUid: CUST_A_UID, customerId: 'MCC-A' },
    })
  );
  // Oversized > 5 MiB customer image denied
  const bigImg = new Uint8Array(5 * 1024 * 1024 + 10);
  await assertFails(
    uploadBytes(ref(custA, 'customers/MCC-A/huge.png'), bigImg, {
      contentType: 'image/png',
      customMetadata: { uploadedByUid: CUST_A_UID, customerId: 'MCC-A' },
    })
  );
  // SVG & JS extensions rejected even with image MIME or pdf MIME
  await assertFails(
    uploadBytes(ref(custA, 'customers/MCC-A/xss.svg'), new Uint8Array([60, 115, 118, 103, 62]), {
      contentType: 'image/svg+xml',
      customMetadata: { uploadedByUid: CUST_A_UID, customerId: 'MCC-A' },
    })
  );
  await assertFails(
    uploadBytes(ref(staffA, 'applications/MCC-A/APP-A-1/script.js'), TINY_PDF, {
      contentType: 'application/javascript',
      customMetadata: { uploadedByUid: STAFF_A_UID, customerId: 'MCC-A' },
    })
  );
});

test('SL-20 [Extra]: Anonymous auth denied, CSC cross-tenant isolated, Manager delete denied on all paths', async () => {
  const anonProvider = testEnv
    .authenticatedContext('anon-provider-uid', { firebase: { sign_in_provider: 'anonymous' } })
    .storage();
  const custA = testEnv.authenticatedContext(CUST_A_UID).storage();
  const custB = testEnv.authenticatedContext(CUST_B_UID).storage();
  const manager = testEnv
    .authenticatedContext(MANAGER_UID, { email: MANAGER_EMAIL, email_verified: true })
    .storage();

  await assertFails(
    uploadBytes(ref(anonProvider, 'customers/MCC-A/anon_tok.png'), TINY_PNG, {
      contentType: 'image/png',
      customMetadata: { uploadedByUid: 'anon-provider-uid', customerId: 'MCC-A' },
    })
  );
  await assertSucceeds(
    uploadBytes(ref(custA, 'csc-documents/MCC-A/ORD-100/ration_card.pdf'), TINY_PDF, {
      contentType: 'application/pdf',
      customMetadata: { uploadedByUid: CUST_A_UID, customerId: 'MCC-A' },
    })
  );
  await assertSucceeds(getBytes(ref(custA, 'csc-documents/MCC-A/ORD-100/ration_card.pdf')));
  await assertFails(getBytes(ref(custB, 'csc-documents/MCC-A/ORD-100/ration_card.pdf')));
  await assertFails(deleteObject(ref(manager, 'csc-documents/MCC-A/ORD-100/ration_card.pdf')));
  // Immutable overwrite blocked on submitted CSC documents & applications (for Staff)
  await assertFails(
    uploadBytes(ref(custA, 'csc-documents/MCC-A/ORD-100/ration_card.pdf'), TINY_PDF, {
      contentType: 'application/pdf',
      customMetadata: { uploadedByUid: CUST_A_UID, customerId: 'MCC-A' },
    })
  );
  const staffA = testEnv.authenticatedContext(STAFF_A_UID).storage();
  await assertFails(
    uploadBytes(ref(staffA, 'applications/MCC-A/APP-A-1/proof.pdf'), TINY_PDF, {
      contentType: 'application/pdf',
      customMetadata: { uploadedByUid: STAFF_A_UID, customerId: 'MCC-A' },
    })
  );
});
});


