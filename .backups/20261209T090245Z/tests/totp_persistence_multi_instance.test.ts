import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Firestore } from 'firebase-admin/firestore';
import * as OTPAuth from 'otpauth';

import { createApp } from '../server/app.js';
import { SecurityStore } from '../server/securityStore.js';
import { Phase03Store } from '../server/phase03Store.js';
import { ErpStore } from '../server/erpStore.js';
import { CscStore } from '../server/cscStore.js';
import { AnnapurnaStore } from '../server/annapurnaStore.js';
import { FinanceStore } from '../server/finance/financeStore.js';
import { ReportStore } from '../server/reports/reportStore.js';
import { Phase08Store } from '../server/phase08/phase08Store.js';
import { QaStore } from '../server/phase09/qaStore.js';
import { commitDomainToFirestore, type StoreBundle } from '../server/firestoreRepo.js';
import {
  normalizeAuthUserId,
  refreshUserRecordFromFirebase,
  setFirestoreTestAdapter,
  syncUserRecordToFirebase,
} from '../server/firebaseAdminDb.js';
import {
  decryptTotpSecret,
  encryptSensitiveField,
  encryptTotpSecret,
  hashPassword,
} from '../server/crypto.js';
import { issueTestCaptcha, performFourLayerLogin, postJson } from './testAuthHelper.js';

class InMemoryMockFirestore {
  public readonly cols = new Map<string, Map<string, Record<string, unknown>>>();
  public failReadCols = new Set<string>();
  public failWriteCols = new Set<string>();

  private getCol(name: string): Map<string, Record<string, unknown>> {
    let col = this.cols.get(name);
    if (!col) {
      col = new Map();
      this.cols.set(name, col);
    }
    return col;
  }

  public getDoc(colName: string, docId: string): Record<string, unknown> | undefined {
    const raw = this.getCol(colName).get(docId);
    return raw ? structuredClone(raw) : undefined;
  }

  public docRef(colName: string, docId: string) {
    return {
      id: docId,
      path: `${colName}/${docId}`,
      get: async () => {
        if (this.failReadCols.has(colName)) {
          throw new Error(`Simulated Firestore read outage on ${colName}/${docId}`);
        }
        const d = this.getCol(colName).get(docId);
        return {
          exists: Boolean(d),
          id: docId,
          data: () => (d ? structuredClone(d) : undefined),
        };
      },
      set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
        if (this.failWriteCols.has(colName)) {
          throw new Error(`Simulated Firestore write outage on ${colName}/${docId}`);
        }
        const col = this.getCol(colName);
        const prev = opts?.merge ? col.get(docId) ?? {} : {};
        col.set(docId, structuredClone({ ...prev, ...data }));
      },
      delete: async () => {
        this.getCol(colName).delete(docId);
      },
    };
  }

  public collection(colName: string) {
    return {
      doc: (docId: string) => this.docRef(colName, docId),
      limit: (n: number) => ({
        get: async () => {
          if (this.failReadCols.has(colName)) {
            throw new Error(`Simulated Firestore read outage on ${colName}`);
          }
          const entries = Array.from(this.getCol(colName).entries()).slice(0, n);
          return {
            empty: entries.length === 0,
            forEach: (cb: (d: { id: string; data: () => Record<string, unknown> }) => void) => {
              for (const [id, data] of entries) {
                cb({ id, data: () => structuredClone(data) });
              }
            },
          };
        },
      }),
      get: async () => {
        if (this.failReadCols.has(colName)) {
          throw new Error(`Simulated Firestore read outage on ${colName}`);
        }
        const entries = Array.from(this.getCol(colName).entries());
        return {
          empty: entries.length === 0,
          forEach: (cb: (d: { id: string; data: () => Record<string, unknown> }) => void) => {
            for (const [id, data] of entries) {
              cb({ id, data: () => structuredClone(data) });
            }
          },
        };
      },
    };
  }

  public async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const staged: Array<() => void> = [];
    const tx = {
      get: async (ref: ReturnType<InMemoryMockFirestore['docRef']>) => ref.get(),
      set: (
        ref: ReturnType<InMemoryMockFirestore['docRef']>,
        data: Record<string, unknown>,
        opts?: { merge?: boolean }
      ) => {
        staged.push(() => {
          const [col, id] = ref.path.split('/');
          const map = this.getCol(col);
          const prev = opts?.merge ? map.get(id) ?? {} : {};
          map.set(id, structuredClone({ ...prev, ...data }));
        });
      },
      delete: (ref: ReturnType<InMemoryMockFirestore['docRef']>) => {
        staged.push(() => {
          const [col, id] = ref.path.split('/');
          this.getCol(col).delete(id);
        });
      },
    };
    const res = await fn(tx);
    for (const op of staged) op();
    return res;
  }

  public batch() {
    const ops: Array<() => void> = [];
    return {
      set: (
        ref: ReturnType<InMemoryMockFirestore['docRef']>,
        data: Record<string, unknown>,
        opts?: { merge?: boolean }
      ) => {
        ops.push(() => {
          const [col, id] = ref.path.split('/');
          const map = this.getCol(col);
          const prev = opts?.merge ? map.get(id) ?? {} : {};
          map.set(id, structuredClone({ ...prev, ...data }));
        });
      },
      delete: (ref: ReturnType<InMemoryMockFirestore['docRef']>) => {
        ops.push(() => {
          const [col, id] = ref.path.split('/');
          this.getCol(col).delete(id);
        });
      },
      commit: async () => {
        for (const op of ops) op();
      },
    };
  }
}

