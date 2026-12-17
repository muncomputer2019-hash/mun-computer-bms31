import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';

import { SecurityStore } from '../server/securityStore.js';
import { Phase03Store } from '../server/phase03Store.js';
import { ErpStore } from '../server/erpStore.js';
import { CscStore } from '../server/cscStore.js';
import { AnnapurnaStore } from '../server/annapurnaStore.js';
import { FinanceStore } from '../server/finance/financeStore.js';
import { ReportStore } from '../server/reports/reportStore.js';
import { Phase08Store } from '../server/phase08/phase08Store.js';
import { QaStore } from '../server/phase09/qaStore.js';
import {
  FirestorePersistenceError,
  setFirestoreTestAdapter,
} from '../server/firebaseAdminDb.js';
import {
  buildChunkedBlobOps,
  commitDomainToFirestore,
  hydrateAllStoresFromFirestore,
  pushShardedBundleOps,
  reconstructChunkedBlobFromDocs,
  reconstructChunkedBlobFromFirestoreWithRetry,
  reconstructShardedBundle,
  reconstructShardedBundleFromFirestoreWithRetry,
  SELF_HEAL_LOG_SECTIONS,
  type PendingDocOp,
  type StoreBundle,
} from '../server/firestoreRepo.js';

class GenerationTestMockFirestore {
  private readonly cols = new Map<string, Map<string, Record<string, unknown>>>();
  public readonly writeCalls: Array<{ kind: 'set' | 'delete'; col: string; id: string }> = [];
  public failNextBatchCommit: Error | null = null;
  public onBeforeGetAll:
    | ((targets: Array<{ col: string; id: string }>, callIndex: number) => void)
    | null = null;
  private getAllCount = 0;

  private getCol(name: string): Map<string, Record<string, unknown>> {
    let m = this.cols.get(name);
    if (!m) {
      m = new Map();
      this.cols.set(name, m);
    }
    return m;
  }

  public setDocRaw(col: string, id: string, data: Record<string, unknown>): void {
    this.getCol(col).set(id, structuredClone(data));
  }

  public getDocRaw(col: string, id: string): Record<string, unknown> | undefined {
    const val = this.getCol(col).get(id);
    return val ? structuredClone(val) : undefined;
  }

  public listDocIds(col: string): string[] {
    return Array.from(this.getCol(col).keys()).sort();
  }

  public deleteDocRaw(col: string, id: string): void {
    this.getCol(col).delete(id);
  }

  public collection(colName: string) {
    const self = this;
    const executeQuery = async () => {
      const entries = Array.from(self.getCol(colName).entries()).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0
      );
      const wrapped = entries.map(([id, data]) => ({
        id,
        exists: true,
        ref: { path: `${colName}/${id}`, id },
        data: () => structuredClone(data),
      }));
      return {
        docs: wrapped,
        empty: wrapped.length === 0,
        size: wrapped.length,
        forEach: (cb: (doc: (typeof wrapped)[number]) => void) => {
          for (const item of wrapped) cb(item);
        },
      };
    };

    const makeQuery = () => ({
      get: executeQuery,
      orderBy: () => makeQuery(),
      startAfter: () => makeQuery(),
      limit: () => makeQuery(),
    });

