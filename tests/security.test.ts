import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { AddressInfo } from 'node:net';
import * as OTPAuth from 'otpauth';
import type { Firestore } from 'firebase-admin/firestore';
import { decryptTotpSecret } from '../server/crypto';
import { createApp } from '../server/app';
import { setFirestoreTestAdapter } from '../server/firebaseAdminDb';
import { SecurityStore } from '../server/securityStore';
import { createTestUser, issueTestCaptcha, performFourLayerLogin } from './testAuthHelper';

interface HttpResult {
  status: number;
  body: any;
  cookies: Record<string, string>;
}

function extractSetCookies(headers: http.IncomingHttpHeaders): Record<string, string> {
  const raw = headers['set-cookie'];
  const jar: Record<string, string> = {};
  if (!raw) return jar;
  const list = Array.isArray(raw) ? raw : [raw];
  for (const entry of list) {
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

async function requestJson(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  cookies: Record<string, string> = {},
  extraHeaders: Record<string, string> = {}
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
      ...extraHeaders,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const parsed = await res.json();
  const setCookies =
    typeof (res.headers as any).getSetCookie === 'function'
      ? (res.headers as any).getSetCookie()
      : res.headers.get('set-cookie')
      ? [res.headers.get('set-cookie')!]
      : [];

  return {
    status: res.status,
    body: parsed,
    cookies: extractSetCookies({ 'set-cookie': setCookies }),
  };
}

async function loginAs(
  baseUrl: string,
  store: SecurityStore,
  userId: string,
  password: string,
  preserveMustChangePassword = false
): Promise<{ cookies: Record<string, string>; user: any; sessionId: string }> {
  const result = await performFourLayerLogin(baseUrl, store, userId, password, {
    preserveMustChangePassword,
  });
  return {
    cookies: result.cookies,
    user: result.user,
    sessionId: result.session.id,
  };
}

async function withServer(
  fn: (baseUrl: string, store: SecurityStore) => Promise<void>,
  storeOptions: ConstructorParameters<typeof SecurityStore>[0] = {}
) {
  const store = new SecurityStore(storeOptions);
  const app = createApp(store, { enableRateLimit: false });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl, store);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
}

test('1-3. Admin mandatory password change, Manager login, 2-step auth, and demo account removal', async () => {
  await withServer(async (baseUrl, store) => {
    const cfgRes = await requestJson(baseUrl, 'GET', '/api/auth/config');
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.body.data.authMode, '4-layer-sequential');
    assert.equal(cfgRes.body.data.step1RouteRemoved, true);

    const removedStep1 = await requestJson(baseUrl, 'POST', '/api/auth/login-step1-send-otp', {
      userId: 'MC2627110001',
      password: '8101352105',
    });
    assert.equal(removedStep1.status, 404, 'Removed /api/auth/login-step1-send-otp route must return 404');

    const legacy = await requestJson(baseUrl, 'POST', '/api/auth/login', {
      userId: 'MC2627110001',
      password: '8101352105',
    });
    assert.equal(legacy.status, 410);

    // Demo accounts MC2627110003 / 0004 / 0005 must NOT exist
    for (const demoCreds of [
      ['MC2627110003', 'Staff@2026!'],
      ['MC2627110004', 'Auditor@2026!'],
      ['MC2627110005', 'Customer@2026!'],
    ]) {
      const demoAttempt = await requestJson(baseUrl, 'POST', '/api/auth/login-credentials', {
        userId: demoCreds[0],
        password: demoCreds[1],
      });
      assert.equal(demoAttempt.status, 401, `Removed demo account ${demoCreds[0]} must be rejected`);
    }

    const capRes = await requestJson(baseUrl, 'GET', '/api/auth/captcha');
    assert.equal(capRes.status, 200);
    assert.ok(capRes.body.data.svg.includes('<svg'));

    // Admin first login with default password 8101352105 forces password change before portal access
    const firstAdmin = await loginAs(baseUrl, store, 'MC2627110001', '8101352105', true);
    assert.equal(firstAdmin.user.role, 'ADMIN');
    assert.equal(firstAdmin.user.mustChangePassword, true);

    const blockedUsers = await requestJson(baseUrl, 'GET', '/api/users', undefined, firstAdmin.cookies);
    assert.equal(blockedUsers.status, 403);
    assert.equal(blockedUsers.body.data.passwordChangeRequired, true);

    // Reusing default password 8101352105 rejected (422)
    const reuseDefault = await requestJson(
      baseUrl,
      'POST',
      '/api/users/MC2627110001/change-password',
      {
        currentPassword: '8101352105',
        newPassword: '8101352105',
        confirmPassword: '8101352105',
      },
      firstAdmin.cookies
    );
    assert.equal(reuseDefault.status, 422);

    // Strong new password succeeds and unlocks portal
    const changed = await requestJson(
      baseUrl,
      'POST',
      '/api/users/MC2627110001/change-password',
      {
        currentPassword: '8101352105',
        newPassword: 'MasterAdmin#2026!',
        confirmPassword: 'MasterAdmin#2026!',
      },
      firstAdmin.cookies
    );
    assert.equal(changed.status, 200);
    assert.equal(changed.body.data.user.mustChangePassword, false);

    const postChangeCookies = { ...firstAdmin.cookies, ...changed.cookies };
    const unlockedUsers = await requestJson(baseUrl, 'GET', '/api/users', undefined, postChangeCookies);
    assert.equal(unlockedUsers.status, 200);

    const manager = await loginAs(baseUrl, store, 'MC2627110002', 'Manager@2026!');
    assert.equal(manager.user.role, 'MANAGER');
  });
});

test('4-5. Invalid password, invalid SMS OTP rejection, and account lockout after 5 attempts', async () => {
  await withServer(async (baseUrl, store) => {
    const admin = await loginAs(baseUrl, store, 'MC2627110001', '8101352105');
    const createdStaff = await createTestUser(baseUrl, admin.cookies, {
      role: 'STAFF',
      fullName: 'Lockout Test Staff',
    });

    // 4 consecutive invalid passwords via credentials endpoint
    for (let i = 0; i < 4; i += 1) {
      const res = await requestJson(baseUrl, 'POST', '/api/auth/login-credentials', {
        userId: createdStaff.userId,
        password: 'WrongPassword123',
      });
      assert.equal(res.status, 401);
    }

    // 5th attempt triggers lock (423)
    const lockRes = await requestJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: createdStaff.userId,
      password: 'WrongPassword123',
    });
    assert.equal(lockRes.status, 423);

    // Even valid password is blocked while locked
    const blockedRes = await requestJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: createdStaff.userId,
      password: createdStaff.password,
    });
    assert.equal(blockedRes.status, 423);

    // Invalid SMS OTP check on Manager account
    const credMgr = await requestJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: 'MC2627110002',
      password: 'Manager@2026!',
    });
    assert.equal(credMgr.status, 200);
    const capMgr = issueTestCaptcha(store);
    const step1 = await requestJson(baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: credMgr.body.data.challengeId,
      captchaId: capMgr.id,
      captchaAnswer: capMgr.answer,
    });
    assert.equal(step1.status, 200);

    const badOtp = await requestJson(baseUrl, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: step1.body.data.challengeId,
      otp: '000000',
    });
    assert.equal(badOtp.status, 401);
  });
});

test('6. Forgot Password & Password Reset OTP enforces TOTP when enrolled and invalidates prior sessions', async () => {
  await withServer(async (baseUrl, store) => {
    const oldSession = await loginAs(baseUrl, store, 'MC2627110002', 'Manager@2026!');

    // Enroll TOTP post-login via /api/auth/totp/setup + /confirm-setup
    const setupRes = await requestJson(baseUrl, 'POST', '/api/auth/totp/setup', {}, oldSession.cookies);
    assert.equal(setupRes.status, 200);
    const enrolledTotp = new OTPAuth.TOTP({
      issuer: 'MUN COMPUTER',
      label: 'MC2627110002',
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(String(setupRes.body.data.manualSecret)),
    });
    const confirmRes = await requestJson(
      baseUrl,
      'POST',
      '/api/auth/totp/confirm-setup',
      { code: enrolledTotp.generate() },
      oldSession.cookies
    );
    assert.equal(confirmRes.status, 200);

    const forgotRes = await requestJson(baseUrl, 'POST', '/api/auth/forgot-password', {
      userId: 'MC2627110002',
    });
    assert.equal(forgotRes.status, 200);
    assert.equal(forgotRes.body.data.totpRequired, true);
    const resetOtp = forgotRes.body.data.sandboxOtpPreview;

    // Missing TOTP when user has enrolled Google Authenticator must be rejected (422)
    const missingTotpRes = await requestJson(baseUrl, 'POST', '/api/auth/reset-password', {
      challengeId: forgotRes.body.data.challengeId,
      otp: resetOtp,
      newPassword: 'ManagerNew@2026!',
      confirmPassword: 'ManagerNew@2026!',
    });
    assert.equal(missingTotpRes.status, 422);

    // Invalid TOTP code must be rejected (401)
    const wrongTotpRes = await requestJson(baseUrl, 'POST', '/api/auth/reset-password', {
      challengeId: forgotRes.body.data.challengeId,
      otp: resetOtp,
      totpCode: '000000',
      newPassword: 'ManagerNew@2026!',
      confirmPassword: 'ManagerNew@2026!',
    });
    assert.equal(wrongTotpRes.status, 401);

    // Valid TOTP code completes reset & invalidates old session
    const mgrUser = store.findUserByUserId('MC2627110002')!;
    mgrUser.lastTotpStepUsed = undefined;
    const mgrSecret = decryptTotpSecret(mgrUser.totpSecretEncrypted!);
    const mgrTotp = new OTPAuth.TOTP({
      issuer: 'MUN COMPUTER',
      label: mgrUser.userId,
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(mgrSecret),
    }).generate();

    const resetRes = await requestJson(baseUrl, 'POST', '/api/auth/reset-password', {
      challengeId: forgotRes.body.data.challengeId,
      otp: resetOtp,
      totpCode: mgrTotp,
      newPassword: 'ManagerNew@2026!',
      confirmPassword: 'ManagerNew@2026!',
    });
    assert.equal(resetRes.status, 200);

    // Prior session must be invalidated
    const staleMe = await requestJson(
      baseUrl,
      'GET',
      '/api/auth/me',
      undefined,
      oldSession.cookies
    );
    assert.equal(staleMe.status, 401);

    // New password must succeed
    const newSession = await loginAs(baseUrl, store, 'MC2627110002', 'ManagerNew@2026!');
    assert.equal(newSession.user.userId, 'MC2627110002');
  });
});

