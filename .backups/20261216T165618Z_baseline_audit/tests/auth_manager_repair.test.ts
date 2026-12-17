import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import * as OTPAuth from 'otpauth';
import type { Firestore } from 'firebase-admin/firestore';
import { createApp } from '../server/app.js';
import { AnnapurnaStore } from '../server/annapurnaStore.js';
import { CscStore } from '../server/cscStore.js';
import { decryptTotpSecret } from '../server/crypto.js';
import { ErpStore } from '../server/erpStore.js';
import { FinanceStore } from '../server/finance/financeStore.js';
import { setFirestoreTestAdapter, syncUserRecordToFirebase } from '../server/firebaseAdminDb.js';
import { Phase03Store } from '../server/phase03Store.js';
import { Phase08Store } from '../server/phase08/phase08Store.js';
import { QaStore } from '../server/phase09/qaStore.js';
import { ReportStore } from '../server/reports/reportStore.js';
import { SecurityStore } from '../server/securityStore.js';
import { SINGLE_DESIGNATED_MANAGER_UID } from '../server/seededAuthConstants.js';
import { issueTestCaptcha, performFourLayerLogin } from './testAuthHelper.js';

const MANAGER_CANONICAL_ID = 'MC2627110002';
const MANAGER_DEFAULT_PWD = 'Manager@2026!';
const MANAGER_UID = SINGLE_DESIGNATED_MANAGER_UID;
const ADMIN_CANONICAL_ID = 'MC2627110001';
const ADMIN_DEFAULT_PWD = '8101352105';

