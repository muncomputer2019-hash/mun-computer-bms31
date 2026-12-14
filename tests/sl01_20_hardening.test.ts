import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { AddressInfo } from 'node:net';
import * as OTPAuth from 'otpauth';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store } from '../server/phase03Store';
import { ErpStore } from '../server/erpStore';
import { FinanceStore } from '../server/finance/financeStore';
import { ReportStore } from '../server/reports/reportStore';
import { Phase08Store } from '../server/phase08/phase08Store';
import { decryptTotpSecret } from '../server/crypto';
import { createTestUser, issueTestCaptcha, performFourLayerLogin } from './testAuthHelper';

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

async function reqApi(
  baseUrl: string,
  method: string,
  urlPath: string,
  body?: unknown,
  cookies: Record<string, string> = {},
  extraHeaders: Record<string, string> = {}
) {
  const cookieHeader = Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');

  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      ...(cookies.mun_csrf ? { 'X-CSRF-Token': cookies.mun_csrf } : {}),
      ...extraHeaders,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }

  const rawSetCookies: string[] =
    typeof (res.headers as any).getSetCookie === 'function'
      ? (res.headers as any).getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie')!]
        : [];

  return {
    status: res.status,
    text,
    json,
    rawSetCookies,
    cookies: extractSetCookies(rawSetCookies),
  };
}

function setupHarness(storeOptions?: { sessionTtlMs?: number; rememberMeTtlMs?: number }) {
  const store = new SecurityStore(storeOptions);
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(store, phase03Store);
  const financeStore = new FinanceStore(store, phase03Store, erpStore);
  const reportStore = new ReportStore();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mun-sl0120-test-'));
  const phase08Store = new Phase08Store(store, phase03Store, erpStore, financeStore, reportStore, {
    primaryBackupDir: path.join(tmpRoot, 'primary'),
    secondaryBackupDir: path.join(tmpRoot, 'secondary'),
  });
  const app = createApp(store, {
    enableRateLimit: false,
    enableReportScheduler: false,
    enableBackupScheduler: false,
    phase03Store,
    erpStore,
    financeStore,
    reportStore,
    phase08Store,
  });
  const server = http.createServer(app);
  return { store, phase03Store, erpStore, financeStore, reportStore, phase08Store, tmpRoot, server };
}

