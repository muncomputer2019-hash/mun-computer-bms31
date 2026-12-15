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
  dedupe?: boolean;
  cacheTtlMs?: number;
}

const inFlightGetRequests = new Map<string, Promise<ApiResponseEnvelope<unknown>>>();
const recentGetResponses = new Map<
  string,
  { expiresAt: number; payload: ApiResponseEnvelope<unknown> }
>();

export function clearSecurityReadCache(pathPrefix?: string): void {
  if (!pathPrefix) {
    recentGetResponses.clear();
    return;
  }
  for (const key of recentGetResponses.keys()) {
    const idx = key.indexOf(':');
    const reqPath = idx >= 0 ? key.slice(idx + 1) : key;
    if (reqPath.startsWith(pathPrefix)) {
      recentGetResponses.delete(key);
    }
  }
}

export class SecurityApiError extends Error {
  public readonly status?: number;
  public readonly code?: string;
  public readonly endpoint?: string;
  public readonly errors?: Record<string, string[]>;
  public readonly data?: unknown;
  public readonly commitStatus?: 'NOT_SENT' | 'UNCERTAIN';
  public readonly retryable?: boolean;

  constructor(
    message: string,
    details: {
      status?: number;
      code?: string;
      endpoint?: string;
      errors?: Record<string, string[]>;
      data?: unknown;
      commitStatus?: 'NOT_SENT' | 'UNCERTAIN';
      retryable?: boolean;
    } = {}
  ) {
    super(message);
    this.name = 'SecurityApiError';
    this.status = details.status;
    this.code = details.code;
    this.endpoint = details.endpoint;
    this.errors = details.errors;
    this.data = details.data;
    this.commitStatus = details.commitStatus;
    this.retryable = details.retryable;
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

function normalizeHeaders(headersInit?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headersInit) return out;
  if (typeof Headers !== 'undefined' && headersInit instanceof Headers) {
    headersInit.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(headersInit)) {
    for (const [key, value] of headersInit) {
      out[String(key)] = String(value);
    }
    return out;
  }
  for (const [key, value] of Object.entries(headersInit as Record<string, unknown>)) {
    if (value !== undefined) {
      out[key] = String(value);
    }
  }
  return out;
}

async function performFetchWithTimeout(
  targetUrl: string,
  fetchOptions: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const callerSignal = fetchOptions.signal;
  const onCallerAbort = () => {
    if (!controller) return;
    try {
      controller.abort(callerSignal?.reason);
    } catch {
      controller.abort();
    }
  };

  if (controller && callerSignal) {
    if (callerSignal.aborted) {
      onCallerAbort();
    } else {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }

  const timeoutId =
    controller && !(callerSignal?.aborted)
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
      signal: controller ? controller.signal : callerSignal,
    });
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    if (callerSignal) {
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
  }
}

