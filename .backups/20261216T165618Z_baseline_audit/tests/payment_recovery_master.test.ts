import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import {
  addKolkataDays,
  buildCustomerRecoverySummary,
  buildDueRecoverySummary,
  computeApplicationPaymentState,
  diffKolkataDays,
  getKolkataDateStr,
  resolveEffectiveFollowUpStatus,
} from '../shared/paymentRecovery.js';
import { ErpStore } from '../server/erpStore.js';
import { registerPaymentRecoveryRoutes } from '../server/paymentRecoveryRoutes.js';
import { Phase03Store } from '../server/phase03Store.js';
import { SecurityStore } from '../server/securityStore.js';
import type { ServerUser } from '../server/types.js';

function createTestHarness() {
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erp = new ErpStore(securityStore, phase03Store);

  const adminUser = securityStore.findUserByUserId('MC2627110001')!;
  const managerUser = securityStore.findUserByUserId('MC2627110002')!;
  const staffUser: ServerUser = {
    ...managerUser,
    id: 999,
    userId: 'MC2627110099',
    fullName: 'Test Staff Member',
    role: 'STAFF',
  };
  securityStore.users.push(staffUser);

  // Seed controlled test customer & applications (MCC-2026-27-000002 / MCA-2026-27-000002)
  const now = '2026-12-15T10:00:00.000Z';
  erp.customers.push({
    id: 1,
    customerId: 'MCC-2026-27-000002',
    customerCode: 'MCC-2026-27-000002',
    fullName: 'SAJEDUL MIA',
    mobile: '9876543210',
    email: 'sajedul@example.com',
    address: 'Test Village',
    village: 'Test Village',
    postOffice: 'Test PO',
    policeStation: 'Test PS',
    district: 'Murshidabad',
    state: 'West Bengal',
    pinCode: '742101',
    aadhaarLast4: '1234',
    customerType: 'Individual',
    crmTag: 'Regular',
    status: 'Active',
    notesAndFollowUps: [],
    contactHistory: [],
    consents: [],
    createdBy: adminUser.userId,
    createdAt: now,
    updatedAt: now,
  } as never);

  const makeApp = (appNo: string, customerId: string, payable: number, assignedStaffId: string) => ({
    id: erp.nextNumericId('app'),
    applicationNo: appNo,
    financialYear: '2026-27',
    customerId,
    customerSnapshot: {
      customerId,
      fullName: 'SAJEDUL MIA',
      fatherOrHusbandName: '',
      dob: '1995-01-01',
      gender: 'Male',
      mobile: '9876543210',
      whatsapp: '9876543210',
      village: 'Test Village',
      presentAddress: 'Test Village',
    },
    serviceId: 'SRV-1',
    serviceSnapshot: {
      serviceId: 'SRV-1',
      serviceCode: 'SRV-1',
      name: 'Test Service',
      categoryName: 'Test Category',
      appliedFormVersion: 1,
      formFieldsSnapshot: [],
      requiredDocsSnapshot: [],
      customerChargeSnapshot: payable,
      serviceCostSnapshot: 200,
      profitSnapshot: payable - 200,
      termsSnapshot: '',
    },
    formData: {},
    subtotalAmount: payable,
    grossBillAmount: payable,
    discountAmount: 0,
    status: 'Processing',
    assignedStaffId,
    assignedCounterCode: 'C1',
    submissionDate: '2026-12-15',
    expectedCompletionDate: '2026-12-20',
    actualCompletionDate: null,
    slaPausedMinutes: 0,
    references: [],
    assignmentHistory: [],
    statusHistory: [],
    archivedAt: null,
    archivedBy: null,
    createdBy: adminUser.userId,
    createdAt: now,
    updatedAt: now,
  });

  erp.applications.push(
    makeApp('MCA-2026-27-000002', 'MCC-2026-27-000002', 1000, adminUser.userId) as never,
    makeApp('MCA-2026-27-000003', 'MCC-2026-27-000002', 500, staffUser.userId) as never
  );

  // Seed initial ₹1,000 payment on MCA-2026-27-000002 (simulating Fully Paid entered wrongly)
  erp.payments.push({
    id: erp.nextNumericId('payment'),
    transactionId: 'TXN-INIT-001',
    receiptNo: 'MCR-2026-27-000001',
    applicationNo: 'MCA-2026-27-000002',
    customerId: 'MCC-2026-27-000002',
    customerName: 'SAJEDUL MIA',
    serviceId: 'SRV-1',
    serviceName: 'Test Service',
    counterCode: 'C1',
    collectedBy: adminUser.userId,
    paymentType: 'Full',
    paymentMethod: 'Cash',
    amount: 1000,
    verificationStatus: 'Confirmed',
    verifiedBy: adminUser.userId,
    verifiedAt: now,
    recordedAt: now,
    notes: 'Initial cash entry',
  });

  const app = express();
  app.use(express.json());
  const requireAuth = (req: express.Request & { authUser?: ServerUser }, res: express.Response, next: () => void) => {
    const roleHeader = String(req.headers['x-test-role'] || 'ADMIN').toUpperCase();
    if (roleHeader === 'STAFF') req.authUser = staffUser;
    else if (roleHeader === 'MANAGER') req.authUser = managerUser;
    else req.authUser = adminUser;
    next();
  };

  registerPaymentRecoveryRoutes(app, securityStore, erp, requireAuth);

  const server = http.createServer(app);
  const request = async (
    method: string,
    path: string,
    opts?: { body?: unknown; role?: 'ADMIN' | 'MANAGER' | 'STAFF'; headers?: Record<string, string> }
  ) => {
    if (!server.listening) {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    }
    const addr = server.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'x-test-role': opts?.role || 'ADMIN',
        ...(opts?.headers || {}),
      },
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
  };

  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return { erp, securityStore, adminUser, managerUser, staffUser, request, close };
}

