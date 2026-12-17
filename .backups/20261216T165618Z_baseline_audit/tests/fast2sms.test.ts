import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import type { Firestore } from 'firebase-admin/firestore';
import { createApp } from '../server/app.js';
import {
  setFirestoreTestAdapter,
  syncUserRecordToFirebase,
} from '../server/firebaseAdminDb.js';
import { isDiskPersistenceEnabled } from '../server/persistence.js';
import { Phase03Store } from '../server/phase03Store.js';
import { SecurityStore } from '../server/securityStore.js';
import { issueTestCaptcha, performFourLayerLogin } from './testAuthHelper.js';
import {
  cleanFast2SmsApiKey,
  sendFast2SmsOtp,
  sendFast2SmsTemplateMessage,
  verifyFast2SmsApiKey,
} from '../server/fast2smsService.js';

function createFast2SmsMemoryFirestore(): Firestore {
  const cols = new Map<string, Map<string, Record<string, unknown>>>();
  const getCol = (name: string) => {
    let m = cols.get(name);
    if (!m) {
      m = new Map<string, Record<string, unknown>>();
      cols.set(name, m);
    }
    return m;
  };
  const makeSnap = (m: Map<string, Record<string, unknown>>) => {
    const entries = Array.from(m.entries());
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
      const m = getCol(name);
      return {
        doc: (id: string) => ({
          id,
          path: `${name}/${id}`,
          get: async () => {
            const d = m.get(id);
            return { exists: d !== undefined, id, data: () => (d ? { ...d } : undefined) };
          },
          set: async (data: Record<string, unknown>) => {
            m.set(id, { ...data });
          },
          delete: async () => {
            m.delete(id);
          },
        }),
        limit: () => ({ get: async () => makeSnap(m) }),
        orderBy: () => ({
          limit: () => ({ get: async () => makeSnap(m) }),
          get: async () => makeSnap(m),
        }),
        get: async () => makeSnap(m),
      };
    },
    batch: () => {
      const ops: Array<() => void> = [];
      return {
        set: (ref: { path?: string; id: string }, data: Record<string, unknown>) => {
          ops.push(() => {
            const col = (ref.path || '').split('/')[0];
            if (col) getCol(col).set(ref.id, { ...data });
          });
        },
        delete: (ref: { path?: string; id: string }) => {
          ops.push(() => {
            const col = (ref.path || '').split('/')[0];
            if (col) getCol(col).delete(ref.id);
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
          const val = col ? getCol(col).get(ref.id) : undefined;
          return { exists: val !== undefined, data: () => (val ? { ...val } : undefined) };
        },
        set: (ref, data) => {
          writes.push(() => {
            const col = (ref.path || '').split('/')[0];
            if (col) getCol(col).set(ref.id, { ...data });
          });
        },
      });
      for (const w of writes) w();
      return out;
    },
  } as unknown as Firestore;
}

test('Fast2SMS defaults to DLT route and sends sender_id, message=templateId, variables_values=otp, flash=0', async () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = { ...process.env };
  const calls: Array<{ url: string; body: any; headers: any }> = [];

  process.env.NODE_ENV = 'production';
  process.env.SESSION_SECRET = 'fast2sms-tpl-alias-test-secret-0123456789';
  process.env.ALLOW_SANDBOX_OTP = 'false';
  process.env.FAST2SMS_API_KEY = 'test-fast2sms-key';
  process.env.FAST2SMS_SENDER_ID = 'MUNCMP';
  process.env.FAST2SMS_TEMPLATE_ID = '178901';
  delete process.env.FAST2SMS_ROUTE;

  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(url),
      body: init?.body ? JSON.parse(String(init.body)) : null,
      headers: init?.headers,
    });
    return new Response(
      JSON.stringify({ return: true, request_id: 'req-dlt-001' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const res = await sendFast2SmsOtp({ mobile: '+91 9876543210', otp: '482910' });
    assert.equal(res.sent, true);
    assert.equal(res.sandboxMode, false);
    assert.equal(res.routeUsed, 'dlt');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.route, 'dlt');
    assert.equal(calls[0].body.sender_id, 'MUNCMP');
    assert.equal(calls[0].body.message, '178901');
    assert.equal(calls[0].body.variables_values, '482910');
    assert.equal(calls[0].body.flash, 0);
    assert.equal(calls[0].body.numbers, '9876543210');
  } finally {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  }
});

