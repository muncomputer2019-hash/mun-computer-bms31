import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { AddressInfo } from 'node:net';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store } from '../server/phase03Store';
import { ErpStore } from '../server/erpStore';
import { FinanceStore } from '../server/finance/financeStore';
import { ReportStore } from '../server/reports/reportStore';
import { Phase08Store } from '../server/phase08/phase08Store';
import {
  decryptSensitiveField,
  decryptTotpSecret,
  encryptSensitiveField,
  encryptTotpSecret,
  findMatchingRecoveryCodeIndex,
  hashRecoveryCode,
  signStoragePath,
  verifyStoragePathSignature,
} from '../server/crypto';
import {
  DEVICE_BINDING_COOKIE,
  encryptBackupSnapshot,
  generateRandomDeviceId,
  resolveBoundDeviceMetadata,
  signDeviceBindingToken,
  verifyAndDecryptBackupBundle,
  verifyDeviceBindingToken,
} from '../server/phase08/phase08Crypto';
import { resolveRateLimitPolicies } from '../server/rateLimiter';
import { createTestUser, performFourLayerLogin } from './testAuthHelper';

function setupHarness() {
  const store = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(store, phase03Store);
  const financeStore = new FinanceStore(store, phase03Store, erpStore);
  const reportStore = new ReportStore();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mun-wave1-'));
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
  return { tmpRoot, store, phase08Store, app, server };
}

function extractSetCookies(res: Response): Record<string, string> {
  const rawList =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : (res.headers.get('set-cookie') || '').split(/,(?=\s*[A-Za-z0-9_-]+=)/);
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
  return { status: res.status, json, setCookies: extractSetCookies(res), headers: res.headers };
}

test('SL-01: firebase.json, .firebaserc, byte-identical hardened rules, and emulator test coverage', () => {
  const root = process.cwd();
  const fbJson = JSON.parse(fs.readFileSync(path.join(root, 'firebase.json'), 'utf8'));
  assert.equal(fbJson.firestore.rules, 'firestore.rules');
  assert.equal(fbJson.storage.rules, 'storage.rules');
  assert.equal(fbJson.emulators.firestore.port, 8080);

  const fbRc = JSON.parse(fs.readFileSync(path.join(root, '.firebaserc'), 'utf8'));
  assert.equal(fbRc.projects.default, 'appmuncomputerorg');

  const activeRules = fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8');
  const draftRules = fs.readFileSync(path.join(root, 'DRAFT_firestore.rules'), 'utf8');
  assert.equal(activeRules, draftRules, 'firestore.rules and DRAFT_firestore.rules must stay byte-identical');
  assert.match(activeRules, /isOptStr\(data,\s*'userLanguage',\s*16\)/);
  assert.match(activeRules, /isOptStr\(data,\s*'appearanceTheme',\s*32\)/);
  assert.match(activeRules, /!\('isMasterAdmin' in incoming\(\)\)/);

  const storageRules = fs.readFileSync(path.join(root, 'storage.rules'), 'utf8');
  const draftStorage = fs.readFileSync(path.join(root, 'DRAFT_storage.rules'), 'utf8');
  assert.equal(storageRules, draftStorage, 'storage.rules and DRAFT_storage.rules must stay byte-identical');

  const emuTest = fs.readFileSync(path.join(root, 'tests/firestore.rules.emulator.test.ts'), 'utf8');
  for (const col of [
    'auth_rate_limits',
    'auth_captcha_nonces',
    'firestore_operation_journals',
    'firestore_operation_journal_chunks',
    'DD-13:',
    'DD-14:',
    'DD-15:',
  ]) {
    assert.ok(emuTest.includes(col), `Emulator test must cover ${col}`);
  }
});