test('Asia/Kolkata calendar math: 2026-12-15 + 7 days = 2026-12-22', () => {
  assert.equal(addKolkataDays('2026-12-15', 7), '2026-12-22');
  assert.equal(diffKolkataDays('2026-12-15', '2026-12-22'), 7);
  assert.equal(diffKolkataDays('2026-12-22', '2026-12-15'), -7);
  assert.match(getKolkataDateStr(), /^\d{4}-\d{2}-\d{2}$/);
});

test('TESTS 1-4 & 14: Payment status corrections, linked reversals, partial payments, and overpayment/negative rejection', async () => {
  const h = createTestHarness();
  try {
    // Unauthorized STAFF / MANAGER rejected (TEST 16)
    const staffDenied = await h.request('POST', '/api/erp/recovery/applications/MCA-2026-27-000002/correct', {
      role: 'STAFF',
      body: { newPaymentStatus: 'Due', correctedPaidAmount: 0, reason: 'Unauthorized test', confirmed: true },
    });
    assert.equal(staffDenied.status, 403);

    const mgrDenied = await h.request('POST', '/api/erp/recovery/applications/MCA-2026-27-000002/correct', {
      role: 'MANAGER',
      body: { newPaymentStatus: 'Due', correctedPaidAmount: 0, reason: 'Unauthorized manager test', confirmed: true },
    });
    assert.equal(mgrDenied.status, 403);

    // Negative / Overpayment rejected (TEST 14)
    const negRes = await h.request('POST', '/api/erp/recovery/applications/MCA-2026-27-000002/correct', {
      body: { newPaymentStatus: 'Due', correctedPaidAmount: -10, reason: 'Negative test', confirmed: true },
    });
    assert.equal(negRes.status, 422);

    const overRes = await h.request('POST', '/api/erp/recovery/applications/MCA-2026-27-000002/correct', {
      body: { newPaymentStatus: 'Fully Paid', correctedPaidAmount: 1500, reason: 'Overpay test', confirmed: true },
    });
    assert.equal(overRes.status, 422);

    // TEST 1: Fully Paid ₹1,000 → Due ₹0 paid (with 7-day promise date)
    const cor1 = await h.request('POST', '/api/erp/recovery/applications/MCA-2026-27-000002/correct', {
      body: {
        newPaymentStatus: 'Due',
        correctedPaidAmount: 0,
        expectedPaidAmount: 1000,
        reason: 'Cash marked paid mistakenly before receiving money',
        confirmed: true,
        idempotencyKey: 'idem-cor-1',
        quickDays: 7,
        startDate: '2026-12-15',
      },
    });
    assert.equal(cor1.status, 200);
    assert.equal(cor1.json.data.financialState.cumulativePaid, 0);
    assert.equal(cor1.json.data.financialState.remainingDue, 1000);
    assert.equal(cor1.json.data.financialState.paymentStatus, 'Due');
    // Original payment preserved as Reversed + linked reversal entry exists
    const origTxn = h.erp.payments.find((p) => p.transactionId === 'TXN-INIT-001');
    assert.equal(origTxn?.isReversed, true);
    assert.equal(h.erp.payments.some((p) => p.entryKind === 'REVERSAL'), true);

    // Duplicate correction rejected (idempotency)
    const dupCor = await h.request('POST', '/api/erp/recovery/applications/MCA-2026-27-000002/correct', {
      body: {
        newPaymentStatus: 'Due',
        correctedPaidAmount: 0,
        reason: 'Duplicate attempt',
        confirmed: true,
        idempotencyKey: 'idem-cor-1',
      },
    });
    assert.equal(dupCor.status, 409);

    // TEST 21: Cannot mark follow-up Payment Received when no valid payment exists
    const fu = h.erp.recoveryFollowUps.find((f) => f.applicationNo === 'MCA-2026-27-000002')!;
    const badFu = await h.request('POST', `/api/erp/recovery/follow-ups/${fu.followUpId}/entries`, {
      body: { status: 'Payment Received', contactMethod: 'Phone Call', notes: 'Claimed paid without receipt' },
    });
    assert.equal(badFu.status, 422);

    // TEST 3: Due ₹1,000 → Partial Paid ₹300
    const pay1 = await h.request('POST', '/api/erp/recovery/applications/MCA-2026-27-000002/payments', {
      body: { amount: 300, paymentMethod: 'UPI', upiReference: 'UPI1234', idempotencyKey: 'idem-pay-300' },
    });
    assert.equal(pay1.status, 201);
    assert.equal(pay1.json.data.financialState.cumulativePaid, 300);
    assert.equal(pay1.json.data.financialState.remainingDue, 700);
    assert.equal(pay1.json.data.financialState.paymentStatus, 'Partial Paid');

    // TEST 12: Duplicate payment submission rejected
    const dupPay = await h.request('POST', '/api/erp/recovery/applications/MCA-2026-27-000002/payments', {
      body: { amount: 300, paymentMethod: 'UPI', idempotencyKey: 'idem-pay-300' },
    });
    assert.equal(dupPay.status, 409);

    // TEST 13: Concurrent update optimistic lock conflict
    const conflict = await h.request('POST', '/api/erp/recovery/applications/MCA-2026-27-000002/correct', {
      body: {
        newPaymentStatus: 'Partial Paid',
        correctedPaidAmount: 400,
        expectedPaidAmount: 0, // stale!
        reason: 'Stale concurrency test',
        confirmed: true,
      },
    });
    assert.equal(conflict.status, 409);

    // TEST 4: Partial Paid ₹300 → pay remaining ₹700 → Fully Paid
    const pay2 = await h.request('POST', '/api/erp/recovery/applications/MCA-2026-27-000002/payments', {
      body: { amount: 700, paymentMethod: 'Cash', idempotencyKey: 'idem-pay-700' },
    });
    assert.equal(pay2.status, 201);
    assert.equal(pay2.json.data.financialState.cumulativePaid, 1000);
    assert.equal(pay2.json.data.financialState.remainingDue, 0);
    assert.equal(pay2.json.data.financialState.paymentStatus, 'Fully Paid');
    assert.equal(fu.status, 'Payment Received');

    // TEST 2: Fully Paid ₹1,000 → Partial Paid ₹400 (remaining due ₹600)
    const cor2 = await h.request('POST', '/api/erp/recovery/applications/MCA-2026-27-000002/correct', {
      body: {
        newPaymentStatus: 'Partial Paid',
        correctedPaidAmount: 400,
        expectedPaidAmount: 1000,
        reason: 'Adjusting confirmed received amount to 400',
        confirmed: true,
      },
    });
    assert.equal(cor2.status, 200);
    assert.equal(cor2.json.data.financialState.cumulativePaid, 400);
    assert.equal(cor2.json.data.financialState.remainingDue, 600);
    assert.equal(cor2.json.data.financialState.paymentStatus, 'Partial Paid');
  } finally {
    await h.close();
  }
});

