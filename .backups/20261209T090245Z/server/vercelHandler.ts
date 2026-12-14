import 'dotenv/config';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createApp } from './app.js';
import { getCaptchaConfig, issueStatelessSvgCaptcha } from './captchaService.js';
import {
  applyRateLimitHeaders,
  evaluateRequestRateLimit,
  formatRateLimitUnavailableMessage,
  resolveRateLimitPolicies,
} from './rateLimiter.js';
import { preloadFirebaseAdminModules } from './firebaseAdminDb.js';
import { SecurityStore } from './securityStore.js';

declare global {
  var __munStore: SecurityStore | undefined;
  var __munApp: ReturnType<typeof createApp> | undefined;
}

function getServerlessApp() {
  if (!globalThis.__munStore) {
    globalThis.__munStore = new SecurityStore();
  }
  if (!globalThis.__munApp) {
    globalThis.__munApp = createApp(globalThis.__munStore, {
      enableRateLimit: true,
      enableReportScheduler: false,
      enableBackupScheduler: false,
    });
  }
  return globalThis.__munApp;
}

function readSingleSafePathHeader(val: string | string[] | undefined): string {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > 2048 || /[\r\n\0]/.test(trimmed)) return '';
  return trimmed;
}

export function normalizeVercelApiUrl(req: IncomingMessage): void {
  const rawUrl = req.url || '/api';
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl, 'https://app.muncomputer.org');
  } catch {
    req.url = '/api';
    return;
  }
  const forwardedPathParam = parsedUrl.searchParams.get('__path');
  if (forwardedPathParam !== null) {
    parsedUrl.searchParams.delete('__path');
  }

  let resolvedPath = parsedUrl.pathname;
  if (
    resolvedPath === '/api/index' ||
    resolvedPath === '/api/index.ts' ||
    resolvedPath === '/api/index.js' ||
    resolvedPath === '/api/index.mjs'
  ) {
    const fwdHeader =
      (typeof forwardedPathParam === 'string' && !/[\r\n\0]/.test(forwardedPathParam)
        ? forwardedPathParam.trim()
        : '') ||
      readSingleSafePathHeader(req.headers['x-vercel-forwarded-url']) ||
      readSingleSafePathHeader(req.headers['x-vercel-original-uri']) ||
      readSingleSafePathHeader(req.headers['x-forwarded-uri']) ||
      readSingleSafePathHeader(req.headers['x-rewrite-url']);
    if (fwdHeader && !fwdHeader.startsWith('/api/index')) {
      try {
        const fwdParsed = new URL(fwdHeader, 'https://app.muncomputer.org');
        if (fwdParsed.origin === 'https://app.muncomputer.org') {
          resolvedPath = fwdParsed.pathname;
          fwdParsed.searchParams.forEach((v, k) => {
            if (k !== '__path' && !parsedUrl.searchParams.has(k)) {
              parsedUrl.searchParams.set(k, v);
            }
          });
        }
      } catch {
        // Fall through
      }
    }
  }

  if (resolvedPath !== '/api' && !resolvedPath.startsWith('/api/')) {
    resolvedPath = resolvedPath.startsWith('/') ? `/api${resolvedPath}` : `/api/${resolvedPath}`;
  }
  const qs = parsedUrl.searchParams.toString();
  req.url = qs ? `${resolvedPath}?${qs}` : resolvedPath;
}

