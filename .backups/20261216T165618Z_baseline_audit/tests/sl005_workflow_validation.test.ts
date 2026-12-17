import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { AddressInfo } from 'node:net';
import type { Firestore } from 'firebase-admin/firestore';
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
import { BackupMetadataStore } from '../server/backup/backupMetadataStore';
import { seedTestFixtures } from '../server/testFixtures';
import {
  findAndRefreshUserByIdentifierFromFirebase,
  resetFirebaseAdminInitStateForTests,
  setFirestoreTestAdapter,
} from '../server/firebaseAdminDb';
import { performFourLayerLogin } from './testAuthHelper';

function startTestAppServer() {
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const cscStore = new CscStore(erpStore, phase03Store);
  const annapurnaStore = new AnnapurnaStore(erpStore, phase03Store);
  const financeStore = new FinanceStore(securityStore, phase03Store, erpStore);
  const reportStore = new ReportStore();
  const phase08Store = new Phase08Store(securityStore, phase03Store);
  const qaStore = new QaStore();
  const backupMetadataStore = new BackupMetadataStore();
  seedTestFixtures({ phase03Store, erpStore, financeStore });

  const app = createApp(securityStore, {
    enableRateLimit: false,
    phase03Store,
    erpStore,
    cscStore,
    annapurnaStore,
    financeStore,
    reportStore,
    phase08Store,
    qaStore,
    backupMetadataStore,
  });
  const server = http.createServer(app);
  return { server, securityStore, phase03Store, erpStore };
}

async function reqJson(
  baseUrl: string,
  method: string,
  urlPath: string,
  cookies: Record<string, string>,
  body?: unknown
) {
  const cookieHeader = Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      ...(cookies.mun_csrf ? { 'X-CSRF-Token': cookies.mun_csrf } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const parsed = await res.json().catch(() => ({}));
  return { status: res.status, body: parsed };
}

test('SL-005 / AUD-P1-06: Master Settings overview returns role dashboard prefs, documentCounters & accurate pendingProposalsCount; approval validates & applies all permitted modules', async () => {
  const { server, securityStore, phase03Store } = startTestAppServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminSession = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105');
    const mgrSession = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110002', 'Manager@2026!');

    // Create 3 pending proposals from Manager: Notification Settings, Print Settings, Customer Settings
    const notifProp = await reqJson(baseUrl, 'POST', '/api/settings-proposals', mgrSession.cookies, {
      settingModule: 'Notification Settings',
      settingName: 'PAYMENT_RECEIVED Channels',
      oldValue: { smsEnabled: true },
      proposedValue: {
        eventKey: 'PAYMENT_RECEIVED',
        smsEnabled: false,
        whatsappEnabled: true,
        subject: 'Updated Receipt Alert',
      },
      changeReason: 'Enable WhatsApp payment receipts',
    });
    assert.equal(notifProp.status, 201);

    const printProp = await reqJson(baseUrl, 'POST', '/api/settings-proposals', mgrSession.cookies, {
      settingModule: 'Print Settings',
      settingName: 'A4 Copies & Logo',
      oldValue: { defaultCopies: 1 },
      proposedValue: { includeLogo: false, includeCompanyStamp: true, defaultCopies: 2 },
      changeReason: 'Standardize duplicate office printouts',
    });
    assert.equal(printProp.status, 201);

    const custProp = await reqJson(baseUrl, 'POST', '/api/settings-proposals', mgrSession.cookies, {
      settingModule: 'Customer Settings',
      settingName: 'Privacy Policy Update',
      oldValue: { consentMandatory: true },
      proposedValue: { maskAadhaarByDefault: true, retentionPolicy: '8 Years Archive Policy' },
      changeReason: 'Extend statutory retention period',
    });
    assert.equal(custProp.status, 201);

    const badRateProp = await reqJson(baseUrl, 'POST', '/api/settings-proposals', mgrSession.cookies, {
      settingModule: 'Service Rate Management',
      settingName: 'Invalid Rate Proposal',
      oldValue: { customerCharge: 100 },
      proposedValue: { serviceCode: 'NON_EXISTENT_CODE', customerCharge: -50 },
      changeReason: 'Negative rate test',
    });
    assert.equal(badRateProp.status, 201);

    // Overview for MANAGER must return MANAGER prefs, array documentCounters, and exact pendingProposalsCount
    const mgrOverview = await reqJson(baseUrl, 'GET', '/api/master-settings/overview', mgrSession.cookies);
    assert.equal(mgrOverview.status, 200);
    assert.equal(mgrOverview.body.data.dashboardPreferences.role, 'MANAGER');
    assert.ok(Array.isArray(mgrOverview.body.data.documentCounters));
    assert.ok(
      mgrOverview.body.data.documentCounters.some((c: { docType: string }) => c.docType === 'RECEIPT')
    );
    assert.equal(mgrOverview.body.data.pendingProposalsCount, 4);

    // Approving malformed rate proposal must return 422 and keep proposal Pending
    const badApprove = await reqJson(
      baseUrl,
      'POST',
      `/api/settings-proposals/${badRateProp.body.data.proposalId}/approve`,
      adminSession.cookies
    );
    assert.equal(badApprove.status, 422);
    const badStored = phase03Store.settingsProposals.find(
      (p) => p.proposalId === badRateProp.body.data.proposalId
    );
    assert.equal(badStored?.approvalStatus, 'Pending');

    // Approve Notification Settings proposal -> live notificationTemplates must update
    const okNotif = await reqJson(
      baseUrl,
      'POST',
      `/api/settings-proposals/${notifProp.body.data.proposalId}/approve`,
      adminSession.cookies
    );
    assert.equal(okNotif.status, 200);
    const liveNotif = phase03Store.notificationTemplates.find((t) => t.eventKey === 'PAYMENT_RECEIVED');
    assert.equal(liveNotif?.smsEnabled, false);
    assert.equal(liveNotif?.whatsappEnabled, true);
    assert.equal(liveNotif?.subject, 'Updated Receipt Alert');

    // Approve Print Settings proposal -> live printSettings must update
    const okPrint = await reqJson(
      baseUrl,
      'POST',
      `/api/settings-proposals/${printProp.body.data.proposalId}/approve`,
      adminSession.cookies
    );
    assert.equal(okPrint.status, 200);
    assert.equal(phase03Store.printSettings.defaultCopies, 2);
    assert.equal(phase03Store.printSettings.includeLogo, false);

    // Approve Customer Settings proposal -> live customerPrivacy must update
    const okCust = await reqJson(
      baseUrl,
      'POST',
      `/api/settings-proposals/${custProp.body.data.proposalId}/approve`,
      adminSession.cookies
    );
    assert.equal(okCust.status, 200);
    assert.equal(phase03Store.customerPrivacy.retentionPolicy, '8 Years Archive Policy');

    // Pending count decrements accurately to 1
    const afterOverview = await reqJson(baseUrl, 'GET', '/api/master-settings/overview', adminSession.cookies);
    assert.equal(afterOverview.body.data.pendingProposalsCount, 1);
  } finally {
    server.close();
  }
});

