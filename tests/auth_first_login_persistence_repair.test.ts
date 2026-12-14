import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import * as OTPAuth from 'otpauth';
import type { Firestore } from 'firebase-admin/firestore';
import { createApp } from '../server/app.js';
import { AnnapurnaStore } from '../server/annapurnaStore.js';
import { CscStore } from '../server/cscStore.js';
import { decryptTotpSecret, hashPassword } from '../server/crypto.js';
import { ErpStore } from '../server/erpStore.js';
import { FinanceStore } from '../server/finance/financeStore.js';
import {
  hydrateAuthStateFromFirebase,
  resetFirebaseAdminInitStateForTests,
  setFirestoreTestAdapter,
  syncUserRecordToFirebase,
} from '../server/firebaseAdminDb.js';
import { hydrateAllStoresFromFirestore } from '../server/firestoreRepo.js';
import { exportRuntimeStoresSnapshot, sanitizeRuntimeStateForBrowser } from '../server/persistence.js';
import { Phase03Store } from '../server/phase03Store.js';
import { Phase08Store } from '../server/phase08/phase08Store.js';
import { QaStore } from '../server/phase09/qaStore.js';
import { ReportStore } from '../server/reports/reportStore.js';
import { SecurityStore } from '../server/securityStore.js';
import { SINGLE_DESIGNATED_MANAGER_UID } from '../server/seededAuthConstants.js';
import { issueTestCaptcha, performFourLayerLogin, seedLegacyTestUser } from './testAuthHelper.js';

const ADMIN_CANONICAL_ID = 'MC2627110001';
const ADMIN_LEGACY_ALIAS = 'MC262711001';
const ADMIN_UID = 'Tdzhlv7hycUNYItrcI9G0nAWf112';
const ADMIN_DEFAULT_PWD = '8101352105';

const MANAGER_CANONICAL_ID = 'MC2627110002';
const MANAGER_UID = SINGLE_DESIGNATED_MANAGER_UID;
const MANAGER_DEFAULT_PWD = 'Manager@2026!';

function createMemoryFirestoreAdapter(options?: { failCollectionOnCommit?: string | null }) {
  const docs = new Map<string, Map<string, Record<string, unknown>>>();
  let failCollectionOnCommit = options?.failCollectionOnCommit ?? null;

  const makeSnap = (entries: Array<[string, Record<string, unknown>]>) => ({
    empty: entries.length === 0,
    size: entries.length,
    docs: entries.map(([id, data]) => ({ id, data: () => ({ ...data }) })),
    forEach: (cb: (d: { id: string; data: () => Record<string, unknown> }) => void) => {
      for (const [id, data] of entries) cb({ id, data: () => ({ ...data }) });
    },
  });

  const maybeFailCollection = (colName: string) => {
    if (failCollectionOnCommit && colName === failCollectionOnCommit) {
      throw new Error(`Simulated write failure on collection ${colName}`);
    }
  };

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
          set: async (data: Record<string, unknown>, setOpts?: { merge?: boolean }) => {
            maybeFailCollection(name);
            if (setOpts?.merge) {
              col.set(id, { ...(col.get(id) ?? {}), ...data });
            } else {
              col.set(id, { ...data });
            }
          },
          delete: async () => {
            maybeFailCollection(name);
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
      const ops: Array<{ colName: string; fn: () => void }> = [];
      return {
        set: (
          ref: { path?: string; id: string },
          data: Record<string, unknown>,
          setOpts?: { merge?: boolean }
        ) => {
          const colName = (ref.path || '').split('/')[0];
          ops.push({
            colName,
            fn: () => {
              if (!colName) return;
              const col = docs.get(colName) ?? new Map<string, Record<string, unknown>>();
              docs.set(colName, col);
              if (setOpts?.merge) {
                col.set(ref.id, { ...(col.get(ref.id) ?? {}), ...data });
              } else {
                col.set(ref.id, { ...data });
              }
            },
          });
        },
        delete: (ref: { path?: string; id: string }) => {
          const colName = (ref.path || '').split('/')[0];
          ops.push({
            colName,
            fn: () => {
              if (colName) docs.get(colName)?.delete(ref.id);
            },
          });
        },
        commit: async () => {
          for (const op of ops) {
            maybeFailCollection(op.colName);
          }
          for (const op of ops) op.fn();
        },
      };
    },
    runTransaction: async <T>(
      fn: (tx: {
        get: (ref: { path?: string; id: string }) => Promise<{ exists: boolean; data: () => Record<string, unknown> | undefined }>;
        set: (ref: { path?: string; id: string }, data: Record<string, unknown>, opts?: { merge?: boolean }) => void;
      }) => Promise<T>
    ): Promise<T> => {
      const writes: Array<{ colName: string; fn: () => void }> = [];
      const out = await fn({
        get: async (ref) => {
          const colName = (ref.path || '').split('/')[0];
          const val = colName ? docs.get(colName)?.get(ref.id) : undefined;
          return { exists: val !== undefined, data: () => (val ? { ...val } : undefined) };
        },
        set: (ref, data, setOpts) => {
          const colName = (ref.path || '').split('/')[0];
          writes.push({
            colName,
            fn: () => {
              if (!colName) return;
              const col = docs.get(colName) ?? new Map<string, Record<string, unknown>>();
              docs.set(colName, col);
              if (setOpts?.merge) {
                col.set(ref.id, { ...(col.get(ref.id) ?? {}), ...data });
              } else {
                col.set(ref.id, { ...data });
              }
            },
          });
        },
      });
      for (const w of writes) maybeFailCollection(w.colName);
      for (const w of writes) w.fn();
      return out;
    },
  } as unknown as Firestore;

  return {
    db,
    docs,
    setFailCollectionOnCommit: (col: string | null) => {
      failCollectionOnCommit = col;
    },
  };
}

