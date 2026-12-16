import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store } from '../server/phase03Store';
import { ErpStore } from '../server/erpStore';
import { CscStore } from '../server/cscStore';
import { performFourLayerLogin, createTestUser } from './testAuthHelper';
import {
  ALL_CSC_APPLICATION_STATUSES,
  ALL_GRIEVANCE_STATUSES,
  GRIEVANCE_SERVICE_TYPES,
} from '../shared/cscTypes';
import { ReportStore } from '../server/reports/reportStore';
import { calculateDiscountedBilling } from '../shared/billingDiscount';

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

async function loginAs(
  baseUrl: string,
  store: SecurityStore,
  userId: string,
  password: string
) {
  const session = await performFourLayerLogin(baseUrl, store, userId, password);
  return session.cookies;
}

function startCscTestServer() {
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const cscStore = new CscStore();
  const reportStore = new ReportStore();
  const app = createApp(securityStore, {
    enableRateLimit: false,
    phase03Store,
    erpStore,
    cscStore,
    reportStore,
  });
  const server = http.createServer(app);
  return { server, securityStore, cscStore, erpStore };
}

function buildRequiredFormDataForService(
  svc: { currentFormVersion: number; formVersions: Array<{ versionNo: number; fields: Array<{ fieldKey: string; fieldType: string; required: boolean; options?: string[] }> }> },
  customerName: string,
  mobile: string
): Record<string, string> {
  const activeVersion =
    svc.formVersions.find((v) => v.versionNo === svc.currentFormVersion) ??
    svc.formVersions[svc.formVersions.length - 1];
  const formData: Record<string, string> = {};
  for (const f of activeVersion?.fields ?? []) {
    if (!f.required) continue;
    if (f.fieldType === 'aadhaar') formData[f.fieldKey] = '112233445566';
    else if (f.fieldType === 'pan') formData[f.fieldKey] = 'ABCDE1234F';
    else if (f.fieldType === 'mobile') formData[f.fieldKey] = mobile;
    else if (f.fieldKey.includes('name')) formData[f.fieldKey] = customerName;
    else if (f.options && f.options.length > 0) formData[f.fieldKey] = f.options[0];
    else formData[f.fieldKey] = 'Test Value';
  }
  return formData;
}

const SAMPLE_DOC_B64 = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF').toString('base64');