test('SL-005 / AUD-P1-09: computeDocumentChecklist computes real mandatory vs optional document counts & submission readiness', async () => {
  const { server, erpStore } = startTestAppServer();
  try {
    const app = erpStore.applications[0];
    app.serviceSnapshot.requiredDocsSnapshot = [
      {
        docKey: 'applicant_id_proof',
        label: 'Applicant ID Proof',
        category: 'Identity Proof',
        required: true,
        allowMultiple: false,
        allowedFormats: ['PDF', 'JPG', 'JPEG', 'PNG'],
        maxSizeMb: 5,
        instructions: 'Upload ID proof',
        enabled: true,
      },
      {
        docKey: 'optional_reference',
        label: 'Optional Supporting Note',
        category: 'Other',
        required: false,
        allowMultiple: false,
        allowedFormats: ['PDF'],
        maxSizeMb: 5,
        instructions: 'Optional',
        enabled: true,
      },
    ];
    app.mandatoryDocExceptionReason = null;
    erpStore.documents = erpStore.documents.filter((d) => d.applicationNo !== app.applicationNo);

    const missingChecklist = erpStore.computeDocumentChecklist(app);
    assert.equal(missingChecklist.requiredDocuments, 1);
    assert.equal(missingChecklist.optionalDocuments, 1);
    assert.equal(missingChecklist.uploadedMandatoryCount, 0);
    assert.equal(missingChecklist.missingCount, 1);
    assert.deepEqual(missingChecklist.missingRequiredLabels, ['Applicant ID Proof']);
    assert.equal(missingChecklist.isSubmissionReady, false);

    // Upload mandatory document
    erpStore.documents.push({
      id: erpStore.nextNumericId('doc'),
      fileUuid: 'doc-uuid-mandatory-1',
      applicationNo: app.applicationNo,
      customerId: app.customerId,
      docKey: 'applicant_id_proof',
      category: 'Identity Proof',
      originalName: 'id_proof.pdf',
      mimeType: 'application/pdf',
      fileSizeBytes: 1024,
      versionNo: 1,
      verificationStatus: 'Pending',
      verifiedBy: null,
      verifiedAt: null,
      uploadedBy: 'MC2627110001',
      uploadedAt: new Date().toISOString(),
    });

    const satisfiedChecklist = erpStore.computeDocumentChecklist(app);
    assert.equal(satisfiedChecklist.uploadedMandatoryCount, 1);
    assert.equal(satisfiedChecklist.missingCount, 0);
    assert.equal(satisfiedChecklist.isSubmissionReady, true);

    // Rejected document no longer satisfies mandatory requirement
    erpStore.documents[erpStore.documents.length - 1].verificationStatus = 'Rejected';
    const rejectedChecklist = erpStore.computeDocumentChecklist(app);
    assert.equal(rejectedChecklist.rejectedDocuments, 1);
    assert.equal(rejectedChecklist.missingCount, 1);
    assert.equal(rejectedChecklist.isSubmissionReady, false);
  } finally {
    server.close();
  }
});

