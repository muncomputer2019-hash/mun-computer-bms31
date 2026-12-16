import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store } from '../server/phase03Store';
import { CscStore } from '../server/cscStore';
import { ErpStore } from '../server/erpStore';
import { FinanceStore } from '../server/finance/financeStore';
import { ReportStore } from '../server/reports/reportStore';
import {
  COUNTER_1_KIOSK,
  COUNTER_2_SHOP,
  normalizeCounterCode,
  runCounterConsolidationMigration,
} from '../server/finance/counterMigration';
import { computeCanonicalCatalogCounts, formatCatalogCountSummary } from '../shared/catalogStats';
import { formatAmountInWordsINR } from '../frontend/services/formatters';
import { createTestUser, performFourLayerLogin } from './testAuthHelper';

interface HttpResult {
  status: number;
  body: any;
}

async function apiReq(
  baseUrl: string,
  method: string,
  reqPath: string,
  body?: unknown,
  cookies: Record<string, string> = {}
): Promise<HttpResult> {
  const cookieHeader = Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');

  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      ...(cookies.mun_csrf ? { 'X-CSRF-Token': cookies.mun_csrf } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
}

function createHarness() {
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const cscStore = new CscStore();
  const financeStore = new FinanceStore(securityStore, phase03Store, erpStore);
  const reportStore = new ReportStore();

  const app = createApp(securityStore, {
    enableRateLimit: false,
    phase03Store,
    erpStore,
    cscStore,
    financeStore,
    reportStore,
  });
  const server = http.createServer(app);
  return { server, securityStore, phase03Store, erpStore, cscStore, financeStore };
}

test('Step 1 Counter Consolidation: idempotent mapping, GL 1002/1003 transfer to 1001, and zero deletion', () => {
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const financeStore = new FinanceStore(securityStore, phase03Store, erpStore);

  assert.equal(normalizeCounterCode('CTR-01'), COUNTER_2_SHOP);
  assert.equal(normalizeCounterCode('CTR-02'), COUNTER_2_SHOP);
  assert.equal(normalizeCounterCode('PETTY-01'), COUNTER_2_SHOP);
  assert.equal(normalizeCounterCode('PNB-CSP-01'), COUNTER_1_KIOSK);

  // Seed legacy GL 1002 & GL 1003 accounts with non-zero debit balance and historical records
  financeStore.chartOfAccounts.push(
    {
      accountCode: '1002',
      accountName: 'Cash Drawer Counter 2 (Legacy)',
      accountType: 'Asset',
      subType: 'Cash & Bank',
      parentCode: '1000',
      normalBalance: 'Debit',
      isGroup: false,
      isSystemLocked: false,
      entityScope: 'ENT-MAIN',
      gstApplicable: false,
      openingBalance: 1200,
      openingSide: 'Debit',
      status: 'active',
    },
    {
      accountCode: '1003',
      accountName: 'Petty Cash Box (Legacy)',
      accountType: 'Asset',
      subType: 'Cash & Bank',
      parentCode: '1000',
      normalBalance: 'Debit',
      isGroup: false,
      isSystemLocked: false,
      entityScope: 'ENT-MAIN',
      gstApplicable: false,
      openingBalance: 300,
      openingSide: 'Debit',
      status: 'active',
    }
  );

  erpStore.expenses.push({
    id: erpStore.nextNumericId('expense'),
    voucherNo: 'EXP-LEG-01',
    category: 'Stationery',
    description: 'Legacy CTR-01 bill',
    counterCode: 'CTR-01',
    amount: 100,
    expenseDate: '2026-12-10',
    recordedBy: 'MC2627110001',
    status: 'Approved',
    createdAt: '2026-12-10T10:00:00.000Z',
  });

  financeStore.pnbCspLedger.unshift({
    id: 901,
    cspTxnId: 'CSP-LEG-01',
    cspCounterCode: 'PNB-CSP-01',
    txnDate: '2026-12-10',
    txnType: 'Money Transfer (DMT)',
    amount: 2500,
    commissionIncome: 25,
    customerName: 'Legacy DMT Citizen',
    referenceNo: 'DMT-001',
    status: 'Confirmed',
    recordedBy: 'MC2627110001',
    createdAt: '2026-12-10T11:00:00.000Z',
  } as any);

  const firstRun = runCounterConsolidationMigration({
    financeStore,
    erpStore,
    phase03Store,
    actorUserId: 'MC2627110001',
  });

  assert.equal(firstRun.transferredGl1002, 1200);
  assert.equal(firstRun.transferredGl1003, 300);
  assert.ok(firstRun.transferVoucherNo);

  const gl1002 = financeStore.chartOfAccounts.find((a) => a.accountCode === '1002')!;
  const gl1003 = financeStore.chartOfAccounts.find((a) => a.accountCode === '1003')!;
  assert.equal(gl1002.status, 'archived');
  assert.equal(gl1003.status, 'archived');
  assert.equal(financeStore.getAccountBalance('1002', 'ENT-MAIN'), 0);
  assert.equal(financeStore.getAccountBalance('1003', 'ENT-MAIN'), 0);

  // Remapped records preserved (never deleted)
  assert.equal(erpStore.expenses.find((e) => e.voucherNo === 'EXP-LEG-01')?.counterCode, 'COUNTER-2');
  assert.equal(financeStore.pnbCspLedger.find((c) => c.cspTxnId === 'CSP-LEG-01')?.cspCounterCode, 'COUNTER-1');

  // Re-running migration is idempotent (no duplicate JV created)
  const voucherCountAfterFirst = financeStore.vouchers.length;
  const secondRun = runCounterConsolidationMigration({
    financeStore,
    erpStore,
    phase03Store,
    actorUserId: 'MC2627110001',
  });
  assert.equal(secondRun.transferVoucherNo, firstRun.transferVoucherNo);
  assert.equal(secondRun.transferredGl1002, 0);
  assert.equal(secondRun.transferredGl1003, 0);
  assert.equal(financeStore.vouchers.length, voucherCountAfterFirst);
});

test('Steps 2, 3, 4 End-to-End: Income GL + Rollback, Expense Governance + Pagination, Cashbook 4-Section Counting + DMT + Words, and Booking Fee + Canonical Catalog Count Parity', async () => {
  const { server, securityStore, erpStore, financeStore, phase03Store } = createHarness();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminSession = await performFourLayerLogin(
      baseUrl,
      securityStore,
      'MC2627110001',
      '8101352105'
    );
    const managerSession = await performFourLayerLogin(
      baseUrl,
      securityStore,
      'MC2627110002',
      'Manager@2026!'
    );
    const createdStaff = await createTestUser(baseUrl, adminSession.cookies, { role: 'STAFF' });
    const staffUser = securityStore.findUserByUserId(createdStaff.userId)!;
    assert.ok(staffUser);
    staffUser.customPermissions = {
      ...staffUser.customPermissions,
      'expenses.VIEW': true,
      'expenses.ADD': true,
      'expenses.EDIT': true,
      'receipts.VIEW': true,
      'receipts.ADD': true,
      'receipts.PRINT': true,
      'daily_cash.VIEW': true,
      'daily_cash.ADD': true,
      'daily_cash.PRINT': true,
    };
    const staffSession = await performFourLayerLogin(
      baseUrl,
      securityStore,
      createdStaff.userId,
      createdStaff.password
    );

    const adminCookies = adminSession.cookies;
    const managerCookies = managerSession.cookies;
    const staffCookies = staffSession.cookies;
    const todayIst = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());

    // =========================================================================
    // STEP 2A: Income GL Posting (Cash -> 1001/4001, UPI -> 1010/4001), Backfill & Period Lock Rollback
    // =========================================================================
    const preIncomeCashRes = await apiReq(
      baseUrl,
      'POST',
      '/api/erp/income',
      {
        category: 'Service Fee',
        description: 'Direct Cash Print Income',
        counterCode: 'COUNTER-2',
        paymentMethod: 'Cash',
        amount: 250,
        serviceCost: 50,
        incomeDate: todayIst,
      },
      adminCookies
    );
    assert.equal(preIncomeCashRes.status, 201);
    assert.equal(preIncomeCashRes.body.data.profitAmount, 200);
    assert.ok(preIncomeCashRes.body.data.glVoucherNo);

    const cashGl = financeStore.vouchers.find(
      (v) => v.voucherNo === preIncomeCashRes.body.data.glVoucherNo
    )!;
    assert.ok(cashGl);
    assert.equal(cashGl.lines[0].accountCode, '1001');
    assert.equal(cashGl.lines[0].debitAmount, 250);
    assert.equal(cashGl.lines[1].accountCode, '4001');
    assert.equal(cashGl.lines[1].creditAmount, 250);

    const preIncomeUpiRes = await apiReq(
      baseUrl,
      'POST',
      '/api/erp/income',
      {
        category: 'Form Filing',
        description: 'Direct UPI Income',
        counterCode: 'COUNTER-2',
        paymentMethod: 'UPI',
        amount: 400,
        incomeDate: todayIst,
      },
      adminCookies
    );
    assert.equal(preIncomeUpiRes.status, 201);
    const upiGl = financeStore.vouchers.find(
      (v) => v.voucherNo === preIncomeUpiRes.body.data.glVoucherNo
    )!;
    assert.equal(upiGl.lines[0].accountCode, '1010');
    assert.equal(upiGl.lines[1].accountCode, '4001');

    // Idempotent backfill for legacy income voucher without GL link
    erpStore.incomeVouchers.push({
      id: erpStore.nextNumericId('income'),
      incomeNo: 'INC-LEGACY-BACKFILL-1',
      category: 'Legacy Fee',
      description: 'Legacy unposted cash voucher',
      counterCode: 'COUNTER-2',
      paymentMethod: 'Cash',
      amount: 120,
      incomeDate: todayIst,
      recordedBy: 'MC2627110001',
      status: 'Approved',
      createdAt: `${todayIst}T09:00:00.000Z`,
    });
    const backfillCount1 = financeStore.backfillIncomeVouchersToGl('MC2627110001');
    const backfillCount2 = financeStore.backfillIncomeVouchersToGl('MC2627110001');
    assert.equal(backfillCount1, 1);
    assert.equal(backfillCount2, 0);

    // GL Period Lock causes 422 + rollback (no orphan income record saved)
    const closedPeriodCode = '2026-01';
    financeStore.fiscalPeriods.push({
      id: 999,
      periodCode: closedPeriodCode,
      entityCode: 'ENT-MAIN',
      label: 'Jan 2026 Closed',
      startDate: '2026-01-01',
      endDate: '2026-01-31',
      status: 'Closed',
      lockedBy: 'MC2627110001',
      lockedAt: '2026-02-01T00:00:00.000Z',
    } as any);
    const incomeLenBeforeLock = erpStore.incomeVouchers.length;
    const lockedIncomeRes = await apiReq(
      baseUrl,
      'POST',
      '/api/erp/income',
      {
        category: 'Blocked Income',
        description: 'Should roll back on locked period',
        counterCode: 'COUNTER-2',
        paymentMethod: 'Cash',
        amount: 500,
        incomeDate: '2026-01-15',
      },
      adminCookies
    );
    assert.equal(lockedIncomeRes.status, 422);
    assert.equal(erpStore.incomeVouchers.length, incomeLenBeforeLock);

    // =========================================================================
    // STEP 2B: Expense Governance (Pending/Approved/Rejected/Reversed + RBAC + Operating Expenses)
    // =========================================================================
    // Staff creates Pending expense -> does NOT post to GL or Operating Expenses yet
    const exp1Res = await apiReq(
      baseUrl,
      'POST',
      '/api/erp/expenses',
      {
        category: 'Electricity / Internet',
        description: 'Fiber bill waiting approval',
        counterCode: 'COUNTER-2',
        amount: 300,
        expenseDate: todayIst,
      },
      staffCookies
    );
    assert.equal(exp1Res.status, 201);
    const exp1 = exp1Res.body.data;
    assert.equal(exp1.status, 'Pending');

    // Creator can edit Pending expense
    const exp1EditRes = await apiReq(
      baseUrl,
      'PUT',
      `/api/erp/expenses/${exp1.voucherNo}`,
      { amount: 320, description: 'Fiber bill updated before approval' },
      staffCookies
    );
    assert.equal(exp1EditRes.status, 200);
    assert.equal(exp1EditRes.body.data.amount, 320);

    // Staff cannot approve expense (403); Admin with expenses.APPROVE can
    const staffApproveRes = await apiReq(
      baseUrl,
      'POST',
      `/api/erp/expenses/${exp1.voucherNo}/approve`,
      {},
      staffCookies
    );
    assert.equal(staffApproveRes.status, 403);

    const adminApproveRes = await apiReq(
      baseUrl,
      'POST',
      `/api/erp/expenses/${exp1.voucherNo}/approve`,
      {},
      adminCookies
    );
    assert.equal(adminApproveRes.status, 200);
    assert.equal(adminApproveRes.body.data.status, 'Approved');

    // Approved expense cannot be edited or deleted (409)
    const editApprovedRes = await apiReq(
      baseUrl,
      'PUT',
      `/api/erp/expenses/${exp1.voucherNo}`,
      { amount: 999 },
      adminCookies
    );
    assert.equal(editApprovedRes.status, 409);

    const deleteApprovedRes = await apiReq(
      baseUrl,
      'DELETE',
      `/api/erp/expenses/${exp1.voucherNo}`,
      undefined,
      adminCookies
    );
    assert.equal(deleteApprovedRes.status, 409);

    // Create second Pending expense and reject -> requires mandatory reason
    const exp2Res = await apiReq(
      baseUrl,
      'POST',
      '/api/erp/expenses',
      {
        category: 'Misc',
        description: 'Unapproved snack bill',
        counterCode: 'COUNTER-2',
        amount: 150,
        expenseDate: todayIst,
      },
      staffCookies
    );
    assert.equal(exp2Res.status, 201);
    const exp2 = exp2Res.body.data;

    const rejectMissingReason = await apiReq(
      baseUrl,
      'POST',
      `/api/erp/expenses/${exp2.voucherNo}/reject`,
      { reason: '' },
      adminCookies
    );
    assert.equal(rejectMissingReason.status, 422);

    const rejectOk = await apiReq(
      baseUrl,
      'POST',
      `/api/erp/expenses/${exp2.voucherNo}/reject`,
      { reason: 'No bill attached' },
      adminCookies
    );
    assert.equal(rejectOk.status, 200);
    assert.equal(rejectOk.body.data.status, 'Rejected');

    // Operating Expenses KPI endpoint must count ONLY Approved expenses (exp1 = 320, NOT rejected exp2 = 150)
    const ledgerRes = await apiReq(baseUrl, 'GET', '/api/erp/dashboard-summary', undefined, adminCookies);
    assert.equal(ledgerRes.status, 200);
    assert.equal(ledgerRes.body.data.kpis.totalExpenses, 320);

    // Reverse Approved expense with mandatory reason -> removes from Approved Operating Expenses & logs audit
    const revOk = await apiReq(
      baseUrl,
      'POST',
      `/api/erp/expenses/${exp1.voucherNo}/reverse`,
      { reason: 'Duplicate entry posted by mistake' },
      adminCookies
    );
    assert.equal(revOk.status, 200);
    assert.equal(revOk.body.data.status, 'Reversed');
    assert.ok(revOk.body.data.reversalVoucherNo);

    const ledgerAfterRev = await apiReq(baseUrl, 'GET', '/api/erp/dashboard-summary', undefined, adminCookies);
    assert.equal(ledgerAfterRev.status, 200);
    assert.equal(ledgerAfterRev.body.data.kpis.totalExpenses, 0);

    // =========================================================================
    // STEP 3: Cashbook Dual-Group Daily Cash Counting, Employee Salary & Kiosk Check
    // =========================================================================
    assert.equal(formatAmountInWordsINR(2500.5), 'Rupees Two Thousand Five Hundred and Fifty Paise Only');

    // Re-approve one cash expense of ₹20 for today to verify COUNTER-2 Expected Cash deduction
    const expCashRes = await apiReq(
      baseUrl,
      'POST',
      '/api/erp/expenses',
      {
        category: 'Tea & Office',
        description: 'Approved petty tea cash expense',
        counterCode: 'COUNTER-2',
        amount: 20,
        expenseDate: todayIst,
      },
      staffCookies
    );
    assert.equal(expCashRes.status, 201);
    const expCashApprove = await apiReq(
      baseUrl,
      'POST',
      `/api/erp/expenses/${expCashRes.body.data.voucherNo}/approve`,
      {},
      adminCookies
    );
    assert.equal(expCashApprove.status, 200);

    // Create an employee & run Cash Payroll (₹100) -> auto-creates Approved 'Employee Salary' cash expense on COUNTER-2
    const empRes = await apiReq(
      baseUrl,
      'POST',
      '/api/v1/employees',
      {
        fullName: 'Ramesh Mondal',
        designation: 'Operator',
        department: 'Operations',
        mobile: '9876543201',
        basicSalary: 100,
      },
      adminCookies
    );
    assert.equal(empRes.status, 201);

    const cashPayrollRes = await apiReq(
      baseUrl,
      'POST',
      '/api/finance/payroll/run',
      {
        monthCode: '2026-12',
        paymentMode: 'Cash',
        runDate: todayIst,
      },
      adminCookies
    );
    assert.equal(cashPayrollRes.status, 201);
    assert.equal(cashPayrollRes.body.data.paymentMode, 'Cash');
    assert.ok(cashPayrollRes.body.data.expenseVoucherNo);
    const cashPayrollNet = Number(cashPayrollRes.body.data.netPayableTotal);
    assert.ok(cashPayrollNet > 0);
    const linkedCashSalaryExp = erpStore.expenses.find(
      (e) => e.voucherNo === cashPayrollRes.body.data.expenseVoucherNo
    );
    assert.ok(linkedCashSalaryExp);
    assert.equal(linkedCashSalaryExp.category, 'Employee Salary');
    assert.equal(linkedCashSalaryExp.status, 'Approved');
    assert.equal(linkedCashSalaryExp.counterCode, 'COUNTER-2');
    assert.equal(linkedCashSalaryExp.paymentMode, 'Cash');
    assert.equal(linkedCashSalaryExp.payrollRunId, cashPayrollRes.body.data.runId);
    assert.equal(linkedCashSalaryExp.amount, cashPayrollNet);
    assert.ok(linkedCashSalaryExp.glVoucherNo);
    const payrollGlVoucher = financeStore.vouchers.find(
      (v) => v.voucherNo === linkedCashSalaryExp.glVoucherNo
    );
    assert.ok(payrollGlVoucher);
    assert.ok(
      payrollGlVoucher.lines.some(
        (l) => l.accountCode === '1001' && l.creditAmount === cashPayrollNet
      )
    );

    // Bank Payroll run + manually linked Bank Salary expense must NOT reduce COUNTER-2 Shop Cash
    const bankPayrollRes = await apiReq(
      baseUrl,
      'POST',
      '/api/finance/payroll/run',
      {
        monthCode: '2026-11',
        paymentMode: 'Bank',
        runDate: todayIst,
      },
      adminCookies
    );
    assert.equal(bankPayrollRes.status, 201);
    const bankSalaryExpRes = await apiReq(
      baseUrl,
      'POST',
      '/api/erp/expenses',
      {
        category: 'Employee Salary',
        description: 'Bank salary reconciliation entry',
        counterCode: 'COUNTER-2',
        amount: 100,
        expenseDate: todayIst,
        paymentMode: 'Bank',
        payrollRunId: bankPayrollRes.body.data.runId,
      },
      adminCookies
    );
    assert.equal(bankSalaryExpRes.status, 201);
    const dupPayrollLinkRes = await apiReq(
      baseUrl,
      'POST',
      '/api/erp/expenses',
      {
        category: 'Employee Salary',
        description: 'Duplicate link attempt',
        counterCode: 'COUNTER-2',
        amount: 100,
        expenseDate: todayIst,
        paymentMode: 'Bank',
        payrollRunId: bankPayrollRes.body.data.runId,
      },
      adminCookies
    );
    assert.equal(dupPayrollLinkRes.status, 409);

    // Record Kiosk (COUNTER-1) DMT & AEPS entries -> commission reference only (10 + 5 = ₹15)
    const dmtRes = await apiReq(
      baseUrl,
      'POST',
      '/api/finance/pnb-csp',
      {
        txnType: 'Money Transfer (DMT)',
        principalAmount: 1000,
        commissionIncome: 10,
        customerRef: 'DMT Kiosk Customer · DMT-TODAY-1',
        remarks: 'DMT Kiosk test',
      },
      adminCookies
    );
    assert.equal(dmtRes.status, 201);

    const aepsRes = await apiReq(
      baseUrl,
      'POST',
      '/api/finance/pnb-csp',
      {
        txnType: 'AEPS Cash Out',
        principalAmount: 300,
        commissionIncome: 5,
        customerRef: 'AEPS Out Customer · AEPS-TODAY-1',
        remarks: 'AEPS Cash Out test',
      },
      adminCookies
    );
    assert.equal(aepsRes.status, 201);

    // Closing blocked if Opening not saved yet (422)
    const closingWithoutOpeningRes = await apiReq(
      baseUrl,
      'POST',
      '/api/daily-cash',
      {
        entryType: 'CLOSING',
        counterCode: 'COUNTER-2',
        closingDate: todayIst,
        actualCashCount: 1000,
      },
      adminCookies
    );
    assert.equal(closingWithoutOpeningRes.status, 422);

    // Save COUNTER-2 (Shop) Opening = ₹60,000 via denominations (120 x ₹500)
    const openShopRes = await apiReq(
      baseUrl,
      'POST',
      '/api/daily-cash',
      {
        entryType: 'OPENING',
        counterCode: 'COUNTER-2',
        closingDate: todayIst,
        denominationBreakdown: { n500: 120 },
      },
      adminCookies
    );
    assert.equal(openShopRes.status, 201);
    assert.equal(openShopRes.body.data.actualCashCount, 60000);
    assert.equal(openShopRes.body.data.approvalStatus, 'Locked');

    // Duplicate Opening blocked (409)
    const dupOpenShopRes = await apiReq(
      baseUrl,
      'POST',
      '/api/daily-cash',
      {
        entryType: 'OPENING',
        counterCode: 'COUNTER-2',
        closingDate: todayIst,
        denominationBreakdown: { n500: 120 },
      },
      adminCookies
    );
    assert.equal(dupOpenShopRes.status, 409);

    // Staff and Manager CANNOT edit locked Opening (403); ONLY Admin can with mandatory reason
    const staffEditOpen = await apiReq(
      baseUrl,
      'PUT',
      `/api/daily-cash/${openShopRes.body.data.closingCode}`,
      { actualCashCount: 60100, editReason: 'Attempt' },
      staffCookies
    );
    assert.equal(staffEditOpen.status, 403);

    const mgrEditOpenForbidden = await apiReq(
      baseUrl,
      'PUT',
      `/api/daily-cash/${openShopRes.body.data.closingCode}`,
      { actualCashCount: 60100, editReason: 'Manager attempting to edit locked opening' },
      managerCookies
    );
    assert.equal(mgrEditOpenForbidden.status, 403);

    const adminEditOpenMissingReason = await apiReq(
      baseUrl,
      'PUT',
      `/api/daily-cash/${openShopRes.body.data.closingCode}`,
      { actualCashCount: 60100, editReason: '' },
      adminCookies
    );
    assert.equal(adminEditOpenMissingReason.status, 422);

    const adminEditOpenOk = await apiReq(
      baseUrl,
      'PUT',
      `/api/daily-cash/${openShopRes.body.data.closingCode}`,
      { actualCashCount: 60100, editReason: 'Added ₹100 coin float to shop drawer' },
      adminCookies
    );
    assert.equal(adminEditOpenOk.status, 200);
    assert.equal(adminEditOpenOk.body.data.actualCashCount, 60100);

    // Group B: Opening COUNTER-1 (Kiosk) = Account Balance ₹10,000 + Cash in Hand ₹2,000 (4 x ₹500) = ₹12,000
    const openKioskRes = await apiReq(
      baseUrl,
      'POST',
      '/api/daily-cash',
      {
        entryType: 'OPENING',
        counterCode: 'COUNTER-1',
        closingDate: todayIst,
        accountBalance: 10000,
        denominationBreakdown: { n500: 4 },
      },
      adminCookies
    );
    assert.equal(openKioskRes.status, 201);
    assert.equal(openKioskRes.body.data.accountBalance, 10000);
    assert.equal(openKioskRes.body.data.cashInHand, 2000);
    assert.equal(openKioskRes.body.data.actualCashCount, 12000);

    const statusRes = await apiReq(
      baseUrl,
      'GET',
      `/api/daily-cash/status?date=${todayIst}`,
      undefined,
      adminCookies
    );
    assert.equal(statusRes.status, 200);

    const shopStatus = statusRes.body.data.counters['COUNTER-2'];
    const expectedShopCashExpenses = 20 + cashPayrollNet;
    const expectedShopClosing = 60100 + 250 + 120 - expectedShopCashExpenses;
    // COUNTER-2 Opening (60100) + Cash Income today (250 + 120) - Approved Cash Expense today (20 tea + cashPayrollNet)
    assert.equal(shopStatus.openingCash, 60100);
    assert.equal(shopStatus.breakdown.cashExpenses, expectedShopCashExpenses);
    assert.equal(shopStatus.breakdown.salaryExpenses, cashPayrollNet);
    assert.equal(shopStatus.expectedClosing, expectedShopClosing);

    const kioskStatus = statusRes.body.data.counters['COUNTER-1'];
    // COUNTER-1 uses Opening Total = Account Balance (10000) + Cash in Hand (2000) = 12000; Commission (15) is reference-only
    assert.equal(kioskStatus.openingAccountBalance, 10000);
    assert.equal(kioskStatus.openingCashInHand, 2000);
    assert.equal(kioskStatus.openingCash, 12000);
    assert.equal(kioskStatus.expectedClosing, 12000);
    assert.equal(kioskStatus.kioskCommissionRef, 15);
    assert.equal(kioskStatus.breakdown.kioskCommission, 15);
    assert.equal(statusRes.body.data.grandSummary.kioskOpeningAccountBalance, 10000);
    assert.equal(statusRes.body.data.grandSummary.kioskOpeningCashInHand, 2000);
    assert.equal(statusRes.body.data.grandSummary.grandOpeningTotal, 72100);

    // Balanced Shop Closing auto-approves
    const closeShopRes = await apiReq(
      baseUrl,
      'POST',
      '/api/daily-cash',
      {
        entryType: 'CLOSING',
        counterCode: 'COUNTER-2',
        closingDate: todayIst,
        actualCashCount: expectedShopClosing,
      },
      adminCookies
    );
    assert.equal(closeShopRes.status, 201);
    assert.equal(closeShopRes.body.data.approvalStatus, 'Approved');

    // Group B Variance Closing (Account Balance 9950 + Cash in Hand 2000 = 11950; Diff = -50) requires reason & becomes Pending Admin Approval
    const closeKioskNoReason = await apiReq(
      baseUrl,
      'POST',
      '/api/daily-cash',
      {
        entryType: 'CLOSING',
        counterCode: 'COUNTER-1',
        closingDate: todayIst,
        accountBalance: 9950,
        denominationBreakdown: { n500: 4 },
      },
      adminCookies
    );
    assert.equal(closeKioskNoReason.status, 422);

    const closeKioskVar = await apiReq(
      baseUrl,
      'POST',
      '/api/daily-cash',
      {
        entryType: 'CLOSING',
        counterCode: 'COUNTER-1',
        closingDate: todayIst,
        accountBalance: 9950,
        denominationBreakdown: { n500: 4 },
        differenceReason: '₹50 portal adjustment pending settlement',
      },
      adminCookies
    );
    assert.equal(closeKioskVar.status, 201);
    assert.equal(closeKioskVar.body.data.accountBalance, 9950);
    assert.equal(closeKioskVar.body.data.cashInHand, 2000);
    assert.equal(closeKioskVar.body.data.actualCashCount, 11950);
    assert.equal(closeKioskVar.body.data.approvalStatus, 'Pending Admin Approval');
    assert.equal(closeKioskVar.body.data.cashDifference, -50);

    // Admin approves variance
    const approveKioskVar = await apiReq(
      baseUrl,
      'POST',
      `/api/daily-cash/${closeKioskVar.body.data.closingCode}/approve`,
      { note: 'Verified' },
      adminCookies
    );
    assert.equal(approveKioskVar.status, 200);
    assert.equal(approveKioskVar.body.data.approvalStatus, 'Approved');
    assert.ok(phase03Store.dailyCashClosings.find((c) => c.closingCode === closeKioskVar.body.data.closingCode)?.isLocked);

    // Verify next-day separate prefill & Matched Closing on tomorrowIst
    const tomorrowIst = new Date(Date.parse(`${todayIst}T00:00:00Z`) + 86400000)
      .toISOString()
      .slice(0, 10);
    const tomorrowStatusRes = await apiReq(
      baseUrl,
      'GET',
      `/api/daily-cash/status?date=${tomorrowIst}`,
      undefined,
      adminCookies
    );
    assert.equal(tomorrowStatusRes.status, 200);
    const tomorrowKiosk = tomorrowStatusRes.body.data.counters['COUNTER-1'];
    assert.equal(tomorrowKiosk.previousApprovedAccountBalance, 9950);
    assert.equal(tomorrowKiosk.previousApprovedCashInHand, 2000);
    assert.equal(tomorrowKiosk.previousApprovedDenomination.n500, 4);
    assert.equal(tomorrowKiosk.previousApprovedClosing, 11950);

    const openKioskTomorrow = await apiReq(
      baseUrl,
      'POST',
      '/api/daily-cash',
      {
        entryType: 'OPENING',
        counterCode: 'COUNTER-1',
        closingDate: tomorrowIst,
        accountBalance: 9950,
        denominationBreakdown: { n500: 4 },
      },
      adminCookies
    );
    assert.equal(openKioskTomorrow.status, 201);

    const closeKioskMatched = await apiReq(
      baseUrl,
      'POST',
      '/api/daily-cash',
      {
        entryType: 'CLOSING',
        counterCode: 'COUNTER-1',
        closingDate: tomorrowIst,
        accountBalance: 9950,
        denominationBreakdown: { n500: 4 },
      },
      adminCookies
    );
    assert.equal(closeKioskMatched.status, 201);
    assert.equal(closeKioskMatched.body.data.cashDifference, 0);
    assert.equal(closeKioskMatched.body.data.differenceReason, 'Matched');
    assert.equal(closeKioskMatched.body.data.approvalStatus, 'Approved');

    // =========================================================================
    // STEP 4: Canonical Catalog Count Parity & Booking Fee Live Sync (CMO Complaint -> ₹50.00)
    // =========================================================================
    const [statsRes, catalogRes, servicesListRes, erpServicesRes] = await Promise.all([
      apiReq(baseUrl, 'GET', '/api/stats', undefined, adminCookies),
      apiReq(baseUrl, 'GET', '/api/services/catalog', undefined, adminCookies),
      apiReq(baseUrl, 'GET', '/api/services', undefined, adminCookies),
      apiReq(baseUrl, 'GET', '/api/erp/services', undefined, adminCookies),
    ]);
    assert.equal(statsRes.status, 200);
    assert.equal(catalogRes.status, 200);
    assert.equal(servicesListRes.status, 200);
    assert.equal(erpServicesRes.status, 200);

    const canonicalCounts = computeCanonicalCatalogCounts({
      categories: catalogRes.body.data.categories,
      subcategories: catalogRes.body.data.subcategories,
      services: catalogRes.body.data.services,
    });
    assert.equal(statsRes.body.data.categories, canonicalCounts.categories);
    assert.equal(statsRes.body.data.subcategories, canonicalCounts.subcategories);
    assert.equal(statsRes.body.data.totalServices, canonicalCounts.totalServices);
    assert.equal(catalogRes.body.data.stats.totalCategories, canonicalCounts.categories);
    assert.equal(catalogRes.body.data.stats.subcategories, canonicalCounts.subcategories);
    assert.equal(catalogRes.body.data.stats.totalServices, canonicalCounts.totalServices);
    assert.equal(servicesListRes.body.meta.stats.totalServices, canonicalCounts.totalServices);
    assert.equal((erpServicesRes.body.data as any[]).length, canonicalCounts.totalServices);
    assert.equal(
      formatCatalogCountSummary(statsRes.body.data),
      `${canonicalCounts.categories} Categories · ${canonicalCounts.subcategories} Subcategories · ${canonicalCounts.totalServices} Services`
    );

    // Locate Chief Minister / CMO West Bengal Complaint and set fee to ₹50 via Master Settings (/api/service-rates)
    const cmoSvc = (catalogRes.body.data.services as any[]).find((s) =>
      String(s.name || '').toLowerCase().includes('cmo west bengal complaint')
    );
    assert.ok(cmoSvc, 'Expected Chief Minister / CMO West Bengal Complaint service in catalog');

    const masterRateSave = await apiReq(
      baseUrl,
      'POST',
      '/api/service-rates',
      {
        serviceCode: cmoSvc.serviceCode,
        serviceName: cmoSvc.name,
        category: cmoSvc.categoryName,
        customerCharge: 50,
        serviceCost: 10,
        effectiveDate: todayIst,
        changeReason: 'Configure CMO Complaint fee ₹50',
      },
      adminCookies
    );
    assert.equal(masterRateSave.status, 201);

    const pubConfigAfterMasterRate = await apiReq(
      baseUrl,
      'GET',
      '/api/public/appointments/config'
    );
    assert.equal(pubConfigAfterMasterRate.status, 200);
    const pubCmoSvc = (pubConfigAfterMasterRate.body.data.services as any[]).find(
      (s) => s.serviceId === cmoSvc.serviceId
    );
    assert.ok(pubCmoSvc);
    assert.equal(pubCmoSvc.price, 50);
    assert.equal(pubCmoSvc.customerCharge, 50);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