function createMemoryFirestoreAdapter() {
  const docs = new Map<string, Map<string, Record<string, unknown>>>();
  const makeSnap = (entries: Array<[string, Record<string, unknown>]>) => ({
    empty: entries.length === 0,
    size: entries.length,
    docs: entries.map(([id, data]) => ({ id, data: () => ({ ...data }) })),
    forEach: (cb: (d: { id: string; data: () => Record<string, unknown> }) => void) => {
      for (const [id, data] of entries) cb({ id, data: () => ({ ...data }) });
    },
  });

  const db = {
    collection: (name: string) => {
      const col = docs.get(name) ?? new Map<string, Record<string, unknown>>();
      docs.set(name, col);
      return {
        doc: (id: string) => ({
          id,
          path: `${name}/${id}`,
          get: async () => {
            const val = col.get(id);
            return { exists: val !== undefined, id, data: () => (val ? { ...val } : undefined) };
          },
          set: async (data: Record<string, unknown>) => {
            col.set(id, { ...(col.get(id) ?? {}), ...data });
          },
          delete: async () => {
            col.delete(id);
          },
        }),
        where: (field: string, _op: string, val: unknown) => {
          const matches = Array.from(col.entries()).filter(([, d]) => d[field] === val);
          return {
            limit: (n: number) => ({ get: async () => makeSnap(matches.slice(0, n)) }),
            get: async () => makeSnap(matches),
          };
        },
        limit: () => ({ get: async () => makeSnap(Array.from(col.entries())) }),
        orderBy: () => ({
          limit: () => ({ get: async () => makeSnap(Array.from(col.entries())) }),
          get: async () => makeSnap(Array.from(col.entries())),
        }),
        get: async () => makeSnap(Array.from(col.entries())),
      };
    },
    batch: () => {
      const ops: Array<() => void> = [];
      return {
        set: (ref: { path?: string; id: string }, data: Record<string, unknown>) => {
          ops.push(() => {
            const colName = (ref.path || '').split('/')[0];
            if (!colName) return;
            const col = docs.get(colName) ?? new Map<string, Record<string, unknown>>();
            docs.set(colName, col);
            col.set(ref.id, { ...(col.get(ref.id) ?? {}), ...data });
          });
        },
        delete: (ref: { path?: string; id: string }) => {
          ops.push(() => {
            const colName = (ref.path || '').split('/')[0];
            if (colName) docs.get(colName)?.delete(ref.id);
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
          const colName = (ref.path || '').split('/')[0];
          const val = colName ? docs.get(colName)?.get(ref.id) : undefined;
          return { exists: val !== undefined, data: () => (val ? { ...val } : undefined) };
        },
        set: (ref, data) => {
          writes.push(() => {
            const colName = (ref.path || '').split('/')[0];
            if (!colName) return;
            const col = docs.get(colName) ?? new Map<string, Record<string, unknown>>();
            docs.set(colName, col);
            col.set(ref.id, { ...(col.get(ref.id) ?? {}), ...data });
          });
        },
      });
      for (const w of writes) w();
      return out;
    },
  } as unknown as Firestore;

  return { db, docs };
}

async function withManagerTestServer(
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
}> {
  const cookieHeader = Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      'User-Agent': 'MunManagerRepairVerifier/1.0',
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
  return { status: res.status, body: parsed, cookies: nextCookies };
}

test('AUTH-02 (1-2): Manager MC2627110002 Identity, Aliases, Password Validation, Lockout & Non-Reset Invariant', async () => {
  await withManagerTestServer(async ({ baseUrl, store }) => {
    const manager = store.findUserByUserId(MANAGER_CANONICAL_ID)!;
    assert.ok(manager);
    assert.equal(manager.userId, MANAGER_CANONICAL_ID);
    assert.equal(manager.firebaseUid, MANAGER_UID);
    assert.equal(manager.role, 'MANAGER');
    assert.equal(store.isMasterAdminUser(manager), false);

    const initialPasswordHash = manager.passwordHash;
    const initialTotpSecret = manager.totpSecretEncrypted;

    // 1. Correct Manager credentials resolve across canonical ID, lowercase, email, and mobile aliases
    for (const identifier of [
      'MC2627110002',
      'mc2627110002',
      'mamunreja482@gmail.com',
      'mamunreja482@GMAIL.COM',
      '8101352105',
      '+918101352105',
    ]) {
      const credRes = await httpJson(baseUrl, 'POST', '/api/auth/login-credentials', {
        userId: identifier,
        password: MANAGER_DEFAULT_PWD,
      });
      assert.equal(credRes.status, 200, `Identifier ${identifier} should resolve Manager credentials`);
      assert.equal(credRes.body.data.nextStep, 'CAPTCHA');
      assert.equal(credRes.body.data.userId, MANAGER_CANONICAL_ID);
      assert.ok(String(credRes.body.data.challengeId || '').startsWith('ch1.'));
      assert.equal(credRes.cookies.mun_session, undefined);
      assert.equal(credRes.body.data.accessToken, undefined);
    }

    // 2. Incorrect password 1..4 returns generic 401; 5th triggers 423 lockout without resetting password or TOTP secret
    for (let i = 1; i <= 4; i += 1) {
      const failRes = await httpJson(baseUrl, 'POST', '/api/auth/login-credentials', {
        userId: MANAGER_CANONICAL_ID,
        password: `WrongMgrAttempt#${i}`,
      });
      assert.equal(failRes.status, 401);
      assert.equal(failRes.cookies.mun_session, undefined);
    }
    const fifthFail = await httpJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: MANAGER_CANONICAL_ID,
      password: 'WrongMgrAttempt#5',
    });
    assert.equal(fifthFail.status, 423);
    assert.ok(manager.lockedUntil && manager.lockedUntil > Date.now());
    assert.equal(manager.failedLoginAttempts, 5);
    assert.equal(manager.passwordHash, initialPasswordHash);
    assert.equal(manager.totpSecretEncrypted, initialTotpSecret);

    // Valid password while locked remains blocked with 423
    const validWhileLocked = await httpJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: MANAGER_CANONICAL_ID,
      password: MANAGER_DEFAULT_PWD,
    });
    assert.equal(validWhileLocked.status, 423);
  });
});