test('Fast2SMS automatically falls back from otp route to dlt on website verification rejection when templateId is configured', async () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = { ...process.env };
  const routesCalled: string[] = [];

  process.env.NODE_ENV = 'production';
  process.env.ALLOW_SANDBOX_OTP = 'false';
  process.env.FAST2SMS_API_KEY = 'test-fast2sms-key';
  process.env.FAST2SMS_ROUTE = 'otp';
  process.env.FAST2SMS_SENDER_ID = 'MUNCMP';
  process.env.FAST2SMS_TEMPLATE_ID = '178901';

  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const payload = init?.body ? JSON.parse(String(init.body)) : {};
    routesCalled.push(payload.route);

    if (payload.route === 'otp') {
      return new Response(
        JSON.stringify({
          return: false,
          message:
            'Before using OTP Message API, complete website verification. Visit OTP Message menu or use DLT SMS API.',
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response(
      JSON.stringify({ return: true, request_id: 'req-dlt-fallback-002' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const res = await sendFast2SmsOtp({ mobile: '9876543210', otp: '654321' });
    assert.equal(res.sent, true);
    assert.equal(res.routeUsed, 'dlt');
    assert.deepEqual(routesCalled, ['otp', 'dlt']);
  } finally {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  }
});

test('Fast2SMS production returns actionable DLT guidance when FAST2SMS_TEMPLATE_ID is missing', async () => {
  const originalEnv = { ...process.env };
  process.env.NODE_ENV = 'production';
  process.env.ALLOW_SANDBOX_OTP = 'false';
  process.env.FAST2SMS_API_KEY = 'test-fast2sms-key';
  process.env.FAST2SMS_SENDER_ID = 'MUNCMP';
  delete process.env.FAST2SMS_ROUTE;
  delete process.env.FAST2SMS_TEMPLATE_ID;

  try {
    const res = await sendFast2SmsOtp({ mobile: '9876543210', otp: '112233' });
    assert.equal(res.sent, false);
    assert.match(res.detail, /FAST2SMS_TEMPLATE_ID/);
  } finally {
    process.env = originalEnv;
  }
});

test('Phase03Store SMS gateway runtime config supplies encrypted secret, route, and DLT template ID', async () => {
  const { Phase03Store } = await import('../server/phase03Store.js');
  const originalFetch = globalThis.fetch;
  const originalEnv = { ...process.env };
  try {
    process.env.NODE_ENV = 'production';
    process.env.SESSION_SECRET = 'fast2sms-test-session-secret-0123456789';
    process.env.ALLOW_SANDBOX_OTP = 'false';
    delete process.env.FAST2SMS_API_KEY;
    delete process.env.FAST2SMS_TEMPLATE_ID;

    const p3 = new Phase03Store();
    p3.saveIntegrationCredential('SMS', 'runtime-encrypted-key');
    const sms = p3.apiIntegrations.find((i) => i.channel === 'SMS')!;
    sms.senderOrFrom = 'MUNCMP';
    sms.smsRoute = 'dlt';
    sms.dltTemplateId = '199887';

    let capturedBody: any = null;
    let capturedAuth = '';
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = init?.body ? JSON.parse(String(init.body)) : null;
      capturedAuth = (init?.headers as Record<string, string>)?.authorization || '';
      return new Response(
        JSON.stringify({ return: true, request_id: 'req-runtime-003' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const res = await sendFast2SmsOtp({
      mobile: '9876543210',
      otp: '778899',
      runtimeConfig: p3.getSmsGatewayConfig(),
    });
    assert.equal(res.sent, true);
    assert.equal(res.routeUsed, 'dlt');
    assert.equal(capturedAuth, 'runtime-encrypted-key');
    assert.equal(capturedBody.route, 'dlt');
    assert.equal(capturedBody.sender_id, 'MUNCMP');
    assert.equal(capturedBody.message, '199887');
    assert.equal(capturedBody.variables_values, '778899');
    assert.equal(capturedBody.flash, 0);
  } finally {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  }
});

test('Fast2SMS cleans Bearer/quotes from API key, normalizes homepage endpoint, and surfaces real errors in dev when key is configured', async () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = { ...process.env };
  process.env.NODE_ENV = 'development';
  delete process.env.ALLOW_SANDBOX_OTP;
  delete process.env.FAST2SMS_API_KEY;
  delete process.env.FAST2SMS_TEMPLATE_ID;

  assert.equal(cleanFast2SmsApiKey('  "Bearer abc123key"  '), 'abc123key');

  let calledUrl = '';
  let calledAuth = '';
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calledUrl = String(url);
    calledAuth = (init?.headers as Record<string, string>)?.authorization || '';
    return new Response(
      JSON.stringify({
        return: false,
        status_code: 412,
        message: 'Invalid Authentication, Check Authorization Key',
      }),
      { status: 400, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    // Missing template on default DLT route surfaces real error (not silent sandbox)
    const missingTpl = await sendFast2SmsOtp({
      mobile: '9876543210',
      otp: '112233',
      runtimeConfig: { apiKey: 'Bearer my-dev-key', route: 'dlt' },
    });
    assert.equal(missingTpl.sent, false);
    assert.equal(missingTpl.sandboxMode, false);
    assert.match(missingTpl.detail, /Quick SMS \(q\)/);

    // Quick SMS route calls normalized bulkV2 URL with cleaned key and surfaces real rejection
    const rejected = await sendFast2SmsOtp({
      mobile: '9876543210',
      otp: '112233',
      runtimeConfig: {
        apiKey: '"Bearer my-dev-key"',
        route: 'q',
        endpoint: 'https://www.fast2sms.com/',
      },
    });
    assert.equal(calledUrl, 'https://www.fast2sms.com/dev/bulkV2');
    assert.equal(calledAuth, 'my-dev-key');
    assert.equal(rejected.sent, false);
    assert.equal(rejected.sandboxMode, false);
    assert.match(rejected.detail, /Invalid Authentication/);
  } finally {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  }
});

test('verifyFast2SmsApiKey checks wallet balance and surfaces invalid key rejections', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (url: string | URL | Request) => {
      assert.equal(String(url), 'https://www.fast2sms.com/dev/wallet');
      return new Response(
        JSON.stringify({ return: true, wallet: '420.50', sms_count: 2102 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const okRes = await verifyFast2SmsApiKey('Bearer valid-wallet-key');
    assert.equal(okRes.ok, true);
    assert.equal(okRes.walletBalance, 420.5);
    assert.equal(okRes.smsCount, 2102);
    assert.match(okRes.detail, /420\.50/);

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ return: false, message: 'Invalid Authentication, Check Authorization Key' }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    const failRes = await verifyFast2SmsApiKey('bad-key');
    assert.equal(failRes.ok, false);
    assert.match(failRes.detail, /Invalid Authentication/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Fast2SMS API key, Quick SMS route, and test status persist across server restarts and send real login OTP', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mun-f2s-persist-'));
  const secPath = path.join(tmpDir, 'security-state.json');
  const erpPath = path.join(tmpDir, 'erp-state.json');
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;

  process.env.MUN_SECURITY_PERSISTENCE_PATH = secPath;
  process.env.MUN_PERSISTENCE_PATH = erpPath;
  delete process.env.FAST2SMS_API_KEY;
  delete process.env.SMS_API_KEY;
  delete process.env.FAST2SMS_TEMPLATE_ID;
  delete process.env.FAST2SMS_ROUTE;
  delete process.env.ALLOW_SANDBOX_OTP;

  const fast2smsCalls: Array<{ url: string; auth: string; body: any }> = [];
  const realFetch = originalFetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://www.fast2sms.com/')) {
      const authHeader = (init?.headers as Record<string, string>)?.authorization || '';
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : null;
      fast2smsCalls.push({ url, auth: authHeader, body: parsedBody });
      if (url.endsWith('/dev/wallet')) {
        return new Response(
          JSON.stringify({ return: true, wallet: '150.00', sms_count: 30 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ return: true, request_id: 'req-live-q-001' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return realFetch(input, init);
  }) as typeof fetch;

  let secSnap1: ReturnType<SecurityStore['exportAuthSnapshot']>;
  let intSnap1: ReturnType<Phase03Store['exportIntegrationsSnapshot']>;

  try {
    assert.equal(isDiskPersistenceEnabled(), false);
    // Boot #1: Admin logs in (sandbox mode before Fast2SMS is configured), saves Fast2SMS Quick SMS key, and tests connection
    const store1 = new SecurityStore();
    const phase03_1 = new Phase03Store();
    const app1 = createApp(store1, {
      phase03Store: phase03_1,
      enableRateLimit: false,
      enableReportScheduler: false,
      enableBackupScheduler: false,
    });
    const server1 = http.createServer(app1);
    await new Promise<void>((r) => server1.listen(0, '127.0.0.1', r));
    const base1 = `http://127.0.0.1:${(server1.address() as AddressInfo).port}`;

    try {
      const admin = await performFourLayerLogin(
        base1,
        store1,
        'MC2627110001',
        originalEnv.ADMIN_DEFAULT_PASSWORD || '8101352105'
      );

      const cookieHeader = Object.entries(admin.cookies)
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
        .join('; ');

      const putRes = await realFetch(`${base1}/api/integrations/SMS`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieHeader,
          'X-CSRF-Token': admin.cookies.mun_csrf,
        },
        body: JSON.stringify({
          providerName: 'Fast2SMS API Gateway',
          endpointOrHost: 'https://www.fast2sms.com/dev/bulkV2',
          senderOrFrom: 'MUNCMP',
          smsRoute: 'q',
          dltTemplateId: '',
          apiSecret: '  Bearer live-fast2sms-secret-999  ',
        }),
      });
      assert.equal(putRes.status, 200);

      const testRes = await realFetch(`${base1}/api/integrations/SMS/test`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieHeader,
          'X-CSRF-Token': admin.cookies.mun_csrf,
        },
        body: JSON.stringify({ testMobile: '+91 8101352105' }),
      });
      assert.equal(testRes.status, 200);
      const testJson = (await testRes.json()) as any;
      assert.equal(testJson.data.lastTestStatus, 'Connected');
      assert.equal(fast2smsCalls.length, 2);
      assert.equal(fast2smsCalls[0].url, 'https://www.fast2sms.com/dev/wallet');
      assert.equal(fast2smsCalls[0].auth, 'live-fast2sms-secret-999');
      assert.equal(fast2smsCalls[1].url, 'https://www.fast2sms.com/dev/bulkV2');
      assert.equal(fast2smsCalls[1].body.route, 'q');
      assert.equal(fast2smsCalls[1].body.numbers, '8101352105');

      secSnap1 = store1.exportAuthSnapshot();
      intSnap1 = phase03_1.exportIntegrationsSnapshot();
    } finally {
      await new Promise<void>((r) => server1.close(() => r()));
    }

    // Boot #2: Fresh server & stores hydrate Firestore snapshots (no disk JSON) and dispatch live OTP on Step 1 login
    const store2 = new SecurityStore();
    const phase03_2 = new Phase03Store();
    store2.hydrateAuthSnapshot(secSnap1!);
    phase03_2.hydrateIntegrationsSnapshot(intSnap1!);
    const app2 = createApp(store2, {
      phase03Store: phase03_2,
      enableRateLimit: false,
      enableReportScheduler: false,
      enableBackupScheduler: false,
    });
    const server2 = http.createServer(app2);
    await new Promise<void>((r) => server2.listen(0, '127.0.0.1', r));
    const base2 = `http://127.0.0.1:${(server2.address() as AddressInfo).port}`;

    try {
      const credRes = await realFetch(`${base2}/api/auth/login-credentials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: 'MC2627110001',
          password: `${originalEnv.ADMIN_DEFAULT_PASSWORD || '8101352105'}_Rotated#26`,
        }),
      });
      assert.equal(credRes.status, 200);
      const credJson = (await credRes.json()) as any;

      const cap = issueTestCaptcha(store2);
      const step1Res = await realFetch(`${base2}/api/auth/verify-captcha`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          challengeId: credJson.data.challengeId,
          captchaId: cap.id,
          captchaAnswer: cap.answer,
        }),
      });
      assert.equal(step1Res.status, 200);
      const step1Json = (await step1Res.json()) as any;
      assert.equal(step1Json.data.providerConfigured, true);
      assert.equal(step1Json.data.deliveryStatus, 'DELIVERED');
      assert.equal(step1Json.data.sandboxOtpPreview, undefined);
      assert.equal(fast2smsCalls.length, 3);
      assert.equal(fast2smsCalls[2].auth, 'live-fast2sms-secret-999');
      assert.equal(fast2smsCalls[2].body.route, 'q');
    } finally {
      await new Promise<void>((r) => server2.close(() => r()));
    }
  } finally {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Unconfigured Fast2SMS strictly blocks sandbox OTP in production (even if ALLOW_SANDBOX_OTP=true), allows dev bootstrap unless ALLOW_SANDBOX_OTP=false, and Test Connection auto-saves validated credentials', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mun-f2s-prod-'));
  const secPath = path.join(tmpDir, 'security-state.json');
  const erpPath = path.join(tmpDir, 'erp-state.json');
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;

  process.env.NODE_ENV = 'production';
  process.env.MUN_SECURITY_PERSISTENCE_PATH = secPath;
  process.env.MUN_PERSISTENCE_PATH = erpPath;
  delete process.env.FAST2SMS_API_KEY;
  delete process.env.SMS_API_KEY;
  delete process.env.ALLOW_SANDBOX_OTP;

  try {
    // 1. In production without any API key, sandbox OTP bypass is ALWAYS disabled (unset or ALLOW_SANDBOX_OTP=true)
    const prodBlockedRes = await sendFast2SmsOtp({ mobile: '9876543210', otp: '135790' });
    assert.equal(prodBlockedRes.sent, false);
    assert.equal(prodBlockedRes.providerConfigured, false);
    assert.equal(prodBlockedRes.sandboxMode, false);
    assert.equal(prodBlockedRes.sandboxOtpPreview, undefined);
    assert.match(prodBlockedRes.detail, /FAST2SMS_API_KEY/);

    process.env.ALLOW_SANDBOX_OTP = 'true';
    const prodOverrideBlockedRes = await sendFast2SmsOtp({ mobile: '9876543210', otp: '135790' });
    assert.equal(prodOverrideBlockedRes.sent, false);
    assert.equal(prodOverrideBlockedRes.sandboxMode, false);
    assert.equal(prodOverrideBlockedRes.sandboxOtpPreview, undefined);

    // 2. In non-production development mode, bootstrap OTP works unless ALLOW_SANDBOX_OTP=false
    process.env.NODE_ENV = 'development';
    delete process.env.ALLOW_SANDBOX_OTP;
    const devBootstrapRes = await sendFast2SmsOtp({ mobile: '9876543210', otp: '135790' });
    assert.equal(devBootstrapRes.sent, true);
    assert.equal(devBootstrapRes.providerConfigured, false);
    assert.equal(devBootstrapRes.sandboxMode, true);
    assert.equal(devBootstrapRes.sandboxOtpPreview, '135790');

    process.env.ALLOW_SANDBOX_OTP = 'false';
    const strictRes = await sendFast2SmsOtp({ mobile: '9876543210', otp: '135790' });
    assert.equal(strictRes.sent, false);
    assert.match(strictRes.detail, /FAST2SMS_API_KEY/);

    // 3. Test Connection with a valid unsaved key auto-saves & persists it across restart into production
    delete process.env.ALLOW_SANDBOX_OTP;
    const realFetch = originalFetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://www.fast2sms.com/')) {
        if (url.endsWith('/dev/wallet')) {
          return new Response(
            JSON.stringify({ return: true, wallet: '250.00', sms_count: 50 }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({ return: true, request_id: 'req-prod-autosave-001' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return realFetch(input, init);
    }) as typeof fetch;

    setFirestoreTestAdapter(createFast2SmsMemoryFirestore());
    process.env.SESSION_SECRET = 'fast2sms-test-prod-boot2-secret-0123456789';
    const store1 = new SecurityStore();
    const phase03_1 = new Phase03Store();
    const app1 = createApp(store1, {
      phase03Store: phase03_1,
      enableRateLimit: false,
      enableReportScheduler: false,
      enableBackupScheduler: false,
    });
    const server1 = http.createServer(app1);
    await new Promise<void>((r) => server1.listen(0, '127.0.0.1', r));
    const base1 = `http://127.0.0.1:${(server1.address() as AddressInfo).port}`;
    let secSnap2: ReturnType<SecurityStore['exportAuthSnapshot']>;
    let intSnap2: ReturnType<Phase03Store['exportIntegrationsSnapshot']>;

    try {
      const admin = await performFourLayerLogin(
        base1,
        store1,
        'MC2627110001',
        originalEnv.ADMIN_DEFAULT_PASSWORD || '8101352105'
      );
      const cookieHeader = Object.entries(admin.cookies)
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
        .join('; ');

      const testOnlyRes = await realFetch(`${base1}/api/integrations/SMS/test`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieHeader,
          'X-CSRF-Token': admin.cookies.mun_csrf,
        },
        body: JSON.stringify({
          endpointOrHost: 'https://www.fast2sms.com/dev/bulkV2',
          senderOrFrom: 'MUNCMP',
          smsRoute: 'q',
          apiSecret: 'tested-only-secret-key',
          testMobile: '8101352105',
        }),
      });
      assert.equal(testOnlyRes.status, 200);
      const testOnlyJson = (await testOnlyRes.json()) as any;
      assert.equal(testOnlyJson.data.hasSecret, true);
      assert.equal(testOnlyJson.data.isConfigured, true);
      assert.equal(testOnlyJson.data.smsRoute, 'q');

      secSnap2 = store1.exportAuthSnapshot();
      intSnap2 = phase03_1.exportIntegrationsSnapshot();
    } finally {
      await new Promise<void>((r) => server1.close(() => r()));
    }

    // Boot #2 verifies in production mode (backed by authoritative Firestore adapter) that the key saved by Test Connection is active for live OTP
    process.env.NODE_ENV = 'production';
    process.env.SESSION_SECRET = 'fast2sms-test-prod-boot2-secret-0123456789';
    const store2 = new SecurityStore();
    const phase03_2 = new Phase03Store();
    store2.hydrateAuthSnapshot(secSnap2!);
    phase03_2.hydrateIntegrationsSnapshot(intSnap2!);
    for (const u of store2.users) {
      await syncUserRecordToFirebase(u);
    }
    const app2 = createApp(store2, {
      phase03Store: phase03_2,
      enableRateLimit: false,
      enableReportScheduler: false,
      enableBackupScheduler: false,
    });
    const server2 = http.createServer(app2);
    await new Promise<void>((r) => server2.listen(0, '127.0.0.1', r));
    const base2 = `http://127.0.0.1:${(server2.address() as AddressInfo).port}`;
    try {
      const credRes = await realFetch(`${base2}/api/auth/login-credentials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: 'MC2627110001',
          password: `${originalEnv.ADMIN_DEFAULT_PASSWORD || '8101352105'}_Rotated#26`,
        }),
      });
      assert.equal(credRes.status, 200);
      const credJson = (await credRes.json()) as any;

      const cap = issueTestCaptcha(store2);
      const step1 = await realFetch(`${base2}/api/auth/verify-captcha`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          challengeId: credJson.data.challengeId,
          captchaId: cap.id,
          captchaAnswer: cap.answer,
        }),
      });
      assert.equal(step1.status, 200);
      const step1Json = (await step1.json()) as any;
      assert.equal(step1Json.data.providerConfigured, true);
      assert.equal(step1Json.data.deliveryStatus, 'DELIVERED');
      assert.equal(step1Json.data.sandboxOtpPreview, undefined);
    } finally {
      await new Promise<void>((r) => server2.close(() => r()));
    }
  } finally {
    setFirestoreTestAdapter(null);
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Server ignores VITE_FAST2SMS_* browser env vars and does not expose hardcoded default SMS secrets', async () => {
  const originalEnv = { ...process.env };
  process.env.NODE_ENV = 'production';
  process.env.ALLOW_SANDBOX_OTP = 'false';
  delete process.env.FAST2SMS_API_KEY;
  delete process.env.SMS_API_KEY;
  delete process.env.FAST2SMS_TEMPLATE_ID;
  delete process.env.FAST2SMS_ROUTE;
  process.env.VITE_FAST2SMS_API_KEY = 'vite-fallback-key-123';
  process.env.VITE_FAST2SMS_TEMPLATE_ID = '232252';

  try {
    const { getDefaultFast2SmsGatewayConfig } = await import('../server/smsDefaults.js');
    assert.equal(getDefaultFast2SmsGatewayConfig(), null);
    assert.equal(getDefaultFast2SmsGatewayConfig({ includeInTests: true }), null);

    const { Phase03Store } = await import('../server/phase03Store.js');
    const p3 = new Phase03Store();
    const cfg = p3.getSmsGatewayConfig();
    assert.equal(cfg.apiKey, undefined);

    const res = await sendFast2SmsOtp({
      mobile: '9876543210',
      otp: '908172',
      runtimeConfig: cfg,
    });
    assert.equal(res.sent, false);
    assert.equal(res.providerConfigured, false);
  } finally {
    process.env = originalEnv;
  }
});

