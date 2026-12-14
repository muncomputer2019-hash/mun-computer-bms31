import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import * as esbuild from 'esbuild';
import * as OTPAuth from 'otpauth';
import { initializeApp, getApps, deleteApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import {
  DEVICE_BINDING_COOKIE,
  generateRandomDeviceId,
  signDeviceBindingToken,
} from '../server/phase08/phase08Crypto.js';

const PROJECT_ID = 'demo-mun-erp';
const EMU_HOST = process.env.FIRESTORE_EMULATOR_HOST || '';

const ADMIN_ID = 'MC2627110001';
const ADMIN_PWD = 'TestAdmin!Synth#2026';
const MANAGER_ID = 'MC2627110002';
const MANAGER_PWD = 'TestMgr!Synth#2026';
const STAFF1_ID = 'MC2627110003';
const STAFF2_ID = 'MC2627110004';
const STAFF_PWD = 'TestStaff!Synth#2026';

const SHARED_CRYPTO_ENV: Record<string, string> = {
  NODE_ENV: 'development',
  FIREBASE_PROJECT_ID: PROJECT_ID,
  GOOGLE_CLOUD_PROJECT: PROJECT_ID,
  ALLOW_SANDBOX_OTP: 'true',
  SESSION_SECRET: 'emu-multi-inst-session-secret-2026-key',
  DATA_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  TOTP_ENCRYPTION_KEY: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
  RECOVERY_CODE_HMAC_KEY: 'emu-multi-inst-recovery-hmac-key-2026',
  BACKUP_MASTER_KEY: 'emu-multi-inst-backup-master-key-2026',
};

interface WorkerProc {
  proc: ChildProcess;
  baseUrl: string;
  pid: number;
  stop: () => Promise<void>;
}

const SENSITIVE_FIELD_KEYS = [
  'passwordHash',
  'totpSecret',
  'totpSecretEncrypted',
  'recoveryCodeHashes',
  'aadhaarEncrypted',
  'privateKey',
  'private_key',
];

function assertNoSensitiveFields(payload: unknown, label: string): void {
  const walk = (node: unknown, curPath: string) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((item, idx) => walk(item, `${curPath}[${idx}]`));
      return;
    }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      assert.equal(
        SENSITIVE_FIELD_KEYS.includes(k),
        false,
        `${label}: sensitive key "${k}" leaked at ${curPath}.${k}`
      );
      walk(v, `${curPath}.${k}`);
    }
  };
  walk(payload, label);
}

function solveSvgCaptcha(svg: string): string {
  const letters = [...String(svg || '').matchAll(/<text[^>]*>([A-Z0-9])<\/text>/g)].map((m) => m[1]);
  assert.equal(letters.length, 5, `Expected 5 SVG CAPTCHA characters, got ${letters.length}`);
  return letters.join('');
}

function extractSetCookies(res: Response): Record<string, string> {
  const rawList =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie')!]
        : [];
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
): Promise<{
  status: number;
  body: any;
  rawBuffer: Buffer;
  headers: Headers;
  cookies: Record<string, string>;
}> {
  const cookieHeader = Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
  const headers: Record<string, string> = {
    'User-Agent': 'Mozilla/5.0 (MunEmuVerifier) Chrome/131.0.0.0',
    ...extraHeaders,
  };
  if (cookieHeader) headers['Cookie'] = cookieHeader;
  if (
    cookies.mun_csrf &&
    !('X-CSRF-Token' in extraHeaders) &&
    !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())
  ) {
    headers['X-CSRF-Token'] = cookies.mun_csrf;
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const ab = await res.arrayBuffer();
  const rawBuffer = Buffer.from(ab);
  let parsed: any = rawBuffer.toString('utf8');
  try {
    parsed = JSON.parse(parsed);
  } catch {
    // binary or plain response
  }
  return {
    status: res.status,
    body: parsed,
    rawBuffer,
    headers: res.headers,
    cookies: { ...cookies, ...extractSetCookies(res) },
  };
}