test('AUTH-02 (3-7): Mandatory 4-Layer Manager Flow — CAPTCHA Fail, SMS OTP Fail, NO Session Before TOTP, TOTP Fail & Valid 4-Layer Session', async () => {
  await withManagerTestServer(async ({ baseUrl, store }) => {
    const l1 = await httpJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: MANAGER_CANONICAL_ID,
      password: MANAGER_DEFAULT_PWD,
    });
    assert.equal(l1.status, 200);
    const ch1Id = String(l1.body.data.challengeId);

    // 3. Invalid CAPTCHA -> 422, no session
    const badCap = issueTestCaptcha(store);
    const capFail = await httpJson(baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: ch1Id,
      captchaId: badCap.id,
      captchaAnswer: 'WRONGCAP',
    });
    assert.equal(capFail.status, 422);
    assert.ok(capFail.body.data.captcha.challengeId);
    assert.equal(capFail.cookies.mun_session, undefined);

    // Valid CAPTCHA -> Stage 3 SMS_OTP
    const goodCap = issueTestCaptcha(store);
    const l2 = await httpJson(baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: ch1Id,
      captchaId: goodCap.id,
      captchaAnswer: goodCap.answer,
    });
    assert.equal(l2.status, 200);
    assert.equal(l2.body.data.nextStep, 'SMS_OTP');
    const ch2Id = String(l2.body.data.challengeId);
    const smsOtp = String(l2.body.data.sandboxOtpPreview);
    assert.ok(ch2Id.startsWith('ch2.') && /^\d{6}$/.test(smsOtp));

    // Skipping SMS OTP directly to Step 4 fails closed (403)
    const skipSms = await httpJson(baseUrl, 'POST', '/api/auth/verify-totp', {
      challengeId: ch2Id,
      code: '123456',
    });
    assert.equal(skipSms.status, 403);

    // 4. Invalid SMS OTP -> 401 for 5 attempts, 429 on 6th; never sets session
    for (let i = 1; i <= 5; i += 1) {
      const otpFail = await httpJson(baseUrl, 'POST', '/api/auth/verify-sms-otp', {
        challengeId: ch2Id,
        otp: smsOtp === '000000' ? '111111' : '000000',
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

    // 5. Valid SMS OTP without TOTP advances ONLY to Stage 4 TOTP (NO session / cookie / accessToken / user)
    const f1 = await httpJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: MANAGER_CANONICAL_ID,
      password: MANAGER_DEFAULT_PWD,
    });
    const fCap = issueTestCaptcha(store);
    const f2 = await httpJson(baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: f1.body.data.challengeId,
      captchaId: fCap.id,
      captchaAnswer: fCap.answer,
    });
    const l3 = await httpJson(baseUrl, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: f2.body.data.challengeId,
      otp: f2.body.data.sandboxOtpPreview,
    });
    assert.equal(l3.status, 200);
    assert.equal(l3.body.data.nextStep, 'TOTP');
    assert.equal(l3.body.data.requiresSetup, true);
    assert.ok(String(l3.body.data.challengeId || '').startsWith('ch3.'));
    assert.ok(l3.body.data.manualSecret);
    assert.ok(l3.body.data.qrCodeDataUrl);
    assert.equal(l3.cookies.mun_session, undefined);
    assert.equal(l3.cookies.mun_csrf, undefined);
    assert.equal(l3.body.data.accessToken, undefined);
    assert.equal(l3.body.data.user, undefined);

    const meBeforeTotp = await httpJson(baseUrl, 'GET', '/api/auth/me', undefined, l3.cookies);
    assert.equal(meBeforeTotp.status, 401);

    const ch3Id = String(l3.body.data.challengeId);
    const enrolledSecret = String(l3.body.data.manualSecret);

    // 6. Invalid TOTP -> 401 for 5 attempts, 429 on 6th; no session issued
    for (let i = 1; i <= 5; i += 1) {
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

    // 7. Complete all 4 stages with valid TOTP -> authenticates final Manager session & preserves enrolled secret
    const g1 = await httpJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: MANAGER_CANONICAL_ID,
      password: MANAGER_DEFAULT_PWD,
    });
    const gCap = issueTestCaptcha(store);
    const g2 = await httpJson(baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: g1.body.data.challengeId,
      captchaId: gCap.id,
      captchaAnswer: gCap.answer,
    });
    const g3 = await httpJson(baseUrl, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: g2.body.data.challengeId,
      otp: g2.body.data.sandboxOtpPreview,
    });
    assert.equal(g3.status, 200);
    assert.equal(g3.body.data.nextStep, 'TOTP');
    assert.equal(g3.body.data.manualSecret, enrolledSecret);

    const nowMs = Date.now();
    const mgrTotp = new OTPAuth.TOTP({
      issuer: 'MUN COMPUTER',
      label: String(g3.body.data.accountLabel || MANAGER_CANONICAL_ID),
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(enrolledSecret),
    });
    const firstCode = mgrTotp.generate({ timestamp: nowMs });
    const l4 = await httpJson(baseUrl, 'POST', '/api/auth/verify-totp', {
      challengeId: g3.body.data.challengeId,
      code: firstCode,
    });
    assert.equal(l4.status, 200);
    assert.ok(l4.cookies.mun_session);
    assert.ok(l4.cookies.mun_csrf);
    assert.ok(l4.cookies.mun_device_id);
    assert.ok(l4.body.data.accessToken);
    assert.equal(l4.body.data.user.userId, MANAGER_CANONICAL_ID);
    assert.equal(l4.body.data.user.role, 'MANAGER');
    assert.equal(l4.body.data.user.isMasterAdmin, false);
    assert.equal(l4.body.data.user.totpEnabled, true);
    assert.ok(Array.isArray(l4.body.data.recoveryCodes) && l4.body.data.recoveryCodes.length === 8);

    const mgrRec = store.findUserByUserId(MANAGER_CANONICAL_ID)!;
    const savedEncryptedSecret = mgrRec.totpSecretEncrypted;
    assert.equal(decryptTotpSecret(savedEncryptedSecret!, mgrRec.userId), enrolledSecret);

    // Subsequent login preserves enrolled secret, hides manualSecret, and enforces replay guard
    const s1 = await httpJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: MANAGER_CANONICAL_ID,
      password: MANAGER_DEFAULT_PWD,
    });
    const sCap = issueTestCaptcha(store);
    const s2 = await httpJson(baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: s1.body.data.challengeId,
      captchaId: sCap.id,
      captchaAnswer: sCap.answer,
    });
    const s3 = await httpJson(baseUrl, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: s2.body.data.challengeId,
      otp: s2.body.data.sandboxOtpPreview,
    });
    assert.equal(s3.status, 200);
    assert.equal(s3.body.data.nextStep, 'TOTP');
    assert.equal(s3.body.data.requiresSetup, false);
    assert.equal(s3.body.data.manualSecret, undefined);
    assert.equal(mgrRec.totpSecretEncrypted, savedEncryptedSecret);

    const replayAttempt = await httpJson(baseUrl, 'POST', '/api/auth/verify-totp', {
      challengeId: s3.body.data.challengeId,
      code: firstCode,
    });
    assert.equal(replayAttempt.status, 401);

    const nextCode = mgrTotp.generate({ timestamp: nowMs + 30_000 });
    const s4 = await httpJson(
      baseUrl,
      'POST',
      '/api/auth/verify-totp',
      {
        challengeId: s3.body.data.challengeId,
        code: nextCode,
      },
      { mun_device_id: l4.cookies.mun_device_id }
    );
    assert.equal(s4.status, 200);
    assert.equal(s4.body.data.device.isNewDevice, false);
  });
});