test('OTP dispatch interpolates {#var#}, {{otp}}, {var}, and {otp} without ever sending literal placeholder braces', async () => {
  const { interpolateOtpTemplate } = await import('../server/fast2smsService.js');
  const originalFetch = globalThis.fetch;
  const originalEnv = { ...process.env };

  assert.equal(
    interpolateOtpTemplate('Your MUN OTP is {#var#}. Valid 5 mins.', '654321'),
    'Your MUN OTP is 654321. Valid 5 mins.'
  );
  assert.equal(
    interpolateOtpTemplate('Code {{otp}} / {otp} / {var} / {#var1#}', '112233'),
    'Code 112233 / 112233 / 112233 / 112233'
  );

  const sentBodies: any[] = [];
  process.env.FAST2SMS_DLT_MESSAGE = 'Your MUN COMPUTER OTP is {#var#}. Never share {{otp}}.';
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    sentBodies.push(init?.body ? JSON.parse(String(init.body)) : null);
    return new Response(
      JSON.stringify({ return: true, request_id: `req-interp-${sentBodies.length}` }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const dltManualRes = await sendFast2SmsOtp({
      mobile: '9876543210',
      otp: '482910',
      runtimeConfig: {
        apiKey: 'env-configured-fast2sms-key-01',
        senderId: 'MUNCMP',
        route: 'dlt_manual',
        dltTemplateId: '232252',
      },
    });
    assert.equal(dltManualRes.sent, true);
    assert.equal(dltManualRes.routeUsed, 'dlt_manual');
    assert.ok(sentBodies[0].message.includes('482910'));
    assert.ok(!/\{|\}|%otp%/i.test(sentBodies[0].message));

    const quickRes = await sendFast2SmsOtp({
      mobile: '9876543210',
      otp: '739104',
      runtimeConfig: {
        apiKey: 'env-configured-fast2sms-key-01',
        senderId: 'MUNCMP',
        route: 'q',
      },
    });
    assert.equal(quickRes.sent, true);
    assert.equal(quickRes.routeUsed, 'q');
    assert.ok(sentBodies[1].message.includes('739104'));
    assert.ok(!/\{|\}|%otp%/i.test(sentBodies[1].message));
  } finally {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  }
});

test('Env-only FAST2SMS_TEMPLATE_ID_LOGIN_OTP (232252) and FAST2SMS_TEMPLATE_ID_PAYMENT_RECEIVED (232253) resolve without FAST2SMS_TEMPLATE_ID', async () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = { ...process.env };
  const sentPayloads: any[] = [];

  process.env.NODE_ENV = 'production';
  process.env.ALLOW_SANDBOX_OTP = 'false';
  process.env.FAST2SMS_API_KEY = 'env-only-fast2sms-key';
  process.env.FAST2SMS_TEMPLATE_ID_LOGIN_OTP = '232252';
  process.env.FAST2SMS_TEMPLATE_ID_PAYMENT_RECEIVED = '232253';
  delete process.env.FAST2SMS_TEMPLATE_ID;
  delete process.env.FAST2SMS_TEMPLATE_ID_PORTAL_LOGIN_OTP;
  delete process.env.FAST2SMS_ROUTE;

  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    sentPayloads.push(init?.body ? JSON.parse(String(init.body)) : null);
    return new Response(
      JSON.stringify({ return: true, request_id: `req-env-${sentPayloads.length}` }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const { Phase03Store } = await import('../server/phase03Store.js');
    const p3 = new Phase03Store();
    const cfg = p3.getSmsGatewayConfig();
    assert.equal(cfg.dltTemplateId, '232252');
    assert.equal(cfg.dltTemplates.LOGIN_OTP, '232252');
    assert.equal(cfg.dltTemplates.PORTAL_LOGIN_OTP, '232252');
    assert.equal(cfg.dltTemplates.PAYMENT_RECEIVED, '232253');

    const staffRes = await sendFast2SmsOtp({
      mobile: '9876543210',
      otp: '123456',
      purpose: 'LOGIN_OTP',
      runtimeConfig: cfg,
    });
    assert.equal(staffRes.sent, true);
    assert.equal(staffRes.templateIdUsed, '232252');

    const portalRes = await sendFast2SmsOtp({
      mobile: '9876543210',
      otp: '654321',
      purpose: 'PORTAL_LOGIN_OTP',
      runtimeConfig: cfg,
    });
    assert.equal(portalRes.sent, true);
    assert.equal(portalRes.templateIdUsed, '232252');

    const payRes = await sendFast2SmsTemplateMessage({
      mobile: '9876543210',
      purpose: 'PAYMENT_RECEIVED',
      variables: ['500', 'MCR-01', 'MCA-01'],
      fallbackText: 'Payment received',
      runtimeConfig: cfg,
    });
    assert.equal(payRes.sent, true);
    assert.equal(payRes.templateIdUsed, '232253');
    assert.deepEqual(
      sentPayloads.map((p) => p.message),
      ['232252', '232252', '232253']
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  }
});

test('Phase03Store.hydrateIntegrationsSnapshot preserves sender ID, normalizes endpoint, and heals empty template IDs', async () => {
  const originalEnv = { ...process.env };
  process.env.FAST2SMS_API_KEY = 'hydrate-test-key';
  process.env.FAST2SMS_TEMPLATE_ID_LOGIN_OTP = '232252';
  process.env.FAST2SMS_TEMPLATE_ID_PAYMENT_RECEIVED = '232253';
  delete process.env.FAST2SMS_TEMPLATE_ID;

  try {
    const { Phase03Store } = await import('../server/phase03Store.js');
    const p3 = new Phase03Store();
    p3.hydrateIntegrationsSnapshot({
      apiIntegrations: [
        {
          channel: 'SMS',
          providerName: 'Fast2SMS API Gateway',
          endpointOrHost: 'https://www.fast2sms.com/',
          senderOrFrom: '   ',
          smsRoute: 'dlt',
          dltTemplateId: '',
          dltTemplates: {},
          isConfigured: false,
          hasSecret: false,
          lastTestedAt: null,
          lastTestStatus: 'Not Tested',
        },
      ],
      integrationSecrets: {},
    });

    const cfg = p3.getSmsGatewayConfig();
    assert.equal(cfg.endpoint, 'https://www.fast2sms.com/dev/bulkV2');
    assert.equal(cfg.senderId, 'MUNCMP');
    assert.equal(cfg.route, 'dlt');
    assert.equal(cfg.dltTemplateId, '232252');
    assert.equal(cfg.dltTemplates.LOGIN_OTP, '232252');
    assert.equal(cfg.dltTemplates.PAYMENT_RECEIVED, '232253');
  } finally {
    process.env = originalEnv;
  }
});

test('UPI payment verification dispatch sends Fast2SMS PAYMENT_RECEIVED (232253) DLT notification', async () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;
  const realFetch = originalFetch;
  const f2sPayloads: any[] = [];

  delete process.env.FAST2SMS_API_KEY;
  delete process.env.SMS_API_KEY;
  process.env.FAST2SMS_TEMPLATE_ID_LOGIN_OTP = '232252';
  process.env.FAST2SMS_TEMPLATE_ID_PAYMENT_RECEIVED = '232253';
  delete process.env.FAST2SMS_TEMPLATE_ID;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://www.fast2sms.com/')) {
      f2sPayloads.push(init?.body ? JSON.parse(String(init.body)) : null);
      return new Response(
        JSON.stringify({ return: true, request_id: `req-upi-${f2sPayloads.length}` }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return realFetch(input, init);
  }) as typeof fetch;

  const store = new SecurityStore();
  const app = createApp(store, {
    enableRateLimit: false,
    enableReportScheduler: false,
    enableBackupScheduler: false,
  });
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const admin = await performFourLayerLogin(
      base,
      store,
      'MC2627110001',
      originalEnv.ADMIN_DEFAULT_PASSWORD || '8101352105'
    );
    process.env.FAST2SMS_API_KEY = 'upi-verify-sms-key';
    const cookieHeader = Object.entries(admin.cookies)
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('; ');
    const headers = {
      'Content-Type': 'application/json',
      Cookie: cookieHeader,
      'X-CSRF-Token': admin.cookies.mun_csrf,
    };

    const custRes = await realFetch(`${base}/api/erp/customers`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        fullName: 'Ramesh Mondal',
        mobile: '9876543210',
        village: 'Berhampore',
        district: 'Murshidabad',
        pinCode: '742101',
        consents: [
          { category: 'SERVICE_PROCESSING_CONSENT', granted: true },
          { category: 'SMS_CONSENT', granted: true },
          { category: 'PAYMENT_REMINDER_CONSENT', granted: true },
        ],
      }),
    });
    assert.equal(custRes.status, 201);
    const custJson = (await custRes.json()) as any;
    const customerId = custJson.data.customerId;

    const [catsRes, subsRes] = await Promise.all([
      realFetch(`${base}/api/erp/service-categories`, { headers }),
      realFetch(`${base}/api/erp/service-subcategories`, { headers }),
    ]);
    const catsJson = (await catsRes.json()) as any;
    const subsJson = (await subsRes.json()) as any;
    const cat = catsJson.data[0];
    const sub = subsJson.data.find((s: any) => s.categoryId === cat.id) ?? subsJson.data[0];

    const svcCreateRes = await realFetch(`${base}/api/erp/services`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'Fast2SMS Receipt Test Service',
        categoryId: cat.id,
        subcategoryId: sub.id,
        serviceCharge: 100,
        govtFee: 0,
        additionalCharges: 0,
        serviceCost: 40,
        estimatedDurationDays: 2,
      }),
    });
    assert.equal(svcCreateRes.status, 201);
    const svcJson = (await svcCreateRes.json()) as any;
    const serviceId = svcJson.data.serviceId;

    const actRes = await realFetch(`${base}/api/erp/services/${serviceId}/status`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ status: 'Active' }),
    });
    assert.equal(actRes.status, 200);

    const appRes = await realFetch(`${base}/api/erp/applications`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        customerId,
        serviceId,
        submitMode: 'Draft',
        formData: {},
      }),
    });
    assert.equal(appRes.status, 201);
    const appJson = (await appRes.json()) as any;
    const applicationNo = appJson.data.applicationNo;

    const payRes = await realFetch(`${base}/api/erp/payments`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        applicationNo,
        paymentMethod: 'UPI',
        upiReference: 'UTR1234567890',
        amount: 50,
      }),
    });
    assert.equal(payRes.status, 201);
    const payJson = (await payRes.json()) as any;
    const transactionId = payJson.data.transactionId;
    const countBeforeVerify = f2sPayloads.length;

    const verifyRes = await realFetch(`${base}/api/erp/payments/${transactionId}/verify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'Confirmed' }),
    });
    assert.equal(verifyRes.status, 200);
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(f2sPayloads.length, countBeforeVerify + 1);
    const latestPayload = f2sPayloads[f2sPayloads.length - 1];
    assert.equal(latestPayload.route, 'dlt');
    assert.equal(latestPayload.sender_id, 'MUNCMP');
    assert.equal(latestPayload.message, '232253');
    assert.equal(latestPayload.numbers, '9876543210');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  }
});

test('Fast2SMS validates DLT senderId/templateId/mobile, retries transient 5xx/timeout once, and does not retry 401', async () => {
  const { isValidDltSenderId, isValidDltTemplateId } = await import('../server/fast2smsService.js');
  const originalFetch = globalThis.fetch;
  const originalEnv = { ...process.env };

  process.env.NODE_ENV = 'production';
  process.env.ALLOW_SANDBOX_OTP = 'false';
  process.env.FAST2SMS_API_KEY = 'test-retry-key';
  process.env.FAST2SMS_ROUTE = 'dlt';
  process.env.FAST2SMS_SENDER_ID = 'MUNCMP';
  process.env.FAST2SMS_TEMPLATE_ID = '232252';

  try {
    // 1. Validate DLT Sender ID, Template ID, and mobile formats before hitting network
    assert.equal(isValidDltSenderId('MUNCMP'), true);
    assert.equal(isValidDltSenderId('A1'), false);
    assert.equal(isValidDltSenderId('BAD-ID!'), false);
    assert.equal(isValidDltTemplateId('232252'), true);
    assert.equal(isValidDltTemplateId('12'), false);
    assert.equal(isValidDltTemplateId('bad template!'), false);

    let networkCalls = 0;
    globalThis.fetch = (async () => {
      networkCalls += 1;
      return new Response(JSON.stringify({ return: true }), { status: 200 });
    }) as typeof fetch;

    const badMobile = await sendFast2SmsOtp({ mobile: '1234567890', otp: '123456' });
    assert.equal(badMobile.sent, false);
    assert.match(badMobile.detail, /10-digit Indian mobile/i);
    assert.equal(networkCalls, 0);

    const badSender = await sendFast2SmsOtp({
      mobile: '9876543210',
      otp: '123456',
      runtimeConfig: { senderId: 'X!' },
    });
    assert.equal(badSender.sent, false);
    assert.match(badSender.detail, /Sender ID/i);
    assert.equal(networkCalls, 0);

    const badTpl = await sendFast2SmsOtp({
      mobile: '9876543210',
      otp: '123456',
      runtimeConfig: { dltTemplateId: 'bad tpl!' },
    });
    assert.equal(badTpl.sent, false);
    assert.match(badTpl.detail, /FAST2SMS_TEMPLATE_ID/i);
    assert.equal(networkCalls, 0);

    // 2. Transient HTTP 502 triggers 1 automatic retry and succeeds
    let retryAttempt = 0;
    globalThis.fetch = (async () => {
      retryAttempt += 1;
      if (retryAttempt === 1) {
        return new Response('Bad Gateway', { status: 502 });
      }
      return new Response(
        JSON.stringify({ return: true, request_id: 'req-recovered-502' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const recovered = await sendFast2SmsOtp({ mobile: '9876543210', otp: '456789' });
    assert.equal(recovered.sent, true);
    assert.equal(retryAttempt, 2);
    assert.match(recovered.detail, /req-recovered-502/);

    // 3. Permanent HTTP 401 fails immediately without retrying
    let authFailAttempts = 0;
    globalThis.fetch = (async () => {
      authFailAttempts += 1;
      return new Response(
        JSON.stringify({ return: false, message: 'Invalid Authentication, Check Authorization Key' }),
        { status: 401, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const rejected = await sendFast2SmsOtp({ mobile: '9876543210', otp: '456789' });
    assert.equal(rejected.sent, false);
    assert.equal(authFailAttempts, 1);
    assert.match(rejected.detail, /Invalid Authentication/);
  } finally {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  }
});

test('FAST2SMS_TPL_* env vars (SERVICE_REG=232328, TASK_DONE=232254, PAYMENT_REC=232253, LOGIN_OTP=232252) resolve across services and Master Settings APIs', async () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = { ...process.env };
  const realFetch = originalFetch;
  const f2sCalls: Array<{ url: string; body: any }> = [];

  process.env.NODE_ENV = 'production';
  process.env.SESSION_SECRET = 'fast2sms-tpl-alias-test-secret-0123456789';
  process.env.ALLOW_SANDBOX_OTP = 'false';
  process.env.FAST2SMS_API_KEY = 'dummy-tpl-alias-test-key';
  process.env.FAST2SMS_TPL_SERVICE_REG = '232328';
  process.env.FAST2SMS_TPL_TASK_DONE = '232254';
  process.env.FAST2SMS_TPL_PAYMENT_REC = '232253';
  process.env.FAST2SMS_TPL_LOGIN_OTP = '232252';
  delete process.env.FAST2SMS_TEMPLATE_ID;
  delete process.env.FAST2SMS_TEMPLATE_ID_LOGIN_OTP;
  delete process.env.FAST2SMS_TEMPLATE_ID_PORTAL_LOGIN_OTP;
  delete process.env.FAST2SMS_TEMPLATE_ID_SERVICE_REQUEST;
  delete process.env.FAST2SMS_TEMPLATE_ID_TASK_COMPLETED;
  delete process.env.FAST2SMS_TEMPLATE_ID_PAYMENT_RECEIVED;
  delete process.env.FAST2SMS_ROUTE;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://www.fast2sms.com/')) {
      f2sCalls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
      if (url.endsWith('/dev/wallet')) {
        return new Response(
          JSON.stringify({ return: true, wallet: '300.00', sms_count: 60 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ return: true, request_id: `req-tpl-${f2sCalls.length}` }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return realFetch(input, init);
  }) as typeof fetch;

  try {
    const p3 = new Phase03Store();
    const cfg = p3.getSmsGatewayConfig();
    assert.equal(cfg.dltTemplateId, '232252');
    assert.equal(cfg.dltTemplates.LOGIN_OTP, '232252');
    assert.equal(cfg.dltTemplates.PORTAL_LOGIN_OTP, '232252');
    assert.equal(cfg.dltTemplates.SERVICE_REQUEST, '232328');
    assert.equal(cfg.dltTemplates.TASK_COMPLETED, '232254');
    assert.equal(cfg.dltTemplates.PAYMENT_RECEIVED, '232253');

    const loginRes = await sendFast2SmsOtp({
      mobile: '9876543210',
      otp: '112233',
      purpose: 'LOGIN_OTP',
      runtimeConfig: cfg,
    });
    assert.equal(loginRes.sent, true);
    assert.equal(loginRes.templateIdUsed, '232252');

    const portalRes = await sendFast2SmsOtp({
      mobile: '9876543210',
      otp: '445566',
      purpose: 'PORTAL_LOGIN_OTP',
      runtimeConfig: cfg,
    });
    assert.equal(portalRes.sent, true);
    assert.equal(portalRes.templateIdUsed, '232252');

    const svcRes = await sendFast2SmsTemplateMessage({
      mobile: '9876543210',
      purpose: 'SERVICE_REQUEST',
      variables: ['MCA-2026-000001', 'PAN Card'],
      fallbackText: 'Service registered',
      runtimeConfig: cfg,
    });
    assert.equal(svcRes.sent, true);
    assert.equal(svcRes.templateIdUsed, '232328');

    const taskRes = await sendFast2SmsTemplateMessage({
      mobile: '9876543210',
      purpose: 'TASK_COMPLETED',
      variables: ['MCA-2026-000001', 'PAN Card'],
      fallbackText: 'Task completed',
      runtimeConfig: cfg,
    });
    assert.equal(taskRes.sent, true);
    assert.equal(taskRes.templateIdUsed, '232254');

    const payRes = await sendFast2SmsTemplateMessage({
      mobile: '9876543210',
      purpose: 'PAYMENT_RECEIVED',
      variables: ['500', 'MCR-001', 'MCA-001'],
      fallbackText: 'Payment received',
      runtimeConfig: cfg,
    });
    assert.equal(payRes.sent, true);
    assert.equal(payRes.templateIdUsed, '232253');

    assert.deepEqual(
      f2sCalls.map((c) => c.body?.message),
      ['232252', '232252', '232328', '232254', '232253']
    );

    const store = new SecurityStore();
    const app = createApp(store, {
      phase03Store: p3,
      enableRateLimit: false,
      enableReportScheduler: false,
      enableBackupScheduler: false,
    });
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const authCfgRes = await realFetch(`${base}/api/auth/config`);
      assert.equal(authCfgRes.status, 200);
      const authCfgJson = (await authCfgRes.json()) as any;
      assert.equal(authCfgJson.data.fast2smsConfigured, true);
      assert.equal(authCfgJson.data.fast2smsTemplateConfigured, true);

      const healthRes = await realFetch(`${base}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as any;
      assert.equal(healthJson.data.fast2smsConfigured, true);
      assert.equal(healthJson.data.fast2smsTemplateConfigured, true);
      assert.equal(healthJson.data.fast2smsTemplatePurposesConfigured.LOGIN_OTP, true);
      assert.equal(healthJson.data.fast2smsTemplatePurposesConfigured.SERVICE_REQUEST, true);
      assert.equal(healthJson.data.fast2smsTemplatePurposesConfigured.TASK_COMPLETED, true);
      assert.equal(healthJson.data.fast2smsTemplatePurposesConfigured.PAYMENT_RECEIVED, true);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }

    // Now test Master Settings /api/integrations and /api/integrations/SMS/test with FAST2SMS_TPL_* env vars active
    delete process.env.FAST2SMS_API_KEY;
    delete process.env.ALLOW_SANDBOX_OTP;
    process.env.NODE_ENV = 'test';
    const store2 = new SecurityStore();
    const p3Admin = new Phase03Store();
    const app2 = createApp(store2, {
      phase03Store: p3Admin,
      enableRateLimit: false,
      enableReportScheduler: false,
      enableBackupScheduler: false,
    });
    const server2 = http.createServer(app2);
    await new Promise<void>((r) => server2.listen(0, '127.0.0.1', r));
    const base2 = `http://127.0.0.1:${(server2.address() as AddressInfo).port}`;
    try {
      process.env.NODE_ENV = 'test';
      setFirestoreTestAdapter(createFast2SmsMemoryFirestore());
      const admin = await performFourLayerLogin(
        base2,
        store2,
        'MC2627110001',
        originalEnv.ADMIN_DEFAULT_PASSWORD || '8101352105'
      );
      process.env.NODE_ENV = 'production';
      process.env.FAST2SMS_API_KEY = 'dummy-tpl-alias-test-key';
      const cookieHeader = Object.entries(admin.cookies)
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
        .join('; ');
      const headers = {
        'Content-Type': 'application/json',
        Cookie: cookieHeader,
        'X-CSRF-Token': admin.cookies.mun_csrf,
      };

      const listIntRes = await realFetch(`${base2}/api/integrations`, { headers });
      assert.equal(listIntRes.status, 200);
      const listIntJson = (await listIntRes.json()) as any;
      const smsItem = listIntJson.data.find((i: any) => i.channel === 'SMS');
      assert.equal(smsItem.hasSecret, true);
      assert.equal(smsItem.dltTemplateId, '232252');
      assert.equal(smsItem.dltTemplates.SERVICE_REQUEST, '232328');
      assert.equal(smsItem.dltTemplates.TASK_COMPLETED, '232254');
      assert.equal(smsItem.dltTemplates.PAYMENT_RECEIVED, '232253');
      assert.equal(smsItem.dltTemplates.LOGIN_OTP, '232252');

      // Sending empty dltTemplateId string in test payload heals from FAST2SMS_TPL_LOGIN_OTP (232252)
      const testRes = await realFetch(`${base2}/api/integrations/SMS/test`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          endpointOrHost: 'https://www.fast2sms.com/dev/bulkV2',
          senderOrFrom: 'MUNCMP',
          smsRoute: 'dlt',
          dltTemplateId: '',
          testMobile: '9876543210',
        }),
      });
      assert.equal(testRes.status, 200);
      const testJson = (await testRes.json()) as any;
      assert.equal(testJson.data.lastTestStatus, 'Connected');
      assert.equal(testJson.data.dltTemplateId, '232252');
      assert.equal(testJson.data.dltTemplates.SERVICE_REQUEST, '232328');
    } finally {
      await new Promise<void>((r) => server2.close(() => r()));
    }
  } finally {
    setFirestoreTestAdapter(null);
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  }
});
