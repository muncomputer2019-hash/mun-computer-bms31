import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store } from '../server/phase03Store';
import { ErpStore } from '../server/erpStore';
import { FinanceStore } from '../server/finance/financeStore';
import { hmacOtp } from '../server/crypto';
import { seedTestFixtures } from '../server/testFixtures';
import {
  applyRuntimeSnapshotToStores,
  exportRuntimeStoresSnapshot,
  hydrateRuntimeStoresFromDisk,
  isDiskPersistenceEnabled,
  saveRuntimeStoresToDisk,
} from '../server/persistence';
import { performFourLayerLogin, createTestUser, grantStaffServiceAccess } from './testAuthHelper';
import {
  computeCombinedServiceTotal,
  diagnoseCustomerSelectionForSubmit,
  isCustomerStatusActive,
  mergeActiveFormFieldsForServices,
} from '../frontend/pages/erp/ApplicationCreateWizard';
import { formatAmountInWordsINR } from '../frontend/services/formatters';
import {
  AGRICULTURE_CATEGORY_CODE,
  CATALOG_CATEGORIES_21,
  CATALOG_SERVICES_675,
  CATALOG_SUBCATEGORIES,
  MAX_SEEDED_SERVICE_NUM,
} from '../shared/servicesCatalog675';
import { normalizeServiceName } from '../shared/serviceDedupe';
import {
  computeCustomerSummaryMetrics,
  filterCustomers,
  isVerifiedCustomerRecord,
} from '../frontend/services/customerCrmHelpers';
import {
  isDemoCustomerRecord,
  loadCachedCustomers,
  loadCachedCustomerTombstones,
  markCustomerTombstoned,
  untombstoneCustomerIds,
  upsertCachedCustomers,
} from '../frontend/services/customerLocalCache';
import { buildUnifiedBillAndReceiptRows } from '../shared/billsDedupe';

const BASE_CATEGORY_COUNT = CATALOG_CATEGORIES_21.length;
const BASE_SUBCATEGORY_COUNT = CATALOG_SUBCATEGORIES.length;
const BASE_CATALOG_COUNT = CATALOG_SERVICES_675.length;
const pad3 = (n: number) => String(n).padStart(3, '0');
const pad6 = (n: number) => String(n).padStart(6, '0');
const LAST_SEEDED_CODE =
  CATALOG_SERVICES_675[CATALOG_SERVICES_675.length - 1]?.serviceCode ||
  `MC2627SRV-${pad3(MAX_SEEDED_SERVICE_NUM)}`;
const NEXT_NEW_SERVICE_NUM = MAX_SEEDED_SERVICE_NUM + 1;

interface HttpResult {
  status: number;
  body: any;
  cookies: Record<string, string>;
}

function extractSetCookies(rawList: string[]): Record<string, string> {
  const jar: Record<string, string> = {};
  for (const entry of rawList) {
    const firstPart = entry.split(';')[0];
    const idx = firstPart.indexOf('=');
    if (idx > -1) {
      jar[firstPart.slice(0, idx).trim()] = decodeURIComponent(firstPart.slice(idx + 1).trim());
    }
  }
  return jar;
}

async function requestApi(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  cookies: Record<string, string> = {}
): Promise<HttpResult> {
  const cookieHeader = Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');

  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      ...(cookies.mun_csrf ? { 'X-CSRF-Token': cookies.mun_csrf } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const rawText = await res.text();
  let parsed: any = null;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    parsed = rawText;
  }

  const setCookies =
    typeof (res.headers as any).getSetCookie === 'function'
      ? (res.headers as any).getSetCookie()
      : res.headers.get('set-cookie')
      ? [res.headers.get('set-cookie')!]
      : [];

  return {
    status: res.status,
    body: parsed,
    cookies: extractSetCookies(setCookies),
  };
}

function issueTestCaptcha(store: SecurityStore): { id: string; answer: string } {
  const id = `erp-cap-${Math.random().toString(36).slice(2, 10)}`;
  const answer = 'K7Q2M';
  store.captchaChallenges.set(id, {
    id,
    answerHash: hmacOtp(answer, id),
    expiresAt: Date.now() + 60_000,
  });
  return { id, answer };
}

async function loginAs(
  baseUrl: string,
  store: SecurityStore,
  userId: string,
  password: string
) {
  const session = await performFourLayerLogin(baseUrl, store, userId, password);
  return session.cookies;
}

const SAMPLE_PDF_B64 = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF').toString('base64');

function startTestServer() {
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  seedTestFixtures({ phase03Store, erpStore });
  const app = createApp(securityStore, {
    enableRateLimit: false,
    phase03Store,
    erpStore,
  });
  const server = http.createServer(app);
  return { server, securityStore, phase03Store, erpStore };
}

test('Q1-Q12: Customer CRM duplicate checks, OTP verification, 7 consents, bulk CSV & Admin merge', async () => {
  const { server, securityStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = await loginAs(baseUrl, securityStore, 'MC2627110001', '8101352105');
    const staffUser = await createTestUser(baseUrl, adminCookies, { role: 'STAFF' });
    const staffCookies = await loginAs(baseUrl, securityStore, staffUser.userId, staffUser.password);

    // 1. Create unique customer -> MCC-YYYY-YY-NNNNNN & Aadhaar always masked
    const c1 = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Ramesh Mandal',
        fatherOrHusbandName: 'Bimal Mandal',
        dob: '1991-05-10',
        gender: 'Male',
        mobile: '9832001122',
        village: 'Mamudpur',
        district: 'Murshidabad',
        pinCode: '742406',
        aadhaarNumber: '445566778899',
        consents: [
          { category: 'DATA_PRIVACY_CONSENT', granted: true, verificationMethod: 'Digital Signature' },
          { category: 'PROMOTIONAL_CONSENT', granted: false },
        ],
      },
      staffCookies
    );
    assert.equal(c1.status, 201);
    assert.match(c1.body.data.customerId, /^MCC-\d{4}-\d{2}-\d{6}$/);
    assert.equal(c1.body.data.aadhaarMasked, 'XXXX-XXXX-8899');
    assert.equal(c1.body.data.aadhaarEncrypted, undefined);

    // 2. Duplicate mobile rejected with 409, Staff cannot override (403), Admin can override (201)
    const dupStaff = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Suresh Mandal',
        mobile: '9832001122',
        village: 'Mamudpur',
        overrideDuplicateReason: 'Shared family phone',
      },
      staffCookies
    );
    assert.equal(dupStaff.status, 403);

    const dupNoReason = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Suresh Mandal',
        mobile: '9832001122',
        village: 'Mamudpur',
      },
      adminCookies
    );
    assert.equal(dupNoReason.status, 409);

    const dupAdmin = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Suresh Mandal',
        mobile: '9832001122',
        village: 'Mamudpur',
        overrideDuplicateReason: 'Same household family mobile approved by Admin',
      },
      adminCookies
    );
    assert.equal(dupAdmin.status, 201);
    const cust1Id = c1.body.data.customerId;
    const cust2Id = dupAdmin.body.data.customerId;

    // 3. Consent-gated notification truthfulness BEFORE OTP verification (PROMOTIONAL_CONSENT: false)
    const noConsentSms = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/notifications/send',
      {
        customerId: cust1Id,
        channel: 'SMS',
        eventKey: 'PROMO_OFFER',
        messagePreview: 'Festival offer',
      },
      staffCookies
    );
    assert.equal(noConsentSms.status, 201);
    assert.equal(noConsentSms.body.data.status, 'Skipped (No Consent)');

    // Mobile OTP verification auto-completes & permanently locks all 7 consents
    const otpSend = await requestApi(
      baseUrl,
      'POST',
      '/api/auth/mobile-otp/send',
      { mobile: '9832001122' },
      staffCookies
    );
    assert.equal(otpSend.status, 200);
    const otpVer = await requestApi(
      baseUrl,
      'POST',
      '/api/auth/verify-otp',
      { challengeId: otpSend.body.data.challengeId, otp: otpSend.body.data.sandboxOtpPreview },
      staffCookies
    );
    assert.equal(otpVer.status, 200);

    const managerCookies = await loginAs(baseUrl, securityStore, 'MC2627110002', 'Manager@2026!');

    // Staff lacks customers.EDIT (403); Manager succeeds (200)
    const staffVerifyRes = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/customers/${cust1Id}/verify-mobile`,
      { verificationToken: otpVer.body.data.verificationToken },
      staffCookies
    );
    assert.equal(staffVerifyRes.status, 403);

    const mobVerifyRes = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/customers/${cust1Id}/verify-mobile`,
      { verificationToken: otpVer.body.data.verificationToken },
      managerCookies
    );
    assert.equal(mobVerifyRes.status, 200);
    assert.equal(mobVerifyRes.body.data.verificationStatus, 'Fully Verified');
    assert.ok(mobVerifyRes.body.data.mobileOtpVerifiedAt);
    assert.equal(mobVerifyRes.body.data.consents.length, 7);
    for (const consent of mobVerifyRes.body.data.consents) {
      assert.equal(consent.granted, true);
      assert.equal(consent.locked, true);
      assert.equal(consent.verificationMethod, 'OTP Verified + Digital Signature');
      assert.ok(consent.recordedAt);
      assert.ok(consent.lockedAt);
    }

    // Revoking or modifying any consent after OTP verification is permanently blocked (409)
    const revokeAttempt = await requestApi(
      baseUrl,
      'PUT',
      `/api/erp/customers/${cust1Id}/consents`,
      {
        updates: [{ category: 'PROMOTIONAL_CONSENT', granted: false }],
        verificationMethod: 'Digital Signature',
      },
      managerCookies
    );
    assert.equal(revokeAttempt.status, 409);

    const profileAfterRevoke = await requestApi(
      baseUrl,
      'GET',
      `/api/erp/customers/${cust1Id}`,
      undefined,
      managerCookies
    );
    assert.equal(profileAfterRevoke.status, 200);
    assert.equal(
      profileAfterRevoke.body.data.customer.consents.every((c: any) => c.granted === true && c.locked === true),
      true
    );

    // 4. Bulk CSV Import preview + commit & Admin Merge
    const bulkPrev = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers/bulk-import',
      {
        commit: false,
        rows: [
          { fullName: 'Bulk Client A', mobile: '9911002233', village: 'Domkal' },
          { fullName: 'X', mobile: '12', village: 'A' },
        ],
      },
      adminCookies
    );
    assert.equal(bulkPrev.status, 200);
    assert.equal(bulkPrev.body.data.validCount, 1);
    assert.equal(bulkPrev.body.data.invalidCount, 1);

    const mergeStaff = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers/merge',
      { primaryCustomerId: cust1Id, duplicateCustomerId: cust2Id, reason: 'Duplicate merge' },
      staffCookies
    );
    assert.equal(mergeStaff.status, 403);

    const mergeAdmin = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers/merge',
      { primaryCustomerId: cust1Id, duplicateCustomerId: cust2Id, reason: 'Consolidated household record' },
      adminCookies
    );
    assert.equal(mergeAdmin.status, 200);
  } finally {
    server.close();
  }
});