    return {
      ...makeQuery(),
      doc: (docId: string) => ({
        id: docId,
        path: `${colName}/${docId}`,
        get: async () => {
          const val = self.getCol(colName).get(docId);
          return {
            id: docId,
            exists: Boolean(val),
            ref: { path: `${colName}/${docId}`, id: docId },
            data: () => (val ? structuredClone(val) : undefined),
          };
        },
        set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
          const prev = opts?.merge ? self.getCol(colName).get(docId) ?? {} : {};
          self.getCol(colName).set(docId, structuredClone({ ...prev, ...data }));
          self.writeCalls.push({ kind: 'set', col: colName, id: docId });
        },
        delete: async () => {
          self.getCol(colName).delete(docId);
          self.writeCalls.push({ kind: 'delete', col: colName, id: docId });
        },
      }),
    };
  }

  public async getAll(...refs: Array<{ path: string; id: string }>) {
    this.getAllCount += 1;
    if (this.onBeforeGetAll) {
      const parsed = refs.map((r) => {
        const [col, ...rest] = r.path.split('/');
        return { col, id: r.id || rest.join('/') };
      });
      this.onBeforeGetAll(parsed, this.getAllCount);
    }
    return refs.map((ref) => {
      const [col, ...rest] = ref.path.split('/');
      const id = ref.id || rest.join('/');
      const val = col ? this.getCol(col).get(id) : undefined;
      return {
        id,
        exists: Boolean(val),
        ref,
        data: () => (val ? structuredClone(val) : undefined),
      };
    });
  }

  public batch() {
    const ops: Array<() => void> = [];
    const self = this;
    return {
      set: (
        ref: { path: string; id: string },
        data: Record<string, unknown>,
        opts?: { merge?: boolean }
      ) => {
        const col = ref.path.split('/')[0];
        ops.push(() => {
          const prev = opts?.merge ? self.getCol(col).get(ref.id) ?? {} : {};
          self.getCol(col).set(ref.id, structuredClone({ ...prev, ...data }));
          self.writeCalls.push({ kind: 'set', col, id: ref.id });
        });
      },
      delete: (ref: { path: string; id: string }) => {
        const col = ref.path.split('/')[0];
        ops.push(() => {
          self.getCol(col).delete(ref.id);
          self.writeCalls.push({ kind: 'delete', col, id: ref.id });
        });
      },
      commit: async () => {
        if (self.failNextBatchCommit) {
          const err = self.failNextBatchCommit;
          self.failNextBatchCommit = null;
          throw err;
        }
        for (const fn of ops) fn();
      },
    };
  }

  public async runTransaction<T>(
    fn: (tx: {
      get: (ref: { path: string; id: string }) => Promise<{
        id: string;
        exists: boolean;
        ref: { path: string; id: string };
        data: () => Record<string, unknown> | undefined;
      }>;
      set: (
        ref: { path: string; id: string },
        data: Record<string, unknown>,
        opts?: { merge?: boolean }
      ) => void;
      update: (ref: { path: string; id: string }, data: Record<string, unknown>) => void;
      delete: (ref: { path: string; id: string }) => void;
    }) => Promise<T>
  ): Promise<T> {
    const self = this;
    const writes: Array<() => void> = [];
    const out = await fn({
      get: async (ref) => {
        const [col, ...rest] = ref.path.split('/');
        const id = ref.id || rest.join('/');
        const val = col ? self.getCol(col).get(id) : undefined;
        return {
          id,
          exists: Boolean(val),
          ref,
          data: () => (val ? structuredClone(val) : undefined),
        };
      },
      set: (ref, data, opts) => {
        const col = ref.path.split('/')[0];
        writes.push(() => {
          const prev = opts?.merge ? self.getCol(col).get(ref.id) ?? {} : {};
          self.getCol(col).set(ref.id, structuredClone({ ...prev, ...data }));
          self.writeCalls.push({ kind: 'set', col, id: ref.id });
        });
      },
      update: (ref, data) => {
        const col = ref.path.split('/')[0];
        writes.push(() => {
          const prev = self.getCol(col).get(ref.id);
          if (!prev) {
            throw new Error(`NOT_FOUND: ${ref.path}`);
          }
          self.getCol(col).set(ref.id, structuredClone({ ...prev, ...data }));
          self.writeCalls.push({ kind: 'set', col, id: ref.id });
        });
      },
      delete: (ref) => {
        const col = ref.path.split('/')[0];
        writes.push(() => {
          self.getCol(col).delete(ref.id);
          self.writeCalls.push({ kind: 'delete', col, id: ref.id });
        });
      },
    });
    for (const w of writes) w();
    return out;
  }

  public asFirestore(): Firestore {
    return this as unknown as Firestore;
  }
}

function createBundle(mockDb: GenerationTestMockFirestore): StoreBundle {
  setFirestoreTestAdapter(mockDb.asFirestore());
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const cscStore = new CscStore();
  const annapurnaStore = new AnnapurnaStore();
  const financeStore = new FinanceStore(securityStore, phase03Store, erpStore);
  const reportStore = new ReportStore();
  const phase08Store = new Phase08Store(securityStore, phase03Store, erpStore, financeStore, reportStore, {
    cscStore,
    annapurnaStore,
  });
  const qaStore = new QaStore();
  return {
    securityStore,
    phase03Store,
    erpStore,
    cscStore,
    annapurnaStore,
    financeStore,
    reportStore,
    phase08Store,
    qaStore,
  };
}