test('7-8. Automatic User ID generation format (MCYYFFMMSSSS) and concurrent duplicate prevention', async () => {
  const store = new SecurityStore();
  const concurrent = await Promise.all([
    store.sequenceService.allocateNext('STAFF', 2026, 11),
    store.sequenceService.allocateNext('STAFF', 2026, 11),
    store.sequenceService.allocateNext('STAFF', 2026, 11),
    store.sequenceService.allocateNext('MANAGER', 2026, 11),
    store.sequenceService.allocateNext('ADMIN', 2026, 11),
  ]);

  assert.equal(new Set(concurrent).size, 5, 'All concurrently issued User IDs must be unique');
  for (const id of concurrent) {
    assert.match(id, /^MC\d{6}\d{4}$/, `Expected canonical MCYYFFMMSSSS ID, got ${id}`);
  }
  assert.equal(concurrent[0], 'MC2627110003');
  assert.equal(concurrent[1], 'MC2627110004');
  assert.equal(concurrent[2], 'MC2627110005');
  assert.equal(concurrent[3], 'MC2627110006');
  assert.equal(concurrent[4], 'MC2627110007');
});

test('9-10. Public registration disabled; Manager onboarding + Admin Approval & Rejection with Audit Log', async () => {
  await withServer(async (baseUrl, store) => {
    const admin = await loginAs(baseUrl, store, 'MC2627110001', '8101352105');
    const createdStaff = await createTestUser(baseUrl, admin.cookies, { role: 'STAFF' });

    // Public unauthenticated registration submission is strictly disabled
    const publicAttempt = await requestJson(baseUrl, 'POST', '/api/registration-requests', {
      applicantName: 'Unauthorized Public',
      mobile: '+8801799887766',
      address: 'Road 12, Uttara',
      password: 'StaffJoin@2026!',
      confirmPassword: 'StaffJoin@2026!',
    });
    assert.equal(publicAttempt.status, 401);

    // Staff cannot initiate registration onboarding either
    const staff = await loginAs(baseUrl, store, createdStaff.userId, createdStaff.password);
    const staffAttempt = await requestJson(
      baseUrl,
      'POST',
      '/api/registration-requests',
      {
        applicantName: 'Unauthorized Staff Sub',
        mobile: '+8801799887766',
        address: 'Road 12, Uttara',
        password: 'StaffJoin@2026!',
        confirmPassword: 'StaffJoin@2026!',
      },
      staff.cookies
    );
    assert.equal(staffAttempt.status, 403);

    // Mobile OTP flow + authenticated Manager submits two onboarding requests
    const manager = await loginAs(baseUrl, store, 'MC2627110002', 'Manager@2026!');
    const sendMobile1 = await requestJson(
      baseUrl,
      'POST',
      '/api/auth/mobile-otp/send',
      {
        mobile: '+8801799887766',
      },
      manager.cookies
    );
    assert.equal(sendMobile1.status, 200);
    const verifyMobile1 = await requestJson(baseUrl, 'POST', '/api/auth/verify-otp', {
      challengeId: sendMobile1.body.data.challengeId,
      otp: sendMobile1.body.data.sandboxOtpPreview,
    });
    assert.equal(verifyMobile1.status, 200);

    const regRes = await requestJson(
      baseUrl,
      'POST',
      '/api/registration-requests',
      {
        applicantName: 'Kamrul Hasan',
        mobile: '+8801799887766',
        email: 'kamrul@muncomputer.local',
        address: 'Road 12, Uttara',
        password: 'StaffJoin@2026!',
        confirmPassword: 'StaffJoin@2026!',
        mobileVerificationToken: verifyMobile1.body.data.verificationToken,
      },
      manager.cookies
    );
    assert.equal(regRes.status, 201);
    assert.equal(regRes.body.data.submittedBy, 'MC2627110002');
    const createdReqId = regRes.body.data.requestId;

    const sendMobile2 = await requestJson(
      baseUrl,
      'POST',
      '/api/auth/mobile-otp/send',
      {
        mobile: '+8801799887799',
      },
      manager.cookies
    );
    assert.equal(sendMobile2.status, 200);
    const verifyMobile2 = await requestJson(baseUrl, 'POST', '/api/auth/verify-otp', {
      challengeId: sendMobile2.body.data.challengeId,
      otp: sendMobile2.body.data.sandboxOtpPreview,
    });
    assert.equal(verifyMobile2.status, 200);

    const regRes2 = await requestJson(
      baseUrl,
      'POST',
      '/api/registration-requests',
      {
        applicantName: 'Tariqul Islam',
        mobile: '+8801799887799',
        email: 'tariqul@muncomputer.local',
        address: 'Sector 9',
        password: 'StaffJoin@2026!',
        confirmPassword: 'StaffJoin@2026!',
        mobileVerificationToken: verifyMobile2.body.data.verificationToken,
      },
      manager.cookies
    );
    assert.equal(regRes2.status, 201);
    const rejectReqId = regRes2.body.data.requestId;

    // Approve first request -> issues canonical MCYYFFMMSSSS User ID
    const approveRes = await requestJson(
      baseUrl,
      'POST',
      `/api/registration-requests/${createdReqId}/approve`,
      { notes: 'Verified mobile and ID.' },
      admin.cookies
    );
    assert.equal(approveRes.status, 200);
    assert.match(approveRes.body.data.issuedUserId, /^MC\d{6}\d{4}$/);

    // Reject second pending request
    const rejectRes = await requestJson(
      baseUrl,
      'POST',
      `/api/registration-requests/${rejectReqId}/reject`,
      { notes: 'Incomplete address proof.' },
      admin.cookies
    );
    assert.equal(rejectRes.status, 200);
    assert.equal(rejectRes.body.data.status, 'REJECTED');

    // Verify audit logs recorded both actions
    const auditRes = await requestJson(baseUrl, 'GET', '/api/audit-logs', undefined, admin.cookies);
    assert.equal(auditRes.status, 200);
    assert.ok(auditRes.body.data.some((l: any) => l.action === 'APPROVE_REGISTRATION'));
    assert.ok(auditRes.body.data.some((l: any) => l.action === 'REJECT_REGISTRATION'));
  });
});

test('11-12. Permission restrictions, RBAC boundaries, and Unauthorized/CSRF checks', async () => {
  await withServer(async (baseUrl, store) => {
    const admin = await loginAs(baseUrl, store, 'MC2627110001', '8101352105');
    const createdStaff = await createTestUser(baseUrl, admin.cookies, { role: 'STAFF' });

    // Unauthenticated API request -> 401
    const unauth = await requestJson(baseUrl, 'GET', '/api/users');
    assert.equal(unauth.status, 401);

    // Staff cannot access user directory, approvals, or security logs
    const staff = await loginAs(baseUrl, store, createdStaff.userId, createdStaff.password);
    assert.equal(
      (await requestJson(baseUrl, 'GET', '/api/users', undefined, staff.cookies)).status,
      403
    );
    assert.equal(
      (await requestJson(baseUrl, 'GET', '/api/security-logs', undefined, staff.cookies)).status,
      403
    );
    assert.equal(
      (await requestJson(baseUrl, 'GET', '/api/registration-requests', undefined, staff.cookies)).status,
      403
    );

    // Manager cannot create another Manager or modify permissions
    const manager = await loginAs(baseUrl, store, 'MC2627110002', 'Manager@2026!');
    const mgrCreateMgr = await requestJson(
      baseUrl,
      'POST',
      '/api/users',
      {
        fullName: 'Unauthorized Manager',
        role: 'MANAGER',
        mobile: '+8801711998877',
        address: 'Dhaka',
        password: 'Password@2026!',
        confirmPassword: 'Password@2026!',
      },
      manager.cookies
    );
    assert.equal(mgrCreateMgr.status, 403);

    const mgrEditPerms = await requestJson(
      baseUrl,
      'PUT',
      `/api/users/${createdStaff.userId}/permissions`,
      { permissions: { 'transactions.FINANCIAL': true } },
      manager.cookies
    );
    assert.equal(mgrEditPerms.status, 403);

    // CSRF rejection when cookie session sent without matching X-CSRF-Token
    const noCsrf = await requestJson(
      baseUrl,
      'PATCH',
      `/api/users/${createdStaff.userId}/status`,
      { status: 'SUSPENDED' },
      { mun_session: admin.cookies.mun_session }
    );
    assert.equal(noCsrf.status, 403);
  });
});

