import { ApiResponseEnvelope } from '../modules/types';
import {
  getAuthToken,
  getCsrfToken,
  resolveApiUrl,
  setAuthToken,
  setCsrfToken,
} from './authTokenStorage';

export { getAuthToken, getCsrfToken, setAuthToken, setCsrfToken };

export function isExpressBackendOffline(): boolean {
  return false;
}

export interface SecurityRequestOptions extends RequestInit {
  timeoutMs?: number;
  suppressNetworkErrorLog?: boolean;
}

export class SecurityApiError extends Error {
  public readonly status?: number;
  public readonly code?: string;
  public readonly endpoint?: string;
  public readonly errors?: Record<string, string[]>;
  public readonly data?: unknown;

  constructor(
    message: string,
    details: {
      status?: number;
      code?: string;
      endpoint?: string;
      errors?: Record<string, string[]>;
      data?: unknown;
    } = {}
  ) {
    super(message);
    this.name = 'SecurityApiError';
    this.status = details.status;
    this.code = details.code;
    this.endpoint = details.endpoint;
    this.errors = details.errors;
    this.data = details.data;
  }
}

let inFlightSessionRefresh: Promise<boolean> | null = null;
let lastSuccessfulRefreshAt = 0;
let lastRefreshFailureTransient = false;

export function markCrossTabSessionRefreshed(timestampMs = Date.now(), csrfToken?: string | null): void {
  if (Number.isFinite(timestampMs) && timestampMs > lastSuccessfulRefreshAt) {
    lastSuccessfulRefreshAt = timestampMs;
    lastRefreshFailureTransient = false;
  }
  if (typeof csrfToken === 'string' && csrfToken.trim()) {
    setCsrfToken(csrfToken.trim());
  }
}

export function wasSessionRefreshedRecently(withinMs = 8 * 60 * 1000): boolean {
  return lastSuccessfulRefreshAt > 0 && Date.now() - lastSuccessfulRefreshAt < withinMs;
}

export function wasLastRefreshFailureTransient(): boolean {
  return lastRefreshFailureTransient;
}

let lastRefreshUsedCache = false;

export function wasLastRefreshFromCache(): boolean {
  return lastRefreshUsedCache;
}

async function runSingleRefreshHttpCall(force: boolean): Promise<boolean> {
  if (!force && !lastRefreshFailureTransient && wasSessionRefreshedRecently(30_000)) {
    lastRefreshUsedCache = true;
    return true;
  }
  lastRefreshUsedCache = false;
  try {
    const targetUrl = resolveApiUrl('/api/auth/refresh');
    const csrf = getCsrfToken();
    const authToken = getAuthToken();
    const res = await performFetchWithTimeout(
      targetUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
          ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
        },
        body: '{}',
      },
      8000
    );
    if (!res.ok) {
      // Distinguish transient backend/Firestore outage (5xx/429) from authoritative 401/403
      lastRefreshFailureTransient = res.status >= 500 || res.status === 429;
      return false;
    }
    const payload = (await res.json().catch(() => null)) as ApiResponseEnvelope<{
      refreshed?: boolean;
      csrfToken?: string;
    }> | null;
    if (!payload?.success || !payload.data?.refreshed) {
      lastRefreshFailureTransient = false;
      return false;
    }
    const nextCsrf =
      typeof payload.data.csrfToken === 'string' && payload.data.csrfToken.trim()
        ? payload.data.csrfToken.trim()
        : null;
    if (nextCsrf) {
      setCsrfToken(nextCsrf);
    }
    const nowMs = Date.now();
    lastSuccessfulRefreshAt = nowMs;
    lastRefreshFailureTransient = false;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        const ch = new BroadcastChannel('mun_auth_sync');
        ch.postMessage({ type: 'REFRESHED', at: nowMs, csrfToken: nextCsrf });
        ch.close();
      } catch {
        // Ignore BroadcastChannel unavailability
      }
    }
    return true;
  } catch {
    // Network drop or timeout — strictly transient, never treat as authoritative revocation
    lastRefreshFailureTransient = true;
    return false;
  }
}