test('Q13-Q35: Dynamic Form Versioning, Private Docs, 12-Status State Machine, Staff Isolation & Reference Uniqueness', async () => {
  const { server, securityStore, erpStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = await loginAs(baseUrl, securityStore, 'MC2627110001', '8101352105');
    const managerCookies = await loginAs(baseUrl, securityStore, 'MC2627110002', 'Manager@2026!');
    const staffUser = await createTestUser(baseUrl, adminCookies, { role: 'STAFF' });
    // Get seeded active service (MCS-2026-27-000001 fallback matching testFixtures) & customer
    const servicesRes = await requestApi(baseUrl, 'GET', '/api/erp/services', undefined, adminCookies);
    const service =
      servicesRes.body.data.find((s: any) => s.serviceId === 'MCS-2026-27-000002') ??
      servicesRes.body.data[0];
    await grantStaffServiceAccess(baseUrl, adminCookies, managerCookies, staffUser.userId, [
      service.serviceId,
    ]);
    const staffCookies = await loginAs(baseUrl, securityStore, staffUser.userId, staffUser.password);
    const custRes = await requestApi(baseUrl, 'GET', '/api/erp/customers', undefined, adminCookies);
    const customer = custRes.body.data[0];
    const customer2 = custRes.body.data[1];

    // 1. Validate invalid/unexpected dynamic form data rejected 422
    const badFormApp = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: customer.customerId,
        serviceId: service.serviceId,
        submitMode: 'Draft',
        formData: { nonexistent_injected_key: 'bad' },
      },
      staffCookies
    );
    assert.equal(badFormApp.status, 422);

    // 2. Reject executable file (.exe) with 422
    const exeApp = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: customer.customerId,
        serviceId: service.serviceId,
        submitMode: 'Draft',
        formData: {},
        initialDocuments: [
          {
            docKey: 'aadhaar_copy',
            category: 'Aadhaar',
            originalName: 'virus.exe',
            mimeType: 'application/pdf',
            contentBase64: SAMPLE_PDF_B64,
          },
        ],
      },
      staffCookies
    );
    assert.equal(exeApp.status, 422);

    // 3. Create v1 application as Draft, then publish Form v2 on service -> v1 snapshot remains immutable
    const app1Res = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: customer.customerId,
        serviceId: service.serviceId,
        submitMode: 'Draft',
        duplicateOverrideReason: 'Test scenario additional intake',
        formData: {
          applicant_type: 'Correction / Update',
          applicant_aadhaar: '112233445566',
          applicant_pan: 'ABCDE1234F',
          delivery_address: 'Mamudpur, Domkal, Murshidabad',
        },
        initialPayment: { amount: 100, paymentMethod: 'Cash' },
      },
      staffCookies
    );
    assert.equal(app1Res.status, 201);
    const app1No = app1Res.body.data.applicationNo;
    assert.match(app1No, /^MCA-\d{4}-\d{2}-\d{6}$/);
    const v1Count = app1Res.body.data.serviceSnapshot.appliedFormVersion;

    const v2Res = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/services/${service.serviceId}/form-versions`,
      {
        fields: [
          ...service.formVersions[0].fields,
          {
            fieldKey: 'new_v2_remarks',
            label: 'New V2 Remarks',
            fieldType: 'short_text',
            required: false,
            displayOrder: 10,
            enabled: true,
          },
        ],
      },
      adminCookies
    );
    assert.equal(v2Res.status, 201);
    assert.equal(v2Res.body.data.currentFormVersion, v1Count + 1);

    const app1Check = await requestApi(baseUrl, 'GET', `/api/erp/applications/${app1No}`, undefined, adminCookies);
    assert.equal(app1Check.body.data.application.serviceSnapshot.appliedFormVersion, v1Count);

    // 4. Binary Base64 uploads are blocked (503 STORAGE_NOT_ENABLED); metadata-only document registration + download gating + Manager verification work cleanly
    const blockedB64Doc = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/applications/${app1No}/documents`,
      {
        docKey: 'aadhaar_copy',
        category: 'Existing Aadhaar',
        originalName: 'aadhaar_scan.pdf',
        mimeType: 'application/pdf',
        contentBase64: SAMPLE_PDF_B64,
      },
      staffCookies
    );
    assert.equal(blockedB64Doc.status, 503);
    assert.equal(blockedB64Doc.body.data.code, 'STORAGE_NOT_ENABLED');

    const upDoc = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/applications/${app1No}/documents`,
      {
        docKey: 'aadhaar_copy',
        category: 'Existing Aadhaar',
        originalName: 'aadhaar_scan.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 2048,
        storagePath: `applications/${app1No}/aadhaar_scan.pdf`,
      },
      staffCookies
    );
    assert.equal(upDoc.status, 201);
    const fileUuid = upDoc.body.data.document.fileUuid;

    // Partial mandatory upload leaves checklist incomplete until second mandatory doc (poa_proof) is registered
    const appAfterFirstDoc = await requestApi(baseUrl, 'GET', `/api/erp/applications/${app1No}`, undefined, staffCookies);
    assert.equal(appAfterFirstDoc.body.data.application.checklistSummary.isSubmissionReady, false);

    const upPoaDoc = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/applications/${app1No}/documents`,
      {
        docKey: 'poa_proof',
        category: 'Address Proof',
        originalName: 'voter_id_poa.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 2048,
        storagePath: `applications/${app1No}/voter_id_poa.pdf`,
      },
      staffCookies
    );
    assert.equal(upPoaDoc.status, 201);

    // List endpoint strips contentBase64; download endpoint fails closed with 503 STORAGE_NOT_ENABLED
    const appAfterDoc = await requestApi(baseUrl, 'GET', `/api/erp/applications/${app1No}`, undefined, staffCookies);
    assert.equal(appAfterDoc.body.data.application.documents[0].contentBase64, undefined);
    assert.equal(appAfterDoc.body.data.application.checklistSummary.isSubmissionReady, true);

    const dlDoc = await requestApi(baseUrl, 'GET', `/api/erp/documents/${fileUuid}/download`, undefined, staffCookies);
    assert.equal(dlDoc.status, 503);
    assert.equal(dlDoc.body.data.code, 'STORAGE_NOT_ENABLED');

    // Staff cannot verify document (403); Manager can verify (200)
    const staffVer = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/documents/${fileUuid}/verify`,
      { status: 'Verified', reason: 'Self verify' },
      staffCookies
    );
    assert.equal(staffVer.status, 403);

    const mgrVer = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/documents/${fileUuid}/verify`,
      { status: 'Verified', reason: 'Clear PDF verified' },
      managerCookies
    );
    assert.equal(mgrVer.status, 200);

    // Staff can transition Draft -> Submitted directly without mandatory doc blocking or exception reasons
    const submitDirect = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/applications/${app1No}/status`,
      { nextStatus: 'Submitted' },
      staffCookies
    );
    assert.equal(submitDirect.status, 200);
    assert.equal(submitDirect.body.data.status, 'Submitted');

    // Invalid jump Submitted -> Reopened rejected 422
    const invalidJump = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/applications/${app1No}/status`,
      { nextStatus: 'Reopened', reason: 'Cannot reopen submitted' },
      adminCookies
    );
    assert.equal(invalidJump.status, 422);

    // Direct transition to Completed from Submitted with empty reason succeeds and defaults reason cleanly
    const completeSeedApp = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: customer2.customerId,
        serviceId: service.serviceId,
        submitMode: 'Submitted',
        duplicateOverrideReason: 'Completed transition verification',
        formData: {
          applicant_type: 'Correction / Update',
          applicant_aadhaar: '112233445566',
          applicant_pan: 'ABCDE1234F',
          delivery_address: 'Mamudpur, Domkal, Murshidabad',
        },
      },
      staffCookies
    );
    assert.equal(completeSeedApp.status, 201);
    const completeAppNo = completeSeedApp.body.data.applicationNo;

    const completeDirect = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/applications/${completeAppNo}/status`,
      { nextStatus: 'Completed', reason: '' },
      staffCookies
    );
    assert.equal(completeDirect.status, 200);
    assert.equal(completeDirect.body.data.status, 'Completed');
    assert.equal(completeDirect.body.data.statusHistory[0].previousStatus, 'Submitted');
    assert.equal(completeDirect.body.data.statusHistory[0].newStatus, 'Completed');
    assert.equal(completeDirect.body.data.statusHistory[0].reason, 'Marked as Completed');

    // Completed cannot jump directly back to Under Review without Reopened
    const invalidFromCompleted = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/applications/${completeAppNo}/status`,
      { nextStatus: 'Under Review' },
      adminCookies
    );
    assert.equal(invalidFromCompleted.status, 422);

    // On Hold requires reason
    const holdNoReason = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/applications/${app1No}/status`,
      { nextStatus: 'On Hold' },
      managerCookies
    );
    assert.equal(holdNoReason.status, 422);

    const holdOk = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/applications/${app1No}/status`,
      { nextStatus: 'On Hold', reason: 'Awaiting biometric slot' },
      managerCookies
    );
    assert.equal(holdOk.status, 200);

    // 5. Reference Field Uniqueness (GLOBAL: acknowledgement_number) & Search
    const ref1 = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/applications/${app1No}/references`,
      { fieldKey: 'acknowledgement_number', value: 'ACK-UNIQ-9901', reason: 'Portal ARN' },
      staffCookies
    );
    assert.equal(ref1.status, 200);

    const app2Res = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: customer2.customerId,
        serviceId: service.serviceId,
        submitMode: 'Draft',
        duplicateOverrideReason: 'Second test app',
        formData: {},
      },
      adminCookies
    );
    const app2No = app2Res.body.data.applicationNo;

    const dupRef = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/applications/${app2No}/references`,
      { fieldKey: 'acknowledgement_number', value: 'ACK-UNIQ-9901' },
      adminCookies
    );
    assert.equal(dupRef.status, 409);

    // Searchable by acknowledgement_number reference value
    const searchByRef = await requestApi(
      baseUrl,
      'GET',
      '/api/erp/applications?q=ACK-UNIQ-9901',
      undefined,
      adminCookies
    );
    assert.equal(searchByRef.status, 200);
    assert.equal(searchByRef.body.data.length, 1);
    assert.equal(searchByRef.body.data[0].applicationNo, app1No);

    // 6. Record-level isolation: assign app2 exclusively to a second Staff -> seeded Staff cannot access (403)
    const targetApp2 = erpStore.applications.find((a) => a.applicationNo === app2No)!;
    targetApp2.assignedStaffId = 'MC2627119999';
    targetApp2.assignedCounterCode = 'CTR-99';
    targetApp2.createdBy = 'MC2627110001';

    const isolatedAccess = await requestApi(
      baseUrl,
      'GET',
      `/api/erp/applications/${app2No}`,
      undefined,
      staffCookies
    );
    assert.equal(isolatedAccess.status, 403);

    // Staff submits Reassignment Request on app1 -> Manager approves
    const reassReq = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/applications/${app1No}/reassignment-requests`,
      { proposedStaffId: 'MC2627110002', proposedCounterCode: 'COUNTER-2', reason: 'Shift handover' },
      staffCookies
    );
    assert.equal(reassReq.status, 201);
    const reqCode = reassReq.body.data.requestCode;

    const reassApprove = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/reassignment-requests/${reqCode}/review`,
      { decision: 'Approved', reviewNotes: 'Approved shift transfer' },
      managerCookies
    );
    assert.equal(reassApprove.status, 200);
  } finally {
    server.close();
  }
});

test('Q36-Q51: Delivery Handover, Payments/UPI Verification, Refunds Guard, Notes Isolation & Report Export Audit', async () => {
  const { server, securityStore, erpStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = await loginAs(baseUrl, securityStore, 'MC2627110001', '8101352105');
    const staffUser = await createTestUser(baseUrl, adminCookies, { role: 'STAFF' });
    const staffCookies = await loginAs(baseUrl, securityStore, staffUser.userId, staffUser.password);

    const pendingOfficeStoreApp = erpStore.applications.find((a) => a.applicationNo === 'MCA-2026-27-000002');
    if (pendingOfficeStoreApp) {
      pendingOfficeStoreApp.assignedStaffId = staffUser.userId;
    }

    const appsRes = await requestApi(baseUrl, 'GET', '/api/erp/applications', undefined, adminCookies);
    const pendingOfficeApp = appsRes.body.data.find((a: any) => a.applicationNo === 'MCA-2026-27-000002');
    const processingApp = appsRes.body.data.find((a: any) => a.applicationNo === 'MCA-2026-27-000003');
    assert.ok(pendingOfficeApp && processingApp, 'Seeded applications must exist');

    // 1. Delivery handover requires handoverConfirmed = true before marking Delivered
    const badDel = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/applications/${processingApp.applicationNo}/delivery`,
      {
        deliverableType: 'Upgraded Laptop + SSD Old Drive',
        deliveryMethod: 'In-Person Counter Handover',
        receivedBy: 'Customer',
        handoverConfirmed: false,
        status: 'Delivered',
      },
      adminCookies
    );
    assert.equal(badDel.status, 422);

    const goodDel = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/applications/${processingApp.applicationNo}/delivery`,
      {
        deliverableType: 'Upgraded Laptop + SSD Old Drive',
        deliveryMethod: 'In-Person Counter Handover',
        receivedBy: processingApp.customerSnapshot.fullName,
        handoverConfirmed: true,
        status: 'Delivered',
      },
      adminCookies
    );
    assert.equal(goodDel.status, 201);
    assert.match(goodDel.body.data.deliveryId, /^MCD-\d{4}-\d{2}-\d{6}$/);

    // 2. UPI payment on MCA-2026-27-000002 starts Pending Verification -> Admin confirms
    const upiPay = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/payments',
      {
        applicationNo: pendingOfficeApp.applicationNo,
        amount: 50,
        paymentMethod: 'UPI',
        upiReference: 'UPI-UTR-778899',
      },
      staffCookies
    );
    assert.equal(upiPay.status, 201);
    assert.equal(upiPay.body.data.verificationStatus, 'Pending Verification');

    const upiConfirm = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/payments/${upiPay.body.data.transactionId}/verify`,
      { decision: 'Confirmed' },
      adminCookies
    );
    assert.equal(upiConfirm.status, 200);
    assert.equal(upiConfirm.body.data.verificationStatus, 'Confirmed');

    // 3. Refund cannot exceed payment amount & double refund is prevented
    const overRefund = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/refunds',
      {
        applicationNo: pendingOfficeApp.applicationNo,
        originalTransactionId: upiPay.body.data.transactionId,
        refundType: 'Partial',
        refundAmount: 5000,
        refundMethod: 'Cash',
        refundReason: 'Excess amount check',
      },
      adminCookies
    );
    assert.equal(overRefund.status, 422);

    const validRefund = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/refunds',
      {
        applicationNo: pendingOfficeApp.applicationNo,
        originalTransactionId: upiPay.body.data.transactionId,
        refundType: 'Full',
        refundAmount: 50,
        refundMethod: 'Cash',
        refundReason: 'Extra test payment refunded',
      },
      adminCookies
    );
    assert.equal(validRefund.status, 201);
    assert.match(validRefund.body.data.refundId, /^MCRF-\d{4}-\d{2}-\d{6}$/);

    // Second refund on same payment exceeding 0 remaining -> 422
    const doubleRefund = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/refunds',
      {
        applicationNo: pendingOfficeApp.applicationNo,
        originalTransactionId: upiPay.body.data.transactionId,
        refundType: 'Full',
        refundAmount: 10,
        refundMethod: 'Cash',
        refundReason: 'Duplicate refund attempt',
      },
      adminCookies
    );
    assert.equal(doubleRefund.status, 422);

    // 4. Separate Internal vs Customer notes & Export Audit Log
    const intNote = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/applications/${pendingOfficeApp.applicationNo}/notes`,
      { noteType: 'INTERNAL', content: 'Internal office verification note' },
      staffCookies
    );
    assert.equal(intNote.status, 201);

    const expLog = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/reports/export-log',
      { reportName: 'Daily Collection Report', format: 'CSV', rowCount: 12 },
      adminCookies
    );
    assert.equal(expLog.status, 201);

    const repSum = await requestApi(baseUrl, 'GET', '/api/erp/reports/summary', undefined, adminCookies);
    assert.equal(repSum.status, 200);
    assert.ok(repSum.body.data.exportLogs.length >= 1);
  } finally {
    server.close();
  }
});

test('Services Module: 22 Categories, 80 Subcategories, 632 Services (Next ID MC2627SRV-654), CRUD & Sync', async () => {
  const { server, securityStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = await loginAs(baseUrl, securityStore, 'MC2627110001', '8101352105');

    const [catsRes, subsRes, svcsRes] = await Promise.all([
      requestApi(baseUrl, 'GET', '/api/erp/service-categories', undefined, adminCookies),
      requestApi(baseUrl, 'GET', '/api/erp/service-subcategories', undefined, adminCookies),
      requestApi(baseUrl, 'GET', '/api/erp/services', undefined, adminCookies),
    ]);

    assert.equal(catsRes.status, 200);
    assert.equal(subsRes.status, 200);
    assert.equal(svcsRes.status, 200);
    assert.equal(catsRes.body.data.length, BASE_CATEGORY_COUNT);
    assert.equal(subsRes.body.data.length, BASE_SUBCATEGORY_COUNT);
    assert.equal(svcsRes.body.data.length, BASE_CATALOG_COUNT);

    const codes = svcsRes.body.data.map((s: any) => s.serviceCode);
    assert.equal(codes[0], 'MC2627SRV-001');
    assert.equal(codes[codes.length - 1], LAST_SEEDED_CODE);

    // Sync endpoint verifies counts & range idempotently
    const syncRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/services/sync-catalog',
      {},
      adminCookies
    );
    assert.equal(syncRes.status, 200);
    assert.equal(syncRes.body.data.categoriesCount, BASE_CATEGORY_COUNT);
    assert.equal(syncRes.body.data.subcategoriesCount, BASE_SUBCATEGORY_COUNT);
    assert.equal(syncRes.body.data.servicesCount, BASE_CATALOG_COUNT);
    assert.equal(syncRes.body.data.codeRange, `MC2627SRV-001 to ${LAST_SEEDED_CODE}`);

    // Create next service -> auto-generates next sequential code & computes rates/profit
    const createRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/services',
      {
        name: 'Custom Affidavit Typing',
        categoryId: catsRes.body.data[0].id,
        subcategoryId: subsRes.body.data[0].id,
        serviceCharge: 200,
        govtFee: 50,
        additionalCharges: 25,
        serviceCost: 40,
        description: 'Custom test service',
      },
      adminCookies
    );
    assert.equal(createRes.status, 201);
    const created = createRes.body.data;
    assert.match(created.serviceId, new RegExp(`^MCS-\\d{4}-\\d{2}-${pad6(NEXT_NEW_SERVICE_NUM)}$`));
    assert.match(created.serviceCode, new RegExp(`^MC\\d{4}SRV-${pad3(NEXT_NEW_SERVICE_NUM)}$`));
    assert.equal(created.totalCustomerCharge, 275);
    assert.equal(created.profitAmount, 185);

    // Update rates & details; serviceCode must stay locked even if spoofed in body
    const updRes = await requestApi(
      baseUrl,
      'PUT',
      `/api/erp/services/${created.serviceId}`,
      {
        serviceCode: 'HACK-001',
        name: 'Custom Affidavit Typing Updated',
        serviceCharge: 300,
        govtFee: 100,
        additionalCharges: 50,
        serviceCost: 70,
      },
      adminCookies
    );
    assert.equal(updRes.status, 200);
    assert.equal(updRes.body.data.serviceCode, created.serviceCode);
    assert.equal(updRes.body.data.name, 'Custom Affidavit Typing Updated');
    assert.equal(updRes.body.data.totalCustomerCharge, 450);
    assert.equal(updRes.body.data.profitAmount, 280);

    // Toggle status Active <-> Inactive
    const deactRes = await requestApi(
      baseUrl,
      'PATCH',
      `/api/erp/services/${created.serviceId}/status`,
      { status: 'Inactive' },
      adminCookies
    );
    assert.equal(deactRes.status, 200);
    assert.equal(deactRes.body.data.status, 'Inactive');

    // Delete permanently -> no longer returned on GET
    const delRes = await requestApi(
      baseUrl,
      'DELETE',
      `/api/erp/services/${created.serviceId}`,
      undefined,
      adminCookies
    );
    assert.equal(delRes.status, 200);
    assert.equal(delRes.body.data.deleted, true);

    const afterDelRes = await requestApi(baseUrl, 'GET', '/api/erp/services', undefined, adminCookies);
    assert.equal(afterDelRes.body.data.length, BASE_CATALOG_COUNT);
    assert.equal(
      afterDelRes.body.data.some((s: any) => s.serviceId === created.serviceId),
      false
    );
  } finally {
    server.close();
  }
});