test('13-14. Session expiration and Logout invalidation', async () => {
  await withServer(
    async (baseUrl, store) => {
      const manager = await loginAs(baseUrl, store, 'MC2627110002', 'Manager@2026!');
      // Verify active
      const ok = await requestJson(baseUrl, 'GET', '/api/auth/me', undefined, manager.cookies);
      assert.equal(ok.status, 200);

      // Logout invalidates session immediately
      const out = await requestJson(baseUrl, 'POST', '/api/auth/logout', {}, manager.cookies);
      assert.equal(out.status, 200);

      const afterLogout = await requestJson(
        baseUrl,
        'GET',
        '/api/auth/me',
        undefined,
        manager.cookies
      );
      assert.equal(afterLogout.status, 401);
    },
    { sessionTtlMs: 60_000 }
  );

  // Separate short-TTL session expiration test
  await withServer(
    async (baseUrl, store) => {
      const manager = await loginAs(baseUrl, store, 'MC2627110002', 'Manager@2026!');
      await new Promise((r) => setTimeout(r, 40));
      const expired = await requestJson(baseUrl, 'GET', '/api/auth/me', undefined, manager.cookies);
      assert.equal(expired.status, 401);
    },
    { sessionTtlMs: 15 }
  );
});

test('15. Password update & reset clear mustChangePassword, trim whitespace, and persist across restarts', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mun-sec-persist-'));
  const prevErpPath = process.env.MUN_PERSISTENCE_PATH;
  const prevSecPath = process.env.MUN_SECURITY_PERSISTENCE_PATH;
  process.env.MUN_PERSISTENCE_PATH = path.join(tmpDir, 'erp-state.json');
  process.env.MUN_SECURITY_PERSISTENCE_PATH = path.join(tmpDir, 'security-state.json');

  try {
    // Boot #1: First login with default password, change password with whitespace, verify TOTP enrolled
    await withServer(async (baseUrl1, store1) => {
      const firstAdmin = await loginAs(baseUrl1, store1, '  MC2627110001  ', '  8101352105  ', true);
      assert.equal(firstAdmin.user.mustChangePassword, true);

      const changeRes = await requestJson(
        baseUrl1,
        'POST',
        '/api/users/MC2627110001/change-password',
        {
          currentPassword: ' 8101352105 ',
          newPassword: '  MasterNew#2026!  ',
          confirmPassword: '  MasterNew#2026!  ',
        },
        firstAdmin.cookies
      );
      assert.equal(changeRes.status, 200);
      assert.equal(changeRes.body.data.user.mustChangePassword, false);
      assert.equal(changeRes.body.data.user.passwordMigrationRequired, false);

      // Re-login immediately with old default password must fail
      const oldPwdAttempt = await requestJson(baseUrl1, 'POST', '/api/auth/login-credentials', {
        userId: 'MC2627110001',
        password: '8101352105',
      });
      assert.equal(oldPwdAttempt.status, 401);
    });

    // Boot #2: Fresh SecurityStore + createApp simulating full server restart
    await withServer(async (baseUrl2, store2) => {
      // Old default password MUST still fail after restart
      const oldAfterRestart = await requestJson(baseUrl2, 'POST', '/api/auth/login-credentials', {
        userId: 'MC2627110001',
        password: '8101352105',
      });
      assert.equal(oldAfterRestart.status, 401);

      // Login using registered email + updated password with accidental whitespace MUST succeed
      const credEmail = await requestJson(baseUrl2, 'POST', '/api/auth/login-credentials', {
        userId: ' SARMINAKHATUN482@GMAIL.COM ',
        password: ' MasterNew#2026! ',
      });
      assert.equal(credEmail.status, 200);
      const capEmail = issueTestCaptcha(store2);
      const step1Email = await requestJson(baseUrl2, 'POST', '/api/auth/verify-captcha', {
        challengeId: credEmail.body.data.challengeId,
        captchaId: capEmail.id,
        captchaAnswer: capEmail.answer,
      });
      assert.equal(step1Email.status, 200);
      const stepSms = await requestJson(baseUrl2, 'POST', '/api/auth/verify-sms-otp', {
        challengeId: step1Email.body.data.challengeId,
        otp: step1Email.body.data.sandboxOtpPreview,
      });
      assert.equal(stepSms.status, 200);
      assert.equal(stepSms.body.data.nextStep, 'TOTP');
      assert.equal(stepSms.cookies.mun_session, undefined);

      const adminBeforeStep4 = store2.findUserByUserId('MC2627110001')!;
      const existingTotpSecret = decryptTotpSecret(
        adminBeforeStep4.totpSecretEncrypted!,
        adminBeforeStep4.userId
      );
      const loginTotp = new OTPAuth.TOTP({
        issuer: 'MUN COMPUTER',
        label: String(stepSms.body.data.accountLabel || adminBeforeStep4.userId),
        algorithm: 'SHA1',
        digits: 6,
        period: 30,
        secret: OTPAuth.Secret.fromBase32(existingTotpSecret),
      });
      const step4Code = loginTotp.generate({
        timestamp:
          adminBeforeStep4.lastTotpStepUsed === Math.floor(Date.now() / 30_000)
            ? (Math.floor(Date.now() / 30_000) + 1) * 30_000
            : Date.now(),
      });
      const stepTotp = await requestJson(baseUrl2, 'POST', '/api/auth/verify-totp', {
        challengeId: stepSms.body.data.challengeId,
        code: step4Code,
      });
      assert.equal(stepTotp.status, 200);
      assert.equal(stepTotp.body.data.user.userId, 'MC2627110001');
      assert.equal(stepTotp.body.data.user.mustChangePassword, false);
      assert.equal(stepTotp.body.data.user.passwordMigrationRequired, false);
      const reLoginCookies = stepTotp.cookies;

      // Enroll TOTP post-login so Forgot Password enforces authenticator verification
      const setupRes = await requestJson(baseUrl2, 'POST', '/api/auth/totp/setup', {}, reLoginCookies);
      assert.equal(setupRes.status, 200);
      const totpSecret = String(setupRes.body.data.manualSecret);
      const enrolledTotp = new OTPAuth.TOTP({
        issuer: 'MUN COMPUTER',
        label: 'MC2627110001',
        algorithm: 'SHA1',
        digits: 6,
        period: 30,
        secret: OTPAuth.Secret.fromBase32(totpSecret),
      });
      const confirmRes = await requestJson(
        baseUrl2,
        'POST',
        '/api/auth/totp/confirm-setup',
        { code: enrolledTotp.generate() },
        reLoginCookies
      );
      assert.equal(confirmRes.status, 200);
      const persistedAdmin = store2.findUserByUserId('MC2627110001')!;

      // Verify Forgot Password + Reset Password flow with whitespace + session revocation + persistence
      const forgotRes = await requestJson(baseUrl2, 'POST', '/api/auth/forgot-password', {
        userId: ' SARMINAKHATUN482@GMAIL.COM ',
      });
      assert.equal(forgotRes.status, 200);
      assert.equal(forgotRes.body.data.totpRequired, true);
      const resetChallengeId = forgotRes.body.data.challengeId;
      const resetOtp = forgotRes.body.data.sandboxOtpPreview;
      assert.ok(resetChallengeId && resetOtp);

      persistedAdmin.lastTotpStepUsed = undefined;
      const resetTotpCode = new OTPAuth.TOTP({
        issuer: 'MUN COMPUTER',
        label: String(persistedAdmin.userId),
        algorithm: 'SHA1',
        digits: 6,
        period: 30,
        secret: OTPAuth.Secret.fromBase32(totpSecret),
      }).generate();

      const resetRes = await requestJson(baseUrl2, 'POST', '/api/auth/reset-password', {
        challengeId: resetChallengeId,
        otp: ` ${resetOtp} `,
        totpCode: resetTotpCode,
        newPassword: '  MasterReset#2026!  ',
        confirmPassword: '  MasterReset#2026!  ',
      });
      assert.equal(resetRes.status, 200);

      // Prior session must be revoked after password reset
      const afterResetMe = await requestJson(baseUrl2, 'GET', '/api/auth/me', undefined, reLoginCookies);
      assert.equal(afterResetMe.status, 401);
    });

    // Boot #3: Fresh server restart after forgot/reset password
    await withServer(async (baseUrl3) => {
      const prevPwdAttempt = await requestJson(baseUrl3, 'POST', '/api/auth/login-credentials', {
        userId: 'MC2627110001',
        password: 'MasterNew#2026!',
      });
      assert.equal(prevPwdAttempt.status, 401);

      const resetLoginStep1 = await requestJson(baseUrl3, 'POST', '/api/auth/login-credentials', {
        userId: 'MC2627110001',
        password: '  MasterReset#2026!  ',
      });
      assert.equal(resetLoginStep1.status, 200);
    });
  } finally {
    if (prevErpPath === undefined) delete process.env.MUN_PERSISTENCE_PATH;
    else process.env.MUN_PERSISTENCE_PATH = prevErpPath;
    if (prevSecPath === undefined) delete process.env.MUN_SECURITY_PERSISTENCE_PATH;
    else process.env.MUN_SECURITY_PERSISTENCE_PATH = prevSecPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('16. Session-status non-401 probe, Bearer-vs-cookie precedence, and sess1 role hydration', async () => {
  let capturedBearerToken = '';

  await withServer(async (baseUrl, store) => {
    // Unauthenticated bootstrap probe must return 200 OK (authenticated: false), avoiding noisy 401s
    const unauthStatus = await requestJson(baseUrl, 'GET', '/api/auth/session-status');
    assert.equal(unauthStatus.status, 200);
    assert.equal(unauthStatus.body.data.authenticated, false);
    assert.equal(unauthStatus.body.data.user, null);

    // /api/auth/me remains strictly 401 when unauthenticated
    const unauthMe = await requestJson(baseUrl, 'GET', '/api/auth/me');
    assert.equal(unauthMe.status, 401);

    // Sign in as Manager and capture self-hydrating accessToken + cookies
    const loginResult = await performFourLayerLogin(baseUrl, store, 'MC2627110002', 'Manager@2026!');
    capturedBearerToken = String(loginResult.verifyData?.accessToken || loginResult.cookies.mun_session);
    assert.ok(capturedBearerToken.startsWith('sess1.'));

    // Authenticated session-status returns user and NEVER echoes raw accessToken in JSON body (SL-27)
    const authedStatus = await requestJson(
      baseUrl,
      'GET',
      '/api/auth/session-status',
      undefined,
      {},
      { Authorization: `Bearer ${capturedBearerToken}` }
    );
    assert.equal(authedStatus.status, 200);
    assert.equal(authedStatus.body.data.authenticated, true);
    assert.equal(authedStatus.body.data.user.userId, 'MC2627110002');
    assert.equal(authedStatus.body.data.accessToken, null);

    // Valid Authorization Bearer succeeds even when paired with a stale/revoked mun_session cookie
    const staleCookieValidBearer = await requestJson(
      baseUrl,
      'GET',
      '/api/auth/me',
      undefined,
      { mun_session: 'stale-invalid-cookie-token' },
      { Authorization: `Bearer ${capturedBearerToken}` }
    );
    assert.equal(staleCookieValidBearer.status, 200);
    assert.equal(staleCookieValidBearer.body.data.user.role, 'MANAGER');

    // Stale Authorization Bearer falls back cleanly to a valid mun_session cookie
    const staleBearerValidCookie = await requestJson(
      baseUrl,
      'GET',
      '/api/auth/me',
      undefined,
      loginResult.cookies,
      { Authorization: 'Bearer stale-invalid-bearer-token' }
    );
    assert.equal(staleBearerValidCookie.status, 200);
    assert.equal(staleBearerValidCookie.body.data.user.userId, 'MC2627110002');
  });

  // Fresh SecurityStore + createApp simulating cold restart: sess1. self-hydration must preserve exact role
  await withServer(async (freshBaseUrl, freshStore) => {
    const hydratedRes = await requestJson(
      freshBaseUrl,
      'GET',
      '/api/auth/me',
      undefined,
      {},
      { Authorization: `Bearer ${capturedBearerToken}` }
    );
    assert.equal(hydratedRes.status, 200);
    assert.equal(hydratedRes.body.data.user.userId, 'MC2627110002');

    const hydratedSession = Array.from(freshStore.sessions.values()).find(
      (s) => s.userId === 'MC2627110002'
    );
    assert.ok(hydratedSession);
    assert.equal(hydratedSession!.role, 'MANAGER');

    // RBAC-protected route succeeds using self-hydrated session
    const usersRes = await requestJson(
      freshBaseUrl,
      'GET',
      '/api/users',
      undefined,
      {},
      { Authorization: `Bearer ${capturedBearerToken}` }
    );
    assert.equal(usersRes.status, 200);
  });
});

test('17. Password-change refreshes sess1 token so cold-started instances clear mustChangePassword and sync-675 works', async () => {
  let preChangeToken = '';
  let postChangeToken = '';
  let postChangeCsrf = '';

  await withServer(async (baseUrl, store) => {
    const initialLogin = await performFourLayerLogin(
      baseUrl,
      store,
      'MC2627110001',
      '8101352105',
      { preserveMustChangePassword: true }
    );
    preChangeToken = String(initialLogin.verifyData?.accessToken || initialLogin.cookies.mun_session);
    assert.ok(preChangeToken.startsWith('sess1.'));

    // Before changing initial password, sync-675 must be blocked with 403 passwordChangeRequired
    const blockedSync = await requestJson(
      baseUrl,
      'POST',
      '/api/erp/services/sync-catalog',
      {},
      { mun_csrf: initialLogin.cookies.mun_csrf },
      {
        Authorization: `Bearer ${preChangeToken}`,
        'X-CSRF-Token': initialLogin.cookies.mun_csrf,
      }
    );
    assert.equal(blockedSync.status, 403);
    assert.equal(blockedSync.body.data?.passwordChangeRequired, true);

    // Complete mandatory password change and verify refreshed sess1. token + csrfToken are returned
    const pwdRes = await requestJson(
      baseUrl,
      'POST',
      '/api/users/MC2627110001/change-password',
      {
        currentPassword: '8101352105',
        newPassword: 'MasterChanged#2026!',
        confirmPassword: 'MasterChanged#2026!',
      },
      { mun_csrf: initialLogin.cookies.mun_csrf },
      {
        Authorization: `Bearer ${preChangeToken}`,
        'X-CSRF-Token': initialLogin.cookies.mun_csrf,
      }
    );
    assert.equal(pwdRes.status, 200);
    assert.equal(pwdRes.body.data.user.mustChangePassword, false);
    postChangeToken = String(pwdRes.body.data.accessToken || '');
    postChangeCsrf = String(pwdRes.body.data.csrfToken || '');
    assert.ok(postChangeToken.startsWith('sess1.'));
    assert.ok(postChangeCsrf.length > 0);
  });

  // Cold-started server instance where MC2627110001 initializes with default mustChangePassword: true
  await withServer(async (coldBaseUrl, coldStore) => {
    const staleSyncAttempt = await requestJson(
      coldBaseUrl,
      'POST',
      '/api/erp/services/sync-catalog',
      {},
      { mun_csrf: postChangeCsrf },
      {
        Authorization: `Bearer ${preChangeToken}`,
        'X-CSRF-Token': postChangeCsrf,
      }
    );
    assert.equal(staleSyncAttempt.status, 403);
    assert.equal(staleSyncAttempt.body.data?.passwordChangeRequired, true);

    // Post-change refreshed token (mcp: false, newer pca) clears lock on cold instance and allows sync-675
    const unlockedSync = await requestJson(
      coldBaseUrl,
      'POST',
      '/api/erp/services/sync-catalog',
      {},
      { mun_csrf: postChangeCsrf },
      {
        Authorization: `Bearer ${postChangeToken}`,
        'X-CSRF-Token': postChangeCsrf,
      }
    );
    assert.equal(unlockedSync.status, 200);
    assert.equal(coldStore.findUserByUserId('MC2627110001')?.mustChangePassword, false);

    // Customer validation failure returns structured field errors on 422
    const invalidCust = await requestJson(
      coldBaseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'A',
        mobile: '12345',
        village: 'X',
      },
      { mun_csrf: postChangeCsrf },
      {
        Authorization: `Bearer ${postChangeToken}`,
        'X-CSRF-Token': postChangeCsrf,
      }
    );
    assert.equal(invalidCust.status, 422);
    assert.ok(invalidCust.body.errors?.fullName);
    assert.ok(invalidCust.body.errors?.mobile);
    assert.ok(invalidCust.body.errors?.village);
  });
});

test('18. Profile password change persists mustChangePassword=false across disk restart and subsequent logins', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mun-profile-pwd-'));
  const secPath = path.join(tmpDir, 'security-state.json');
  const erpPath = path.join(tmpDir, 'erp-state.json');
  const prevSecPath = process.env.MUN_SECURITY_PERSISTENCE_PATH;
  const prevErpPath = process.env.MUN_PERSISTENCE_PATH;

  process.env.MUN_SECURITY_PERSISTENCE_PATH = secPath;
  process.env.MUN_PERSISTENCE_PATH = erpPath;

  try {
    await withServer(async (baseUrl, store) => {
      const login = await performFourLayerLogin(
        baseUrl,
        store,
        'MC2627110001',
        '8101352105',
        { preserveMustChangePassword: true }
      );
      assert.equal(login.user.mustChangePassword, true);

      const pwdRes = await requestJson(
        baseUrl,
        'POST',
        '/api/users/MC2627110001/change-password',
        {
          currentPassword: '8101352105',
          newPassword: 'ProfileUpdated#2026!',
          confirmPassword: 'ProfileUpdated#2026!',
        },
        login.cookies
      );
      assert.equal(pwdRes.status, 200);
      assert.equal(pwdRes.body.data.user.mustChangePassword, false);
      assert.equal(pwdRes.body.data.user.passwordMigrationRequired, false);
    });

    // Reboot server from persisted disk snapshot and sign in with the new password
    await withServer(async (baseUrl2, store2) => {
      const cred2 = await requestJson(baseUrl2, 'POST', '/api/auth/login-credentials', {
        userId: 'MC2627110001',
        password: 'ProfileUpdated#2026!',
      });
      assert.equal(cred2.status, 200);
      const cap2 = issueTestCaptcha(store2);
      const step1 = await requestJson(baseUrl2, 'POST', '/api/auth/verify-captcha', {
        challengeId: cred2.body.data.challengeId,
        captchaId: cap2.id,
        captchaAnswer: cap2.answer,
      });
      assert.equal(step1.status, 200);
      const stepSms = await requestJson(baseUrl2, 'POST', '/api/auth/verify-sms-otp', {
        challengeId: step1.body.data.challengeId,
        otp: step1.body.data.sandboxOtpPreview,
      });
      assert.equal(stepSms.status, 200);
      assert.equal(stepSms.body.data.nextStep, 'TOTP');
      assert.equal(stepSms.cookies.mun_session, undefined);

      const persistedAdmin = store2.findUserByUserId('MC2627110001')!;
      const existingTotpSecret = decryptTotpSecret(
        persistedAdmin.totpSecretEncrypted!,
        persistedAdmin.userId
      );
      const loginTotp = new OTPAuth.TOTP({
        issuer: 'MUN COMPUTER',
        label: String(stepSms.body.data.accountLabel || persistedAdmin.userId),
        algorithm: 'SHA1',
        digits: 6,
        period: 30,
        secret: OTPAuth.Secret.fromBase32(existingTotpSecret),
      });
      const stepTotp = await requestJson(baseUrl2, 'POST', '/api/auth/verify-totp', {
        challengeId: stepSms.body.data.challengeId,
        code: loginTotp.generate({
          timestamp:
            persistedAdmin.lastTotpStepUsed === Math.floor(Date.now() / 30_000)
              ? (Math.floor(Date.now() / 30_000) + 1) * 30_000
              : Date.now(),
        }),
      });
      assert.equal(stepTotp.status, 200);
      assert.equal(stepTotp.body.data.user.mustChangePassword, false);
      assert.equal(stepTotp.body.data.user.passwordMigrationRequired, false);

      assert.equal(persistedAdmin.mustChangePassword, false);
      assert.equal(persistedAdmin.passwordMigrationRequired, false);

      const statusRes = await requestJson(
        baseUrl2,
        'GET',
        '/api/auth/session-status',
        undefined,
        stepTotp.cookies
      );
      assert.equal(statusRes.status, 200);
      assert.equal(statusRes.body.data.user.mustChangePassword, false);

      const usersRes = await requestJson(
        baseUrl2,
        'GET',
        '/api/users',
        undefined,
        stepTotp.cookies
      );
      assert.equal(usersRes.status, 200);
    });
  } finally {
    if (prevSecPath === undefined) delete process.env.MUN_SECURITY_PERSISTENCE_PATH;
    else process.env.MUN_SECURITY_PERSISTENCE_PATH = prevSecPath;
    if (prevErpPath === undefined) delete process.env.MUN_PERSISTENCE_PATH;
    else process.env.MUN_PERSISTENCE_PATH = prevErpPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('19. Mandatory first-login relogin flow (revokeCurrentSession), fp1 resend OTP, recovery-code reset, and 5-password history enforcement', async () => {
  await withServer(async (baseUrl, store) => {
    // 1. Admin first login -> dashboard blocked -> change password with revokeCurrentSession=true
    const firstLogin = await performFourLayerLogin(
      baseUrl,
      store,
      'MC2627110001',
      '8101352105',
      { preserveMustChangePassword: true }
    );
    assert.equal(firstLogin.user.mustChangePassword, true);

    const changeAndLogout = await requestJson(
      baseUrl,
      'POST',
      '/api/users/MC2627110001/change-password',
      {
        currentPassword: '8101352105',
        newPassword: 'AdminRelogin#2026!',
        confirmPassword: 'AdminRelogin#2026!',
        revokeCurrentSession: true,
      },
      firstLogin.cookies
    );
    assert.equal(changeAndLogout.status, 200);
    assert.equal(changeAndLogout.body.data.requiresRelogin, true);
    assert.equal(changeAndLogout.body.data.user.mustChangePassword, false);

    // Current session must now be revoked (401)
    const revokedMe = await requestJson(baseUrl, 'GET', '/api/auth/me', undefined, firstLogin.cookies);
    assert.equal(revokedMe.status, 401);

    // Fresh 3-layer login with new password unlocks dashboard
    const relogin = await performFourLayerLogin(
      baseUrl,
      store,
      'MC2627110001',
      'AdminRelogin#2026!'
    );
    assert.equal(relogin.user.mustChangePassword, false);
    const dashboardUsers = await requestJson(baseUrl, 'GET', '/api/users', undefined, relogin.cookies);
    assert.equal(dashboardUsers.status, 200);

    // Enroll TOTP post-login to obtain recovery codes for recovery-code password reset
    const totpSetupRes = await requestJson(baseUrl, 'POST', '/api/auth/totp/setup', {}, relogin.cookies);
    assert.equal(totpSetupRes.status, 200);
    const adminTotp = new OTPAuth.TOTP({
      issuer: 'MUN COMPUTER',
      label: 'MC2627110001',
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(String(totpSetupRes.body.data.manualSecret)),
    });
    const totpConfirmRes = await requestJson(
      baseUrl,
      'POST',
      '/api/auth/totp/confirm-setup',
      { code: adminTotp.generate() },
      relogin.cookies
    );
    assert.equal(totpConfirmRes.status, 200);
    const issuedRecoveryCodes: string[] = totpConfirmRes.body.data.recoveryCodes ?? [];
    assert.ok(issuedRecoveryCodes.length > 0, 'Expected recovery codes on TOTP enrollment');

    // 2. Password history blocks reusing initial default password '8101352105'
    const reuseInitial = await requestJson(
      baseUrl,
      'POST',
      '/api/users/MC2627110001/change-password',
      {
        currentPassword: 'AdminRelogin#2026!',
        newPassword: '8101352105',
        confirmPassword: '8101352105',
      },
      relogin.cookies
    );
    assert.equal(reuseInitial.status, 422);

    // 3. Forgot password + fp1 Resend OTP + recovery-code reset
    const forgotRes = await requestJson(baseUrl, 'POST', '/api/auth/forgot-password', {
      userId: 'MC2627110001',
    });
    assert.equal(forgotRes.status, 200);
    const oldFpChallengeId = forgotRes.body.data.challengeId;
    const oldFpOtp = forgotRes.body.data.sandboxOtpPreview;

    // Force resend window ready so we can exercise /api/auth/resend-otp with fp1. challenge
    const trackedFp = store.otpChallenges.get(oldFpChallengeId);
    assert.ok(trackedFp);
    trackedFp.resendAvailableAt = Date.now() - 1000;

    const resendRes = await requestJson(baseUrl, 'POST', '/api/auth/resend-otp', {
      challengeId: oldFpChallengeId,
    });
    assert.equal(resendRes.status, 200);
    const nextFpChallengeId = resendRes.body.data.challengeId;
    const nextFpOtp = resendRes.body.data.sandboxOtpPreview;
    assert.ok(nextFpChallengeId && nextFpChallengeId !== oldFpChallengeId);
    assert.ok(nextFpOtp);

    // Old fp1 challenge must be rejected once resent
    const oldFpAttempt = await requestJson(baseUrl, 'POST', '/api/auth/reset-password', {
      challengeId: oldFpChallengeId,
      otp: oldFpOtp,
      totpCode: issuedRecoveryCodes[0],
      newPassword: 'AdminRecovered#2026!',
      confirmPassword: 'AdminRecovered#2026!',
    });
    assert.equal(oldFpAttempt.status, 400);

    // Reset using new resent fp1 challenge + single-use recovery code succeeds
    const resetViaRecovery = await requestJson(baseUrl, 'POST', '/api/auth/reset-password', {
      challengeId: nextFpChallengeId,
      otp: nextFpOtp,
      totpCode: issuedRecoveryCodes[0],
      newPassword: 'AdminRecovered#2026!',
      confirmPassword: 'AdminRecovered#2026!',
    });
    assert.equal(resetViaRecovery.status, 200);

    // Active session must be revoked and new password works on fresh login
    const postResetMe = await requestJson(baseUrl, 'GET', '/api/auth/me', undefined, relogin.cookies);
    assert.equal(postResetMe.status, 401);

    const postRecoveryLogin = await performFourLayerLogin(
      baseUrl,
      store,
      'MC2627110001',
      'AdminRecovered#2026!'
    );
    assert.equal(postRecoveryLogin.user.userId, 'MC2627110001');
  });
});

test('20. Removed login-step1-send-otp route returns 404 while sequential CAPTCHA rejects missing/bad answer and advances valid code', async () => {
  await withServer(async (baseUrl, store) => {
    const removedRes = await requestJson(baseUrl, 'POST', '/api/auth/login-step1-send-otp', {
      userId: 'MC2627110002',
      password: 'Manager@2026!',
    });
    assert.equal(removedRes.status, 404);

    const credRes = await requestJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: 'MC2627110002',
      password: 'Manager@2026!',
    });
    assert.equal(credRes.status, 200);
    const ch1Id = credRes.body.data.challengeId;

    const missingCodeRes = await requestJson(baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: ch1Id,
      captchaId: credRes.body.data.captcha.challengeId,
      captchaAnswer: '',
    });
    assert.equal(missingCodeRes.status, 422);

    const badCodeRes = await requestJson(baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: ch1Id,
      captchaId: credRes.body.data.captcha.challengeId,
      captchaAnswer: 'ZZZZZ',
    });
    assert.equal(badCodeRes.status, 422);

    const validCap = issueTestCaptcha(store);
    const validCaptchaRes = await requestJson(baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: ch1Id,
      captchaId: validCap.id,
      captchaAnswer: validCap.answer,
    });
    assert.equal(validCaptchaRes.status, 200);
    assert.equal(validCaptchaRes.body.data.nextStep, 'SMS_OTP');
    assert.ok(validCaptchaRes.body.data.challengeId);
  });
});