function buildNetworkError(
  endpoint: string,
  err: unknown,
  suppressLog = false,
  callerAborted = false,
  isMutatingMethod = false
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

  if (isMutatingMethod) {
    if (callerAborted && isTimeout) {
      return new SecurityApiError(
        `Request was cancelled (${endpoint}). If the server already received this change, refresh and verify before submitting again to avoid duplicates.`,
        {
          code: 'REQUEST_TIMEOUT',
          endpoint,
          commitStatus: 'UNCERTAIN',
          retryable: false,
        }
      );
    }
    return new SecurityApiError(
      isTimeout
        ? `Request timed out while saving (${endpoint}). The server may still have processed this change — refresh and verify before submitting again to avoid duplicates.`
        : `Connection was interrupted during ${endpoint}. The server may have already processed this change — refresh and verify before submitting again to avoid duplicates.`,
      {
        code: isTimeout ? 'REQUEST_TIMEOUT' : 'NETWORK_ERROR',
        endpoint,
        commitStatus: 'UNCERTAIN',
        retryable: false,
      }
    );
  }

  return new SecurityApiError(
    isTimeout
      ? `Request timed out while contacting ${endpoint}. Please retry.`
      : `Unable to reach authentication & ERP backend API (${endpoint}). Check your connection and retry.`,
    {
      code: isTimeout ? 'REQUEST_TIMEOUT' : 'NETWORK_ERROR',
      endpoint,
      commitStatus: 'NOT_SENT',
      retryable: !callerAborted,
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
    dedupe,
    cacheTtlMs,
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

  const isSafeReadMethod = ['GET', 'HEAD', 'OPTIONS'].includes(method);
  const isMutatingMethod = !isSafeReadMethod;
  const isBrowserDom =
    typeof window !== 'undefined' && typeof document !== 'undefined';
  const explicitDedupeRequested =
    dedupe === true || (typeof cacheTtlMs === 'number' && cacheTtlMs > 0);
  const canUseReadDedupe =
    method === 'GET' &&
    dedupe !== false &&
    !fetchOptions.signal &&
    !path.startsWith('/api/auth/') &&
    (explicitDedupeRequested || isBrowserDom);
  const effectiveCacheTtlMs =
    typeof cacheTtlMs === 'number'
      ? Math.max(0, cacheTtlMs)
      : isBrowserDom && canUseReadDedupe
      ? 2_000
      : 0;
  const authFingerprint = getAuthToken()
    ? `tok:${getAuthToken()!.slice(-12)}`
    : 'cookie';
  const readCacheKey = canUseReadDedupe ? `${authFingerprint}:${path}` : '';

  if (isMutatingMethod) {
    clearSecurityReadCache();
  }

  if (canUseReadDedupe && effectiveCacheTtlMs > 0) {
    const cached = recentGetResponses.get(readCacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.payload as ApiResponseEnvelope<T>;
    }
    if (cached) {
      recentGetResponses.delete(readCacheKey);
    }
  }

  if (canUseReadDedupe) {
    const existingPromise = inFlightGetRequests.get(readCacheKey);
    if (existingPromise) {
      return existingPromise as Promise<ApiResponseEnvelope<T>>;
    }
  }

  const callerHeaders = normalizeHeaders(fetchOptions.headers);
  const callerHasIdempotencyHeader = Object.keys(callerHeaders).some(
    (k) => k.toLowerCase() === 'idempotency-key'
  );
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
        ...callerHeaders,
      },
    };
  };

  const executeFetch = async (): Promise<Response> => {
    const requestInit = buildRequestInit();
    let res: Response;
    let attempts = 0;
    // Never blindly retry mutating requests (POST/PUT/PATCH/DELETE) whose server commit status is uncertain.
    const maxAttempts = isSafeReadMethod ? 3 : 1;

    while (attempts < maxAttempts) {
      attempts++;
      try {
        res = await performFetchWithTimeout(targetUrl, requestInit, timeoutMs);
      } catch (firstErr) {
        if (isSafeReadMethod && attempts < maxAttempts && !fetchOptions.signal?.aborted) {
          await new Promise((r) => setTimeout(r, attempts * 500));
          continue;
        }
        throw firstErr;
      }

      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (isSafeReadMethod && res.status === 200 && ct.includes('text/html')) {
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

  const executeSingleRequest = async (): Promise<ApiResponseEnvelope<T>> => {
    try {
      response = await executeFetch();
    } catch (err) {
      throw buildNetworkError(
        endpoint,
        err,
        suppressNetworkErrorLog,
        Boolean(fetchOptions.signal?.aborted),
        isMutatingMethod
      );
    }

    let parsed = await parseResponsePayload(response);

    // HTTP 401 is strictly pre-commit (rejected by auth middleware before executing any mutation handler).
    if (
      response.status === 401 &&
      !hasRetriedAuth &&
      shouldAttemptSessionRefresh &&
      !fetchOptions.signal?.aborted
    ) {
      hasRetriedAuth = true;
      const refreshed = await attemptServerSessionRefresh();
      if (refreshed) {
        try {
          response = await executeFetch();
        } catch (err) {
          throw buildNetworkError(
            endpoint,
            err,
            suppressNetworkErrorLog,
            Boolean(fetchOptions.signal?.aborted),
            isMutatingMethod
          );
        }
        if (response.status === 401 && lastRefreshUsedCache && !fetchOptions.signal?.aborted) {
          const forcedRefresh = await attemptServerSessionRefresh({ force: true });
          if (forcedRefresh) {
            try {
              response = await executeFetch();
            } catch (err) {
              throw buildNetworkError(
                endpoint,
                err,
                suppressNetworkErrorLog,
                Boolean(fetchOptions.signal?.aborted),
                isMutatingMethod
              );
            }
          }
        }
        parsed = await parseResponsePayload(response);
      }
    }

    const { contentType, payload } = parsed;

    if (!response.ok || !payload.success) {
      const nestedErrObj = (payload as unknown as { error?: { message?: string; code?: string } })?.error;
      const dataErrCode =
        payload.data &&
        typeof payload.data === 'object' &&
        !Array.isArray(payload.data) &&
        typeof (payload.data as { code?: unknown }).code === 'string'
          ? String((payload.data as { code?: string }).code).trim()
          : '';
      const errCode = nestedErrObj?.code
        ? String(nestedErrObj.code)
        : dataErrCode
          ? dataErrCode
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
        clearSecurityReadCache();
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

    if (isMutatingMethod) {
      clearSecurityReadCache();
    } else if (canUseReadDedupe && effectiveCacheTtlMs > 0 && payload.success) {
      recentGetResponses.set(readCacheKey, {
        expiresAt: Date.now() + effectiveCacheTtlMs,
        payload,
      });
    }

    return payload;
  };

  if (canUseReadDedupe) {
    const reqPromise = executeSingleRequest().finally(() => {
      if (inFlightGetRequests.get(readCacheKey) === reqPromise) {
        inFlightGetRequests.delete(readCacheKey);
      }
    });
    inFlightGetRequests.set(readCacheKey, reqPromise);
    return reqPromise;
  }

  return executeSingleRequest();
}

export { attemptServerSessionRefresh };