async function clearFirestoreEmulator(): Promise<void> {
  const res = await fetch(
    `http://${EMU_HOST}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    { method: 'DELETE' }
  );
  assert.equal(res.ok, true, `Failed clearing Firestore emulator: ${res.status}`);
}

let bundledWorkerPath: string | null = null;

async function ensureWorkerBundle(): Promise<string> {
  if (bundledWorkerPath && fs.existsSync(bundledWorkerPath)) {
    return bundledWorkerPath;
  }
  const outPath = path.join(os.tmpdir(), `mun-real-firestore-worker-${process.pid}.cjs`);
  await esbuild.build({
    entryPoints: ['tests/real_firestore_worker.ts'],
    outfile: outPath,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    packages: 'external',
  });
  bundledWorkerPath = outPath;
  return outPath;
}

async function spawnWorker(options: { seedTestAccounts?: boolean } = {}): Promise<WorkerProc> {
  const workerFile = await ensureWorkerBundle();
  const args = [workerFile];
  if (options.seedTestAccounts) args.push('--seed-test-accounts');

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...SHARED_CRYPTO_ENV,
    FIRESTORE_EMULATOR_HOST: EMU_HOST,
    NODE_PATH: path.join(process.cwd(), 'node_modules'),
  };
  delete env.NODE_TEST_CONTEXT;

  const proc = spawn(process.execPath, args, {
    cwd: process.cwd(),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderrBuf = '';
  proc.stderr?.on('data', (chunk) => {
    stderrBuf += String(chunk);
  });

  const info = await new Promise<{ baseUrl: string; pid: number }>((resolve, reject) => {
    let stdoutBuf = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for worker boot. stderr=${stderrBuf} stdout=${stdoutBuf}`));
    }, 25000);

    const onEarlyExit = (code: number | null) => {
      clearTimeout(timer);
      reject(new Error(`Worker exited early (${code}). stderr=${stderrBuf}`));
    };
    proc.once('exit', onEarlyExit);

    proc.stdout?.on('data', (chunk) => {
      stdoutBuf += String(chunk);
      const line = stdoutBuf
        .split('\n')
        .find((l) => l.startsWith('WORKER_READY '));
      if (line) {
        clearTimeout(timer);
        proc.removeListener('exit', onEarlyExit);
        const json = JSON.parse(line.slice('WORKER_READY '.length));
        resolve(json);
      }
    });
  });

  return {
    proc,
    baseUrl: info.baseUrl,
    pid: info.pid,
    stop: async () => {
      if (proc.exitCode === null) {
        await new Promise<void>((resolve) => {
          const killTimer = setTimeout(() => {
            try {
              proc.kill('SIGKILL');
            } catch {
              // ignore
            }
            resolve();
          }, 1500);
          proc.once('exit', () => {
            clearTimeout(killTimer);
            resolve();
          });
          try {
            proc.kill('SIGTERM');
          } catch {
            clearTimeout(killTimer);
            resolve();
          }
        });
      }
      proc.stdout?.destroy();
      proc.stderr?.destroy();
    },
  };
}

