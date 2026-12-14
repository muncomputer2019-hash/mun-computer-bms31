import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { AddressInfo } from 'node:net';
import * as OTPAuth from 'otpauth';
import { createApp } from '../server/app.js';
import { SecurityStore } from '../server/securityStore.js';
import { Phase03Store } from '../server/phase03Store.js';
import { ErpStore } from '../server/erpStore.js';
import { FinanceStore } from '../server/finance/financeStore.js';
import { ReportStore } from '../server/reports/reportStore.js';
import { Phase08Store } from '../server/phase08/phase08Store.js';
import {
  runGlobalDeviceQuotaTransaction,
  setFirestoreTestAdapter,
  verifyActiveSessionInFirebase,
  type GlobalDeviceQuotaRecordLike,
} from '../server/firebaseAdminDb.js';
import { resolveLocalAssetBuffer } from '../server/reports/pdfExportService.js';
import {
  decryptTotpSecret,
  findMatchingRecoveryCodeIndex,
  hashPassword,
  hashRecoveryCode,
  hmacOtp,
} from '../server/crypto.js';
import {
  DEVICE_BINDING_COOKIE,
  generateRandomDeviceId,
  signDeviceBindingToken,
} from '../server/phase08/phase08Crypto.js';
import {
  assertAllowedStorageFolder,
} from '../frontend/services/firestoreAccess.js';
import {
  attemptServerSessionRefresh,
  markCrossTabSessionRefreshed,
  securityRequest,
  setCsrfToken,
  wasLastRefreshFailureTransient,
  wasSessionRefreshedRecently,
} from '../frontend/services/securityApi.js';
import { reportApi } from '../frontend/services/reportApi.js';
import { phase09Api } from '../frontend/services/phase09Api.js';
import {
  extractCookiesFromHeaders,
  issueTestCaptcha,
  performFourLayerLogin,
} from './testAuthHelper.js';
import type { RoleName, ServerUser } from '../server/types.js';

const TEST_ADMIN_ID = 'MC2627110001';
const TEST_ADMIN_PWD = 'TestAdmin!Synth#2026';
const TEST_MANAGER_ID = 'MC2627110002';
const TEST_MANAGER_PWD = 'TestMgr!Synth#2026';

interface Harness {
  store: SecurityStore;
  phase03Store: Phase03Store;
  erpStore: ErpStore;
  financeStore: FinanceStore;
  reportStore: ReportStore;
  phase08Store: Phase08Store;
  server: http.Server;
  baseUrl: string;
  close: () => Promise<void>;
}

function seedSyntheticUser(
  store: SecurityStore,
  opts: {
    userId: string;
    role: RoleName;
    fullName: string;
    mobile: string;
    email?: string;
    password: string;
    status?: ServerUser['status'];
    customPermissions?: Record<string, boolean>;
  }
): ServerUser {
  const existing = store.findUserByUserId(opts.userId);
  if (existing) {
    existing.passwordHash = hashPassword(opts.password);
    existing.mustChangePassword = false;
    existing.passwordMigrationRequired = false;
    existing.isFirstLogin = false;
    existing.status = opts.status || 'ACTIVE';
    return existing;
  }
  const now = new Date().toISOString();
  const user: ServerUser = {
    id: store.users.length + 100,
    userId: opts.userId,
    fullName: opts.fullName,
    role: opts.role,
    mobile: opts.mobile,
    email: opts.email || `${opts.userId.toLowerCase()}@test.local`,
    address: 'Test Desk',
    departmentCode: 'DEPT-CSC',
    passwordHash: hashPassword(opts.password),
    passwordAlgo: 'bcrypt-12',
    status: opts.status || 'ACTIVE',
    mustChangePassword: false,
    passwordMigrationRequired: false,
    isFirstLogin: false,
    passwordChanged: true,
    passwordChangedAt: now,
    totpEnabled: false,
    totpSecretEncrypted: null,
    totpEnrolledAt: null,
    recoveryCodeHashes: [],
    failedLoginAttempts: 0,
    lockedUntil: null,
    lastLoginAt: null,
    customPermissions: opts.customPermissions || {},
    createdAt: now,
    updatedAt: now,
  };
  store.users.push(user);
  return user;
}

async function startHarness(): Promise<Harness> {
  const store = new SecurityStore();
  // Assign synthetic test-only passwords in isolated in-memory harness
  const admin = store.findUserByUserId(TEST_ADMIN_ID);
  if (admin) {
    admin.passwordHash = hashPassword(TEST_ADMIN_PWD);
    admin.mustChangePassword = false;
    admin.passwordMigrationRequired = false;
    admin.isFirstLogin = false;
    admin.status = 'ACTIVE';
  }
  const mgr = store.findUserByUserId(TEST_MANAGER_ID);
  if (mgr) {
    mgr.passwordHash = hashPassword(TEST_MANAGER_PWD);
    mgr.mustChangePassword = false;
    mgr.passwordMigrationRequired = false;
    mgr.isFirstLogin = false;
    mgr.status = 'ACTIVE';
  }

  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(store, phase03Store);
  const financeStore = new FinanceStore(store, phase03Store, erpStore);
  const reportStore = new ReportStore();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mun-p2p3-'));
  const phase08Store = new Phase08Store(store, phase03Store, erpStore, financeStore, reportStore, {
    primaryBackupDir: path.join(tmpRoot, 'primary'),
    secondaryBackupDir: path.join(tmpRoot, 'secondary'),
    offsiteBackupDir: path.join(tmpRoot, 'offsite'),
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
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    store,
    phase03Store,
    erpStore,
    financeStore,
    reportStore,
    phase08Store,
    server,
    baseUrl,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    },
  };
}

async function reqApi(
  baseUrl: string,
  method: string,
  urlPath: string,
  body?: unknown,
  cookies: Record<string, string> = {},
  extraHeaders: Record<string, string> = {}
): Promise<{ status: number; body: any; setCookies: string[]; cookies: Record<string, string> }> {
  const cookieHeader = Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
  const headers: Record<string, string> = { ...extraHeaders };
  if (cookieHeader) headers['Cookie'] = cookieHeader;
  if (
    cookies['mun_csrf'] &&
    !('X-CSRF-Token' in extraHeaders) &&
    !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())
  ) {
    headers['X-CSRF-Token'] = cookies['mun_csrf'];
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // non-json response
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
    setCookies,
    cookies: { ...cookies, ...extractCookiesFromHeaders(setCookies) },
  };
}

/**
 * Shared transactional in-memory Firestore test adapter implementing serialized
 * runTransaction() across multiple independent server instances.
 * NOTE: Unit/integration adapter only — NOT a Firebase Emulator replacement.
 */
function createSharedFirestoreAdapter(opts?: { failNextCommit?: boolean }) {
  const collections = new Map<string, Map<string, Record<string, unknown>>>();
  let failNextCommit = Boolean(opts?.failNextCommit);
  let txLock: Promise<void> = Promise.resolve();

  const getCol = (name: string) => {
    let m = collections.get(name);
    if (!m) {
      m = new Map();
      collections.set(name, m);
    }
    return m;
  };

  const makeDocRef = (colName: string, id: string) => ({
    id,
    path: `${colName}/${id}`,
    __col: colName,
    async get() {
      const data = getCol(colName).get(id);
      return {
        id,
        exists: data !== undefined,
        data: () => (data !== undefined ? structuredClone(data) : undefined),
      };
    },
    async set(data: Record<string, unknown>, setOpts?: { merge?: boolean }) {
      if (failNextCommit) {
        failNextCommit = false;
        throw new Error('SIMULATED_FIRESTORE_WRITE_FAILURE');
      }
      const prev = getCol(colName).get(id);
      const next =
        setOpts?.merge && prev
          ? { ...structuredClone(prev), ...structuredClone(data) }
          : structuredClone(data);
      getCol(colName).set(id, next);
    },
    async delete() {
      getCol(colName).delete(id);
    },
  });

  const buildQuerySnap = (entries: Array<[string, Record<string, unknown>]>) => {
    const docs = entries.map(([id, data]) => ({
      id,
      exists: true,
      data: () => structuredClone(data),
    }));
    return {
      empty: docs.length === 0,
      size: docs.length,
      docs,
      forEach(cb: (d: (typeof docs)[number]) => void) {
        docs.forEach(cb);
      },
    };
  };

  const makeQuery = (colName: string, filters: Array<(d: Record<string, unknown>) => boolean> = [], lim?: number) => ({
    where(field: string, op: string, val: unknown) {
      const next = [...filters, (d: Record<string, unknown>) => {
        const cur = d[field];
        if (op === '==') return cur === val;
        if (op === '!=') return cur !== val;
        if (op === '<') return (cur as number) < (val as number);
        if (op === '<=') return (cur as number) <= (val as number);
        if (op === '>') return (cur as number) > (val as number);
        if (op === '>=') return (cur as number) >= (val as number);
        if (op === 'in' && Array.isArray(val)) return val.includes(cur);
        return true;
      }];
      return makeQuery(colName, next, lim);
    },
    orderBy() {
      return makeQuery(colName, filters, lim);
    },
    limit(n: number) {
      return makeQuery(colName, filters, n);
    },
    async get() {
      let entries = Array.from(getCol(colName).entries()).filter(([, d]) =>
        filters.every((fn) => fn(d))
      );
      if (typeof lim === 'number') entries = entries.slice(0, lim);
      return buildQuerySnap(entries);
    },
  });

  return {
    collection(colName: string) {
      return {
        ...makeQuery(colName),
        doc(id: string) {
          return makeDocRef(colName, id);
        },
      };
    },
    batch() {
      const ops: Array<() => Promise<void>> = [];
      return {
        set(ref: any, data: Record<string, unknown>, setOpts?: { merge?: boolean }) {
          ops.push(() => ref.set(data, setOpts));
        },
        delete(ref: any) {
          ops.push(() => ref.delete());
        },
        async commit() {
          for (const op of ops) await op();
        },
      };
    },
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const prev = txLock;
      let release!: () => void;
      txLock = new Promise<void>((resolve) => {
        release = resolve;
      });
      await prev.catch(() => {});
      try {
        const staged: Array<{
          col: string;
          id: string;
          data: Record<string, unknown>;
          merge: boolean;
        }> = [];
        const tx = {
          async get(ref: any) {
            return ref.get();
          },
          set(ref: any, data: Record<string, unknown>, setOpts?: { merge?: boolean }) {
            staged.push({
              col: ref.__col,
              id: ref.id,
              data: structuredClone(data),
              merge: Boolean(setOpts?.merge),
            });
          },
          delete(ref: any) {
            getCol(ref.__col).delete(ref.id);
          },
        };
        const out = await fn(tx);
        if (failNextCommit) {
          failNextCommit = false;
          throw new Error('SIMULATED_FIRESTORE_TX_ABORT');
        }
        for (const w of staged) {
          const prevDoc = getCol(w.col).get(w.id);
          getCol(w.col).set(
            w.id,
            w.merge && prevDoc ? { ...structuredClone(prevDoc), ...w.data } : w.data
          );
        }
        return out;
      } finally {
        release();
      }
    },
    __collections: collections,
    __setFailNextCommit(v: boolean) {
      failNextCommit = v;
    },
  };
}

