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
import {
  performFourLayerLogin,
  createTestUser,
  seedLegacyTestUser,
  grantStaffServiceAccess,
} from './testAuthHelper';
import {
  auditLegacyPaymentLedgers,
  computeApplicationPaymentState,
  computeCustomerBalanceSummary,
  formatPaymentStatusLabel,
  OFFICIAL_PAYMENT_STATUS_FILTER_OPTIONS,
  OFFICIAL_PAYMENT_STATUS_VALUES,
} from '../shared/paymentLedger';
import { buildUnifiedBillAndReceiptRows } from '../shared/billsDedupe';

async function requestApi(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  cookies: Record<string, string> = {},
  extraHeaders: Record<string, string> = {}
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
      ...extraHeaders,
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
  seedTestFixtures({ phase03Store, erpStore, financeStore });
  const app = createApp(securityStore, {
    enableRateLimit: false,
    phase03Store,
    erpStore,
    financeStore,
  });
  const server = http.createServer(app);
  return { server, securityStore, phase03Store, erpStore, financeStore };
}

async function createSynthCustomer(
  baseUrl: string,
  cookies: Record<string, string>,
  suffix: string
): Promise<string> {
  const res = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/customers',
    {
      fullName: `Synthetic Customer ${suffix}`,
      mobile: `98320${suffix.padStart(5, '0').slice(-5)}`,
      village: 'Domkal',
      district: 'Murshidabad',
      pinCode: '742303',
      consents: [{ category: 'DATA_PRIVACY_CONSENT', granted: true }],
    },
    cookies
  );
  assert.equal(res.status, 201, `Create customer failed: ${JSON.stringify(res.body)}`);
  return res.body.data.customerId as string;
}

async function createSynthApplication(
  baseUrl: string,
  cookies: Record<string, string>,
  customerId: string,
  serviceId: string,
  initialPaymentAmount?: number
) {
  const res = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId,
      serviceId,
      submitMode: initialPaymentAmount !== undefined && initialPaymentAmount > 0 ? 'Submitted' : 'Draft',
      duplicateOverrideReason: 'D1 synthetic multi-application test case',
      formData: {
        applicant_type: 'Correction / Update',
        applicant_aadhaar: '112233445566',
        applicant_pan: 'ABCDE1234F',
        delivery_address: 'Domkal, Murshidabad',
      },
      ...(initialPaymentAmount !== undefined && initialPaymentAmount > 0
        ? { initialPayment: { amount: initialPaymentAmount, paymentMethod: 'Cash' } }
        : {}),
    },
    cookies
  );
  assert.equal(res.status, 201, `Create application failed: ${JSON.stringify(res.body)}`);
  return res.body.data;
}

test('D1.1: Official status constants exclude Cash and format labels consistently', () => {
  assert.deepEqual([...OFFICIAL_PAYMENT_STATUS_VALUES], [
    'Unpaid',
    'Partially Paid',
    'Fully Paid',
    'Refunded',
  ]);
  assert.deepEqual([...OFFICIAL_PAYMENT_STATUS_FILTER_OPTIONS], [
    'Due',
    'Partial Paid',
    'Fully Paid',
    'Refunded',
  ]);
  assert.equal((OFFICIAL_PAYMENT_STATUS_VALUES as readonly string[]).includes('Cash'), false);
  assert.equal((OFFICIAL_PAYMENT_STATUS_FILTER_OPTIONS as readonly string[]).includes('Cash'), false);

  assert.equal(formatPaymentStatusLabel('Unpaid'), 'Due');
  assert.equal(formatPaymentStatusLabel('Partially Paid'), 'Partial Paid');
  assert.equal(formatPaymentStatusLabel('Fully Paid'), 'Fully Paid');
  assert.equal(formatPaymentStatusLabel('Refunded'), 'Refunded');
  assert.equal(formatPaymentStatusLabel('Cash'), 'Due');
});