async function loginRealFourLayers(params: {
  baseUrl: string;
  userId: string;
  password: string;
  deviceId: string;
  deviceName: string;
  recoveryCode?: string;
}): Promise<{
  status: number;
  body: any;
  cookies: Record<string, string>;
  manualSecret?: string;
  recoveryCodes?: string[];
}> {
  const devToken = signDeviceBindingToken(params.deviceId);
  const cookieJar: Record<string, string> = {
    [DEVICE_BINDING_COOKIE]: devToken,
  };
  const headers = {
    'User-Agent': 'Mozilla/5.0 (MunMultiProcChrome) Chrome/131.0.0.0',
    'X-Device-Name': params.deviceName,
  };

  const l1 = await reqApi(
    params.baseUrl,
    'POST',
    '/api/auth/login-credentials',
    { userId: params.userId, password: params.password },
    cookieJar,
    headers
  );
  assert.equal(l1.status, 200, `L1 failed for ${params.userId}: ${JSON.stringify(l1.body)}`);
  const ch1Id = l1.body.data.challengeId;
  const captchaAnswer = solveSvgCaptcha(l1.body.data.captcha.svg);

  const l2 = await reqApi(
    params.baseUrl,
    'POST',
    '/api/auth/verify-captcha',
    {
      challengeId: ch1Id,
      captchaId: l1.body.data.captcha.challengeId,
      captchaAnswer,
    },
    l1.cookies,
    headers
  );
  assert.equal(l2.status, 200, `L2 failed for ${params.userId}: ${JSON.stringify(l2.body)}`);

  const ch2Id = l2.body.data.challengeId;
  const otp = l2.body.data.sandboxOtpPreview;
  assert.ok(otp, `Expected sandboxOtpPreview for ${params.userId}`);

  const l3 = await reqApi(
    params.baseUrl,
    'POST',
    '/api/auth/verify-sms-otp',
    { challengeId: ch2Id, otp },
    l2.cookies,
    headers
  );
  assert.equal(l3.status, 200, `L3 failed for ${params.userId}: ${JSON.stringify(l3.body)}`);

  const ch3Id = l3.body.data.challengeId;
  const manualSecret: string | undefined = l3.body.data.manualSecret;

  let step4Payload: Record<string, unknown>;
  if (params.recoveryCode) {
    step4Payload = { challengeId: ch3Id, recoveryCode: params.recoveryCode };
  } else {
    assert.ok(manualSecret, `Expected manualSecret on first TOTP enrollment for ${params.userId}`);
    const totp = new OTPAuth.TOTP({
      issuer: 'MUN COMPUTER',
      label: String(l3.body.data.accountLabel || params.userId),
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(manualSecret),
    });
    step4Payload = { challengeId: ch3Id, code: totp.generate() };
  }

  const l4 = await reqApi(
    params.baseUrl,
    'POST',
    '/api/auth/verify-totp',
    step4Payload,
    l3.cookies,
    headers
  );
  return {
    status: l4.status,
    body: l4.body,
    cookies: l4.cookies,
    manualSecret,
    recoveryCodes: l4.body?.data?.recoveryCodes,
  };
}

