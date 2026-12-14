import assert from 'node:assert/strict';
import http, { type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import * as OTPAuth from 'otpauth';
import type { Firestore } from 'firebase-admin/firestore';
import { createApp } from '../server/app.js';
import {
  extractClientIp,
  getClientIp,
  isPublicRoutableIp,
  isVercelRuntimeEnv,
  normalizeIpAddress,
} from '../server/clientIp.js';
import { decryptTotpSecret } from '../server/crypto.js';
import { ErpStore } from '../server/erpStore.js';
import { setFirestoreTestAdapter } from '../server/firebaseAdminDb.js';
import { Phase03Store } from '../server/phase03Store.js';
import {
  BoundedMemoryRateLimitBackend,
  FirestoreCleanupCoordinator,
  FirestoreRateLimitBackend,
  buildRateLimitBucketKey,
  evaluateRequestRateLimit,
  resetGlobalMemoryRateLimiterForTests,
  resolveActiveRateLimitBackend,
  resolveRateLimitPolicies,
  setGlobalRateLimitBackendForTests,
  type RateLimitBackend,
} from '../server/rateLimiter.js';
import { SecurityStore } from '../server/securityStore.js';
import { performFourLayerLogin, seedLegacyTestUser } from './testAuthHelper.js';

function makeMockReq(
  headers: Record<string, string | string[] | undefined>,
  remoteAddress?: string
): IncomingMessage {
  return {
    headers,
    socket: { remoteAddress } as IncomingMessage['socket'],
  } as unknown as IncomingMessage;
}

class TransactionalMockFirestore {
  public readonly docs = new Map<string, Record<string, unknown>>();
  private txTail: Promise<void> = Promise.resolve();

  public collection(name: string) {
    assert.equal(name, 'auth_rate_limits');
    const docsMap = this.docs;
    return {
      doc: (id: string) => ({ id, path: `${name}/${id}` }),
      where: (field: string, op: string, val: unknown) => ({
        limit: (n: number) => ({
          get: async () => {
            const matched: Array<{ ref: { delete: () => Promise<void> } }> = [];
            for (const [docId, docVal] of docsMap.entries()) {
              if (
                field === 'expiresAtMs' &&
                op === '<=' &&
                typeof docVal.expiresAtMs === 'number' &&
                typeof val === 'number' &&
                docVal.expiresAtMs <= val
              ) {
                matched.push({
                  ref: {
                    delete: async () => {
                      docsMap.delete(docId);
                    },
                  },
                });
                if (matched.length >= n) break;
              }
            }
            return { docs: matched };
          },
        }),
      }),
    };
  }

  public async runTransaction<T>(
    fn: (tx: {
      get: (ref: { id: string }) => Promise<{ exists: boolean; data: () => Record<string, unknown> | undefined }>;
      set: (ref: { id: string }, data: Record<string, unknown>) => void;
    }) => Promise<T>
  ): Promise<T> {
    // Serialize read-modify-write commits just like Firestore optimistic transaction locks
    const prev = this.txTail;
    let release!: () => void;
    this.txTail = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      const stagedWrites = new Map<string, Record<string, unknown>>();
      const tx = {
        get: async (ref: { id: string }) => {
          // Yield to microtask/timer queue so concurrent requests genuinely interleave before lock release
          await new Promise((r) => setTimeout(r, 2));
          const val = this.docs.get(ref.id);
          return {
            exists: val !== undefined,
            data: () => (val ? { ...val } : undefined),
          };
        },
        set: (ref: { id: string }, data: Record<string, unknown>) => {
          stagedWrites.set(ref.id, { ...data });
        },
      };
      const out = await fn(tx);
      for (const [k, v] of stagedWrites.entries()) {
        this.docs.set(k, v);
      }
      return out;
    } finally {
      release();
    }
  }
}

async function reqJson(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: any; headers: Headers }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let parsed: any = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed, headers: res.headers };
}

function solveSvgCaptcha(svg: string): string {
  const matches = Array.from(
    String(svg || '').matchAll(/<text[^>]*x="([\d.]+)"[^>]*>([^<]+)<\/text>/g)
  ).map((m) => ({ x: Number(m[1]), ch: m[2] }));
  matches.sort((a, b) => a.x - b.x);
  return matches.map((m) => m.ch).join('').trim();
}

test('1-4. Client IP extraction rejects spoofed XFF, handles missing/malformed headers safely, and canonicalizes IPv4/IPv6/mapped IPv6', async () => {
  const originalEnv = { ...process.env };
  try {
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    delete process.env.TRUSTED_PROXY_IPS;

    // 1. Non-Vercel direct socket mode MUST ignore arbitrary X-Forwarded-For headers
    const spoofedDirectReq = makeMockReq(
      { 'x-forwarded-for': '198.51.100.1, 203.0.113.99' },
      '192.0.2.44'
    );
    const directInfo = extractClientIp(spoofedDirectReq);
    assert.equal(directInfo.ip, '192.0.2.44');
    assert.equal(directInfo.verified, true);
    assert.equal(directInfo.source, 'socket');
    assert.equal(getClientIp(spoofedDirectReq), '192.0.2.44');

    // Non-Vercel with explicitly trusted proxy allowlist ignores spoofed leftmost entries and picks rightmost non-proxy hop
    process.env.TRUSTED_PROXY_IPS = '10.0.0.5';
    const trustedProxyReq = makeMockReq(
      { 'x-forwarded-for': '8.8.8.8, 198.51.100.77, 10.0.0.5' },
      '10.0.0.5'
    );
    const trustedInfo = extractClientIp(trustedProxyReq);
    assert.equal(trustedInfo.ip, '198.51.100.77');
    assert.equal(trustedInfo.verified, true);
    assert.equal(trustedInfo.source, 'trusted-proxy-forwarded-for');
    delete process.env.TRUSTED_PROXY_IPS;

    // 2. Vercel mode trusts ONLY consistent public Vercel edge headers (`x-vercel-forwarded-for` + agreeing `x-real-ip` / `x-forwarded-for`),
    // NEVER standalone `x-forwarded-for` rightmost or conflicting headers
    process.env.VERCEL = '1';
    const bareVercelXff = makeMockReq(
      { 'x-forwarded-for': '1.2.3.4, 5.6.7.8, 198.51.100.10' },
      '::ffff:127.0.0.1'
    );
    const bareXffInfo = extractClientIp(bareVercelXff);
    assert.equal(bareXffInfo.ip, 'unknown');
    assert.equal(bareXffInfo.verified, false);
    assert.equal(bareXffInfo.source, 'fallback');
    assert.equal(bareXffInfo.rateLimitIdentity, 'unverified:fallback');

    const conflictingVercelReq = makeMockReq(
      {
        'x-forwarded-for': '9.9.9.9, 10.10.10.10',
        'x-vercel-forwarded-for': '203.0.113.25',
      },
      '127.0.0.1'
    );
    const conflictInfo = extractClientIp(conflictingVercelReq);
    assert.equal(conflictInfo.ip, 'unknown');
    assert.equal(conflictInfo.verified, false);
    assert.equal(conflictInfo.source, 'fallback');

    const validVercelHdrReq = makeMockReq(
      {
        'x-vercel-forwarded-for': '203.0.113.25',
        'x-real-ip': '203.0.113.25',
        'x-forwarded-for': '203.0.113.25',
        'x-vercel-id': 'bom1::iad1::test-req-1',
      },
      '127.0.0.1'
    );
    const vAuthInfo = extractClientIp(validVercelHdrReq);
    assert.equal(vAuthInfo.ip, '203.0.113.25');
    assert.equal(vAuthInfo.verified, true);
    assert.equal(vAuthInfo.source, 'vercel-forwarded-for');
    assert.equal(vAuthInfo.rateLimitIdentity, 'ip:203.0.113.25');

    // 3. Missing or malformed IP header on Vercel safely falls back without trusting garbage
    const missingVercelReq = makeMockReq({}, '127.0.0.1');
    const missingInfo = extractClientIp(missingVercelReq);
    assert.equal(missingInfo.ip, 'unknown');
    assert.equal(missingInfo.verified, false);
    assert.equal(missingInfo.source, 'fallback');
    assert.equal(missingInfo.rateLimitIdentity, 'unverified:fallback');

    const malformedReq = makeMockReq(
      {
        'x-vercel-forwarded-for': 'not-an-ip, 999.999.999.999',
        'x-real-ip': 'evil.host\r\n',
        'x-forwarded-for': 'javascript:alert(1)',
      },
      'bad-socket-val'
    );
    const malformedInfo = extractClientIp(malformedReq);
    assert.equal(malformedInfo.ip, 'unknown');
    assert.equal(malformedInfo.verified, false);
    assert.equal(malformedInfo.rateLimitIdentity, 'unverified:fallback');

    // 4. Canonical normalization across IPv4, IPv4:port, IPv4-mapped IPv6, IPv6, and [IPv6]:port
    assert.equal(normalizeIpAddress('203.0.113.5:54321'), '203.0.113.5');
    assert.equal(normalizeIpAddress('::ffff:203.0.113.5'), '203.0.113.5');
    assert.equal(normalizeIpAddress('0000:0000:0000:0000:0000:ffff:cb00:7105'), '203.0.113.5');
    assert.equal(normalizeIpAddress('[2001:0db8:0000:0000::0001]:443'), '2001:db8::1');
    assert.equal(normalizeIpAddress('2001:DB8::1%eth0'), '2001:db8::1');

    // Verify equivalent IPv4 & IPv4-mapped IPv6 map to the exact same rate-limit bucket key
    const backend = new BoundedMemoryRateLimitBackend();
    const policy = resolveRateLimitPolicies(4).auth_login_credentials;
    delete process.env.VERCEL;
    for (let i = 0; i < 4; i += 1) {
      const r = await evaluateRequestRateLimit({
        req: makeMockReq({}, i % 2 === 0 ? '198.51.100.7' : '::ffff:198.51.100.7'),
        policy,
        backend,
      });
      assert.equal(r.allowed, true);
    }
    const fifth = await evaluateRequestRateLimit({
      req: makeMockReq({}, '0:0:0:0:0:ffff:198.51.100.7'),
      policy,
      backend,
    });
    assert.equal(fifth.allowed, false);
  } finally {
    process.env = originalEnv;
  }
});