test('D1.2: Partial payments, VOID correction (preserved receipt, GL contra, rewards reversal, re-collect), and bills/receipts sync', async () => {
  const { server, securityStore, erpStore, financeStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = (
      await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105')
    ).cookies;

    const svc = erpStore.services.find((s) => s.serviceId === 'MCS-2026-27-000002') ?? erpStore.services[0];
    svc.customerCharge = 400;
    svc.serviceCost = 100;
    svc.profitAmount = 300;
    svc.requiredDocuments = [];

    const customerId = await createSynthCustomer(baseUrl, adminCookies, '10001');
    const app0 = await createSynthApplication(baseUrl, adminCookies, customerId, svc.serviceId, 0);
    assert.equal(app0.financialSummary.paymentStatus, 'Unpaid');
    assert.equal(app0.financialSummary.paymentStatusDisplay, 'Due');
    assert.equal(app0.financialSummary.balanceDue, 400);

    // Partial payment 1: ₹150 -> Partially Paid (Partial Paid)
    const pay1Res = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/payments',
      {
        applicationNo: app0.applicationNo,
        amount: 150,
        paymentMethod: 'Cash',
        counterCode: 'COUNTER-2',
      },
      adminCookies,
      { 'Idempotency-Key': 'd1-pay1-001' }
    );
    assert.equal(pay1Res.status, 201, JSON.stringify(pay1Res.body));
    const txn1 = pay1Res.body.data.transactionId as string;

    let appFetch = await requestApi(
      baseUrl,
      'GET',
      `/api/erp/applications/${app0.applicationNo}`,
      undefined,
      adminCookies
    );
    assert.equal(appFetch.status, 200);
    assert.equal(appFetch.body.data.application.financialSummary.totalPaid, 150);
    assert.equal(appFetch.body.data.application.financialSummary.balanceDue, 250);
    assert.equal(appFetch.body.data.application.financialSummary.paymentStatus, 'Partially Paid');
    assert.equal(appFetch.body.data.application.financialSummary.paymentStatusDisplay, 'Partial Paid');

    // Partial payment 2: ₹250 -> Fully Paid
    const pay2Res = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/payments',
      {
        applicationNo: app0.applicationNo,
        amount: 250,
        paymentMethod: 'Cash',
        counterCode: 'COUNTER-2',
      },
      adminCookies,
      { 'Idempotency-Key': 'd1-pay2-001' }
    );
    assert.equal(pay2Res.status, 201);
    const txn2 = pay2Res.body.data.transactionId as string;

    appFetch = await requestApi(
      baseUrl,
      'GET',
      `/api/erp/applications/${app0.applicationNo}`,
      undefined,
      adminCookies
    );
    assert.equal(appFetch.body.data.application.financialSummary.totalPaid, 400);
    assert.equal(appFetch.body.data.application.financialSummary.balanceDue, 0);
    assert.equal(appFetch.body.data.application.financialSummary.paymentStatus, 'Fully Paid');

    // Seed a reward ledger REDEEM entry linked to invoice so VOID verifies reversal hook
    erpStore.rewardLedger.push({
      ledgerId: 'LED-SYN-001',
      customerId,
      walletType: 'SCRATCH',
      entryType: 'REDEEM',
      amount: 15,
      signedAmount: -15,
      balanceAfter: 0,
      sourceRef: app0.applicationNo,
      applicationNo: app0.applicationNo,
      status: 'POSTED',
      reason: 'Synthetic reward redeem',
      actorUserId: 'MC2627110001',
      idempotencyKey: 'SYN-REDEEM-001',
      createdAt: new Date().toISOString(),
    });

    // VOID txn2 (₹250) as Admin
    const voidRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/payments/corrections',
      {
        linkedTransactionId: txn2,
        correctionType: 'VOID',
        reason: 'Wrong cash receipt entered twice',
        clientTxnRef: 'D1-VOID-001',
      },
      adminCookies,
      { 'Idempotency-Key': 'd1-void-001' }
    );
    assert.equal(voidRes.status, 201, JSON.stringify(voidRes.body));
    const correction = voidRes.body.data.correction;
    assert.match(correction.correctionId, /^MCPC-\d{4}-\d{2}-\d{6}$/);
    assert.equal(correction.status, 'Approved');

    // Receipt must still exist in store (not deleted), flagged isVoided: true
    const storedVoided = erpStore.payments.find((p) => p.transactionId === txn2);
    assert.ok(storedVoided, 'Voided receipt must be preserved in ledger');
    assert.equal(storedVoided.isVoided, true);
    assert.equal(storedVoided.voidCorrectionId, correction.correctionId);
    assert.equal(storedVoided.ledgerStatus, 'VOIDED');

    // Balance restored to ₹250 Due and status back to Partially Paid
    assert.equal(voidRes.body.data.application.financialSummary.totalPaid, 150);
    assert.equal(voidRes.body.data.application.financialSummary.balanceDue, 250);
    assert.equal(voidRes.body.data.application.financialSummary.paymentStatus, 'Partially Paid');

    // Balanced contra GL voucher created
    const contraVoucher = financeStore.vouchers.find(
      (v) => v.idempotencyKey === `erp-correction:${correction.correctionId}`
    );
    assert.ok(contraVoucher, 'Contra GL voucher must be created on VOID');
    assert.equal(contraVoucher.status, 'Posted');
    assert.equal(contraVoucher.lines[0].debitAmount, 250);
    assert.equal(contraVoucher.lines[1].creditAmount, 250);

    // Reward reversal triggered
    assert.ok(
      erpStore.rewardLedger.some(
        (r) => r.applicationNo === app0.applicationNo && r.entryType === 'REVERSAL'
      ),
      'Expected reward reversal entry on VOID'
    );

    // Idempotency-Key replay returns 200 without creating duplicate correction
    const replayVoidRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/payments/corrections',
      {
        linkedTransactionId: txn2,
        correctionType: 'VOID',
        reason: 'Wrong cash receipt entered twice',
        clientTxnRef: 'D1-VOID-001',
      },
      adminCookies,
      { 'Idempotency-Key': 'd1-void-001' }
    );
    assert.equal(replayVoidRes.status, 200);
    assert.equal(replayVoidRes.body.data.correction.correctionId, correction.correctionId);

    // Duplicate clientTxnRef without same Idempotency-Key -> 409
    const dupClientRefRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/payments/corrections',
      {
        linkedTransactionId: txn1,
        correctionType: 'VOID',
        reason: 'Duplicate ref attempt',
        clientTxnRef: 'D1-VOID-001',
      },
      adminCookies,
      { 'Idempotency-Key': 'd1-void-dup-ref' }
    );
    assert.equal(dupClientRefRes.status, 409);

    // Re-collecting ₹250 after VOID succeeds and settles application to Fully Paid
    const recollectRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/payments',
      {
        applicationNo: app0.applicationNo,
        amount: 250,
        paymentMethod: 'Cash',
        counterCode: 'COUNTER-2',
      },
      adminCookies,
      { 'Idempotency-Key': 'd1-pay3-001' }
    );
    assert.equal(recollectRes.status, 201);

    appFetch = await requestApi(
      baseUrl,
      'GET',
      `/api/erp/applications/${app0.applicationNo}`,
      undefined,
      adminCookies
    );
    assert.equal(appFetch.body.data.application.financialSummary.balanceDue, 0);
    assert.equal(appFetch.body.data.application.financialSummary.paymentStatus, 'Fully Paid');

    // Unified Bills & Receipts helper marks voided receipt VOID and zeroes its paidAmount
    const unifiedRows = buildUnifiedBillAndReceiptRows({
      applications: [appFetch.body.data.application],
      payments: erpStore.payments.filter((p) => p.applicationNo === app0.applicationNo),
      filterKind: 'receipts',
    });
    const voidedRow = unifiedRows.find((r) => r.rowKey === `RCPT:${txn2}`);
    assert.ok(voidedRow);
    assert.equal(voidedRow.paidAmount, 0);
    assert.match(voidedRow.statusLabel, /VOID/);

    const billRows = buildUnifiedBillAndReceiptRows({
      applications: [appFetch.body.data.application],
      payments: erpStore.payments.filter((p) => p.applicationNo === app0.applicationNo),
      filterKind: 'bills',
    });
    assert.match(billRows[0].primaryNo, /\[VOID\]/);
  } finally {
    server.close();
  }
});