test('Parts 1-6: Final Sidebar Structure, Continuous Service Serial Numbers, Full 9-Area Config, Guards & Audit Logs', async () => {
  // Verify Part 1, 2, 3 Navigation structure directly
  const { SIDEBAR_NAV_ITEMS } = await import('../frontend/modules/navigation');
  const opsItems = SIDEBAR_NAV_ITEMS.filter((item) => item.group === 'Operations');
  assert.deepEqual(
    opsItems.map((i) => i.id),
    ['customers', 'services', 'applications', 'appointments', 'annapurna-yojana', 'feedback']
  );
  assert.deepEqual(
    opsItems.map((i) => i.label),
    ['Customers', 'Services', 'Applications', 'Appointments', 'Annapurna Yojana Cases', 'Customer Feedback']
  );
  assert.equal(
    SIDEBAR_NAV_ITEMS.some((i) => (i.group as string) === 'CSC Digital Center'),
    false
  );
  assert.equal(
    SIDEBAR_NAV_ITEMS.some((i) => i.label === 'Service Forms & SLA'),
    false
  );

  const { server, securityStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = await loginAs(baseUrl, securityStore, 'MC2627110001', '8101352105');
    const managerCookies = await loginAs(baseUrl, securityStore, 'MC2627110002', 'Manager@2026!');
    const staffUser = await createTestUser(baseUrl, adminCookies, { role: 'STAFF' });
    const staffCookies = await loginAs(baseUrl, securityStore, staffUser.userId, staffUser.password);

    const [catsRes, subsRes, svcsRes] = await Promise.all([
      requestApi(baseUrl, 'GET', '/api/erp/service-categories', undefined, adminCookies),
      requestApi(baseUrl, 'GET', '/api/erp/service-subcategories', undefined, adminCookies),
      requestApi(baseUrl, 'GET', '/api/erp/services', undefined, adminCookies),
    ]);

    assert.equal(svcsRes.body.data.length, BASE_CATALOG_COUNT);
    assert.equal(svcsRes.body.data[0].serialNumber, '001');
    assert.equal(svcsRes.body.data[1].serialNumber, '002');
    assert.equal(svcsRes.body.data[2].serialNumber, '003');
    assert.equal(svcsRes.body.data[3].serialNumber, '004');
    assert.equal(svcsRes.body.data[4].serialNumber, '005');
    assert.equal(svcsRes.body.data[BASE_CATALOG_COUNT - 1].serialNumber, pad3(BASE_CATALOG_COUNT));

    // RBAC: Manager and Staff cannot create services (403)
    const mgrCreate = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/services',
      {
        name: 'Unauthorized Manager Service',
        categoryId: catsRes.body.data[0].id,
      },
      managerCookies
    );
    assert.equal(mgrCreate.status, 403);

    const staffCreate = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/services',
      {
        name: 'Unauthorized Staff Service',
        categoryId: catsRes.body.data[0].id,
      },
      staffCookies
    );
    assert.equal(staffCreate.status, 403);

    // Create 3 new services (676, 677, 678) with full 9-area independent config
    const catId = catsRes.body.data[0].id;
    const subId = subsRes.body.data.find((sc: any) => sc.categoryId === catId)?.id;

    const s1 = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/services',
      {
        name: 'Full 9-Area Config Alpha',
        categoryId: catId,
        subcategoryId: subId,
        description: 'Complete custom service alpha',
        serviceInstructions: 'Verify original ID at counter.',
        serviceCharge: 250,
        govtFee: 100,
        additionalCharges: 50,
        serviceCost: 80,
        status: 'Temporarily Suspended',
        availability: 'Unavailable',
        fields: [
          { fieldKey: 'urgent_need', label: 'Urgent Processing?', fieldType: 'yes_no', required: true, displayOrder: 1, enabled: true },
          { fieldKey: 'dispatch_mode', label: 'Dispatch Mode', fieldType: 'dropdown', options: ['Counter', 'Speed Post'], required: true, displayOrder: 2, enabled: true },
        ],
        requiredDocuments: [
          { docKey: 'aadhaar_pdf', label: 'Aadhaar Scan', category: 'Identity', required: true, allowMultiple: false, allowedFormats: ['PDF', 'JPG'], maxSizeMb: 5, instructions: 'Clear copy', enabled: true },
        ],
        sla: {
          processingMode: 'RANGE',
          expectedDays: 4,
          minDays: 2,
          maxDays: 6,
          dayType: 'WORKING',
          excludeHolidays: true,
          startEvent: 'ON_SUBMIT',
          pauseOnStatuses: ['Pending Customer', 'On Hold'],
          warningThresholdPct: 80,
          breachThresholdHours: 48,
          escalateToManagerAtWarning: true,
          escalateToAdminAtBreach: true,
        },
        automationRules: [
          { id: 'RULE-1', name: 'Notify Submitted', trigger: 'ON_STATUS_CHANGE', conditionStatus: 'Submitted', actionType: 'SEND_NOTIFICATION', actionParam: 'APPLICATION_STATUS_UPDATE', enabled: true },
        ],
      },
      adminCookies
    );
    assert.equal(s1.status, 201);
    assert.equal(s1.body.data.serialNumber, pad3(BASE_CATALOG_COUNT + 1));
    assert.equal(s1.body.data.status, 'Temporarily Suspended');
    assert.equal(s1.body.data.totalCustomerCharge, 400);
    assert.equal(s1.body.data.profitAmount, 220);
    assert.equal(s1.body.data.sla.processingMode, 'RANGE');
    assert.equal(s1.body.data.sla.minDays, 2);
    assert.equal(s1.body.data.sla.maxDays, 6);
    assert.equal(s1.body.data.requiredDocuments.length, 1);
    assert.equal(s1.body.data.automationRules.length, 1);
    assert.equal(s1.body.data.formVersions[0].fields[0].fieldType, 'yes_no');

    // Duplicate name inside same category/subcategory rejected with 409
    const dupRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/services',
      {
        name: 'Full 9-Area Config Alpha',
        categoryId: catId,
        subcategoryId: subId,
      },
      adminCookies
    );
    assert.equal(dupRes.status, 409);

    const s2 = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/services',
      { name: 'Full 9-Area Config Beta', categoryId: catId, subcategoryId: subId },
      adminCookies
    );
    const s3 = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/services',
      { name: 'Full 9-Area Config Gamma', categoryId: catId, subcategoryId: subId },
      adminCookies
    );
    assert.equal(s2.body.data.serialNumber, pad3(BASE_CATALOG_COUNT + 2));
    assert.equal(s3.body.data.serialNumber, pad3(BASE_CATALOG_COUNT + 3));
    const gammaImmutableId = s3.body.data.serviceId;
    const gammaImmutableCode = s3.body.data.serviceCode;

    // Update SLA, Required Docs & Automation Rules on Alpha -> creates processingTimeHistory entry
    const updRes = await requestApi(
      baseUrl,
      'PUT',
      `/api/erp/services/${s1.body.data.serviceId}`,
      {
        status: 'Active',
        sla: {
          processingMode: 'FIXED',
          expectedDays: 3,
          minDays: 2,
          maxDays: 4,
          dayType: 'CALENDAR',
          excludeHolidays: false,
          startEvent: 'ON_ASSIGN',
          pauseOnStatuses: ['Pending Customer'],
          warningThresholdPct: 75,
          breachThresholdHours: 24,
          escalateToManagerAtWarning: true,
          escalateToAdminAtBreach: true,
        },
        requiredDocuments: [
          { docKey: 'aadhaar_pdf', label: 'Aadhaar Scan', category: 'Identity', required: true, allowMultiple: false, allowedFormats: ['PDF'], maxSizeMb: 4, instructions: 'Front & back', enabled: true },
          { docKey: 'pan_pdf', label: 'PAN Copy', category: 'Identity', required: false, allowMultiple: false, allowedFormats: ['PDF', 'PNG'], maxSizeMb: 3, instructions: 'Optional', enabled: true },
        ],
        automationRules: [
          { id: 'RULE-1', name: 'Notify Submitted', trigger: 'ON_STATUS_CHANGE', conditionStatus: 'Submitted', actionType: 'SEND_NOTIFICATION', actionParam: 'APPLICATION_STATUS_UPDATE', enabled: true },
          { id: 'RULE-2', name: 'SLA Escalation', trigger: 'ON_SLA_WARNING', conditionStatus: '', actionType: 'ESCALATE_ADMIN', actionParam: 'MANAGER_ALERT', enabled: true },
        ],
      },
      adminCookies
    );
    assert.equal(updRes.status, 200);
    assert.equal(updRes.body.data.requiredDocuments.length, 2);
    assert.equal(updRes.body.data.automationRules.length, 2);
    assert.equal(updRes.body.data.sla.processingMode, 'FIXED');
    assert.equal(updRes.body.data.sla.expectedDays, 3);
    assert.ok(updRes.body.data.processingTimeHistory.length >= 1);

    // Delete middle service Beta (677) -> Gamma (678) automatically re-sequences to 677 while keeping immutable IDs
    const delBeta = await requestApi(
      baseUrl,
      'DELETE',
      `/api/erp/services/${s2.body.data.serviceId}`,
      undefined,
      adminCookies
    );
    assert.equal(delBeta.status, 200);

    const listAfterMidDel = await requestApi(baseUrl, 'GET', '/api/erp/services', undefined, adminCookies);
    const gammaAfter = listAfterMidDel.body.data.find((x: any) => x.serviceId === gammaImmutableId);
    assert.ok(gammaAfter);
    assert.equal(gammaAfter.serialNumber, pad3(BASE_CATALOG_COUNT + 2));
    assert.equal(gammaAfter.serviceId, gammaImmutableId);
    assert.equal(gammaAfter.serviceCode, gammaImmutableCode);

    // Delete an unreferenced earlier seeded service (#002 or #004) to directly prove 001..005 -> 001..004 continuity
    const unrefCandidate = listAfterMidDel.body.data.find(
      (x: any) => ['002', '003', '004'].includes(x.serialNumber) && (x.applicationCount ?? 0) === 0
    );
    assert.ok(unrefCandidate, 'Must find an unreferenced top-5 seeded service');
    const fifthBefore = listAfterMidDel.body.data.find((x: any) => x.serialNumber === '005');
    const delEarly = await requestApi(
      baseUrl,
      'DELETE',
      `/api/erp/services/${unrefCandidate.serviceId}`,
      undefined,
      adminCookies
    );
    assert.equal(delEarly.status, 200);

    const afterEarlyDel = await requestApi(baseUrl, 'GET', '/api/erp/services', undefined, adminCookies);
    const topFourSerials = afterEarlyDel.body.data.slice(0, 4).map((x: any) => x.serialNumber);
    assert.deepEqual(topFourSerials, ['001', '002', '003', '004']);
    const fifthAfter = afterEarlyDel.body.data.find((x: any) => x.serviceId === fifthBefore.serviceId);
    assert.equal(fifthAfter.serialNumber, '004');
    assert.equal(fifthAfter.serviceCode, fifthBefore.serviceCode);

    // Referenced service cannot be deleted (409)
    const referencedService = afterEarlyDel.body.data.find((x: any) => (x.applicationCount ?? 0) > 0);
    if (referencedService) {
      const delRefRes = await requestApi(
        baseUrl,
        'DELETE',
        `/api/erp/services/${referencedService.serviceId}`,
        undefined,
        adminCookies
      );
      assert.equal(delRefRes.status, 409);
    }

    // Security audit logs captured service operations
    const auditTypes = new Set(securityStore.securityLogs.map((l) => l.eventType));
    assert.ok(auditTypes.has('SERVICE_CREATED'));
    assert.ok(auditTypes.has('SERVICE_UPDATED'));
    assert.ok(auditTypes.has('SERVICE_DELETED'));
  } finally {
    server.close();
  }
});