test('1 & 5-6. Spoofed XFF ignored by Express app & Vercel CAPTCHA fast-path enforces distributed 429 without booting Express', async () => {
  const originalEnv = { ...process.env };
  const prevApp = (globalThis as Record<string, unknown>).__munApp;
  const prevStore = (globalThis as Record<string, unknown>).__munStore;
  const mockFs = new TransactionalMockFirestore();
  const sharedBackend = new FirestoreRateLimitBackend(async () => mockFs as unknown as Firestore);

  try {
    // First test direct non-Vercel Express app with changing XFF headers
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    const store = new SecurityStore();
    const app = createApp(store, {
      enableRateLimit: true,
      maxAuthRequestsPerMinute: 3,
      maxCaptchaRequestsPerMinute: 3,
      rateLimitBackend: sharedBackend,
    });
    assert.equal(app.get('trust proxy'), false);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      for (let i = 1; i <= 3; i += 1) {
        const res = await reqJson(baseUrl, 'GET', '/api/auth/captcha', undefined, {
          'X-Forwarded-For': `198.51.100.${i}, 203.0.113.${i}`,
        });
        assert.equal(res.status, 200);
        assert.equal(res.body.success, true);
      }
      // 4th request with yet another spoofed XFF MUST STILL BE BLOCKED with 429
      const blocked = await reqJson(baseUrl, 'GET', '/api/auth/captcha', undefined, {
        'X-Forwarded-For': '1.1.1.1, 8.8.8.8',
      });
      assert.equal(blocked.status, 429);
      assert.equal(blocked.body.success, false);
      assert.ok(blocked.headers.get('retry-after'));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Now test compiled Vercel handler GET /api/auth/captcha fast-path directly
    mockFs.docs.clear();
    (globalThis as Record<string, unknown>).__munApp = undefined;
    (globalThis as Record<string, unknown>).__munStore = undefined;
    process.env.NODE_ENV = 'production';
    process.env.VERCEL = '1';
    process.env.SESSION_SECRET = 'step5-test-production-session-secret-0123456789';
    setGlobalRateLimitBackendForTests(sharedBackend);

    const { default: serverlessHandler } = await import('../api/index.js');
    const vServer = http.createServer((req, res) => {
      void serverlessHandler(req, res);
    });
    await new Promise<void>((resolve) => vServer.listen(0, '127.0.0.1', resolve));
    const vUrl = `http://127.0.0.1:${(vServer.address() as AddressInfo).port}`;

    try {
      // Simulate genuine Vercel edge headers for public client 198.51.100.88
      const captchaLimit = resolveRateLimitPolicies().captcha_fetch.maxRequests;
      for (let i = 1; i <= captchaLimit; i += 1) {
        const res = await reqJson(vUrl, 'GET', '/api/index?__path=/api/auth/captcha', undefined, {
          'x-vercel-forwarded-for': '198.51.100.88',
          'x-real-ip': '198.51.100.88',
          'x-forwarded-for': '198.51.100.88',
          'x-vercel-id': `bom1::iad1::cap-${i}`,
        });
        assert.equal(res.status, 200);
        assert.ok(res.body.data.challengeId.startsWith('cap1.'));
        assert.equal((globalThis as Record<string, unknown>).__munApp, undefined);
      }
      const fastBlocked = await reqJson(vUrl, 'GET', '/api/index?__path=/api/auth/captcha', undefined, {
        'x-vercel-forwarded-for': '198.51.100.88',
        'x-real-ip': '198.51.100.88',
        'x-forwarded-for': '198.51.100.88',
        'x-vercel-id': 'bom1::iad1::cap-over',
      });
      assert.equal(fastBlocked.status, 429);
      assert.equal(fastBlocked.body.success, false);
      assert.equal(fastBlocked.body.data, null);
      assert.equal((globalThis as Record<string, unknown>).__munApp, undefined);
      assert.ok(fastBlocked.headers.get('retry-after'));

      // Now verify attackers sending forged/rotated bare x-forwarded-for headers collapse into unverified:fallback (limit=20)
      const unverifiedLimit = resolveRateLimitPolicies().captcha_fetch.unverifiedFallbackMax!;
      for (let i = 1; i <= unverifiedLimit; i += 1) {
        const res = await reqJson(vUrl, 'GET', '/api/index?__path=/api/auth/captcha', undefined, {
          'x-forwarded-for': `10.9.8.${i}, 198.51.100.${i}`,
        });
        assert.equal(res.status, 200);
      }
      const spoofRotatedBlocked = await reqJson(vUrl, 'GET', '/api/index?__path=/api/auth/captcha', undefined, {
        'x-forwarded-for': '203.0.113.200, 198.51.100.250',
      });
      assert.equal(spoofRotatedBlocked.status, 429);
      assert.equal(spoofRotatedBlocked.headers.get('x-ratelimit-limit'), String(unverifiedLimit));
    } finally {
      await new Promise<void>((resolve) => vServer.close(() => resolve()));
    }
  } finally {
    setGlobalRateLimitBackendForTests(undefined);
    process.env = originalEnv;
    (globalThis as Record<string, unknown>).__munApp = prevApp;
    (globalThis as Record<string, unknown>).__munStore = prevStore;
  }
});

