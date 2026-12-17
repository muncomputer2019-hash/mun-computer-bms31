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
import { exportRuntimeStoresSnapshot, sanitizeRuntimeStateForBrowser } from '../server/persistence';
import { decryptTotpSecret } from '../server/crypto';
import { createTestUser, performFourLayerLogin, seedLegacyTestUser } from './testAuthHelper';

interface HttpResult {
  status: number;
  text: string;
  json: any;
  cookies: Record<string, string>;
}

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
): Promise<HttpResult> {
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

  const setCookies =
    typeof (res.headers as any).getSetCookie === 'function'
      ? (res.headers as any).getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie')!]
        : [];

  return {
    status: res.status,
    text,
    json,
    cookies: extractSetCookies(setCookies),
  };
}

function setupIsolatedHarness(options?: {
  verifyFirebaseToken?: (
    idToken: string
  ) => Promise<{ uid: string; email?: string; emailVerified: boolean; authTime?: number } | null>;
  fetchFirestoreUserDoc?: (uid: string, idToken: string) => Promise<any>;
}) {
  const store = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(store, phase03Store);
  const financeStore = new FinanceStore(store, phase03Store, erpStore);
  const reportStore = new ReportStore();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mun-phase81-test-'));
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
    verifyFirebaseToken: options?.verifyFirebaseToken,
    fetchFirestoreUserDoc: options?.fetchFirestoreUserDoc,
  });
  const server = http.createServer(app);
  return {
    store,
    phase03Store,
    erpStore,
    financeStore,
    reportStore,
    phase08Store,
    tmpRoot,
    server,
  };
}

