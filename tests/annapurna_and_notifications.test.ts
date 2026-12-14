import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { AnnapurnaStore } from '../server/annapurnaStore.js';
import { createApp } from '../server/app.js';
import { CscStore } from '../server/cscStore.js';
import { ErpStore } from '../server/erpStore.js';
import { FinanceStore } from '../server/finance/financeStore.js';
import { applyRuntimeSnapshotToStores, exportRuntimeStoresSnapshot } from '../server/persistence.js';
import { Phase03Store } from '../server/phase03Store.js';
import { Phase08Store } from '../server/phase08/phase08Store.js';
import { QaStore } from '../server/phase09/qaStore.js';
import { ReportStore } from '../server/reports/reportStore.js';
import { SecurityStore } from '../server/securityStore.js';
import { resolveFirestoreListenerScope } from '../frontend/services/firestoreAccess.js';
import { createTestUser, performFourLayerLogin, seedLegacyTestUser } from './testAuthHelper.js';

async function apiJson(
  baseUrl: string,
  method: string,
  route: string,
  body?: unknown,
  cookies: Record<string, string> = {}
): Promise<{ status: number; body: any }> {
  const cookieHeader = Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      ...(cookies.mun_csrf ? { 'X-CSRF-Token': cookies.mun_csrf } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // non-json response
  }
  return { status: res.status, body: parsed };
}

function buildTestEnvironment() {
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const financeStore = new FinanceStore(securityStore, phase03Store, erpStore);
  const reportStore = new ReportStore();
  const cscStore = new CscStore();
  const annapurnaStore = new AnnapurnaStore();
  const phase08Store = new Phase08Store(
    securityStore,
    phase03Store,
    erpStore,
    financeStore,
    reportStore
  );
  const qaStore = new QaStore();
  const app = createApp(securityStore, {
    phase03Store,
    erpStore,
    financeStore,
    reportStore,
    cscStore,
    annapurnaStore,
    phase08Store,
    qaStore,
    enableRateLimit: false,
    enableReportScheduler: false,
    enableBackupScheduler: false,
  });
  const server = http.createServer(app);
  return {
    server,
    securityStore,
    phase03Store,
    erpStore,
    financeStore,
    reportStore,
    cscStore,
    annapurnaStore,
    phase08Store,
    qaStore,
  };
}