test('AUTH-02 (8, 10, 12): Manager Role Authorization, Session Validation, Refresh, Logout & Master Admin Unlock Regression', async () => {
  await withManagerTestServer(async ({ baseUrl, store }) => {
    const adminLogin = await performFourLayerLogin(
      baseUrl,
      store,
      ADMIN_CANONICAL_ID,
      ADMIN_DEFAULT_PWD
    );
    const mgrLogin = await performFourLayerLogin(
      baseUrl,
      store,
      MANAGER_CANONICAL_ID,
      MANAGER_DEFAULT_PWD
    );

    // 8. Manager role authorization boundaries
    const allowedCustomers = await httpJson(
      baseUrl,
      'GET',
      '/api/erp/customers',
      undefined,
      mgrLogin.cookies
    );
    assert.equal(allowedCustomers.status, 200);

    const allowedUsersList = await httpJson(baseUrl, 'GET', '/api/users', undefined, mgrLogin.cookies);
    assert.equal(allowedUsersList.status, 200);

    // Manager CANNOT create ADMIN or MANAGER accounts (403)
    const blockCreateAdmin = await httpJson(
      baseUrl,
      'POST',
      '/api/users',
      {
        fullName: 'Blocked Secondary Admin',
        role: 'ADMIN',
        mobile: '+919800001111',
        address: 'Domkal Murshidabad WB 742406',
        useStandardDefaultPassword: true,
      },
      mgrLogin.cookies
    );
    assert.equal(blockCreateAdmin.status, 403);

    const blockCreateManager = await httpJson(
      baseUrl,
      'POST',
      '/api/users',
      {
        fullName: 'Blocked Secondary Manager',
        role: 'MANAGER',
        mobile: '+919800001112',
        address: 'Domkal Murshidabad WB 742406',
        useStandardDefaultPassword: true,
      },
      mgrLogin.cookies
    );
    assert.equal(blockCreateManager.status, 403);

    // Manager CANNOT reset Admin authenticator (403)
    const blockAdminResetTotp = await httpJson(
      baseUrl,
      'POST',
      `/api/auth/admin/reset-authenticator/${ADMIN_CANONICAL_ID}`,
      {},
      mgrLogin.cookies
    );
    assert.equal(blockAdminResetTotp.status, 403);

    // 12. Master Admin unlock regression: Manager blocked (403), Master Admin allowed (200)
    const adminRec = store.findUserByUserId(ADMIN_CANONICAL_ID)!;
    adminRec.failedLoginAttempts = 5;
    adminRec.lockedUntil = Date.now() + 10 * 60_000;
    adminRec.lastFailedLoginAt = new Date().toISOString();

    const mgrUnlockAdmin = await httpJson(
      baseUrl,
      'PATCH',
      `/api/users/${ADMIN_CANONICAL_ID}/status`,
      { status: 'ACTIVE' },
      mgrLogin.cookies
    );
    assert.equal(mgrUnlockAdmin.status, 403);
    assert.equal(adminRec.failedLoginAttempts, 5);

    const masterUnlockAdmin = await httpJson(
      baseUrl,
      'PATCH',
      `/api/users/${ADMIN_CANONICAL_ID}/status`,
      { status: 'ACTIVE' },
      adminLogin.cookies
    );
    assert.equal(masterUnlockAdmin.status, 200);
    assert.equal(masterUnlockAdmin.body.data.isLocked, false);
    assert.equal(adminRec.lockedUntil, null);

    // 10. Session validation, refresh rotation, and logout invalidation
    const meRes = await httpJson(baseUrl, 'GET', '/api/auth/me', undefined, mgrLogin.cookies);
    assert.equal(meRes.status, 200);
    assert.equal(meRes.body.data.user.userId, MANAGER_CANONICAL_ID);

    const statusRes = await httpJson(
      baseUrl,
      'GET',
      '/api/auth/session-status',
      undefined,
      mgrLogin.cookies
    );
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.data.authenticated, true);
    assert.equal(statusRes.body.data.user.userId, MANAGER_CANONICAL_ID);

    const refreshRes = await httpJson(
      baseUrl,
      'POST',
      '/api/auth/refresh',
      {},
      mgrLogin.cookies
    );
    assert.equal(refreshRes.status, 200);
    assert.equal(refreshRes.body.data.refreshed, true);
    assert.ok(refreshRes.cookies.mun_session);
    assert.equal(refreshRes.cookies.mun_session, mgrLogin.cookies.mun_session);
    assert.ok(
      Date.parse(refreshRes.body.data.session.expiresAt) >=
        Date.parse(mgrLogin.session.expiresAt)
    );

    // Refreshed session token stays valid on /api/auth/me
    const postRefreshMe = await httpJson(baseUrl, 'GET', '/api/auth/me', undefined, refreshRes.cookies);
    assert.equal(postRefreshMe.status, 200);
    assert.equal(postRefreshMe.body.data.user.userId, MANAGER_CANONICAL_ID);

    // Logout revokes refreshed session
    const logoutRes = await httpJson(
      baseUrl,
      'POST',
      '/api/auth/logout',
      {},
      refreshRes.cookies
    );
    assert.equal(logoutRes.status, 200);

    const postLogoutMe = await httpJson(baseUrl, 'GET', '/api/auth/me', undefined, refreshRes.cookies);
    assert.equal(postLogoutMe.status, 401);

    const postLogoutStatus = await httpJson(
      baseUrl,
      'GET',
      '/api/auth/session-status',
      undefined,
      refreshRes.cookies
    );
    assert.equal(postLogoutStatus.status, 200);
    assert.equal(postLogoutStatus.body.data.authenticated, false);
  });
});

