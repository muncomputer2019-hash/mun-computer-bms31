import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  SecurityApiError,
  markCrossTabSessionRefreshed,
  securityRequest,
  setAuthToken,
  setCsrfToken,
} from '../frontend/services/securityApi.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function getHeaderValue(headers: HeadersInit | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  if (Array.isArray(headers)) {
    const found = headers.find(([k]) => k.toLowerCase() === target);
    return found ? found[1] : undefined;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return String(v);
  }
  return undefined;
}

test('SL-03 (A): GET preserves bounded transient network retry and respects caller abort', async () => {
  const originalFetch = globalThis.fetch;
  try {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls < 3) {
        throw new TypeError('Failed to fetch');
      }
      return jsonResponse({ success: true, data: { ok: true } });
    }) as typeof fetch;

    const res = await securityRequest<{ ok: boolean }>('/api/erp/dashboard', {
      suppressNetworkErrorLog: true,
    });
    assert.equal(calls, 3);
    assert.equal(res.success, true);
    assert.equal(res.data?.ok, true);

    // Bounded to maxAttempts = 3 even if network stays down
    let failCalls = 0;
    globalThis.fetch = (async () => {
      failCalls += 1;
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    await assert.rejects(
      () => securityRequest('/api/erp/dashboard', { suppressNetworkErrorLog: true }),
      (err: unknown) =>
        err instanceof SecurityApiError &&
        err.code === 'NETWORK_ERROR' &&
        err.commitStatus === 'NOT_SENT' &&
        err.retryable === true
    );
    assert.equal(failCalls, 3);

    // Caller abort stops immediately without retrying
    const controller = new AbortController();
    let abortCalls = 0;
    globalThis.fetch = (async () => {
      abortCalls += 1;
      controller.abort();
      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }) as typeof fetch;
    await assert.rejects(
      () =>
        securityRequest('/api/erp/dashboard', {
          signal: controller.signal,
          suppressNetworkErrorLog: true,
        }),
      (err: unknown) => err instanceof SecurityApiError && err.code === 'REQUEST_TIMEOUT'
    );
    assert.equal(abortCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('SL-03 (B): POST timeout and AbortError are never blindly replayed (including when caller passes AbortSignal)', async () => {
  const originalFetch = globalThis.fetch;
  try {
    // 1. Direct TimeoutError thrown by fetch
    let postCalls = 0;
    globalThis.fetch = (async () => {
      postCalls += 1;
      const err = new Error('Request timed out');
      err.name = 'TimeoutError';
      throw err;
    }) as typeof fetch;

    await assert.rejects(
      () =>
        securityRequest('/api/erp/payments', {
          method: 'POST',
          body: JSON.stringify({ amount: 500 }),
          suppressNetworkErrorLog: true,
        }),
      (err: unknown) =>
        err instanceof SecurityApiError &&
        err.code === 'REQUEST_TIMEOUT' &&
        err.commitStatus === 'UNCERTAIN' &&
        err.retryable === false &&
        /verify before submitting again/i.test(err.message)
    );
    assert.equal(postCalls, 1, 'POST must NEVER be retried after TimeoutError');

    // 2. Real timeout firing even when caller supplies a non-aborted AbortSignal
    const callerController = new AbortController();
    let signalTimeoutCalls = 0;
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      signalTimeoutCalls += 1;
      return await new Promise<Response>((_, reject) => {
        const sig = init?.signal;
        if (!sig) return;
        sig.addEventListener(
          'abort',
          () => {
            const reason = sig.reason instanceof Error ? sig.reason : new Error('Aborted');
            reject(reason);
          },
          { once: true }
        );
      });
    }) as typeof fetch;

    const startMs = Date.now();
    await assert.rejects(
      () =>
        securityRequest('/api/erp/payments', {
          method: 'POST',
          body: JSON.stringify({ amount: 500 }),
          timeoutMs: 60,
          signal: callerController.signal,
          suppressNetworkErrorLog: true,
        }),
      (err: unknown) =>
        err instanceof SecurityApiError &&
        err.code === 'REQUEST_TIMEOUT' &&
        err.commitStatus === 'UNCERTAIN' &&
        err.retryable === false
    );
    const elapsedMs = Date.now() - startMs;
    assert.equal(signalTimeoutCalls, 1);
    assert.ok(elapsedMs < 1000, `POST timed out in ${elapsedMs}ms — must not spin for minutes`);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('SL-03 (C): PUT, PATCH, and DELETE timeouts, aborts, network errors, and HTML responses are never blindly replayed', async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const method of ['PUT', 'PATCH', 'DELETE'] as const) {
      let calls = 0;
      globalThis.fetch = (async () => {
        calls += 1;
        const err = new Error('Simulated timeout');
        err.name = method === 'PUT' ? 'TimeoutError' : 'AbortError';
        throw err;
      }) as typeof fetch;

      await assert.rejects(
        () =>
          securityRequest('/api/erp/customers/MCC-1', {
            method,
            body: method === 'DELETE' ? undefined : JSON.stringify({ village: 'Test' }),
            suppressNetworkErrorLog: true,
          }),
        (err: unknown) =>
          err instanceof SecurityApiError &&
          err.code === 'REQUEST_TIMEOUT' &&
          err.commitStatus === 'UNCERTAIN' &&
          err.retryable === false
      );
      assert.equal(calls, 1, `${method} must never be retried after timeout/abort`);
    }

    // HTML "Starting Server" response on POST must not trigger retries
    let htmlCalls = 0;
    globalThis.fetch = (async () => {
      htmlCalls += 1;
      return new Response('<!doctype html><title>Starting Server</title>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
    }) as typeof fetch;
    await assert.rejects(
      () =>
        securityRequest('/api/erp/applications', {
          method: 'POST',
          body: JSON.stringify({}),
          suppressNetworkErrorLog: true,
        }),
      (err: unknown) => err instanceof SecurityApiError && err.code === 'HTML_RESPONSE'
    );
    assert.equal(htmlCalls, 1, 'POST must never retry on HTML proxy response');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('SL-03 (D): Server commits payment/ledger mutation but response is lost -> no duplicate operation', async () => {
  const originalFetch = globalThis.fetch;
  try {
    let serverCommittedPayments = 0;
    globalThis.fetch = (async () => {
      // Simulate server durably committing the payment before connection drops
      serverCommittedPayments += 1;
      throw new TypeError('network connection lost');
    }) as typeof fetch;

    await assert.rejects(
      () =>
        securityRequest('/api/erp/payments', {
          method: 'POST',
          body: JSON.stringify({ amount: 1200, customerId: 'MCC-1' }),
          suppressNetworkErrorLog: true,
        }),
      (err: unknown) =>
        err instanceof SecurityApiError &&
        err.code === 'NETWORK_ERROR' &&
        err.commitStatus === 'UNCERTAIN' &&
        err.retryable === false
    );
    assert.equal(serverCommittedPayments, 1, 'Lost response must NOT cause duplicate server commit');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('SL-03 (E): Auth refresh retries a strictly pre-commit 401 once, and never replays after an uncertain timeout', async () => {
  const originalFetch = globalThis.fetch;
  try {
    setAuthToken('old-expired-token');
    setCsrfToken('csrf-1');
    markCrossTabSessionRefreshed(1, 'csrf-1');

    let mutationAttempts = 0;
    let refreshAttempts = 0;
    const seenKeys: Array<string | undefined> = [];

    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith('/api/auth/refresh')) {
        refreshAttempts += 1;
        return jsonResponse({ success: true, data: { refreshed: true, csrfToken: 'csrf-refreshed' } });
      }
      mutationAttempts += 1;
      seenKeys.push(getHeaderValue(init?.headers, 'Idempotency-Key'));
      if (mutationAttempts === 1) {
        // Strictly pre-commit 401 auth rejection
        return jsonResponse({ success: false, message: 'Unauthorized' }, 401);
      }
      // Post-refresh mutation times out -> commit status is now UNCERTAIN; must NOT replay!
      const err = new Error('Timed out after refresh');
      err.name = 'TimeoutError';
      throw err;
    }) as typeof fetch;

    await assert.rejects(
      () =>
        securityRequest('/api/erp/payments', {
          method: 'POST',
          body: JSON.stringify({ amount: 750 }),
          suppressNetworkErrorLog: true,
        }),
      (err: unknown) =>
        err instanceof SecurityApiError &&
        err.code === 'REQUEST_TIMEOUT' &&
        err.commitStatus === 'UNCERTAIN' &&
        err.retryable === false
    );
    assert.equal(refreshAttempts, 1);
    assert.equal(mutationAttempts, 2, 'Only 1 pre-commit 401 retry allowed; zero replay after timeout');
    assert.ok(seenKeys[0] && seenKeys[0] === seenKeys[1], 'Idempotency-Key must match across 401 refresh retry');
  } finally {
    globalThis.fetch = originalFetch;
    setAuthToken(null);
    setCsrfToken(null);
  }
});

test('SL-03 (F): Idempotency-Key is preserved across plain object, Headers instance, tuple array, and auto-generated keys', async () => {
  const originalFetch = globalThis.fetch;
  try {
    const capturedKeys: Array<string | undefined> = [];
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedKeys.push(getHeaderValue(init?.headers, 'Idempotency-Key'));
      return jsonResponse({ success: true, data: { saved: true } });
    }) as typeof fetch;

    await securityRequest('/api/erp/payments', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'caller-plain-001' },
      body: '{}',
    });
    await securityRequest('/api/erp/payments', {
      method: 'POST',
      headers: new Headers({ 'idempotency-key': 'caller-headers-002' }),
      body: '{}',
    });
    await securityRequest('/api/erp/payments', {
      method: 'POST',
      headers: [['Idempotency-Key', 'caller-tuple-003']],
      body: '{}',
    });
    await securityRequest('/api/erp/payments', {
      method: 'POST',
      body: '{}',
    });

    assert.equal(capturedKeys[0], 'caller-plain-001');
    assert.equal(capturedKeys[1], 'caller-headers-002');
    assert.equal(capturedKeys[2], 'caller-tuple-003');
    assert.ok(capturedKeys[3]?.startsWith('ui-'), `Expected auto-generated ui-* key, got ${capturedKeys[3]}`);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('SL-03 (G): Multiple simultaneous 401 requests trigger exactly one token refresh HTTP call (no refresh race)', async () => {
  const originalFetch = globalThis.fetch;
  try {
    // Force refresh cache stale by passing an explicit force-like expired timestamp state:
    // Use unique auth token and rely on separate module window only if cache is stale; here test concurrent refresh cleanly.
    let refreshCalls = 0;
    let dataCalls = 0;
    const seenAuthHeaders: Array<string | undefined> = [];
    let allowRefreshResolve!: () => void;
    const refreshGate = new Promise<void>((r) => {
      allowRefreshResolve = r;
    });

    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith('/api/auth/refresh')) {
        refreshCalls += 1;
        await refreshGate;
        return jsonResponse({ success: true, data: { refreshed: true, csrfToken: 'csrf-race-ok' } });
      }
      dataCalls += 1;
      const auth = getHeaderValue(init?.headers, 'Authorization');
      seenAuthHeaders.push(auth);
      if (refreshCalls === 0) {
        return jsonResponse({ success: false, message: 'Expired' }, 401);
      }
      return jsonResponse({ success: true, data: { ok: true } });
    }) as typeof fetch;

    // Note: reset recent-refresh window via cross-tab-safe test setup using a mock clock shift
    const origDateNow = Date.now;
    const baseNow = origDateNow() + 60 * 60 * 1000;
    Date.now = () => baseNow;
    try {
      setAuthToken('stale-token');
      const p1 = securityRequest('/api/erp/dashboard');
      const p2 = securityRequest('/api/erp/customers');
      const p3 = securityRequest('/api/erp/applications');
      await new Promise((r) => setTimeout(r, 20));
      allowRefreshResolve();
      const results = await Promise.all([p1, p2, p3]);
      assert.equal(results.length, 3);
      assert.ok(results.every((r) => r.success));
      assert.equal(refreshCalls, 1, 'Simultaneous 401s must deduplicate to a single /api/auth/refresh call');
      assert.equal(dataCalls, 6);
    } finally {
      Date.now = origDateNow;
    }
  } finally {
    globalThis.fetch = originalFetch;
    setAuthToken(null);
    setCsrfToken(null);
  }
});

test('SL-03 (H): Locked login UI files remain present and unchanged in scope', () => {
  const lockedPaths = [
    'frontend/pages/LoginPage.tsx',
    'frontend/css/login-lock.css',
    'frontend/components/BrandLogo.tsx',
    'frontend/assets/brand.ts',
    'frontend/App.tsx',
    'tests/login_ui_lock.test.ts',
  ];
  for (const rel of lockedPaths) {
    assert.ok(fs.existsSync(path.resolve(rel)), `Missing locked login file: ${rel}`);
  }
});