function createServerInstance(mockDb: InMemoryMockFirestore) {
  setFirestoreTestAdapter(mockDb as unknown as Firestore);
  const securityStore = new SecurityStore({ persistencePath: undefined });
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const cscStore = new CscStore();
  const annapurnaStore = new AnnapurnaStore();
  const financeStore = new FinanceStore(securityStore, phase03Store, erpStore);
  const reportStore = new ReportStore();
  const phase08Store = new Phase08Store(securityStore, phase03Store, erpStore, financeStore, reportStore);
  const qaStore = new QaStore();
  const bundle: StoreBundle = {
    securityStore,
    phase03Store,
    erpStore,
    cscStore,
    annapurnaStore,
    financeStore,
    reportStore,
    phase08Store,
    qaStore,
  };
  const app = createApp(securityStore, {
    phase03Store,
    erpStore,
    cscStore,
    annapurnaStore,
    financeStore,
    reportStore,
    phase08Store,
    qaStore,
    enableRateLimit: false,
  });
  return { securityStore, phase08Store, bundle, app };
}

function buildCookieHeader(cookies: Record<string, string>): Record<string, string> {
  return {
    Cookie: Object.entries(cookies)
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('; '),
    ...(cookies.mun_csrf ? { 'X-CSRF-Token': cookies.mun_csrf } : {}),
  };
}

