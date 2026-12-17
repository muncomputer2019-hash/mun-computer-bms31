import fs from 'node:fs';
import path from 'node:path';
import {
  FirestorePersistenceError,
  getFirebaseAdminFirestore,
  getResolvedFirebaseAdminConfig,
  isAuthoritativeFirestoreRequired,
  isFirebaseAdminActive,
  isTestRuntimeWithoutEmulator,
  logSafeFirestoreSyncError,
  preloadFirebaseAdminModules,
} from '../firebaseAdminDb.js';
import {
  BackupExecutionLock,
  RestorePreviewResult,
  SystemBackupAlert,
  SystemBackupAuditLog,
  SystemBackupConfig,
  SystemBackupHistoryRecord,
  SystemBackupJob,
  SystemBackupManifest,
  SystemRestoreHistoryRecord,
} from './backupTypes.js';

const SENSITIVE_KEY_PATTERN =
  /(api[_-]?key|secret|token|password|private[_-]?key|credential|auth[_-]?header|service[_-]?account)/i;

export function stripSensitiveBackupFields<T>(input: T): T {
  if (Array.isArray(input)) {
    return input.map((item) => stripSensitiveBackupFields(item)) as unknown as T;
  }
  if (input && typeof input === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) continue;
      if (v !== undefined) {
        out[k] = stripSensitiveBackupFields(v);
      }
    }
    return out as T;
  }
  return input;
}

export const BACKUP_COLLECTIONS = {
  config: 'system_backup_config',
  jobs: 'system_backup_jobs',
  history: 'system_backup_history',
  manifests: 'system_backup_manifests',
  restoreHistory: 'system_restore_history',
  restorePreviews: 'system_restore_previews',
  alerts: 'system_backup_alerts',
  auditLogs: 'system_backup_audit_logs',
  locks: 'system_backup_locks',
} as const;

interface PersistedBackupSnapshot {
  config: SystemBackupConfig;
  jobs: SystemBackupJob[];
  history: SystemBackupHistoryRecord[];
  manifests: SystemBackupManifest[];
  restoreHistory: SystemRestoreHistoryRecord[];
  alerts: SystemBackupAlert[];
  auditLogs: SystemBackupAuditLog[];
}

export class BackupMetadataStore {
  public config: SystemBackupConfig;
  public jobs: SystemBackupJob[] = [];
  public history: SystemBackupHistoryRecord[] = [];
  public manifests: SystemBackupManifest[] = [];
  public restoreHistory: SystemRestoreHistoryRecord[] = [];
  public alerts: SystemBackupAlert[] = [];
  public auditLogs: SystemBackupAuditLog[] = [];
  public locks = new Map<string, BackupExecutionLock>();
  public restorePreviews = new Map<string, RestorePreviewResult>();

  private readonly persistencePath: string | null;
  private readonly useAdminFirestore: boolean;
  private hydrationPromise: Promise<void> | null = null;
  private hydratedFromCloud = false;