test('D1.3: REFUND & ADJUSTMENT bounds, over-refund/double-refund guards, and metadata-only PUT locks', async () => {
  const { server, securityStore, erpStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = (
      await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105')
    ).cookies;

    const svc = erpStore.services.find((s) => s.serviceId === 'MCS-2026-27-000002') ?? erpStore.services[0];
    svc.customerCharge = 300;
    svc.serviceCost = 100;
    svc.profitAmount = 200;
    svc.requiredDocuments = [];

    const customerId = await createSynthCustomer(baseUrl, adminCookies, '10002');
    const app = await createSynthApplication(baseUrl, adminCookies, customerId, svc.serviceId, 300);
    const pay = erpStore.payments.find((p) => p.applicationNo === app.applicationNo)!;

    // Metadata-only PUT tests
    const badAmountPut = await requestApi(
      baseUrl,
      'PUT',
      `/api/erp/payments/${pay.transactionId}`,
      { amount: 250, editReason: 'Attempt amount mutation' },
      adminCookies
    );
    assert.equal(badAmountPut.status, 422);

    const badStatusPut = await requestApi(
      baseUrl,
      'PUT',
      `/api/erp/payments/${pay.transactionId}`,
      { verificationStatus: 'Rejected', editReason: 'Attempt status mutation' },
      adminCookies
    );
    assert.equal(badStatusPut.status, 422);

    const badDiscountPut = await requestApi(
      baseUrl,
      'PUT',
      `/api/erp/payments/${pay.transactionId}`,
      { discountAmount: 20, editReason: 'Attempt discount mutation' },
      adminCookies
    );
    assert.equal(badDiscountPut.status, 422);

    const goodMetaPut = await requestApi(
      baseUrl,
      'PUT',
      `/api/erp/payments/${pay.transactionId}`,
      {
        paymentMethod: 'Bank Transfer',
        counterCode: 'CTR-04',
        recordedAt: '2026-12-10',
        notes: 'Verified IMPS receipt',
        editReason: 'Updated counter and payment mode metadata',
      },
      adminCookies
    );
    assert.equal(goodMetaPut.status, 200, JSON.stringify(goodMetaPut.body));
    assert.equal(goodMetaPut.body.data.payment.amount, 300);
    assert.equal(goodMetaPut.body.data.payment.paymentMethod, 'Bank Transfer');
    assert.equal(goodMetaPut.body.data.payment.counterCode, 'CTR-04');

    // Partial REFUND via linked corrections: ₹100 -> balanceDue reopens to ₹100
    const refund1 = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/payments/corrections',
      {
        linkedTransactionId: pay.transactionId,
        correctionType: 'REFUND',
        amount: 100,
        refundMethod: 'Cash',
        reason: 'Partial govt fee waiver refund',
      },
      adminCookies
    );
    assert.equal(refund1.status, 201, JSON.stringify(refund1.body));
    assert.equal(refund1.body.data.application.financialSummary.totalRefunded, 100);
    assert.equal(refund1.body.data.application.financialSummary.netCollected, 200);
    assert.equal(refund1.body.data.application.financialSummary.balanceDue, 100);

    // VOID must now be blocked because partial refund was already applied
    const voidAfterRefund = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/payments/corrections',
      {
        linkedTransactionId: pay.transactionId,
        correctionType: 'VOID',
        reason: 'Attempt VOID after partial refund',
      },
      adminCookies
    );
    assert.equal(voidAfterRefund.status, 422);

    // ADJUSTMENT DECREASE ₹50 (within remaining ₹200 reversible) -> netCollected ₹150, balanceDue ₹150
    const adjDown = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/payments/corrections',
      {
        linkedTransactionId: pay.transactionId,
        correctionType: 'ADJUSTMENT',
        adjustmentDirection: 'DECREASE',
        amount: 50,
        reason: 'Reconcile counter cash variance',
      },
      adminCookies
    );
    assert.equal(adjDown.status, 201, JSON.stringify(adjDown.body));
    assert.equal(adjDown.body.data.application.financialSummary.netCollected, 150);
    assert.equal(adjDown.body.data.application.financialSummary.balanceDue, 150);

    // ADJUSTMENT INCREASE ₹200 -> exceeds balanceDue (₹150) -> 422
    const adjUpTooHigh = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/payments/corrections',
      {
        linkedTransactionId: pay.transactionId,
        correctionType: 'ADJUSTMENT',
        adjustmentDirection: 'INCREASE',
        amount: 200,
        reason: 'Exceeds due balance',
      },
      adminCookies
    );
    assert.equal(adjUpTooHigh.status, 422);

    // Over-refund attempt via legacy /api/erp/refunds (remaining reversible is ₹150; requesting ₹160 -> 422)
    const overRefund = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/refunds',
      {
        applicationNo: app.applicationNo,
        originalTransactionId: pay.transactionId,
        refundType: 'Partial',
        refundAmount: 160,
        refundMethod: 'Cash',
        refundReason: 'Over-refund should fail',
      },
      adminCookies
    );
    assert.equal(overRefund.status, 422);

    // Valid legacy refund for exact remaining ₹150 -> netCollected 0, status Refunded
    const fullRemainingRefund = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/refunds',
      {
        applicationNo: app.applicationNo,
        originalTransactionId: pay.transactionId,
        refundType: 'Partial',
        refundAmount: 150,
        refundMethod: 'Cash',
        refundReason: 'Refund remaining ₹150',
      },
      adminCookies
    );
    assert.equal(fullRemainingRefund.status, 201, JSON.stringify(fullRemainingRefund.body));

    // Double refund attempt -> 422
    const doubleRefund = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/refunds',
      {
        applicationNo: app.applicationNo,
        originalTransactionId: pay.transactionId,
        refundType: 'Partial',
        refundAmount: 10,
        refundMethod: 'Cash',
        refundReason: 'Double refund blocked',
      },
      adminCookies
    );
    assert.equal(doubleRefund.status, 422);

    const appCheck = await requestApi(
      baseUrl,
      'GET',
      `/api/erp/applications/${app.applicationNo}`,
      undefined,
      adminCookies
    );
    assert.equal(appCheck.body.data.application.financialSummary.paymentStatus, 'Refunded');
    assert.equal(appCheck.body.data.application.financialSummary.paymentStatusDisplay, 'Refunded');
    assert.equal(appCheck.body.data.application.financialSummary.netCollected, 0);
  } finally {
    server.close();
  }
});