describe('TOTP Persistence & Multi-Instance Stale Overwrite Regression Suite', () => {
  test('Instance A enrollment persists across Instance B security commits, logout, refresh, and succeeds on subsequent second login with the same authenticator secret', async () => {
    const mockDb = new InMemoryMockFirestore();
    const prevFast2Sms = process.env.FAST2SMS_API_KEY;
    process.env.FAST2SMS_API_KEY = '';
    let serverA: http.Server | null = null;
    let serverB: http.Server | null = null;

    try {
      const instA = createServerInstance(mockDb);
      const instB = createServerInstance(mockDb);

      const adminPwd = 'AuditAdminPass#2026';
      const mgrPwd = 'ManagerPass#2026';
      const adminHash = hashPassword(adminPwd);
      const mgrHash = hashPassword(mgrPwd);

      // Prepare Admin on both instances (so Instance B can execute refresh/logout later)
      for (const inst of [instA, instB]) {
        const adm = inst.securityStore.findUserByUserId('MC2627110001')!;
        adm.passwordHash = adminHash;
        adm.passwordAlgo = 'bcrypt-12';
        adm.mustChangePassword = false;
        adm.passwordMigrationRequired = false;
        adm.isFirstLogin = false;
        adm.passwordChanged = true;

        // Manager begins un-enrolled on both Instance A and Instance B (boot-time snapshot)
        const mgr = inst.securityStore.findUserByUserId('MC2627110002')!;
        mgr.passwordHash = mgrHash;
        mgr.passwordAlgo = 'bcrypt-12';
        mgr.mustChangePassword = false;
        mgr.passwordMigrationRequired = false;
        mgr.isFirstLogin = false;
        mgr.passwordChanged = true;
        mgr.totpEnabled = false;
        mgr.totpSecretEncrypted = undefined;
        mgr.totpEnrolledAt = undefined;
        mgr.lastTotpStepUsed = undefined;
        mgr.recoveryCodeHashes = undefined;
      }

      // Sync Admin & un-enrolled Manager boot snapshot into mock Firestore
      await syncUserRecordToFirebase(instA.securityStore.findUserByUserId('MC2627110001')!);
      await syncUserRecordToFirebase(instA.securityStore.findUserByUserId('MC2627110002')!);

      serverA = http.createServer(instA.app);
      serverB = http.createServer(instB.app);
      await new Promise<void>((r) => serverA!.listen(0, '127.0.0.1', r));
      await new Promise<void>((r) => serverB!.listen(0, '127.0.0.1', r));
      const urlA = `http://127.0.0.1:${(serverA.address() as AddressInfo).port}`;
      const urlB = `http://127.0.0.1:${(serverB.address() as AddressInfo).port}`;

      // 1. Instance A: First-time login & TOTP enrollment for MC2627110002
      const firstLoginHeaders = {
        'User-Agent': 'MunERP-Test-Browser/1.0',
        'X-Device-Name': 'Owner Laptop',
      };
      const l1 = await postJson(
        urlA,
        '/api/auth/login-credentials',
        { userId: 'MC2627110002', password: mgrPwd },
        firstLoginHeaders
      );
      assert.equal(l1.status, 200);

      const cap1 = issueTestCaptcha(instA.securityStore);
      const l2 = await postJson(
        urlA,
        '/api/auth/verify-captcha',
        { challengeId: l1.body.data.challengeId, captchaId: cap1.id, captchaAnswer: cap1.answer },
        firstLoginHeaders
      );
      assert.equal(l2.status, 200);

      const l3 = await postJson(
        urlA,
        '/api/auth/verify-sms-otp',
        { challengeId: l2.body.data.challengeId, otp: l2.body.data.sandboxOtpPreview },
        firstLoginHeaders
      );
      assert.equal(l3.status, 200);
      assert.equal(l3.body.data.requiresSetup, true);
      const enrolledBase32Secret = String(l3.body.data.manualSecret || '');
      assert.ok(enrolledBase32Secret.length >= 16);

      const totp = new OTPAuth.TOTP({
        issuer: 'MUN COMPUTER',
        label: String(l3.body.data.accountLabel || 'MC2627110002'),
        algorithm: 'SHA1',
        digits: 6,
        period: 30,
        secret: OTPAuth.Secret.fromBase32(enrolledBase32Secret),
      });
      const firstStep = Math.floor(Date.now() / 30_000) - 1;
      const firstCode = totp.generate({ timestamp: firstStep * 30_000 });

      const l4 = await postJson(
        urlA,
        '/api/auth/verify-totp',
        { challengeId: l3.body.data.challengeId, code: firstCode },
        firstLoginHeaders
      );
      assert.equal(l4.status, 200, `First-time TOTP enrollment must succeed: ${l4.body?.message}`);

      const cloudAfterEnroll = mockDb.getDoc('auth_users', 'MC2627110002')!;
      assert.equal(cloudAfterEnroll.totpEnabled, true);
      assert.ok(
        typeof cloudAfterEnroll.totpSecretEncrypted === 'string' &&
          cloudAfterEnroll.totpSecretEncrypted.startsWith('v2:')
      );
      assert.equal(
        decryptTotpSecret(String(cloudAfterEnroll.totpSecretEncrypted)),
        enrolledBase32Secret
      );
      const enrolledStepUsed = Number(cloudAfterEnroll.lastTotpStepUsed);
      assert.ok(Number.isFinite(enrolledStepUsed));
      const enrolledRecoveryHashes = structuredClone(cloudAfterEnroll.recoveryCodeHashes);
      const enrolledPasswordHash = cloudAfterEnroll.passwordHash;
      const enrolledEncryptedSecret = cloudAfterEnroll.totpSecretEncrypted;
      const enrolledAt = cloudAfterEnroll.totpEnrolledAt;

      // 2. Confirm Instance B STILL holds the stale boot-time snapshot (totpEnabled: false, no secret)
      const staleMgrB = instB.securityStore.findUserByUserId('MC2627110002')!;
      assert.equal(staleMgrB.totpEnabled, false);
      assert.equal(staleMgrB.totpSecretEncrypted, undefined);

      // 3. Instance B executes Admin login, refresh, logout, AND direct commitDomainToFirestore('security')
      const admLoginOnB = await performFourLayerLogin(urlB, instB.securityStore, 'MC2627110001', adminPwd);
      const refreshOnB = await postJson(
        urlB,
        '/api/auth/refresh',
        {},
        buildCookieHeader(admLoginOnB.cookies)
      );
      assert.equal(refreshOnB.status, 200);

      const logoutOnB = await postJson(
        urlB,
        '/api/auth/logout',
        {},
        buildCookieHeader(admLoginOnB.cookies)
      );
      assert.equal(logoutOnB.status, 200);

      // Direct security domain commit from stale Instance B
      await commitDomainToFirestore('security', instB.bundle, { forceFull: true });

      // Also verify non-reset syncUserRecordToFirebase(staleMgrB) cannot blank out enrolled TOTP
      await syncUserRecordToFirebase(staleMgrB);

      // 4. Verify Firestore STILL has Instance A's enrolled TOTP state intact!
      const cloudAfterBActivity = mockDb.getDoc('auth_users', 'MC2627110002')!;
      assert.equal(cloudAfterBActivity.totpEnabled, true);
      assert.equal(cloudAfterBActivity.totpSecretEncrypted, enrolledEncryptedSecret);
      assert.equal(cloudAfterBActivity.lastTotpStepUsed, enrolledStepUsed);
      assert.equal(cloudAfterBActivity.totpEnrolledAt, enrolledAt);
      assert.deepEqual(cloudAfterBActivity.recoveryCodeHashes, enrolledRecoveryHashes);
      assert.equal(cloudAfterBActivity.passwordHash, enrolledPasswordHash);

      // 5. Subsequent Second Login on Instance B using lowercase/mixed ID + SAME Google Authenticator secret
      const deviceCookie = l4.cookies.mun_device_id;
      const secondLoginHeaders: Record<string, string> = {
        ...firstLoginHeaders,
        ...(deviceCookie ? { Cookie: `mun_device_id=${encodeURIComponent(deviceCookie)}` } : {}),
      };

      const s1 = await postJson(
        urlB,
        '/api/auth/login-credentials',
        { userId: 'mc2627110002', password: mgrPwd },
        secondLoginHeaders
      );
      assert.equal(s1.status, 200);
      assert.equal(s1.body.data.userId, 'MC2627110002');

      const cap2 = issueTestCaptcha(instB.securityStore);
      const s2 = await postJson(
        urlB,
        '/api/auth/verify-captcha',
        { challengeId: s1.body.data.challengeId, captchaId: cap2.id, captchaAnswer: cap2.answer },
        secondLoginHeaders
      );
      assert.equal(s2.status, 200);

      const s3 = await postJson(
        urlB,
        '/api/auth/verify-sms-otp',
        { challengeId: s2.body.data.challengeId, otp: s2.body.data.sandboxOtpPreview },
        secondLoginHeaders
      );
      assert.equal(s3.status, 200);
      // Critical assertion: second login recognizes existing enrollment and does NOT regenerate QR/secret
      assert.equal(s3.body.data.requiresSetup, false);
      assert.equal(s3.body.data.totpEnabled, true);
      assert.equal(s3.body.data.manualSecret, undefined);

      // Generate the next 30-second step token with the exact same enrolled secret
      const nextStep = Math.max(enrolledStepUsed + 1, Math.floor(Date.now() / 30_000));
      const secondCode = totp.generate({ timestamp: nextStep * 30_000 });

      const s4 = await postJson(
        urlB,
        '/api/auth/verify-totp',
        { challengeId: s3.body.data.challengeId, code: secondCode },
        secondLoginHeaders
      );
      assert.equal(
        s4.status,
        200,
        `Second login using existing Google Authenticator secret must succeed: ${s4.body?.message}`
      );
      assert.ok(s4.cookies.mun_session, 'Expected session cookie on second login');

      const cloudAfterSecondLogin = mockDb.getDoc('auth_users', 'MC2627110002')!;
      assert.equal(cloudAfterSecondLogin.totpSecretEncrypted, enrolledEncryptedSecret);
      assert.equal(cloudAfterSecondLogin.totpEnabled, true);
      const stepAfterSecondLogin = Number(cloudAfterSecondLogin.lastTotpStepUsed);
      assert.ok(stepAfterSecondLogin > enrolledStepUsed);

      // 6. Third subsequent login (e.g. back on Instance A) using the exact same Google Authenticator secret
      const thirdLoginHeaders: Record<string, string> = {
        ...firstLoginHeaders,
        ...(s4.cookies.mun_device_id
          ? { Cookie: `mun_device_id=${encodeURIComponent(s4.cookies.mun_device_id)}` }
          : deviceCookie
            ? { Cookie: `mun_device_id=${encodeURIComponent(deviceCookie)}` }
            : {}),
      };

      const t1 = await postJson(
        urlA,
        '/api/auth/login-credentials',
        { userId: 'MC2627110002', password: mgrPwd },
        thirdLoginHeaders
      );
      assert.equal(t1.status, 200);

      const cap3 = issueTestCaptcha(instA.securityStore);
      const t2 = await postJson(
        urlA,
        '/api/auth/verify-captcha',
        { challengeId: t1.body.data.challengeId, captchaId: cap3.id, captchaAnswer: cap3.answer },
        thirdLoginHeaders
      );
      assert.equal(t2.status, 200);

      const t3 = await postJson(
        urlA,
        '/api/auth/verify-sms-otp',
        { challengeId: t2.body.data.challengeId, otp: t2.body.data.sandboxOtpPreview },
        thirdLoginHeaders
      );
      assert.equal(t3.status, 200);
      assert.equal(t3.body.data.requiresSetup, false);
      assert.equal(t3.body.data.totpEnabled, true);
      assert.equal(t3.body.data.manualSecret, undefined);

      const thirdStep = Math.max(stepAfterSecondLogin + 1, Math.floor(Date.now() / 30_000));
      const thirdCode = totp.generate({ timestamp: thirdStep * 30_000 });

      const t4 = await postJson(
        urlA,
        '/api/auth/verify-totp',
        { challengeId: t3.body.data.challengeId, code: thirdCode },
        thirdLoginHeaders
      );
      assert.equal(
        t4.status,
        200,
        `Third subsequent login using existing Google Authenticator secret must succeed: ${t4.body?.message}`
      );
      assert.ok(t4.cookies.mun_session, 'Expected session cookie on third login');

      const cloudAfterThirdLogin = mockDb.getDoc('auth_users', 'MC2627110002')!;
      assert.equal(cloudAfterThirdLogin.totpSecretEncrypted, enrolledEncryptedSecret);
      assert.equal(cloudAfterThirdLogin.totpEnabled, true);
      assert.ok(Number(cloudAfterThirdLogin.lastTotpStepUsed) > stepAfterSecondLogin);
    } finally {
      setFirestoreTestAdapter(null);
      if (prevFast2Sms === undefined) delete process.env.FAST2SMS_API_KEY;
      else process.env.FAST2SMS_API_KEY = prevFast2Sms;
      if (serverA) await new Promise<void>((r) => serverA!.close(() => r()));
      if (serverB) await new Promise<void>((r) => serverB!.close(() => r()));
    }
  });

  test('Explicit admin reset-authenticator intentionally clears TOTP while routine commits preserve auth_users and domain=all restore sync still writes auth_users', async () => {
    const mockDb = new InMemoryMockFirestore();
    const prevFast2Sms = process.env.FAST2SMS_API_KEY;
    process.env.FAST2SMS_API_KEY = '';
    let server: http.Server | null = null;

    try {
      const inst = createServerInstance(mockDb);
      const adm = inst.securityStore.findUserByUserId('MC2627110001')!;
      adm.passwordHash = hashPassword('AdminRestorePass#26');
      adm.passwordAlgo = 'bcrypt-12';
      adm.mustChangePassword = false;
      adm.passwordMigrationRequired = false;
      adm.isFirstLogin = false;
      adm.passwordChanged = true;

      const mgr = inst.securityStore.findUserByUserId('MC2627110002')!;
      mgr.passwordHash = hashPassword('MgrRestorePass#26');
      mgr.passwordAlgo = 'bcrypt-12';
      mgr.mustChangePassword = false;
      mgr.passwordMigrationRequired = false;
      mgr.isFirstLogin = false;
      mgr.passwordChanged = true;

      server = http.createServer(inst.app);
      await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      // Enroll Admin first
      const adminLogin = await performFourLayerLogin(
        baseUrl,
        inst.securityStore,
        'MC2627110001',
        'AdminRestorePass#26'
      );

      // Authorized domain='all' commit (used by backup/restore) DOES sync auth_users
      await commitDomainToFirestore('all', inst.bundle, { forceFull: true });
      const syncedByAll = mockDb.getDoc('auth_users', 'MC2627110002');
      assert.ok(syncedByAll, 'Expected domain=all commit to sync auth_users for full restore');

      // Authorize Manager TOTP in Firestore
      const totpSecret = new OTPAuth.Secret({ size: 20 }).base32;
      mgr.totpEnabled = true;
      const { encryptTotpSecret } = await import('../server/crypto.js');
      mgr.totpSecretEncrypted = encryptTotpSecret(totpSecret);
      await syncUserRecordToFirebase(mgr);
      assert.equal(mockDb.getDoc('auth_users', 'MC2627110002')?.totpEnabled, true);

      // Authorized explicit admin reset-authenticator MUST still clear TOTP in Firestore
      const resetRes = await postJson(
        baseUrl,
        '/api/auth/admin/reset-authenticator/MC2627110002',
        {},
        buildCookieHeader(adminLogin.cookies)
      );
      assert.equal(resetRes.status, 200);
      const afterExplicitReset = mockDb.getDoc('auth_users', 'MC2627110002')!;
      assert.equal(afterExplicitReset.totpEnabled, false);
      assert.equal(afterExplicitReset.totpSecretEncrypted, '');
    } finally {
      setFirestoreTestAdapter(null);
      if (prevFast2Sms === undefined) delete process.env.FAST2SMS_API_KEY;
      else process.env.FAST2SMS_API_KEY = prevFast2Sms;
      if (server) await new Promise<void>((r) => server!.close(() => r()));
    }
  });

  test('refreshUserRecordFromFirebase fails closed on Firestore read outage and normalizes legacy/lowercase User IDs consistently', async () => {
    const mockDb = new InMemoryMockFirestore();
    const prevFast2Sms = process.env.FAST2SMS_API_KEY;
    process.env.FAST2SMS_API_KEY = '';
    let server: http.Server | null = null;

    try {
      const inst = createServerInstance(mockDb);
      const adm = inst.securityStore.findUserByUserId('MC2627110001')!;
      adm.passwordHash = hashPassword('OutageAdminPass#26');
      adm.passwordAlgo = 'bcrypt-12';
      adm.mustChangePassword = false;
      adm.passwordMigrationRequired = false;
      adm.isFirstLogin = false;
      adm.passwordChanged = true;

      // Verify normalization helper resolves casing & legacy MC262711001 alias consistently
      assert.equal(normalizeAuthUserId(' mc2627110002 '), 'MC2627110002');
      assert.equal(normalizeAuthUserId('mc262711001'), 'MC2627110001');

      // Sync lowercase/alias userId -> must normalize document ID to MC2627110001
      const aliasClone = { ...structuredClone(adm), userId: 'mc262711001' };
      await syncUserRecordToFirebase(aliasClone);
      assert.ok(mockDb.getDoc('auth_users', 'MC2627110001'));

      server = http.createServer(inst.app);
      await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      // Warm up the instance first so auth hydration is already marked complete (steady-state warm server)
      const warmupRes = await postJson(baseUrl, '/api/auth/login-credentials', {
        userId: 'MC2627110001',
        password: 'OutageAdminPass#26',
      });
      assert.equal(warmupRes.status, 200);

      // Simulate Firestore read outage on auth_users on warm instance -> must fail closed (503), NOT use stale RAM
      mockDb.failReadCols.add('auth_users');
      await assert.rejects(
        () => refreshUserRecordFromFirebase(inst.securityStore, 'MC2627110001'),
        /Simulated Firestore read outage/
      );

      const loginDuringOutage = await postJson(baseUrl, '/api/auth/login-credentials', {
        userId: 'MC2627110001',
        password: 'OutageAdminPass#26',
      });
      assert.equal(loginDuringOutage.status, 503);
    } finally {
      setFirestoreTestAdapter(null);
      if (prevFast2Sms === undefined) delete process.env.FAST2SMS_API_KEY;
      else process.env.FAST2SMS_API_KEY = prevFast2Sms;
      if (server) await new Promise<void>((r) => server!.close(() => r()));
    }
  });

  test('TOTP encryption/decryption supports candidate keys, key rotation, legacy/v2 cross-key fallback, and fails closed on mismatch', async () => {
    const envKeys = [
      'SESSION_SECRET',
      'SESSION_SECRET_PREVIOUS',
      'JWT_SECRET',
      'TOTP_ENCRYPTION_KEY',
      'TOTP_ENCRYPTION_KEY_PREVIOUS',
      'DATA_ENCRYPTION_KEY',
      'DATA_ENCRYPTION_KEY_PREVIOUS',
      'FAST2SMS_API_KEY',
    ] as const;
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    const mockDb = new InMemoryMockFirestore();
    let server: http.Server | null = null;

    const resetCryptoEnv = () => {
      for (const k of envKeys) {
        delete process.env[k];
      }
      process.env.FAST2SMS_API_KEY = '';
    };

    try {
      const sampleSecret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';

      // A. Encrypt under SESSION_SECRET fallback -> decrypt after setting TOTP_ENCRYPTION_KEY + SESSION_SECRET_PREVIOUS
      resetCryptoEnv();
      process.env.SESSION_SECRET = 'legacy-session-secret-alpha-01';
      const v2UnderSession = encryptTotpSecret(sampleSecret);
      const legacyUnderSession = encryptSensitiveField(sampleSecret);

      process.env.TOTP_ENCRYPTION_KEY = 'a'.repeat(64);
      process.env.SESSION_SECRET = 'rotated-session-secret-beta-02';
      process.env.SESSION_SECRET_PREVIOUS = 'legacy-session-secret-alpha-01';
      assert.equal(decryptTotpSecret(v2UnderSession), sampleSecret);
      assert.equal(decryptTotpSecret(legacyUnderSession), sampleSecret);

      // B. Encrypt under JWT_SECRET fallback -> decrypt when both SESSION_SECRET and JWT_SECRET are present
      resetCryptoEnv();
      process.env.JWT_SECRET = 'legacy-jwt-secret-gamma-03';
      const v2UnderJwt = encryptTotpSecret(sampleSecret);
      process.env.SESSION_SECRET = 'active-session-secret-delta-04';
      assert.equal(decryptTotpSecret(v2UnderJwt), sampleSecret);

      // C. Encrypt under 64-hex TOTP_ENCRYPTION_KEY -> decrypt after rotation with TOTP_ENCRYPTION_KEY_PREVIOUS
      resetCryptoEnv();
      process.env.TOTP_ENCRYPTION_KEY = 'b'.repeat(64);
      const v2UnderDedicatedKey = encryptTotpSecret(sampleSecret);
      process.env.TOTP_ENCRYPTION_KEY = 'c'.repeat(64);
      process.env.TOTP_ENCRYPTION_KEY_PREVIOUS = 'b'.repeat(64);
      assert.equal(decryptTotpSecret(v2UnderDedicatedKey), sampleSecret);

      // D. Complete key mismatch -> decryptTotpSecret throws fail-closed & /api/auth/verify-totp returns 500 without clearing Firestore
      resetCryptoEnv();
      process.env.SESSION_SECRET = 'active-key-for-session-signing-05';
      process.env.TOTP_ENCRYPTION_KEY = 'd'.repeat(64);
      const ciphertextFromOldKey = encryptTotpSecret(sampleSecret);

      const inst = createServerInstance(mockDb);
      const adm = inst.securityStore.findUserByUserId('MC2627110001')!;
      adm.passwordHash = hashPassword('KeyMismatchAdmin#26');
      adm.passwordAlgo = 'bcrypt-12';
      adm.mustChangePassword = false;
      adm.passwordMigrationRequired = false;
      adm.isFirstLogin = false;
      adm.passwordChanged = true;
      adm.totpEnabled = true;
      adm.totpSecretEncrypted = ciphertextFromOldKey;
      await syncUserRecordToFirebase(adm);

      // Rotate to an unmatched key WITHOUT adding the old key to *_PREVIOUS
      process.env.TOTP_ENCRYPTION_KEY = 'e'.repeat(64);
      assert.throws(() => decryptTotpSecret(ciphertextFromOldKey));

      server = http.createServer(inst.app);
      await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      const s1 = await postJson(baseUrl, '/api/auth/login-credentials', {
        userId: 'MC2627110001',
        password: 'KeyMismatchAdmin#26',
      });
      assert.equal(s1.status, 200);
      const cap = issueTestCaptcha(inst.securityStore);
      const s2 = await postJson(baseUrl, '/api/auth/verify-captcha', {
        challengeId: s1.body.data.challengeId,
        captchaId: cap.id,
        captchaAnswer: cap.answer,
      });
      assert.equal(s2.status, 200);
      const s3 = await postJson(baseUrl, '/api/auth/verify-sms-otp', {
        challengeId: s2.body.data.challengeId,
        otp: s2.body.data.sandboxOtpPreview,
      });
      assert.equal(s3.status, 200);
      assert.equal(s3.body.data.requiresSetup, false);

      const s4 = await postJson(baseUrl, '/api/auth/verify-totp', {
        challengeId: s3.body.data.challengeId,
        code: '123456',
      });
      assert.equal(s4.status, 500);
      assert.match(String(s4.body?.message || ''), /unable to decrypt authenticator secret/i);

      // Enrolled secret in Firestore MUST remain preserved on key mismatch (no auto-wipe)
      const cloudDocAfterMismatch = mockDb.getDoc('auth_users', 'MC2627110001')!;
      assert.equal(cloudDocAfterMismatch.totpEnabled, true);
      assert.equal(cloudDocAfterMismatch.totpSecretEncrypted, ciphertextFromOldKey);
    } finally {
      setFirestoreTestAdapter(null);
      for (const k of envKeys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
      if (server) await new Promise<void>((r) => server!.close(() => r()));
    }
  });
});