function makeCustomer(index: number) {
  const cid = `MCC-2026-27-${String(index).padStart(6, '0')}`;
  return {
    id: index,
    customerId: cid,
    referenceNo: `MCR-2026-27-${String(index).padStart(6, '0')}`,
    fullName: `Legacy Customer ${index}`,
    fatherOrHusbandName: 'Parent Name',
    dob: '1991-04-12',
    gender: 'MALE',
    mobile: `98000${String(index).padStart(5, '0')}`,
    address: 'Station Road',
    village: 'Rampur',
    postOffice: 'RampurPO',
    policeStation: 'RampurPS',
    district: 'Malda',
    state: 'West Bengal',
    pinCode: '732101',
    photoDataUrl: `data:image/jpeg;base64,${'B'.repeat(256)}_${index}`,
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z',
  };
}

test('1. Generation-based shard IDs & Manifest-Last ordering for sharded bundles and chunked blobs', () => {
  const ops1: PendingDocOp[] = [];
  pushShardedBundleOps(ops1, {
    manifestCollection: 'masterSettings',
    manifestId: 'erpWorkflowAux',
    shardCollection: 'masterSettingsShards',
    bundle: {
      activities: [{ id: 1, action: 'init' }],
      notes: [{ id: 10, note: 'first' }],
    },
  });

  const manifestIdx1 = ops1.findIndex(
    (o) => o.collection === 'masterSettings' && o.id === 'erpWorkflowAux'
  );
  assert.equal(
    manifestIdx1,
    ops1.length - 1,
    'Manifest document MUST be emitted strictly AFTER all shard operations'
  );
  const shardOps1 = ops1.slice(0, manifestIdx1);
  assert.ok(shardOps1.length >= 2);
  for (const sOp of shardOps1) {
    assert.match(
      sOp.id,
      /^erpWorkflowAux__(activities|notes)__g_[a-z0-9]+_[a-f0-9]+__\d{4}$/,
      `Shard ID must embed generationId: ${sOp.id}`
    );
    assert.ok(typeof sOp.data?.generationId === 'string' && sOp.data.generationId);
  }

  const ops2: PendingDocOp[] = [];
  pushShardedBundleOps(ops2, {
    manifestCollection: 'masterSettings',
    manifestId: 'erpWorkflowAux',
    shardCollection: 'masterSettingsShards',
    bundle: {
      activities: [{ id: 1, action: 'init' }, { id: 2, action: 'second' }],
      notes: [{ id: 10, note: 'first' }],
    },
  });
  const m1 = ops1[manifestIdx1].data!;
  const m2 = ops2[ops2.length - 1].data!;
  assert.notEqual(m1.generationId, m2.generationId);
  const refs1 = m1.shardRefs as Record<string, { generationId: string; shardIds: string[] }>;
  const refs2 = m2.shardRefs as Record<string, { generationId: string; shardIds: string[] }>;
  assert.notEqual(refs1.activities.generationId, refs2.activities.generationId);
  assert.notEqual(refs1.activities.shardIds[0], refs2.activities.shardIds[0]);

  const blobPayload = 'ENCRYPTED_ARCHIVE_BLOCK_'.repeat(8);
  const blobOps = buildChunkedBlobOps({
    parentCollection: 'reportArchiveBlobs',
    chunkCollection: 'reportArchiveBlobChunks',
    parentId: 'ARC-GEN-1',
    idFieldName: 'storageFileName',
    blobFieldName: 'encryptedBlob',
    rawKey: 'ARC-GEN-1',
    payload: blobPayload,
    shardBytes: 40,
  });
  const parentBlobIdx = blobOps.findIndex(
    (o) => o.collection === 'reportArchiveBlobs' && o.id === 'ARC-GEN-1'
  );
  assert.equal(
    parentBlobIdx,
    blobOps.length - 1,
    'Blob parent manifest MUST be emitted strictly AFTER all chunk docs'
  );
  const blobManifest = blobOps[parentBlobIdx].data;
  assert.ok(typeof blobManifest.generationId === 'string' && blobManifest.generationId);
  for (let i = 0; i < parentBlobIdx; i += 1) {
    assert.match(
      blobOps[i].id,
      /^ARC-GEN-1__g_[a-z0-9]+_[a-f0-9]+__chunk_\d{4}$/,
      `Chunk ID must embed generationId: ${blobOps[i].id}`
    );
    assert.equal(blobOps[i].data.generationId, blobManifest.generationId);
  }
});

