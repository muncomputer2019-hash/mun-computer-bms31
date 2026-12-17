import assert from 'node:assert/strict';
import * as OTPAuth from 'otpauth';
import { SecurityStore } from '../server/securityStore';
import { decryptTotpSecret, hashPassword, hmacOtp } from '../server/crypto';
import type { RoleName, ServerUser } from '../server/types';

const secretCache = new WeakMap<SecurityStore, Map<string, string>>();
const passwordCache = new WeakMap<SecurityStore, Map<string, string>>();

function getStoreSecretMap(store: SecurityStore): Map<string, string> {
  let map = secretCache.get(store);
  if (!map) {
    map = new Map<string, string>();
    secretCache.set(store, map);
  }
  return map;
}

function getStorePasswordMap(store: SecurityStore): Map<string, string> {
  let map = passwordCache.get(store);
  if (!map) {
    map = new Map<string, string>();
    passwordCache.set(store, map);
  }
  return map;
}

export function extractCookiesFromHeaders(rawList: string[]): Record<string, string> {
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

export async function postJson(
  baseUrl: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: any; cookies: Record<string, string> }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  const setCookies: string[] =
    typeof (res.headers as any).getSetCookie === 'function'
      ? (res.headers as any).getSetCookie()
      : res.headers.get('set-cookie')
      ? [res.headers.get('set-cookie')!]
      : [];
  return {
    status: res.status,
    body: parsed,
    cookies: extractCookiesFromHeaders(setCookies),
  };
}

export function issueTestCaptcha(store: SecurityStore): { id: string; answer: string } {
  const id = `test-cap-${Math.random().toString(36).slice(2, 10)}`;
  const answer = 'K7M2P';
  store.captchaChallenges.set(id, {
    id,
    answerHash: hmacOtp(answer, id),
    expiresAt: Date.now() + 60_000,
  });
  return { id, answer };
}