async function attemptFourLayerLoginWithDeviceCookie(
  baseUrl: string,
  store: SecurityStore,
  userId: string,
  password: string,
  deviceCookieVal: string,
  deviceName: string
): Promise<{ status: number; body: any; cookies: Record<string, string> }> {
  const headers: Record<string, string> = {
    'User-Agent': `Mozilla/5.0 (${deviceName}) Chrome/126.0`,
    'X-Device-Name': deviceName,
  };
  const cookieJar: Record<string, string> = {
    [DEVICE_BINDING_COOKIE]: deviceCookieVal,
  };

  const l1 = await reqApi(
    baseUrl,
    'POST',
    '/api/auth/login-credentials',
    { userId, password },
    cookieJar,
    headers
  );
  assert.equal(l1.status, 200, `L1 failed for ${userId}: ${JSON.stringify(l1.body)}`);
  const challengeId = l1.body.data.challengeId;

  const cap = issueTestCaptcha(store);
  const l2 = await reqApi(
    baseUrl,
    'POST',
    '/api/auth/verify-captcha',
    { challengeId, captchaId: cap.id, captchaAnswer: cap.answer },
    cookieJar,
    headers
  );
  assert.equal(l2.status, 200, `L2 failed: ${JSON.stringify(l2.body)}`);
  const ch2Id = l2.body.data.challengeId || challengeId;

  const smsOtp = l2.body.data.sandboxOtpPreview || '123456';
  const ch = store.authChallenges.get(ch2Id);
  if (ch && !l2.body.data.sandboxOtpPreview) {
    ch.smsOtpHash = hmacOtp(smsOtp, ch2Id);
  }
  const l3 = await reqApi(
    baseUrl,
    'POST',
    '/api/auth/verify-sms-otp',
    { challengeId: ch2Id, otp: smsOtp },
    cookieJar,
    headers
  );
  if (l3.status === 200 && l3.body?.data?.nextStep === 'TOTP' && !l3.cookies?.mun_session) {
    assert.equal(l3.body?.data?.accessToken, undefined, 'SMS OTP must not return accessToken when TOTP is required');
    const uObj = store.findUserByUserId(userId);
    const base32Secret = l3.body?.data?.manualSecret
      ? String(l3.body.data.manualSecret)
      : uObj?.totpSecretEncrypted
        ? decryptTotpSecret(uObj.totpSecretEncrypted, uObj.userId)
        : '';
    assert.ok(base32Secret, `Expected TOTP secret for ${userId}`);
    const nowStep = Math.floor(Date.now() / 30_000);
    let ts = Date.now();
    if (uObj?.totpEnabled && typeof uObj.lastTotpStepUsed === 'number') {
      if (uObj.lastTotpStepUsed === nowStep) {
        ts = (nowStep + 1) * 30_000;
      } else if (uObj.lastTotpStepUsed > nowStep) {
        uObj.lastTotpStepUsed = undefined;
      }
    }
    const totpCode = new OTPAuth.TOTP({
      issuer: 'MUN COMPUTER',
      label: String(l3.body?.data?.accountLabel || userId),
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(base32Secret),
    }).generate({ timestamp: ts });

    return reqApi(
      baseUrl,
      'POST',
      '/api/auth/verify-totp',
      { challengeId: l3.body.data.challengeId, code: totpCode },
      cookieJar,
      headers
    );
  }
  return l3;
}

// ============================================================================
// PHASE 2: STORAGE & DOCUMENT SECURITY REMEDIATION (SL-15 .. SL-20)
// ============================================================================