test('SL-005 / AUD-P2-07: Non-admin sequence manipulation (minSequence & unreserved reservedCustomerId) is rejected while authorized workflow works', async () => {
  const { server, securityStore } = startTestAppServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const staffSession = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110002', 'Manager@2026!');

    // STAFF attempting client minSequence bump is blocked with 403
    const staffMinSeqRes = await reqJson(
      baseUrl,
      'POST',
      '/api/erp/customers/reserve-id',
      staffSession.cookies,
      {
        fullName: 'Spoof Customer',
        mobile: '9831110001',
        village: 'Domkal',
        minSequence: 5000,
      }
    );
    assert.equal(staffMinSeqRes.status, 403);

    // Absurd out-of-range minSequence rejected with 422
    const invalidMinSeqRes = await reqJson(
      baseUrl,
      'POST',
      '/api/erp/customers/reserve-id',
      staffSession.cookies,
      {
        fullName: 'Bad Seq',
        mobile: '9831110002',
        village: 'Domkal',
        minSequence: 99999999,
      }
    );
    assert.equal(invalidMinSeqRes.status, 422);

    // STAFF attempting to supply an unreserved arbitrary customer ID is blocked with 403
    const unreservedRes = await reqJson(
      baseUrl,
      'POST',
      '/api/erp/customers',
      staffSession.cookies,
      {
        reservedCustomerId: 'MCC-2026-27-008888',
        fullName: 'Bypass Customer',
        mobile: '9831110003',
        village: 'Domkal',
      }
    );
    assert.equal(unreservedRes.status, 403);

    // Valid reservation -> customer creation succeeds
    const validReserve = await reqJson(
      baseUrl,
      'POST',
      '/api/erp/customers/reserve-id',
      staffSession.cookies,
      {
        fullName: 'Legit Citizen',
        mobile: '9831110004',
        village: 'Domkal',
      }
    );
    assert.equal(validReserve.status, 200);
    const validCreate = await reqJson(
      baseUrl,
      'POST',
      '/api/erp/customers',
      staffSession.cookies,
      {
        reservedCustomerId: validReserve.body.data.customerId,
        referenceNo: validReserve.body.data.referenceNo,
        fullName: 'Legit Citizen',
        mobile: '9831110004',
        village: 'Domkal',
      }
    );
    assert.equal(validCreate.status, 201);
  } finally {
    server.close();
  }
});

test('SL-005 / AUD-P2-07 & AUD-P2-08: Frontend sources omit client minSequence and secondary Firebase user provisioning', () => {
  const usersFsSource = fs.readFileSync(
    path.join(process.cwd(), 'frontend', 'services', 'usersFirestore.ts'),
    'utf8'
  );
  assert.equal(
    usersFsSource.includes('provisionFirebaseEmailUserWithoutSwitchingSession'),
    false,
    'usersFirestore.ts must not call secondary Firebase Auth provisioning'
  );

  for (const rel of [
    'frontend/pages/erp/CustomersCrmPage.tsx',
    'frontend/pages/erp/ApplicationCreateWizard.tsx',
    'frontend/pages/erp/ServicesCatalogPage.tsx',
    'frontend/App.tsx',
  ]) {
    const src = fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
    assert.equal(src.includes('minSequence'), false, `${rel} must not send client minSequence`);
  }
});