test('Deletion Tombstones & Disk Persistence: deleted services/categories/subcategories survive sync & restart without returning', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mun-tombstones-'));
  const persistFile = path.join(tempDir, 'erp-state.json');
  const prevEnv = process.env.MUN_PERSISTENCE_PATH;
  process.env.MUN_PERSISTENCE_PATH = persistFile;

  const { server, securityStore, phase03Store, erpStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = await loginAs(baseUrl, securityStore, 'MC2627110001', '8101352105');

    // Create a custom category + subcategory, and pick an unreferenced seeded service to delete
    const catRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/service-categories',
      { name: 'Temp Discontinued Category', description: 'Will be deleted permanently' },
      adminCookies
    );
    assert.equal(catRes.status, 201);
    const customCat = catRes.body.data;

    const subRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/service-subcategories',
      { categoryId: customCat.id, name: 'Temp Subcategory', description: 'Will be deleted' },
      adminCookies
    );
    assert.equal(subRes.status, 201);
    const customSub = subRes.body.data;

    const svcsRes = await requestApi(baseUrl, 'GET', '/api/erp/services', undefined, adminCookies);
    const seededTarget = svcsRes.body.data.find(
      (s: any) => s.serviceCode === 'MC2627SRV-004' && (s.applicationCount ?? 0) === 0
    );
    assert.ok(seededTarget, 'MC2627SRV-004 should exist and have zero applications');

    // Delete the seeded service, then subcategory, then category
    const delSvc = await requestApi(
      baseUrl,
      'DELETE',
      `/api/erp/services/${seededTarget.serviceId}`,
      undefined,
      adminCookies
    );
    assert.equal(delSvc.status, 200);

    const delSub = await requestApi(
      baseUrl,
      'DELETE',
      `/api/erp/service-subcategories/${customSub.id}`,
      undefined,
      adminCookies
    );
    assert.equal(delSub.status, 200);

    const delCat = await requestApi(
      baseUrl,
      'DELETE',
      `/api/erp/service-categories/${customCat.id}`,
      undefined,
      adminCookies
    );
    assert.equal(delCat.status, 200);

    // Tombstones API exposes all 3 deletions
    const tombRes = await requestApi(baseUrl, 'GET', '/api/erp/tombstones', undefined, adminCookies);
    assert.equal(tombRes.status, 200);
    assert.ok(tombRes.body.data.deletedServiceIds.includes(seededTarget.serviceId));
    assert.ok(tombRes.body.data.deletedServiceCodes.includes('MC2627SRV-004'));
    assert.ok(tombRes.body.data.deletedSubcategoryCodes.includes(customSub.code));
    assert.ok(tombRes.body.data.deletedCategoryCodes.includes(customCat.code));

    // Running sync-catalog (without restoreDeleted: true) MUST NOT resurrect MC2627SRV-004
    const syncKeepRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/services/sync-catalog',
      { restoreDeleted: false },
      adminCookies
    );
    assert.equal(syncKeepRes.status, 200);
    assert.equal(syncKeepRes.body.data.servicesCount, BASE_CATALOG_COUNT - 1);

    const afterSyncList = await requestApi(baseUrl, 'GET', '/api/erp/services', undefined, adminCookies);
    assert.equal(afterSyncList.body.data.length, BASE_CATALOG_COUNT - 1);
    assert.equal(
      afterSyncList.body.data.some((s: any) => s.serviceCode === 'MC2627SRV-004'),
      false
    );

    // Disk persistence is permanently disabled; runtime snapshot captures state for Firestore hydration
    assert.equal(isDiskPersistenceEnabled(), false);
    assert.equal(saveRuntimeStoresToDisk(erpStore, phase03Store, persistFile), false);
    const runtimeSnap = exportRuntimeStoresSnapshot(erpStore, phase03Store);
    const restartedSec = new SecurityStore();
    const restartedP3 = new Phase03Store();
    const restartedErp = new ErpStore(restartedSec, restartedP3);
    assert.equal(hydrateRuntimeStoresFromDisk(restartedErp, restartedP3, persistFile), false);
    assert.equal(applyRuntimeSnapshotToStores(runtimeSnap, restartedErp, restartedP3), true);

    assert.equal(restartedErp.services.length, BASE_CATALOG_COUNT - 1);
    assert.equal(
      restartedErp.services.some((s) => s.serviceCode === 'MC2627SRV-004'),
      false
    );
    assert.equal(
      restartedErp.serviceCategories.some((c) => c.code === customCat.code),
      false
    );
    assert.equal(
      restartedErp.serviceSubcategories.some((sc) => sc.code === customSub.code),
      false
    );
    assert.ok(restartedErp.deletedServiceCodes.has('MC2627SRV-004'));

    // Explicit restoreDeleted: true restores the deleted seeded service
    const restoreSync = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/services/sync-catalog',
      { restoreDeleted: true },
      adminCookies
    );
    assert.equal(restoreSync.status, 200);
    assert.equal(restoreSync.body.data.servicesCount, BASE_CATALOG_COUNT);
  } finally {
    server.close();
    if (prevEnv === undefined) delete process.env.MUN_PERSISTENCE_PATH;
    else process.env.MUN_PERSISTENCE_PATH = prevEnv;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Permanent Deletion of Customer & Application enforces 409 safety guards and persists across restart', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mun-perm-del-'));
  const persistFile = path.join(tempDir, 'erp-state.json');
  const prevEnv = process.env.MUN_PERSISTENCE_PATH;
  process.env.MUN_PERSISTENCE_PATH = persistFile;

  const { server, securityStore, phase03Store, erpStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = await loginAs(baseUrl, securityStore, 'MC2627110001', '8101352105');

    // Create customer + draft application without confirmed payment
    const custRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Delete Check Citizen',
        mobile: '9830998877',
        village: 'Berhampore',
        district: 'Murshidabad',
        consents: [{ category: 'DATA_PRIVACY_CONSENT', granted: true }],
      },
      adminCookies
    );
    assert.equal(custRes.status, 201);
    const customerId = custRes.body.data.customerId;

    const svcRes = await requestApi(baseUrl, 'GET', '/api/erp/services', undefined, adminCookies);
    const firstSvc = svcRes.body.data[0];

    const appRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId,
        serviceId: firstSvc.serviceId,
        submitMode: 'Draft',
        formData: {},
      },
      adminCookies
    );
    assert.equal(appRes.status, 201);
    const appNo = appRes.body.data.applicationNo;

    // Customer cannot be permanently deleted while it still has an active (non-archived) application -> 409
    const blockedCustDel = await requestApi(
      baseUrl,
      'DELETE',
      `/api/erp/customers/${customerId}`,
      {},
      adminCookies
    );
    assert.equal(blockedCustDel.status, 409);

    // Permanently delete the draft application -> 200 and recorded in tombstones
    const delAppRes = await requestApi(
      baseUrl,
      'DELETE',
      `/api/erp/applications/${appNo}`,
      undefined,
      adminCookies
    );
    assert.equal(delAppRes.status, 200);
    assert.equal(delAppRes.body.data.deleted, true);

    // Now customer has zero active apps/payments -> permanent delete succeeds (200)
    const delCustRes = await requestApi(
      baseUrl,
      'DELETE',
      `/api/erp/customers/${customerId}`,
      {},
      adminCookies
    );
    assert.equal(delCustRes.status, 200);
    assert.equal(delCustRes.body.data.deleted, true);

    // Neither customer nor application appears in listings (even includeDeleted / includeArchived)
    const listCusts = await requestApi(
      baseUrl,
      'GET',
      '/api/erp/customers?includeDeleted=true',
      undefined,
      adminCookies
    );
    assert.equal(
      listCusts.body.data.some((c: any) => c.customerId === customerId),
      false
    );

    const listApps = await requestApi(
      baseUrl,
      'GET',
      '/api/erp/applications?includeArchived=true',
      undefined,
      adminCookies
    );
    assert.equal(
      listApps.body.data.some((a: any) => a.applicationNo === appNo),
      false
    );

    // Runtime snapshot preserves deletions & tombstones while disk persistence remains disabled
    assert.equal(saveRuntimeStoresToDisk(erpStore, phase03Store, persistFile), false);
    const runtimeSnap = exportRuntimeStoresSnapshot(erpStore, phase03Store);
    const restartedSec = new SecurityStore();
    const restartedP3 = new Phase03Store();
    const restartedErp = new ErpStore(restartedSec, restartedP3);
    assert.equal(hydrateRuntimeStoresFromDisk(restartedErp, restartedP3, persistFile), false);
    assert.equal(applyRuntimeSnapshotToStores(runtimeSnap, restartedErp, restartedP3), true);

    assert.equal(
      restartedErp.customers.some((c) => c.customerId === customerId),
      false
    );
    assert.equal(
      restartedErp.applications.some((a) => a.applicationNo === appNo),
      false
    );
    assert.ok(restartedErp.deletedCustomerIds.has(customerId));
    assert.ok(restartedErp.deletedApplicationNos.has(appNo));
  } finally {
    server.close();
    if (prevEnv === undefined) delete process.env.MUN_PERSISTENCE_PATH;
    else process.env.MUN_PERSISTENCE_PATH = prevEnv;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('No-OTP Customer Registration, All 7 Consents Auto-Checked by Default, Manual Opt-Out, and CRM Fields', async () => {
  const { server, securityStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = await loginAs(baseUrl, securityStore, 'MC2627110001', '8101352105');

    // 1. Register customer without OTP and without explicit consents -> all 7 consents default to granted=true, segment='Regular'
    const autoConsentRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Ariful Islam',
        mobile: '9830112233',
        village: 'Domkal',
        district: 'Murshidabad',
        panNumber: 'abcde1234f',
        aadhaarNumber: '123456789012',
      },
      adminCookies
    );
    assert.equal(autoConsentRes.status, 201);
    const c1 = autoConsentRes.body.data;
    assert.equal(c1.mobileOtpVerifiedAt, null);
    assert.equal(c1.verificationStatus, 'Consent Verified');
    assert.equal(c1.segment, 'Regular');
    assert.equal(c1.status, 'Active');
    assert.equal(c1.isArchived, false);
    assert.equal(c1.name, 'Ariful Islam');
    assert.equal(c1.pan, 'ABCDE1234F');
    assert.equal(c1.aadhaar, 'XXXX-XXXX-9012');
    assert.equal(c1.totalBusiness, 0);
    assert.equal(c1.consents.length, 7);
    assert.ok(
      c1.consents.every((entry: any) => entry.granted === true),
      'All 7 customer consents must default to granted=true'
    );

    // 2. Register VIP customer with manually unchecked consents (e.g. Promotional & WhatsApp unchecked)
    const manualOptOutRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Nasima Begum',
        mobile: '9830445566',
        village: 'Jangipur',
        segment: 'VIP',
        consents: [
          { category: 'SMS_CONSENT', granted: true },
          { category: 'WHATSAPP_CONSENT', granted: false },
          { category: 'STATUS_UPDATE_CONSENT', granted: true },
          { category: 'PAYMENT_REMINDER_CONSENT', granted: true },
          { category: 'SERVICE_NOTIFICATION_CONSENT', granted: true },
          { category: 'PROMOTIONAL_CONSENT', granted: false },
          { category: 'DATA_PRIVACY_CONSENT', granted: true },
        ],
      },
      adminCookies
    );
    assert.equal(manualOptOutRes.status, 201);
    const c2 = manualOptOutRes.body.data;
    assert.equal(c2.segment, 'VIP');
    assert.equal(c2.crmTag, 'VIP');
    assert.equal(c2.verificationStatus, 'Unverified');
    const c2Map = new Map(c2.consents.map((entry: any) => [entry.category, entry.granted]));
    assert.equal(c2Map.get('SMS_CONSENT'), true);
    assert.equal(c2Map.get('WHATSAPP_CONSENT'), false);
    assert.equal(c2Map.get('PROMOTIONAL_CONSENT'), false);
    assert.equal(c2Map.get('DATA_PRIVACY_CONSENT'), true);

    // 3. Verify both appear in GET /api/erp/customers with expected mirror fields & filters
    const listAll = await requestApi(baseUrl, 'GET', '/api/erp/customers', undefined, adminCookies);
    assert.equal(listAll.status, 200);
    const listedC1 = listAll.body.data.find((row: any) => row.customerId === c1.customerId);
    const listedC2 = listAll.body.data.find((row: any) => row.customerId === c2.customerId);
    assert.ok(listedC1 && listedC2);
    assert.equal(listedC1.name, 'Ariful Islam');
    assert.equal(listedC1.pan, 'ABCDE1234F');
    assert.equal(listedC1.aadhaar, 'XXXX-XXXX-9012');
    assert.equal(listedC1.totalBusiness, 0);
    assert.equal(listedC1.isArchived, false);

    const listVip = await requestApi(baseUrl, 'GET', '/api/erp/customers?segment=VIP', undefined, adminCookies);
    assert.equal(listVip.status, 200);
    assert.ok(listVip.body.data.some((row: any) => row.customerId === c2.customerId));
    assert.equal(
      listVip.body.data.some((row: any) => row.customerId === c1.customerId),
      false
    );
  } finally {
    server.close();
  }
});

