import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store } from '../server/phase03Store';
import { ErpStore } from '../server/erpStore';
import { FinanceStore } from '../server/finance/financeStore';
import { seedTestFixtures } from '../server/testFixtures';
import { performFourLayerLogin, createTestUser, grantStaffServiceAccess } from './testAuthHelper';
import { buildUnifiedBillAndReceiptRows, BillApplicationLike, BillPaymentLike } from '../shared/billsDedupe';
import { evaluatePaymentQrRenderState, PaymentQrConfigLike } from '../shared/paymentQr';
import type { ErpApplicationItem, ErpPaymentItem } from '../frontend/modules/types';

async function requestApi(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  cookies: Record<string, string> = {}
) {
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
  return { status: res.status, body: parsed };
}

function startTestServer() {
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
  return { server, securityStore, phase03Store, erpStore, financeStore };
}

test('Workflow 1 & 2: Repeat-visit Customer 360 profile + Receipt Edit + GL Sync & Audit Trail', async () => {
  const { server, securityStore, erpStore, financeStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminSession = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105');
    const adminCookies = adminSession.cookies;

    const readOnlyStaff = await createTestUser(baseUrl, adminCookies, { role: 'STAFF' });
    const roRec = securityStore.findUserByUserId(readOnlyStaff.userId)!;
    roRec.customPermissions['receipts.ADD'] = false;
    roRec.customPermissions['transactions.ADD'] = false;
    const auditorCookies = (
      await performFourLayerLogin(baseUrl, securityStore, readOnlyStaff.userId, readOnlyStaff.password)
    ).cookies;

    const managerCookies = (
      await performFourLayerLogin(baseUrl, securityStore, 'MC2627110002', 'Manager@2026!')
    ).cookies;

    const staffUser = await createTestUser(baseUrl, adminCookies, { role: 'STAFF' });
    const servicesRes = await requestApi(baseUrl, 'GET', '/api/erp/services', undefined, adminCookies);
    assert.equal(servicesRes.status, 200);
    const activeService =
      servicesRes.body.data.find((s: any) => s.serviceId === 'MCS-2026-27-000002') ??
      servicesRes.body.data.find((s: any) => s.status === 'Active' && Number(s.customerCharge) >= 100);
    assert.ok(activeService, 'Expected an active ERP service with charge >= 100');

    await grantStaffServiceAccess(
      baseUrl,
      adminCookies,
      managerCookies,
      staffUser.userId,
      [activeService.serviceId]
    );
    const staffCookies = (
      await performFourLayerLogin(baseUrl, securityStore, staffUser.userId, staffUser.password)
    ).cookies;

    // 1. One-time Customer Registration
    const custRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Subrata Das',
        mobile: '9832112233',
        village: 'Kandi',
        district: 'Murshidabad',
        pinCode: '742137',
        consents: [{ category: 'DATA_PRIVACY_CONSENT', granted: true }],
      },
      staffCookies
    );
    assert.equal(custRes.status, 201);
    const customerId: string = custRes.body.data.customerId;
    assert.match(customerId, /^MCC-\d{4}-\d{2}-\d{6}$/);

    // 2. Day 1 Application under same Customer ID
    const app1Res = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId,
        serviceId: activeService.serviceId,
        submitMode: 'Draft',
        submissionDate: '2026-11-20',
        formData: {
          applicant_type: 'Correction / Update',
          applicant_aadhaar: '112233445566',
          applicant_pan: 'ABCDE1234F',
          delivery_address: 'Kandi, Murshidabad',
        },
        initialPayment: { amount: 50, paymentMethod: 'Cash' },
      },
      staffCookies
    );
    assert.equal(app1Res.status, 201, `app1 failed: ${JSON.stringify(app1Res.body)}`);
    const app1 = app1Res.body.data;
    const storedApp1 = erpStore.applications.find((a) => a.applicationNo === app1.applicationNo)!;
    storedApp1.submissionDate = '2026-11-20';
    storedApp1.createdAt = '2026-11-20T10:00:00.000Z';

    // 3. Day 3 Repeat Visit Application linked to the exact same Customer ID
    const app2Res = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId,
        serviceId: activeService.serviceId,
        submitMode: 'Submitted',
        formData: {
          applicant_type: 'Correction / Update',
          applicant_aadhaar: '112233445566',
          applicant_pan: 'ABCDE1234F',
          delivery_address: 'Kandi, Murshidabad',
        },
        duplicateOverrideReason: 'Repeat visit 3 days later for another order',
        initialPayment: { amount: 100, paymentMethod: 'Cash' },
      },
      staffCookies
    );
    assert.equal(app2Res.status, 201, `app2 failed: ${JSON.stringify(app2Res.body)}`);
    const app2 = app2Res.body.data;
    assert.equal(app2.customerId, customerId);
    const storedApp2 = erpStore.applications.find((a) => a.applicationNo === app2.applicationNo)!;
    storedApp2.submissionDate = '2026-11-23';
    storedApp2.createdAt = '2026-11-23T11:00:00.000Z';

    // 4. Customer 360 profile shows both visits & accurate cumulative totals under one Customer ID
    const profileRes = await requestApi(baseUrl, 'GET', `/api/erp/customers/${customerId}`, undefined, staffCookies);
    assert.equal(profileRes.status, 200);
    assert.equal(profileRes.body.data.customer.customerId, customerId);
    assert.equal(profileRes.body.data.applications.length, 2);
    assert.equal(profileRes.body.data.summary.totalVisits, 2);
    assert.equal(profileRes.body.data.summary.totalApplications, 2);
    assert.equal(profileRes.body.data.summary.totalPaid, 150);

    // Inspect initial payment for app2
    const app2Payment = erpStore.payments.find((p) => p.applicationNo === app2.applicationNo);
    assert.ok(app2Payment, 'Expected initial payment on app2');

    // 5. Receipt Edit validation, Metadata-Only enforcement & RBAC checks
    const auditorAttempt = await requestApi(
      baseUrl,
      'PUT',
      `/api/erp/payments/${app2Payment.transactionId}`,
      { notes: 'Unauthorized metadata edit', editReason: 'Unauthorized' },
      auditorCookies
    );
    assert.equal(auditorAttempt.status, 403);

    const amountMutationAttempt = await requestApi(
      baseUrl,
      'PUT',
      `/api/erp/payments/${app2Payment.transactionId}`,
      { amount: 80, editReason: 'Blocked in-place amount edit' },
      adminCookies
    );
    assert.equal(amountMutationAttempt.status, 422);

    const invalidUpiAttempt = await requestApi(
      baseUrl,
      'PUT',
      `/api/erp/payments/${app2Payment.transactionId}`,
      { paymentMethod: 'UPI', upiReference: '12', editReason: 'Missing ref' },
      adminCookies
    );
    assert.equal(invalidUpiAttempt.status, 422);

    const statusMutationAttempt = await requestApi(
      baseUrl,
      'PUT',
      `/api/erp/payments/${app2Payment.transactionId}`,
      { verificationStatus: 'Pending Verification', editReason: 'Blocked status edit' },
      adminCookies
    );
    assert.equal(statusMutationAttempt.status, 422);

    // 6. Valid Admin metadata edit: update payment mode to UPI, UPI ref, counter & notes (amount unchanged)
    const originalAmt = app2Payment.amount;
    const editRes = await requestApi(
      baseUrl,
      'PUT',
      `/api/erp/payments/${app2Payment.transactionId}`,
      {
        paymentMethod: 'UPI',
        upiReference: 'UPI-REF-884422',
        notes: 'Customer settled via UPI at counter',
        counterCode: 'COUNTER-2',
        editReason: 'Corrected payment mode & counter metadata after review',
      },
      adminCookies
    );
    assert.equal(editRes.status, 200);
    const updatedPayment = editRes.body.data.payment as ErpPaymentItem;
    const updatedApp = editRes.body.data.application as ErpApplicationItem;

    assert.equal(updatedPayment.paymentMethod, 'UPI');
    assert.equal(updatedPayment.upiReference, 'UPI-REF-884422');
    assert.equal(updatedPayment.amount, originalAmt);
    assert.equal(updatedPayment.counterCode, 'COUNTER-2');
    assert.ok(Array.isArray(updatedPayment.editHistory) && updatedPayment.editHistory.length === 1);
    assert.equal(updatedPayment.editHistory[0].editedBy, 'MC2627110001');
    assert.equal(updatedPayment.editHistory[0].reason, 'Corrected payment mode & counter metadata after review');
    assert.equal(updatedApp.financialSummary.totalPaid, originalAmt);

    // Verify FinanceStore voucher kept amount & synced cost center
    const linkedVoucher = financeStore.vouchers.find(
      (v) => v.referenceType === 'ERP_PAYMENT' && v.referenceId === app2Payment.transactionId
    );
    assert.ok(linkedVoucher, 'Expected linked GL voucher in FinanceStore');
    assert.equal(linkedVoucher.lines[0].debitAmount, originalAmt);
    assert.equal(linkedVoucher.lines[1].creditAmount, originalAmt);
    assert.equal(linkedVoucher.costCenter, 'FRONT_DESK');

    // 7. Linked VOID correction check: creates MCPC-* contra entry, marks receipt isVoided, posts balanced GL contra voucher & app totalPaid becomes 0
    const voidRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/payments/corrections',
      {
        linkedTransactionId: app2Payment.transactionId,
        correctionType: 'VOID',
        reason: 'Void receipt after bank check',
      },
      adminCookies
    );
    assert.equal(voidRes.status, 201, JSON.stringify(voidRes.body));
    assert.equal(voidRes.body.data.payment.isVoided, true);
    assert.equal(voidRes.body.data.application.financialSummary.totalPaid, 0);
    const correctionId = voidRes.body.data.correction.correctionId as string;
    const contraVoucher = financeStore.vouchers.find(
      (v) => v.idempotencyKey === `erp-correction:${correctionId}`
    );
    assert.ok(contraVoucher, 'Expected linked contra GL voucher in FinanceStore');
    assert.equal(contraVoucher.status, 'Posted');

    assert.equal(app1.customerId, customerId);
  } finally {
    server.close();
  }
});