test('AUTH-02 (9): First-Login Password Enforcement, Persistence Across Restart/Firestore Hydration & TOTP Preservation for MC2627110002', async () => {
  const mem = createMemoryFirestoreAdapter();
  setFirestoreTestAdapter(mem.db);

  let server1: http.Server | null = null;
  let server2: http.Server | null = null;

  try {
    const store1 = new SecurityStore();
    const p3_1 = new Phase03Store();
    const erp1 = new ErpStore(store1, p3_1);
    const fin1 = new FinanceStore(store1, p3_1, erp1);
    const rep1 = new ReportStore();
    const csc1 = new CscStore();
    const ann1 = new AnnapurnaStore();
    const p8_1 = new Phase08Store(store1, p3_1, erp1, fin1, rep1);
    const qa1 = new QaStore();
    const app1 = createApp(store1, {
      enableRateLimit: false,
      enableReportScheduler: false,
      enableBackupScheduler: false,
      phase03Store: p3_1,
      erpStore: erp1,
      financeStore: fin1,
      reportStore: rep1,
      cscStore: csc1,
      annapurnaStore: ann1,
      phase08Store: p8_1,
      qaStore: qa1,
    });
    server1 = http.createServer(app1);
    await new Promise<void>((r) => server1!.listen(0, '127.0.0.1', r));
    const url1 = `http://127.0.0.1:${(server1.address() as AddressInfo).port}`;

    for (const u of store1.users) {
      await syncUserRecordToFirebase(u);
    }

    const adminLogin = await performFourLayerLogin(url1, store1, ADMIN_CANONICAL_ID, ADMIN_DEFAULT_PWD);
    const tempMgrPwd = 'MgrFirstLogin#2026!';
    const permanentMgrPwd = 'MgrPermanent#2027!';

    // Admin assigns a temporary password with requireChangeOnNextLogin: true
    const setRes = await httpJson(
      url1,
      'POST',
      `/api/users/${MANAGER_CANONICAL_ID}/set-password`,
      {
        newPassword: tempMgrPwd,
        confirmPassword: tempMgrPwd,
        requireChangeOnNextLogin: true,
      },
      adminLogin.cookies
    );
    assert.equal(setRes.status, 200);

    // Manager completes 4-layer login (enrolling TOTP during Step 4 at step-1) with temporary password
    const f1 = await httpJson(url1, 'POST', '/api/auth/login-credentials', {
      userId: MANAGER_CANONICAL_ID,
      password: tempMgrPwd,
    });
    assert.equal(f1.status, 200);
    const fCap = issueTestCaptcha(store1);
    const f2 = await httpJson(url1, 'POST', '/api/auth/verify-captcha', {
      challengeId: f1.body.data.challengeId,
      captchaId: fCap.id,
      captchaAnswer: fCap.answer,
    });
    assert.equal(f2.status, 200);
    const f3 = await httpJson(url1, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: f2.body.data.challengeId,
      otp: f2.body.data.sandboxOtpPreview,
    });
    assert.equal(f3.status, 200);
    assert.equal(f3.body.data.nextStep, 'TOTP');
    assert.equal(f3.body.data.requiresSetup, true);
    const enrolledTotpSecret = String(f3.body.data.manualSecret || '');
    assert.ok(enrolledTotpSecret.length >= 16);

    const enrollTotp = new OTPAuth.TOTP({
      issuer: 'MUN COMPUTER',
      label: String(f3.body.data.accountLabel || MANAGER_CANONICAL_ID),
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(enrolledTotpSecret),
    });
    const enrollStepMinus1 = (Math.floor(Date.now() / 30_000) - 1) * 30_000;
    const firstMgrLogin = await httpJson(url1, 'POST', '/api/auth/verify-totp', {
      challengeId: f3.body.data.challengeId,
      code: enrollTotp.generate({ timestamp: enrollStepMinus1 }),
    });
    assert.equal(firstMgrLogin.status, 200);
    assert.equal(firstMgrLogin.body.data.user.mustChangePassword, true);
    assert.equal(firstMgrLogin.body.data.user.isFirstLogin, true);
    assert.equal(firstMgrLogin.body.data.user.totpEnabled, true);

    // Portal routes are locked with 403 until first-login password is changed
    const lockedErp = await httpJson(
      url1,
      'GET',
      '/api/erp/customers',
      undefined,
      firstMgrLogin.cookies
    );
    assert.equal(lockedErp.status, 403);
    assert.equal(lockedErp.body?.data?.passwordChangeRequired, true);

    // Manager updates password via self-service change-password (preserving TOTP)
    const changeRes = await httpJson(
      url1,
      'POST',
      `/api/users/${MANAGER_CANONICAL_ID}/change-password`,
      {
        currentPassword: tempMgrPwd,
        newPassword: permanentMgrPwd,
        confirmPassword: permanentMgrPwd,
        revokeCurrentSession: true,
      },
      firstMgrLogin.cookies
    );
    assert.equal(changeRes.status, 200);
    assert.equal(changeRes.body.data.user.mustChangePassword, false);
    assert.equal(changeRes.body.data.user.isFirstLogin, false);

    // Reusing previous password in-session or across change-password is blocked
    const postChangeLogin = await performFourLayerLogin(
      url1,
      store1,
      MANAGER_CANONICAL_ID,
      permanentMgrPwd
    );
    const reuseAttempt = await httpJson(
      url1,
      'POST',
      `/api/users/${MANAGER_CANONICAL_ID}/change-password`,
      {
        currentPassword: permanentMgrPwd,
        newPassword: tempMgrPwd,
        confirmPassword: tempMgrPwd,
      },
      postChangeLogin.cookies
    );
    assert.equal(reuseAttempt.status, 422);

    const mgrSnapshot = store1.exportAuthSnapshot();
    const pwdHistSnapshot = Object.fromEntries(p8_1.passwordHistory.entries());

    await new Promise<void>((r) => server1!.close(() => r()));
    server1 = null;

    // Cold server restart (instance 2 hydrated from snapshot + Firestore)
    const store2 = new SecurityStore();
    const p3_2 = new Phase03Store();
    const erp2 = new ErpStore(store2, p3_2);
    const fin2 = new FinanceStore(store2, p3_2, erp2);
    const rep2 = new ReportStore();
    const csc2 = new CscStore();
    const ann2 = new AnnapurnaStore();
    const p8_2 = new Phase08Store(store2, p3_2, erp2, fin2, rep2);
    const qa2 = new QaStore();
    store2.hydrateAuthSnapshot(mgrSnapshot);
    for (const [uid, hashes] of Object.entries(pwdHistSnapshot)) {
      p8_2.passwordHistory.set(uid, [...hashes]);
    }
    const app2 = createApp(store2, {
      enableRateLimit: false,
      enableReportScheduler: false,
      enableBackupScheduler: false,
      phase03Store: p3_2,
      erpStore: erp2,
      financeStore: fin2,
      reportStore: rep2,
      cscStore: csc2,
      annapurnaStore: ann2,
      phase08Store: p8_2,
      qaStore: qa2,
    });
    server2 = http.createServer(app2);
    await new Promise<void>((r) => server2!.listen(0, '127.0.0.1', r));
    const url2 = `http://127.0.0.1:${(server2.address() as AddressInfo).port}`;

    // Old temporary password fails after restart
    const oldPwdFail = await httpJson(url2, 'POST', '/api/auth/login-credentials', {
      userId: MANAGER_CANONICAL_ID,
      password: tempMgrPwd,
    });
    assert.equal(oldPwdFail.status, 401);

    // New permanent password + existing enrolled TOTP succeeds across all 4 layers and unlocks ERP
    const step1 = await httpJson(url2, 'POST', '/api/auth/login-credentials', {
      userId: MANAGER_CANONICAL_ID,
      password: permanentMgrPwd,
    });
    assert.equal(step1.status, 200);
    const cap = issueTestCaptcha(store2);
    const step2 = await httpJson(url2, 'POST', '/api/auth/verify-captcha', {
      challengeId: step1.body.data.challengeId,
      captchaId: cap.id,
      captchaAnswer: cap.answer,
    });
    assert.equal(step2.status, 200);
    const step3 = await httpJson(url2, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: step2.body.data.challengeId,
      otp: step2.body.data.sandboxOtpPreview,
    });
    assert.equal(step3.status, 200);
    assert.equal(step3.body.data.nextStep, 'TOTP');
    assert.equal(step3.body.data.requiresSetup, false);

    const persistedTotp = new OTPAuth.TOTP({
      issuer: 'MUN COMPUTER',
      label: String(step3.body.data.accountLabel || MANAGER_CANONICAL_ID),
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(enrolledTotpSecret),
    });
    const nextValidStepMs = (Math.floor(Date.now() / 30_000) + 1) * 30_000;
    const step4 = await httpJson(url2, 'POST', '/api/auth/verify-totp', {
      challengeId: step3.body.data.challengeId,
      code: persistedTotp.generate({ timestamp: nextValidStepMs }),
    });
    assert.equal(step4.status, 200);
    assert.equal(step4.body.data.user.mustChangePassword, false);
    assert.equal(step4.body.data.user.isFirstLogin, false);

    const unlockedErp = await httpJson(
      url2,
      'GET',
      '/api/erp/customers',
      undefined,
      step4.cookies
    );
    assert.equal(unlockedErp.status, 200);
  } finally {
    setFirestoreTestAdapter(null);
    if (server1) await new Promise<void>((r) => server1!.close(() => r()));
    if (server2) await new Promise<void>((r) => server2!.close(() => r()));
  }
});
