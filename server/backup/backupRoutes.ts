import { Express, Request, RequestHandler, Response } from 'express';
import type { SecurityStore } from '../securityStore.js';
import { FirestorePersistenceError } from '../firebaseAdminDb.js';
import { ServerUser } from '../types.js';
import { BackupOrchestrator } from './backupOrchestrator.js';
import { BackupComponentType } from './backupTypes.js';

function errStatus(err: unknown, fallback: number): number {
  return err instanceof FirestorePersistenceError ? err.statusCode : fallback;
}

interface AuthedRequest extends Request {
  authUser?: ServerUser;
}

function ok(res: Response, data: unknown, message = 'OK', status = 200) {
  return res.status(status).json({
    success: true,
    message,
    data,
    meta: { timestamp: new Date().toISOString() },
  });
}

function fail(res: Response, message: string, status = 400) {
  return res.status(status).json({
    success: false,
    message,
    data: null,
    meta: { timestamp: new Date().toISOString() },
  });
}

function requireBackupAdmin(
  req: AuthedRequest,
  res: Response,
  securityStore?: SecurityStore,
  masterAdminOnly = false
): ServerUser | null {
  const actor = req.authUser;
  if (!actor) {
    fail(res, 'Unauthorized.', 401);
    return null;
  }
  const allowed = securityStore
    ? masterAdminOnly
      ? securityStore.isMasterAdminUser(actor)
      : securityStore.hasPermission(actor, 'security_logs', 'MANAGE')
    : Boolean(actor.isMasterAdmin || actor.userId === 'MC2627110001');
  if (!allowed) {
    fail(
      res,
      masterAdminOnly
        ? 'Forbidden: Only Master Admin may modify Firebase Cloud Backup configuration or execute Restore.'
        : 'Forbidden: security_logs.MANAGE permission required for Firebase Cloud Backup controls.',
      403
    );
    return null;
  }
  return actor;
}

export function validateCloudRunForwardUrl(rawUrl: string): { ok: boolean; normalized: string; error?: string } {
  const trimmed = String(rawUrl || '').replace(/\/+$/, '').trim();
  if (!trimmed) return { ok: false, normalized: '', error: 'Cloud Run backup URL is empty.' };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, normalized: '', error: 'Invalid BACKUP_CLOUD_RUN_URL format.' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, normalized: '', error: 'BACKUP_CLOUD_RUN_URL must use https://.' };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const isBlocked =
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^fc[0-9a-f]{2}:/i.test(host) ||
    /^fd[0-9a-f]{2}:/i.test(host) ||
    /^fe80:/i.test(host);
  if (isBlocked) {
    return { ok: false, normalized: '', error: 'BACKUP_CLOUD_RUN_URL cannot target private or metadata hosts.' };
  }
  return { ok: true, normalized: parsed.toString().replace(/\/+$/, '') };
}

