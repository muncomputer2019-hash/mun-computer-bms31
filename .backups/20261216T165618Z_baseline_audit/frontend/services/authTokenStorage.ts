export const AUTH_SYNC_STORAGE_KEY = 'mun_auth_sync_event';

let inMemoryCsrfToken: string | null = null;
let inMemoryAuthToken: string | null = null;

// Clean up any legacy bearer token stored in sessionStorage from older builds
if (typeof window !== 'undefined') {
  try {
    window.sessionStorage.removeItem('mun_auth_token_v1');
  } catch {
    // Ignore storage restriction
  }
}

export function setCsrfToken(token: string | null) {
  inMemoryCsrfToken = token;
}

export function getCsrfToken(): string | null {
  return inMemoryCsrfToken || readCsrfFromCookie();
}

export function setAuthToken(token: string | null) {
  inMemoryAuthToken = token;
}

export function getAuthToken(): string | null {
  return inMemoryAuthToken;
}

export function readCsrfFromCookie(): string | null {
  if (typeof document === 'undefined') return null;
  const match = document.cookie.match(/(?:^|;\s*)mun_csrf=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

export function emitCrossTabAuthEvent(type: 'LOGIN' | 'LOGOUT'): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      AUTH_SYNC_STORAGE_KEY,
      JSON.stringify({ type, ts: Date.now(), nonce: Math.random().toString(36).slice(2, 8) })
    );
  } catch {
    // Ignore localStorage failure in restricted contexts
  }
}

export function resolveApiUrl(path: string): string {
  const configuredBase = (import.meta.env?.VITE_API_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!configuredBase || configuredBase === '/api') {
    return path;
  }
  if (configuredBase.endsWith('/api') && path.startsWith('/api/')) {
    return `${configuredBase}${path.slice(4)}`;
  }
  return `${configuredBase}${path}`;
}