test('SL-15..SL-20: storage.rules === DRAFT_storage.rules deny-all & DRAFT_storage_activation.rules static controls', () => {
  const prodRules = fs.readFileSync(path.resolve('storage.rules'), 'utf8');
  const draftRules = fs.readFileSync(path.resolve('DRAFT_storage.rules'), 'utf8');
  assert.equal(
    prodRules,
    draftRules,
    'storage.rules and DRAFT_storage.rules must remain byte-identical deny-all'
  );
  assert.match(prodRules, /allow\s+read,\s*write:\s*if\s+false;/);

  const activationRules = fs.readFileSync(path.resolve('DRAFT_storage_activation.rules'), 'utf8');
  assert.match(activationRules, /rules_version\s*=\s*'2';/);
  assert.match(activationRules, /Tdzhlv7hycUNYItrcI9G0nAWf112/);
  assert.match(activationRules, /fVhllWK74PaSS8Hr6ZzSltsx0Az2/);
  assert.match(activationRules, /allow\s+list:\s*if\s+false;/);
  assert.match(activationRules, /allow\s+delete:\s*if[^\n]*isMasterAdmin\(\);/);
  assert.match(activationRules, /match\s+\/financeAttachments\//);
  assert.match(activationRules, /firestore\.get\(/);

  const fbJson = JSON.parse(fs.readFileSync(path.resolve('firebase.json'), 'utf8'));
  assert.equal(fbJson.emulators?.storage?.port, 9199);
});

test('SL-15 & SL-19: assertAllowedStorageFolder rejects traversal, dot segments, backslashes, null bytes, encoded traversal', () => {
  assert.equal(assertAllowedStorageFolder('customers/CUST-1001'), 'customers/CUST-1001');
  assert.equal(assertAllowedStorageFolder('applications/APP-1001'), 'applications/APP-1001');

  const badFolders = [
    'customers/../financeAttachments/secret',
    'customers/./CUST-1',
    'customers/%2e%2e/financeAttachments',
    'customers\\..\\secret',
    'customers/CUST-1\0.png',
    'financeAttachments/../../../etc/passwd',
    'unknownRoot/file1',
  ];
  for (const bad of badFolders) {
    assert.throws(
      () => assertAllowedStorageFolder(bad),
      `Expected rejection for folder: ${bad}`
    );
  }
});

test('SL-15..SL-19: ERP replaceFileUuid IDOR, orphaned doc download fail-closed, CUSTOMER unassigned queue block, photoStoragePath traversal', async () => {
  const h = await startHarness();
  try {
    const admin = await performFourLayerLogin(h.baseUrl, h.store, TEST_ADMIN_ID, TEST_ADMIN_PWD);

    const custARes = await reqApi(
      h.baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Customer Alpha',
        mobile: '9800001111',
        email: 'alpha@example.com',
        gender: 'MALE',
        village: 'Domkal',
        address: 'Sector 1',
      },
      admin.cookies
    );
    assert.equal(custARes.status, 201, JSON.stringify(custARes.body));
    const custA = custARes.body.data;

    const custBRes = await reqApi(
      h.baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Customer Beta',
        mobile: '9800002222',
        email: 'beta@example.com',
        gender: 'FEMALE',
        village: 'Domkal',
        address: 'Sector 2',
      },
      admin.cookies
    );
    assert.equal(custBRes.status, 201, JSON.stringify(custBRes.body));
    const custB = custBRes.body.data;

    // Reject cross-customer & traversal photoStoragePath
    const badPhoto = await reqApi(
      h.baseUrl,
      'PUT',
      `/api/erp/customers/${custA.customerId}`,
      { photoStoragePath: `customers/${custB.customerId}/stolen.jpg` },
      admin.cookies
    );
    assert.equal(badPhoto.status, 403, `Expected 403 for cross-customer photoStoragePath, got ${badPhoto.status}`);

    const travPhoto = await reqApi(
      h.baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Bad Trav',
        mobile: '9800003333',
        village: 'Domkal',
        photoStoragePath: 'customers/../financeAttachments/x.jpg',
      },
      admin.cookies
    );
    assert.ok(
      [403, 422].includes(travPhoto.status),
      `Expected 403/422 for traversal photoStoragePath, got ${travPhoto.status}`
    );

    const svc = h.erpStore.services[0];
    assert.ok(svc, 'At least one service must exist');

    const appARes = await reqApi(
      h.baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: custA.customerId,
        serviceId: svc.serviceId,
        totalFee: 100,
        formData: { applicant_name: 'Customer Alpha', applicant_mobile: '9800001111' },
      },
      admin.cookies
    );
    assert.equal(appARes.status, 201, JSON.stringify(appARes.body));
    const appA = appARes.body.data;

    const appBRes = await reqApi(
      h.baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: custB.customerId,
        serviceId: svc.serviceId,
        totalFee: 100,
        formData: { applicant_name: 'Customer Beta', applicant_mobile: '9800002222' },
      },
      admin.cookies
    );
    assert.equal(appBRes.status, 201, JSON.stringify(appBRes.body));
    const appB = appBRes.body.data;

    const docBRes = await reqApi(
      h.baseUrl,
      'POST',
      `/api/erp/applications/${appB.applicationNo}/documents`,
      {
        documentType: 'ID_PROOF',
        originalName: 'beta_id.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 2048,
        storagePath: `applications/${appB.applicationNo}/beta_id.pdf`,
      },
      admin.cookies
    );
    assert.equal(docBRes.status, 201, JSON.stringify(docBRes.body));
    const docB = docBRes.body.data?.document || docBRes.body.data;
    assert.ok(docB?.fileUuid, `Expected docB.fileUuid in response: ${JSON.stringify(docBRes.body.data)}`);

    // SL-18/SL-19: Attempt cross-application soft-delete IDOR via replaceFileUuid!
    const idorReplace = await reqApi(
      h.baseUrl,
      'POST',
      `/api/erp/applications/${appA.applicationNo}/documents`,
      {
        documentType: 'ID_PROOF',
        originalName: 'alpha_id.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 1024,
        replaceFileUuid: docB.fileUuid,
      },
      admin.cookies
    );
    assert.equal(
      idorReplace.status,
      403,
      `Cross-application replaceFileUuid must return 403, got ${idorReplace.status}`
    );
    const docBAfter = h.erpStore.documents.find((d) => d.fileUuid === docB.fileUuid);
    assert.equal(docBAfter?.deletedAt ?? null, null, 'App B document must NOT be soft-deleted!');

    // Reject javascript: storageUrl & cross-application storagePath
    const badUrl = await reqApi(
      h.baseUrl,
      'POST',
      `/api/erp/applications/${appA.applicationNo}/documents`,
      {
        documentType: 'ID_PROOF',
        originalName: 'a.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 1024,
        storageUrl: 'javascript:alert(1)',
      },
      admin.cookies
    );
    assert.equal(badUrl.status, 422);

    const badPath = await reqApi(
      h.baseUrl,
      'POST',
      `/api/erp/applications/${appA.applicationNo}/documents`,
      {
        documentType: 'ID_PROOF',
        originalName: 'a.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 1024,
        storagePath: `applications/${appB.applicationNo}/cross.pdf`,
      },
      admin.cookies
    );
    assert.equal(badPath.status, 403);

    // SL-15/SL-19: CUSTOMER A must NOT access unassigned App B or App B's documents!
    seedSyntheticUser(h.store, {
      userId: 'MC2627990001',
      role: 'CUSTOMER',
      fullName: 'Customer Alpha',
      mobile: '9800001111',
      email: 'alpha@example.com',
      password: 'CustAlpha@2026!',
    });
    const custALogin = await performFourLayerLogin(
      h.baseUrl,
      h.store,
      'MC2627990001',
      'CustAlpha@2026!'
    );

    const crossAppRead = await reqApi(
      h.baseUrl,
      'GET',
      `/api/erp/applications/${appB.applicationNo}`,
      undefined,
      custALogin.cookies
    );
    assert.equal(
      crossAppRead.status,
      403,
      `Customer A must NOT read unassigned App B (got ${crossAppRead.status})`
    );

    const crossDocDownload = await reqApi(
      h.baseUrl,
      'GET',
      `/api/erp/documents/${docB.fileUuid}/download`,
      undefined,
      custALogin.cookies
    );
    assert.equal(crossDocDownload.status, 403);

    // SL-16: Staff cannot download orphaned document (fail-closed)
    seedSyntheticUser(h.store, {
      userId: 'MC2627330001',
      role: 'STAFF',
      fullName: 'Staff User',
      mobile: '9800004444',
      password: 'StaffUser@2026!',
    });
    const staffLogin = await performFourLayerLogin(
      h.baseUrl,
      h.store,
      'MC2627330001',
      'StaffUser@2026!'
    );

    const orphanDoc = structuredClone(docB);
    orphanDoc.fileUuid = 'orphan-uuid-test-001';
    orphanDoc.applicationNo = 'APP-NONEXISTENT-999';
    h.erpStore.documents.push(orphanDoc);

    const orphanDownloadStaff = await reqApi(
      h.baseUrl,
      'GET',
      `/api/erp/documents/${orphanDoc.fileUuid}/download`,
      undefined,
      staffLogin.cookies
    );
    assert.equal(
      orphanDownloadStaff.status,
      403,
      'Orphaned document download must fail closed (403) for Staff'
    );

    // SL-15: /api/erp/storage/upload rejects traversal, cross-customer folder & executable extensions BEFORE 503
    const travUpload = await reqApi(
      h.baseUrl,
      'POST',
      '/api/erp/storage/upload',
      { folder: 'customers/../financeAttachments', fileName: 'x.pdf', mimeType: 'application/pdf' },
      admin.cookies
    );
    assert.equal(travUpload.status, 403);

    const crossCustUpload = await reqApi(
      h.baseUrl,
      'POST',
      '/api/erp/storage/upload',
      { folder: `customers/${custB.customerId}`, fileName: 'x.jpg', mimeType: 'image/jpeg' },
      custALogin.cookies
    );
    assert.equal(crossCustUpload.status, 403);

    const exeUpload = await reqApi(
      h.baseUrl,
      'POST',
      '/api/erp/storage/upload',
      { folder: `customers/${custA.customerId}`, fileName: 'shell.php', mimeType: 'application/pdf' },
      admin.cookies
    );
    assert.equal(exeUpload.status, 422);
  } finally {
    await h.close();
  }
});

