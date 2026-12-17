import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import type { Firestore } from 'firebase-admin/firestore';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store } from '../server/phase03Store';
import {
  formatAdminFirestoreError,
  parseServiceAccountConfigFromEnv,
  setFirestoreTestAdapter,
} from '../server/firebaseAdminDb';
import {
  evaluateRequestRateLimit,
  FirestoreRateLimitBackend,
  formatRateLimitUnavailableMessage,
  resolveRateLimitPolicies,
  setGlobalRateLimitBackendForTests,
} from '../server/rateLimiter';
import { issueTestCaptcha } from './testAuthHelper';

function makeMockReq(headers: Record<string, string | string[] | undefined>, remoteAddress = '203.0.113.50') {
  return {
    headers,
    socket: { remoteAddress },
  } as unknown as http.IncomingMessage;
}

test('Serverless hardening 1: Service-account parser handles literal newlines, base64, double-encoded JSON, and partial/malformed errors without leaking secrets', () => {
  const saved = { ...process.env };
  try {
    const samplePem = '-----BEGIN PRIVATE KEY-----\nLINE1\nLINE2\n-----END PRIVATE KEY-----\n';
    const sampleObj = {
      type: 'service_account',
      project_id: 'mun-test-proj',
      client_email: 'firebase-adminsdk@mun-test-proj.iam.gserviceaccount.com',
      private_key: samplePem,
    };

    // 1. Literal unescaped newline inside JSON private_key value (common copy-paste pitfall in Vercel UI)
    delete process.env.FIREBASE_CLIENT_EMAIL;
    delete process.env.FIREBASE_PRIVATE_KEY;
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = `{"type":"service_account","project_id":"mun-test-proj","client_email":"firebase-adminsdk@mun-test-proj.iam.gserviceaccount.com","private_key":"-----BEGIN PRIVATE KEY-----\nLINE1\nLINE2\n-----END PRIVATE KEY-----\n"}`;
    const litRes = parseServiceAccountConfigFromEnv();
    assert.equal(litRes.error, null);
    assert.equal(litRes.authMode, 'service_account_json');
    assert.equal(litRes.serviceAccount?.project_id, 'mun-test-proj');
    assert.ok(litRes.serviceAccount?.private_key?.includes('\nLINE1\n'));

    // 2. Double-JSON-stringified + base64
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify(JSON.stringify(sampleObj));
    const dblRes = parseServiceAccountConfigFromEnv();
    assert.equal(dblRes.error, null);
    assert.equal(dblRes.serviceAccount?.client_email, sampleObj.client_email);

    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = Buffer.from(JSON.stringify(sampleObj), 'utf8').toString('base64');
    const b64Res = parseServiceAccountConfigFromEnv();
    assert.equal(b64Res.error, null);
    assert.equal(b64Res.serviceAccount?.project_id, 'mun-test-proj');

    // 3. Malformed JSON sets explicit non-secret error (never exposes underscore private_key / client_email tokens)
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '{not-valid-json';
    const badRes = parseServiceAccountConfigFromEnv();
    assert.equal(badRes.serviceAccount, null);
    assert.match(String(badRes.error || ''), /malformed JSON/i);
    assert.equal(/private_key|client_email|BEGIN PRIVATE KEY/i.test(String(badRes.error || '')), false);

    // 4. Incomplete JSON missing key
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({ project_id: 'mun-test-proj' });
    const missRes = parseServiceAccountConfigFromEnv();
    assert.equal(missRes.serviceAccount, null);
    assert.match(String(missRes.error || ''), /missing required service account fields/i);
    assert.equal(/private_key|client_email/i.test(String(missRes.error || '')), false);

    // 5. Partial env vars
    delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    process.env.FIREBASE_CLIENT_EMAIL = 'admin@example.com';
    const partialRes = parseServiceAccountConfigFromEnv();
    assert.equal(partialRes.serviceAccount, null);
    assert.match(String(partialRes.error || ''), /Partial Firebase Admin/i);
  } finally {
    process.env = saved;
  }
});