test('2. Unchanged shard section reuse, Manifest-Last commit ordering, Post-commit old shard cleanup, and failure rollback safety', async (t) => {
  const mockDb = new GenerationTestMockFirestore();
  t.after(() => setFirestoreTestAdapter(null));

  const bundle = createBundle(mockDb);
  await hydrateAllStoresFromFirestore(bundle, { includeDeferredArchives: false });

  // Seed unrelated/sibling manifest docs inside masterSettingsShards to verify isolation
  mockDb.setDocRaw('masterSettingsShards', 'settingsHistory__items__g_sibling_1__0000', {
    manifestId: 'settingsHistory',
    sectionKey: 'items',
    generationId: 'g_sibling_1',
    kind: 'array',
    chunkIndex: 0,
    chunkCount: 1,
    items: [{ id: 1 }],
  });

  // Initial commit (G1)
  bundle.erpStore.notes.push({
    id: 1,
    customerId: 'MCC-1',
    note: 'First note G1',
    createdBy: 'ADMIN',
    createdAt: '2026-12-01T00:00:00.000Z',
  } as never);
  bundle.erpStore.activities.push({
    id: 101,
    action: 'CREATE',
    details: 'Immutable log 101',
    createdAt: '2026-12-01T00:00:00.000Z',
  } as never);

  const count1 = await commitDomainToFirestore('erp', bundle);
  assert.ok(count1 > 0);

  const manifestG1 = mockDb.getDocRaw('masterSettings', 'erpWorkflowAux')!;
  assert.equal(manifestG1.sharded, true);
  const refsG1 = manifestG1.shardRefs as Record<string, { generationId: string; shardIds: string[] }>;
  const notesGen1 = refsG1.notes.generationId;
  const activitiesGen1 = refsG1.activities.generationId;
  const notesShard1 = refsG1.notes.shardIds[0];
  const activitiesShard1 = refsG1.activities.shardIds[0];
  assert.match(notesShard1, /^erpWorkflowAux__notes__g_[a-z0-9]+_[a-f0-9]+__0000$/);

  // Verify shards were written BEFORE manifest in commit 1
  const manifestWriteIdx1 = mockDb.writeCalls.findIndex(
    (w) => w.kind === 'set' && w.col === 'masterSettings' && w.id === 'erpWorkflowAux'
  );
  const shardWriteIdx1 = mockDb.writeCalls.findIndex(
    (w) => w.kind === 'set' && w.col === 'masterSettingsShards' && w.id === notesShard1
  );
  assert.ok(shardWriteIdx1 >= 0 && manifestWriteIdx1 > shardWriteIdx1);

  // Commit again with zero changes -> 0 Firestore ops (unchanged generationed sections reused!)
  const noopCount = await commitDomainToFirestore('erp', bundle);
  assert.equal(noopCount, 0);

  // Mutate ONLY notes (G2) -> notes gets a fresh generation, activities REUSES G1 without rewriting,
  // and old notes shard is deleted STRICTLY AFTER new manifest commits!
  mockDb.writeCalls.length = 0;
  bundle.erpStore.notes.push({
    id: 2,
    customerId: 'MCC-1',
    note: 'Updated note G2',
    createdBy: 'ADMIN',
    createdAt: '2026-12-02T00:00:00.000Z',
  } as never);

  const count2 = await commitDomainToFirestore('erp', bundle);
  assert.ok(count2 > 0);

  const manifestG2 = mockDb.getDocRaw('masterSettings', 'erpWorkflowAux')!;
  const refsG2 = manifestG2.shardRefs as Record<string, { generationId: string; shardIds: string[] }>;
  const notesShard2 = refsG2.notes.shardIds[0];
  assert.notEqual(refsG2.notes.generationId, notesGen1);
  assert.notEqual(notesShard2, notesShard1);
  assert.equal(refsG2.activities.generationId, activitiesGen1);
  assert.equal(refsG2.activities.shardIds[0], activitiesShard1);

  const notesSetIdx2 = mockDb.writeCalls.findIndex(
    (w) => w.kind === 'set' && w.col === 'masterSettingsShards' && w.id === notesShard2
  );
  const manifestSetIdx2 = mockDb.writeCalls.findIndex(
    (w) => w.kind === 'set' && w.col === 'masterSettings' && w.id === 'erpWorkflowAux'
  );
  const notesDelIdx1 = mockDb.writeCalls.findIndex(
    (w) => w.kind === 'delete' && w.col === 'masterSettingsShards' && w.id === notesShard1
  );
  assert.ok(notesSetIdx2 >= 0, 'New G2 notes shard must be written');
  assert.ok(manifestSetIdx2 > notesSetIdx2, 'G2 manifest must be written AFTER G2 shards');
  assert.ok(notesDelIdx1 > manifestSetIdx2, 'Old G1 shard must be deleted AFTER G2 manifest commits');

  // Verify G1 shard is gone, G2 & unchanged activities shards & sibling manifest shard remain intact
  assert.equal(mockDb.getDocRaw('masterSettingsShards', notesShard1), undefined);
  assert.ok(mockDb.getDocRaw('masterSettingsShards', notesShard2));
  assert.ok(mockDb.getDocRaw('masterSettingsShards', activitiesShard1));
  assert.ok(
    mockDb.getDocRaw('masterSettingsShards', 'settingsHistory__items__g_sibling_1__0000'),
    'Sibling manifest shard in shared collection must never be touched'
  );

  // Simulate batch commit failure on G3 -> G2 shards & manifest MUST NOT be deleted or corrupted
  bundle.erpStore.notes.push({
    id: 3,
    customerId: 'MCC-1',
    note: 'Failed note G3',
    createdBy: 'ADMIN',
    createdAt: '2026-12-03T00:00:00.000Z',
  } as never);
  mockDb.failNextBatchCommit = new Error('Simulated Firestore write outage');
  await assert.rejects(() => commitDomainToFirestore('erp', bundle), /Simulated Firestore write outage/);

  assert.ok(
    mockDb.getDocRaw('masterSettingsShards', notesShard2),
    'Old G2 shard must remain intact when G3 commit fails'
  );
  assert.equal(
    (
      mockDb.getDocRaw('masterSettings', 'erpWorkflowAux')!.shardRefs as Record<
        string,
        { shardIds: string[] }
      >
    ).notes.shardIds[0],
    notesShard2
  );
});