test('21. Sequential OTP dispatch handles missing mobile cleanly (422) and LoginPage Step 1 uses pure client-side Firebase + Fast2SMS OTP without calling /api/auth/login-step1-send-otp', async () => {
  await withServer(async (baseUrl, store) => {
    const adminLogin = await loginAs(baseUrl, store, 'MC2627110001', '8101352105');
    const created = await createTestUser(baseUrl, adminLogin.cookies, {
      fullName: 'Step1 Error Tester',
      role: 'STAFF',
      password: 'StepOneStrong#2026',
    });

    // Missing registered mobile must return actionable 422 instead of throwing 500 TypeError
    const serverUser = store.findUserByUserId(created.userId)!;
    const originalMobile = serverUser.mobile;
    serverUser.mobile = '';

    const credMissing = await requestJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: created.userId,
      password: created.password,
    });
    assert.equal(credMissing.status, 200);
    const capMissing = issueTestCaptcha(store);
    const missingMobileRes = await requestJson(baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: credMissing.body.data.challengeId,
      captchaId: capMissing.id,
      captchaAnswer: capMissing.answer,
    });
    assert.equal(missingMobileRes.status, 422);
    assert.match(missingMobileRes.body.message, /mobile number/i);

    // Restore mobile -> valid credentials + CAPTCHA + OTP proceed cleanly to Step 2 (TOTP)
    serverUser.mobile = originalMobile;
    const credOk = await requestJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: created.userId,
      password: created.password,
    });
    assert.equal(credOk.status, 200);
    const capOk = issueTestCaptcha(store);
    const step1Res = await requestJson(baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: credOk.body.data.challengeId,
      captchaId: capOk.id,
      captchaAnswer: capOk.answer,
    });
    assert.equal(step1Res.status, 200);
    assert.equal(step1Res.body.data.nextStep, 'SMS_OTP');
    const challengeId = step1Res.body.data.challengeId;
    const otp = step1Res.body.data.sandboxOtpPreview;
    assert.ok(challengeId && otp);

    // Expired/invalid challenge returns structured 401 JSON (never 500)
    const expiredVerifyRes = await requestJson(baseUrl, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: 'ch2.invalid-expired-token',
      otp,
    });
    assert.equal(expiredVerifyRes.status, 401);
    assert.match(expiredVerifyRes.body.message, /expired or invalid/i);

    // Valid OTP completes 3-layer sign-in cleanly
    const verifyOtpRes = await requestJson(baseUrl, 'POST', '/api/auth/verify-sms-otp', {
      challengeId,
      otp,
    });
    assert.equal(verifyOtpRes.status, 200);
    assert.ok(verifyOtpRes.body.data.accessToken);
    assert.equal(verifyOtpRes.body.data.user.userId, created.userId);
    assert.ok(verifyOtpRes.cookies.mun_session);
  });

  // Verify LoginPage uses backend 4-layer User ID + Password auth cleanly with zero references to /api/auth/login-step1-send-otp
  const root = process.cwd();
  const loginSrc = fs.readFileSync(path.join(root, 'frontend/pages/LoginPage.tsx'), 'utf8');
  const authRoutesSrc = fs.readFileSync(path.join(root, 'server/authRoutes.ts'), 'utf8');

  assert.equal(loginSrc.includes('/api/auth/login-step1-send-otp'), false);
  assert.equal(authRoutesSrc.includes('/api/auth/login-step1-send-otp'), false);
  assert.equal(loginSrc.includes('sendStep1ClientOtp'), false);
  assert.equal(loginSrc.includes('verifyUserCredentialsInFirestore'), false);
  assert.equal(loginSrc.includes('signInFirebaseWithEmailPassword'), false);
  assert.ok(loginSrc.includes('/api/auth/login-credentials'));
  assert.ok(loginSrc.includes('/api/auth/verify-captcha'));
  assert.ok(loginSrc.includes('/api/auth/verify-sms-otp'));
  assert.ok(loginSrc.includes('/api/auth/verify-totp'));
  assert.ok(loginSrc.includes('onLoginSuccess'));
  assert.ok(loginSrc.includes('errorMsg'));
  assert.ok(loginSrc.includes('setErrorMsg'));
  assert.ok(loginSrc.includes('SecurityApiError'));
  assert.ok(loginSrc.includes('successMsg'));
  assert.ok(loginSrc.includes('rememberMe'));
});