test('SL-02 & SL-03: Node 22 serverless target, npm lockfile migration, strict CI audit gate, and dependency hygiene', () => {
  const root = process.cwd();
  const buildApi = fs.readFileSync(path.join(root, 'scripts/build-api.mjs'), 'utf8');
  assert.match(buildApi, /target:\s*'node22'/);
  assert.ok(buildApi.includes('dist/server.cjs'), 'build-api.mjs must emit compiled production server bundle');

  const ciYml = fs.readFileSync(path.join(root, '.github/workflows/ci-cd-qa.yml'), 'utf8');
  assert.ok(!ciYml.includes('npm audit --audit-level=high || true'), 'CI audit step must not swallow failures');
  assert.ok(ciYml.includes('npm audit --audit-level=high'));
  assert.ok(ciYml.includes('npm ci'));
  assert.ok(!ciYml.includes('setup-bun') && !ciYml.includes('bun install') && !ciYml.includes('bun audit'), 'Obsolete Bun CI branches must be removed');
  assert.match(ciYml, /firebase-tools@\d+\.\d+\.\d+/, 'Firebase CLI must be pinned in CI');

  assert.ok(fs.existsSync(path.join(root, 'package-lock.json')), 'package-lock.json must exist');
  assert.ok(!fs.existsSync(path.join(root, 'bun.lock')), 'bun.lock must be removed');

  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.ok(pkg.dependencies.jose, 'jose must be declared directly in dependencies');
  assert.equal(pkg.overrides?.['@grpc/grpc-js'], '1.14.7', '@grpc/grpc-js override must enforce patched >=1.14.7');
  for (const devTool of ['vite', 'eslint', '@types/bcryptjs', '@types/pdfkit', '@types/qrcode', '@vitejs/plugin-react', '@tailwindcss/vite', '@firebase/eslint-plugin-security-rules']) {
    assert.equal(pkg.dependencies[devTool], undefined, `${devTool} should not be in runtime dependencies`);
    assert.ok(pkg.devDependencies[devTool], `${devTool} must be in devDependencies`);
  }

  const serverTs = fs.readFileSync(path.join(root, 'server.ts'), 'utf8');
  assert.ok(!/^import\s+.*from\s+['"]vite['"]/m.test(serverTs), 'server.ts must not statically import vite at top level');
});

test('SL-04: Only Master Admin can revoke or flag suspicious devices (Staff self-revoke and Manager revoke return 403)', async () => {
  const h = setupHarness();
  await new Promise<void>((resolve) => h.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(h.server.address() as AddressInfo).port}`;

  try {
    const admin = await performFourLayerLogin(baseUrl, h.store, 'MC2627110001', '8101352105', {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0',
      deviceName: 'Admin Primary PC',
    });
    const manager = await performFourLayerLogin(baseUrl, h.store, 'MC2627110002', 'Manager@2026!', {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0',
      deviceName: 'Manager Counter PC',
    });
    const staff = await createTestUser(baseUrl, admin.cookies, { role: 'STAFF' });
    const staffLogin = await performFourLayerLogin(baseUrl, h.store, staff.userId, staff.password, {
      userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/130.0',
      deviceName: 'Staff Phone 1',
    });
    const staffDevId = staffLogin.verifyData.device.deviceId;

    // Staff attempting self-revoke must be blocked with 403
    const staffSelfRevoke = await reqApi(
      baseUrl,
      'POST',
      `/api/v1/security/devices/${staffDevId}/revoke`,
      { reason: 'Self revoke attempt' },
      staffLogin.cookies
    );
    assert.equal(staffSelfRevoke.status, 403);

    // Manager attempting revoke or suspicious must be blocked with 403
    const mgrRevoke = await reqApi(
      baseUrl,
      'POST',
      `/api/v1/security/devices/${staffDevId}/revoke`,
      { reason: 'Manager revoke attempt' },
      manager.cookies
    );
    assert.equal(mgrRevoke.status, 403);

    const mgrSuspicious = await reqApi(
      baseUrl,
      'POST',
      `/api/v1/security/devices/${staffDevId}/suspicious`,
      { reason: 'Manager suspicious attempt' },
      manager.cookies
    );
    assert.equal(mgrSuspicious.status, 403);

    // Staff session must still be active after blocked attempts
    const stillActive = await reqApi(baseUrl, 'GET', '/api/auth/me', undefined, staffLogin.cookies);
    assert.equal(stillActive.status, 200);

    // Master Admin succeeds with 200 and terminates staff session
    const adminRevoke = await reqApi(
      baseUrl,
      'POST',
      `/api/v1/security/devices/${staffDevId}/revoke`,
      { reason: 'Approved Master Admin revocation' },
      admin.cookies
    );
    assert.equal(adminRevoke.status, 200);

    const afterRevoke = await reqApi(baseUrl, 'GET', '/api/auth/me', undefined, staffLogin.cookies);
    assert.equal(afterRevoke.status, 401);
  } finally {
    await new Promise<void>((resolve) => h.server.close(() => resolve()));
    fs.rmSync(h.tmpRoot, { recursive: true, force: true });
  }
});

test('SL-04: Signed mun_device_id cookie prevents identical-UA collisions, survives browser updates, and rejects tampering', async () => {
  const h = setupHarness();
  await new Promise<void>((resolve) => h.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(h.server.address() as AddressInfo).port}`;

  try {
    const identicalUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36';
    const probeA = await reqApi(baseUrl, 'GET', '/api/auth/session-status', undefined, {}, { 'User-Agent': identicalUa });
    const probeB = await reqApi(baseUrl, 'GET', '/api/auth/session-status', undefined, {}, { 'User-Agent': identicalUa });

    assert.equal(probeA.status, 200);
    assert.equal(probeB.status, 200);

    const cookieA = probeA.setCookies[DEVICE_BINDING_COOKIE];
    const cookieB = probeB.setCookies[DEVICE_BINDING_COOKIE];
    assert.ok(cookieA && cookieA.startsWith('dev1.DEV-'));
    assert.ok(cookieB && cookieB.startsWith('dev1.DEV-'));

    const idA = verifyDeviceBindingToken(cookieA);
    const idB = verifyDeviceBindingToken(cookieB);
    assert.ok(idA && idB);
    assert.notEqual(idA, idB, 'Two distinct browser profiles with identical User-Agent must receive unique device IDs');

    // Browser auto-update changes UA version, signed cookie keeps exact same deviceId
    const upgradedMeta = resolveBoundDeviceMetadata(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/135.0.0.0 Safari/537.36',
      undefined,
      cookieA
    );
    assert.equal(upgradedMeta.fromSignedCookie, true);
    assert.equal(upgradedMeta.deviceId, idA);

    // Tampered cookie signature is rejected
    const tampered = cookieA.slice(0, -1) + (cookieA.endsWith('0') ? '1' : '0');
    assert.equal(verifyDeviceBindingToken(tampered), null);
  } finally {
    await new Promise<void>((resolve) => h.server.close(() => resolve()));
    fs.rmSync(h.tmpRoot, { recursive: true, force: true });
  }
});

test('SL-04: Dedicated auth_refresh rate limit, concurrent approval cap at 3, and frontend transient-error safety', async () => {
  const policies = resolveRateLimitPolicies(40);
  assert.ok(policies.auth_refresh, 'auth_refresh policy must exist');
  assert.ok(policies.auth_refresh.maxRequests > policies.auth_login.maxRequests);

  // Verify frontend multi-tab resilience fixes are wired cleanly
  const appTsx = fs.readFileSync(path.join(process.cwd(), 'frontend/App.tsx'), 'utf8');
  assert.ok(appTsx.includes('err instanceof SecurityApiError && err.status === 401'));
  assert.ok(appTsx.includes("evt.data?.type === 'REFRESHED'"));
  assert.ok(appTsx.includes('wasSessionRefreshedRecently'));

  const reportApi = fs.readFileSync(path.join(process.cwd(), 'frontend/services/reportApi.ts'), 'utf8');
  assert.ok(reportApi.includes('attemptServerSessionRefresh'));
  const phase09Api = fs.readFileSync(path.join(process.cwd(), 'frontend/services/phase09Api.ts'), 'utf8');
  assert.ok(phase09Api.includes('attemptServerSessionRefresh'));

  // Concurrent Master Admin approvals of devices 3 and 4 under lock must never exceed global cap of 3
  const h = setupHarness();
  await new Promise<void>((resolve) => h.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(h.server.address() as AddressInfo).port}`;
  try {
    const admin = await performFourLayerLogin(baseUrl, h.store, 'MC2627110001', '8101352105', {
      deviceName: 'Cap-Dev-1',
    });
    await performFourLayerLogin(baseUrl, h.store, 'MC2627110002', 'Manager@2026!', {
      deviceName: 'Cap-Dev-2',
    });

    // Seed two pending devices (slots currently 2/3 used -> only ONE of the two may be approved!)
    const pending3 = generateRandomDeviceId();
    const pending4 = generateRandomDeviceId();
    const nowIso = new Date().toISOString();
    h.phase08Store.registeredDevices.set(`MC2627110001:${pending3}`, {
      userId: 'MC2627110001',
      userRole: 'ADMIN',
      deviceId: pending3,
      deviceName: 'Pending-Dev-3',
      browserInfo: 'Chrome',
      osInfo: 'Windows',
      ipAddress: '127.0.0.1',
      verificationStatus: 'PENDING_VERIFICATION',
      firstSeenAt: nowIso,
      lastActiveAt: nowIso,
      loginCount: 1,
    });
    h.phase08Store.registeredDevices.set(`MC2627110002:${pending4}`, {
      userId: 'MC2627110002',
      userRole: 'MANAGER',
      deviceId: pending4,
      deviceName: 'Pending-Dev-4',
      browserInfo: 'Chrome',
      osInfo: 'Windows',
      ipAddress: '127.0.0.1',
      verificationStatus: 'PENDING_VERIFICATION',
      firstSeenAt: nowIso,
      lastActiveAt: nowIso,
      loginCount: 1,
    });

    const [r3, r4] = await Promise.all([
      reqApi(baseUrl, 'POST', `/api/v1/security/devices/${pending3}/approve`, {}, admin.cookies),
      reqApi(baseUrl, 'POST', `/api/v1/security/devices/${pending4}/approve`, {}, admin.cookies),
    ]);
    const statuses = [r3.status, r4.status].sort();
    assert.deepEqual(statuses, [200, 409], 'Exactly one concurrent approval succeeds and the 4th hits 409 quota limit');
    assert.equal(h.phase08Store.getGlobalApprovedDevicesSummary().approvedDeviceCount, 3);
  } finally {
    await new Promise<void>((resolve) => h.server.close(() => resolve()));
    fs.rmSync(h.tmpRoot, { recursive: true, force: true });
  }
});

test('SL-05: Decoupled encryption keys & dual-key rotation preserve legacy Aadhaar, TOTP, recovery codes, signed paths, device cookies, and backup envelopes', () => {
  const saved: Record<string, string | undefined> = {
    SESSION_SECRET: process.env.SESSION_SECRET,
    SESSION_SECRET_PREVIOUS: process.env.SESSION_SECRET_PREVIOUS,
    DATA_ENCRYPTION_KEY: process.env.DATA_ENCRYPTION_KEY,
    DATA_ENCRYPTION_KEY_PREVIOUS: process.env.DATA_ENCRYPTION_KEY_PREVIOUS,
    TOTP_ENCRYPTION_KEY: process.env.TOTP_ENCRYPTION_KEY,
    TOTP_ENCRYPTION_KEY_PREVIOUS: process.env.TOTP_ENCRYPTION_KEY_PREVIOUS,
    RECOVERY_CODE_HMAC_KEY: process.env.RECOVERY_CODE_HMAC_KEY,
    RECOVERY_CODE_HMAC_KEY_PREVIOUS: process.env.RECOVERY_CODE_HMAC_KEY_PREVIOUS,
    BACKUP_MASTER_KEY: process.env.BACKUP_MASTER_KEY,
    BACKUP_MASTER_KEY_PREVIOUS: process.env.BACKUP_MASTER_KEY_PREVIOUS,
    BACKUP_MASTER_KEYS_JSON: process.env.BACKUP_MASTER_KEYS_JSON,
  };

  try {
    // Step 1: Encrypt/sign under legacy single SESSION_SECRET
    process.env.SESSION_SECRET = 'legacy-session-secret-v1-test-only';
    delete process.env.SESSION_SECRET_PREVIOUS;
    delete process.env.DATA_ENCRYPTION_KEY;
    delete process.env.DATA_ENCRYPTION_KEY_PREVIOUS;
    process.env.TOTP_ENCRYPTION_KEY = 'legacy-totp-secret-v1-test-only';
    delete process.env.TOTP_ENCRYPTION_KEY_PREVIOUS;
    delete process.env.RECOVERY_CODE_HMAC_KEY;
    delete process.env.RECOVERY_CODE_HMAC_KEY_PREVIOUS;
    process.env.BACKUP_MASTER_KEY = 'legacy-backup-master-v1-test-only';
    delete process.env.BACKUP_MASTER_KEY_PREVIOUS;
    delete process.env.BACKUP_MASTER_KEYS_JSON;

    const oldAadhaarEnc = encryptSensitiveField('123456789012');
    const oldTotpEnc = encryptTotpSecret('JBSWY3DPEHPK3PXP');
    const oldRecoveryHash = hashRecoveryCode('ABCD-EF23');
    const oldStorageSig = signStoragePath('uploads/doc-1.pdf');
    const oldDevCookie = signDeviceBindingToken('DEV-AABBCCDDEEFF');
    const oldBackup = encryptBackupSnapshot(JSON.stringify({ ok: true, era: 'v1' }), 'v1');

    // Step 2: Rotate ALL primary keys and provide retiring *_PREVIOUS values
    process.env.SESSION_SECRET = 'rotated-session-secret-v2-test-only';
    process.env.SESSION_SECRET_PREVIOUS = 'legacy-session-secret-v1-test-only';
    process.env.DATA_ENCRYPTION_KEY = 'dedicated-data-aes-key-v2-test-only';
    process.env.TOTP_ENCRYPTION_KEY = 'rotated-totp-secret-v2-test-only';
    process.env.TOTP_ENCRYPTION_KEY_PREVIOUS = 'legacy-totp-secret-v1-test-only';
    process.env.RECOVERY_CODE_HMAC_KEY = 'dedicated-recovery-hmac-v2-test-only';
    process.env.BACKUP_MASTER_KEY = 'rotated-backup-master-v2-test-only';
    process.env.BACKUP_MASTER_KEY_PREVIOUS = 'legacy-backup-master-v1-test-only';

    // All legacy ciphertexts & signatures MUST still decrypt/verify cleanly
    assert.equal(decryptSensitiveField(oldAadhaarEnc), '123456789012');
    assert.equal(decryptTotpSecret(oldTotpEnc), 'JBSWY3DPEHPK3PXP');
    assert.equal(findMatchingRecoveryCodeIndex('ABCD-EF23', [oldRecoveryHash]), 0);
    assert.equal(findMatchingRecoveryCodeIndex('WRONG-CODE', [oldRecoveryHash]), -1);
    assert.equal(verifyStoragePathSignature('uploads/doc-1.pdf', oldStorageSig), true);
    assert.equal(verifyStoragePathSignature('uploads/doc-2.pdf', oldStorageSig), false);
    assert.equal(verifyDeviceBindingToken(oldDevCookie), 'DEV-AABBCCDDEEFF');

    const ring = [
      { keyVersion: 'v1', algorithm: 'AES-256-GCM' as const, status: 'RETIRED' as const, createdAt: '2026-01-01T00:00:00Z' },
      { keyVersion: 'v2', algorithm: 'AES-256-GCM' as const, status: 'ACTIVE' as const, createdAt: '2026-12-05T00:00:00Z' },
    ];
    const decOldBackup = verifyAndDecryptBackupBundle(oldBackup.serializedBundle, ring);
    assert.equal(decOldBackup.decryptionOk, true);
    assert.deepEqual(JSON.parse(decOldBackup.plaintextJson), { ok: true, era: 'v1' });

    // Newly encrypted data uses dedicated DATA_ENCRYPTION_KEY (independent of SESSION_SECRET!)
    const newAadhaarEnc = encryptSensitiveField('987654321098');
    process.env.SESSION_SECRET = 'rotated-session-secret-v3-no-prev';
    delete process.env.SESSION_SECRET_PREVIOUS;
    assert.equal(decryptSensitiveField(newAadhaarEnc), '987654321098');

    // Step 3: True per-keyVersion cryptographic separation via BACKUP_MASTER_KEYS_JSON
    process.env.BACKUP_MASTER_KEYS_JSON = JSON.stringify({
      v1: 'isolated-ring-key-one',
      v2: 'isolated-ring-key-two',
    });
    const bV1 = encryptBackupSnapshot(JSON.stringify({ ring: 1 }), 'v1');
    const bV2 = encryptBackupSnapshot(JSON.stringify({ ring: 2 }), 'v2');
    assert.deepEqual(JSON.parse(verifyAndDecryptBackupBundle(bV1.serializedBundle, ring).plaintextJson), { ring: 1 });
    assert.deepEqual(JSON.parse(verifyAndDecryptBackupBundle(bV2.serializedBundle, ring).plaintextJson), { ring: 2 });
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