test('Workflow 3: Unified Bills & Receipts deduplication prevents duplicate records in All view', () => {
  const apps: BillApplicationLike[] = [
    {
      applicationNo: 'MCA-2026-27-000001',
      customerId: 'MCC-2026-27-000001',
      customerSnapshot: { fullName: 'Amina Bibi', mobile: '9832000001' },
      serviceSnapshot: { name: 'PAN Card Update', customerChargeSnapshot: 200 },
      status: 'Completed',
      submissionDate: '2026-11-23',
      createdAt: '2026-11-23T09:00:00.000Z',
      financialSummary: {
        subtotalAmount: 200,
        discountAmount: 0,
        netPayable: 200,
        serviceCharge: 200,
        netCollected: 200,
        balanceDue: 0,
        paymentStatus: 'Paid',
      },
    },
  ];

  const payments: BillPaymentLike[] = [
    {
      transactionId: 'TXN-1',
      receiptNo: 'MCR-2026-27-000001',
      invoiceNo: 'MCI-2026-27-000001',
      applicationNo: 'MCA-2026-27-000001',
      customerId: 'MCC-2026-27-000001',
      customerName: 'Amina Bibi',
      serviceName: 'PAN Card Update',
      amount: 120,
      paymentMethod: 'Cash',
      verificationStatus: 'Confirmed',
      recordedAt: '2026-11-23T09:00:00.000Z',
    },
    {
      transactionId: 'TXN-2',
      receiptNo: 'MCR-2026-27-000002',
      invoiceNo: 'MCI-2026-27-000001',
      applicationNo: 'MCA-2026-27-000001',
      customerId: 'MCC-2026-27-000001',
      customerName: 'Amina Bibi',
      serviceName: 'PAN Card Update',
      amount: 80,
      paymentMethod: 'UPI',
      verificationStatus: 'Confirmed',
      recordedAt: '2026-11-23T10:00:00.000Z',
    },
    {
      transactionId: 'TXN-3',
      receiptNo: 'MCR-2026-27-000003',
      applicationNo: 'MCA-ORPHAN-999',
      customerId: 'MCC-2026-27-000002',
      customerName: 'Kamal Sk',
      serviceName: 'Lamination Fee',
      amount: 30,
      paymentMethod: 'Cash',
      verificationStatus: 'Confirmed',
      recordedAt: '2026-11-23T11:00:00.000Z',
    },
  ];

  const allRows = buildUnifiedBillAndReceiptRows({ applications: apps, payments, filterKind: 'all' });
  // Linked MCR-1 & MCR-2 collapse onto the single MCA bill row (no duplicate cards); orphan MCR-3 remains visible
  assert.equal(allRows.length, 2);
  const billRow = allRows.find((r) => r.kind === 'BILL');
  assert.ok(billRow);
  assert.deepEqual(billRow.linkedReceiptNos, ['MCR-2026-27-000001', 'MCR-2026-27-000002']);

  const billsOnly = buildUnifiedBillAndReceiptRows({ applications: apps, payments, filterKind: 'bills' });
  assert.equal(billsOnly.length, 1);

  const receiptsOnly = buildUnifiedBillAndReceiptRows({ applications: apps, payments, filterKind: 'receipts' });
  assert.equal(receiptsOnly.length, 3);
});