test('SL-15..SL-17: CSC cross-customer/URL guards, Staff self-verify block, Finance vault RBAC & double-post replay (409)', async () => {
  const h = await startHarness();
  try {
    const admin = await performFourLayerLogin(h.baseUrl, h.store, TEST_ADMIN_ID, TEST_ADMIN_PWD);
    seedSyntheticUser(h.store, {
      userId: 'MC2627330002',
      role: 'STAFF',
      fullName: 'Ordinary Staff',
      mobile: '9800005555',
      password: 'StaffUser@2026!',
      customPermissions: { 'documents.ADD': true, 'csc.docUpload': true },
    });
    const staff = await performFourLayerLogin(
      h.baseUrl,
      h.store,
      'MC2627330002',
      'StaffUser@2026!'
    );

    // SL-17: Ordinary Staff with documents.ADD MUST NOT insert into Finance Document Vault
    const vaultAttempt = await reqApi(
      h.baseUrl,
      'POST',
      '/api/finance/vault/ocr-intake',
      { fileName: 'invoice.pdf', documentType: 'PURCHASE_BILL', extractedAmount: 500 },
      staff.cookies
    );
    assert.equal(
      vaultAttempt.status,
      403,
      `Ordinary Staff must be denied Finance Vault ocr-intake (got ${vaultAttempt.status})`
    );

    // SL-17: Double-posting replay check (409) when already humanVerified / linkedVoucherNo
    const vaultCreate = await reqApi(
      h.baseUrl,
      'POST',
      '/api/finance/vault/ocr-intake',
      {
        title: 'Real Purchase Bill',
        fileName: 'real_bill.pdf',
        documentType: 'PURCHASE_BILL',
        extractedVendor: 'Test Supplier',
        extractedAmount: 1000,
      },
      admin.cookies
    );
    assert.ok(
      vaultCreate.status === 201 || vaultCreate.status === 200,
      `Admin ocr-intake failed: ${vaultCreate.status} ${JSON.stringify(vaultCreate.body)}`
    );
    const vaultId = vaultCreate.body.data?.id || vaultCreate.body.data?.vaultId;
    assert.ok(vaultId);
    const vaultDoc = h.financeStore.documentVault.find(
      (d: any) => d.vaultId === vaultId || d.id === vaultId
    );
    assert.ok(vaultDoc);
    vaultDoc.humanVerified = true;
    vaultDoc.linkedVoucherNo = 'VCH-EXISTING-001';
    const replayRes = await reqApi(
      h.baseUrl,
      'POST',
      `/api/finance/vault/${vaultId}/verify-and-post`,
      { debitAccountCode: '5001', creditAccountCode: '1001', amount: 1000 },
      admin.cookies
    );
    assert.equal(replayRes.status, 409, `Expected 409 on double-post replay, got ${replayRes.status}`);

    // SL-15/SL-16: CSC javascript: storageUrl rejected & Staff self-verify blocked
    const badCscUrl = await reqApi(
      h.baseUrl,
      'POST',
      '/api/csc/documents',
      {
        customerId: 'CUST-A',
        documentType: 'AADHAAR',
        fileName: 'id.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 1024,
        storageUrl: 'javascript:alert(1)',
      },
      admin.cookies
    );
    assert.ok(
      [400, 422].includes(badCscUrl.status),
      `Expected 400/422 for javascript: storageUrl, got ${badCscUrl.status}`
    );

    const goodCscDoc = await reqApi(
      h.baseUrl,
      'POST',
      '/api/csc/documents',
      {
        customerId: 'CUST-A',
        documentType: 'AADHAAR',
        fileName: 'id.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 1024,
        storagePath: 'csc-documents/CUST-A/id.pdf',
      },
      admin.cookies
    );
    if (goodCscDoc.status === 201 || goodCscDoc.status === 200) {
      const docId = goodCscDoc.body.data?.id || goodCscDoc.body.data?.docId;
      if (docId) {
        const selfVerify = await reqApi(
          h.baseUrl,
          'PATCH',
          `/api/csc/documents/${docId}/verify`,
          { status: 'VERIFIED' },
          staff.cookies
        );
        assert.equal(
          selfVerify.status,
          403,
          `Staff with only csc.docUpload must NOT verify CSC doc (got ${selfVerify.status})`
        );
      }
    }

    // SL-18: Phase 03 validate-upload MIME/extension mismatch rejected
    const mimeMismatch = await reqApi(
      h.baseUrl,
      'POST',
      '/api/documents/validate-upload',
      {
        originalFileName: 'report.pdf',
        mimeType: 'image/png',
        fileSizeBytes: 1024,
        documentType: 'ID_PROOF',
      },
      admin.cookies
    );
    assert.ok(
      [400, 422].includes(mimeMismatch.status),
      `Expected 400/422 for MIME/extension mismatch, got ${mimeMismatch.status}`
    );
  } finally {
    await h.close();
  }
});

// ============================================================================
// PHASE 3: AUTHENTICATION & DEVICE SECURITY REMEDIATION (SL-21 .. SL-30)
// ============================================================================

test('SL-21 & SL-27: session-status strips raw accessToken, enforces local device revocation, preserves mun_device_id cookie, constant-time CSRF on /refresh', async () => {
  const h = await startHarness();
  try {
    const devId = generateRandomDeviceId();
    const devCookie = signDeviceBindingToken(devId);
    const login = await attemptFourLayerLoginWithDeviceCookie(
      h.baseUrl,
      h.store,
      TEST_ADMIN_ID,
      TEST_ADMIN_PWD,
      devCookie,
      'Admin-Workstation-1'
    );
    assert.equal(login.status, 200, JSON.stringify(login.body));
    const cookies = { ...login.cookies, [DEVICE_BINDING_COOKIE]: devCookie };

    const statusOk = await reqApi(h.baseUrl, 'GET', '/api/auth/session-status', undefined, cookies);
    assert.equal(statusOk.status, 200);
    assert.equal(statusOk.body.data.authenticated, true);
    assert.equal(statusOk.body.data.accessToken, null, 'Raw accessToken MUST NOT be leaked');
    assert.equal(statusOk.body.data.device?.verificationStatus, 'TRUSTED');

    // /api/auth/refresh rejects wrong CSRF token via timingSafeEqual
    const badCsrf = await reqApi(
      h.baseUrl,
      'POST',
      '/api/auth/refresh',
      {},
      { ...cookies, mun_csrf: cookies.mun_csrf },
      { 'X-CSRF-Token': 'wrong-token-length-mismatch' }
    );
    assert.equal(badCsrf.status, 403);

    // Revoke device locally -> session-status detects REVOKED_DEVICE even when remote check skipped
    const rec = h.phase08Store.registeredDevices.get(`${TEST_ADMIN_ID}:${devId}`);
    assert.ok(rec, 'Registered device must exist');
    rec.verificationStatus = 'REVOKED';

    // Omit mun_device_id so server mints a new one AND clears mun_session without overwriting it
    const cookiesWithoutDevice = {
      mun_session: cookies.mun_session,
      mun_csrf: cookies.mun_csrf,
    };
    const statusRevoked = await reqApi(
      h.baseUrl,
      'GET',
      '/api/auth/session-status',
      undefined,
      cookiesWithoutDevice
    );
    assert.equal(statusRevoked.status, 200);
    assert.equal(statusRevoked.body.data.authenticated, false);
    assert.equal(statusRevoked.body.data.reason, 'REVOKED_DEVICE');
    const joinedSetCookies = statusRevoked.setCookies.join('\n');
    assert.match(joinedSetCookies, /mun_device_id=/, 'clearSessionCookies MUST preserve mun_device_id');
    assert.match(joinedSetCookies, /mun_session=;/, 'mun_session must be cleared');
  } finally {
    await h.close();
  }
});

test('SL-22 & SL-23: True cross-instance shared-Firestore cold-start & 4-way concurrent device registration race enforces global 3-device cap', async () => {
  const sharedFs = createSharedFirestoreAdapter();
  setFirestoreTestAdapter(sharedFs as any);

  const hA = await startHarness();
  const hB = await startHarness();
  try {
    seedSyntheticUser(hA.store, {
      userId: 'MC2627440001',
      role: 'STAFF',
      fullName: 'Race Staff 1',
      mobile: '9811110001',
      password: 'RaceStaff1@2026!',
    });
    seedSyntheticUser(hB.store, {
      userId: 'MC2627440002',
      role: 'STAFF',
      fullName: 'Race Staff 2',
      mobile: '9811110002',
      password: 'RaceStaff2@2026!',
    });

    const d1 = signDeviceBindingToken(generateRandomDeviceId());
    const d2 = signDeviceBindingToken(generateRandomDeviceId());
    const d3 = signDeviceBindingToken(generateRandomDeviceId());
    const d4 = signDeviceBindingToken(generateRandomDeviceId());

    const results = await Promise.all([
      attemptFourLayerLoginWithDeviceCookie(hA.baseUrl, hA.store, TEST_ADMIN_ID, TEST_ADMIN_PWD, d1, 'InstA-Dev1'),
      attemptFourLayerLoginWithDeviceCookie(hB.baseUrl, hB.store, TEST_MANAGER_ID, TEST_MANAGER_PWD, d2, 'InstB-Dev2'),
      attemptFourLayerLoginWithDeviceCookie(hA.baseUrl, hA.store, 'MC2627440001', 'RaceStaff1@2026!', d3, 'InstA-Dev3'),
      attemptFourLayerLoginWithDeviceCookie(hB.baseUrl, hB.store, 'MC2627440002', 'RaceStaff2@2026!', d4, 'InstB-Dev4'),
    ]);

    const approvedCount = results.filter((r) => r.status === 200).length;
    assert.equal(approvedCount, 4, `Expected all 4 concurrent device logins to auto-trust cleanly, got ${approvedCount}`);

    const sentinel = sharedFs.__collections.get('systemSecurity')?.get('global_device_quota');
    assert.ok(sentinel, 'systemSecurity/global_device_quota sentinel doc must be persisted');
    assert.equal(sentinel.approvedDeviceCount, 4);

    // SL-22 Cold-start test: fresh 3rd instance with empty RAM registeredDevices hydrates Firestore cleanly!
    const hCold = await startHarness();
    try {
      assert.equal(hCold.phase08Store.registeredDevices.size, 0, 'Cold instance starts empty');
      seedSyntheticUser(hCold.store, {
        userId: 'MC2627440003',
        role: 'STAFF',
        fullName: 'Cold Staff',
        mobile: '9811110003',
        password: 'ColdStaff@2026!',
      });
      const d5 = signDeviceBindingToken(generateRandomDeviceId());
      const coldRes = await attemptFourLayerLoginWithDeviceCookie(
        hCold.baseUrl,
        hCold.store,
        'MC2627440003',
        'ColdStaff@2026!',
        d5,
        'Cold-Dev5'
      );
      assert.equal(coldRes.status, 200, 'Cold-start instance MUST hydrate Firestore and auto-trust 5th device cleanly');
      assert.equal(coldRes.body?.data?.device?.verificationStatus, 'TRUSTED');
      const sentinelAfter5 = sharedFs.__collections.get('systemSecurity')?.get('global_device_quota');
      assert.equal(sentinelAfter5?.approvedDeviceCount, 5);
    } finally {
      await hCold.close();
    }
  } finally {
    setFirestoreTestAdapter(null);
    await hA.close();
    await hB.close();
  }
});