async function startServer(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

async function stopHarness(server: http.Server, tmpRoot: string): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

test('Task 2: Privileged permission mutations enforce Admin-only authorization, anti-self-edit, Master Admin protection, and canonical keys', async () => {
  const h = setupIsolatedHarness({
    verifyFirebaseToken: async (idToken) => {
      if (idToken === 'valid-staff-id-token') {
        return { uid: 'fb_staff_mock_uid', email: 'staff.bridge@muncomputer.local', emailVerified: true };
      }
      return null;
    },
    fetchFirestoreUserDoc: async (uid) => {
      if (uid === 'fb_staff_mock_uid') {
        return {
          uid,
          userId: 'MC2627119001',
          fullName: 'Mock Bridge Staff',
          role: 'STAFF',
          status: 'ACTIVE',
          branch: 'Main Branch',
          emailVerified: true,
        };
      }
      return null;
    },
  });
  const baseUrl = await startServer(h.server);

  try {
    const admin = await performFourLayerLogin(baseUrl, h.store, 'MC2627110001', '8101352105');
    const manager = await performFourLayerLogin(baseUrl, h.store, 'MC2627110002', 'Manager@2026!');
    const staff = await createTestUser(baseUrl, admin.cookies, { role: 'STAFF' });
    const staffLogin = await performFourLayerLogin(baseUrl, h.store, staff.userId, staff.password);
    const customer = seedLegacyTestUser(h.store, { role: 'CUSTOMER' });
    const customerLogin = await performFourLayerLogin(baseUrl, h.store, customer.userId, customer.password);

    // 1. Firebase session bridge is permanently disabled (410 Gone)
    const bridgeRes = await reqApi(baseUrl, 'POST', '/api/auth/firebase-session', {
      firebaseIdToken: 'valid-staff-id-token',
      role: 'ADMIN',
      isMasterAdmin: true,
      permissions: { 'settings.EDIT': true },
    });
    assert.equal(bridgeRes.status, 410);
    assert.match(String(bridgeRes.json?.message || ''), /disabled/i);

    // 2. Non-Admin roles blocked from permission mutations
    for (const actorCookies of [manager.cookies, staffLogin.cookies, customerLogin.cookies]) {
      const r1 = await reqApi(
        baseUrl,
        'PUT',
        `/api/users/${staff.userId}/permissions`,
        { permissions: { 'reports.VIEW': true } },
        actorCookies
      );
      assert.equal(r1.status, 403);

      const r2 = await reqApi(
        baseUrl,
        'POST',
        '/api/v1/security/permission-groups/GRP-FRONT-DESK/apply',
        { userId: staff.userId },
        actorCookies
      );
      assert.equal(r2.status, 403);

      const r3 = await reqApi(
        baseUrl,
        'POST',
        '/api/v1/security/temporary-permissions',
        { userId: staff.userId, permissionKey: 'reports.VIEW', durationHours: 1 },
        actorCookies
      );
      assert.equal(r3.status, 403);
    }

    // 3. Admin cannot self-modify or target ADMIN/Master Admin
    const selfPerm = await reqApi(
      baseUrl,
      'PUT',
      '/api/users/MC2627110001/permissions',
      { permissions: { 'reports.VIEW': false } },
      admin.cookies
    );
    assert.equal(selfPerm.status, 403);

    const selfGroup = await reqApi(
      baseUrl,
      'POST',
      '/api/v1/security/permission-groups/GRP-FRONT-DESK/apply',
      { userId: 'MC2627110001' },
      admin.cookies
    );
    assert.equal(selfGroup.status, 403);

    const selfTemp = await reqApi(
      baseUrl,
      'POST',
      '/api/v1/security/temporary-permissions',
      { userId: 'MC2627110001', permissionKey: 'reports.EXPORT', durationHours: 1 },
      admin.cookies
    );
    assert.equal(selfTemp.status, 403);

    // 4. Invalid / non-canonical permission keys rejected cleanly
    const badTemp = await reqApi(
      baseUrl,
      'POST',
      '/api/v1/security/temporary-permissions',
      { userId: staff.userId, permissionKey: 'isMasterAdmin', durationHours: 1 },
      admin.cookies
    );
    assert.equal(badTemp.status, 422);

    const badReq = await reqApi(
      baseUrl,
      'POST',
      '/api/v1/security/permission-requests',
      { targetUserId: staff.userId, proposedPermissions: { '__proto__.admin': true }, reason: 'Exploit attempt' },
      manager.cookies
    );
    assert.equal(badReq.status, 422);

    const selfReq = await reqApi(
      baseUrl,
      'POST',
      '/api/v1/security/permission-requests',
      { targetUserId: 'MC2627110002', proposedPermissions: { 'settings.EDIT': true }, reason: 'Self-grant' },
      manager.cookies
    );
    assert.equal(selfReq.status, 403);

    const adminTargetReq = await reqApi(
      baseUrl,
      'POST',
      '/api/v1/security/permission-requests',
      { targetUserId: 'MC2627110001', proposedPermissions: { 'reports.VIEW': true }, reason: 'Target Admin' },
      manager.cookies
    );
    assert.equal(adminTargetReq.status, 403);

    // 5. Authorized Admin approval flow works cleanly for valid staff permission request
    const goodReq = await reqApi(
      baseUrl,
      'POST',
      '/api/v1/security/permission-requests',
      { targetUserId: staff.userId, proposedPermissions: { 'reports.VIEW': true }, reason: 'Monthly MIS review' },
      manager.cookies
    );
    assert.equal(goodReq.status, 201);

    const mgrApproveBlocked = await reqApi(
      baseUrl,
      'POST',
      `/api/v1/security/permission-requests/${goodReq.json.data.requestCode}/review`,
      { approve: true },
      manager.cookies
    );
    assert.equal(mgrApproveBlocked.status, 403);

    const adminApprove = await reqApi(
      baseUrl,
      'POST',
      `/api/v1/security/permission-requests/${goodReq.json.data.requestCode}/review`,
      { approve: true, notes: 'Approved by Admin' },
      admin.cookies
    );
    assert.equal(adminApprove.status, 200);
    assert.equal(h.store.getEffectivePermissions(h.store.findUserByUserId(staff.userId)!)['reports.VIEW'], true);
  } finally {
    await stopHarness(h.server, h.tmpRoot);
  }
});

test('Task 3: TOTP recovery hashes and replay state are stripped from responses/snapshots and enforce monotonic replay protection', async () => {
  const h = setupIsolatedHarness();
  const baseUrl = await startServer(h.server);

  try {
    const admin = await performFourLayerLogin(baseUrl, h.store, 'MC2627110001', '8101352105');

    // 1. User profile endpoints & runtime snapshot serialization omit TOTP secrets/recovery hashes/lastTotpStepUsed
    const meRes = await reqApi(baseUrl, 'GET', '/api/auth/me', undefined, admin.cookies);
    assert.equal(meRes.status, 200);
    assert.equal('recoveryCodeHashes' in meRes.json.data.user, false);
    assert.equal('totpSecretEncrypted' in meRes.json.data.user, false);
    assert.equal('lastTotpStepUsed' in meRes.json.data.user, false);

    const snap = exportRuntimeStoresSnapshot(h.erpStore, h.phase03Store, { phase08Store: h.phase08Store }) as any;
    snap.leakedTestUser = {
      totpSecretEncrypted: 'enc',
      recoveryCodeHashes: ['hash1', 'hash2'],
      lastTotpStepUsed: 999999,
    };
    const sanitizedText = JSON.stringify(sanitizeRuntimeStateForBrowser(snap));
    assert.equal(sanitizedText.includes('recoveryCodeHashes'), false);
    assert.equal(sanitizedText.includes('totpSecretEncrypted'), false);
    assert.equal(sanitizedText.includes('lastTotpStepUsed'), false);

    // 2. Monotonic TOTP replay protection on /api/auth/totp/verify-code (prevents replaying current OR previous window step)
    const adminRec = h.store.findUserByUserId('MC2627110001')!;
    const secret = decryptTotpSecret(adminRec.totpSecretEncrypted!);
    const nowMs = Date.now();
    const loginStepToken = new OTPAuth.TOTP({
      issuer: 'MUN COMPUTER',
      label: adminRec.userId,
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(secret),
    }).generate({ timestamp: nowMs });

    const nextStepToken = new OTPAuth.TOTP({
      issuer: 'MUN COMPUTER',
      label: adminRec.userId,
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(secret),
    }).generate({ timestamp: nowMs + 30_000 });

    // Login already recorded current 30s step -> nextStepToken (within window: 1) advances cleanly once
    const nextStepVerify = await reqApi(
      baseUrl,
      'POST',
      '/api/auth/totp/verify-code',
      { code: nextStepToken },
      admin.cookies
    );
    assert.equal(nextStepVerify.status, 200);

    // Replaying same next step OR older login step within window=1 must both be rejected
    const replaySame = await reqApi(
      baseUrl,
      'POST',
      '/api/auth/totp/verify-code',
      { code: nextStepToken },
      admin.cookies
    );
    assert.equal(replaySame.status, 401);

    const replayOlder = await reqApi(
      baseUrl,
      'POST',
      '/api/auth/totp/verify-code',
      { code: loginStepToken },
      admin.cookies
    );
    assert.equal(replayOlder.status, 401);

    // 3. Disabling TOTP clears secret, recovery hashes, and lastTotpStepUsed
    const disableRes = await reqApi(baseUrl, 'POST', '/api/auth/totp/disable', {}, admin.cookies);
    assert.equal(disableRes.status, 200);
    assert.equal(adminRec.totpEnabled, false);
    assert.equal(adminRec.totpSecretEncrypted, undefined);
    assert.equal(adminRec.recoveryCodeHashes, undefined);
    assert.equal(adminRec.lastTotpStepUsed, undefined);
  } finally {
    await stopHarness(h.server, h.tmpRoot);
  }
});

test('Task 4: Notification routes enforce role-based creation, customer ownership filtering, and strict recipient read-state updates', async () => {
  const h = setupIsolatedHarness();
  const baseUrl = await startServer(h.server);

  try {
    const admin = await performFourLayerLogin(baseUrl, h.store, 'MC2627110001', '8101352105');
    const staff = await createTestUser(baseUrl, admin.cookies, { role: 'STAFF' });
    const staffLogin = await performFourLayerLogin(baseUrl, h.store, staff.userId, staff.password);
    const auditor = seedLegacyTestUser(h.store, { role: 'AUDITOR' });
    const auditorLogin = await performFourLayerLogin(baseUrl, h.store, auditor.userId, auditor.password);

    const cust1Mobile = '+919831110001';
    const cust2Mobile = '+919831110002';
    const cust1User = seedLegacyTestUser(h.store, {
      role: 'CUSTOMER',
      mobile: cust1Mobile,
      email: 'cust1.notif@muncomputer.local',
    });
    const cust1Login = await performFourLayerLogin(baseUrl, h.store, cust1User.userId, cust1User.password);

    // Create two ERP customer records & notifications via operator
    const c1Res = await reqApi(
      baseUrl,
      'POST',
      '/api/erp/customers',
      { fullName: 'Notif Owner One', mobile: cust1Mobile, email: 'cust1.notif@muncomputer.local', village: 'Domkal' },
      admin.cookies
    );
    const c2Res = await reqApi(
      baseUrl,
      'POST',
      '/api/erp/customers',
      { fullName: 'Other Private Customer', mobile: cust2Mobile, email: 'cust2.notif@muncomputer.local', village: 'Juginda' },
      admin.cookies
    );
    const c1Id = c1Res.json.data.customerId;
    const c2Id = c2Res.json.data.customerId;

    const send1 = await reqApi(
      baseUrl,
      'POST',
      '/api/erp/notifications/send',
      { customerId: c1Id, channel: 'DASHBOARD', eventKey: 'DOC_READY', messagePreview: 'Owner One ready' },
      staffLogin.cookies
    );
    assert.equal(send1.status, 201);

    const send2 = await reqApi(
      baseUrl,
      'POST',
      '/api/erp/notifications/send',
      { customerId: c2Id, channel: 'DASHBOARD', eventKey: 'DOC_READY', messagePreview: 'Other secret message' },
      admin.cookies
    );
    assert.equal(send2.status, 201);

    // 1. Unauthorized roles (CUSTOMER, AUDITOR) cannot send ERP notifications
    const custSend = await reqApi(
      baseUrl,
      'POST',
      '/api/erp/notifications/send',
      { customerId: c2Id, channel: 'SMS', eventKey: 'SPOOF', messagePreview: 'Unauthorized send' },
      cust1Login.cookies
    );
    assert.equal(custSend.status, 403);

    const auditorSend = await reqApi(
      baseUrl,
      'POST',
      '/api/erp/notifications/send',
      { customerId: c2Id, channel: 'SMS', eventKey: 'AUDIT_SPOOF', messagePreview: 'Auditor should be read-only' },
      auditorLogin.cookies
    );
    assert.equal(auditorSend.status, 403);

    // 2. CUSTOMER GET /api/erp/notifications only returns own customer notifications
    const custList = await reqApi(baseUrl, 'GET', '/api/erp/notifications', undefined, cust1Login.cookies);
    assert.equal(custList.status, 200);
    assert.ok(custList.json.data.some((n: any) => n.customerId === c1Id));
    assert.equal(
      custList.json.data.some((n: any) => n.customerId === c2Id),
      false,
      'Customer must never see other customers notifications'
    );

    // 3. Security notification read-state strictly enforced to recipient owner only
    h.store.addPhase02Notification({
      recipientUserId: staff.userId,
      triggerType: 'STAFF_REQUEST_APPROVED',
      title: 'Staff Access Notice',
      message: 'Your queue update',
      severity: 'INFO',
    });
    const notifCode = h.store.phase02Notifications[0].notificationCode;

    // Even Admin cannot mark Staff recipient's personal notification as read
    const adminReadOther = await reqApi(
      baseUrl,
      'PATCH',
      `/api/notifications/security/${notifCode}/read`,
      {},
      admin.cookies
    );
    assert.equal(adminReadOther.status, 403);

    // Recipient Staff can mark own notification as read
    const staffReadOwn = await reqApi(
      baseUrl,
      'PATCH',
      `/api/notifications/security/${notifCode}/read`,
      {},
      staffLogin.cookies
    );
    assert.equal(staffReadOwn.status, 200);
    assert.equal(staffReadOwn.json.data.isRead, true);
  } finally {
    await stopHarness(h.server, h.tmpRoot);
  }
});

test('Task 6: Draft rules keep Storage disabled, protect sensitive fields, and leave live rules untouched', () => {
  const rootDir = process.cwd();
  const draftStorage = fs.readFileSync(path.join(rootDir, 'DRAFT_storage.rules'), 'utf8');
  const draftFirestore = fs.readFileSync(path.join(rootDir, 'DRAFT_firestore.rules'), 'utf8');
  const liveFirestore = fs.readFileSync(path.join(rootDir, 'firestore.rules'), 'utf8');

  // DRAFT_storage.rules keeps Storage completely disabled
  assert.match(draftStorage, /allow read, write: if false;/);
  assert.equal(/if\s+isVerifiedCloudUser|if\s+isActiveTeamMember/.test(draftStorage), false);

  // DRAFT_firestore.rules denies all by default, never grants broad signed-in / public access
  assert.match(draftFirestore, /match \/\{document=\*\*\} \{\s*allow read, write: if false;/);
  assert.equal(/allow\s+(read|write|get|list|create|update|delete)[^;]*:\s*if\s+true\b/.test(draftFirestore), false);
  assert.equal(/allow\s+(read|list|write|create|update|delete)[^;]*:\s*if\s+isSignedIn\(\)\s*;/.test(draftFirestore), false);

  // TOTP private recovery fields strictly denied on client docs
  assert.match(draftFirestore, /!\('recoveryCodeHashes' in data\)/);
  assert.match(draftFirestore, /!\('lastTotpStepUsed' in data\)/);
  assert.match(draftFirestore, /!\('totpSecretEncrypted' in data\)/);

  // Notification rules restrict read to team/recipient, create to operator, update to recipient read-state, delete to false
  assert.match(
    draftFirestore,
    /function isValidNotificationReadUpdate\(nextData, prevData\)[\s\S]*affectedKeys\(\)\.hasOnly\(\['isRead', 'readAt', 'updatedAt'\]\)/
  );
  assert.match(
    draftFirestore,
    /match \/notifications\/\{notificationId\}[\s\S]*allow create: if false;[\s\S]*allow update:[\s\S]*isValidNotificationReadUpdate\(incoming\(\), existing\(\)\);[\s\S]*allow delete: if false;/
  );

  // Live firestore.rules and storage.rules are synchronized with hardened DRAFT rules
  const liveStorage = fs.readFileSync(path.join(rootDir, 'storage.rules'), 'utf8');
  assert.equal(liveFirestore, draftFirestore);
  assert.equal(liveStorage, draftStorage);
});