test('Offline-Firebase Save Flows: Income Vouchers, Attendance, Employee Photos, Customer Feedback & Storage Upload Fallback Persist Cleanly', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mun-save-fixes-'));
  const persistFile = path.join(tempDir, 'erp-state.json');
  const uploadsDir = path.join(tempDir, 'uploads');
  const prevPersist = process.env.MUN_PERSISTENCE_PATH;
  const prevUploads = process.env.MUN_UPLOADS_DIR;
  process.env.MUN_PERSISTENCE_PATH = persistFile;
  process.env.MUN_UPLOADS_DIR = uploadsDir;

  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const financeStore = new FinanceStore(securityStore, phase03Store, erpStore);
  seedTestFixtures({ phase03Store, erpStore });
  const app = createApp(securityStore, {
    enableRateLimit: false,
    phase03Store,
    erpStore,
    financeStore,
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = await loginAs(baseUrl, securityStore, 'MC2627110001', '8101352105');

    // 1. Storage upload & signed file routes fail closed with 503 STORAGE_NOT_ENABLED and write zero files to disk
    const tinyPngB64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aW1oAAAAASUVORK5CYII=';
    const upRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/storage/upload',
      {
        base64: tinyPngB64,
        folder: 'customers/temp',
        fileName: 'avatar.png',
        contentType: 'image/png',
        imageOnly: true,
      },
      adminCookies
    );
    assert.equal(upRes.status, 503);
    assert.equal(upRes.body.data.code, 'STORAGE_NOT_ENABLED');
    assert.equal(fs.existsSync(uploadsDir), false);

    const unauthFileFetch = await fetch(`${baseUrl}/api/erp/storage/files/customers/temp/avatar.png`);
    assert.equal(unauthFileFetch.status, 401);

    const disabledFileFetch = await requestApi(
      baseUrl,
      'GET',
      '/api/erp/storage/files/customers/temp/avatar.png',
      undefined,
      adminCookies
    );
    assert.equal(disabledFileFetch.status, 503);

    const photoReferenceUrl = 'https://firebasestorage.googleapis.com/v0/b/appmuncomputerorg.appspot.com/o/customers%2Favatar.png';
    const photoReferencePath = 'customers/temp/avatar.png';

    // 2. Customer creation preserves Firebase Storage URL references (no local disk fallback)
    const custWithPhoto = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Photo Citizen Test',
        mobile: '9830123456',
        village: 'Domkal',
        photoUrl: photoReferenceUrl,
        photoStoragePath: photoReferencePath,
      },
      adminCookies
    );
    assert.equal(custWithPhoto.status, 201);
    assert.equal(custWithPhoto.body.data.photoUrl, photoReferenceUrl);

    // 3. Direct Income Voucher create & list
    const incCreate = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/income',
      {
        category: 'Printing & Lamination',
        description: 'Urgent Aadhaar PVC print',
        counterCode: 'COUNTER-2',
        paymentMethod: 'Cash',
        amount: 150,
        incomeDate: '2026-11-22',
      },
      adminCookies
    );
    assert.equal(incCreate.status, 201);
    const incomeNo = incCreate.body.data.incomeNo;
    assert.ok(incomeNo.startsWith('INC-'));

    const incList = await requestApi(baseUrl, 'GET', '/api/erp/income', undefined, adminCookies);
    assert.equal(incList.status, 200);
    assert.ok(incList.body.data.some((i: any) => i.incomeNo === incomeNo && i.amount === 150));

    // 4. Employee creation + photo PATCH + Attendance upsert
    const empCreate = await requestApi(
      baseUrl,
      'POST',
      '/api/v1/employees',
      {
        fullName: 'Rohan Mondal',
        designation: 'CSC Operator',
        department: 'Operations',
        mobile: '9830778899',
        basicSalary: 14000,
      },
      adminCookies
    );
    assert.equal(empCreate.status, 201);
    const empId = empCreate.body.data.empId;

    const empPatch = await requestApi(
      baseUrl,
      'PATCH',
      `/api/v1/employees/${empId}`,
      {
        photoUrl: photoReferenceUrl,
        photoStoragePath: photoReferencePath,
      },
      adminCookies
    );
    assert.equal(empPatch.status, 200);
    assert.equal(empPatch.body.data.photoUrl, photoReferenceUrl);

    const attMark1 = await requestApi(
      baseUrl,
      'POST',
      '/api/v1/attendance',
      { date: '2026-11-22', empId, status: 'Present' },
      adminCookies
    );
    assert.equal(attMark1.status, 201);
    assert.equal(attMark1.body.data.status, 'Present');

    const attMark2 = await requestApi(
      baseUrl,
      'POST',
      '/api/v1/attendance',
      { date: '2026-11-22', empId, status: 'Half-Day' },
      adminCookies
    );
    assert.equal(attMark2.status, 200);
    assert.equal(attMark2.body.data.status, 'Half-Day');

    const attList = await requestApi(
      baseUrl,
      'GET',
      '/api/v1/attendance?date=2026-11-22',
      undefined,
      adminCookies
    );
    assert.equal(attList.status, 200);
    assert.equal(attList.body.data.length, 1);
    assert.equal(attList.body.data[0].status, 'Half-Day');

    // 5. Customer Feedback submit, list & review toggle
    const fbCreate = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/feedback',
      {
        customerName: 'Salma Khatun',
        mobile: '9830665544',
        serviceName: 'Income Certificate',
        rating: 9,
        comments: 'Fast and polite service at Domkal center.',
        testimonialConsent: true,
      },
      adminCookies
    );
    assert.equal(fbCreate.status, 201);
    const feedbackNo = fbCreate.body.data.feedbackNo;

    const fbToggle = await requestApi(
      baseUrl,
      'PATCH',
      `/api/erp/feedback/${feedbackNo}/reviewed`,
      { reviewed: true },
      adminCookies
    );
    assert.equal(fbToggle.status, 200);
    assert.equal(fbToggle.body.data.reviewed, true);

    const fbList = await requestApi(baseUrl, 'GET', '/api/erp/feedback', undefined, adminCookies);
    assert.equal(fbList.status, 200);
    assert.ok(fbList.body.data.some((f: any) => f.feedbackNo === feedbackNo && f.reviewed === true));

    // 6. Runtime snapshot export & rehydration across simulated restart (disk persistence disabled)
    assert.equal(
      saveRuntimeStoresToDisk(erpStore, phase03Store, {
        filePath: persistFile,
        financeStore,
      }),
      false
    );
    const fullSnap = exportRuntimeStoresSnapshot(erpStore, phase03Store, { financeStore });
    const rSec = new SecurityStore();
    const rP3 = new Phase03Store();
    const rErp = new ErpStore(rSec, rP3);
    const rFin = new FinanceStore(rSec, rP3, rErp);
    assert.equal(
      applyRuntimeSnapshotToStores(fullSnap, rErp, rP3, { financeStore: rFin }),
      true
    );

    assert.ok(rErp.incomeVouchers.some((i) => i.incomeNo === incomeNo));
    assert.ok(rErp.feedbacks.some((f) => f.feedbackNo === feedbackNo && f.reviewed === true));
    assert.ok(
      rErp.customers.some(
        (c) => c.customerId === custWithPhoto.body.data.customerId && c.photoUrl === photoReferenceUrl
      )
    );
    assert.ok(
      rFin.employees.some((e) => e.empId === empId && e.photoUrl === photoReferenceUrl)
    );
    assert.ok(
      rFin.attendanceRecords.some((a) => a.attendanceId === `2026-11-22_${empId}` && a.status === 'Half-Day')
    );
  } finally {
    server.close();
    if (prevPersist === undefined) delete process.env.MUN_PERSISTENCE_PATH;
    else process.env.MUN_PERSISTENCE_PATH = prevPersist;
    if (prevUploads === undefined) delete process.env.MUN_UPLOADS_DIR;
    else process.env.MUN_UPLOADS_DIR = prevUploads;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Multi-Service Intake, Combined Total Payment + MCR Receipt Persistence & Direct Submission Without Docs', async () => {
  const { server, securityStore, erpStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = await loginAs(baseUrl, securityStore, 'MC2627110001', '8101352105');

    const [servicesRes, custRes] = await Promise.all([
      requestApi(baseUrl, 'GET', '/api/erp/services', undefined, adminCookies),
      requestApi(baseUrl, 'GET', '/api/erp/customers', undefined, adminCookies),
    ]);
    assert.equal(servicesRes.status, 200);
    assert.equal(custRes.status, 200);

    const activeServices = servicesRes.body.data.filter(
      (s: any) => s.status === 'Active' && s.availability === 'Available'
    );
    assert.ok(activeServices.length >= 2, 'Expected at least 2 seeded active services');
    const svcA = activeServices[0];
    const svcB = activeServices[1];
    const customer = custRes.body.data[0];

    const expectedTotal =
      Math.round((Number(svcA.customerCharge) * 1 + Number(svcB.customerCharge) * 2) * 100) / 100;

    // Submit directly with 2 services (qty 1 and qty 2), NO documents & NO mandatoryDocExceptionReason
    const multiFormData: Record<string, unknown> = {};
    for (const svc of [svcA, svcB]) {
      const ver =
        svc.formVersions.find((v: any) => v.versionNo === svc.currentFormVersion) ??
        svc.formVersions[svc.formVersions.length - 1];
      for (const f of ver?.fields ?? []) {
        if (!f.enabled || multiFormData[f.fieldKey] !== undefined) continue;
        if (!f.required) continue;
        if (f.fieldType === 'aadhaar') multiFormData[f.fieldKey] = '112233445566';
        else if (f.fieldType === 'pan') multiFormData[f.fieldKey] = 'ABCDE1234F';
        else if (f.fieldType === 'mobile') multiFormData[f.fieldKey] = customer.mobile || '9830112233';
        else if (f.fieldType === 'email') multiFormData[f.fieldKey] = 'applicant@example.com';
        else if (f.fieldType === 'date') multiFormData[f.fieldKey] = '2026-01-15';
        else if (f.fieldType === 'number') multiFormData[f.fieldKey] = 1;
        else if (f.fieldType === 'yes_no') multiFormData[f.fieldKey] = 'Yes';
        else if (f.fieldType === 'checkbox') multiFormData[f.fieldKey] = true;
        else if ((f.fieldType === 'dropdown' || f.fieldType === 'radio') && f.options?.length) {
          multiFormData[f.fieldKey] = f.options[0];
        } else if (f.fieldType === 'multi_select' && f.options?.length) {
          multiFormData[f.fieldKey] = [f.options[0]];
        } else {
          multiFormData[f.fieldKey] = `${customer.fullName} — Multi Service Test`;
        }
      }
    }

    const createRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: customer.customerId,
        serviceId: svcA.serviceId,
        serviceItems: [
          { serviceId: svcA.serviceId, quantity: 1 },
          { serviceId: svcB.serviceId, quantity: 2 },
        ],
        submitMode: 'Submitted',
        duplicateOverrideReason: 'Multi-service bundled counter request',
        formData: multiFormData,
        initialPayment: {
          amount: expectedTotal,
          paymentMethod: 'Cash',
        },
      },
      adminCookies
    );

    assert.equal(createRes.status, 201);
    const created = createRes.body.data;
    assert.match(created.applicationNo, /^MCA-\d{4}-\d{2}-\d{6}$/);
    assert.equal(created.status, 'Submitted');
    assert.ok(created.checklistSummary.requiredDocuments >= 1);
    assert.equal(created.checklistSummary.missingCount, created.checklistSummary.requiredDocuments);
    assert.equal(created.checklistSummary.isSubmissionReady, false);
    assert.equal(created.serviceSnapshot.serviceItems.length, 2);
    assert.equal(created.financialSummary.serviceCharge, expectedTotal);
    assert.equal(created.financialSummary.netCollected, expectedTotal);
    assert.equal(created.financialSummary.balanceDue, 0);
    assert.equal(created.financialSummary.paymentStatus, 'Fully Paid');
    assert.equal(created.payments.length, 1);
    assert.match(created.payments[0].receiptNo, /^MCR-\d{4}-\d{2}-\d{6}$/);
    assert.equal(created.payments[0].amount, expectedTotal);
    assert.equal(created.payments[0].paymentMethod, 'Cash');

    // Verify GET persistence on server
    const getRes = await requestApi(
      baseUrl,
      'GET',
      `/api/erp/applications/${created.applicationNo}`,
      undefined,
      adminCookies
    );
    assert.equal(getRes.status, 200);
    const fetched = getRes.body.data.application;
    assert.equal(fetched.serviceSnapshot.serviceItems.length, 2);
    assert.equal(fetched.financialSummary.serviceCharge, expectedTotal);
    assert.equal(fetched.payments[0].receiptNo, created.payments[0].receiptNo);
    assert.equal(erpStore.applications.some((a) => a.applicationNo === created.applicationNo), true);

    // Verify dynamic '+ Add Another Service' custom individual rates, quantities & helper total calculation
    const customRateA = 325.5;
    const customRateB = 140;
    const customRateA2 = 200;
    const clientComputedTotal = computeCombinedServiceTotal([
      { service: svcA, quantity: 2, unitCharge: customRateA },
      { service: svcB, quantity: 3, unitCharge: customRateB },
      { service: svcA, quantity: 1, unitCharge: customRateA2 },
    ]);
    const expectedCustomTotal = Math.round((customRateA * 2 + customRateB * 3 + customRateA2 * 1) * 100) / 100;
    assert.equal(clientComputedTotal, expectedCustomTotal);

    const mergedFields = mergeActiveFormFieldsForServices([
      { service: svcA, quantity: 2, unitCharge: customRateA },
      { service: svcB, quantity: 3, unitCharge: customRateB },
    ]);
    assert.ok(mergedFields.length >= 1);

    // Reject negative individual rate server-side
    const invalidRateRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: customer.customerId,
        serviceId: svcA.serviceId,
        serviceItems: [{ serviceId: svcA.serviceId, quantity: 1, unitCharge: -50 }],
        submitMode: 'Submitted',
        duplicateOverrideReason: 'Validation check',
        formData: multiFormData,
      },
      adminCookies
    );
    assert.equal(invalidRateRes.status, 422);

    // Persist 3 appended rows (including duplicate service with distinct individual rate)
    const customRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: customer.customerId,
        serviceId: svcA.serviceId,
        serviceItems: [
          { serviceId: svcA.serviceId, quantity: 2, unitCharge: customRateA },
          { serviceId: svcB.serviceId, quantity: 3, unitCharge: customRateB },
          { serviceId: svcA.serviceId, quantity: 1, unitCharge: customRateA2 },
        ],
        submitMode: 'Submitted',
        duplicateOverrideReason: 'Custom rate multi-service row submission',
        formData: multiFormData,
        initialPayment: {
          amount: expectedCustomTotal,
          paymentMethod: 'UPI',
          upiReference: 'UTR-MULTI-9988',
        },
      },
      adminCookies
    );
    assert.equal(customRes.status, 201);
    const customApp = customRes.body.data;
    assert.equal(customApp.serviceSnapshot.serviceItems.length, 3);
    assert.equal(customApp.serviceSnapshot.serviceItems[0].unitCharge, customRateA);
    assert.equal(customApp.serviceSnapshot.serviceItems[0].quantity, 2);
    assert.equal(customApp.serviceSnapshot.serviceItems[0].lineTotal, 651);
    assert.equal(customApp.serviceSnapshot.serviceItems[1].unitCharge, customRateB);
    assert.equal(customApp.serviceSnapshot.serviceItems[1].quantity, 3);
    assert.equal(customApp.serviceSnapshot.serviceItems[1].lineTotal, 420);
    assert.equal(customApp.serviceSnapshot.serviceItems[2].unitCharge, customRateA2);
    assert.equal(customApp.serviceSnapshot.serviceItems[2].quantity, 1);
    assert.equal(customApp.serviceSnapshot.serviceItems[2].lineTotal, 200);
    assert.equal(customApp.serviceSnapshot.customerChargeSnapshot, expectedCustomTotal);
    assert.equal(customApp.financialSummary.serviceCharge, expectedCustomTotal);
    assert.equal(customApp.payments.length, 1);
    assert.equal(customApp.payments[0].amount, expectedCustomTotal);
    assert.match(customApp.payments[0].receiptNo, /^MCR-\d{4}-\d{2}-\d{6}$/);

    const customGet = await requestApi(
      baseUrl,
      'GET',
      `/api/erp/applications/${customApp.applicationNo}`,
      undefined,
      adminCookies
    );
    assert.equal(customGet.status, 200);
    assert.equal(customGet.body.data.application.serviceSnapshot.serviceItems.length, 3);
    assert.equal(customGet.body.data.application.serviceSnapshot.customerChargeSnapshot, expectedCustomTotal);
  } finally {
    server.close();
  }
});

test('formatAmountInWordsINR formats Indian Rupees and Paise cleanly for receipts & acknowledgements', () => {
  assert.equal(formatAmountInWordsINR(0), 'Rupees Zero Only');
  assert.equal(formatAmountInWordsINR(442), 'Rupees Four Hundred Forty-Two Only');
  assert.equal(formatAmountInWordsINR(125000), 'Rupees One Lakh Twenty-Five Thousand Only');
  assert.equal(formatAmountInWordsINR(442.5), 'Rupees Four Hundred Forty-Two and Fifty Paise Only');
  assert.equal(formatAmountInWordsINR(-10), 'Rupees Zero Only');
});