test('Serverless hardening 2: Rate limiter 503 preserves exact prefix + attaches redacted diagnostic hint (never leaking secrets or paths)', async () => {
  const prevOverride = (globalThis as Record<string, unknown>).__munRateLimitBackendOverride;
  try {
    const permBackend = new FirestoreRateLimitBackend(async () => {
      const err = new Error(
        '7 PERMISSION_DENIED: Missing or insufficient permissions at /var/task/server/rateLimiter.js bearer=secretToken123 service@project.iam.gserviceaccount.com'
      );
      (err as unknown as { code: number }).code = 7;
      throw err;
    });

    const decision = await evaluateRequestRateLimit({
      req: makeMockReq({}),
      policy: resolveRateLimitPolicies().auth_login_credentials,
      backend: permBackend,
    });
    assert.equal(decision.allowed, false);
    assert.equal(decision.unavailable, true);
    assert.equal(decision.unavailableCode, 'FIRESTORE_PERMISSION_DENIED');

    const msg = formatRateLimitUnavailableMessage(decision);
    assert.ok(msg.startsWith('Security rate limiting service is temporarily unavailable. Please retry shortly.'));
    assert.match(msg, /FIRESTORE_PERMISSION_DENIED/);
    assert.equal(/\/var\/task|secretToken123|gserviceaccount\.com/.test(msg), false);

    // NOT_FOUND error code maps cleanly to FIRESTORE_DB_NOT_FOUND
    const notFoundErr = new Error('5 NOT_FOUND: The database (default) does not exist for project x');
    (notFoundErr as unknown as { code: number }).code = 5;
    const formattedNf = formatAdminFirestoreError('rate_limit', notFoundErr);
    assert.equal(formattedNf.code, 'FIRESTORE_DB_NOT_FOUND');
  } finally {
    setGlobalRateLimitBackendForTests(prevOverride as typeof prevOverride & undefined);
  }
});