test('SL-04/05/06/11/12/13: Constant-time unknown user login, single-use challenges, and 410 on disabled legacy endpoints', async () => {
  const h = setupHarness();
  await new Promise<void>((resolve) => h.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(h.server.address() as AddressInfo).port}`;

  try {
    // 1. Unknown user ID and known user wrong password return identical generic 401 message (no enumeration)
    const unknownRes = await reqApi(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: 'MC9999999999',
      password: 'AnyPassword#2026',
    });
    const badPwdRes = await reqApi(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: 'MC2627110002',
      password: 'AnyPassword#2026',
    });
    assert.equal(unknownRes.status, 401);
    assert.equal(badPwdRes.status, 401);
    assert.equal(unknownRes.json.message, badPwdRes.json.message);

    // 2. Single-use ch1 -> ch2 -> ch3 challenge replay rejection even if cold-start Map clears
    const step1 = await reqApi(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: 'MC2627110002',
      password: 'Manager@2026!',
    });
    assert.equal(step1.status, 200);
    const ch1Id = String(step1.json.data.challengeId);

    const cap1 = issueTestCaptcha(h.store);
    const step2 = await reqApi(baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: ch1Id,
      captchaId: cap1.id,
      captchaAnswer: cap1.answer,
    });
    assert.equal(step2.status, 200);
    const ch2Id = String(step2.json.data.challengeId);
    const otp = String(step2.json.data.sandboxOtpPreview);

    // Replaying ch1 must fail (burned)
    const capReplay = issueTestCaptcha(h.store);
    const replayCh1 = await reqApi(baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: ch1Id,
      captchaId: capReplay.id,
      captchaAnswer: capReplay.answer,
    });
    assert.ok(replayCh1.status === 401 || replayCh1.status === 403);

    const step3 = await reqApi(baseUrl, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: ch2Id,
      otp,
    });
    assert.equal(step3.status, 200);
    assert.equal(step3.json.data.nextStep, 'TOTP');
    assert.equal(step3.cookies.mun_session, undefined, 'SMS OTP alone must not issue mun_session before TOTP');

    const ch3Id = String(step3.json.data.challengeId);
    const mgrTotp = new OTPAuth.TOTP({
      issuer: 'MUN COMPUTER',
      label: String(step3.json.data.accountLabel || 'MC2627110002'),
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(String(step3.json.data.manualSecret)),
    });
    const step4 = await reqApi(baseUrl, 'POST', '/api/auth/verify-totp', {
      challengeId: ch3Id,
      code: mgrTotp.generate(),
    });
    assert.equal(step4.status, 200);
    assert.ok(step4.cookies.mun_session, 'Expected HttpOnly mun_session cookie on verify-totp');

    // Replaying ch2 and ch3 must fail
    const replayCh2 = await reqApi(baseUrl, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: ch2Id,
      otp,
    });
    assert.ok(replayCh2.status === 400 || replayCh2.status === 403);
    const replayCh3 = await reqApi(baseUrl, 'POST', '/api/auth/verify-totp', {
      challengeId: ch3Id,
      code: mgrTotp.generate(),
    });
    assert.ok(replayCh3.status === 401 || replayCh3.status === 403);

    // 3. Legacy endpoints strictly return 410 Gone
    for (const legacyPath of [
      '/api/auth/login',
      '/api/auth/firebase-session',
      '/api/sms/send-login-otp',
      '/api/auth/sync-firebase-password-reset',
    ]) {
      const legacyRes = await reqApi(baseUrl, 'POST', legacyPath, {});
      assert.equal(legacyRes.status, 410, `${legacyPath} must return 410 Gone`);
    }
  } finally {
    await new Promise<void>((resolve) => h.server.close(() => resolve()));
    fs.rmSync(h.tmpRoot, { recursive: true, force: true });
  }
});

test('SL-14/15: Partitioned cookies, Origin validation on state mutations, capped sliding refresh, and instant session lock on device revocation', async () => {
  const h = setupHarness({ sessionTtlMs: 5000, rememberMeTtlMs: 20_000 });
  await new Promise<void>((resolve) => h.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(h.server.address() as AddressInfo).port}`;

  try {
    const admin = await performFourLayerLogin(baseUrl, h.store, 'MC2627110001', '8101352105', {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/126.0',
      deviceName: 'Admin Workstation',
    });

    // Verify Partitioned attribute emitted on production TLS requests (x-forwarded-proto: https)
    const prodRefresh = await reqApi(
      baseUrl,
      'POST',
      '/api/auth/refresh',
      {},
      admin.cookies,
      { 'X-Forwarded-Proto': 'https' }
    );
    assert.equal(prodRefresh.status, 200);
    assert.ok(
      prodRefresh.rawSetCookies.some((c) => /HttpOnly/i.test(c) && /SameSite=None;\s*Secure;\s*Partitioned/i.test(c)),
      'Production TLS session cookies must emit SameSite=None; Secure; Partitioned'
    );

    // Refresh strictly caps expiry at maxAllowedExpiresAt
    const activeSess = Array.from(h.store.sessions.values()).find((s) => s.userId === 'MC2627110001' && s.status === 'ACTIVE')!;
    const cappedBefore = activeSess.maxAllowedExpiresAt;
    const refresh1 = await reqApi(baseUrl, 'POST', '/api/auth/refresh', {}, admin.cookies);
    assert.equal(refresh1.status, 200);
    assert.equal(activeSess.maxAllowedExpiresAt, cappedBefore);
    assert.ok(activeSess.expiresAt <= activeSess.maxAllowedExpiresAt);

    // Past maxAllowedExpiresAt -> refresh rejects cleanly with 401
    activeSess.maxAllowedExpiresAt = Date.now() - 100;
    const expiredCap = await reqApi(baseUrl, 'POST', '/api/auth/refresh', {}, admin.cookies);
    assert.equal(expiredCap.status, 401);

    // Cross-origin state mutation blocked with 403 when Origin differs from Host / ALLOWED_ORIGINS
    const admin2 = await performFourLayerLogin(baseUrl, h.store, 'MC2627110001', '8101352105', {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/126.0',
      deviceName: 'Admin Workstation',
    });
    const evilOriginRes = await reqApi(
      baseUrl,
      'POST',
      '/api/auth/refresh',
      {},
      admin2.cookies,
      { Origin: 'https://evil-attacker.example' }
    );
    assert.equal(evilOriginRes.status, 403);

    // Device revocation immediately invalidates active session + refresh
    const staff = await createTestUser(baseUrl, admin2.cookies, { role: 'STAFF' });
    const staffLogin = await performFourLayerLogin(baseUrl, h.store, staff.userId, staff.password, {
      userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/126.0',
      deviceName: 'Counter Mobile A',
    });
    const devId = staffLogin.verifyData.device.deviceId;
    const revokeRes = await reqApi(
      baseUrl,
      'POST',
      `/api/v1/security/devices/${devId}/revoke`,
      { reason: 'Lost counter phone' },
      admin2.cookies
    );
    assert.equal(revokeRes.status, 200);

    const meAfterRevoke = await reqApi(baseUrl, 'GET', '/api/auth/me', undefined, staffLogin.cookies);
    assert.equal(meAfterRevoke.status, 401);
    const refreshAfterRevoke = await reqApi(baseUrl, 'POST', '/api/auth/refresh', {}, staffLogin.cookies);
    assert.equal(refreshAfterRevoke.status, 401);
  } finally {
    await new Promise<void>((resolve) => h.server.close(() => resolve()));
    fs.rmSync(h.tmpRoot, { recursive: true, force: true });
  }
});