export async function tryForwardToCloudRun<T>(
  subPath: string,
  method: string,
  body?: unknown,
  actor?: { userId: string; role: string },
  opts?: { allowInTest?: boolean; timeoutMs?: number }
): Promise<{ forwarded: boolean; status?: number; payload?: T }> {
  const cloudRunUrl = (process.env.BACKUP_CLOUD_RUN_URL || '').replace(/\/+$/, '').trim();
  const serviceToken = (process.env.BACKUP_SERVICE_AUTH_TOKEN || '').trim();
  if (!cloudRunUrl || !serviceToken || (process.env.NODE_ENV === 'test' && !opts?.allowInTest)) {
    return { forwarded: false };
  }
  const urlCheck = validateCloudRunForwardUrl(cloudRunUrl);
  if (!urlCheck.ok) {
    return {
      forwarded: true,
      status: 502,
      payload: {
        success: false,
        message: urlCheck.error || 'Backup worker endpoint configuration is invalid.',
        data: null,
        meta: { timestamp: new Date().toISOString() },
      } as unknown as T,
    };
  }
  const safePath = subPath.startsWith('/') ? subPath : `/${subPath}`;
  const timeoutMs = Math.max(50, Math.min(30_000, Number(opts?.timeoutMs ?? 15_000)));
  try {
    const resp = await fetch(`${urlCheck.normalized}${safePath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'x-backup-service-token': serviceToken,
        ...(actor ? { 'x-erp-actor-id': actor.userId, 'x-erp-actor-role': actor.role } : {}),
      },
      ...(method !== 'GET' && body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const rawText = await resp.text();
    let payload: T;
    try {
      payload = (rawText ? JSON.parse(rawText) : {}) as T;
    } catch {
      const sanitizedSnippet = rawText
        .split(serviceToken)
        .join('[REDACTED]')
        .replace(/[\r\n]+/g, ' ')
        .trim()
        .slice(0, 240);
      payload = {
        success: resp.ok,
        message: sanitizedSnippet || `Cloud Run backup worker returned HTTP ${resp.status}.`,
        data: null,
        meta: { timestamp: new Date().toISOString() },
      } as unknown as T;
    }
    return { forwarded: true, status: resp.status, payload };
  } catch (err) {
    const isTimeout =
      err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    const safeMsg = isTimeout
      ? `Cloud Run backup worker timed out after ${timeoutMs}ms.`
      : 'Cloud Run backup worker unreachable.';
    return {
      forwarded: true,
      status: isTimeout ? 504 : 502,
      payload: {
        success: false,
        message: safeMsg,
        data: null,
        meta: { timestamp: new Date().toISOString() },
      } as unknown as T,
    };
  }
}

export function registerFirebaseBackupRoutes(
  app: Express,
  requireAuth: RequestHandler,
  orchestrator: BackupOrchestrator = new BackupOrchestrator(),
  securityStore?: SecurityStore
): BackupOrchestrator {
  const prefixes = ['/api/v1/security/firebase-backup', '/api/v1/backup'];

  for (const base of prefixes) {
    app.get(`${base}/dashboard`, requireAuth, async (req: AuthedRequest, res) => {
      const actor = requireBackupAdmin(req, res, securityStore, false);
      if (!actor) return;
      try {
        await orchestrator.store.ensureHydrated();
        const forwarded = await tryForwardToCloudRun('/admin/dashboard', 'GET', undefined, actor);
        if (forwarded.forwarded) {
          return res.status(forwarded.status || 200).json(forwarded.payload);
        }
        const telemetry = await orchestrator.getDashboardTelemetry();
        return ok(res, telemetry, 'Firebase backup & restore telemetry loaded.');
      } catch (err) {
        return fail(res, err instanceof Error ? err.message : 'Unable to load backup telemetry.', errStatus(err, 500));
      }
    });

    app.put(`${base}/config`, requireAuth, async (req: AuthedRequest, res) => {
      const actor = requireBackupAdmin(req, res, securityStore, true);
      if (!actor) return;
      try {
        await orchestrator.store.ensureHydrated();
        const b = req.body ?? {};
        const forwarded = await tryForwardToCloudRun('/admin/config', 'PUT', b, actor);
        if (forwarded.forwarded) {
          return res.status(forwarded.status || 200).json(forwarded.payload);
        }
        const updated = await orchestrator.updateConfig(b, actor);
        return ok(res, updated, 'Automatic backup configuration updated.');
      } catch (err) {
        return fail(res, err instanceof Error ? err.message : 'Failed to update backup config.', errStatus(err, 400));
      }
    });

    app.post(`${base}/run`, requireAuth, async (req: AuthedRequest, res) => {
      const actor = requireBackupAdmin(req, res, securityStore, false);
      if (!actor) return;
      const b = req.body ?? {};
      const component: BackupComponentType =
        b.component === 'FIRESTORE' || b.component === 'STORAGE' || b.component === 'COMPLETE'
          ? b.component
          : 'COMPLETE';
      try {
        await orchestrator.store.ensureHydrated();
        const forwarded = await tryForwardToCloudRun(
          '/admin/run',
          'POST',
          {
            component,
            ...(typeof b.idempotencyKey === 'string' && b.idempotencyKey.trim()
              ? { idempotencyKey: b.idempotencyKey.trim() }
              : {}),
          },
          actor
        );
        if (forwarded.forwarded) {
          return res.status(forwarded.status || 200).json(forwarded.payload);
        }
        const result = await orchestrator.runBackup({
          component,
          triggerType: 'MANUAL',
          triggeredBy: actor.userId,
          actorRole: actor.role,
          idempotencyKey: typeof b.idempotencyKey === 'string' ? b.idempotencyKey : undefined,
        });
        const statusCode =
          result.record.status === 'FAILED' ? 500 : result.record.status === 'PARTIAL' ? 207 : 201;
        return ok(
          res,
          result.record,
          `${component} backup completed with status ${result.record.status}.`,
          statusCode
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Backup execution failed.';
        const statusCode = msg.toLowerCase().includes('lock') ? 409 : errStatus(err, 500);
        return fail(res, msg, statusCode);
      }
    });

    app.post(`${base}/:backupId/verify`, requireAuth, async (req: AuthedRequest, res) => {
      const actor = requireBackupAdmin(req, res, securityStore, false);
      if (!actor) return;
      try {
        await orchestrator.store.ensureHydrated();
        const forwarded = await tryForwardToCloudRun(
          `/admin/verify/${encodeURIComponent(req.params.backupId)}`,
          'POST',
          {},
          actor
        );
        if (forwarded.forwarded) {
          return res.status(forwarded.status || 200).json(forwarded.payload);
        }
        const updated = await orchestrator.verifyBackup(req.params.backupId, actor);
        return ok(res, updated, `Backup ${updated.backupId} verified: ${updated.verificationStatus}.`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Verification failed.';
        return fail(res, msg, msg.includes('not found') ? 404 : errStatus(err, 400));
      }
    });

    app.get(`${base}/:backupId/manifest`, requireAuth, async (req: AuthedRequest, res) => {
      const actor = requireBackupAdmin(req, res, securityStore, false);
      if (!actor) return;
      try {
        await orchestrator.store.ensureHydrated();
        const forwarded = await tryForwardToCloudRun(
          `/admin/manifest/${encodeURIComponent(req.params.backupId)}`,
          'GET',
          undefined,
          actor
        );
        if (forwarded.forwarded) {
          return res.status(forwarded.status || 200).json(forwarded.payload);
        }
        const manifest = await orchestrator.getAuthorizedManifest(req.params.backupId, actor);
        return ok(res, manifest, 'Authorized storage backup manifest loaded.');
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Manifest lookup failed.';
        return fail(res, msg, msg.includes('not found') ? 404 : errStatus(err, 400));
      }
    });

    app.post(`${base}/retention/run`, requireAuth, async (req: AuthedRequest, res) => {
      const actor = requireBackupAdmin(req, res, securityStore, false);
      if (!actor) return;
      try {
        await orchestrator.store.ensureHydrated();
        const forwarded = await tryForwardToCloudRun('/admin/retention/run', 'POST', {}, actor);
        if (forwarded.forwarded) {
          return res.status(forwarded.status || 200).json(forwarded.payload);
        }
        const result = await orchestrator.runRetentionCleanup(actor);
        return ok(res, result, 'Retention policy enforcement completed safely.');
      } catch (err) {
        return fail(res, err instanceof Error ? err.message : 'Retention check failed.', errStatus(err, 500));
      }
    });

    app.post(`${base}/restore/preview`, requireAuth, async (req: AuthedRequest, res) => {
      const actor = requireBackupAdmin(req, res, securityStore, true);
      if (!actor) return;
      const b = req.body ?? {};
      const scope =
        b.scope === 'FIRESTORE' || b.scope === 'STORAGE' || b.scope === 'COMPLETE'
          ? b.scope
          : 'COMPLETE';
      try {
        await orchestrator.store.ensureHydrated();
        const forwarded = await tryForwardToCloudRun('/admin/restore/preview', 'POST', b, actor);
        if (forwarded.forwarded) {
          return res.status(forwarded.status || 200).json(forwarded.payload);
        }
        const preview = await orchestrator.previewRestore({
          backupId: String(b.backupId || ''),
          scope,
          selectedPaths: Array.isArray(b.selectedPaths) ? b.selectedPaths.map(String) : undefined,
          targetProjectId: typeof b.targetProjectId === 'string' ? b.targetProjectId : undefined,
          targetDatabaseId: typeof b.targetDatabaseId === 'string' ? b.targetDatabaseId : undefined,
          targetStorageBucket:
            typeof b.targetStorageBucket === 'string' ? b.targetStorageBucket : undefined,
          actor,
        });
        return ok(res, preview, 'Restore dry-run preview generated.');
      } catch (err) {
        return fail(res, err instanceof Error ? err.message : 'Restore preview blocked.', errStatus(err, 400));
      }
    });

    app.post(`${base}/restore/execute`, requireAuth, async (req: AuthedRequest, res) => {
      const actor = requireBackupAdmin(req, res, securityStore, true);
      if (!actor) return;
      const b = req.body ?? {};
      try {
        await orchestrator.store.ensureHydrated();
        const forwarded = await tryForwardToCloudRun('/admin/restore/execute', 'POST', b, actor);
        if (forwarded.forwarded) {
          return res.status(forwarded.status || 200).json(forwarded.payload);
        }
        const record = await orchestrator.executeRestore({
          previewId: String(b.previewId || ''),
          confirmationText: String(b.confirmationText || ''),
          actor,
        });
        return ok(res, record, `Restore ${record.restoreId} completed (${record.status}).`);
      } catch (err) {
        return fail(res, err instanceof Error ? err.message : 'Restore failed.', errStatus(err, 400));
      }
    });
  }

  return orchestrator;
}