test('Workflow 4: Conditional Payment QR rules & Admin Settings persistence', async () => {
  const baseCfg: PaymentQrConfigLike = {
    upiEnabled: true,
    qrType: 'Dynamic QR',
    upiId: 'muncomputer@sbi',
    payeeName: 'MUN COMPUTER',
    qrOnAcknowledgement: false,
    qrOnReceipt: true,
    qrOnInvoice: true,
    qrAmountSource: 'BALANCE_DUE',
    hideQrWhenZeroDue: false,
    staticQrPreviewUrl: '',
  };

  // 1. Disabled on acknowledgement -> shouldRender false
  assert.equal(
    evaluatePaymentQrRenderState(baseCfg, { context: 'acknowledgement', balanceDue: 250, totalFee: 500 }).shouldRender,
    false
  );

  // 2. Enabled on acknowledgement, but unconfigured (no VPA & no static image) -> shouldRender false
  assert.equal(
    evaluatePaymentQrRenderState(
      { ...baseCfg, qrOnAcknowledgement: true, upiId: '', staticQrPreviewUrl: '' },
      { context: 'acknowledgement', balanceDue: 250, totalFee: 500 }
    ).shouldRender,
    false
  );

  // 3. Enabled & configured with BALANCE_DUE
  const dynDue = evaluatePaymentQrRenderState(
    { ...baseCfg, qrOnAcknowledgement: true },
    { context: 'acknowledgement', balanceDue: 250, totalFee: 500, referenceNo: 'MCA-001' }
  );
  assert.equal(dynDue.shouldRender, true);
  assert.equal(dynDue.mode, 'DYNAMIC_UPI');
  assert.equal(dynDue.amount, 250);
  assert.ok(dynDue.qrUri?.includes('pa=muncomputer%40sbi'));
  assert.ok(dynDue.qrUri?.includes('pn=MUN%20COMPUTER'));
  assert.ok(dynDue.qrUri?.includes('am=250.00'));

  // 4. Hidden when balance due is 0 and hideQrWhenZeroDue is ON
  assert.equal(
    evaluatePaymentQrRenderState(
      { ...baseCfg, qrOnAcknowledgement: true, hideQrWhenZeroDue: true },
      { context: 'acknowledgement', balanceDue: 0, totalFee: 500 }
    ).shouldRender,
    false
  );

  // 5. TOTAL_FEE & OPEN_AMOUNT modes
  const dynTotal = evaluatePaymentQrRenderState(
    { ...baseCfg, qrOnAcknowledgement: true, qrAmountSource: 'TOTAL_FEE' },
    { context: 'acknowledgement', balanceDue: 0, totalFee: 500 }
  );
  assert.equal(dynTotal.shouldRender, true);
  assert.equal(dynTotal.amount, 500);
  assert.ok(dynTotal.qrUri?.includes('am=500.00'));

  const dynOpen = evaluatePaymentQrRenderState(
    { ...baseCfg, qrOnAcknowledgement: true, qrAmountSource: 'OPEN_AMOUNT' },
    { context: 'acknowledgement', balanceDue: 250, totalFee: 500 }
  );
  assert.equal(dynOpen.shouldRender, true);
  assert.equal(dynOpen.amount, null);
  assert.ok(dynOpen.qrUri && !dynOpen.qrUri.includes('am='));

  // 6. Static Merchant QR image fallback when no VPA configured
  const staticMode = evaluatePaymentQrRenderState(
    {
      ...baseCfg,
      qrOnAcknowledgement: true,
      upiId: '',
      staticQrPreviewUrl: 'data:image/png;base64,iVBORw0KGgo=',
    },
    { context: 'acknowledgement', balanceDue: 250, totalFee: 500 }
  );
  assert.equal(staticMode.shouldRender, true);
  assert.equal(staticMode.mode, 'STATIC_IMAGE');

  // 7. Admin Settings route PUT /api/master-settings/payment-qr persists all fields
  const { server, securityStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = (
      await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105')
    ).cookies;

    const saveRes = await requestApi(
      baseUrl,
      'PUT',
      '/api/master-settings/payment-qr',
      {
        upiId: 'mun.desk@oksbi',
        payeeName: 'MUN COMPUTER CENTER',
        upiEnabled: true,
        qrType: 'Dynamic QR',
        qrOnAcknowledgement: true,
        qrOnInvoice: true,
        qrOnReceipt: false,
        qrAmountSource: 'TOTAL_FEE',
        hideQrWhenZeroDue: true,
        staticQrPreviewUrl: '',
        reason: 'Configured Admin Payment QR Settings',
      },
      adminCookies
    );
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.body.data.qrOnAcknowledgement, true);
    assert.equal(saveRes.body.data.payeeName, 'MUN COMPUTER CENTER');
    assert.equal(saveRes.body.data.qrAmountSource, 'TOTAL_FEE');
    assert.equal(saveRes.body.data.hideQrWhenZeroDue, true);
  } finally {
    server.close();
  }
});