export async function performFourLayerLogin(
  baseUrl: string,
  store: SecurityStore,
  userId: string,
  password: string,
  options?: {
    rememberMe?: boolean;
    userAgent?: string;
    deviceName?: string;
    preserveMustChangePassword?: boolean;
  }
): Promise<{
  cookies: Record<string, string>;
  user: any;
  session: any;
  loginData: any;
  smsData: any;
  totpData: any;
  verifyData: any;
}> {
  const headers: Record<string, string> = {};
  if (options?.userAgent) headers['User-Agent'] = options.userAgent;
  if (options?.deviceName) headers['X-Device-Name'] = options.deviceName;

  const storePwds = getStorePasswordMap(store);
  const canonicalLookup = userId.trim().toUpperCase();
  const effectivePassword = storePwds.get(canonicalLookup) || password;

  // Layer 1: Credentials
  const layer1 = await postJson(
    baseUrl,
    '/api/auth/login-credentials',
    {
      userId,
      password: effectivePassword,
      rememberMe: Boolean(options?.rememberMe),
    },
    headers
  );
  assert.equal(
    layer1.status,
    200,
    `Layer 1 login-credentials failed for ${userId}: ${layer1.body?.message}`
  );
  const canonicalUserId = String(layer1.body?.data?.userId || userId);
  const ch1Id = layer1.body?.data?.challengeId;
  assert.ok(ch1Id, 'Expected ch1 challengeId');

  // Layer 2: CAPTCHA -> Dispatches Fast2SMS OTP
  const cap = issueTestCaptcha(store);
  const step1 = await postJson(
    baseUrl,
    '/api/auth/verify-captcha',
    {
      challengeId: ch1Id,
      captchaId: cap.id,
      captchaAnswer: cap.answer,
    },
    headers
  );
  assert.equal(
    step1.status,
    200,
    `Layer 2 verify-captcha failed for ${userId}: ${step1.body?.message}`
  );
  const ch2Id = step1.body?.data?.challengeId;
  const smsOtp = step1.body?.data?.sandboxOtpPreview;
  assert.ok(ch2Id && smsOtp, 'Expected ch2 challengeId and sandboxOtpPreview');

  // Verify SMS OTP -> Advances to Layer 4 TOTP when required (Admin), or issues session when 3-layer
  const stepSms = await postJson(
    baseUrl,
    '/api/auth/verify-sms-otp',
    {
      challengeId: ch2Id,
      otp: smsOtp,
    },
    headers
  );
  assert.equal(
    stepSms.status,
    200,
    `SMS OTP verification failed for ${userId}: ${stepSms.body?.message}`
  );

  let finalCookies: Record<string, string> = { ...stepSms.cookies };
  let finalVerifyData = stepSms.body.data;
  let finalUser = stepSms.body.data.user;
  let finalSession = stepSms.body.data.session;
  const totpData = stepSms.body.data;

  if (stepSms.body?.data?.nextStep === 'TOTP' && !stepSms.cookies.mun_session) {
    assert.ok(!stepSms.body?.data?.accessToken, 'SMS OTP step must NOT issue accessToken when TOTP is required');
    const ch3Id = stepSms.body?.data?.challengeId;
    assert.ok(ch3Id, 'Expected ch3 challengeId for TOTP stage');

    const storeSecrets = getStoreSecretMap(store);
    const cacheKey = canonicalUserId.toUpperCase();
    const uObj = store.findUserByUserId(canonicalUserId);
    let totpSecret: string | undefined;
    if (stepSms.body?.data?.manualSecret) {
      totpSecret = String(stepSms.body.data.manualSecret);
      storeSecrets.set(cacheKey, totpSecret);
    } else if (uObj?.totpSecretEncrypted) {
      totpSecret = decryptTotpSecret(uObj.totpSecretEncrypted, uObj.userId);
      storeSecrets.set(cacheKey, totpSecret);
    } else {
      totpSecret = storeSecrets.get(cacheKey);
    }
    assert.ok(totpSecret, `Expected TOTP secret for ${canonicalUserId}`);

    const nowMs = Date.now();
    const nowStep = Math.floor(nowMs / 30_000);
    let codeTimestamp = nowMs;
    if (uObj?.totpEnabled && typeof uObj.lastTotpStepUsed === 'number') {
      if (uObj.lastTotpStepUsed === nowStep) {
        codeTimestamp = (nowStep + 1) * 30_000;
      } else if (uObj.lastTotpStepUsed > nowStep) {
        uObj.lastTotpStepUsed = undefined;
      }
    }

    const totp = new OTPAuth.TOTP({
      issuer: 'MUN COMPUTER',
      label: String(stepSms.body?.data?.accountLabel || canonicalUserId),
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(totpSecret),
    });

    const stepTotp = await postJson(
      baseUrl,
      '/api/auth/verify-totp',
      {
        challengeId: ch3Id,
        code: totp.generate({ timestamp: codeTimestamp }),
      },
      headers
    );
    assert.equal(
      stepTotp.status,
      200,
      `Layer 4 TOTP verification failed for ${userId}: ${stepTotp.body?.message}`
    );
    assert.ok(stepTotp.cookies.mun_session, 'Expected HttpOnly mun_session cookie after Layer 4 TOTP');
    assert.ok(stepTotp.cookies.mun_csrf, 'Expected mun_csrf cookie after Layer 4 TOTP');

    finalCookies = { ...stepTotp.cookies };
    finalVerifyData = stepTotp.body.data;
    finalUser = stepTotp.body.data.user;
    finalSession = stepTotp.body.data.session;
  } else {
    assert.ok(stepSms.cookies.mun_session, 'Expected HttpOnly mun_session cookie');
    assert.ok(stepSms.cookies.mun_csrf, 'Expected mun_csrf cookie');
  }

  if (!options?.preserveMustChangePassword && finalUser?.mustChangePassword) {
    const rotatedPassword = `${effectivePassword}_Rotated#26`;
    const cookieHeader = Object.entries(finalCookies)
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('; ');
    const pwdRes = await postJson(
      baseUrl,
      `/api/users/${encodeURIComponent(canonicalUserId)}/change-password`,
      {
        currentPassword: effectivePassword,
        newPassword: rotatedPassword,
        confirmPassword: rotatedPassword,
      },
      {
        ...headers,
        Cookie: cookieHeader,
        'X-CSRF-Token': finalCookies.mun_csrf,
      }
    );
    assert.equal(
      pwdRes.status,
      200,
      `Automatic first-login password update failed for ${canonicalUserId}: ${pwdRes.body?.message}`
    );
    storePwds.set(canonicalUserId.toUpperCase(), rotatedPassword);
    finalCookies = {
      ...finalCookies,
      ...pwdRes.cookies,
    };
    if (pwdRes.body?.data?.csrfToken) {
      finalCookies.mun_csrf = pwdRes.body.data.csrfToken;
      finalVerifyData = {
        ...finalVerifyData,
        csrfToken: pwdRes.body.data.csrfToken,
      };
    }
    if (pwdRes.body?.data?.accessToken) {
      finalCookies.mun_session = finalCookies.mun_session || pwdRes.body.data.accessToken;
      finalVerifyData = {
        ...finalVerifyData,
        accessToken: pwdRes.body.data.accessToken,
      };
    }
    if (pwdRes.body?.data?.user) {
      finalUser = pwdRes.body.data.user;
    } else {
      finalUser.mustChangePassword = false;
      finalUser.passwordMigrationRequired = false;
    }
  }

  return {
    cookies: finalCookies,
    user: finalUser,
    session: finalSession,
    loginData: step1.body.data,
    smsData: step1.body.data,
    totpData,
    verifyData: finalVerifyData,
  };
}