test('TESTS 5-11, 15, 17-20: Promises, rescheduling, reminders, multi-app totals, disputed status, and snapshot persistence', async () => {
  const h = createTestHarness();
  try {
    // Promise +7 days on MCA-2026-27-000003 (₹500 due)
    const p1 = await h.request('POST', '/api/erp/recovery/applications/MCA-2026-27-000003/promise', {
      body: { startDate: '2026-12-15', quickDays: 7, nextFollowUpDate: '2026-12-20', notes: 'Will pay after 7 days' },
    });
    assert.equal(p1.status, 200);
    assert.equal(p1.json.data.promise.promisedPaymentDate, '2026-12-22');

    // Reschedule +7 days (TEST 8) — preserves previous promised date
    const p2 = await h.request('POST', '/api/erp/recovery/applications/MCA-2026-27-000003/promise', {
      body: { startDate: '2026-12-22', quickDays: 7, extensionReason: 'Salary delayed' },
    });
    assert.equal(p2.status, 200);
    assert.equal(p2.json.data.promise.previousPromisedDate, '2026-12-22');
    assert.equal(p2.json.data.promise.promisedPaymentDate, '2026-12-29');

    // Reschedule to earlier date (TEST 19)
    const p3 = await h.request('POST', '/api/erp/recovery/applications/MCA-2026-27-000003/promise', {
      body: { promisedPaymentDate: '2026-12-16', extensionReason: 'Customer promised earlier' },
    });
    assert.equal(p3.status, 200);
    assert.equal(p3.json.data.promise.previousPromisedDate, '2026-12-29');

    // Disputed status preserves balance (TEST 20)
    const fuId = p3.json.data.followUp.followUpId;
    const disp = await h.request('POST', `/api/erp/recovery/follow-ups/${fuId}/entries`, {
      body: { status: 'Disputed', contactMethod: 'Phone Call', notes: 'Customer disputed service charge' },
    });
    assert.equal(disp.status, 200);
    assert.equal(disp.json.data.remainingDue, 500);
    assert.equal(disp.json.data.history.length >= 4, true);

    // Dashboard summary, Customer Profile, and Report totals match (TEST 9 & 18)
    const sumRes = await h.request('GET', '/api/erp/recovery/summary');
    const repRes = await h.request('GET', '/api/erp/recovery/report?bucket=all');
    const custRes = await h.request('GET', '/api/erp/recovery/customers/MCC-2026-27-000002');
    assert.equal(sumRes.json.data.totalOutstandingAmount, 500);
    assert.equal(repRes.json.data.totals.remainingDue, 500);
    assert.equal(custRes.json.data.summary.totalBalanceDue, 500);
    assert.equal(custRes.json.data.summary.totalApplications, 2);
    assert.equal(custRes.json.data.summary.totalBilling, 1500);
    assert.equal(custRes.json.data.summary.cumulativePaid, 1000);

    // Reminder engine idempotency (TEST 15)
    const rem1 = await h.request('POST', '/api/erp/recovery/reminders/run');
    assert.equal(rem1.status, 200);
    const rem2 = await h.request('POST', '/api/erp/recovery/reminders/run');
    assert.equal(rem2.json.data.createdCount, 0);
    assert.equal(rem2.json.data.skippedDuplicates >= rem1.json.data.createdCount, true);

    // Snapshot persistence roundtrip (TEST 17)
    const snap = h.erp.exportSnapshot();
    const fresh = new ErpStore(new SecurityStore(), new Phase03Store());
    fresh.hydrateSnapshot(snap);
    assert.equal(fresh.customerPromises.length, h.erp.customerPromises.length);
    assert.equal(fresh.recoveryFollowUps.length, h.erp.recoveryFollowUps.length);
    assert.equal(fresh.reminderEvents.length, h.erp.reminderEvents.length);
    assert.equal(fresh.paymentAuditLogs.length, h.erp.paymentAuditLogs.length);

    // Due Today / Overdue effective status check (TEST 6 & 7)
    assert.equal(
      resolveEffectiveFollowUpStatus(
        { status: 'Customer Promised Payment', currentPromisedDate: '2026-12-15', nextFollowUpDate: null },
        500,
        '2026-12-15'
      ),
      'Due Today'
    );
    assert.equal(
      resolveEffectiveFollowUpStatus(
        { status: 'Customer Promised Payment', currentPromisedDate: '2026-12-10', nextFollowUpDate: null },
        500,
        '2026-12-15'
      ),
      'Overdue'
    );

    // Cron endpoint fails closed without valid CRON_SECRET
    const cronUnauth = await h.request('GET', '/api/cron/payment-reminders');
    assert.ok(cronUnauth.status === 503 || cronUnauth.status === 401);

    // Pure calculation ignores duplicate/voided/reversed txns
    const pure = computeApplicationPaymentState(1000, [
      { transactionId: 'T1', amount: 400, verificationStatus: 'Confirmed' },
      { transactionId: 'T1', amount: 400, verificationStatus: 'Confirmed' }, // dup ID
      { transactionId: 'T2', amount: 600, verificationStatus: 'Voided', isVoided: true },
      { transactionId: 'T3', amount: 500, verificationStatus: 'Reversed', isReversed: true },
    ]);
    assert.equal(pure.cumulativePaid, 400);
    assert.equal(pure.remainingDue, 600);
    assert.equal(pure.paymentStatus, 'Partial Paid');
    const summaryCheck = buildDueRecoverySummary(repRes.json.data.rows, '2026-12-15');
    assert.equal(summaryCheck.totalOutstandingAmount, 500);
    const custSummary = buildCustomerRecoverySummary('MCC-2026-27-000002', 'SAJEDUL MIA', '9876543210', repRes.json.data.rows);
    assert.equal(custSummary.totalBalanceDue, 500);
  } finally {
    await h.close();
  }
});