test('UI Fixes: CRM removes subtitle while showing Inactive customers by default, and Wizard preserves non-zero service rates', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const {
    resolveCatalogServiceRate,
    mergeWizardServiceCatalog,
    computeCombinedServiceTotal,
  } = await import('../frontend/pages/erp/ApplicationCreateWizard');
  const { filterCustomers } = await import('../frontend/services/customerCrmHelpers');

  // 1. CRM UI check: subtitle text removed & default statusFilter='All' shows Inactive customers
  const crmSrc = fs.readFileSync(
    path.join(process.cwd(), 'frontend/pages/erp/CustomersCrmPage.tsx'),
    'utf8'
  );
  assert.equal(
    crmSrc.includes('MCC sequential FY IDs, duplicate Mobile/Aadhaar guards, OTP contact verification, and 7-category consent ledger'),
    false,
    'Removed CRM subtitle must not appear in CustomersCrmPage.tsx'
  );
  assert.ok(crmSrc.includes("const [statusFilter, setStatusFilter] = useState('All');"));
  assert.ok(crmSrc.includes('const [showArchived, setShowArchived] = useState(false);'));

  const mixedCustomers = [
    {
      id: 1,
      customerId: 'MCC-2026-27-000001',
      fullName: 'Active Client',
      fatherOrHusbandName: '',
      dob: '',
      gender: 'Male' as const,
      mobile: '9832000001',
      whatsapp: '',
      email: '',
      village: 'Domkal',
      postOffice: '',
      policeStation: '',
      district: 'Murshidabad',
      pinCode: '742303',
      presentAddress: 'Domkal',
      permanentAddress: 'Domkal',
      sameAsPresent: true,
      segment: 'Regular' as const,
      crmTag: '',
      status: 'Active' as const,
      verificationStatus: '',
      mobileOtpVerifiedAt: null,
      consents: [],
      consentHistory: [],
      contactHistory: [],
      notesAndFollowUps: [],
      deletedAt: null,
      isArchived: false,
      createdAt: '2026-11-20T00:00:00.000Z',
    },
    {
      id: 2,
      customerId: 'MCC-2026-27-000002',
      fullName: 'Inactive Client',
      fatherOrHusbandName: '',
      dob: '',
      gender: 'Female' as const,
      mobile: '9832000002',
      whatsapp: '',
      email: '',
      village: 'Domkal',
      postOffice: '',
      policeStation: '',
      district: 'Murshidabad',
      pinCode: '742303',
      presentAddress: 'Domkal',
      permanentAddress: 'Domkal',
      sameAsPresent: true,
      segment: 'Regular' as const,
      crmTag: '',
      status: 'Inactive' as const,
      verificationStatus: '',
      mobileOtpVerifiedAt: null,
      consents: [],
      consentHistory: [],
      contactHistory: [],
      notesAndFollowUps: [],
      deletedAt: null,
      isArchived: false,
      createdAt: '2026-11-21T00:00:00.000Z',
    },
  ];
  const defaultVisible = filterCustomers(mixedCustomers, {
    query: '',
    segment: 'All',
    status: 'All',
    showArchived: false,
  });
  assert.equal(defaultVisible.length, 2);
  assert.equal(defaultVisible.some((c) => c.status === 'Inactive'), true);

  // 2. Application Wizard rate resolution & catalog merge protections
  assert.equal(
    resolveCatalogServiceRate({
      totalCustomerCharge: 0,
      customerCharge: 0,
      govtFee: 50,
      serviceCharge: 100,
      additionalCharges: 20,
    }),
    170
  );
  assert.equal(resolveCatalogServiceRate({ totalCustomerCharge: 0, customerCharge: 0 }, 250), 250);

  const firestoreConfiguredService: any = {
    id: 10,
    serviceId: 'MCS-2026-27-000010',
    serviceCode: 'PAN-NEW',
    name: 'New PAN Card',
    categoryId: 1,
    govtFee: 107,
    serviceCharge: 93,
    serviceCost: 107,
    additionalCharges: 0,
    totalCustomerCharge: 200,
    customerCharge: 200,
    profitAmount: 93,
    status: 'Active',
    currentFormVersion: 1,
    formVersions: [],
    createdBy: 'MC2627110001',
    createdAt: '2026-11-20T10:00:00.000Z',
    updatedAt: '2026-11-20T10:00:00.000Z',
  };
  const coldStartSystemSeed: any = {
    ...firestoreConfiguredService,
    govtFee: 0,
    serviceCharge: 0,
    serviceCost: 0,
    totalCustomerCharge: 0,
    customerCharge: 0,
    profitAmount: 0,
    createdBy: 'SYSTEM',
    updatedAt: '2026-11-26T10:00:00.000Z',
  };

  // Cold-start SYSTEM 0-rate seed with newer timestamp MUST NOT overwrite configured 200 rate
  const merged = mergeWizardServiceCatalog([firestoreConfiguredService], [coldStartSystemSeed]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].totalCustomerCharge, 200);
  assert.equal(merged[0].customerCharge, 200);

  // If cold-start seed arrives first, rateByCode fallback from /api/service-rates populates the rate immediately
  const rateFallbackMap = new Map<string, number>([['PAN-NEW', 225]]);
  const mergedWithFallback = mergeWizardServiceCatalog([], [coldStartSystemSeed], rateFallbackMap);
  assert.equal(mergedWithFallback[0].customerCharge, 225);
  assert.equal(mergedWithFallback[0].totalCustomerCharge, 225);

  // Combined total recalculates accurately using Rate x Qty (with manual override support)
  assert.equal(
    computeCombinedServiceTotal([
      { service: merged[0], quantity: 3 },
      { service: mergedWithFallback[0], quantity: 2, unitCharge: 180 },
    ]),
    200 * 3 + 180 * 2
  );
});