test('SL-005 / AUD-P3-01: Document and storage upload routes reject nonexistent or deleted applications with 404', async () => {
  const { server, securityStore, erpStore } = startTestAppServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminSession = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105');

    // Soft-delete / purge an application
    const deletedApp = erpStore.applications[0];
    deletedApp.archivedAt = new Date().toISOString();
    erpStore.deletedApplicationNos.add(deletedApp.applicationNo);

    // POST /api/erp/applications/:appNo/documents rejects deleted or unknown app
    const docMissing = await reqJson(
      baseUrl,
      'POST',
      '/api/erp/applications/MCA-2026-27-999999/documents',
      adminSession.cookies,
      {
        docKey: 'applicant_id_proof',
        category: 'Identity Proof',
        originalName: 'doc.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 1024,
      }
    );
    assert.equal(docMissing.status, 404);

    const docDeleted = await reqJson(
      baseUrl,
      'POST',
      `/api/erp/applications/${deletedApp.applicationNo}/documents`,
      adminSession.cookies,
      {
        docKey: 'applicant_id_proof',
        category: 'Identity Proof',
        originalName: 'doc.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 1024,
      }
    );
    assert.equal(docDeleted.status, 404);

    // POST /api/erp/storage/upload rejects nonexistent application folder BEFORE hitting storage check
    const storageMissing = await reqJson(
      baseUrl,
      'POST',
      '/api/erp/storage/upload',
      adminSession.cookies,
      {
        folder: 'applications/MCA-2026-27-999999',
        fileName: 'scan.pdf',
        contentType: 'application/pdf',
        base64: Buffer.from('%PDF-1.4\n').toString('base64'),
      }
    );
    assert.equal(storageMissing.status, 404);

    // POST /api/documents/validate-upload rejects nonexistent linked applicationNo
    const validateMissing = await reqJson(
      baseUrl,
      'POST',
      '/api/documents/validate-upload',
      adminSession.cookies,
      {
        originalName: 'scan.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 1024,
        applicationNo: 'MCA-2026-27-999999',
      }
    );
    assert.equal(validateMissing.status, 404);
  } finally {
    server.close();
  }
});

test('SL-005 / AUD-P3-02: findAndRefreshUserByIdentifierFromFirebase uses targeted indexed .where() queries without full auth_users scan', async () => {
  let fullScanCalled = 0;
  const whereCalls: Array<{ field: string; val: unknown; limitN?: number }> = [];

  const mockUserDoc = {
    id: 99,
    userId: 'MC2627110099',
    isMasterAdmin: false,
    fullName: 'Lookup Staff',
    role: 'STAFF',
    mobile: '9831110099',
    email: 'lookup.staff@muncomputer.org',
    address: 'Domkal',
    branch: 'Main',
    status: 'ACTIVE',
    mobileVerified: true,
    emailVerified: true,
    passwordHash: 'hash',
    mustChangePassword: false,
    failedLoginAttempts: 0,
    lockedUntil: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    passwordChangedAt: new Date().toISOString(),
  };

  const mockDb = {
    collection: (name: string) => {
      assert.equal(name, 'auth_users');
      return {
        doc: () => ({
          get: async () => ({ exists: false, data: () => undefined }),
        }),
        where: (field: string, _op: string, val: unknown) => {
          const entry: { field: string; val: unknown; limitN?: number } = { field, val };
          whereCalls.push(entry);
          const execute = async () => {
            const matched =
              (field === 'email' && val === 'lookup.staff@muncomputer.org') ||
              (field === 'mobile' && val === '9831110099')
                ? [{ id: 'MC2627110099', data: () => mockUserDoc }]
                : [];
            return {
              empty: matched.length === 0,
              size: matched.length,
              docs: matched,
              forEach: (cb: (d: { id: string; data: () => unknown }) => void) => {
                for (const m of matched) cb(m);
              },
            };
          };
          return {
            limit: (n: number) => {
              entry.limitN = n;
              return { get: execute };
            },
            get: execute,
          };
        },
        get: async () => {
          fullScanCalled += 1;
          return { empty: true, size: 0, docs: [], forEach: () => {} };
        },
      };
    },
  };

  resetFirebaseAdminInitStateForTests();
  setFirestoreTestAdapter(mockDb as unknown as Firestore);
  try {
    const targetByEmail = { users: [] as any[] };
    const foundByEmail = await findAndRefreshUserByIdentifierFromFirebase(
      targetByEmail,
      'LOOKUP.STAFF@MUNCOMPUTER.ORG'
    );
    assert.equal(foundByEmail?.userId, 'MC2627110099');

    const targetByMobile = { users: [] as any[] };
    const foundByMobile = await findAndRefreshUserByIdentifierFromFirebase(
      targetByMobile,
      '+91 98311-10099'
    );
    assert.equal(foundByMobile?.userId, 'MC2627110099');

    assert.equal(fullScanCalled, 0, 'Full auth_users collection scan must never execute');
    assert.ok(whereCalls.some((w) => w.field === 'email' && w.val === 'lookup.staff@muncomputer.org' && w.limitN === 5));
    assert.ok(whereCalls.some((w) => w.field === 'mobile' && w.val === '9831110099' && w.limitN === 5));
  } finally {
    setFirestoreTestAdapter(null);
    resetFirebaseAdminInitStateForTests();
  }
});