test('Same-Name Service Deduplication & Cross-Category Uniqueness Guard', async () => {
  // 1. Seeded catalog itself has zero normalized same-name duplicates across categories
  const normSet = new Set(CATALOG_SERVICES_675.map((s) => normalizeServiceName(s.name)));
  assert.equal(normSet.size, CATALOG_SERVICES_675.length, 'All seeded catalog services must have unique normalized names');

  const { server, securityStore, erpStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = await loginAs(baseUrl, securityStore, 'MC2627110001', '8101352105');
    const cats = (await requestApi(baseUrl, 'GET', '/api/erp/service-categories', undefined, adminCookies)).body.data;

    // 2. Creating a service with an existing name (different case/spaces & different category) MUST return 409
    const firstSvc = erpStore.services[0];
    const dupCreateRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/services',
      {
        name: `  ${firstSvc.name.toUpperCase()}  `,
        categoryId: cats[1]?.id || cats[0].id,
      },
      adminCookies
    );
    assert.equal(dupCreateRes.status, 409);

    // 3. Updating a service name to collide with another existing service MUST return 409
    const secondSvc = erpStore.services[1];
    const dupUpdateRes = await requestApi(
      baseUrl,
      'PUT',
      `/api/erp/services/${secondSvc.serviceId}`,
      {
        name: ` ${firstSvc.name.toLowerCase()} `,
      },
      adminCookies
    );
    assert.equal(dupUpdateRes.status, 409);

    // 4. Legacy duplicate records in store are deduplicated cleanly keeping the highest-rate master record
    const clonedDup = {
      ...firstSvc,
      id: 99991,
      serviceId: 'MCS-2026-27-999991',
      serviceCode: 'MC2627SRV-991',
      name: `  ${firstSvc.name} `,
      serviceCharge: 0,
      govtFee: 0,
      additionalCharges: 0,
      customerCharge: 0,
      totalCustomerCharge: 0,
      updatedAt: '2020-01-01T00:00:00.000Z',
    };
    const clonedMaster = {
      ...firstSvc,
      id: 99992,
      serviceId: 'MCS-2026-27-999992',
      serviceCode: 'MC2627SRV-992',
      name: `Unique Cleanup Check Service`,
      serviceCharge: 250,
      govtFee: 0,
      additionalCharges: 0,
      customerCharge: 250,
      totalCustomerCharge: 250,
      updatedAt: '2026-11-23T00:00:00.000Z',
    };
    const clonedMasterDupZero = {
      ...clonedMaster,
      id: 99993,
      serviceId: 'MCS-2026-27-999993',
      serviceCode: 'MC2627SRV-993',
      name: '  unique cleanup check service  ',
      serviceCharge: 0,
      customerCharge: 0,
      totalCustomerCharge: 0,
      updatedAt: '2026-11-24T00:00:00.000Z',
    };
    erpStore.services.push(clonedDup, clonedMasterDupZero, clonedMaster);

    const cleanupRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/services/cleanup-duplicates',
      {},
      adminCookies
    );
    assert.equal(cleanupRes.status, 200);
    assert.equal(cleanupRes.body.data.removedCount, 2);
    assert.ok(!erpStore.services.some((s) => s.serviceId === 'MCS-2026-27-999991'));
    assert.ok(!erpStore.services.some((s) => s.serviceId === 'MCS-2026-27-999993'));
    assert.ok(erpStore.services.some((s) => s.serviceId === 'MCS-2026-27-999992'));
  } finally {
    server.close();
  }
});

test('Phase 1 & 10: Admin, Manager, and Staff changed passwords persist across restart/rehydration without reverting to Default Password', async () => {
  const { server, securityStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // 1. Admin changes password from initial password -> mustChangePassword=false, persisted, seed hydration never reverts
    const adminInitialLogin = await performFourLayerLogin(
      baseUrl,
      securityStore,
      'MC2627110001',
      '8101352105',
      { preserveMustChangePassword: true }
    );
    const adminNewPwd = 'AdminStrong#2026!';
    const adminChange = await requestApi(
      baseUrl,
      'POST',
      '/api/users/MC2627110001/change-password',
      {
        currentPassword: '8101352105',
        newPassword: adminNewPwd,
        confirmPassword: adminNewPwd,
        revokeCurrentSession: true,
      },
      adminInitialLogin.cookies
    );
    assert.equal(adminChange.status, 200);
    assert.equal(securityStore.findUserByUserId('MC2627110001')?.mustChangePassword, false);
    assert.equal(securityStore.findUserByUserId('MC2627110001')?.passwordChanged, true);

    // Default password is now rejected; new password authenticates cleanly
    const adminOldLogin = await requestApi(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: 'MC2627110001',
      password: '8101352105',
    });
    assert.equal(adminOldLogin.status, 401);
    const adminFreshCookies = await loginAs(baseUrl, securityStore, 'MC2627110001', adminNewPwd);

    // 2. Create fresh Manager & Staff accounts with Default Password, log in, change password, verify mustChangePassword=false
    const mgrDefaultPwd = 'MgrInitPass#2026!';
    const staffDefaultPwd = 'StaffInitPass#2026!';
    const createdMgr = await createTestUser(baseUrl, adminFreshCookies, {
      fullName: 'Persisted Manager',
      email: 'mgr.persist@muncomputer.com',
      mobile: '9831099001',
      role: 'MANAGER',
      password: mgrDefaultPwd,
    });
    const createdStaff = await createTestUser(baseUrl, adminFreshCookies, {
      fullName: 'Persisted Staff',
      email: 'staff.persist@muncomputer.com',
      mobile: '9831099002',
      role: 'STAFF',
      password: staffDefaultPwd,
    });

    const mgrLogin = await performFourLayerLogin(baseUrl, securityStore, createdMgr.userId, mgrDefaultPwd, {
      preserveMustChangePassword: true,
    });
    const mgrNewPwd = 'ManagerUpdated#2026!';
    const mgrChange = await requestApi(
      baseUrl,
      'POST',
      `/api/users/${encodeURIComponent(createdMgr.userId)}/change-password`,
      {
        currentPassword: mgrDefaultPwd,
        newPassword: mgrNewPwd,
        confirmPassword: mgrNewPwd,
        revokeCurrentSession: true,
      },
      mgrLogin.cookies
    );
    assert.equal(mgrChange.status, 200);

    const staffLogin = await performFourLayerLogin(baseUrl, securityStore, createdStaff.userId, staffDefaultPwd, {
      preserveMustChangePassword: true,
    });
    const staffNewPwd = 'StaffUpdated#2026!';
    const staffChange = await requestApi(
      baseUrl,
      'POST',
      `/api/users/${encodeURIComponent(createdStaff.userId)}/change-password`,
      {
        currentPassword: staffDefaultPwd,
        newPassword: staffNewPwd,
        confirmPassword: staffNewPwd,
        revokeCurrentSession: true,
      },
      staffLogin.cookies
    );
    assert.equal(staffChange.status, 200);

    // 3. Simulate stale snapshot/seed rehydration attempting to revert mustChangePassword=true & passwordChangedAt
    const snapshotUsers = securityStore.exportAuthSnapshot().users.map((u) => ({
      ...u,
      mustChangePassword: true,
      isFirstLogin: true,
      passwordChanged: false,
      passwordChangedAt: '2020-01-01T00:00:00.000Z',
    }));
    securityStore.hydrateAuthSnapshot({ users: snapshotUsers });

    for (const [uid, pwd] of [
      ['MC2627110001', adminNewPwd],
      [createdMgr.userId, mgrNewPwd],
      [createdStaff.userId, staffNewPwd],
    ] as const) {
      const userRec = securityStore.findUserByUserId(uid);
      assert.ok(userRec);
      assert.equal(userRec.mustChangePassword, false, `${uid} mustChangePassword must remain false`);
      assert.equal(userRec.passwordChanged, true, `${uid} passwordChanged must remain true`);
      const verified = await loginAs(baseUrl, securityStore, uid, pwd);
      const statusRes = await requestApi(baseUrl, 'GET', '/api/auth/session-status', undefined, verified);
      assert.equal(statusRes.status, 200);
      assert.equal(statusRes.body.data.user.mustChangePassword, false);
    }

    // Confirm Admin session created earlier still lists accounts cleanly
    const usersList = await requestApi(baseUrl, 'GET', '/api/users', undefined, adminFreshCookies);
    assert.equal(usersList.status, 200);
  } finally {
    server.close();
  }
});

test('Phase 3: Customer Selection Validation, Case-Insensitive Active Status & Diagnostic Sync Recovery', async () => {
  const { server, securityStore, erpStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = await loginAs(baseUrl, securityStore, 'MC2627110001', '8101352105');

    // Client-side helper unit checks
    assert.equal(isCustomerStatusActive('Active'), true);
    assert.equal(isCustomerStatusActive('active'), true);
    assert.equal(isCustomerStatusActive(' ACTIVE '), true);
    assert.equal(isCustomerStatusActive(''), true);
    assert.equal(isCustomerStatusActive(undefined), true);
    assert.equal(isCustomerStatusActive('Inactive'), false);
    assert.equal(isCustomerStatusActive('Blocked'), false);

    assert.equal(
      diagnoseCustomerSelectionForSubmit({ selectedCustomerId: '', customers: [] }).errorCode,
      'NO_CUSTOMER_ID'
    );
    assert.equal(
      diagnoseCustomerSelectionForSubmit({ selectedCustomerId: 'MCC-999999', customers: [] }).errorCode,
      'NOT_FOUND'
    );

    const activeLowerSvc = erpStore.services[0];

    // 1. Missing customerId -> explicit NO_CUSTOMER_ID diagnostic
    const emptyCustRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      { customerId: '', serviceId: activeLowerSvc.serviceId, submitMode: 'Draft' },
      adminCookies
    );
    assert.equal(emptyCustRes.status, 422);
    assert.match(emptyCustRes.body.message, /no customer id is bound/i);

    // 2. Customer missing in RAM -> NOT_FOUND diagnostic, then /api/erp/customers/sync recovers & succeeds
    const syncedCustPayload = {
      customerId: 'MCC-2026-27-000888',
      fullName: 'Ramesh Mondal',
      mobile: '9831012345',
      village: 'Bongaon',
      status: 'ACTIVE', // upper-case DB variant
    };
    const missingRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      { customerId: syncedCustPayload.customerId, serviceId: activeLowerSvc.serviceId, submitMode: 'Draft' },
      adminCookies
    );
    assert.equal(missingRes.status, 422);
    assert.match(missingRes.body.message, /customer record not found/i);

    const syncRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers/sync',
      { customers: [syncedCustPayload] },
      adminCookies
    );
    assert.equal(syncRes.status, 200);
    assert.equal(syncRes.body.data.syncedCount, 1);

    const createdRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      { customerId: syncedCustPayload.customerId, serviceId: activeLowerSvc.serviceId, submitMode: 'Draft' },
      adminCookies
    );
    assert.equal(createdRes.status, 201);

    // 3. Explicit Inactive status -> distinct inactive diagnostic
    const targetCust = erpStore.customers.find((c) => c.customerId === syncedCustPayload.customerId)!;
    targetCust.status = 'Inactive';
    const inactiveRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      { customerId: syncedCustPayload.customerId, serviceId: activeLowerSvc.serviceId, submitMode: 'Draft' },
      adminCookies
    );
    assert.equal(inactiveRes.status, 422);
    assert.match(inactiveRes.body.message, /customer status is inactive/i);
  } finally {
    server.close();
  }
});