  constructor(options?: {
    persistencePath?: string | null;
    useAdminFirestore?: boolean;
    defaultBackupBucket?: string;
  }) {
    const resolved = getResolvedFirebaseAdminConfig();
    const envBucket = (process.env.BACKUP_GCS_BUCKET || '')
      .replace(/^gs:\/\//i, '')
      .trim();
    const defaultBucket =
      (options?.defaultBackupBucket || envBucket || (resolved.projectId ? `${resolved.projectId}-mun-backups` : ''))
        .replace(/^gs:\/\//i, '')
        .trim();

    this.useAdminFirestore = options?.useAdminFirestore ?? process.env.NODE_ENV !== 'test';
    const isTestRuntime =
      process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
    if (options?.persistencePath !== undefined) {
      this.persistencePath = isTestRuntime ? options.persistencePath : null;
    } else if (isTestRuntime && process.env.MUN_FIREBASE_BACKUP_PERSISTENCE_PATH) {
      this.persistencePath = process.env.MUN_FIREBASE_BACKUP_PERSISTENCE_PATH;
    } else {
      // Production backup metadata uses Firestore rather than /tmp or workspace disk.
      this.persistencePath = null;
    }

    this.config = {
      id: 'default',
      automaticBackupEnabled: true,
      timezone: 'Asia/Kolkata',
      firestoreScheduleCron: '0 2 * * *',
      storageScheduleCron: '30 2 * * *',
      firestoreScheduleIst: '02:00 AM IST',
      storageScheduleIst: '02:30 AM IST',
      firestoreRetentionDays: 30,
      storageRetentionDays: 30,
      keepMostRecentSuccessful: true,
      neverDeleteOnlyBackup: true,
      retainFailedLogs: true,
      softDeleteProtectionDays: 30,
      sourceProjectId: resolved.projectId,
      sourceDatabaseId: resolved.firestoreDatabaseId || '(default)',
      sourceStorageBucket: resolved.storageBucket,
      backupBucket: defaultBucket,
      maxRetries: 3,
      retryBaseDelayMs: 500,
      timeoutMs: 300_000,
      updatedBy: 'SYSTEM',
      updatedAt: new Date().toISOString(),
    };

    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!this.persistencePath) return;
    try {
      if (!fs.existsSync(this.persistencePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.persistencePath, 'utf8')) as Partial<PersistedBackupSnapshot>;
      if (raw.config) {
        this.config = {
          ...this.config,
          ...raw.config,
          id: 'default',
          timezone: 'Asia/Kolkata',
        };
      }
      if (Array.isArray(raw.jobs)) this.jobs = raw.jobs;
      if (Array.isArray(raw.history)) this.history = raw.history;
      if (Array.isArray(raw.manifests)) this.manifests = raw.manifests;
      if (Array.isArray(raw.restoreHistory)) this.restoreHistory = raw.restoreHistory;
      if (Array.isArray(raw.alerts)) this.alerts = raw.alerts;
      if (Array.isArray(raw.auditLogs)) this.auditLogs = raw.auditLogs;
    } catch (err) {
      logSafeFirestoreSyncError('BackupMetadataStore.loadFromDisk', err);
    }
  }

  private persistToDisk(): void {
    if (!this.persistencePath) return;
    const dir = path.dirname(this.persistencePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const snapshot: PersistedBackupSnapshot = stripSensitiveBackupFields({
      config: this.config,
      jobs: this.jobs.slice(0, 200),
      history: this.history.slice(0, 500),
      manifests: this.manifests.slice(0, 200),
      restoreHistory: this.restoreHistory.slice(0, 200),
      alerts: this.alerts.slice(0, 200),
      auditLogs: this.auditLogs.slice(0, 500),
    });
    fs.writeFileSync(this.persistencePath, JSON.stringify(snapshot, null, 2), 'utf8');
  }

  private requiresAuthoritativeFirestore(): boolean {
    return (
      this.useAdminFirestore &&
      (isFirebaseAdminActive() ||
        (isAuthoritativeFirestoreRequired() && !isTestRuntimeWithoutEmulator()))
    );
  }

  private async writeFirestoreDoc(collectionName: string, docId: string, data: unknown): Promise<void> {
    if (!this.useAdminFirestore) return;
    const db = getFirebaseAdminFirestore();
    if (!db) {
      if (this.requiresAuthoritativeFirestore()) {
        throw new FirestorePersistenceError(
          `Firestore unavailable for ${collectionName}/${docId}.`,
          503,
          'FIRESTORE_UNAVAILABLE'
        );
      }
      return;
    }
    try {
      const clean = stripSensitiveBackupFields(data) as Record<string, unknown>;
      await db.collection(collectionName).doc(docId).set(clean, { merge: true });
    } catch (err) {
      logSafeFirestoreSyncError(`BackupMetadataStore(${collectionName}/${docId})`, err);
      throw new FirestorePersistenceError(
        `Failed to persist backup metadata (${collectionName}/${docId}).`,
        503,
        'FIRESTORE_WRITE_FAILED'
      );
    }
  }

  async ensureHydrated(forceRefresh = false): Promise<void> {
    if (!this.useAdminFirestore) return;
    if (!isFirebaseAdminActive()) {
      await preloadFirebaseAdminModules().catch(() => {});
    }
    if (!isFirebaseAdminActive() && !this.requiresAuthoritativeFirestore()) return;
    if (this.hydratedFromCloud && !forceRefresh) return;
    if (this.hydrationPromise && !forceRefresh) return this.hydrationPromise;
    this.hydrationPromise = this.hydrateFromFirestore().catch((err) => {
      this.hydrationPromise = null;
      this.hydratedFromCloud = false;
      throw err;
    });
    return this.hydrationPromise;
  }

  async hydrateFromFirestore(): Promise<void> {
    if (!this.useAdminFirestore) return;
    const db = getFirebaseAdminFirestore();
    if (!db) {
      if (this.requiresAuthoritativeFirestore()) {
        throw new FirestorePersistenceError(
          'Firestore unavailable during backup metadata hydration.',
          503,
          'FIRESTORE_UNAVAILABLE'
        );
      }
      return;
    }
    try {
      const [cfgSnap, histSnap, jobsSnap, manSnap, rstSnap, alertSnap, auditSnap, lockSnap, previewSnap] = await Promise.all([
        db.collection(BACKUP_COLLECTIONS.config).doc('default').get(),
        db.collection(BACKUP_COLLECTIONS.history).orderBy('startedAt', 'desc').limit(200).get(),
        db.collection(BACKUP_COLLECTIONS.jobs).orderBy('startedAt', 'desc').limit(150).get(),
        db.collection(BACKUP_COLLECTIONS.manifests).orderBy('generatedAt', 'desc').limit(100).get(),
        db.collection(BACKUP_COLLECTIONS.restoreHistory).orderBy('executedAt', 'desc').limit(100).get(),
        db.collection(BACKUP_COLLECTIONS.alerts).orderBy('createdAt', 'desc').limit(100).get(),
        db.collection(BACKUP_COLLECTIONS.auditLogs).orderBy('createdAt', 'desc').limit(200).get(),
        db.collection(BACKUP_COLLECTIONS.locks).get(),
        db.collection(BACKUP_COLLECTIONS.restorePreviews).get(),
      ]);
      if (cfgSnap.exists) {
        this.config = { ...this.config, ...(cfgSnap.data() as Partial<SystemBackupConfig>), id: 'default' };
      }
      if (!histSnap.empty) this.history = histSnap.docs.map((d) => d.data() as SystemBackupHistoryRecord);
      if (!jobsSnap.empty) this.jobs = jobsSnap.docs.map((d) => d.data() as SystemBackupJob);
      if (!manSnap.empty) this.manifests = manSnap.docs.map((d) => d.data() as SystemBackupManifest);
      if (!rstSnap.empty) this.restoreHistory = rstSnap.docs.map((d) => d.data() as SystemRestoreHistoryRecord);
      if (!alertSnap.empty) this.alerts = alertSnap.docs.map((d) => d.data() as SystemBackupAlert);
      if (!auditSnap.empty) this.auditLogs = auditSnap.docs.map((d) => d.data() as SystemBackupAuditLog);
      const nowMs = Date.now();
      this.locks.clear();
      lockSnap.docs.forEach((d) => {
        const lock = d.data() as BackupExecutionLock;
        if (lock?.lockId && Date.parse(lock.expiresAt) > nowMs) {
          this.locks.set(lock.lockId, lock);
        }
      });
      this.restorePreviews.clear();
      previewSnap.docs.forEach((d) => {
        const prev = d.data() as RestorePreviewResult;
        if (prev?.previewId && Date.parse(prev.expiresAt) > nowMs) {
          this.restorePreviews.set(prev.previewId, prev);
        }
      });
      this.hydratedFromCloud = true;
      this.persistToDisk();
    } catch (err) {
      this.hydratedFromCloud = false;
      this.hydrationPromise = null;
      logSafeFirestoreSyncError('BackupMetadataStore.hydrateFromFirestore', err);
      throw new FirestorePersistenceError(
        'Failed to hydrate backup metadata from Firestore.',
        503,
        'FIRESTORE_READ_FAILED'
      );
    }
  }

  async saveConfig(nextConfig: SystemBackupConfig): Promise<SystemBackupConfig> {
    const prevConfig = this.config;
    this.config = {
      ...nextConfig,
      id: 'default',
      timezone: 'Asia/Kolkata',
    };
    try {
      await this.writeFirestoreDoc(BACKUP_COLLECTIONS.config, 'default', this.config);
      this.persistToDisk();
      return this.config;
    } catch (err) {
      this.config = prevConfig;
      throw err;
    }
  }

  async upsertJob(job: SystemBackupJob): Promise<SystemBackupJob> {
    const idx = this.jobs.findIndex((j) => j.jobId === job.jobId);
    const prev = idx >= 0 ? this.jobs[idx] : undefined;
    if (idx >= 0) {
      this.jobs[idx] = job;
    } else {
      this.jobs.unshift(job);
    }
    try {
      await this.writeFirestoreDoc(BACKUP_COLLECTIONS.jobs, job.jobId, job);
      this.persistToDisk();
      return job;
    } catch (err) {
      if (idx >= 0 && prev) {
        this.jobs[idx] = prev;
      } else {
        const remIdx = this.jobs.indexOf(job);
        if (remIdx >= 0) this.jobs.splice(remIdx, 1);
      }
      throw err;
    }
  }

  findJobByIdempotencyKey(key: string): SystemBackupJob | undefined {
    return this.jobs.find((j) => j.idempotencyKey === key);
  }

  findHistoryByIdempotencyKey(key: string): SystemBackupHistoryRecord | undefined {
    return this.history.find((h) => h.idempotencyKey === key);
  }

  async upsertHistory(record: SystemBackupHistoryRecord): Promise<SystemBackupHistoryRecord> {
    const idx = this.history.findIndex((h) => h.backupId === record.backupId);
    const prev = idx >= 0 ? this.history[idx] : undefined;
    if (idx >= 0) {
      this.history[idx] = record;
    } else {
      this.history.unshift(record);
    }
    try {
      await this.writeFirestoreDoc(BACKUP_COLLECTIONS.history, record.backupId, record);
      this.persistToDisk();
      return record;
    } catch (err) {
      if (idx >= 0 && prev) {
        this.history[idx] = prev;
      } else {
        const remIdx = this.history.indexOf(record);
        if (remIdx >= 0) this.history.splice(remIdx, 1);
      }
      throw err;
    }
  }

  async saveManifest(manifest: SystemBackupManifest): Promise<SystemBackupManifest> {
    const idx = this.manifests.findIndex((m) => m.manifestId === manifest.manifestId);
    const prev = idx >= 0 ? this.manifests[idx] : undefined;
    if (idx >= 0) {
      this.manifests[idx] = manifest;
    } else {
      this.manifests.unshift(manifest);
    }
    try {
      await this.writeFirestoreDoc(BACKUP_COLLECTIONS.manifests, manifest.manifestId, manifest);
      this.persistToDisk();
      return manifest;
    } catch (err) {
      if (idx >= 0 && prev) {
        this.manifests[idx] = prev;
      } else {
        const remIdx = this.manifests.indexOf(manifest);
        if (remIdx >= 0) this.manifests.splice(remIdx, 1);
      }
      throw err;
    }
  }

  getLatestSuccessfulManifest(): SystemBackupManifest | undefined {
    const latestStorageSuccess = this.history.find(
      (h) =>
        (h.component === 'STORAGE' || h.component === 'COMPLETE') &&
        h.status === 'SUCCESS' &&
        h.manifestId &&
        !h.prunedFromGcs
    );
    if (latestStorageSuccess?.manifestId) {
      return this.manifests.find((m) => m.manifestId === latestStorageSuccess.manifestId);
    }
    return this.manifests.find((m) => m.failedFilesCount === 0);
  }

  getManifestByBackupId(backupId: string): SystemBackupManifest | undefined {
    return this.manifests.find((m) => m.backupId === backupId);
  }

  async addRestoreHistory(record: SystemRestoreHistoryRecord): Promise<SystemRestoreHistoryRecord> {
    this.restoreHistory.unshift(record);
    try {
      await this.writeFirestoreDoc(BACKUP_COLLECTIONS.restoreHistory, record.restoreId, record);
      this.persistToDisk();
      return record;
    } catch (err) {
      const remIdx = this.restoreHistory.indexOf(record);
      if (remIdx >= 0) this.restoreHistory.splice(remIdx, 1);
      throw err;
    }
  }

  async addAlert(alert: SystemBackupAlert): Promise<SystemBackupAlert> {
    this.alerts.unshift(alert);
    try {
      await this.writeFirestoreDoc(BACKUP_COLLECTIONS.alerts, alert.alertId, alert);
      this.persistToDisk();
      return alert;
    } catch (err) {
      const remIdx = this.alerts.indexOf(alert);
      if (remIdx >= 0) this.alerts.splice(remIdx, 1);
      throw err;
    }
  }

  async addAuditLog(log: SystemBackupAuditLog): Promise<SystemBackupAuditLog> {
    const cleanLog = stripSensitiveBackupFields(log);
    this.auditLogs.unshift(cleanLog);
    try {
      await this.writeFirestoreDoc(BACKUP_COLLECTIONS.auditLogs, cleanLog.logId, cleanLog);
      this.persistToDisk();
      return cleanLog;
    } catch (err) {
      const remIdx = this.auditLogs.indexOf(cleanLog);
      if (remIdx >= 0) this.auditLogs.splice(remIdx, 1);
      throw err;
    }
  }

  async tryAcquireFirestoreLock(lockId: string, ownerJobId: string, ttlMs: number): Promise<boolean> {
    const now = Date.now();
    const nextLock: BackupExecutionLock = {
      lockId,
      ownerJobId,
      acquiredAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlMs).toISOString(),
    };

    if (this.useAdminFirestore) {
      const db = getFirebaseAdminFirestore();
      if (!db) {
        if (this.requiresAuthoritativeFirestore()) {
          throw new FirestorePersistenceError(
            `Unable to acquire Firestore distributed backup lock (${lockId}): Firestore unavailable.`,
            503,
            'FIRESTORE_LOCK_FAILED'
          );
        }
      } else {
        try {
          const ref = db.collection(BACKUP_COLLECTIONS.locks).doc(lockId);
          const acquired = await db.runTransaction(async (tx) => {
            const snap = await tx.get(ref);
            if (snap.exists) {
              const data = snap.data() as BackupExecutionLock;
              if (Date.parse(data.expiresAt) > now && data.ownerJobId !== ownerJobId) {
                return false;
              }
            }
            tx.set(ref, nextLock);
            return true;
          });
          if (!acquired) return false;
          this.locks.set(lockId, nextLock);
          return true;
        } catch (err) {
          logSafeFirestoreSyncError(`BackupMetadataStore.tryAcquireFirestoreLock(${lockId})`, err);
          if (this.requiresAuthoritativeFirestore() || isFirebaseAdminActive()) {
            throw new FirestorePersistenceError(
              `Unable to acquire Firestore distributed backup lock (${lockId}).`,
              503,
              'FIRESTORE_LOCK_FAILED'
            );
          }
          return false;
        }
      }
    }

    const existing = this.locks.get(lockId);
    if (existing && Date.parse(existing.expiresAt) > now && existing.ownerJobId !== ownerJobId) {
      return false;
    }
    this.locks.set(lockId, nextLock);
    return true;
  }

  async saveRestorePreview(preview: RestorePreviewResult): Promise<void> {
    const hadPrev = this.restorePreviews.has(preview.previewId);
    const prevVal = this.restorePreviews.get(preview.previewId);
    this.restorePreviews.set(preview.previewId, preview);
    try {
      await this.writeFirestoreDoc(BACKUP_COLLECTIONS.restorePreviews, preview.previewId, preview);
    } catch (err) {
      if (hadPrev && prevVal) {
        this.restorePreviews.set(preview.previewId, prevVal);
      } else {
        this.restorePreviews.delete(preview.previewId);
      }
      throw err;
    }
  }

  async getRestorePreview(previewId: string): Promise<RestorePreviewResult | undefined> {
    if (this.useAdminFirestore) {
      const db = getFirebaseAdminFirestore();
      if (!db) {
        if (this.requiresAuthoritativeFirestore()) {
          throw new FirestorePersistenceError(
            'Unable to verify restore preview in Firestore: Firestore unavailable.',
            503,
            'FIRESTORE_READ_FAILED'
          );
        }
      } else {
        try {
          const snap = await db.collection(BACKUP_COLLECTIONS.restorePreviews).doc(previewId).get();
          if (snap.exists) {
            const data = snap.data() as RestorePreviewResult;
            this.restorePreviews.set(previewId, data);
            return data;
          }
          this.restorePreviews.delete(previewId);
          return undefined;
        } catch (err) {
          logSafeFirestoreSyncError(`BackupMetadataStore.getRestorePreview(${previewId})`, err);
          throw new FirestorePersistenceError(
            'Unable to verify restore preview in Firestore.',
            503,
            'FIRESTORE_READ_FAILED'
          );
        }
      }
    }
    return this.restorePreviews.get(previewId);
  }

  async deleteRestorePreview(previewId: string): Promise<void> {
    this.restorePreviews.delete(previewId);
    if (this.useAdminFirestore) {
      const db = getFirebaseAdminFirestore();
      if (!db) {
        if (this.requiresAuthoritativeFirestore()) {
          throw new FirestorePersistenceError(
            'Unable to delete restore preview in Firestore: Firestore unavailable.',
            503,
            'FIRESTORE_WRITE_FAILED'
          );
        }
        return;
      }
      try {
        await db.collection(BACKUP_COLLECTIONS.restorePreviews).doc(previewId).delete();
      } catch (err) {
        logSafeFirestoreSyncError(`BackupMetadataStore.deleteRestorePreview(${previewId})`, err);
        if (this.requiresAuthoritativeFirestore()) {
          throw new FirestorePersistenceError(
            `Unable to delete restore preview (${previewId}) in Firestore.`,
            503,
            'FIRESTORE_WRITE_FAILED'
          );
        }
      }
    }
  }

  async getActiveLocksFromFirestore(): Promise<BackupExecutionLock[]> {
    const nowMs = Date.now();
    if (this.useAdminFirestore) {
      const db = getFirebaseAdminFirestore();
      if (!db) {
        if (this.requiresAuthoritativeFirestore()) {
          throw new FirestorePersistenceError(
            'Unable to read active backup locks from Firestore: Firestore unavailable.',
            503,
            'FIRESTORE_READ_FAILED'
          );
        }
      } else {
        try {
          const snap = await db.collection(BACKUP_COLLECTIONS.locks).get();
          this.locks.clear();
          const list: BackupExecutionLock[] = [];
          snap.docs.forEach((d) => {
            const lock = d.data() as BackupExecutionLock;
            if (lock?.lockId && Date.parse(lock.expiresAt) > nowMs) {
              this.locks.set(lock.lockId, lock);
              list.push(lock);
            }
          });
          return list;
        } catch (err) {
          logSafeFirestoreSyncError('BackupMetadataStore.getActiveLocksFromFirestore', err);
          throw new FirestorePersistenceError(
            'Unable to read active backup locks from Firestore.',
            503,
            'FIRESTORE_READ_FAILED'
          );
        }
      }
    }
    return Array.from(this.locks.values()).filter((l) => Date.parse(l.expiresAt) > nowMs);
  }

  async releaseLock(lockId: string, ownerJobId: string): Promise<void> {
    if (this.useAdminFirestore) {
      const db = getFirebaseAdminFirestore();
      if (!db) {
        if (this.requiresAuthoritativeFirestore()) {
          throw new FirestorePersistenceError(
            `Unable to release Firestore distributed backup lock (${lockId}): Firestore unavailable.`,
            503,
            'FIRESTORE_LOCK_FAILED'
          );
        }
      } else {
        try {
          const ref = db.collection(BACKUP_COLLECTIONS.locks).doc(lockId);
          await db.runTransaction(async (tx) => {
            const snap = await tx.get(ref);
            if (snap.exists && (snap.data() as BackupExecutionLock).ownerJobId === ownerJobId) {
              tx.delete(ref);
            }
          });
          const current = this.locks.get(lockId);
          if (current && current.ownerJobId === ownerJobId) {
            this.locks.delete(lockId);
          }
          return;
        } catch (err) {
          logSafeFirestoreSyncError(`BackupMetadataStore.releaseLock(${lockId})`, err);
          if (this.requiresAuthoritativeFirestore()) {
            throw new FirestorePersistenceError(
              `Unable to release Firestore distributed backup lock (${lockId}).`,
              503,
              'FIRESTORE_LOCK_FAILED'
            );
          }
        }
      }
    }
    const current = this.locks.get(lockId);
    if (current && current.ownerJobId === ownerJobId) {
      this.locks.delete(lockId);
    }
  }
}