export async function createTestUser(
  baseUrl: string,
  adminCookies: Record<string, string>,
  params: {
    fullName?: string;
    role: 'STAFF' | 'MANAGER';
    mobile?: string;
    email?: string;
    password?: string;
    departmentCode?: string;
  }
): Promise<{ userId: string; password: string; user: any }> {
  const pwd = params.password || 'TestStrong@2026!';
  const randSuffix = Math.floor(1000000 + Math.random() * 8999999);
  const mobile = params.mobile || `+91987${randSuffix}`;
  const cookieHeader = Object.entries(adminCookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');

  const res = await postJson(
    baseUrl,
    '/api/users',
    {
      fullName: params.fullName || `Test ${params.role} ${randSuffix}`,
      role: params.role,
      mobile,
      email: params.email || `test.${params.role.toLowerCase()}.${randSuffix}@muncomputer.local`,
      address: 'Domkal Service Desk, Murshidabad',
      departmentCode: params.departmentCode || 'DEPT-CSC',
      password: pwd,
      confirmPassword: pwd,
    },
    {
      Cookie: cookieHeader,
      'X-CSRF-Token': adminCookies.mun_csrf,
    }
  );
  assert.equal(res.status, 201, `Failed creating test ${params.role}: ${res.body?.message}`);
  return {
    userId: res.body.data.user.userId,
    password: pwd,
    user: res.body.data.user,
  };
}

export function seedLegacyTestUser(
  store: SecurityStore,
  params: {
    role: RoleName;
    fullName?: string;
    mobile?: string;
    email?: string;
    password?: string;
    departmentCode?: string;
    customPermissions?: Record<string, boolean>;
  }
): { userId: string; password: string; user: ServerUser } {
  const pwd = params.password || 'LegacyStrong@2026!';
  const randSuffix = Math.floor(1000000 + Math.random() * 8999999);
  const nextSeq = store.users.reduce((m, u) => Math.max(m, u.id), 0) + 1;
  const userId = `MCLEG${String(nextSeq).padStart(7, '0')}`;
  const now = new Date().toISOString();
  const rec: ServerUser = {
    id: nextSeq,
    userId,
    isMasterAdmin: false,
    fullName: params.fullName || `Legacy ${params.role} ${randSuffix}`,
    role: params.role,
    mobile: params.mobile || `+91986${randSuffix}`,
    email: params.email || `legacy.${params.role.toLowerCase()}.${randSuffix}@muncomputer.local`,
    address: 'Domkal Legacy Archive, Murshidabad',
    designation: `Legacy ${params.role}`,
    departmentCode: params.departmentCode || 'DEPT-CSC',
    joiningDate: now.slice(0, 10),
    passwordHash: hashPassword(pwd),
    passwordAlgo: 'bcrypt-12',
    mustChangePassword: false,
    isFirstLogin: false,
    passwordChanged: true,
    branch: 'Main Service Center',
    status: 'ACTIVE',
    mobileVerified: true,
    emailVerified: true,
    failedLoginAttempts: 0,
    lockedUntil: null,
    createdBy: 'LEGACY_SEED',
    createdAt: now,
    updatedAt: now,
    passwordChangedAt: now,
    customPermissions: params.customPermissions ? { ...params.customPermissions } : {},
  };
  store.users.push(rec);
  return { userId, password: pwd, user: rec };
}

export async function grantStaffServiceAccess(
  baseUrl: string,
  adminCookies: Record<string, string>,
  managerCookies: Record<string, string>,
  staffUserId: string,
  serviceIds: string[],
  permissions: string[] = ['VIEW', 'ADD', 'EDIT', 'ASSIGN', 'EXECUTE']
): Promise<void> {
  const adminHeaders = {
    Cookie: Object.entries(adminCookies)
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('; '),
    'X-CSRF-Token': adminCookies.mun_csrf,
  };
  const mgrHeaders = {
    Cookie: Object.entries(managerCookies)
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('; '),
    'X-CSRF-Token': managerCookies.mun_csrf,
  };

  for (const serviceId of serviceIds) {
    const msa = await postJson(
      baseUrl,
      '/api/service-permissions/manager-assignments',
      {
        managerUserId: 'MC2627110002',
        serviceId,
        serviceName: `Service ${serviceId}`,
        departmentCode: 'DEPT-CSC',
        permissions,
      },
      adminHeaders
    );
    assert.equal(msa.status, 201, `Failed MSA assignment for ${serviceId}: ${msa.body?.message}`);

    const reqRes = await postJson(
      baseUrl,
      '/api/service-permissions/staff-requests',
      {
        staffUserId,
        serviceId,
        requestedPermissions: permissions,
        reason: 'Test suite operational permission',
      },
      mgrHeaders
    );
    assert.equal(reqRes.status, 201, `Failed SSR submission for ${serviceId}: ${reqRes.body?.message}`);

    const approveRes = await postJson(
      baseUrl,
      `/api/service-permissions/staff-requests/${reqRes.body.data.requestCode}/decide`,
      { decision: 'APPROVE', notes: 'Approved for automated test execution' },
      adminHeaders
    );
    assert.equal(approveRes.status, 200, `Failed SSR approval for ${serviceId}: ${approveRes.body?.message}`);
  }
}