function sendJsonServerError(
  req: IncomingMessage,
  res: ServerResponse,
  label: string,
  err: unknown
): void {
  const rawStatus =
    err && typeof err === 'object'
      ? Number((err as { status?: unknown; statusCode?: unknown }).status ?? (err as { statusCode?: unknown }).statusCode)
      : NaN;
  const statusCode =
    Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;
  const safeReason =
    err instanceof Error && err.message
      ? err.message.replace(/[\r\n]+/g, ' ').replace(/\/[^\s]+/g, '[path]').slice(0, 160)
      : 'Internal authentication API error.';
  console.error(`[${label}] ${req.method || 'GET'} ${req.url || '/api'}`, {
    statusCode,
    message: safeReason,
  });
  if (!res.headersSent && !res.writableEnded) {
    res.statusCode = statusCode;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(
      JSON.stringify({
        success: false,
        message: statusCode < 500 ? safeReason : `${label}: ${safeReason}`,
        data: null,
        meta: { timestamp: new Date().toISOString() },
      })
    );
  }
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    normalizeVercelApiUrl(req);
    const reqPath = (req.url || '/api').split('?')[0];
    if ((req.method || 'GET').toUpperCase() === 'GET' && reqPath === '/api/auth/captcha') {
      await preloadFirebaseAdminModules();
      const captchaPolicy = resolveRateLimitPolicies().captcha_fetch;
      const decision = await evaluateRequestRateLimit({
        req,
        policy: captchaPolicy,
        localBucketsMap: globalThis.__munStore?.rateLimitBuckets,
        dedupeKey: 'captcha_fetch',
      });
      applyRateLimitHeaders(res, decision);
      if (!decision.allowed) {
        const status = decision.unavailable ? 503 : 429;
        const message = decision.unavailable
          ? formatRateLimitUnavailableMessage(decision)
          : captchaPolicy.message;
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
        res.setHeader('Pragma', 'no-cache');
        res.end(
          JSON.stringify({
            success: false,
            message,
            data: null,
            meta: { timestamp: new Date().toISOString() },
          })
        );
        return;
      }

      const captchaCfg = getCaptchaConfig();
      if (captchaCfg.misconfigured) {
        res.statusCode = 503;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
        res.setHeader('Pragma', 'no-cache');
        res.end(
          JSON.stringify({
            success: false,
            message: captchaCfg.configError || 'CAPTCHA provider configuration is incomplete.',
            data: null,
            meta: { timestamp: new Date().toISOString() },
          })
        );
        return;
      }

      const svgChallenge = captchaCfg.provider === 'svg' ? issueStatelessSvgCaptcha() : null;
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
      res.setHeader('Pragma', 'no-cache');
      res.end(
        JSON.stringify({
          success: true,
          message: 'OK',
          data: {
            provider: captchaCfg.provider,
            siteKey: captchaCfg.siteKey,
            challengeId: svgChallenge?.captchaId ?? null,
            svg: svgChallenge?.svg ?? null,
            questionHint:
              svgChallenge?.questionHint ??
              (captchaCfg.provider === 'turnstile'
                ? 'Complete Cloudflare Turnstile verification'
                : 'Complete Google reCAPTCHA verification'),
          },
          meta: { timestamp: new Date().toISOString() },
        })
      );
      return;
    }
    const app = getServerlessApp();
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        res.removeListener('finish', done);
        res.removeListener('close', done);
        res.removeListener('error', onResError);
        resolve();
      };
      const onResError = (resErr: unknown) => {
        sendJsonServerError(req, res, 'Serverless Response Error', resErr);
        done();
      };

      res.once('finish', done);
      res.once('close', done);
      res.once('error', onResError);

      try {
        (app as unknown as (req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) => void)(
          req,
          res,
          (err?: unknown) => {
            if (err) {
              sendJsonServerError(req, res, 'Serverless API Execution Error', err);
            } else if (!res.headersSent && !res.writableEnded) {
              res.statusCode = 404;
              res.setHeader('Content-Type', 'application/json; charset=utf-8');
              res.end(
                JSON.stringify({
                  success: false,
                  message: `API endpoint not found: ${req.method || 'GET'} ${req.url || '/api'}`,
                  data: null,
                  meta: { timestamp: new Date().toISOString() },
                })
              );
            }
            done();
          }
        );
      } catch (innerErr) {
        sendJsonServerError(req, res, 'Serverless API Dispatch Error', innerErr);
        done();
      }
    });
  } catch (err) {
    sendJsonServerError(req, res, 'Server initialization error', err);
  }
}

