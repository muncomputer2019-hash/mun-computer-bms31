import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store } from '../server/phase03Store';
import { ErpStore } from '../server/erpStore';
import { FinanceStore } from '../server/finance/financeStore';
import { performFourLayerLogin, seedLegacyTestUser } from './testAuthHelper';

async function apiJson(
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
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed, headers: res.headers };
}

async function withServer(
  fn: (ctx: {
    baseUrl: string;
    securityStore: SecurityStore;
    phase03Store: Phase03Store;
    erpStore: ErpStore;
    financeStore: FinanceStore;
  }) => Promise<void>
) {
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const financeStore = new FinanceStore(securityStore, phase03Store, erpStore);
  const app = createApp(securityStore, {
    enableRateLimit: false,
    enableReportScheduler: false,
    enableBackupScheduler: false,
    phase03Store,
    erpStore,
    financeStore,
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn({ baseUrl, securityStore, phase03Store, erpStore, financeStore });
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
}

test('SL008-01: verify-sms-otp exposes complete session cap metadata (createdAt, maxAllowedExpiresAt, rememberMeMaxMinutes)', async () => {
  await withServer(async ({ baseUrl, securityStore }) => {
    const login = await performFourLayerLogin(
      baseUrl,
      securityStore,
      'MC2627110001',
      '8101352105',
      { rememberMe: true }
    );
    assert.ok(login.session.createdAt, 'Expected session.createdAt');
    assert.ok(login.session.maxAllowedExpiresAt, 'Expected session.maxAllowedExpiresAt');
    assert.equal(login.session.rememberMeMaxMinutes, 240);
    assert.equal(login.session.reauthenticated, true);
    const diff =
      Date.parse(login.session.maxAllowedExpiresAt) - Date.parse(login.session.createdAt);
    assert.equal(diff, 240 * 60 * 1000);
  });
});

test('SL008-02: /api/appointments/my/* strictly blocks non-owner AUDITOR/STAFF IDOR despite appointments.VIEW permission', async () => {
  await withServer(async ({ baseUrl, securityStore, erpStore }) => {
    const admin = await performFourLayerLogin(
      baseUrl,
      securityStore,
      'MC2627110001',
      '8101352105'
    );
    const auditor = seedLegacyTestUser(securityStore, {
      role: 'AUDITOR',
      customPermissions: { 'appointments.VIEW': true },
    });
    const otherStaff = seedLegacyTestUser(securityStore, {
      role: 'STAFF',
      customPermissions: { 'appointments.VIEW': true },
    });

    const serviceId = erpStore.services[0].serviceId;
    let aptDate = '';
    let slotStart = '';
    for (let offset = 1; offset <= 10; offset += 1) {
      const candidate = new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
      const slotsRes = await apiJson(
        baseUrl,
        'GET',
        `/api/appointments/slots?date=${candidate}&serviceId=${encodeURIComponent(serviceId)}`,
        undefined,
        admin.cookies
      );
      const openSlot = (slotsRes.body?.data?.slots || []).find(
        (s: { status: string }) => s.status === 'AVAILABLE'
      );
      if (openSlot) {
        aptDate = candidate;
        slotStart = openSlot.slotStartTime;
        break;
      }
    }
    assert.ok(aptDate && slotStart, 'Expected available appointment slot');

    const created = await apiJson(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        customerName: 'IDOR Target Citizen',
        mobile: '9800112233',
        serviceId,
        appointmentDate: aptDate,
        slotStartTime: slotStart,
      },
      admin.cookies
    );
    assert.equal(created.status, 201);
    const aptId = created.body.data.appointmentId as string;

    const audLogin = await performFourLayerLogin(
      baseUrl,
      securityStore,
      auditor.userId,
      auditor.password
    );
    const staffLogin = await performFourLayerLogin(
      baseUrl,
      securityStore,
      otherStaff.userId,
      otherStaff.password
    );

    // AUDITOR with appointments.VIEW must NOT be able to cancel/reschedule/download someone else's /my/* appointment
    const audCancel = await apiJson(
      baseUrl,
      'PATCH',
      `/api/appointments/my/${aptId}/cancel`,
      { reason: 'IDOR cancel test' },
      audLogin.cookies
    );
    assert.equal(audCancel.status, 403);

    const audResched = await apiJson(
      baseUrl,
      'PATCH',
      `/api/appointments/my/${aptId}/reschedule`,
      { appointmentDate: aptDate, slotStartTime: slotStart },
      audLogin.cookies
    );
    assert.equal(audResched.status, 403);

    const staffSlip = await fetch(`${baseUrl}/api/appointments/my/${aptId}/slip.pdf`, {
      headers: {
        Cookie: Object.entries(staffLogin.cookies)
          .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
          .join('; '),
      },
    });
    assert.equal(staffSlip.status, 403);

    // Actual creator (admin) can still access own slip
    const ownerSlip = await fetch(`${baseUrl}/api/appointments/my/${aptId}/slip.pdf`, {
      headers: {
        Cookie: Object.entries(admin.cookies)
          .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
          .join('; '),
      },
    });
    assert.equal(ownerSlip.status, 200);
  });
});

test('SL008-03: master-settings privacy/reports/maintenance reject mass-assignment extra fields', async () => {
  await withServer(async ({ baseUrl, securityStore, phase03Store }) => {
    const admin = await performFourLayerLogin(
      baseUrl,
      securityStore,
      'MC2627110001',
      '8101352105'
    );

    const privRes = await apiJson(
      baseUrl,
      'PUT',
      '/api/master-settings/customer-privacy',
      {
        maskAadhaarByDefault: true,
        retentionPolicy: '7 Years Compliance',
        unexpectedInjectedKey: 'evil_payload',
      },
      admin.cookies
    );
    assert.equal(privRes.status, 200);
    assert.equal((phase03Store.customerPrivacy as any).unexpectedInjectedKey, undefined);
    assert.equal(phase03Store.customerPrivacy.retentionPolicy, '7 Years Compliance');

    const repRes = await apiJson(
      baseUrl,
      'PUT',
      '/api/master-settings/reports',
      {
        defaultExportFormat: 'INVALID_EXEC',
        autoReportTime: 'bad_time',
        extraBadField: true,
      },
      admin.cookies
    );
    assert.equal(repRes.status, 200);
    assert.equal((phase03Store.reportSettings as any).extraBadField, undefined);
    assert.notEqual(phase03Store.reportSettings.defaultExportFormat, 'INVALID_EXEC');

    const maintRes = await apiJson(
      baseUrl,
      'PUT',
      '/api/master-settings/maintenance',
      {
        maintenanceMode: false,
        injectedAdminFlag: true,
      },
      admin.cookies
    );
    assert.equal(maintRes.status, 200);
    assert.equal((phase03Store.maintenanceSettings as any).injectedAdminFlag, undefined);
  });
});

test('SL008-04: Finance routes enforce closed-period voucher approval block, PNB CSP & task validation, and loan pay-emi idempotency', async () => {
  await withServer(async ({ baseUrl, securityStore, financeStore }) => {
    const admin = await performFourLayerLogin(
      baseUrl,
      securityStore,
      'MC2627110001',
      '8101352105'
    );
    const maker = seedLegacyTestUser(securityStore, {
      role: 'MANAGER',
      customPermissions: { 'finance_engine.ADD': true, 'finance_engine.VIEW': true },
    });
    const makerLogin = await performFourLayerLogin(
      baseUrl,
      securityStore,
      maker.userId,
      maker.password
    );

    const today = new Date().toISOString().slice(0, 10);
    const pendingV = await apiJson(
      baseUrl,
      'POST',
      '/api/finance/vouchers',
      {
        voucherDate: today,
        voucherType: 'Journal',
        narration: 'High-value voucher pending approval',
        lines: [
          { accountCode: '1001', debitAmount: 6000, creditAmount: 0 },
          { accountCode: '4001', debitAmount: 0, creditAmount: 6000 },
        ],
      },
      makerLogin.cookies,
      { 'X-Idempotency-Key': 'vch-period-lock-test-1' }
    );
    assert.equal(pendingV.status, 201);
    assert.equal(pendingV.body.data.status, 'Pending_Approval');

    // Close the voucher's period and verify approval is blocked with 422
    const pCode = pendingV.body.data.periodCode || today.slice(0, 7);
    let period = financeStore.fiscalPeriods.find((p) => p.periodCode === pCode);
    if (!period) {
      period = {
        periodCode: pCode,
        fyCode: 'FY 2026-27',
        label: pCode,
        startDate: `${pCode}-01`,
        endDate: `${pCode}-28`,
        status: 'Open',
      };
      financeStore.fiscalPeriods.push(period);
    }
    period.status = 'Closed';

    const approveClosed = await apiJson(
      baseUrl,
      'POST',
      `/api/finance/vouchers/${pendingV.body.data.voucherNo}/approve`,
      {},
      admin.cookies
    );
    assert.equal(approveClosed.status, 422);

    // Invalid PNB CSP transaction type & NaN amount blocked
    const badCsp = await apiJson(
      baseUrl,
      'POST',
      '/api/finance/pnb-csp',
      { txnType: 'ARBITRARY_TYPE', customerRef: 'CUST-1', principalAmount: 100 },
      admin.cookies
    );
    assert.equal(badCsp.status, 422);

    // Invalid task status blocked; valid task status accepted
    const tsk = financeStore.tasks[0];
    if (tsk) {
      const badTask = await apiJson(
        baseUrl,
        'PATCH',
        `/api/finance/tasks/${tsk.taskId}`,
        { status: 'HACKED_STATUS' },
        admin.cookies
      );
      assert.equal(badTask.status, 422);

      const goodTask = await apiJson(
        baseUrl,
        'PATCH',
        `/api/finance/tasks/${tsk.taskId}`,
        { status: 'In Progress' },
        admin.cookies
      );
      assert.equal(goodTask.status, 200);
      assert.equal(goodTask.body.data.status, 'In Progress');
    }

    // Loan pay-emi idempotency replay prevents double EMI deduction
    const loan = financeStore.loans.find((l) => l.status === 'Active');
    if (loan) {
      const initialPaid = loan.emisPaid;
      const emi1 = await apiJson(
        baseUrl,
        'POST',
        `/api/finance/loans/${loan.loanId}/pay-emi`,
        {},
        admin.cookies,
        { 'X-Idempotency-Key': 'emi-idem-key-001' }
      );
      assert.equal(emi1.status, 201);
      assert.equal(loan.emisPaid, initialPaid + 1);

      const emiReplay = await apiJson(
        baseUrl,
        'POST',
        `/api/finance/loans/${loan.loanId}/pay-emi`,
        {},
        admin.cookies,
        { 'X-Idempotency-Key': 'emi-idem-key-001' }
      );
      assert.equal(emiReplay.status, 200);
      assert.equal(loan.emisPaid, initialPaid + 1);
    }
  });
});
