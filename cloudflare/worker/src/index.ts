/**
 * Cloudflare Worker for https://app.muncomputer.org/api/*
 *
 * - Serves GET /api/auth/captcha directly at the edge with exact `cap1.*`
 *   HMAC-SHA256 token compatibility matching server/captchaService.ts.
 * - Reverse-proxies all other /api/* routes (login, Fast2SMS OTP, TOTP,
 *   Firebase session bridge, ERP APIs) to BACKEND_ORIGIN (existing Vercel
 *   deployment) so MFA/OTP and sessions remain 100% compatible.
 * - Guarantees JSON responses (never SPA HTML) with Cache-Control: no-store
 *   and strict CORS headers scoped to https://app.muncomputer.org.
 */

export interface Env {
  /** Required secret: must match Vercel's SESSION_SECRET (or JWT_SECRET). */
  SESSION_SECRET?: string;
  /** Optional fallback secret if SESSION_SECRET is not set. */
  JWT_SECRET?: string;
  /** Optional: "svg" (default) | "turnstile" | "recaptcha" */
  CAPTCHA_PROVIDER?: string;
  /** Required when CAPTCHA_PROVIDER is turnstile or recaptcha. */
  CAPTCHA_SITE_KEY?: string;
  /** Secret: required when CAPTCHA_PROVIDER is turnstile or recaptcha. */
  CAPTCHA_SECRET_KEY?: string;
  /**
   * Required for non-captcha /api/* routes: your existing Vercel deployment
   * origin, e.g. "https://mun-computer-bms.vercel.app" (must be HTTPS, never
   * app.muncomputer.org itself to avoid proxy loops).
   */
  BACKEND_ORIGIN?: string;
  /** Optional comma-separated extra allowed CORS origins. */
  ALLOWED_ORIGINS?: string;
}

const DEFAULT_ALLOWED_ORIGINS = ['https://app.muncomputer.org'];
const CAPTCHA_TTL_MS = 10 * 60_000;
const CAPTCHA_CHARS = 'ACDEFHJKMNPRTUVWXY34679';
const UPSTREAM_TIMEOUT_MS = 15_000;

function parseAllowedOrigins(env: Env): Set<string> {
  const allowed = new Set<string>(DEFAULT_ALLOWED_ORIGINS);
  const extra = (env.ALLOWED_ORIGINS || '').trim();
  if (extra) {
    for (const raw of extra.split(',')) {
      const cleaned = raw.trim().replace(/\/+$/, '');
      if (cleaned.startsWith('https://')) {
        allowed.add(cleaned);
      }
    }
  }
  return allowed;
}

function buildCorsHeaders(request: Request, env: Env): Record<string, string> {
  const origin = (request.headers.get('Origin') || '').trim().replace(/\/+$/, '');
  const allowedOrigins = parseAllowedOrigins(env);
  const matchedOrigin =
    origin && allowedOrigins.has(origin) ? origin : 'https://app.muncomputer.org';

  return {
    'Access-Control-Allow-Origin': matchedOrigin,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers':
      'Content-Type, Authorization, X-CSRF-Token, X-Requested-With, Idempotency-Key',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

function jsonResponse(
  request: Request,
  env: Env,
  body: Record<string, unknown>,
  status = 200
): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
    Pragma: 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    ...buildCorsHeaders(request, env),
  });
  return new Response(JSON.stringify(body), { status, headers });
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function randomHex(byteCount: number): string {
  const buf = new Uint8Array(byteCount);
  crypto.getRandomValues(buf);
  return bytesToHex(buf);
}

function randomCaptchaCode(length = 5): string {
  // Rejection sampling prevents modulo bias
  const alphabetLen = CAPTCHA_CHARS.length;
  const maxUnbiased = Math.floor(256 / alphabetLen) * alphabetLen;
  let code = '';
  const buf = new Uint8Array(16);
  while (code.length < length) {
    crypto.getRandomValues(buf);
    for (let i = 0; i < buf.length && code.length < length; i += 1) {
      if (buf[i] < maxUnbiased) {
        code += CAPTCHA_CHARS[buf[i] % alphabetLen];
      }
    }
  }
  return code;
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return bytesToHex(new Uint8Array(signature));
}