test('Serverless hardening 3: Cold auth lambda hydrates Firestore Fast2SMS config for /api/auth/config and /api/auth/verify-captcha, and /api/health exposes safe readiness warnings', async () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;

  const p3Seed = new Phase03Store();
  p3Seed.saveIntegrationCredential('SMS', 'hydrated-fast2sms-live-key');
  const smsSeed = p3Seed.apiIntegrations.find((i) => i.channel === 'SMS')!;
  smsSeed.smsRoute = 'dlt';
  smsSeed.senderOrFrom = 'MUNCMP';
  smsSeed.dltTemplateId = '199123';
  const exportedInt = p3Seed.exportIntegrationsSnapshot();

  const docsByCol: Record<string, Map<string, Record<string, unknown>>> = {
    masterSettings: new Map([
      ['integrationsConfig', exportedInt as unknown as Record<string, unknown>],
      ['maintenanceSettings', { maintenanceMode: false, lastHealthCheckAt: null }],
    ]),
    auth_users: new Map(),
    auth_sessions: new Map(),
    auth_challenges: new Map(),
    otp_challenges: new Map(),
    system_backup_config: new Map(),
  };

  const fakeDb = {
    collection: (name: string) => {
      const colMap = docsByCol[name] ?? new Map<string, Record<string, unknown>>();
      docsByCol[name] = colMap;
      const makeSnapshot = () => {
        const items = Array.from(colMap.entries()).map(([id, data]) => ({
          id,
          exists: true,
          data: () => ({ ...data }),
        }));
        return {
          empty: items.length === 0,
          docs: items,
          forEach: (cb: (d: (typeof items)[number]) => void) => items.forEach(cb),
        };
      };
      return {
        doc: (id: string) => ({
          id,
          path: `${name}/${id}`,
          get: async () => {
            const val = colMap.get(id);
            return { exists: val !== undefined, id, data: () => (val ? { ...val } : undefined) };
          },
          set: async (data: Record<string, unknown>) => {
            colMap.set(id, { ...data });
          },
          delete: async () => {
            colMap.delete(id);
          },
        }),
        limit: () => ({
          get: async () => makeSnapshot(),
        }),
        orderBy: () => ({
          limit: () => ({
            get: async () => makeSnapshot(),
          }),
          get: async () => makeSnapshot(),
        }),
        get: async () => makeSnapshot(),
      };
    },
    batch: () => {
      const ops: Array<() => void> = [];
      return {
        set: (ref: { path?: string; id: string }, data: Record<string, unknown>) => {
          ops.push(() => {
            const col = (ref.path || '').split('/')[0];
            if (col) {
              const colMap = docsByCol[col] ?? new Map<string, Record<string, unknown>>();
              docsByCol[col] = colMap;
              colMap.set(ref.id, { ...data });
            }
          });
        },
        delete: (ref: { path?: string; id: string }) => {
          ops.push(() => {
            const col = (ref.path || '').split('/')[0];
            if (col) docsByCol[col]?.delete(ref.id);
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
          const val = col ? docsByCol[col]?.get(ref.id) : undefined;
          return { exists: val !== undefined, data: () => (val ? { ...val } : undefined) };
        },
        set: (ref, data) => {
          writes.push(() => {
            const col = (ref.path || '').split('/')[0];
            if (col) {
              const colMap = docsByCol[col] ?? new Map<string, Record<string, unknown>>();
              docsByCol[col] = colMap;
              colMap.set(ref.id, { ...data });
            }
          });
        },
      });
      for (const w of writes) w();
      return out;
    },
  };

  const sentBodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const s = String(url);
    if (s.includes('fast2sms.com')) {
      sentBodies.push(init?.body ? JSON.parse(String(init.body)) : {});
      return new Response(JSON.stringify({ return: true, request_id: 'cold-hydr-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return originalFetch(url, init);
  }) as typeof fetch;

  // Fresh app instance simulates cold Vercel lambda WITHOUT Fast2SMS env vars set
  delete process.env.FAST2SMS_API_KEY;
  delete process.env.SMS_API_KEY;
  delete process.env.FAST2SMS_TEMPLATE_ID;
  process.env.ALLOW_SANDBOX_OTP = 'false';

  setFirestoreTestAdapter(fakeDb as unknown as Firestore);
  const store = new SecurityStore();
  const coldPhase03 = new Phase03Store();
  const app = createApp(store, {
    enableRateLimit: false,
    phase03Store: coldPhase03,
  });
  const srv = http.createServer(app);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

  try {
    // 1. /api/auth/config immediately sees Firestore-stored Fast2SMS settings on cold start
    const cfgRes = await originalFetch(`${baseUrl}/api/auth/config`);
    assert.equal(cfgRes.status, 200);
    const cfgJson = (await cfgRes.json()) as { data: Record<string, unknown> };
    assert.equal(cfgJson.data.fast2smsConfigured, true);
    assert.equal(cfgJson.data.fast2smsRoute, 'dlt');
    assert.equal(cfgJson.data.fast2smsTemplateConfigured, true);

    // 2. Step 1 + Step 2 CAPTCHA verification dispatches SMS using hydrated Fast2SMS config
    const step1Res = await originalFetch(`${baseUrl}/api/auth/login-credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'MC2627110002', password: 'Manager@2026!' }),
    });
    assert.equal(step1Res.status, 200);
    const step1Json = (await step1Res.json()) as { data: { challengeId: string } };

    const cap = issueTestCaptcha(store);
    const step2Res = await originalFetch(`${baseUrl}/api/auth/verify-captcha`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        challengeId: step1Json.data.challengeId,
        captchaId: cap.id,
        captchaAnswer: cap.answer,
      }),
    });
    assert.equal(step2Res.status, 200);
    assert.equal(sentBodies.length, 1);
    assert.equal(sentBodies[0].route, 'dlt');
    assert.equal(sentBodies[0].message, '199123');

    // 3. /api/health reports real SESSION_SECRET configuration vs dev fallback + configWarnings cleanly with zero secrets
    const healthRes = await originalFetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as { data: Record<string, unknown> };
    assert.equal(healthJson.data.sessionSecretConfigured, false);
    assert.equal(healthJson.data.sessionSecretUsingDevFallback, true);
    assert.equal(healthJson.data.fast2smsConfigured, true);
    assert.ok(Array.isArray(healthJson.data.configWarnings));
    assert.equal(/hydrated-fast2sms-live-key|BEGIN PRIVATE KEY|private_key|client_email/i.test(JSON.stringify(healthJson)), false);

    process.env.SESSION_SECRET = 'serverless-hardening-configured-secret-key-2026';
    const healthConfiguredRes = await originalFetch(`${baseUrl}/api/health`);
    assert.equal(healthConfiguredRes.status, 200);
    const healthConfiguredJson = (await healthConfiguredRes.json()) as { data: Record<string, unknown> };
    assert.equal(healthConfiguredJson.data.sessionSecretConfigured, true);
    assert.equal(healthConfiguredJson.data.sessionSecretUsingDevFallback, false);
  } finally {
    setFirestoreTestAdapter(null);
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
    await new Promise<void>((r) => srv.close(() => r()));
  }
});