test('Module 9 Annapurna Yojana: full workflow, RBAC self-approval block, duplicate check, Base64 block, disbursement, audit & snapshot round-trip', async () => {
  const env = buildTestEnvironment();
  await new Promise<void>((r) => env.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(env.server.address() as AddressInfo).port}`;

  try {
    const admin = await performFourLayerLogin(
      baseUrl,
      env.securityStore,
      'MC2627110001',
      process.env.ADMIN_DEFAULT_PASSWORD || '8101352105'
    );

    const staffAcc = await createTestUser(baseUrl, admin.cookies, {
      role: 'STAFF',
      fullName: 'Annapurna Desk Staff',
      password: 'StaffAnnapurna#2026',
    });
    const staff = await performFourLayerLogin(
      baseUrl,
      env.securityStore,
      staffAcc.userId,
      'StaffAnnapurna#2026'
    );

    const custAcc = seedLegacyTestUser(env.securityStore, {
      role: 'CUSTOMER',
      fullName: 'Portal Citizen Only',
      password: 'CustomerPortal#2026',
    });
    const customer = await performFourLayerLogin(
      baseUrl,
      env.securityStore,
      custAcc.userId,
      'CustomerPortal#2026'
    );

    // 1. Customer cannot create Annapurna cases (403)
    const custCreateBlocked = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        beneficiaryName: 'Unauthorized Create',
        mobile: '9830112233',
        rationCardNumber: 'WB-AAY-999001',
      },
      customer.cookies
    );
    assert.equal(custCreateBlocked.status, 403);

    // 2. Base64 binary payload blocked with 503 STORAGE_NOT_ENABLED
    const base64Blocked = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        beneficiaryName: 'Base64 Doc Reject',
        mobile: '9830112233',
        rationCardNumber: 'WB-AAY-888002',
        documentsChecklist: [
          {
            key: 'ration_card',
            label: 'Ration Card',
            required: true,
            verified: true,
            fileBase64: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aW1oAAAAASUVORK5CYII=',
          },
        ],
      },
      staff.cookies
    );
    assert.equal(base64Blocked.status, 503);
    assert.equal(base64Blocked.body.data.code, 'STORAGE_NOT_ENABLED');

    // 3. Forbidden sensitive credential key (e.g. aadhaar_otp) rejected (422)
    const sensitiveFieldBlocked = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        beneficiaryName: 'Forbidden Credential Field',
        mobile: '9830112233',
        rationCardNumber: 'WB-AAY-777003',
        aadhaar_otp: '123456',
      },
      staff.cookies
    );
    assert.equal(sensitiveFieldBlocked.status, 422);

    // 4. Staff creates valid Annapurna case (Submitted) with masked Aadhaar & bank account
    const createRes = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        beneficiaryName: 'Rahima Bewa',
        guardianName: 'Late Karim Sk',
        mobile: '9830554433',
        rationCardNumber: 'WB-AAY-2026-0041',
        rationCardCategory: 'AAY',
        aadhaarNumber: '456789012345',
        bankAccountNumber: '098765432112',
        ifscCode: 'PUNB0123400',
        familyMembersCount: 4,
        headOfFamilyAge: 68,
        village: 'Mamudpur',
        blockMunicipality: 'Domkal',
        district: 'Murshidabad',
        pinCode: '742406',
        schemeSubType: 'Annapurna Anna Yojana',
        entitlementKgPerMonth: 10,
        monthlySubsidyAmount: 750,
        serviceCharge: 60,
        govtFee: 0,
        paidAmount: 60,
      },
      staff.cookies
    );
    assert.equal(createRes.status, 201);
    const caseId = createRes.body.data.caseId;
    assert.ok(caseId.startsWith('ANN-'));
    assert.equal(createRes.body.data.status, 'Submitted');
    assert.equal(createRes.body.data.aadhaarMasked, 'XXXX-XXXX-2345');
    assert.equal(createRes.body.data.bankAccountMasked, 'XXXX-XXXX-2112');

    // 5. Duplicate active Ration Card number returns 409 Conflict
    const dupRes = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        beneficiaryName: 'Duplicate Check',
        mobile: '9830554433',
        rationCardNumber: 'WB-AAY-2026-0041',
      },
      staff.cookies
    );
    assert.equal(dupRes.status, 409);

    // 6. Staff can transition Submitted -> Document Verification -> Verified, then PATCH notes
    const toDocVerify = await apiJson(
      baseUrl,
      'POST',
      `/api/annapurna/cases/${caseId}/status`,
      { nextStatus: 'Document Verification', remarks: 'Checked ration card & age proof.' },
      staff.cookies
    );
    assert.equal(toDocVerify.status, 200);
    assert.equal(toDocVerify.body.data.status, 'Document Verification');

    const toVerified = await apiJson(
      baseUrl,
      'POST',
      `/api/annapurna/cases/${caseId}/status`,
      { nextStatus: 'Verified', remarks: 'Eligibility verified by desk operator.' },
      staff.cookies
    );
    assert.equal(toVerified.status, 200);

    // 7. Staff CANNOT approve or disburse (403 RBAC enforced)
    const staffApproveBlocked = await apiJson(
      baseUrl,
      'POST',
      `/api/annapurna/cases/${caseId}/status`,
      { nextStatus: 'Approved', remarks: 'Trying self-approval' },
      staff.cookies
    );
    assert.equal(staffApproveBlocked.status, 403);

    const staffDisburseBlocked = await apiJson(
      baseUrl,
      'POST',
      `/api/annapurna/cases/${caseId}/disburse`,
      { amount: 750, entitlementKg: 10, installmentMonth: '2026-11' },
      staff.cookies
    );
    assert.equal(staffDisburseBlocked.status, 403);

    // 8. Admin approves case & disburses tranche
    const adminApprove = await apiJson(
      baseUrl,
      'POST',
      `/api/annapurna/cases/${caseId}/status`,
      { nextStatus: 'Approved', remarks: 'Approved by Master Admin.' },
      admin.cookies
    );
    assert.equal(adminApprove.status, 200);
    assert.equal(adminApprove.body.data.status, 'Approved');

    const disburseRes = await apiJson(
      baseUrl,
      'POST',
      `/api/annapurna/cases/${caseId}/disburse`,
      {
        amount: 750,
        entitlementKg: 10,
        installmentMonth: '2026-11',
        paymentMode: 'DBT',
        referenceNo: 'DBT-UTR-9081',
        remarks: 'November monthly quota',
      },
      admin.cookies
    );
    assert.equal(disburseRes.status, 201);
    assert.equal(disburseRes.body.data.status, 'Disbursed');
    assert.equal(disburseRes.body.data.trancheHistory.length, 1);

    // 9. Summary & Audit Trail check
    const summaryRes = await apiJson(baseUrl, 'GET', '/api/annapurna/summary', undefined, admin.cookies);
    assert.equal(summaryRes.status, 200);
    assert.equal(summaryRes.body.data.totalCases, 1);
    assert.equal(summaryRes.body.data.disbursedCount, 1);
    assert.equal(summaryRes.body.data.totalDisbursedAmount, 750);
    assert.ok(
      env.phase08Store.tamperAuditLogs.some(
        (l) => l.module === 'annapurna_yojana' && l.recordId === caseId
      )
    );

    // 10. Runtime Snapshot Round-Trip preserves Annapurna cases & disbursements
    const snap = exportRuntimeStoresSnapshot(env.erpStore, env.phase03Store, {
      annapurnaStore: env.annapurnaStore,
    });
    const rehydratedSec = new SecurityStore();
    const rehydratedP3 = new Phase03Store();
    const rehydratedErp = new ErpStore(rehydratedSec, rehydratedP3);
    const rehydratedAnnapurna = new AnnapurnaStore();
    assert.equal(
      applyRuntimeSnapshotToStores(snap, rehydratedErp, rehydratedP3, {
        annapurnaStore: rehydratedAnnapurna,
      }),
      true
    );
    const recovered = rehydratedAnnapurna.cases.find((c) => c.caseId === caseId);
    assert.ok(recovered);
    assert.equal(recovered?.status, 'Disbursed');
    assert.equal(recovered?.trancheHistory.length, 1);

    // 11. Firestore Listener Scope checks for Annapurna Yojana
    assert.equal(
      resolveFirestoreListenerScope('annapurnaCases', {
        role: 'ADMIN',
        status: 'ACTIVE',
        uid: 'uid-admin',
      }).scope,
      'ALL'
    );
    assert.equal(
      resolveFirestoreListenerScope('annapurnaCases', {
        role: 'STAFF',
        status: 'ACTIVE',
        uid: 'uid-staff',
      }).scope,
      'ALL'
    );
    assert.equal(
      resolveFirestoreListenerScope('annapurnaCases', {
        role: 'CUSTOMER',
        status: 'ACTIVE',
        uid: 'uid-cust',
      }).scope,
      'CUSTOMER_UID'
    );
  } finally {
    env.server.closeAllConnections?.();
    await new Promise<void>((r) => env.server.close(() => r()));
  }
});

test('Module 10 Notifications & Module 16 Disabled Storage: send/list/mark-read RBAC, consent gating & strict 503 storage block', async () => {
  const env = buildTestEnvironment();
  await new Promise<void>((r) => env.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(env.server.address() as AddressInfo).port}`;

  try {
    const admin = await performFourLayerLogin(
      baseUrl,
      env.securityStore,
      'MC2627110001',
      process.env.ADMIN_DEFAULT_PASSWORD || '8101352105'
    );
    const staffAcc = await createTestUser(baseUrl, admin.cookies, {
      role: 'STAFF',
      fullName: 'Notif Staff',
      password: 'StaffNotif#2026',
    });
    const staff = await performFourLayerLogin(
      baseUrl,
      env.securityStore,
      staffAcc.userId,
      'StaffNotif#2026'
    );
    const custAcc = seedLegacyTestUser(env.securityStore, {
      role: 'CUSTOMER',
      fullName: 'Notif Customer',
      password: 'CustNotif#2026',
    });
    const customer = await performFourLayerLogin(
      baseUrl,
      env.securityStore,
      custAcc.userId,
      'CustNotif#2026'
    );

    // 1. Create a customer with SMS opted out and Dashboard/Service notifications enabled
    const custCreate = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Sabina Yasmin',
        mobile: '9830121212',
        village: 'Domkal',
        consents: [
          { category: 'SMS_CONSENT', granted: false },
          { category: 'WHATSAPP_CONSENT', granted: true },
          { category: 'STATUS_UPDATE_CONSENT', granted: true },
          { category: 'PAYMENT_REMINDER_CONSENT', granted: true },
          { category: 'SERVICE_NOTIFICATION_CONSENT', granted: true },
          { category: 'PROMOTIONAL_CONSENT', granted: false },
          { category: 'DATA_PRIVACY_CONSENT', granted: true },
        ],
      },
      admin.cookies
    );
    assert.equal(custCreate.status, 201);
    const customerId = custCreate.body.data.customerId;

    // 2. Customer role cannot dispatch notifications (403)
    const custSendBlocked = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/notifications/send',
      {
        customerId,
        channel: 'DASHBOARD',
        eventKey: 'MANUAL_ALERT',
        consentCategory: 'SERVICE_NOTIFICATION_CONSENT',
        messagePreview: 'Unauthorized attempt',
      },
      customer.cookies
    );
    assert.equal(custSendBlocked.status, 403);

    // 3. Staff can send Dashboard alert and it persists in list & supports mark-read
    const sendDash = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/notifications/send',
      {
        customerId,
        channel: 'DASHBOARD',
        eventKey: 'MANUAL_ALERT',
        consentCategory: 'SERVICE_NOTIFICATION_CONSENT',
        messagePreview: 'Certificate ready for collection at Counter 1.',
      },
      staff.cookies
    );
    assert.equal(sendDash.status, 201);
    assert.equal(sendDash.body.data.status, 'Delivered (Internal)');
    const notifId = sendDash.body.data.id;

    // 4. SMS channel when customer SMS_CONSENT=false records 'Skipped (No Consent)' cleanly
    const sendSmsOptedOut = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/notifications/send',
      {
        customerId,
        channel: 'SMS',
        eventKey: 'MANUAL_ALERT',
        consentCategory: 'SMS_CONSENT',
        messagePreview: 'SMS reminder check',
      },
      admin.cookies
    );
    assert.equal(sendSmsOptedOut.status, 201);
    assert.equal(sendSmsOptedOut.body.data.status, 'Skipped (No Consent)');
    assert.equal(sendSmsOptedOut.body.data.consentGranted, false);

    // 5. Mark individual notification as read & mark-all-read
    const markOne = await apiJson(
      baseUrl,
      'PATCH',
      `/api/erp/notifications/NOTIF-${notifId}/read`,
      {},
      admin.cookies
    );
    assert.equal(markOne.status, 200);
    assert.equal(markOne.body.data.isRead, true);

    const markAll = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/notifications/mark-all-read',
      {},
      admin.cookies
    );
    assert.equal(markAll.status, 200);
    assert.ok(markAll.body.data.updatedCount >= 2);

    const listNotifs = await apiJson(
      baseUrl,
      'GET',
      '/api/erp/notifications',
      undefined,
      admin.cookies
    );
    assert.equal(listNotifs.status, 200);
    assert.ok(listNotifs.body.data.every((n: any) => n.isRead === true));

    // 6. Firestore Listener Scope checks for notifications
    assert.equal(
      resolveFirestoreListenerScope('notifications', {
        role: 'ADMIN',
        status: 'ACTIVE',
        uid: 'uid-admin',
      }).scope,
      'ALL'
    );
    assert.equal(
      resolveFirestoreListenerScope('notifications', {
        role: 'STAFF',
        status: 'ACTIVE',
        uid: 'uid-staff',
      }).scope,
      'RECIPIENT_UID'
    );

    // 7. Storage remains strictly disabled (RBAC checked + 503 STORAGE_NOT_ENABLED + zero disk folders)
    const storageRepoDir = path.resolve(process.cwd(), 'storage');
    assert.equal(fs.existsSync(storageRepoDir), false);

    const rbacStorageBlocked = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/storage/upload',
      {
        folder: 'companyAssets',
        fileName: 'logo.png',
        base64: 'iVBORw0KGgo=',
      },
      staff.cookies
    );
    assert.equal(rbacStorageBlocked.status, 403);

    const disabledStorageUpload = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/storage/upload',
      {
        folder: 'customers/test',
        fileName: 'photo.png',
        base64: 'iVBORw0KGgo=',
      },
      admin.cookies
    );
    assert.equal(disabledStorageUpload.status, 503);
    assert.equal(disabledStorageUpload.body.data.code, 'STORAGE_NOT_ENABLED');
    assert.equal(fs.existsSync(storageRepoDir), false);
  } finally {
    env.server.closeAllConnections?.();
    await new Promise<void>((r) => env.server.close(() => r()));
  }
});
