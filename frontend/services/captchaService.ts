/**
 * Safe CAPTCHA response parser & fetcher with strict Content-Type verification
 * before JSON.parse to prevent uncaught SyntaxErrors when an edge/SPA proxy
 * returns HTML instead of JSON.
 */

export interface CaptchaChallengePayload {
  provider: 'svg' | 'turnstile' | 'recaptcha' | string;
  siteKey: string;
  challengeId: string | null;
  svg: string | null;
  questionHint: string;
}

export interface SafeJsonResult<T> {
  ok: boolean;
  status: number;
  contentType: string;
  data: T | null;
  errorMessage?: string;
}

/**
 * Verifies Content-Type is JSON (and rejects HTML documents) BEFORE calling JSON.parse.
 */
export async function safeParseJsonResponse<T>(
  response: Response,
  endpointLabel = '/api/auth/captcha'
): Promise<SafeJsonResult<T>> {
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const rawText = await response.text();
  const trimmed = rawText.trimStart();

  if (contentType.includes('text/html') || trimmed.startsWith('<')) {
    return {
      ok: false,
      status: response.status,
      contentType: contentType || 'text/html',
      data: null,
      errorMessage: `Backend API returned HTML instead of JSON (HTTP ${response.status} on ${endpointLabel}). Verify Cloudflare /api/* Worker routing.`,
    };
  }

  if (!contentType.includes('application/json')) {
    return {
      ok: false,
      status: response.status,
      contentType: contentType || 'unknown',
      data: null,
      errorMessage: `Unexpected Content-Type "${contentType || 'unknown'}" (HTTP ${response.status} on ${endpointLabel}). Expected application/json.`,
    };
  }

  try {
    const parsed = JSON.parse(rawText) as T;
    return {
      ok: response.ok,
      status: response.status,
      contentType,
      data: parsed,
    };
  } catch {
    return {
      ok: false,
      status: response.status,
      contentType,
      data: null,
      errorMessage: `Malformed JSON payload returned by ${endpointLabel} (HTTP ${response.status}).`,
    };
  }
}

/**
 * Fetches GET /api/auth/captcha with Cache-Control: no-store and Content-Type guard.
 */
export async function fetchCaptchaChallengeSafe(
  apiBaseUrl = ''
): Promise<{ ok: true; data: CaptchaChallengePayload } | { ok: false; error: string }> {
  const base = apiBaseUrl.trim().replace(/\/+$/, '');
  const endpoint = `${base}/api/auth/captcha`;

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
      headers: {
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
    });
  } catch {
    return {
      ok: false,
      error: 'Unable to reach CAPTCHA service. Check network connection and retry.',
    };
  }

  const parsed = await safeParseJsonResponse<{
    success?: boolean;
    message?: string;
    data?: CaptchaChallengePayload | null;
  }>(response, endpoint);

  if (!parsed.ok || !parsed.data) {
    return {
      ok: false,
      error:
        parsed.errorMessage ||
        parsed.data?.message ||
        `CAPTCHA request failed (HTTP ${parsed.status}).`,
    };
  }

  if (!parsed.data.success || !parsed.data.data) {
    return {
      ok: false,
      error: parsed.data.message || 'CAPTCHA service returned an empty challenge.',
    };
  }

  return { ok: true, data: parsed.data.data };
}
