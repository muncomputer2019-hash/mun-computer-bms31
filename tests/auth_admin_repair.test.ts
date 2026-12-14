import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import * as OTPAuth from 'otpauth';
import { createApp } from '../server/app.js';
import { AnnapurnaStore } from '../server/annapurnaStore.js';
import { CscStore } from '../server/cscStore.js';
import { decryptTotpSecret } from '../server/crypto.js';
import { ErpStore } from '../server/erpStore.js';
import { FinanceStore } from '../server/finance/financeStore.js';
import { Phase03Store } from '../server/phase03Store.js';
import { Phase08Store } from '../server/phase08/phase08Store.js';
import { QaStore } from '../server/phase09/qaStore.js';
import { ReportStore } from '../server/reports/reportStore.js';
import { SecurityStore } from '../server/securityStore.js';
import { issueTestCaptcha, performFourLayerLogin, seedLegacyTestUser } from './testAuthHelper.js';

const ADMIN_CANONICAL_ID = 'MC2627110001';
const ADMIN_DEFAULT_PWD = '8101352105';
const ADMIN_UID = 'Tdzhlv7hycUNYItrcI9G0nAWf112';

async function withAdminTestServer(
  fn: (ctx: {
    baseUrl: string;
    store: SecurityStore;
    phase08Store: Phase08Store;
  }) => Promise<void>
): Promise<void> {
  const store = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(store, phase03Store);
  const financeStore = new FinanceStore(store, phase03Store, erpStore);
  const reportStore = new ReportStore();
  const cscStore = new CscStore();
  const annapurnaStore = new AnnapurnaStore();
  const phase08Store = new Phase08Store(store, phase03Store, erpStore, financeStore, reportStore);
  const qaStore = new QaStore();

  const app = createApp(store, {
    enableRateLimit: false,
    enableReportScheduler: false,
    enableBackupScheduler: false,
    phase03Store,
    erpStore,
    financeStore,
    reportStore,
    cscStore,
    annapurnaStore,
    phase08Store,
    qaStore,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await fn({ baseUrl, store, phase08Store });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function httpJson(
  baseUrl: string,
  method: string,
  route: string,
  body?: unknown,
  cookies: Record<string, string> = {},
  extraHeaders: Record<string, string> = {}
): Promise<{
  status: number;
  body: any;
  cookies: Record<string, string>;
  rawSetCookies: string[];
}> {
  const cookieHeader = Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      'User-Agent': 'MunAdminRepairVerifier/1.0',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      ...(cookies.mun_csrf ? { 'X-CSRF-Token': cookies.mun_csrf } : {}),
      ...extraHeaders,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // non-json response
  }
  const rawSetCookies: string[] =
    typeof (res.headers as any).getSetCookie === 'function'
      ? (res.headers as any).getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie')!]
        : [];
  const nextCookies: Record<string, string> = {};
  for (const entry of rawSetCookies) {
    const first = entry.split(';')[0];
    const eqIdx = first.indexOf('=');
    if (eqIdx > -1) {
      nextCookies[first.slice(0, eqIdx).trim()] = decodeURIComponent(first.slice(eqIdx + 1).trim());
    }
  }
  return {
    status: res.status,
    body: parsed,
    cookies: nextCookies,
    rawSetCookies,
  };
}

test('AUTH-01 Admin Identity, Aliases, Password Failures, Lockout & Non-Reset Invariant', async () => {
  await withAdminTestServer(async ({ baseUrl, store }) => {
    const admin = store.findUserByUserId(ADMIN_CANONICAL_ID)!;
    assert.ok(admin);
    assert.equal(admin.userId, ADMIN_CANONICAL_ID);
    assert.equal(admin.firebaseUid, ADMIN_UID);
    assert.equal(admin.role, 'ADMIN');
    assert.equal(store.isMasterAdminUser(admin), true);

    const initialPasswordHash = admin.passwordHash;
    const initialTotpSecret = admin.totpSecretEncrypted;

    // Correct password succeeds across canonical ID & all supported Admin aliases
    for (const identifier of [
      'MC2627110001',
      'mc2627110001',
      'MC262711001',
      'sarminakhatun482@gmail.com',
      '9735407045',
    ]) {
      const okCred = await httpJson(baseUrl, 'POST', '/api/auth/login-credentials', {
        userId: identifier,
        password: ADMIN_DEFAULT_PWD,
      });
      assert.equal(okCred.status, 200, `Expected alias ${identifier} to resolve Admin`);
      assert.equal(okCred.body.data.nextStep, 'CAPTCHA');
      assert.equal(okCred.body.data.userId, ADMIN_CANONICAL_ID);
      assert.ok(okCred.body.data.challengeId.startsWith('ch1.'));
      assert.equal(okCred.cookies.mun_session, undefined);
      assert.equal(okCred.body.data.accessToken, undefined);
    }

    // Incorrect password 1..4 returns 401; 5th locks account with 423 and preserves password/TOTP secret
    for (let i = 1; i <= 4; i++) {
      const badPwd = await httpJson(baseUrl, 'POST', '/api/auth/login-credentials', {
        userId: ADMIN_CANONICAL_ID,
        password: `WrongAdminPwd#${i}`,
      });
      assert.equal(badPwd.status, 401);
      assert.equal(badPwd.cookies.mun_session, undefined);
    }
    const fifthFail = await httpJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: ADMIN_CANONICAL_ID,
      password: 'WrongAdminPwd#5',
    });
    assert.equal(fifthFail.status, 423);
    assert.ok(admin.lockedUntil && admin.lockedUntil > Date.now());
    assert.equal(admin.failedLoginAttempts, 5);
    assert.equal(admin.passwordHash, initialPasswordHash, 'Failed attempts must NEVER reset Admin password hash');
    assert.equal(admin.totpSecretEncrypted, initialTotpSecret, 'Failed attempts must NEVER reset Admin TOTP secret');

    // Correct password while locked MUST STILL be blocked with 423 (lockout control preserved)
    const blockedWhileLocked = await httpJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: ADMIN_CANONICAL_ID,
      password: ADMIN_DEFAULT_PWD,
    });
    assert.equal(blockedWhileLocked.status, 423);
  });
});