async function createColdServerInstance(options?: { hydrateFromFirestore?: boolean }) {
  const store = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(store, phase03Store);
  const financeStore = new FinanceStore(store, phase03Store, erpStore);
  const reportStore = new ReportStore();
  const cscStore = new CscStore();
  const annapurnaStore = new AnnapurnaStore();
  const phase08Store = new Phase08Store(store, phase03Store, erpStore, financeStore, reportStore);
  const qaStore = new QaStore();

  if (options?.hydrateFromFirestore) {
    await hydrateAuthStateFromFirebase(store);
    await hydrateAllStoresFromFirestore({
      securityStore: store,
      phase03Store,
      erpStore,
      financeStore,
      reportStore,
      cscStore,
      annapurnaStore,
      phase08Store,
      qaStore,
    });
  }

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

  return {
    baseUrl,
    server,
    store,
    phase03Store,
    erpStore,
    financeStore,
    reportStore,
    cscStore,
    annapurnaStore,
    phase08Store,
    qaStore,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function httpJson(
  baseUrl: string,
  method: string,
  route: string,
  body?: unknown,
  cookies: Record<string, string> = {},
  extraHeaders: Record<string, string> = {}
): Promise<{ status: number; body: any; cookies: Record<string, string> }> {
  const cookieHeader = Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      'User-Agent': 'MunFirstLoginVerifier/1.0',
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

async function completeFourLayerLoginRaw(
  baseUrl: string,
  store: SecurityStore,
  userId: string,
  password: string,
  totpSecretOverride?: string,
  existingCookies: Record<string, string> = {}
): Promise<{
  cookies: Record<string, string>;
  verifyData: any;
  user: any;
  enrolledSecret: string;
}> {
  const l1 = await httpJson(
    baseUrl,
    'POST',
    '/api/auth/login-credentials',
    { userId, password },
    existingCookies
  );
  assert.equal(l1.status, 200, `Layer 1 failed for ${userId}: ${l1.body?.message}`);
  const ch1Id = String(l1.body.data.challengeId);

  const cap = issueTestCaptcha(store);
  const l2 = await httpJson(
    baseUrl,
    'POST',
    '/api/auth/verify-captcha',
    {
      challengeId: ch1Id,
      captchaId: cap.id,
      captchaAnswer: cap.answer,
    },
    existingCookies
  );
  assert.equal(l2.status, 200, `Layer 2 CAPTCHA failed for ${userId}: ${l2.body?.message}`);
  const ch2Id = String(l2.body.data.challengeId);
  const smsOtp = String(l2.body.data.sandboxOtpPreview);

  const l3 = await httpJson(
    baseUrl,
    'POST',
    '/api/auth/verify-sms-otp',
    {
      challengeId: ch2Id,
      otp: smsOtp,
    },
    existingCookies
  );
  assert.equal(l3.status, 200, `Layer 3 SMS OTP failed for ${userId}: ${l3.body?.message}`);
  if (l3.body?.data?.nextStep === 'TOTP' && !l3.cookies.mun_session) {
    assert.equal(l3.body.data.nextStep, 'TOTP');
    assert.equal(l3.cookies.mun_session, undefined, 'SMS OTP must NEVER issue mun_session before TOTP');
    assert.equal(l3.body.data.accessToken, undefined, 'SMS OTP must NEVER issue accessToken before TOTP');

    const ch3Id = String(l3.body.data.challengeId);
    const uObj = store.findUserByUserId(userId);
    const secret =
      (l3.body.data.manualSecret ? String(l3.body.data.manualSecret) : undefined) ||
      (uObj?.totpSecretEncrypted ? decryptTotpSecret(uObj.totpSecretEncrypted, uObj.userId) : undefined) ||
      totpSecretOverride;
    assert.ok(secret, `Expected TOTP secret for ${userId}`);

    const nowMs = Date.now();
    const nowStep = Math.floor(nowMs / 30_000);
    let timestamp = nowMs;
    if (uObj && typeof uObj.lastTotpStepUsed === 'number') {
      if (uObj.lastTotpStepUsed >= nowStep) {
        timestamp = (uObj.lastTotpStepUsed + 1) * 30_000;
      }
    } else if (!uObj?.totpEnabled) {
      timestamp = (nowStep - 1) * 30_000;
    }

    const totp = new OTPAuth.TOTP({
      issuer: 'MUN COMPUTER',
      label: String(l3.body.data.accountLabel || userId),
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(secret),
    });

    const l4 = await httpJson(
      baseUrl,
      'POST',
      '/api/auth/verify-totp',
      {
        challengeId: ch3Id,
        code: totp.generate({ timestamp }),
      },
      existingCookies
    );
    assert.equal(l4.status, 200, `Layer 4 TOTP failed for ${userId}: ${l4.body?.message}`);
    assert.ok(l4.cookies.mun_session);
    assert.ok(l4.cookies.mun_csrf);
    return {
      cookies: { ...existingCookies, ...l4.cookies },
      verifyData: l4.body.data,
      user: l4.body.data.user,
      enrolledSecret: secret,
    };
  }

  assert.ok(l3.cookies.mun_session);
  assert.ok(l3.cookies.mun_csrf);
  return {
    cookies: { ...existingCookies, ...l3.cookies },
    verifyData: l3.body.data,
    user: l3.body.data.user,
    enrolledSecret: totpSecretOverride || '',
  };
}

test('AUTH-03 A: Admin MC2627110001 Full 7-Step First-Login Password Persistence Across Cold Restarts, Alias/UID Docs, Partial Schema & History', async () => {
  const mem = createMemoryFirestoreAdapter();
  setFirestoreTestAdapter(mem.db);

  let inst1: Awaited<ReturnType<typeof createColdServerInstance>> | null = null;
  let inst2: Awaited<ReturnType<typeof createColdServerInstance>> | null = null;
  let inst3: Awaited<ReturnType<typeof createColdServerInstance>> | null = null;

  try {
    inst1 = await createColdServerInstance();
    for (const u of inst1.store.users) {
      await syncUserRecordToFirebase(u);
    }

    // Seed pre-existing legacy alias & UID docs in auth_users with initial first-login state
    const authCol = mem.docs.get('auth_users')!;
    const canonicalInit = authCol.get(ADMIN_CANONICAL_ID)!;
    authCol.set(ADMIN_LEGACY_ALIAS, { ...canonicalInit, userId: ADMIN_CANONICAL_ID });
    authCol.set(ADMIN_UID, { ...canonicalInit, userId: ADMIN_CANONICAL_ID, firebaseUid: ADMIN_UID });

    // A.1: First-login password-change requirement is enforced after 4-layer Admin login
    const adminNewPwd = 'AdminPermanent#2026!';
    const firstLogin = await completeFourLayerLoginRaw(
      inst1.baseUrl,
      inst1.store,
      ADMIN_CANONICAL_ID,
      ADMIN_DEFAULT_PWD
    );
    const adminTotpCipherAfterEnroll = inst1.store.findUserByUserId(ADMIN_CANONICAL_ID)!.totpSecretEncrypted;
    assert.ok(adminTotpCipherAfterEnroll);
    assert.equal(firstLogin.user.mustChangePassword, true);
    assert.equal(firstLogin.user.passwordMigrationRequired, true);
    assert.equal(firstLogin.user.isFirstLogin, true);
    assert.equal(firstLogin.user.passwordChanged, false);

    // ERP routes are blocked until first-login password is changed; /api/auth/me stays allowed
    const blockedErp = await httpJson(
      inst1.baseUrl,
      'GET',
      '/api/erp/customers',
      undefined,
      firstLogin.cookies
    );
    assert.equal(blockedErp.status, 403);
    assert.equal(blockedErp.body?.data?.passwordChangeRequired, true);

    const allowedMe = await httpJson(inst1.baseUrl, 'GET', '/api/auth/me', undefined, firstLogin.cookies);
    assert.equal(allowedMe.status, 200);
    assert.equal(allowedMe.body.data.user.mustChangePassword, true);

    // A.2: Successful self-service password change (revokeCurrentSession: true)
    const changeRes = await httpJson(
      inst1.baseUrl,
      'POST',
      `/api/users/${ADMIN_CANONICAL_ID}/change-password`,
      {
        currentPassword: ADMIN_DEFAULT_PWD,
        newPassword: adminNewPwd,
        confirmPassword: adminNewPwd,
        revokeCurrentSession: true,
      },
      firstLogin.cookies
    );
    assert.equal(changeRes.status, 200);
    assert.equal(changeRes.body.data.changed, true);
    assert.equal(changeRes.body.data.user.mustChangePassword, false);
    assert.equal(changeRes.body.data.user.passwordMigrationRequired, false);
    assert.equal(changeRes.body.data.user.isFirstLogin, false);
    assert.equal(changeRes.body.data.user.passwordChanged, true);
    assert.equal(changeRes.body.data.user.passwordHistory, undefined, 'Public user must never expose passwordHistory');
    assert.equal(changeRes.body.data.user.passwordHash, undefined, 'Public user must never expose passwordHash');

    // Old pre-change session is revoked immediately
    const oldMeAfterChange = await httpJson(
      inst1.baseUrl,
      'GET',
      '/api/auth/me',
      undefined,
      firstLogin.cookies
    );
    assert.equal(oldMeAfterChange.status, 401);

    // A.3: Verify durable persistence across canonical doc, alias/UID docs, phase08CoreConfig, and no plaintext
    const canonicalDoc = authCol.get(ADMIN_CANONICAL_ID)!;
    const aliasDoc = authCol.get(ADMIN_LEGACY_ALIAS)!;
    const uidDoc = authCol.get(ADMIN_UID)!;
    for (const [docLabel, doc] of [
      [ADMIN_CANONICAL_ID, canonicalDoc],
      [ADMIN_LEGACY_ALIAS, aliasDoc],
      [ADMIN_UID, uidDoc],
    ] as const) {
      assert.equal(doc.mustChangePassword, false, `${docLabel}.mustChangePassword must be false`);
      assert.equal(doc.passwordMigrationRequired, false, `${docLabel}.passwordMigrationRequired must be false`);
      assert.equal(doc.isFirstLogin, false, `${docLabel}.isFirstLogin must be false`);
      assert.equal(doc.passwordChanged, true, `${docLabel}.passwordChanged must be true`);
      assert.ok(Array.isArray(doc.passwordHistory) && (doc.passwordHistory as string[]).length >= 2);
      const serialized = JSON.stringify(doc);
      assert.equal(serialized.includes(ADMIN_DEFAULT_PWD), false, `${docLabel} must never store plaintext initial password`);
      assert.equal(serialized.includes(adminNewPwd), false, `${docLabel} must never store plaintext new password`);
    }

    const p8CoreDoc = mem.docs.get('systemSecurityConfig')?.get('phase08CoreConfig');
    assert.ok(p8CoreDoc);
    const pwdShardIds: string[] =
      (p8CoreDoc.shardRefs as Record<string, { shardIds?: string[] }> | undefined)?.passwordHistory?.shardIds ?? [];
    assert.ok(pwdShardIds.length > 0, 'Expected sharded passwordHistory entry in systemSecurityConfig/phase08CoreConfig');
    const sysChunks = mem.docs.get('systemSecurityChunks');
    const restoredAdminHistory = pwdShardIds
      .flatMap((sid) => ((sysChunks?.get(sid)?.items as Array<[string, string[]]>) ?? []))
      .find(([uid]) => uid === ADMIN_CANONICAL_ID)?.[1];
    assert.ok(Array.isArray(restoredAdminHistory) && restoredAdminHistory.length >= 2);

    // Browser-sanitized runtime snapshot must strip passwordHistory and passwordHash
    const runtimeSnapJson = JSON.stringify(
      sanitizeRuntimeStateForBrowser(
        exportRuntimeStoresSnapshot(inst1.erpStore, inst1.phase03Store, {
          phase08Store: inst1.phase08Store,
        })
      )
    );
    assert.equal(runtimeSnapJson.includes('"passwordHistory"'), false);
    assert.equal(runtimeSnapJson.includes('"passwordHash"'), false);

    // A.4: Login after change -> logout -> verify logout revokes session cleanly
    const postChangeLogin1 = await completeFourLayerLoginRaw(
      inst1.baseUrl,
      inst1.store,
      ADMIN_CANONICAL_ID,
      adminNewPwd,
      firstLogin.enrolledSecret,
      firstLogin.cookies
    );
    assert.equal(postChangeLogin1.user.mustChangePassword, false);
    assert.equal(postChangeLogin1.user.passwordMigrationRequired, false);
    assert.equal(postChangeLogin1.user.isFirstLogin, false);

    const logoutRes = await httpJson(
      inst1.baseUrl,
      'POST',
      '/api/auth/logout',
      {},
      postChangeLogin1.cookies
    );
    assert.equal(logoutRes.status, 200);
    const afterLogoutMe = await httpJson(
      inst1.baseUrl,
      'GET',
      '/api/auth/me',
      undefined,
      postChangeLogin1.cookies
    );
    assert.equal(afterLogoutMe.status, 401);

    await inst1.close();
    inst1 = null;

    // Simulate legacy/partial canonical Firestore document missing passwordMigrationRequired & isFirstLogin
    // (must STILL hydrate as cleared, NOT revert to SecurityStore constructor's passwordMigrationRequired: true!)
    delete canonicalDoc.passwordMigrationRequired;
    delete canonicalDoc.isFirstLogin;
    canonicalDoc.mustChangePassword = false;
    canonicalDoc.passwordChanged = true;

    // A.5 & A.6: Brand-new cold server hydrated SOLELY from Firestore -> revoked session stays 401,
    // old password rejected, new password completes 4-layer login with NO first-login prompt returning!
    inst2 = await createColdServerInstance({ hydrateFromFirestore: true });

    const loggedOutAfterRestart = await httpJson(
      inst2.baseUrl,
      'GET',
      '/api/auth/me',
      undefined,
      postChangeLogin1.cookies
    );
    assert.equal(loggedOutAfterRestart.status, 401, 'Logged-out session must remain 401 after cold restart');

    const oldPwdAttempt = await httpJson(inst2.baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: ADMIN_CANONICAL_ID,
      password: ADMIN_DEFAULT_PWD,
    });
    assert.equal(oldPwdAttempt.status, 401, 'Old initial Admin password must be rejected after restart');

    const adminAfterRestart = inst2.store.findUserByUserId(ADMIN_CANONICAL_ID)!;
    assert.equal(adminAfterRestart.totpSecretEncrypted, adminTotpCipherAfterEnroll, 'Admin TOTP secret must remain preserved');
    assert.equal(adminAfterRestart.mustChangePassword, false);
    assert.equal(adminAfterRestart.passwordMigrationRequired, false);
    assert.equal(adminAfterRestart.isFirstLogin, false);
    assert.equal(adminAfterRestart.passwordChanged, true);

    const reloginCold = await completeFourLayerLoginRaw(
      inst2.baseUrl,
      inst2.store,
      ADMIN_CANONICAL_ID,
      adminNewPwd,
      firstLogin.enrolledSecret
    );
    assert.equal(reloginCold.user.mustChangePassword, false);
    assert.equal(reloginCold.user.passwordMigrationRequired, false);
    assert.equal(reloginCold.user.isFirstLogin, false);
    assert.equal(reloginCold.user.passwordChanged, true);

    const meCold = await httpJson(inst2.baseUrl, 'GET', '/api/auth/me', undefined, reloginCold.cookies);
    assert.equal(meCold.status, 200);
    assert.equal(meCold.body.data.user.mustChangePassword, false);
    assert.equal(meCold.body.data.user.passwordMigrationRequired, false);
    assert.equal(meCold.body.data.user.isFirstLogin, false);

    const statusCold = await httpJson(
      inst2.baseUrl,
      'GET',
      '/api/auth/session-status',
      undefined,
      reloginCold.cookies
    );
    assert.equal(statusCold.status, 200);
    assert.equal(statusCold.body.data.authenticated, true);
    assert.equal(statusCold.body.data.user.mustChangePassword, false);
    assert.equal(statusCold.body.data.user.isFirstLogin, false);

    const refreshCold = await httpJson(
      inst2.baseUrl,
      'POST',
      '/api/auth/refresh',
      {},
      reloginCold.cookies
    );
    assert.equal(refreshCold.status, 200);
    assert.equal(refreshCold.body.data.user.mustChangePassword, false);
    assert.equal(refreshCold.body.data.user.isFirstLogin, false);

    const erpCold = await httpJson(inst2.baseUrl, 'GET', '/api/erp/customers', undefined, refreshCold.cookies);
    assert.equal(erpCold.status, 200, 'Admin portal access must succeed without returning first-login gate');

    // A.7: Password history survived cold restart -> reusing old password via change-password is blocked (422)
    const reuseViaChange = await httpJson(
      inst2.baseUrl,
      'POST',
      `/api/users/${ADMIN_CANONICAL_ID}/change-password`,
      {
        currentPassword: adminNewPwd,
        newPassword: ADMIN_DEFAULT_PWD,
        confirmPassword: ADMIN_DEFAULT_PWD,
      },
      refreshCold.cookies
    );
    assert.equal(reuseViaChange.status, 422);

    // Also test a 3rd cold restart solely from Firestore and verify password history persists
    // (simulate 60s elapsed between Boot #2 and Boot #3 so TOTP replay step resets cleanly)
    await inst2.close();
    inst2 = null;
    for (const key of [ADMIN_CANONICAL_ID, ADMIN_LEGACY_ALIAS, ADMIN_UID]) {
      const d = authCol.get(key);
      if (d) d.lastTotpStepUsed = Math.floor(Date.now() / 30_000) - 2;
    }

    inst3 = await createColdServerInstance({ hydrateFromFirestore: true });
    assert.ok((inst3.phase08Store.passwordHistory.get(ADMIN_CANONICAL_ID)?.length ?? 0) >= 2);
    const adminRelogin3 = await completeFourLayerLoginRaw(
      inst3.baseUrl,
      inst3.store,
      ADMIN_CANONICAL_ID,
      adminNewPwd,
      firstLogin.enrolledSecret
    );
    assert.equal(adminRelogin3.user.mustChangePassword, false);
    assert.equal(adminRelogin3.user.passwordMigrationRequired, false);
    assert.equal(adminRelogin3.user.isFirstLogin, false);
    const reuseThirdBoot = await httpJson(
      inst3.baseUrl,
      'POST',
      `/api/users/${ADMIN_CANONICAL_ID}/change-password`,
      {
        currentPassword: adminNewPwd,
        newPassword: ADMIN_DEFAULT_PWD,
        confirmPassword: ADMIN_DEFAULT_PWD,
      },
      adminRelogin3.cookies
    );
    assert.equal(reuseThirdBoot.status, 422);
  } finally {
    if (inst1) await inst1.close();
    if (inst2) await inst2.close();
    if (inst3) await inst3.close();
    setFirestoreTestAdapter(null);
    resetFirebaseAdminInitStateForTests();
  }
});

test('AUTH-03 B: Manager MC2627110002 Full 7-Step First-Login Password Persistence + Warm Multi-Instance Sync & Cold Restarts', async () => {
  const mem = createMemoryFirestoreAdapter();
  setFirestoreTestAdapter(mem.db);

  let instA: Awaited<ReturnType<typeof createColdServerInstance>> | null = null;
  let instB: Awaited<ReturnType<typeof createColdServerInstance>> | null = null;
  let instCold: Awaited<ReturnType<typeof createColdServerInstance>> | null = null;

  try {
    instA = await createColdServerInstance();
    // Seed Manager in first-login state (without modifying production accounts or Admin TOTP)
    const tempMgrPwd = 'MgrFirstLogin#2026!';
    const permanentMgrPwd = 'MgrPermanent#2027!';
    const mgrUserA = instA.store.findUserByUserId(MANAGER_CANONICAL_ID)!;
    mgrUserA.passwordHash = hashPassword(tempMgrPwd);
    mgrUserA.passwordAlgo = 'bcrypt-12';
    mgrUserA.mustChangePassword = true;
    mgrUserA.passwordMigrationRequired = true;
    mgrUserA.isFirstLogin = true;
    mgrUserA.passwordChanged = false;
    mgrUserA.passwordHistory = [mgrUserA.passwordHash];
    instA.phase08Store.passwordHistory.set(MANAGER_CANONICAL_ID, [mgrUserA.passwordHash]);

    for (const u of instA.store.users) {
      await syncUserRecordToFirebase(u);
    }

    // Seed pre-existing UID-keyed Manager doc in Firestore to verify alias/UID doc synchronization
    const authCol = mem.docs.get('auth_users')!;
    const mgrCanonicalInit = authCol.get(MANAGER_CANONICAL_ID)!;
    authCol.set(MANAGER_UID, { ...mgrCanonicalInit, userId: MANAGER_CANONICAL_ID, firebaseUid: MANAGER_UID });

    // Start warm Instance B hydrated from Firestore simultaneously
    instB = await createColdServerInstance({ hydrateFromFirestore: true });

    // B.1: Manager completes 4-layer login on Instance A -> first-login gate blocks ERP
    const mgrFirstLogin = await completeFourLayerLoginRaw(
      instA.baseUrl,
      instA.store,
      MANAGER_CANONICAL_ID,
      tempMgrPwd
    );
    const savedMgrTotpCipher = instA.store.findUserByUserId(MANAGER_CANONICAL_ID)!.totpSecretEncrypted;
    assert.ok(savedMgrTotpCipher);
    assert.equal(mgrFirstLogin.user.mustChangePassword, true);
    assert.equal(mgrFirstLogin.user.isFirstLogin, true);
    assert.equal(mgrFirstLogin.user.passwordChanged, false);

    const blockedErpA = await httpJson(
      instA.baseUrl,
      'GET',
      '/api/erp/customers',
      undefined,
      mgrFirstLogin.cookies
    );
    assert.equal(blockedErpA.status, 403);
    assert.equal(blockedErpA.body?.data?.passwordChangeRequired, true);

    // B.2: Manager changes password on Instance A with revokeCurrentSession: false
    // to verify immediate session refresh AND cross-instance warm propagation to Instance B
    const changeRes = await httpJson(
      instA.baseUrl,
      'POST',
      `/api/users/${MANAGER_CANONICAL_ID}/change-password`,
      {
        currentPassword: tempMgrPwd,
        newPassword: permanentMgrPwd,
        confirmPassword: permanentMgrPwd,
        revokeCurrentSession: false,
      },
      mgrFirstLogin.cookies
    );
    assert.equal(changeRes.status, 200);
    assert.equal(changeRes.body.data.changed, true);
    assert.equal(changeRes.body.data.user.mustChangePassword, false);
    assert.equal(changeRes.body.data.user.passwordMigrationRequired, false);
    assert.equal(changeRes.body.data.user.isFirstLogin, false);
    assert.equal(changeRes.body.data.user.passwordChanged, true);

    const updatedCookiesA: Record<string, string> = {
      ...mgrFirstLogin.cookies,
      ...changeRes.cookies,
      ...(changeRes.body.data.accessToken ? { mun_session: changeRes.body.data.accessToken } : {}),
      ...(changeRes.body.data.csrfToken ? { mun_csrf: changeRes.body.data.csrfToken } : {}),
    };

    // Original stale pre-change session token is revoked even when a fresh current session was rotated
    const staleBeforeChangeB = await httpJson(
      instB.baseUrl,
      'GET',
      '/api/auth/me',
      undefined,
      mgrFirstLogin.cookies
    );
    assert.equal(staleBeforeChangeB.status, 401);

    // Warm Instance B sees updated cleared flags via /api/auth/session-status, /api/auth/me & allows /api/erp/customers
    const statusWarmB = await httpJson(
      instB.baseUrl,
      'GET',
      '/api/auth/session-status',
      undefined,
      updatedCookiesA
    );
    assert.equal(statusWarmB.status, 200);
    assert.equal(statusWarmB.body.data.authenticated, true);
    assert.equal(statusWarmB.body.data.user.mustChangePassword, false);
    assert.equal(statusWarmB.body.data.user.passwordMigrationRequired, false);
    assert.equal(statusWarmB.body.data.user.isFirstLogin, false);

    const erpWarmB = await httpJson(
      instB.baseUrl,
      'GET',
      '/api/erp/customers',
      undefined,
      updatedCookiesA
    );
    assert.equal(erpWarmB.status, 200, 'Warm Instance B must unblock ERP after first-login change on Instance A');

    // B.3: Verify durable persistence in Firestore (canonical doc + UID alias doc + phase08CoreConfig, no plaintext)
    const mgrDoc = authCol.get(MANAGER_CANONICAL_ID)!;
    const mgrUidDoc = authCol.get(MANAGER_UID)!;
    for (const [label, doc] of [
      [MANAGER_CANONICAL_ID, mgrDoc],
      [MANAGER_UID, mgrUidDoc],
    ] as const) {
      assert.equal(doc.mustChangePassword, false, `${label}.mustChangePassword`);
      assert.equal(doc.passwordMigrationRequired, false, `${label}.passwordMigrationRequired`);
      assert.equal(doc.isFirstLogin, false, `${label}.isFirstLogin`);
      assert.equal(doc.passwordChanged, true, `${label}.passwordChanged`);
      assert.ok(Array.isArray(doc.passwordHistory) && (doc.passwordHistory as string[]).length >= 2);
      const jsonStr = JSON.stringify(doc);
      assert.equal(jsonStr.includes(tempMgrPwd), false);
      assert.equal(jsonStr.includes(permanentMgrPwd), false);
    }

    // B.4: Logout revokes session on both Instance A and warm Instance B
    const logoutRes = await httpJson(instA.baseUrl, 'POST', '/api/auth/logout', {}, updatedCookiesA);
    assert.equal(logoutRes.status, 200);
    const postLogoutB = await httpJson(instB.baseUrl, 'GET', '/api/auth/me', undefined, updatedCookiesA);
    assert.equal(postLogoutB.status, 401);

    await instA.close();
    instA = null;
    await instB.close();
    instB = null;

    // B.5 & B.6: Cold restart hydrated solely from Firestore -> old temp pwd rejected, new permanent pwd succeeds
    instCold = await createColdServerInstance({ hydrateFromFirestore: true });

    const loggedOutCold = await httpJson(instCold.baseUrl, 'GET', '/api/auth/me', undefined, updatedCookiesA);
    assert.equal(loggedOutCold.status, 401);

    const oldTempFail = await httpJson(instCold.baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: MANAGER_CANONICAL_ID,
      password: tempMgrPwd,
    });
    assert.equal(oldTempFail.status, 401);

    const mgrColdRec = instCold.store.findUserByUserId(MANAGER_CANONICAL_ID)!;
    assert.equal(mgrColdRec.totpSecretEncrypted, savedMgrTotpCipher, 'Manager TOTP secret preserved across cold restart');
    assert.equal(mgrColdRec.mustChangePassword, false);
    assert.equal(mgrColdRec.passwordMigrationRequired, false);
    assert.equal(mgrColdRec.isFirstLogin, false);

    const mgrRelogin = await completeFourLayerLoginRaw(
      instCold.baseUrl,
      instCold.store,
      MANAGER_CANONICAL_ID,
      permanentMgrPwd,
      mgrFirstLogin.enrolledSecret
    );
    assert.equal(mgrRelogin.user.mustChangePassword, false);
    assert.equal(mgrRelogin.user.passwordMigrationRequired, false);
    assert.equal(mgrRelogin.user.isFirstLogin, false);
    assert.equal(mgrRelogin.user.passwordChanged, true);

    const meCold = await httpJson(instCold.baseUrl, 'GET', '/api/auth/me', undefined, mgrRelogin.cookies);
    assert.equal(meCold.status, 200);
    assert.equal(meCold.body.data.user.mustChangePassword, false);
    assert.equal(meCold.body.data.user.isFirstLogin, false);

    const erpCold = await httpJson(
      instCold.baseUrl,
      'GET',
      '/api/erp/customers',
      undefined,
      mgrRelogin.cookies
    );
    assert.equal(erpCold.status, 200);

    // B.7: Manager password history persisted across cold restart -> cannot reuse temporary password (422)
    const reuseAttempt = await httpJson(
      instCold.baseUrl,
      'POST',
      `/api/users/${MANAGER_CANONICAL_ID}/change-password`,
      {
        currentPassword: permanentMgrPwd,
        newPassword: tempMgrPwd,
        confirmPassword: tempMgrPwd,
      },
      mgrRelogin.cookies
    );
    assert.equal(reuseAttempt.status, 422);
  } finally {
    if (instA) await instA.close();
    if (instB) await instB.close();
    if (instCold) await instCold.close();
    setFirestoreTestAdapter(null);
    resetFirebaseAdminInitStateForTests();
  }
});

test('AUTH-03 C: Regression Suite — 4-Layer Enforcement, Master Admin Unlock, Manager RBAC, Session Revocation, Rollback Protection & Login UI Lock', async () => {
  const mem = createMemoryFirestoreAdapter();
  setFirestoreTestAdapter(mem.db);
  const inst = await createColdServerInstance();

  try {
    for (const u of inst.store.users) {
      await syncUserRecordToFirebase(u);
    }

    // 1. Incorrect password rejected (401)
    const badPwd = await httpJson(inst.baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: ADMIN_CANONICAL_ID,
      password: 'WrongPassword#999',
    });
    assert.equal(badPwd.status, 401);
    assert.equal(badPwd.cookies.mun_session, undefined);

    // 2. CAPTCHA mandatory, SMS OTP mandatory, TOTP mandatory, zero session before TOTP
    const okCred = await httpJson(inst.baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: MANAGER_CANONICAL_ID,
      password: MANAGER_DEFAULT_PWD,
    });
    assert.equal(okCred.status, 200);
    const badCap = issueTestCaptcha(inst.store);
    const failCap = await httpJson(inst.baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: okCred.body.data.challengeId,
      captchaId: badCap.id,
      captchaAnswer: 'BADCAP',
    });
    assert.equal(failCap.status, 422);
    assert.equal(failCap.cookies.mun_session, undefined);

    const goodCap = issueTestCaptcha(inst.store);
    const okCap = await httpJson(inst.baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: okCred.body.data.challengeId,
      captchaId: goodCap.id,
      captchaAnswer: goodCap.answer,
    });
    assert.equal(okCap.status, 200);

    const failOtp = await httpJson(inst.baseUrl, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: okCap.body.data.challengeId,
      otp: '999999',
    });
    assert.equal(failOtp.status, 401);
    assert.equal(failOtp.cookies.mun_session, undefined);

    const okSms = await httpJson(inst.baseUrl, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: okCap.body.data.challengeId,
      otp: okCap.body.data.sandboxOtpPreview,
    });
    assert.equal(okSms.status, 200);
    assert.equal(okSms.body.data.nextStep, 'TOTP');
    assert.equal(okSms.cookies.mun_session, undefined, 'No final session cookie before TOTP');
    assert.equal(okSms.body.data.accessToken, undefined, 'No final accessToken before TOTP');

    const failTotp = await httpJson(inst.baseUrl, 'POST', '/api/auth/verify-totp', {
      challengeId: okSms.body.data.challengeId,
      code: '000000',
    });
    assert.equal(failTotp.status, 401);
    assert.equal(failTotp.cookies.mun_session, undefined);

    // 3. Complete Admin and Manager logins via helper; verify Master Admin unlock & Manager RBAC boundaries
    const adminSession = await performFourLayerLogin(
      inst.baseUrl,
      inst.store,
      ADMIN_CANONICAL_ID,
      ADMIN_DEFAULT_PWD
    );
    const mgrSession = await performFourLayerLogin(
      inst.baseUrl,
      inst.store,
      MANAGER_CANONICAL_ID,
      MANAGER_DEFAULT_PWD
    );

    const adminRec = inst.store.findUserByUserId(ADMIN_CANONICAL_ID)!;
    adminRec.failedLoginAttempts = 5;
    adminRec.lockedUntil = Date.now() + 10 * 60_000;
    adminRec.lastFailedLoginAt = new Date().toISOString();

    const mgrUnlockBlocked = await httpJson(
      inst.baseUrl,
      'PATCH',
      `/api/users/${ADMIN_CANONICAL_ID}/status`,
      { status: 'ACTIVE' },
      mgrSession.cookies
    );
    assert.equal(mgrUnlockBlocked.status, 403);

    const adminUnlockOk = await httpJson(
      inst.baseUrl,
      'PATCH',
      `/api/users/${ADMIN_CANONICAL_ID}/status`,
      { status: 'ACTIVE' },
      adminSession.cookies
    );
    assert.equal(adminUnlockOk.status, 200);
    assert.equal(adminUnlockOk.body.data.isLocked, false);

    // Manager RBAC intact
    const mgrCustomers = await httpJson(inst.baseUrl, 'GET', '/api/erp/customers', undefined, mgrSession.cookies);
    assert.equal(mgrCustomers.status, 200);
    const mgrCreateAdminBlocked = await httpJson(
      inst.baseUrl,
      'POST',
      '/api/users',
      {
        fullName: 'Blocked Admin',
        role: 'ADMIN',
        mobile: '+919800009999',
        address: 'Domkal Murshidabad WB',
        useStandardDefaultPassword: true,
      },
      mgrSession.cookies
    );
    assert.equal(mgrCreateAdminBlocked.status, 403);

    // 4. Session revocation & logout
    const extraMgrSession = await performFourLayerLogin(
      inst.baseUrl,
      inst.store,
      MANAGER_CANONICAL_ID,
      MANAGER_DEFAULT_PWD
    );
    const sessionsList = await httpJson(
      inst.baseUrl,
      'GET',
      '/api/auth/sessions',
      undefined,
      extraMgrSession.cookies
    );
    assert.equal(sessionsList.status, 200);
    const priorSessionEntry = sessionsList.body.data.find(
      (s: any) => s.id === mgrSession.session.id
    );
    assert.ok(priorSessionEntry);

    const revokeRes = await httpJson(
      inst.baseUrl,
      'POST',
      `/api/auth/sessions/${mgrSession.session.id}/revoke`,
      {},
      extraMgrSession.cookies
    );
    assert.equal(revokeRes.status, 200);

    const revokedCheck = await httpJson(inst.baseUrl, 'GET', '/api/auth/me', undefined, mgrSession.cookies);
    assert.equal(revokedCheck.status, 401);

    const logoutRes = await httpJson(inst.baseUrl, 'POST', '/api/auth/logout', {}, extraMgrSession.cookies);
    assert.equal(logoutRes.status, 200);
    const postLogoutCheck = await httpJson(
      inst.baseUrl,
      'GET',
      '/api/auth/me',
      undefined,
      extraMgrSession.cookies
    );
    assert.equal(postLogoutCheck.status, 401);

    // 5. Partial-failure direct-write protection: if phase08CoreConfig commit fails AFTER auth_users
    // direct write during change-password, in-memory Admin must NOT be rolled back out of sync with Firestore
    const staffCreated = seedLegacyTestUser(inst.store, {
      role: 'STAFF',
      password: 'StaffRollbackInit#2026!',
    });
    staffCreated.user.mustChangePassword = true;
    staffCreated.user.isFirstLogin = true;
    staffCreated.user.passwordChanged = false;
    await syncUserRecordToFirebase(staffCreated.user);

    const staffLogin = await completeFourLayerLoginRaw(
      inst.baseUrl,
      inst.store,
      staffCreated.userId,
      staffCreated.password
    );
    const idempKey = `test-rollback-guard-${crypto.randomUUID()}`;
    mem.setFailCollectionOnCommit('systemSecurityConfig');
    const partialRes = await httpJson(
      inst.baseUrl,
      'POST',
      `/api/users/${staffCreated.userId}/change-password`,
      {
        currentPassword: staffCreated.password,
        newPassword: 'StaffRollbackNew#2026!',
        confirmPassword: 'StaffRollbackNew#2026!',
      },
      staffLogin.cookies,
      { 'X-Idempotency-Key': idempKey }
    );
    mem.setFailCollectionOnCommit(null);
    assert.equal(partialRes.status, 503, 'Partial failure must not falsely report HTTP 200');
    const staffInMem = inst.store.findUserByUserId(staffCreated.userId)!;
    const staffInDb = mem.docs.get('auth_users')!.get(staffCreated.userId)!;
    assert.equal(staffInDb.mustChangePassword, false);
    assert.equal(
      staffInMem.passwordHash,
      staffInDb.passwordHash,
      'Committed auth_users write must NOT be rolled back in memory out of sync with Firestore'
    );
    assert.equal(staffInMem.mustChangePassword, false);

    // 6. Locked Login UI files remain unchanged & match LOGIN-DESIGN-LOCK constraints
    const root = process.cwd();
    const lockDoc = fs.readFileSync(path.join(root, 'docs/LOGIN-DESIGN-LOCK.md'), 'utf8');
    const loginTsx = fs.readFileSync(path.join(root, 'frontend/pages/LoginPage.tsx'), 'utf8');
    assert.ok(lockDoc.includes('Business Management System'));
    assert.ok(loginTsx.includes('/api/auth/verify-totp'));
  } finally {
    await inst.close();
    setFirestoreTestAdapter(null);
    resetFirebaseAdminInitStateForTests();
  }
});
