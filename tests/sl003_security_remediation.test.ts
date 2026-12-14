import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import * as OTPAuth from 'otpauth';
import ExcelJS from 'exceljs';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store } from '../server/phase03Store';
import { ErpStore } from '../server/erpStore';
import { FinanceStore } from '../server/finance/financeStore';
import { seedTestFixtures } from '../server/testFixtures';
import { decryptTotpSecret, hmacOtp } from '../server/crypto';
import {
  evaluatePaymentQrRenderState,
  sanitizePaymentQrImageUrl,
} from '../shared/paymentQr';
import {
  generateCsvBuffer,
  generateExcelBuffer,
} from '../server/reports/excelExportService';
import { encryptBackupSnapshot } from '../server/phase08/phase08Crypto';
import { hashPassword } from '../server/crypto';
import { performFourLayerLogin, seedLegacyTestUser } from './testAuthHelper';

interface ApiResp {
  status: number;
  body: any;
  cookies: Record<string, string>;
}

function mergeCookies(existing: Record<string, string>, rawSetCookies: string[] | undefined) {
  const out = { ...existing };
  for (const entry of rawSetCookies || []) {
    const pair = entry.split(';')[0] || '';
    const idx = pair.indexOf('=');
    if (idx > 0) {
      out[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
    }
  }
  return out;
}

async function reqJson(
  baseUrl: string,
  method: string,
  urlPath: string,
  payload?: Record<string, unknown>,
  cookies: Record<string, string> = {}
): Promise<ApiResp> {
  const headers: Record<string, string> = {
    'User-Agent': 'SL003-Security-Test/1.0',
  };
  if (payload !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const cookiePairs = Object.entries(cookies).map(([k, v]) => `${k}=${v}`);
  if (cookiePairs.length > 0) {
    headers.Cookie = cookiePairs.join('; ');
  }
  if (cookies.mun_csrf && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method.toUpperCase())) {
    headers['X-CSRF-Token'] = cookies.mun_csrf;
  }

  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  const body = await res.json().catch(() => null);
  const setCookies =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [];
  return {
    status: res.status,
    body,
    cookies: mergeCookies(cookies, setCookies),
  };
}

function startHarness() {
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const financeStore = new FinanceStore(securityStore, phase03Store, erpStore);
  seedTestFixtures({ phase03Store, erpStore, financeStore });
  const app = createApp(securityStore, {
    phase03Store,
    erpStore,
    financeStore,
    enableRateLimit: false,
  });
  const server = http.createServer(app);
  return { securityStore, phase03Store, erpStore, financeStore, server };
}

test('SL-003 (AUD-P0-01 & AUD-P1-05): Mobile OTP send requires staff auth, enforces target cooldown, and verify-mobile binds OTP target phone', async () => {
  const { securityStore, erpStore, server } = startHarness();
  await new Promise<void>((r) => server.listen(0, r));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // 1. AUD-P1-05: Unauthenticated /api/auth/mobile-otp/send is rejected with 401
    const unauthSend = await reqJson(baseUrl, 'POST', '/api/auth/mobile-otp/send', {
      mobile: '9811112222',
    });
    assert.equal(unauthSend.status, 401);

    // 2. AUD-P1-05: CUSTOMER role is blocked (403) from internal /api/auth/mobile-otp/send
    const custSeeded = seedLegacyTestUser(securityStore, {
      role: 'CUSTOMER',
      fullName: 'Portal Customer',
      mobile: '9800001122',
      email: 'portal.cust@test.local',
      password: 'CustPass#2026!',
    });
    const custLogin = await performFourLayerLogin(
      baseUrl,
      securityStore,
      custSeeded.userId,
      custSeeded.password
    );
    const custSendBlocked = await reqJson(
      baseUrl,
      'POST',
      '/api/auth/mobile-otp/send',
      { mobile: '9800001122' },
      custLogin.cookies
    );
    assert.equal(custSendBlocked.status, 403);

    const mgrLogin = await performFourLayerLogin(
      baseUrl,
      securityStore,
      'MC2627110002',
      'Manager@2026!'
    );

    // Invalid phone number rejected cleanly (422)
    const badPhone = await reqJson(
      baseUrl,
      'POST',
      '/api/auth/mobile-otp/send',
      { mobile: 'invalid-phone-xyz' },
      mgrLogin.cookies
    );
    assert.equal(badPhone.status, 422);

    // Valid authenticated manager send succeeds & repeat for same mobile hits 429 cooldown
    const phoneA = '9811110001';
    const phoneB = '9822220002';
    const sendA1 = await reqJson(
      baseUrl,
      'POST',
      '/api/auth/mobile-otp/send',
      { mobile: phoneA },
      mgrLogin.cookies
    );
    assert.equal(sendA1.status, 200);
    assert.ok(sendA1.body.data.challengeId);

    const rapidRepeatA = await reqJson(
      baseUrl,
      'POST',
      '/api/auth/mobile-otp/send',
      { mobile: `+91 ${phoneA}` },
      mgrLogin.cookies
    );
    assert.equal(rapidRepeatA.status, 429);

    // Verify OTP for phoneA -> obtain verificationToken bound to phoneA
    const verifyA = await reqJson(
      baseUrl,
      'POST',
      '/api/auth/verify-otp',
      {
        challengeId: sendA1.body.data.challengeId,
        otp: sendA1.body.data.sandboxOtpPreview,
      },
      mgrLogin.cookies
    );
    assert.equal(verifyA.status, 200);
    const tokenForPhoneA = verifyA.body.data.verificationToken;

    // Seed customer with phoneB
    const customerB = erpStore.customers[0];
    assert.ok(customerB);
    customerB.mobile = phoneB;
    customerB.whatsapp = phoneB;
    customerB.mobileOtpVerifiedAt = undefined;
    customerB.verificationStatus = 'Unverified';

    // 3. AUD-P0-01: Negative tests — token issued for phoneA MUST NOT verify customerB's phoneB or set newMobile=phoneB
    const mismatchVerifyExisting = await reqJson(
      baseUrl,
      'POST',
      `/api/erp/customers/${customerB.customerId}/verify-mobile`,
      { verificationToken: tokenForPhoneA },
      mgrLogin.cookies
    );
    assert.equal(mismatchVerifyExisting.status, 422);

    const mismatchSetNewMobile = await reqJson(
      baseUrl,
      'POST',
      `/api/erp/customers/${customerB.customerId}/verify-mobile`,
      { newMobile: '9833330003', verificationToken: tokenForPhoneA },
      mgrLogin.cookies
    );
    assert.equal(mismatchSetNewMobile.status, 422);
    assert.equal(customerB.mobile, phoneB);

    // Positive test — token issued for phoneA succeeds when updating customerB.mobile to phoneA
    const validUpdate = await reqJson(
      baseUrl,
      'POST',
      `/api/erp/customers/${customerB.customerId}/verify-mobile`,
      { newMobile: phoneA, verificationToken: tokenForPhoneA },
      mgrLogin.cookies
    );
    assert.equal(validUpdate.status, 200);
    assert.equal(validUpdate.body.data.mobile, phoneA);
    assert.ok(validUpdate.body.data.mobileOtpVerifiedAt);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('SL-003 (AUD-P0-02): /totp/setup and /totp/disable require step-up auth and never wipe active TOTP before confirmation', async () => {
  const { securityStore, server } = startHarness();
  await new Promise<void>((r) => server.listen(0, r));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminLogin = await performFourLayerLogin(
      baseUrl,
      securityStore,
      'MC2627110001',
      '8101352105'
    );
    // Under Gate B login (SMS OTP -> Dashboard), enroll optional TOTP first before testing TOTP reset protection
    const initialSetup = await reqJson(baseUrl, 'POST', '/api/auth/totp/setup', {}, adminLogin.cookies);
    assert.equal(initialSetup.status, 200);
    const initialTotp = new OTPAuth.TOTP({
      issuer: 'MUN COMPUTER',
      label: 'MC2627110001',
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(String(initialSetup.body.data.manualSecret)),
    });
    const initialConfirm = await reqJson(
      baseUrl,
      'POST',
      '/api/auth/totp/confirm-setup',
      { code: initialTotp.generate() },
      adminLogin.cookies
    );
    assert.equal(initialConfirm.status, 200);

    const adminUser = securityStore.findUserByUserId('MC2627110001')!;
    assert.equal(adminUser.totpEnabled, true);
    const originalSecretEnc = adminUser.totpSecretEncrypted;
    assert.ok(originalSecretEnc);

    // Simulate expired step-up window (session older than 10 minutes)
    const activeSess = Array.from(securityStore.sessions.values()).find(
      (s) => s.userId === 'MC2627110001' && s.status === 'ACTIVE'
    )!;
    activeSess.reauthenticatedUntil = Date.now() - 60_000;

    // Stale session without currentPassword/totpCode MUST be rejected with 403 and keep active TOTP intact
    const staleSetup = await reqJson(baseUrl, 'POST', '/api/auth/totp/setup', {}, adminLogin.cookies);
    assert.equal(staleSetup.status, 403);
    assert.equal(adminUser.totpEnabled, true);
    assert.equal(adminUser.totpSecretEncrypted, originalSecretEnc);

    const staleDisable = await reqJson(baseUrl, 'POST', '/api/auth/totp/disable', {}, adminLogin.cookies);
    assert.equal(staleDisable.status, 403);
    assert.equal(adminUser.totpEnabled, true);

    // Wrong currentPassword rejected (401)
    const badPwdSetup = await reqJson(
      baseUrl,
      'POST',
      '/api/auth/totp/setup',
      { currentPassword: 'WrongPassword#99' },
      adminLogin.cookies
    );
    assert.equal(badPwdSetup.status, 401);
    assert.equal(adminUser.totpEnabled, true);

    // Valid currentPassword stages pendingTotpSecretEncrypted WITHOUT wiping active TOTP!
    const validSetup = await reqJson(
      baseUrl,
      'POST',
      '/api/auth/totp/setup',
      { currentPassword: '8101352105_Rotated#26' },
      adminLogin.cookies
    );
    assert.equal(validSetup.status, 200);
    const pendingSecret = String(validSetup.body.data.manualSecret);
    assert.ok(pendingSecret.length >= 16);
    assert.equal(adminUser.totpEnabled, true, 'Active TOTP must stay enabled during pending setup');
    assert.equal(
      adminUser.totpSecretEncrypted,
      originalSecretEnc,
      'Active TOTP secret must remain intact until confirm-setup succeeds'
    );
    assert.ok(adminUser.pendingTotpSecretEncrypted);

    // Confirming with the new secret promotes it and clears pendingTotpSecretEncrypted
    const newTotp = new OTPAuth.TOTP({
      issuer: 'MUN COMPUTER',
      label: adminUser.userId,
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(pendingSecret),
    });
    const confirmRes = await reqJson(
      baseUrl,
      'POST',
      '/api/auth/totp/confirm-setup',
      { code: newTotp.generate() },
      adminLogin.cookies
    );
    assert.equal(confirmRes.status, 200);
    assert.equal(adminUser.totpEnabled, true);
    assert.equal(adminUser.pendingTotpSecretEncrypted, undefined);
    assert.equal(decryptTotpSecret(adminUser.totpSecretEncrypted!, adminUser.userId), pendingSecret);

    // Disabling with valid currentPassword succeeds
    const validDisable = await reqJson(
      baseUrl,
      'POST',
      '/api/auth/totp/disable',
      { currentPassword: '8101352105_Rotated#26' },
      adminLogin.cookies
    );
    assert.equal(validDisable.status, 200);
    assert.equal(adminUser.totpEnabled, false);
    assert.equal(adminUser.totpSecretEncrypted, undefined);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('SL-003 (AUD-P0-03): Master settings reject XSS payment QR URLs, malicious templates, and prototype keys', async () => {
  const { securityStore, server } = startHarness();
  await new Promise<void>((r) => server.listen(0, r));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // Unit verification of QR URL sanitizer
    assert.equal(sanitizePaymentQrImageUrl('javascript:alert(1)'), '');
    assert.equal(sanitizePaymentQrImageUrl('vbscript:msgbox(1)'), '');
    assert.equal(sanitizePaymentQrImageUrl('data:image/svg+xml;base64,PHN2Zz4='), '');
    assert.equal(sanitizePaymentQrImageUrl('data:text/html,<script>alert(1)</script>'), '');
    assert.equal(sanitizePaymentQrImageUrl('//evil.example/qr.png'), '');
    assert.equal(sanitizePaymentQrImageUrl('http://insecure.example/qr.png'), '');
    assert.equal(sanitizePaymentQrImageUrl('/assets/qr.png'), '/assets/qr.png');
    assert.equal(sanitizePaymentQrImageUrl('https://cdn.muncomputer.org/qr.png'), 'https://cdn.muncomputer.org/qr.png');
    assert.equal(sanitizePaymentQrImageUrl('data:image/png;base64,iVBORw0KGgo='), 'data:image/png;base64,iVBORw0KGgo=');

    const qrEval = evaluatePaymentQrRenderState(
      {
        upiEnabled: true,
        qrType: 'Static QR',
        qrOnReceipt: true,
        staticQrPreviewUrl: 'javascript:alert(document.cookie)',
        upiId: '',
      },
      { context: 'receipt', balanceDue: 100 }
    );
    assert.equal(qrEval.shouldRender, false);
    assert.equal(qrEval.staticQrUrl, '');

    const adminLogin = await performFourLayerLogin(
      baseUrl,
      securityStore,
      'MC2627110001',
      '8101352105'
    );

    // Reject javascript: staticQrPreviewUrl on API
    const badQr = await reqJson(
      baseUrl,
      'PUT',
      '/api/master-settings/payment-qr',
      {
        upiEnabled: true,
        qrType: 'Static QR',
        staticQrPreviewUrl: 'javascript:alert(1)',
      },
      adminLogin.cookies
    );
    assert.equal(badQr.status, 422);

    // Reject SVG XSS payload on API
    const badSvgQr = await reqJson(
      baseUrl,
      'PUT',
      '/api/master-settings/payment-qr',
      {
        upiEnabled: true,
        qrType: 'Static QR',
        staticQrPreviewUrl: 'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+',
      },
      adminLogin.cookies
    );
    assert.equal(badSvgQr.status, 422);

    // Valid PNG data URI accepted
    const goodQr = await reqJson(
      baseUrl,
      'PUT',
      '/api/master-settings/payment-qr',
      {
        upiEnabled: true,
        qrType: 'Static QR',
        qrOnReceipt: true,
        staticQrPreviewUrl: 'data:image/png;base64,iVBORw0KGgo=',
      },
      adminLogin.cookies
    );
    assert.equal(goodQr.status, 200);

    // Notifications rejects invalid eventKey and strips HTML tags
    const badTpl = await reqJson(
      baseUrl,
      'PUT',
      '/api/master-settings/notifications',
      {
        templates: [{ eventKey: 'UNKNOWN_EVENT', body: '<script>alert(1)</script>' }],
      },
      adminLogin.cookies
    );
    assert.equal(badTpl.status, 422);

    const sanitizedTpl = await reqJson(
      baseUrl,
      'PUT',
      '/api/master-settings/notifications',
      {
        templates: [
          {
            eventKey: 'PAYMENT_RECEIVED',
            eventLabel: 'Payment Received',
            smsEnabled: true,
            emailEnabled: false,
            whatsappEnabled: false,
            dashboardEnabled: true,
            subject: '<b>Paid</b>',
            body: '<script>alert(1)</script>Thank you',
          },
        ],
      },
      adminLogin.cookies
    );
    assert.equal(sanitizedTpl.status, 200);
    assert.equal(String(sanitizedTpl.body.data[0].body).includes('<script>'), false);

    // Dashboard preferences blocks prototype key lookup
    const protoPref = await reqJson(
      baseUrl,
      'PUT',
      '/api/master-settings/dashboard-preferences',
      { role: 'toString', enabledWidgets: ['w1'] },
      adminLogin.cookies
    );
    assert.equal(protoPref.status, 422);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('SL-003 (AUD-P2-03 & AUD-P2-04): CSV/Excel exports neutralize formulas across all sheets & staging/preview backups fail closed without key', async () => {
  // 1. AUD-P2-03: Server Excel & CSV formula neutralization across Summary, Report Data, Pivot, Charts
  const ds: any = {
    reportKey: '=CMD()',
    title: '+maliciousTitle',
    subtitle: 'Safe subtitle',
    financialYear: '2026-27',
    dateRangeLabel: '@TODAY',
    generatedAt: '2026-12-10T10:00:00Z',
    generatedBy: 'MC2627110001',
    totalRowsBeforeLimit: 1,
    columns: [
      { key: 'name', label: 'Customer Name', type: 'string' },
      { key: 'note', label: '+InjectionHeader', type: 'string' },
      { key: 'fee', label: 'Fee', type: 'currency' },
    ],
    rows: [
      {
        name: '=HYPERLINK("http://evil.com","Click")',
        note: '  =1+1',
        fee: 250,
      },
    ],
    totals: { fee: 250 },
    summaryCards: [{ label: '@Card', value: '=2+2', note: '-note' }],
    notes: ['=EVIL_NOTE()'],
  };
  const company: any = {
    companyName: '=CompanyEvil',
    addressLine: 'Main Road',
    mobile: '+919999999999',
  };

  const csvText = generateCsvBuffer(ds).toString('utf8');
  assert.ok(csvText.includes("'=HYPERLINK"), 'CSV row cell must prefix formula trigger');
  assert.ok(csvText.includes("'  =1+1"), 'CSV leading-space formula trigger must be prefixed');

  const xlsxBuf = await generateExcelBuffer(ds, company);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(xlsxBuf as any);
  const summaryWs = wb.getWorksheet('Executive Summary')!;
  const pivotWs = wb.getWorksheet('Pivot Ready Data')!;
  const dataWs = wb.getWorksheet('Report Data')!;

  assert.equal(String(summaryWs.getCell('B2').value).startsWith("'="), true);
  assert.equal(String(dataWs.getCell('A5').value).startsWith("'="), true);
  assert.equal(dataWs.getCell('C5').value, 250);
  assert.equal(String(pivotWs.getCell('A2').value).startsWith("'="), true);
  assert.equal(String(pivotWs.getCell('C2').value).startsWith("'="), true);

  // 2. AUD-P2-04: Staging and Preview throw when no backup encryption secret is configured
  const keysToSave = ['APP_ENV', 'VERCEL_ENV', 'NODE_ENV', 'NODE_TEST_CONTEXT', 'BACKUP_MASTER_KEY', 'JWT_SECRET', 'SESSION_SECRET'] as const;
  const saved: Record<string, string | undefined> = {};
  for (const k of keysToSave) saved[k] = process.env[k];
  try {
    delete process.env.BACKUP_MASTER_KEY;
    delete process.env.JWT_SECRET;
    delete process.env.SESSION_SECRET;

    process.env.APP_ENV = 'staging';
    delete process.env.VERCEL_ENV;
    assert.throws(
      () => encryptBackupSnapshot(JSON.stringify({ ok: true }), 'v1'),
      /staging backup encryption secret is missing/i
    );

    delete process.env.APP_ENV;
    process.env.VERCEL_ENV = 'preview';
    assert.throws(
      () => encryptBackupSnapshot(JSON.stringify({ ok: true }), 'v1'),
      /preview backup encryption secret is missing/i
    );

    process.env.BACKUP_MASTER_KEY = 'configured-staging-key-material-2026';
    const sealed = encryptBackupSnapshot(JSON.stringify({ ok: true }), 'v1');
    assert.equal(sealed.envelope.encryptionAlgo, 'AES-256-GCM');
  } finally {
    for (const k of keysToSave) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});