test('7-11. Every auth, OTP, TOTP, password reset, and public appointment OTP route enforces its own 429 policy scope', async () => {
  const store = new SecurityStore();
  const phase03Store = new Phase03Store();
  const backend = new BoundedMemoryRateLimitBackend();
  const app = createApp(store, {
    enableRateLimit: true,
    maxAuthRequestsPerMinute: 2,
    maxCaptchaRequestsPerMinute: 2,
    phase03Store,
    rateLimitBackend: backend,
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const checkEndpointLimit = async (method: string, path: string, payload?: unknown) => {
      const r1 = await reqJson(baseUrl, method, path, payload);
      const r2 = await reqJson(baseUrl, method, path, payload);
      assert.notEqual(r1.status, 429, `${method} ${path} req 1 must not be 429`);
      assert.notEqual(r2.status, 429, `${method} ${path} req 2 must not be 429`);
      const r3 = await reqJson(baseUrl, method, path, payload);
      assert.equal(r3.status, 429, `${method} ${path} req 3 must return 429`);
      assert.equal(r3.body.success, false);
      assert.ok(r3.headers.get('x-ratelimit-limit'));
      assert.equal(r3.headers.get('x-ratelimit-remaining'), '0');
    };

    // 7. /api/auth/login-credentials (and check /api/auth/login-credentials throttle doesn't consume /api/auth/captcha)
    await checkEndpointLimit('POST', '/api/auth/login-credentials', {
      userId: 'MC2627110002',
      password: 'WrongPassword#123',
    });

    // 8. /api/auth/verify-captcha (separate scope still has full quota after login-credentials exhausted)
    await checkEndpointLimit('POST', '/api/auth/verify-captcha', {
      challengeId: 'missing_ch',
      captchaId: 'missing_cap',
      captchaAnswer: 'ABCDE',
    });

    // 9. OTP routes: send-otp, resend-otp, verify-sms-otp
    await checkEndpointLimit('POST', '/api/auth/send-otp', { challengeId: 'missing_ch' });
    // Note send-otp & resend-otp share auth_otp_send scope (already exhausted -> immediate 429)
    const resendAfterSend = await reqJson(baseUrl, 'POST', '/api/auth/resend-otp', {
      challengeId: 'missing_ch',
    });
    assert.equal(resendAfterSend.status, 429);

    await checkEndpointLimit('POST', '/api/auth/verify-sms-otp', {
      challengeId: 'missing_ch',
      otp: '123456',
    });

    // 10. /api/auth/verify-totp
    await checkEndpointLimit('POST', '/api/auth/verify-totp', {
      challengeId: 'missing_ch',
      code: '123456',
    });

    // 11. /api/auth/forgot-password & /api/auth/reset-password (share auth_password_reset scope)
    await checkEndpointLimit('POST', '/api/auth/forgot-password', { userId: 'UNKNOWN_USER' });
    const resetAfterForgot = await reqJson(baseUrl, 'POST', '/api/auth/reset-password', {
      challengeId: 'bad',
      otp: '123456',
      newPassword: 'StrongPassword@999',
      confirmPassword: 'StrongPassword@999',
    });
    assert.equal(resetAfterForgot.status, 429);

    // Public appointment OTP route (15/10min) also ignores spoofed XFF and enforces 429
    const pubLimit = resolveRateLimitPolicies().public_appointment_otp.maxRequests;
    for (let i = 0; i < pubLimit; i += 1) {
      const r = await reqJson(
        baseUrl,
        'POST',
        '/api/public/appointments/otp/send',
        { mobile: 'invalid', serviceId: '', bookingSessionId: '' },
        { 'X-Forwarded-For': `198.51.100.${i + 10}` }
      );
      assert.equal(r.status, 400);
    }
    const pubBlocked = await reqJson(
      baseUrl,
      'POST',
      '/api/public/appointments/otp/send',
      { mobile: 'invalid', serviceId: '', bookingSessionId: '' },
      { 'X-Forwarded-For': '203.0.113.250' }
    );
    assert.equal(pubBlocked.status, 429);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('12-13. Multi-instance shared FirestoreRateLimitBackend shares counters and prevents concurrent burst race bypasses', async () => {
  const mockFs = new TransactionalMockFirestore();
  const backendA = new FirestoreRateLimitBackend(async () => mockFs as unknown as Firestore);
  const backendB = new FirestoreRateLimitBackend(async () => mockFs as unknown as Firestore);

  const appA = createApp(new SecurityStore(), {
    enableRateLimit: true,
    maxAuthRequestsPerMinute: 4,
    rateLimitBackend: backendA,
  });
  const appB = createApp(new SecurityStore(), {
    enableRateLimit: true,
    maxAuthRequestsPerMinute: 4,
    rateLimitBackend: backendB,
  });

  const srvA = http.createServer(appA);
  const srvB = http.createServer(appB);
  await new Promise<void>((resolve) => srvA.listen(0, '127.0.0.1', resolve));
  await new Promise<void>((resolve) => srvB.listen(0, '127.0.0.1', resolve));
  const urlA = `http://127.0.0.1:${(srvA.address() as AddressInfo).port}`;
  const urlB = `http://127.0.0.1:${(srvB.address() as AddressInfo).port}`;

  try {
    // 12. Split 4 requests evenly across Instance A (2) and Instance B (2) -> 5th on Instance B MUST return 429
    for (const targetUrl of [urlA, urlB, urlA, urlB]) {
      const r = await reqJson(targetUrl, 'POST', '/api/auth/login-credentials', {
        userId: 'BAD',
        password: 'BAD',
      });
      assert.equal(r.status, 401);
    }
    const fifthOnB = await reqJson(urlB, 'POST', '/api/auth/login-credentials', {
      userId: 'BAD',
      password: 'BAD',
    });
    assert.equal(fifthOnB.status, 429);

    // 13. Concurrent burst of 12 simultaneous requests across Instance A & B on auth_totp_verify (limit=4)
    const burst = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        reqJson(idx % 2 === 0 ? urlA : urlB, 'POST', '/api/auth/verify-totp', {
          challengeId: 'missing',
          code: '123456',
        })
      )
    );
    const allowedCount = burst.filter((r) => r.status !== 429).length;
    const blockedCount = burst.filter((r) => r.status === 429).length;
    assert.equal(allowedCount, 4, 'Transactional backend must admit exactly 4 concurrent burst requests');
    assert.equal(blockedCount, 8, 'Transactional backend must block all 8 excess concurrent requests');

    // Verify stored key never leaks plaintext IP as document ID
    for (const [docId, docVal] of mockFs.docs.entries()) {
      assert.ok(docId.startsWith('rl_'));
      assert.ok(!docId.includes('127.0.0.1'));
      assert.ok(docVal.expiresAt instanceof Date);
    }
  } finally {
    await new Promise<void>((resolve) => srvA.close(() => resolve()));
    await new Promise<void>((resolve) => srvB.close(() => resolve()));
  }
});

test('14. Window expiry resets counters cleanly & bounded memory backend enforces 5000-bucket ceiling', async () => {
  const mockFs = new TransactionalMockFirestore();
  const backend = new FirestoreRateLimitBackend(async () => mockFs as unknown as Firestore);
  const policy = {
    scope: 'auth_login_credentials' as const,
    maxRequests: 2,
    windowMs: 1000,
    message: 'Too many attempts',
  };
  const start = 1_700_000_000_000;

  assert.equal(
    (await evaluateRequestRateLimit({ req: makeMockReq({}, '203.0.113.55'), policy, backend, nowMs: start })).allowed,
    true
  );
  assert.equal(
    (await evaluateRequestRateLimit({ req: makeMockReq({}, '203.0.113.55'), policy, backend, nowMs: start + 100 })).allowed,
    true
  );
  assert.equal(
    (await evaluateRequestRateLimit({ req: makeMockReq({}, '203.0.113.55'), policy, backend, nowMs: start + 200 })).allowed,
    false
  );

  // After window expires (+1005ms), counter resets and allows requests again
  const afterExpiry = await evaluateRequestRateLimit({
    req: makeMockReq({}, '203.0.113.55'),
    policy,
    backend,
    nowMs: start + 1005,
  });
  assert.equal(afterExpiry.allowed, true);
  assert.equal(afterExpiry.count, 1);

  // Bounded memory eviction check
  const backingMap = new Map<string, { count: number; resetAt: number }>();
  const memBackend = new BoundedMemoryRateLimitBackend(backingMap);
  for (let i = 0; i < 5120; i += 1) {
    await memBackend.consume({
      scope: 'captcha_fetch',
      identity: `ip:198.51.100.${i % 250}:${i}`,
      limit: 10,
      windowMs: 60_000,
      nowMs: start,
    });
  }
  assert.ok(backingMap.size <= 5000, `Expected <= 5000 buckets, got ${backingMap.size}`);
  assert.ok(buildRateLimitBucketKey('captcha_fetch', 'ip:1.2.3.4').startsWith('rl_'));
  resetGlobalMemoryRateLimiterForTests();
});

test('15. Storage outage fails closed with 503 AND legitimate 4-layer auth succeeds end-to-end with rate limiting enabled', async () => {
  // Part A: Failing rate-limit storage backend MUST fail safely (503), never silently disable protection
  const failingBackend: RateLimitBackend = {
    name: 'failing-backend',
    async consume() {
      throw new Error('Simulated Firestore connection outage');
    },
  };
  const failApp = createApp(new SecurityStore(), {
    enableRateLimit: true,
    rateLimitBackend: failingBackend,
  });
  const failSrv = http.createServer(failApp);
  await new Promise<void>((resolve) => failSrv.listen(0, '127.0.0.1', resolve));
  const failUrl = `http://127.0.0.1:${(failSrv.address() as AddressInfo).port}`;

  try {
    const outRes = await reqJson(failUrl, 'POST', '/api/auth/login-credentials', {
      userId: 'MC2627110002',
      password: 'Manager@2026!',
    });
    assert.equal(outRes.status, 503);
    assert.equal(outRes.body.success, false);
    assert.ok(outRes.headers.get('retry-after'));
  } finally {
    await new Promise<void>((resolve) => failSrv.close(() => resolve()));
  }

  // Part B: Full legitimate 4-layer authentication flow succeeds with distributed rate limiting active
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;
  const store = new SecurityStore();
  const mockFs = new TransactionalMockFirestore();
  const healthyBackend = new FirestoreRateLimitBackend(async () => mockFs as unknown as Firestore);
  const app = createApp(store, {
    enableRateLimit: true,
    rateLimitBackend: healthyBackend,
  });
  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

  let capturedOtp = '';
  try {
    process.env.ALLOW_SANDBOX_OTP = 'false';
    process.env.FAST2SMS_API_KEY = 'mock-f2s-key-step5';
    process.env.FAST2SMS_TEMPLATE_ID = '232252';
    process.env.FAST2SMS_SENDER_ID = 'MUNCMP';

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://www.fast2sms.com/')) {
        const parsed = init?.body ? JSON.parse(String(init.body)) : {};
        capturedOtp = String(parsed.variables_values || '');
        return new Response(JSON.stringify({ return: true, request_id: 'req-step5-e2e' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    const capRes = await reqJson(baseUrl, 'GET', '/api/auth/captcha');
    assert.equal(capRes.status, 200);
    const answer = solveSvgCaptcha(capRes.body.data.svg);

    const credRes = await reqJson(baseUrl, 'POST', '/api/auth/login-credentials', {
      userId: 'MC2627110002',
      password: 'Manager@2026!',
    });
    assert.equal(credRes.status, 200);

    const verifyCapRes = await reqJson(baseUrl, 'POST', '/api/auth/verify-captcha', {
      challengeId: credRes.body.data.challengeId,
      captchaId: capRes.body.data.challengeId,
      captchaAnswer: answer,
    });
    assert.equal(verifyCapRes.status, 200);
    assert.match(capturedOtp, /^\d{6}$/);

    const verifyOtpRes = await reqJson(baseUrl, 'POST', '/api/auth/verify-sms-otp', {
      challengeId: verifyCapRes.body.data.challengeId,
      otp: capturedOtp,
    });
    assert.equal(verifyOtpRes.status, 200);
    assert.equal(verifyOtpRes.body.data.nextStep, 'TOTP');
    assert.ok(verifyOtpRes.body.data.challengeId?.startsWith('ch3.'));
    assert.ok(verifyOtpRes.body.data.manualSecret);

    const mgrTotp = new OTPAuth.TOTP({
      issuer: 'MUN COMPUTER',
      label: String(verifyOtpRes.body.data.accountLabel || 'MC2627110002'),
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(String(verifyOtpRes.body.data.manualSecret)),
    });
    const mgrUser = store.findUserByUserId('MC2627110002');
    if (mgrUser) mgrUser.lastTotpStepUsed = undefined;

    const verifyTotpRes = await reqJson(baseUrl, 'POST', '/api/auth/verify-totp', {
      challengeId: verifyOtpRes.body.data.challengeId,
      code: mgrTotp.generate(),
    });
    assert.equal(verifyTotpRes.status, 200);
    assert.ok(verifyTotpRes.body.data.accessToken);

    const meRes = await reqJson(baseUrl, 'GET', '/api/auth/me', undefined, {
      Authorization: `Bearer ${verifyTotpRes.body.data.accessToken}`,
    });
    assert.equal(meRes.status, 200);
    assert.equal(meRes.body.data.user.userId, 'MC2627110002');
  } finally {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test('16 (Fix 1). Cleanup coordinator throttles per interval, blocks concurrent duplicate queries, caps at 25 docs, and survives cleanup errors', async () => {
  let queryCount = 0;
  let deleteCount = 0;
  let shouldThrowOnCleanup = false;
  let releaseQuery!: () => void;
  let queryStarted = false;

  const docsMap = new Map<string, Record<string, unknown>>();
  const start = 1_700_000_000_000;
  for (let i = 0; i < 40; i += 1) {
    docsMap.set(`expired_${i}`, { expiresAtMs: start - 1000 });
  }

  const fakeDb = {
    collection: (name: string) => {
      assert.equal(name, 'auth_rate_limits');
      return {
        doc: (id: string) => ({ id, path: `${name}/${id}` }),
        where: (_field: string, _op: string, val: unknown) => ({
          limit: (n: number) => ({
            get: async () => {
              queryCount += 1;
              if (shouldThrowOnCleanup) {
                throw new Error('Simulated cleanup query failure');
              }
              if (!queryStarted) {
                queryStarted = true;
                await new Promise<void>((r) => {
                  releaseQuery = r;
                });
              }
              const matched: Array<{ ref: { delete: () => Promise<void> } }> = [];
              for (const [docId, docVal] of docsMap.entries()) {
                if (typeof docVal.expiresAtMs === 'number' && typeof val === 'number' && docVal.expiresAtMs <= val) {
                  matched.push({
                    ref: {
                      delete: async () => {
                        deleteCount += 1;
                        docsMap.delete(docId);
                      },
                    },
                  });
                  if (matched.length >= n) break;
                }
              }
              return { docs: matched };
            },
          }),
        }),
      };
    },
    runTransaction: async <T>(
      fn: (tx: {
        get: (ref: { id: string }) => Promise<{ exists: boolean; data: () => Record<string, unknown> | undefined }>;
        set: (ref: { id: string }, data: Record<string, unknown>) => void;
      }) => Promise<T>
    ): Promise<T> => {
      const staged = new Map<string, Record<string, unknown>>();
      const out = await fn({
        get: async (ref) => {
          const val = docsMap.get(ref.id);
          return { exists: val !== undefined, data: () => (val ? { ...val } : undefined) };
        },
        set: (ref, data) => {
          staged.set(ref.id, { ...data });
        },
      });
      for (const [k, v] of staged.entries()) {
        docsMap.set(k, v);
      }
      return out;
    },
  };

  // Use two separate FirestoreRateLimitBackend instances sharing one runtime FirestoreCleanupCoordinator
  const coordinator = new FirestoreCleanupCoordinator(60_000, 25);
  const backend1 = new FirestoreRateLimitBackend(async () => fakeDb as unknown as Firestore, {
    cleanupCoordinator: coordinator,
  });
  const backend2 = new FirestoreRateLimitBackend(async () => fakeDb as unknown as Firestore, {
    cleanupCoordinator: coordinator,
  });

  // First request triggers exactly one in-flight cleanup query; concurrent/subsequent requests within interval do NOT
  await backend1.consume({ scope: 'auth_login', identity: 'ip:1.1.1.1', limit: 100, windowMs: 60_000, nowMs: start });
  for (let i = 0; i < 8; i += 1) {
    await (i % 2 === 0 ? backend1 : backend2).consume({
      scope: 'auth_login',
      identity: `ip:1.1.1.${i + 2}`,
      limit: 100,
      windowMs: 60_000,
      nowMs: start + i * 100,
    });
  }
  // Even if time jumped past interval while first cleanup was still in flight, duplicate concurrent cleanup must be blocked
  await backend2.consume({
    scope: 'auth_login',
    identity: 'ip:1.1.1.99',
    limit: 100,
    windowMs: 60_000,
    nowMs: start + 120_000,
  });
  assert.equal(queryCount, 1);

  releaseQuery();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(deleteCount, 25, 'Cleanup batch must be strictly capped at 25 expired docs');

  // After interval elapses from lastCleanupAtMs (start), next consume triggers a second cleanup cleanly
  await backend1.consume({
    scope: 'auth_login',
    identity: 'ip:1.1.1.200',
    limit: 100,
    windowMs: 60_000,
    nowMs: start + 65_000,
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(queryCount, 2);
  assert.equal(deleteCount, 40);

  // Cleanup errors must never disable or fail the rate limiter
  shouldThrowOnCleanup = true;
  const okAfterErr = await backend1.consume({
    scope: 'auth_login',
    identity: 'ip:1.1.1.201',
    limit: 100,
    windowMs: 60_000,
    nowMs: start + 130_000,
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(okAfterErr.allowed, true);
  assert.equal(queryCount, 3);

  // Verify resolveActiveRateLimitBackend reuses a singleton backend across calls in production
  const prevNodeEnv = process.env.NODE_ENV;
  try {
    resetGlobalMemoryRateLimiterForTests();
    setFirestoreTestAdapter(fakeDb as unknown as Firestore);
    process.env.NODE_ENV = 'production';
    const r1 = resolveActiveRateLimitBackend();
    const r2 = resolveActiveRateLimitBackend();
    assert.ok(r1);
    assert.equal(r1, r2, 'resolveActiveRateLimitBackend must reuse singleton Firestore backend per runtime');
  } finally {
    setFirestoreTestAdapter(null);
    process.env.NODE_ENV = prevNodeEnv;
    resetGlobalMemoryRateLimiterForTests();
  }
});

test('17 (Fix 2). Public appointment OTP verify enforces distributed 429, stricter unverified fallback, 503 outage, and preserves validation', async () => {
  const originalEnv = { ...process.env };
  const mockFs = new TransactionalMockFirestore();
  const backendA = new FirestoreRateLimitBackend(async () => mockFs as unknown as Firestore);
  const backendB = new FirestoreRateLimitBackend(async () => mockFs as unknown as Firestore);

  const appA = createApp(new SecurityStore(), {
    enableRateLimit: true,
    phase03Store: new Phase03Store(),
    erpStore: new ErpStore(new SecurityStore(), new Phase03Store()),
    rateLimitBackend: backendA,
  });
  const appB = createApp(new SecurityStore(), {
    enableRateLimit: true,
    phase03Store: new Phase03Store(),
    erpStore: new ErpStore(new SecurityStore(), new Phase03Store()),
    rateLimitBackend: backendB,
  });
  const srvA = http.createServer(appA);
  const srvB = http.createServer(appB);
  await new Promise<void>((r) => srvA.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => srvB.listen(0, '127.0.0.1', r));
  const urlA = `http://127.0.0.1:${(srvA.address() as AddressInfo).port}`;
  const urlB = `http://127.0.0.1:${(srvB.address() as AddressInfo).port}`;

  try {
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    const verifyPolicy = resolveRateLimitPolicies().public_appointment_otp_verify;

    // Cross-instance enforcement ignoring spoofed X-Forwarded-For headers
    for (let i = 0; i < verifyPolicy.maxRequests; i += 1) {
      const target = i % 2 === 0 ? urlA : urlB;
      const res = await reqJson(
        target,
        'POST',
        '/api/public/appointments/otp/verify',
        {
          challengeId: `aptotp_guess_${i}`,
          bookingSessionId: 'pub_session_guess',
          mobile: '9832112233',
          otp: '123456',
        },
        { 'X-Forwarded-For': `198.51.100.${i + 1}` }
      );
      assert.equal(res.status, 400);
    }

    const blockedAcross = await reqJson(
      urlB,
      'POST',
      '/api/public/appointments/otp/verify',
      {
        challengeId: 'aptotp_guess_final',
        bookingSessionId: 'pub_session_guess',
        mobile: '9832112233',
        otp: '123456',
      },
      { 'X-Forwarded-For': '203.0.113.249' }
    );
    assert.equal(blockedAcross.status, 429);
    assert.equal(blockedAcross.body.success, false);
    assert.ok(blockedAcross.headers.get('retry-after'));

    // Unverified fallback IP applies tighter cap (unverifiedFallbackMax = 8) under Vercel missing-header mode
    process.env.VERCEL = '1';
    for (let i = 0; i < verifyPolicy.unverifiedFallbackMax!; i += 1) {
      const r = await reqJson(urlA, 'POST', '/api/public/appointments/otp/verify', {
        challengeId: `aptotp_unv_${i}`,
        bookingSessionId: 'pub_session_unv',
        mobile: '9832112233',
        otp: '123456',
      });
      assert.equal(r.status, 400);
    }
    const unverifiedBlocked = await reqJson(urlB, 'POST', '/api/public/appointments/otp/verify', {
      challengeId: 'aptotp_unv_over',
      bookingSessionId: 'pub_session_unv',
      mobile: '9832112233',
      otp: '123456',
    });
    assert.equal(unverifiedBlocked.status, 429);
    assert.equal(unverifiedBlocked.headers.get('x-ratelimit-limit'), String(verifyPolicy.unverifiedFallbackMax));
  } finally {
    process.env = originalEnv;
    await new Promise<void>((r) => srvA.close(() => r()));
    await new Promise<void>((r) => srvB.close(() => r()));
  }

  // Storage outage on public appointment otp verify fails closed with 503 + Retry-After
  const outageApp = createApp(new SecurityStore(), {
    enableRateLimit: true,
    rateLimitBackend: {
      name: 'outage',
      async consume() {
        throw new Error('Firestore unreachable');
      },
    },
  });
  const outageSrv = http.createServer(outageApp);
  await new Promise<void>((r) => outageSrv.listen(0, '127.0.0.1', r));
  const outageUrl = `http://127.0.0.1:${(outageSrv.address() as AddressInfo).port}`;
  try {
    const res = await reqJson(outageUrl, 'POST', '/api/public/appointments/otp/verify', {
      challengeId: 'aptotp_x',
      bookingSessionId: 'pub_session_x',
      mobile: '9832112233',
      otp: '123456',
    });
    assert.equal(res.status, 503);
    assert.ok(res.headers.get('retry-after'));
  } finally {
    await new Promise<void>((r) => outageSrv.close(() => r()));
  }
});

test('18 (Fixes 3-5). Sensitive OTP dispatch, change-password, reset-authenticator & session revoke enforce isolated 429 limits and preserve authorization', async () => {
  const originalEnv = { ...process.env };
  const mockFs = new TransactionalMockFirestore();
  const sharedBackend = new FirestoreRateLimitBackend(async () => mockFs as unknown as Firestore);
  const store = new SecurityStore();
  const app = createApp(store, {
    enableRateLimit: true,
    maxAuthRequestsPerMinute: 3,
    rateLimitBackend: sharedBackend,
  });
  const srv = http.createServer(app);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

  try {
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    process.env.ALLOW_SANDBOX_OTP = 'true';

    const adminLogin = await performFourLayerLogin(baseUrl, store, 'MC2627110001', '8101352105');
    const staff = seedLegacyTestUser(store, {
      role: 'STAFF',
      fullName: 'Step5 Staff',
      mobile: '+919800009595',
      password: 'StaffStrong@2026!',
    });
    const staffLogin = await performFourLayerLogin(baseUrl, store, staff.userId, staff.password);

    const cookieStr = (jar: Record<string, string>) =>
      Object.entries(jar)
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
        .join('; ');
    const authHeaders = (jar: Record<string, string>) => ({
      Cookie: cookieStr(jar),
      ...(jar.mun_csrf ? { 'X-CSRF-Token': jar.mun_csrf } : {}),
    });

    // Unauthenticated sensitive-challenge stays 401 before rate limit hits (slot 1/3)
    const unauthOtp = await reqJson(baseUrl, 'POST', '/api/v1/security/otp/sensitive-challenge', {
      channel: 'EMAIL',
    });
    assert.equal(unauthOtp.status, 401);

    // Slots 2/3 and 3/3 pass auth, slot 4 returns 429
    for (let i = 0; i < 2; i += 1) {
      const otpOk = await reqJson(
        baseUrl,
        'POST',
        '/api/v1/security/otp/sensitive-challenge',
        { channel: 'EMAIL' },
        authHeaders(adminLogin.cookies)
      );
      assert.notEqual(otpOk.status, 429);
    }
    const otpBlocked = await reqJson(
      baseUrl,
      'POST',
      '/api/v1/security/otp/sensitive-challenge',
      { channel: 'EMAIL' },
      authHeaders(adminLogin.cookies)
    );
    assert.equal(otpBlocked.status, 429);
    assert.ok(otpBlocked.headers.get('retry-after'));

    // Fix 4: /api/users/:id/change-password preserves ownership 403 (slot 2/3 since adminLogin first-login used 1/3),
    // checks wrong password 401 (slot 3/3), and blocks 4th request with 429
    const wrongOwnerPwd = await reqJson(
      baseUrl,
      'POST',
      '/api/users/MC2627110001/change-password',
      {
        currentPassword: 'WrongOrAnyPassword#1',
        newPassword: 'BrandNewStrong@2027',
        confirmPassword: 'BrandNewStrong@2027',
      },
      authHeaders(staffLogin.cookies)
    );
    assert.equal(wrongOwnerPwd.status, 403);

    const badSelfPwd = await reqJson(
      baseUrl,
      'POST',
      `/api/users/${staff.userId}/change-password`,
      {
        currentPassword: 'WrongPassword#123',
        newPassword: 'BrandNewStrong@2027',
        confirmPassword: 'BrandNewStrong@2027',
      },
      authHeaders(staffLogin.cookies)
    );
    assert.equal(badSelfPwd.status, 401);

    const pwdBlocked = await reqJson(
      baseUrl,
      'POST',
      `/api/users/${staff.userId}/change-password`,
      {
        currentPassword: staff.password,
        newPassword: 'BrandNewStrong@2027',
        confirmPassword: 'BrandNewStrong@2027',
      },
      authHeaders(staffLogin.cookies)
    );
    assert.equal(pwdBlocked.status, 429);

    // Fix 4 (unverified fallback): default policy applies tighter unverifiedFallbackMax (5 vs 10)
    const defaultPwdPolicy = resolveRateLimitPolicies().auth_change_password;
    assert.equal(defaultPwdPolicy.maxRequests, 10);
    assert.equal(defaultPwdPolicy.unverifiedFallbackMax, 5);
    const unverifiedMem = new BoundedMemoryRateLimitBackend();
    for (let i = 0; i < 5; i += 1) {
      const dec = await evaluateRequestRateLimit({
        req: makeMockReq({}),
        policy: defaultPwdPolicy,
        backend: unverifiedMem,
      });
      assert.equal(dec.allowed, true);
      assert.equal(dec.limit, 5);
    }
    const unverifiedPwdOver = await evaluateRequestRateLimit({
      req: makeMockReq({}),
      policy: defaultPwdPolicy,
      backend: unverifiedMem,
    });
    assert.equal(unverifiedPwdOver.allowed, false);

    // Fix 5a (auth check before admin reset revokes staff session): reset-authenticator preserves non-admin 403
    const staffResetAttempt = await reqJson(
      baseUrl,
      'POST',
      `/api/auth/admin/reset-authenticator/${staff.userId}`,
      {},
      authHeaders(staffLogin.cookies)
    );
    assert.equal(staffResetAttempt.status, 403);

    // Fix 5b: sessions/:id/revoke preserves ownership 403 and has an independent scope from reset-authenticator
    const staffRevokeAdminSess = await reqJson(
      baseUrl,
      'POST',
      `/api/auth/sessions/${encodeURIComponent(adminLogin.session.id)}/revoke`,
      {},
      authHeaders(staffLogin.cookies)
    );
    assert.ok(staffRevokeAdminSess.status === 403 || staffRevokeAdminSess.status === 404);

    for (let i = 0; i < 2; i += 1) {
      const staffRevokeMissing = await reqJson(
        baseUrl,
        'POST',
        '/api/auth/sessions/nonexistent_sess_id/revoke',
        {},
        authHeaders(staffLogin.cookies)
      );
      assert.equal(staffRevokeMissing.status, 404);
    }

    const revokeBlocked = await reqJson(
      baseUrl,
      'POST',
      '/api/auth/sessions/nonexistent_sess_id/revoke',
      {},
      authHeaders(staffLogin.cookies)
    );
    assert.equal(revokeBlocked.status, 429);

    // Finish Fix 5a: Admin resets staff authenticator (slots 2/3 & 3/3) then slot 4 returns 429
    for (let i = 0; i < 2; i += 1) {
      const adminResetOk = await reqJson(
        baseUrl,
        'POST',
        `/api/auth/admin/reset-authenticator/${staff.userId}`,
        {},
        authHeaders(adminLogin.cookies)
      );
      assert.equal(adminResetOk.status, 200);
    }

    const adminResetBlocked = await reqJson(
      baseUrl,
      'POST',
      `/api/auth/admin/reset-authenticator/${staff.userId}`,
      {},
      authHeaders(adminLogin.cookies)
    );
    assert.equal(adminResetBlocked.status, 429);
  } finally {
    process.env = originalEnv;
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('19 (Fix 6 & missing edge cases). Firestore init/transaction timeouts fail closed with 503 + Retry-After, emit no unhandled rejections, vercelHandler outage returns 503, and multi-hop proxies work', async () => {
  const originalEnv = { ...process.env };
  const prevOverride = (globalThis as Record<string, unknown>).__munRateLimitBackendOverride;
  let unhandledCount = 0;
  const onUnhandled = () => {
    unhandledCount += 1;
  };
  process.on('unhandledRejection', onUnhandled);

  try {
    // 1. Hanging getFirestoreFn() (that later rejects after timeout) triggers timeout -> 503 with ZERO unhandled rejections
    const hangingInitBackend = new FirestoreRateLimitBackend(
      () =>
        new Promise<Firestore | null>((_resolve, reject) => {
          setTimeout(() => reject(new Error('Late init rejection after timeout')), 80);
        }),
      { opTimeoutMs: 25 }
    );
    const initDecision = await evaluateRequestRateLimit({
      req: makeMockReq({}, '198.51.100.40'),
      policy: resolveRateLimitPolicies().auth_login_credentials,
      backend: hangingInitBackend,
    });
    assert.equal(initDecision.allowed, false);
    assert.equal(initDecision.unavailable, true);

    // 2. Hanging db.runTransaction() (that later rejects after timeout) triggers timeout -> 503 with ZERO unhandled rejections
    const hangingTxBackend = new FirestoreRateLimitBackend(
      async () =>
        ({
          collection: () => ({ doc: () => ({ id: 'rl_test' }) }),
          runTransaction: () =>
            new Promise((_resolve, reject) => {
              setTimeout(() => reject(new Error('Late tx rejection after timeout')), 80);
            }),
        }) as unknown as Firestore,
      { opTimeoutMs: 25 }
    );
    const txDecision = await evaluateRequestRateLimit({
      req: makeMockReq({}, '198.51.100.41'),
      policy: resolveRateLimitPolicies().auth_login_credentials,
      backend: hangingTxBackend,
    });
    assert.equal(txDecision.allowed, false);
    assert.equal(txDecision.unavailable, true);

    // Wait past late rejection timers and assert zero unhandledRejection events
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(unhandledCount, 0, 'Timed-out Firestore promises must never trigger unhandledRejection');

    // 3. Vercel CAPTCHA fast-path returns 503 + Retry-After when backend times out / fails without booting Express
    (globalThis as Record<string, unknown>).__munApp = undefined;
    process.env.NODE_ENV = 'production';
    process.env.VERCEL = '1';
    setGlobalRateLimitBackendForTests(hangingInitBackend);

    const { default: serverlessHandler } = await import('../api/index.js');
    const vSrv = http.createServer((req, res) => {
      void serverlessHandler(req, res);
    });
    await new Promise<void>((r) => vSrv.listen(0, '127.0.0.1', r));
    const vUrl = `http://127.0.0.1:${(vSrv.address() as AddressInfo).port}`;
    try {
      const cap503 = await reqJson(vUrl, 'GET', '/api/index?__path=/api/auth/captcha', undefined, {
        'x-vercel-forwarded-for': '203.0.113.77',
        'x-real-ip': '203.0.113.77',
        'x-forwarded-for': '203.0.113.77',
      });
      assert.equal(cap503.status, 503);
      assert.equal(cap503.body.success, false);
      assert.ok(cap503.headers.get('retry-after'));
      assert.equal((globalThis as Record<string, unknown>).__munApp, undefined);
    } finally {
      await new Promise<void>((r) => vSrv.close(() => r()));
    }

    // 4. Multi-hop TRUSTED_PROXY_IPS strips multiple rightmost trusted proxies safely
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    process.env.TRUSTED_PROXY_IPS = '10.0.0.5, 10.0.0.6';
    const multiHopReq = makeMockReq(
      { 'x-forwarded-for': '1.2.3.4, 198.51.100.91, 10.0.0.5, 10.0.0.6' },
      '10.0.0.6'
    );
    const multiHopInfo = extractClientIp(multiHopReq);
    assert.equal(multiHopInfo.ip, '198.51.100.91');
    assert.equal(multiHopInfo.verified, true);
    assert.equal(multiHopInfo.source, 'trusted-proxy-forwarded-for');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    setGlobalRateLimitBackendForTests(prevOverride as RateLimitBackend | undefined);
    process.env = originalEnv;
  }
});

test('20 (Phase 1 Proxy Hardening). Adversarial forged/conflicting/array headers fail closed, non-Vercel ignores x-vercel-*, and rate-limit scopes resist IP rotation', async () => {
  const originalEnv = { ...process.env };
  try {
    // 1. Vercel runtime detection rules
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    delete process.env.TRUSTED_PROXY_IPS;
    assert.equal(isVercelRuntimeEnv(), false);

    process.env.VERCEL = '0';
    assert.equal(isVercelRuntimeEnv(), false);
    process.env.VERCEL = 'false';
    assert.equal(isVercelRuntimeEnv(), false);
    process.env.VERCEL = '1';
    assert.equal(isVercelRuntimeEnv(), true);
    delete process.env.VERCEL;
    process.env.VERCEL_ENV = 'production';
    assert.equal(isVercelRuntimeEnv(), true);
    process.env.VERCEL_ENV = 'preview';
    assert.equal(isVercelRuntimeEnv(), true);
    process.env.VERCEL_ENV = 'invalid_custom';
    assert.equal(isVercelRuntimeEnv(), false);
    delete process.env.VERCEL_ENV;

    // 2. Non-Vercel direct socket mode MUST ignore forged x-vercel-forwarded-for, x-real-ip, and x-forwarded-for
    const directForged = extractClientIp(
      makeMockReq(
        {
          'x-vercel-forwarded-for': '198.51.100.1',
          'x-real-ip': '198.51.100.1',
          'x-forwarded-for': '198.51.100.1',
        },
        '192.0.2.88'
      )
    );
    assert.equal(directForged.ip, '192.0.2.88');
    assert.equal(directForged.source, 'socket');
    assert.equal(directForged.verified, true);

    // 3. Trusted proxy allowlist MUST ignore forged x-vercel-forwarded-for and reject malformed rightmost hops
    process.env.TRUSTED_PROXY_IPS = '10.0.0.5';
    const proxyIgnoresVercelHdr = extractClientIp(
      makeMockReq(
        {
          'x-vercel-forwarded-for': '203.0.113.222',
          'x-forwarded-for': '198.51.100.77, 10.0.0.5',
        },
        '10.0.0.5'
      )
    );
    assert.equal(proxyIgnoresVercelHdr.ip, '198.51.100.77');
    assert.equal(proxyIgnoresVercelHdr.source, 'trusted-proxy-forwarded-for');

    const proxyMalformedRightHop = extractClientIp(
      makeMockReq(
        {
          'x-forwarded-for': '198.51.100.77, not-an-ip, 10.0.0.5',
        },
        '10.0.0.5'
      )
    );
    assert.equal(proxyMalformedRightHop.ip, 'unknown');
    assert.equal(proxyMalformedRightHop.verified, false);
    assert.equal(proxyMalformedRightHop.rateLimitIdentity, 'unverified:fallback');
    delete process.env.TRUSTED_PROXY_IPS;

    // 4. Vercel mode adversarial header checks
    process.env.VERCEL = '1';

    // 4a. Standalone forged x-vercel-forwarded-for (no corroborating x-real-ip / x-forwarded-for) fails closed
    const standaloneVff = extractClientIp(
      makeMockReq({ 'x-vercel-forwarded-for': '203.0.113.10' }, '127.0.0.1')
    );
    assert.equal(standaloneVff.verified, false);
    assert.equal(standaloneVff.rateLimitIdentity, 'unverified:fallback');

    // 4b. Standalone forged x-real-ip fails closed
    const standaloneRealIp = extractClientIp(
      makeMockReq({ 'x-real-ip': '203.0.113.11' }, '127.0.0.1')
    );
    assert.equal(standaloneRealIp.verified, false);
    assert.equal(standaloneRealIp.rateLimitIdentity, 'unverified:fallback');

    // 4c. Standalone forged/rotated x-forwarded-for fails closed
    const standaloneXff = extractClientIp(
      makeMockReq({ 'x-forwarded-for': '10.0.0.1, 203.0.113.12' }, '127.0.0.1')
    );
    assert.equal(standaloneXff.verified, false);
    assert.equal(standaloneXff.rateLimitIdentity, 'unverified:fallback');

    // 4d. Conflicting IP values across all three headers fail closed
    const allThreeConflict = extractClientIp(
      makeMockReq(
        {
          'x-vercel-forwarded-for': '198.51.100.1',
          'x-real-ip': '203.0.113.2',
          'x-forwarded-for': '192.0.2.3',
        },
        '127.0.0.1'
      )
    );
    assert.equal(allThreeConflict.verified, false);
    assert.equal(allThreeConflict.ip, 'unknown');
    assert.equal(allThreeConflict.rateLimitIdentity, 'unverified:fallback');

    // 4e. Conflicting comma chain in x-vercel-forwarded-for or x-forwarded-for fails closed
    const commaChainVff = extractClientIp(
      makeMockReq(
        {
          'x-vercel-forwarded-for': '198.51.100.1, 203.0.113.2',
          'x-real-ip': '203.0.113.2',
          'x-forwarded-for': '203.0.113.2',
        },
        '127.0.0.1'
      )
    );
    assert.equal(commaChainVff.verified, false);
    assert.equal(commaChainVff.rateLimitIdentity, 'unverified:fallback');

    // 4f. Private/loopback/metadata IPs rejected on Vercel (and socket loopback never becomes verified identity)
    assert.equal(isPublicRoutableIp('127.0.0.1'), false);
    assert.equal(isPublicRoutableIp('10.0.0.5'), false);
    assert.equal(isPublicRoutableIp('172.16.0.1'), false);
    assert.equal(isPublicRoutableIp('192.168.1.10'), false);
    assert.equal(isPublicRoutableIp('169.254.169.254'), false);
    assert.equal(isPublicRoutableIp('::1'), false);
    assert.equal(isPublicRoutableIp('fe80::1'), false);
    assert.equal(isPublicRoutableIp('198.51.100.44'), true);
    assert.equal(isPublicRoutableIp('2001:db8::1'), true);

    for (const badIp of ['127.0.0.1', '10.0.0.1', '192.168.1.1', '169.254.169.254', '::1', '0.0.0.0']) {
      const privRes = extractClientIp(
        makeMockReq(
          {
            'x-vercel-forwarded-for': badIp,
            'x-real-ip': badIp,
            'x-forwarded-for': badIp,
          },
          '10.0.0.99'
        )
      );
      assert.equal(privRes.verified, false, `Vercel mode must reject non-public IP ${badIp}`);
      assert.equal(privRes.rateLimitIdentity, 'unverified:fallback');
    }

    // 4g. Header arrays and duplicate header handling
    const conflictingArrays = extractClientIp(
      makeMockReq(
        {
          'x-vercel-forwarded-for': ['198.51.100.1', '203.0.113.2'],
          'x-real-ip': '203.0.113.2',
          'x-forwarded-for': '203.0.113.2',
        },
        '127.0.0.1'
      )
    );
    assert.equal(conflictingArrays.verified, false);
    assert.equal(conflictingArrays.rateLimitIdentity, 'unverified:fallback');

    const malformedArray = extractClientIp(
      makeMockReq(
        {
          'x-vercel-forwarded-for': ['203.0.113.5', 'not-an-ip'],
          'x-real-ip': '203.0.113.5',
        },
        '127.0.0.1'
      )
    );
    assert.equal(malformedArray.verified, false);

    const malformedVercelId = extractClientIp(
      makeMockReq(
        {
          'x-vercel-forwarded-for': '203.0.113.5',
          'x-real-ip': '203.0.113.5',
          'x-vercel-id': 'bom1::evil\r\nheader',
        },
        '127.0.0.1'
      )
    );
    assert.equal(malformedVercelId.verified, false);

    // Agreeing canonical duplicates (IPv4 vs ::ffff:IPv4) resolve cleanly to identical canonical IP
    const agreeingCanonical = extractClientIp(
      makeMockReq(
        {
          'x-vercel-forwarded-for': ['203.0.113.5', '::ffff:203.0.113.5'],
          'x-real-ip': '203.0.113.5',
          'x-forwarded-for': '[::ffff:203.0.113.5]:443',
          'x-vercel-id': 'bom1::iad1::ok-1',
        },
        '127.0.0.1'
      )
    );
    assert.equal(agreeingCanonical.verified, true);
    assert.equal(agreeingCanonical.ip, '203.0.113.5');
    assert.equal(agreeingCanonical.rateLimitIdentity, 'ip:203.0.113.5');

    // 5. End-to-end CAPTCHA, login, OTP, and public appointment 429 enforcement under forged/rotated headers
    const mockFs = new TransactionalMockFirestore();
    const sharedBackend = new FirestoreRateLimitBackend(async () => mockFs as unknown as Firestore);
    const store = new SecurityStore();
    const app = createApp(store, {
      enableRateLimit: true,
      phase03Store: new Phase03Store(),
      erpStore: new ErpStore(store, new Phase03Store()),
      rateLimitBackend: sharedBackend,
    });
    assert.equal(app.get('trust proxy'), false);

    const srv = http.createServer(app);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    try {
      const policies = resolveRateLimitPolicies();

      // Rotate forged/conflicting headers across requests — all collapse into unverified:fallback (tighter unverifiedFallbackMax)
      const rotateSpoofHeaders = (i: number): Record<string, string> => {
        if (i % 3 === 0) return { 'x-forwarded-for': `198.51.100.${i + 1}, 203.0.113.${i + 1}` };
        if (i % 3 === 1) return { 'x-real-ip': `198.51.100.${i + 2}` };
        return {
          'x-vercel-forwarded-for': `198.51.100.${i + 3}`,
          'x-real-ip': `203.0.113.${i + 4}`,
          'x-forwarded-for': `192.0.2.${i + 5}`,
        };
      };

      // Login credentials (unverifiedFallbackMax = 10)
      for (let i = 0; i < policies.auth_login_credentials.unverifiedFallbackMax!; i += 1) {
        const res = await reqJson(
          baseUrl,
          'POST',
          '/api/auth/login-credentials',
          { userId: 'UNKNOWN', password: 'WrongPassword#1' },
          rotateSpoofHeaders(i)
        );
        assert.equal(res.status, 401);
      }
      const loginBlocked = await reqJson(
        baseUrl,
        'POST',
        '/api/auth/login-credentials',
        { userId: 'UNKNOWN', password: 'WrongPassword#1' },
        { 'x-vercel-forwarded-for': '203.0.113.222' }
      );
      assert.equal(loginBlocked.status, 429);
      assert.equal(loginBlocked.headers.get('x-ratelimit-limit'), String(policies.auth_login_credentials.unverifiedFallbackMax));

      // OTP send (unverifiedFallbackMax = 5)
      for (let i = 0; i < policies.auth_otp_send.unverifiedFallbackMax!; i += 1) {
        const res = await reqJson(
          baseUrl,
          'POST',
          '/api/auth/send-otp',
          { challengeId: 'missing_ch' },
          rotateSpoofHeaders(i)
        );
        assert.notEqual(res.status, 429);
      }
      const otpBlocked = await reqJson(
        baseUrl,
        'POST',
        '/api/auth/send-otp',
        { challengeId: 'missing_ch' },
        { 'x-forwarded-for': '203.0.113.233' }
      );
      assert.equal(otpBlocked.status, 429);

      // CAPTCHA (unverifiedFallbackMax = 20)
      for (let i = 0; i < policies.captcha_fetch.unverifiedFallbackMax!; i += 1) {
        const res = await reqJson(baseUrl, 'GET', '/api/auth/captcha', undefined, rotateSpoofHeaders(i));
        assert.equal(res.status, 200);
      }
      const capBlocked = await reqJson(baseUrl, 'GET', '/api/auth/captcha', undefined, {
        'x-real-ip': '203.0.113.244',
      });
      assert.equal(capBlocked.status, 429);

      // Public appointment OTP send (unverifiedFallbackMax = 8)
      for (let i = 0; i < policies.public_appointment_otp.unverifiedFallbackMax!; i += 1) {
        const res = await reqJson(
          baseUrl,
          'POST',
          '/api/public/appointments/otp/send',
          { mobile: 'invalid', serviceId: '', bookingSessionId: '' },
          rotateSpoofHeaders(i)
        );
        assert.equal(res.status, 400);
      }
      const aptBlocked = await reqJson(
        baseUrl,
        'POST',
        '/api/public/appointments/otp/send',
        { mobile: 'invalid', serviceId: '', bookingSessionId: '' },
        { 'x-vercel-forwarded-for': '203.0.113.245', 'x-real-ip': '198.51.100.99' }
      );
      assert.equal(aptBlocked.status, 429);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  } finally {
    process.env = originalEnv;
  }
});