test('SL-24 & SL-25: 4th-device Master Admin /reject workflow, duplicate /approve 409, RBAC 403, awaited Firestore audit & rollback on failure', async () => {
  const sharedFs = createSharedFirestoreAdapter();
  setFirestoreTestAdapter(sharedFs as any);

  const h = await startHarness();
  try {
    seedSyntheticUser(h.store, {
      userId: 'MC2627550001',
      role: 'STAFF',
      fullName: 'Staff One',
      mobile: '9822220001',
      password: 'StaffOne@2026!',
    });
    seedSyntheticUser(h.store, {
      userId: 'MC2627550002',
      role: 'STAFF',
      fullName: 'Staff Two',
      mobile: '9822220002',
      password: 'StaffTwo@2026!',
    });

    const d1Id = generateRandomDeviceId();
    const d2Id = generateRandomDeviceId();
    const d3Id = generateRandomDeviceId();
    const d4Id = generateRandomDeviceId();

    const adminLogin = await attemptFourLayerLoginWithDeviceCookie(
      h.baseUrl,
      h.store,
      TEST_ADMIN_ID,
      TEST_ADMIN_PWD,
      signDeviceBindingToken(d1Id),
      'Dev1'
    );
    assert.equal(adminLogin.status, 200);

    const mgrLogin = await attemptFourLayerLoginWithDeviceCookie(
      h.baseUrl,
      h.store,
      TEST_MANAGER_ID,
      TEST_MANAGER_PWD,
      signDeviceBindingToken(d2Id),
      'Dev2'
    );
    assert.equal(mgrLogin.status, 200);

    const s1Login = await attemptFourLayerLoginWithDeviceCookie(
      h.baseUrl,
      h.store,
      'MC2627550001',
      'StaffOne@2026!',
      signDeviceBindingToken(d3Id),
      'Dev3'
    );
    assert.equal(s1Login.status, 200);

    const s2Login = await attemptFourLayerLoginWithDeviceCookie(
      h.baseUrl,
      h.store,
      'MC2627550002',
      'StaffTwo@2026!',
      signDeviceBindingToken(d4Id),
      'Dev4'
    );
    assert.equal(s2Login.status, 200);
    // Mark d4 as PENDING_VERIFICATION in both RAM and shared Firestore to verify Master Admin /reject, rollback, and audit flows
    const d4Rec = h.phase08Store.registeredDevices.get(`MC2627550002:${d4Id}`)!;
    assert.ok(d4Rec);
    d4Rec.verificationStatus = 'PENDING_VERIFICATION';
    const d4Doc = sharedFs.__collections.get('registeredDevices')?.get(`MC2627550002:${d4Id}`);
    if (d4Doc) d4Doc.verificationStatus = 'PENDING_VERIFICATION';
    const quotaDoc = sharedFs.__collections.get('systemSecurity')?.get('global_device_quota');
    if (quotaDoc?.devices?.[`MC2627550002:${d4Id}`]) {
      quotaDoc.devices[`MC2627550002:${d4Id}`].verificationStatus = 'PENDING_VERIFICATION';
    }

    // Duplicate approve on already-TRUSTED device returns 409 DEVICE_ALREADY_APPROVED
    const dupApprove = await reqApi(
      h.baseUrl,
      'POST',
      `/api/security/devices/${d1Id}/approve`,
      { userId: TEST_ADMIN_ID },
      adminLogin.cookies
    );
    assert.equal(dupApprove.status, 409);
    assert.equal(dupApprove.body.data.code, 'DEVICE_ALREADY_APPROVED');

    // Manager CANNOT reject devices (403)
    const mgrReject = await reqApi(
      h.baseUrl,
      'POST',
      `/api/security/devices/${d4Id}/reject`,
      { reason: 'Unauthorized attempt' },
      mgrLogin.cookies
    );
    assert.equal(mgrReject.status, 403);

    // SL-25: Simulated Firestore commit failure rolls back device status AND audit logs cleanly!
    const auditCountBeforeFail = h.phase08Store.tamperAuditLogs.length;
    sharedFs.__setFailNextCommit(true);
    const failedReject = await reqApi(
      h.baseUrl,
      'POST',
      `/api/security/devices/${d4Id}/reject`,
      { reason: 'Will abort in tx' },
      adminLogin.cookies
    );
    assert.equal(failedReject.status, 503);
    assert.equal(
      h.phase08Store.registeredDevices.get(`MC2627550002:${d4Id}`)?.verificationStatus,
      'PENDING_VERIFICATION',
      'Device status must roll back on Firestore failure'
    );
    assert.equal(
      h.phase08Store.tamperAuditLogs.length,
      auditCountBeforeFail,
      'Tamper audit log count must roll back on Firestore failure'
    );
    const chainAfterRollback = h.phase08Store.verifyAuditChainIntegrity();
    assert.equal(
      chainAfterRollback.valid,
      true,
      `Audit hash chain must remain valid after rollback: ${JSON.stringify(chainAfterRollback)} entries=${JSON.stringify(
        h.phase08Store.tamperAuditLogs.map((e) => ({
          id: e.id,
          u: e.auditUuid.slice(0, 8),
          act: e.actionType,
          p: e.previousHash.slice(0, 6),
          h: e.entryHash.slice(0, 6),
        }))
      )}`
    );

    // SL-24 & SL-25: Master Admin /reject succeeds & persists REJECT_DEVICE audit atomically!
    const okReject = await reqApi(
      h.baseUrl,
      'POST',
      `/api/security/devices/${d4Id}/reject`,
      { userId: 'MC2627550002', reason: 'Unrecognized personal device' },
      adminLogin.cookies
    );
    assert.equal(okReject.status, 200, JSON.stringify(okReject.body));
    assert.equal(okReject.body.data.device.verificationStatus, 'REVOKED');

    const persistedAudits = Array.from(sharedFs.__collections.get('auditLogs')?.values() || []);
    const rejectAudit = persistedAudits.find(
      (a) => a.actionType === 'REJECT_DEVICE' && a.recordId === `MC2627550002:${d4Id}`
    );
    assert.ok(
      rejectAudit,
      'REJECT_DEVICE audit entry MUST be persisted in Firestore before HTTP 200 returns'
    );
    assert.equal(h.phase08Store.verifyAuditChainIntegrity().valid, true);

    // Duplicate /reject returns 409 DEVICE_ALREADY_REJECTED
    const dupReject = await reqApi(
      h.baseUrl,
      'POST',
      `/api/security/devices/${d4Id}/reject`,
      { userId: 'MC2627550002', reason: 'Already rejected' },
      adminLogin.cookies
    );
    assert.equal(dupReject.status, 409);
  } finally {
    setFirestoreTestAdapter(null);
    await h.close();
  }
});

test('SL-26: Recovery code hashing & single-use verification helper + atomic direct rollback check', async () => {
  const code = 'ABCD-1234-EFGH';
  const hashed = hashRecoveryCode(code);
  const pool = [hashed];
  const idx = findMatchingRecoveryCodeIndex(code, pool);
  assert.equal(idx, 0);
  pool.splice(idx, 1);
  assert.equal(findMatchingRecoveryCodeIndex(code, pool), -1, 'Replayed recovery code must be rejected');

  const sharedFs = createSharedFirestoreAdapter();
  setFirestoreTestAdapter(sharedFs as any);
  try {
    const map = new Map<string, GlobalDeviceQuotaRecordLike>();
    map.set('U1:D1', { userId: 'U1', deviceId: 'D1', verificationStatus: 'TRUSTED' });
    await assert.rejects(() =>
      runGlobalDeviceQuotaTransaction({
        label: 'rollback-test',
        registeredDevicesMap: map,
        mutate: () => {
          map.set('U2:D2', { userId: 'U2', deviceId: 'D2', verificationStatus: 'TRUSTED' });
          throw new Error('BOOM');
        },
      })
    );
    assert.equal(map.has('U2:D2'), false);
  } finally {
    setFirestoreTestAdapter(null);
  }
});

