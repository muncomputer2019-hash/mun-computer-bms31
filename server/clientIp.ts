import type { IncomingMessage } from 'node:http';
import net from 'node:net';

export type ClientIpSource =
  | 'vercel-forwarded-for'
  | 'x-real-ip'
  | 'x-forwarded-for'
  | 'trusted-proxy-forwarded-for'
  | 'socket'
  | 'fallback';

export interface ClientIpInfo {
  /**
   * Canonical normalized client IPv4/IPv6 address when verified, or 'unknown' when
   * client IP cannot be reliably established. Never returns unvalidated header garbage.
   */
  ip: string;
  /**
   * Safe identity key for rate limiting. Always non-empty; uses 'ip:<canonical>'
   * when verified, or a bounded shared fallback bucket 'unverified:fallback' when
   * an authoritative IP cannot be verified.
   */
  rateLimitIdentity: string;
  /**
   * True only when extracted from a verified TCP socket peer (direct mode) or an
   * established trusted proxy header in a verified proxy environment (Vercel / configured proxy).
   */
  verified: boolean;
  source: ClientIpSource;
}

const CONTROL_OR_SPACE_RE = /[\s\r\n\0<>'"]/;

function extractIpv4FromMappedHextets(high: number, low: number): string {
  return `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;
}

function expandIpv6Hextets(addr: string): number[] | null {
  const clean = addr.toLowerCase();
  // Convert trailing embedded IPv4 (e.g., ::ffff:203.0.113.5 or 0:0:0:0:0:ffff:203.0.113.5)
  const lastColon = clean.lastIndexOf(':');
  let working = clean;
  if (lastColon !== -1 && clean.slice(lastColon + 1).includes('.')) {
    const ipv4Part = clean.slice(lastColon + 1);
    if (net.isIP(ipv4Part) !== 4) return null;
    const octets = ipv4Part.split('.').map((n) => Number(n));
    if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
      return null;
    }
    const h1 = ((octets[0] << 8) | octets[1]).toString(16);
    const h2 = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${clean.slice(0, lastColon)}:${h1}:${h2}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && missing < 1) return null;

  const allParts = halves.length === 2
    ? [...left, ...Array<string>(missing).fill('0'), ...right]
    : left;
  if (allParts.length !== 8) return null;

  const hextets: number[] = [];
  for (const part of allParts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    hextets.push(Number.parseInt(part, 16));
  }
  return hextets;
}

/**
 * Formats 8 16-bit hextets to canonical RFC 5952 lowercase compressed IPv6 string,
 * and unwraps IPv4-mapped IPv6 (::ffff:0:0/96) to canonical IPv4.
 */
function canonicalizeIpv6(raw: string): string | null {
  const hextets = expandIpv6Hextets(raw);
  if (!hextets) return null;

  // ::ffff:a.b.c.d -> canonical IPv4
  if (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff
  ) {
    return extractIpv4FromMappedHextets(hextets[6], hextets[7]);
  }

  // RFC 5952 longest run of >=2 zeros compressed to '::' (first tie wins)
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i += 1) {
    if (hextets[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen += 1;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }

  if (bestLen < 2) {
    return hextets.map((h) => h.toString(16)).join(':');
  }

  const left = hextets.slice(0, bestStart).map((h) => h.toString(16)).join(':');
  const right = hextets.slice(bestStart + bestLen).map((h) => h.toString(16)).join(':');
  return `${left}::${right}`;
}

/**
 * Parses and canonicalizes an IPv4, IPv6, IPv4-mapped IPv6, or bracketed/port-suffixed
 * IP literal. Returns null for any malformed or non-IP value.
 */
export function normalizeIpAddress(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s || s.length > 128 || CONTROL_OR_SPACE_RE.test(s)) {
    return null;
  }

  // Strip IPv6 brackets and optional :port -> e.g. "[2001:db8::1]:443"
  if (s.startsWith('[')) {
    const closeIdx = s.indexOf(']');
    if (closeIdx <= 1) return null;
    const afterBracket = s.slice(closeIdx + 1);
    if (afterBracket && !/^:\d{1,5}$/.test(afterBracket)) {
      return null;
    }
    s = s.slice(1, closeIdx);
  } else if (s.includes('.') && s.includes(':') && !s.includes('::') && s.split(':').length === 2) {
    // Strip IPv4:port -> e.g. "203.0.113.5:54321"
    const [hostPart, portPart] = s.split(':');
    if (/^\d{1,5}$/.test(portPart) && net.isIP(hostPart) === 4) {
      s = hostPart;
    }
  }

  // Strip IPv6 zone identifier if present (e.g., fe80::1%eth0)
  const pctIdx = s.indexOf('%');
  if (pctIdx !== -1) {
    const zone = s.slice(pctIdx + 1);
    if (!zone || !/^[a-zA-Z0-9._-]{1,32}$/.test(zone)) {
      return null;
    }
    s = s.slice(0, pctIdx);
  }

  const family = net.isIP(s);
  if (family === 4) {
    const octets = s.split('.').map((o) => Number(o));
    if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
      return null;
    }
    return octets.join('.');
  }
  if (family === 6) {
    return canonicalizeIpv6(s);
  }
  return null;
}

function isNonZeroPublicOrDocIpv4(canonicalIp: string): boolean {
  const octets = canonicalIp.split('.').map((o) => Number(o));
  if (octets.length !== 4) return false;
  const [a, b] = octets;
  if (a === 0) return false; // 0.0.0.0/8 unspecified
  if (a === 10) return false; // 10.0.0.0/8 RFC1918 private
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 CGNAT
  if (a === 127) return false; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return false; // 169.254.0.0/16 link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12 RFC1918 private
  if (a === 192 && b === 168) return false; // 192.168.0.0/16 RFC1918 private
  if (a >= 224) return false; // multicast / reserved / broadcast
  return true;
}

export function isPublicRoutableIp(canonicalIp: string): boolean {
  const family = net.isIP(canonicalIp);
  if (family === 4) {
    return isNonZeroPublicOrDocIpv4(canonicalIp);
  }
  if (family === 6) {
    const hextets = expandIpv6Hextets(canonicalIp);
    if (!hextets) return false;
    const isAllZero = hextets.every((h) => h === 0);
    if (isAllZero) return false; // :: unspecified
    const isLoopback =
      hextets[0] === 0 &&
      hextets[1] === 0 &&
      hextets[2] === 0 &&
      hextets[3] === 0 &&
      hextets[4] === 0 &&
      hextets[5] === 0 &&
      hextets[6] === 0 &&
      hextets[7] === 1;
    if (isLoopback) return false; // ::1
    if ((hextets[0] & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
    if ((hextets[0] & 0xfe00) === 0xfc00) return false; // fc00::/7 unique local
    if ((hextets[0] & 0xff00) === 0xff00) return false; // ff00::/8 multicast
    return true;
  }
  return false;
}

type ParsedIpHeader =
  | { status: 'absent' }
  | { status: 'invalid' }
  | { status: 'valid'; ip: string };

type ParsedHeaderList =
  | { status: 'absent' }
  | { status: 'invalid' }
  | { status: 'valid'; tokens: string[] };

function readRawHeaderTokens(
  headers: IncomingMessage['headers'] | undefined,
  name: string
): ParsedHeaderList {
  if (!headers) return { status: 'absent' };
  const val = headers[name];
  if (val === undefined) return { status: 'absent' };

  let rawItems: string[];
  if (typeof val === 'string') {
    rawItems = [val];
  } else if (Array.isArray(val)) {
    if (val.length === 0) return { status: 'absent' };
    if (val.some((item) => typeof item !== 'string')) {
      return { status: 'invalid' };
    }
    rawItems = val as string[];
  } else {
    return { status: 'invalid' };
  }

  let totalLength = 0;
  const tokens: string[] = [];
  for (const item of rawItems) {
    totalLength += item.length;
    if (totalLength > 2048 || /[\r\n\0]/.test(item)) {
      return { status: 'invalid' };
    }
    if (item.trim().length === 0) {
      if (rawItems.length === 1) return { status: 'absent' };
      return { status: 'invalid' };
    }
    const segments = item.split(',');
    for (const seg of segments) {
      const trimmed = seg.trim();
      if (!trimmed) {
        return { status: 'invalid' };
      }
      tokens.push(trimmed);
    }
  }

  if (tokens.length === 0) return { status: 'absent' };
  return { status: 'valid', tokens };
}

/**
 * Parses a single-IP edge header (`x-vercel-forwarded-for`, `x-real-ip`, or Vercel `x-forwarded-for`).
 * Rejects malformed tokens, empty segments, and conflicting duplicate/comma-separated values.
 */
function parseStrictSingleIpHeader(
  headers: IncomingMessage['headers'] | undefined,
  name: string,
  options: { requirePublicIp?: boolean } = {}
): ParsedIpHeader {
  const list = readRawHeaderTokens(headers, name);
  if (list.status !== 'valid') return list;

  let agreedIp: string | null = null;
  for (const token of list.tokens) {
    const normalized = normalizeIpAddress(token);
    if (!normalized) {
      return { status: 'invalid' };
    }
    if (options.requirePublicIp && !isPublicRoutableIp(normalized)) {
      return { status: 'invalid' };
    }
    if (agreedIp === null) {
      agreedIp = normalized;
    } else if (agreedIp !== normalized) {
      return { status: 'invalid' };
    }
  }

  return agreedIp ? { status: 'valid', ip: agreedIp } : { status: 'invalid' };
}

function validateOptionalVercelEdgeId(headers: IncomingMessage['headers'] | undefined): boolean {
  if (!headers) return true;
  const raw = headers['x-vercel-id'];
  if (raw === undefined) return true;
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256 || CONTROL_OR_SPACE_RE.test(trimmed)) {
    return false;
  }
  return true;
}

export function isVercelRuntimeEnv(): boolean {
  const v = String(process.env.VERCEL || '').trim().toLowerCase();
  const vercelEnv = String(process.env.VERCEL_ENV || '').trim().toLowerCase();
  return (
    v === '1' ||
    v === 'true' ||
    vercelEnv === 'production' ||
    vercelEnv === 'preview' ||
    vercelEnv === 'development'
  );
}

function getTrustedProxyAllowlist(): Set<string> {
  const raw = String(process.env.TRUSTED_PROXY_IPS || '').trim();
  const set = new Set<string>();
  if (!raw) return set;
  for (const token of raw.split(',')) {
    const norm = normalizeIpAddress(token);
    if (norm) set.add(norm);
  }
  return set;
}

function unverifiedFallback(): ClientIpInfo {
  return {
    ip: 'unknown',
    rateLimitIdentity: 'unverified:fallback',
    verified: false,
    source: 'fallback',
  };
}

/**
 * Centralized, proxy-aware client IP extractor.
 *
 * Verified trust model:
 * - Express `trust proxy` remains disabled (`false`) so Express never implicitly trusts
 *   arbitrary `X-Forwarded-For` values.
 * - On Vercel Serverless (`VERCEL=1` / `VERCEL_ENV`), official Vercel Edge documentation
 *   confirms Vercel overwrites incoming `x-forwarded-for`, `x-real-ip`, and
 *   `x-vercel-forwarded-for` to the same single connecting public client IP (unless Enterprise
 *   Trusted Proxy is configured, which this deployment does not use). Accordingly:
 *     1) `x-vercel-forwarded-for` MUST be present and parse to a single public canonical IP
 *        (duplicate/array values must agree; no arbitrary chain or private/loopback IP).
 *     2) At least one corroborating Vercel edge IP header (`x-real-ip` or `x-forwarded-for`)
 *        MUST be present, parse as a single public canonical IP, and match
 *        `x-vercel-forwarded-for` (if both are present, all three must agree).
 *     3) Bare `x-forwarded-for` or `x-real-ip` without `x-vercel-forwarded-for`, or any
 *        conflicting/malformed/duplicate header combination, fails closed to
 *        `'unverified:fallback'` rather than trusting rightmost forged entries.
 * - Outside Vercel, `x-vercel-*` headers are NEVER trusted. Forwarded headers are ONLY
 *   consulted if `TRUSTED_PROXY_IPS` explicitly allowlists `req.socket.remoteAddress`, walking
 *   `x-forwarded-for` right-to-left while rejecting malformed rightmost hops.
 * - Otherwise (direct Node/local server or untrusted peer), forwarding headers are ignored
 *   and `req.socket.remoteAddress` is used.
 */
export function extractClientIp(req: IncomingMessage): ClientIpInfo {
  const socketIp = normalizeIpAddress(req.socket?.remoteAddress);
  const inVercel = isVercelRuntimeEnv();

  if (inVercel) {
    if (!validateOptionalVercelEdgeId(req.headers)) {
      return unverifiedFallback();
    }

    const vff = parseStrictSingleIpHeader(req.headers, 'x-vercel-forwarded-for', {
      requirePublicIp: true,
    });
    if (vff.status !== 'valid') {
      return unverifiedFallback();
    }

    const realIp = parseStrictSingleIpHeader(req.headers, 'x-real-ip', {
      requirePublicIp: true,
    });
    if (realIp.status === 'invalid') {
      return unverifiedFallback();
    }

    const xff = parseStrictSingleIpHeader(req.headers, 'x-forwarded-for', {
      requirePublicIp: true,
    });
    if (xff.status === 'invalid') {
      return unverifiedFallback();
    }

    // Require at least one corroborating Vercel-overwritten IP header and strict agreement
    if (realIp.status === 'absent' && xff.status === 'absent') {
      return unverifiedFallback();
    }
    if (realIp.status === 'valid' && realIp.ip !== vff.ip) {
      return unverifiedFallback();
    }
    if (xff.status === 'valid' && xff.ip !== vff.ip) {
      return unverifiedFallback();
    }

    return {
      ip: vff.ip,
      rateLimitIdentity: `ip:${vff.ip}`,
      verified: true,
      source: 'vercel-forwarded-for',
    };
  }

  const trustedProxies = getTrustedProxyAllowlist();
  if (socketIp && trustedProxies.has(socketIp)) {
    const xffList = readRawHeaderTokens(req.headers, 'x-forwarded-for');
    if (xffList.status === 'valid') {
      for (let i = xffList.tokens.length - 1; i >= 0; i -= 1) {
        const candidate = normalizeIpAddress(xffList.tokens[i]);
        if (!candidate) {
          // Stop on malformed rightmost hop instead of skipping to attacker-controlled leftmost values
          return unverifiedFallback();
        }
        if (trustedProxies.has(candidate)) {
          continue;
        }
        if (candidate === '0.0.0.0' || candidate === '::') {
          return unverifiedFallback();
        }
        return {
          ip: candidate,
          rateLimitIdentity: `ip:${candidate}`,
          verified: true,
          source: 'trusted-proxy-forwarded-for',
        };
      }
      return unverifiedFallback();
    }
    if (xffList.status === 'invalid') {
      return unverifiedFallback();
    }

    const realIp = parseStrictSingleIpHeader(req.headers, 'x-real-ip');
    if (
      realIp.status === 'valid' &&
      !trustedProxies.has(realIp.ip) &&
      realIp.ip !== '0.0.0.0' &&
      realIp.ip !== '::'
    ) {
      return {
        ip: realIp.ip,
        rateLimitIdentity: `ip:${realIp.ip}`,
        verified: true,
        source: 'x-real-ip',
      };
    }
    return unverifiedFallback();
  }

  if (socketIp && socketIp !== '0.0.0.0' && socketIp !== '::') {
    return {
      ip: socketIp,
      rateLimitIdentity: `ip:${socketIp}`,
      verified: true,
      source: 'socket',
    };
  }

  return unverifiedFallback();
}

/**
 * Convenience helper replacing legacy duplicated `getClientIp` / `getIp` helpers.
 * Always returns a validated canonical IP or `'unknown'`.
 */
export function getClientIp(req: IncomingMessage): string {
  return extractClientIp(req).ip;
}