async function attemptServerSessionRefresh(options?: { force?: boolean }): Promise<boolean> {
  const force = Boolean(options?.force);
  if (!force && !lastRefreshFailureTransient && wasSessionRefreshedRecently(30_000)) {
    lastRefreshUsedCache = true;
    return true;
  }
  if (inFlightSessionRefresh) {
    return inFlightSessionRefresh;
  }

  inFlightSessionRefresh = (async () => {
    try {
      const locks =
        typeof navigator !== 'undefined' &&
        (navigator as Navigator & { locks?: { request: <R>(name: string, cb: () => Promise<R>) => Promise<R> } }).locks;
      if (locks && typeof locks.request === 'function') {
        return await locks.request('mun_auth_refresh_lock', () => runSingleRefreshHttpCall(force));
      }
      return await runSingleRefreshHttpCall(force);
    } finally {
      inFlightSessionRefresh = null;
    }
  })();

  return inFlightSessionRefresh;
}

async function performFetchWithTimeout(
  targetUrl: string,
  fetchOptions: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutId = controller
    ? setTimeout(() => {
        try {
          controller.abort(
            typeof DOMException !== 'undefined'
              ? new DOMException('Request timed out', 'TimeoutError')
              : new Error('Request timed out')
          );
        } catch {
          controller.abort();
        }
      }, timeoutMs)
    : null;
  try {
    return await fetch(targetUrl, {
      ...fetchOptions,
      credentials: 'include',
      signal: fetchOptions.signal ?? controller?.signal,
    });
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

function buildNetworkError(
  endpoint: string,
  err: unknown,
  suppressLog = false,
  callerAborted = false
): SecurityApiError {
  const errName = err instanceof Error ? err.name : typeof err;
  const isTimeout = errName === 'AbortError' || errName === 'TimeoutError';
  const isSilentSessionProbe = endpoint === 'GET /api/auth/session-status';
  if (!suppressLog && !isSilentSessionProbe && !(callerAborted && isTimeout)) {
    console.error(`[API Network Error] ${endpoint}`, {
      name: errName,
      message: err instanceof Error ? err.message : String(err),
    });
  }
  return new SecurityApiError(
    isTimeout
      ? `Request timed out while contacting ${endpoint}. Please retry.`
      : `Unable to reach authentication & ERP backend API (${endpoint}). Check your connection and retry.`,
    {
      code: isTimeout ? 'REQUEST_TIMEOUT' : 'NETWORK_ERROR',
      endpoint,
    }
  );
}

export async function securityRequest<T>(
  path: string,
  options: SecurityRequestOptions = {}
): Promise<ApiResponseEnvelope<T>> {
  const {
    timeoutMs: overrideTimeoutMs,
    suppressNetworkErrorLog = false,
    ...fetchOptions
  } = options;
  const method = (fetchOptions.method || 'GET').toUpperCase();
  const endpoint = `${method} ${path}`;

  const targetUrl = resolveApiUrl(path);
  const timeoutMs =
    overrideTimeoutMs ??
    (path === '/api/auth/me' || path === '/api/auth/session-status'
      ? Number(import.meta.env?.VITE_AUTH_PROBE_TIMEOUT_MS || 10000)
      : Number(import.meta.env?.VITE_API_TIMEOUT_MS || 25000));

  const isMutatingMethod = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
  const callerHasIdempotencyHeader = (() => {
    const h = fetchOptions.headers;
    if (!h) return false;
    if (typeof Headers !== 'undefined' && h instanceof Headers) {
      return h.has('Idempotency-Key') || h.has('idempotency-key');
    }
    if (Array.isArray(h)) {
      return h.some(([k]) => String(k).toLowerCase() === 'idempotency-key');
    }
    return Object.keys(h as Record<string, unknown>).some(
      (k) => k.toLowerCase() === 'idempotency-key'
    );
  })();
  const generatedIdempotencyKey =
    isMutatingMethod && !callerHasIdempotencyHeader
      ? typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? `ui-${crypto.randomUUID()}`
        : `ui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
      : undefined;

  const buildRequestInit = (): RequestInit => {
    const csrf = getCsrfToken();
    const authToken = getAuthToken();
    return {
      ...fetchOptions,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        ...(csrf && method !== 'GET' ? { 'X-CSRF-Token': csrf } : {}),
        ...(generatedIdempotencyKey ? { 'Idempotency-Key': generatedIdempotencyKey } : {}),
        ...fetchOptions.headers,
      },
    };
  };

  const executeFetch = async (): Promise<Response> => {
    const requestInit = buildRequestInit();
    let res: Response;
    let attempts = 0;
    const maxAttempts = isMutatingMethod ? 2 : 3;

    while (attempts < maxAttempts) {
      attempts++;
      try {
        res = await performFetchWithTimeout(targetUrl, requestInit, timeoutMs);
      } catch (firstErr) {
        const firstErrName = firstErr instanceof Error ? firstErr.name : '';
        const isTimeoutOrAbort = firstErrName === 'AbortError' || firstErrName === 'TimeoutError';
        const shouldRetry =
          !fetchOptions.signal?.aborted &&
          attempts < maxAttempts &&
          (!isMutatingMethod || !isTimeoutOrAbort);
        if (shouldRetry) {
          await new Promise((r) => setTimeout(r, attempts * 500));
          continue;
        }
        throw firstErr;
      }

      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (res.status === 200 && ct.includes('text/html')) {
        let text = '';
        try {
          const clone = res.clone();
          text = await clone.text();
        } catch {
          // Ignore clone text errors
        }
        if (/Starting Server/i.test(text) || /<title>Starting Server/i.test(text) || /<!doctype html>/i.test(text)) {
          if (attempts < maxAttempts && !fetchOptions.signal?.aborted) {
            await new Promise((r) => setTimeout(r, attempts * 800));
            continue;
          }
        }
      }
      return res;
    }
    return res!;
  };

  const shouldAttemptSessionRefresh =
    !path.startsWith('/api/auth/login') &&
    !path.startsWith('/api/auth/verify-') &&
    !path.startsWith('/api/auth/resend-otp') &&
    !path.startsWith('/api/auth/captcha') &&
    !path.startsWith('/api/auth/config') &&
    !path.startsWith('/api/auth/refresh') &&
    !path.startsWith('/api/auth/logout') &&
    !path.startsWith('/api/auth/firebase-session') &&
    !path.startsWith('/api/auth/me') &&
    !path.startsWith('/api/auth/session-status') &&
    !path.startsWith('/api/auth/forgot-password') &&
    !path.startsWith('/api/auth/reset-password') &&
    !path.startsWith('/api/auth/reauthenticate') &&
    !path.endsWith('/change-password');

  let response: Response;
  let hasRetriedAuth = false;

  const parseResponsePayload = async (
    res: Response
  ): Promise<{ contentType: string; payload: ApiResponseEnvelope<T> }> => {
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const rawText = await res.text();
    const trimmed = rawText.trimStart();
    const looksLikeJson =
      contentType.includes('application/json') ||
      trimmed.startsWith('{') ||
      trimmed.startsWith('[');

    if (!looksLikeJson) {
      const bodySnippet = trimmed.replace(/\s+/g, ' ').slice(0, 180);
      console.error(`[API Non-JSON Error] ${endpoint} -> HTTP ${res.status}`, {
        status: res.status,
        contentType: contentType || 'unknown',
        redirected: res.redirected,
        bodySnippet,
      });

      if (res.redirected) {
        throw new SecurityApiError(
          `Session proxy redirected API request (${endpoint}). Refresh the portal page and retry.`,
          { status: res.status, code: 'PROXY_REDIRECT', endpoint }
        );
      }
      if (contentType.includes('text/html') || trimmed.startsWith('<')) {
        throw new SecurityApiError(
          `Backend API returned HTML instead of JSON (HTTP ${res.status} on ${endpoint}). Refresh the page or verify backend routing.`,
          { status: res.status, code: 'HTML_RESPONSE', endpoint }
        );
      }
      const isVercelOrGeneric500 =
        res.status >= 500 || /server error has occurred|function_invocation_failed/i.test(bodySnippet);
      if (isVercelOrGeneric500) {
        throw new SecurityApiError(
          `Backend runtime returned HTTP ${res.status} on ${endpoint}${bodySnippet ? ` (${bodySnippet})` : ''}. Please retry in a moment.`,
          { status: res.status, code: 'SERVER_NON_JSON_5XX', endpoint }
        );
      }
      throw new SecurityApiError(
        `Unexpected non-JSON response from server (HTTP ${res.status}) for ${endpoint}.`,
        { status: res.status, code: 'NON_JSON_RESPONSE', endpoint }
      );
    }

    try {
      return {
        contentType,
        payload: JSON.parse(rawText) as ApiResponseEnvelope<T>,
      };
    } catch (parseErr) {
      console.error(`[API Invalid JSON Error] ${endpoint} -> HTTP ${res.status}`, {
        status: res.status,
        error: parseErr instanceof Error ? parseErr.message : String(parseErr),
        bodySnippet: trimmed.slice(0, 180),
      });
      throw new SecurityApiError(
        `Invalid JSON payload from server (HTTP ${res.status}) for ${endpoint}.`,
        { status: res.status, code: 'INVALID_JSON', endpoint }
      );
    }
  };

  try {
    response = await executeFetch();
  } catch (err) {
    throw buildNetworkError(
      endpoint,
      err,
      suppressNetworkErrorLog,
      Boolean(fetchOptions.signal?.aborted)
    );
  }

  let parsed = await parseResponsePayload(response);

  if (
    response.status === 401 &&
    !hasRetriedAuth &&
    shouldAttemptSessionRefresh &&
    !fetchOptions.signal?.aborted
  ) {
    hasRetriedAuth = true;
    const refreshed = await attemptServerSessionRefresh();
    if (refreshed) {
      response = await executeFetch();
      if (response.status === 401 && lastRefreshUsedCache && !fetchOptions.signal?.aborted) {
        const forcedRefresh = await attemptServerSessionRefresh({ force: true });
        if (forcedRefresh) {
          response = await executeFetch();
        }
      }
      parsed = await parseResponsePayload(response);
    }
  }

  const { contentType, payload } = parsed;

  if (!response.ok || !payload.success) {
    const nestedErrObj = (payload as unknown as { error?: { message?: string; code?: string } })?.error;
    const errCode = nestedErrObj?.code
      ? String(nestedErrObj.code)
      : `HTTP_${response.status}`;
    const rawErrMessage =
      payload.message || nestedErrObj?.message || `Request failed (HTTP ${response.status})`;
    const errMessage =
      response.status >= 500 && /^a server error has occurred$/i.test(rawErrMessage.trim())
        ? `Server runtime returned HTTP ${response.status} (${errCode}) on ${endpoint}. Please retry or check server logs.`
        : rawErrMessage;
    const vercelId = response.headers.get('x-vercel-id') || undefined;
    const runtimeBootId = response.headers.get('x-runtime-boot-id') || undefined;

    if (response.status >= 500) {
      console.error(`[API HTTP Error] ${endpoint} -> HTTP ${response.status}`, {
        status: response.status,
        code: errCode,
        message: errMessage,
        contentType: contentType || 'unknown',
        ...(vercelId ? { vercelId } : {}),
        ...(runtimeBootId ? { runtimeBootId } : {}),
        ...(payload.errors ? { errors: payload.errors } : {}),
      });
    }

    if (response.status === 401 && shouldAttemptSessionRefresh && !lastRefreshFailureTransient) {
      setAuthToken(null);
      setCsrfToken(null);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('mun:auth-expired', { detail: payload.message }));
      }
    }
    if (
      response.status === 403 &&
      payload.data &&
      typeof payload.data === 'object' &&
      (payload.data as { passwordChangeRequired?: boolean }).passwordChangeRequired &&
      typeof window !== 'undefined'
    ) {
      window.dispatchEvent(new CustomEvent('mun:password-change-required', { detail: payload.data }));
    }
    throw new SecurityApiError(errMessage, {
      status: response.status,
      code: errCode,
      endpoint,
      errors: payload.errors,
      data: payload.data,
    });
  }

  return payload;
}

export { attemptServerSessionRefresh };