test('AUTH-01 Admin Mandatory 4-Layer Flow: CAPTCHA Failure, SMS OTP Failure, No Session Before TOTP, TOTP Failure & Success', async () => {
  await withAdminTestServer(async ({ baseUrl, store }) => {
    // Stage 1: Credentials
    const l1 = await httpJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: ADMIN_CANONICAL_ID,
      password: ADMIN_DEFAULT_PWD,
    });
    assert.equal(l1.status, 200);
    const ch1Id = l1.body.data.challengeId;

    // Stage 2: CAPTCHA Failure -> 422 + fresh CAPTCHA, no session
    const badCap = issueTestCaptcha(store);
    const capFail = await httpJson(baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: ch1Id,
      captchaId: badCap.id,
      captchaAnswer: 'WRONG',
    });
    assert.equal(capFail.status, 422);
    assert.ok(capFail.body.data.captcha.challengeId);
    assert.equal(capFail.cookies.mun_session, undefined);

    // Stage 2: CAPTCHA Success -> advances to ch2 SMS_OTP
    const goodCap = issueTestCaptcha(store);
    const l2 = await httpJson(baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: ch1Id,
      captchaId: goodCap.id,
      captchaAnswer: goodCap.answer,
    });
    assert.equal(l2.status, 200);
    assert.equal(l2.body.data.nextStep, 'SMS_OTP');
    const ch2Id = l2.body.data.challengeId;
    const smsOtp = l2.body.data.sandboxOtpPreview;
    assert.ok(ch2Id.startsWith('ch2.') && /^\d{6}$/.test(smsOtp));

    // Cannot skip SMS OTP directly to Layer 4
    const skipSmsAttempt = await httpJson(baseUrl, 'POST', '/api/auth/verify-totp', {
      challengeId: ch2Id,
      code: '123456',
    });
    assert.equal(skipSmsAttempt.status, 403);

    // Stage 3: SMS OTP Failures -> 401 up to 5 attempts, 429 on 6th
    for (let i = 1; i <= 5; i++) {
      const otpFail = await httpJson(baseUrl, 'POST', '/api/auth/verify-sms-otp', {
        challengeId: ch2Id,
        otp: '000000',
      });
      assert.equal(otpFail.status, 401);
      assert.equal(otpFail.cookies.mun_session, undefined);
      assert.equal(otpFail.body?.data?.accessToken, undefined);
    }
    const otpLocked = await httpJson(baseUrl, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: ch2Id,
      otp: smsOtp,
    });
    assert.equal(otpLocked.status, 429);

    // Fresh login to verify SMS OTP Success advances to TOTP ONLY (no session issued!)
    const freshL1 = await httpJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: ADMIN_CANONICAL_ID,
      password: ADMIN_DEFAULT_PWD,
    });
    assert.equal(freshL1.status, 200);
    const freshCap = issueTestCaptcha(store);
    const freshL2 = await httpJson(baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: freshL1.body.data.challengeId,
      captchaId: freshCap.id,
      captchaAnswer: freshCap.answer,
    });
    assert.equal(freshL2.status, 200);

    const l3 = await httpJson(baseUrl, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: freshL2.body.data.challengeId,
      otp: freshL2.body.data.sandboxOtpPreview,
    });
    assert.equal(l3.status, 200);
    assert.equal(l3.body.data.nextStep, 'TOTP');
    assert.equal(l3.body.data.requiresSetup, true);
    assert.ok(l3.body.data.challengeId.startsWith('ch3.'));
    assert.ok(l3.body.data.manualSecret);
    assert.ok(l3.body.data.qrCodeDataUrl);

    // CRITICAL INVARIANT: SMS OTP alone MUST NOT issue authenticated session cookies or accessToken
    assert.equal(l3.cookies.mun_session, undefined, 'mun_session must NOT be set before TOTP');
    assert.equal(l3.cookies.mun_csrf, undefined, 'mun_csrf must NOT be set before TOTP');
    assert.equal(l3.body.data.accessToken, undefined, 'accessToken must NOT be returned before TOTP');
    assert.equal(l3.body.data.user, undefined, 'user payload must NOT be returned before TOTP');
    const meBeforeTotp = await httpJson(baseUrl, 'GET', '/api/auth/me', undefined, l3.cookies);
    assert.equal(meBeforeTotp.status, 401);

    const ch3Id = l3.body.data.challengeId;
    const enrolledSecret = l3.body.data.manualSecret;

    // Stage 4: TOTP Failure -> 401, does not issue session; 6th attempt -> 429
    for (let i = 1; i <= 5; i++) {
      const badTotp = await httpJson(baseUrl, 'POST', '/api/auth/verify-totp', {
        challengeId: ch3Id,
        code: '000000',
      });
      assert.equal(badTotp.status, 401);
      assert.equal(badTotp.cookies.mun_session, undefined);
      assert.equal(badTotp.body?.data?.accessToken, undefined);
    }
    const totpLocked = await httpJson(baseUrl, 'POST', '/api/auth/verify-totp', {
      challengeId: ch3Id,
      code: '000000',
    });
    assert.equal(totpLocked.status, 429);

    // Complete 4-Stage Login Success (start fresh challenge and complete all 4 layers)
    const okL1 = await httpJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: ADMIN_CANONICAL_ID,
      password: ADMIN_DEFAULT_PWD,
    });
    const okCap = issueTestCaptcha(store);
    const okL2 = await httpJson(baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: okL1.body.data.challengeId,
      captchaId: okCap.id,
      captchaAnswer: okCap.answer,
    });
    const okL3 = await httpJson(baseUrl, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: okL2.body.data.challengeId,
      otp: okL2.body.data.sandboxOtpPreview,
    });
    assert.equal(okL3.status, 200);
    assert.equal(okL3.body.data.nextStep, 'TOTP');
    assert.equal(okL3.body.data.manualSecret, enrolledSecret);

    const nowMs = Date.now();
    const totpObj = new OTPAuth.TOTP({
      issuer: 'MUN COMPUTER',
      label: okL3.body.data.accountLabel,
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(enrolledSecret),
    });
    const firstCode = totpObj.generate({ timestamp: nowMs });
    const l4 = await httpJson(baseUrl, 'POST', '/api/auth/verify-totp', {
      challengeId: okL3.body.data.challengeId,
      code: firstCode,
    });
    assert.equal(l4.status, 200);
    assert.ok(l4.cookies.mun_session);
    assert.ok(l4.cookies.mun_csrf);
    assert.ok(l4.cookies.mun_device_id);
    assert.ok(l4.body.data.accessToken);
    assert.equal(l4.body.data.user.userId, ADMIN_CANONICAL_ID);
    assert.equal(l4.body.data.user.totpEnabled, true);
    assert.ok(Array.isArray(l4.body.data.recoveryCodes) && l4.body.data.recoveryCodes.length === 8);

    const adminRec = store.findUserByUserId(ADMIN_CANONICAL_ID)!;
    const savedEncryptedSecret = adminRec.totpSecretEncrypted;
    assert.equal(decryptTotpSecret(savedEncryptedSecret!, adminRec.userId), enrolledSecret);

    // /api/auth/me succeeds with issued session
    const meOk = await httpJson(baseUrl, 'GET', '/api/auth/me', undefined, l4.cookies);
    assert.equal(meOk.status, 200);
    assert.equal(meOk.body.data.user.userId, ADMIN_CANONICAL_ID);

    // Subsequent 4-layer Admin login preserves existing enrolled secret (requiresSetup: false)
    // and enforces monotonic TOTP replay protection while accepting next 30s step & recovery codes
    const secondL1 = await httpJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: ADMIN_CANONICAL_ID,
      password: ADMIN_DEFAULT_PWD,
    });
    const secondCap = issueTestCaptcha(store);
    const secondL2 = await httpJson(baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: secondL1.body.data.challengeId,
      captchaId: secondCap.id,
      captchaAnswer: secondCap.answer,
    });
    const secondL3 = await httpJson(baseUrl, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: secondL2.body.data.challengeId,
      otp: secondL2.body.data.sandboxOtpPreview,
    });
    assert.equal(secondL3.status, 200);
    assert.equal(secondL3.body.data.nextStep, 'TOTP');
    assert.equal(secondL3.body.data.requiresSetup, false);
    assert.equal(secondL3.body.data.manualSecret, undefined, 'Enrolled Admin TOTP secret must never be re-exposed in Step 3');
    assert.equal(adminRec.totpSecretEncrypted, savedEncryptedSecret, 'Existing Admin TOTP secret must remain preserved');

    // Replaying same 30s step at Layer 4 fails with 401
    const replayTotp = await httpJson(baseUrl, 'POST', '/api/auth/verify-totp', {
      challengeId: secondL3.body.data.challengeId,
      code: firstCode,
    });
    assert.equal(replayTotp.status, 401);

    // Advancing to next 30s step succeeds cleanly
    const nextCode = totpObj.generate({ timestamp: nowMs + 30_000 });
    const secondL4 = await httpJson(
      baseUrl,
      'POST',
      '/api/auth/verify-totp',
      {
        challengeId: secondL3.body.data.challengeId,
        code: nextCode,
      },
      { mun_device_id: l4.cookies.mun_device_id }
    );
    assert.equal(secondL4.status, 200);
    assert.equal(secondL4.body.data.device.isNewDevice, false);
    assert.equal(adminRec.totpSecretEncrypted, savedEncryptedSecret);

    // Single-use recovery code works once at Layer 4 and fails on replay
    const recCode = l4.body.data.recoveryCodes[0];
    const thirdL1 = await httpJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: ADMIN_CANONICAL_ID,
      password: ADMIN_DEFAULT_PWD,
    });
    const thirdCap = issueTestCaptcha(store);
    const thirdL2 = await httpJson(baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: thirdL1.body.data.challengeId,
      captchaId: thirdCap.id,
      captchaAnswer: thirdCap.answer,
    });
    const thirdL3 = await httpJson(baseUrl, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: thirdL2.body.data.challengeId,
      otp: thirdL2.body.data.sandboxOtpPreview,
    });
    const recOk = await httpJson(baseUrl, 'POST', '/api/auth/verify-totp', {
      challengeId: thirdL3.body.data.challengeId,
      recoveryCode: recCode,
    });
    assert.equal(recOk.status, 200);
    assert.equal(adminRec.recoveryCodeHashes?.length, 7);

    const fourthL1 = await httpJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: ADMIN_CANONICAL_ID,
      password: ADMIN_DEFAULT_PWD,
    });
    const fourthCap = issueTestCaptcha(store);
    const fourthL2 = await httpJson(baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: fourthL1.body.data.challengeId,
      captchaId: fourthCap.id,
      captchaAnswer: fourthCap.answer,
    });
    const fourthL3 = await httpJson(baseUrl, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: fourthL2.body.data.challengeId,
      otp: fourthL2.body.data.sandboxOtpPreview,
    });
    const recReplay = await httpJson(baseUrl, 'POST', '/api/auth/verify-totp', {
      challengeId: fourthL3.body.data.challengeId,
      recoveryCode: recCode,
    });
    assert.equal(recReplay.status, 401);
  });
});

