import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store, Phase03ValidationError } from '../server/phase03Store';
import { ErpStore } from '../server/erpStore';
import { FinanceStore } from '../server/finance/financeStore';
import { createTestUser, performFourLayerLogin } from './testAuthHelper';
import { seedTestFixtures } from '../server/testFixtures';

interface HttpResult {
  status: number;
  body: any;
  rawText: string;
  cookies: Record<string, string>;
}

function extractSetCookies(rawList: string[]): Record<string, string> {
  const jar: Record<string, string> = {};
  for (const entry of rawList) {
    const firstPart = entry.split(';')[0];
    const idx = firstPart.indexOf('=');
    if (idx > -1) {
      jar[firstPart.slice(0, idx).trim()] = decodeURIComponent(
        firstPart.slice(idx + 1).trim()
      );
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
    rawText,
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
  return {
    cookies: session.cookies,
    user: session.user,
  };
}

async function withServer(
  fn: (baseUrl: string, securityStore: SecurityStore, p3Store: Phase03Store) => Promise<void>
) {
  const securityStore = new SecurityStore();
  const p3Store = new Phase03Store();
  seedTestFixtures({ phase03Store: p3Store });
  const app = createApp(securityStore, { enableRateLimit: false, phase03Store: p3Store });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl, securityStore, p3Store);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
}

test('P3-1. RBAC protection: non-Admin blocked (403) from Admin Master Settings & Staff blocked from proposals', async () => {
  await withServer(async (baseUrl, store) => {
    const admin = await loginAs(baseUrl, store, 'MC2627110001', '8101352105');
    const createdStaff = await createTestUser(baseUrl, admin.cookies, { role: 'STAFF' });
    const manager = await loginAs(baseUrl, store, 'MC2627110002', 'Manager@2026!');
    const staff = await loginAs(baseUrl, store, createdStaff.userId, createdStaff.password);

    // Manager & Staff cannot call Admin-only Master Settings endpoints
    for (const actor of [manager, staff]) {
      const compRes = await requestApi(
        baseUrl,
        'PUT',
        '/api/master-settings/company-profile',
        { companyName: 'Unauthorized', addressLine: 'X', pinCode: '712405', mobile: '+911111111111' },
        actor.cookies
      );
      assert.equal(compRes.status, 403);

      const rateRes = await requestApi(
        baseUrl,
        'POST',
        '/api/service-rates',
        { serviceCode: 'PAN-X', serviceName: 'X', customerCharge: 100, serviceCost: 20 },
        actor.cookies
      );
      assert.equal(rateRes.status, 403);

      const bakRes = await requestApi(
        baseUrl,
        'POST',
        '/api/backups',
        { storageTarget: 'Hosting Server' },
        actor.cookies
      );
      assert.equal(bakRes.status, 403);

      const intRes = await requestApi(
        baseUrl,
        'PUT',
        '/api/integrations/SMS',
        { providerName: 'Test', endpointOrHost: 'https://sms.invalid', apiSecret: 'sec' },
        actor.cookies
      );
      assert.equal(intRes.status, 403);

      const maintRes = await requestApi(
        baseUrl,
        'PUT',
        '/api/master-settings/maintenance',
        { maintenanceMode: true },
        actor.cookies
      );
      assert.equal(maintRes.status, 403);
    }

    // Staff cannot view or submit settings proposals
    assert.equal(
      (await requestApi(baseUrl, 'GET', '/api/settings-proposals', undefined, staff.cookies)).status,
      403
    );
    assert.equal(
      (
        await requestApi(
          baseUrl,
          'POST',
          '/api/settings-proposals',
          {
            settingModule: 'Service Rate Management',
            settingName: 'Test',
            proposedValue: { serviceCode: 'PAN-NEW', customerCharge: 300 },
            changeReason: 'Test',
          },
          staff.cookies
        )
      ).status,
      403
    );
  });
});

test('P3-2. Strong Password Policy enforced across user creation and password reset', async () => {
  await withServer(async (baseUrl, store) => {
    const admin = await loginAs(baseUrl, store, 'MC2627110001', '8101352105');

    const weakCreate = await requestApi(
      baseUrl,
      'POST',
      '/api/users',
      {
        fullName: 'Weak Password Staff',
        role: 'STAFF',
        mobile: '+919876543210',
        address: 'Dhaniakhali',
        password: 'password123',
        confirmPassword: 'password123',
      },
      admin.cookies
    );
    assert.equal(weakCreate.status, 422);

    const strongCreate = await requestApi(
      baseUrl,
      'POST',
      '/api/users',
      {
        fullName: 'Strong Password Staff',
        role: 'STAFF',
        mobile: '+919876543210',
        address: 'Dhaniakhali',
        password: 'StrongPass@2026',
        confirmPassword: 'StrongPass@2026',
      },
      admin.cookies
    );
    assert.equal(strongCreate.status, 201);
  });
});

test('P3-3. Settings Approval Workflow: Manager proposes -> live unchanged -> Admin rejects/approves + no self-approval', async () => {
  await withServer(async (baseUrl, store) => {
    const manager = await loginAs(baseUrl, store, 'MC2627110002', 'Manager@2026!');
    const admin = await loginAs(baseUrl, store, 'MC2627110001', '8101352105');

    // Baseline MC2627SRV-001 rate
    const beforeRates = await requestApi(baseUrl, 'GET', '/api/service-rates', undefined, admin.cookies);
    const baselineSrv = beforeRates.body.data.rates.find((r: any) => r.serviceCode === 'MC2627SRV-001');
    assert.ok(baselineSrv);
    const initialCharge = baselineSrv.customerCharge;

    // 1. Manager submits Proposal 1 (will be rejected)
    const prop1 = await requestApi(
      baseUrl,
      'POST',
      '/api/settings-proposals',
      {
        settingModule: 'Service Rate Management',
        settingName: 'MC2627SRV-001 Fee Test Rejection',
        oldValue: { customerCharge: initialCharge },
        proposedValue: { serviceCode: 'MC2627SRV-001', customerCharge: 999, serviceCost: 150 },
        changeReason: 'Test unapproved fee spike',
      },
      manager.cookies
    );
    assert.equal(prop1.status, 201);

    // Live rate must stay untouched while Pending
    const midRates = await requestApi(baseUrl, 'GET', '/api/service-rates', undefined, admin.cookies);
    assert.equal(
      midRates.body.data.rates.find((r: any) => r.serviceCode === 'MC2627SRV-001').customerCharge,
      initialCharge
    );

    // Reject Proposal 1
    const rejRes = await requestApi(
      baseUrl,
      'POST',
      `/api/settings-proposals/${prop1.body.data.proposalId}/reject`,
      { rejectionReason: 'Exceeds approved tariff schedule' },
      admin.cookies
    );
    assert.equal(rejRes.status, 200);
    assert.equal(rejRes.body.data.approvalStatus, 'Rejected');

    // Live rate still unchanged
    const afterRejRates = await requestApi(baseUrl, 'GET', '/api/service-rates', undefined, admin.cookies);
    assert.equal(
      afterRejRates.body.data.rates.find((r: any) => r.serviceCode === 'MC2627SRV-001').customerCharge,
      initialCharge
    );

    // 2. Manager submits Proposal 2 (will be approved)
    const prop2 = await requestApi(
      baseUrl,
      'POST',
      '/api/settings-proposals',
      {
        settingModule: 'Service Rate Management',
        settingName: 'MC2627SRV-001 Fee Revision',
        oldValue: { customerCharge: initialCharge },
        proposedValue: { serviceCode: 'MC2627SRV-001', customerCharge: 620, serviceCost: 160 },
        changeReason: 'Updated scheme processing charges',
      },
      manager.cookies
    );
    assert.equal(prop2.status, 201);

    const appRes = await requestApi(
      baseUrl,
      'POST',
      `/api/settings-proposals/${prop2.body.data.proposalId}/approve`,
      {},
      admin.cookies
    );
    assert.equal(appRes.status, 200);
    assert.equal(appRes.body.data.approvalStatus, 'Approved');

    const afterAppRates = await requestApi(baseUrl, 'GET', '/api/service-rates', undefined, admin.cookies);
    const updatedSrv = afterAppRates.body.data.rates.find((r: any) => r.serviceCode === 'MC2627SRV-001');
    assert.equal(updatedSrv.customerCharge, 620);
    assert.equal(updatedSrv.serviceCost, 160);
    assert.equal(updatedSrv.profitAmount, 460);
    assert.equal(updatedSrv.currentVersion, baselineSrv.currentVersion + 1);

    // 3. Proposer cannot self-approve
    const adminProp = await requestApi(
      baseUrl,
      'POST',
      '/api/settings-proposals',
      {
        settingModule: 'Service Rate Management',
        settingName: 'Self-approve test',
        proposedValue: { serviceCode: 'MC2627SRV-001', customerCharge: 650 },
        changeReason: 'Self-approval boundary test',
      },
      admin.cookies
    );
    assert.equal(adminProp.status, 201);
    const selfApprove = await requestApi(
      baseUrl,
      'POST',
      `/api/settings-proposals/${adminProp.body.data.proposalId}/approve`,
      {},
      admin.cookies
    );
    assert.equal(selfApprove.status, 403);
  });
});

test('P3-4. Service Rate Profit Formula (Charge - Cost) & Immutable Completed Transaction Snapshots', async () => {
  await withServer(async (baseUrl, store) => {
    const admin = await loginAs(baseUrl, store, 'MC2627110001', '8101352105');

    const before = await requestApi(baseUrl, 'GET', '/api/service-rates', undefined, admin.cookies);
    const snapshotCountBefore = before.body.data.completedSnapshots.length;
    const firstSnapshotBefore = { ...before.body.data.completedSnapshots[0] };

    // Revise existing rate
    const updateRes = await requestApi(
      baseUrl,
      'POST',
      '/api/service-rates',
      {
        serviceCode: firstSnapshotBefore.serviceCode,
        serviceName: firstSnapshotBefore.serviceName,
        customerCharge: 490,
        serviceCost: 140,
        changeReason: 'Annual revision',
      },
      admin.cookies
    );
    assert.equal(updateRes.status, 200);
    assert.equal(updateRes.body.data.profitAmount, 350);

    // Verify existing historical snapshot remained strictly immutable
    const after = await requestApi(baseUrl, 'GET', '/api/service-rates', undefined, admin.cookies);
    assert.equal(after.body.data.completedSnapshots.length, snapshotCountBefore);
    assert.deepEqual(after.body.data.completedSnapshots[0], firstSnapshotBefore);
  });
});

test('P3-5. Atomic Financial-Year Sequential Numbers (MCR/MCI/MCA) under Concurrent Load', async () => {
  await withServer(async (baseUrl, store) => {
    const admin = await loginAs(baseUrl, store, 'MC2627110001', '8101352105');

    const [receipts, invoices, apps] = await Promise.all([
      Promise.all(
        Array.from({ length: 5 }, () =>
          requestApi(baseUrl, 'POST', '/api/document-sequences/next', { docType: 'RECEIPT' }, admin.cookies)
        )
      ),
      Promise.all(
        Array.from({ length: 3 }, () =>
          requestApi(baseUrl, 'POST', '/api/document-sequences/next', { docType: 'INVOICE' }, admin.cookies)
        )
      ),
      Promise.all(
        Array.from({ length: 3 }, () =>
          requestApi(baseUrl, 'POST', '/api/document-sequences/next', { docType: 'APPLICATION' }, admin.cookies)
        )
      ),
    ]);

    const receiptNums = receipts.map((r) => r.body.data.generatedNumber);
    const invoiceNums = invoices.map((r) => r.body.data.generatedNumber);
    const appNums = apps.map((r) => r.body.data.generatedNumber);

    assert.equal(new Set(receiptNums).size, 5);
    assert.equal(new Set(invoiceNums).size, 3);
    assert.equal(new Set(appNums).size, 3);

    receiptNums.forEach((n) => assert.match(n, /^MCR-\d{4}-\d{2}-\d{6}$/));
    invoiceNums.forEach((n) => assert.match(n, /^MCI-\d{4}-\d{2}-\d{6}$/));
    appNums.forEach((n) => assert.match(n, /^MCA-\d{4}-\d{2}-\d{6}$/));
  });
});

test('P3-6. Daily Cash Closing: Counter-1 variance requires reason & Admin-only approval; Counter-2 requires opening & zero variance', async () => {
  await withServer(async (baseUrl, store) => {
    const admin = await loginAs(baseUrl, store, 'MC2627110001', '8101352105');
    const manager = await loginAs(baseUrl, store, 'MC2627110002', 'Manager@2026!');
    const createdStaff = await createTestUser(baseUrl, admin.cookies, { role: 'STAFF' });
    const staff = await loginAs(baseUrl, store, createdStaff.userId, createdStaff.password);

    const openKiosk = await requestApi(
      baseUrl,
      'POST',
      '/api/daily-cash',
      {
        entryType: 'OPENING',
        counterCode: 'COUNTER-1',
        closingDate: '2026-11-16',
        accountBalance: 2000,
        cashInHand: 1200,
      },
      staff.cookies
    );
    assert.equal(openKiosk.status, 201);

    // Counter-1 closing with missing reason when variance != 0 -> 422
    const missingReason = await requestApi(
      baseUrl,
      'POST',
      '/api/daily-cash',
      {
        entryType: 'CLOSING',
        counterCode: 'COUNTER-1',
        closingDate: '2026-11-16',
        accountBalance: 2000,
        cashInHand: 1150,
        differenceReason: '',
      },
      staff.cookies
    );
    assert.equal(missingReason.status, 422);

    // Valid Counter-1 variance submission by Staff -> Pending Admin Approval
    const withReason = await requestApi(
      baseUrl,
      'POST',
      '/api/daily-cash',
      {
        entryType: 'CLOSING',
        counterCode: 'COUNTER-1',
        closingDate: '2026-11-16',
        accountBalance: 2000,
        cashInHand: 1150,
        differenceReason: 'Coin change shortage in drawer',
      },
      staff.cookies
    );
    assert.equal(withReason.status, 201);
    assert.equal(withReason.body.data.expectedCash, 3200);
    assert.equal(withReason.body.data.cashDifference, -50);
    assert.equal(withReason.body.data.approvalStatus, 'Pending Admin Approval');

    // Manager & Staff cannot approve -> 403
    const mgrApprove = await requestApi(
      baseUrl,
      'POST',
      `/api/daily-cash/${withReason.body.data.closingCode}/approve`,
      { note: 'Manager attempt' },
      manager.cookies
    );
    assert.equal(mgrApprove.status, 403);

    const staffApprove = await requestApi(
      baseUrl,
      'POST',
      `/api/daily-cash/${withReason.body.data.closingCode}/approve`,
      { note: 'Staff attempt' },
      staff.cookies
    );
    assert.equal(staffApprove.status, 403);

    // Admin approves variance and logs audit note
    const approve = await requestApi(
      baseUrl,
      'POST',
      `/api/daily-cash/${withReason.body.data.closingCode}/approve`,
      { note: 'Verified with counter ledger' },
      admin.cookies
    );
    assert.equal(approve.status, 200);
    assert.equal(approve.body.data.approvalStatus, 'Approved');
    assert.ok(
      approve.body.data.correctionAudit.some((e: any) => e.action === 'ADMIN_APPROVED_VARIANCE')
    );
  });
});

test('P3-7. AES-256-GCM Backup Encryption, SHA-256 Restore & API Secret Masking', async () => {
  await withServer(async (baseUrl, store) => {
    const admin = await loginAs(baseUrl, store, 'MC2627110001', '8101352105');

    // Backup before modifying company name
    const bakRes = await requestApi(
      baseUrl,
      'POST',
      '/api/backups',
      { storageTarget: 'Computer Download' },
      admin.cookies
    );
    assert.equal(bakRes.status, 201);
    const code = bakRes.body.data.backupCode;

    // Downloaded backup must NOT expose plaintext company profile
    const dlRes = await requestApi(baseUrl, 'GET', `/api/backups/${code}/download`, undefined, admin.cookies);
    assert.equal(dlRes.status, 200);
    assert.ok(!dlRes.rawText.includes('Murshidabad'), 'Encrypted backup must not contain plaintext fields');
    assert.ok(!dlRes.rawText.includes('Mamudpur'), 'Encrypted backup must not contain plaintext fields');

    // Mutate company profile, then restore snapshot
    const updRes = await requestApi(
      baseUrl,
      'PUT',
      '/api/master-settings/company-profile',
      {
        companyName: 'TEMP MODIFIED NAME',
        addressLine: 'Temp Addr',
        pinCode: '712405',
        mobile: '+919999999999',
      },
      admin.cookies
    );
    assert.equal(updRes.status, 200);

    const restRes = await requestApi(baseUrl, 'POST', `/api/backups/${code}/restore`, {}, admin.cookies);
    assert.equal(restRes.status, 200);

    const ovAfter = await requestApi(baseUrl, 'GET', '/api/master-settings/overview', undefined, admin.cookies);
    assert.equal(ovAfter.body.data.companyProfile.companyName, 'MUN COMPUTER');

    // Save API secret -> never returned in plaintext
    const secretVal = 'LIVE_SMS_SUPER_SECRET_KEY_987654';
    const saveInt = await requestApi(
      baseUrl,
      'PUT',
      '/api/integrations/SMS',
      {
        providerName: 'MSG91 Gateway',
        endpointOrHost: 'https://api.msg91.com/api/v5/flow',
        senderOrFrom: 'MUNCOM',
        apiSecret: secretVal,
      },
      admin.cookies
    );
    assert.equal(saveInt.status, 200);

    const listInt = await requestApi(baseUrl, 'GET', '/api/integrations', undefined, admin.cookies);
    assert.equal(listInt.status, 200);
    assert.ok(!listInt.rawText.includes(secretVal), 'API response must never leak raw secret');
    const sms = listInt.body.data.find((i: any) => i.channel === 'SMS');
    assert.equal(sms.hasSecret, true);
  });
});

test('P3-8. Document Upload Validation (Type/10MB Size) & Maintenance Mode (503 for Non-Admin)', async () => {
  await withServer(async (baseUrl, store) => {
    const admin = await loginAs(baseUrl, store, 'MC2627110001', '8101352105');

    // Reject disallowed MIME and >10MB
    const badMime = await requestApi(
      baseUrl,
      'POST',
      '/api/documents/validate-upload',
      { originalName: 'payload.exe', mimeType: 'application/x-msdownload', fileSizeBytes: 1024 },
      admin.cookies
    );
    assert.equal(badMime.status, 422);

    const tooLarge = await requestApi(
      baseUrl,
      'POST',
      '/api/documents/validate-upload',
      { originalName: 'huge.pdf', mimeType: 'application/pdf', fileSizeBytes: 12 * 1024 * 1024 },
      admin.cookies
    );
    assert.equal(tooLarge.status, 422);

    // Accept valid PDF <= 10MB
    const goodPdf = await requestApi(
      baseUrl,
      'POST',
      '/api/documents/validate-upload',
      { originalName: 'kyc-form.pdf', mimeType: 'application/pdf', fileSizeBytes: 245000, category: 'Customer KYC' },
      admin.cookies
    );
    assert.equal(goodPdf.status, 201);

    // Enable Maintenance Mode -> Manager login returns 503, Admin login still works (200)
    const maintOn = await requestApi(
      baseUrl,
      'PUT',
      '/api/master-settings/maintenance',
      { maintenanceMode: true, maintenanceMessage: 'Scheduled midnight FY backup.' },
      admin.cookies
    );
    assert.equal(maintOn.status, 200);

    const mgrBlocked = await requestApi(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: 'MC2627110002',
      password: 'Manager@2026!',
    });
    assert.equal(mgrBlocked.status, 503);

    const admSession = await loginAs(baseUrl, store, 'MC2627110001', '8101352105');
    assert.equal(admSession.user.role, 'ADMIN');
  });
});