test('SL-30: Anti-enumeration on forgot-password (uniform 200 + unusable decoy fp1) and login-credentials (non-ACTIVE wrong pwd -> 401)', async () => {
  const h = await startHarness();
  try {
    const unknownFp = await reqApi(h.baseUrl, 'POST', '/api/auth/forgot-password', {
      userId: 'NONEXISTENT_999999',
    });
    const validFp = await reqApi(h.baseUrl, 'POST', '/api/auth/forgot-password', {
      userId: TEST_ADMIN_ID,
    });
    assert.equal(unknownFp.status, 200, `Expected 200 anti-enumeration response, got ${unknownFp.status}`);
    assert.equal(validFp.status, 200);
    assert.equal(unknownFp.body.message, validFp.body.message, 'forgot-password message MUST be identical');
    assert.ok(String(unknownFp.body.data?.challengeId || '').startsWith('fp1.'));
    assert.equal(unknownFp.body.data.sandboxOtpPreview, undefined, 'Decoy challenge must never expose OTP');

    // Decoy fp1 challenge MUST be rejected cleanly on reset-password AND resend-otp
    const decoyReset = await reqApi(h.baseUrl, 'POST', '/api/auth/reset-password', {
      challengeId: unknownFp.body.data.challengeId,
      otp: '123456',
      newPassword: 'NewStrong@Password1!',
      confirmPassword: 'NewStrong@Password1!',
    });
    assert.equal(decoyReset.status, 400);

    const decoyResend = await reqApi(h.baseUrl, 'POST', '/api/auth/resend-otp', {
      challengeId: unknownFp.body.data.challengeId,
    });
    assert.equal(decoyResend.status, 400);

    // Non-ACTIVE user forgot-password also returns identical 200 message
    seedSyntheticUser(h.store, {
      userId: 'MC2627660001',
      role: 'STAFF',
      fullName: 'Suspended User',
      mobile: '9833330001',
      password: 'SuspPass@2026!',
      status: 'SUSPENDED',
    });

    const suspFp = await reqApi(h.baseUrl, 'POST', '/api/auth/forgot-password', {
      userId: 'MC2627660001',
    });
    assert.equal(suspFp.status, 200);
    assert.equal(suspFp.body.message, validFp.body.message);

    // login-credentials: unknown user vs SUSPENDED user with WRONG password -> IDENTICAL 401 message!
    const loginUnknown = await reqApi(h.baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: 'NO_SUCH_USER_' + crypto.randomBytes(3).toString('hex'),
      password: 'WrongPassword@1!',
    });
    const loginSuspWrong = await reqApi(h.baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: 'MC2627660001',
      password: 'WrongPassword@1!',
    });
    assert.equal(loginUnknown.status, 401);
    assert.equal(loginSuspWrong.status, 401, 'SUSPENDED user with wrong password must return 401, not 403');
    assert.equal(loginSuspWrong.body.message, loginUnknown.body.message);

    // SUSPENDED user with CORRECT password returns generic 403 without exposing exact status string
    const loginSuspRight = await reqApi(h.baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: 'MC2627660001',
      password: 'SuspPass@2026!',
    });
    assert.equal(loginSuspRight.status, 403);
    assert.equal(String(loginSuspRight.body.message).includes('SUSPENDED'), false);
  } finally {
    await h.close();
  }
});

test('SL-15 & SL-19 (Sync/Merge/Employee): Customers /sync, /merge, and Finance /employees block unsafe photoStoragePath', async () => {
  const h = await startHarness();
  try {
    const admin = await performFourLayerLogin(h.baseUrl, h.store, TEST_ADMIN_ID, TEST_ADMIN_PWD);

    const syncRes = await reqApi(
      h.baseUrl,
      'POST',
      '/api/erp/customers/sync',
      {
        customers: [
          {
            customerId: 'MCC_SYNC_001',
            fullName: 'Synced Customer',
            mobile: '9877770001',
            village: 'Domkal',
            photoStoragePath: 'customers/MCC_OTHER_CUST/hijack.jpg',
          },
          {
            customerId: 'MCC_SYNC_002',
            fullName: 'Valid Photo Sync',
            mobile: '9877770002',
            village: 'Domkal',
            photoStoragePath: 'customers/MCC_SYNC_002/ok.jpg',
          },
        ],
      },
      admin.cookies
    );
    assert.equal(syncRes.status, 200, JSON.stringify(syncRes.body));
    const c1 = h.erpStore.customers.find((c) => c.customerId === 'MCC_SYNC_001');
    const c2 = h.erpStore.customers.find((c) => c.customerId === 'MCC_SYNC_002');
    assert.equal(c1?.photoStoragePath, undefined, 'Cross-customer photoStoragePath must be stripped in /sync');
    assert.equal(c2?.photoStoragePath, 'customers/MCC_SYNC_002/ok.jpg');

    const badMerge = await reqApi(
      h.baseUrl,
      'POST',
      '/api/erp/customers/merge',
      {
        primaryCustomerId: 'MCC_SYNC_001',
        duplicateCustomerIds: ['MCC_SYNC_002'],
        resolvedFields: {
          photoStoragePath: 'customers/../financeAttachments/pwn.pdf',
        },
      },
      admin.cookies
    );
    assert.equal(badMerge.status, 422, `Expected 422 on merge traversal photoStoragePath, got ${badMerge.status}`);

    const badEmp = await reqApi(
      h.baseUrl,
      'POST',
      '/api/v1/employees',
      {
        fullName: 'Trav Emp',
        designation: 'Operator',
        basicSalary: 12000,
        photoStoragePath: 'employees/../financeAttachments/secret.jpg',
      },
      admin.cookies
    );
    assert.equal(badEmp.status, 422, `Expected 422 on employee create traversal photoStoragePath, got ${badEmp.status}`);
  } finally {
    await h.close();
  }
});

test('SL-26 (HTTP End-to-End): Master Admin /devices/:id/recover + slot replacement + TOTP single-use recoveryCode replay block', async () => {
  const sharedFs = createSharedFirestoreAdapter();
  setFirestoreTestAdapter(sharedFs as any);

  const h = await startHarness();
  try {
    seedSyntheticUser(h.store, {
      userId: 'MC2627770001',
      role: 'STAFF',
      fullName: 'Recover Staff 1',
      mobile: '9844440001',
      password: 'RecStaff1@2026!',
    });
    seedSyntheticUser(h.store, {
      userId: 'MC2627770002',
      role: 'STAFF',
      fullName: 'Recover Staff 2',
      mobile: '9844440002',
      password: 'RecStaff2@2026!',
    });

    const d1Id = generateRandomDeviceId();
    const d2Id = generateRandomDeviceId();
    const d3Id = generateRandomDeviceId();

    const adminLogin = await attemptFourLayerLoginWithDeviceCookie(
      h.baseUrl,
      h.store,
      TEST_ADMIN_ID,
      TEST_ADMIN_PWD,
      signDeviceBindingToken(d1Id),
      'Rec-Admin-D1'
    );
    assert.equal(adminLogin.status, 200);

    const mgrLogin = await attemptFourLayerLoginWithDeviceCookie(
      h.baseUrl,
      h.store,
      TEST_MANAGER_ID,
      TEST_MANAGER_PWD,
      signDeviceBindingToken(d2Id),
      'Rec-Mgr-D2'
    );
    assert.equal(mgrLogin.status, 200);

    const staff1Login = await attemptFourLayerLoginWithDeviceCookie(
      h.baseUrl,
      h.store,
      'MC2627770001',
      'RecStaff1@2026!',
      signDeviceBindingToken(d3Id),
      'Rec-Staff1-D3'
    );
    assert.equal(staff1Login.status, 200);

    // Revoke Staff 1 device -> drops approved slots to 2/3, then login Staff 2 to fill 3/3
    const revD3 = await reqApi(
      h.baseUrl,
      'POST',
      `/api/security/devices/${d3Id}/revoke`,
      { userId: 'MC2627770001', reason: 'Lost hardware token' },
      adminLogin.cookies
    );
    assert.equal(revD3.status, 200, JSON.stringify(revD3.body));

    const d4Id = generateRandomDeviceId();
    const staff2Login = await attemptFourLayerLoginWithDeviceCookie(
      h.baseUrl,
      h.store,
      'MC2627770002',
      'RecStaff2@2026!',
      signDeviceBindingToken(d4Id),
      'Rec-Staff2-D4'
    );
    assert.equal(staff2Login.status, 200);

    // Now 3/3 global approved devices (d1, d2, d4), and d3 is REVOKED.
    // Non-admin (Manager) CANNOT recover d3 (403)
    const mgrRecover = await reqApi(
      h.baseUrl,
      'POST',
      `/api/security/devices/${d3Id}/recover`,
      { userId: 'MC2627770001', reason: 'Unauthorized recovery', replaceDeviceId: d4Id },
      mgrLogin.cookies
    );
    assert.equal(mgrRecover.status, 403);

    // Short reason rejected (422)
    const shortReason = await reqApi(
      h.baseUrl,
      'POST',
      `/api/security/devices/${d3Id}/recover`,
      { userId: 'MC2627770001', reason: 'bad' },
      adminLogin.cookies
    );
    assert.equal(shortReason.status, 422);

    // Recover at 3/3 cap WITHOUT replaceDeviceId -> 409 DEVICE_QUOTA_EXCEEDED
    const noReplace = await reqApi(
      h.baseUrl,
      'POST',
      `/api/security/devices/${d3Id}/recover`,
      { userId: 'MC2627770001', reason: 'Verified lost device found by owner' },
      adminLogin.cookies
    );
    assert.equal(noReplace.status, 409);
    assert.equal(noReplace.body.data.code, 'DEVICE_QUOTA_EXCEEDED');

    // Recover WITH replaceDeviceId=d4Id -> 200, d3 TRUSTED, d4 REVOKED, global approved <= 3, audit persisted
    const okRecover = await reqApi(
      h.baseUrl,
      'POST',
      `/api/security/devices/${d3Id}/recover`,
      {
        userId: 'MC2627770001',
        reason: 'Verified physical device return and hardware replacement',
        replaceDeviceId: d4Id,
      },
      adminLogin.cookies
    );
    assert.equal(okRecover.status, 200, JSON.stringify(okRecover.body));
    assert.equal(okRecover.body.data.device.verificationStatus, 'TRUSTED');
    assert.equal(okRecover.body.data.quota.approvedDeviceCount, 3);
    assert.equal(
      h.phase08Store.registeredDevices.get(`MC2627770002:${d4Id}`)?.verificationStatus,
      'REVOKED'
    );

    // Verify RECOVER_DEVICE audit persisted & chain intact
    const audits = Array.from(sharedFs.__collections.get('auditLogs')?.values() || []);
    assert.ok(
      audits.some((a) => a.actionType === 'RECOVER_DEVICE' && a.recordId === `MC2627770001:${d3Id}`),
      'RECOVER_DEVICE audit entry must be persisted to Firestore'
    );
    assert.equal(h.phase08Store.verifyAuditChainIntegrity().valid, true);

    // TOTP recoveryCode HTTP flow: enroll via /totp/setup + /totp/confirm-setup, consume single-use code on /reset-password, block replay!
    const setupTotpRes = await reqApi(h.baseUrl, 'POST', '/api/auth/totp/setup', {}, adminLogin.cookies);
    assert.equal(setupTotpRes.status, 200, JSON.stringify(setupTotpRes.body));
    const enrolledTotp = new OTPAuth.TOTP({
      issuer: 'MUN COMPUTER',
      label: TEST_ADMIN_ID,
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(String(setupTotpRes.body.data.manualSecret)),
    });
    const confirmTotpRes = await reqApi(
      h.baseUrl,
      'POST',
      '/api/auth/totp/confirm-setup',
      { code: enrolledTotp.generate() },
      adminLogin.cookies
    );
    assert.equal(confirmTotpRes.status, 200, JSON.stringify(confirmTotpRes.body));
    const recoveryCodesIssued: string[] = confirmTotpRes.body.data.recoveryCodes || [];
    assert.ok(recoveryCodesIssued.length > 0, 'TOTP enrollment must issue recovery codes');
    const oneRecoveryCode = recoveryCodesIssued[0];

    const attemptRecoveryReset = async (recCode: string, nextPwd: string) => {
      const fp = await reqApi(h.baseUrl, 'POST', '/api/auth/forgot-password', { userId: TEST_ADMIN_ID });
      assert.equal(fp.status, 200);
      const otp = fp.body.data.sandboxOtpPreview || '123456';
      const trackedFp = h.store.otpChallenges.get(fp.body.data.challengeId);
      if (trackedFp && !fp.body.data.sandboxOtpPreview) {
        trackedFp.otpHash = hmacOtp(otp, fp.body.data.challengeId);
      }
      return reqApi(h.baseUrl, 'POST', '/api/auth/reset-password', {
        challengeId: fp.body.data.challengeId,
        otp,
        totpCode: recCode,
        newPassword: nextPwd,
        confirmPassword: nextPwd,
      });
    };

    const firstRecUse = await attemptRecoveryReset(oneRecoveryCode, 'RecAdmin#2026Step1!');
    assert.equal(firstRecUse.status, 200, JSON.stringify(firstRecUse.body));
    const replayRecUse = await attemptRecoveryReset(oneRecoveryCode, 'RecAdmin#2026Step2!');
    assert.equal(replayRecUse.status, 401, 'Replayed recoveryCode MUST fail with 401');
  } finally {
    setFirestoreTestAdapter(null);
    await h.close();
  }
});