test('3. Read-retry recovers from torn reads (fewer shards, generation skew, missing chunks) and fails closed if still short', async (t) => {
  const mockDb = new GenerationTestMockFirestore();
  t.after(() => setFirestoreTestAdapter(null));

  // Build G2 state in mockDb (10 items in generation G2)
  const tenActivities = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, action: `act-${i + 1}` }));
  const opsG2: PendingDocOp[] = [];
  pushShardedBundleOps(opsG2, {
    manifestCollection: 'masterSettings',
    manifestId: 'erpWorkflowAux',
    shardCollection: 'masterSettingsShards',
    generationId: 'g_gen2',
    bundle: { activities: tenActivities },
  });
  for (const op of opsG2) {
    mockDb.setDocRaw(op.collection, op.id, op.data!);
  }
  const g2Manifest = mockDb.getDocRaw('masterSettings', 'erpWorkflowAux')!;

  // Case A: Initial stale/torn snapshot has FEWER items in shards (6 vs 10 expected),
  // simulating torn read / overwritten shard mid-read. Retry reads fresh G2 manifest + G2 shards -> PASS!
  const tornManifestA = structuredClone(g2Manifest);
  const tornShardsA = [
    {
      id: (g2Manifest.shardRefs as Record<string, { shardIds: string[] }>).activities.shardIds[0],
      data: {
        ...mockDb.getDocRaw(
          'masterSettingsShards',
          (g2Manifest.shardRefs as Record<string, { shardIds: string[] }>).activities.shardIds[0]
        )!,
        items: tenActivities.slice(0, 6),
      },
    },
  ];
  let retryCountA = 0;
  const resA = await reconstructShardedBundleFromFirestoreWithRetry({
    firestore: mockDb.asFirestore(),
    manifestCollection: 'masterSettings',
    manifestId: 'erpWorkflowAux',
    shardCollection: 'masterSettingsShards',
    initialManifestDoc: tornManifestA,
    initialShardDocs: tornShardsA,
    maxRetries: 2,
    retryDelayMs: 0,
    onRetry: () => {
      retryCountA += 1;
    },
  });
  assert.equal(retryCountA, 1);
  assert.equal(resA.attempts, 2);
  assert.equal(resA.repaired, false);
  assert.equal((resA.bundle.activities as unknown[]).length, 10);

  // Case B: Persistent fewer-items corruption in Firestore even after all retries -> MUST throw fail-closed!
  const g2ShardId = (g2Manifest.shardRefs as Record<string, { shardIds: string[] }>).activities.shardIds[0];
  const g2ShardData = mockDb.getDocRaw('masterSettingsShards', g2ShardId)!;
  mockDb.setDocRaw('masterSettingsShards', g2ShardId, {
    ...g2ShardData,
    items: tenActivities.slice(0, 4),
  });
  let retryCountB = 0;
  await assert.rejects(
    () =>
      reconstructShardedBundleFromFirestoreWithRetry({
        firestore: mockDb.asFirestore(),
        manifestCollection: 'masterSettings',
        manifestId: 'erpWorkflowAux',
        shardCollection: 'masterSettingsShards',
        initialManifestDoc: g2Manifest,
        initialShardDocs: [{ id: g2ShardId, data: { ...g2ShardData, items: tenActivities.slice(0, 4) } }],
        maxRetries: 2,
        retryDelayMs: 0,
        selfHealArraySections: SELF_HEAL_LOG_SECTIONS,
        onRetry: () => {
          retryCountB += 1;
        },
      }),
    (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'FIRESTORE_CHUNK_CORRUPT'
  );
  assert.equal(retryCountB, 2);

  // Restore healthy G2 shard and verify generation-ID mismatch detection + retry
  mockDb.setDocRaw('masterSettingsShards', g2ShardId, g2ShardData);
  const wrongGenShard = { ...structuredClone(g2ShardData), generationId: 'g_old_gen1' };
  assert.throws(
    () => reconstructShardedBundle(undefined, g2Manifest, [{ id: g2ShardId, data: wrongGenShard }]),
    (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'FIRESTORE_CHUNK_CORRUPT'
  );
  const resGenRetry = await reconstructShardedBundleFromFirestoreWithRetry({
    firestore: mockDb.asFirestore(),
    manifestCollection: 'masterSettings',
    manifestId: 'erpWorkflowAux',
    shardCollection: 'masterSettingsShards',
    initialManifestDoc: g2Manifest,
    initialShardDocs: [{ id: g2ShardId, data: wrongGenShard }],
    maxRetries: 2,
    retryDelayMs: 0,
  });
  assert.equal(resGenRetry.attempts, 2);
  assert.equal((resGenRetry.bundle.activities as unknown[]).length, 10);

  // Case C: Chunked blob read-retry when initial snapshot is missing a chunk
  const blobPayload = 'CHUNKED_RETRY_PAYLOAD_'.repeat(6);
  const blobOps = buildChunkedBlobOps({
    parentCollection: 'reportArchiveBlobs',
    chunkCollection: 'reportArchiveBlobChunks',
    parentId: 'ARC-RETRY-1',
    idFieldName: 'storageFileName',
    blobFieldName: 'encryptedBlob',
    rawKey: 'ARC-RETRY-1',
    payload: blobPayload,
    shardBytes: 32,
  });
  for (const op of blobOps) {
    mockDb.setDocRaw(op.collection, op.id, op.data);
  }
  const blobManifest = mockDb.getDocRaw('reportArchiveBlobs', 'ARC-RETRY-1')!;
  const chunkIds = blobManifest.chunkIds as string[];
  const partialChunkMap = new Map<string, Record<string, unknown>>([
    [chunkIds[0], mockDb.getDocRaw('reportArchiveBlobChunks', chunkIds[0])!],
  ]);
  const blobRes = await reconstructChunkedBlobFromFirestoreWithRetry({
    firestore: mockDb.asFirestore(),
    parentCollection: 'reportArchiveBlobs',
    chunkCollection: 'reportArchiveBlobChunks',
    parentId: 'ARC-RETRY-1',
    manifest: blobManifest,
    blobFieldName: 'encryptedBlob',
    chunkDocsById: partialChunkMap,
    maxRetries: 2,
    retryDelayMs: 0,
  });
  assert.equal(blobRes.attempts, 2);
  assert.equal(blobRes.payload, blobPayload);

  // Verify generation mismatch check in reconstructChunkedBlobFromDocs
  const badChunkMap = new Map<string, Record<string, unknown>>(
    chunkIds.map((id, idx) => [
      id,
      idx === 0
        ? { ...mockDb.getDocRaw('reportArchiveBlobChunks', id)!, generationId: 'g_stale_blob' }
        : mockDb.getDocRaw('reportArchiveBlobChunks', id)!,
    ])
  );
  assert.throws(
    () =>
      reconstructChunkedBlobFromDocs({
        parentCollection: 'reportArchiveBlobs',
        parentId: 'ARC-RETRY-1',
        manifest: blobManifest,
        blobFieldName: 'encryptedBlob',
        chunkDocsById: badChunkMap,
      }),
    (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'FIRESTORE_CHUNK_CORRUPT'
  );
});

test('4. Backward-compatible hydration of legacy un-generationed & unsharded data, preserving all ERP records and migrating cleanly on write', async (t) => {
  const mockDb = new GenerationTestMockFirestore();
  t.after(() => setFirestoreTestAdapter(null));

  // Existing business records (must NEVER be lost or touched)
  const customer = makeCustomer(1);
  mockDb.setDocRaw('erp_customers', customer.customerId, customer);
  mockDb.setDocRaw('invoices', 'INV-LEGACY-1', {
    id: 1,
    invoiceNo: 'INV-LEGACY-1',
    customerId: customer.customerId,
    totalAmount: 950,
    createdAt: '2026-08-01T00:00:00.000Z',
  });
  mockDb.setDocRaw('payments', 'PAY-LEGACY-1', {
    id: 1,
    transactionId: 'PAY-LEGACY-1',
    applicationNo: 'APP-LEGACY-1',
    customerId: customer.customerId,
    amount: 950,
    paymentMethod: 'CASH',
    verificationStatus: 'Verified',
    isVoided: false,
    invoiceNo: 'INV-LEGACY-1',
    receiptNo: 'RCP-LEGACY-1',
    collectedBy: 'ADMIN',
    recordedAt: '2026-08-01T00:00:00.000Z',
  });

  // Legacy un-generationed erpWorkflowAux shards (OLD format: `${manifestId}__${sectionKey}__0000`)
  const legacyNotes = [
    { id: 1, customerId: customer.customerId, note: 'Legacy note preserved', createdBy: 'ADMIN', createdAt: '2026-08-01T00:00:00.000Z' },
  ];
  const legacyActivities = [
    { id: 1, action: 'LEGACY_OP', details: 'Old activity log', createdAt: '2026-08-01T00:00:00.000Z' },
  ];
  mockDb.setDocRaw('masterSettings', 'erpWorkflowAux', {
    manifestId: 'erpWorkflowAux',
    sharded: true,
    shardCollection: 'masterSettingsShards',
    inlineFields: {},
    shardRefs: {
      notes: { type: 'array', shardIds: ['erpWorkflowAux__notes__0000'], count: 1, chunkCount: 1 },
      activities: { type: 'array', shardIds: ['erpWorkflowAux__activities__0000'], count: 1, chunkCount: 1 },
    },
    updatedAt: '2026-08-01T00:00:00.000Z',
  });
  mockDb.setDocRaw('masterSettingsShards', 'erpWorkflowAux__notes__0000', {
    manifestId: 'erpWorkflowAux',
    sectionKey: 'notes',
    kind: 'array',
    chunkIndex: 0,
    chunkCount: 1,
    items: legacyNotes,
  });
  mockDb.setDocRaw('masterSettingsShards', 'erpWorkflowAux__activities__0000', {
    manifestId: 'erpWorkflowAux',
    sectionKey: 'activities',
    kind: 'array',
    chunkIndex: 0,
    chunkCount: 1,
    items: legacyActivities,
  });

  // Legacy un-generationed chunked archive blob (OLD format: `${parentId}__chunk_0000`)
  const legacyArchivePayload = 'LEGACY_REPORT_BLOB_CONTENT_1234567890';
  const legacyMid = Math.floor(legacyArchivePayload.length / 2);
  const legacySha = crypto.createHash('sha256').update(legacyArchivePayload, 'utf8').digest('hex');
  mockDb.setDocRaw('reportArchiveBlobs', 'ARC-OLD-1', {
    storageFileName: 'ARC-OLD-1',
    encryptedBlob: null,
    sharded: true,
    chunkCollection: 'reportArchiveBlobChunks',
    chunkCount: 2,
    chunkIds: ['ARC-OLD-1__chunk_0000', 'ARC-OLD-1__chunk_0001'],
    totalBytes: Buffer.byteLength(legacyArchivePayload, 'utf8'),
    bundleSha256: legacySha,
    updatedAt: '2026-08-01T00:00:00.000Z',
  });
  mockDb.setDocRaw('reportArchiveBlobChunks', 'ARC-OLD-1__chunk_0000', {
    parentId: 'ARC-OLD-1',
    storageFileName: 'ARC-OLD-1',
    chunkIndex: 0,
    chunkCount: 2,
    bundleSha256: legacySha,
    chunkData: legacyArchivePayload.slice(0, legacyMid),
  });
  mockDb.setDocRaw('reportArchiveBlobChunks', 'ARC-OLD-1__chunk_0001', {
    parentId: 'ARC-OLD-1',
    storageFileName: 'ARC-OLD-1',
    chunkIndex: 1,
    chunkCount: 2,
    bundleSha256: legacySha,
    chunkData: legacyArchivePayload.slice(legacyMid),
  });

  // Legacy unsharded phase08CoreConfig doc in legacy `systemSecurity` collection
  mockDb.setDocRaw('systemSecurity', 'phase08CoreConfig', {
    nextSeq: 42,
    lastAuditHash: 'LEGACY_HASH_42',
  });

  const bundle = createBundle(mockDb);
  const ok = await hydrateAllStoresFromFirestore(bundle, { includeDeferredArchives: true });
  assert.equal(ok, true);

  assert.equal(bundle.erpStore.customers.length, 1);
  assert.equal(bundle.erpStore.customers[0].customerId, customer.customerId);
  assert.equal(bundle.erpStore.customers[0].photoDataUrl, customer.photoDataUrl);
  assert.equal(bundle.erpStore.payments.length, 1);
  assert.equal(bundle.erpStore.payments[0].invoiceNo, 'INV-LEGACY-1');
  assert.equal(bundle.erpStore.notes.length, 1);
  assert.equal(bundle.erpStore.notes[0].note, 'Legacy note preserved');
  assert.equal(bundle.erpStore.activities.length, 1);
  assert.equal(
    bundle.reportStore.exportSnapshot().encryptedArchiveBlobs['ARC-OLD-1'],
    legacyArchivePayload
  );
  assert.equal(bundle.phase08Store.exportSnapshot().lastAuditHash, 'LEGACY_HASH_42');

  // Next ERP commit automatically migrates un-generationed legacy shards to generation-based IDs
  // and deletes old `__0000` shards only after the new manifest commits!
  mockDb.writeCalls.length = 0;
  bundle.erpStore.notes.push({
    id: 2,
    customerId: customer.customerId,
    note: 'Migrated note',
    createdBy: 'ADMIN',
    createdAt: '2026-12-16T00:00:00.000Z',
  } as never);

  const committed = await commitDomainToFirestore('erp', bundle);
  assert.ok(committed > 0);

  const migratedManifest = mockDb.getDocRaw('masterSettings', 'erpWorkflowAux')!;
  const migratedRefs = migratedManifest.shardRefs as Record<
    string,
    { generationId?: string; shardIds: string[] }
  >;
  assert.ok(migratedRefs.notes.generationId);
  assert.ok(migratedRefs.activities.generationId);
  assert.match(migratedRefs.notes.shardIds[0], /^erpWorkflowAux__notes__g_[a-z0-9]+_[a-f0-9]+__0000$/);
  assert.match(
    migratedRefs.activities.shardIds[0],
    /^erpWorkflowAux__activities__g_[a-z0-9]+_[a-f0-9]+__0000$/
  );

  // Old legacy shards cleaned up after new manifest committed
  assert.equal(mockDb.getDocRaw('masterSettingsShards', 'erpWorkflowAux__notes__0000'), undefined);
  assert.equal(mockDb.getDocRaw('masterSettingsShards', 'erpWorkflowAux__activities__0000'), undefined);

  // Customer, invoice, payment docs remain 100% preserved
  assert.ok(mockDb.getDocRaw('erp_customers', customer.customerId));
  assert.ok(mockDb.getDocRaw('invoices', 'INV-LEGACY-1'));
  assert.ok(mockDb.getDocRaw('payments', 'PAY-LEGACY-1'));
});