test('AUTH-01 Master Admin Lock/Unlock Protection & Device/Session Behavior', async () => {
  await withAdminTestServer(async ({ baseUrl, store, phase08Store }) => {
    const adminSession = await performFourLayerLogin(
      baseUrl,
      store,
      ADMIN_CANONICAL_ID,
      ADMIN_DEFAULT_PWD
    );

    // Non-Master-Admin (even with users.EDIT/MANAGE) CANNOT unlock or modify Master Admin
    const privManager = seedLegacyTestUser(store, {
      role: 'MANAGER',
      customPermissions: { 'users.VIEW': true, 'users.EDIT': true, 'users.MANAGE': true },
    });
    const mgrSession = await performFourLayerLogin(
      baseUrl,
      store,
      privManager.userId,
      privManager.password
    );

    const adminRec = store.findUserByUserId(ADMIN_CANONICAL_ID)!;
    const totpCipherBeforeLock = adminRec.totpSecretEncrypted;
    adminRec.failedLoginAttempts = 5;
    adminRec.lockedUntil = Date.now() + 15 * 60_000;
    adminRec.lastFailedLoginAt = new Date().toISOString();

    const nonMasterUnlock = await httpJson(
      baseUrl,
      'PATCH',
      '/api/users/MC2627110001/status',
      { status: 'ACTIVE' },
      mgrSession.cookies
    );
    assert.equal(nonMasterUnlock.status, 403);
    assert.equal(adminRec.failedLoginAttempts, 5);

    // Master Admin CANNOT suspend, deactivate, or reject Master Admin (403)
    for (const forbiddenStatus of ['SUSPENDED', 'DEACTIVATED', 'REJECTED']) {
      const forbidRes = await httpJson(
        baseUrl,
        'PATCH',
        '/api/users/MC2627110001/status',
        { status: forbiddenStatus },
        adminSession.cookies
      );
      assert.equal(forbidRes.status, 403, `Expected 403 for ${forbiddenStatus}`);
      assert.equal(adminRec.status, 'ACTIVE');
    }

    // Master Admin CAN unlock active lockout via { status: 'ACTIVE' } -> 200
    const unlockRes = await httpJson(
      baseUrl,
      'PATCH',
      '/api/users/MC2627110001/status',
      { status: 'ACTIVE' },
      adminSession.cookies
    );
    assert.equal(unlockRes.status, 200);
    assert.equal(unlockRes.body.data.isLocked, false);
    assert.equal(unlockRes.body.data.failedLoginAttempts, 0);
    assert.equal(adminRec.lockedUntil, null);
    assert.equal(adminRec.lastFailedLoginAt, null);
    assert.equal(adminRec.totpSecretEncrypted, totpCipherBeforeLock);

    // Re-login after unlock succeeds via all 4 stages on same device
    const relogin = await performFourLayerLogin(baseUrl, store, ADMIN_CANONICAL_ID, ADMIN_DEFAULT_PWD);
    assert.equal(relogin.user.userId, ADMIN_CANONICAL_ID);

    // Logout explicitly revokes the Admin session
    const preLogoutMe = await httpJson(baseUrl, 'GET', '/api/auth/me', undefined, relogin.cookies);
    assert.equal(preLogoutMe.status, 200);
    const logoutRes = await httpJson(baseUrl, 'POST', '/api/auth/logout', {}, relogin.cookies);
    assert.equal(logoutRes.status, 200);
    const postLogoutMe = await httpJson(baseUrl, 'GET', '/api/auth/me', undefined, relogin.cookies);
    assert.equal(postLogoutMe.status, 401);

    // Re-login to test active device & revoked device behavior
    const activeLogin = await performFourLayerLogin(
      baseUrl,
      store,
      ADMIN_CANONICAL_ID,
      ADMIN_DEFAULT_PWD
    );

    // Existing session status & device verification
    const deviceId = activeLogin.verifyData.device.deviceId;
    assert.ok(deviceId);
    const regDevice = phase08Store.registeredDevices.get(`${ADMIN_CANONICAL_ID}:${deviceId}`)!;
    assert.equal(regDevice.verificationStatus, 'TRUSTED');

    const sessStatus = await httpJson(
      baseUrl,
      'GET',
      '/api/auth/session-status',
      undefined,
      activeLogin.cookies
    );
    assert.equal(sessStatus.status, 200);
    assert.equal(sessStatus.body.data.authenticated, true);
    assert.equal(sessStatus.body.data.user.userId, ADMIN_CANONICAL_ID);

    // Revoking device immediately invalidates active Admin session AND blocks future Layer 4 TOTP completion
    regDevice.verificationStatus = 'REVOKED';
    const revokedMe = await httpJson(baseUrl, 'GET', '/api/auth/me', undefined, activeLogin.cookies);
    assert.equal(revokedMe.status, 401);

    const revokedLogin1 = await httpJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: ADMIN_CANONICAL_ID,
      password: adminRec.passwordChanged ? `${ADMIN_DEFAULT_PWD}_Rotated#26` : ADMIN_DEFAULT_PWD,
    });
    const revCap = issueTestCaptcha(store);
    const revokedLogin2 = await httpJson(baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: revokedLogin1.body.data.challengeId,
      captchaId: revCap.id,
      captchaAnswer: revCap.answer,
    });
    const revokedLogin3 = await httpJson(baseUrl, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: revokedLogin2.body.data.challengeId,
      otp: revokedLogin2.body.data.sandboxOtpPreview,
    });
    assert.equal(revokedLogin3.status, 200);
    assert.equal(revokedLogin3.body.data.nextStep, 'TOTP');

    adminRec.lastTotpStepUsed = undefined;
    const decSecret = decryptTotpSecret(adminRec.totpSecretEncrypted!, adminRec.userId);
    const validCode = new OTPAuth.TOTP({
      issuer: 'MUN COMPUTER',
      label: adminRec.email || adminRec.userId,
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(decSecret),
    }).generate({ timestamp: Date.now() });

    const revokedLogin4 = await httpJson(
      baseUrl,
      'POST',
      '/api/auth/verify-totp',
      {
        challengeId: revokedLogin3.body.data.challengeId,
        code: validCode,
      },
      { mun_device_id: activeLogin.cookies.mun_device_id }
    );
    assert.equal(revokedLogin4.status, 403);
    assert.equal(revokedLogin4.cookies.mun_session, undefined);
  });
});