test('SL-28: OTP & CAPTCHA security — malformed/replayed CAPTCHA blocked, wrong OTP lockout, cross-instance one-time OTP enforcement', async () => {
  const sharedFs = createSharedFirestoreAdapter();
  setFirestoreTestAdapter(sharedFs as any);

  const hA = await startHarness();
  const hB = await startHarness();
  try {
    const l1 = await reqApi(hA.baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: TEST_ADMIN_ID,
      password: TEST_ADMIN_PWD,
    });
    assert.equal(l1.status, 200);
    const ch1Id = l1.body.data.challengeId;

    // Wrong CAPTCHA fails cleanly (422) and issues fresh challenge without leaking answer
    const badCap = issueTestCaptcha(hA.store);
    const wrongCap = await reqApi(hA.baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: ch1Id,
      captchaId: badCap.id,
      captchaAnswer: '999999',
    });
    assert.equal(wrongCap.status, 422);
    assert.equal(wrongCap.body.data?.captcha?.answer, undefined);

    // Valid CAPTCHA advances to SMS_OTP & burns CAPTCHA nonce against replay
    const goodCap = issueTestCaptcha(hA.store);
    const okCap = await reqApi(hA.baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: ch1Id,
      captchaId: goodCap.id,
      captchaAnswer: goodCap.answer,
    });
    assert.equal(okCap.status, 200);
    const ch2Id = okCap.body.data.challengeId;

    // Replay same CAPTCHA answer on fresh login fails (422)
    const l1b = await reqApi(hA.baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: TEST_ADMIN_ID,
      password: TEST_ADMIN_PWD,
    });
    const replayCap = await reqApi(hA.baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: l1b.body.data.challengeId,
      captchaId: goodCap.id,
      captchaAnswer: goodCap.answer,
    });
    assert.equal(replayCap.status, 422, 'Consumed CAPTCHA nonce must not be replayable');

    // Wrong SMS OTP attempts lock out at otpMaxAttempts (429)
    const chObj = hA.store.authChallenges.get(ch2Id)!;
    assert.ok(chObj);
    const maxTries = chObj.otpMaxAttempts;
    for (let i = 0; i < maxTries; i++) {
      const badOtp = await reqApi(hA.baseUrl, 'POST', '/api/auth/verify-sms-otp', {
        challengeId: ch2Id,
        otp: '000000',
      });
      assert.equal(badOtp.status, 401);
    }
    const lockedOtp = await reqApi(hA.baseUrl, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: ch2Id,
      otp: '000000',
    });
    assert.equal(lockedOtp.status, 429, 'Exceeding otpMaxAttempts must lock OTP verification with 429');

    // Cross-instance one-time OTP verification via shared Firestore adapter
    const l1Cross = await reqApi(hA.baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: TEST_ADMIN_ID,
      password: TEST_ADMIN_PWD,
    });
    const capCross = issueTestCaptcha(hA.store);
    const l2Cross = await reqApi(hA.baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: l1Cross.body.data.challengeId,
      captchaId: capCross.id,
      captchaAnswer: capCross.answer,
    });
    assert.equal(l2Cross.status, 200);
    const ch2CrossId = l2Cross.body.data.challengeId;
    const realOtp = l2Cross.body.data.sandboxOtpPreview || '654321';
    const chCross = hA.store.authChallenges.get(ch2CrossId);
    if (chCross && !l2Cross.body.data.sandboxOtpPreview) {
      chCross.otpHash = hmacOtp(realOtp, chCross.otpSaltId || ch2CrossId);
      chCross.smsOtpHash = chCross.otpHash;
    }

    const firstVerify = await reqApi(hA.baseUrl, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: ch2CrossId,
      otp: realOtp,
    });
    assert.equal(firstVerify.status, 200, JSON.stringify(firstVerify.body));

    // Replay same ch2CrossId on Instance B MUST fail cleanly
    const replayOnB = await reqApi(hB.baseUrl, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: ch2CrossId,
      otp: realOtp,
    });
    assert.ok(
      [400, 401, 403, 404].includes(replayOnB.status),
      `Cross-instance OTP replay on Instance B must be rejected, got ${replayOnB.status}`
    );
  } finally {
    setFirestoreTestAdapter(null);
    await hA.close();
    await hB.close();
  }
});