test('D1.4: RBAC Matrix & Manager -> Pending -> Admin Approve/Reject workflow', async () => {
  const { server, securityStore, erpStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = (
      await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105')
    ).cookies;
    const managerCookies = (
      await performFourLayerLogin(baseUrl, securityStore, 'MC2627110002', 'Manager@2026!')
    ).cookies;
    const staff = await createTestUser(baseUrl, adminCookies, { role: 'STAFF' });
    const staffCookies = (
      await performFourLayerLogin(baseUrl, securityStore, staff.userId, staff.password)
    ).cookies;
    const auditor = seedLegacyTestUser(securityStore, { role: 'AUDITOR' });
    const auditorCookies = (
      await performFourLayerLogin(baseUrl, securityStore, auditor.userId, auditor.password)
    ).cookies;

    const svc = erpStore.services.find((s) => s.serviceId === 'MCS-2026-27-000002') ?? erpStore.services[0];
    svc.customerCharge = 500;
    svc.requiredDocuments = [];
    await grantStaffServiceAccess(baseUrl, adminCookies, managerCookies, staff.userId, [svc.serviceId]);

    const customerId = await createSynthCustomer(baseUrl, adminCookies, '10003');
    const app = await createSynthApplication(baseUrl, adminCookies, customerId, svc.serviceId, 500);
    const pay = erpStore.payments.find((p) => p.applicationNo === app.applicationNo)!;

    // STAFF & AUDITOR forbidden from metadata edit & corrections
    for (const badCookies of [staffCookies, auditorCookies]) {
      const putAttempt = await requestApi(
        baseUrl,
        'PUT',
        `/api/erp/payments/${pay.transactionId}`,
        { notes: 'Forbidden', editReason: 'Forbidden' },
        badCookies
      );
      assert.equal(putAttempt.status, 403);

      const corrAttempt = await requestApi(
        baseUrl,
        'POST',
        '/api/erp/payments/corrections',
        { linkedTransactionId: pay.transactionId, correctionType: 'VOID', reason: 'Forbidden' },
        badCookies
      );
      assert.equal(corrAttempt.status, 403);
    }

    // MANAGER submits VOID -> Pending (receipt NOT yet voided)
    const mgrVoid1 = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/payments/corrections',
      {
        linkedTransactionId: pay.transactionId,
        correctionType: 'VOID',
        reason: 'Manager requesting void for duplicate receipt',
      },
      managerCookies
    );
    assert.equal(mgrVoid1.status, 201, JSON.stringify(mgrVoid1.body));
    const corr1Id = mgrVoid1.body.data.correction.correctionId as string;
    assert.equal(mgrVoid1.body.data.correction.status, 'Pending');
    assert.equal(Boolean(mgrVoid1.body.data.payment.isVoided), false);
    assert.equal(mgrVoid1.body.data.application.financialSummary.balanceDue, 0);

    // MANAGER cannot approve/reject own or any correction -> 403
    const mgrReview = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/payments/corrections/${corr1Id}/review`,
      { decision: 'Approved' },
      managerCookies
    );
    assert.equal(mgrReview.status, 403);

    // STAFF/AUDITOR cannot review -> 403
    const staffReview = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/payments/corrections/${corr1Id}/review`,
      { decision: 'Approved' },
      staffCookies
    );
    assert.equal(staffReview.status, 403);

    // ADMIN rejects first correction -> receipt remains unvoided, balance stays 0
    const adminReject = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/payments/corrections/${corr1Id}/review`,
      { decision: 'Rejected', reason: 'Verified valid receipt' },
      adminCookies
    );
    assert.equal(adminReject.status, 200);
    assert.equal(adminReject.body.data.correction.status, 'Rejected');
    assert.equal(Boolean(adminReject.body.data.payment.isVoided), false);

    // Repeat review -> 409
    const repeatReject = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/payments/corrections/${corr1Id}/review`,
      { decision: 'Approved' },
      adminCookies
    );
    assert.equal(repeatReject.status, 409);

    // MANAGER submits another VOID -> ADMIN approves -> receipt voided & PUT metadata blocked on voided receipt (422)
    const mgrVoid2 = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/payments/corrections',
      {
        linkedTransactionId: pay.transactionId,
        correctionType: 'VOID',
        reason: 'Confirmed cashier mistake',
      },
      managerCookies
    );
    assert.equal(mgrVoid2.status, 201);
    const corr2Id = mgrVoid2.body.data.correction.correctionId as string;

    const adminApprove = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/payments/corrections/${corr2Id}/review`,
      { decision: 'Approved' },
      adminCookies
    );
    assert.equal(adminApprove.status, 200, JSON.stringify(adminApprove.body));
    assert.equal(adminApprove.body.data.correction.status, 'Approved');
    assert.equal(adminApprove.body.data.payment.isVoided, true);
    assert.equal(adminApprove.body.data.application.financialSummary.balanceDue, 500);

    // Voided receipt cannot have metadata edited -> 422
    const editVoided = await requestApi(
      baseUrl,
      'PUT',
      `/api/erp/payments/${pay.transactionId}`,
      { notes: 'Try editing voided receipt', editReason: 'Should fail' },
      adminCookies
    );
    assert.equal(editVoided.status, 422);
  } finally {
    server.close();
  }
});

test('D1.5: Multi-application customer isolation, Cancelled/Rejected 0 due, Dashboard >8 apps totalOutstanding, & dry-run audit', async () => {
  const { server, securityStore, erpStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = (
      await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105')
    ).cookies;

    const svc = erpStore.services.find((s) => s.serviceId === 'MCS-2026-27-000002') ?? erpStore.services[0];
    svc.customerCharge = 250;
    svc.serviceCost = 50;
    svc.profitAmount = 200;
    svc.requiredDocuments = [];

    // Customer with 2 apps: App1 paid (plus simulated legacy overpayment), App2 unpaid -> App1 must NOT mask App2's ₹250 due
    const custMulti = await createSynthCustomer(baseUrl, adminCookies, '10004');
    const appPaid = await createSynthApplication(baseUrl, adminCookies, custMulti, svc.serviceId, 250);
    const appUnpaid = await createSynthApplication(baseUrl, adminCookies, custMulti, svc.serviceId, 0);

    // Simulate a legacy extra payment on appPaid (e.g. +₹100) directly in store to verify cross-app isolation
    erpStore.payments.push({
      id: erpStore.nextNumericId('payment'),
      transactionId: 'TXN-LEGACY-EXTRA-01',
      receiptNo: 'MCR-LEGACY-EXTRA-01',
      applicationNo: appPaid.applicationNo,
      customerId: custMulti,
      customerName: 'Synthetic Customer 10004',
      serviceId: svc.serviceId,
      serviceName: svc.name,
      amount: 100,
      paymentMethod: 'Cash',
      verificationStatus: 'Confirmed',
      counterCode: 'COUNTER-2',
      notes: 'Legacy duplicate entry on App 1',
      recordedBy: 'MC2627110001',
      recordedAt: new Date().toISOString(),
    });

    const custProfileRes = await requestApi(
      baseUrl,
      'GET',
      `/api/erp/customers/${custMulti}`,
      undefined,
      adminCookies
    );
    assert.equal(custProfileRes.status, 200);
    assert.equal(custProfileRes.body.data.summary.totalBilled, 500);
    assert.equal(custProfileRes.body.data.summary.balanceDue, 250);
    assert.equal(custProfileRes.body.data.summary.applicationsWithDue, 1);

    // Cancelled application: 0 balanceDue, excluded from customer totalBilled, and blocks new payments (422)
    const appCancelled = await createSynthApplication(baseUrl, adminCookies, custMulti, svc.serviceId, 0);
    const storedCancelled = erpStore.applications.find((a) => a.applicationNo === appCancelled.applicationNo)!;
    storedCancelled.status = 'Cancelled';

    const payCancelledRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/payments',
      {
        applicationNo: appCancelled.applicationNo,
        amount: 100,
        paymentMethod: 'Cash',
      },
      adminCookies
    );
    assert.equal(payCancelledRes.status, 422);

    const custProfileAfterCancel = await requestApi(
      baseUrl,
      'GET',
      `/api/erp/customers/${custMulti}`,
      undefined,
      adminCookies
    );
    assert.equal(custProfileAfterCancel.body.data.summary.totalBilled, 500);
    assert.equal(custProfileAfterCancel.body.data.summary.balanceDue, 250);

    // Create 10 more unpaid apps (> 8 threshold) to verify dashboard kpis.totalOutstanding sums ALL applications
    for (let i = 0; i < 10; i++) {
      await createSynthApplication(baseUrl, adminCookies, custMulti, svc.serviceId, 0);
    }

    const expectedTotalOutstanding = erpStore.applications
      .filter((a) => !a.archivedAt)
      .reduce((sum, appItem) => {
        const st = computeApplicationPaymentState({
          application: appItem,
          payments: erpStore.payments.filter((p) => p.applicationNo === appItem.applicationNo),
          refunds: erpStore.refunds.filter((r) => r.applicationNo === appItem.applicationNo),
          corrections: erpStore.paymentCorrections.filter((c) => c.applicationNo === appItem.applicationNo),
        });
        return sum + st.balanceDue;
      }, 0);

    assert.ok(expectedTotalOutstanding >= 11 * 250, 'Expected >= 11 unpaid apps in totalOutstanding');

    const dashRes = await requestApi(
      baseUrl,
      'GET',
      '/api/erp/dashboard-summary',
      undefined,
      adminCookies
    );
    assert.equal(dashRes.status, 200);
    assert.equal(dashRes.body.data.kpis.totalOutstanding, expectedTotalOutstanding);

    // Verify per-customer pure helper matches server summary
    const pureSummary = computeCustomerBalanceSummary({
      applications: erpStore.applications.filter((a) => a.customerId === custMulti && !a.archivedAt),
      payments: erpStore.payments.filter((p) => p.customerId === custMulti),
      refunds: erpStore.refunds.filter((r) => r.customerId === custMulti),
      corrections: erpStore.paymentCorrections.filter((c) => c.customerId === custMulti),
    });
    assert.equal(pureSummary.balanceDue, 11 * 250);

    // Dry-run audit helper detects diffs cleanly without mutating any data
    const auditResult = auditLegacyPaymentLedgers({
      applications: erpStore.applications,
      customers: erpStore.customers,
      payments: erpStore.payments,
      refunds: erpStore.refunds,
      corrections: erpStore.paymentCorrections,
    });
    assert.ok(auditResult.scannedApplications > 0);
    assert.ok(
      auditResult.diffs.some((d) => d.scope === 'CUSTOMER' && d.id === custMulti),
      'Audit helper must flag cross-application masking difference'
    );
    assert.ok(
      auditResult.diffs.some((d) => d.scope === 'APPLICATION' && d.id === appCancelled.applicationNo),
      'Audit helper must flag cancelled application due exclusion'
    );
  } finally {
    server.close();
  }
});