test('22. Serverless api/index handler awaits async auth response, handles getter-only req.body, and returns 404 on removed login-step1-send-otp', async () => {
  const { default: serverlessHandler } = await import('../api/index.js');
  const httpMod = await import('node:http');

  let handlerReturnedPromise = false;
  let responseFinishedBeforePromiseSettled = true;

  const server = httpMod.createServer((req, res) => {
    // Simulate Vercel lazy getter-only req.body descriptor on Node IncomingMessage
    Object.defineProperty(req, 'body', {
      get() {
        return undefined;
      },
      configurable: true,
      enumerable: true,
    });
    const maybePromise = serverlessHandler(req, res);
    handlerReturnedPromise = Boolean(maybePromise && typeof maybePromise.then === 'function');
    if (maybePromise && typeof maybePromise.then === 'function') {
      void maybePromise.then(() => {
        responseFinishedBeforePromiseSettled = res.writableEnded;
      });
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const removedRes = await fetch(`${baseUrl}/api/index?__path=/api/auth/login-step1-send-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ userId: 'mamunreja482@GMAIL.COM', password: 'Manager@2026!' }),
    });
    assert.equal(removedRes.status, 404);

    const res = await fetch(`${baseUrl}/api/index?__path=/api/auth/login-credentials`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        userId: 'mamunreja482@GMAIL.COM',
        password: 'Manager@2026!',
      }),
    });
    const payload = (await res.json()) as {
      success: boolean;
      data?: { nextStep?: string; challengeId?: string };
    };
    assert.equal(res.status, 200);
    assert.equal(payload.success, true);
    assert.equal(payload.data?.nextStep, 'CAPTCHA');
    assert.ok(payload.data?.challengeId);
    assert.equal(handlerReturnedPromise, true);
    assert.equal(responseFinishedBeforePromiseSettled, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('23. OTP security lifecycle: missing/wrong creds, SMS failure 502, resend cooldown 429, wrong/expired OTP, and cold-start replay rejection', async () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = { ...process.env };
  const realFetch = originalFetch;

  await withServer(async (baseUrl, store) => {
    // 1. Missing credentials & malformed array payload -> 422
    const missingCreds = await requestJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: '',
      password: '',
    });
    assert.equal(missingCreds.status, 422);

    const arrayBody = await requestJson(baseUrl, 'POST', '/api/auth/login-credentials', ['bad']);
    assert.equal(arrayBody.status, 422);

    // 2. Incorrect password -> 401
    const wrongCreds = await requestJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: 'MC2627110002',
      password: 'NotThePassword#1',
    });
    assert.equal(wrongCreds.status, 401);

    // 3. Production SMS gateway failure (401 from Fast2SMS, ALLOW_SANDBOX_OTP=false) returns 502 without leaking secrets
    process.env.ALLOW_SANDBOX_OTP = 'false';
    process.env.FAST2SMS_API_KEY = 'secret-live-f2s-key-should-not-leak';
    process.env.FAST2SMS_TEMPLATE_ID = '232252';
    process.env.FAST2SMS_SENDER_ID = 'MUNCMP';

    let capturedOtpSent = '';
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://www.fast2sms.com/')) {
        return new Response(
          JSON.stringify({ return: false, message: 'Invalid Authentication, Check Authorization Key' }),
          { status: 401, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return realFetch(input, init);
    }) as typeof fetch;

    const credFail = await requestJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: 'MC2627110002',
      password: 'Manager@2026!',
    });
    assert.equal(credFail.status, 200);
    const capFail = issueTestCaptcha(store);
    const smsFailRes = await requestJson(baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: credFail.body.data.challengeId,
      captchaId: capFail.id,
      captchaAnswer: capFail.answer,
    });
    assert.equal(smsFailRes.status, 502);
    assert.ok(!JSON.stringify(smsFailRes.body).includes('secret-live-f2s-key-should-not-leak'));

    // 4. SMS gateway success returns 200 without exposing OTP in response or security logs
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://www.fast2sms.com/')) {
        const parsed = init?.body ? JSON.parse(String(init.body)) : {};
        capturedOtpSent = String(parsed.variables_values || '');
        return new Response(
          JSON.stringify({ return: true, request_id: 'req-live-sec23' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return realFetch(input, init);
    }) as typeof fetch;

    const credOk = await requestJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: 'MC2627110002',
      password: 'Manager@2026!',
    });
    assert.equal(credOk.status, 200);
    const capOk = issueTestCaptcha(store);
    const step1Ok = await requestJson(baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: credOk.body.data.challengeId,
      captchaId: capOk.id,
      captchaAnswer: capOk.answer,
    });
    assert.equal(step1Ok.status, 200);
    assert.match(capturedOtpSent, /^\d{6}$/);
    assert.equal(step1Ok.body.data.sandboxOtpPreview, undefined);
    assert.equal(step1Ok.body.data.deliveryStatus, 'DELIVERED');
    for (const logEntry of store.securityLogs) {
      assert.ok(!logEntry.summary.includes(capturedOtpSent), 'Plaintext OTP must never appear in security logs');
      assert.ok(!logEntry.summary.includes('Manager@2026!'), 'Plaintext password must never appear in security logs');
    }

    const ch2Id = String(step1Ok.body.data.challengeId);

    // 5. Repeated resend-otp within cooldown returns 429
    const repeatResend = await requestJson(baseUrl, 'POST', '/api/auth/resend-otp', {
      challengeId: ch2Id,
    });
    assert.equal(repeatResend.status, 429);

    // 6. Incorrect OTP returns 401
    const badOtpRes = await requestJson(baseUrl, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: ch2Id,
      otp: capturedOtpSent === '000000' ? '111111' : '000000',
    });
    assert.equal(badOtpRes.status, 401);
    assert.match(badOtpRes.body.message, /attempt\(s\) remaining/i);

    // 7. Valid OTP advances MC2627110002 to Stage 4 TOTP without issuing early session, completes Step 4, and burns ch2Id against cold-start replay
    const goodOtpRes = await requestJson(baseUrl, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: ch2Id,
      otp: capturedOtpSent,
    });
    assert.equal(goodOtpRes.status, 200);
    assert.equal(goodOtpRes.body.data.nextStep, 'TOTP');
    assert.equal(goodOtpRes.body.data.accessToken, undefined);
    assert.equal(goodOtpRes.cookies.mun_session, undefined);
    const mgrStep4Totp = new OTPAuth.TOTP({
      issuer: 'MUN COMPUTER',
      label: String(goodOtpRes.body.data.accountLabel || 'MC2627110002'),
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(String(goodOtpRes.body.data.manualSecret)),
    });
    const goodTotpRes = await requestJson(baseUrl, 'POST', '/api/auth/verify-totp', {
      challengeId: goodOtpRes.body.data.challengeId,
      code: mgrStep4Totp.generate(),
    });
    assert.equal(goodTotpRes.status, 200);
    assert.ok(goodTotpRes.body.data.accessToken);
    assert.equal(goodTotpRes.body.data.user.userId, 'MC2627110002');

    store.authChallenges.clear(); // Simulate serverless cold-start eviction of in-memory Map
    const replayOtpRes = await requestJson(baseUrl, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: ch2Id,
      otp: capturedOtpSent,
    });
    assert.equal(replayOtpRes.status, 403);

    // 8. Expired OTP is rejected with 400
    const credExp = await requestJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: 'MC2627110002',
      password: 'Manager@2026!',
    });
    assert.equal(credExp.status, 200);
    const capExp = issueTestCaptcha(store);
    const step1Exp = await requestJson(baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: credExp.body.data.challengeId,
      captchaId: capExp.id,
      captchaAnswer: capExp.answer,
    });
    assert.equal(step1Exp.status, 200);
    const expChId = String(step1Exp.body.data.challengeId);
    const trackedExp = store.authChallenges.get(expChId)!;
    trackedExp.otpExpiresAt = Date.now() - 5000;
    const expiredOtpAttempt = await requestJson(baseUrl, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: expChId,
      otp: capturedOtpSent,
    });
    assert.equal(expiredOtpAttempt.status, 400);
    assert.match(expiredOtpAttempt.body.message, /expired/i);
  }).finally(() => {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  });
});

test('24. Admin, Manager, and Staff complete 4-layer login and role-based Dashboard access', async () => {
  await withServer(async (baseUrl, store) => {
    const admin = await loginAs(baseUrl, store, 'MC2627110001', '8101352105');
    assert.equal(admin.user.role, 'ADMIN');

    const createdStaff = await createTestUser(baseUrl, admin.cookies, {
      fullName: 'Dashboard Staff Operator',
      role: 'STAFF',
      password: 'StaffDashPass#2026',
    });

    const manager = await loginAs(baseUrl, store, 'MC2627110002', 'Manager@2026!');
    assert.equal(manager.user.role, 'MANAGER');

    const staff = await loginAs(baseUrl, store, createdStaff.userId, createdStaff.password);
    assert.equal(staff.user.role, 'STAFF');

    for (const actor of [admin, manager, staff]) {
      const meRes = await requestJson(baseUrl, 'GET', '/api/auth/me', undefined, actor.cookies);
      assert.equal(meRes.status, 200);
      assert.equal(meRes.body.data.user.role, actor.user.role);

      const dashRes = await requestJson(
        baseUrl,
        'GET',
        '/api/erp/dashboard-summary',
        undefined,
        actor.cookies
      );
      assert.equal(dashRes.status, 200);
    }

    assert.equal((await requestJson(baseUrl, 'GET', '/api/users', undefined, admin.cookies)).status, 200);
    assert.equal((await requestJson(baseUrl, 'GET', '/api/users', undefined, manager.cookies)).status, 200);
    assert.equal((await requestJson(baseUrl, 'GET', '/api/users', undefined, staff.cookies)).status, 403);
  });
});

function createSecurityMemoryFirestoreDb(): Firestore {
  const docsByCol: Record<string, Map<string, Record<string, unknown>>> = {};
  const makeSnapshot = (colMap: Map<string, Record<string, unknown>>) => {
    const entries = Array.from(colMap.entries());
    return {
      empty: entries.length === 0,
      size: entries.length,
      docs: entries.map(([id, data]) => ({ id, data: () => ({ ...data }) })),
      forEach: (cb: (d: { id: string; data: () => Record<string, unknown> }) => void) => {
        for (const [id, data] of entries) cb({ id, data: () => ({ ...data }) });
      },
    };
  };
  return {
    collection: (name: string) => {
      const colMap = docsByCol[name] ?? new Map<string, Record<string, unknown>>();
      docsByCol[name] = colMap;
      return {
        doc: (id: string) => ({
          id,
          path: `${name}/${id}`,
          get: async () => {
            const val = colMap.get(id);
            return { exists: val !== undefined, id, data: () => (val ? { ...val } : undefined) };
          },
          set: async (data: Record<string, unknown>) => {
            colMap.set(id, { ...data });
          },
          delete: async () => {
            colMap.delete(id);
          },
        }),
        limit: () => ({ get: async () => makeSnapshot(colMap) }),
        orderBy: () => ({
          limit: () => ({ get: async () => makeSnapshot(colMap) }),
          get: async () => makeSnapshot(colMap),
        }),
        get: async () => makeSnapshot(colMap),
      };
    },
    batch: () => {
      const ops: Array<() => void> = [];
      return {
        set: (ref: { path?: string; id: string }, data: Record<string, unknown>) => {
          ops.push(() => {
            const col = (ref.path || '').split('/')[0];
            if (col) {
              const colMap = docsByCol[col] ?? new Map<string, Record<string, unknown>>();
              docsByCol[col] = colMap;
              colMap.set(ref.id, { ...data });
            }
          });
        },
        delete: (ref: { path?: string; id: string }) => {
          ops.push(() => {
            const col = (ref.path || '').split('/')[0];
            if (col) docsByCol[col]?.delete(ref.id);
          });
        },
        commit: async () => {
          for (const op of ops) op();
        },
      };
    },
    runTransaction: async <T>(
      fn: (tx: {
        get: (ref: { path?: string; id: string }) => Promise<{ exists: boolean; data: () => Record<string, unknown> | undefined }>;
        set: (ref: { path?: string; id: string }, data: Record<string, unknown>) => void;
      }) => Promise<T>
    ): Promise<T> => {
      const writes: Array<() => void> = [];
      const out = await fn({
        get: async (ref) => {
          const col = (ref.path || '').split('/')[0];
          const val = col ? docsByCol[col]?.get(ref.id) : undefined;
          return { exists: val !== undefined, data: () => (val ? { ...val } : undefined) };
        },
        set: (ref, data) => {
          writes.push(() => {
            const col = (ref.path || '').split('/')[0];
            if (col) {
              const colMap = docsByCol[col] ?? new Map<string, Record<string, unknown>>();
              docsByCol[col] = colMap;
              colMap.set(ref.id, { ...data });
            }
          });
        },
      });
      for (const w of writes) w();
      return out;
    },
  } as unknown as Firestore;
}

test('25. Production serverless api/index handles prototype getter req.body, Buffer body, and returns 400 on malformed JSON', async () => {
  const originalEnv = { ...process.env };
  const prevApp = (globalThis as Record<string, unknown>).__munApp;
  const prevStore = (globalThis as Record<string, unknown>).__munStore;
  (globalThis as Record<string, unknown>).__munApp = undefined;
  (globalThis as Record<string, unknown>).__munStore = undefined;
  process.env.NODE_ENV = 'production';
  process.env.VERCEL = '1';
  process.env.SESSION_SECRET = 'test-25-production-session-secret-0123456789abcdef';
  setFirestoreTestAdapter(createSecurityMemoryFirestoreDb());

  const { default: serverlessHandler } = await import('../api/index.js');

  class ProtoGetterReq extends http.IncomingMessage {}
  Object.defineProperty(ProtoGetterReq.prototype, 'body', {
    get() {
      return undefined;
    },
    configurable: false,
    enumerable: true,
  });

  const server = http.createServer((req, res) => {
    if (req.headers['x-test-mode'] === 'buffer-body') {
      (req as any).body = Buffer.from(
        JSON.stringify({
          userId: 'MC2627110001',
          password: process.env.ADMIN_DEFAULT_PASSWORD || '8101352105',
        }),
        'utf8'
      );
    } else if (req.headers['x-test-mode'] === 'proto-getter') {
      Object.setPrototypeOf(req, ProtoGetterReq.prototype);
    }
    void serverlessHandler(req, res);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Pre-parsed Buffer body works cleanly
    const bufRes = await fetch(`${baseUrl}/api/auth/login-credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-mode': 'buffer-body' },
      body: '{}',
    });
    assert.equal(bufRes.status, 200);
    const bufJson = (await bufRes.json()) as any;
    assert.equal(bufJson.data?.nextStep, 'CAPTCHA');

    // 2. Prototype getter-only req.body works cleanly (invalid password returns 401, never 500 or 422)
    const protoRes = await fetch(`${baseUrl}/api/auth/login-credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-mode': 'proto-getter' },
      body: JSON.stringify({
        userId: 'MC2627110002',
        password: 'WrongProtoPassword#1',
      }),
    });
    assert.equal(protoRes.status, 401);

    // 3. Malformed JSON body returns structured 400 JSON (never HTTP 500)
    const badJsonRes = await fetch(`${baseUrl}/api/auth/login-credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad-json',
    });
    assert.equal(badJsonRes.status, 400);
    const badJson = (await badJsonRes.json()) as any;
    assert.equal(badJson.success, false);
  } finally {
    setFirestoreTestAdapter(null);
    process.env = originalEnv;
    (globalThis as Record<string, unknown>).__munApp = prevApp;
    (globalThis as Record<string, unknown>).__munStore = prevStore;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('26. Serverless api/index cold-start fast CAPTCHA issues valid signed cap1 challenge verified by full server', async () => {
  const originalEnv = { ...process.env };
  const realFetch = globalThis.fetch;
  const prevApp = (globalThis as Record<string, unknown>).__munApp;
  const prevStore = (globalThis as Record<string, unknown>).__munStore;
  (globalThis as Record<string, unknown>).__munApp = undefined;
  (globalThis as Record<string, unknown>).__munStore = undefined;
  process.env.NODE_ENV = 'production';
  process.env.VERCEL = '1';
  process.env.SESSION_SECRET = 'test-26-production-session-secret-0123456789abcdef';
  process.env.ALLOW_SANDBOX_OTP = 'false';
  process.env.FAST2SMS_API_KEY = 'mock-live-fast2sms-key-test26';
  process.env.FAST2SMS_TEMPLATE_ID = '232252';
  process.env.FAST2SMS_SENDER_ID = 'MUNCMP';
  setFirestoreTestAdapter(createSecurityMemoryFirestoreDb());

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://www.fast2sms.com/')) {
      return new Response(
        JSON.stringify({ return: true, request_id: 'req-live-sec26' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return realFetch(input, init);
  }) as typeof fetch;

  const { default: serverlessHandler } = await import('../api/index.js');
  const server = http.createServer((req, res) => {
    void serverlessHandler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Cold-start GET /api/auth/captcha hits lightweight fast-path without booting Express app
    const capRes = await fetch(`${baseUrl}/api/index?__path=/api/auth/captcha`);
    assert.equal(capRes.status, 200);
    const capJson = (await capRes.json()) as {
      success: boolean;
      data?: { challengeId?: string; svg?: string };
    };
    assert.equal(capJson.success, true);
    assert.ok(capJson.data?.challengeId?.startsWith('cap1.'));
    assert.ok(capJson.data?.svg?.includes('<svg'));
    assert.equal((globalThis as Record<string, unknown>).__munApp, undefined);

    // Extract rendered characters from SVG <text> tags in horizontal x-order
    const textMatches = Array.from(
      String(capJson.data?.svg || '').matchAll(/<text[^>]*x="([\d.]+)"[^>]*>([^<]+)<\/text>/g)
    ).map((m) => ({ x: Number(m[1]), ch: m[2] }));
    textMatches.sort((a, b) => a.x - b.x);
    const answer = textMatches.map((t) => t.ch).join('').trim();
    assert.equal(answer.length, 5);

    // 2. Subsequent login-credentials boots full serverless app and verify-captcha accepts cold-start cap1 token
    const credRes = await fetch(`${baseUrl}/api/index?__path=/api/auth/login-credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: 'MC2627110002',
        password: 'Manager@2026!',
      }),
    });
    assert.equal(credRes.status, 200);
    const credJson = (await credRes.json()) as { data?: { challengeId?: string } };
    assert.ok(credJson.data?.challengeId);

    const verifyRes = await fetch(`${baseUrl}/api/index?__path=/api/auth/verify-captcha`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        challengeId: credJson.data?.challengeId,
        captchaId: capJson.data?.challengeId,
        captchaAnswer: answer,
      }),
    });
    assert.equal(verifyRes.status, 200);
    const verifyJson = (await verifyRes.json()) as {
      success: boolean;
      data?: { nextStep?: string; sandboxOtpPreview?: unknown };
    };
    assert.equal(verifyJson.success, true);
    assert.equal(verifyJson.data?.nextStep, 'SMS_OTP');
    assert.equal(verifyJson.data?.sandboxOtpPreview, undefined);
  } finally {
    setFirestoreTestAdapter(null);
    globalThis.fetch = realFetch;
    process.env = originalEnv;
    (globalThis as Record<string, unknown>).__munApp = prevApp;
    (globalThis as Record<string, unknown>).__munStore = prevStore;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('27. Step 2 OTP status message & optional post-login TOTP otpauth://totp/ URI (issuer: MUN COMPUTER), QR code, verification, and recovery code flow', async () => {
  await withServer(async (baseUrl, store) => {
    const credRes = await requestJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: 'MC2627110002',
      password: 'Manager@2026!',
    });
    assert.equal(credRes.status, 200);
    const cap = issueTestCaptcha(store);

    const step2Res = await requestJson(baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: credRes.body.data.challengeId,
      captchaId: cap.id,
      captchaAnswer: cap.answer,
    });
    assert.equal(step2Res.status, 200);
    assert.equal(step2Res.body.message, 'OTP sent to your registered mobile number');
    assert.ok(step2Res.body.data.sandboxOtpPreview);

    const step3Res = await requestJson(baseUrl, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: step2Res.body.data.challengeId,
      otp: step2Res.body.data.sandboxOtpPreview,
    });
    assert.equal(step3Res.status, 200);
    assert.equal(step3Res.body.data.nextStep, 'TOTP');
    assert.equal(step3Res.body.data.requiresSetup, true);
    assert.equal(step3Res.cookies.mun_session, undefined);
    assert.equal(step3Res.body.data.issuer, 'MUN COMPUTER');
    assert.ok(
      typeof step3Res.body.data.otpauthUri === 'string' &&
        step3Res.body.data.otpauthUri.startsWith('otpauth://totp/'),
      'Expected valid otpauth://totp/ URI on Stage 4 TOTP setup handoff'
    );
    assert.ok(
      step3Res.body.data.otpauthUri.includes('issuer=MUN%20COMPUTER'),
      'Expected issuer=MUN%20COMPUTER in otpauth URI'
    );
    assert.ok(
      typeof step3Res.body.data.qrCodeDataUrl === 'string' &&
        step3Res.body.data.qrCodeDataUrl.startsWith('data:image/png;base64,'),
      'Expected scannable PNG QR code data URL'
    );
    assert.ok(
      typeof step3Res.body.data.manualSecret === 'string' &&
        step3Res.body.data.manualSecret.length >= 16,
      'Expected manual setup key'
    );

    const parsedTotp = OTPAuth.URI.parse(step3Res.body.data.otpauthUri) as OTPAuth.TOTP;
    assert.equal(parsedTotp.issuer, 'MUN COMPUTER');
    const step1Time = Date.now() - 30_000;
    const code = parsedTotp.generate({ timestamp: step1Time });
    const invalidCode = code === '000000' ? '111111' : '000000';

    const invalidConfirmRes = await requestJson(baseUrl, 'POST', '/api/auth/verify-totp', {
      challengeId: step3Res.body.data.challengeId,
      code: invalidCode,
    });
    assert.equal(invalidConfirmRes.status, 401);
    assert.equal(invalidConfirmRes.cookies.mun_session, undefined);

    const step4Res = await requestJson(baseUrl, 'POST', '/api/auth/verify-totp', {
      challengeId: step3Res.body.data.challengeId,
      code,
    });
    assert.equal(step4Res.status, 200);
    assert.equal(step4Res.body.data.user.userId, 'MC2627110002');
    assert.equal(step4Res.body.data.user.totpEnabled, true);
    assert.ok(step4Res.cookies.mun_session);
    assert.ok(Array.isArray(step4Res.body.data.recoveryCodes) && step4Res.body.data.recoveryCodes.length === 8);

    const erpAccessRes = await requestJson(
      baseUrl,
      'GET',
      '/api/auth/me',
      undefined,
      step4Res.cookies
    );
    assert.equal(erpAccessRes.status, 200);
    assert.equal(erpAccessRes.body.data.user.userId, 'MC2627110002');

    // Subsequent login completes via Stage 4 TOTP without regenerating QR/setup, while enrolled recovery codes remain valid on /reset-password
    const credRes2 = await requestJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: 'MC2627110002',
      password: 'Manager@2026!',
    });
    assert.equal(credRes2.status, 200);
    const cap2 = issueTestCaptcha(store);
    const step2Res2 = await requestJson(baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: credRes2.body.data.challengeId,
      captchaId: cap2.id,
      captchaAnswer: cap2.answer,
    });
    assert.equal(step2Res2.status, 200);
    assert.equal(step2Res2.body.message, 'OTP sent to your registered mobile number');

    const step3Res2 = await requestJson(baseUrl, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: step2Res2.body.data.challengeId,
      otp: step2Res2.body.data.sandboxOtpPreview,
    });
    assert.equal(step3Res2.status, 200);
    assert.equal(step3Res2.body.data.nextStep, 'TOTP');
    assert.equal(step3Res2.body.data.requiresSetup, false);
    assert.equal(step3Res2.body.data.totpEnabled, true);
    assert.equal(step3Res2.body.data.otpauthUri, undefined);
    assert.equal(step3Res2.body.data.qrCodeDataUrl, undefined);

    const step4Res2 = await requestJson(baseUrl, 'POST', '/api/auth/verify-totp', {
      challengeId: step3Res2.body.data.challengeId,
      code: parsedTotp.generate({ timestamp: Date.now() }),
    });
    assert.equal(step4Res2.status, 200);
    assert.equal(step4Res2.body.data.user.totpEnabled, true);

    const fpRes = await requestJson(baseUrl, 'POST', '/api/auth/forgot-password', { userId: 'MC2627110002' });
    assert.equal(fpRes.status, 200);
    assert.equal(fpRes.body.data.totpRequired, true);
    const recResetRes = await requestJson(baseUrl, 'POST', '/api/auth/reset-password', {
      challengeId: fpRes.body.data.challengeId,
      otp: fpRes.body.data.sandboxOtpPreview,
      totpCode: step4Res.body.data.recoveryCodes[0],
      newPassword: 'ManagerRecovery#2026!',
      confirmPassword: 'ManagerRecovery#2026!',
    });
    assert.equal(recResetRes.status, 200);
  });

  const loginTsx = fs.readFileSync(path.resolve('frontend/pages/LoginPage.tsx'), 'utf8');
  for (const requiredText of [
    'First-Time Google Authenticator Registration',
    'buildTotpOtpauthUri',
    'Open Google Authenticator on your mobile phone.',
    'Tap the + button.',
    'Select Scan a QR code.',
    'Scan the QR code displayed on your computer.',
    'Enter the generated six-digit verification code below.',
    'Complete registration and verify TOTP.',
    'Optional Manual Setup Key',
    'placeholder="000000"',
    'Complete Sign-In & Open ERP',
    'Use a single-use recovery code',
    'Start Over',
  ]) {
    assert.ok(loginTsx.includes(requiredText), `Missing expected Step 4 text/control: ${requiredText}`);
  }
});



