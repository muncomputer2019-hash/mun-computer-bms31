import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import type { Firestore, WriteBatch } from 'firebase-admin/firestore';
import {
  FirestorePersistenceError,
  assertRequiredAdminFirestoreWrite,
  buildAuthoritativeAuthPersistenceError,
  formatAdminFirestoreError,
  getFirebaseAdminFirestore,
  hydrateAuthStateFromFirebase,
  isAuthoritativeFirestoreRequired,
  isFirebaseAdminActive,
  isTestRuntimeWithoutEmulator,
  normalizeAuthUserId,
  preloadFirebaseAdminModules,
  requireAdminFirestore,
  sanitizeKey,
  stripUndefinedDeep,
  syncDeletedServiceToFirebase,
  deleteDeletedServiceFromFirebase,
} from './firebaseAdminDb.js';
import type { SecurityStore } from './securityStore.js';
import type { Phase03Store } from './phase03Store.js';
import type { ErpStore } from './erpStore.js';
import type { CscStore } from './cscStore.js';
import type { AnnapurnaStore } from './annapurnaStore.js';
import type { FinanceStore } from './finance/financeStore.js';
import type { ReportStore } from './reports/reportStore.js';
import type { Phase08Store } from './phase08/phase08Store.js';
import type { QaStore } from './phase09/qaStore.js';
import type {
  AuditLogRecord,
  PermissionHistoryRecord,
  RegistrationRequest,
  SecurityLogRecord,
} from './types.js';
import type { ErpCustomer } from './erpTypes.js';
import {
  encryptSensitiveField,
  decryptSensitiveField,
  redactSensitiveErrorText,
} from './crypto.js';
import {
  classifyAndNormalizeCustomerDoc,
  resolveDuplicateCustomerConflict,
  type CustomerCollectionSource,
} from './customerIntegrity.js';
import {
  buildOperationCommitResult,
  canonicalizeJsonValue,
  classifyOperationFailureState,
  COMPLETED_IDEMPOTENCY_TTL_MS,
  computeCanonicalRequestHash,
  computeRequestHashFromExpressReq,
  createOperationExecutionContext,
  CROSS_DOMAIN_INTENTS_COLLECTION,
  CROSS_DOMAIN_OPS_COLLECTION,
  FAILED_BEFORE_COMMIT_IDEMPOTENCY_TTL_MS,
  FINANCIAL_UNIQUE_REFS_COLLECTION,
  generateOperationId,
  hasContextDurableOrUncertainWrites,
  markContextDirtyDomains,
  normalizeApiRequestPath,
  OPERATION_LEASE_TTL_MS,
  operationContextStorage,
  redactPiiAndSecretsDeep,
  type OperationCommitResult,
  type OperationCommitState,
  type OperationDirectWriteRef,
  type OperationExecutionContext,
} from './operationSafety.js';
import {
  fastCloneSnapshotValue,
  isFirestoreFieldPathLike,
  isFirestoreFieldValueLike,
} from './snapshotClone.js';

export { fastCloneSnapshotValue };

export {
  buildOperationCommitResult,
  canonicalizeJsonValue,
  classifyOperationFailureState,
  COMPLETED_IDEMPOTENCY_TTL_MS,
  computeCanonicalRequestHash,
  computeRequestHashFromExpressReq,
  createOperationExecutionContext,
  CROSS_DOMAIN_INTENTS_COLLECTION,
  CROSS_DOMAIN_OPS_COLLECTION,
  FAILED_BEFORE_COMMIT_IDEMPOTENCY_TTL_MS,
  FINANCIAL_UNIQUE_REFS_COLLECTION,
  generateOperationId,
  hasContextDurableOrUncertainWrites,
  markContextDirtyDomains,
  normalizeApiRequestPath,
  OPERATION_LEASE_TTL_MS,
  operationContextStorage,
  redactPiiAndSecretsDeep,
  type OperationCommitResult,
  type OperationCommitState,
  type OperationDirectWriteRef,
  type OperationExecutionContext,
};

export type RepoDomain =
  | 'security'
  | 'phase03'
  | 'erp'
  | 'appointments'
  | 'rewards'
  | 'csc'
  | 'annapurna'
  | 'finance'
  | 'reports'
  | 'phase08'
  | 'qa'
  | 'all';

export interface StoreBundle {
  securityStore: SecurityStore;
  phase03Store: Phase03Store;
  erpStore: ErpStore;
  cscStore: CscStore;
  annapurnaStore: AnnapurnaStore;
  financeStore: FinanceStore;
  reportStore: ReportStore;
  phase08Store: Phase08Store;
  qaStore: QaStore;
}

interface PendingDocOp {
  collection: string;
  id: string;
  data?: Record<string, unknown>;
  delete?: boolean;
  overwriteExact?: boolean;
}

export interface CustomerQuarantineRecord {
  collection: CustomerCollectionSource;
  docId: string;
  reason: string;
  candidateCustomerId: string | null;
  detectedSignals: string[];
  rawData: Record<string, unknown>;
  quarantinedAt: string;
}

export type MultiBatchJournalStatus =
  | 'IN_PROGRESS'
  | 'FAILED'
  | 'FAILED_PARTIAL'
  | 'ROLLED_BACK'
  | 'COMPLETED';

export interface MultiBatchPreImage {
  collection: string;
  id: string;
  existed: boolean;
  data?: Record<string, unknown>;
}

export interface MultiBatchJournalRecord {
  journalId: string;
  operationId?: string | null;
  fenceToken?: number | null;
  context: string;
  domain: RepoDomain;
  status: MultiBatchJournalStatus;
  totalOps: number;
  totalBatches: number;
  committedBatches: number;
  committedOpsCount: number;
  failedBatchIndex?: number;
  uncertainCommit?: boolean;
  uncertainBatchIndex?: number;
  errorCode?: string;
  errorMessage?: string;
  rollbackError?: string;
  recoveryMode?: 'COMPENSATED_ROLLBACK' | 'INTERRUPTED_ROLLBACK' | 'RESUMED_FORWARD';
  leaseOwner?: string | null;
  leaseExpiresAt?: string | null;
  skippedConflictDocs?: string[];
  sharded: boolean;
  chunkCount: number;
  chunkIds: string[];
  totalBytes: number;
  payloadSha256: string;
  payloadJson?: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  resolvedAt?: string;
}

export interface MultiBatchFailureInfo {
  journalId: string;
  context: string;
  domain: RepoDomain;
  totalOps: number;
  totalBatches: number;
  committedBatches: number;
  failedBatchIndex: number;
  uncertainCommit?: boolean;
  errorCode?: string;
  status: MultiBatchJournalStatus;
  compensatedRollback: boolean;
  recoveryMode?: 'COMPENSATED_ROLLBACK' | 'INTERRUPTED_ROLLBACK' | 'RESUMED_FORWARD';
  skippedConflictDocs?: string[];
  errorMessage: string;
  rollbackError?: string;
  detectedAt: string;
  resolvedAt?: string;
}

export interface MultiBatchRecoveryReport {
  detectedCount: number;
  recoveredCount: number;
  recoveredJournals: Array<{
    journalId: string;
    previousStatus: MultiBatchJournalStatus;
    newStatus: MultiBatchJournalStatus;
    mode: 'rollback' | 'resume';
    restoredOrAppliedOps: number;
    skippedConflicts?: number;
    skippedConflictDocs?: string[];
  }>;
}

export const MAX_FIRESTORE_DOC_BYTES = 900_000;
const SHARD_TARGET_BYTES = 360_000;
export const BLOB_SHARD_LIMIT = 400_000;
export const MAX_FIRESTORE_CHUNKED_BLOB_BYTES = 4_500_000;
const MAX_BATCH_OPS = 400;
export const MAX_JOURNAL_CHUNKS_PER_BATCH = 8;
export const MAX_JOURNAL_CHUNK_BATCH_BYTES = 3_600_000;
export const JOURNAL_CHUNK_WRITE_CONCURRENCY = 3;
const JOURNAL_CHUNK_OP_OVERHEAD_BYTES = 1024;
const PREIMAGE_GET_BATCH_SIZE = 100;
const FIRESTORE_REQUIRED_READ_TIMEOUT_MS = 8000;
const JOURNAL_LEASE_TTL_MS = 120_000;
const RESOLVED_JOURNAL_TTL_MS = 7 * 86_400_000;
const MAX_RESOLVED_JOURNALS = 50;
const PROCESS_WORKER_ID = `mbw_${process.pid}_${crypto.randomUUID().slice(0, 8)}`;
export const MULTI_BATCH_JOURNAL_COLLECTION = 'firestore_operation_journals';
export const MULTI_BATCH_JOURNAL_CHUNK_COLLECTION = 'firestore_operation_journal_chunks';

export function splitStringChunks(serialized: string, maxBytes = BLOB_SHARD_LIMIT): string[] {
  if (!serialized) return [];
  const effectiveMax = Math.max(16, Math.floor(maxBytes));
  if (Buffer.byteLength(serialized, 'utf8') <= effectiveMax) return [serialized];
  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < serialized.length) {
    let end = Math.min(serialized.length, cursor + effectiveMax);
    while (end > cursor + 1 && Buffer.byteLength(serialized.slice(cursor, end), 'utf8') > effectiveMax) {
      end -= Math.max(1, Math.floor((end - cursor) / 8));
    }
    if (end <= cursor) {
      end = cursor + 1;
    }
    chunks.push(serialized.slice(cursor, end));
    cursor = end;
  }
  return chunks;
}

export function createShardGenerationId(): string {
  return `g_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

export interface ChunkedBlobDocSpec {
  collection: string;
  id: string;
  data: Record<string, unknown>;
}

export function buildChunkedBlobOps(params: {
  parentCollection: string;
  chunkCollection: string;
  parentId: string;
  idFieldName: 'storageFileName' | 'backupCode';
  blobFieldName: 'encryptedBlob' | 'serializedBundle';
  rawKey: string;
  payload: string;
  maxTotalBytes?: number;
  shardBytes?: number;
  extraParentFields?: Record<string, unknown>;
  anchor?: object;
  generationId?: string;
}): ChunkedBlobDocSpec[] {
  const maxAllowed = params.maxTotalBytes ?? MAX_FIRESTORE_CHUNKED_BLOB_BYTES;
  const totalBytes = Buffer.byteLength(params.payload, 'utf8');
  if (totalBytes > maxAllowed) {
    throw new FirestorePersistenceError(
      `Payload ${params.parentCollection}/${params.parentId} (${totalBytes} bytes) exceeds ${maxAllowed} byte inline Firestore chunk limit (STORAGE_NOT_ENABLED).`,
      503,
      'STORAGE_NOT_ENABLED'
    );
  }
  const shardLimit = params.shardBytes ?? BLOB_SHARD_LIMIT;
  const bundleSha256 = crypto.createHash('sha256').update(params.payload, 'utf8').digest('hex');
  const safeParent = sanitizeKey(params.parentId);
  const blobKey = makeDocKey(params.parentCollection, params.parentId);
  const prevMeta = params.anchor ? getBlobManifestMetaMap(params.anchor).get(blobKey) : undefined;
  const ops: ChunkedBlobDocSpec[] = [];

  if (totalBytes <= shardLimit) {
    const canReuseInline =
      !params.generationId &&
      prevMeta &&
      prevMeta.chunkIds.length === 0 &&
      prevMeta.bundleSha256 === bundleSha256 &&
      prevMeta.updatedAt;
    const now = canReuseInline ? prevMeta.updatedAt : new Date().toISOString();
    if (params.anchor) {
      getPendingBlobManifestMetaMap(params.anchor).set(blobKey, {
        parentCollection: params.parentCollection,
        chunkCollection: params.chunkCollection,
        parentId: params.parentId,
        safeParent,
        bundleSha256,
        shardLimit,
        generationId: prevMeta?.generationId ?? '',
        updatedAt: now,
        chunkIds: [],
      });
    }
    ops.push({
      collection: params.parentCollection,
      id: params.parentId,
      data: {
        ...(params.extraParentFields ?? {}),
        [params.idFieldName]: params.rawKey,
        [params.blobFieldName]: params.payload,
        sharded: false,
        chunkCount: 0,
        chunkIds: [],
        totalBytes,
        bundleSha256,
        updatedAt: now,
      },
    });
    return ops;
  }

  const canReuseChunked =
    !params.generationId &&
    Boolean(
      prevMeta &&
        prevMeta.generationId &&
        prevMeta.bundleSha256 === bundleSha256 &&
        prevMeta.shardLimit === shardLimit &&
        prevMeta.chunkIds.length > 0 &&
        prevMeta.updatedAt
    );
  const blobGen =
    params.generationId || (canReuseChunked ? prevMeta!.generationId : createShardGenerationId());
  const now = canReuseChunked ? prevMeta!.updatedAt : new Date().toISOString();

  const chunks = splitStringChunks(params.payload, shardLimit);
  const chunkIds =
    canReuseChunked && prevMeta!.chunkIds.length === chunks.length
      ? [...prevMeta!.chunkIds]
      : chunks.map((_, idx) => `${safeParent}__${blobGen}__chunk_${String(idx).padStart(4, '0')}`);

  chunks.forEach((chunkData, idx) => {
    ops.push({
      collection: params.chunkCollection,
      id: chunkIds[idx],
      data: {
        parentId: safeParent,
        generationId: blobGen,
        [params.idFieldName]: params.rawKey,
        chunkIndex: idx,
        chunkCount: chunks.length,
        bundleSha256,
        chunkData,
        updatedAt: now,
      },
    });
  });

  if (params.anchor) {
    getPendingBlobManifestMetaMap(params.anchor).set(blobKey, {
      parentCollection: params.parentCollection,
      chunkCollection: params.chunkCollection,
      parentId: params.parentId,
      safeParent,
      bundleSha256,
      shardLimit,
      generationId: blobGen,
      updatedAt: now,
      chunkIds: [...chunkIds],
    });
  }

  ops.push({
    collection: params.parentCollection,
    id: params.parentId,
    data: {
      ...(params.extraParentFields ?? {}),
      [params.idFieldName]: params.rawKey,
      [params.blobFieldName]: null,
      sharded: true,
      generationId: blobGen,
      chunkCollection: params.chunkCollection,
      chunkCount: chunks.length,
      chunkIds,
      totalBytes,
      bundleSha256,
      updatedAt: now,
    },
  });
  return ops;
}

export function reconstructChunkedBlobFromDocs(params: {
  parentCollection: string;
  parentId: string;
  manifest: Record<string, unknown>;
  blobFieldName: 'encryptedBlob' | 'serializedBundle';
  chunkDocsById: Map<string, Record<string, unknown>>;
}): string | null {
  const { parentCollection, parentId, manifest, blobFieldName, chunkDocsById } = params;
  const inlineVal = manifest[blobFieldName];
  if (typeof inlineVal === 'string' && inlineVal.length > 0 && manifest.sharded !== true) {
    if (
      typeof manifest.totalBytes === 'number' &&
      Buffer.byteLength(inlineVal, 'utf8') !== manifest.totalBytes
    ) {
      throw new FirestorePersistenceError(
        `Byte length mismatch in ${parentCollection}/${parentId}.`,
        503,
        'FIRESTORE_CHUNK_CORRUPT'
      );
    }
    if (typeof manifest.bundleSha256 === 'string' && manifest.bundleSha256) {
      const actualSha = crypto.createHash('sha256').update(inlineVal, 'utf8').digest('hex');
      if (actualSha !== manifest.bundleSha256) {
        throw new FirestorePersistenceError(
          `SHA-256 checksum mismatch in ${parentCollection}/${parentId}.`,
          503,
          'FIRESTORE_CHUNK_CORRUPT'
        );
      }
    }
    return inlineVal;
  }

  if (manifest.sharded === true) {
    const chunkIds = Array.isArray(manifest.chunkIds) ? (manifest.chunkIds as string[]) : [];
    if (chunkIds.length === 0) {
      throw new FirestorePersistenceError(
        `Sharded manifest ${parentCollection}/${parentId} has zero chunkIds.`,
        503,
        'FIRESTORE_CHUNK_MISSING'
      );
    }
    if (typeof manifest.chunkCount === 'number' && manifest.chunkCount !== chunkIds.length) {
      throw new FirestorePersistenceError(
        `Chunk count mismatch in manifest ${parentCollection}/${parentId}: expected ${manifest.chunkCount}, found ${chunkIds.length} references.`,
        503,
        'FIRESTORE_CHUNK_ORDER_INVALID'
      );
    }

    const seenIndices = new Set<number>();
    const parts: string[] = [];
    for (let i = 0; i < chunkIds.length; i += 1) {
      const cid = sanitizeKey(String(chunkIds[i] ?? ''));
      const chunkDoc = cid ? chunkDocsById.get(cid) : undefined;
      if (!chunkDoc || typeof chunkDoc.chunkData !== 'string') {
        throw new FirestorePersistenceError(
          `Missing chunk ${chunkIds[i]} (${i + 1}/${chunkIds.length}) for ${parentCollection}/${parentId}.`,
          503,
          'FIRESTORE_CHUNK_MISSING'
        );
      }
      if (
        typeof manifest.generationId === 'string' &&
        manifest.generationId &&
        typeof chunkDoc.generationId === 'string' &&
        chunkDoc.generationId &&
        chunkDoc.generationId !== manifest.generationId
      ) {
        throw new FirestorePersistenceError(
          `Chunk generation mismatch for ${chunkIds[i]} in ${parentCollection}/${parentId}: expected ${manifest.generationId}, got ${chunkDoc.generationId}.`,
          503,
          'FIRESTORE_CHUNK_CORRUPT'
        );
      }
      if (typeof chunkDoc.chunkIndex === 'number') {
        if (seenIndices.has(chunkDoc.chunkIndex) || chunkDoc.chunkIndex !== i) {
          throw new FirestorePersistenceError(
            `Chunk ordering or duplicate error at index ${i} (got ${chunkDoc.chunkIndex}) for ${parentCollection}/${parentId}.`,
            503,
            'FIRESTORE_CHUNK_ORDER_INVALID'
          );
        }
        seenIndices.add(chunkDoc.chunkIndex);
      }
      if (typeof chunkDoc.chunkCount === 'number' && chunkDoc.chunkCount !== chunkIds.length) {
        throw new FirestorePersistenceError(
          `Chunk metadata count mismatch (${chunkDoc.chunkCount} != ${chunkIds.length}) for ${parentCollection}/${parentId}.`,
          503,
          'FIRESTORE_CHUNK_ORDER_INVALID'
        );
      }
      parts.push(chunkDoc.chunkData);
    }

    const joined = parts.join('');
    if (
      typeof manifest.totalBytes === 'number' &&
      Buffer.byteLength(joined, 'utf8') !== manifest.totalBytes
    ) {
      throw new FirestorePersistenceError(
        `Reconstructed byte length mismatch for ${parentCollection}/${parentId}: expected ${manifest.totalBytes}, got ${Buffer.byteLength(joined, 'utf8')}.`,
        503,
        'FIRESTORE_CHUNK_CORRUPT'
      );
    }
    if (typeof manifest.bundleSha256 === 'string' && manifest.bundleSha256) {
      const actualSha = crypto.createHash('sha256').update(joined, 'utf8').digest('hex');
      if (actualSha !== manifest.bundleSha256) {
        throw new FirestorePersistenceError(
          `Reconstructed SHA-256 checksum mismatch for ${parentCollection}/${parentId}.`,
          503,
          'FIRESTORE_CHUNK_CORRUPT'
        );
      }
    }
    return joined;
  }

  return null;
}

export function pushShardedBundleOps(
  ops: PendingDocOp[],
  opts: {
    manifestCollection: string;
    manifestId: string;
    shardCollection: string;
    bundle: Record<string, unknown>;
    anchor?: object;
    generationId?: string;
    sectionGenerations?: Record<string, string>;
  }
): void {
  const inlineFields: Record<string, unknown> = {};
  const shardRefs: Record<
    string,
    {
      type: 'array' | 'object';
      shardIds: string[];
      generationId?: string;
      count?: number;
      chunkCount?: number;
      totalBytes?: number;
      bundleSha256?: string;
    }
  > = {};
  const manifestKey = makeDocKey(opts.manifestCollection, opts.manifestId);
  const prevMeta = opts.anchor ? getShardedManifestMetaMap(opts.anchor).get(manifestKey) : undefined;
  const nextSectionsMeta = new Map<string, ShardedSectionMeta>();
  const allShardIds: string[] = [];

  for (const [key, val] of Object.entries(opts.bundle)) {
    if (val === undefined) continue;
    if (Array.isArray(val)) {
      const sectionContentHash = stableHash(val);
      const prevSec = prevMeta?.sections.get(key);
      const explicitGen = opts.sectionGenerations?.[key] ?? opts.generationId;
      const canReuseSection =
        !explicitGen &&
        Boolean(prevSec && prevSec.generationId && prevSec.contentHash === sectionContentHash);
      const sectionGen =
        explicitGen || (canReuseSection ? prevSec!.generationId : createShardGenerationId());

      const shardIds: string[] = [];
      let currentChunk: unknown[] = [];
      let currentBytes = 2;
      const chunkOps: PendingDocOp[] = [];
      const flushChunk = () => {
        const idx = shardIds.length;
        const shardId = `${opts.manifestId}__${key}__${sectionGen}__${String(idx).padStart(4, '0')}`;
        shardIds.push(shardId);
        chunkOps.push({
          collection: opts.shardCollection,
          id: shardId,
          data: {
            manifestId: opts.manifestId,
            sectionKey: key,
            generationId: sectionGen,
            kind: 'array',
            chunkIndex: idx,
            items: currentChunk,
          },
        });
        currentChunk = [];
        currentBytes = 2;
      };
      for (const item of val) {
        const itemJson = JSON.stringify(item) ?? 'null';
        const itemBytes = Buffer.byteLength(itemJson, 'utf8') + 2;
        if (itemBytes > MAX_FIRESTORE_DOC_BYTES - 4096) {
          throw new FirestorePersistenceError(
            `Single array item in ${opts.manifestCollection}/${opts.manifestId}.${key} (${itemBytes} bytes) exceeds 900KB Firestore limit.`,
            503,
            'STORAGE_NOT_ENABLED'
          );
        }
        if (currentChunk.length > 0 && currentBytes + itemBytes > SHARD_TARGET_BYTES) {
          flushChunk();
        }
        if (itemBytes > SHARD_TARGET_BYTES) {
          currentChunk.push(item);
          flushChunk();
        } else {
          currentChunk.push(item);
          currentBytes += itemBytes;
        }
      }
      if (currentChunk.length > 0 || shardIds.length === 0) {
        flushChunk();
      }
      for (const op of chunkOps) {
        if (op.data) {
          op.data.chunkCount = chunkOps.length;
        }
        ops.push(op);
      }
      shardRefs[key] = {
        type: 'array',
        shardIds,
        generationId: sectionGen,
        count: val.length,
        chunkCount: chunkOps.length,
      };
      nextSectionsMeta.set(key, {
        contentHash: sectionContentHash,
        generationId: sectionGen,
        shardIds: [...shardIds],
      });
      allShardIds.push(...shardIds);
    } else if (val && typeof val === 'object') {
      const valJson = JSON.stringify(val) ?? 'null';
      const valBytes = Buffer.byteLength(valJson, 'utf8');
      if (valBytes > 24_000) {
        const serialized = valJson;
        if (valBytes > MAX_FIRESTORE_CHUNKED_BLOB_BYTES) {
          throw new FirestorePersistenceError(
            `Section ${opts.manifestCollection}/${opts.manifestId}.${key} (${valBytes} bytes) exceeds ${MAX_FIRESTORE_CHUNKED_BLOB_BYTES} byte chunked limit.`,
            503,
            'STORAGE_NOT_ENABLED'
          );
        }
        const sectionContentHash = stableHash(val);
        const prevSec = prevMeta?.sections.get(key);
        const explicitGen = opts.sectionGenerations?.[key] ?? opts.generationId;
        const canReuseSection =
          !explicitGen &&
          Boolean(prevSec && prevSec.generationId && prevSec.contentHash === sectionContentHash);
        const sectionGen =
          explicitGen || (canReuseSection ? prevSec!.generationId : createShardGenerationId());

        const bundleSha256 = crypto.createHash('sha256').update(serialized, 'utf8').digest('hex');
        const chunks = splitStringChunks(serialized, SHARD_TARGET_BYTES);
        const shardIds = chunks.map(
          (_, idx) => `${opts.manifestId}__${key}__${sectionGen}__${String(idx).padStart(4, '0')}`
        );
        chunks.forEach((chunkData, idx) => {
          ops.push({
            collection: opts.shardCollection,
            id: shardIds[idx],
            data: {
              manifestId: opts.manifestId,
              sectionKey: key,
              generationId: sectionGen,
              kind: 'json',
              chunkIndex: idx,
              chunkCount: chunks.length,
              bundleSha256,
              chunkData,
            },
          });
        });
        shardRefs[key] = {
          type: 'object',
          shardIds,
          generationId: sectionGen,
          chunkCount: chunks.length,
          totalBytes: valBytes,
          bundleSha256,
        };
        nextSectionsMeta.set(key, {
          contentHash: sectionContentHash,
          generationId: sectionGen,
          shardIds: [...shardIds],
        });
        allShardIds.push(...shardIds);
      } else {
        inlineFields[key] = val;
      }
    } else {
      inlineFields[key] = val;
    }
  }

  const contentHash = stableHash({
    manifestId: opts.manifestId,
    sharded: true,
    shardCollection: opts.shardCollection,
    inlineFields,
    shardRefs,
  });
  const canReuseManifest =
    !opts.generationId &&
    Boolean(prevMeta && prevMeta.generationId && prevMeta.contentHash === contentHash && prevMeta.updatedAt);
  const manifestGenerationId =
    opts.generationId || (canReuseManifest ? prevMeta!.generationId : createShardGenerationId());
  const updatedAt = canReuseManifest ? prevMeta!.updatedAt : new Date().toISOString();

  if (opts.anchor && !canReuseManifest) {
    getPendingShardedManifestMetaMap(opts.anchor).set(manifestKey, {
      manifestCollection: opts.manifestCollection,
      manifestId: opts.manifestId,
      shardCollection: opts.shardCollection,
      contentHash,
      generationId: manifestGenerationId,
      updatedAt,
      sections: nextSectionsMeta,
      allShardIds,
    });
  }

  // Manifest MUST always be pushed AFTER all of its shard ops so readers never observe a manifest
  // pointing to uncommitted new-generation shards.
  ops.push({
    collection: opts.manifestCollection,
    id: opts.manifestId,
    data: {
      manifestId: opts.manifestId,
      sharded: true,
      generationId: manifestGenerationId,
      shardCollection: opts.shardCollection,
      inlineFields,
      shardRefs,
      updatedAt,
    },
  });
}

export interface ReconstructShardedBundleArrayRepair {
  sectionKey: string;
  expectedCount: number;
  actualCount: number;
  rawReconstructedCount: number;
}

export interface ReconstructShardedBundleOptions {
  /** Opt-in list of array sections allowed to self-heal when shards hold MORE items than the manifest count. */
  selfHealArraySections?: ReadonlySet<string>;
  onArrayCountRepaired?: (info: ReconstructShardedBundleArrayRepair) => void;
}

/** String tombstone lists: normalized + de-duplicated when healed. */
export const SELF_HEAL_TOMBSTONE_SECTIONS: ReadonlySet<string> = new Set([
  'deletedServiceNames',
  'deletedCategoryCodes',
  'deletedSubcategoryCodes',
  'deletedApplicationNos',
]);

/** Append-only log sections: healed only when shards hold MORE items than the manifest (torn manifest/shard read). */
export const SELF_HEAL_LOG_SECTIONS: ReadonlySet<string> = new Set([
  'activities',
  'paymentAuditLogs',
  'reminderEvents',
]);

const LOG_SECTION_ID_FIELD: Record<string, string> = {
  paymentAuditLogs: 'auditId',
  reminderEvents: 'reminderId',
};

function healArrayItems(key: string, items: unknown[]): unknown[] {
  if (SELF_HEAL_TOMBSTONE_SECTIONS.has(key)) {
    const seen = new Set<string>();
    const out: unknown[] = [];
    for (const item of items) {
      if (typeof item !== 'string') {
        out.push(item);
        continue;
      }
      const norm = item.trim().replace(/\s+/g, ' ').toLowerCase();
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      out.push(norm);
    }
    return out;
  }
  // Log sections: drop only exact duplicates. Records are keyed by their real id field when it is a
  // string (auditId / reminderId); otherwise by full content, so two DISTINCT records that happen to
  // share a numeric `id` are never silently dropped.
  const idField = LOG_SECTION_ID_FIELD[key];
  const seen = new Set<string>();
  const out: unknown[] = [];
  for (const item of items) {
    const rec = item as Record<string, unknown> | null;
    const idv = idField && rec && typeof rec[idField] === 'string' ? (rec[idField] as string) : '';
    const dedupeKey = idv ? `id:${idv}` : `json:${stableHash(item)}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(item);
  }
  return out;
}

export function reconstructShardedBundle(
  legacyDoc: Record<string, unknown> | undefined,
  manifestDoc: Record<string, unknown> | undefined,
  shardDocs: Array<{ id: string; data: Record<string, unknown> }>,
  options?: ReconstructShardedBundleOptions
): Record<string, unknown> {
  const base: Record<string, unknown> = legacyDoc ? { ...legacyDoc } : {};
  if (!manifestDoc || manifestDoc.sharded !== true) {
    return manifestDoc ? { ...base, ...manifestDoc } : base;
  }

  const shardById = new Map<string, Record<string, unknown>>(
    shardDocs.map((d) => [sanitizeKey(d.id), d.data])
  );
  const inline = (manifestDoc.inlineFields ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(inline)) {
    base[k] = v;
  }

  const shardRefs = (manifestDoc.shardRefs ?? {}) as Record<
    string,
    {
      type?: 'array' | 'object';
      shardIds?: string[];
      generationId?: string;
      count?: number;
      chunkCount?: number;
      totalBytes?: number;
      bundleSha256?: string;
    }
  >;
  for (const [key, ref] of Object.entries(shardRefs)) {
    const ids = Array.isArray(ref?.shardIds) ? ref.shardIds : [];
    if (ids.length === 0) continue;
    if (typeof ref.chunkCount === 'number' && ref.chunkCount !== ids.length) {
      throw new FirestorePersistenceError(
        `Sharded section ${key} chunkCount mismatch (${ref.chunkCount} != ${ids.length}).`,
        503,
        'FIRESTORE_CHUNK_ORDER_INVALID'
      );
    }
    if (ref.type === 'array') {
      const merged: unknown[] = [];
      const seenIdx = new Set<number>();
      for (let i = 0; i < ids.length; i += 1) {
        const sid = ids[i];
        const sData = shardById.get(sanitizeKey(sid));
        if (!sData || !Array.isArray(sData.items)) {
          throw new FirestorePersistenceError(
            `Missing array shard ${sid} for section ${key}.`,
            503,
            'FIRESTORE_CHUNK_MISSING'
          );
        }
        if (
          typeof ref.generationId === 'string' &&
          ref.generationId &&
          typeof sData.generationId === 'string' &&
          sData.generationId &&
          sData.generationId !== ref.generationId
        ) {
          throw new FirestorePersistenceError(
            `Array shard generation mismatch for ${sid} in section ${key}: expected ${ref.generationId}, got ${sData.generationId}.`,
            503,
            'FIRESTORE_CHUNK_CORRUPT'
          );
        }
        if (typeof sData.chunkIndex === 'number') {
          if (seenIdx.has(sData.chunkIndex) || sData.chunkIndex !== i) {
            throw new FirestorePersistenceError(
              `Array shard order/duplicate mismatch at index ${i} (got ${sData.chunkIndex}) for section ${key}.`,
              503,
              'FIRESTORE_CHUNK_ORDER_INVALID'
            );
          }
          seenIdx.add(sData.chunkIndex);
        }
        if (typeof sData.chunkCount === 'number' && sData.chunkCount !== ids.length) {
          throw new FirestorePersistenceError(
            `Array shard chunkCount mismatch for section ${key}.`,
            503,
            'FIRESTORE_CHUNK_ORDER_INVALID'
          );
        }
        merged.push(...sData.items);
      }
      if (typeof ref.count === 'number' && merged.length !== ref.count) {
        // Self-heal only when explicitly opted in AND shards hold MORE items than the manifest says
        // (stale manifest / torn read). Fewer items than expected means possible data loss: stay strict.
        if (options?.selfHealArraySections?.has(key) && merged.length > ref.count) {
          const healed = healArrayItems(key, merged);
          options.onArrayCountRepaired?.({
            sectionKey: key,
            expectedCount: ref.count,
            actualCount: healed.length,
            rawReconstructedCount: merged.length,
          });
          base[key] = healed;
          continue;
        }
        throw new FirestorePersistenceError(
          `Array item count mismatch for section ${key}: expected ${ref.count}, reconstructed ${merged.length}.`,
          503,
          'FIRESTORE_CHUNK_CORRUPT'
        );
      }
      base[key] = merged;
    } else if (ref.type === 'object') {
      const parts: string[] = [];
      const seenIdx = new Set<number>();
      for (let i = 0; i < ids.length; i += 1) {
        const sid = ids[i];
        const sData = shardById.get(sanitizeKey(sid));
        if (!sData || typeof sData.chunkData !== 'string') {
          throw new FirestorePersistenceError(
            `Missing object shard ${sid} for section ${key}.`,
            503,
            'FIRESTORE_CHUNK_MISSING'
          );
        }
        if (
          typeof ref.generationId === 'string' &&
          ref.generationId &&
          typeof sData.generationId === 'string' &&
          sData.generationId &&
          sData.generationId !== ref.generationId
        ) {
          throw new FirestorePersistenceError(
            `Object shard generation mismatch for ${sid} in section ${key}: expected ${ref.generationId}, got ${sData.generationId}.`,
            503,
            'FIRESTORE_CHUNK_CORRUPT'
          );
        }
        if (typeof sData.chunkIndex === 'number') {
          if (seenIdx.has(sData.chunkIndex) || sData.chunkIndex !== i) {
            throw new FirestorePersistenceError(
              `Object shard order/duplicate mismatch at index ${i} (got ${sData.chunkIndex}) for section ${key}.`,
              503,
              'FIRESTORE_CHUNK_ORDER_INVALID'
            );
          }
          seenIdx.add(sData.chunkIndex);
        }
        if (typeof sData.chunkCount === 'number' && sData.chunkCount !== ids.length) {
          throw new FirestorePersistenceError(
            `Object shard chunkCount mismatch for section ${key}.`,
            503,
            'FIRESTORE_CHUNK_ORDER_INVALID'
          );
        }
        parts.push(sData.chunkData);
      }
      const joined = parts.join('');
      if (typeof ref.totalBytes === 'number' && Buffer.byteLength(joined, 'utf8') !== ref.totalBytes) {
        throw new FirestorePersistenceError(
          `Object shard byte length mismatch for section ${key}.`,
          503,
          'FIRESTORE_CHUNK_CORRUPT'
        );
      }
      if (typeof ref.bundleSha256 === 'string' && ref.bundleSha256) {
        const actualSha = crypto.createHash('sha256').update(joined, 'utf8').digest('hex');
        if (actualSha !== ref.bundleSha256) {
          throw new FirestorePersistenceError(
            `Object shard SHA-256 mismatch for section ${key}.`,
            503,
            'FIRESTORE_CHUNK_CORRUPT'
          );
        }
      }
      try {
        base[key] = JSON.parse(joined);
      } catch {
        throw new FirestorePersistenceError(
          `Corrupted JSON payload in sharded section ${key}.`,
          503,
          'FIRESTORE_CHUNK_CORRUPT'
        );
      }
    }
  }
  return base;
}

const SHARD_RETRY_ERROR_CODES = new Set<string>([
  'FIRESTORE_CHUNK_CORRUPT',
  'FIRESTORE_CHUNK_MISSING',
  'FIRESTORE_CHUNK_ORDER_INVALID',
]);

function extractShardIdsFromManifest(manifest: Record<string, unknown> | undefined): string[] {
  if (!manifest || manifest.sharded !== true) return [];
  const shardRefs = (manifest.shardRefs ?? {}) as Record<string, { shardIds?: unknown }>;
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const ref of Object.values(shardRefs)) {
    if (!ref || !Array.isArray(ref.shardIds)) continue;
    for (const rawId of ref.shardIds) {
      const clean = sanitizeKey(String(rawId ?? ''));
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        ids.push(clean);
      }
    }
  }
  return ids;
}

export async function reconstructShardedBundleFromFirestoreWithRetry(params: {
  firestore: Firestore;
  manifestCollection: string;
  manifestId: string;
  shardCollection: string;
  legacyCollection?: string;
  initialLegacyDoc?: Record<string, unknown>;
  initialManifestDoc?: Record<string, unknown>;
  initialShardDocs?: Array<{ id: string; data: Record<string, unknown> }>;
  maxRetries?: number;
  retryDelayMs?: number;
  selfHealArraySections?: ReadonlySet<string>;
  onArrayCountRepaired?: (info: ReconstructShardedBundleArrayRepair) => void;
  onRetry?: (attempt: number, error: FirestorePersistenceError) => void;
}): Promise<{
  bundle: Record<string, unknown>;
  manifestDoc: Record<string, unknown> | undefined;
  legacyDoc: Record<string, unknown> | undefined;
  shardDocs: Array<{ id: string; data: Record<string, unknown> }>;
  attempts: number;
  repaired: boolean;
  repairedSections: Set<string>;
}> {
  let curLegacy = params.initialLegacyDoc;
  let curManifest = params.initialManifestDoc;
  let curShards = params.initialShardDocs ?? [];
  const maxRetries = Math.max(0, Math.floor(params.maxRetries ?? 3));
  const retryDelayMs = Math.max(0, Math.floor(params.retryDelayMs ?? 40));
  let lastErr: FirestorePersistenceError | null = null;

  for (let attempt = 1; attempt <= 1 + maxRetries; attempt += 1) {
    try {
      const bundle = reconstructShardedBundle(curLegacy, curManifest, curShards);
      return {
        bundle,
        manifestDoc: curManifest,
        legacyDoc: curLegacy,
        shardDocs: curShards,
        attempts: attempt,
        repaired: false,
        repairedSections: new Set<string>(),
      };
    } catch (err) {
      if (!(err instanceof FirestorePersistenceError) || !SHARD_RETRY_ERROR_CODES.has(err.code)) {
        throw err;
      }
      lastErr = err;
      if (attempt <= maxRetries) {
        params.onRetry?.(attempt, err);
        if (retryDelayMs > 0) {
          await new Promise((r) => setTimeout(r, retryDelayMs * attempt));
        }
        const cleanManifestId = sanitizeKey(params.manifestId);
        const manifestSnaps = await batchGetDocsWithTimeout(
          params.firestore,
          [{ collection: params.manifestCollection, id: cleanManifestId }],
          `shardRetryManifest(${params.manifestCollection}/${cleanManifestId})#${attempt}`
        );
        const mSnap = manifestSnaps[0];
        curManifest = mSnap?.exists ? (mSnap.data || {}) : undefined;

        if (!curManifest && params.legacyCollection) {
          const legacySnaps = await batchGetDocsWithTimeout(
            params.firestore,
            [{ collection: params.legacyCollection, id: cleanManifestId }],
            `shardRetryLegacy(${params.legacyCollection}/${cleanManifestId})#${attempt}`
          );
          const lSnap = legacySnaps[0];
          curLegacy = lSnap?.exists ? (lSnap.data || {}) : undefined;
        }

        if (curManifest?.sharded === true) {
          const shardIds = extractShardIdsFromManifest(curManifest);
          if (shardIds.length > 0) {
            const shardSnaps = await batchGetDocsWithTimeout(
              params.firestore,
              shardIds.map((sid) => ({ collection: params.shardCollection, id: sid })),
              `shardRetryShards(${params.shardCollection}/${cleanManifestId})#${attempt}`
            );
            curShards = shardSnaps
              .filter((s) => s.exists && s.data)
              .map((s) => ({ id: s.id, data: s.data || {} }));
          } else {
            curShards = [];
          }
        }
      }
    }
  }

  if (params.selfHealArraySections && params.selfHealArraySections.size > 0) {
    const repairedSections = new Set<string>();
    const bundle = reconstructShardedBundle(curLegacy, curManifest, curShards, {
      selfHealArraySections: params.selfHealArraySections,
      onArrayCountRepaired: (info) => {
        repairedSections.add(info.sectionKey);
        params.onArrayCountRepaired?.(info);
      },
    });
    return {
      bundle,
      manifestDoc: curManifest,
      legacyDoc: curLegacy,
      shardDocs: curShards,
      attempts: 1 + maxRetries,
      repaired: repairedSections.size > 0,
      repairedSections,
    };
  }

  throw lastErr!;
}

export async function reconstructChunkedBlobFromFirestoreWithRetry(params: {
  firestore: Firestore;
  parentCollection: string;
  chunkCollection: string;
  parentId: string;
  manifest: Record<string, unknown>;
  blobFieldName: 'encryptedBlob' | 'serializedBundle';
  chunkDocsById: Map<string, Record<string, unknown>>;
  maxRetries?: number;
  retryDelayMs?: number;
  onRetry?: (attempt: number, error: FirestorePersistenceError) => void;
}): Promise<{
  payload: string | null;
  manifest: Record<string, unknown>;
  fetchedChunkDocs: Array<{ id: string; data: Record<string, unknown> }>;
  attempts: number;
}> {
  let curManifest = params.manifest;
  let curChunkMap = params.chunkDocsById;
  let fetchedChunkDocs: Array<{ id: string; data: Record<string, unknown> }> = [];
  const maxRetries = Math.max(0, Math.floor(params.maxRetries ?? 3));
  const retryDelayMs = Math.max(0, Math.floor(params.retryDelayMs ?? 40));

  for (let attempt = 1; attempt <= 1 + maxRetries; attempt += 1) {
    try {
      const payload = reconstructChunkedBlobFromDocs({
        parentCollection: params.parentCollection,
        parentId: params.parentId,
        manifest: curManifest,
        blobFieldName: params.blobFieldName,
        chunkDocsById: curChunkMap,
      });
      return {
        payload,
        manifest: curManifest,
        fetchedChunkDocs,
        attempts: attempt,
      };
    } catch (err) {
      if (
        !(err instanceof FirestorePersistenceError) ||
        !SHARD_RETRY_ERROR_CODES.has(err.code) ||
        attempt > maxRetries
      ) {
        throw err;
      }
      params.onRetry?.(attempt, err);
      if (retryDelayMs > 0) {
        await new Promise((r) => setTimeout(r, retryDelayMs * attempt));
      }
      const cleanParentId = sanitizeKey(params.parentId);
      const parentSnaps = await batchGetDocsWithTimeout(
        params.firestore,
        [{ collection: params.parentCollection, id: cleanParentId }],
        `blobRetryManifest(${params.parentCollection}/${cleanParentId})#${attempt}`
      );
      if (!parentSnaps[0]?.exists || !parentSnaps[0].data) {
        return {
          payload: null,
          manifest: curManifest,
          fetchedChunkDocs,
          attempts: attempt,
        };
      }
      curManifest = parentSnaps[0].data;
      if (curManifest.sharded === true && Array.isArray(curManifest.chunkIds)) {
        const chunkIds = curManifest.chunkIds
          .map((cid) => sanitizeKey(String(cid ?? '')))
          .filter(Boolean);
        const chunkSnaps =
          chunkIds.length > 0
            ? await batchGetDocsWithTimeout(
                params.firestore,
                chunkIds.map((cid) => ({ collection: params.chunkCollection, id: cid })),
                `blobRetryChunks(${params.chunkCollection}/${cleanParentId})#${attempt}`
              )
            : [];
        fetchedChunkDocs = chunkSnaps
          .filter((s) => s.exists && s.data)
          .map((s) => ({ id: s.id, data: s.data || {} }));
        curChunkMap = new Map<string, Record<string, unknown>>(curChunkMap);
        for (const cd of fetchedChunkDocs) {
          curChunkMap.set(sanitizeKey(cd.id), cd.data);
        }
      }
    }
  }
  return { payload: null, manifest: curManifest, fetchedChunkDocs, attempts: 1 + maxRetries };
}

export function validateBatchOpsSizes(ops: PendingDocOp[]): void {
  for (const op of ops) {
    if (op.delete || !op.data) continue;
    const cleanId = sanitizeKey(op.id);
    const cleanData = stripUndefinedDeep(op.data);
    assertDocWithinLimit(op.collection, cleanId, cleanData);
  }
}

// Per-process hash cache keyed by `${collection}/${docId}` so only mutated/new/removed documents
// are transmitted to Firestore on domain commits, eliminating redundant writes and avoiding 900 KB snapshots.
const committedDocHashes = new WeakMap<object, Map<string, string>>();
const committedDocRawSigs = new WeakMap<object, Map<string, string>>();
const committedCollectionIds = new WeakMap<object, Map<string, Set<string>>>();
const committedCscCustomerIds = new WeakMap<object, Set<string>>();
const quarantinedCustomerDocs = new WeakMap<object, CustomerQuarantineRecord[]>();
const quarantinedDocIdsByAnchor = new WeakMap<object, Map<string, Set<string>>>();
const lastMultiBatchFailures = new WeakMap<object, MultiBatchFailureInfo>();
interface ShardedSectionMeta {
  contentHash: string;
  generationId: string;
  shardIds: string[];
}

interface ShardedManifestMeta {
  manifestCollection: string;
  manifestId: string;
  shardCollection: string;
  contentHash: string;
  generationId: string;
  updatedAt: string;
  sections: Map<string, ShardedSectionMeta>;
  allShardIds: string[];
}

interface BlobManifestMeta {
  parentCollection: string;
  chunkCollection: string;
  parentId: string;
  safeParent: string;
  bundleSha256: string;
  shardLimit: number;
  generationId: string;
  updatedAt: string;
  chunkIds: string[];
}

const tombstoneDeletedAtByAnchor = new WeakMap<object, Map<string, string>>();
const deletedServiceCodeByAnchor = new WeakMap<object, Map<string, string>>();
const shardedManifestMetaByAnchor = new WeakMap<object, Map<string, ShardedManifestMeta>>();
const pendingShardedManifestMetaByAnchor = new WeakMap<object, Map<string, ShardedManifestMeta>>();
const blobManifestMetaByAnchor = new WeakMap<object, Map<string, BlobManifestMeta>>();
const pendingBlobManifestMetaByAnchor = new WeakMap<object, Map<string, BlobManifestMeta>>();
const shardOwnerByAnchor = new WeakMap<object, Map<string, string>>();
const hydratedAnchors = new WeakSet<object>();

export interface CacheConsistencyState {
  cacheGeneration: number;
  dirtyDomains: RepoDomain[];
  lastHydratedAt: string | null;
  lastCommittedAt: string | null;
  lastSeenRemoteEpoch: number;
  staleInstanceDetected: boolean;
}

interface InternalCacheConsistencyRecord {
  cacheGeneration: number;
  dirtyDomains: Set<RepoDomain>;
  lastHydratedAt: string | null;
  lastCommittedAt: string | null;
  lastSeenRemoteEpoch: number;
  staleInstanceDetected: boolean;
}

const cacheConsistencyByAnchor = new WeakMap<object, InternalCacheConsistencyRecord>();

function resolveCacheAnchor(anchor: object): object {
  const b = anchor as { securityStore?: object; erpStore?: object };
  return b.securityStore || b.erpStore || anchor;
}

function getInternalCacheConsistency(anchor: object): InternalCacheConsistencyRecord {
  const key = resolveCacheAnchor(anchor);
  let rec = cacheConsistencyByAnchor.get(key);
  if (!rec) {
    rec = {
      cacheGeneration: 0,
      dirtyDomains: new Set<RepoDomain>(),
      lastHydratedAt: null,
      lastCommittedAt: null,
      lastSeenRemoteEpoch: 0,
      staleInstanceDetected: false,
    };
    cacheConsistencyByAnchor.set(key, rec);
  }
  return rec;
}

export function getCacheConsistencyState(stores: object): CacheConsistencyState {
  const rec = getInternalCacheConsistency(stores);
  return {
    cacheGeneration: rec.cacheGeneration,
    dirtyDomains: Array.from(rec.dirtyDomains),
    lastHydratedAt: rec.lastHydratedAt,
    lastCommittedAt: rec.lastCommittedAt,
    lastSeenRemoteEpoch: rec.lastSeenRemoteEpoch,
    staleInstanceDetected: rec.staleInstanceDetected,
  };
}

export function markDomainsDirty(
  stores: object | null | undefined,
  domains: readonly RepoDomain[],
  opts?: { staleInstanceDetected?: boolean }
): void {
  if (!stores) return;
  const rec = getInternalCacheConsistency(stores);
  for (const d of domains) {
    if (d) rec.dirtyDomains.add(d);
  }
  if (opts?.staleInstanceDetected) {
    rec.staleInstanceDetected = true;
  }
}

export function clearDirtyDomains(
  stores: object | null | undefined,
  domains?: readonly RepoDomain[]
): void {
  if (!stores) return;
  const rec = getInternalCacheConsistency(stores);
  if (!domains || domains.length === 0 || domains.includes('all')) {
    rec.dirtyDomains.clear();
    rec.staleInstanceDetected = false;
    return;
  }
  for (const d of domains) {
    rec.dirtyDomains.delete(d);
  }
  if (rec.dirtyDomains.size === 0) {
    rec.staleInstanceDetected = false;
  }
}

export async function bumpRemoteCacheEpoch(
  firestore: Firestore,
  domains: readonly RepoDomain[]
): Promise<number> {
  const ref = firestore.collection('masterSettings').doc('cacheConsistencyEpoch');
  const nowIso = new Date().toISOString();
  let nextEpoch = 1;
  if (typeof (firestore as unknown as { runTransaction?: unknown }).runTransaction === 'function') {
    await firestore.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const cur = snap.exists ? Number((snap.data() as { epoch?: number } | undefined)?.epoch || 0) : 0;
      nextEpoch = (Number.isFinite(cur) ? cur : 0) + 1;
      tx.set(
        ref,
        {
          epoch: nextEpoch,
          lastDomains: Array.from(new Set(domains)),
          updatedAt: nowIso,
        },
        { merge: true }
      );
    });
  } else {
    const snap = await ref.get().catch(() => null);
    const cur = snap?.exists ? Number((snap.data() as { epoch?: number } | undefined)?.epoch || 0) : 0;
    nextEpoch = (Number.isFinite(cur) ? cur : 0) + 1;
    await ref.set({ epoch: nextEpoch, lastDomains: Array.from(new Set(domains)), updatedAt: nowIso }, { merge: true });
  }
  return nextEpoch;
}

export async function checkStaleCacheInstance(
  firestore: Firestore,
  stores: StoreBundle
): Promise<{
  stale: boolean;
  remoteEpoch: number;
  localEpoch: number;
  dirtyDomains: RepoDomain[];
}> {
  const rec = getInternalCacheConsistency(stores);
  const snap = await firestore.collection('masterSettings').doc('cacheConsistencyEpoch').get().catch(() => null);
  const data = snap?.exists
    ? (snap.data() as { epoch?: number; lastDomains?: RepoDomain[] } | undefined)
    : undefined;
  const remoteEpoch = Number.isFinite(Number(data?.epoch)) ? Number(data?.epoch) : 0;
  const epochBehind = remoteEpoch > rec.lastSeenRemoteEpoch;
  if (epochBehind) {
    const remoteDomains = Array.isArray(data?.lastDomains) && data.lastDomains.length > 0
      ? data.lastDomains
      : (['all'] as RepoDomain[]);
    markDomainsDirty(stores, remoteDomains, { staleInstanceDetected: true });
  }
  return {
    stale: epochBehind || rec.dirtyDomains.size > 0 || rec.staleInstanceDetected,
    remoteEpoch,
    localEpoch: rec.lastSeenRemoteEpoch,
    dirtyDomains: Array.from(rec.dirtyDomains),
  };
}

export async function rehydrateDirtyDomainsFromFirestore(
  stores: StoreBundle,
  targetDomains?: readonly RepoDomain[]
): Promise<{ rehydratedDomains: RepoDomain[]; cacheGeneration: number }> {
  const rec = getInternalCacheConsistency(stores);
  const requested =
    targetDomains && targetDomains.length > 0
      ? Array.from(new Set<RepoDomain>(targetDomains))
      : Array.from(rec.dirtyDomains);
  if (requested.length === 0) {
    return { rehydratedDomains: [], cacheGeneration: rec.cacheGeneration };
  }
  await hydrateAllStoresFromFirestore(stores, {
    includeDeferredArchives: false,
    authoritativeCloudOverwrite: true,
  });
  clearDirtyDomains(stores, requested);
  const firestore = getFirebaseAdminFirestore();
  if (firestore) {
    const snap = await firestore.collection('masterSettings').doc('cacheConsistencyEpoch').get().catch(() => null);
    if (snap?.exists) {
      const epoch = Number((snap.data() as { epoch?: number } | undefined)?.epoch || 0);
      if (Number.isFinite(epoch) && epoch > rec.lastSeenRemoteEpoch) {
        rec.lastSeenRemoteEpoch = epoch;
      }
    }
  }
  return {
    rehydratedDomains: requested,
    cacheGeneration: rec.cacheGeneration,
  };
}

function getDeletedServiceCodeMap(anchor: object): Map<string, string> {
  let map = deletedServiceCodeByAnchor.get(anchor);
  if (!map) {
    map = new Map<string, string>();
    deletedServiceCodeByAnchor.set(anchor, map);
  }
  return map;
}

function getShardedManifestMetaMap(anchor: object): Map<string, ShardedManifestMeta> {
  let map = shardedManifestMetaByAnchor.get(anchor);
  if (!map) {
    map = new Map<string, ShardedManifestMeta>();
    shardedManifestMetaByAnchor.set(anchor, map);
  }
  return map;
}

function getPendingShardedManifestMetaMap(anchor: object): Map<string, ShardedManifestMeta> {
  let map = pendingShardedManifestMetaByAnchor.get(anchor);
  if (!map) {
    map = new Map<string, ShardedManifestMeta>();
    pendingShardedManifestMetaByAnchor.set(anchor, map);
  }
  return map;
}

function getBlobManifestMetaMap(anchor: object): Map<string, BlobManifestMeta> {
  let map = blobManifestMetaByAnchor.get(anchor);
  if (!map) {
    map = new Map<string, BlobManifestMeta>();
    blobManifestMetaByAnchor.set(anchor, map);
  }
  return map;
}

function getPendingBlobManifestMetaMap(anchor: object): Map<string, BlobManifestMeta> {
  let map = pendingBlobManifestMetaByAnchor.get(anchor);
  if (!map) {
    map = new Map<string, BlobManifestMeta>();
    pendingBlobManifestMetaByAnchor.set(anchor, map);
  }
  return map;
}

function getShardOwnerMap(anchor: object): Map<string, string> {
  let map = shardOwnerByAnchor.get(anchor);
  if (!map) {
    map = new Map<string, string>();
    shardOwnerByAnchor.set(anchor, map);
  }
  return map;
}

function recordHydratedShardedManifestMeta(
  anchor: object,
  manifestCollection: string,
  manifestId: string,
  manifestDoc: Record<string, unknown> | undefined,
  reconstructedBundle: Record<string, unknown>,
  opts?: { repairedSections?: ReadonlySet<string> }
): void {
  if (!manifestDoc || manifestDoc.sharded !== true) return;
  const shardCollection =
    typeof manifestDoc.shardCollection === 'string' ? manifestDoc.shardCollection : '';
  if (!shardCollection) return;
  const manifestKey = makeDocKey(manifestCollection, manifestId);
  const shardRefs = (manifestDoc.shardRefs ?? {}) as Record<
    string,
    {
      type?: 'array' | 'object';
      shardIds?: string[];
      generationId?: string;
    }
  >;
  const sections = new Map<string, ShardedSectionMeta>();
  const allShardIds: string[] = [];
  for (const [secKey, ref] of Object.entries(shardRefs)) {
    const shardIds = Array.isArray(ref?.shardIds) ? ref.shardIds.map((s) => String(s)) : [];
    allShardIds.push(...shardIds);
    // If this section was self-healed during hydration, omit it from sections meta so the next
    // write mints a fresh generation and rewrites an accurate manifest + shards.
    if (opts?.repairedSections?.has(secKey)) continue;
    const secVal = reconstructedBundle[secKey];
    if (secVal === undefined) continue;
    sections.set(secKey, {
      contentHash: stableHash(secVal),
      generationId: typeof ref?.generationId === 'string' ? ref.generationId.trim() : '',
      shardIds,
    });
  }
  const contentHash = stableHash({
    manifestId,
    sharded: true,
    shardCollection,
    inlineFields: manifestDoc.inlineFields ?? {},
    shardRefs: manifestDoc.shardRefs ?? {},
  });
  const manifestGen =
    opts?.repairedSections && opts.repairedSections.size > 0
      ? ''
      : typeof manifestDoc.generationId === 'string'
        ? manifestDoc.generationId.trim()
        : '';
  getShardedManifestMetaMap(anchor).set(manifestKey, {
    manifestCollection,
    manifestId,
    shardCollection,
    contentHash,
    generationId: manifestGen,
    updatedAt: typeof manifestDoc.updatedAt === 'string' ? manifestDoc.updatedAt.trim() : '',
    sections,
    allShardIds,
  });
}

function recordHydratedBlobManifestMeta(
  anchor: object,
  parentCollection: string,
  chunkCollection: string,
  parentId: string,
  manifest: Record<string, unknown> | undefined
): void {
  if (!manifest) return;
  const safeParent = sanitizeKey(parentId);
  const blobKey = makeDocKey(parentCollection, parentId);
  const chunkIds =
    manifest.sharded === true && Array.isArray(manifest.chunkIds)
      ? manifest.chunkIds.map((c) => sanitizeKey(String(c ?? ''))).filter(Boolean)
      : [];
  getBlobManifestMetaMap(anchor).set(blobKey, {
    parentCollection,
    chunkCollection:
      typeof manifest.chunkCollection === 'string' ? manifest.chunkCollection : chunkCollection,
    parentId,
    safeParent,
    bundleSha256: typeof manifest.bundleSha256 === 'string' ? manifest.bundleSha256 : '',
    shardLimit: BLOB_SHARD_LIMIT,
    generationId: typeof manifest.generationId === 'string' ? manifest.generationId.trim() : '',
    updatedAt: typeof manifest.updatedAt === 'string' ? manifest.updatedAt.trim() : '',
    chunkIds,
  });
}

function getTombstoneTimestampMap(anchor: object): Map<string, string> {
  let map = tombstoneDeletedAtByAnchor.get(anchor);
  if (!map) {
    map = new Map<string, string>();
    tombstoneDeletedAtByAnchor.set(anchor, map);
  }
  return map;
}

function getOrAssignTombstoneDeletedAt(
  anchor: object,
  collection: string,
  id: string
): string {
  const map = getTombstoneTimestampMap(anchor);
  const key = makeDocKey(collection, id);
  const existing = map.get(key);
  if (existing) return existing;
  const nowIso = new Date().toISOString();
  map.set(key, nowIso);
  return nowIso;
}
export type LazyHydrationGroup = 'report_blobs' | 'backup_bundles' | 'qa_registry';
const LAZY_GROUP_COLLECTIONS: Record<LazyHydrationGroup, readonly string[]> = {
  report_blobs: ['reportArchiveBlobs', 'reportArchiveBlobChunks'],
  backup_bundles: ['phase08_backup_bundles', 'phase08_backup_bundle_chunks'],
  qa_registry: [
    'qaTestCases',
    'qaExecutions',
    'qaBugs',
    'qaReconciliations',
    'qaBackupDrills',
    'qaUatSessions',
    'qaReleases',
    'qaRegistry',
    'qaRegistryShards',
  ],
};
const ALL_DEFERRED_COLLECTIONS = new Set<string>(
  Object.values(LAZY_GROUP_COLLECTIONS).flat()
);
const deferredCollectionsSkipped = new WeakMap<object, Set<string>>();
const hydratedLazyGroups = new WeakMap<object, Set<LazyHydrationGroup>>();
const lazyHydrationInFlight = new WeakMap<object, Map<LazyHydrationGroup, Promise<boolean>>>();

const activeOperationLocks = new Map<string, Promise<unknown>>();
const activeLocalJournals = new Set<string>();

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, idx: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results: R[] = new Array(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < items.length) {
        const cur = nextIdx++;
        results[cur] = await worker(items[cur], cur);
      }
    })
  );
  return results;
}

export async function withOperationLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const cleanLock = sanitizeKey(lockKey || 'global');
  const prev = activeOperationLocks.get(cleanLock) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => gate, () => gate);
  activeOperationLocks.set(cleanLock, chained);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (activeOperationLocks.get(cleanLock) === chained) {
      activeOperationLocks.delete(cleanLock);
    }
  }
}

export function isStoreHydratedFromCloud(anchor: object): boolean {
  return hydratedAnchors.has(anchor);
}

export function isLazyGroupHydrated(anchor: object, group: LazyHydrationGroup): boolean {
  return hydratedLazyGroups.get(anchor)?.has(group) ?? false;
}

export function getQuarantinedCustomerDocs(anchor: object): CustomerQuarantineRecord[] {
  return structuredClone(quarantinedCustomerDocs.get(anchor) ?? []);
}

export function getLastMultiBatchFailure(anchor: object): MultiBatchFailureInfo | null {
  const info = lastMultiBatchFailures.get(anchor);
  return info ? structuredClone(info) : null;
}

export function clearLastMultiBatchFailure(anchor: object): void {
  lastMultiBatchFailures.delete(anchor);
}

function getHashMap(anchor: object): Map<string, string> {
  let map = committedDocHashes.get(anchor);
  if (!map) {
    map = new Map<string, string>();
    committedDocHashes.set(anchor, map);
  }
  return map;
}

function getRawSigMap(anchor: object): Map<string, string> {
  let map = committedDocRawSigs.get(anchor);
  if (!map) {
    map = new Map<string, string>();
    committedDocRawSigs.set(anchor, map);
  }
  return map;
}

function getCollectionIdMap(anchor: object): Map<string, Set<string>> {
  let map = committedCollectionIds.get(anchor);
  if (!map) {
    map = new Map<string, Set<string>>();
    committedCollectionIds.set(anchor, map);
  }
  return map;
}

function getCscCustomerIdSet(anchor: object): Set<string> {
  let set = committedCscCustomerIds.get(anchor);
  if (!set) {
    set = new Set<string>();
    committedCscCustomerIds.set(anchor, set);
  }
  return set;
}

function isCscExtendedCustomerDoc(d: { id: string; data: Record<string, unknown> }): boolean {
  return classifyAndNormalizeCustomerDoc(d, 'erp_customers').kind === 'CSC';
}

function isPhase03UploadedDoc(d: { id: string; data: Record<string, unknown> }): boolean {
  if (d.data._phase03VaultDoc === true) return true;
  if (d.data._phase03VaultDoc === false) return false;
  if (Boolean(d.data.docId)) return true;
  return !d.data.applicationNo && !d.data.docKey && typeof d.data.status === 'string';
}

function isPhase02NotificationDoc(d: { id: string; data: Record<string, unknown> }): boolean {
  if (d.data._phase02Notification === true) return true;
  if (d.data._phase02Notification === false) return false;
  if (typeof d.data.notificationCode === 'string' && typeof d.data.triggerType === 'string') return true;
  return String(d.id).startsWith('NTF-P2-');
}

function recordCommittedId(colIdMap: Map<string, Set<string>>, collection: string, cleanId: string): void {
  let set = colIdMap.get(collection);
  if (!set) {
    set = new Set<string>();
    colIdMap.set(collection, set);
  }
  set.add(cleanId);
}

export function markDocCommitted(
  anchor: object,
  collection: string,
  rawId: string,
  data: Record<string, unknown>
): void {
  const cleanId = sanitizeKey(rawId);
  if (!cleanId) return;
  const hashMap = getHashMap(anchor);
  const rawSigMap = getRawSigMap(anchor);
  const colIdMap = getCollectionIdMap(anchor);
  const key = makeDocKey(collection, cleanId);
  const { hash, isPlainJson } = stableHashWithPlainCheck(data);
  hashMap.set(key, hash);
  const sig = isPlainJson ? computeRawJsonFastSig(data) : null;
  if (sig !== null) {
    rawSigMap.set(key, sig);
  } else {
    rawSigMap.delete(key);
  }
  recordCommittedId(colIdMap, collection, cleanId);
  if (collection === 'erp_customers') {
    const cscCustIds = getCscCustomerIdSet(anchor);
    if (isCscExtendedCustomerDoc({ id: cleanId, data })) {
      cscCustIds.add(cleanId);
    } else {
      cscCustIds.delete(cleanId);
    }
  }
}

function normalizeFirestoreTimestampLike(value: Record<string, unknown>): {
  seconds: number;
  nanoseconds: number;
} | null {
  if (typeof value.toDate === 'function') {
    const dt = (value as { toDate: () => Date }).toDate();
    if (dt instanceof Date && Number.isFinite(dt.getTime())) {
      const s =
        typeof value.seconds === 'number' && Number.isFinite(value.seconds)
          ? value.seconds
          : typeof value._seconds === 'number' && Number.isFinite(value._seconds)
            ? value._seconds
            : Math.floor(dt.getTime() / 1000);
      const ns =
        typeof value.nanoseconds === 'number' && Number.isFinite(value.nanoseconds)
          ? value.nanoseconds
          : typeof value._nanoseconds === 'number' && Number.isFinite(value._nanoseconds)
            ? value._nanoseconds
            : (dt.getTime() % 1000) * 1_000_000;
      return { seconds: s, nanoseconds: ns };
    }
  }
  const keys = Object.keys(value);
  if (
    keys.length === 2 &&
    ((typeof value._seconds === 'number' && typeof value._nanoseconds === 'number') ||
      (typeof value.seconds === 'number' && typeof value.nanoseconds === 'number'))
  ) {
    const s = (typeof value.seconds === 'number' ? value.seconds : value._seconds) as number;
    const ns = (
      typeof value.nanoseconds === 'number' ? value.nanoseconds : value._nanoseconds
    ) as number;
    if (Number.isFinite(s) && Number.isFinite(ns)) {
      return { seconds: s, nanoseconds: ns };
    }
  }
  return null;
}

const LARGE_STRING_SHA1_THRESHOLD = 256;
const MAX_STRING_SHA1_CACHE = 2000;
const STRING_SHA1_CACHE = new Map<string, string>();

function getOrHashLargeString(value: string): string {
  const existing = STRING_SHA1_CACHE.get(value);
  if (existing !== undefined) {
    return existing;
  }
  const digest = crypto
    .createHash('sha1')
    .update(`s:${value.length}:`)
    .update(value, 'utf8')
    .digest('hex');
  if (STRING_SHA1_CACHE.size >= MAX_STRING_SHA1_CACHE) {
    const oldestKey = STRING_SHA1_CACHE.keys().next().value;
    if (oldestKey !== undefined) {
      STRING_SHA1_CACHE.delete(oldestKey);
    }
  }
  STRING_SHA1_CACHE.set(value, digest);
  return digest;
}

function writeCanonicalParts(
  parts: string[],
  value: unknown,
  seen: WeakSet<object>
): boolean {
  if (value === null || value === undefined) {
    parts.push('N;');
    return true;
  }
  const t = typeof value;
  if (t === 'string') {
    const s = value as string;
    if (s.length >= LARGE_STRING_SHA1_THRESHOLD) {
      parts.push('H:', getOrHashLargeString(s), ';');
    } else {
      parts.push('S:', String(s.length), ':', s, ';');
    }
    return true;
  }
  if (t === 'number') {
    const n = value as number;
    if (!Number.isFinite(n)) {
      parts.push('N;');
      return false;
    }
    parts.push('D:', String(Object.is(n, -0) ? 0 : n), ';');
    return true;
  }
  if (t === 'boolean') {
    parts.push(value ? 'B:1;' : 'B:0;');
    return true;
  }
  if (t === 'bigint') {
    parts.push('G:', (value as bigint).toString(), ';');
    return false;
  }
  if (t !== 'object') {
    parts.push('U:', t, ';');
    return false;
  }

  const objRef = value as object;
  if (seen.has(objRef)) {
    parts.push('C;');
    return false;
  }

  if (Array.isArray(value)) {
    let plain = true;
    seen.add(objRef);
    try {
      parts.push('[', String(value.length), ':');
      for (let i = 0; i < value.length; i += 1) {
        const el = value[i];
        if (el === undefined) {
          plain = false;
        }
        if (!writeCanonicalParts(parts, el, seen)) {
          plain = false;
        }
        parts.push(',');
      }
      parts.push(']');
    } finally {
      seen.delete(objRef);
    }
    return plain;
  }

  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    if (value instanceof Date) {
      const ms = value.getTime();
      if (!Number.isFinite(ms)) {
        parts.push('N;');
      } else {
        const seconds = Math.floor(ms / 1000);
        const nanoseconds = (ms - seconds * 1000) * 1_000_000;
        parts.push('T:', String(seconds), ':', String(nanoseconds), ';');
      }
      return false;
    }

    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
      const digest = crypto.createHash('sha1').update(value).digest('hex');
      parts.push('Y:', String(value.byteLength), ':', digest, ';');
      return false;
    }
  }

  const obj = value as Record<string, unknown>;
  if (proto !== Object.prototype && proto !== null) {
    if (
      typeof obj.toBase64 === 'function' &&
      (obj.constructor?.name === 'Bytes' || obj.constructor?.name === 'Blob')
    ) {
      const b64 = String((obj as { toBase64: () => string }).toBase64());
      parts.push('FY:', String(b64.length), ':', b64, ';');
      return false;
    }

    if (
      typeof obj.latitude === 'number' &&
      typeof obj.longitude === 'number' &&
      (obj.constructor?.name === 'GeoPoint' || typeof obj.isEqual === 'function')
    ) {
      const lat = Object.is(obj.latitude, -0) ? 0 : obj.latitude;
      const lng = Object.is(obj.longitude, -0) ? 0 : obj.longitude;
      parts.push('FG:', String(lat), ':', String(lng), ';');
      return false;
    }

    if (
      typeof obj.path === 'string' &&
      typeof obj.id === 'string' &&
      (Boolean(obj.firestore) || typeof obj.get === 'function' || typeof obj.onSnapshot === 'function')
    ) {
      const refType =
        obj.constructor?.name === 'CollectionReference'
          ? 'CollectionReference'
          : 'DocumentReference';
      parts.push('FR:', refType, ':', obj.path, ';');
      return false;
    }

    if (obj.constructor?.name === 'VectorValue' && typeof obj.toArray === 'function') {
      seen.add(objRef);
      try {
        parts.push('FV:');
        writeCanonicalParts(parts, (obj as { toArray: () => unknown[] }).toArray(), seen);
        parts.push(';');
      } finally {
        seen.delete(objRef);
      }
      return false;
    }

    if (isFirestoreFieldPathLike(obj)) {
      const fp = String((obj as { toString: () => string }).toString());
      parts.push('FP:', fp, ';');
      return false;
    }

    if (isFirestoreFieldValueLike(obj)) {
      parts.push('FF:', obj.constructor?.name || 'FieldValue', ';');
      return false;
    }
  }

  const keys = Object.keys(obj);
  if (
    typeof obj.toDate === 'function' ||
    (keys.length === 2 &&
      ((typeof obj._seconds === 'number' && typeof obj._nanoseconds === 'number') ||
        (typeof obj.seconds === 'number' && typeof obj.nanoseconds === 'number')))
  ) {
    const ts = normalizeFirestoreTimestampLike(obj);
    if (ts) {
      parts.push('T:', String(ts.seconds), ':', String(ts.nanoseconds), ';');
      return false;
    }
  }

  let plain = proto === Object.prototype || proto === null;
  seen.add(objRef);
  try {
    if (keys.length > 1) keys.sort();
    parts.push('{');
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      const v = obj[k];
      if (v !== undefined) {
        parts.push('K:', String(k.length), ':', k, '=');
        if (!writeCanonicalParts(parts, v, seen)) {
          plain = false;
        }
        parts.push(',');
      }
    }
    parts.push('}');
  } finally {
    seen.delete(objRef);
  }
  return plain;
}

function computeRawJsonFastSig(obj: Record<string, unknown>): string | null {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return null;
  }
  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null) {
    return null;
  }
  let target: Record<string, unknown> = obj;
  const rawPhoto = obj.photoDataUrl;
  const rawDataUrl = obj.dataUrl;
  const snap = obj.customerSnapshot as Record<string, unknown> | undefined;
  const hasSnapPhoto =
    Boolean(snap) &&
    typeof snap === 'object' &&
    !Array.isArray(snap) &&
    typeof snap.photoDataUrl === 'string' &&
    snap.photoDataUrl.length >= LARGE_STRING_SHA1_THRESHOLD;

  if (
    (typeof rawPhoto === 'string' && rawPhoto.length >= LARGE_STRING_SHA1_THRESHOLD) ||
    (typeof rawDataUrl === 'string' && rawDataUrl.length >= LARGE_STRING_SHA1_THRESHOLD) ||
    hasSnapPhoto
  ) {
    target = { ...obj };
    if (typeof rawPhoto === 'string' && rawPhoto.length >= LARGE_STRING_SHA1_THRESHOLD) {
      target.photoDataUrl = `__H:${getOrHashLargeString(rawPhoto)}`;
    }
    if (typeof rawDataUrl === 'string' && rawDataUrl.length >= LARGE_STRING_SHA1_THRESHOLD) {
      target.dataUrl = `__H:${getOrHashLargeString(rawDataUrl)}`;
    }
    if (hasSnapPhoto && snap) {
      const snapProto = Object.getPrototypeOf(snap);
      if (snapProto !== Object.prototype && snapProto !== null) {
        return null;
      }
      target.customerSnapshot = {
        ...snap,
        photoDataUrl: `__H:${getOrHashLargeString(snap.photoDataUrl as string)}`,
      };
    }
  }

  let json: string | undefined;
  try {
    json = JSON.stringify(target);
  } catch {
    return null;
  }
  if (typeof json !== 'string') {
    return null;
  }
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < json.length; i += 1) {
    const c = json.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  return `${json.length}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
}

function stableHashWithPlainCheck(value: unknown): { hash: string; isPlainJson: boolean } {
  const parts: string[] = [];
  const isPlainJson = writeCanonicalParts(parts, value, new WeakSet<object>());
  const hash = crypto.createHash('sha1').update(parts.join(''), 'utf8').digest('hex');
  return { hash, isPlainJson };
}

function stableHash(value: unknown): string {
  return stableHashWithPlainCheck(value).hash;
}

function makeDocKey(collection: string, id: string): string {
  return `${collection}/${sanitizeKey(id)}`;
}

function assertDocWithinLimit(collection: string, docId: string, payload: Record<string, unknown>): void {
  const size = Buffer.byteLength(JSON.stringify(payload) ?? '', 'utf8');
  if (size > MAX_FIRESTORE_DOC_BYTES) {
    throw new FirestorePersistenceError(
      `Document ${collection}/${docId} (${size} bytes) exceeds 900KB Firestore limit (STORAGE_NOT_ENABLED).`,
      503,
      'STORAGE_NOT_ENABLED'
    );
  }
}

const FINANCIAL_OR_CRITICAL_DIRECT_COLLECTIONS = new Set<string>([
  'payments',
  'refunds',
  'expenses',
  'income',
  'applications',
  'cscOrders',
  'pvcOrders',
  'annapurnaCases',
  'dailyCashClosings',
  'rewardScratchCards',
  'rewardReferralEarnings',
  'rewardLedger',
  'rewardSettings',
  'rewardAuditLogs',
  'glVouchers',
  'glJournalLines',
  'bankAccounts',
  'employeeAdvances',
  'payrollRuns',
  'inventoryItems',
  'erp_customers',
  'appointments',
  'appointmentSettings',
  'branches',
]);

async function ensureOperationCoordinatorStartedForDirectWrite(
  firestore: Firestore,
  activeCtx: OperationExecutionContext | undefined,
  collection: string,
  rawBody?: unknown
): Promise<void> {
  if (!activeCtx || activeCtx.coordinatorPersisted || activeCtx.idempotentReplay) {
    return;
  }
  if (
    activeCtx.plannedDomains.length > 1 ||
    FINANCIAL_OR_CRITICAL_DIRECT_COLLECTIONS.has(collection)
  ) {
    await persistOperationCoordinatorStart(firestore, activeCtx, rawBody);
  }
}

export async function commitDirectOpsAtomic(opts: {
  ops: Array<{
    collection: string;
    docId: string;
    data: Record<string, unknown>;
  }>;
  actorUserId?: string;
  label?: string;
  rawBody?: unknown;
}): Promise<void> {
  if (!opts.ops || opts.ops.length === 0) return;
  const normalized = opts.ops.map((op) => {
    const cleanId = sanitizeKey(String(op.docId || '').trim());
    if (!cleanId) {
      throw new FirestorePersistenceError(
        `Missing document ID for ${op.collection}.`,
        400,
        'INVALID_DOC_ID'
      );
    }
    return {
      collection: op.collection,
      docId: cleanId,
      data: stripUndefinedDeep({ ...op.data }) as Record<string, unknown>,
    };
  });

  if (!isFirebaseAdminActive()) {
    if (isAuthoritativeFirestoreRequired()) {
      const target = `${normalized[0].collection}/${normalized[0].docId}`;
      throw buildAuthoritativeAuthPersistenceError(target);
    }
    return;
  }

  const label =
    opts.label ||
    normalized.map((n) => `${n.collection}/${n.docId}`).slice(0, 4).join(',');
  const firestore = await requireAdminFirestore(label);
  const activeCtx = operationContextStorage.getStore();
  await ensureOperationCoordinatorStartedForDirectWrite(
    firestore,
    activeCtx,
    normalized[0].collection,
    opts.rawBody
  );

  const now = new Date().toISOString();
  const committedRevs = new Array<number>(normalized.length).fill(1);
  const committedCreatedAts = new Array<string>(normalized.length).fill(now);
  try {
    await assertRequiredAdminFirestoreWrite(label, async () => {
      await firestore.runTransaction(async (tx) => {
        const coordRef = activeCtx?.fenceGuard
          ? firestore
              .collection(CROSS_DOMAIN_OPS_COLLECTION)
              .doc(sanitizeKey(activeCtx.fenceGuard.operationId))
          : null;
        const refs = normalized.map((n) => firestore.collection(n.collection).doc(n.docId));
        const [coordSnap, ...snaps] = await Promise.all([
          coordRef ? tx.get(coordRef) : Promise.resolve(null),
          ...refs.map((r) => tx.get(r)),
        ]);
        if (coordSnap?.exists && activeCtx?.fenceGuard) {
          const coordData = coordSnap.data() as {
            fenceToken?: number;
            leaseOwner?: string | null;
          } | undefined;
          if (
            typeof coordData?.fenceToken === 'number' &&
            (coordData.fenceToken !== activeCtx.fenceGuard.fenceToken ||
              (coordData.leaseOwner && coordData.leaseOwner !== activeCtx.fenceGuard.leaseOwner))
          ) {
            throw new FirestorePersistenceError(
              `Stale operation fence detected for ${activeCtx.fenceGuard.operationId}.`,
              409,
              'STALE_LEASE_FENCE'
            );
          }
        }
        for (let i = 0; i < normalized.length; i += 1) {
          const snap = snaps[i];
          const existing = snap.exists ? (snap.data() as Record<string, unknown> | undefined) : undefined;
          const nextRev = Number(existing?._rev || 0) + 1;
          committedRevs[i] = nextRev;
          const resolvedCreatedAt =
            (existing?.createdAt as string | undefined) ||
            (normalized[i].data.createdAt as string | undefined) ||
            now;
          committedCreatedAts[i] = resolvedCreatedAt;
          const payload = stripUndefinedDeep({
            ...normalized[i].data,
            _rev: nextRev,
            createdAt: resolvedCreatedAt,
            updatedAt: now,
          }) as Record<string, unknown>;
          assertDocWithinLimit(normalized[i].collection, normalized[i].docId, payload);
          tx.set(refs[i], payload, { merge: true });
        }
      });
    });
  } catch (err) {
    if (activeCtx && isFirestoreTimeoutError(err)) {
      activeCtx.uncertainDirectWrite = true;
      activeCtx.durableCommit = true;
      activeCtx.requiresReconciliation = true;
      activeCtx.state = 'COMMIT_STATUS_UNCERTAIN';
      activeCtx.errorCode = 'FIRESTORE_TIMEOUT';
      for (const n of normalized) {
        activeCtx.directWrites.push({
          collection: n.collection,
          docId: n.docId,
          uncertain: true,
        });
      }
    }
    throw err;
  }

  for (let i = 0; i < normalized.length; i += 1) {
    const rawTarget = opts.ops[i]?.data;
    if (rawTarget && typeof rawTarget === 'object') {
      Object.assign(rawTarget, {
        _rev: committedRevs[i],
        createdAt: committedCreatedAts[i],
        updatedAt: now,
      });
    }
  }

  if (activeCtx) {
    if (activeCtx.fenceGuard) {
      activeCtx.lastFenceVerifiedAtMs = Date.now();
    }
    activeCtx.durableCommit = true;
    for (let i = 0; i < normalized.length; i += 1) {
      activeCtx.directWrites.push({
        collection: normalized[i].collection,
        docId: normalized[i].docId,
        revision: committedRevs[i],
      });
    }
  }
}

export async function runCoordinatorProtectedDirectWrite<T>(opts: {
  collection: string;
  docId: string;
  label?: string;
  rawBody?: unknown;
  writeFn: () => Promise<T>;
}): Promise<T> {
  const cleanId = sanitizeKey(String(opts.docId || '').trim()) || String(opts.docId || 'doc');
  const activeCtx = operationContextStorage.getStore();
  if (isFirebaseAdminActive()) {
    const firestore = await requireAdminFirestore(opts.label || `${opts.collection}/${cleanId}`);
    await ensureOperationCoordinatorStartedForDirectWrite(
      firestore,
      activeCtx,
      opts.collection,
      opts.rawBody
    );
    if (activeCtx?.fenceGuard) {
      const coordRef = firestore
        .collection(CROSS_DOMAIN_OPS_COLLECTION)
        .doc(sanitizeKey(activeCtx.fenceGuard.operationId));
      const coordSnap = await coordRef.get();
      if (coordSnap.exists) {
        const coordData = coordSnap.data() as {
          fenceToken?: number;
          leaseOwner?: string | null;
        } | undefined;
        if (
          typeof coordData?.fenceToken === 'number' &&
          (coordData.fenceToken !== activeCtx.fenceGuard.fenceToken ||
            (coordData.leaseOwner && coordData.leaseOwner !== activeCtx.fenceGuard.leaseOwner))
        ) {
          throw new FirestorePersistenceError(
            `Stale operation fence detected for ${activeCtx.fenceGuard.operationId}.`,
            409,
            'STALE_LEASE_FENCE'
          );
        }
      }
      activeCtx.lastFenceVerifiedAtMs = Date.now();
    }
  }

  try {
    let result: T | undefined;
    await assertRequiredAdminFirestoreWrite(
      opts.label || `${opts.collection}/${cleanId}`,
      async () => {
        result = await opts.writeFn();
      }
    );
    if (activeCtx && isFirebaseAdminActive()) {
      activeCtx.durableCommit = true;
      activeCtx.directWrites.push({
        collection: opts.collection,
        docId: cleanId,
      });
    }
    return result as T;
  } catch (err) {
    if (activeCtx && isFirestoreTimeoutError(err)) {
      activeCtx.uncertainDirectWrite = true;
      activeCtx.durableCommit = true;
      activeCtx.requiresReconciliation = true;
      activeCtx.state = 'COMMIT_STATUS_UNCERTAIN';
      activeCtx.errorCode = 'FIRESTORE_TIMEOUT';
      activeCtx.directWrites.push({
        collection: opts.collection,
        docId: cleanId,
        uncertain: true,
      });
    }
    throw err;
  }
}

export async function upsertEntityWithRevision<T extends Record<string, unknown>>(
  collection: string,
  rawId: string,
  payload: T,
  opts?: {
    expectedRev?: number;
    actorUserId?: string;
    strictRevision?: boolean;
    rawBody?: unknown;
  }
): Promise<T & { _rev: number; updatedAt: string }> {
  const cleanId = sanitizeKey(String(rawId || '').trim());
  if (!cleanId) {
    throw new FirestorePersistenceError(`Missing document ID for ${collection}.`, 400, 'INVALID_DOC_ID');
  }
  const now = new Date().toISOString();
  const cleanPayload = stripUndefinedDeep({
    ...payload,
    updatedAt: typeof payload.updatedAt === 'string' && payload.updatedAt ? payload.updatedAt : now,
  }) as Record<string, unknown>;

  if (!isFirebaseAdminActive()) {
    if (isAuthoritativeFirestoreRequired()) {
      throw buildAuthoritativeAuthPersistenceError(`${collection}/${cleanId}`);
    }
    const existingRev = Number((cleanPayload._rev as number | undefined) || 0);
    if (opts?.expectedRev !== undefined && existingRev > 0 && existingRev !== opts.expectedRev) {
      throw new FirestorePersistenceError(
        `Concurrency conflict on ${collection}/${cleanId}: expected revision ${opts.expectedRev}, current revision is ${existingRev}.`,
        409,
        'REVISION_CONFLICT'
      );
    }
    const nextRev =
      typeof opts?.expectedRev === 'number'
        ? opts.expectedRev + 1
        : Math.max(1, existingRev + 1);
    return {
      ...(cleanPayload as T),
      _rev: nextRev,
      updatedAt: String(cleanPayload.updatedAt),
    };
  }

  const firestore = await requireAdminFirestore(`${collection}/${cleanId}`);
  const activeCtx = operationContextStorage.getStore();
  await ensureOperationCoordinatorStartedForDirectWrite(
    firestore,
    activeCtx,
    collection,
    opts?.rawBody
  );
  let committedRev = 1;

  try {
    await assertRequiredAdminFirestoreWrite(`${collection}/${cleanId}`, async () => {
      await firestore.runTransaction(async (tx) => {
        if (activeCtx?.fenceGuard) {
          const coordRef = firestore
            .collection(CROSS_DOMAIN_OPS_COLLECTION)
            .doc(sanitizeKey(activeCtx.fenceGuard.operationId));
          const coordSnap = await tx.get(coordRef);
          if (coordSnap.exists) {
            const coordData = coordSnap.data() as {
              fenceToken?: number;
              leaseOwner?: string | null;
            } | undefined;
            if (
              typeof coordData?.fenceToken === 'number' &&
              (coordData.fenceToken !== activeCtx.fenceGuard.fenceToken ||
                (coordData.leaseOwner && coordData.leaseOwner !== activeCtx.fenceGuard.leaseOwner))
            ) {
              throw new FirestorePersistenceError(
                `Stale operation fence detected for ${activeCtx.fenceGuard.operationId} (expected fence ${activeCtx.fenceGuard.fenceToken}, got ${coordData.fenceToken}).`,
                409,
                'STALE_LEASE_FENCE'
              );
            }
          }
        }
        const ref = firestore.collection(collection).doc(cleanId);
        const snap = await tx.get(ref);
        const existingData = snap.exists ? (snap.data() as Record<string, unknown> | undefined) : undefined;
        const currentRev = Number(existingData?._rev || 0);

        if (opts?.expectedRev !== undefined && snap.exists && currentRev !== opts.expectedRev) {
          throw new FirestorePersistenceError(
            `Concurrency conflict on ${collection}/${cleanId}: expected revision ${opts.expectedRev}, current revision is ${currentRev}.`,
            409,
            'REVISION_CONFLICT'
          );
        }
        if (opts?.strictRevision && !snap.exists && opts.expectedRev && opts.expectedRev > 0) {
          throw new FirestorePersistenceError(
            `Concurrency conflict on ${collection}/${cleanId}: record no longer exists.`,
            409,
            'REVISION_CONFLICT'
          );
        }

        committedRev = currentRev + 1;
        const toWrite = stripUndefinedDeep({
          ...cleanPayload,
          _rev: committedRev,
          createdAt:
            (existingData?.createdAt as string | undefined) ||
            (cleanPayload.createdAt as string | undefined) ||
            now,
          updatedAt: now,
        }) as Record<string, unknown>;

        assertDocWithinLimit(collection, cleanId, toWrite);
        tx.set(ref, toWrite, { merge: true });
      });
    });
  } catch (err) {
    if (activeCtx && isFirestoreTimeoutError(err)) {
      activeCtx.uncertainDirectWrite = true;
      activeCtx.durableCommit = true;
      activeCtx.requiresReconciliation = true;
      activeCtx.state = 'COMMIT_STATUS_UNCERTAIN';
      activeCtx.errorCode = 'FIRESTORE_TIMEOUT';
      activeCtx.directWrites.push({
        collection,
        docId: cleanId,
        uncertain: true,
      });
    }
    throw err;
  }

  if (activeCtx) {
    activeCtx.durableCommit = true;
    activeCtx.directWrites.push({
      collection,
      docId: cleanId,
      revision: committedRev,
    });
  }

  return {
    ...(cleanPayload as T),
    _rev: committedRev,
    updatedAt: now,
  };
}

interface IdempotencyEntry<TResult = unknown> {
  status: 'IN_PROGRESS' | 'COMMITTED';
  result?: TResult;
  updatedAtMs: number;
}

const IN_PROGRESS_STALE_MS = 120_000;
const claimInMemCache = new Map<string, IdempotencyEntry>();

export async function claimIdempotencyKey<TResult = Record<string, unknown>>(
  scope: string,
  idempotencyKey: string,
  actorUserId: string,
  produce: () => Promise<TResult>,
  opts?: { requestHash?: string }
): Promise<{ duplicate: boolean; result: TResult }> {
  const cleanKey = sanitizeKey(`${scope}__${String(idempotencyKey || '').trim()}`);
  if (!idempotencyKey || !String(idempotencyKey).trim()) {
    const result = await produce();
    return { duplicate: false, result };
  }
  const activeCtx = operationContextStorage.getStore();
  const reqHash = opts?.requestHash || activeCtx?.requestHash || '';

  if (!isFirebaseAdminActive()) {
    if (isAuthoritativeFirestoreRequired()) {
      throw buildAuthoritativeAuthPersistenceError(`idempotencyKeys/${cleanKey}`);
    }
    const existing = claimInMemCache.get(cleanKey) as
      | (IdempotencyEntry<TResult> & { actorUserId?: string; requestHash?: string })
      | undefined;
    if (existing) {
      if (existing.actorUserId && existing.actorUserId !== actorUserId) {
        throw new FirestorePersistenceError(
          `Idempotency key (${scope}) cannot be reused by a different actor.`,
          409,
          'IDEMPOTENCY_KEY_ACTOR_MISMATCH'
        );
      }
      if (reqHash && existing.requestHash && existing.requestHash !== reqHash) {
        throw new FirestorePersistenceError(
          `Idempotency key (${scope}) was already claimed with a different request payload.`,
          409,
          'IDEMPOTENCY_KEY_PAYLOAD_MISMATCH'
        );
      }
      if (
        (existing.status === 'COMMITTED' ||
          existing.status === ('FULL_SUCCESS' as unknown) ||
          existing.status === ('DOMAIN_COMMITTED' as unknown) ||
          existing.status === ('RECOVERED' as unknown)) &&
        existing.result !== undefined
      ) {
        return { duplicate: true, result: structuredClone(existing.result) };
      }
      if (
        existing.status === ('PARTIAL_COMMIT' as unknown) ||
        existing.status === ('COMMIT_STATUS_UNCERTAIN' as unknown) ||
        existing.status === ('NEEDS_RECONCILIATION' as unknown) ||
        existing.status === ('RECOVERY_IN_PROGRESS' as unknown)
      ) {
        throw new FirestorePersistenceError(
          `Operation for idempotency key (${scope}) is in state ${existing.status} and requires reconciliation before retrying.`,
          409,
          existing.status === ('COMMIT_STATUS_UNCERTAIN' as unknown)
            ? 'IDEMPOTENCY_OPERATION_UNCERTAIN'
            : 'IDEMPOTENCY_RECONCILIATION_REQUIRED'
        );
      }
      if (existing.status === 'IN_PROGRESS') {
        if (Date.now() - existing.updatedAtMs < IN_PROGRESS_STALE_MS) {
          throw new FirestorePersistenceError(
            `Duplicate concurrent request detected for idempotency key (${scope}).`,
            409,
            'DUPLICATE_IDEMPOTENT_REQUEST'
          );
        }
        claimInMemCache.set(cleanKey, {
          status: 'NEEDS_RECONCILIATION' as unknown as 'IN_PROGRESS',
          updatedAtMs: Date.now(),
          ...( { actorUserId, ...(reqHash ? { requestHash: reqHash } : {}) } as object ),
        });
        throw new FirestorePersistenceError(
          `Previous in-flight operation for idempotency key (${scope}) expired without proven rollback and requires reconciliation.`,
          409,
          'IDEMPOTENCY_RECONCILIATION_REQUIRED'
        );
      }
    }
    claimInMemCache.set(cleanKey, {
      status: 'IN_PROGRESS',
      updatedAtMs: Date.now(),
      ...( { actorUserId, ...(reqHash ? { requestHash: reqHash } : {}) } as object ),
    });
    try {
      const result = await produce();
      claimInMemCache.set(cleanKey, {
        status: 'COMMITTED',
        result: structuredClone(result),
        updatedAtMs: Date.now(),
        ...( { actorUserId, ...(reqHash ? { requestHash: reqHash } : {}) } as object ),
      });
      return { duplicate: false, result };
    } catch (err) {
      const hasDurable = hasContextDurableOrUncertainWrites(activeCtx) || isFirestoreTimeoutError(err);
      const failStatus =
        activeCtx?.state === 'COMMIT_STATUS_UNCERTAIN' || isFirestoreTimeoutError(err)
          ? 'COMMIT_STATUS_UNCERTAIN'
          : hasDurable
            ? 'PARTIAL_COMMIT'
            : 'FAILED_BEFORE_COMMIT';
      claimInMemCache.set(cleanKey, {
        status: failStatus as unknown as 'IN_PROGRESS',
        updatedAtMs: Date.now(),
        ...( { actorUserId, ...(reqHash ? { requestHash: reqHash } : {}) } as object ),
      });
      throw err;
    }
  }

  const firestore = await requireAdminFirestore(`idempotencyKeys/${cleanKey}`);
  const ref = firestore.collection('idempotencyKeys').doc(cleanKey);

  let existingResult: TResult | null = null;
  let blockedReconciliationError: { code: string; message: string } | null = null;
  await assertRequiredAdminFirestoreWrite(`idempotencyKeys/check/${cleanKey}`, async () => {
    await firestore.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists) {
        const data = snap.data() as {
          status?: string;
          resultSnapshot?: TResult;
          updatedAt?: string;
          leaseExpiresAt?: string;
          actorUserId?: string;
          requestHash?: string;
        } | undefined;
        if (data?.actorUserId && data.actorUserId !== actorUserId) {
          throw new FirestorePersistenceError(
            `Idempotency key (${scope}) cannot be reused by a different actor.`,
            409,
            'IDEMPOTENCY_KEY_ACTOR_MISMATCH'
          );
        }
        if (reqHash && data?.requestHash && data.requestHash !== reqHash) {
          throw new FirestorePersistenceError(
            `Idempotency key (${scope}) was already claimed with a different request payload.`,
            409,
            'IDEMPOTENCY_KEY_PAYLOAD_MISMATCH'
          );
        }
        if (
          (data?.status === 'COMMITTED' ||
            data?.status === 'FULL_SUCCESS' ||
            data?.status === 'DOMAIN_COMMITTED' ||
            data?.status === 'RECOVERED') &&
          data.resultSnapshot !== undefined
        ) {
          existingResult = data.resultSnapshot;
          return;
        }
        if (
          data?.status === 'PARTIAL_COMMIT' ||
          data?.status === 'COMMIT_STATUS_UNCERTAIN' ||
          data?.status === 'NEEDS_RECONCILIATION' ||
          data?.status === 'RECOVERY_IN_PROGRESS'
        ) {
          throw new FirestorePersistenceError(
            `Operation for idempotency key (${scope}) is in state ${data.status} and requires reconciliation before retrying.`,
            409,
            data.status === 'COMMIT_STATUS_UNCERTAIN'
              ? 'IDEMPOTENCY_OPERATION_UNCERTAIN'
              : 'IDEMPOTENCY_RECONCILIATION_REQUIRED'
          );
        }
        if (data?.status === 'IN_PROGRESS') {
          const leaseExpMs = data.leaseExpiresAt
            ? Date.parse(data.leaseExpiresAt)
            : data.updatedAt
              ? Date.parse(data.updatedAt) + IN_PROGRESS_STALE_MS
              : NaN;
          const isStale = Number.isFinite(leaseExpMs) && Date.now() >= leaseExpMs;
          if (!isStale) {
            throw new FirestorePersistenceError(
              `Duplicate concurrent request detected for idempotency key (${scope}).`,
              409,
              'DUPLICATE_IDEMPOTENT_REQUEST'
            );
          }
          tx.set(
            ref,
            {
              status: 'NEEDS_RECONCILIATION',
              requiresReconciliation: true,
              errorCode: 'EXPIRED_IN_PROGRESS_REQUIRES_RECONCILIATION',
              updatedAt: new Date().toISOString(),
            },
            { merge: true }
          );
          blockedReconciliationError = {
            code: 'IDEMPOTENCY_RECONCILIATION_REQUIRED',
            message: `Previous in-flight operation for idempotency key (${scope}) expired without proven rollback and requires reconciliation.`,
          };
          return;
        }
      }
      tx.set(
        ref,
        stripUndefinedDeep({
          key: cleanKey,
          scope,
          actorUserId,
          ...(reqHash ? { requestHash: reqHash } : {}),
          status: 'IN_PROGRESS',
          leaseExpiresAt: new Date(Date.now() + OPERATION_LEASE_TTL_MS).toISOString(),
          expiresAt: new Date(Date.now() + OPERATION_LEASE_TTL_MS).toISOString(),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }) as Record<string, unknown>
      );
    });
  });

  if (blockedReconciliationError) {
    const info = blockedReconciliationError as { code: string; message: string };
    throw new FirestorePersistenceError(info.message, 409, info.code);
  }

  if (existingResult !== null) {
    return { duplicate: true, result: existingResult };
  }

  try {
    const result = await produce();
    await assertRequiredAdminFirestoreWrite(`idempotencyKeys/commit/${cleanKey}`, async () => {
      await ref.set(
        stripUndefinedDeep({
          key: cleanKey,
          scope,
          actorUserId,
          ...(reqHash ? { requestHash: reqHash } : {}),
          status: 'COMMITTED',
          durableCommit: true,
          requiresReconciliation: false,
          resultSnapshot: result,
          expiresAt: new Date(Date.now() + COMPLETED_IDEMPOTENCY_TTL_MS).toISOString(),
          updatedAt: new Date().toISOString(),
        }),
        { merge: true }
      );
    });
    return { duplicate: false, result };
  } catch (err) {
    const hasDurable = hasContextDurableOrUncertainWrites(activeCtx) || isFirestoreTimeoutError(err);
    const failStatus: OperationCommitState =
      activeCtx?.state === 'COMMIT_STATUS_UNCERTAIN' || isFirestoreTimeoutError(err)
        ? 'COMMIT_STATUS_UNCERTAIN'
        : hasDurable
          ? 'PARTIAL_COMMIT'
          : 'FAILED_BEFORE_COMMIT';
    const ttlMs =
      failStatus === 'FAILED_BEFORE_COMMIT'
        ? FAILED_BEFORE_COMMIT_IDEMPOTENCY_TTL_MS
        : COMPLETED_IDEMPOTENCY_TTL_MS;
    await ref
      .set(
        stripUndefinedDeep({
          key: cleanKey,
          scope,
          actorUserId,
          ...(reqHash ? { requestHash: reqHash } : {}),
          status: failStatus,
          durableCommit: hasDurable,
          rolledBack: !hasDurable,
          rollbackComplete: !hasDurable,
          requiresReconciliation: hasDurable,
          expiresAt: new Date(Date.now() + ttlMs).toISOString(),
          updatedAt: new Date().toISOString(),
        }),
        { merge: true }
      )
      .catch(() => {});
    throw err;
  }
}

export async function deleteDocInFirestore(collection: string, rawId: string): Promise<void> {
  if (!isFirebaseAdminActive()) {
    if (isAuthoritativeFirestoreRequired()) {
      throw buildAuthoritativeAuthPersistenceError(`${collection}/${rawId} delete`);
    }
    return;
  }
  const cleanId = sanitizeKey(rawId);
  const firestore = await requireAdminFirestore(`${collection}/${cleanId} delete`);
  await assertRequiredAdminFirestoreWrite(`${collection}/${cleanId} delete`, () =>
    firestore.collection(collection).doc(cleanId).delete()
  );
}

async function writeOpsSliceBatch(
  firestore: Firestore,
  slice: PendingDocOp[]
): Promise<void> {
  const batch: WriteBatch = firestore.batch();
  for (const op of slice) {
    const cleanId = sanitizeKey(op.id);
    const ref = firestore.collection(op.collection).doc(cleanId);
    if (op.delete) {
      batch.delete(ref);
    } else if (op.data) {
      const cleanData = stripUndefinedDeep(op.data);
      if (op.overwriteExact) {
        batch.set(ref, cleanData);
      } else {
        batch.set(ref, cleanData, { merge: true });
      }
    }
  }
  await batch.commit();
}

export function isFirestoreTimeoutError(err: unknown): boolean {
  if (err instanceof FirestorePersistenceError && err.code === 'FIRESTORE_TIMEOUT') {
    return true;
  }
  const message = err instanceof Error ? err.message : String(err ?? '');
  return /\btimed out\b|\bDEADLINE_EXCEEDED\b/i.test(message);
}

interface BatchReadTarget {
  collection: string;
  id: string;
}

interface BatchReadSnapshot {
  collection: string;
  id: string;
  exists: boolean;
  data?: Record<string, unknown>;
}

async function runWithReadTimeout<T>(context: string, readFn: () => Promise<T>): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      readFn(),
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(
            new FirestorePersistenceError(
              `Cloud Firestore read ${context} timed out after ${FIRESTORE_REQUIRED_READ_TIMEOUT_MS}ms.`,
              504,
              'FIRESTORE_TIMEOUT'
            )
          );
        }, FIRESTORE_REQUIRED_READ_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

async function batchGetDocsWithTimeout(
  firestore: Firestore,
  targets: BatchReadTarget[],
  context: string
): Promise<BatchReadSnapshot[]> {
  if (targets.length === 0) return [];
  const results: BatchReadSnapshot[] = [];
  const maybeGetAll = (
    firestore as unknown as {
      getAll?: (
        ...refs: Array<ReturnType<ReturnType<Firestore['collection']>['doc']>>
      ) => Promise<
        Array<{
          exists?: boolean;
          id?: string;
          ref?: { path?: string; id?: string };
          data: () => Record<string, unknown> | undefined;
        }>
      >;
    }
  ).getAll;

  for (let i = 0; i < targets.length; i += PREIMAGE_GET_BATCH_SIZE) {
    const slice = targets.slice(i, i + PREIMAGE_GET_BATCH_SIZE);
    const refs = slice.map((t) => firestore.collection(t.collection).doc(t.id));
    const sliceLabel = `${context}[${i}:${i + slice.length}]`;

    if (typeof maybeGetAll === 'function') {
      const snaps = await runWithReadTimeout(sliceLabel, () => maybeGetAll.call(firestore, ...refs));
      const snapByPath = new Map<string, (typeof snaps)[number]>();
      for (const s of snaps) {
        if (s && typeof s.ref?.path === 'string' && s.ref.path.length > 0) {
          snapByPath.set(s.ref.path, s);
        }
      }
      for (let idx = 0; idx < slice.length; idx += 1) {
        const target = slice[idx];
        const expectedPath = `${target.collection}/${target.id}`;
        const byPath = snapByPath.get(expectedPath);
        const positional = snaps[idx];
        const snap =
          byPath ??
          (positional && (!positional.ref?.path || positional.ref.path === expectedPath)
            ? positional
            : undefined);
        const exists = Boolean(snap?.exists);
        results.push({
          collection: target.collection,
          id: target.id,
          exists,
          ...(exists ? { data: (snap?.data() || {}) as Record<string, unknown> } : {}),
        });
      }
    } else {
      const snaps = await runWithReadTimeout(sliceLabel, () =>
        Promise.all(
          slice.map(async (t, idx) => {
            const snap = await refs[idx].get();
            const exists = Boolean(snap.exists);
            return {
              collection: t.collection,
              id: t.id,
              exists,
              ...(exists ? { data: (snap.data() || {}) as Record<string, unknown> } : {}),
            } satisfies BatchReadSnapshot;
          })
        )
      );
      results.push(...snaps);
    }
  }
  return results;
}

async function capturePreImagesForOps(
  firestore: Firestore,
  ops: PendingDocOp[]
): Promise<MultiBatchPreImage[]> {
  const seenKeys = new Map<string, { collection: string; id: string }>();
  for (const op of ops) {
    const cleanId = sanitizeKey(op.id);
    if (!cleanId) continue;
    const key = makeDocKey(op.collection, cleanId);
    if (!seenKeys.has(key)) {
      seenKeys.set(key, { collection: op.collection, id: cleanId });
    }
  }
  const targets = Array.from(seenKeys.values());
  const snaps = await batchGetDocsWithTimeout(firestore, targets, 'capturePreImages');
  return snaps.map((s) => ({
    collection: s.collection,
    id: s.id,
    existed: s.exists,
    ...(s.exists ? { data: s.data || {} } : {}),
  }));
}

function isPlainObjectRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function deepMergeObjects(
  base: Record<string, unknown>,
  patch: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (isPlainObjectRecord(v) && isPlainObjectRecord(out[k])) {
      out[k] = deepMergeObjects(out[k] as Record<string, unknown>, v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function sealJournalPayload(plainJson: string): string {
  return JSON.stringify({
    v: 2,
    sealed: encryptSensitiveField(plainJson),
  });
}

function unsealJournalPayload(storedRaw: string): string {
  try {
    const envelope = JSON.parse(storedRaw) as { v?: unknown; sealed?: unknown };
    if (envelope && envelope.v === 2 && typeof envelope.sealed === 'string') {
      return decryptSensitiveField(envelope.sealed);
    }
  } catch {
    // Fall through to legacy plaintext handling or return storedRaw for JSON parse check
  }
  return storedRaw;
}

function isJournalLeaseActiveForOtherWorker(
  j: Pick<MultiBatchJournalRecord, 'leaseOwner' | 'leaseExpiresAt'>,
  currentWorker = PROCESS_WORKER_ID
): boolean {
  if (!j.leaseOwner || j.leaseOwner === currentWorker) return false;
  if (!j.leaseExpiresAt) return false;
  const expiresMs = Date.parse(j.leaseExpiresAt);
  return Number.isFinite(expiresMs) && expiresMs > Date.now();
}

export async function acquireJournalLease(
  firestore: Firestore,
  journalId: string,
  workerOwner = PROCESS_WORKER_ID,
  leaseTtlMs = JOURNAL_LEASE_TTL_MS
): Promise<boolean> {
  const cleanId = sanitizeKey(journalId);
  if (!cleanId) return false;
  if (typeof (firestore as unknown as { runTransaction?: unknown }).runTransaction !== 'function') {
    throw new FirestorePersistenceError(
      'Transactional Firestore adapter (runTransaction) is required for journal lease acquisition.',
      503,
      'FIRESTORE_TRANSACTION_REQUIRED'
    );
  }
  const ref = firestore.collection(MULTI_BATCH_JOURNAL_COLLECTION).doc(cleanId);
  const nowIso = new Date().toISOString();
  const leaseExpiresAt = new Date(Date.now() + Math.max(5_000, leaseTtlMs)).toISOString();

  const validateAndPatch = (existing: Partial<MultiBatchJournalRecord> | undefined): boolean => {
    if (!existing) return false;
    if (existing.status !== 'IN_PROGRESS' && existing.status !== 'FAILED_PARTIAL') {
      return false;
    }
    if (isJournalLeaseActiveForOtherWorker(existing, workerOwner)) {
      return false;
    }
    return true;
  };

  let acquired = false;
  await firestore.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) {
      acquired = false;
      return;
    }
    const existing = snap.data() as Partial<MultiBatchJournalRecord> | undefined;
    if (!validateAndPatch(existing)) {
      acquired = false;
      return;
    }
    tx.set(
      ref,
      {
        leaseOwner: workerOwner,
        leaseExpiresAt,
        updatedAt: nowIso,
      },
      { merge: true }
    );
    acquired = true;
  });
  return acquired;
}

export async function verifyAndRenewJournalLease(
  firestore: Firestore,
  journalId: string,
  workerOwner = PROCESS_WORKER_ID,
  leaseTtlMs = JOURNAL_LEASE_TTL_MS
): Promise<boolean> {
  const cleanId = sanitizeKey(journalId);
  if (!cleanId) return false;
  if (typeof (firestore as unknown as { runTransaction?: unknown }).runTransaction !== 'function') {
    throw new FirestorePersistenceError(
      'Transactional Firestore adapter (runTransaction) is required for journal lease renewal.',
      503,
      'FIRESTORE_TRANSACTION_REQUIRED'
    );
  }
  const ref = firestore.collection(MULTI_BATCH_JOURNAL_COLLECTION).doc(cleanId);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const nextLeaseExpiresAt = new Date(nowMs + Math.max(5_000, leaseTtlMs)).toISOString();

  const stillOwned = (existing: Partial<MultiBatchJournalRecord> | undefined): boolean => {
    if (!existing) return false;
    if (existing.status !== 'IN_PROGRESS' && existing.status !== 'FAILED_PARTIAL') return false;
    if (existing.leaseOwner !== workerOwner) return false;
    if (!existing.leaseExpiresAt) return false;
    const expMs = Date.parse(existing.leaseExpiresAt);
    if (!Number.isFinite(expMs) || expMs <= nowMs) return false;
    return true;
  };

  let valid = false;
  await firestore.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) {
      valid = false;
      return;
    }
    const existing = snap.data() as Partial<MultiBatchJournalRecord> | undefined;
    if (!stillOwned(existing)) {
      valid = false;
      return;
    }
    tx.set(
      ref,
      {
        leaseOwner: workerOwner,
        leaseExpiresAt: nextLeaseExpiresAt,
        updatedAt: nowIso,
      },
      { merge: true }
    );
    valid = true;
  });
  return valid;
}

async function finalizeJournalWithLeaseCheck(
  firestore: Firestore,
  journalId: string,
  workerOwner: string,
  patch: Record<string, unknown>
): Promise<boolean> {
  const cleanId = sanitizeKey(journalId);
  if (!cleanId) return false;
  if (typeof (firestore as unknown as { runTransaction?: unknown }).runTransaction !== 'function') {
    throw new FirestorePersistenceError(
      'Transactional Firestore adapter (runTransaction) is required for journal finalization.',
      503,
      'FIRESTORE_TRANSACTION_REQUIRED'
    );
  }
  const ref = firestore.collection(MULTI_BATCH_JOURNAL_COLLECTION).doc(cleanId);
  const nowMs = Date.now();

  const canFinalize = (existing: Partial<MultiBatchJournalRecord> | undefined): boolean => {
    if (!existing) return false;
    if (existing.status !== 'IN_PROGRESS' && existing.status !== 'FAILED_PARTIAL') return false;
    if (existing.leaseOwner !== workerOwner) return false;
    if (!existing.leaseExpiresAt) return false;
    const expMs = Date.parse(existing.leaseExpiresAt);
    if (!Number.isFinite(expMs) || expMs <= nowMs) return false;
    return true;
  };

  let finalized = false;
  await firestore.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) {
      finalized = false;
      return;
    }
    const existing = snap.data() as Partial<MultiBatchJournalRecord> | undefined;
    if (!canFinalize(existing)) {
      finalized = false;
      return;
    }
    if (existing?.operationId && typeof existing.fenceToken === 'number') {
      const coordRef = firestore
        .collection(CROSS_DOMAIN_OPS_COLLECTION)
        .doc(sanitizeKey(existing.operationId));
      const coordSnap = await tx.get(coordRef);
      if (coordSnap.exists) {
        const coordData = coordSnap.data() as { fenceToken?: number; leaseOwner?: string | null } | undefined;
        if (
          typeof coordData?.fenceToken === 'number' &&
          coordData.fenceToken !== existing.fenceToken
        ) {
          finalized = false;
          return;
        }
      }
    }
    tx.set(ref, patch, { merge: true });
    finalized = true;
  });
  return finalized;
}

async function releaseJournalLeaseIfOwned(
  firestore: Firestore,
  journalId: string,
  workerOwner: string
): Promise<void> {
  await finalizeJournalWithLeaseCheck(firestore, journalId, workerOwner, {
    leaseOwner: null,
    leaseExpiresAt: null,
    updatedAt: new Date().toISOString(),
  }).catch(() => {});
}

interface ExpectedPostState {
  existed: boolean;
  everDeleted: boolean;
  shallowData?: Record<string, unknown>;
  deepData?: Record<string, unknown>;
  candidatePostHashes: Set<string>;
}

async function buildSafeRollbackOps(
  firestore: Firestore,
  preImages: MultiBatchPreImage[],
  subsetOps?: PendingDocOp[]
): Promise<{ rollbackOps: PendingDocOp[]; skippedConflictDocs: string[] }> {
  const preMap = new Map<string, MultiBatchPreImage>();
  for (const p of preImages) {
    preMap.set(makeDocKey(p.collection, p.id), p);
  }

  const expectedMap = new Map<string, ExpectedPostState>();
  for (const [k, pre] of preMap.entries()) {
    const cleanPre = pre.existed
      ? (stripUndefinedDeep(pre.data ?? {}) as Record<string, unknown>)
      : undefined;
    expectedMap.set(k, {
      existed: pre.existed,
      everDeleted: false,
      candidatePostHashes: new Set<string>(),
      ...(cleanPre
        ? {
            shallowData: cleanPre,
            deepData: cleanPre,
          }
        : {}),
    });
  }

  const orderedTargetKeys: string[] = [];
  const seenTargets = new Set<string>();
  const sourceOps = subsetOps ?? [];
  if (subsetOps) {
    for (const op of sourceOps) {
      const cleanId = sanitizeKey(op.id);
      if (!cleanId) continue;
      const key = makeDocKey(op.collection, cleanId);
      if (!seenTargets.has(key)) {
        seenTargets.add(key);
        orderedTargetKeys.push(key);
      }
      const prevExpected = expectedMap.get(key) ?? {
        existed: false,
        everDeleted: false,
        candidatePostHashes: new Set<string>(),
      };
      if (op.delete) {
        expectedMap.set(key, {
          existed: false,
          everDeleted: true,
          candidatePostHashes: prevExpected.candidatePostHashes,
        });
      } else if (op.data) {
        const cleanOpData = stripUndefinedDeep(op.data) as Record<string, unknown>;
        if (op.overwriteExact || !prevExpected.existed) {
          prevExpected.candidatePostHashes.add(stableHash(cleanOpData));
          expectedMap.set(key, {
            existed: true,
            everDeleted: prevExpected.everDeleted,
            shallowData: cleanOpData,
            deepData: cleanOpData,
            candidatePostHashes: prevExpected.candidatePostHashes,
          });
        } else {
          const nextShallow = stripUndefinedDeep({
            ...(prevExpected.shallowData ?? {}),
            ...cleanOpData,
          }) as Record<string, unknown>;
          const nextDeep = stripUndefinedDeep(
            deepMergeObjects(prevExpected.deepData ?? {}, cleanOpData)
          ) as Record<string, unknown>;
          prevExpected.candidatePostHashes.add(stableHash(nextShallow));
          prevExpected.candidatePostHashes.add(stableHash(nextDeep));
          expectedMap.set(key, {
            existed: true,
            everDeleted: prevExpected.everDeleted,
            shallowData: nextShallow,
            deepData: nextDeep,
            candidatePostHashes: prevExpected.candidatePostHashes,
          });
        }
      }
    }
  } else {
    for (const k of preMap.keys()) {
      orderedTargetKeys.push(k);
    }
  }

  const rollbackOps: PendingDocOp[] = [];
  const skippedConflictDocs: string[] = [];

  const rollbackTargets: Array<{ key: string; pre: MultiBatchPreImage }> = [];
  for (const key of orderedTargetKeys) {
    const pre = preMap.get(key);
    if (pre) rollbackTargets.push({ key, pre });
  }
  const fetchedSnaps = await batchGetDocsWithTimeout(
    firestore,
    rollbackTargets.map((t) => ({ collection: t.pre.collection, id: t.pre.id })),
    'rollbackLiveState'
  );
  const liveSnaps = rollbackTargets.map((t, idx) => {
    const snap = fetchedSnaps[idx];
    return {
      key: t.key,
      pre: t.pre,
      exists: Boolean(snap?.exists),
      data: snap?.exists
        ? (stripUndefinedDeep(snap.data || {}) as Record<string, unknown>)
        : undefined,
    };
  });

  {
    for (const live of liveSnaps) {
      const pre = live.pre;
      if (!pre) continue;
      const expected = expectedMap.get(live.key);
      const docLabel = `${pre.collection}/${pre.id}`;
      const preDataClean = pre.existed
        ? (stripUndefinedDeep(pre.data ?? {}) as Record<string, unknown>)
        : undefined;
      const preHash = preDataClean ? stableHash(preDataClean) : '';

      if (!live.exists) {
        // Live doc absent: safe if pre-image was also absent, or if THIS batch deleted it.
        const wasDeletedByBatch = expected ? !expected.existed || expected.everDeleted : false;
        if (!pre.existed) {
          // Already absent (matches pre-image).
          continue;
        }
        if (wasDeletedByBatch) {
          rollbackOps.push({
            collection: pre.collection,
            id: pre.id,
            data: pre.data ?? {},
            overwriteExact: true,
          });
          continue;
        }
        // Newer writer deleted the document after our batch created/updated it -> preserve newer delete.
        skippedConflictDocs.push(`${docLabel} (deleted concurrently)`);
        continue;
      }

      const liveHash = stableHash(live.data ?? {});
      if (pre.existed && liveHash === preHash) {
        // Already matches pre-image cleanly; no write needed.
        continue;
      }

      const expectedMatchesLive = Boolean(
        expected &&
          (expected.candidatePostHashes.has(liveHash) ||
            (expected.existed &&
              ((expected.shallowData && liveHash === stableHash(expected.shallowData)) ||
                (expected.deepData && liveHash === stableHash(expected.deepData)))))
      );

      if (expectedMatchesLive) {
        if (!pre.existed) {
          rollbackOps.push({ collection: pre.collection, id: pre.id, delete: true });
        } else {
          rollbackOps.push({
            collection: pre.collection,
            id: pre.id,
            data: pre.data ?? {},
            overwriteExact: true,
          });
        }
      } else {
        // Current doc matches neither pre-image nor this batch's post-image: a concurrent writer mutated it!
        skippedConflictDocs.push(`${docLabel} (modified concurrently)`);
      }
    }
  }

  return { rollbackOps, skippedConflictDocs };
}

async function deleteJournalChunks(firestore: Firestore, chunkIds: string[]): Promise<void> {
  if (!chunkIds || chunkIds.length === 0) return;
  const cleanIds = Array.from(
    new Set(chunkIds.map((cid) => sanitizeKey(String(cid || ''))).filter(Boolean))
  );
  for (let i = 0; i < cleanIds.length; i += MAX_BATCH_OPS) {
    const slice = cleanIds.slice(i, i + MAX_BATCH_OPS).map((cid) => ({
      collection: MULTI_BATCH_JOURNAL_CHUNK_COLLECTION,
      id: cid,
      delete: true,
    }));
    await assertRequiredAdminFirestoreWrite(
      `deleteJournalChunks[${i}:${i + slice.length}]`,
      () => writeOpsSliceBatch(firestore, slice)
    ).catch(() => {});
  }
}

export async function pruneResolvedBatchJournals(
  firestore: Firestore,
  opts?: { ttlMs?: number; maxRetained?: number; orphanGraceMs?: number }
): Promise<number> {
  const ttlMs = Math.max(0, Number(opts?.ttlMs ?? RESOLVED_JOURNAL_TTL_MS));
  const maxRetained = Math.max(1, Number(opts?.maxRetained ?? MAX_RESOLVED_JOURNALS));
  const orphanGraceMs = Math.max(0, Number(opts?.orphanGraceMs ?? JOURNAL_LEASE_TTL_MS));
  const docs = await readCollectionDocs(firestore, MULTI_BATCH_JOURNAL_COLLECTION);
  const activeJournalIds = new Set<string>();
  for (const d of docs) {
    const rec = d.data as unknown as MultiBatchJournalRecord | undefined;
    if (rec && (rec.status === 'IN_PROGRESS' || rec.status === 'FAILED_PARTIAL')) {
      activeJournalIds.add(String(rec.journalId || d.id));
    }
  }
  const resolved = docs
    .map((d) => ({
      id: d.id,
      record: d.data as unknown as MultiBatchJournalRecord,
      ts: Date.parse(
        String(d.data?.resolvedAt || d.data?.completedAt || d.data?.updatedAt || d.data?.createdAt || '')
      ),
    }))
    .filter(
      (x) =>
        x.record &&
        (x.record.status === 'COMPLETED' ||
          x.record.status === 'ROLLED_BACK' ||
          x.record.status === 'FAILED')
    )
    .sort((a, b) => (Number.isFinite(b.ts) ? b.ts : 0) - (Number.isFinite(a.ts) ? a.ts : 0));

  const nowMs = Date.now();
  const cutoff = nowMs - ttlMs;
  const toDelete: Array<{ id: string; chunkIds: string[] }> = [];
  resolved.forEach((item, idx) => {
    const expired = Number.isFinite(item.ts) && item.ts < cutoff;
    const overCap = idx >= maxRetained;
    if (expired || overCap) {
      toDelete.push({
        id: item.id,
        chunkIds: Array.isArray(item.record.chunkIds) ? item.record.chunkIds : [],
      });
    }
  });

  if (toDelete.length > 0) {
    for (const item of toDelete) {
      await deleteJournalChunks(firestore, item.chunkIds);
    }
    const deleteOps: PendingDocOp[] = toDelete.map((item) => ({
      collection: MULTI_BATCH_JOURNAL_COLLECTION,
      id: item.id,
      delete: true,
    }));
    for (let i = 0; i < deleteOps.length; i += MAX_BATCH_OPS) {
      await writeOpsSliceBatch(firestore, deleteOps.slice(i, i + MAX_BATCH_OPS)).catch(() => {});
    }
  }

  // Clean up orphaned chunks left behind by failed chunk deletes or crashes before manifest write.
  const chunkDocs = await readCollectionDocs(firestore, MULTI_BATCH_JOURNAL_CHUNK_COLLECTION).catch(
    () => []
  );
  if (chunkDocs.length > 0) {
    const orphanCutoff = nowMs - orphanGraceMs;
    const orphanIds: string[] = [];
    for (const cd of chunkDocs) {
      const jid = typeof cd.data?.journalId === 'string' ? cd.data.journalId : '';
      if (jid && activeJournalIds.has(jid)) continue;
      if (jid && activeLocalJournals.has(jid)) continue;
      const chunkTs = Date.parse(String(cd.data?.updatedAt || cd.data?.createdAt || ''));
      // When a grace period is active, never delete chunks with missing/unparseable timestamps.
      const isOldEnough =
        orphanGraceMs === 0 || (Number.isFinite(chunkTs) && chunkTs <= orphanCutoff);
      if (isOldEnough) {
        orphanIds.push(cd.id);
      }
    }
    if (orphanIds.length > 0) {
      await deleteJournalChunks(firestore, orphanIds);
    }
  }

  return toDelete.length;
}

function estimatePendingOpBytes(op: PendingDocOp): number {
  const serialized = JSON.stringify(op.data ?? {});
  return Buffer.byteLength(serialized, 'utf8') + Buffer.byteLength(op.id, 'utf8') + JOURNAL_CHUNK_OP_OVERHEAD_BYTES;
}

export function packJournalChunkBatches(
  chunkOps: PendingDocOp[],
  opts?: { maxBytes?: number; maxChunks?: number; maxOps?: number }
): PendingDocOp[][] {
  const maxBytes = Math.max(JOURNAL_CHUNK_OP_OVERHEAD_BYTES + 1, opts?.maxBytes ?? MAX_JOURNAL_CHUNK_BATCH_BYTES);
  const maxChunks = Math.max(1, opts?.maxChunks ?? MAX_JOURNAL_CHUNKS_PER_BATCH);
  const maxOps = Math.max(1, opts?.maxOps ?? MAX_BATCH_OPS);
  const capCount = Math.min(maxChunks, maxOps);
  const batches: PendingDocOp[][] = [];
  let current: PendingDocOp[] = [];
  let currentBytes = 0;

  for (const op of chunkOps) {
    const opBytes = estimatePendingOpBytes(op);
    if (current.length > 0 && (current.length >= capCount || currentBytes + opBytes > maxBytes)) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(op);
    currentBytes += opBytes;
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

async function verifyPersistedJournalChunks(
  firestore: Firestore,
  manifest: MultiBatchJournalRecord,
  expectedChunks: string[],
  expectedSha256: string,
  context: string
): Promise<void> {
  const targets: BatchReadTarget[] = manifest.chunkIds.map((cid) => ({
    collection: MULTI_BATCH_JOURNAL_CHUNK_COLLECTION,
    id: sanitizeKey(cid),
  }));
  const snaps = await batchGetDocsWithTimeout(
    firestore,
    targets,
    `${context}/journalChunkVerify(${manifest.journalId})`
  );
  if (snaps.length !== expectedChunks.length) {
    throw new FirestorePersistenceError(
      `Journal chunk verification failed for ${manifest.journalId}: expected ${expectedChunks.length} chunks, got ${snaps.length}.`,
      503,
      'FIRESTORE_WRITE_FAILED'
    );
  }
  const rebuiltParts: string[] = [];
  for (let idx = 0; idx < expectedChunks.length; idx += 1) {
    const snap = snaps[idx];
    if (!snap || !snap.exists || !snap.data) {
      throw new FirestorePersistenceError(
        `Journal chunk verification failed for ${manifest.journalId}: missing chunk ${idx}.`,
        503,
        'FIRESTORE_WRITE_FAILED'
      );
    }
    const data = snap.data;
    if (
      data.journalId !== manifest.journalId ||
      data.chunkIndex !== idx ||
      data.chunkCount !== expectedChunks.length ||
      data.payloadSha256 !== expectedSha256 ||
      typeof data.chunkData !== 'string' ||
      data.chunkData !== expectedChunks[idx]
    ) {
      throw new FirestorePersistenceError(
        `Journal chunk verification failed for ${manifest.journalId}: chunk ${idx} integrity mismatch.`,
        503,
        'FIRESTORE_WRITE_FAILED'
      );
    }
    rebuiltParts.push(data.chunkData);
  }
  const rebuiltSha = crypto
    .createHash('sha256')
    .update(rebuiltParts.join(''), 'utf8')
    .digest('hex');
  if (rebuiltSha !== expectedSha256) {
    throw new FirestorePersistenceError(
      `Journal chunk verification failed for ${manifest.journalId}: SHA-256 mismatch.`,
      503,
      'FIRESTORE_WRITE_FAILED'
    );
  }
}

export async function persistJournalChunksAndManifest(
  firestore: Firestore,
  manifest: MultiBatchJournalRecord,
  payloadJson: string
): Promise<void> {
  const sealedEnvelope = sealJournalPayload(payloadJson);
  const totalBytes = Buffer.byteLength(sealedEnvelope, 'utf8');
  const payloadSha256 = crypto.createHash('sha256').update(sealedEnvelope, 'utf8').digest('hex');
  manifest.totalBytes = totalBytes;
  manifest.payloadSha256 = payloadSha256;

  if (totalBytes <= SHARD_TARGET_BYTES) {
    manifest.sharded = false;
    manifest.chunkCount = 0;
    manifest.chunkIds = [];
    manifest.payloadJson = sealedEnvelope;
    await assertRequiredAdminFirestoreWrite(
      `${manifest.context}/journalManifest(${manifest.journalId})`,
      () =>
        writeOpsSliceBatch(firestore, [
          {
            collection: MULTI_BATCH_JOURNAL_COLLECTION,
            id: manifest.journalId,
            data: manifest as unknown as Record<string, unknown>,
            overwriteExact: true,
          },
        ])
    );
    return;
  }

  const chunks = splitStringChunks(sealedEnvelope, SHARD_TARGET_BYTES);
  const rejoinedInMemory = chunks.join('');
  const inMemorySha = crypto.createHash('sha256').update(rejoinedInMemory, 'utf8').digest('hex');
  if (rejoinedInMemory !== sealedEnvelope || inMemorySha !== payloadSha256) {
    throw new FirestorePersistenceError(
      `Journal chunk split verification failed for ${manifest.journalId}.`,
      500,
      'FIRESTORE_WRITE_FAILED'
    );
  }

  const chunkIds = chunks.map(
    (_, idx) => `${manifest.journalId}__chunk_${String(idx).padStart(4, '0')}`
  );
  manifest.sharded = true;
  manifest.chunkCount = chunks.length;
  manifest.chunkIds = chunkIds;
  manifest.payloadJson = null;

  const chunkOps: PendingDocOp[] = chunks.map((chunkData, idx) => ({
    collection: MULTI_BATCH_JOURNAL_CHUNK_COLLECTION,
    id: chunkIds[idx],
    data: {
      journalId: manifest.journalId,
      chunkIndex: idx,
      chunkCount: chunks.length,
      payloadSha256,
      chunkData,
      updatedAt: manifest.updatedAt,
    },
    overwriteExact: true,
  }));

  const chunkBatches = packJournalChunkBatches(chunkOps);
  const workerCount = Math.min(JOURNAL_CHUNK_WRITE_CONCURRENCY, chunkBatches.length);
  let nextBatchIdx = 0;
  let firstError: unknown = null;
  let sawUncertainTimeout = false;

  const runChunkWorker = async (): Promise<void> => {
    while (true) {
      if (firstError !== null) return;
      const bIdx = nextBatchIdx;
      nextBatchIdx += 1;
      if (bIdx >= chunkBatches.length) return;
      const batchSlice = chunkBatches[bIdx];
      try {
        await assertRequiredAdminFirestoreWrite(
          `${manifest.context}/journalChunk(${manifest.journalId})[${bIdx + 1}/${chunkBatches.length}]`,
          () => writeOpsSliceBatch(firestore, batchSlice)
        );
      } catch (err) {
        if (isFirestoreTimeoutError(err)) {
          sawUncertainTimeout = true;
        }
        if (firstError === null) {
          firstError = err;
        }
        return;
      }
    }
  };

  // Bounded concurrency strictly for independent immutable chunk docs BEFORE manifest commit.
  await Promise.all(Array.from({ length: workerCount }, () => runChunkWorker()));

  if (firstError !== null) {
    // Never commit the manifest when any chunk batch failed or timed out.
    // On uncertain timeout, do NOT blindly delete chunks (leave for grace-period orphan cleanup).
    if (!sawUncertainTimeout) {
      await deleteJournalChunks(firestore, chunkIds);
    }
    throw firstError;
  }

  // Verify every persisted chunk before making the journal visible via manifest commit.
  try {
    await verifyPersistedJournalChunks(firestore, manifest, chunks, payloadSha256, manifest.context);
  } catch (verifyErr) {
    if (!isFirestoreTimeoutError(verifyErr)) {
      await deleteJournalChunks(firestore, chunkIds);
    }
    throw verifyErr;
  }

  // Single atomic linearization point: manifest becomes visible ONLY after all chunks are persisted & verified.
  try {
    await assertRequiredAdminFirestoreWrite(
      `${manifest.context}/journalManifest(${manifest.journalId})`,
      () =>
        writeOpsSliceBatch(firestore, [
          {
            collection: MULTI_BATCH_JOURNAL_COLLECTION,
            id: manifest.journalId,
            data: manifest as unknown as Record<string, unknown>,
            overwriteExact: true,
          },
        ])
    );
  } catch (manifestErr) {
    // If manifest commit timed out, it MAY have succeeded in Firestore — preserve chunks for recovery.
    if (!isFirestoreTimeoutError(manifestErr)) {
      await deleteJournalChunks(firestore, chunkIds);
    }
    throw manifestErr;
  }
}

async function reconstructJournalPayload(
  firestore: Firestore,
  manifest: MultiBatchJournalRecord
): Promise<{ ops: PendingDocOp[]; preImages: MultiBatchPreImage[] } | null> {
  let rawJson: string | null = null;
  if (!manifest.sharded && typeof manifest.payloadJson === 'string' && manifest.payloadJson.length > 0) {
    rawJson = manifest.payloadJson;
  } else if (manifest.sharded && Array.isArray(manifest.chunkIds) && manifest.chunkIds.length > 0) {
    const cleanChunkIds = manifest.chunkIds.map((raw) => sanitizeKey(String(raw ?? '')));
    if (cleanChunkIds.some((cid) => !cid)) return null;
    if (
      typeof manifest.chunkCount === 'number' &&
      manifest.chunkCount > 0 &&
      manifest.chunkCount !== cleanChunkIds.length
    ) {
      return null;
    }
    const snaps = await batchGetDocsWithTimeout(
      firestore,
      cleanChunkIds.map((cid) => ({ collection: MULTI_BATCH_JOURNAL_CHUNK_COLLECTION, id: cid })),
      `reconstructJournal(${manifest.journalId})`
    );
    const parts: string[] = [];
    for (let i = 0; i < cleanChunkIds.length; i += 1) {
      const snap = snaps[i];
      if (!snap || !snap.exists || !snap.data) return null;
      const data = snap.data as {
        chunkData?: unknown;
        chunkIndex?: unknown;
        chunkCount?: unknown;
        journalId?: unknown;
        payloadSha256?: unknown;
      };
      if (typeof data.chunkData !== 'string') return null;
      if (typeof data.chunkIndex === 'number' && data.chunkIndex !== i) return null;
      if (typeof data.chunkCount === 'number' && data.chunkCount !== cleanChunkIds.length) {
        return null;
      }
      if (typeof data.journalId === 'string' && manifest.journalId && data.journalId !== manifest.journalId) {
        return null;
      }
      if (
        typeof data.payloadSha256 === 'string' &&
        data.payloadSha256.length > 0 &&
        manifest.payloadSha256 &&
        data.payloadSha256 !== manifest.payloadSha256
      ) {
        return null;
      }
      parts.push(data.chunkData);
    }
    rawJson = parts.join('');
  }
  if (!rawJson) return null;
  if (manifest.payloadSha256) {
    const actualSha = crypto.createHash('sha256').update(rawJson, 'utf8').digest('hex');
    if (actualSha !== manifest.payloadSha256) return null;
  }
  try {
    const unsealed = unsealJournalPayload(rawJson);
    const parsed = JSON.parse(unsealed) as {
      ops?: PendingDocOp[];
      preImages?: MultiBatchPreImage[];
    };
    if (!parsed || !Array.isArray(parsed.ops) || !Array.isArray(parsed.preImages)) return null;
    return { ops: parsed.ops, preImages: parsed.preImages };
  } catch {
    return null;
  }
}

export async function listInterruptedBatchJournals(
  firestore: Firestore,
  opts?: { includeLeased?: boolean; workerId?: string }
): Promise<MultiBatchJournalRecord[]> {
  const docs = await readCollectionDocs(firestore, MULTI_BATCH_JOURNAL_COLLECTION);
  const worker = opts?.workerId || PROCESS_WORKER_ID;
  return docs
    .map((d) => d.data as unknown as MultiBatchJournalRecord)
    .filter(
      (j) =>
        j &&
        typeof j.journalId === 'string' &&
        (j.status === 'IN_PROGRESS' || j.status === 'FAILED_PARTIAL') &&
        !activeLocalJournals.has(j.journalId) &&
        (opts?.includeLeased || !isJournalLeaseActiveForOtherWorker(j, worker))
    );
}

export async function recoverInterruptedBatchJournals(
  firestore: Firestore,
  opts?: {
    mode?: 'rollback' | 'resume';
    stores?: StoreBundle;
    journalIds?: string[];
    workerId?: string;
  }
): Promise<MultiBatchRecoveryReport> {
  const mode = opts?.mode ?? 'rollback';
  const workerId = opts?.workerId || PROCESS_WORKER_ID;
  const filterSet = opts?.journalIds ? new Set(opts.journalIds) : null;
  const interrupted = (await listInterruptedBatchJournals(firestore, { workerId })).filter(
    (j) => !filterSet || filterSet.has(j.journalId)
  );
  const report: MultiBatchRecoveryReport = {
    detectedCount: interrupted.length,
    recoveredCount: 0,
    recoveredJournals: [],
  };
  if (interrupted.length === 0) return report;

  for (const listedJournal of interrupted) {
    const leaseAcquired = await acquireJournalLease(firestore, listedJournal.journalId, workerId);
    if (!leaseAcquired) {
      continue;
    }

    // Re-read authoritative manifest after winning the lease to avoid acting on stale committedBatches/status.
    const freshSnap = await firestore
      .collection(MULTI_BATCH_JOURNAL_COLLECTION)
      .doc(sanitizeKey(listedJournal.journalId))
      .get();
    if (!freshSnap.exists) {
      continue;
    }
    const journal = freshSnap.data() as unknown as MultiBatchJournalRecord;
    if (
      !journal ||
      (journal.status !== 'IN_PROGRESS' && journal.status !== 'FAILED_PARTIAL') ||
      journal.leaseOwner !== workerId
    ) {
      continue;
    }

    const payload = await reconstructJournalPayload(firestore, journal);
    if (!payload) {
      await releaseJournalLeaseIfOwned(firestore, journal.journalId, workerId);
      throw new FirestorePersistenceError(
        `Interrupted multi-batch journal ${journal.journalId} has corrupted or missing payload chunks.`,
        503,
        'FIRESTORE_WRITE_FAILED'
      );
    }

    const now = new Date().toISOString();
    if (mode === 'resume') {
      if (journal.uncertainCommit || typeof journal.uncertainBatchIndex === 'number') {
        await releaseJournalLeaseIfOwned(firestore, journal.journalId, workerId);
        throw new FirestorePersistenceError(
          `Interrupted multi-batch journal ${journal.journalId} has uncertainCommit status from a Firestore timeout and MUST NOT be automatically resumed forward.`,
          409,
          'UNCERTAIN_JOURNAL_RESUME_BLOCKED'
        );
      }
      let resumedCommittedBatches = Math.max(0, Number(journal.committedBatches || 0));
      let resumedCommittedOpsCount = Math.max(
        0,
        Number(journal.committedOpsCount || resumedCommittedBatches * MAX_BATCH_OPS)
      );
      const startIndex = resumedCommittedBatches * MAX_BATCH_OPS;
      const remaining = payload.ops.slice(startIndex);
      let leaseLost = false;
      for (let i = 0; i < remaining.length; i += MAX_BATCH_OPS) {
        const stillOwned = await verifyAndRenewJournalLease(firestore, journal.journalId, workerId);
        if (!stillOwned) {
          leaseLost = true;
          break;
        }
        const slice = remaining.slice(i, i + MAX_BATCH_OPS);
        await assertRequiredAdminFirestoreWrite(
          `recoverResume(${journal.journalId})[${startIndex + i}:${startIndex + i + slice.length}]`,
          () => writeOpsSliceBatch(firestore, slice)
        );
        resumedCommittedBatches += 1;
        resumedCommittedOpsCount += slice.length;
        let checkpointSaved = false;
        await assertRequiredAdminFirestoreWrite(
          `recoverResumeCheckpoint(${journal.journalId})[${resumedCommittedBatches}/${journal.totalBatches}]`,
          async () => {
            checkpointSaved = await finalizeJournalWithLeaseCheck(firestore, journal.journalId, workerId, {
              committedBatches: resumedCommittedBatches,
              committedOpsCount: resumedCommittedOpsCount,
              leaseOwner: workerId,
              leaseExpiresAt: new Date(Date.now() + JOURNAL_LEASE_TTL_MS).toISOString(),
              updatedAt: new Date().toISOString(),
            });
          }
        );
        if (!checkpointSaved) {
          leaseLost = true;
          break;
        }
      }
      if (leaseLost) continue;

      const finalized = await finalizeJournalWithLeaseCheck(firestore, journal.journalId, workerId, {
        status: 'COMPLETED',
        committedBatches: journal.totalBatches,
        committedOpsCount: journal.totalOps,
        recoveryMode: 'RESUMED_FORWARD',
        leaseOwner: null,
        leaseExpiresAt: null,
        sharded: false,
        chunkCount: 0,
        chunkIds: [],
        payloadJson: null,
        resolvedAt: now,
        updatedAt: now,
      });
      if (!finalized) continue;
      await deleteJournalChunks(firestore, journal.chunkIds);
      report.recoveredCount += 1;
      report.recoveredJournals.push({
        journalId: journal.journalId,
        previousStatus: journal.status,
        newStatus: 'COMPLETED',
        mode: 'resume',
        restoredOrAppliedOps: remaining.length,
      });
    } else {
      const committedCount =
        journal.status === 'IN_PROGRESS'
          ? payload.ops.length
          : journal.uncertainCommit
            ? Math.min(
                payload.ops.length,
                (Math.max(0, Number(journal.committedBatches || 0)) + 1) * MAX_BATCH_OPS
              )
            : Math.max(1, Number(journal.committedBatches || 1)) * MAX_BATCH_OPS;
      const subsetOps = payload.ops.slice(0, committedCount);
      const { rollbackOps, skippedConflictDocs } = await buildSafeRollbackOps(
        firestore,
        payload.preImages,
        subsetOps
      );
      let leaseLost = false;
      for (let i = 0; i < rollbackOps.length; i += MAX_BATCH_OPS) {
        const stillOwned = await verifyAndRenewJournalLease(firestore, journal.journalId, workerId);
        if (!stillOwned) {
          leaseLost = true;
          break;
        }
        const slice = rollbackOps.slice(i, i + MAX_BATCH_OPS);
        await assertRequiredAdminFirestoreWrite(
          `recoverRollback(${journal.journalId})[${i}:${i + slice.length}]`,
          () => writeOpsSliceBatch(firestore, slice)
        );
      }
      if (leaseLost) continue;

      const finalized = await finalizeJournalWithLeaseCheck(firestore, journal.journalId, workerId, {
        status: 'ROLLED_BACK',
        recoveryMode: 'INTERRUPTED_ROLLBACK',
        leaseOwner: null,
        leaseExpiresAt: null,
        skippedConflictDocs,
        sharded: false,
        chunkCount: 0,
        chunkIds: [],
        payloadJson: null,
        resolvedAt: now,
        updatedAt: now,
      });
      if (!finalized) continue;
      await deleteJournalChunks(firestore, journal.chunkIds);
      report.recoveredCount += 1;
      report.recoveredJournals.push({
        journalId: journal.journalId,
        previousStatus: journal.status,
        newStatus: 'ROLLED_BACK',
        mode: 'rollback',
        restoredOrAppliedOps: rollbackOps.length,
        ...(skippedConflictDocs.length > 0
          ? { skippedConflicts: skippedConflictDocs.length, skippedConflictDocs }
          : {}),
      });
    }
  }

  if (report.recoveredCount > 0) {
    await pruneResolvedBatchJournals(firestore).catch(() => {});
  }

  return report;
}

async function flushOpsInBatches(
  firestore: Firestore,
  ops: PendingDocOp[],
  context: string,
  opts?: {
    stores?: StoreBundle;
    domain?: RepoDomain;
    skipAutoCompensate?: boolean;
  }
): Promise<void> {
  if (ops.length === 0) return;

  // Validate ALL pending operations upfront before committing batch 0.
  validateBatchOpsSizes(ops);

  // Single-batch commits fit safely within Firestore's atomic 500-op WriteBatch limit.
  const activeCtx = operationContextStorage.getStore();
  if (ops.length <= MAX_BATCH_OPS) {
    if (activeCtx?.fenceGuard) {
      const recentlyVerified =
        typeof activeCtx.lastFenceVerifiedAtMs === 'number' &&
        Date.now() - activeCtx.lastFenceVerifiedAtMs <= 5000;
      if (!recentlyVerified) {
        const coordRef = firestore
          .collection(CROSS_DOMAIN_OPS_COLLECTION)
          .doc(sanitizeKey(activeCtx.fenceGuard.operationId));
        const coordSnap = await coordRef.get().catch(() => null);
        if (coordSnap?.exists) {
          const coordData = coordSnap.data() as {
            fenceToken?: number;
            leaseOwner?: string | null;
          } | undefined;
          if (
            typeof coordData?.fenceToken === 'number' &&
            (coordData.fenceToken !== activeCtx.fenceGuard.fenceToken ||
              (coordData.leaseOwner && coordData.leaseOwner !== activeCtx.fenceGuard.leaseOwner))
          ) {
            throw new FirestorePersistenceError(
              `Stale operation fence detected before batch write for ${activeCtx.fenceGuard.operationId} (expected fence ${activeCtx.fenceGuard.fenceToken}, got ${coordData.fenceToken}).`,
              409,
              'STALE_LEASE_FENCE'
            );
          }
        }
        activeCtx.lastFenceVerifiedAtMs = Date.now();
      }
    }
    try {
      await assertRequiredAdminFirestoreWrite(`${context}[0:${ops.length}]`, () =>
        writeOpsSliceBatch(firestore, ops)
      );
    } catch (singleErr) {
      if (activeCtx && isFirestoreTimeoutError(singleErr)) {
        activeCtx.uncertainDirectWrite = true;
        activeCtx.errorCode = 'FIRESTORE_TIMEOUT';
      }
      throw singleErr;
    }
    return;
  }

  // Multi-batch commits (>400 ops) are NOT atomic across Firestore batches.
  // Capture pre-images, acquire a distributed lease, and write an encrypted operation journal
  // so interrupted commits trigger conflict-safe compensating rollback or recover safely across workers.
  const totalBatches = Math.ceil(ops.length / MAX_BATCH_OPS);
  const preImages = await capturePreImagesForOps(firestore, ops);
  const now = new Date().toISOString();
  const journalId = `MBJ-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const leaseExpiresAt = new Date(Date.now() + JOURNAL_LEASE_TTL_MS).toISOString();
  const sanitizedOps = ops.map((op) => ({
    collection: op.collection,
    id: sanitizeKey(op.id),
    ...(op.delete ? { delete: true } : {}),
    ...(op.overwriteExact ? { overwriteExact: true } : {}),
    ...(op.data ? { data: stripUndefinedDeep(op.data) } : {}),
  }));
  const payloadJson = JSON.stringify({ ops: sanitizedOps, preImages });

  const manifest: MultiBatchJournalRecord = {
    journalId,
    operationId: activeCtx?.operationId ?? null,
    fenceToken: activeCtx?.fenceGuard?.fenceToken ?? activeCtx?.fenceToken ?? null,
    context,
    domain: opts?.domain ?? 'all',
    status: 'IN_PROGRESS',
    totalOps: ops.length,
    totalBatches,
    committedBatches: 0,
    committedOpsCount: 0,
    leaseOwner: PROCESS_WORKER_ID,
    leaseExpiresAt,
    sharded: false,
    chunkCount: 0,
    chunkIds: [],
    totalBytes: 0,
    payloadSha256: '',
    createdAt: now,
    updatedAt: now,
  };

  // Register before chunk writes so concurrent orphan pruning protects this journal's chunks.
  activeLocalJournals.add(journalId);
  if (activeCtx && !activeCtx.journalIds.includes(journalId)) {
    activeCtx.journalIds.push(journalId);
  }
  let committedBatches = 0;
  let committedOpsCount = 0;

  try {
    // Each chunk batch, verification read, and manifest write has its own bounded timeout.
    await persistJournalChunksAndManifest(firestore, manifest, payloadJson);

    // Data/financial batches remain strictly sequential to preserve causal ordering & rollback safety.
    for (let batchIndex = 0; batchIndex < totalBatches; batchIndex += 1) {
      if (batchIndex > 0) {
        const stillOwned = await verifyAndRenewJournalLease(firestore, journalId, PROCESS_WORKER_ID);
        if (!stillOwned) {
          throw new FirestorePersistenceError(
            `Multi-batch journal ${journalId} lost lease ownership before batch ${batchIndex}.`,
            503,
            'FIRESTORE_WRITE_FAILED'
          );
        }
      }

      const start = batchIndex * MAX_BATCH_OPS;
      const slice = sanitizedOps.slice(start, start + MAX_BATCH_OPS);
      try {
        await assertRequiredAdminFirestoreWrite(
          `${context}[${start}:${start + slice.length}]`,
          () => writeOpsSliceBatch(firestore, slice)
        );
        committedBatches += 1;
        committedOpsCount += slice.length;
        let checkpointSaved = false;
        await assertRequiredAdminFirestoreWrite(
          `${context}/journalCheckpoint(${journalId})[${committedBatches}/${totalBatches}]`,
          async () => {
            checkpointSaved = await finalizeJournalWithLeaseCheck(
              firestore,
              journalId,
              PROCESS_WORKER_ID,
              {
                committedBatches,
                committedOpsCount,
                leaseOwner: PROCESS_WORKER_ID,
                leaseExpiresAt: new Date(Date.now() + JOURNAL_LEASE_TTL_MS).toISOString(),
                updatedAt: new Date().toISOString(),
              }
            );
          }
        );
        if (!checkpointSaved) {
          throw new FirestorePersistenceError(
            `Multi-batch journal ${journalId} lost lease ownership at checkpoint ${committedBatches}/${totalBatches}.`,
            409,
            'STALE_LEASE_FENCE'
          );
        }
      } catch (batchErr) {
        const failIso = new Date().toISOString();
        const errMsg = batchErr instanceof Error ? batchErr.message : String(batchErr);
        const isLeaseLoss =
          batchErr instanceof FirestorePersistenceError && batchErr.code === 'STALE_LEASE_FENCE';
        const uncertainTimeout = isFirestoreTimeoutError(batchErr);
        const partial = committedBatches > 0;
        const requiresRecovery = partial || uncertainTimeout;
        const failureStatus: MultiBatchJournalStatus = requiresRecovery ? 'FAILED_PARTIAL' : 'FAILED';
        let willAutoCompensate =
          partial && !uncertainTimeout && !isLeaseLoss && !opts?.skipAutoCompensate;

        let failureRecorded = false;
        try {
          await assertRequiredAdminFirestoreWrite(
            `${context}/journalFailure(${journalId})`,
            async () => {
              failureRecorded = await finalizeJournalWithLeaseCheck(
                firestore,
                journalId,
                PROCESS_WORKER_ID,
                {
                  status: failureStatus,
                  committedBatches,
                  committedOpsCount,
                  failedBatchIndex: batchIndex,
                  ...(uncertainTimeout
                    ? {
                        uncertainCommit: true,
                        uncertainBatchIndex: batchIndex,
                        errorCode: 'FIRESTORE_TIMEOUT',
                      }
                    : {}),
                  errorMessage: errMsg,
                  leaseOwner: willAutoCompensate ? PROCESS_WORKER_ID : null,
                  leaseExpiresAt: willAutoCompensate
                    ? new Date(Date.now() + JOURNAL_LEASE_TTL_MS).toISOString()
                    : null,
                  updatedAt: failIso,
                  ...(requiresRecovery ? {} : { resolvedAt: failIso }),
                }
              );
            }
          );
        } catch (journalFailErr) {
          console.error(
            `[Firestore Sync Error][${context}/journalFailure(${journalId})]`,
            journalFailErr instanceof Error ? journalFailErr.message : String(journalFailErr)
          );
          failureRecorded = false;
        }
        if (!failureRecorded) {
          // Lease was lost/expired or failure manifest write failed: never overwrite lease or run compensating rollback.
          willAutoCompensate = false;
          if (activeCtx && requiresRecovery) {
            activeCtx.durableCommit = true;
            activeCtx.requiresReconciliation = true;
          }
        }

        if (!requiresRecovery && failureRecorded) {
          await deleteJournalChunks(firestore, manifest.chunkIds);
          throw batchErr;
        }
        if (!requiresRecovery) {
          throw batchErr;
        }

        const failureInfo: MultiBatchFailureInfo = {
          journalId,
          context,
          domain: opts?.domain ?? 'all',
          totalOps: ops.length,
          totalBatches,
          committedBatches,
          failedBatchIndex: batchIndex,
          ...(uncertainTimeout ? { uncertainCommit: true, errorCode: 'FIRESTORE_TIMEOUT' } : {}),
          status: 'FAILED_PARTIAL',
          compensatedRollback: false,
          errorMessage: errMsg,
          detectedAt: failIso,
        };
        if (opts?.stores) {
          lastMultiBatchFailures.set(opts.stores, failureInfo);
        }
        if (activeCtx) {
          if (uncertainTimeout) {
            activeCtx.uncertainDirectWrite = true;
            activeCtx.errorCode = 'FIRESTORE_TIMEOUT';
          }
          if (failureInfo.compensatedRollback) {
            activeCtx.compensatedRollback = true;
          }
        }

        // Never blindly auto-rollback over a timed-out batch whose commit status is uncertain.
        if (willAutoCompensate) {
          try {
            const committedSliceOps = sanitizedOps.slice(0, committedBatches * MAX_BATCH_OPS);
            const { rollbackOps, skippedConflictDocs } = await buildSafeRollbackOps(
              firestore,
              preImages,
              committedSliceOps
            );
            let leaseLost = false;
            for (let rb = 0; rb < rollbackOps.length; rb += MAX_BATCH_OPS) {
              const stillOwned = await verifyAndRenewJournalLease(
                firestore,
                journalId,
                PROCESS_WORKER_ID
              );
              if (!stillOwned) {
                leaseLost = true;
                break;
              }
              const rbSlice = rollbackOps.slice(rb, rb + MAX_BATCH_OPS);
              await assertRequiredAdminFirestoreWrite(
                `${context}/autoRollback(${journalId})[${rb}:${rb + rbSlice.length}]`,
                () => writeOpsSliceBatch(firestore, rbSlice)
              );
            }
            if (!leaseLost) {
              const resolvedAt = new Date().toISOString();
              const finalized = await finalizeJournalWithLeaseCheck(
                firestore,
                journalId,
                PROCESS_WORKER_ID,
                {
                  status: 'ROLLED_BACK',
                  recoveryMode: 'COMPENSATED_ROLLBACK',
                  leaseOwner: null,
                  leaseExpiresAt: null,
                  skippedConflictDocs,
                  sharded: false,
                  chunkCount: 0,
                  chunkIds: [],
                  payloadJson: null,
                  resolvedAt,
                  updatedAt: resolvedAt,
                }
              );
              if (finalized) {
                await deleteJournalChunks(firestore, manifest.chunkIds);
                failureInfo.status = 'ROLLED_BACK';
                failureInfo.compensatedRollback = true;
                failureInfo.recoveryMode = 'COMPENSATED_ROLLBACK';
                failureInfo.skippedConflictDocs = skippedConflictDocs;
                failureInfo.resolvedAt = resolvedAt;
                if (opts?.stores) {
                  lastMultiBatchFailures.set(opts.stores, { ...failureInfo });
                }
                if (activeCtx) {
                  activeCtx.compensatedRollback = true;
                  activeCtx.skippedConflictDocs = Array.from(
                    new Set([...activeCtx.skippedConflictDocs, ...skippedConflictDocs])
                  );
                }
                await pruneResolvedBatchJournals(firestore).catch(() => {});
              }
            }
          } catch (rbErr) {
            const rbMsg = rbErr instanceof Error ? rbErr.message : String(rbErr);
            failureInfo.rollbackError = rbMsg;
            await finalizeJournalWithLeaseCheck(firestore, journalId, PROCESS_WORKER_ID, {
              rollbackError: rbMsg,
              leaseOwner: null,
              leaseExpiresAt: null,
              updatedAt: new Date().toISOString(),
            }).catch(() => {});
            if (opts?.stores) {
              lastMultiBatchFailures.set(opts.stores, { ...failureInfo });
            }
          }
        } else if (activeCtx && committedBatches > 0 && !uncertainTimeout) {
          // Multi-batch partial commit happened without auto-compensation -> explicitly mark non-rolled-back durable state
          activeCtx.durableCommit = true;
        }

        throw batchErr;
      }
    }

    // Commit COMPLETED manifest FIRST; delete chunks ONLY after durable manifest finalization.
    const doneIso = new Date().toISOString();
    let finalizedCompleted = false;
    await assertRequiredAdminFirestoreWrite(
      `${context}/journalComplete(${journalId})`,
      async () => {
        finalizedCompleted = await finalizeJournalWithLeaseCheck(
          firestore,
          journalId,
          PROCESS_WORKER_ID,
          {
            status: 'COMPLETED',
            committedBatches,
            committedOpsCount,
            leaseOwner: null,
            leaseExpiresAt: null,
            sharded: false,
            chunkCount: 0,
            chunkIds: [],
            payloadJson: null,
            completedAt: doneIso,
            resolvedAt: doneIso,
            updatedAt: doneIso,
          }
        );
      }
    );
    if (!finalizedCompleted) {
      throw new FirestorePersistenceError(
        `Multi-batch journal ${journalId} lost lease before finalizing COMPLETED status.`,
        503,
        'FIRESTORE_WRITE_FAILED'
      );
    }
    await deleteJournalChunks(firestore, manifest.chunkIds);
    await pruneResolvedBatchJournals(firestore).catch(() => {});
  } finally {
    activeLocalJournals.delete(journalId);
  }
}

function collectArrayDocs(
  ops: PendingDocOp[],
  collection: string,
  items: unknown[],
  getId: (item: Record<string, unknown>, idx: number) => string,
  extraFields?: (item: Record<string, unknown>) => Record<string, unknown>
): void {
  for (let i = 0; i < items.length; i += 1) {
    const raw = items[i];
    if (!raw || typeof raw !== 'object') continue;
    const obj = raw as Record<string, unknown>;
    const id = getId(obj, i);
    if (!id) continue;
    const data = extraFields ? { ...obj, ...extraFields(obj) } : obj;
    ops.push({ collection, id, data });
  }
}

function buildDomainOps(domain: RepoDomain, stores: StoreBundle): PendingDocOp[] {
  const ops: PendingDocOp[] = [];
  const include = (target: RepoDomain) => domain === 'all' || domain === target;

  // 1. Security & RBAC (departments, 3-tier service permissions, logs, counters).
  // auth_users and auth_sessions are persisted directly via syncUserRecordToFirebase / syncSessionRecordToFirebase
  // and must only be bulk-emitted during full restore/purge syncs (domain === 'all') so routine security
  // commits on another warm instance never overwrite enrolled TOTP secrets with stale memory snapshots.
  if (include('security')) {
    const sec = stores.securityStore;
    if (domain === 'all') {
      collectArrayDocs(ops, 'auth_users', sec.users, (u) =>
        normalizeAuthUserId(String(u.userId || u.id))
      );
      collectArrayDocs(ops, 'auth_sessions', Array.from(sec.sessions.values()), (s) =>
        String(s.tokenHash || s.id || s.sessionId)
      );
    }
    collectArrayDocs(ops, 'departments', sec.departments, (d) => String(d.code || d.id));
    collectArrayDocs(ops, 'managerServiceAssignments', sec.managerServiceAssignments, (a) =>
      String(a.assignmentCode || a.id)
    );
    collectArrayDocs(ops, 'staffServiceRequests', sec.staffServiceRequests, (r) =>
      String(r.requestCode || r.id)
    );
    collectArrayDocs(ops, 'staffServicePermissions', sec.staffServicePermissions, (p) =>
      String(p.permissionCode || p.id)
    );
    collectArrayDocs(ops, 'serviceApprovalLogs', sec.serviceApprovalLogs, (l) =>
      String(l.logCode || l.id)
    );
    collectArrayDocs(
      ops,
      'notifications',
      sec.phase02Notifications,
      (n) => String(n.notificationCode || n.id),
      (n) => ({
        notificationId: String(n.notificationCode || n.id),
        recipientUid: String(n.recipientUserId || ''),
        channel: 'DASHBOARD',
        eventKey: String(n.triggerType || 'SECURITY_EVENT'),
        messagePreview: String(n.message || n.title || ''),
        _phase02Notification: true,
      })
    );
    collectArrayDocs(ops, 'securityLogs', sec.securityLogs, (l) =>
      `SEC-${String(l.id)}`
    );
    collectArrayDocs(ops, 'auth_audit_logs', sec.auditLogs, (l) =>
      `AUD-${String(l.id)}`
    );
    collectArrayDocs(ops, 'auth_audit_logs', sec.permissionHistory, (h) =>
      `PERM-${String(h.id)}`
    );
    collectArrayDocs(ops, 'auth_audit_logs', sec.registrationRequests, (r) =>
      `REG-${String(r.requestId || r.id)}`
    );
    ops.push({
      collection: 'sequences',
      id: 'userSequence',
      data: { ...sec.sequenceService.exportState(), kind: 'userSequence' },
    });
    ops.push({
      collection: 'sequences',
      id: 'securityCounters',
      data: { ...sec.exportAuthSnapshot().counters, kind: 'securityCounters' },
    });
  }

  // 2. Phase 03: Master Settings, Service Rates, Branches, Counters, Proposals, Daily Cash, Uploaded Docs
  if (include('phase03')) {
    const p3 = stores.phase03Store;
    const masterDocs: Array<[string, Record<string, unknown>]> = [
      ['companyProfile', p3.companyProfile as unknown as Record<string, unknown>],
      ['globalConfig', p3.globalConfig as unknown as Record<string, unknown>],
      ['notificationTemplates', { items: p3.notificationTemplates }],
      ['printSettings', p3.printSettings as unknown as Record<string, unknown>],
      ['documentTemplates', { items: p3.documentTemplates }],
      ['paymentQrSettings', p3.paymentQrSettings as unknown as Record<string, unknown>],
      ['securityPolicy', p3.securityPolicy as unknown as Record<string, unknown>],
      ['customerPrivacy', p3.customerPrivacy as unknown as Record<string, unknown>],
      ['dashboardPreferences', p3.dashboardPreferences as unknown as Record<string, unknown>],
      ['reportSettings', p3.reportSettings as unknown as Record<string, unknown>],
      ['appearanceTheme', p3.appearanceTheme as unknown as Record<string, unknown>],
      ['maintenanceSettings', p3.maintenanceSettings as unknown as Record<string, unknown>],
      ['userLanguagePrefs', { prefs: Object.fromEntries(p3.userLanguagePrefs.entries()) }],
      ['userUiPrefs', { prefs: Object.fromEntries(p3.userUiPrefs.entries()) }],
      ['integrationsConfig', p3.exportIntegrationsSnapshot() as unknown as Record<string, unknown>],
      [
        'blockMunicipalityMaster',
        {
          items: p3.blockMunicipalityMaster,
          seeded: p3.blockMunicipalityMasterSeeded,
          nextSeq: p3.exportCounters().blockMunicipalityNextSeq,
        },
      ],
    ];
    for (const [docId, docData] of masterDocs) {
      ops.push({ collection: 'masterSettings', id: docId, data: { ...docData, docId } });
    }
    pushShardedBundleOps(ops, {
      manifestCollection: 'masterSettings',
      manifestId: 'settingsHistory',
      shardCollection: 'masterSettingsShards',
      bundle: { items: p3.settingsHistory },
      anchor: stores,
    });
    pushShardedBundleOps(ops, {
      manifestCollection: 'masterSettings',
      manifestId: 'blockMunicipalityAuditLogs',
      shardCollection: 'masterSettingsShards',
      bundle: { items: p3.blockMunicipalityAuditLogs },
      anchor: stores,
    });
    pushShardedBundleOps(ops, {
      manifestCollection: 'masterSettings',
      manifestId: 'completedRateSnapshots',
      shardCollection: 'masterSettingsShards',
      bundle: { items: p3.completedRateSnapshots },
      anchor: stores,
    });
    collectArrayDocs(ops, 'serviceRates', p3.serviceRates, (r) => String(r.serviceCode || r.id));
    collectArrayDocs(ops, 'branches', p3.branches, (b) => String(b.branchCode || b.id));
    collectArrayDocs(ops, 'counters', p3.counters, (c) => String(c.counterCode || c.id));
    collectArrayDocs(ops, 'settingsProposals', p3.settingsProposals, (p) =>
      String(p.proposalId || p.id)
    );
    collectArrayDocs(ops, 'dailyCashClosings', p3.dailyCashClosings, (c) =>
      String(c.closingCode || c.id)
    );
    collectArrayDocs(
      ops,
      'uploadedDocuments',
      p3.uploadedDocuments,
      (d) => String(d.docId || d.fileUuid || d.id),
      () => ({ _phase03VaultDoc: true })
    );
    collectArrayDocs(
      ops,
      'systemBackups',
      p3.backupLogs.map(({ encryptedPayload: _omit, ...safe }) => safe),
      (b) => String(b.backupCode || b.id)
    );
    ops.push({
      collection: 'sequences',
      id: 'docSequence',
      data: { ...p3.docSequence.exportState(), kind: 'docSequence' },
    });
    ops.push({
      collection: 'sequences',
      id: 'phase03Counters',
      data: {
        ...p3.exportCounters(),
        kind: 'phase03Counters',
      },
    });
  }

  // 3. Core ERP: Customers, Services, Applications, Payments, Receipts, Invoices, Expenses, Income, Refunds, Deliveries, Feedbacks
  if (include('erp') || include('appointments') || include('rewards')) {
    const erp = stores.erpStore;
    const erpSnap = erp.exportSnapshot();
    if (include('erp')) {
      collectArrayDocs(ops, 'erp_customers', erp.customers, (c) => String(c.customerId || c.id));
      for (const delId of erp.deletedCustomerIds) {
        ops.push({
          collection: 'erp_customer_tombstones',
          id: delId,
          data: {
            customerId: delId,
            deletedAt: getOrAssignTombstoneDeletedAt(stores, 'erp_customer_tombstones', delId),
          },
        });
      }
      collectArrayDocs(ops, 'serviceCategories', erp.serviceCategories, (c) =>
        String(c.code || c.id)
      );
      collectArrayDocs(ops, 'serviceSubcategories', erp.serviceSubcategories, (s) =>
        String(s.code || s.id)
      );
      collectArrayDocs(ops, 'services', erp.services, (s) => String(s.serviceId || s.serviceCode));
      for (const delId of erp.deletedServiceIds) {
        const preservedServiceCode = getDeletedServiceCodeMap(stores).get(
          makeDocKey('deleted_services', delId)
        );
        ops.push({
          collection: 'deleted_services',
          id: delId,
          data: {
            serviceId: delId,
            ...(preservedServiceCode ? { serviceCode: preservedServiceCode } : {}),
            deletedAt: getOrAssignTombstoneDeletedAt(stores, 'deleted_services', delId),
          },
        });
      }
      collectArrayDocs(ops, 'applications', erp.applications, (a) =>
        String(a.applicationNo || a.id)
      );
      collectArrayDocs(ops, 'uploadedDocuments', erp.documents, (d) =>
        String(d.fileUuid || d.id)
      );
      collectArrayDocs(ops, 'deliveryRecords', erp.deliveries, (d) =>
        String(d.applicationNo ? `DEL-${d.applicationNo}-${d.id}` : d.id)
      );
      collectArrayDocs(ops, 'payments', erp.payments, (p) => String(p.transactionId || p.id));
      // Persist dedicated receipts & invoices documents alongside payments
      for (const p of erp.payments) {
        if (p.receiptNo) {
          ops.push({
            collection: 'receipts',
            id: p.receiptNo,
            data: {
              receiptNo: p.receiptNo,
              transactionId: p.transactionId,
              applicationNo: p.applicationNo,
              customerId: p.customerId,
              amount: p.amount,
              method: p.paymentMethod,
              status: p.isVoided ? 'Voided' : p.verificationStatus,
              isVoided: Boolean(p.isVoided),
              date: p.recordedAt,
              createdBy: p.collectedBy,
            },
          });
        }
        if (p.invoiceNo) {
          ops.push({
            collection: 'invoices',
            id: p.invoiceNo,
            data: {
              invoiceNo: p.invoiceNo,
              transactionId: p.transactionId,
              applicationNo: p.applicationNo,
              customerId: p.customerId,
              amount: p.amount,
              method: p.paymentMethod,
              status: p.verificationStatus,
              date: p.recordedAt,
              createdBy: p.collectedBy,
            },
          });
        }
      }
      collectArrayDocs(ops, 'refunds', erp.refunds, (r) => String(r.refundId || r.id));
      collectArrayDocs(ops, 'expenses', erp.expenses, (e) => String(e.voucherNo || e.id));
      collectArrayDocs(ops, 'income', erp.incomeVouchers, (v) => String(v.incomeNo || v.id));
      collectArrayDocs(ops, 'feedbacks', erp.feedbacks, (f) => `FB-${String(f.id)}`);
      collectArrayDocs(ops, 'notifications', erp.notifications, (n) =>
        `NOTIF-${String(n.id)}`
      );
      pushShardedBundleOps(ops, {
        manifestCollection: 'masterSettings',
        manifestId: 'erpWorkflowAux',
        shardCollection: 'masterSettingsShards',
        bundle: {
          referenceFields: erp.referenceFields,
          reassignmentRequests: erp.reassignmentRequests,
          followUps: erp.followUps,
          notes: erp.notes,
          cancellationRequests: erp.cancellationRequests,
          paymentCorrections: erp.paymentCorrections,
          customerPromises: erp.customerPromises,
          recoveryFollowUps: erp.recoveryFollowUps,
          reminderEvents: erp.reminderEvents,
          paymentAuditLogs: erp.paymentAuditLogs,
          activities: erp.activities,
          exportLogs: erp.exportLogs,
          deletedCategoryCodes: Array.from(erp.deletedCategoryCodes),
          deletedSubcategoryCodes: Array.from(erp.deletedSubcategoryCodes),
          deletedServiceNames: Array.from(erp.deletedServiceNames),
          deletedApplicationNos: Array.from(erp.deletedApplicationNos),
        },
        anchor: stores,
      });
      for (const corr of erp.paymentCorrections) {
        if (!corr || !corr.correctionId) continue;
        ops.push({
          collection: 'masterSettings',
          id: `paymentCorrection:${corr.correctionId}`,
          data: { ...(corr as unknown as Record<string, unknown>) },
        });
      }
      for (const pr of erp.customerPromises) {
        if (!pr || !pr.promiseId) continue;
        ops.push({
          collection: 'masterSettings',
          id: `customerPromise:${pr.promiseId}`,
          data: { ...(pr as unknown as Record<string, unknown>) },
        });
      }
      for (const fu of erp.recoveryFollowUps) {
        if (!fu || !fu.followUpId) continue;
        ops.push({
          collection: 'masterSettings',
          id: `recoveryFollowUp:${fu.followUpId}`,
          data: { ...(fu as unknown as Record<string, unknown>) },
        });
      }
      for (const rem of erp.reminderEvents) {
        if (!rem || !rem.reminderId) continue;
        ops.push({
          collection: 'masterSettings',
          id: `reminderEvent:${rem.reminderId}`,
          data: { ...(rem as unknown as Record<string, unknown>) },
        });
      }
      for (const log of erp.paymentAuditLogs) {
        if (!log || !log.auditId) continue;
        ops.push({
          collection: 'masterSettings',
          id: `paymentAuditLog:${log.auditId}`,
          data: { ...(log as unknown as Record<string, unknown>) },
        });
      }
      ops.push({
        collection: 'sequences',
        id: 'erpSequences',
        data: {
          nextIds: erpSnap.nextIds,
          serviceCodeSequences: erpSnap.serviceCodeSequences,
          issuedServiceCodes: erpSnap.issuedServiceCodes,
        },
      });
    }

    if (include('appointments')) {
      collectArrayDocs(ops, 'appointments', erp.appointments, (a) =>
        String(a.appointmentId || a.id)
      );
      ops.push({
        collection: 'settings',
        id: 'appointmentSettings',
        data: {
          ...erp.appointmentSettings,
          settingKey: 'appointmentSettings',
          updatedByUid: 'SYSTEM',
          createdAt: erp.appointmentSettings.updatedAt || new Date().toISOString(),
          updatedAt: erp.appointmentSettings.updatedAt || new Date().toISOString(),
        },
      });
      ops.push({
        collection: 'sequences',
        id: 'appointmentTokenSequences',
        data: { tokens: erpSnap.appointmentTokenSequences },
      });
    }

    if (include('rewards')) {
      ops.push({
        collection: 'rewardSettings',
        id: erp.rewardCampaignSettings.settingId || 'default',
        data: erp.rewardCampaignSettings as unknown as Record<string, unknown>,
      });
      collectArrayDocs(ops, 'rewardScratchCards', erp.scratchCards, (c) => String(c.cardId));
      collectArrayDocs(ops, 'rewardReferralEarnings', erp.referralEarnings, (e) =>
        String(e.earningId)
      );
      collectArrayDocs(ops, 'rewardLedger', erp.rewardLedger, (l) =>
        String(l.ledgerId)
      );
      collectArrayDocs(ops, 'rewardAuditLogs', erp.campaignAuditLogs, (a) =>
        String(a.auditId)
      );
    }
  }

  // 4. CSC & PVC Module
  if (include('csc')) {
    const csc = stores.cscStore;
    collectArrayDocs(ops, 'cscCustomCategories', csc.categories, (c) => String(c.id));
    collectArrayDocs(ops, 'cscServiceOverrides', csc.services, (s) => String(s.id));
    collectArrayDocs(ops, 'cscRateHistory', csc.rateHistory, (r) =>
      `RATE-${String(r.id)}`
    );
    collectArrayDocs(ops, 'cscRateHistory', csc.serviceHistory, (s) =>
      `SVC-${String(s.id)}`
    );
    collectArrayDocs(ops, 'pvcSlabs', csc.pvcSlabs, (s) => String(s.id));
    collectArrayDocs(ops, 'pvcSlabs', csc.pvcCardTypes, (t) => `CARDTYPE-${String(t.id)}`);
    collectArrayDocs(ops, 'pvcRateHistory', csc.pvcRateHistory, (r) =>
      String(r.id)
    );
    collectArrayDocs(ops, 'wholesaleShops', csc.wholesaleShops, (w) => String(w.id));
    collectArrayDocs(ops, 'pvcOrders', csc.pvcOrders, (o) =>
      String(o.orderId || o.id || o.orderNumber)
    );
    collectArrayDocs(
      ops,
      'erp_customers',
      csc.customers,
      (c) => `CSC-${String(c.customerId || c.id || c.customerCode)}`,
      () => ({ _cscExtended: true })
    );
    collectArrayDocs(ops, 'cscOrders', csc.orders, (o) =>
      String(o.orderId || o.id || o.orderNumber)
    );
    collectArrayDocs(ops, 'cscGrievances', csc.grievances, (g) =>
      String(g.trackingId || g.grievanceId || g.id)
    );
    collectArrayDocs(ops, 'cscDocuments', csc.documents, (d) => String(d.docId || d.id));
    ops.push({
      collection: 'masterSettings',
      id: 'cscPaymentMethods',
      data: {
        items: csc.paymentMethods,
        deletedSlabIds: Array.from(csc.deletedSlabIds),
        deletedCategoryIds: Array.from(csc.deletedCategoryIds),
        deletedServiceIds: Array.from(csc.deletedServiceIds),
      },
    });
    const cscSnap = csc.exportSnapshot();
    ops.push({
      collection: 'sequences',
      id: 'cscSequences',
      data: cscSnap.sequences,
    });
  }

  // 5. Annapurna Yojana Module
  if (include('annapurna')) {
    const ann = stores.annapurnaStore;
    const annSnap = ann.exportSnapshot();
    collectArrayDocs(ops, 'annapurnaCases', ann.cases, (c) => String(c.caseId));
    ops.push({
      collection: 'sequences',
      id: 'annapurnaSequences',
      data: {
        caseCounter: annSnap.caseCounter,
        fyCounters: annSnap.fyCounters || {},
      },
    });
    ops.push({
      collection: 'masterSettings',
      id: 'annapurnaSettings',
      data: { settings: annSnap.settings || {} },
    });
    ops.push({
      collection: 'masterSettings',
      id: 'annapurnaCaseAux',
      data: {
        references: annSnap.references || [],
        followUps: annSnap.followUps || [],
        auditLogs: annSnap.auditLogs || [],
      },
    });
  }

  // 6. Phase 05 Central Financial Engine, Banking, Payroll, Attendance, Products
  if (include('finance')) {
    const fin = stores.financeStore;
    collectArrayDocs(ops, 'financeAccounts', fin.chartOfAccounts, (a) => String(a.accountCode));
    collectArrayDocs(ops, 'financeVouchers', fin.vouchers, (v) => String(v.voucherNo || v.id));
    collectArrayDocs(ops, 'financePeriods', fin.fiscalPeriods, (p) => String(p.periodCode || p.id));
    collectArrayDocs(ops, 'pnbCspLedger', fin.pnbCspLedger, (p) =>
      String(p.cspTxnId || p.entryCode || p.id)
    );
    collectArrayDocs(ops, 'financeSuppliers', fin.suppliers, (s) =>
      String(s.supplierId || s.supplierCode || s.id)
    );
    collectArrayDocs(ops, 'financeSupplierBills', fin.supplierBills, (b) =>
      String(b.billNo || b.id)
    );
    collectArrayDocs(ops, 'financeBankStatements', fin.bankStatements, (s) =>
      String(s.lineId || s.lineCode || s.id)
    );
    collectArrayDocs(ops, 'financeAssetsLoans', fin.fixedAssets, (a) =>
      `ASSET-${String(a.assetCode || a.assetId || a.id)}`
    );
    collectArrayDocs(ops, 'financeAssetsLoans', fin.loans, (l) =>
      `LOAN-${String(l.loanCode || l.loanId || l.id)}`
    );
    collectArrayDocs(ops, 'financeAssetsLoans', fin.investments, (i) =>
      `INV-${String(i.investmentCode || i.investmentId || i.id)}`
    );
    collectArrayDocs(ops, 'financeVaultDocs', fin.documentVault, (d) =>
      String(d.vaultId || d.vaultCode || d.id)
    );
    collectArrayDocs(ops, 'financeTasks', fin.tasks, (t) => String(t.taskId || t.taskCode || t.id));
    collectArrayDocs(ops, 'financeFraudAlerts', fin.fraudAlerts, (a) =>
      String(a.alertId || a.alertCode || a.id)
    );
    collectArrayDocs(ops, 'employees', fin.employees, (e) =>
      String(e.empId || e.employeeCode || e.id)
    );
    collectArrayDocs(ops, 'attendance', fin.attendanceRecords, (a) =>
      String(a.attendanceId || a.id)
    );
    collectArrayDocs(ops, 'payrollRuns', fin.payrollRuns, (p) => String(p.runId || p.runCode || p.id));
    collectArrayDocs(ops, 'products', fin.products, (p) => String(p.sku || p.id));
    pushShardedBundleOps(ops, {
      manifestCollection: 'financeConfig',
      manifestId: 'FIN_CONFIG_BUNDLE',
      shardCollection: 'financeConfigChunks',
      anchor: stores,
      bundle: {
        entities: fin.entities,
        fiscalYears: fin.fiscalYears,
        cashCounters: fin.cashCounters,
        cashTransfers: fin.cashTransfers,
        paymentModes: fin.paymentModes,
        customerCredits: fin.customerCredits,
        bankAccounts: fin.bankAccounts,
        cheques: fin.cheques,
        taxEntries: fin.taxEntries,
        budgets: fin.budgets,
        recurringRules: fin.recurringRules,
        inventoryMovements: fin.inventoryMovements,
        partners: fin.partners,
        franchises: fin.franchises,
        subscriptions: fin.subscriptions,
        currencyRates: fin.currencyRates,
        approvalMatrix: fin.approvalMatrix,
        compliancePolicies: fin.compliancePolicies,
        importBatches: fin.importBatches,
        auditObservations: fin.auditObservations,
        whiteLabelSettings: fin.whiteLabelSettings,
        workflowRules: fin.workflowRules,
        notificationRules: fin.notificationRules,
        latestAuditCertificate: fin.latestAuditCertificate,
        aiQueryHistory: fin.aiQueryHistory,
      },
    });
    const finSnap = fin.exportSnapshot();
    ops.push({
      collection: 'sequences',
      id: 'financeSequences',
      data: {
        voucherCounter: finSnap.voucherCounter,
        seqCounters: finSnap.seqCounters,
      },
    });
  }

  // 7. Phase 07 Reporting & BI
  if (include('reports')) {
    const rep = stores.reportStore;
    const repSnap = rep.exportSnapshot();
    collectArrayDocs(ops, 'reportTemplates', rep.templates, (t) => String(t.templateCode || t.id));
    collectArrayDocs(ops, 'reportArchives', rep.archives, (a) => String(a.archiveCode || a.id));
    for (const [k, v] of Object.entries(repSnap.encryptedArchiveBlobs)) {
      const blobOps = buildChunkedBlobOps({
        parentCollection: 'reportArchiveBlobs',
        chunkCollection: 'reportArchiveBlobChunks',
        parentId: k,
        idFieldName: 'storageFileName',
        blobFieldName: 'encryptedBlob',
        rawKey: k,
        payload: v,
        anchor: stores,
      });
      ops.push(...blobOps);
    }
    collectArrayDocs(ops, 'reportSchedules', rep.schedules, (s) => String(s.scheduleCode || s.id));
    collectArrayDocs(ops, 'reportScheduleRuns', rep.scheduleRuns, (r) =>
      String(r.runCode || r.id)
    );
    collectArrayDocs(ops, 'reportAuditLogs', rep.auditLogs, (l) =>
      String(l.auditCode || l.id)
    );
    ops.push({
      collection: 'sequences',
      id: 'reportSequences',
      data: {
        nextTemplateId: repSnap.nextTemplateId,
        nextScheduleId: repSnap.nextScheduleId,
        nextRunId: repSnap.nextRunId,
        nextArchiveId: repSnap.nextArchiveId,
        nextAuditId: repSnap.nextAuditId,
      },
    });
  }

  // 8. Phase 08 Security, Tamper Audit, Devices, Soft-Delete Recovery, Encrypted Backups
  if (include('phase08')) {
    const p8 = stores.phase08Store;
    const p8Snap = p8.exportSnapshot();
    collectArrayDocs(ops, 'auditLogs', p8.tamperAuditLogs, (a) =>
      String(a.auditUuid || a.id)
    );
    collectArrayDocs(
      ops,
      'registeredDevices',
      Array.from(p8.registeredDevices.values()),
      (d) => `${String(d.userId)}_${String(d.deviceId)}`
    );
    collectArrayDocs(ops, 'deletedRecords', p8.deletedRecords, (r) => String(r.deletionCode));
    collectArrayDocs(ops, 'securityAlerts', p8.securityAlerts, (a) => String(a.alertCode));
    collectArrayDocs(ops, 'securityIncidents', p8.securityIncidents, (i) =>
      String(i.incidentCode)
    );
    collectArrayDocs(ops, 'systemBackups', p8.backupHistory, (b) => String(b.backupCode));
    collectArrayDocs(ops, 'systemRestoreHistory', p8.restoreHistory, (r) =>
      String(r.restoreCode)
    );
    for (const [k, v] of p8Snap.encryptedBackupPayloads) {
      const blobOps = buildChunkedBlobOps({
        parentCollection: 'phase08_backup_bundles',
        chunkCollection: 'phase08_backup_bundle_chunks',
        parentId: k,
        idFieldName: 'backupCode',
        blobFieldName: 'serializedBundle',
        rawKey: k,
        payload: v,
        maxTotalBytes: 25_000_000,
        anchor: stores,
      });
      ops.push(...blobOps);
    }
    pushShardedBundleOps(ops, {
      manifestCollection: 'systemSecurityConfig',
      manifestId: 'phase08CoreConfig',
      shardCollection: 'systemSecurityChunks',
      anchor: stores,
      bundle: {
        settings: p8Snap.settings,
        keyRing: p8Snap.keyRing,
        otpLogs: p8Snap.otpLogs,
        passwordHistory: p8Snap.passwordHistory,
        customRoles: p8Snap.customRoles,
        permissionGroups: p8Snap.permissionGroups,
        temporaryPermissions: p8Snap.temporaryPermissions,
        permissionChangeRequests: p8Snap.permissionChangeRequests,
        lastAuditHash: p8Snap.lastAuditHash,
        backupSchedules: p8Snap.backupSchedules,
        storageLocations: p8Snap.storageLocations,
        backupIntegrityLogs: p8Snap.backupIntegrityLogs,
        dataRecoveryLogs: p8Snap.dataRecoveryLogs,
        adminSecurityNotifications: p8Snap.adminSecurityNotifications,
        cloudCredentialSealed: p8Snap.cloudCredentialSealed,
        nextSeq: p8Snap.nextSeq,
        backupVersionCounter: p8Snap.backupVersionCounter,
      },
    });
  }

  // 9. Phase 09 QA & Release Gate
  if (include('qa')) {
    const qa = stores.qaStore;
    const qaSnap = qa.exportSnapshot();
    collectArrayDocs(ops, 'qaTestCases', qa.testCases, (c) => String(c.caseCode));
    collectArrayDocs(ops, 'qaExecutions', qa.executions, (e) =>
      String(e.executionCode)
    );
    collectArrayDocs(ops, 'qaBugs', qa.bugs, (b) => String(b.bugCode));
    collectArrayDocs(ops, 'qaReconciliations', qa.financialReconciliations, (r) =>
      String(r.reconciliationCode)
    );
    collectArrayDocs(ops, 'qaBackupDrills', qa.backupDrills, (d) => String(d.drillCode));
    collectArrayDocs(ops, 'qaUatSessions', qa.uatSessions, (u) => String(u.uatCode));
    collectArrayDocs(ops, 'qaReleases', qa.releaseHistory, (r) => String(r.releaseCode));
    pushShardedBundleOps(ops, {
      manifestCollection: 'qaRegistryShards',
      manifestId: 'qaRegistryState',
      shardCollection: 'qaRegistryShards',
      anchor: stores,
      bundle: {
        environments: qaSnap.environments,
        suites: qaSnap.suites,
        results: qaSnap.results,
        securityFindings: qaSnap.securityFindings,
        performanceResults: qaSnap.performanceResults,
        regressionRuns: qaSnap.regressionRuns,
        browserMatrix: qaSnap.browserMatrix,
        attachments: qaSnap.attachments,
        latestApproval: qaSnap.latestApproval,
        bugNotifications: qaSnap.bugNotifications,
        nextSeq: qaSnap.nextSeq,
      },
    });
  }

  return ops;
}

// Uncapped entity collections owned exclusively by the listed domain so hard-deletes stay synced
const DOMAIN_SYNCED_COLLECTIONS: Record<Exclude<RepoDomain, 'all'>, string[]> = {
  security: ['departments', 'managerServiceAssignments', 'staffServiceRequests', 'staffServicePermissions'],
  phase03: ['serviceRates', 'branches', 'counters', 'settingsProposals', 'dailyCashClosings'],
  erp: [
    'erp_customer_tombstones',
    'deleted_services',
    'serviceCategories',
    'serviceSubcategories',
    'services',
    'applications',
    'deliveryRecords',
    'payments',
    'receipts',
    'invoices',
    'refunds',
    'expenses',
    'income',
    'feedbacks',
  ],
  appointments: ['appointments'],
  rewards: ['rewardScratchCards', 'rewardReferralEarnings', 'rewardLedger', 'rewardAuditLogs'],
  csc: ['cscCustomCategories', 'cscServiceOverrides', 'pvcOrders', 'wholesaleShops', 'cscOrders', 'cscGrievances', 'cscDocuments'],
  annapurna: ['annapurnaCases'],
  finance: [
    'financeVouchers',
    'financePeriods',
    'pnbCspLedger',
    'financeSuppliers',
    'financeSupplierBills',
    'financeBankStatements',
    'financeVaultDocs',
    'financeTasks',
    'financeFraudAlerts',
    'employees',
    'attendance',
    'payrollRuns',
    'products',
  ],
  reports: ['reportTemplates', 'reportArchives', 'reportArchiveBlobs', 'reportArchiveBlobChunks', 'reportSchedules'],
  phase08: ['registeredDevices', 'deletedRecords', 'securityAlerts', 'securityIncidents', 'systemBackups'],
  qa: ['qaTestCases', 'qaBugs', 'qaReconciliations', 'qaBackupDrills', 'qaUatSessions', 'qaReleases'],
};

export async function commitDomainToFirestore(
  domain: RepoDomain,
  stores: StoreBundle,
  opts?: { forceFull?: boolean; skipAutoCompensate?: boolean }
): Promise<number> {
  if (!isFirebaseAdminActive()) {
    if (isAuthoritativeFirestoreRequired()) {
      throw buildAuthoritativeAuthPersistenceError(`commit/${domain}`);
    }
    return 0;
  }

  clearLastMultiBatchFailure(stores);
  const firestore = await requireAdminFirestore(`commit/${domain}`);
  getPendingShardedManifestMetaMap(stores).clear();
  getPendingBlobManifestMetaMap(stores).clear();
  const ops = buildDomainOps(domain, stores);
  const hashMap = getHashMap(stores);
  const rawSigMap = getRawSigMap(stores);
  const colIdMap = getCollectionIdMap(stores);

  // Detect hard-deletes and cold-start safety using hydratedAnchors:
  // if this StoreBundle has NOT completed full cloud hydration (e.g. an auth route
  // running on a cold instance), skip aggregate/seeded/config docs so default
  // constructor values never overwrite real Firestore state.
  const isHydrated = hydratedAnchors.has(stores);
  const UNHYDRATED_SKIP_COLS = new Set<string>([
    'departments',
    'sequences',
    'systemSecurityConfig',
    'systemSecurityChunks',
    'systemSecurity',
    'managerServiceAssignments',
    'staffServiceRequests',
    'staffServicePermissions',
    'deletedRecords',
    'securityIncidents',
    'systemBackups',
    'systemRestoreHistory',
    'phase08_backup_bundles',
    'phase08_backup_bundle_chunks',
  ]);

  const APPEND_ONLY_DEFERRED_COLS = new Set<string>([
    'reportArchiveBlobs',
    'reportArchiveBlobChunks',
    'phase08_backup_bundles',
    'phase08_backup_bundle_chunks',
  ]);

  const skippedDeferredCols = deferredCollectionsSkipped.get(stores);
  const changedOps: PendingDocOp[] = [];
  const nextHashes = new Map<string, string>();
  const nextRawSigs = new Map<string, string | null>();
  const currentIdsByCol = new Map<string, Set<string>>();
  const curCscCustIds = new Set<string>();
  const emittedManifestKeys = new Set<string>();
  const emittedBlobKeys = new Set<string>();
  const pendingManifestMetaAll = getPendingShardedManifestMetaMap(stores);
  const pendingBlobMetaAll = getPendingBlobManifestMetaMap(stores);

  for (const op of ops) {
    if (domain !== 'all' && (op.collection === 'auth_users' || op.collection === 'auth_sessions')) {
      continue;
    }
    if (!isHydrated && UNHYDRATED_SKIP_COLS.has(op.collection)) {
      continue;
    }
    if (
      !opts?.forceFull &&
      skippedDeferredCols?.has(op.collection) &&
      !APPEND_ONLY_DEFERRED_COLS.has(op.collection)
    ) {
      continue;
    }
    const cleanId = sanitizeKey(op.id);
    if (!cleanId) continue;
    recordCommittedId(currentIdsByCol, op.collection, cleanId);
    if (op.collection === 'erp_customers' && !op.delete && op.data?._cscExtended === true) {
      curCscCustIds.add(cleanId);
    }
    const key = makeDocKey(op.collection, cleanId);
    if (!op.delete && !opts?.forceFull) {
      const prevRawSig = rawSigMap.get(key);
      if (prevRawSig !== undefined) {
        const curRawSig = computeRawJsonFastSig(op.data ?? {});
        if (curRawSig !== null && curRawSig === prevRawSig) {
          const prevHash = hashMap.get(key);
          if (prevHash !== undefined) {
            nextHashes.set(key, prevHash);
            nextRawSigs.set(key, prevRawSig);
            continue;
          }
        }
      }
    }
    const payload = op.delete ? { __deleted: true } : op.data ?? {};
    const { hash, isPlainJson } = stableHashWithPlainCheck(payload);
    nextHashes.set(key, hash);
    if (!op.delete && isPlainJson) {
      nextRawSigs.set(key, computeRawJsonFastSig(op.data ?? {}));
    } else {
      nextRawSigs.set(key, null);
    }
    if (opts?.forceFull || hashMap.get(key) !== hash) {
      changedOps.push(
        op.delete
          ? op
          : { ...op, data: stripUndefinedDeep(op.data ?? {}) as Record<string, unknown> }
      );
      if (pendingManifestMetaAll.has(key)) {
        emittedManifestKeys.add(key);
      }
      if (pendingBlobMetaAll.has(key)) {
        emittedBlobKeys.add(key);
      }
    }
  }
  const activeDomains: Array<Exclude<RepoDomain, 'all'>> =
    domain === 'all'
      ? (Object.keys(DOMAIN_SYNCED_COLLECTIONS) as Array<Exclude<RepoDomain, 'all'>>)
      : [domain];
  const deletedKeys: Array<{ col: string; id: string; key: string }> = [];

  if (isHydrated) {
    for (const dom of activeDomains) {
      for (const col of DOMAIN_SYNCED_COLLECTIONS[dom] ?? []) {
        const prevSet = colIdMap.get(col);
        if (!prevSet) continue;
        const curSet = currentIdsByCol.get(col) ?? new Set<string>();
        for (const prevId of prevSet) {
          if (!curSet.has(prevId)) {
            changedOps.push({ collection: col, id: prevId, delete: true });
            deletedKeys.push({ col, id: prevId, key: makeDocKey(col, prevId) });
          }
        }
      }
    }
  }
  const cscCustIds = getCscCustomerIdSet(stores);
  const quarantinedErpCustIds =
    quarantinedDocIdsByAnchor.get(stores)?.get('erp_customers') ?? new Set<string>();

  // Scoped cleanup for shared collections (also gated on full hydration; never delete quarantined docs)
  if (isHydrated && (domain === 'all' || domain === 'erp' || domain === 'csc')) {
    const prevCusts = colIdMap.get('erp_customers');
    const curCusts = currentIdsByCol.get('erp_customers') ?? new Set<string>();
    if (prevCusts) {
      for (const prevId of prevCusts) {
        if (quarantinedErpCustIds.has(prevId)) continue;
        const isCscCust = cscCustIds.has(prevId);
        const matchesScope =
          domain === 'all' ||
          (domain === 'erp' && !isCscCust) ||
          (domain === 'csc' && isCscCust);
        if (matchesScope && !curCusts.has(prevId)) {
          changedOps.push({ collection: 'erp_customers', id: prevId, delete: true });
          deletedKeys.push({ col: 'erp_customers', id: prevId, key: makeDocKey('erp_customers', prevId) });
        }
      }
    }
  }
  if (isHydrated && domain === 'all') {
    for (const sharedCol of ['uploadedDocuments', 'notifications']) {
      const prevDocs = colIdMap.get(sharedCol);
      const curDocs = currentIdsByCol.get(sharedCol) ?? new Set<string>();
      if (prevDocs) {
        for (const prevId of prevDocs) {
          if (!curDocs.has(prevId)) {
            changedOps.push({ collection: sharedCol, id: prevId, delete: true });
            deletedKeys.push({ col: sharedCol, id: prevId, key: makeDocKey(sharedCol, prevId) });
          }
        }
      }
    }
  }
  if (isHydrated && (domain === 'all' || domain === 'csc')) {
    const prevSlabs = colIdMap.get('pvcSlabs');
    const curSlabs = currentIdsByCol.get('pvcSlabs') ?? new Set<string>();
    if (prevSlabs) {
      for (const prevId of prevSlabs) {
        if (!curSlabs.has(prevId)) {
          changedOps.push({ collection: 'pvcSlabs', id: prevId, delete: true });
          deletedKeys.push({ col: 'pvcSlabs', id: prevId, key: makeDocKey('pvcSlabs', prevId) });
        }
      }
    }
  }
  if (isHydrated && (domain === 'all' || domain === 'finance')) {
    const prevAccts = colIdMap.get('financeAccounts');
    const curAccts = currentIdsByCol.get('financeAccounts') ?? new Set<string>();
    if (prevAccts) {
      for (const prevId of prevAccts) {
        if (prevId !== 'FIN_CONFIG_BUNDLE' && !curAccts.has(prevId)) {
          changedOps.push({ collection: 'financeAccounts', id: prevId, delete: true });
          deletedKeys.push({ col: 'financeAccounts', id: prevId, key: makeDocKey('financeAccounts', prevId) });
        }
      }
    }
  }

  if (changedOps.length === 0) {
    pendingManifestMetaAll.clear();
    pendingBlobMetaAll.clear();
    return 0;
  }

  // Stage superseded shard/chunk deletions BEFORE mutating committed maps, and execute them ONLY
  // AFTER flushOpsInBatches succeeds so old-generation shards remain intact until the new manifest commits.
  const committedManifestMeta = getShardedManifestMetaMap(stores);
  const committedBlobMeta = getBlobManifestMetaMap(stores);
  const shardOwnerMap = getShardOwnerMap(stores);
  const postCommitCleanupOps: PendingDocOp[] = [];
  const queuedCleanupKeys = new Set<string>();

  const queueCleanupOp = (collection: string, rawId: string) => {
    const cleanId = sanitizeKey(rawId);
    if (!cleanId) return;
    const ck = makeDocKey(collection, cleanId);
    if (queuedCleanupKeys.has(ck)) return;
    queuedCleanupKeys.add(ck);
    postCommitCleanupOps.push({ collection, id: cleanId, delete: true });
  };

  for (const mk of emittedManifestKeys) {
    const nextMeta = pendingManifestMetaAll.get(mk);
    if (!nextMeta) continue;
    const prevMeta = committedManifestMeta.get(mk);
    const activeSet = new Set(nextMeta.allShardIds.map((s) => sanitizeKey(s)));
    for (const prevShardId of prevMeta?.allShardIds ?? []) {
      const cleanSid = sanitizeKey(prevShardId);
      if (cleanSid && !activeSet.has(cleanSid)) {
        queueCleanupOp(nextMeta.shardCollection, cleanSid);
      }
    }
    const knownColIds = colIdMap.get(nextMeta.shardCollection);
    if (knownColIds) {
      const cleanManifestId = sanitizeKey(nextMeta.manifestId);
      for (const knownId of knownColIds) {
        if (knownId === cleanManifestId || activeSet.has(knownId)) continue;
        const owner = shardOwnerMap.get(makeDocKey(nextMeta.shardCollection, knownId));
        const belongsToManifest =
          owner === nextMeta.manifestId || knownId.startsWith(`${nextMeta.manifestId}__`);
        if (belongsToManifest) {
          queueCleanupOp(nextMeta.shardCollection, knownId);
        }
      }
    }
  }

  for (const bk of emittedBlobKeys) {
    const nextBlob = pendingBlobMetaAll.get(bk);
    if (!nextBlob) continue;
    const prevBlob = committedBlobMeta.get(bk);
    const activeSet = new Set(nextBlob.chunkIds.map((s) => sanitizeKey(s)));
    for (const prevCid of prevBlob?.chunkIds ?? []) {
      const cleanCid = sanitizeKey(prevCid);
      if (cleanCid && !activeSet.has(cleanCid)) {
        queueCleanupOp(nextBlob.chunkCollection, cleanCid);
      }
    }
    const knownChunkIds = colIdMap.get(nextBlob.chunkCollection);
    if (knownChunkIds) {
      for (const knownCid of knownChunkIds) {
        if (activeSet.has(knownCid)) continue;
        const owner = shardOwnerMap.get(makeDocKey(nextBlob.chunkCollection, knownCid));
        const belongsToBlob =
          owner === nextBlob.safeParent || knownCid.startsWith(`${nextBlob.safeParent}__`);
        if (belongsToBlob) {
          queueCleanupOp(nextBlob.chunkCollection, knownCid);
        }
      }
    }
  }

  await flushOpsInBatches(firestore, changedOps, `commitDomain(${domain})`, {
    stores,
    domain,
    skipAutoCompensate: opts?.skipAutoCompensate,
  });

  for (const mk of emittedManifestKeys) {
    const mv = pendingManifestMetaAll.get(mk);
    if (mv) {
      committedManifestMeta.set(mk, mv);
      for (const sid of mv.allShardIds) {
        shardOwnerMap.set(makeDocKey(mv.shardCollection, sid), mv.manifestId);
      }
    }
  }
  pendingManifestMetaAll.clear();

  for (const bk of emittedBlobKeys) {
    const bv = pendingBlobMetaAll.get(bk);
    if (bv) {
      committedBlobMeta.set(bk, bv);
      for (const cid of bv.chunkIds) {
        shardOwnerMap.set(makeDocKey(bv.chunkCollection, cid), bv.safeParent);
      }
    }
  }
  pendingBlobMetaAll.clear();

  for (const [k, h] of nextHashes.entries()) {
    hashMap.set(k, h);
  }
  for (const [k, s] of nextRawSigs.entries()) {
    if (s !== null) {
      rawSigMap.set(k, s);
    } else {
      rawSigMap.delete(k);
    }
  }
  for (const [col, ids] of currentIdsByCol.entries()) {
    if (col === 'erp_customers') {
      if (domain === 'all') {
        for (const qId of quarantinedErpCustIds) ids.add(qId);
        colIdMap.set(col, ids);
        cscCustIds.clear();
        for (const id of curCscCustIds) cscCustIds.add(id);
      } else {
        const existing = colIdMap.get('erp_customers') ?? new Set<string>();
        for (const prevId of Array.from(existing)) {
          if (quarantinedErpCustIds.has(prevId)) continue;
          const isCscCust = cscCustIds.has(prevId);
          if (domain === 'erp' && !isCscCust) existing.delete(prevId);
          if (domain === 'csc' && isCscCust) existing.delete(prevId);
        }
        for (const id of ids) existing.add(id);
        for (const qId of quarantinedErpCustIds) existing.add(qId);
        colIdMap.set('erp_customers', existing);
        if (domain === 'csc') {
          cscCustIds.clear();
          for (const id of curCscCustIds) cscCustIds.add(id);
        }
      }
    } else if (
      col === 'masterSettingsShards' ||
      col === 'financeConfigChunks' ||
      col === 'systemSecurityChunks' ||
      col === 'qaRegistryShards' ||
      col === 'reportArchiveBlobChunks' ||
      col === 'phase08_backup_bundle_chunks'
    ) {
      // Preserve sibling manifests' shard IDs inside shared shard collections
      const existing = colIdMap.get(col) ?? new Set<string>();
      for (const id of ids) existing.add(id);
      colIdMap.set(col, existing);
    } else {
      colIdMap.set(col, ids);
    }
  }
  for (const d of deletedKeys) {
    hashMap.delete(d.key);
    rawSigMap.delete(d.key);
    colIdMap.get(d.col)?.delete(d.id);
    if (d.col === 'erp_customers') {
      cscCustIds.delete(d.id);
    }
  }

  // Delete superseded old-generation / legacy shards ONLY AFTER the new manifest commit succeeded.
  if (postCommitCleanupOps.length > 0) {
    try {
      await cleanupSupersededShards(firestore, postCommitCleanupOps, `cleanupShards(${domain})`);
      for (const delOp of postCommitCleanupOps) {
        const dKey = makeDocKey(delOp.collection, delOp.id);
        hashMap.delete(dKey);
        rawSigMap.delete(dKey);
        colIdMap.get(delOp.collection)?.delete(delOp.id);
        shardOwnerMap.delete(dKey);
      }
    } catch (cleanupErr) {
      console.warn(
        `[FirestoreRepo ShardCleanup Warning][${domain}] Superseded shard cleanup deferred:`,
        cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
      );
    }
  }

  const cacheState = getInternalCacheConsistency(stores);
  cacheState.cacheGeneration += 1;
  cacheState.lastCommittedAt = new Date().toISOString();
  return changedOps.length;
}

export async function cleanupSupersededShards(
  firestore: Firestore,
  cleanupOps: PendingDocOp[],
  context = 'cleanupSupersededShards'
): Promise<number> {
  if (!cleanupOps || cleanupOps.length === 0) return 0;
  let deleted = 0;
  for (let i = 0; i < cleanupOps.length; i += MAX_BATCH_OPS) {
    const slice = cleanupOps.slice(i, i + MAX_BATCH_OPS);
    await assertRequiredAdminFirestoreWrite(`${context}[${i}:${i + slice.length}]`, () =>
      writeOpsSliceBatch(firestore, slice)
    );
    deleted += slice.length;
  }
  return deleted;
}

export async function commitErpCustomerRecord(
  customer: ErpCustomer,
  opts?: { expectedRev?: number; actorUserId?: string }
): Promise<ErpCustomer & { _rev: number }> {
  const saved = await upsertEntityWithRevision(
    'erp_customers',
    customer.customerId,
    customer as unknown as Record<string, unknown>,
    opts
  );
  return saved as unknown as ErpCustomer & { _rev: number };
}

export async function persistServiceDeletionTombstones(
  serviceId: string,
  serviceCode: string,
  serviceName?: string
): Promise<void> {
  await syncDeletedServiceToFirebase(serviceId, serviceCode, serviceName);
}

export async function removeServiceDeletionTombstones(
  serviceId: string,
  serviceCode: string
): Promise<void> {
  await deleteDeletedServiceFromFirebase(serviceId, serviceCode);
}

export const DEFAULT_COLLECTION_PAGE_SIZE = 500;
const EAGER_HYDRATION_CONCURRENCY = 16;
const LAZY_HYDRATION_CONCURRENCY = 6;

export interface PaginatedCollectionReadOptions {
  pageSize?: number;
  maxDocs?: number;
}

export interface PaginatedCollectionReadResult {
  docs: Array<{ id: string; data: Record<string, unknown> }>;
  pagesRead: number;
  usedPagination: boolean;
  deduplicatedCount: number;
}

interface FirestoreDocSnapshotLike {
  id: string;
  data: () => Record<string, unknown> | undefined;
}

interface FirestoreQuerySnapshotLike {
  docs?: FirestoreDocSnapshotLike[];
  forEach: (cb: (d: FirestoreDocSnapshotLike) => void) => void;
}

interface FirestoreQueryLike {
  orderBy?: (field: string) => FirestoreQueryLike;
  startAfter?: (cursor: unknown) => FirestoreQueryLike;
  limit?: (n: number) => FirestoreQueryLike;
  get: () => Promise<FirestoreQuerySnapshotLike>;
}

function extractSnapshotDocs(
  snap: FirestoreQuerySnapshotLike
): Array<{ id: string; data: Record<string, unknown>; raw: FirestoreDocSnapshotLike }> {
  const out: Array<{ id: string; data: Record<string, unknown>; raw: FirestoreDocSnapshotLike }> =
    [];
  if (Array.isArray(snap?.docs)) {
    for (const d of snap.docs) {
      out.push({
        id: d.id,
        data: (d.data() || {}) as Record<string, unknown>,
        raw: d,
      });
    }
    return out;
  }
  snap.forEach((d) => {
    out.push({
      id: d.id,
      data: (d.data() || {}) as Record<string, unknown>,
      raw: d,
    });
  });
  return out;
}

export async function readCollectionDocsPaginated(
  firestore: Firestore,
  collection: string,
  opts?: PaginatedCollectionReadOptions
): Promise<PaginatedCollectionReadResult> {
  const pageSize =
    typeof opts?.pageSize === 'number' && Number.isFinite(opts.pageSize) && opts.pageSize > 0
      ? Math.max(1, Math.min(2000, Math.floor(opts.pageSize)))
      : DEFAULT_COLLECTION_PAGE_SIZE;
  const maxDocs =
    typeof opts?.maxDocs === 'number' && Number.isFinite(opts.maxDocs) && opts.maxDocs > 0
      ? Math.floor(opts.maxDocs)
      : undefined;

  const colRef = firestore.collection(collection) as unknown as FirestoreQueryLike;
  const canTryOrder = typeof colRef.orderBy === 'function';
  const orderedRef = canTryOrder ? colRef.orderBy!('__name__') : undefined;
  const supportsPagination =
    !!orderedRef &&
    typeof orderedRef.limit === 'function' &&
    typeof orderedRef.startAfter === 'function';

  if (!supportsPagination) {
    const queryRef =
      maxDocs !== undefined && typeof colRef.limit === 'function' ? colRef.limit(maxDocs) : colRef;
    const snap = await runWithReadTimeout(`${collection} (scan)`, () => queryRef.get());
    const rawDocs = extractSnapshotDocs(snap);
    const seen = new Set<string>();
    const list: Array<{ id: string; data: Record<string, unknown> }> = [];
    let deduplicatedCount = 0;
    for (const d of rawDocs) {
      if (seen.has(d.id)) {
        deduplicatedCount++;
        continue;
      }
      seen.add(d.id);
      list.push({ id: d.id, data: d.data });
      if (maxDocs !== undefined && list.length >= maxDocs) break;
    }
    return {
      docs: list,
      pagesRead: 1,
      usedPagination: false,
      deduplicatedCount,
    };
  }

  const seen = new Set<string>();
  const list: Array<{ id: string; data: Record<string, unknown> }> = [];
  let pagesRead = 0;
  let deduplicatedCount = 0;
  let cursor: FirestoreDocSnapshotLike | undefined;
  let prevCursorId: string | undefined;

  while (true) {
    if (maxDocs !== undefined && list.length >= maxDocs) break;
    const requestLimit =
      maxDocs !== undefined ? Math.min(pageSize, maxDocs - list.length) : pageSize;
    if (requestLimit <= 0) break;

    const baseQuery = cursor ? orderedRef!.startAfter!(cursor) : orderedRef!;
    const pageQuery = baseQuery.limit!(requestLimit);
    const pageIndex = pagesRead + 1;
    const snap = await runWithReadTimeout(`${collection} (page ${pageIndex})`, () =>
      pageQuery.get()
    );
    pagesRead = pageIndex;

    const pageDocs = extractSnapshotDocs(snap);
    if (pageDocs.length === 0) break;

    let addedInPage = 0;
    for (const d of pageDocs) {
      if (seen.has(d.id)) {
        deduplicatedCount++;
        continue;
      }
      seen.add(d.id);
      list.push({ id: d.id, data: d.data });
      addedInPage++;
    }

    if (pageDocs.length < requestLimit) break;

    const lastDoc = pageDocs[pageDocs.length - 1];
    if (!lastDoc || (prevCursorId !== undefined && lastDoc.id === prevCursorId) || addedInPage === 0) {
      throw new FirestorePersistenceError(
        `Pagination cursor stalled while reading collection ${collection} on page ${pagesRead}.`,
        503,
        'FIRESTORE_PAGINATION_STALLED'
      );
    }
    cursor = lastDoc.raw;
    prevCursorId = lastDoc.id;
  }

  return {
    docs: list,
    pagesRead,
    usedPagination: true,
    deduplicatedCount,
  };
}

async function readCollectionDocs(
  firestore: Firestore,
  collection: string,
  maxDocs?: number
): Promise<Array<{ id: string; data: Record<string, unknown> }>> {
  const result = await readCollectionDocsPaginated(firestore, collection, { maxDocs });
  return result.docs;
}

export async function hydrateAllStoresFromFirestore(
  stores: StoreBundle,
  opts?: { includeDeferredArchives?: boolean; concurrency?: number; authoritativeCloudOverwrite?: boolean }
): Promise<boolean> {
  if (isTestRuntimeWithoutEmulator()) return false;
  await preloadFirebaseAdminModules();
  if (!isFirebaseAdminActive()) return false;
  const firestore = getFirebaseAdminFirestore();
  if (!firestore) return false;

  const includeDeferredArchives = opts?.includeDeferredArchives !== false;
  const concurrency = Math.max(
    1,
    Math.min(24, Number(opts?.concurrency ?? EAGER_HYDRATION_CONCURRENCY))
  );

  // Detect and recover any interrupted multi-batch Firestore operations before reading domain state.
  let batchRecoveryReport: MultiBatchRecoveryReport = {
    detectedCount: 0,
    recoveredCount: 0,
    recoveredJournals: [],
  };
  try {
    batchRecoveryReport = await recoverInterruptedBatchJournals(firestore, {
      mode: 'rollback',
      stores,
    });
  } catch (err) {
    const formatted = formatAdminFirestoreError(MULTI_BATCH_JOURNAL_COLLECTION, err);
    throw new FirestorePersistenceError(
      `Firestore cold-start hydration aborted while recovering interrupted multi-batch operations: ${formatted.message}`,
      503,
      'FIRESTORE_HYDRATION_FAILED'
    );
  }

  let crossDomainRecoveryReport: CrossDomainRecoveryReport = {
    inspectedCount: 0,
    recoveredCount: 0,
    needsReconciliationCount: 0,
    failedBeforeCommitCount: 0,
    skippedActiveLeaseCount: 0,
    orphanIdempotencyResolvedCount: 0,
    dirtyDomains: [],
    outcomes: [],
  };
  try {
    crossDomainRecoveryReport = await recoverCrossDomainOperations(firestore, { stores });
  } catch (err) {
    const formatted = formatAdminFirestoreError(CROSS_DOMAIN_OPS_COLLECTION, err);
    throw new FirestorePersistenceError(
      `Firestore cold-start hydration aborted while recovering interrupted cross-domain operations: ${formatted.message}`,
      503,
      'FIRESTORE_HYDRATION_FAILED'
    );
  }

  const hashMap = getHashMap(stores);
  const rawSigMap = getRawSigMap(stores);
  const colIdMap = getCollectionIdMap(stores);
  const stagedHashes = new Map<string, string>();
  const stagedRawSigs = new Map<string, string | null>();
  const stagedColIds = new Map<string, Set<string>>();
  let hydratedAny = false;

  const failedCols: Array<{ col: string; message: string }> = [];
  const loadCol = async (col: string) => {
    try {
      const docs = await readCollectionDocs(firestore, col);
      for (const d of docs) {
        const cleanId = sanitizeKey(d.id);
        const key = makeDocKey(col, cleanId);
        const { hash, isPlainJson } = stableHashWithPlainCheck(d.data);
        stagedHashes.set(key, hash);
        stagedRawSigs.set(key, isPlainJson ? computeRawJsonFastSig(d.data) : null);
        // Hydrate receipts & invoices hashes ONLY so unchanged docs are never re-written on cold start,
        // without tracking them in stagedColIds (prevents auto-deleting any legacy/orphan receipt or invoice).
        if (col !== 'receipts' && col !== 'invoices') {
          recordCommittedId(stagedColIds, col, cleanId);
        }
        if (col === 'erp_customer_tombstones' || col === 'deleted_services') {
          const rawDeletedAt = d.data.deletedAt;
          let normalizedDeletedAt = '';
          if (typeof rawDeletedAt === 'string' && rawDeletedAt.trim()) {
            normalizedDeletedAt = rawDeletedAt.trim();
          } else if (rawDeletedAt instanceof Date && Number.isFinite(rawDeletedAt.getTime())) {
            normalizedDeletedAt = rawDeletedAt.toISOString();
          } else if (rawDeletedAt && typeof rawDeletedAt === 'object') {
            const ts = normalizeFirestoreTimestampLike(rawDeletedAt as Record<string, unknown>);
            if (ts) {
              normalizedDeletedAt = new Date(
                ts.seconds * 1000 + Math.floor(ts.nanoseconds / 1_000_000)
              ).toISOString();
            }
          }
          if (normalizedDeletedAt) {
            getTombstoneTimestampMap(stores).set(makeDocKey(col, cleanId), normalizedDeletedAt);
          }
          if (
            col === 'deleted_services' &&
            typeof d.data.serviceCode === 'string' &&
            d.data.serviceCode.trim()
          ) {
            getDeletedServiceCodeMap(stores).set(
              makeDocKey(col, cleanId),
              d.data.serviceCode.trim()
            );
          }
        }
        if (typeof d.data.manifestId === 'string' && d.data.manifestId && d.data.sharded !== true) {
          getShardOwnerMap(stores).set(key, d.data.manifestId);
        } else if (typeof d.data.parentId === 'string' && d.data.parentId && d.data.sharded !== true) {
          getShardOwnerMap(stores).set(key, d.data.parentId);
        }
      }
      if (docs.length > 0) hydratedAny = true;
      return docs;
    } catch (err) {
      const formatted = formatAdminFirestoreError(col, err);
      console.error(`[FirestoreRepo Hydrate Error] ${col}:`, formatted.message);
      failedCols.push({ col, message: formatted.message });
      return [];
    }
  };

  const allCollectionNames = [
    'departments',
    'managerServiceAssignments',
    'staffServiceRequests',
    'staffServicePermissions',
    'serviceApprovalLogs',
    'masterSettings',
    'masterSettingsShards',
    'serviceRates',
    'branches',
    'counters',
    'settingsProposals',
    'dailyCashClosings',
    'uploadedDocuments',
    'sequences',
    'erp_customers',
    'customers',
    'erp_customer_tombstones',
    'serviceCategories',
    'serviceSubcategories',
    'services',
    'deleted_services',
    'applications',
    'deliveryRecords',
    'payments',
    'receipts',
    'invoices',
    'refunds',
    'expenses',
    'income',
    'feedbacks',
    'notifications',
    'appointments',
    'settings',
    'rewardSettings',
    'rewardScratchCards',
    'rewardReferralEarnings',
    'rewardLedger',
    'rewardAuditLogs',
    'cscCustomCategories',
    'cscServiceOverrides',
    'cscRateHistory',
    'pvcSlabs',
    'pvcRateHistory',
    'wholesaleShops',
    'pvcOrders',
    'cscOrders',
    'cscGrievances',
    'cscDocuments',
    'annapurnaCases',
    'financeAccounts',
    'financeConfig',
    'financeConfigChunks',
    'financeVouchers',
    'financePeriods',
    'pnbCspLedger',
    'financeSuppliers',
    'financeSupplierBills',
    'financeBankStatements',
    'financeAssetsLoans',
    'financeVaultDocs',
    'financeTasks',
    'financeFraudAlerts',
    'employees',
    'attendance',
    'payrollRuns',
    'products',
    'reportTemplates',
    'reportArchives',
    'reportArchiveBlobs',
    'reportArchiveBlobChunks',
    'reportSchedules',
    'reportScheduleRuns',
    'reportAuditLogs',
    'auditLogs',
    'registeredDevices',
    'deletedRecords',
    'securityAlerts',
    'securityIncidents',
    'systemBackups',
    'systemRestoreHistory',
    'phase08_backup_bundles',
    'phase08_backup_bundle_chunks',
    'systemSecurity',
    'systemSecurityConfig',
    'systemSecurityChunks',
    'qaTestCases',
    'qaExecutions',
    'qaBugs',
    'qaReconciliations',
    'qaBackupDrills',
    'qaUatSessions',
    'qaReleases',
    'qaRegistry',
    'qaRegistryShards',
    'securityLogs',
    'auth_audit_logs',
  ] as const;

  const activeCollections = includeDeferredArchives
    ? [...allCollectionNames]
    : allCollectionNames.filter((col) => !ALL_DEFERRED_COLLECTIONS.has(col));

  const loadedByCol = new Map<string, Array<{ id: string; data: Record<string, unknown> }>>();
  await mapWithConcurrency(activeCollections, concurrency, async (col) => {
    const docs = await loadCol(col);
    loadedByCol.set(col, docs);
  });

  if (failedCols.length > 0) {
    throw new FirestorePersistenceError(
      `Firestore cold-start hydration aborted due to read failures on ${failedCols.length} collection(s) (${failedCols.slice(0, 5).map((f) => f.col).join(', ')}): ${failedCols[0].message}`,
      503,
      'FIRESTORE_HYDRATION_FAILED'
    );
  }

  const getCol = (col: string) => loadedByCol.get(col) ?? [];
  const departments = getCol('departments');
  const managerAssignments = getCol('managerServiceAssignments');
  const staffRequests = getCol('staffServiceRequests');
  const staffPerms = getCol('staffServicePermissions');
  const serviceApprovalLogs = getCol('serviceApprovalLogs');
  const masterSettingsDocs = getCol('masterSettings');
  const masterSettingsShardDocs = getCol('masterSettingsShards');
  const serviceRates = getCol('serviceRates');
  const branches = getCol('branches');
  const counters = getCol('counters');
  const settingsProposals = getCol('settingsProposals');
  const dailyCashClosings = getCol('dailyCashClosings');
  const uploadedDocs = getCol('uploadedDocuments');
  const sequencesDocs = getCol('sequences');
  const erpCustomers = getCol('erp_customers');
  const legacyCustomers = getCol('customers');
  const custTombstones = getCol('erp_customer_tombstones');
  const serviceCats = getCol('serviceCategories');
  const serviceSubcats = getCol('serviceSubcategories');
  const servicesDocs = getCol('services');
  const deletedServicesDocs = getCol('deleted_services');
  const applicationsDocs = getCol('applications');
  const deliveriesDocs = getCol('deliveryRecords');
  const paymentsDocs = getCol('payments');
  const refundsDocs = getCol('refunds');
  const expensesDocs = getCol('expenses');
  const incomeDocs = getCol('income');
  const feedbacksDocs = getCol('feedbacks');
  const notificationsDocs = getCol('notifications');
  const appointmentsDocs = getCol('appointments');
  const appSettingsDocs = getCol('settings');
  const rewardSettingsDocs = getCol('rewardSettings');
  const rewardCardsDocs = getCol('rewardScratchCards');
  const rewardRefDocs = getCol('rewardReferralEarnings');
  const rewardLedgerDocs = getCol('rewardLedger');
  const rewardAuditDocs = getCol('rewardAuditLogs');
  const cscCatsDocs = getCol('cscCustomCategories');
  const cscSvcsDocs = getCol('cscServiceOverrides');
  const cscRateHistDocs = getCol('cscRateHistory');
  const pvcSlabsDocs = getCol('pvcSlabs');
  const pvcRateHistDocs = getCol('pvcRateHistory');
  const wholesaleDocs = getCol('wholesaleShops');
  const pvcOrdersDocs = getCol('pvcOrders');
  const cscOrdersDocs = getCol('cscOrders');
  const cscGrievancesDocs = getCol('cscGrievances');
  const cscDocsDocs = getCol('cscDocuments');
  const annapurnaDocs = getCol('annapurnaCases');
  const finAcctsDocs = getCol('financeAccounts');
  const finConfigDocs = getCol('financeConfig');
  const finConfigChunkDocs = getCol('financeConfigChunks');
  const finVouchersDocs = getCol('financeVouchers');
  const finPeriodsDocs = getCol('financePeriods');
  const pnbCspDocs = getCol('pnbCspLedger');
  const finSuppliersDocs = getCol('financeSuppliers');
  const finBillsDocs = getCol('financeSupplierBills');
  const finBankDocs = getCol('financeBankStatements');
  const finAssetsLoansDocs = getCol('financeAssetsLoans');
  const finVaultDocs = getCol('financeVaultDocs');
  const finTasksDocs = getCol('financeTasks');
  const finFraudDocs = getCol('financeFraudAlerts');
  const employeesDocs = getCol('employees');
  const attendanceDocs = getCol('attendance');
  const payrollDocs = getCol('payrollRuns');
  const productsDocs = getCol('products');
  const repTemplatesDocs = getCol('reportTemplates');
  const repArchivesDocs = getCol('reportArchives');
  const repBlobsDocs = getCol('reportArchiveBlobs');
  const repBlobChunksDocs = getCol('reportArchiveBlobChunks');
  const repSchedDocs = getCol('reportSchedules');
  const repRunsDocs = getCol('reportScheduleRuns');
  const repAuditDocs = getCol('reportAuditLogs');
  const auditLogsDocs = getCol('auditLogs');
  const regDevicesDocs = getCol('registeredDevices');
  const deletedRecordsDocs = getCol('deletedRecords');
  const secAlertsDocs = getCol('securityAlerts');
  const secIncidentsDocs = getCol('securityIncidents');
  const sysBackupsDocs = getCol('systemBackups');
  const sysRestoreDocs = getCol('systemRestoreHistory');
  const p8BundlesDocs = getCol('phase08_backup_bundles');
  const p8BundleChunksDocs = getCol('phase08_backup_bundle_chunks');
  const sysSecurityDocs = getCol('systemSecurity');
  const sysSecurityConfigDocs = getCol('systemSecurityConfig');
  const sysSecurityChunkDocs = getCol('systemSecurityChunks');
  const qaCasesDocs = getCol('qaTestCases');
  const qaExecDocs = getCol('qaExecutions');
  const qaBugsDocs = getCol('qaBugs');
  const qaReconDocs = getCol('qaReconciliations');
  const qaDrillDocs = getCol('qaBackupDrills');
  const qaUatDocs = getCol('qaUatSessions');
  const qaRelDocs = getCol('qaReleases');
  const qaRegDocs = getCol('qaRegistry');
  const qaRegShardDocs = getCol('qaRegistryShards');
  const securityLogsDocs = getCol('securityLogs');
  const authAuditLogsDocs = getCol('auth_audit_logs');

  for (const [k, h] of stagedHashes.entries()) {
    hashMap.set(k, h);
  }
  for (const [k, s] of stagedRawSigs.entries()) {
    if (s !== null) {
      rawSigMap.set(k, s);
    } else {
      rawSigMap.delete(k);
    }
  }
  for (const [col, ids] of stagedColIds.entries()) {
    colIdMap.set(col, ids);
  }
  if (includeDeferredArchives) {
    deferredCollectionsSkipped.delete(stores);
    hydratedLazyGroups.set(
      stores,
      new Set<LazyHydrationGroup>(['report_blobs', 'backup_bundles', 'qa_registry'])
    );
  } else {
    deferredCollectionsSkipped.set(stores, new Set<string>(ALL_DEFERRED_COLLECTIONS));
    hydratedLazyGroups.set(stores, new Set<LazyHydrationGroup>());
  }
  const cscCustIds = getCscCustomerIdSet(stores);
  cscCustIds.clear();
  const erpCustomerConflicts = new Map<string, { record: ErpCustomer; sourceRank: number }>();
  const cscCustomerConflicts = new Map<
    string,
    { record: Record<string, unknown>; sourceRank: number }
  >();
  const quarantineList: CustomerQuarantineRecord[] = [];
  const quarantinedIdsMap = new Map<string, Set<string>>();

  const processCustomerCollection = (
    docs: Array<{ id: string; data: Record<string, unknown> }>,
    sourceCol: CustomerCollectionSource,
    sourceRank: number
  ) => {
    for (const d of docs) {
      const outcome = classifyAndNormalizeCustomerDoc(d, sourceCol);
      if (outcome.kind === 'QUARANTINE') {
        const cleanDocId = sanitizeKey(d.id);
        if (cleanDocId) {
          let set = quarantinedIdsMap.get(sourceCol);
          if (!set) {
            set = new Set<string>();
            quarantinedIdsMap.set(sourceCol, set);
          }
          set.add(cleanDocId);
        }
        quarantineList.push({
          collection: sourceCol,
          docId: d.id,
          reason: outcome.reason,
          candidateCustomerId: outcome.candidateCustomerId,
          detectedSignals: outcome.detectedSignals,
          rawData: structuredClone(d.data),
          quarantinedAt: new Date().toISOString(),
        });
        console.warn(
          `[FirestoreRepo Customer Quarantine] ${sourceCol}/${d.id}: ${outcome.reason}`
        );
        continue;
      }

      if (outcome.kind === 'CSC') {
        if (sourceCol === 'erp_customers') {
          cscCustIds.add(sanitizeKey(d.id));
        }
        const existingCsc = cscCustomerConflicts.get(outcome.customerId);
        if (!existingCsc) {
          cscCustomerConflicts.set(outcome.customerId, {
            record: outcome.record,
            sourceRank,
          });
        } else {
          cscCustomerConflicts.set(
            outcome.customerId,
            resolveDuplicateCustomerConflict(existingCsc, {
              record: outcome.record,
              sourceRank,
            })
          );
        }
        continue;
      }

      const erpCandidate = outcome.record as unknown as ErpCustomer;
      const existingErp = erpCustomerConflicts.get(outcome.customerId);
      if (!existingErp) {
        erpCustomerConflicts.set(outcome.customerId, {
          record: erpCandidate,
          sourceRank,
        });
      } else {
        erpCustomerConflicts.set(
          outcome.customerId,
          resolveDuplicateCustomerConflict(existingErp, {
            record: erpCandidate,
            sourceRank,
          })
        );
      }
    }
  };

  processCustomerCollection(legacyCustomers, 'customers', 1);
  processCustomerCollection(erpCustomers, 'erp_customers', 2);

  quarantinedCustomerDocs.set(stores, quarantineList);
  quarantinedDocIdsByAnchor.set(stores, quarantinedIdsMap);
  hydratedAnchors.add(stores);

  const masterMap = new Map(
    masterSettingsDocs.map((d) => {
      const { docId: _omitDocId, ...rest } = d.data || {};
      return [d.id, rest];
    })
  );
  const seqMap = new Map(sequencesDocs.map((d) => [d.id, d.data]));

  // Hydrate Security RBAC collections
  if (departments.length > 0) {
    stores.securityStore.departments.splice(
      0,
      stores.securityStore.departments.length,
      ...departments.map((d) => d.data as never)
    );
  }
  if (managerAssignments.length > 0) {
    stores.securityStore.managerServiceAssignments.splice(
      0,
      stores.securityStore.managerServiceAssignments.length,
      ...managerAssignments.map((d) => d.data as never)
    );
  }
  if (staffRequests.length > 0) {
    stores.securityStore.staffServiceRequests.splice(
      0,
      stores.securityStore.staffServiceRequests.length,
      ...staffRequests.map((d) => d.data as never)
    );
  }
  if (staffPerms.length > 0) {
    stores.securityStore.staffServicePermissions.splice(
      0,
      stores.securityStore.staffServicePermissions.length,
      ...staffPerms.map((d) => d.data as never)
    );
  }
  if (serviceApprovalLogs.length > 0) {
    stores.securityStore.serviceApprovalLogs.splice(
      0,
      stores.securityStore.serviceApprovalLogs.length,
      ...serviceApprovalLogs.map((d) => d.data as never)
    );
  }
  const userSeq = seqMap.get('userSequence');
  if (userSeq) {
    stores.securityStore.sequenceService.hydrateState(userSeq as never);
  }
  const secCounters = seqMap.get('securityCounters');
  const hydratedPhase02Notifs = notificationsDocs
    .filter((d) => isPhase02NotificationDoc(d))
    .map((d) => ({
      id: Number(d.data.id ?? 0),
      notificationCode: String(d.data.notificationCode || d.id),
      triggerType: String(d.data.triggerType || ''),
      recipientUserId: String(d.data.recipientUserId || ''),
      title: String(d.data.title || ''),
      message: String(d.data.message || ''),
      severity: (d.data.severity as 'INFO' | 'WARNING' | 'CRITICAL') || 'INFO',
      isRead: Boolean(d.data.isRead),
      ...(d.data.readAt !== undefined ? { readAt: (d.data.readAt as string | null) } : {}),
      createdAt: String(d.data.createdAt || ''),
    }))
    .sort((a, b) => b.id - a.id);
  const secLogMap = new Map<string, SecurityLogRecord>();
  for (const existingLog of stores.securityStore.securityLogs) {
    secLogMap.set(String(existingLog.id), existingLog);
  }
  const hydratedAuditLogs: AuditLogRecord[] = [];
  const hydratedPermHistory: PermissionHistoryRecord[] = [];
  const hydratedRegRequests: RegistrationRequest[] = [];

  for (const d of securityLogsDocs) {
    const raw = d.data as Record<string, unknown>;
    const logId = (raw.id ?? d.id) as SecurityLogRecord['id'];
    if (logId && typeof raw.eventType === 'string') {
      secLogMap.set(String(logId), { ...(raw as unknown as SecurityLogRecord), id: logId });
    }
  }
  for (const d of authAuditLogsDocs) {
    const raw = d.data as Record<string, unknown>;
    if (d.id.startsWith('AUD-') && typeof raw.actionType === 'string') {
      hydratedAuditLogs.push(raw as unknown as AuditLogRecord);
    } else if (d.id.startsWith('PERM-') && typeof raw.targetUserId === 'string') {
      hydratedPermHistory.push(raw as unknown as PermissionHistoryRecord);
    } else if (d.id.startsWith('REG-') && typeof raw.requestId === 'string') {
      hydratedRegRequests.push(raw as unknown as RegistrationRequest);
    } else if (typeof raw.eventType === 'string' && typeof raw.actorUserId === 'string') {
      const logId = (raw.id ?? d.id) as SecurityLogRecord['id'];
      if (logId) {
        secLogMap.set(String(logId), { ...(raw as unknown as SecurityLogRecord), id: logId });
      }
    }
  }
  const mergedSecurityLogs = Array.from(secLogMap.values()).sort((a, b) =>
    String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
  );

  if (
    secCounters ||
    hydratedPhase02Notifs.length > 0 ||
    mergedSecurityLogs.length > 0 ||
    hydratedAuditLogs.length > 0 ||
    hydratedPermHistory.length > 0 ||
    hydratedRegRequests.length > 0
  ) {
    stores.securityStore.hydrateAuthSnapshot({
      ...(secCounters ? { counters: secCounters as ReturnType<SecurityStore['exportAuthSnapshot']>['counters'] } : {}),
      ...(hydratedPhase02Notifs.length > 0 ? { phase02Notifications: hydratedPhase02Notifs } : {}),
      ...(mergedSecurityLogs.length > 0 ? { securityLogs: mergedSecurityLogs } : {}),
      ...(hydratedAuditLogs.length > 0 ? { auditLogs: hydratedAuditLogs } : {}),
      ...(hydratedPermHistory.length > 0 ? { permissionHistory: hydratedPermHistory } : {}),
      ...(hydratedRegRequests.length > 0 ? { registrationRequests: hydratedRegRequests } : {}),
    });
  }
  await hydrateAuthStateFromFirebase(stores.securityStore);

  // Hydrate Phase 03
  const docSeq = seqMap.get('docSequence');
  if (docSeq) {
    stores.phase03Store.docSequence.hydrateState(docSeq as never);
  }
  const p3Counters = seqMap.get('phase03Counters') as
    | {
        nextHistoryId?: number;
        nextProposalNum?: number;
        nextRateId?: number;
        nextBackupId?: number;
        nextClosingId?: number;
        blockMunicipalityNextSeq?: number;
        lastSuccessfulBackupAt?: string | null;
      }
    | undefined;
  const p3UploadedDocs = uploadedDocs
    .filter((d) => isPhase03UploadedDoc(d))
    .map((d) => {
      const copy = { ...d.data };
      delete copy._phase03VaultDoc;
      return copy as never;
    });
  const syncRetriedBundleToStage = (
    manifestCollection: string,
    manifestId: string,
    shardCollection: string,
    res: {
      manifestDoc?: Record<string, unknown>;
      shardDocs: Array<{ id: string; data: Record<string, unknown> }>;
      attempts: number;
    }
  ) => {
    if (res.attempts <= 1) return;
    if (res.manifestDoc) {
      const mKey = makeDocKey(manifestCollection, sanitizeKey(manifestId));
      const { hash, isPlainJson } = stableHashWithPlainCheck(res.manifestDoc);
      stagedHashes.set(mKey, hash);
      stagedRawSigs.set(mKey, isPlainJson ? computeRawJsonFastSig(res.manifestDoc) : null);
      recordCommittedId(stagedColIds, manifestCollection, sanitizeKey(manifestId));
    }
    for (const sd of res.shardDocs) {
      const cleanSid = sanitizeKey(sd.id);
      const sKey = makeDocKey(shardCollection, cleanSid);
      const { hash, isPlainJson } = stableHashWithPlainCheck(sd.data);
      stagedHashes.set(sKey, hash);
      stagedRawSigs.set(sKey, isPlainJson ? computeRawJsonFastSig(sd.data) : null);
      recordCommittedId(stagedColIds, shardCollection, cleanSid);
      getShardOwnerMap(stores).set(sKey, manifestId);
    }
  };
  const syncRetriedBlobToStage = (
    parentCollection: string,
    chunkCollection: string,
    parentId: string,
    res: {
      manifest: Record<string, unknown>;
      fetchedChunkDocs: Array<{ id: string; data: Record<string, unknown> }>;
      attempts: number;
    }
  ) => {
    if (res.attempts <= 1) return;
    const cleanParent = sanitizeKey(parentId);
    const pKey = makeDocKey(parentCollection, cleanParent);
    const { hash: mHash, isPlainJson: mPlain } = stableHashWithPlainCheck(res.manifest);
    stagedHashes.set(pKey, mHash);
    stagedRawSigs.set(pKey, mPlain ? computeRawJsonFastSig(res.manifest) : null);
    recordCommittedId(stagedColIds, parentCollection, cleanParent);
    for (const cd of res.fetchedChunkDocs) {
      const cleanCid = sanitizeKey(cd.id);
      const cKey = makeDocKey(chunkCollection, cleanCid);
      const { hash, isPlainJson } = stableHashWithPlainCheck(cd.data);
      stagedHashes.set(cKey, hash);
      stagedRawSigs.set(cKey, isPlainJson ? computeRawJsonFastSig(cd.data) : null);
      recordCommittedId(stagedColIds, chunkCollection, cleanCid);
      getShardOwnerMap(stores).set(cKey, cleanParent);
    }
  };

  const settingsHistoryRes = await reconstructShardedBundleFromFirestoreWithRetry({
    firestore,
    manifestCollection: 'masterSettings',
    manifestId: 'settingsHistory',
    shardCollection: 'masterSettingsShards',
    initialManifestDoc: masterMap.get('settingsHistory'),
    initialShardDocs: masterSettingsShardDocs,
  });
  syncRetriedBundleToStage('masterSettings', 'settingsHistory', 'masterSettingsShards', settingsHistoryRes);
  recordHydratedShardedManifestMeta(
    stores,
    'masterSettings',
    'settingsHistory',
    settingsHistoryRes.manifestDoc,
    settingsHistoryRes.bundle
  );

  const bmAuditLogsRes = await reconstructShardedBundleFromFirestoreWithRetry({
    firestore,
    manifestCollection: 'masterSettings',
    manifestId: 'blockMunicipalityAuditLogs',
    shardCollection: 'masterSettingsShards',
    initialManifestDoc: masterMap.get('blockMunicipalityAuditLogs'),
    initialShardDocs: masterSettingsShardDocs,
  });
  syncRetriedBundleToStage('masterSettings', 'blockMunicipalityAuditLogs', 'masterSettingsShards', bmAuditLogsRes);
  recordHydratedShardedManifestMeta(
    stores,
    'masterSettings',
    'blockMunicipalityAuditLogs',
    bmAuditLogsRes.manifestDoc,
    bmAuditLogsRes.bundle
  );

  const completedRateSnapsRes = await reconstructShardedBundleFromFirestoreWithRetry({
    firestore,
    manifestCollection: 'masterSettings',
    manifestId: 'completedRateSnapshots',
    shardCollection: 'masterSettingsShards',
    initialManifestDoc: masterMap.get('completedRateSnapshots'),
    initialShardDocs: masterSettingsShardDocs,
  });
  syncRetriedBundleToStage('masterSettings', 'completedRateSnapshots', 'masterSettingsShards', completedRateSnapsRes);
  recordHydratedShardedManifestMeta(
    stores,
    'masterSettings',
    'completedRateSnapshots',
    completedRateSnapsRes.manifestDoc,
    completedRateSnapsRes.bundle
  );

  const bmMasterDoc = masterMap.get('blockMunicipalityMaster') as
    | { items?: unknown[]; seeded?: boolean; nextSeq?: number }
    | undefined;
  stores.phase03Store.hydrateSnapshot({
    ...(masterMap.get('companyProfile') ? { companyProfile: masterMap.get('companyProfile') as never } : {}),
    ...(masterMap.get('globalConfig') ? { globalConfig: masterMap.get('globalConfig') as never } : {}),
    ...(Array.isArray(masterMap.get('notificationTemplates')?.items)
      ? { notificationTemplates: masterMap.get('notificationTemplates')!.items as never }
      : {}),
    ...(masterMap.get('printSettings') ? { printSettings: masterMap.get('printSettings') as never } : {}),
    ...(Array.isArray(masterMap.get('documentTemplates')?.items)
      ? { documentTemplates: masterMap.get('documentTemplates')!.items as never }
      : {}),
    ...(masterMap.get('paymentQrSettings')
      ? { paymentQrSettings: masterMap.get('paymentQrSettings') as never }
      : {}),
    ...(masterMap.get('securityPolicy') ? { securityPolicy: masterMap.get('securityPolicy') as never } : {}),
    ...(masterMap.get('customerPrivacy') ? { customerPrivacy: masterMap.get('customerPrivacy') as never } : {}),
    ...(masterMap.get('dashboardPreferences')
      ? { dashboardPreferences: masterMap.get('dashboardPreferences') as never }
      : {}),
    ...(masterMap.get('reportSettings') ? { reportSettings: masterMap.get('reportSettings') as never } : {}),
    ...(masterMap.get('appearanceTheme') ? { appearanceTheme: masterMap.get('appearanceTheme') as never } : {}),
    ...(masterMap.get('maintenanceSettings')
      ? { maintenanceSettings: masterMap.get('maintenanceSettings') as never }
      : {}),
    ...(masterMap.get('userLanguagePrefs')?.prefs
      ? { userLanguagePrefs: masterMap.get('userLanguagePrefs')!.prefs as never }
      : {}),
    ...(masterMap.get('userUiPrefs')?.prefs
      ? { userUiPrefs: masterMap.get('userUiPrefs')!.prefs as never }
      : {}),
    ...(Array.isArray(settingsHistoryRes.bundle.items)
      ? { settingsHistory: settingsHistoryRes.bundle.items as never }
      : {}),
    ...(Array.isArray(bmAuditLogsRes.bundle.items)
      ? { blockMunicipalityAuditLogs: bmAuditLogsRes.bundle.items as never }
      : {}),
    ...(Array.isArray(completedRateSnapsRes.bundle.items)
      ? { completedRateSnapshots: completedRateSnapsRes.bundle.items as never }
      : {}),
    ...(Array.isArray(bmMasterDoc?.items)
      ? { blockMunicipalityMaster: bmMasterDoc!.items as never }
      : {}),
    ...(typeof bmMasterDoc?.seeded === 'boolean'
      ? { blockMunicipalityMasterSeeded: bmMasterDoc.seeded }
      : {}),
    ...(typeof bmMasterDoc?.nextSeq === 'number'
      ? { blockMunicipalityNextSeq: bmMasterDoc.nextSeq }
      : {}),
    ...(serviceRates.length > 0 ? { serviceRates: serviceRates.map((d) => d.data as never) } : {}),
    ...(branches.length > 0 ? { branches: branches.map((d) => d.data as never) } : {}),
    ...(counters.length > 0 ? { counters: counters.map((d) => d.data as never) } : {}),
    ...(settingsProposals.length > 0
      ? { settingsProposals: settingsProposals.map((d) => d.data as never) }
      : {}),
    ...(dailyCashClosings.length > 0
      ? { dailyCashClosings: dailyCashClosings.map((d) => d.data as never) }
      : {}),
    ...(p3UploadedDocs.length > 0 ? { uploadedDocuments: p3UploadedDocs } : {}),
    ...(sysBackupsDocs.some((d) => typeof d.data.storageTarget === 'string' && typeof d.data.versionNo !== 'number')
      ? {
          backupLogs: sysBackupsDocs
            .filter((d) => typeof d.data.storageTarget === 'string' && typeof d.data.versionNo !== 'number')
            .map((d) => d.data as never),
        }
      : {}),
    ...(p3Counters ? {
      ...(typeof p3Counters.nextHistoryId === 'number' ? { nextHistoryId: p3Counters.nextHistoryId } : {}),
      ...(typeof p3Counters.nextProposalNum === 'number' ? { nextProposalNum: p3Counters.nextProposalNum } : {}),
      ...(typeof p3Counters.nextRateId === 'number' ? { nextRateId: p3Counters.nextRateId } : {}),
      ...(typeof p3Counters.nextBackupId === 'number' ? { nextBackupId: p3Counters.nextBackupId } : {}),
      ...(typeof p3Counters.nextClosingId === 'number' ? { nextClosingId: p3Counters.nextClosingId } : {}),
      ...(typeof p3Counters.blockMunicipalityNextSeq === 'number' ? { blockMunicipalityNextSeq: p3Counters.blockMunicipalityNextSeq } : {}),
      ...(p3Counters.lastSuccessfulBackupAt !== undefined ? { lastSuccessfulBackupAt: p3Counters.lastSuccessfulBackupAt } : {}),
    } : {}),
  });
  if (masterMap.get('integrationsConfig')) {
    stores.phase03Store.hydrateIntegrationsSnapshot(masterMap.get('integrationsConfig') as never);
  }

  // Hydrate ERP Core + Appointments + Rewards (retry on torn read before controlled self-healing)
  const erpAuxRes = await reconstructShardedBundleFromFirestoreWithRetry({
    firestore,
    manifestCollection: 'masterSettings',
    manifestId: 'erpWorkflowAux',
    shardCollection: 'masterSettingsShards',
    initialManifestDoc: masterMap.get('erpWorkflowAux'),
    initialShardDocs: masterSettingsShardDocs,
    selfHealArraySections: new Set<string>([
      ...SELF_HEAL_TOMBSTONE_SECTIONS,
      ...SELF_HEAL_LOG_SECTIONS,
    ]),
    onArrayCountRepaired: (info) => {
      console.warn(
        `[firestore-shard-self-heal] erpWorkflowAux.${info.sectionKey}: manifest expected ${info.expectedCount}, shards held ${info.rawReconstructedCount}, healed to ${info.actualCount}. No data dropped except exact duplicates.`
      );
    },
  });
  syncRetriedBundleToStage('masterSettings', 'erpWorkflowAux', 'masterSettingsShards', erpAuxRes);
  recordHydratedShardedManifestMeta(
    stores,
    'masterSettings',
    'erpWorkflowAux',
    erpAuxRes.manifestDoc,
    erpAuxRes.bundle,
    { repairedSections: erpAuxRes.repairedSections }
  );
  const erpAux = erpAuxRes.bundle;
  const erpSeq = seqMap.get('erpSequences') ?? {};
  const rawAppSettingsDoc = appSettingsDocs.find((d) => d.id === 'appointmentSettings')?.data;
  const appSettingsDoc = rawAppSettingsDoc
    ? (({ settingKey: _sk, updatedByUid: _ub, createdAt: _ca, ...rest }) => rest)(rawAppSettingsDoc)
    : undefined;
  const appTokenSeq = seqMap.get('appointmentTokenSequences')?.tokens;

  const dedupedErpCustomers = Array.from(erpCustomerConflicts.values()).map((entry) => entry.record);

  const deletedServiceIds = new Set<string>(Array.from(stores.erpStore.deletedServiceIds));
  const deletedServiceCodes = new Set<string>(Array.from(stores.erpStore.deletedServiceCodes));
  const deletedServiceNames = new Set<string>(Array.from(stores.erpStore.deletedServiceNames));
  for (const ds of deletedServicesDocs) {
    if (typeof ds.data.serviceId === 'string') deletedServiceIds.add(ds.data.serviceId);
    if (typeof ds.data.serviceCode === 'string') deletedServiceCodes.add(ds.data.serviceCode);
    if (typeof ds.data.serviceName === 'string') {
      const norm = ds.data.serviceName.trim().replace(/\s+/g, ' ').toLowerCase();
      if (norm) deletedServiceNames.add(norm);
    }
    if (ds.id) deletedServiceIds.add(ds.id);
  }
  if (Array.isArray(erpAux.deletedServiceNames)) {
    for (const n of erpAux.deletedServiceNames) {
      const norm = String(n || '').trim().replace(/\s+/g, ' ').toLowerCase();
      if (norm) deletedServiceNames.add(norm);
    }
  }

  stores.erpStore.hydrateSnapshot({
    ...(dedupedErpCustomers.length > 0 ? { customers: dedupedErpCustomers } : {}),
    ...(custTombstones.length > 0
      ? { deletedCustomerIds: custTombstones.map((d) => String(d.data.customerId || d.id)) }
      : {}),
    ...(serviceCats.length > 0 ? { serviceCategories: serviceCats.map((d) => d.data as never) } : {}),
    ...(serviceSubcats.length > 0
      ? { serviceSubcategories: serviceSubcats.map((d) => d.data as never) }
      : {}),
    ...(servicesDocs.length > 0 ? { services: servicesDocs.map((d) => d.data as never) } : {}),
    deletedServiceIds: Array.from(deletedServiceIds),
    deletedServiceCodes: Array.from(deletedServiceCodes),
    deletedServiceNames: Array.from(deletedServiceNames),
    ...(applicationsDocs.length > 0
      ? { applications: applicationsDocs.map((d) => d.data as never) }
      : {}),
    ...(uploadedDocs.some((d) => Boolean(d.data.fileUuid) && !isPhase03UploadedDoc(d))
      ? {
          documents: uploadedDocs
            .filter((d) => Boolean(d.data.fileUuid) && !isPhase03UploadedDoc(d))
            .map((d) => d.data as never),
        }
      : {}),
    ...(deliveriesDocs.length > 0 ? { deliveries: deliveriesDocs.map((d) => d.data as never) } : {}),
    ...(paymentsDocs.length > 0 ? { payments: paymentsDocs.map((d) => d.data as never) } : {}),
    ...(refundsDocs.length > 0 ? { refunds: refundsDocs.map((d) => d.data as never) } : {}),
    ...(expensesDocs.length > 0 ? { expenses: expensesDocs.map((d) => d.data as never) } : {}),
    ...(incomeDocs.length > 0 ? { incomeVouchers: incomeDocs.map((d) => d.data as never) } : {}),
    ...(feedbacksDocs.length > 0 ? { feedbacks: feedbacksDocs.map((d) => d.data as never) } : {}),
    ...(notificationsDocs.some((d) => !isPhase02NotificationDoc(d) && typeof d.data.id === 'number')
      ? {
          notifications: notificationsDocs
            .filter((d) => !isPhase02NotificationDoc(d) && typeof d.data.id === 'number')
            .map((d) => d.data as never)
            .sort((a: { id: number }, b: { id: number }) => b.id - a.id),
        }
      : {}),
    ...(appointmentsDocs.length > 0
      ? { appointments: appointmentsDocs.map((d) => d.data as never) }
      : {}),
    ...(appSettingsDoc ? { appointmentSettings: appSettingsDoc as never } : {}),
    ...(appTokenSeq ? { appointmentTokenSequences: appTokenSeq as never } : {}),
    ...(rewardSettingsDocs.length > 0
      ? { rewardCampaignSettings: rewardSettingsDocs[0].data as never }
      : {}),
    ...(rewardCardsDocs.length > 0
      ? { scratchCards: rewardCardsDocs.map((d) => d.data as never) }
      : {}),
    ...(rewardRefDocs.length > 0
      ? { referralEarnings: rewardRefDocs.map((d) => d.data as never) }
      : {}),
    ...(rewardLedgerDocs.length > 0
      ? { rewardLedger: rewardLedgerDocs.map((d) => d.data as never) }
      : {}),
    ...(rewardAuditDocs.length > 0
      ? { campaignAuditLogs: rewardAuditDocs.map((d) => d.data as never) }
      : {}),
    ...(Array.isArray(erpAux.referenceFields) ? { referenceFields: erpAux.referenceFields as never } : {}),
    ...(Array.isArray(erpAux.reassignmentRequests)
      ? { reassignmentRequests: erpAux.reassignmentRequests as never }
      : {}),
    ...(Array.isArray(erpAux.followUps) ? { followUps: erpAux.followUps as never } : {}),
    ...(Array.isArray(erpAux.notes) ? { notes: erpAux.notes as never } : {}),
    ...(Array.isArray(erpAux.cancellationRequests)
      ? { cancellationRequests: erpAux.cancellationRequests as never }
      : {}),
    ...(() => {
      const mergedCorrections = new Map<string, Record<string, unknown>>();
      const auxList = Array.isArray(erpAux.paymentCorrections) ? erpAux.paymentCorrections : [];
      for (const item of auxList) {
        if (item && typeof item === 'object' && typeof (item as { correctionId?: unknown }).correctionId === 'string') {
          mergedCorrections.set((item as { correctionId: string }).correctionId, item as Record<string, unknown>);
        }
      }
      for (const d of masterSettingsDocs) {
        if (!d.id.startsWith('paymentCorrection:')) continue;
        const cid = typeof d.data?.correctionId === 'string'
          ? d.data.correctionId
          : d.id.replace(/^paymentCorrection:/, '');
        if (!cid) continue;
        const prev = mergedCorrections.get(cid);
        if (!prev) {
          mergedCorrections.set(cid, d.data);
          continue;
        }
        const prevRev = Number(prev._rev ?? 0);
        const nextRev = Number(d.data?._rev ?? 0);
        const prevUpd = String(prev.updatedAt ?? '');
        const nextUpd = String(d.data?.updatedAt ?? '');
        if (nextRev > prevRev || (nextRev === prevRev && nextUpd >= prevUpd)) {
          mergedCorrections.set(cid, d.data);
        }
      }
      const list = Array.from(mergedCorrections.values()).sort((a, b) =>
        String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? ''))
      );
      return list.length > 0 ? { paymentCorrections: list as never } : {};
    })(),
    ...(() => {
      const deletedAppSet = new Set<string>(Array.from(stores.erpStore.deletedApplicationNos));
      if (Array.isArray(erpAux.deletedApplicationNos)) {
        for (const a of erpAux.deletedApplicationNos) {
          if (typeof a === 'string' && a) deletedAppSet.add(a);
        }
      }
      const mergeAuxAndMasterDocs = (
        auxArr: unknown,
        prefix: string,
        idField: string,
        timeFields: string[]
      ) => {
        const merged = new Map<string, Record<string, unknown>>();
        const list = Array.isArray(auxArr) ? auxArr : [];
        for (const item of list) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const id = typeof rec[idField] === 'string' ? (rec[idField] as string) : '';
          const appNo = typeof rec.applicationNo === 'string' ? rec.applicationNo : '';
          if (!id || (appNo && deletedAppSet.has(appNo))) continue;
          merged.set(id, rec);
        }
        for (const d of masterSettingsDocs) {
          if (!d.id.startsWith(prefix)) continue;
          const rec = (d.data || {}) as Record<string, unknown>;
          const id =
            typeof rec[idField] === 'string'
              ? (rec[idField] as string)
              : d.id.slice(prefix.length);
          const appNo = typeof rec.applicationNo === 'string' ? rec.applicationNo : '';
          if (!id || (appNo && deletedAppSet.has(appNo))) continue;
          const prev = merged.get(id);
          if (!prev) {
            merged.set(id, rec);
            continue;
          }
          const prevRev = Number(prev._rev ?? 0);
          const nextRev = Number(rec._rev ?? 0);
          const getTime = (r: Record<string, unknown>) => {
            for (const f of timeFields) {
              if (typeof r[f] === 'string' && r[f]) return String(r[f]);
            }
            return '';
          };
          const prevUpd = getTime(prev);
          const nextUpd = getTime(rec);
          if (nextRev > prevRev || (nextRev === prevRev && nextUpd >= prevUpd)) {
            merged.set(id, rec);
          }
        }
        return Array.from(merged.values()).sort((a, b) =>
          String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? ''))
        );
      };

      const customerPromises = mergeAuxAndMasterDocs(
        erpAux.customerPromises,
        'customerPromise:',
        'promiseId',
        ['updatedAt', 'setAt', 'createdAt']
      );
      const recoveryFollowUps = mergeAuxAndMasterDocs(
        erpAux.recoveryFollowUps,
        'recoveryFollowUp:',
        'followUpId',
        ['updatedAt', 'createdAt']
      );
      const reminderEvents = mergeAuxAndMasterDocs(
        erpAux.reminderEvents,
        'reminderEvent:',
        'reminderId',
        ['updatedAt', 'createdAt']
      );
      const paymentAuditLogs = mergeAuxAndMasterDocs(
        erpAux.paymentAuditLogs,
        'paymentAuditLog:',
        'auditId',
        ['createdAt']
      );

      return {
        ...(customerPromises.length > 0 ? { customerPromises: customerPromises as never } : {}),
        ...(recoveryFollowUps.length > 0 ? { recoveryFollowUps: recoveryFollowUps as never } : {}),
        ...(reminderEvents.length > 0 ? { reminderEvents: reminderEvents as never } : {}),
        ...(paymentAuditLogs.length > 0 ? { paymentAuditLogs: paymentAuditLogs as never } : {}),
      };
    })(),
    ...(Array.isArray(erpAux.activities) ? { activities: erpAux.activities as never } : {}),
    ...(Array.isArray(erpAux.exportLogs) ? { exportLogs: erpAux.exportLogs as never } : {}),
    ...(Array.isArray(erpAux.deletedCategoryCodes)
      ? { deletedCategoryCodes: erpAux.deletedCategoryCodes as never }
      : {}),
    ...(Array.isArray(erpAux.deletedSubcategoryCodes)
      ? { deletedSubcategoryCodes: erpAux.deletedSubcategoryCodes as never }
      : {}),
    ...(Array.isArray(erpAux.deletedApplicationNos)
      ? { deletedApplicationNos: erpAux.deletedApplicationNos as never }
      : {}),
    ...(erpSeq.nextIds ? { nextIds: erpSeq.nextIds as never } : {}),
    ...(erpSeq.serviceCodeSequences
      ? { serviceCodeSequences: erpSeq.serviceCodeSequences as never }
      : {}),
    ...(Array.isArray(erpSeq.issuedServiceCodes)
      ? { issuedServiceCodes: erpSeq.issuedServiceCodes as never }
      : {}),
  }, { overwriteCustomers: Boolean(opts?.authoritativeCloudOverwrite) });

  // Hydrate CSC
  const cscPayMethods = masterMap.get('cscPaymentMethods') ?? {};
  const cscSeq = seqMap.get('cscSequences') as Record<string, number> | undefined;
  const cscCustomers = Array.from(cscCustomerConflicts.values()).map(
    (entry) => entry.record as never
  );
  stores.cscStore.hydrateSnapshot({
    ...(cscCatsDocs.length > 0 ? { categories: cscCatsDocs.map((d) => d.data as never) } : {}),
    ...(cscSvcsDocs.length > 0 ? { services: cscSvcsDocs.map((d) => d.data as never) } : {}),
    ...(cscRateHistDocs.some((d) => d.id.startsWith('RATE-'))
      ? {
          rateHistory: cscRateHistDocs
            .filter((d) => d.id.startsWith('RATE-'))
            .map((d) => d.data as never),
        }
      : {}),
    ...(cscRateHistDocs.some((d) => d.id.startsWith('SVC-'))
      ? {
          serviceHistory: cscRateHistDocs
            .filter((d) => d.id.startsWith('SVC-'))
            .map((d) => d.data as never),
        }
      : {}),
    ...(pvcSlabsDocs.some((d) => d.id.startsWith('CARDTYPE-'))
      ? {
          pvcCardTypes: pvcSlabsDocs
            .filter((d) => d.id.startsWith('CARDTYPE-'))
            .map((d) => d.data as never),
        }
      : {}),
    ...(pvcSlabsDocs.some((d) => !d.id.startsWith('CARDTYPE-'))
      ? {
          pvcSlabs: pvcSlabsDocs
            .filter((d) => !d.id.startsWith('CARDTYPE-'))
            .map((d) => d.data as never),
        }
      : {}),
    ...(pvcRateHistDocs.length > 0
      ? { pvcRateHistory: pvcRateHistDocs.map((d) => d.data as never) }
      : {}),
    ...(wholesaleDocs.length > 0 ? { wholesaleShops: wholesaleDocs.map((d) => d.data as never) } : {}),
    ...(pvcOrdersDocs.length > 0 ? { pvcOrders: pvcOrdersDocs.map((d) => d.data as never) } : {}),
    ...(cscCustomers.length > 0 ? { customers: cscCustomers } : {}),
    ...(cscOrdersDocs.length > 0 ? { orders: cscOrdersDocs.map((d) => d.data as never) } : {}),
    ...(cscGrievancesDocs.length > 0 ? { grievances: cscGrievancesDocs.map((d) => d.data as never) } : {}),
    ...(cscDocsDocs.length > 0 ? { documents: cscDocsDocs.map((d) => d.data as never) } : {}),
    ...(Array.isArray(cscPayMethods.items) ? { paymentMethods: cscPayMethods.items as never } : {}),
    ...(Array.isArray(cscPayMethods.deletedSlabIds)
      ? { deletedSlabIds: cscPayMethods.deletedSlabIds as never }
      : {}),
    ...(Array.isArray(cscPayMethods.deletedCategoryIds)
      ? { deletedCategoryIds: cscPayMethods.deletedCategoryIds as never }
      : {}),
    ...(Array.isArray(cscPayMethods.deletedServiceIds)
      ? { deletedServiceIds: cscPayMethods.deletedServiceIds as never }
      : {}),
    ...(cscSeq ? { sequences: cscSeq as never } : {}),
  } as never);

  // Hydrate Annapurna
  const annSeq = seqMap.get('annapurnaSequences') as
    | { caseCounter?: number; fyCounters?: Record<string, number> }
    | undefined;
  const annSettingsDoc = masterMap.get('annapurnaSettings')?.settings as Record<string, unknown> | undefined;
  const annAuxDoc = masterMap.get('annapurnaCaseAux') as
    | { references?: unknown[]; followUps?: unknown[]; auditLogs?: unknown[] }
    | undefined;
  if (annapurnaDocs.length > 0 || annSeq || annSettingsDoc || annAuxDoc) {
    stores.annapurnaStore.hydrateSnapshot({
      cases: annapurnaDocs.map((d) => d.data as never),
      caseCounter: Number(annSeq?.caseCounter || annapurnaDocs.length),
      ...(annSeq?.fyCounters ? { fyCounters: annSeq.fyCounters } : {}),
      ...(annSettingsDoc ? { settings: annSettingsDoc as never } : {}),
      ...(Array.isArray(annAuxDoc?.references) ? { references: annAuxDoc!.references as never } : {}),
      ...(Array.isArray(annAuxDoc?.followUps) ? { followUps: annAuxDoc!.followUps as never } : {}),
      ...(Array.isArray(annAuxDoc?.auditLogs) ? { auditLogs: annAuxDoc!.auditLogs as never } : {}),
    });
  }

  // Hydrate Finance (sharded bundle + legacy FIN_CONFIG_BUNDLE fallback + read retry)
  const legacyFinConfig = finAcctsDocs.find((d) => d.id === 'FIN_CONFIG_BUNDLE')?.data;
  const finConfigManifest = finConfigDocs.find((d) => d.id === 'FIN_CONFIG_BUNDLE')?.data;
  const finConfigRes = await reconstructShardedBundleFromFirestoreWithRetry({
    firestore,
    manifestCollection: 'financeConfig',
    manifestId: 'FIN_CONFIG_BUNDLE',
    shardCollection: 'financeConfigChunks',
    legacyCollection: 'financeAccounts',
    initialLegacyDoc: legacyFinConfig,
    initialManifestDoc: finConfigManifest,
    initialShardDocs: finConfigChunkDocs,
  });
  syncRetriedBundleToStage('financeConfig', 'FIN_CONFIG_BUNDLE', 'financeConfigChunks', finConfigRes);
  recordHydratedShardedManifestMeta(
    stores,
    'financeConfig',
    'FIN_CONFIG_BUNDLE',
    finConfigRes.manifestDoc,
    finConfigRes.bundle
  );
  const finConfig = finConfigRes.bundle;
  const finCoaDocs = finAcctsDocs.filter((d) => d.id !== 'FIN_CONFIG_BUNDLE');
  const finSeq = seqMap.get('financeSequences') ?? {};
  stores.financeStore.hydrateSnapshot({
    ...finConfig,
    ...(finCoaDocs.length > 0 ? { chartOfAccounts: finCoaDocs.map((d) => d.data as never) } : {}),
    ...(finVouchersDocs.length > 0 ? { vouchers: finVouchersDocs.map((d) => d.data as never) } : {}),
    ...(finPeriodsDocs.length > 0
      ? { fiscalPeriods: finPeriodsDocs.map((d) => d.data as never) }
      : {}),
    ...(pnbCspDocs.length > 0 ? { pnbCspLedger: pnbCspDocs.map((d) => d.data as never) } : {}),
    ...(finSuppliersDocs.length > 0
      ? { suppliers: finSuppliersDocs.map((d) => d.data as never) }
      : {}),
    ...(finBillsDocs.length > 0 ? { supplierBills: finBillsDocs.map((d) => d.data as never) } : {}),
    ...(finBankDocs.length > 0 ? { bankStatements: finBankDocs.map((d) => d.data as never) } : {}),
    ...(finAssetsLoansDocs.some((d) => d.id.startsWith('ASSET-'))
      ? {
          fixedAssets: finAssetsLoansDocs
            .filter((d) => d.id.startsWith('ASSET-'))
            .map((d) => d.data as never),
        }
      : {}),
    ...(finAssetsLoansDocs.some((d) => d.id.startsWith('LOAN-'))
      ? {
          loans: finAssetsLoansDocs
            .filter((d) => d.id.startsWith('LOAN-'))
            .map((d) => d.data as never),
        }
      : {}),
    ...(finAssetsLoansDocs.some((d) => d.id.startsWith('INV-'))
      ? {
          investments: finAssetsLoansDocs
            .filter((d) => d.id.startsWith('INV-'))
            .map((d) => d.data as never),
        }
      : {}),
    ...(finVaultDocs.length > 0 ? { documentVault: finVaultDocs.map((d) => d.data as never) } : {}),
    ...(finTasksDocs.length > 0 ? { tasks: finTasksDocs.map((d) => d.data as never) } : {}),
    ...(finFraudDocs.length > 0 ? { fraudAlerts: finFraudDocs.map((d) => d.data as never) } : {}),
    ...(employeesDocs.length > 0 ? { employees: employeesDocs.map((d) => d.data as never) } : {}),
    ...(attendanceDocs.length > 0
      ? { attendanceRecords: attendanceDocs.map((d) => d.data as never) }
      : {}),
    ...(payrollDocs.length > 0 ? { payrollRuns: payrollDocs.map((d) => d.data as never) } : {}),
    ...(productsDocs.length > 0 ? { products: productsDocs.map((d) => d.data as never) } : {}),
    ...(typeof finSeq.voucherCounter === 'number' ? { voucherCounter: finSeq.voucherCounter } : {}),
    ...(finSeq.seqCounters ? { seqCounters: finSeq.seqCounters as never } : {}),
  } as never);

  // Hydrate Reports (sharded blobs + legacy single-doc fallback + retry)
  const repSeq = seqMap.get('reportSequences') ?? {};
  const repBlobChunkMap = new Map<string, Record<string, unknown>>(
    repBlobChunksDocs.map((d) => [sanitizeKey(d.id), d.data])
  );
  const repBlobMap: Record<string, string> = {};
  for (const b of repBlobsDocs) {
    const fname = String(b.data.storageFileName || b.id);
    const reconstructedRes = await reconstructChunkedBlobFromFirestoreWithRetry({
      firestore,
      parentCollection: 'reportArchiveBlobs',
      chunkCollection: 'reportArchiveBlobChunks',
      parentId: fname,
      manifest: b.data,
      blobFieldName: 'encryptedBlob',
      chunkDocsById: repBlobChunkMap,
    });
    syncRetriedBlobToStage('reportArchiveBlobs', 'reportArchiveBlobChunks', fname, reconstructedRes);
    recordHydratedBlobManifestMeta(
      stores,
      'reportArchiveBlobs',
      'reportArchiveBlobChunks',
      fname,
      reconstructedRes.manifest
    );
    if (reconstructedRes.payload) {
      repBlobMap[fname] = reconstructedRes.payload;
    }
  }
  stores.reportStore.hydrateSnapshot({
    ...(repTemplatesDocs.length > 0 ? { templates: repTemplatesDocs.map((d) => d.data as never) } : {}),
    ...(repArchivesDocs.length > 0 ? { archives: repArchivesDocs.map((d) => d.data as never) } : {}),
    ...(Object.keys(repBlobMap).length > 0 ? { encryptedArchiveBlobs: repBlobMap } : {}),
    ...(repSchedDocs.length > 0 ? { schedules: repSchedDocs.map((d) => d.data as never) } : {}),
    ...(repRunsDocs.length > 0 ? { scheduleRuns: repRunsDocs.map((d) => d.data as never) } : {}),
    ...(repAuditDocs.length > 0 ? { auditLogs: repAuditDocs.map((d) => d.data as never) } : {}),
    ...(typeof repSeq === 'object' && repSeq ? (repSeq as Record<string, unknown>) : {}),
  } as never);

  // Hydrate Phase 08 (sharded bundles + legacy single-doc fallback + read retry)
  const legacyP8Core = sysSecurityDocs.find((d) => d.id === 'phase08CoreConfig')?.data;
  const p8CoreManifest = sysSecurityConfigDocs.find((d) => d.id === 'phase08CoreConfig')?.data;
  const p8CoreRes = await reconstructShardedBundleFromFirestoreWithRetry({
    firestore,
    manifestCollection: 'systemSecurityConfig',
    manifestId: 'phase08CoreConfig',
    shardCollection: 'systemSecurityChunks',
    legacyCollection: 'systemSecurity',
    initialLegacyDoc: legacyP8Core,
    initialManifestDoc: p8CoreManifest,
    initialShardDocs: sysSecurityChunkDocs,
  });
  syncRetriedBundleToStage('systemSecurityConfig', 'phase08CoreConfig', 'systemSecurityChunks', p8CoreRes);
  recordHydratedShardedManifestMeta(
    stores,
    'systemSecurityConfig',
    'phase08CoreConfig',
    p8CoreRes.manifestDoc,
    p8CoreRes.bundle
  );
  const p8Core = p8CoreRes.bundle;
  const p8ChunkMap = new Map<string, Record<string, unknown>>(
    p8BundleChunksDocs.map((d) => [sanitizeKey(d.id), d.data])
  );
  const p8Payloads: Array<[string, string]> = [];
  for (const d of p8BundlesDocs) {
    const code = String(d.data.backupCode || d.id);
    const reconstructedRes = await reconstructChunkedBlobFromFirestoreWithRetry({
      firestore,
      parentCollection: 'phase08_backup_bundles',
      chunkCollection: 'phase08_backup_bundle_chunks',
      parentId: code,
      manifest: d.data,
      blobFieldName: 'serializedBundle',
      chunkDocsById: p8ChunkMap,
    });
    syncRetriedBlobToStage('phase08_backup_bundles', 'phase08_backup_bundle_chunks', code, reconstructedRes);
    recordHydratedBlobManifestMeta(
      stores,
      'phase08_backup_bundles',
      'phase08_backup_bundle_chunks',
      code,
      reconstructedRes.manifest
    );
    if (reconstructedRes.payload) {
      p8Payloads.push([code, reconstructedRes.payload]);
    }
  }
  const isPhase08BackupDoc = (d: { id: string; data: Record<string, unknown> }) =>
    String(d.id).startsWith('BAK-') ||
    (typeof d.data.versionNo === 'number' && typeof d.data.financialYear === 'string');
  const hydratedPhase08Backups = sysBackupsDocs.filter(isPhase08BackupDoc);
  stores.phase08Store.hydrateSnapshot({
    ...p8Core,
    ...(auditLogsDocs.length > 0 ? { tamperAuditLogs: auditLogsDocs.map((d) => d.data as never) } : {}),
    ...(regDevicesDocs.length > 0
      ? {
          registeredDevices: regDevicesDocs.map((d) => [
            `${String(d.data.userId)}:${String(d.data.deviceId)}`,
            d.data,
          ]),
        }
      : {}),
    ...(deletedRecordsDocs.length > 0
      ? { deletedRecords: deletedRecordsDocs.map((d) => d.data as never) }
      : {}),
    ...(secAlertsDocs.length > 0 ? { securityAlerts: secAlertsDocs.map((d) => d.data as never) } : {}),
    ...(secIncidentsDocs.length > 0
      ? { securityIncidents: secIncidentsDocs.map((d) => d.data as never) }
      : {}),
    ...(hydratedPhase08Backups.length > 0
      ? { backupHistory: hydratedPhase08Backups.map((d) => d.data as never) }
      : {}),
    ...(sysRestoreDocs.length > 0 ? { restoreHistory: sysRestoreDocs.map((d) => d.data as never) } : {}),
    ...(p8Payloads.length > 0 ? { encryptedBackupPayloads: p8Payloads } : {}),
  } as never);
  for (const authUser of stores.securityStore.users) {
    const existingList = stores.phase08Store.passwordHistory.get(authUser.userId) ?? [];
    const userHist = Array.isArray(authUser.passwordHistory) ? authUser.passwordHistory : [];
    const merged: string[] = [];
    for (const h of [...userHist, ...existingList]) {
      if (typeof h === 'string' && h.trim() && !merged.includes(h)) {
        merged.push(h);
      }
    }
    if (authUser.passwordHash && !merged.includes(authUser.passwordHash)) {
      merged.unshift(authUser.passwordHash);
    }
    if (merged.length > 0) {
      const capped = merged.slice(0, stores.phase08Store.settings.passwordHistoryCount);
      stores.phase08Store.passwordHistory.set(authUser.userId, capped);
      authUser.passwordHistory = [...capped];
    }
  }
  const latestP8Success = stores.phase08Store.backupHistory.find((b) => b.status === 'SUCCESS');
  if (!stores.phase03Store.lastSuccessfulBackupAt && latestP8Success?.completedAt) {
    stores.phase03Store.lastSuccessfulBackupAt = latestP8Success.completedAt;
  }

  // Hydrate Phase 09 QA (skipped cleanly when deferred on cold start)
  if (includeDeferredArchives) {
    const legacyQaReg = qaRegDocs.find((d) => d.id === 'qaRegistryState')?.data;
    const qaRegManifest = qaRegShardDocs.find((d) => d.id === 'qaRegistryState')?.data;
    const qaRegRes = await reconstructShardedBundleFromFirestoreWithRetry({
      firestore,
      manifestCollection: 'qaRegistryShards',
      manifestId: 'qaRegistryState',
      shardCollection: 'qaRegistryShards',
      legacyCollection: 'qaRegistry',
      initialLegacyDoc: legacyQaReg,
      initialManifestDoc: qaRegManifest,
      initialShardDocs: qaRegShardDocs,
    });
    syncRetriedBundleToStage('qaRegistryShards', 'qaRegistryState', 'qaRegistryShards', qaRegRes);
    recordHydratedShardedManifestMeta(
      stores,
      'qaRegistryShards',
      'qaRegistryState',
      qaRegRes.manifestDoc,
      qaRegRes.bundle
    );
    const qaReg = qaRegRes.bundle;
    stores.qaStore.hydrateSnapshot({
      ...qaReg,
      ...(qaCasesDocs.length > 0 ? { testCases: qaCasesDocs.map((d) => d.data as never) } : {}),
      ...(qaExecDocs.length > 0 ? { executions: qaExecDocs.map((d) => d.data as never) } : {}),
      ...(qaBugsDocs.length > 0 ? { bugs: qaBugsDocs.map((d) => d.data as never) } : {}),
      ...(qaReconDocs.length > 0
        ? { financialReconciliations: qaReconDocs.map((d) => d.data as never) }
        : {}),
      ...(qaDrillDocs.length > 0 ? { backupDrills: qaDrillDocs.map((d) => d.data as never) } : {}),
      ...(qaUatDocs.length > 0 ? { uatSessions: qaUatDocs.map((d) => d.data as never) } : {}),
      ...(qaRelDocs.length > 0 ? { releaseHistory: qaRelDocs.map((d) => d.data as never) } : {}),
    } as never);
  }

  // Report quarantined legacy/malformed customer documents via Phase 08 security alerts & audit trail
  if (quarantineList.length > 0) {
    const alertTitle = `Quarantined ${quarantineList.length} Unclassifiable Legacy Customer Document(s)`;
    const alreadyOpen = stores.phase08Store.securityAlerts.some(
      (a) => a.status === 'OPEN' && a.title === alertTitle
    );
    if (!alreadyOpen) {
      stores.phase08Store.raiseSecurityAlert({
        category: 'SECURITY_INCIDENT',
        severity: 'HIGH',
        title: alertTitle,
        description: quarantineList
          .slice(0, 10)
          .map((q) => `${q.collection}/${q.docId}: ${q.reason}`)
          .join(' | '),
      });
    }
    for (const q of quarantineList) {
      stores.phase08Store.recordBeforeAfterAudit({
        userId: 'SYSTEM',
        userRole: 'ADMIN',
        actionType: 'QUARANTINE_MALFORMED_CUSTOMER_DOC',
        module: 'customer_hydration',
        recordId: `${q.collection}/${q.docId}`,
        beforeValues: { candidateCustomerId: q.candidateCustomerId, signals: q.detectedSignals },
        afterValues: { quarantined: true, reason: q.reason },
        ipAddress: '127.0.0.1',
        deviceInfo: 'firestore_hydration',
        actionResult: 'SUCCESS',
      });
    }
  }

  if (batchRecoveryReport.recoveredCount > 0) {
    stores.phase08Store.raiseSecurityAlert({
      category: 'RESTORE_OPERATION',
      severity: 'MEDIUM',
      title: `Recovered ${batchRecoveryReport.recoveredCount} Interrupted Multi-Batch Operation(s)`,
      description: batchRecoveryReport.recoveredJournals
        .map(
          (r) =>
            `${r.journalId}: ${r.previousStatus} -> ${r.newStatus} (${r.mode}, ${r.restoredOrAppliedOps} ops${
              r.skippedConflicts ? `, ${r.skippedConflicts} skipped conflicts` : ''
            })`
        )
        .join(' | '),
    });
  }

  if (
    crossDomainRecoveryReport.recoveredCount > 0 ||
    crossDomainRecoveryReport.needsReconciliationCount > 0
  ) {
    stores.phase08Store.raiseSecurityAlert({
      category: 'RESTORE_OPERATION',
      severity: crossDomainRecoveryReport.needsReconciliationCount > 0 ? 'HIGH' : 'MEDIUM',
      title:
        crossDomainRecoveryReport.needsReconciliationCount > 0
          ? `Cross-Domain Recovery Flagged ${crossDomainRecoveryReport.needsReconciliationCount} Operation(s) for Reconciliation`
          : `Recovered ${crossDomainRecoveryReport.recoveredCount} Cross-Domain Operation(s)`,
      description: crossDomainRecoveryReport.outcomes
        .slice(0, 10)
        .map((o) => `${o.operationId}: ${o.previousState} -> ${o.newState} (${o.reason})`)
        .join(' | '),
    });
  }

  const cacheState = getInternalCacheConsistency(stores);
  cacheState.cacheGeneration += 1;
  cacheState.lastHydratedAt = new Date().toISOString();
  const epochDoc = masterMap.get('cacheConsistencyEpoch') as { epoch?: number } | undefined;
  if (
    epochDoc &&
    Number.isFinite(Number(epochDoc.epoch)) &&
    Number(epochDoc.epoch) > cacheState.lastSeenRemoteEpoch
  ) {
    cacheState.lastSeenRemoteEpoch = Number(epochDoc.epoch);
  }
  cacheState.dirtyDomains.clear();
  cacheState.staleInstanceDetected = false;

  return hydratedAny;
}

export async function hydrateLazyGroupFromFirestore(
  stores: StoreBundle,
  group: LazyHydrationGroup,
  opts?: { maxDocsPerCollection?: number; concurrency?: number }
): Promise<boolean> {
  if (isTestRuntimeWithoutEmulator()) return false;
  await preloadFirebaseAdminModules();
  if (!isFirebaseAdminActive()) return false;
  const firestore = getFirebaseAdminFirestore();
  if (!firestore) return false;

  const doneSet = hydratedLazyGroups.get(stores) ?? new Set<LazyHydrationGroup>();
  if (doneSet.has(group)) {
    return true;
  }

  let groupMap = lazyHydrationInFlight.get(stores);
  if (!groupMap) {
    groupMap = new Map<LazyHydrationGroup, Promise<boolean>>();
    lazyHydrationInFlight.set(stores, groupMap);
  }
  const existingPromise = groupMap.get(group);
  if (existingPromise) {
    return existingPromise;
  }

  const runPromise = (async (): Promise<boolean> => {
    const collections = LAZY_GROUP_COLLECTIONS[group];
    const hashMap = getHashMap(stores);
    const rawSigMap = getRawSigMap(stores);
    const colIdMap = getCollectionIdMap(stores);
    const stagedHashes = new Map<string, string>();
    const stagedRawSigs = new Map<string, string | null>();
    const stagedColIds = new Map<string, Set<string>>();
    const failedCols: Array<{ col: string; message: string }> = [];
    const loadedByCol = new Map<string, Array<{ id: string; data: Record<string, unknown> }>>();
    const maxDocs =
      typeof opts?.maxDocsPerCollection === 'number' &&
      Number.isFinite(opts.maxDocsPerCollection) &&
      opts.maxDocsPerCollection > 0
        ? Math.floor(opts.maxDocsPerCollection)
        : undefined;
    const concurrency = Math.max(
      1,
      Math.min(8, Number(opts?.concurrency ?? LAZY_HYDRATION_CONCURRENCY))
    );

    await mapWithConcurrency(collections, concurrency, async (col) => {
      try {
        const docs = await readCollectionDocs(firestore, col, maxDocs);
        loadedByCol.set(col, docs);
        for (const d of docs) {
          const cleanId = sanitizeKey(d.id);
          const key = makeDocKey(col, cleanId);
          const { hash, isPlainJson } = stableHashWithPlainCheck(d.data);
          stagedHashes.set(key, hash);
          stagedRawSigs.set(key, isPlainJson ? computeRawJsonFastSig(d.data) : null);
          recordCommittedId(stagedColIds, col, cleanId);
        }
      } catch (err) {
        const formatted = formatAdminFirestoreError(col, err);
        console.error(`[FirestoreRepo LazyHydrate:${group}] ${col}:`, formatted.message);
        failedCols.push({ col, message: formatted.message });
      }
    });

    if (failedCols.length > 0) {
      throw new FirestorePersistenceError(
        `On-demand ${group} hydration failed on ${failedCols.length} collection(s) (${failedCols.map((f) => f.col).join(', ')}): ${failedCols[0].message}`,
        503,
        'FIRESTORE_LAZY_HYDRATION_FAILED'
      );
    }

    for (const [k, h] of stagedHashes.entries()) {
      hashMap.set(k, h);
    }
    for (const [k, s] of stagedRawSigs.entries()) {
      if (s !== null) {
        rawSigMap.set(k, s);
      } else {
        rawSigMap.delete(k);
      }
    }
    for (const [col, ids] of stagedColIds.entries()) {
      colIdMap.set(col, ids);
    }
    const skippedSet = deferredCollectionsSkipped.get(stores);
    if (skippedSet) {
      for (const col of collections) skippedSet.delete(col);
    }

    if (group === 'report_blobs') {
      const repBlobsDocs = loadedByCol.get('reportArchiveBlobs') ?? [];
      const repBlobChunksDocs = loadedByCol.get('reportArchiveBlobChunks') ?? [];
      const repBlobChunkMap = new Map<string, Record<string, unknown>>(
        repBlobChunksDocs.map((d) => [sanitizeKey(d.id), d.data])
      );
      const repBlobMap: Record<string, string> = {
        ...stores.reportStore.exportSnapshot().encryptedArchiveBlobs,
      };
      for (const b of repBlobsDocs) {
        const fname = String(b.data.storageFileName || b.id);
        const reconstructedRes = await reconstructChunkedBlobFromFirestoreWithRetry({
          firestore,
          parentCollection: 'reportArchiveBlobs',
          chunkCollection: 'reportArchiveBlobChunks',
          parentId: fname,
          manifest: b.data,
          blobFieldName: 'encryptedBlob',
          chunkDocsById: repBlobChunkMap,
        });
        recordHydratedBlobManifestMeta(
          stores,
          'reportArchiveBlobs',
          'reportArchiveBlobChunks',
          fname,
          reconstructedRes.manifest
        );
        if (reconstructedRes.payload) {
          repBlobMap[fname] = reconstructedRes.payload;
        }
      }
      if (Object.keys(repBlobMap).length > 0) {
        stores.reportStore.hydrateSnapshot({
          encryptedArchiveBlobs: repBlobMap,
        } as never);
      }
    } else if (group === 'backup_bundles') {
      const p8BundlesDocs = loadedByCol.get('phase08_backup_bundles') ?? [];
      const p8BundleChunksDocs = loadedByCol.get('phase08_backup_bundle_chunks') ?? [];
      const p8ChunkMap = new Map<string, Record<string, unknown>>(
        p8BundleChunksDocs.map((d) => [sanitizeKey(d.id), d.data])
      );
      const mergedPayloads = new Map<string, string>(
        stores.phase08Store.exportSnapshot().encryptedBackupPayloads
      );
      for (const d of p8BundlesDocs) {
        const code = String(d.data.backupCode || d.id);
        const reconstructedRes = await reconstructChunkedBlobFromFirestoreWithRetry({
          firestore,
          parentCollection: 'phase08_backup_bundles',
          chunkCollection: 'phase08_backup_bundle_chunks',
          parentId: code,
          manifest: d.data,
          blobFieldName: 'serializedBundle',
          chunkDocsById: p8ChunkMap,
        });
        recordHydratedBlobManifestMeta(
          stores,
          'phase08_backup_bundles',
          'phase08_backup_bundle_chunks',
          code,
          reconstructedRes.manifest
        );
        if (reconstructedRes.payload) {
          mergedPayloads.set(code, reconstructedRes.payload);
        }
      }
      if (mergedPayloads.size > 0) {
        stores.phase08Store.hydrateSnapshot({
          encryptedBackupPayloads: Array.from(mergedPayloads.entries()),
        } as never);
      }
    } else if (group === 'qa_registry') {
      const qaCasesDocs = loadedByCol.get('qaTestCases') ?? [];
      const qaExecDocs = loadedByCol.get('qaExecutions') ?? [];
      const qaBugsDocs = loadedByCol.get('qaBugs') ?? [];
      const qaReconDocs = loadedByCol.get('qaReconciliations') ?? [];
      const qaDrillDocs = loadedByCol.get('qaBackupDrills') ?? [];
      const qaUatDocs = loadedByCol.get('qaUatSessions') ?? [];
      const qaRelDocs = loadedByCol.get('qaReleases') ?? [];
      const qaRegDocs = loadedByCol.get('qaRegistry') ?? [];
      const qaRegShardDocs = loadedByCol.get('qaRegistryShards') ?? [];
      const legacyQaReg = qaRegDocs.find((d) => d.id === 'qaRegistryState')?.data;
      const qaRegManifest = qaRegShardDocs.find((d) => d.id === 'qaRegistryState')?.data;
      const qaRegRes = await reconstructShardedBundleFromFirestoreWithRetry({
        firestore,
        manifestCollection: 'qaRegistryShards',
        manifestId: 'qaRegistryState',
        shardCollection: 'qaRegistryShards',
        legacyCollection: 'qaRegistry',
        initialLegacyDoc: legacyQaReg,
        initialManifestDoc: qaRegManifest,
        initialShardDocs: qaRegShardDocs,
      });
      recordHydratedShardedManifestMeta(
        stores,
        'qaRegistryShards',
        'qaRegistryState',
        qaRegRes.manifestDoc,
        qaRegRes.bundle
      );
      const qaReg = qaRegRes.bundle;
      stores.qaStore.hydrateSnapshot({
        ...qaReg,
        ...(qaCasesDocs.length > 0 ? { testCases: qaCasesDocs.map((d) => d.data as never) } : {}),
        ...(qaExecDocs.length > 0 ? { executions: qaExecDocs.map((d) => d.data as never) } : {}),
        ...(qaBugsDocs.length > 0 ? { bugs: qaBugsDocs.map((d) => d.data as never) } : {}),
        ...(qaReconDocs.length > 0
          ? { financialReconciliations: qaReconDocs.map((d) => d.data as never) }
          : {}),
        ...(qaDrillDocs.length > 0 ? { backupDrills: qaDrillDocs.map((d) => d.data as never) } : {}),
        ...(qaUatDocs.length > 0 ? { uatSessions: qaUatDocs.map((d) => d.data as never) } : {}),
        ...(qaRelDocs.length > 0 ? { releaseHistory: qaRelDocs.map((d) => d.data as never) } : {}),
      } as never);
    }

    const updatedSet = hydratedLazyGroups.get(stores) ?? new Set<LazyHydrationGroup>();
    updatedSet.add(group);
    hydratedLazyGroups.set(stores, updatedSet);
    return true;
  })().finally(() => {
    lazyHydrationInFlight.get(stores)?.delete(group);
  });

  groupMap.set(group, runPromise);
  return runPromise;
}

export interface CapturedDomainSnapshots {
  security?: ReturnType<SecurityStore['exportAuthSnapshot']>;
  phase03?: ReturnType<Phase03Store['exportSnapshot']>;
  phase03Integrations?: ReturnType<Phase03Store['exportIntegrationsSnapshot']>;
  phase03DocSequence?: ReturnType<Phase03Store['docSequence']['exportState']>;
  erp?: ReturnType<ErpStore['exportSnapshot']>;
  csc?: ReturnType<CscStore['exportSnapshot']>;
  annapurna?: ReturnType<AnnapurnaStore['exportSnapshot']>;
  finance?: ReturnType<FinanceStore['exportSnapshot']>;
  reports?: ReturnType<ReportStore['exportSnapshot']>;
  phase08?: ReturnType<Phase08Store['exportSnapshot']>;
  qa?: ReturnType<QaStore['exportSnapshot']>;
}

// fastCloneSnapshotValue is imported and re-exported from ./snapshotClone.js

export function captureDomainSnapshots(
  domains: RepoDomain[],
  stores: StoreBundle
): CapturedDomainSnapshots {
  const has = (d: RepoDomain) => domains.includes('all') || domains.includes(d);
  const snap: CapturedDomainSnapshots = {};
  if (has('security')) {
    snap.security = fastCloneSnapshotValue(stores.securityStore.exportAuthSnapshot());
  }
  if (has('phase03')) {
    snap.phase03 = fastCloneSnapshotValue(stores.phase03Store.exportSnapshot());
    snap.phase03Integrations = fastCloneSnapshotValue(stores.phase03Store.exportIntegrationsSnapshot());
    snap.phase03DocSequence = fastCloneSnapshotValue(stores.phase03Store.docSequence.exportState());
  }
  if (has('erp') || has('appointments') || has('rewards')) {
    snap.erp = fastCloneSnapshotValue(stores.erpStore.exportSnapshot());
  }
  if (has('csc')) {
    snap.csc = fastCloneSnapshotValue(stores.cscStore.exportSnapshot());
  }
  if (has('annapurna')) {
    snap.annapurna = fastCloneSnapshotValue(stores.annapurnaStore.exportSnapshot());
  }
  if (has('finance')) {
    snap.finance = fastCloneSnapshotValue(stores.financeStore.exportSnapshot());
  }
  if (has('reports')) {
    snap.reports = fastCloneSnapshotValue(stores.reportStore.exportSnapshot());
  }
  if (has('phase08')) {
    snap.phase08 = fastCloneSnapshotValue(stores.phase08Store.exportSnapshot());
  }
  if (has('qa')) {
    snap.qa = fastCloneSnapshotValue(stores.qaStore.exportSnapshot());
  }
  return snap;
}

export function restoreDomainSnapshots(
  stores: StoreBundle,
  snap: CapturedDomainSnapshots | null | undefined
): void {
  if (!snap) return;
  if (snap.security) stores.securityStore.restoreExactAuthSnapshot(snap.security);
  if (snap.phase03) stores.phase03Store.hydrateSnapshot(snap.phase03, { exactRestore: true });
  if (snap.phase03Integrations) {
    stores.phase03Store.hydrateIntegrationsSnapshot(snap.phase03Integrations);
  }
  if (snap.phase03DocSequence) {
    stores.phase03Store.docSequence.restoreState(snap.phase03DocSequence);
  }
  if (snap.erp) stores.erpStore.hydrateSnapshot(snap.erp, { exactRestore: true });
  if (snap.csc) stores.cscStore.hydrateSnapshot(snap.csc, { exactRestore: true });
  if (snap.annapurna) stores.annapurnaStore.hydrateSnapshot(snap.annapurna, { exactRestore: true });
  if (snap.finance) stores.financeStore.hydrateSnapshot(snap.finance, { exactRestore: true });
  if (snap.reports) stores.reportStore.hydrateSnapshot(snap.reports, { exactRestore: true });
  if (snap.phase08) stores.phase08Store.hydrateSnapshot(snap.phase08, { exactRestore: true });
  if (snap.qa) stores.qaStore.hydrateSnapshot(snap.qa, { exactRestore: true });

  // Surface multi-batch Firestore partial failure & compensation status after restoring RAM state.
  const mbFailure = lastMultiBatchFailures.get(stores);
  if (mbFailure) {
    stores.phase08Store.raiseSecurityAlert({
      category: 'RESTORE_OPERATION',
      severity: mbFailure.compensatedRollback ? 'MEDIUM' : 'CRITICAL',
      title: mbFailure.compensatedRollback
        ? `Multi-Batch Commit Rolled Back: ${mbFailure.journalId}`
        : `CRITICAL: Interrupted Multi-Batch Commit Pending Recovery (${mbFailure.journalId})`,
      description: `Context=${mbFailure.context}, committedBatches=${mbFailure.committedBatches}/${mbFailure.totalBatches}, failedBatch=${mbFailure.failedBatchIndex}, firestoreStatus=${mbFailure.status}. ${mbFailure.errorMessage}`,
    });
    stores.phase08Store.recordBeforeAfterAudit({
      userId: 'SYSTEM',
      userRole: 'ADMIN',
      actionType: 'MULTI_BATCH_PARTIAL_FAILURE_ROLLBACK',
      module: 'firestore_sync',
      recordId: mbFailure.journalId,
      beforeValues: {
        committedBatches: mbFailure.committedBatches,
        totalBatches: mbFailure.totalBatches,
        failedBatchIndex: mbFailure.failedBatchIndex,
      },
      afterValues: {
        ramRolledBack: true,
        firestoreStatus: mbFailure.status,
        compensatedRollback: mbFailure.compensatedRollback,
      },
      ipAddress: '127.0.0.1',
      deviceInfo: 'firestore_multi_batch_guard',
      actionResult: mbFailure.compensatedRollback ? 'SUCCESS' : 'FAILURE',
    });
  }
}

const DOMAIN_COMMIT_PRIORITY: readonly RepoDomain[] = [
  'finance',
  'csc',
  'annapurna',
  'erp',
  'appointments',
  'rewards',
  'phase03',
  'reports',
  'qa',
  'security',
  'phase08',
  'all',
];

const DOMAIN_COMMIT_ORDER = new Map<RepoDomain, number>(
  DOMAIN_COMMIT_PRIORITY.map((domain, idx) => [domain, idx])
);

export function orderDomainsCausally(domains: readonly RepoDomain[]): RepoDomain[] {
  if (domains.includes('all')) {
    return ['all'];
  }
  const unique = Array.from(new Set<RepoDomain>(domains));
  unique.sort((a, b) => (DOMAIN_COMMIT_ORDER.get(a) ?? 999) - (DOMAIN_COMMIT_ORDER.get(b) ?? 999));
  return unique;
}

export async function commitDomainsSequentially(
  domains: readonly RepoDomain[],
  stores: StoreBundle,
  opts?: {
    forceFull?: boolean;
    skipAutoCompensate?: boolean;
    operationContext?: OperationExecutionContext;
    onBeforeDomainCommit?: (domain: RepoDomain, index: number, ordered: RepoDomain[]) => Promise<void> | void;
    committer?: (
      domain: RepoDomain,
      stores: StoreBundle,
      opts?: { forceFull?: boolean; skipAutoCompensate?: boolean }
    ) => Promise<number>;
  }
): Promise<number> {
  const ordered = orderDomainsCausally(domains);
  const runCommit = opts?.committer ?? commitDomainToFirestore;
  const commitOpts =
    opts?.forceFull !== undefined || opts?.skipAutoCompensate !== undefined
      ? { forceFull: opts.forceFull, skipAutoCompensate: opts.skipAutoCompensate }
      : undefined;
  const ctx = opts?.operationContext ?? operationContextStorage.getStore();
  if (ctx) {
    ctx.plannedDomains = [...ordered];
    if (ctx.state === 'CREATED') {
      ctx.state = 'IN_PROGRESS';
    }
  }
  const runBody = async (): Promise<number> => {
    let totalOps = 0;
    for (let idx = 0; idx < ordered.length; idx += 1) {
      const dom = ordered[idx];
      try {
        if (opts?.onBeforeDomainCommit) {
          await opts.onBeforeDomainCommit(dom, idx, ordered);
        }
        const opsWritten = await runCommit(dom, stores, commitOpts);
        totalOps += opsWritten;
        if (ctx) {
          if (!ctx.committedDomains.includes(dom)) {
            ctx.committedDomains.push(dom);
          }
          if (opsWritten > 0 && !ctx.durablyWrittenDomains.includes(dom)) {
            ctx.durablyWrittenDomains.push(dom);
          }
        }
      } catch (err) {
        if (ctx) {
          const mbFailure = getLastMultiBatchFailure(stores);
          if (mbFailure) {
            if (!ctx.journalIds.includes(mbFailure.journalId)) {
              ctx.journalIds.push(mbFailure.journalId);
            }
            if (mbFailure.compensatedRollback) {
              ctx.compensatedRollback = true;
            }
            if (Array.isArray(mbFailure.skippedConflictDocs) && mbFailure.skippedConflictDocs.length > 0) {
              ctx.skippedConflictDocs = Array.from(
                new Set([...ctx.skippedConflictDocs, ...mbFailure.skippedConflictDocs])
              );
            }
            if (mbFailure.committedBatches > 0 && !mbFailure.compensatedRollback && !mbFailure.uncertainCommit) {
              if (!ctx.durablyWrittenDomains.includes(dom)) {
                ctx.durablyWrittenDomains.push(dom);
              }
            }
          }
          const isTimeout = isFirestoreTimeoutError(err) || Boolean(mbFailure?.uncertainCommit);
          const errCode =
            err instanceof FirestorePersistenceError
              ? err.code
              : isTimeout
                ? 'FIRESTORE_TIMEOUT'
                : 'FIRESTORE_WRITE_FAILED';
          const errMessage = err instanceof Error ? err.message : String(err);
          classifyOperationFailureState(ctx, {
            isTimeout,
            failedDomain: dom,
            errorCode: errCode,
            errorMessage: errMessage,
          });
        }
        throw err;
      }
    }
    if (ctx) {
      ctx.state = 'DOMAIN_COMMITTED';
      ctx.failedDomain = null;
      ctx.uncertainDomain = null;
      ctx.durableCommit =
        ctx.durablyWrittenDomains.length > 0 ||
        ctx.directWrites.some((w) => !w.compensated) ||
        totalOps > 0;
      ctx.rolledBack = false;
      ctx.rollbackComplete = false;
      ctx.requiresReconciliation = false;
    }
    return totalOps;
  };
  if (ctx && operationContextStorage.getStore() !== ctx) {
    return operationContextStorage.run(ctx, runBody);
  }
  return runBody();
}

export function recordDirectWriteInActiveContext(collection: string, docId: string): void {
  const activeCtx = operationContextStorage.getStore();
  if (!activeCtx || !collection || !docId) return;
  const cleanId = sanitizeKey(String(docId).trim()) || String(docId).trim();
  if (!cleanId) return;
  if (
    !activeCtx.directWrites.some(
      (w) => w.collection === collection && w.docId === cleanId && !w.compensated
    )
  ) {
    activeCtx.directWrites.push({ collection, docId: cleanId });
  }
  activeCtx.durableCommit = true;
}

const READ_ONLY_POST_PATHS = new Set<string>([
  '/api/auth/login',
  '/api/finance/customer-portal/lookup',
  '/api/erp/applications/check-duplicate',
  '/api/service-permissions/check',
  '/api/service-permissions/execute',
  '/api/system/runtime-status',
  '/api/reports/preview',
  '/api/v1/reports/preview',
  '/api/reports/custom-builder/preview',
  '/api/v1/security/restore/preview',
  '/api/security/restore/preview',
  '/api/phase08/restore/preview',
]);

export function resolveDomainsForApiPath(method: string, reqPath: string): RepoDomain[] {
  const upper = method.toUpperCase();
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(upper)) return [];
  const clean = (reqPath || '').split('?')[0];
  if (READ_ONLY_POST_PATHS.has(clean)) return [];
  if (clean.startsWith('/api/system/') && clean !== '/api/system/runtime-snapshot/restore') return [];
  if (
    clean === '/api/v1/security/purge-demo-data' ||
    clean === '/api/v1/security/restore/execute' ||
    clean === '/api/security/restore/execute' ||
    clean === '/api/phase08/restore/execute'
  ) {
    return ['all'];
  }

  if (
    [
      '/api/users',
      '/api/roles',
      '/api/permissions',
      '/api/registration-requests',
      '/api/sessions',
      '/api/departments',
      '/api/service-permissions/',
      '/api/notifications/security/',
    ].some((p) => clean.startsWith(p))
  ) {
    return ['security', 'phase08'];
  }
  if (clean.startsWith('/api/auth/')) {
    if (
      clean === '/api/auth/logout' ||
      clean === '/api/auth/refresh' ||
      clean === '/api/auth/firebase-session' ||
      clean === '/api/auth/login-credentials' ||
      clean === '/api/auth/forgot-password' ||
      clean === '/api/auth/reset-password' ||
      clean === '/api/auth/sync-firebase-password-reset' ||
      clean === '/api/auth/send-otp' ||
      clean === '/api/auth/resend-otp' ||
      clean === '/api/auth/reauthenticate' ||
      clean.startsWith('/api/auth/mobile-otp') ||
      clean.startsWith('/api/auth/sms/') ||
      clean.startsWith('/api/auth/sessions') ||
      clean.startsWith('/api/auth/totp') ||
      clean.startsWith('/api/auth/verify-') ||
      clean.startsWith('/api/auth/password-reset') ||
      clean.startsWith('/api/auth/admin/')
    ) {
      return ['security', 'phase08'];
    }
    return [];
  }
  if (clean.startsWith('/api/appointments') || clean.startsWith('/api/public/appointments')) {
    return ['appointments', 'phase08'];
  }
  if (clean.startsWith('/api/erp/rewards') || clean.startsWith('/api/rewards')) {
    return ['rewards', 'erp', 'phase08'];
  }
  if (clean.startsWith('/api/erp/services') || clean.startsWith('/api/services')) {
    return ['erp', 'phase03', 'csc', 'phase08'];
  }
  if (
    clean === '/api/erp/payments' ||
    clean.startsWith('/api/erp/payments/') ||
    clean.startsWith('/api/erp/recovery/') ||
    clean === '/api/erp/refunds' ||
    clean.startsWith('/api/erp/refunds/') ||
    clean === '/api/erp/expenses' ||
    clean.startsWith('/api/erp/expenses/') ||
    clean === '/api/erp/income' ||
    clean.startsWith('/api/erp/income/')
  ) {
    return ['finance', 'erp', 'phase08'];
  }
  if (
    clean === '/api/erp/customers/reserve-id' ||
    clean === '/api/erp/customers/verify-reservation'
  ) {
    return [];
  }
  if (upper === 'DELETE' && clean.startsWith('/api/erp/applications/')) {
    return ['erp', 'finance', 'csc', 'rewards', 'phase08'];
  }
  if (clean.startsWith('/api/erp/')) {
    return ['erp', 'phase08'];
  }
  if (clean.startsWith('/api/csc/reports/')) {
    return ['reports', 'csc', 'erp', 'phase08'];
  }
  if (clean.startsWith('/api/csc/')) {
    return ['csc', 'erp', 'phase08'];
  }
  if (clean.startsWith('/api/annapurna/')) {
    return ['annapurna', 'csc', 'erp', 'phase08'];
  }
  if (
    clean.startsWith('/api/finance/') ||
    clean.startsWith('/api/v1/employees') ||
    clean.startsWith('/api/v1/attendance') ||
    clean.startsWith('/api/v1/products') ||
    clean.startsWith('/api/v1/inventory')
  ) {
    return ['finance', 'erp', 'phase08'];
  }
  if (clean.startsWith('/api/reports/') || clean.startsWith('/api/v1/reports/')) {
    return ['reports', 'phase08'];
  }
  if (
    clean.startsWith('/api/phase08/') ||
    clean.startsWith('/api/security/') ||
    clean.startsWith('/api/v1/security/') ||
    clean.startsWith('/api/v1/backup')
  ) {
    return ['phase08', 'security'];
  }
  if (clean.startsWith('/api/qa/') || clean.startsWith('/api/v1/qa/')) {
    return ['qa', 'phase08'];
  }
  if (clean.startsWith('/api/master-settings/block-municipalities')) {
    return ['phase03', 'erp', 'csc', 'annapurna', 'phase08'];
  }
  if (
    [
      '/api/master-settings',
      '/api/service-rates',
      '/api/daily-cash',
      '/api/documents',
      '/api/backups',
      '/api/settings-proposals',
      '/api/counters',
      '/api/document-sequences',
      '/api/integrations',
      '/api/branches',
    ].some((p) => clean.startsWith(p))
  ) {
    return ['phase03', 'phase08'];
  }
  if (clean === '/api/system/runtime-snapshot/restore') {
    return ['all'];
  }
  return [];
}

export function resolveSseTopicsForDomains(domains: RepoDomain[]): string[] {
  const topics = new Set<string>();
  for (const d of domains) {
    if (d === 'all') {
      return [
        'security',
        'users',
        'master-settings',
        'erp',
        'services',
        'appointments',
        'rewards',
        'csc',
        'annapurna',
        'finance',
        'reports',
        'phase08',
        'qa',
      ];
    }
    if (d === 'security') topics.add('users').add('security');
    else if (d === 'phase03') topics.add('master-settings').add('services');
    else if (d === 'erp') topics.add('erp').add('services').add('reports');
    else if (d === 'csc') topics.add('csc').add('services').add('reports');
    else topics.add(d);
  }
  return Array.from(topics);
}

const inMemIdempotencyCache = new WeakMap<object, Map<string, IdempotencyEntry>>();

export function extractIdempotencyKey(req: Request): string {
  const raw =
    req.headers['idempotency-key'] ??
    req.headers['x-idempotency-key'] ??
    (req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>).idempotencyKey : undefined);
  return typeof raw === 'string' ? raw.trim() : '';
}

export function extractExpectedRevision(req: Request): number | undefined {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const raw = body.expectedRev ?? body._rev ?? req.headers['if-match'];
  if (raw === undefined || raw === null || raw === '') return undefined;
  const cleaned = String(raw).replace(/^W\//i, '').replace(/["']/g, '').trim();
  if (!cleaned) return undefined;
  const num = Number(cleaned);
  return Number.isFinite(num) && num >= 0 ? num : undefined;
}

export interface AtomicRevisionEntry<T extends Record<string, unknown> = Record<string, unknown>> {
  collection: string;
  docId: string;
  record: T;
  expectedRev?: number;
  requireExpectedIfExisting?: boolean;
  uniqueRefs?: Array<{
    namespace: string;
    key: string;
    message?: string;
  }>;
}

export async function commitRecordRevisionsAtomic(opts: {
  req: Request;
  entries: AtomicRevisionEntry[];
  actorUserId?: string;
}): Promise<Array<Record<string, unknown> & { _rev: number; updatedAt: string }>> {
  const now = new Date().toISOString();
  const normalized = opts.entries.map((entry) => {
    const cleanId = sanitizeKey(String(entry.docId || '').trim());
    if (!cleanId) {
      throw new FirestorePersistenceError(
        `Missing document ID for ${entry.collection}.`,
        400,
        'INVALID_DOC_ID'
      );
    }
    const explicitRev = extractExpectedRevision(opts.req);
    const recordRev =
      typeof entry.record._rev === 'number' &&
      Number.isFinite(entry.record._rev) &&
      entry.record._rev > 0
        ? entry.record._rev
        : undefined;
    const chosenExplicit = entry.expectedRev ?? explicitRev;
    if (chosenExplicit !== undefined && recordRev !== undefined && chosenExplicit !== recordRev) {
      throw new FirestorePersistenceError(
        `Concurrency conflict on ${entry.collection}/${cleanId}: expected revision ${chosenExplicit}, current revision is ${recordRev}.`,
        409,
        'REVISION_CONFLICT'
      );
    }
    const expectedRev =
      chosenExplicit !== undefined
        ? chosenExplicit
        : entry.requireExpectedIfExisting !== false
          ? recordRev
          : undefined;
    const cleanPayload = stripUndefinedDeep({
      ...entry.record,
      updatedAt:
        typeof entry.record.updatedAt === 'string' && entry.record.updatedAt
          ? entry.record.updatedAt
          : now,
    }) as Record<string, unknown>;
    return {
      entry,
      cleanId,
      expectedRev,
      strictRevision: expectedRev !== undefined,
      cleanPayload,
    };
  });

  if (!isFirebaseAdminActive()) {
    if (isAuthoritativeFirestoreRequired()) {
      const target = normalized[0] ? `${normalized[0].entry.collection}/${normalized[0].cleanId}` : 'atomic';
      throw buildAuthoritativeAuthPersistenceError(target);
    }
    const out: Array<Record<string, unknown> & { _rev: number; updatedAt: string }> = [];
    for (const item of normalized) {
      const existingRev = Number((item.cleanPayload._rev as number | undefined) || 0);
      if (item.expectedRev !== undefined && existingRev > 0 && existingRev !== item.expectedRev) {
        throw new FirestorePersistenceError(
          `Concurrency conflict on ${item.entry.collection}/${item.cleanId}: expected revision ${item.expectedRev}, current revision is ${existingRev}.`,
          409,
          'REVISION_CONFLICT'
        );
      }
      const nextRev =
        typeof item.expectedRev === 'number' ? item.expectedRev + 1 : Math.max(1, existingRev + 1);
      Object.assign(item.entry.record, { _rev: nextRev, updatedAt: now });
      out.push({ ...(item.cleanPayload as Record<string, unknown>), _rev: nextRev, updatedAt: now });
    }
    return out;
  }

  const label = normalized.map((n) => `${n.entry.collection}/${n.cleanId}`).join(',');
  const lockKey = `atomic:${normalized
    .map((n) => `${n.entry.collection}:${n.cleanId}`)
    .sort()
    .join('|')}`;
  const firestore = await requireAdminFirestore(label);
  const activeCtx = operationContextStorage.getStore();
  if (normalized[0]) {
    await ensureOperationCoordinatorStartedForDirectWrite(
      firestore,
      activeCtx,
      normalized[0].entry.collection,
      (opts.req as { body?: unknown } | undefined)?.body
    );
  }

  return withOperationLock(lockKey, async () => {
    const committedRevs = new Array<number>(normalized.length).fill(1);
    try {
      await assertRequiredAdminFirestoreWrite(label, async () => {
        await firestore.runTransaction(async (tx) => {
          const coordRef = activeCtx?.fenceGuard
            ? firestore
                .collection(CROSS_DOMAIN_OPS_COLLECTION)
                .doc(sanitizeKey(activeCtx.fenceGuard.operationId))
            : null;
          const docRefs = normalized.map((item) =>
            firestore.collection(item.entry.collection).doc(item.cleanId)
          );
          const uniqueChecks: Array<{
            ref: ReturnType<ReturnType<Firestore['collection']>['doc']>;
            namespace: string;
            rawKey: string;
            targetCollection: string;
            targetDocId: string;
            message?: string;
          }> = [];
          for (const item of normalized) {
            for (const u of item.entry.uniqueRefs ?? []) {
              const cleanUniqueKey = sanitizeKey(`${u.namespace}__${String(u.key).trim().toLowerCase()}`);
              if (!cleanUniqueKey) continue;
              uniqueChecks.push({
                ref: firestore.collection(FINANCIAL_UNIQUE_REFS_COLLECTION).doc(cleanUniqueKey),
                namespace: u.namespace,
                rawKey: String(u.key).trim(),
                targetCollection: item.entry.collection,
                targetDocId: item.cleanId,
                message: u.message,
              });
            }
          }

          // Phase 1: read coordinator fence + target docs + unique ref docs in ONE parallel tx roundtrip.
          const [coordSnap, ...restSnaps] = await Promise.all([
            coordRef ? tx.get(coordRef) : Promise.resolve(null),
            ...docRefs.map((ref) => tx.get(ref)),
            ...uniqueChecks.map((u) => tx.get(u.ref)),
          ]);
          const docSnaps = restSnaps.slice(0, docRefs.length);
          const uniqueSnaps = restSnaps.slice(docRefs.length);

          if (coordSnap?.exists && activeCtx?.fenceGuard) {
            const coordData = coordSnap.data() as {
              fenceToken?: number;
              leaseOwner?: string | null;
            } | undefined;
            if (
              typeof coordData?.fenceToken === 'number' &&
              (coordData.fenceToken !== activeCtx.fenceGuard.fenceToken ||
                (coordData.leaseOwner && coordData.leaseOwner !== activeCtx.fenceGuard.leaseOwner))
            ) {
              throw new FirestorePersistenceError(
                `Stale operation fence detected for ${activeCtx.fenceGuard.operationId}.`,
                409,
                'STALE_LEASE_FENCE'
              );
            }
          }

          for (let i = 0; i < uniqueChecks.length; i += 1) {
            const snap = uniqueSnaps[i];
            const chk = uniqueChecks[i];
            if (snap.exists) {
              const uData = snap.data() as {
                targetCollection?: string;
                targetDocId?: string;
                status?: string;
              } | undefined;
              if (
                uData &&
                uData.status !== 'RELEASED' &&
                (uData.targetCollection !== chk.targetCollection || uData.targetDocId !== chk.targetDocId)
              ) {
                throw new FirestorePersistenceError(
                  chk.message ||
                    `Duplicate financial reference (${chk.namespace}:${chk.rawKey}) already bound to ${uData.targetCollection}/${uData.targetDocId}.`,
                  409,
                  'DUPLICATE_FINANCIAL_REFERENCE'
                );
              }
            }
          }

          const stagedWrites: Array<{
            ref: ReturnType<ReturnType<Firestore['collection']>['doc']>;
            data: Record<string, unknown>;
          }> = [];
          for (let i = 0; i < normalized.length; i += 1) {
            const item = normalized[i];
            const snap = docSnaps[i];
            const existingData = snap.exists
              ? (snap.data() as Record<string, unknown> | undefined)
              : undefined;
            const currentRev = Number(existingData?._rev || 0);

            if (item.expectedRev !== undefined && snap.exists && currentRev !== item.expectedRev) {
              throw new FirestorePersistenceError(
                `Concurrency conflict on ${item.entry.collection}/${item.cleanId}: expected revision ${item.expectedRev}, current revision is ${currentRev}.`,
                409,
                'REVISION_CONFLICT'
              );
            }
            if (item.strictRevision && !snap.exists && item.expectedRev && item.expectedRev > 0) {
              throw new FirestorePersistenceError(
                `Concurrency conflict on ${item.entry.collection}/${item.cleanId}: record no longer exists.`,
                409,
                'REVISION_CONFLICT'
              );
            }

            const nextRev = currentRev + 1;
            committedRevs[i] = nextRev;
            const toWrite = stripUndefinedDeep({
              ...item.cleanPayload,
              _rev: nextRev,
              createdAt:
                (existingData?.createdAt as string | undefined) ||
                (item.cleanPayload.createdAt as string | undefined) ||
                now,
              updatedAt: now,
            }) as Record<string, unknown>;

            assertDocWithinLimit(item.entry.collection, item.cleanId, toWrite);
            stagedWrites.push({ ref: docRefs[i], data: toWrite });
          }

          // Phase 2: stage all writes atomically inside this single Firestore transaction.
          for (const w of stagedWrites) {
            tx.set(w.ref, w.data, { merge: true });
          }
          for (const chk of uniqueChecks) {
            tx.set(
              chk.ref,
              stripUndefinedDeep({
                namespace: chk.namespace,
                rawKey: chk.rawKey,
                targetCollection: chk.targetCollection,
                targetDocId: chk.targetDocId,
                operationId: activeCtx?.operationId ?? null,
                status: 'ACTIVE',
                updatedAt: now,
              }) as Record<string, unknown>,
              { merge: true }
            );
          }
        });
      });
    } catch (err) {
      if (activeCtx && isFirestoreTimeoutError(err)) {
        activeCtx.uncertainDirectWrite = true;
        activeCtx.durableCommit = true;
        activeCtx.requiresReconciliation = true;
        activeCtx.state = 'COMMIT_STATUS_UNCERTAIN';
        activeCtx.errorCode = 'FIRESTORE_TIMEOUT';
        for (const item of normalized) {
          activeCtx.directWrites.push({
            collection: item.entry.collection,
            docId: item.cleanId,
            uncertain: true,
          });
        }
      }
      throw err;
    }

    const bundle = opts.req.app?.locals?.storeBundle as StoreBundle | undefined;
    const results: Array<Record<string, unknown> & { _rev: number; updatedAt: string }> = [];
    for (let i = 0; i < normalized.length; i += 1) {
      const item = normalized[i];
      const nextRev = committedRevs[i];
      Object.assign(item.entry.record, { _rev: nextRev, updatedAt: now });
      if (bundle) {
        markDocCommitted(bundle, item.entry.collection, item.cleanId, item.entry.record);
      }
      if (activeCtx) {
        if (activeCtx.fenceGuard) {
          activeCtx.lastFenceVerifiedAtMs = Date.now();
        }
        activeCtx.durableCommit = true;
        activeCtx.directWrites.push({
          collection: item.entry.collection,
          docId: item.cleanId,
          revision: nextRev,
        });
      }
      results.push({
        ...(item.cleanPayload as Record<string, unknown>),
        _rev: nextRev,
        updatedAt: now,
      });
    }
    return results;
  });
}

export async function commitRecordRevision<T extends Record<string, unknown>>(opts: {
  req: Request;
  collection: string;
  docId: string;
  record: T;
  actorUserId?: string;
  requireExpectedIfExisting?: boolean;
}): Promise<T & { _rev: number; updatedAt: string }> {
  const explicitRev = extractExpectedRevision(opts.req);
  const recordRev =
    typeof opts.record._rev === 'number' && Number.isFinite(opts.record._rev) && opts.record._rev > 0
      ? opts.record._rev
      : undefined;
  if (explicitRev !== undefined && recordRev !== undefined && explicitRev !== recordRev) {
    throw new FirestorePersistenceError(
      `Concurrency conflict on ${opts.collection}/${opts.docId}: expected revision ${explicitRev}, current revision is ${recordRev}.`,
      409,
      'REVISION_CONFLICT'
    );
  }
  const expectedRev =
    explicitRev !== undefined
      ? explicitRev
      : opts.requireExpectedIfExisting !== false
        ? recordRev
        : undefined;
  const saved = await withOperationLock(`rev:${opts.collection}:${opts.docId}`, () =>
    upsertEntityWithRevision(opts.collection, opts.docId, opts.record, {
      expectedRev,
      actorUserId: opts.actorUserId,
      strictRevision: expectedRev !== undefined,
      rawBody: (opts.req as { body?: unknown } | undefined)?.body,
    })
  );
  Object.assign(opts.record, { _rev: saved._rev, updatedAt: saved.updatedAt });
  const bundle = opts.req.app?.locals?.storeBundle as StoreBundle | undefined;
  if (bundle) {
    markDocCommitted(bundle, opts.collection, opts.docId, opts.record);
  }
  return saved;
}

export interface CrossDomainOperationRecord {
  operationId: string;
  idempotencyKey?: string | null;
  idempotencyDocId?: string | null;
  scope?: string | null;
  actorUserId: string;
  method: string;
  normalizedPath: string;
  requestHash: string;
  intentHash: string;
  state: OperationCommitState;
  plannedDomains: RepoDomain[];
  committedDomains: RepoDomain[];
  durablyWrittenDomains: RepoDomain[];
  failedDomain?: RepoDomain | null;
  uncertainDomain?: RepoDomain | null;
  journalIds: string[];
  directWrites: OperationDirectWriteRef[];
  uncertainDirectWrite?: boolean;
  durableCommit: boolean;
  rolledBack: boolean;
  rollbackComplete: boolean;
  requiresReconciliation: boolean;
  dirtyDomains: RepoDomain[];
  skippedConflictDocs?: string[];
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  fenceToken: number;
  resultSnapshot?: unknown;
  errorCode?: string | null;
  errorMessage?: string | null;
  recoveryNotes?: string | null;
  recoveredAt?: string | null;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string | null;
}

export interface CrossDomainOperationIntentRecord {
  operationId: string;
  intentHash: string;
  requestHash: string;
  actorUserId: string;
  scope?: string | null;
  method: string;
  normalizedPath: string;
  plannedDomains: RepoDomain[];
  sealedPayload: string;
  redactedSummary: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface CrossDomainRecoveryOutcome {
  operationId: string;
  previousState: OperationCommitState;
  newState: OperationCommitState;
  reason: string;
  dirtyDomains: RepoDomain[];
}

export interface CrossDomainRecoveryReport {
  inspectedCount: number;
  recoveredCount: number;
  needsReconciliationCount: number;
  failedBeforeCommitCount: number;
  skippedActiveLeaseCount: number;
  orphanIdempotencyResolvedCount: number;
  dirtyDomains: RepoDomain[];
  outcomes: CrossDomainRecoveryOutcome[];
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const cleanA = String(a || '').trim().toLowerCase();
  const cleanB = String(b || '').trim().toLowerCase();
  if (!cleanA || !cleanB || cleanA.length !== cleanB.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(cleanA, 'utf8'), Buffer.from(cleanB, 'utf8'));
  } catch {
    return false;
  }
}

export function computeCoordinatorIntentHash(params: {
  operationId: string;
  actorUserId: string;
  scope?: string | null;
  method: string;
  normalizedPath: string;
  plannedDomains: readonly RepoDomain[];
  requestHash: string;
  redactedPayload: unknown;
}): string {
  const envelope = canonicalizeJsonValue({
    v: 1,
    operationId: params.operationId,
    actorUserId: params.actorUserId,
    scope: params.scope ?? null,
    method: String(params.method || 'POST').toUpperCase(),
    normalizedPath: params.normalizedPath,
    plannedDomains: [...params.plannedDomains],
    requestHash: params.requestHash,
    redactedPayload: params.redactedPayload ?? null,
  });
  return crypto.createHash('sha256').update(JSON.stringify(envelope), 'utf8').digest('hex');
}

export function verifyCoordinatorIntentIntegrity(
  coord: Partial<CrossDomainOperationRecord> | undefined | null,
  intent: Partial<CrossDomainOperationIntentRecord> | undefined | null
): { ok: boolean; reason?: string; redactedPayload?: unknown } {
  if (!coord || !coord.operationId) {
    return { ok: false, reason: 'Missing coordinator record.' };
  }
  if (!intent) {
    return { ok: false, reason: 'Missing durable intent record.' };
  }
  if (intent.operationId !== coord.operationId) {
    return { ok: false, reason: 'Intent operationId mismatch.' };
  }
  if (intent.actorUserId !== coord.actorUserId) {
    return { ok: false, reason: 'Intent actorUserId mismatch.' };
  }
  if (coord.requestHash && intent.requestHash && !timingSafeHexEqual(coord.requestHash, intent.requestHash)) {
    return { ok: false, reason: 'Intent requestHash mismatch.' };
  }
  if (!coord.intentHash || !intent.intentHash || !timingSafeHexEqual(coord.intentHash, intent.intentHash)) {
    return { ok: false, reason: 'Intent hash mismatch between coordinator and intent doc.' };
  }
  if (typeof intent.sealedPayload !== 'string' || !intent.sealedPayload.trim()) {
    return { ok: false, reason: 'Missing sealed intent payload.' };
  }
  let decryptedJson = '';
  try {
    decryptedJson = decryptSensitiveField(intent.sealedPayload);
  } catch {
    return { ok: false, reason: 'Failed to decrypt sealed intent payload.' };
  }
  let parsedPayload: unknown = null;
  try {
    parsedPayload = JSON.parse(decryptedJson);
  } catch {
    return { ok: false, reason: 'Corrupted JSON in sealed intent payload.' };
  }
  const recomputedHash = computeCoordinatorIntentHash({
    operationId: coord.operationId,
    actorUserId: coord.actorUserId || 'SYSTEM',
    scope: coord.scope ?? intent.scope ?? null,
    method: coord.method || intent.method || 'POST',
    normalizedPath: coord.normalizedPath || intent.normalizedPath || '/',
    plannedDomains: Array.isArray(coord.plannedDomains) ? coord.plannedDomains : [],
    requestHash: coord.requestHash || intent.requestHash || '',
    redactedPayload: parsedPayload,
  });
  if (!timingSafeHexEqual(recomputedHash, coord.intentHash)) {
    return { ok: false, reason: 'Intent payload SHA-256 verification failed (tampered payload or hash).' };
  }
  return { ok: true, redactedPayload: parsedPayload };
}

function buildCoordinatorAndIntentDocs(
  ctx: OperationExecutionContext,
  rawBody: unknown,
  opts?: { nowIso?: string }
): {
  coordDoc: CrossDomainOperationRecord;
  intentDoc: CrossDomainOperationIntentRecord;
} {
  const nowIso = opts?.nowIso || new Date().toISOString();
  const redactedPayload = redactPiiAndSecretsDeep(rawBody ?? null);
  const sealedPayload = encryptSensitiveField(JSON.stringify(redactedPayload));
  const intentHash = computeCoordinatorIntentHash({
    operationId: ctx.operationId,
    actorUserId: ctx.actorUserId,
    scope: ctx.scope ?? null,
    method: ctx.method,
    normalizedPath: ctx.normalizedPath,
    plannedDomains: ctx.plannedDomains,
    requestHash: ctx.requestHash,
    redactedPayload,
  });
  ctx.intentHash = intentHash;

  const coordDoc: CrossDomainOperationRecord = {
    operationId: ctx.operationId,
    idempotencyKey: ctx.idempotencyKey ?? null,
    idempotencyDocId: ctx.idempotencyDocId ?? null,
    scope: ctx.scope ?? null,
    actorUserId: ctx.actorUserId,
    method: ctx.method,
    normalizedPath: ctx.normalizedPath,
    requestHash: ctx.requestHash,
    intentHash,
    state: ctx.state === 'CREATED' ? 'IN_PROGRESS' : ctx.state,
    plannedDomains: [...ctx.plannedDomains],
    committedDomains: [...ctx.committedDomains],
    durablyWrittenDomains: [...ctx.durablyWrittenDomains],
    failedDomain: ctx.failedDomain ?? null,
    uncertainDomain: ctx.uncertainDomain ?? null,
    journalIds: [...ctx.journalIds],
    directWrites: ctx.directWrites.map((d) => ({ ...d })),
    uncertainDirectWrite: Boolean(ctx.uncertainDirectWrite),
    durableCommit: Boolean(ctx.durableCommit),
    rolledBack: Boolean(ctx.rolledBack),
    rollbackComplete: Boolean(ctx.rollbackComplete),
    requiresReconciliation: Boolean(ctx.requiresReconciliation),
    dirtyDomains: [...ctx.dirtyDomains],
    leaseOwner: ctx.leaseOwner,
    leaseExpiresAt: ctx.leaseExpiresAt,
    fenceToken: Math.max(1, Number(ctx.fenceToken || 1)),
    createdAt: nowIso,
    updatedAt: nowIso,
    expiresAt: new Date(Date.now() + COMPLETED_IDEMPOTENCY_TTL_MS).toISOString(),
  };

  const intentDoc: CrossDomainOperationIntentRecord = {
    operationId: ctx.operationId,
    intentHash,
    requestHash: ctx.requestHash,
    actorUserId: ctx.actorUserId,
    scope: ctx.scope ?? null,
    method: ctx.method,
    normalizedPath: ctx.normalizedPath,
    plannedDomains: [...ctx.plannedDomains],
    sealedPayload,
    redactedSummary:
      redactedPayload && typeof redactedPayload === 'object' && !Array.isArray(redactedPayload)
        ? (redactedPayload as Record<string, unknown>)
        : { value: redactedPayload },
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  return { coordDoc, intentDoc };
}

export async function persistOperationCoordinatorStart(
  firestore: Firestore,
  ctx: OperationExecutionContext,
  rawBody?: unknown
): Promise<CrossDomainOperationRecord> {
  if (ctx.state === 'CREATED') {
    ctx.state = 'IN_PROGRESS';
  }
  const cleanOpId = sanitizeKey(ctx.operationId);
  const nowIso = new Date().toISOString();
  ctx.fenceToken = Math.max(1, Number(ctx.fenceToken || 1));
  ctx.leaseExpiresAt = new Date(Date.now() + OPERATION_LEASE_TTL_MS).toISOString();

  const { coordDoc, intentDoc } = buildCoordinatorAndIntentDocs(ctx, rawBody, { nowIso });
  const coordRef = firestore.collection(CROSS_DOMAIN_OPS_COLLECTION).doc(cleanOpId);
  const intentRef = firestore.collection(CROSS_DOMAIN_INTENTS_COLLECTION).doc(cleanOpId);

  await assertRequiredAdminFirestoreWrite(`${CROSS_DOMAIN_OPS_COLLECTION}/start/${cleanOpId}`, async () => {
    if (typeof (firestore as unknown as { runTransaction?: unknown }).runTransaction === 'function') {
      await firestore.runTransaction(async (tx) => {
        const existingSnap = await tx.get(coordRef);
        if (existingSnap.exists) {
          const existing = existingSnap.data() as Partial<CrossDomainOperationRecord> | undefined;
          if (
            typeof existing?.fenceToken === 'number' &&
            (existing.fenceToken !== ctx.fenceToken ||
              (existing.leaseOwner && existing.leaseOwner !== ctx.leaseOwner))
          ) {
            throw new FirestorePersistenceError(
              `Operation coordinator ${cleanOpId} is owned by another active/fenced worker.`,
              409,
              'STALE_LEASE_FENCE'
            );
          }
        }
        tx.set(coordRef, stripUndefinedDeep(coordDoc) as unknown as Record<string, unknown>);
        tx.set(intentRef, stripUndefinedDeep(intentDoc) as unknown as Record<string, unknown>);
      });
    } else {
      await writeOpsSliceBatch(firestore, [
        {
          collection: CROSS_DOMAIN_OPS_COLLECTION,
          id: cleanOpId,
          data: stripUndefinedDeep(coordDoc) as unknown as Record<string, unknown>,
          overwriteExact: true,
        },
        {
          collection: CROSS_DOMAIN_INTENTS_COLLECTION,
          id: cleanOpId,
          data: stripUndefinedDeep(intentDoc) as unknown as Record<string, unknown>,
          overwriteExact: true,
        },
      ]);
    }
  });

  ctx.coordinatorPersisted = true;
  ctx.lastFenceVerifiedAtMs = Date.now();
  ctx.fenceGuard = {
    operationId: ctx.operationId,
    fenceToken: ctx.fenceToken,
    leaseOwner: ctx.leaseOwner,
  };
  return coordDoc;
}

export async function acquireOperationLease(
  firestore: Firestore,
  operationId: string,
  workerId: string,
  opts?: { expectRecovery?: boolean; nowMs?: number }
): Promise<{
  acquired: boolean;
  fenceToken: number;
  record?: CrossDomainOperationRecord;
  reason?: string;
}> {
  const cleanId = sanitizeKey(operationId);
  if (!cleanId) return { acquired: false, fenceToken: 0, reason: 'EMPTY_OPERATION_ID' };
  const ref = firestore.collection(CROSS_DOMAIN_OPS_COLLECTION).doc(cleanId);
  const nowMs = opts?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const nextLeaseExpiresAt = new Date(nowMs + OPERATION_LEASE_TTL_MS).toISOString();

  if (typeof (firestore as unknown as { runTransaction?: unknown }).runTransaction !== 'function') {
    throw new FirestorePersistenceError(
      'Transactional Firestore adapter (runTransaction) is required for operation lease acquisition.',
      503,
      'FIRESTORE_TRANSACTION_REQUIRED'
    );
  }

  let out: {
    acquired: boolean;
    fenceToken: number;
    record?: CrossDomainOperationRecord;
    reason?: string;
  } = { acquired: false, fenceToken: 0 };

  await firestore.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) {
      out = { acquired: false, fenceToken: 0, reason: 'NOT_FOUND' };
      return;
    }
    const cur = snap.data() as CrossDomainOperationRecord;
    const curLeaseExpMs = cur.leaseExpiresAt ? Date.parse(cur.leaseExpiresAt) : NaN;
    const activeOther =
      Boolean(cur.leaseOwner) &&
      cur.leaseOwner !== workerId &&
      Number.isFinite(curLeaseExpMs) &&
      curLeaseExpMs > nowMs;
    if (activeOther) {
      out = {
        acquired: false,
        fenceToken: Number(cur.fenceToken || 0),
        record: cur,
        reason: 'ACTIVE_LEASE_HELD',
      };
      return;
    }
    const nextFence = Math.max(0, Number(cur.fenceToken || 0)) + 1;
    const nextDoc: CrossDomainOperationRecord = {
      ...cur,
      fenceToken: nextFence,
      leaseOwner: workerId,
      leaseExpiresAt: nextLeaseExpiresAt,
      ...(opts?.expectRecovery ? { state: 'RECOVERY_IN_PROGRESS' as OperationCommitState } : {}),
      updatedAt: nowIso,
    };
    tx.set(ref, stripUndefinedDeep(nextDoc) as unknown as Record<string, unknown>, { merge: true });
    out = { acquired: true, fenceToken: nextFence, record: nextDoc };
  });
  return out;
}

export async function verifyAndRenewOperationLease(
  firestore: Firestore,
  operationId: string,
  workerId: string,
  expectedFenceToken: number,
  nowMs = Date.now()
): Promise<boolean> {
  const cleanId = sanitizeKey(operationId);
  if (!cleanId) return false;
  if (typeof (firestore as unknown as { runTransaction?: unknown }).runTransaction !== 'function') {
    throw new FirestorePersistenceError(
      'Transactional Firestore adapter (runTransaction) is required for operation lease renewal.',
      503,
      'FIRESTORE_TRANSACTION_REQUIRED'
    );
  }
  const ref = firestore.collection(CROSS_DOMAIN_OPS_COLLECTION).doc(cleanId);
  const nowIso = new Date(nowMs).toISOString();
  const nextExp = new Date(nowMs + OPERATION_LEASE_TTL_MS).toISOString();

  let valid = false;
  await firestore.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    const cur = snap.data() as Partial<CrossDomainOperationRecord> | undefined;
    const curExpMs = cur?.leaseExpiresAt ? Date.parse(cur.leaseExpiresAt) : NaN;
    if (
      !cur ||
      cur.leaseOwner !== workerId ||
      Number(cur.fenceToken) !== expectedFenceToken ||
      !cur.leaseExpiresAt ||
      !Number.isFinite(curExpMs) ||
      curExpMs <= nowMs
    ) {
      return;
    }
    const renewed = stripUndefinedDeep({
      ...cur,
      leaseExpiresAt: nextExp,
      updatedAt: nowIso,
    }) as Record<string, unknown>;
    tx.set(ref, renewed, { merge: true });
    valid = true;
  });
  return valid;
}

export async function finalizeCoordinatorWithFenceCheck(
  firestore: Firestore,
  operationId: string,
  workerId: string,
  expectedFenceToken: number,
  patch: Partial<CrossDomainOperationRecord> & { keepLease?: boolean },
  opts?: { nowMs?: number }
): Promise<CrossDomainOperationRecord> {
  const cleanId = sanitizeKey(operationId);
  if (typeof (firestore as unknown as { runTransaction?: unknown }).runTransaction !== 'function') {
    throw new FirestorePersistenceError(
      'Transactional Firestore adapter (runTransaction) is required for coordinator finalization.',
      503,
      'FIRESTORE_TRANSACTION_REQUIRED'
    );
  }
  const ref = firestore.collection(CROSS_DOMAIN_OPS_COLLECTION).doc(cleanId);
  const nowMs = opts?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const { keepLease, ...cleanPatch } = patch;
  const updateData = stripUndefinedDeep({
    ...cleanPatch,
    ...(keepLease ? {} : { leaseOwner: null, leaseExpiresAt: null }),
    updatedAt: cleanPatch.updatedAt || nowIso,
  }) as Record<string, unknown>;

  let updatedRecord: CrossDomainOperationRecord | null = null;
  await assertRequiredAdminFirestoreWrite(`${CROSS_DOMAIN_OPS_COLLECTION}/finalize/${cleanId}`, async () => {
    await firestore.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        throw new FirestorePersistenceError(
          `Coordinator record ${cleanId} missing during finalization.`,
          503,
          'COORDINATOR_FINALIZATION_FAILED'
        );
      }
      const cur = snap.data() as CrossDomainOperationRecord;
      const curExpMs = cur.leaseExpiresAt ? Date.parse(cur.leaseExpiresAt) : NaN;
      const leaseExpired = Boolean(
        cur.leaseExpiresAt && (!Number.isFinite(curExpMs) || curExpMs <= nowMs)
      );
      if (
        Number(cur.fenceToken) !== expectedFenceToken ||
        cur.leaseOwner !== workerId ||
        leaseExpired
      ) {
        throw new FirestorePersistenceError(
          leaseExpired
            ? `Expired lease rejected finalizing ${cleanId} (lease expired at ${cur.leaseExpiresAt}).`
            : `Stale worker fence rejected finalizing ${cleanId} (expected fence ${expectedFenceToken}, current ${cur.fenceToken}).`,
          409,
          'STALE_LEASE_FENCE'
        );
      }
      const merged = { ...cur, ...updateData } as CrossDomainOperationRecord;
      tx.set(ref, stripUndefinedDeep(merged) as unknown as Record<string, unknown>, { merge: true });
      updatedRecord = merged;
    });
  });

  return updatedRecord!;
}

export async function claimCoordinatorAndIdempotency<T = Record<string, unknown>>(params: {
  firestore: Firestore;
  ctx: OperationExecutionContext;
  cleanKey: string;
  rawKey: string;
  scope: string;
  actorUserId: string;
  requestHash: string;
  rawBody?: unknown;
  nowMs?: number;
}): Promise<{
  duplicate: boolean;
  resultSnapshot?: T;
}> {
  const { firestore, ctx, cleanKey, rawKey, scope, actorUserId, requestHash } = params;
  const nowMs = params.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const idempRef = firestore.collection('idempotencyKeys').doc(cleanKey);

  let journalEvidenceForExistingOp = false;
  let existingResult: T | undefined = undefined;
  let hasReplay = false;
  let blockedReconciliationError: { code: string; message: string } | null = null;
  const { coordDoc, intentDoc } = buildCoordinatorAndIntentDocs(ctx, params.rawBody, { nowIso });
  const coordRef = firestore.collection(CROSS_DOMAIN_OPS_COLLECTION).doc(sanitizeKey(ctx.operationId));
  const intentRef = firestore.collection(CROSS_DOMAIN_INTENTS_COLLECTION).doc(sanitizeKey(ctx.operationId));

  await assertRequiredAdminFirestoreWrite(`idempotencyKeys/check/${cleanKey}`, async () => {
    let auditedExpiredOpId = '';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let needsJournalAuditOpId = '';
      await firestore.runTransaction(async (tx) => {
        const snap = await tx.get(idempRef);
        if (snap.exists) {
          const data = snap.data() as {
            status?: string;
            resultSnapshot?: T;
            updatedAt?: string;
            leaseExpiresAt?: string;
            expiresAt?: string;
            requestHash?: string;
            actorUserId?: string;
            operationId?: string;
          } | undefined;

          if (data?.actorUserId && data.actorUserId !== actorUserId) {
            throw new FirestorePersistenceError(
              `Idempotency key (${scope}) cannot be reused by a different actor.`,
              409,
              'IDEMPOTENCY_KEY_ACTOR_MISMATCH'
            );
          }
          if (data?.requestHash && data.requestHash !== requestHash) {
            throw new FirestorePersistenceError(
              `Idempotency key (${scope}) was already claimed with a different request payload.`,
              409,
              'IDEMPOTENCY_KEY_PAYLOAD_MISMATCH'
            );
          }

          const linkedCoordSnap = data?.operationId
            ? await tx.get(firestore.collection(CROSS_DOMAIN_OPS_COLLECTION).doc(sanitizeKey(data.operationId)))
            : null;
          const linkedCoord = linkedCoordSnap?.exists
            ? (linkedCoordSnap.data() as CrossDomainOperationRecord)
            : undefined;

          if (
            data?.status === 'COMMITTED' ||
            data?.status === 'FULL_SUCCESS' ||
            data?.status === 'DOMAIN_COMMITTED' ||
            data?.status === 'RECOVERED'
          ) {
            if (data.resultSnapshot !== undefined) {
              existingResult = data.resultSnapshot;
              hasReplay = true;
              return;
            }
            if (linkedCoord?.resultSnapshot !== undefined) {
              existingResult = linkedCoord.resultSnapshot as T;
              hasReplay = true;
              return;
            }
          }

          if (
            data?.status === 'PARTIAL_COMMIT' ||
            data?.status === 'COMMIT_STATUS_UNCERTAIN' ||
            data?.status === 'NEEDS_RECONCILIATION' ||
            data?.status === 'RECOVERY_IN_PROGRESS'
          ) {
            throw new FirestorePersistenceError(
              `Operation for idempotency key (${scope}) is in state ${data.status} and requires reconciliation before retrying.`,
              409,
              data.status === 'COMMIT_STATUS_UNCERTAIN'
                ? 'IDEMPOTENCY_OPERATION_UNCERTAIN'
                : 'IDEMPOTENCY_RECONCILIATION_REQUIRED'
            );
          }

          if (data?.status === 'IN_PROGRESS') {
            const leaseExpMs = data.leaseExpiresAt
              ? Date.parse(data.leaseExpiresAt)
              : data.updatedAt
                ? Date.parse(data.updatedAt) + IN_PROGRESS_STALE_MS
                : NaN;
            const isStale = Number.isFinite(leaseExpMs) && nowMs >= leaseExpMs;
            if (!isStale) {
              throw new FirestorePersistenceError(
                `Duplicate concurrent request detected for idempotency key (${scope}).`,
                409,
                'DUPLICATE_IDEMPOTENT_REQUEST'
              );
            }

            // Lease is EXPIRED -> inspect linked coordinator & journal evidence before deciding.
            if (
              linkedCoord &&
              (linkedCoord.state === 'FULL_SUCCESS' ||
                linkedCoord.state === 'DOMAIN_COMMITTED' ||
                linkedCoord.state === 'RECOVERED') &&
              linkedCoord.resultSnapshot !== undefined
            ) {
              tx.set(
                idempRef,
                {
                  status: linkedCoord.state === 'RECOVERED' ? 'RECOVERED' : 'COMMITTED',
                  resultSnapshot: linkedCoord.resultSnapshot,
                  updatedAt: nowIso,
                },
                { merge: true }
              );
              existingResult = linkedCoord.resultSnapshot as T;
              hasReplay = true;
              return;
            }

            const candidateZeroWritesAborted = Boolean(
              linkedCoord &&
                linkedCoord.state === 'FAILED_BEFORE_COMMIT' &&
                linkedCoord.durablyWrittenDomains.length === 0 &&
                linkedCoord.directWrites.length === 0 &&
                linkedCoord.journalIds.length === 0 &&
                !linkedCoord.uncertainDirectWrite
            );

            if (
              attempt === 0 &&
              candidateZeroWritesAborted &&
              data.operationId &&
              auditedExpiredOpId !== data.operationId
            ) {
              needsJournalAuditOpId = data.operationId;
              return;
            }

            const provenZeroWritesAborted =
              candidateZeroWritesAborted && !journalEvidenceForExistingOp;

            if (!provenZeroWritesAborted) {
              // Orphan or expired in-progress mutation where durable write may already have happened -> block and flag reconciliation.
              tx.set(
                idempRef,
                {
                  status: 'NEEDS_RECONCILIATION',
                  requiresReconciliation: true,
                  errorCode: 'EXPIRED_IN_PROGRESS_REQUIRES_RECONCILIATION',
                  updatedAt: nowIso,
                },
                { merge: true }
              );
              if (linkedCoordSnap?.exists && linkedCoord?.state === 'IN_PROGRESS') {
                tx.set(
                  linkedCoordSnap.ref,
                  {
                    state: 'NEEDS_RECONCILIATION',
                    requiresReconciliation: true,
                    errorCode: 'EXPIRED_IN_PROGRESS_REQUIRES_RECONCILIATION',
                    leaseOwner: null,
                    leaseExpiresAt: null,
                    updatedAt: nowIso,
                  },
                  { merge: true }
                );
              }
              blockedReconciliationError = {
                code: 'IDEMPOTENCY_RECONCILIATION_REQUIRED',
                message: `Previous in-flight operation for idempotency key (${scope}) expired without proven rollback and requires reconciliation.`,
              };
              return;
            }
          }
          // FAILED_BEFORE_COMMIT (with matching actor & requestHash) is allowed to retry cleanly under new operationId.
        }

        // Atomically claim idempotency key + coordinator + intent in ONE transaction!
        tx.set(
          idempRef,
          stripUndefinedDeep({
            key: cleanKey,
            rawKey,
            scope,
            actorUserId,
            requestHash,
            intentHash: ctx.intentHash,
            operationId: ctx.operationId,
            fenceToken: ctx.fenceToken,
            status: 'IN_PROGRESS',
            leaseOwner: ctx.leaseOwner,
            leaseExpiresAt: ctx.leaseExpiresAt,
            createdAt: nowIso,
            updatedAt: nowIso,
            expiresAt: new Date(nowMs + OPERATION_LEASE_TTL_MS).toISOString(),
          }) as Record<string, unknown>
        );
        tx.set(coordRef, stripUndefinedDeep(coordDoc) as unknown as Record<string, unknown>);
        tx.set(intentRef, stripUndefinedDeep(intentDoc) as unknown as Record<string, unknown>);
      });

      if (!needsJournalAuditOpId) {
        break;
      }
      auditedExpiredOpId = needsJournalAuditOpId;
      const jDocs = await readCollectionDocs(firestore, MULTI_BATCH_JOURNAL_COLLECTION).catch(() => []);
      journalEvidenceForExistingOp = jDocs.some(
        (j) => String(j.data?.operationId || '') === String(needsJournalAuditOpId)
      );
    }
  });

  if (blockedReconciliationError) {
    const errInfo = blockedReconciliationError as { code: string; message: string };
    throw new FirestorePersistenceError(errInfo.message, 409, errInfo.code);
  }

  if (hasReplay) {
    ctx.idempotentReplay = true;
    return { duplicate: true, resultSnapshot: existingResult };
  }

  ctx.coordinatorPersisted = true;
  ctx.lastFenceVerifiedAtMs = Date.now();
  ctx.state = 'IN_PROGRESS';
  ctx.fenceGuard = {
    operationId: ctx.operationId,
    fenceToken: ctx.fenceToken,
    leaseOwner: ctx.leaseOwner,
  };
  return { duplicate: false };
}

export async function recoverCrossDomainOperations(
  firestore: Firestore,
  opts?: { workerId?: string; stores?: StoreBundle; nowMs?: number }
): Promise<CrossDomainRecoveryReport> {
  const workerId = opts?.workerId || `coord_rec_${PROCESS_WORKER_ID}`;
  const nowMs = opts?.nowMs ?? Date.now();
  const report: CrossDomainRecoveryReport = {
    inspectedCount: 0,
    recoveredCount: 0,
    needsReconciliationCount: 0,
    failedBeforeCommitCount: 0,
    skippedActiveLeaseCount: 0,
    orphanIdempotencyResolvedCount: 0,
    dirtyDomains: [],
    outcomes: [],
  };

  const coordDocs = await readCollectionDocs(firestore, CROSS_DOMAIN_OPS_COLLECTION);
  const allIdempDocs = coordDocs.length > 0
    ? await readCollectionDocs(firestore, 'idempotencyKeys').catch(() => [])
    : [];

  const actionableStates = new Set<OperationCommitState>([
    'CREATED',
    'IN_PROGRESS',
    'DOMAIN_COMMITTED',
    'PARTIAL_COMMIT',
    'COMMIT_STATUS_UNCERTAIN',
    'RECOVERY_IN_PROGRESS',
  ]);

  const dirtySet = new Set<RepoDomain>();
  const knownCoordIds = new Set<string>(coordDocs.map((d) => sanitizeKey(String(d.data?.operationId || d.id))));

  const actionable = coordDocs.filter((d) =>
    actionableStates.has((d.data?.state as OperationCommitState) || 'CREATED')
  );

  let journalDocsCache: Array<{ id: string; data: Record<string, unknown> }> | null = null;
  const loadJournals = async () => {
    if (!journalDocsCache) {
      journalDocsCache = await readCollectionDocs(firestore, MULTI_BATCH_JOURNAL_COLLECTION).catch(() => []);
    }
    return journalDocsCache;
  };

  for (const docEntry of actionable) {
    report.inspectedCount += 1;
    const op = docEntry.data as unknown as CrossDomainOperationRecord;
    const opId = sanitizeKey(String(op.operationId || docEntry.id));
    const prevState = op.state || 'CREATED';
    const leaseExpMs = op.leaseExpiresAt ? Date.parse(op.leaseExpiresAt) : NaN;
    if (
      op.leaseOwner &&
      op.leaseOwner !== workerId &&
      Number.isFinite(leaseExpMs) &&
      leaseExpMs > nowMs
    ) {
      report.skippedActiveLeaseCount += 1;
      continue;
    }

    const intentSnap = await firestore
      .collection(CROSS_DOMAIN_INTENTS_COLLECTION)
      .doc(opId)
      .get()
      .catch(() => null);
    const intentDoc = intentSnap?.exists
      ? (intentSnap.data() as CrossDomainOperationIntentRecord)
      : undefined;

    const intentCheck = verifyCoordinatorIntentIntegrity(op, intentDoc);
    const leaseRes = await acquireOperationLease(firestore, opId, workerId, {
      expectRecovery: true,
      nowMs,
    });
    if (!leaseRes.acquired) {
      if (leaseRes.reason === 'ACTIVE_LEASE_HELD') {
        report.skippedActiveLeaseCount += 1;
      }
      continue;
    }

    const fenceToken = leaseRes.fenceToken;
    const recNowIso = new Date(nowMs).toISOString();
    const opDomains = Array.isArray(op.plannedDomains) ? op.plannedDomains : [];
    const linkedIdempId = op.idempotencyDocId ? sanitizeKey(op.idempotencyDocId) : '';

    const updateLinkedIdemp = async (
      status: OperationCommitState,
      extra?: Record<string, unknown>
    ) => {
      if (!linkedIdempId) return;
      const ttlMs =
        status === 'FAILED_BEFORE_COMMIT'
          ? FAILED_BEFORE_COMMIT_IDEMPOTENCY_TTL_MS
          : COMPLETED_IDEMPOTENCY_TTL_MS;
      await firestore
        .collection('idempotencyKeys')
        .doc(linkedIdempId)
        .set(
          stripUndefinedDeep({
            status,
            operationId: opId,
            durableCommit: status !== 'FAILED_BEFORE_COMMIT' && Boolean(op.durableCommit || status === 'RECOVERED'),
            requiresReconciliation: status === 'NEEDS_RECONCILIATION',
            ...(extra ?? {}),
            expiresAt: new Date(nowMs + ttlMs).toISOString(),
            updatedAt: recNowIso,
          }) as Record<string, unknown>,
          { merge: true }
        )
        .catch(() => {});
    };

    if (!intentCheck.ok) {
      await finalizeCoordinatorWithFenceCheck(firestore, opId, workerId, fenceToken, {
        state: 'NEEDS_RECONCILIATION',
        requiresReconciliation: true,
        errorCode: 'INTENT_VERIFICATION_FAILED',
        recoveryNotes: intentCheck.reason || 'Intent missing or hash tampered.',
        dirtyDomains: opDomains,
      }, { nowMs });
      await updateLinkedIdemp('NEEDS_RECONCILIATION', {
        errorCode: 'INTENT_VERIFICATION_FAILED',
      });
      for (const d of opDomains) dirtySet.add(d);
      report.needsReconciliationCount += 1;
      report.outcomes.push({
        operationId: opId,
        previousState: prevState,
        newState: 'NEEDS_RECONCILIATION',
        reason: intentCheck.reason || 'Intent integrity check failed',
        dirtyDomains: opDomains,
      });
      continue;
    }

    const allJournals = await loadJournals();
    const opJournalIds = Array.from(
      new Set<string>([
        ...(Array.isArray(op.journalIds) ? op.journalIds : []),
        ...allJournals
          .filter((j) => String(j.data?.operationId || '') === opId)
          .map((j) => String(j.data?.journalId || j.id)),
      ])
    );
    const linkedJournals = opJournalIds
      .map((jid) => allJournals.find((j) => String(j.data?.journalId || j.id) === jid)?.data as MultiBatchJournalRecord | undefined)
      .filter((j): j is MultiBatchJournalRecord => Boolean(j));

    const hasDurableDomains = Array.isArray(op.durablyWrittenDomains) && op.durablyWrittenDomains.length > 0;
    const hasDirectWrites = Array.isArray(op.directWrites) && op.directWrites.length > 0;
    const hasUncertain = Boolean(op.uncertainDirectWrite) || Boolean(op.uncertainDomain) || prevState === 'COMMIT_STATUS_UNCERTAIN';

    if (hasUncertain) {
      await finalizeCoordinatorWithFenceCheck(firestore, opId, workerId, fenceToken, {
        state: 'NEEDS_RECONCILIATION',
        durableCommit: true,
        rolledBack: false,
        rollbackComplete: false,
        requiresReconciliation: true,
        dirtyDomains: opDomains,
        errorCode: op.errorCode || 'UNCERTAIN_COMMIT_REQUIRES_RECONCILIATION',
        recoveryNotes: 'Uncertain write/timeout state is never auto-replayed or deleted; manual/live reconciliation required.',
      }, { nowMs });
      await updateLinkedIdemp('NEEDS_RECONCILIATION', {
        errorCode: 'UNCERTAIN_COMMIT_REQUIRES_RECONCILIATION',
      });
      for (const d of opDomains) dirtySet.add(d);
      report.needsReconciliationCount += 1;
      report.outcomes.push({
        operationId: opId,
        previousState: prevState,
        newState: 'NEEDS_RECONCILIATION',
        reason: 'Uncertain commit state preserved safely for reconciliation',
        dirtyDomains: opDomains,
      });
      continue;
    }

    if (prevState === 'DOMAIN_COMMITTED') {
      const unfinishedJournal = linkedJournals.some(
        (j) => j.status === 'IN_PROGRESS' || j.status === 'FAILED_PARTIAL'
      );
      if (unfinishedJournal) {
        await finalizeCoordinatorWithFenceCheck(firestore, opId, workerId, fenceToken, {
          state: 'NEEDS_RECONCILIATION',
          durableCommit: true,
          requiresReconciliation: true,
          dirtyDomains: opDomains,
          recoveryNotes: 'DOMAIN_COMMITTED coordinator has unfinished multi-batch journal.',
        }, { nowMs });
        await updateLinkedIdemp('NEEDS_RECONCILIATION');
        for (const d of opDomains) dirtySet.add(d);
        report.needsReconciliationCount += 1;
        report.outcomes.push({
          operationId: opId,
          previousState: prevState,
          newState: 'NEEDS_RECONCILIATION',
          reason: 'Linked journal incomplete',
          dirtyDomains: opDomains,
        });
      } else {
        await finalizeCoordinatorWithFenceCheck(firestore, opId, workerId, fenceToken, {
          state: 'RECOVERED',
          durableCommit: true,
          rolledBack: false,
          rollbackComplete: false,
          requiresReconciliation: false,
          dirtyDomains: opDomains,
          recoveredAt: recNowIso,
          recoveryNotes: 'Post-commit finalization recovered safely to RECOVERED without re-executing business mutation.',
        }, { nowMs });
        await updateLinkedIdemp('RECOVERED', {
          ...(op.resultSnapshot !== undefined ? { resultSnapshot: op.resultSnapshot } : {}),
        });
        for (const d of opDomains) dirtySet.add(d);
        report.recoveredCount += 1;
        report.outcomes.push({
          operationId: opId,
          previousState: prevState,
          newState: 'RECOVERED',
          reason: 'Finalized post-commit DOMAIN_COMMITTED coordinator & idempotency link',
          dirtyDomains: opDomains,
        });
      }
      continue;
    }

    if (prevState === 'PARTIAL_COMMIT') {
      const safelyRolledBack =
        Boolean(op.rolledBack) &&
        Boolean(op.rollbackComplete) &&
        (!Array.isArray(op.skippedConflictDocs) || op.skippedConflictDocs.length === 0) &&
        !hasDurableDomains &&
        !op.directWrites.some((w) => !w.compensated);

      if (safelyRolledBack) {
        await finalizeCoordinatorWithFenceCheck(firestore, opId, workerId, fenceToken, {
          state: 'RECOVERED',
          durableCommit: false,
          rolledBack: true,
          rollbackComplete: true,
          requiresReconciliation: false,
          recoveredAt: recNowIso,
          recoveryNotes: 'Partial write was already verified rolled back completely.',
        }, { nowMs });
        await updateLinkedIdemp('FAILED_BEFORE_COMMIT', {
          rolledBack: true,
          rollbackComplete: true,
        });
        report.recoveredCount += 1;
        report.outcomes.push({
          operationId: opId,
          previousState: prevState,
          newState: 'RECOVERED',
          reason: 'Verified complete compensated rollback',
          dirtyDomains: [],
        });
      } else {
        // NEVER blindly delete committed financial documents or cross-domain writes on PARTIAL_COMMIT.
        await finalizeCoordinatorWithFenceCheck(firestore, opId, workerId, fenceToken, {
          state: 'NEEDS_RECONCILIATION',
          durableCommit: true,
          rolledBack: false,
          rollbackComplete: false,
          requiresReconciliation: true,
          dirtyDomains: opDomains,
          recoveryNotes: 'Partial cross-domain/financial commit requires reconciliation; committed docs preserved.',
        }, { nowMs });
        await updateLinkedIdemp('NEEDS_RECONCILIATION');
        for (const d of opDomains) dirtySet.add(d);
        report.needsReconciliationCount += 1;
        report.outcomes.push({
          operationId: opId,
          previousState: prevState,
          newState: 'NEEDS_RECONCILIATION',
          reason: 'Preserved durable partial commit for safe reconciliation',
          dirtyDomains: opDomains,
        });
      }
      continue;
    }

    // CREATED / IN_PROGRESS / RECOVERY_IN_PROGRESS with expired lease
    if (!hasDurableDomains && !hasDirectWrites && opJournalIds.length === 0) {
      await finalizeCoordinatorWithFenceCheck(firestore, opId, workerId, fenceToken, {
        state: 'FAILED_BEFORE_COMMIT',
        durableCommit: false,
        rolledBack: true,
        rollbackComplete: true,
        requiresReconciliation: false,
        recoveredAt: recNowIso,
        recoveryNotes: 'Interrupted before any durable journal or direct write; closed cleanly as FAILED_BEFORE_COMMIT.',
      }, { nowMs });
      await updateLinkedIdemp('FAILED_BEFORE_COMMIT', {
        rolledBack: true,
        rollbackComplete: true,
      });
      report.failedBeforeCommitCount += 1;
      report.outcomes.push({
        operationId: opId,
        previousState: prevState,
        newState: 'FAILED_BEFORE_COMMIT',
        reason: 'Abandoned pre-commit operation closed cleanly with zero durable writes',
        dirtyDomains: [],
      });
      continue;
    }

    // In-flight op with durable writes or journals -> never blind delete financial/cross-domain docs.
    await finalizeCoordinatorWithFenceCheck(firestore, opId, workerId, fenceToken, {
      state: 'NEEDS_RECONCILIATION',
      durableCommit: true,
      rolledBack: false,
      rollbackComplete: false,
      requiresReconciliation: true,
      dirtyDomains: opDomains,
      recoveryNotes: 'Interrupted in-flight operation with durable/journal evidence flagged for reconciliation.',
    }, { nowMs });
    await updateLinkedIdemp('NEEDS_RECONCILIATION');
    for (const d of opDomains) dirtySet.add(d);
    report.needsReconciliationCount += 1;
    report.outcomes.push({
      operationId: opId,
      previousState: prevState,
      newState: 'NEEDS_RECONCILIATION',
      reason: 'Interrupted operation with durable/journal artifacts flagged for reconciliation',
      dirtyDomains: opDomains,
    });
  }

  // Detect & resolve orphan idempotencyKeys docs missing any crossDomainOperations doc.
  for (const idoc of allIdempDocs) {
    const idata = idoc.data as {
      status?: string;
      operationId?: string;
      leaseExpiresAt?: string;
      updatedAt?: string;
    };
    if (idata?.status !== 'IN_PROGRESS') continue;
    const expMs = idata.leaseExpiresAt
      ? Date.parse(idata.leaseExpiresAt)
      : idata.updatedAt
        ? Date.parse(idata.updatedAt) + IN_PROGRESS_STALE_MS
        : NaN;
    if (!Number.isFinite(expMs) || nowMs < expMs) continue;
    const opRefId = idata.operationId ? sanitizeKey(idata.operationId) : '';
    if (!opRefId || !knownCoordIds.has(opRefId)) {
      await firestore
        .collection('idempotencyKeys')
        .doc(sanitizeKey(idoc.id))
        .set(
          {
            status: 'NEEDS_RECONCILIATION',
            requiresReconciliation: true,
            errorCode: 'ORPHAN_IDEMPOTENCY_RECORD',
            updatedAt: new Date(nowMs).toISOString(),
          },
          { merge: true }
        )
        .catch(() => {});
      report.orphanIdempotencyResolvedCount += 1;
    }
  }

  report.dirtyDomains = Array.from(dirtySet);
  if (opts?.stores && report.dirtyDomains.length > 0) {
    markDomainsDirty(opts.stores, report.dirtyDomains, { staleInstanceDetected: true });
  }
  return report;
}

export async function executeIdempotentMutation<T>(opts: {
  req: Request;
  res: Response;
  scope: string;
  actorUserId: string;
  lockKey?: string;
  fallbackIdempotencyKey?: string;
  run: () => T | Promise<T>;
}): Promise<{ duplicate: boolean; result: T }> {
  const rawKey = extractIdempotencyKey(opts.req) || (opts.fallbackIdempotencyKey ? opts.fallbackIdempotencyKey.trim() : '');
  const activeCtx = operationContextStorage.getStore();

  const executeUnlocked = async (): Promise<{ duplicate: boolean; result: T }> => {
    if (!rawKey) {
      const result = await opts.run();
      return { duplicate: false, result };
    }

    const cleanKey = sanitizeKey(`${opts.scope}__${rawKey}`);
    const reqHash =
      activeCtx?.requestHash && activeCtx.requestHash.length > 0
        ? activeCtx.requestHash
        : computeCanonicalRequestHash({
            method: (opts.req as { method?: string }).method || 'POST',
            path: (opts.req as { path?: string }).path || `/${opts.scope}`,
            originalUrl: (opts.req as { originalUrl?: string }).originalUrl,
            body: (opts.req as { body?: unknown }).body ?? null,
            actorScope: opts.actorUserId,
          });
    if (activeCtx) {
      if (opts.actorUserId && opts.actorUserId !== 'SYSTEM') {
        activeCtx.actorUserId = opts.actorUserId;
      }
      activeCtx.scope = opts.scope;
      activeCtx.idempotencyKey = rawKey;
      activeCtx.idempotencyDocId = cleanKey;
      if (!activeCtx.requestHash) activeCtx.requestHash = reqHash;
    }

    if (!isFirebaseAdminActive()) {
      if (isAuthoritativeFirestoreRequired()) {
        throw buildAuthoritativeAuthPersistenceError(`idempotencyKeys/${cleanKey}`);
      }
      const anchor = (opts.req.app as object | undefined) ?? opts.req;
      let map = inMemIdempotencyCache.get(anchor);
      if (!map) {
        map = new Map<string, IdempotencyEntry>();
        inMemIdempotencyCache.set(anchor, map);
      }
      const existing = map.get(cleanKey) as (IdempotencyEntry<T> & { requestHash?: string; actorUserId?: string }) | undefined;
      if (existing) {
        if (existing.actorUserId && existing.actorUserId !== opts.actorUserId) {
          throw new FirestorePersistenceError(
            `Idempotency key (${opts.scope}) is bound to another actor.`,
            409,
            'IDEMPOTENCY_KEY_ACTOR_MISMATCH'
          );
        }
        if (existing.requestHash && existing.requestHash !== reqHash) {
          throw new FirestorePersistenceError(
            `Idempotency key (${opts.scope}) was already used with a different request payload.`,
            409,
            'IDEMPOTENCY_KEY_PAYLOAD_MISMATCH'
          );
        }
        if (
          (existing.status === 'COMMITTED' ||
            existing.status === ('FULL_SUCCESS' as unknown) ||
            existing.status === ('DOMAIN_COMMITTED' as unknown) ||
            existing.status === ('RECOVERED' as unknown)) &&
          existing.result !== undefined
        ) {
          if (activeCtx) activeCtx.idempotentReplay = true;
          return { duplicate: true, result: structuredClone(existing.result) };
        }
        if (
          existing.status === ('PARTIAL_COMMIT' as unknown) ||
          existing.status === ('COMMIT_STATUS_UNCERTAIN' as unknown) ||
          existing.status === ('NEEDS_RECONCILIATION' as unknown) ||
          existing.status === ('RECOVERY_IN_PROGRESS' as unknown)
        ) {
          throw new FirestorePersistenceError(
            `Operation for idempotency key (${opts.scope}) is in state ${existing.status} and requires reconciliation before retrying.`,
            409,
            existing.status === ('COMMIT_STATUS_UNCERTAIN' as unknown)
              ? 'IDEMPOTENCY_OPERATION_UNCERTAIN'
              : 'IDEMPOTENCY_RECONCILIATION_REQUIRED'
          );
        }
        if (
          existing.status === 'IN_PROGRESS' &&
          Date.now() - existing.updatedAtMs < IN_PROGRESS_STALE_MS
        ) {
          throw new FirestorePersistenceError(
            `Duplicate concurrent request detected for idempotency key (${opts.scope}).`,
            409,
            'DUPLICATE_IDEMPOTENT_REQUEST'
          );
        }
      }
      map.set(cleanKey, {
        status: 'IN_PROGRESS',
        updatedAtMs: Date.now(),
        ...( { requestHash: reqHash, actorUserId: opts.actorUserId } as object ),
      });
      try {
        const result = await opts.run();
        map.set(cleanKey, {
          status: 'COMMITTED',
          result: structuredClone(result),
          updatedAtMs: Date.now(),
          ...( { requestHash: reqHash, actorUserId: opts.actorUserId } as object ),
        });
        return { duplicate: false, result };
      } catch (err) {
        const unsafeState = hasContextDurableOrUncertainWrites(activeCtx) || isFirestoreTimeoutError(err);
        if (unsafeState) {
          map.set(cleanKey, {
            status: (isFirestoreTimeoutError(err) ? 'COMMIT_STATUS_UNCERTAIN' : 'PARTIAL_COMMIT') as unknown as 'IN_PROGRESS',
            updatedAtMs: Date.now(),
            ...( { requestHash: reqHash, actorUserId: opts.actorUserId } as object ),
          });
        } else {
          map.delete(cleanKey);
        }
        throw err;
      }
    }

    const firestore = await requireAdminFirestore(`idempotencyKeys/${cleanKey}`);
    const ref = firestore.collection('idempotencyKeys').doc(cleanKey);
    const claimCtx =
      activeCtx ??
      createOperationExecutionContext({
        actorUserId: opts.actorUserId,
        method: (opts.req as { method?: string }).method || 'POST',
        path: (opts.req as { path?: string }).path || `/${opts.scope}`,
        originalUrl: (opts.req as { originalUrl?: string }).originalUrl,
        plannedDomains: [],
        leaseOwner: PROCESS_WORKER_ID,
        requestHash: reqHash,
      });
    if (opts.actorUserId && opts.actorUserId !== 'SYSTEM') {
      claimCtx.actorUserId = opts.actorUserId;
    }
    claimCtx.scope = opts.scope;
    claimCtx.idempotencyKey = rawKey;
    claimCtx.idempotencyDocId = cleanKey;
    if (!claimCtx.requestHash) claimCtx.requestHash = reqHash;

    const claimRes = await claimCoordinatorAndIdempotency<T>({
      firestore,
      ctx: claimCtx,
      cleanKey,
      rawKey,
      scope: opts.scope,
      actorUserId: opts.actorUserId,
      requestHash: reqHash,
      rawBody: (opts.req as { body?: unknown }).body ?? null,
    });

    if (claimRes.duplicate && claimRes.resultSnapshot !== undefined) {
      if (activeCtx) {
        activeCtx.idempotentReplay = true;
      }
      return { duplicate: true, result: claimRes.resultSnapshot };
    }

    let result: T;
    try {
      result = await opts.run();
      claimCtx.responseCachedBody = result;
    } catch (err) {
      const hasDurable = hasContextDurableOrUncertainWrites(claimCtx) || isFirestoreTimeoutError(err);
      const failStatus: OperationCommitState =
        claimCtx.state === 'COMMIT_STATUS_UNCERTAIN' || isFirestoreTimeoutError(err)
          ? 'COMMIT_STATUS_UNCERTAIN'
          : hasDurable
            ? 'PARTIAL_COMMIT'
            : 'FAILED_BEFORE_COMMIT';
      const ttlMs =
        failStatus === 'FAILED_BEFORE_COMMIT'
          ? FAILED_BEFORE_COMMIT_IDEMPOTENCY_TTL_MS
          : COMPLETED_IDEMPOTENCY_TTL_MS;
      const failErrCode =
        err instanceof FirestorePersistenceError
          ? err.code
          : isFirestoreTimeoutError(err)
            ? 'FIRESTORE_TIMEOUT'
            : 'MUTATION_FAILED';
      await ref
        .set(
          stripUndefinedDeep({
            key: cleanKey,
            scope: opts.scope,
            actorUserId: opts.actorUserId,
            requestHash: reqHash,
            intentHash: claimCtx.intentHash ?? null,
            operationId: claimCtx.operationId,
            status: failStatus,
            durableCommit: hasDurable,
            rolledBack: !hasDurable,
            rollbackComplete: !hasDurable,
            requiresReconciliation: hasDurable,
            errorCode: failErrCode,
            expiresAt: new Date(Date.now() + ttlMs).toISOString(),
            updatedAt: new Date().toISOString(),
          }),
          { merge: true }
        )
        .catch(() => {});
      await finalizeCoordinatorWithFenceCheck(
        firestore,
        claimCtx.operationId,
        claimCtx.leaseOwner,
        claimCtx.fenceGuard?.fenceToken ?? claimCtx.fenceToken,
        {
          state: failStatus,
          durableCommit: hasDurable,
          rolledBack: !hasDurable,
          rollbackComplete: !hasDurable,
          requiresReconciliation: hasDurable,
          directWrites: claimCtx.directWrites,
          journalIds: claimCtx.journalIds,
          durablyWrittenDomains: claimCtx.durablyWrittenDomains,
          errorCode: failErrCode,
          errorMessage: redactSensitiveErrorText(err instanceof Error ? err.message : String(err)),
          ...(activeCtx ? { keepLease: true } : {}),
        }
      ).catch(() => {});
      throw err;
    }

    const commitHook = async () => {
      await assertRequiredAdminFirestoreWrite(`idempotencyKeys/commit/${cleanKey}`, () =>
        ref.set(
          stripUndefinedDeep({
            key: cleanKey,
            scope: opts.scope,
            actorUserId: opts.actorUserId,
            requestHash: reqHash,
            intentHash: claimCtx.intentHash ?? null,
            operationId: claimCtx.operationId,
            fenceToken: claimCtx.fenceGuard?.fenceToken ?? claimCtx.fenceToken,
            status: 'COMMITTED',
            durableCommit: true,
            requiresReconciliation: false,
            resultSnapshot: result,
            journalIds: claimCtx.journalIds,
            expiresAt: new Date(Date.now() + COMPLETED_IDEMPOTENCY_TTL_MS).toISOString(),
            updatedAt: new Date().toISOString(),
          }),
          { merge: true }
        )
      );
    };

    const failHook = async (ctxSnapshot?: OperationExecutionContext) => {
      const ctxToUse = ctxSnapshot ?? claimCtx;
      const durable = hasContextDurableOrUncertainWrites(ctxToUse);
      const nextStatus: OperationCommitState =
        ctxToUse?.state &&
        ctxToUse.state !== 'CREATED' &&
        ctxToUse.state !== 'IN_PROGRESS'
          ? ctxToUse.state
          : durable
            ? 'PARTIAL_COMMIT'
            : 'FAILED_BEFORE_COMMIT';
      const ttlMs =
        nextStatus === 'FAILED_BEFORE_COMMIT'
          ? FAILED_BEFORE_COMMIT_IDEMPOTENCY_TTL_MS
          : COMPLETED_IDEMPOTENCY_TTL_MS;
      await ref
        .set(
          stripUndefinedDeep({
            key: cleanKey,
            scope: opts.scope,
            actorUserId: opts.actorUserId,
            requestHash: reqHash,
            intentHash: ctxToUse?.intentHash ?? null,
            operationId: ctxToUse?.operationId ?? claimCtx.operationId,
            status: nextStatus,
            durableCommit: durable,
            rolledBack: Boolean(ctxToUse?.rolledBack),
            rollbackComplete: Boolean(ctxToUse?.rollbackComplete),
            requiresReconciliation: Boolean(ctxToUse?.requiresReconciliation),
            journalIds: ctxToUse?.journalIds ?? [],
            errorCode: ctxToUse?.errorCode ?? null,
            expiresAt: new Date(Date.now() + ttlMs).toISOString(),
            updatedAt: new Date().toISOString(),
          }),
          { merge: true }
        )
        .catch(() => {});
    };

    const taggedCommitHook = Object.assign(commitHook, { __isIdempotencyCommit: true as const });
    const locals = opts.res.locals as {
      onFirestoreCommit?: Array<(() => Promise<void>) & { __isIdempotencyCommit?: boolean }>;
      onIdempotencyFail?: Array<(ctx?: OperationExecutionContext) => Promise<void>>;
    };
    locals.onFirestoreCommit = locals.onFirestoreCommit ?? [];
    locals.onFirestoreCommit.push(taggedCommitHook);
    locals.onIdempotencyFail = locals.onIdempotencyFail ?? [];
    locals.onIdempotencyFail.push(failHook);

    return { duplicate: false, result };
  };

  if (opts.lockKey) {
    return withOperationLock(opts.lockKey, executeUnlocked);
  }
  return executeUnlocked();
}

export async function pruneExpiredIdempotencyRecords(
  firestore: Firestore,
  opts?: { nowMs?: number; maxDeletes?: number }
): Promise<{ prunedCount: number; preservedUnsafeCount: number }> {
  const nowMs = opts?.nowMs ?? Date.now();
  const maxDeletes = Math.max(1, opts?.maxDeletes ?? 200);
  const docs = await readCollectionDocs(firestore, 'idempotencyKeys');
  const prunableStatuses = new Set(['COMMITTED', 'FULL_SUCCESS', 'RECOVERED', 'FAILED_BEFORE_COMMIT']);
  const unsafeStatuses = new Set([
    'IN_PROGRESS',
    'PARTIAL_COMMIT',
    'COMMIT_STATUS_UNCERTAIN',
    'NEEDS_RECONCILIATION',
    'RECOVERY_IN_PROGRESS',
  ]);

  let prunedCount = 0;
  let preservedUnsafeCount = 0;
  const toDelete: PendingDocOp[] = [];

  for (const d of docs) {
    const status = String(d.data?.status || '');
    const expiresAt = typeof d.data?.expiresAt === 'string' ? Date.parse(d.data.expiresAt) : NaN;
    if (!Number.isFinite(expiresAt) || nowMs < expiresAt) continue;

    if (unsafeStatuses.has(status) || d.data?.requiresReconciliation === true || !prunableStatuses.has(status)) {
      preservedUnsafeCount += 1;
      continue;
    }
    if (toDelete.length < maxDeletes) {
      toDelete.push({
        collection: 'idempotencyKeys',
        id: sanitizeKey(d.id),
        delete: true,
      });
    }
  }

  for (let i = 0; i < toDelete.length; i += MAX_BATCH_OPS) {
    const slice = toDelete.slice(i, i + MAX_BATCH_OPS);
    await writeOpsSliceBatch(firestore, slice);
    prunedCount += slice.length;
  }

  return { prunedCount, preservedUnsafeCount };
}