test('Unified Dynamic UPI QR omits amount on settled balanceDue === 0 even when receiptAmount > 0', () => {
  const cfg: PaymentQrConfigLike = {
    upiEnabled: true,
    qrType: 'Dynamic QR',
    upiId: '8101352105@ybl',
    payeeName: 'MAMUN REJA',
    qrOnAcknowledgement: true,
    qrOnReceipt: true,
    qrOnInvoice: true,
    qrAmountSource: 'BALANCE_DUE',
    hideQrWhenZeroDue: false,
  };

  // Due > 0 includes exact am=<dueAmount.toFixed(2)>
  const withDue = evaluatePaymentQrRenderState(cfg, {
    context: 'invoice',
    balanceDue: 145.5,
    totalFee: 300,
    receiptAmount: 154.5,
    referenceNo: 'MCA-2026-27-000010',
  });
  assert.equal(withDue.shouldRender, true);
  assert.equal(withDue.mode, 'DYNAMIC_UPI');
  assert.equal(withDue.amount, 145.5);
  assert.ok(withDue.qrUri?.includes('am=145.50'));

  // Settled (balanceDue === 0) MUST omit am= even if historical receiptAmount > 0
  const settledReceipt = evaluatePaymentQrRenderState(cfg, {
    context: 'receipt',
    balanceDue: 0,
    totalFee: 300,
    receiptAmount: 300,
    referenceNo: 'MCR-2026-27-000010',
  });
  assert.equal(settledReceipt.shouldRender, true);
  assert.equal(settledReceipt.mode, 'DYNAMIC_UPI');
  assert.equal(settledReceipt.amount, null);
  assert.ok(settledReceipt.qrUri && !settledReceipt.qrUri.includes('am='), 'Settled QR must omit am parameter');
});