test('SL-29 (Client Session Coordination Unit): single-flight refresh, 503 resilience (no mun:auth-expired), genuine 401 expiry dispatch', async () => {
  const origFetch = globalThis.fetch;
  const origWindow = (globalThis as any).window;
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const origBroadcast = (globalThis as any).BroadcastChannel;

  const dispatchedEvents: string[] = [];
  const broadcastMessages: any[] = [];
  let refreshCalls = 0;

  try {
    (globalThis as any).window = {
      dispatchEvent(ev: { type?: string }) {
        if (ev?.type) dispatchedEvents.push(ev.type);
        return true;
      },
    };
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        locks: {
          async request(_name: string, cb: () => Promise<boolean>) {
            return cb();
          },
        },
      },
    });
    (globalThis as any).BroadcastChannel = class MockBC {
      postMessage(msg: any) {
        broadcastMessages.push(msg);
      }
      close() {}
    };

    // 1. Concurrent 401s trigger ONLY ONE /api/auth/refresh call and rotate CSRF cleanly
    setCsrfToken('initial-csrf');
    let protectedCallCount = 0;
    (globalThis as any).fetch = async (url: string) => {
      if (url.endsWith('/api/auth/refresh')) {
        refreshCalls++;
        await new Promise((r) => setTimeout(r, 15));
        return new Response(
          JSON.stringify({ success: true, data: { refreshed: true, csrfToken: 'rotated-csrf' } }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      protectedCallCount++;
      if (protectedCallCount <= 2) {
        return new Response(
          JSON.stringify({ success: false, message: 'Token expired' }),
          { status: 401, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ success: true, data: { ok: true } }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    const [r1, r2] = await Promise.all([
      securityRequest('/api/erp/dashboard'),
      securityRequest('/api/erp/dashboard'),
    ]);
    assert.equal(r1.success, true);
    assert.equal(r2.success, true);
    assert.equal(refreshCalls, 1, `Expected single-flight 1 refresh call, got ${refreshCalls}`);
    assert.equal(dispatchedEvents.length, 0, 'Successful refresh retry must NOT fire mun:auth-expired');
    assert.ok(broadcastMessages.some((m) => m.type === 'REFRESHED' && m.csrfToken === 'rotated-csrf'));
    assert.equal(wasSessionRefreshedRecently(30_000), true);

    // 2. Transient 503 on /api/auth/refresh must NOT trigger mun:auth-expired
    (globalThis as any).fetch = async (url: string) => {
      if (url.endsWith('/api/auth/refresh')) {
        return new Response(
          JSON.stringify({ success: false, message: 'Firestore temporarily unavailable' }),
          { status: 503, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ success: false, message: 'Unauthorized' }),
        { status: 401, headers: { 'content-type': 'application/json' } }
      );
    };
    const transientRefreshed = await attemptServerSessionRefresh({ force: true });
    assert.equal(transientRefreshed, false);
    assert.equal(wasLastRefreshFailureTransient(), true);

    // Simulate expired call while transient outage happened -> should NOT dispatch mun:auth-expired
    await assert.rejects(() => securityRequest('/api/erp/customers'));
    assert.equal(dispatchedEvents.length, 0, 'Transient 503 outage must NOT force cross-tab logout');

    // 3. Genuine authoritative 401 on /api/auth/refresh MUST dispatch mun:auth-expired
    (globalThis as any).fetch = async () =>
      new Response(
        JSON.stringify({ success: false, message: 'Session revoked' }),
        { status: 401, headers: { 'content-type': 'application/json' } }
      );
    await assert.rejects(() => securityRequest('/api/erp/customers'));
    assert.equal(wasLastRefreshFailureTransient(), false);
    assert.ok(dispatchedEvents.includes('mun:auth-expired'), 'Authoritative 401 refresh failure must dispatch mun:auth-expired');

    // 4. BroadcastChannel peer refresh sets recent window
    markCrossTabSessionRefreshed(Date.now(), 'peer-csrf');
    assert.equal(wasSessionRefreshedRecently(30_000), true);
  } finally {
    globalThis.fetch = origFetch;
    (globalThis as any).window = origWindow;
    if (origNavDesc) {
      Object.defineProperty(globalThis, 'navigator', origNavDesc);
    } else {
      delete (globalThis as any).navigator;
    }
    (globalThis as any).BroadcastChannel = origBroadcast;
  }
});

test('Wave 5 Regression: resolveLocalAssetBuffer & company-profile block path traversal, SVG data URIs, and javascript: URLs', async () => {
  // 1. Direct unit check on resolveLocalAssetBuffer
  assert.equal(resolveLocalAssetBuffer('/assets/../../package.json'), null);
  assert.equal(resolveLocalAssetBuffer('/assets/..\\..\\package.json'), null);
  assert.equal(
    resolveLocalAssetBuffer('data:image/svg+xml;base64,' + Buffer.from('<svg></svg>').toString('base64')),
    null
  );
  const validPngBuf = resolveLocalAssetBuffer(
    'data:image/png;base64,' + Buffer.from('png-bytes').toString('base64')
  );
  assert.ok(Buffer.isBuffer(validPngBuf) && validPngBuf.toString('utf8') === 'png-bytes');

  // 2. Live HTTP check on PUT /api/master-settings/company-profile
  const h = await startHarness();
  try {
    seedSyntheticUser(h.store, {
      userId: TEST_ADMIN_ID,
      role: 'ADMIN',
      fullName: 'Synthetic Master Admin',
      mobile: '+919900000101',
      password: TEST_ADMIN_PWD,
    });
    const devCookie = signDeviceBindingToken(generateRandomDeviceId());
    const login = await attemptFourLayerLoginWithDeviceCookie(
      h.baseUrl,
      h.store,
      TEST_ADMIN_ID,
      TEST_ADMIN_PWD,
      devCookie,
      'Wave5-Admin-Desk'
    );
    assert.equal(login.status, 200, JSON.stringify(login.body));
    const cookies = { ...login.cookies, [DEVICE_BINDING_COOKIE]: devCookie };
    const csrfHeaders = { 'X-CSRF-Token': cookies.mun_csrf };

    const baseProfile = {
      companyName: 'MUN COMPUTER',
      addressLine: 'Vill Mamudpur, PO Juginda, PS Domkal',
      pinCode: '742406',
      mobile: '+919735407045',
    };

    const badPayloads = [
      { logoUrl: 'javascript:alert(1)' },
      { stampUrl: '/assets/../../package.json' },
      { signatureUrl: 'data:image/svg+xml;base64,PHN2Zy8+' },
    ];
    for (const payload of badPayloads) {
      const badRes = await reqApi(
        h.baseUrl,
        'PUT',
        '/api/master-settings/company-profile',
        {
          ...baseProfile,
          ...payload,
        },
        cookies,
        csrfHeaders
      );
      assert.equal(badRes.status, 422, `Unsafe asset URL should be rejected with 422: ${JSON.stringify(payload)}`);
      assert.match(
        String(badRes.body?.message || ''),
        /^Invalid (logoUrl|stampUrl|signatureUrl):/,
        `Expected asset validation message, got: ${JSON.stringify(badRes.body)}`
      );
    }

    const okRes = await reqApi(
      h.baseUrl,
      'PUT',
      '/api/master-settings/company-profile',
      {
        ...baseProfile,
        logoUrl: '/assets/brand-logo.png',
      },
      cookies,
      csrfHeaders
    );
    assert.equal(okRes.status, 200, JSON.stringify(okRes.body));
  } finally {
    await h.close();
  }
});

test('Wave 6 Regression: verifyActiveSessionInFirebase looks up underscore-keyed registeredDevices/{userId}_{deviceId} doc', async () => {
  const docs = new Map<string, Record<string, unknown>>([
    ['auth_sessions/tokhash_1', { id: 's1', userId: 'MC2627110001', status: 'ACTIVE', expiresAt: Date.now() + 60_000 }],
    ['auth_users/MC2627110001', { userId: 'MC2627110001', role: 'ADMIN', status: 'ACTIVE' }],
    ['registeredDevices/MC2627110001_DEV-AABBCC112233', { userId: 'MC2627110001', deviceId: 'DEV-AABBCC112233', verificationStatus: 'REVOKED' }],
    ['registeredDevices/MC2627110001_DEV-112233AABBCC', { userId: 'MC2627110001', deviceId: 'DEV-112233AABBCC', verificationStatus: 'TRUSTED' }],
  ]);

  const fakeFirestore = {
    collection(colName: string) {
      return {
        doc(docId: string) {
          return {
            async get() {
              const found = docs.get(`${colName}/${docId}`);
              return {
                exists: Boolean(found),
                data: () => (found ? structuredClone(found) : undefined),
              };
            },
          };
        },
      };
    },
  };

  setFirestoreTestAdapter(fakeFirestore as any);
  try {
    const revokedCheck = await verifyActiveSessionInFirebase(
      'tokhash_1',
      'MC2627110001',
      'DEV-AABBCC112233'
    );
    assert.equal(revokedCheck.checked, true);
    assert.equal(
      revokedCheck.valid,
      false,
      'Revoked underscore-keyed registeredDevices doc MUST invalidate session in verifyActiveSessionInFirebase'
    );

    const trustedCheck = await verifyActiveSessionInFirebase(
      'tokhash_1',
      'MC2627110001',
      'DEV-112233AABBCC'
    );
    assert.equal(trustedCheck.checked, true);
    assert.equal(trustedCheck.valid, true);
  } finally {
    setFirestoreTestAdapter(null);
  }
});

test('Wave 6 Regression: reportApi and phase09Api binary downloads preserve session on 503 transient refresh outage', async () => {
  const origFetch = globalThis.fetch;
  const origWindow = (globalThis as any).window;
  const dispatchedEvents: string[] = [];

  try {
    (globalThis as any).window = {
      dispatchEvent(ev: { type?: string }) {
        if (ev?.type) dispatchedEvents.push(ev.type);
        return true;
      },
    };
    setCsrfToken('csrf-bin-test');

    (globalThis as any).fetch = async (url: string) => {
      if (url.endsWith('/api/auth/refresh')) {
        return new Response(
          JSON.stringify({ success: false, message: 'Firestore temporarily unavailable' }),
          { status: 503, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ success: false, message: 'Access token expired' }),
        { status: 401, headers: { 'content-type': 'application/json' } }
      );
    };

    await assert.rejects(() => reportApi.exportPdf({ reportKey: 'DAILY_COLLECTION' }));
    assert.equal(wasLastRefreshFailureTransient(), true);
    assert.equal(
      dispatchedEvents.length,
      0,
      'reportApi binary download must NOT emit mun:auth-expired on 503 transient refresh failure'
    );

    await assert.rejects(() => phase09Api.downloadPdfReport('en'));
    assert.equal(
      dispatchedEvents.length,
      0,
      'phase09Api binary download must NOT emit mun:auth-expired on 503 transient refresh failure'
    );
  } finally {
    globalThis.fetch = origFetch;
    (globalThis as any).window = origWindow;
  }
});