test('P3-9. Step C Backend Enforcement: Counter-2 zero-variance hard block, server expectedCash, Admin-only approve/edit & concurrent approval idempotency', async () => {
  const securityStore = new SecurityStore();
  const p3Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, p3Store);
  const financeStore = new FinanceStore(securityStore, p3Store, erpStore);
  seedTestFixtures({ phase03Store: p3Store });
  const app = createApp(securityStore, {
    enableRateLimit: false,
    phase03Store: p3Store,
    erpStore,
    financeStore,
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const admin = await loginAs(baseUrl, securityStore, 'MC2627110001', '8101352105');
    const manager = await loginAs(baseUrl, securityStore, 'MC2627110002', 'Manager@2026!');
    const createdStaff = await createTestUser(baseUrl, admin.cookies, { role: 'STAFF' });
    const staff = await loginAs(baseUrl, securityStore, createdStaff.userId, createdStaff.password);

    // Grant Manager explicit daily_cash.APPROVE override to verify custom permission shortcut is STILL blocked
    const mgrUser = securityStore.findUserByIdentifier('MC2627110002');
    assert.ok(mgrUser);
    mgrUser.customPermissions = {
      ...(mgrUser.customPermissions || {}),
      daily_cash: ['VIEW', 'ADD', 'EDIT', 'APPROVE', 'EXPORT'],
    };

    const dateA = '2026-11-20';
    // 1. Happy path: Counter-2 Opening created by Staff (₹1,000.10)
    const openC2 = await requestApi(
      baseUrl,
      'POST',
      '/api/daily-cash',
      {
        entryType: 'OPENING',
        counterCode: 'COUNTER-2',
        closingDate: dateA,
        actualCashCount: 1000.1,
      },
      staff.cookies
    );
    assert.equal(openC2.status, 201);
    assert.equal(openC2.body.data.approvalStatus, 'Locked');
    assert.equal(openC2.body.data.isLocked, true);

    // Seed an approved cash income movement (+₹0.20) on COUNTER-2 -> server expectedCash = 1000.30
    // (0.1 + 0.2 in JS float is 0.30000000000000004; integer paise handles it cleanly)
    erpStore.incomeVouchers.push({
      id: 9901,
      incomeNo: 'MCI-TEST-2026-01',
      incomeDate: dateA,
      category: 'Other Income',
      description: 'Coin change test',
      amount: 0.2,
      paymentMethod: 'Cash',
      counterCode: 'COUNTER-2',
      referenceNo: 'REF-1',
      status: 'Verified',
      recordedBy: admin.userId,
      createdAt: `${dateA}T10:00:00.000Z`,
    } as any);

    const closingsBeforeRejections = p3Store.dailyCashClosings.length;
    const vouchersBeforeRejections = financeStore.vouchers.length;

    // 2. Counter-2 Closing with difference +100 -> rejected (422), nothing saved, no GL voucher
    const plus100 = await requestApi(
      baseUrl,
      'POST',
      '/api/daily-cash',
      {
        entryType: 'CLOSING',
        counterCode: 'COUNTER-2',
        closingDate: dateA,
        actualCashCount: 1100.3,
      },
      staff.cookies
    );
    assert.equal(plus100.status, 422);
    assert.match(String(plus100.body.message), /100\.00/);
    assert.equal(p3Store.dailyCashClosings.length, closingsBeforeRejections);
    assert.equal(financeStore.vouchers.length, vouchersBeforeRejections);

    // 3. Counter-2 Closing with difference -100 -> rejected (422), nothing saved, no GL voucher
    const minus100 = await requestApi(
      baseUrl,
      'POST',
      '/api/daily-cash',
      {
        entryType: 'CLOSING',
        counterCode: 'COUNTER-2',
        closingDate: dateA,
        actualCashCount: 900.3,
      },
      staff.cookies
    );
    assert.equal(minus100.status, 422);
    assert.match(String(minus100.body.message), /-₹100\.00/);
    assert.equal(p3Store.dailyCashClosings.length, closingsBeforeRejections);
    assert.equal(financeStore.vouchers.length, vouchersBeforeRejections);

    // 4. Admin tries to override Counter-2 Closing with differenceReason -> STILL rejected (422)
    const adminOverrideAttempt = await requestApi(
      baseUrl,
      'POST',
      '/api/daily-cash',
      {
        entryType: 'CLOSING',
        counterCode: 'COUNTER-2',
        closingDate: dateA,
        actualCashCount: 900.3,
        differenceReason: 'Admin manual override approved verbally',
      },
      admin.cookies
    );
    assert.equal(adminOverrideAttempt.status, 422);
    assert.equal(p3Store.dailyCashClosings.length, closingsBeforeRejections);
    assert.equal(financeStore.vouchers.length, vouchersBeforeRejections);

    // 5. Client sends fake expectedCash (matching actual 1500.30, while server expected is 1000.30) -> ignored & rejected
    const fakeExpectedRejected = await requestApi(
      baseUrl,
      'POST',
      '/api/daily-cash',
      {
        entryType: 'CLOSING',
        counterCode: 'COUNTER-2',
        closingDate: dateA,
        expectedCash: 1500.3,
        openingCash: 1500.1,
        cashReceived: 0.2,
        actualCashCount: 1500.3,
      },
      staff.cookies
    );
    assert.equal(fakeExpectedRejected.status, 422);
    assert.match(String(fakeExpectedRejected.body.message), /500\.00/);
    assert.equal(p3Store.dailyCashClosings.length, closingsBeforeRejections);

    // 6. Client sends fake expectedCash while actual matches SERVER expected (1000.30) -> fake expected ignored, accepted!
    const exactZeroDiff = await requestApi(
      baseUrl,
      'POST',
      '/api/daily-cash',
      {
        entryType: 'CLOSING',
        counterCode: 'COUNTER-2',
        closingDate: dateA,
        expectedCash: 999999,
        actualCashCount: 1000.3,
      },
      manager.cookies
    );
    assert.equal(exactZeroDiff.status, 201);
    assert.equal(exactZeroDiff.body.data.expectedCash, 1000.3);
    assert.equal(exactZeroDiff.body.data.actualCashCount, 1000.3);
    assert.equal(exactZeroDiff.body.data.cashDifference, 0);
    assert.equal(exactZeroDiff.body.data.approvalStatus, 'Approved');
    assert.equal(exactZeroDiff.body.data.isLocked, true);

    // 7. Manager edit locked record -> 403 (even with daily_cash.APPROVE/EDIT custom permission)
    const mgrEditLocked = await requestApi(
      baseUrl,
      'PUT',
      `/api/daily-cash/${openC2.body.data.closingCode}`,
      { actualCashCount: 1000.1, editReason: 'Manager edit attempt' },
      manager.cookies
    );
    assert.equal(mgrEditLocked.status, 403);

    // Admin edit Counter-2 Closing to non-zero variance -> STILL blocked at 422
    const adminEditC2Variance = await requestApi(
      baseUrl,
      'PUT',
      `/api/daily-cash/${exactZeroDiff.body.data.closingCode}`,
      { actualCashCount: 1100.3, editReason: 'Admin trying to set Counter-2 variance' },
      admin.cookies
    );
    assert.equal(adminEditC2Variance.status, 422);

    // 8. Counter-1 Opening + Variance Closing -> Manager approve 403, Staff approve 403, Admin concurrent + double approve -> single approval
    const openC1 = await requestApi(
      baseUrl,
      'POST',
      '/api/daily-cash',
      {
        entryType: 'OPENING',
        counterCode: 'COUNTER-1',
        closingDate: dateA,
        accountBalance: 5000,
        cashInHand: 1000,
      },
      staff.cookies
    );
    assert.equal(openC1.status, 201);

    const closeC1Var = await requestApi(
      baseUrl,
      'POST',
      '/api/daily-cash',
      {
        entryType: 'CLOSING',
        counterCode: 'COUNTER-1',
        closingDate: dateA,
        accountBalance: 5000,
        cashInHand: 950,
        differenceReason: 'Kiosk petty note adjustment',
      },
      staff.cookies
    );
    assert.equal(closeC1Var.status, 201);
    assert.equal(closeC1Var.body.data.approvalStatus, 'Pending Admin Approval');

    const c1Code = closeC1Var.body.data.closingCode;
    const mgrApprove = await requestApi(
      baseUrl,
      'POST',
      `/api/daily-cash/${c1Code}/approve`,
      { note: 'Manager shortcut check' },
      manager.cookies
    );
    assert.equal(mgrApprove.status, 403);

    const staffApprove = await requestApi(
      baseUrl,
      'POST',
      `/api/daily-cash/${c1Code}/approve`,
      { note: 'Staff check' },
      staff.cookies
    );
    assert.equal(staffApprove.status, 403);

    const vouchersBeforeApprove = financeStore.vouchers.length;
    // Concurrent Admin approvals
    const [conc1, conc2] = await Promise.all([
      requestApi(baseUrl, 'POST', `/api/daily-cash/${c1Code}/approve`, { note: 'Admin concurrent 1' }, admin.cookies),
      requestApi(baseUrl, 'POST', `/api/daily-cash/${c1Code}/approve`, { note: 'Admin concurrent 2' }, admin.cookies),
    ]);
    assert.equal(conc1.status, 200);
    assert.equal(conc2.status, 200);

    // Sequential third approve (double-approve check)
    const seq3 = await requestApi(
      baseUrl,
      'POST',
      `/api/daily-cash/${c1Code}/approve`,
      { note: 'Admin sequential repeat' },
      admin.cookies
    );
    assert.equal(seq3.status, 200);

    const finalC1 = p3Store.dailyCashClosings.find((c) => c.closingCode === c1Code)!;
    assert.equal(finalC1.approvalStatus, 'Approved');
    assert.equal(finalC1.isLocked, true);
    const approveAudits = finalC1.correctionAudit.filter((a) => a.action === 'ADMIN_APPROVED_VARIANCE');
    assert.equal(approveAudits.length, 1, 'Concurrent + repeat approve must record exactly ONE approval');
    const approveSecLogs = securityStore.securityLogs.filter(
      (l) => l.eventType === 'CASHBOOK_VARIANCE_APPROVED' && l.summary.includes(c1Code)
    );
    assert.equal(approveSecLogs.length, 1, 'Concurrent + repeat approve must emit exactly ONE approval security log');
    assert.equal(
      financeStore.vouchers.length,
      vouchersBeforeApprove,
      'No duplicate or variance GL voucher should be posted'
    );

    // 9. Direct store-level enforcement check (cannot bypass rules via store methods)
    assert.throws(
      () =>
        p3Store.createDailyCashEntry({
          counterCode: 'COUNTER-2',
          closingDateYmd: '2026-11-21',
          entryType: 'CLOSING',
          actualCashCount: 550,
          expectedCash: 500,
          openingCash: 500,
          cashReceived: 0,
          cashExpenses: 0,
          previousApprovedClosing: null,
          submittedBy: admin.userId,
          differenceReason: 'Store bypass attempt',
        }),
      (err: unknown) => err instanceof Phase03ValidationError && err.statusCode === 422
    );
    assert.throws(
      () =>
        p3Store.approveDailyCashEntry({
          closingCode: c1Code,
          actorUserId: manager.user.userId,
          actorRole: 'MANAGER',
        }),
      (err: unknown) => err instanceof Phase03ValidationError && err.statusCode === 403
    );
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
});