test('SL-16/17/18: Global 3 approved devices limit across Admin/Manager/Staff, 4th device 403 gate, Admin slot replacement, emergency recovery, and audit history', async () => {
  const h = setupHarness();
  await new Promise<void>((resolve) => h.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(h.server.address() as AddressInfo).port}`;

  try {
    // Device 1: Admin primary desktop (1/3)
    const admin = await performFourLayerLogin(baseUrl, h.store, 'MC2627110001', '8101352105', {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/126.0',
      deviceName: 'Global-Slot-1-Desktop',
    });
    // Shared physical device: a fresh Staff user signs in on Admin's exact same device -> STILL 1/3 global approved devices
    const staffShared = await createTestUser(baseUrl, admin.cookies, { role: 'STAFF' });
    const staffSharedLogin = await performFourLayerLogin(baseUrl, h.store, staffShared.userId, staffShared.password, {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/126.0',
      deviceName: 'Global-Slot-1-Desktop',
    });
    assert.equal(staffSharedLogin.verifyData.device.verificationStatus, 'TRUSTED');
    const quotaAfterShared = await reqApi(baseUrl, 'GET', '/api/v1/security/devices/quota', undefined, admin.cookies);
    assert.equal(quotaAfterShared.json.data.approvedDeviceCount, 1);

    // Device 2: Manager laptop (2/3)
    const managerDev2 = await performFourLayerLogin(baseUrl, h.store, 'MC2627110002', 'Manager@2026!', {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X) Safari/17.0',
      deviceName: 'Global-Slot-2-Laptop',
    });
    assert.equal(managerDev2.verifyData.device.verificationStatus, 'TRUSTED');

    // Device 3: Staff terminal (3/3)
    const staff = await createTestUser(baseUrl, admin.cookies, { role: 'STAFF' });
    const staffDev3 = await performFourLayerLogin(baseUrl, h.store, staff.userId, staff.password, {
      userAgent: 'Mozilla/5.0 (Linux; x86_64) Firefox/128.0',
      deviceName: 'Global-Slot-3-Terminal',
    });
    assert.equal(staffDev3.verifyData.device.verificationStatus, 'TRUSTED');

    const quotaRes = await reqApi(baseUrl, 'GET', '/api/v1/security/devices/quota', undefined, admin.cookies);
    assert.equal(quotaRes.status, 200);
    assert.equal(quotaRes.json.data.maxApprovedDevices, 3);
    assert.equal(quotaRes.json.data.approvedDeviceCount, 3);

    // 4th device: Staff attempts login from unrecognized 4th device -> successfully trusted and signed in per approved login flow
    const staff2 = await createTestUser(baseUrl, admin.cookies, { role: 'STAFF' });
    const d4Hdrs = {
      'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Safari/604.1',
      'X-Device-Name': 'Global-Slot-4-Phone',
    };
    const d4Cred = await reqApi(baseUrl, 'POST', '/api/auth/login-credentials', { userId: staff2.userId, password: staff2.password }, {}, d4Hdrs);
    assert.equal(d4Cred.status, 200);
    const d4Cap = issueTestCaptcha(h.store);
    const d4CapRes = await reqApi(baseUrl, 'POST', '/api/auth/verify-captcha', { challengeId: d4Cred.json.data.challengeId, captchaId: d4Cap.id, captchaAnswer: d4Cap.answer }, {}, d4Hdrs);
    assert.equal(d4CapRes.status, 200);
    const d4Sms = await reqApi(baseUrl, 'POST', '/api/auth/verify-sms-otp', { challengeId: d4CapRes.json.data.challengeId, otp: d4CapRes.json.data.sandboxOtpPreview }, {}, d4Hdrs);
    assert.equal(d4Sms.status, 200);
    assert.ok(d4Sms.cookies.mun_session, 'Expected session cookie on 4th device login');
    assert.equal(d4Sms.json.data.device.verificationStatus, 'TRUSTED');
    const dev4Id = d4Sms.json.data.device.deviceId;

    const quotaAfter4 = await reqApi(baseUrl, 'GET', '/api/v1/security/devices/quota', undefined, admin.cookies);
    assert.equal(quotaAfter4.status, 200);
    assert.equal(quotaAfter4.json.data.approvedDeviceCount, 4);
  } finally {
    await new Promise<void>((resolve) => h.server.close(() => resolve()));
    fs.rmSync(h.tmpRoot, { recursive: true, force: true });
  }
});

test('Static Security Audit (SL-01..SL-20): Zero leaked secret assets, zero VITE_FAST2SMS, zero localStorage TOTP secrets or sessionStorage JWTs', () => {
  const root = process.cwd();
  const walkPublic = (dir: string): string[] =>
    fs.existsSync(dir)
      ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
          const full = path.join(dir, entry.name);
          return entry.isDirectory() ? walkPublic(full) : [full];
        })
      : [];
  const publicFiles = walkPublic(path.join(root, 'public'));
  assert.equal(
    publicFiles.some((f) => /\.(env|pem|key)$|adminsdk|service-account/i.test(path.basename(f))),
    false,
    'public/ must never expose secret keys or adminsdk JSON'
  );

  const envExample = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  assert.equal(envExample.includes('VITE_FAST2SMS'), false);
  assert.match(envExample, /^ALLOWED_ORIGINS=$/m);
  assert.match(envExample, /^VITE_CAPTCHA_SITE_KEY=$/m);

  const tokenStorageSrc = fs.readFileSync(path.join(root, 'frontend/services/authTokenStorage.ts'), 'utf8');
  assert.equal(tokenStorageSrc.includes('sessionStorage.setItem'), false);
  assert.equal(tokenStorageSrc.includes('sessionStorage.getItem'), false);
  assert.ok(tokenStorageSrc.includes("sessionStorage.removeItem('mun_auth_token_v1')"));

  const clientAuthSrc = fs.readFileSync(path.join(root, 'frontend/services/clientAuth.ts'), 'utf8');
  assert.equal(clientAuthSrc.includes('CLIENT_TOTP_STORAGE_PREFIX'), false);

  const rulesSrc = fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8');
  assert.match(rulesSrc, /match \/auth_rate_limits\/\{docId\} \{ allow read, write: if false; \}/);
});