test(
  'Part G (SL-21, SL-22, SL-23, SL-25, SL-28, SL-29): Real multi-process Firestore Emulator integration',
  { skip: !EMU_HOST },
  async () => {
    await clearFirestoreEmulator();

    const adminApp = initializeApp({ projectId: PROJECT_ID }, 'part-g-verifier');
    const firestore = getFirestore(adminApp);

    let instA: WorkerProc | null = null;
    let instB: WorkerProc | null = null;
    let instC: WorkerProc | null = null;

    try {
      // Boot Instance A (seeds test accounts to real Firestore Emulator) and cold Instance B
      instA = await spawnWorker({ seedTestAccounts: true });
      instB = await spawnWorker({ seedTestAccounts: false });
      assert.notEqual(instA.pid, instB.pid, 'Instances A and B MUST be distinct OS processes');

      const devAdminId = generateRandomDeviceId();
      const devManagerId = generateRandomDeviceId();
      const devStaff1Id = generateRandomDeviceId();
      const devStaff2Id = generateRandomDeviceId();

      // -----------------------------------------------------------------------
      // 1. SL-21: Cross-process auth & immediate cross-instance logout/revoke
      // -----------------------------------------------------------------------
      const adminLoginA = await loginRealFourLayers({
        baseUrl: instA.baseUrl,
        userId: ADMIN_ID,
        password: ADMIN_PWD,
        deviceId: devAdminId,
        deviceName: 'Real-Proc-Admin-PC',
      });
      assert.equal(adminLoginA.status, 200, JSON.stringify(adminLoginA.body));
      assert.ok(Array.isArray(adminLoginA.recoveryCodes) && adminLoginA.recoveryCodes.length >= 2);

      // Verify Admin session issued by Instance A works on cold OS Instance B
      const meOnB = await reqApi(instB.baseUrl, 'GET', '/api/auth/me', undefined, adminLoginA.cookies);
      assert.equal(meOnB.status, 200, JSON.stringify(meOnB.body));
      assert.equal(meOnB.body.data.user.userId, ADMIN_ID);
      assertNoSensitiveFields(meOnB.body, '/api/auth/me on Inst B');

      // Log out first Admin session on Instance A -> Instance B must immediately reject /me & /refresh
      const logoutA = await reqApi(
        instA.baseUrl,
        'POST',
        '/api/auth/logout',
        {},
        adminLoginA.cookies
      );
      assert.equal(logoutA.status, 200);

      const meAfterLogoutB = await reqApi(
        instB.baseUrl,
        'GET',
        '/api/auth/me',
        undefined,
        adminLoginA.cookies
      );
      assert.equal(meAfterLogoutB.status, 401, 'Logged-out session MUST return 401 on Instance B');

      const refreshAfterLogoutB = await reqApi(
        instB.baseUrl,
        'POST',
        '/api/auth/refresh',
        {},
        adminLoginA.cookies
      );
      assert.equal(refreshAfterLogoutB.status, 401, 'Logged-out refresh MUST return 401 on Instance B');

      // -----------------------------------------------------------------------
      // 2. SL-28: Cross-process CAPTCHA & OTP replay prevention across A and B
      // -----------------------------------------------------------------------
      const devHeader = {
        'User-Agent': 'Mozilla/5.0 (MunReplayCheck) Chrome/131.0.0.0',
        'X-Device-Name': 'Real-Proc-Admin-PC',
      };
      const ch1CookieJar = {
        [DEVICE_BINDING_COOKIE]: signDeviceBindingToken(devAdminId),
      };
      const sl28L1 = await reqApi(
        instA.baseUrl,
        'POST',
        '/api/auth/login-credentials',
        { userId: ADMIN_ID, password: ADMIN_PWD },
        ch1CookieJar,
        devHeader
      );
      assert.equal(sl28L1.status, 200);
      const sl28Ch1Id = sl28L1.body.data.challengeId;
      const sl28CaptchaId = sl28L1.body.data.captcha.challengeId;
      const sl28CaptchaAns = solveSvgCaptcha(sl28L1.body.data.captcha.svg);

      // Verify CAPTCHA on Instance A -> consumes ch1 & cap1 nonce in Firestore Emulator
      const sl28L2 = await reqApi(
        instA.baseUrl,
        'POST',
        '/api/auth/verify-captcha',
        { challengeId: sl28Ch1Id, captchaId: sl28CaptchaId, captchaAnswer: sl28CaptchaAns },
        ch1CookieJar,
        devHeader
      );
      assert.equal(sl28L2.status, 200);
      const sl28Ch2Id = sl28L2.body.data.challengeId;
      const sl28Otp = sl28L2.body.data.sandboxOtpPreview;

      // Replay exact ch1 + CAPTCHA on cold Instance B -> MUST fail (403)
      const ch1ReplayOnB = await reqApi(
        instB.baseUrl,
        'POST',
        '/api/auth/verify-captcha',
        { challengeId: sl28Ch1Id, captchaId: sl28CaptchaId, captchaAnswer: sl28CaptchaAns },
        ch1CookieJar,
        devHeader
      );
      assert.equal(
        ch1ReplayOnB.status,
        403,
        `Replaying consumed ch1/CAPTCHA on Instance B must fail 403, got ${ch1ReplayOnB.status}`
      );

      // Verify SMS OTP on Instance B (cross-instance continuation!) -> consumes ch2 in Firestore Emulator
      const sl28L3OnB = await reqApi(
        instB.baseUrl,
        'POST',
        '/api/auth/verify-sms-otp',
        { challengeId: sl28Ch2Id, otp: sl28Otp },
        ch1CookieJar,
        devHeader
      );
      assert.equal(sl28L3OnB.status, 200, JSON.stringify(sl28L3OnB.body));
      const sl28Ch3Id = sl28L3OnB.body.data.challengeId;

      // Replay exact ch2 + OTP back on Instance A -> MUST fail (403)
      const ch2ReplayOnA = await reqApi(
        instA.baseUrl,
        'POST',
        '/api/auth/verify-sms-otp',
        { challengeId: sl28Ch2Id, otp: sl28Otp },
        ch1CookieJar,
        devHeader
      );
      assert.equal(
        ch2ReplayOnA.status,
        403,
        `Replaying consumed ch2/OTP on Instance A must fail 403, got ${ch2ReplayOnA.status}`
      );

      // Finish Admin re-login via recovery code on Instance B
      const sl28L4OnB = await reqApi(
        instB.baseUrl,
        'POST',
        '/api/auth/verify-totp',
        { challengeId: sl28Ch3Id, recoveryCode: adminLoginA.recoveryCodes![0] },
        ch1CookieJar,
        devHeader
      );
      assert.equal(sl28L4OnB.status, 200, JSON.stringify(sl28L4OnB.body));
      const adminCookies = sl28L4OnB.cookies;

      // Replay consumed ch3 on Instance A -> MUST fail (403)
      const ch3ReplayOnA = await reqApi(
        instA.baseUrl,
        'POST',
        '/api/auth/verify-totp',
        { challengeId: sl28Ch3Id, recoveryCode: adminLoginA.recoveryCodes![1] },
        ch1CookieJar,
        devHeader
      );
      assert.equal(ch3ReplayOnA.status, 403);

      // -----------------------------------------------------------------------
      // 3. SL-22 & SL-23: Global 3-device quota & concurrent approve race across A & B
      // -----------------------------------------------------------------------
      // Slot 1/3 = devAdminId (already TRUSTED)
      // Slot 2/3 = Manager logging in on Instance B
      const mgrLoginB = await loginRealFourLayers({
        baseUrl: instB.baseUrl,
        userId: MANAGER_ID,
        password: MANAGER_PWD,
        deviceId: devManagerId,
        deviceName: 'Real-Proc-Mgr-PC',
      });
      assert.equal(mgrLoginB.status, 200, JSON.stringify(mgrLoginB.body));

      // Slot 3/3 = Staff 1 on Instance A (reaches 3/3 global limit!)
      const staff1LoginA = await loginRealFourLayers({
        baseUrl: instA.baseUrl,
        userId: STAFF1_ID,
        password: STAFF_PWD,
        deviceId: devStaff1Id,
        deviceName: 'Real-Proc-Staff1-PC',
      });
      assert.equal(staff1LoginA.status, 200, JSON.stringify(staff1LoginA.body));

      // Staff 2 attempts login on Instance B -> exceeds 3/3 quota -> PENDING_VERIFICATION (403)
      const staff2PendingB = await loginRealFourLayers({
        baseUrl: instB.baseUrl,
        userId: STAFF2_ID,
        password: STAFF_PWD,
        deviceId: devStaff2Id,
        deviceName: 'Real-Proc-Staff2-PC',
      });
      assert.equal(staff2PendingB.status, 403);
      assert.equal(staff2PendingB.body?.data?.code, 'DEVICE_APPROVAL_REQUIRED');
      assert.equal(staff2PendingB.body?.data?.quotaExceeded, true);

      // Admin revokes Staff 1 device via Instance A so quota drops from 3/3 -> 2/3, creating TWO pending devices:
      // devStaff1Id (REVOKED -> recover?) OR better: create two fresh PENDING_VERIFICATION devices!
      // Register a second device for Manager on Instance A -> PENDING_VERIFICATION (devMgr2Id)
      const devMgr2Id = generateRandomDeviceId();
      const mgr2PendingA = await loginRealFourLayers({
        baseUrl: instA.baseUrl,
        userId: MANAGER_ID,
        password: MANAGER_PWD,
        deviceId: devMgr2Id,
        deviceName: 'Real-Proc-Mgr-Laptop2',
        recoveryCode: mgrLoginB.recoveryCodes![0],
      });
      assert.equal(mgr2PendingA.status, 403);
      assert.equal(mgr2PendingA.body?.data?.code, 'DEVICE_APPROVAL_REQUIRED');

      // Now revoke Staff 1 on Instance A -> quota is now 2/3, with devMgr2Id and devStaff2Id both PENDING_VERIFICATION!
      const revokeStaff1 = await reqApi(
        instA.baseUrl,
        'POST',
        `/api/v1/security/devices/${devStaff1Id}/revoke`,
        { userId: STAFF1_ID, reason: 'Free one slot for real concurrent approval test' },
        adminCookies
      );
      assert.equal(revokeStaff1.status, 200);

      // Verify Staff 1 is immediately locked out on Instance B (SL-21)
      const staff1AfterRevokeB = await reqApi(
        instB.baseUrl,
        'GET',
        '/api/auth/me',
        undefined,
        staff1LoginA.cookies
      );
      assert.equal(staff1AfterRevokeB.status, 401);

      // Execute simultaneous approve calls across Instance A AND Instance B for 2 pending devices when only 1 slot (2/3 -> 3/3) exists!
      const [raceApproveA, raceApproveB] = await Promise.all([
        reqApi(
          instA.baseUrl,
          'POST',
          `/api/v1/security/devices/${devStaff2Id}/approve`,
          { userId: STAFF2_ID, reason: 'Race approve Inst A' },
          adminCookies
        ),
        reqApi(
          instB.baseUrl,
          'POST',
          `/api/v1/security/devices/${devMgr2Id}/approve`,
          { userId: MANAGER_ID, reason: 'Race approve Inst B' },
          adminCookies
        ),
      ]);
      const raceStatuses = [raceApproveA.status, raceApproveB.status].sort((a, b) => a - b);
      assert.deepEqual(
        raceStatuses,
        [200, 409],
        `Concurrent cross-process approve race MUST allow 1 (200) and reject 1 (409); got A=${raceApproveA.status} B=${raceApproveB.status}`
      );

      // Confirm Firestore Emulator global_device_quota doc strictly holds <= 3 (exact 3)
      const quotaDocSnap = await firestore.collection('systemSecurity').doc('global_device_quota').get();
      assert.equal(quotaDocSnap.exists, true);
      assert.equal(quotaDocSnap.data()?.approvedDeviceCount, 3);

      // Reject whichever pending device lost the race so SL-25 REJECT_DEVICE audit can be verified in Firestore too
      const loserDeviceId = raceApproveA.status === 409 ? devStaff2Id : devMgr2Id;
      const loserUserId = raceApproveA.status === 409 ? STAFF2_ID : MANAGER_ID;
      const rejectLoser = await reqApi(
        instB.baseUrl,
        'POST',
        `/api/v1/security/devices/${loserDeviceId}/reject`,
        { userId: loserUserId, reason: 'Post-race reject test' },
        adminCookies
      );
      assert.equal(rejectLoser.status, 200, JSON.stringify(rejectLoser.body));

      // -----------------------------------------------------------------------
      // 4. SL-22: Mutate ERP customer on Instance A -> cold-start Instance C reads it!
      // -----------------------------------------------------------------------
      const custCreate = await reqApi(
        instA.baseUrl,
        'POST',
        '/api/erp/customers',
        {
          fullName: 'Firestore Multi-Proc Customer',
          mobile: '9800778899',
          email: 'multiproc.cust@muncomputer.local',
          gender: 'MALE',
          village: 'Domkal',
          address: 'Main Road, Domkal, Murshidabad',
        },
        adminCookies
      );
      assert.equal(custCreate.status, 201, JSON.stringify(custCreate.body));
      const createdCustomerId = custCreate.body.data.customerId;

      // Spawn a brand-new cold OS Instance C AFTER all mutations above!
      instC = await spawnWorker({ seedTestAccounts: false });
      assert.notEqual(instC.pid, instA.pid);
      assert.notEqual(instC.pid, instB.pid);

      const custOnColdC = await reqApi(
        instC.baseUrl,
        'GET',
        `/api/erp/customers/${createdCustomerId}`,
        undefined,
        adminCookies
      );
      assert.equal(custOnColdC.status, 200, `Cold Instance C failed reading customer: ${JSON.stringify(custOnColdC.body)}`);
      assert.equal(custOnColdC.body.data.customerId, createdCustomerId);
      assert.equal(custOnColdC.body.data.fullName, 'Firestore Multi-Proc Customer');
      assertNoSensitiveFields(custOnColdC.body, 'Customer on Cold C');

      const quotaOnColdC = await reqApi(
        instC.baseUrl,
        'GET',
        '/api/v1/security/devices/quota',
        undefined,
        adminCookies
      );
      assert.equal(quotaOnColdC.status, 200);
      assert.equal(quotaOnColdC.body.data.approvedDeviceCount, 3);

      // -----------------------------------------------------------------------
      // 5. SL-25: Audit persistence in real Firestore Emulator + PII non-exposure
      // -----------------------------------------------------------------------
      const auditSnap = await firestore.collection('auditLogs').get();
      const auditDocs = auditSnap.docs.map((d) => d.data());
      assert.ok(auditDocs.some((a) => a.actionType === 'TRUST_DEVICE'), 'TRUST_DEVICE audit must exist in Firestore');
      assert.ok(auditDocs.some((a) => a.actionType === 'REJECT_DEVICE'), 'REJECT_DEVICE audit must exist in Firestore');
      assert.ok(auditDocs.some((a) => a.actionType === 'REVOKE_DEVICE'), 'REVOKE_DEVICE audit must exist in Firestore');

      const secLogSnap = await firestore.collection('auth_audit_logs').get();
      assert.ok(secLogSnap.size > 0, 'auth_audit_logs must persist in Firestore Emulator');

      const usersResC = await reqApi(instC.baseUrl, 'GET', '/api/users', undefined, adminCookies);
      assert.equal(usersResC.status, 200);
      assertNoSensitiveFields(usersResC.body, '/api/users on Cold C');

      const devicesResC = await reqApi(instC.baseUrl, 'GET', '/api/v1/security/devices', undefined, adminCookies);
      assert.equal(devicesResC.status, 200);
      assertNoSensitiveFields(devicesResC.body, '/api/v1/security/devices on Cold C');

      // -----------------------------------------------------------------------
      // 6. SL-29: /api/auth/session-status + real PDF & Excel binary exports on Cold C
      // -----------------------------------------------------------------------
      const sessionStatusC = await reqApi(
        instC.baseUrl,
        'GET',
        '/api/auth/session-status',
        undefined,
        adminCookies
      );
      assert.equal(sessionStatusC.status, 200);
      assert.equal(sessionStatusC.body.data.authenticated, true);
      assert.equal(sessionStatusC.body.data.accessToken, null);
      assertNoSensitiveFields(sessionStatusC.body, '/api/auth/session-status on Cold C');

      const pdfExport = await reqApi(
        instC.baseUrl,
        'POST',
        '/api/v1/reports/export/pdf',
        { reportKey: 'CUST_COMPLETE_LIST', pageSize: 'A4', orientation: 'portrait' },
        adminCookies
      );
      assert.equal(pdfExport.status, 200, `PDF export failed on Cold C: ${pdfExport.rawBuffer.toString('utf8')}`);
      assert.match(pdfExport.headers.get('content-type') || '', /application\/pdf/i);
      assert.equal(pdfExport.rawBuffer.subarray(0, 5).toString('ascii'), '%PDF-');
      assert.ok(pdfExport.rawBuffer.length > 500, 'Expected non-empty real PDF export');

      const xlsxExport = await reqApi(
        instC.baseUrl,
        'POST',
        '/api/v1/reports/export/excel',
        { reportKey: 'CUST_COMPLETE_LIST', format: 'xlsx' },
        adminCookies
      );
      assert.equal(xlsxExport.status, 200, `Excel export failed on Cold C: ${xlsxExport.rawBuffer.toString('utf8')}`);
      assert.match(
        xlsxExport.headers.get('content-type') || '',
        /application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet/i
      );
      assert.equal(xlsxExport.rawBuffer.subarray(0, 2).toString('ascii'), 'PK');
      assert.ok(xlsxExport.rawBuffer.length > 500, 'Expected non-empty real XLSX export');
    } finally {
      await Promise.all([instA?.stop(), instB?.stop(), instC?.stop()]);
      if (bundledWorkerPath) {
        fs.rmSync(bundledWorkerPath, { force: true });
      }
      for (const appInst of getApps()) {
        await deleteApp(appInst).catch(() => {});
      }
    }
  }
);