test('CSC Parts 1-4: 21 Categories, 550+ Services + 30 PM-JAY initialize with BLANK rates; order blocked until configured; immutable rate snapshot', async () => {
  const { server, securityStore } = startCscTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = await loginAs(baseUrl, securityStore, 'MC2627110001', '8101352105');

    const catRes = await requestApi(baseUrl, 'GET', '/api/csc/categories', undefined, adminCookies);
    assert.equal(catRes.status, 200);
    assert.equal(catRes.body.data.length, 21, 'Must seed all 21 official CSC service categories');

    const svcRes = await requestApi(baseUrl, 'GET', '/api/csc/services', undefined, adminCookies);
    assert.equal(svcRes.status, 200);
    const services = svcRes.body.data as any[];
    assert.ok(services.length >= 550, `Expected >= 550 seeded services, got ${services.length}`);

    const pmjayServices = services.filter((s) => s.moduleTag === 'PMJAY');
    assert.ok(pmjayServices.length >= 20, `Expected >= 20 unique PM-JAY services, got ${pmjayServices.length}`);

    // All CSC services must have globally unique normalized names
    const normalizedNames = new Set(services.map((s) => String(s.name || '').trim().toLowerCase()));
    assert.equal(normalizedNames.size, services.length, 'CSC service names must be globally unique');

    // Every service must initialize with strictly BLANK rates
    for (const s of services) {
      assert.equal(s.serviceCharge, null);
      assert.equal(s.govtFee, null);
      assert.equal(s.totalAmount, null);
      assert.equal(s.unitType, null);
      assert.equal(s.rateConfigured, false);
    }

    const sampleSvc = services[0];

    // Creating an order while service rate is blank MUST be rejected (422)
    const blockedOrder = await requestApi(
      baseUrl,
      'POST',
      '/api/csc/orders',
      {
        customerName: 'Soumen Das',
        mobile: '9831011223',
        items: [{ serviceId: sampleSvc.id, quantity: 1 }],
      },
      adminCookies
    );
    assert.equal(blockedOrder.status, 422);

    // Admin configures rate: SC ₹120 + Govt ₹50 = ₹170 (Per Application)
    const rateSet = await requestApi(
      baseUrl,
      'PUT',
      `/api/csc/services/${sampleSvc.id}/rate`,
      {
        serviceCharge: 120,
        govtFee: 50,
        unitType: 'Per Application',
        changeReason: 'Initial rate setup',
      },
      adminCookies
    );
    assert.equal(rateSet.status, 200);
    assert.equal(rateSet.body.data.service.totalAmount, 170);
    assert.equal(rateSet.body.data.service.rateConfigured, true);

    // Order succeeds with configured rate
    const ordRes = await requestApi(
      baseUrl,
      'POST',
      '/api/csc/orders',
      {
        customerName: 'Soumen Das',
        mobile: '9831011223',
        items: [{ serviceId: sampleSvc.id, quantity: 2 }],
        advancePayment: 200,
        paymentMethod: 'UPI',
      },
      adminCookies
    );
    assert.equal(ordRes.status, 201);
    const createdOrder = ordRes.body.data;
    assert.equal(createdOrder.totalAmount, 340);
    assert.equal(createdOrder.remainingDue, 140);
    assert.equal(createdOrder.paymentStatus, 'Partial');
    assert.equal(createdOrder.items[0].unitTotalSnapshot, 170);

    // Admin later changes the rate -> old order MUST keep immutable snapshot ₹170 / total ₹340
    const rateUpdate2 = await requestApi(
      baseUrl,
      'PUT',
      `/api/csc/services/${sampleSvc.id}/rate`,
      {
        serviceCharge: 200,
        govtFee: 80,
        unitType: 'Per Application',
        changeReason: 'Revised fee schedule',
      },
      adminCookies
    );
    assert.equal(rateUpdate2.status, 200);
    assert.equal(rateUpdate2.body.data.service.totalAmount, 280);

    const histRes = await requestApi(
      baseUrl,
      'GET',
      `/api/csc/rate-history?serviceId=${sampleSvc.id}`,
      undefined,
      adminCookies
    );
    assert.equal(histRes.status, 200);
    assert.equal(histRes.body.data.length, 2);

    const ordersAfter = await requestApi(baseUrl, 'GET', '/api/csc/orders', undefined, adminCookies);
    const reloadedOrder = ordersAfter.body.data.find((o: any) => o.orderId === createdOrder.orderId);
    assert.equal(reloadedOrder.totalAmount, 340, 'Old order must retain historical total amount');
    assert.equal(reloadedOrder.items[0].unitTotalSnapshot, 170);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('CSC Part 5: PVC Individual slabs preloaded vs Wholesale slabs start EMPTY + overlap guard + shop profile + due collection', async () => {
  const { server, securityStore, cscStore, erpStore } = startCscTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = await loginAs(baseUrl, securityStore, 'MC2627110001', '8101352105');

    const cardRes = await requestApi(baseUrl, 'GET', '/api/csc/pvc/card-types', undefined, adminCookies);
    assert.equal(cardRes.status, 200);
    assert.equal(cardRes.body.data.length, 10);
    const cardA = cardRes.body.data[0].id;
    const cardB = cardRes.body.data[1].id;

    const indSlabsRes = await requestApi(baseUrl, 'GET', '/api/csc/pvc/slabs?mode=INDIVIDUAL', undefined, adminCookies);
    assert.equal(indSlabsRes.status, 200);
    assert.equal(indSlabsRes.body.data.length, 5);
    assert.deepEqual(
      indSlabsRes.body.data.map((s: any) => [s.minQty, s.maxQty, s.ratePerCard]),
      [
        [1, 1, 80],
        [2, 4, 77.5],
        [5, 6, 75],
        [7, 10, 72.5],
        [11, 13, 70],
      ]
    );

    const whSlabsRes = await requestApi(baseUrl, 'GET', '/api/csc/pvc/slabs?mode=WHOLESALE', undefined, adminCookies);
    assert.equal(whSlabsRes.status, 200);
    assert.equal(whSlabsRes.body.data.length, 0, 'Wholesale PVC slabs MUST initialize completely EMPTY');

    // Individual multi-item quote: combined qty 1 + 5 = 6 -> 5–6 PC slab (₹75) => 6 * 75 = 450
    const indQuote = await requestApi(
      baseUrl,
      'POST',
      '/api/csc/pvc/quote',
      {
        mode: 'INDIVIDUAL',
        items: [
          { cardTypeId: cardA, quantity: 1 },
          { cardTypeId: cardB, quantity: 5 },
        ],
      },
      adminCookies
    );
    assert.equal(indQuote.status, 200);
    assert.equal(indQuote.body.data.totalCards, 6);
    assert.equal(indQuote.body.data.appliedSlabRange, '5-6');
    assert.equal(indQuote.body.data.appliedRatePerCard, 75);
    assert.equal(indQuote.body.data.grandTotal, 450);

    // Register Wholesale Shop + Active ERP Customer
    const shopRes = await requestApi(
      baseUrl,
      'POST',
      '/api/csc/pvc/shops',
      {
        shopName: 'Maa Tara Cyber Cafe',
        ownerName: 'Subrata Roy',
        mobile: '9732112233',
        address: 'Habra Station Road',
      },
      adminCookies
    );
    assert.equal(shopRes.status, 201);
    const shopId = shopRes.body.data.id;

    const custRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Subrata Roy',
        mobile: '9732112233',
        village: 'Habra Station Road',
        pinCode: '743263',
      },
      adminCookies
    );
    assert.equal(custRes.status, 201);
    const erpCustomerId = custRes.body.data.customerId as string;

    const pvcSvcA = erpStore.services.find((s) => !s.deletedAt && s.pvcCardTypeId === cardA);
    assert.ok(pvcSvcA, 'ERP service mapped to cardA must exist');

    // Direct standalone POST /api/csc/pvc/orders without parentApplicationId is disabled (422)
    const directBlockedRes = await requestApi(
      baseUrl,
      'POST',
      '/api/csc/pvc/orders',
      {
        orderMode: 'WHOLESALE',
        customerId: erpCustomerId,
        shopId,
        items: [{ cardTypeId: cardA, quantity: 25 }],
      },
      adminCookies
    );
    assert.equal(directBlockedRes.status, 422);

    // Wholesale order blocked before Admin configures wholesale slab
    const blockedWhApp = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: erpCustomerId,
        serviceId: pvcSvcA.serviceId,
        serviceItems: [{ serviceId: pvcSvcA.serviceId, quantity: 25 }],
        wholesaleShopId: shopId,
        submitMode: 'Submitted',
        formData: buildRequiredFormDataForService(pvcSvcA, 'Subrata Roy', '9732112233'),
      },
      adminCookies
    );
    assert.equal(blockedWhApp.status, 422);

    // Admin adds wholesale slab 20..50 -> ₹55/card
    const whSlab1 = await requestApi(
      baseUrl,
      'POST',
      '/api/csc/pvc/slabs',
      { mode: 'WHOLESALE', minQty: 20, maxQty: 50, ratePerCard: 55 },
      adminCookies
    );
    assert.equal(whSlab1.status, 201);

    // Overlapping wholesale slab 40..80 MUST be rejected (422)
    const overlapRes = await requestApi(
      baseUrl,
      'POST',
      '/api/csc/pvc/slabs',
      { mode: 'WHOLESALE', minQty: 40, maxQty: 80, ratePerCard: 50 },
      adminCookies
    );
    assert.equal(overlapRes.status, 422);

    // Create Wholesale PVC order via ERP Service Application: 25 cards * 55 = 1375; advance 500 -> due 875
    const whAppRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: erpCustomerId,
        serviceId: pvcSvcA.serviceId,
        serviceItems: [{ serviceId: pvcSvcA.serviceId, quantity: 25 }],
        wholesaleShopId: shopId,
        submitMode: 'Submitted',
        formData: buildRequiredFormDataForService(pvcSvcA, 'Subrata Roy', '9732112233'),
        initialPayment: { amount: 500, paymentMethod: 'Bank Transfer' },
      },
      adminCookies
    );
    assert.equal(whAppRes.status, 201);
    const parentAppNo = whAppRes.body.data.applicationNo as string;
    const whPvcOrder = cscStore.pvcOrders.find((o) => o.parentApplicationNo === parentAppNo);
    assert.ok(whPvcOrder, 'Linked PVC order must be created automatically for ERP application');
    assert.equal(whPvcOrder.grandTotal, 1375);
    assert.equal(whPvcOrder.remainingDue, 875);

    // Direct PVC payment on app-linked PVC order is blocked (must collect via parent ERP application)
    const directPayBlocked = await requestApi(
      baseUrl,
      'POST',
      `/api/csc/pvc/orders/${whPvcOrder.orderId}/payments`,
      { amount: 875, paymentMethod: 'Card' },
      adminCookies
    );
    assert.equal(directPayBlocked.status, 422);

    // Collect remaining due 875 via parent ERP Application -> mirrors to PVC order -> Paid
    const payRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/payments',
      { applicationNo: parentAppNo, amount: 875, paymentMethod: 'Card' },
      adminCookies
    );
    assert.equal(payRes.status, 201);
    const updatedWhPvcOrder = cscStore.pvcOrders.find((o) => o.parentApplicationNo === parentAppNo)!;
    assert.equal(updatedWhPvcOrder.remainingDue, 0);
    assert.equal(updatedWhPvcOrder.paymentStatus, 'Paid');

    // Verify Wholesale Shop Profile metrics
    const profileRes = await requestApi(
      baseUrl,
      'GET',
      `/api/csc/pvc/shops/${shopId}/profile`,
      undefined,
      adminCookies
    );
    assert.equal(profileRes.status, 200);
    assert.equal(profileRes.body.data.totalOrders, 1);
    assert.equal(profileRes.body.data.totalCardsPrinted, 25);
    assert.equal(profileRes.body.data.totalAmount, 1375);
    assert.equal(profileRes.body.data.totalPaid, 1375);
    assert.equal(profileRes.body.data.pendingDue, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('CSC Parts 8-12 & Compliance: 17 statuses, Grievances/RTI, MMSBY/NPCI/Cyber flags, forbidden sensitive fields, Aadhaar masking & A4 reprint', async () => {
  const { server, securityStore } = startCscTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    assert.equal(ALL_CSC_APPLICATION_STATUSES.length, 17);
    assert.equal(ALL_GRIEVANCE_STATUSES.length, 11);
    assert.equal(GRIEVANCE_SERVICE_TYPES.length, 6);

    const adminCookies = await loginAs(baseUrl, securityStore, 'MC2627110001', '8101352105');

    // Reject sensitive credential payloads globally on /api/csc/*
    for (const forbiddenKey of ['otp', 'aadhaarOtp', 'upiPin', 'atmPin', 'cvv', 'bankPassword']) {
      const badRes = await requestApi(
        baseUrl,
        'POST',
        '/api/csc/customers',
        {
          fullName: 'Bad Payload Test',
          mobile: '9830099887',
          address: 'Test',
          [forbiddenKey]: '123456',
        },
        adminCookies
      );
      assert.equal(badRes.status, 422, `Must reject forbidden sensitive key '${forbiddenKey}'`);
    }

    // Customer Aadhaar MUST be masked as XXXX-XXXX-NNNN
    const custRes = await requestApi(
      baseUrl,
      'POST',
      '/api/csc/customers',
      {
        fullName: 'Ratan Biswas',
        mobile: '9830123456',
        address: 'Basirhat Ward 4',
        aadhaarRawOrLast4: '778899004321',
      },
      adminCookies
    );
    assert.equal(custRes.status, 201);
    assert.equal(custRes.body.data.aadhaarMasked, 'XXXX-XXXX-4321');
    const customerId = custRes.body.data.customerId;

    // Inline Base64 upload is blocked (503 STORAGE_NOT_ENABLED); metadata-only document registration + verify succeeds
    const blockedDocRes = await requestApi(
      baseUrl,
      'POST',
      '/api/csc/documents',
      {
        customerId,
        category: 'Ration Card',
        docName: 'Ration_Scan.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 540,
        contentBase64: SAMPLE_DOC_B64,
      },
      adminCookies
    );
    assert.equal(blockedDocRes.status, 503);
    assert.equal(blockedDocRes.body.data.code, 'STORAGE_NOT_ENABLED');

    const docRes = await requestApi(
      baseUrl,
      'POST',
      '/api/csc/documents',
      {
        customerId,
        category: 'Ration Card',
        docName: 'Ration_Scan.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 540,
        storagePath: `csc-documents/${customerId}/Ration_Scan.pdf`,
      },
      adminCookies
    );
    assert.equal(docRes.status, 201);
    const verifyDoc = await requestApi(
      baseUrl,
      'PATCH',
      `/api/csc/documents/${docRes.body.data.docId}/verify`,
      { status: 'Verified' },
      adminCookies
    );
    assert.equal(verifyDoc.status, 200);
    assert.equal(verifyDoc.body.data.verificationStatus, 'Verified');

    // Configure an MMSBY service & create MMSBY order
    const svcs = (await requestApi(baseUrl, 'GET', '/api/csc/services?moduleTag=MMSBY', undefined, adminCookies)).body.data;
    assert.ok(svcs.length >= 25);
    await requestApi(
      baseUrl,
      'PUT',
      `/api/csc/services/${svcs[0].id}/rate`,
      { serviceCharge: 60, govtFee: 0, unitType: 'Per Application' },
      adminCookies
    );
    const mmsbyOrd = await requestApi(
      baseUrl,
      'POST',
      '/api/csc/orders',
      {
        customerId,
        items: [{ serviceId: svcs[0].id, quantity: 1 }],
        advancePayment: 60,
        paymentMethod: 'Cash',
        mmsbyDetails: { beneficiaryName: 'Ratan Biswas', distinctFromSwasthyaSathiConfirmed: true },
        applicationDetails: { aadhaar: '1234-5678-9012' },
      },
      adminCookies
    );
    assert.equal(mmsbyOrd.status, 201);
    assert.equal(mmsbyOrd.body.data.mmsbyDetails.distinctFromSwasthyaSathiConfirmed, true);
    assert.equal(mmsbyOrd.body.data.applicationDetails.aadhaar, 'XXXX-XXXX-9012');

    // Status update + A4 Receipt Reprint count increments
    const stRes = await requestApi(
      baseUrl,
      'PATCH',
      `/api/csc/orders/${mmsbyOrd.body.data.orderId}/status`,
      { status: 'e-KYC Completed', ekycStatus: 'Completed', remarks: 'Biometric auth done' },
      adminCookies
    );
    assert.equal(stRes.status, 200);
    assert.equal(stRes.body.data.applicationStatus, 'e-KYC Completed');

    const rcpNo = mmsbyOrd.body.data.payments[0].receiptNumber;
    const reprint1 = await requestApi(
      baseUrl,
      'POST',
      `/api/csc/receipts/${rcpNo}/reprint`,
      {},
      adminCookies
    );
    assert.equal(reprint1.status, 200);
    assert.equal(reprint1.body.data.receipt.reprintCount, 1);

    // Grievance & RTI record
    const grvRes = await requestApi(
      baseUrl,
      'POST',
      '/api/csc/grievances',
      {
        customerId,
        complaintCategory: 'WB RTI Act Filing',
        serviceType: 'RTI & Appeal Assistance',
        department: 'Land & Land Reforms',
        authority: 'SDO Basirhat',
        complaintSubject: 'Delay in Mutation Certificate',
        complaintDetails: 'Applied 45 days ago.',
        serviceCharge: 100,
        govtFee: 10,
        paidAmount: 110,
        isRti: true,
        rtiType: 'West Bengal RTI',
        pioName: 'BDO PIO Basirhat-I',
      },
      adminCookies
    );
    assert.equal(grvRes.status, 201);
    assert.equal(grvRes.body.data.totalAmount, 110);
    assert.equal(grvRes.body.data.paymentStatus, 'Paid');

    const grvUpd = await requestApi(
      baseUrl,
      'PATCH',
      `/api/csc/grievances/${grvRes.body.data.internalTrackingId}/status`,
      {
        complaintStatus: 'Acknowledgement Received',
        externalAckNo: 'WBRTI-2026-99881',
        followUpNote: 'Ack downloaded and shared with citizen.',
      },
      adminCookies
    );
    assert.equal(grvUpd.status, 200);
    assert.equal(grvUpd.body.data.complaintStatus, 'Acknowledgement Received');
    assert.equal(grvUpd.body.data.followUps.length, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('CSC Parts 7, 13, 14, 15: Operator RBAC, Customer Portal isolation, 24 KPIs & 25 Reports', async () => {
  const { server, securityStore } = startCscTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = await loginAs(baseUrl, securityStore, 'MC2627110001', '8101352105');
    const staffUser = await createTestUser(baseUrl, adminCookies, { role: 'STAFF' });
    const staffCookies = await loginAs(baseUrl, securityStore, staffUser.userId, staffUser.password);

    const custCreate = await requestApi(
      baseUrl,
      'POST',
      '/api/csc/customers',
      {
        fullName: 'Portal Test Citizen',
        mobile: '9830112233',
        village: 'Mamudpur',
        address: 'Mamudpur, Domkal, Murshidabad',
      },
      adminCookies
    );
    assert.equal(custCreate.status, 201);
    const testCustomerId = custCreate.body.data.customerId;
    const portalPwd = 'CitizenPortal@2026!';
    const portalAcc = await requestApi(
      baseUrl,
      'POST',
      `/api/csc/customers/${testCustomerId}/portal-account`,
      { password: portalPwd },
      adminCookies
    );
    assert.equal(portalAcc.status, 403, 'Customer portal login provisioning must be disabled under 3-role architecture');

    const svcs = (await requestApi(baseUrl, 'GET', '/api/csc/services', undefined, adminCookies)).body.data;
    const svcId = svcs[0].id;

    // Staff CANNOT edit rates by default (403)
    const staffDenied = await requestApi(
      baseUrl,
      'PUT',
      `/api/csc/services/${svcId}/rate`,
      { serviceCharge: 90, govtFee: 0, unitType: 'Per Application' },
      staffCookies
    );
    assert.equal(staffDenied.status, 403);

    // Admin grants 'csc.rateEdit' permission to test staff -> allowed (200)
    const grantRes = await requestApi(
      baseUrl,
      'PUT',
      `/api/users/${staffUser.userId}/permissions`,
      { permissions: { 'csc.rateEdit': true } },
      adminCookies
    );
    assert.equal(grantRes.status, 200);

    const staffAllowed = await requestApi(
      baseUrl,
      'PUT',
      `/api/csc/services/${svcId}/rate`,
      { serviceCharge: 90, govtFee: 0, unitType: 'Per Application' },
      staffCookies
    );
    assert.equal(staffAllowed.status, 200);

    // Admin creates an order for linked Customer and another customer
    const ownOrder = await requestApi(
      baseUrl,
      'POST',
      '/api/csc/orders',
      {
        customerId: testCustomerId,
        items: [{ serviceId: svcId, quantity: 1 }],
        advancePayment: 90,
      },
      adminCookies
    );
    assert.equal(ownOrder.status, 201);

    const otherOrder = await requestApi(
      baseUrl,
      'POST',
      '/api/csc/orders',
      {
        customerName: 'Other Citizen',
        mobile: '9830555444',
        items: [{ serviceId: svcId, quantity: 1 }],
        advancePayment: 90,
      },
      adminCookies
    );
    assert.equal(otherOrder.status, 201);

    // Restricted STAFF (without dashboard/reports/reprint permissions) cannot view admin KPIs, reports, or reprint receipts
    const staffKpiDenied = await requestApi(baseUrl, 'GET', '/api/csc/dashboard-kpis', undefined, staffCookies);
    assert.equal(staffKpiDenied.status, 403);

    const staffRptDenied = await requestApi(baseUrl, 'GET', '/api/csc/reports/catalog', undefined, staffCookies);
    assert.equal(staffRptDenied.status, 403);

    const revokePrintRes = await requestApi(
      baseUrl,
      'PUT',
      `/api/users/${staffUser.userId}/permissions`,
      { permissions: { 'csc.receiptPrint': false } },
      adminCookies
    );
    assert.equal(revokePrintRes.status, 200);

    const otherReceipt = otherOrder.body.data.payments[0].receiptNumber;
    const staffReprintDenied = await requestApi(
      baseUrl,
      'POST',
      `/api/csc/receipts/${otherReceipt}/reprint`,
      {},
      staffCookies
    );
    assert.equal(staffReprintDenied.status, 403);

    // Admin 24-KPI Dashboard & 25 CSC Reports
    const kpiRes = await requestApi(baseUrl, 'GET', '/api/csc/dashboard-kpis', undefined, adminCookies);
    assert.equal(kpiRes.status, 200);
    assert.equal(kpiRes.body.data.totalCategories, 21);
    assert.ok(kpiRes.body.data.totalServices >= 550);
    assert.equal(kpiRes.body.data.totalOrders, 2);
    assert.equal(kpiRes.body.data.totalSales, 180);

    const rptCatalog = await requestApi(baseUrl, 'GET', '/api/csc/reports/catalog', undefined, adminCookies);
    assert.equal(rptCatalog.status, 200);
    assert.equal(rptCatalog.body.data.length, 25, 'Must expose all 25 CSC operational reports');

    for (const meta of rptCatalog.body.data) {
      const genRes = await requestApi(
        baseUrl,
        'POST',
        '/api/csc/reports/generate',
        { reportKey: meta.reportKey },
        adminCookies
      );
      assert.equal(genRes.status, 200, `Report ${meta.reportKey} failed to generate`);
      assert.ok(Array.isArray(genRes.body.data.columns));
      assert.ok(Array.isArray(genRes.body.data.rows));
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('CSC PVC Complete Workflow: Shop Custom Rates, Rate History, Discounts, Zero-Advance A4 Invoice, Customer Profiles, All 8 PVC Reports & Service Dedupe', async () => {
  const { server, securityStore, cscStore, erpStore } = startCscTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = await loginAs(baseUrl, securityStore, 'MC2627110001', '8101352105');
    const staffUser = await createTestUser(baseUrl, adminCookies, { role: 'STAFF' });
    const staffCookies = await loginAs(baseUrl, securityStore, staffUser.userId, staffUser.password);

    // 1. Register Wholesale Shop with India address, 6-digit PIN, WhatsApp & optional GST
    const shopRes = await requestApi(
      baseUrl,
      'POST',
      '/api/csc/pvc/shops',
      {
        shopName: 'Domkal Digital Center',
        ownerName: 'Imran Hossain',
        mobile: '9830112200',
        whatsapp: '9830112200',
        address: 'Domkal Bazar, Murshidabad',
        country: 'India',
        pinCode: '742303',
        gstNumber: '19ABCDE1234F1Z5',
      },
      adminCookies
    );
    assert.equal(shopRes.status, 201);
    const shopId = shopRes.body.data.id;
    assert.equal(shopRes.body.data.country, 'India');
    assert.equal(shopRes.body.data.pinCode, '742303');
    assert.equal(shopRes.body.data.gstNumber, '19ABCDE1234F1Z5');

    // 2. Non-admin staff CANNOT modify shop customRatePerCard or approvalStatus (403)
    const staffShopRateDenied = await requestApi(
      baseUrl,
      'PUT',
      `/api/csc/pvc/shops/${shopId}`,
      { customRatePerCard: 42 },
      staffCookies
    );
    assert.equal(staffShopRateDenied.status, 403);

    // 3. Admin sets customRatePerCard = ₹45 and logs to pvcRateHistory
    const adminRateSet = await requestApi(
      baseUrl,
      'PUT',
      `/api/csc/pvc/shops/${shopId}`,
      {
        customRatePerCard: 45,
        approvalStatus: 'Approved',
        reason: 'Preferred wholesale agreement',
      },
      adminCookies
    );
    assert.equal(adminRateSet.status, 200);
    assert.equal(adminRateSet.body.data.customRatePerCard, 45);

    const histRes = await requestApi(baseUrl, 'GET', '/api/csc/pvc/rate-history', undefined, adminCookies);
    assert.equal(histRes.status, 200);
    assert.ok(histRes.body.data.some((h: any) => h.targetId === shopId && h.newRate === 45));

    // Register active ERP customers for Wholesale Shop rep & Individual walk-in
    const whCustRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Imran Hossain',
        mobile: '9830112200',
        village: 'Domkal Bazar, Murshidabad',
        country: 'India',
        pinCode: '742303',
      },
      adminCookies
    );
    assert.equal(whCustRes.status, 201);
    const whCustId = whCustRes.body.data.customerId as string;

    const indCustRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Ananya Sarkar',
        mobile: '9830998877',
        village: 'Ranaghat',
        country: 'India',
        pinCode: '741201',
      },
      adminCookies
    );
    assert.equal(indCustRes.status, 201);
    const indCustId = indCustRes.body.data.customerId as string;

    // 4. Create 0-advance Wholesale PVC Order via ERP Application with custom rate & discount -> verify A4 Invoice works with 0 advance
    const cards = (await requestApi(baseUrl, 'GET', '/api/csc/pvc/card-types', undefined, adminCookies)).body.data;
    const pvcSvc0 = erpStore.services.find((s) => !s.deletedAt && s.pvcCardTypeId === cards[0].id);
    assert.ok(pvcSvc0, 'ERP service mapped to card 0 must exist');

    const whAppRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: whCustId,
        serviceId: pvcSvc0.serviceId,
        serviceItems: [{ serviceId: pvcSvc0.serviceId, quantity: 10 }],
        wholesaleShopId: shopId,
        submitMode: 'Submitted',
        formData: buildRequiredFormDataForService(pvcSvc0, 'Imran Hossain', '9830112200'),
        discountType: 'FLAT',
        discountValue: 50,
        discountAmount: 50,
        discountReason: 'Bulk loyalty discount',
      },
      adminCookies
    );
    assert.equal(whAppRes.status, 201);
    const whOrder = cscStore.pvcOrders.find((o) => o.parentApplicationNo === whAppRes.body.data.applicationNo)!;
    assert.ok(whOrder);
    assert.equal(whOrder.subtotalAmount, 450);
    assert.equal(whOrder.discountAmount, 50);
    assert.equal(whOrder.grandTotal, 400);
    assert.equal(whOrder.remainingDue, 400);
    assert.equal(whOrder.appliedRateType, 'SHOP_CUSTOM_RATE');
    assert.equal(whOrder.payments.length, 0);

    const invoiceRes = await requestApi(
      baseUrl,
      'GET',
      `/api/csc/pvc/orders/${whOrder.orderId}/invoice`,
      undefined,
      adminCookies
    );
    assert.equal(invoiceRes.status, 200);
    assert.equal(invoiceRes.body.data.parentApplicationNo, whAppRes.body.data.applicationNo);
    assert.equal(invoiceRes.body.data.orderSummary.totalAmount, 400);
    assert.equal(invoiceRes.body.data.orderSummary.discountAmount, 50);
    assert.equal(invoiceRes.body.data.orderSummary.pinCode, '742303');
    assert.equal(invoiceRes.body.data.receipt.amount, 0);

    // 5. Individual PVC order via ERP Application + profiles + All 8 PVC Reports
    const indAppRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: indCustId,
        serviceId: pvcSvc0.serviceId,
        serviceItems: [{ serviceId: pvcSvc0.serviceId, quantity: 3 }],
        submitMode: 'Submitted',
        formData: buildRequiredFormDataForService(pvcSvc0, 'Ananya Sarkar', '9830998877'),
        initialPayment: { amount: 232.5, paymentMethod: 'Cash' },
      },
      adminCookies
    );
    assert.equal(indAppRes.status, 201);
    const indOrder = cscStore.pvcOrders.find((o) => o.parentApplicationNo === indAppRes.body.data.applicationNo)!;
    assert.ok(indOrder);
    assert.equal(indOrder.grandTotal, 232.5);

    const profilesRes = await requestApi(baseUrl, 'GET', '/api/csc/pvc/customers/profiles', undefined, adminCookies);
    assert.equal(profilesRes.status, 200);
    assert.ok(profilesRes.body.data.some((p: any) => p.shopId === shopId && p.pendingDue === 400));
    assert.ok(profilesRes.body.data.some((p: any) => p.displayName === 'Ananya Sarkar' && p.totalCards === 3));

    const pvcReportKeys = [
      'daily-summary',
      'mode-comparison',
      'card-type-volume',
      'slab-utilization',
      'wholesale-ledger',
      'individual-ledger',
      'payment-discount-register',
      'delivery-pipeline',
    ];
    for (const rk of pvcReportKeys) {
      const rptRes = await requestApi(
        baseUrl,
        'GET',
        `/api/csc/pvc/reports?reportKey=${encodeURIComponent(rk)}`,
        undefined,
        adminCookies
      );
      assert.equal(rptRes.status, 200, `PVC report ${rk} must return 200`);
      assert.ok(Array.isArray(rptRes.body.data.columns));
      assert.ok(Array.isArray(rptRes.body.data.rows));
    }

    // 6. CSC Service same-name block (409) & duplicate cleanup endpoint
    const firstCsc = cscStore.services[0];
    const dupCscCreate = await requestApi(
      baseUrl,
      'POST',
      '/api/csc/services',
      {
        categoryId: cscStore.categories[1].id,
        name: `  ${firstCsc.name.toUpperCase()}  `,
      },
      adminCookies
    );
    assert.equal(dupCscCreate.status, 409);

    cscStore.services.push({
      ...firstCsc,
      id: 'CSVC-DUP-999',
      code: 'CSVC-DUP-999',
      name: `  ${firstCsc.name.toLowerCase()}  `,
      rateConfigured: false,
      totalAmount: null,
    });
    const cscCleanupRes = await requestApi(
      baseUrl,
      'POST',
      '/api/csc/services/cleanup-duplicates',
      {},
      adminCookies
    );
    assert.equal(cscCleanupRes.status, 200);
    assert.equal(cscCleanupRes.body.data.removedCount, 1);
    assert.ok(!cscStore.services.some((s) => s.id === 'CSVC-DUP-999'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Billing Discount Engine: FLAT & PERCENT calculation, clamping [0, subtotal], zero negative netPayable, and maxDiscountPercent cap', () => {
  // 1. Flat discount within range
  const flatOk = calculateDiscountedBilling({
    subtotal: 500,
    discountType: 'FLAT',
    discountValue: 75,
    maxDiscountPercent: 25,
  });
  assert.equal(flatOk.discountAmount, 75);
  assert.equal(flatOk.netPayable, 425);
  assert.equal(flatOk.effectiveDiscountPercent, 15);
  assert.equal(flatOk.exceedsMaxCap, false);

  // 2. Flat discount exceeding subtotal safely clamps to [0, subtotal]
  const flatClamped = calculateDiscountedBilling({
    subtotal: 200,
    discountType: 'FLAT',
    discountValue: 999,
  });
  assert.equal(flatClamped.discountValue, 200);
  assert.equal(flatClamped.discountAmount, 200);
  assert.equal(flatClamped.netPayable, 0);

  // 3. Percentage discount calculation + clamping >100%
  const pctOk = calculateDiscountedBilling({
    subtotal: 450,
    discountType: 'PERCENT',
    discountValue: 10,
    maxDiscountPercent: 20,
  });
  assert.equal(pctOk.discountAmount, 45);
  assert.equal(pctOk.netPayable, 405);
  assert.equal(pctOk.exceedsMaxCap, false);

  const pctCapExceeded = calculateDiscountedBilling({
    subtotal: 1000,
    discountType: 'PERCENT',
    discountValue: 30,
    maxDiscountPercent: 20,
  });
  assert.equal(pctCapExceeded.discountAmount, 300);
  assert.equal(pctCapExceeded.exceedsMaxCap, true);
  assert.equal(pctCapExceeded.maxAllowedDiscountAmount, 200);
});

test('CscStore PVC PERCENT/FLAT discounts, maxDiscountPercent guardrail, and relinkCustomer across PVC, Orders, Grievances & Documents', async () => {
  const { server, securityStore, cscStore, erpStore } = startCscTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = await loginAs(baseUrl, securityStore, 'MC2627110001', '8101352105');
    const cardId = cscStore.pvcCardTypes[0].id;
    const pvcSvc0 = erpStore.services.find((s) => !s.deletedAt && s.pvcCardTypeId === cardId);
    assert.ok(pvcSvc0, 'ERP service mapped to card 0 must exist');

    // Direct store quote: 2 cards * ₹77.5 = ₹155, 10% discount => ₹15.50 off => ₹139.50 net
    const pctQuote = cscStore.quotePvcOrder({
      mode: 'INDIVIDUAL',
      items: [{ cardTypeId: cardId, quantity: 2 }],
      discountType: 'PERCENT',
      discountValue: 10,
      maxDiscountPercent: 25,
    });
    assert.equal(pctQuote.subtotalAmount, 155);
    assert.equal(pctQuote.discountType, 'PERCENT');
    assert.equal(pctQuote.discountValue, 10);
    assert.equal(pctQuote.discountAmount, 15.5);
    assert.equal(pctQuote.grandTotal, 139.5);

    // Exceeding maxDiscountPercent throws
    assert.throws(
      () =>
        cscStore.quotePvcOrder({
          mode: 'INDIVIDUAL',
          items: [{ cardTypeId: cardId, quantity: 2 }],
          discountType: 'PERCENT',
          discountValue: 30,
          maxDiscountPercent: 20,
        }),
      /exceeds maximum allowed cap/
    );

    // Register active ERP customers & create Individual PVC order via ERP application with percentage discount
    const linkedCustRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Surviving Customer',
        mobile: '9830777889',
        village: 'Habra, WB',
        pinCode: '743263',
      },
      adminCookies
    );
    assert.equal(linkedCustRes.status, 201);
    const linkedCustId = linkedCustRes.body.data.customerId as string;

    const dupCustRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Dup Customer Name',
        mobile: '9830777888',
        village: 'Habra, WB',
        pinCode: '743263',
      },
      adminCookies
    );
    assert.equal(dupCustRes.status, 201);
    const dupCustId = dupCustRes.body.data.customerId as string;

    const pvcAppRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: dupCustId,
        serviceId: pvcSvc0.serviceId,
        serviceItems: [{ serviceId: pvcSvc0.serviceId, quantity: 2 }],
        submitMode: 'Submitted',
        formData: buildRequiredFormDataForService(pvcSvc0, 'Dup Customer Name', '9830777888'),
        discountType: 'PERCENT',
        discountValue: 10,
        discountReason: 'Festival Offer',
        initialPayment: { amount: 100, paymentMethod: 'Cash' },
      },
      adminCookies
    );
    assert.equal(pvcAppRes.status, 201);
    const pvcCreated = cscStore.pvcOrders.find((o) => o.parentApplicationNo === pvcAppRes.body.data.applicationNo)!;
    assert.ok(pvcCreated);
    assert.equal(pvcCreated.customerId, dupCustId);
    assert.equal(pvcCreated.subtotalAmount, 155);
    assert.equal(pvcCreated.discountAmount, 15.5);
    assert.equal(pvcCreated.grandTotal, 139.5);
    assert.equal(pvcCreated.remainingDue, 39.5);

    // Register dupCustId in CSC customer directory so createCscOrder attaches directly to dupCustId
    cscStore.upsertCustomer({
      customerId: dupCustId,
      fullName: 'Dup Customer Name',
      mobile: '9830777888',
      address: 'Habra, WB',
    });

    // Also attach a CSC order, grievance, and document to dupCustId, then relink to linkedCustId
    const firstSvc = cscStore.services[0];
    cscStore.updateServiceRate(
      firstSvc.id,
      { serviceCharge: 100, govtFee: 0, unitType: 'Per Application' },
      'MC2627110001'
    );
    cscStore.createCscOrder(
      {
        customerId: dupCustId,
        customerName: 'Dup Customer Name',
        mobile: '9830777888',
        items: [{ serviceId: firstSvc.id, quantity: 1 }],
        advancePayment: 50,
      },
      { userId: 'MC2627110001', fullName: 'Admin' }
    );
    cscStore.createGrievance(
      {
        customerId: dupCustId,
        customerName: 'Dup Customer Name',
        mobile: '9830777888',
        complaintCategory: 'General Inquiry',
        serviceType: GRIEVANCE_SERVICE_TYPES[0],
        department: 'Panchayat',
        authority: 'BDO',
        complaintSubject: 'Test Grievance',
        complaintDetails: 'Pending issue',
      },
      { userId: 'MC2627110001', fullName: 'Admin' }
    );
    cscStore.uploadDocument(
      {
        customerId: dupCustId,
        category: 'Voter ID',
        docName: 'voter.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 512,
        contentBase64: SAMPLE_DOC_B64,
      },
      'MC2627110001'
    );

    const counts = cscStore.relinkCustomer(dupCustId, linkedCustId, 'Surviving Customer');
    assert.equal(counts.relinkedPvcOrders, 1);
    assert.equal(counts.relinkedCscOrders, 1);
    assert.equal(counts.relinkedGrievances, 1);
    assert.equal(counts.relinkedDocuments, 1);
    assert.ok(cscStore.pvcOrders.every((o) => o.customerId !== dupCustId));
    assert.ok(cscStore.pvcOrders.some((o) => o.customerId === linkedCustId && o.customerName === 'Surviving Customer'));
    assert.ok(cscStore.orders.some((o) => o.customerId === linkedCustId && o.customerName === 'Surviving Customer'));
    assert.ok(cscStore.grievances.some((g) => g.customerId === linkedCustId && g.customerName === 'Surviving Customer'));
    assert.ok(cscStore.documents.some((d) => d.customerId === linkedCustId));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('PVC Combined-Quantity Slab Quoting: Individual, Wholesale, Shop Custom Rate, Single-Line Parity & Old Saved Order Invoice Preservation', async () => {
  const { server, securityStore, cscStore } = startCscTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = await loginAs(baseUrl, securityStore, 'MC2627110001', '8101352105');
    const cardA = cscStore.pvcCardTypes[0];
    const cardB = cscStore.pvcCardTypes[1];
    const cardC = cscStore.pvcCardTypes[2];
    assert.ok(cardA && cardB && cardC);

    // 1. Individual: 2 card types, 3 + 4 cards -> combined 7 -> both lines use the 7-10 slab (₹72.50)
    const indApiQuote = await requestApi(
      baseUrl,
      'POST',
      '/api/csc/pvc/quote',
      {
        mode: 'INDIVIDUAL',
        items: [
          { cardTypeId: cardA.id, quantity: 3 },
          { cardTypeId: cardB.id, quantity: 4 },
        ],
      },
      adminCookies
    );
    assert.equal(indApiQuote.status, 200);
    const indQ = indApiQuote.body.data;
    assert.equal(indQ.totalCards, 7);
    assert.equal(indQ.appliedRateType, 'INDIVIDUAL_SLAB');
    assert.equal(indQ.appliedRatePerCard, 72.5);
    assert.equal(indQ.appliedSlabRange, '7-10');
    assert.deepEqual(indQ.appliedSlab, {
      id: 'PVC-IND-SLAB-4',
      mode: 'INDIVIDUAL',
      minQty: 7,
      maxQty: 10,
      ratePerCard: 72.5,
    });
    assert.equal(indQ.items.length, 2);
    assert.equal(indQ.items[0].slabId, 'PVC-IND-SLAB-4');
    assert.equal(indQ.items[0].ratePerCard, 72.5);
    assert.equal(indQ.items[0].lineTotal, 217.5);
    assert.equal(indQ.items[1].slabId, 'PVC-IND-SLAB-4');
    assert.equal(indQ.items[1].ratePerCard, 72.5);
    assert.equal(indQ.items[1].lineTotal, 290);
    assert.equal(indQ.subtotalAmount, 507.5);
    assert.equal(indQ.grandTotal, 507.5);

    // Verify no matching slab for combined quantity throws clear error
    assert.throws(
      () =>
        cscStore.quotePvcOrder({
          mode: 'INDIVIDUAL',
          items: [
            { cardTypeId: cardA.id, quantity: 8 },
            { cardTypeId: cardB.id, quantity: 7 },
          ],
        }),
      /No matching individual PVC rate slab configured for 15 card\(s\)\./
    );

    // 2. Wholesale: combined 120 cards across 3 types (30 + 40 + 50) -> all lines use the 101-200 slab (₹35)
    const whSlab1 = cscStore.savePvcRateSlab(
      { mode: 'WHOLESALE', minQty: 1, maxQty: 50, ratePerCard: 45, reason: 'Tier 1' },
      'MC2627110001'
    );
    cscStore.savePvcRateSlab(
      { mode: 'WHOLESALE', minQty: 51, maxQty: 100, ratePerCard: 40, reason: 'Tier 2' },
      'MC2627110001'
    );
    const whSlab3 = cscStore.savePvcRateSlab(
      { mode: 'WHOLESALE', minQty: 101, maxQty: 200, ratePerCard: 35, reason: 'Tier 3' },
      'MC2627110001'
    );
    const slabShop = cscStore.createWholesaleShop({
      shopName: 'Slab Rate Wholesale Partner',
      ownerName: 'Sujit Pal',
      mobile: '9830112233',
      address: 'Barasat',
      customRatePerCard: null,
    });

    const whQuote = cscStore.quotePvcOrder({
      mode: 'WHOLESALE',
      shopId: slabShop.id,
      items: [
        { cardTypeId: cardA.id, quantity: 30 },
        { cardTypeId: cardB.id, quantity: 40 },
        { cardTypeId: cardC.id, quantity: 50 },
      ],
    });
    assert.equal(whQuote.totalCards, 120);
    assert.equal(whQuote.appliedRateType, 'WHOLESALE_SLAB');
    assert.equal(whQuote.appliedRatePerCard, 35);
    assert.equal(whQuote.appliedSlabRange, '101-200');
    assert.equal(whQuote.appliedSlab?.id, whSlab3.id);
    assert.ok(whQuote.items.every((it) => it.slabId === whSlab3.id && it.ratePerCard === 35));
    assert.equal(whQuote.items[0].lineTotal, 1050);
    assert.equal(whQuote.items[1].lineTotal, 1400);
    assert.equal(whQuote.items[2].lineTotal, 1750);
    assert.equal(whQuote.subtotalAmount, 4200);
    assert.equal(whQuote.grandTotal, 4200);

    // 3. Shop with custom rate: still overrides slabs & uses SHOP_CUSTOM across all lines
    const customShop = cscStore.createWholesaleShop({
      shopName: 'Custom Rate Partner',
      ownerName: 'Biplab Das',
      mobile: '9830445566',
      address: 'Bongaon',
      customRatePerCard: 30,
    });
    const customQuote = cscStore.quotePvcOrder({
      mode: 'WHOLESALE',
      shopId: customShop.id,
      items: [
        { cardTypeId: cardA.id, quantity: 10 },
        { cardTypeId: cardB.id, quantity: 15 },
      ],
    });
    assert.equal(customQuote.totalCards, 25);
    assert.equal(customQuote.appliedRateType, 'SHOP_CUSTOM_RATE');
    assert.equal(customQuote.appliedRatePerCard, 30);
    assert.equal(customQuote.appliedSlab, null);
    assert.equal(customQuote.appliedSlabRange, null);
    assert.ok(customQuote.items.every((it) => it.slabId === 'SHOP_CUSTOM' && it.ratePerCard === 30));
    assert.equal(customQuote.grandTotal, 750);

    // 4. Single-line order gives the exact same price as before
    const singleInd = cscStore.quotePvcOrder({
      mode: 'INDIVIDUAL',
      items: [{ cardTypeId: cardA.id, quantity: 3 }],
    });
    assert.equal(singleInd.appliedRatePerCard, 77.5);
    assert.equal(singleInd.grandTotal, 232.5);

    const singleWh = cscStore.quotePvcOrder({
      mode: 'WHOLESALE',
      shopId: slabShop.id,
      items: [{ cardTypeId: cardA.id, quantity: 20 }],
    });
    assert.equal(singleWh.appliedSlab?.id, whSlab1.id);
    assert.equal(singleWh.appliedRatePerCard, 45);
    assert.equal(singleWh.grandTotal, 900);

    // 5. Existing saved order must NOT be recalculated & prints the exact same invoice as before
    const legacySavedOrderId = 'PVC-LEGACY-2026-0001';
    cscStore.pvcOrders.unshift({
      id: legacySavedOrderId,
      orderId: legacySavedOrderId,
      orderMode: 'INDIVIDUAL',
      customerName: 'Legacy Saved Customer',
      mobile: '9830001122',
      address: 'Krishnanagar',
      country: 'India',
      items: [
        {
          lineId: 'PVL-1',
          cardTypeId: cardA.id,
          cardTypeName: cardA.name,
          quantity: 3,
          ratePerCard: 77.5,
          lineTotal: 232.5,
          slabId: 'PVC-IND-SLAB-2',
        },
        {
          lineId: 'PVL-2',
          cardTypeId: cardB.id,
          cardTypeName: cardB.name,
          quantity: 4,
          ratePerCard: 77.5,
          lineTotal: 310,
          slabId: 'PVC-IND-SLAB-2',
        },
      ],
      totalCards: 7,
      subtotalAmount: 542.5,
      discountType: 'FLAT',
      discountValue: 0,
      discountAmount: 0,
      appliedRateType: 'INDIVIDUAL_SLAB',
      grandTotal: 542.5,
      advancePayment: 542.5,
      additionalPayments: 0,
      totalPaid: 542.5,
      remainingDue: 0,
      paymentStatus: 'Paid',
      deliveryStatus: 'Delivered',
      orderDate: '2026-10-01',
      operatorId: 'MC2627110001',
      operatorName: 'Admin',
      payments: [],
      createdAt: '2026-10-01T10:00:00.000Z',
      updatedAt: '2026-10-01T10:00:00.000Z',
    });

    const legacyInvoiceRes = await requestApi(
      baseUrl,
      'GET',
      `/api/csc/pvc/orders/${legacySavedOrderId}/invoice`,
      undefined,
      adminCookies
    );
    assert.equal(legacyInvoiceRes.status, 200);
    assert.equal(legacyInvoiceRes.body.data.orderSummary.subtotalAmount, 542.5);
    assert.equal(legacyInvoiceRes.body.data.orderSummary.totalAmount, 542.5);
    assert.equal(legacyInvoiceRes.body.data.orderSummary.items[0].serviceCharge, 77.5);
    assert.equal(legacyInvoiceRes.body.data.orderSummary.items[0].total, 232.5);
    assert.equal(legacyInvoiceRes.body.data.orderSummary.items[1].serviceCharge, 77.5);
    assert.equal(legacyInvoiceRes.body.data.orderSummary.items[1].total, 310);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