test('Core Admin (SARMINA KHATUN) & Manager (MAMUN REJA) profiles are idempotently protected against blank overwrites & deletion', async () => {
  const { server, securityStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const admin = securityStore.findUserByUserId('MC2627110001');
    const manager = securityStore.findUserByUserId('MC2627110002');
    assert.ok(admin && manager);
    assert.equal(admin.fullName, 'SARMINA KHATUN');
    assert.equal(admin.role, 'ADMIN');
    assert.equal(admin.mobile, '+919735407045');
    assert.equal(admin.email, 'SARMINAKHATUN482@GMAIL.COM');

    assert.equal(manager.fullName, 'MAMUN REJA');
    assert.equal(manager.role, 'MANAGER');
    assert.equal(manager.mobile, '+918101352105');
    assert.equal(manager.email, 'mamunreja482@GMAIL.COM');

    // Corrupt with blanks and ensure idempotent repair restores canonical values
    manager.fullName = '';
    admin.email = '';
    securityStore.ensureCoreUsersIntegrity();
    assert.equal(securityStore.findUserByUserId('MC2627110002')?.fullName, 'MAMUN REJA');
    assert.equal(securityStore.findUserByUserId('MC2627110001')?.email, 'SARMINAKHATUN482@GMAIL.COM');

    const adminCookies = (
      await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105')
    ).cookies;

    // Attempting to delete or deactivate Manager/Admin must be blocked (403 Forbidden)
    const delMgr = await requestApi(baseUrl, 'DELETE', '/api/users/MC2627110002', undefined, adminCookies);
    assert.equal(delMgr.status, 403);
    const deactMgr = await requestApi(
      baseUrl,
      'PATCH',
      '/api/users/MC2627110002/status',
      { status: 'DEACTIVATED', reason: 'Test block' },
      adminCookies
    );
    assert.equal(deactMgr.status, 403);

    // Attempting to overwrite Manager name with blank or demote role must not clear identity
    const editMgr = await requestApi(
      baseUrl,
      'PUT',
      '/api/users/MC2627110002',
      { fullName: '   ', role: 'VIEWER', mobile: '' },
      adminCookies
    );
    assert.equal(editMgr.status, 200);
    assert.equal(securityStore.findUserByUserId('MC2627110002')?.fullName, 'MAMUN REJA');
    assert.equal(securityStore.findUserByUserId('MC2627110002')?.role, 'MANAGER');
  } finally {
    server.close();
  }
});