function buildCaptchaSvg(code: string): string {
  const svgLetters = code
    .split('')
    .map((ch, idx) => {
      const x = 22 + idx * 30;
      const y = 31 + (idx % 2 === 0 ? -2 : 2);
      const rot = idx % 2 === 0 ? -5 : 5;
      return `<text x="${x}" y="${y}" transform="rotate(${rot} ${x} ${y})" font-family="ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace" font-size="23" font-weight="700" fill="#0a0a0a">${ch}</text>`;
    })
    .join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="176" height="48" viewBox="0 0 176 48" role="img" aria-label="Security verification code">
    <rect width="176" height="48" rx="6" fill="#fafafa" stroke="#e5e5e5"/>
    <line x1="8" y1="12" x2="168" y2="16" stroke="#e4e4e7" stroke-width="1"/>
    <line x1="10" y1="38" x2="166" y2="34" stroke="#e4e4e7" stroke-width="1"/>
    ${svgLetters}
  </svg>`;
}

async function handleGetCaptcha(request: Request, env: Env): Promise<Response> {
  const providerRaw = (env.CAPTCHA_PROVIDER || '').trim().toLowerCase();
  const siteKey = (env.CAPTCHA_SITE_KEY || '').trim();
  const secretKey = (env.CAPTCHA_SECRET_KEY || '').trim();

  if (providerRaw === 'turnstile' || providerRaw === 'recaptcha') {
    if (!siteKey || !secretKey) {
      return jsonResponse(
        request,
        env,
        {
          success: false,
          message: `${providerRaw.toUpperCase()} CAPTCHA requires both CAPTCHA_SITE_KEY and CAPTCHA_SECRET_KEY.`,
          data: null,
          meta: { timestamp: new Date().toISOString() },
        },
        503
      );
    }

    return jsonResponse(request, env, {
      success: true,
      message: 'OK',
      data: {
        provider: providerRaw,
        siteKey,
        challengeId: null,
        svg: null,
        questionHint:
          providerRaw === 'turnstile'
            ? 'Complete Cloudflare Turnstile verification'
            : 'Complete Google reCAPTCHA verification',
      },
      meta: { timestamp: new Date().toISOString() },
    });
  }

  // Exact signing parity with server/captchaCrypto.ts + server/captchaService.ts
  const signingSecret = (env.SESSION_SECRET || env.JWT_SECRET || '').trim();
  if (!signingSecret) {
    return jsonResponse(
      request,
      env,
      {
        success: false,
        message: 'CAPTCHA signing secret is not configured on edge Worker.',
        data: null,
        meta: { timestamp: new Date().toISOString() },
      },
      503
    );
  }

  const code = randomCaptchaCode(5);
  const nonce = randomHex(12);
  const expiresAt = Date.now() + CAPTCHA_TTL_MS;
  const answerHash = await hmacSha256Hex(signingSecret, `${nonce}:${code.toUpperCase()}`);
  const sig = await hmacSha256Hex(
    signingSecret,
    `captcha-v1-sig:${expiresAt}:${nonce}:${answerHash}`
  );
  const challengeId = `cap1.${expiresAt}.${nonce}.${answerHash}.${sig}`;

  return jsonResponse(request, env, {
    success: true,
    message: 'OK',
    data: {
      provider: 'svg',
      siteKey: '',
      challengeId,
      svg: buildCaptchaSvg(code),
      questionHint: 'Enter the 5-character code',
    },
    meta: { timestamp: new Date().toISOString() },
  });
}

function resolveValidatedBackendOrigin(rawOrigin: string | undefined, requestHost: string): URL | null {
  const cleaned = (rawOrigin || '').trim().replace(/\/+$/, '');
  if (!cleaned) return null;

  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();

  // Reject self-proxy loops and private/loopback/metadata hosts
  if (
    host === requestHost.toLowerCase() ||
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '169.254.169.254' ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
  ) {
    return null;
  }

  return parsed;
}

async function proxyApiToBackend(request: Request, env: Env, url: URL): Promise<Response> {
  const backendOrigin = resolveValidatedBackendOrigin(env.BACKEND_ORIGIN, url.hostname);
  if (!backendOrigin) {
    return jsonResponse(
      request,
      env,
      {
        success: false,
        message: 'Backend API origin (BACKEND_ORIGIN) is not configured on Cloudflare Worker.',
        data: null,
        meta: { timestamp: new Date().toISOString() },
      },
      503
    );
  }

  const upstreamUrl = new URL(url.pathname + url.search, backendOrigin);
  const forwardHeaders = new Headers(request.headers);
  forwardHeaders.set('Host', backendOrigin.host);
  forwardHeaders.set('X-Forwarded-Host', url.host);
  forwardHeaders.set('X-Forwarded-Proto', 'https');
  const cfIp = request.headers.get('CF-Connecting-IP');
  if (cfIp) {
    forwardHeaders.set('X-Forwarded-For', cfIp);
    forwardHeaders.set('X-Real-IP', cfIp);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  try {
    const method = request.method.toUpperCase();
    const hasBody = method !== 'GET' && method !== 'HEAD';
    const upstreamRes = await fetch(upstreamUrl.toString(), {
      method,
      headers: forwardHeaders,
      body: hasBody ? request.body : undefined,
      redirect: 'manual',
      signal: controller.signal,
    });

    const contentType = (upstreamRes.headers.get('content-type') || '').toLowerCase();

    // Never pass an accidental HTML fallback page back to SPA API callers
    if (contentType.includes('text/html')) {
      return jsonResponse(
        request,
        env,
        {
          success: false,
          message: `Upstream backend returned HTML instead of JSON (HTTP ${upstreamRes.status} on ${url.pathname}). Verify BACKEND_ORIGIN routing.`,
          data: null,
          meta: { timestamp: new Date().toISOString() },
        },
        502
      );
    }

    const resHeaders = new Headers(upstreamRes.headers);
    const cors = buildCorsHeaders(request, env);
    for (const [k, v] of Object.entries(cors)) {
      resHeaders.set(k, v);
    }
    resHeaders.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    resHeaders.set('Pragma', 'no-cache');

    return new Response(upstreamRes.body, {
      status: upstreamRes.status,
      statusText: upstreamRes.statusText,
      headers: resHeaders,
    });
  } catch {
    return jsonResponse(
      request,
      env,
      {
        success: false,
        message: 'Backend API is temporarily unreachable. Please retry in a moment.',
        data: null,
        meta: { timestamp: new Date().toISOString() },
      },
      502
    );
  } finally {
    clearTimeout(timeout);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();

    // CORS preflight for /api/*
    if (method === 'OPTIONS' && url.pathname.startsWith('/api')) {
      return new Response(null, {
        status: 204,
        headers: {
          ...buildCorsHeaders(request, env),
          'Cache-Control': 'no-store',
        },
      });
    }

    // Fast edge CAPTCHA endpoint (compatible with backend cap1.* verification)
    if (method === 'GET' && url.pathname === '/api/auth/captcha') {
      return handleGetCaptcha(request, env);
    }

    // Proxy all remaining /api/* endpoints to existing Vercel backend
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      return proxyApiToBackend(request, env, url);
    }

    return jsonResponse(
      request,
      env,
      {
        success: false,
        message: `API endpoint not found: ${method} ${url.pathname}`,
        data: null,
        meta: { timestamp: new Date().toISOString() },
      },
      404
    );
  },
};