test('Phase 5, 6 & 11: Agriculture & Farmer Services Category, Preserved Service IDs, Farmer ID Form & Reference Pricing Isolation', async () => {
  const { server, securityStore, erpStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = await loginAs(baseUrl, securityStore, 'MC2627110001', '8101352105');

    // 1. Verify CAT-22 Agriculture & Farmer Services exists cleanly
    const agriCat = erpStore.serviceCategories.find((c) => c.code === AGRICULTURE_CATEGORY_CODE);
    assert.ok(agriCat, 'CAT-22 Agriculture & Farmer Services must exist');
    assert.equal(agriCat.name, 'Agriculture & Farmer Services');

    // 2. Existing re-homed agriculture services keep exact historical IDs (000003..000044)
    const krishak = erpStore.services.find((s) => normalizeServiceName(s.name) === 'krishak bandhu');
    assert.ok(krishak);
    assert.equal(krishak.serviceId, 'MCS-2026-27-000003');
    assert.equal(krishak.serviceCode, 'MC2627SRV-003');
    assert.equal(krishak.categoryId, agriCat.id);

    const pmKisan = erpStore.services.find((s) => normalizeServiceName(s.name) === 'pm-kisan registration');
    assert.ok(pmKisan);
    assert.equal(pmKisan.serviceId, 'MCS-2026-27-000031');
    assert.equal(pmKisan.serviceCode, 'MC2627SRV-031');
    assert.equal(pmKisan.categoryId, agriCat.id);

    // 3. Farmer ID Card Creation has custom agricultural form fields & required land documents
    const farmerIdSvc = erpStore.services.find(
      (s) => normalizeServiceName(s.name) === 'farmer id card creation'
    );
    assert.ok(farmerIdSvc, 'Farmer ID Card Creation must exist under Agriculture & Farmer Services');
    assert.equal(farmerIdSvc.categoryId, agriCat.id);
    const fieldKeys = new Set(farmerIdSvc.formVersions[0].fields.map((f) => f.fieldKey));
    assert.ok(fieldKeys.has('father_or_husband_name'));
    assert.ok(fieldKeys.has('aadhaar_number'));
    assert.ok(fieldKeys.has('village_mouza_block'));
    assert.ok(fieldKeys.has('land_khatian_dag'));
    assert.ok(farmerIdSvc.requiredDocuments.some((d) => d.docKey === 'land_khatian_porcha'));

    // 4. Legacy CAT-01 agriculture service with customized rate is migrated to CAT-22 WITHOUT overwriting rate
    krishak.categoryId = 1;
    krishak.categoryName = 'Government Scheme Services';
    krishak.serviceCharge = 180;
    krishak.totalCustomerCharge = 180;
    krishak.customerCharge = 180;
    erpStore.syncCatalog675('MC2627110001');
    assert.equal(krishak.categoryId, agriCat.id);
    assert.equal(krishak.serviceId, 'MCS-2026-27-000003');
    assert.equal(krishak.totalCustomerCharge, 180);

    // 5. Phase 11: Service pricing persistence & application reference generation never alter catalog rates
    const rateUpd = await requestApi(
      baseUrl,
      'PUT',
      `/api/erp/services/${farmerIdSvc.serviceId}`,
      { serviceCharge: 120, govtFee: 0, additionalCharges: 30, serviceCost: 20 },
      adminCookies
    );
    assert.equal(rateUpd.status, 200);
    assert.equal(rateUpd.body.data.totalCustomerCharge, 150);

    const cust = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers',
      { fullName: 'Subhasis Ghosh', mobile: '9831055443', village: 'Memari' },
      adminCookies
    );
    assert.equal(cust.status, 201);

    const appRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: cust.body.data.customerId,
        serviceId: farmerIdSvc.serviceId,
        submitMode: 'Submitted',
        formData: {
          applicant_name: 'Subhasis Ghosh',
          father_or_husband_name: 'Haripada Ghosh',
          applicant_mobile: '9831055443',
          aadhaar_number: '123456789012',
          village_mouza_block: 'Memari, Purba Bardhaman',
          land_khatian_dag: 'Khatian 412, Dag 88/1',
        },
      },
      adminCookies
    );
    assert.equal(appRes.status, 201);

    const refRes = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/applications/${appRes.body.data.applicationNo}/references`,
      { fieldKey: 'application_number', value: 'WB-AGRI-2026-9912' },
      adminCookies
    );
    assert.equal(refRes.status, 200);
    assert.equal(farmerIdSvc.totalCustomerCharge, 150, 'Reference entry must never modify service rate');
  } finally {
    server.close();
  }
});

test('Verified Customer Protection, Untombstoning, Recovery API & Verified Filter', async () => {
  // 1. Verify CRM verified classification, filtering, summary metrics & demo protection
  const verifiedOtpCustomer: any = {
    id: 101,
    customerId: 'MCC-2026-27-000101',
    fullName: 'Test Citizen Verified',
    name: 'Test Citizen Verified',
    mobile: '9830100991', // even if phone overlaps legacy sample list, verified flag protects it
    village: 'Sample Village',
    district: 'Murshidabad',
    country: 'India',
    status: 'Active',
    segment: 'Regular',
    verificationStatus: 'Fully Verified',
    mobileOtpVerifiedAt: '2026-11-10T10:00:00.000Z',
    photoNicVerified: true,
    isArchived: false,
    consents: [{ category: 'DATA_PRIVACY_CONSENT', label: 'Privacy', granted: true, locked: true }],
    stats: { applicationCount: 2, completedCount: 1, totalBilled: 500, totalPaid: 500, totalDue: 0 },
    createdAt: '2026-11-10T10:00:00.000Z',
    updatedAt: '2026-11-10T10:00:00.000Z',
  };
  const consentVerifiedCustomer: any = {
    id: 102,
    customerId: 'MCC-2026-27-000102',
    fullName: 'Amina Bibi',
    name: 'Amina Bibi',
    mobile: '9831112223',
    village: 'Lalgola',
    status: 'Active',
    segment: 'VIP',
    verificationStatus: 'Consent Verified',
    isArchived: false,
    consents: [{ category: 'DATA_PRIVACY_CONSENT', label: 'Privacy', granted: true }],
    createdAt: '2026-11-11T10:00:00.000Z',
  };
  const unverifiedCustomer: any = {
    id: 103,
    customerId: 'MCC-2026-27-000103',
    fullName: 'Unverified Citizen',
    name: 'Unverified Citizen',
    mobile: '9831999888',
    village: 'Beldanga',
    status: 'Active',
    segment: 'Regular',
    verificationStatus: 'Unverified',
    isArchived: false,
    consents: [{ category: 'DATA_PRIVACY_CONSENT', label: 'Privacy', granted: false }],
    createdAt: '2026-11-12T10:00:00.000Z',
  };

  assert.equal(isVerifiedCustomerRecord(verifiedOtpCustomer), true);
  assert.equal(isVerifiedCustomerRecord(consentVerifiedCustomer), true);
  assert.equal(isVerifiedCustomerRecord(unverifiedCustomer), false);

  // Demo detector MUST NEVER classify verified or transacting customers as demo
  assert.equal(isDemoCustomerRecord(verifiedOtpCustomer), false);
  assert.equal(isDemoCustomerRecord(consentVerifiedCustomer), false);
  assert.equal(
    isDemoCustomerRecord({
      customerId: 'TEST-DEMO-01',
      fullName: 'Sample Customer',
      mobile: '9830100991',
      verificationStatus: 'Unverified',
    }),
    true
  );

  const metrics = computeCustomerSummaryMetrics([
    verifiedOtpCustomer,
    consentVerifiedCustomer,
    unverifiedCustomer,
  ]);
  assert.equal(metrics.totalCustomers, 3);
  assert.equal(metrics.verifiedCustomers, 2);

  const verifiedOnly = filterCustomers(
    [verifiedOtpCustomer, consentVerifiedCustomer, unverifiedCustomer],
    { query: '', segment: 'All', status: 'verified', showArchived: false }
  );
  assert.deepEqual(
    verifiedOnly.map((c) => c.customerId),
    ['MCC-2026-27-000101', 'MCC-2026-27-000102']
  );

  // 2. Verify localStorage cache untombstoning restores locally tombstoned verified customers
  const prevWindow = (globalThis as any).window;
  const memStore = new Map<string, string>();
  (globalThis as any).window = {
    localStorage: {
      getItem: (k: string) => memStore.get(k) ?? null,
      setItem: (k: string, v: string) => {
        memStore.set(k, String(v));
      },
      removeItem: (k: string) => {
        memStore.delete(k);
      },
    },
  };
  try {
    upsertCachedCustomers([verifiedOtpCustomer, unverifiedCustomer]);
    markCustomerTombstoned('MCC-2026-27-000101');
    assert.ok(loadCachedCustomerTombstones().includes('MCC-2026-27-000101'));
    assert.equal(loadCachedCustomers().some((c) => c.customerId === 'MCC-2026-27-000101'), false);

    // Without allowUntombstoneIds, upsert keeps it hidden; untombstone + allowUntombstoneIds restores it
    upsertCachedCustomers([verifiedOtpCustomer]);
    assert.equal(loadCachedCustomers().some((c) => c.customerId === 'MCC-2026-27-000101'), false);

    untombstoneCustomerIds(['MCC-2026-27-000101']);
    upsertCachedCustomers([verifiedOtpCustomer], { allowUntombstoneIds: ['MCC-2026-27-000101'] });
    assert.equal(loadCachedCustomers().some((c) => c.customerId === 'MCC-2026-27-000101'), true);
    assert.equal(loadCachedCustomerTombstones().includes('MCC-2026-27-000101'), false);
  } finally {
    (globalThis as any).window = prevWindow;
  }

  // 3. Backend recovery & sync preservation APIs
  const { server, securityStore, erpStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = await loginAs(baseUrl, securityStore, 'MC2627110001', '8101352105');
    const staffUser = await createTestUser(baseUrl, adminCookies, { role: 'STAFF' });
    const staffCookies = await loginAs(baseUrl, securityStore, staffUser.userId, staffUser.password);

    // Tombstone an ID and sync with allowUntombstone: true + photoNicVerified metadata
    erpStore.deletedCustomerIds.add('MCC-2026-27-000901');
    const syncRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers/sync',
      {
        customers: [
          {
            customerId: 'MCC-2026-27-000901',
            fullName: 'Karimulla Mondal',
            mobile: '9831776655',
            village: 'Hariharpara',
            verificationStatus: 'Fully Verified',
            mobileOtpVerifiedAt: '2026-11-15T09:00:00.000Z',
            photoNicVerified: true,
            photoNicVerifiedAt: '2026-11-15T09:05:00.000Z',
            photoNicVerifiedBy: 'MC2627110001',
            allowUntombstone: true,
          },
        ],
      },
      adminCookies
    );
    assert.equal(syncRes.status, 200);
    assert.equal(syncRes.body.data.syncedCount, 1);
    assert.equal(syncRes.body.data.skippedTombstonedIds.length, 0);
    assert.equal(erpStore.deletedCustomerIds.has('MCC-2026-27-000901'), false);
    const syncedCustomer = erpStore.customers.find((c) => c.customerId === 'MCC-2026-27-000901')!;
    assert.ok(syncedCustomer);
    assert.equal(syncedCustomer.photoNicVerified, true);
    assert.equal(syncedCustomer.photoNicVerifiedAt, '2026-11-15T09:05:00.000Z');
    assert.equal(syncedCustomer.photoNicVerifiedBy, 'MC2627110001');

    // Simulate a verified customer archived/tombstoned + a missing customer referenced in an active application
    syncedCustomer.isArchived = true;
    syncedCustomer.deletedAt = '2026-11-20T00:00:00.000Z';
    erpStore.deletedCustomerIds.add('MCC-2026-27-000901');
    erpStore.deletedCustomerIds.add('MCC-2026-27-000902');
    erpStore.applications.push({
      ...erpStore.applications[0],
      id: 9902,
      applicationNo: 'MCA-2026-27-009902',
      customerId: 'MCC-2026-27-000902',
      customerSnapshot: {
        customerId: 'MCC-2026-27-000902',
        fullName: 'Farida Khatun',
        fatherOrHusbandName: '',
        dob: '',
        gender: '',
        mobile: '9831887766',
        whatsapp: '9831887766',
        village: 'Raninagar',
        presentAddress: 'Raninagar, Murshidabad, 742304',
      },
      archivedAt: null,
    });

    // Staff cannot invoke recovery endpoint (403)
    const staffRecover = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers/recover-verified',
      { customerIds: ['MCC-2026-27-000901'] },
      staffCookies
    );
    assert.equal(staffRecover.status, 403);

    // Admin invokes recovery -> untombstones, unarchives, and reconstructs missing customer from application snapshot
    const recoverRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers/recover-verified',
      { customerIds: ['MCC-2026-27-000901', 'MCC-2026-27-000902'] },
      adminCookies
    );
    assert.equal(recoverRes.status, 200);
    assert.equal(recoverRes.body.data.untombstonedCount >= 2, true);
    assert.equal(recoverRes.body.data.unarchivedCount >= 1, true);
    assert.equal(recoverRes.body.data.reconstructedFromAppsCount, 1);
    assert.equal(syncedCustomer.isArchived, false);
    assert.equal(syncedCustomer.deletedAt, null);
    assert.equal(erpStore.deletedCustomerIds.has('MCC-2026-27-000901'), false);
    assert.equal(erpStore.deletedCustomerIds.has('MCC-2026-27-000902'), false);
    const reconstructed = erpStore.customers.find((c) => c.customerId === 'MCC-2026-27-000902');
    assert.ok(reconstructed);
    assert.equal(reconstructed.fullName, 'Farida Khatun');
    assert.equal(reconstructed.verificationStatus, 'Consent Verified');
  } finally {
    server.close();
  }
});

test('PAN Card Reprint & PAN Card Find: Business & Tax catalog placement, collision-safe sync, deduplication & deletion lock', async () => {
  const { server, securityStore, erpStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const adminCookies = await loginAs(baseUrl, securityStore, 'MC2627110001', '8101352105');

    // 1. Default seeded catalog places PAN Card Services under Business & Tax Services -> SUB-11-04
    const [catsRes, subsRes, svcsRes] = await Promise.all([
      requestApi(baseUrl, 'GET', '/api/erp/service-categories', undefined, adminCookies),
      requestApi(baseUrl, 'GET', '/api/erp/service-subcategories', undefined, adminCookies),
      requestApi(baseUrl, 'GET', '/api/erp/services', undefined, adminCookies),
    ]);
    assert.equal(catsRes.status, 200);
    assert.equal(subsRes.status, 200);
    assert.equal(svcsRes.status, 200);
    assert.equal(catsRes.body.data.length, 22);
    assert.equal(subsRes.body.data.length, 80);
    assert.equal(svcsRes.body.data.length, 632);

    const bizTaxCat = catsRes.body.data.find((c: any) => c.name === 'Business & Tax Services');
    assert.ok(bizTaxCat);
    assert.equal(bizTaxCat.code, 'CAT-11');

    const panTaxSub = subsRes.body.data.find(
      (sc: any) => sc.categoryId === bizTaxCat.id && sc.code === 'SUB-11-04' && sc.name === 'PAN Card Services'
    );
    assert.ok(panTaxSub);
    assert.equal(subsRes.body.data.some((sc: any) => sc.code === 'SUB-02-02'), false);
    assert.equal(subsRes.body.data.some((sc: any) => sc.code === 'SUB-16-01'), false);

    const panReprint = svcsRes.body.data.find((s: any) => s.name === 'PAN Card Reprint');
    const panFind = svcsRes.body.data.find((s: any) => s.name === 'PAN Card Find');
    assert.ok(panReprint);
    assert.ok(panFind);
    assert.equal(panReprint.categoryId, bizTaxCat.id);
    assert.equal(panReprint.categoryName, 'Business & Tax Services');
    assert.equal(panReprint.subcategoryId, panTaxSub.id);
    assert.equal(panReprint.subcategoryName, 'PAN Card Services');
    assert.equal(panReprint.status, 'Active');
    assert.equal(panReprint.availability, 'Available');
    assert.match(panReprint.serviceId, /^MCS-2026-27-\d{6}$/);
    assert.match(panReprint.serviceCode, /^MC2627SRV-\d{3}$/);

    assert.equal(panFind.categoryId, bizTaxCat.id);
    assert.equal(panFind.categoryName, 'Business & Tax Services');
    assert.equal(panFind.subcategoryId, panTaxSub.id);
    assert.equal(panFind.subcategoryName, 'PAN Card Services');
    assert.equal(panFind.status, 'Active');
    assert.equal(panFind.availability, 'Available');
    assert.match(panFind.serviceId, /^MCS-2026-27-\d{6}$/);
    assert.match(panFind.serviceCode, /^MC2627SRV-\d{3}$/);

    const panSubServices = svcsRes.body.data
      .filter((s: any) => s.subcategoryId === panTaxSub.id)
      .map((s: any) => s.serviceCode);
    assert.deepEqual(panSubServices, [
      'MC2627SRV-648',
      'MC2627SRV-649',
      'MC2627SRV-063',
      'MC2627SRV-064',
      'MC2627SRV-065',
      'MC2627SRV-066',
      'MC2627SRV-067',
    ]);

    // Verify continuous S.No 001..BASE_CATALOG_COUNT
    svcsRes.body.data.forEach((svc: any, idx: number) => {
      assert.equal(svc.serialNumber, String(idx + 1).padStart(3, '0'));
    });

    // 2. Clean Up Duplicates & Sync Catalog (Keep Deletions) do NOT remove or duplicate either service
    const cleanupRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/services/cleanup-duplicates',
      {},
      adminCookies
    );
    assert.equal(cleanupRes.status, 200);
    assert.equal(cleanupRes.body.data.removedCount, 0);

    const syncKeepRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/services/sync-catalog',
      { restoreDeleted: false },
      adminCookies
    );
    assert.equal(syncKeepRes.status, 200);
    assert.equal(syncKeepRes.body.data.servicesCount, BASE_CATALOG_COUNT);

    const afterOpsRes = await requestApi(baseUrl, 'GET', '/api/erp/services', undefined, adminCookies);
    assert.equal(
      afterOpsRes.body.data.filter((s: any) => s.name === 'PAN Card Reprint').length,
      1
    );
    assert.equal(
      afterOpsRes.body.data.filter((s: any) => s.name === 'PAN Card Find').length,
      1
    );

    // 3. Existing DB collision check: simulate older 675 catalog + 2 custom services at slots 676 & 677
    erpStore.services = erpStore.services.filter(
      (s) => s.name !== 'PAN Card Reprint' && s.name !== 'PAN Card Find'
    );
    const custom676 = {
      ...erpStore.services[0],
      id: 676,
      serviceId: panReprint.serviceId,
      serviceCode: panReprint.serviceCode,
      name: 'Legacy Custom Slot 676 Service',
      displayOrder: 676,
    };
    const custom677 = {
      ...erpStore.services[0],
      id: 677,
      serviceId: panFind.serviceId,
      serviceCode: panFind.serviceCode,
      name: 'Legacy Custom Slot 677 Service',
      displayOrder: 677,
    };
    erpStore.services.push(custom676, custom677);
    erpStore.reindexServiceDisplayOrder();

    const collisionSyncRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/services/sync-catalog',
      { restoreDeleted: false },
      adminCookies
    );
    assert.equal(collisionSyncRes.status, 200);
    assert.equal(collisionSyncRes.body.data.servicesCount, BASE_CATALOG_COUNT + 2);

    const afterCollisionSvcs = (
      await requestApi(baseUrl, 'GET', '/api/erp/services', undefined, adminCookies)
    ).body.data;
    const keptCustom676 = afterCollisionSvcs.find(
      (s: any) => s.serviceId === panReprint.serviceId
    );
    const allocatedReprint = afterCollisionSvcs.find((s: any) => s.name === 'PAN Card Reprint');
    const allocatedFind = afterCollisionSvcs.find((s: any) => s.name === 'PAN Card Find');
    assert.equal(keptCustom676.name, 'Legacy Custom Slot 676 Service');
    assert.ok(allocatedReprint);
    assert.ok(allocatedFind);
    assert.notEqual(allocatedReprint.serviceId, panReprint.serviceId);
    assert.notEqual(allocatedReprint.serviceCode, panReprint.serviceCode);
    assert.notEqual(allocatedFind.serviceId, panFind.serviceId);
    assert.notEqual(allocatedFind.serviceCode, panFind.serviceCode);
    assert.notEqual(allocatedReprint.serviceId, allocatedFind.serviceId);
    assert.equal(allocatedReprint.status, 'Active');
    assert.equal(allocatedReprint.availability, 'Available');
    assert.equal(allocatedFind.status, 'Active');
    assert.equal(allocatedFind.availability, 'Available');
    afterCollisionSvcs.forEach((svc: any, idx: number) => {
      assert.equal(svc.serialNumber, String(idx + 1).padStart(3, '0'));
    });

    // 4. Deleting dynamically-allocated PAN Card Find keeps it deleted on Sync Catalog (Keep Deletions)
    const delFindRes = await requestApi(
      baseUrl,
      'DELETE',
      `/api/erp/services/${allocatedFind.serviceId}`,
      undefined,
      adminCookies
    );
    assert.equal(delFindRes.status, 200);

    const tombRes = await requestApi(baseUrl, 'GET', '/api/erp/tombstones', undefined, adminCookies);
    assert.equal(tombRes.status, 200);
    assert.ok(tombRes.body.data.deletedServiceNames.includes('pan card find'));

    const syncKeepDeletedRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/services/sync-catalog',
      { restoreDeleted: false },
      adminCookies
    );
    assert.equal(syncKeepDeletedRes.status, 200);
    assert.equal(syncKeepDeletedRes.body.data.servicesCount, BASE_CATALOG_COUNT + 1);

    const afterKeepDeleteSvcs = (
      await requestApi(baseUrl, 'GET', '/api/erp/services', undefined, adminCookies)
    ).body.data;
    assert.equal(
      afterKeepDeleteSvcs.some((s: any) => s.name === 'PAN Card Find'),
      false
    );
    assert.equal(
      afterKeepDeleteSvcs.some((s: any) => s.name === 'PAN Card Reprint'),
      true
    );

    // Explicit restoreDeleted: true restores PAN Card Find cleanly
    const restoreRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/services/sync-catalog',
      { restoreDeleted: true },
      adminCookies
    );
    assert.equal(restoreRes.status, 200);
    assert.equal(restoreRes.body.data.servicesCount, BASE_CATALOG_COUNT + 2);
  } finally {
    server.close();
  }
});

test('Permanent Delete Cascade: removes Draft & Submitted MCA, linked unpaid/₹0 MCI & unconfirmed/voided MCR, clears duplicate lock, recalculates totals, and blocks confirmed non-zero payments', async () => {
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const financeStore = new FinanceStore(securityStore, phase03Store, erpStore);
  seedTestFixtures({ phase03Store, erpStore });
  const app = createApp(securityStore, {
    enableRateLimit: false,
    phase03Store,
    erpStore,
    financeStore,
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = await loginAs(baseUrl, securityStore, 'MC2627110001', '8101352105');

    // Manager role should be blocked (403) without applications.DELETE
    const mgrCreds = await createTestUser(baseUrl, securityStore, adminCookies, {
      fullName: 'Manager Test',
      role: 'MANAGER',
      mobile: '9831000111',
      email: 'mgr-perm-del@muncomputer.test',
    });
    const mgrCookies = await loginAs(baseUrl, securityStore, mgrCreds.userId, mgrCreds.password);

    // Register customers (RENTU MONDAL & SENTU SK)
    const c1Res = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'RENTU MONDAL',
        mobile: '9832000101',
        village: 'Mamudpur',
        consentGranted: true,
      },
      adminCookies
    );
    assert.equal(c1Res.status, 201);
    const rentuId = c1Res.body.data.customerId;

    const c2Res = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'SENTU SK',
        mobile: '9832000102',
        village: 'Domkal',
        consentGranted: true,
      },
      adminCookies
    );
    assert.equal(c2Res.status, 201);
    const sentuId = c2Res.body.data.customerId;

    const svcRes = await requestApi(baseUrl, 'GET', '/api/erp/services', undefined, adminCookies);
    const activeSvc = svcRes.body.data.find(
      (s: any) => s.status === 'Active' && s.availability === 'Available'
    );
    assert.ok(activeSvc);

    // 1. Create Submitted MCA for RENTU MONDAL with an unconfirmed UPI receipt + rejected ₹0 artifact + linked note + draft GL voucher
    const app1Res = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: rentuId,
        serviceId: activeSvc.serviceId,
        submitMode: 'Submitted',
        formData: { applicant_name: 'RENTU MONDAL' },
        initialPayment: {
          amount: 50,
          paymentMethod: 'UPI',
          upiReference: 'UPI-UNCONFIRMED-RENTU-001',
        },
      },
      adminCookies
    );
    assert.equal(app1Res.status, 201);
    const app1No = app1Res.body.data.applicationNo;

    // Also add an extra ₹0.00 voided/confirmed-0 receipt & orphan note/followUp/notification/recovery record on app1No
    erpStore.payments.unshift({
      id: erpStore.nextNumericId('payment'),
      transactionId: 'TXN-ZERO-VOID-01',
      receiptNo: 'MCR-ZERO-VOID-01',
      invoiceNo: `INV-${app1No}`,
      applicationNo: app1No,
      customerId: rentuId,
      customerName: 'RENTU MONDAL',
      serviceId: activeSvc.serviceId,
      serviceName: activeSvc.name,
      counterCode: 'COUNTER-2',
      collectedBy: 'MC2627110001',
      paymentType: 'Full',
      paymentMethod: 'Cash',
      amount: 0,
      verificationStatus: 'Confirmed',
      isVoided: true,
      verifiedBy: 'MC2627110001',
      verifiedAt: new Date().toISOString(),
      recordedAt: new Date().toISOString(),
      notes: 'Zero artifact',
    });
    erpStore.notes.unshift({
      id: erpStore.nextNumericId('note'),
      applicationNo: app1No,
      noteType: 'Internal',
      content: 'Cleanup note',
      createdBy: 'MC2627110001',
      createdAt: new Date().toISOString(),
    });
    erpStore.customerPromises.unshift({
      promiseId: 'PRM-RENTU-1',
      applicationNo: app1No,
      customerId: rentuId,
      customerName: 'RENTU MONDAL',
      promisedAmount: 50,
      promiseDate: '2026-12-20',
      channel: 'In Person',
      status: 'Pending',
      createdBy: 'MC2627110001',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    financeStore.vouchers.unshift({
      voucherNo: 'JV-DRAFT-RENTU-1',
      entityCode: 'ENT-MAIN',
      branchCode: 'BR-01',
      costCenter: 'CC-GENERAL',
      fyCode: '2026-27',
      periodCode: '2026-12',
      voucherDate: '2026-12-16',
      voucherType: 'Journal',
      referenceType: 'ERP_APPLICATION',
      referenceId: app1No,
      narration: 'Draft test voucher',
      currencyCode: 'INR',
      exchangeRate: 1,
      totalDebit: 0,
      totalCredit: 0,
      status: 'Draft',
      createdBy: 'MC2627110001',
      createdAt: new Date().toISOString(),
      lines: [],
    });

    // 2. Create Draft MCA for SENTU SK (no payments collected, ₹0.00 collected bill)
    const app2Res = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: sentuId,
        serviceId: activeSvc.serviceId,
        submitMode: 'Draft',
        formData: { applicant_name: 'SENTU SK' },
      },
      adminCookies
    );
    assert.equal(app2Res.status, 201);
    const app2No = app2Res.body.data.applicationNo;

    // Duplicate check detects both active applications prior to delete
    const dupPre1 = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications/check-duplicate',
      { customerId: rentuId, serviceId: activeSvc.serviceId },
      adminCookies
    );
    assert.equal(dupPre1.body.data.hasDuplicate, true);

    const dupPre2 = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications/check-duplicate',
      { customerId: sentuId, serviceId: activeSvc.serviceId },
      adminCookies
    );
    assert.equal(dupPre2.body.data.hasDuplicate, true);

    // Manager without applications.DELETE gets 403
    const forbidDel = await requestApi(
      baseUrl,
      'DELETE',
      `/api/erp/applications/${app1No}`,
      { reason: 'Unauthorized attempt' },
      mgrCookies
    );
    assert.equal(forbidDel.status, 403);

    // Admin permanently deletes Submitted RENTU MONDAL app (unconfirmed UPI + ₹0 voided artifact)
    const del1Res = await requestApi(
      baseUrl,
      'DELETE',
      `/api/erp/applications/${app1No}`,
      { reason: 'Remove unpaid unconfirmed submitted entry for RENTU MONDAL' },
      adminCookies
    );
    assert.equal(del1Res.status, 200);
    assert.equal(del1Res.body.data.deleted, true);
    assert.equal(del1Res.body.data.applicationNo, app1No);
    assert.ok(del1Res.body.data.deletedInvoices.includes(`INV-${app1No}`));
    assert.equal(del1Res.body.data.deletedPayments.length, 2);
    assert.ok(del1Res.body.data.deletedVouchers.includes('JV-DRAFT-RENTU-1'));
    assert.equal(del1Res.body.data.customerSummary.totalBilled, 0);
    assert.equal(del1Res.body.data.customerSummary.totalPaid, 0);
    assert.equal(del1Res.body.data.customerSummary.balanceDue, 0);

    // Admin permanently deletes Draft SENTU SK app
    const del2Res = await requestApi(
      baseUrl,
      'DELETE',
      `/api/erp/applications/${app2No}`,
      { reason: 'Remove draft entry for SENTU SK' },
      adminCookies
    );
    assert.equal(del2Res.status, 200);
    assert.equal(del2Res.body.data.deleted, true);
    assert.equal(del2Res.body.data.applicationNo, app2No);
    assert.ok(del2Res.body.data.deletedInvoices.includes(`INV-${app2No}`));
    assert.equal(del2Res.body.data.customerSummary.totalBilled, 0);

    // Verify neither application, invoice, receipt, note, promise, or draft voucher remains
    const [appsAfter, invAfter, rcptAfter, payAfter, tombAfter, dashAfter] = await Promise.all([
      requestApi(baseUrl, 'GET', '/api/erp/applications?includeArchived=true', undefined, adminCookies),
      requestApi(baseUrl, 'GET', '/api/erp/invoices', undefined, adminCookies),
      requestApi(baseUrl, 'GET', '/api/erp/receipts', undefined, adminCookies),
      requestApi(baseUrl, 'GET', '/api/erp/payments', undefined, adminCookies),
      requestApi(baseUrl, 'GET', '/api/erp/tombstones', undefined, adminCookies),
      requestApi(baseUrl, 'GET', '/api/erp/dashboard-summary', undefined, adminCookies),
    ]);

    assert.equal(
      appsAfter.body.data.some((a: any) => a.applicationNo === app1No || a.applicationNo === app2No),
      false
    );
    assert.equal(
      invAfter.body.data.some((inv: any) => inv.applicationNo === app1No || inv.applicationNo === app2No),
      false
    );
    assert.equal(
      rcptAfter.body.data.some((r: any) => r.applicationNo === app1No || r.applicationNo === app2No),
      false
    );
    assert.equal(
      payAfter.body.data.payments.some((p: any) => p.applicationNo === app1No || p.applicationNo === app2No),
      false
    );
    assert.ok(tombAfter.body.data.deletedApplicationNos.includes(app1No));
    assert.ok(tombAfter.body.data.deletedApplicationNos.includes(app2No));
    assert.equal(erpStore.notes.some((n) => n.applicationNo === app1No), false);
    assert.equal(erpStore.customerPromises.some((p) => p.applicationNo === app1No), false);
    assert.equal(financeStore.vouchers.some((v) => v.voucherNo === 'JV-DRAFT-RENTU-1'), false);

    // Unified Bills & Receipts helper produces zero orphan ₹0.00 rows
    const unifiedRows = buildUnifiedBillAndReceiptRows({
      applications: appsAfter.body.data,
      payments: payAfter.body.data.payments,
      filterKind: 'all',
      query: '',
    });
    assert.equal(
      unifiedRows.some((r) => r.applicationNo === app1No || r.applicationNo === app2No),
      false
    );

    // Recalculated Customer 360° profiles & list show zero apps / bills / dues
    const cust1Profile = await requestApi(
      baseUrl,
      'GET',
      `/api/erp/customers/${rentuId}`,
      undefined,
      adminCookies
    );
    assert.equal(cust1Profile.body.data.applications.length, 0);
    assert.equal(cust1Profile.body.data.payments.length, 0);
    assert.equal(cust1Profile.body.data.summary.totalBilled, 0);
    assert.equal(cust1Profile.body.data.summary.balanceDue, 0);
    assert.equal(dashAfter.body.data.kpis.totalCollection, 0);

    // Duplicate warning is completely cleared and fresh creation succeeds without duplicateOverrideReason
    const dupPost1 = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications/check-duplicate',
      { customerId: rentuId, serviceId: activeSvc.serviceId },
      adminCookies
    );
    assert.equal(dupPost1.body.data.hasDuplicate, false);

    const recreateRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: sentuId,
        serviceId: activeSvc.serviceId,
        submitMode: 'Submitted',
        formData: { applicant_name: 'SENTU SK RECREATED' },
      },
      adminCookies
    );
    assert.equal(recreateRes.status, 201);
    const paidAppNo = recreateRes.body.data.applicationNo;

    // Audit & Security logs captured permanent deletions
    assert.ok(
      erpStore.activities.some(
        (act) => act.action === 'DELETE_APPLICATION_PERMANENT' && act.applicationNo === app1No
      )
    );
    assert.ok(
      securityStore.securityLogs.some(
        (log) => log.eventType === 'APPLICATION_DELETED' && log.summary.includes(app1No)
      )
    );

    // 3. Confirmed positive payment receipt blocks Permanent Delete with 409 and preserves audit trail
    const payPosRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/payments',
      {
        applicationNo: paidAppNo,
        amount: Math.max(10, Number(activeSvc.customerCharge || 10)),
        paymentMethod: 'Cash',
        paymentType: 'Full',
      },
      adminCookies
    );
    assert.equal(payPosRes.status, 201);

    const blockedPaidDel = await requestApi(
      baseUrl,
      'DELETE',
      `/api/erp/applications/${paidAppNo}`,
      { reason: 'Should fail due to confirmed cash payment' },
      adminCookies
    );
    assert.equal(blockedPaidDel.status, 409);

    const stillPresentApp = await requestApi(
      baseUrl,
      'GET',
      `/api/erp/applications/${paidAppNo}`,
      undefined,
      adminCookies
    );
    assert.equal(stillPresentApp.status, 200);
  } finally {
    server.close();
  }
});