test('Customer photo persists across unrelated edits, reflects live on verify endpoint, and service codes remain immutable & sequential', async () => {
  const { server, securityStore, erpStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = (
      await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105')
    ).cookies;

    // 1. Customer photo persistence & live verification endpoint
    const targetCustomer = erpStore.customers[0];
    assert.ok(targetCustomer);
    const photoUrl = 'https://firebasestorage.googleapis.com/v0/b/demo.appspot.com/o/cust-verified.jpg?alt=media';
    const savePhoto = await requestApi(
      baseUrl,
      'PUT',
      `/api/erp/customers/${encodeURIComponent(targetCustomer.customerId)}`,
      {
        photoDownloadURL: photoUrl,
        photoUrl,
        photoStoragePath: `customers/${targetCustomer.customerId}/verified.jpg`,
        photoNicVerified: true,
        photoNicVerifiedAt: new Date().toISOString(),
        photoNicVerifiedBy: 'MC2627110001',
      },
      adminCookies
    );
    assert.equal(savePhoto.status, 200);
    assert.equal(savePhoto.body.data.photoUrl, photoUrl);
    assert.equal(savePhoto.body.data.photoNicVerified, true);

    // Edit unrelated Identity & Contact fields without photo keys -> saved photo MUST persist
    const editOtherFields = await requestApi(
      baseUrl,
      'PUT',
      `/api/erp/customers/${encodeURIComponent(targetCustomer.customerId)}`,
      {
        fatherOrHusbandName: 'Late Abdul Karim',
        village: 'Mamudpur Updated',
      },
      adminCookies
    );
    assert.equal(editOtherFields.status, 200);
    assert.equal(editOtherFields.body.data.photoUrl, photoUrl);
    assert.equal(editOtherFields.body.data.photoNicVerified, true);
    assert.equal(editOtherFields.body.data.village, 'Mamudpur Updated');

    // Public QR verification endpoint immediately returns latest details & photo
    const verifyRes = await requestApi(
      baseUrl,
      'GET',
      `/api/public/customers/verify/${encodeURIComponent(targetCustomer.customerId)}`
    );
    assert.equal(verifyRes.status, 200);
    assert.equal(verifyRes.body.data.fatherOrHusbandName, 'Late Abdul Karim');
    assert.equal(verifyRes.body.data.village, 'Mamudpur Updated');
    assert.equal(verifyRes.body.data.photoUrl, photoUrl);

    // 2. Service IDs & Codes remain sequential and immutable across category edits, deletions, and syncs
    const catId1 = erpStore.serviceCategories[0].id;
    const catId2 = erpStore.serviceCategories[1]?.id ?? catId1;
    const create1 = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/services',
      { name: 'Sequential Service One', categoryId: catId1, serviceCharge: 100 },
      adminCookies
    );
    assert.equal(create1.status, 201);
    const create2 = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/services',
      { name: 'Sequential Service Two', categoryId: catId1, serviceCharge: 120 },
      adminCookies
    );
    assert.equal(create2.status, 201);
    const s1 = create1.body.data;
    const s2 = create2.body.data;
    assert.ok(s1.serviceCode && s2.serviceCode);
    assert.notEqual(s1.serviceId, s2.serviceId);
    assert.notEqual(s1.serviceCode, s2.serviceCode);

    const originalS2Id = s2.serviceId;
    const originalS2Code = s2.serviceCode;
    const prevCounters = erpStore.exportSnapshot().serviceCodeSequences;

    // Attempt to overwrite serviceCode or transfer categories must preserve immutable identifiers
    const editS2 = await requestApi(
      baseUrl,
      'PUT',
      `/api/erp/services/${encodeURIComponent(originalS2Id)}`,
      {
        name: 'Sequential Service Two Renamed',
        categoryId: catId2,
        serviceCode: 'FORGED-CODE',
        serviceCharge: 150,
      },
      adminCookies
    );
    assert.equal(editS2.status, 200);
    assert.equal(editS2.body.data.serviceId, originalS2Id);
    assert.equal(editS2.body.data.serviceCode, originalS2Code);
    assert.equal(editS2.body.data.categoryId, catId2);

    // Deleting another service does not mutate s2 identifiers and sequence floor never decrements
    await requestApi(
      baseUrl,
      'DELETE',
      `/api/erp/services/${encodeURIComponent(s1.serviceId)}`,
      undefined,
      adminCookies
    );
    erpStore.syncSequencesFromCollections();
    const afterCounters = erpStore.exportSnapshot().serviceCodeSequences;
    for (const [k, v] of Object.entries(prevCounters)) {
      assert.ok((afterCounters[k] || 0) >= v, `Sequence counter ${k} must not regress`);
    }
    const stillS2 = erpStore.services.find((svc) => svc.serviceId === originalS2Id);
    assert.equal(stillS2?.serviceCode, originalS2Code);
  } finally {
    server.close();
  }
});


