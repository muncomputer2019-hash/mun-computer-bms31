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
import { encryptSensitiveField } from '../server/crypto.js';
import {
  FirestorePersistenceError,
  setFirestoreTestAdapter,
} from '../server/firebaseAdminDb.js';
import {
  JOURNAL_CHUNK_WRITE_CONCURRENCY,
  MAX_JOURNAL_CHUNK_BATCH_BYTES,
  MAX_JOURNAL_CHUNKS_PER_BATCH,
  MULTI_BATCH_JOURNAL_CHUNK_COLLECTION,
  MULTI_BATCH_JOURNAL_COLLECTION,
  acquireJournalLease,
  commitDomainToFirestore,
  executeIdempotentMutation,
  listInterruptedBatchJournals,
  packJournalChunkBatches,
  persistJournalChunksAndManifest,
  pruneResolvedBatchJournals,
  recoverInterruptedBatchJournals,
  withOperationLock,
  type MultiBatchJournalRecord,
  type PendingDocOp,
  type StoreBundle,
} from '../server/firestoreRepo.js';

interface BatchOpRecord {
  kind: 'set' | 'delete';
  col: string;
  id: string;
  data?: Record<string, unknown>;
  merge?: boolean;
}

class Sl02bMockFirestore {
  private readonly cols = new Map<string, Map<string, Record<string, unknown>>>();
  public readonly batchCommits: BatchOpRecord[][] = [];
  public readonly batchSizesBytes: number[] = [];
  public readonly getAllCalls: number[] = [];
  public readonly docGetCalls: string[] = [];
  public readonly eventLog: string[] = [];
  public maxConcurrentChunkBatches = 0;
  private activeChunkBatches = 0;
  public onBeforeBatchCommit?: (
    ops: BatchOpRecord[],
    batchIndex: number
  ) => void | Promise<void>;
  public onBeforeTxCommit?: (ops: BatchOpRecord[]) => void | Promise<void>;
  public useGetAll = false;
  public omitChunkVerificationId?: string;
  public corruptChunkVerificationId?: string;
  public failSingleDocGet?: (col: string, id: string) => void;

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

  public deleteDocRaw(col: string, id: string): void {
    this.getCol(col).delete(id);
  }

  public listCollectionRaw(col: string): Array<{ id: string; data: Record<string, unknown> }> {
    return Array.from(this.getCol(col).entries()).map(([id, data]) => ({
      id,
      data: structuredClone(data),
    }));
  }

  private applySet(col: string, id: string, data: Record<string, unknown>, merge?: boolean): void {
    const map = this.getCol(col);
    const prev = merge ? map.get(id) ?? {} : {};
    map.set(id, structuredClone({ ...prev, ...data }));
  }

  private readSnap(colName: string, docId: string) {
    let d = this.getCol(colName).get(docId);
    if (
      this.omitChunkVerificationId &&
      colName === MULTI_BATCH_JOURNAL_CHUNK_COLLECTION &&
      docId === this.omitChunkVerificationId
    ) {
      d = undefined;
    }
    if (
      d &&
      this.corruptChunkVerificationId &&
      colName === MULTI_BATCH_JOURNAL_CHUNK_COLLECTION &&
      docId === this.corruptChunkVerificationId
    ) {
      d = { ...d, chunkData: 'TAMPERED' };
    }
    return {
      exists: Boolean(d),
      id: docId,
      ref: { path: `${colName}/${docId}`, id: docId },
      data: () => (d ? structuredClone(d) : undefined),
    };
  }

  public docRef(colName: string, docId: string) {
    return {
      id: docId,
      path: `${colName}/${docId}`,
      _col: colName,
      get: async () => {
        this.docGetCalls.push(`${colName}/${docId}`);
        this.failSingleDocGet?.(colName, docId);
        return this.readSnap(colName, docId);
      },
      set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
        this.applySet(colName, docId, data, Boolean(opts?.merge));
      },
      delete: async () => {
        this.getCol(colName).delete(docId);
      },
    };
  }

  public collection(colName: string) {
    return {
      doc: (docId: string) => this.docRef(colName, docId),
      limit: (n: number) => ({
        get: async () => {
          const all = Array.from(this.getCol(colName).entries()).slice(0, n);
          return {
            empty: all.length === 0,
            forEach: (cb: (d: { id: string; data: () => Record<string, unknown> }) => void) => {
              for (const [id, data] of all) {
                cb({ id, data: () => structuredClone(data) });
              }
            },
          };
        },
      }),
      get: async () => {
        const entries = Array.from(this.getCol(colName).entries());
        return {
          empty: entries.length === 0,
          forEach: (cb: (d: { id: string; data: () => Record<string, unknown> }) => void) => {
            for (const [id, data] of entries) {
              cb({ id, data: () => structuredClone(data) });
            }
          },
        };
      },
    };
  }

  public getAll(...refs: Array<{ path: string; id: string; _col: string }>) {
    if (!this.useGetAll) {
      throw new Error('getAll disabled for fallback test');
    }
    this.getAllCalls.push(refs.length);
    return Promise.resolve(refs.map((r) => this.readSnap(r._col, r.id)));
  }

  public asFirestore(): Firestore {
    const adapter = {
      collection: (name: string) => this.collection(name),
      runTransaction: <T>(fn: Parameters<Sl02bMockFirestore['runTransaction']>[0]) =>
        this.runTransaction(fn),
      batch: () => this.batch(),
      ...(this.useGetAll
        ? {
            getAll: (...refs: Array<{ path: string; id: string; _col: string }>) =>
              this.getAll(...refs),
          }
        : {}),
    };
    return adapter as unknown as Firestore;
  }

  public async runTransaction<T>(
    fn: (tx: {
      get: (ref: ReturnType<Sl02bMockFirestore['docRef']>) => Promise<{
        exists: boolean;
        id: string;
        data: () => Record<string, unknown> | undefined;
      }>;
      set: (
        ref: ReturnType<Sl02bMockFirestore['docRef']>,
        data: Record<string, unknown>,
        opts?: { merge?: boolean }
      ) => void;
      delete: (ref: ReturnType<Sl02bMockFirestore['docRef']>) => void;
    }) => Promise<T>
  ): Promise<T> {
    const staged: BatchOpRecord[] = [];
    const result = await fn({
      get: async (ref) => ref.get(),
      set: (ref, data, opts) => {
        staged.push({
          kind: 'set',
          col: ref._col,
          id: ref.id,
          data,
          merge: Boolean(opts?.merge),
        });
      },
      delete: (ref) => {
        staged.push({ kind: 'delete', col: ref._col, id: ref.id });
      },
    });
    if (this.onBeforeTxCommit && staged.length > 0) {
      await this.onBeforeTxCommit(staged);
    }
    for (const op of staged) {
      if (op.kind === 'delete') {
        this.getCol(op.col).delete(op.id);
      } else {
        this.applySet(op.col, op.id, op.data ?? {}, op.merge);
      }
      if (op.col === MULTI_BATCH_JOURNAL_COLLECTION && op.data?.status) {
        this.eventLog.push(`manifest:${op.kind}:${String(op.data.status)}`);
      }
    }
    return result;
  }

  public batch() {
    const ops: BatchOpRecord[] = [];
    return {
      set: (
        ref: ReturnType<Sl02bMockFirestore['docRef']>,
        data: Record<string, unknown>,
        opts?: { merge?: boolean }
      ) => {
        ops.push({ kind: 'set', col: ref._col, id: ref.id, data, merge: Boolean(opts?.merge) });
      },
      delete: (ref: ReturnType<Sl02bMockFirestore['docRef']>) => {
        ops.push({ kind: 'delete', col: ref._col, id: ref.id });
      },
      commit: async () => {
        const idx = this.batchCommits.length;
        const isChunkSet =
          ops.length > 0 &&
          ops.every((o) => o.kind === 'set' && o.col === MULTI_BATCH_JOURNAL_CHUNK_COLLECTION);
        if (isChunkSet) {
          this.activeChunkBatches += 1;
          if (this.activeChunkBatches > this.maxConcurrentChunkBatches) {
            this.maxConcurrentChunkBatches = this.activeChunkBatches;
          }
        }
        try {
          if (this.onBeforeBatchCommit) {
            await this.onBeforeBatchCommit(ops, idx);
          }
          const sizeBytes = ops.reduce(
            (sum, o) => sum + Buffer.byteLength(JSON.stringify(o.data ?? {}), 'utf8'),
            0
          );
          this.batchCommits.push(structuredClone(ops));
          this.batchSizesBytes.push(sizeBytes);
          for (const op of ops) {
            if (op.kind === 'delete') {
              this.getCol(op.col).delete(op.id);
            } else {
              this.applySet(op.col, op.id, op.data ?? {}, op.merge);
            }
          }
          if (ops.some((o) => o.col === MULTI_BATCH_JOURNAL_COLLECTION)) {
            const m = ops.find((o) => o.col === MULTI_BATCH_JOURNAL_COLLECTION)!;
            this.eventLog.push(`manifest:${m.kind}:${String(m.data?.status ?? 'checkpoint')}`);
          } else if (isChunkSet) {
            this.eventLog.push(`chunk_set:${ops.length}`);
          } else if (
            ops.length > 0 &&
            ops.every((o) => o.kind === 'delete' && o.col === MULTI_BATCH_JOURNAL_CHUNK_COLLECTION)
          ) {
            this.eventLog.push(`chunk_delete:${ops.length}`);
          } else if (ops.some((o) => o.col === 'erp_customers')) {
            this.eventLog.push(`data_batch:${ops.length}`);
          }
        } finally {
          if (isChunkSet) {
            this.activeChunkBatches -= 1;
          }
        }
      },
    };
  }
}

function createBundle(mockDb: Sl02bMockFirestore): {
  bundle: StoreBundle;
  erpStore: ErpStore;
} {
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
    erpStore,
    bundle: {
      securityStore,
      phase03Store,
      erpStore,
      cscStore,
      annapurnaStore,
      financeStore,
      reportStore,
      phase08Store,
      qaStore,
    },
  };
}

function seedCustomers(erpStore: ErpStore, count: number, village = 'InitialVillage'): void {
  const baseMs = Date.parse('2026-08-01T00:00:00.000Z');
  for (let i = 1; i <= count; i += 1) {
    const cid = `MCC-2026-27-${String(i).padStart(6, '0')}`;
    const iso = new Date(baseMs + i * 1000).toISOString();
    erpStore.customers.push({
      id: i,
      customerId: cid,
      referenceNo: `MCR-2026-27-${String(i).padStart(6, '0')}`,
      fullName: `SL02B Customer ${i}`,
      fatherOrHusbandName: 'Parent',
      dob: '1990-01-01',
      gender: 'Male',
      mobile: `97${String(i).padStart(8, '0')}`,
      whatsapp: `97${String(i).padStart(8, '0')}`,
      email: '',
      village,
      postOffice: 'Juginda',
      policeStation: 'Domkal',
      district: 'Murshidabad',
      pinCode: '742406',
      presentAddress: `${village}, Domkal`,
      permanentAddress: `${village}, Domkal`,
      sameAsPresent: true,
      country: 'India',
      segment: 'Regular',
      crmTag: 'New',
      status: 'Active',
      verificationStatus: 'Unverified',
      mobileOtpVerifiedAt: null,
      consents: [],
      consentHistory: [],
      contactHistory: [],
      notesAndFollowUps: [],
      statusHistory: [],
      isArchived: false,
      deletedAt: null,
      deletedBy: null,
      createdBy: 'MC2627110001',
      createdAt: iso,
      updatedAt: iso,
    });
  }
}

function buildManifest(journalId: string): MultiBatchJournalRecord {
  const now = new Date().toISOString();
  return {
    journalId,
    context: 'sl02bTest',
    domain: 'erp',
    status: 'IN_PROGRESS',
    totalOps: 405,
    totalBatches: 2,
    committedBatches: 0,
    committedOpsCount: 0,
    leaseOwner: 'worker-sl02b',
    leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    sharded: false,
    chunkCount: 0,
    chunkIds: [],
    totalBytes: 0,
    payloadSha256: '',
    createdAt: now,
    updatedAt: now,
  };
}

function makeLargePayloadJson(targetChars: number): string {
  // Pseudo-random hex string resists compression and forces multi-chunk splitting deterministically.
  const block = crypto.randomBytes(32_768).toString('hex');
  const repeats = Math.ceil(targetChars / block.length);
  const big = block.repeat(repeats).slice(0, targetChars);
  return JSON.stringify({
    ops: [{ collection: 'erp_customers', id: 'C-LARGE', data: { blob: big } }],
    preImages: [],
  });
}

test('SL-02B (A): Chunk batch failure before manifest commit never writes manifest, respects bounded concurrency, and cleans up chunks on non-timeout failure', async () => {
  const mockDb = new Sl02bMockFirestore();
  mockDb.useGetAll = true;
  setFirestoreTestAdapter(mockDb.asFirestore());
  try {
    mockDb.setDocRaw('erp_customers', 'C-SAFE', { fullName: 'Protected Customer', balance: 500 });
    const manifest = buildManifest('MBJ-SL02B-A-FAIL');
    // ~9MB unencrypted -> >12 chunks -> multiple byte-bounded chunk batches
    const payloadJson = makeLargePayloadJson(9_000_000);
    let chunkBatchCalls = 0;

    mockDb.onBeforeBatchCommit = async (ops) => {
      if (ops.every((o) => o.kind === 'set' && o.col === MULTI_BATCH_JOURNAL_CHUNK_COLLECTION)) {
        chunkBatchCalls += 1;
        const myCall = chunkBatchCalls;
        await new Promise((r) => setTimeout(r, 15));
        if (myCall === 2) {
          throw new Error('Simulated definitive chunk batch rejection');
        }
      }
    };

    await assert.rejects(
      () => persistJournalChunksAndManifest(mockDb.asFirestore(), manifest, payloadJson),
      /Simulated definitive chunk batch rejection/
    );

    assert.equal(
      mockDb.getDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, manifest.journalId),
      undefined,
      'Manifest MUST NOT be created if any chunk batch failed'
    );
    assert.equal(
      mockDb.listCollectionRaw(MULTI_BATCH_JOURNAL_CHUNK_COLLECTION).length,
      0,
      'Definitive non-timeout chunk failure must clean up settled chunks'
    );
    assert.ok(
      mockDb.maxConcurrentChunkBatches <= JOURNAL_CHUNK_WRITE_CONCURRENCY,
      `Chunk concurrency ${mockDb.maxConcurrentChunkBatches} exceeded cap ${JOURNAL_CHUNK_WRITE_CONCURRENCY}`
    );
    assert.deepEqual(mockDb.getDocRaw('erp_customers', 'C-SAFE'), {
      fullName: 'Protected Customer',
      balance: 500,
    });

    // Also test silent-drop / verification failure before manifest commit
    const mockVerifyFail = new Sl02bMockFirestore();
    mockVerifyFail.useGetAll = true;
    setFirestoreTestAdapter(mockVerifyFail.asFirestore());
    const manifestV = buildManifest('MBJ-SL02B-A-VERIFY');
    mockVerifyFail.omitChunkVerificationId = `${manifestV.journalId}__chunk_0000`;
    await assert.rejects(
      () => persistJournalChunksAndManifest(mockVerifyFail.asFirestore(), manifestV, makeLargePayloadJson(600_000)),
      /Journal chunk verification failed/
    );
    assert.equal(mockVerifyFail.getDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, manifestV.journalId), undefined);
  } finally {
    setFirestoreTestAdapter(null);
  }
});

test('SL-02B (B): Crash after chunk persistence before manifest protects fresh/active/missing-ts chunks and never deletes customer/payment/ledger records', async () => {
  const mockDb = new Sl02bMockFirestore();
  setFirestoreTestAdapter(mockDb.asFirestore());
  try {
    const oldIso = new Date(Date.now() - 600_000).toISOString();
    const freshIso = new Date().toISOString();

    // Seed protected business records
    mockDb.setDocRaw('erp_customers', 'MCC-PROTECT-1', { fullName: 'Do Not Touch' });
    mockDb.setDocRaw('payments', 'PAY-PROTECT-1', { amount: 1500 });
    mockDb.setDocRaw('fin_journal_entries', 'LEDGER-PROTECT-1', { debit: 1500, credit: 1500 });

    // Orphan chunks from crash before manifest commit
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_CHUNK_COLLECTION, 'MBJ-CRASH-OLD__chunk_0000', {
      journalId: 'MBJ-CRASH-OLD',
      chunkIndex: 0,
      chunkData: 'old-orphan',
      updatedAt: oldIso,
    });
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_CHUNK_COLLECTION, 'MBJ-CRASH-FRESH__chunk_0000', {
      journalId: 'MBJ-CRASH-FRESH',
      chunkIndex: 0,
      chunkData: 'fresh-orphan',
      updatedAt: freshIso,
    });
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_CHUNK_COLLECTION, 'MBJ-CRASH-NO-TS__chunk_0000', {
      journalId: 'MBJ-CRASH-NO-TS',
      chunkIndex: 0,
      chunkData: 'no-ts-orphan',
    });
    // Active journal chunk
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, 'MBJ-ACTIVE-KEEP', {
      journalId: 'MBJ-ACTIVE-KEEP',
      status: 'IN_PROGRESS',
      chunkIds: ['MBJ-ACTIVE-KEEP__chunk_0000'],
      updatedAt: oldIso,
    });
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_CHUNK_COLLECTION, 'MBJ-ACTIVE-KEEP__chunk_0000', {
      journalId: 'MBJ-ACTIVE-KEEP',
      chunkIndex: 0,
      chunkData: 'active-keep',
      updatedAt: oldIso,
    });

    await pruneResolvedBatchJournals(mockDb.asFirestore(), { orphanGraceMs: 60_000 });

    assert.equal(
      mockDb.getDocRaw(MULTI_BATCH_JOURNAL_CHUNK_COLLECTION, 'MBJ-CRASH-OLD__chunk_0000'),
      undefined,
      'Expired orphan chunk must be deleted'
    );
    assert.ok(mockDb.getDocRaw(MULTI_BATCH_JOURNAL_CHUNK_COLLECTION, 'MBJ-CRASH-FRESH__chunk_0000'));
    assert.ok(mockDb.getDocRaw(MULTI_BATCH_JOURNAL_CHUNK_COLLECTION, 'MBJ-CRASH-NO-TS__chunk_0000'));
    assert.ok(mockDb.getDocRaw(MULTI_BATCH_JOURNAL_CHUNK_COLLECTION, 'MBJ-ACTIVE-KEEP__chunk_0000'));

    // Zero business records touched
    assert.deepEqual(mockDb.getDocRaw('erp_customers', 'MCC-PROTECT-1'), { fullName: 'Do Not Touch' });
    assert.deepEqual(mockDb.getDocRaw('payments', 'PAY-PROTECT-1'), { amount: 1500 });
    assert.deepEqual(mockDb.getDocRaw('fin_journal_entries', 'LEDGER-PROTECT-1'), {
      debit: 1500,
      credit: 1500,
    });
  } finally {
    setFirestoreTestAdapter(null);
  }
});

test('SL-02B (C): Crash during sequential data batches, lease fencing, takeover resume checkpointing, and COMPLETED manifest before chunk deletion', async () => {
  const mockDb = new Sl02bMockFirestore();
  try {
    const { bundle } = createBundle(mockDb);
    seedCustomers(bundle.erpStore, 405, 'BeforeChange');
    await commitDomainToFirestore('erp', bundle, { forceFull: true });

    // Confirm COMPLETED manifest committed BEFORE chunk deletion in event log
    const completeIdx = mockDb.eventLog.findIndex((e) => e === 'manifest:set:COMPLETED');
    const lastChunkDeleteIdx = mockDb.eventLog.reduce(
      (last, e, idx) => (e.startsWith('chunk_delete:') ? idx : last),
      -1
    );
    if (lastChunkDeleteIdx >= 0) {
      assert.ok(
        completeIdx >= 0 && completeIdx < lastChunkDeleteIdx,
        `COMPLETED manifest (${completeIdx}) must commit BEFORE chunk deletion (${lastChunkDeleteIdx})`
      );
    }

    // Mutate all 405 customers and fail batch 1 definitively
    for (const c of bundle.erpStore.customers) {
      c.village = 'AfterResumeVillage';
      c.updatedAt = '2026-08-05T00:00:00.000Z';
    }
    let erpBatchCount = 0;
    mockDb.onBeforeBatchCommit = (ops) => {
      if (ops.some((o) => o.col === 'erp_customers')) {
        erpBatchCount += 1;
        if (erpBatchCount === 2) {
          throw new Error('Simulated crash on data batch 1');
        }
      }
    };

    await assert.rejects(
      () => commitDomainToFirestore('erp', bundle, { skipAutoCompensate: true }),
      /Simulated crash on data batch 1/
    );
    mockDb.onBeforeBatchCommit = undefined;

    const interrupted = await listInterruptedBatchJournals(mockDb.asFirestore());
    assert.equal(interrupted.length, 1);
    const jId = interrupted[0].journalId;
    assert.equal(interrupted[0].status, 'FAILED_PARTIAL');
    assert.equal(interrupted[0].committedBatches, 1);

    // Active lease by worker-A blocks worker-B
    const raw = mockDb.getDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, jId)!;
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, jId, {
      ...raw,
      leaseOwner: 'worker-A',
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    assert.equal(await acquireJournalLease(mockDb.asFirestore(), jId, 'worker-B'), false);

    // Expire lease -> worker-B takes over and resumes remaining batches with checkpointing
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, jId, {
      ...raw,
      leaseOwner: 'worker-A',
      leaseExpiresAt: new Date(Date.now() - 5_000).toISOString(),
    });
    const resumeCheckpoints: number[] = [];
    const recordCheckpoint = (ops: BatchOpRecord[]) => {
      const m = ops.find((o) => o.col === MULTI_BATCH_JOURNAL_COLLECTION && o.id === jId);
      if (m && typeof m.data?.committedBatches === 'number' && !m.data?.status) {
        resumeCheckpoints.push(m.data.committedBatches);
      }
    };
    mockDb.onBeforeBatchCommit = recordCheckpoint;
    mockDb.onBeforeTxCommit = recordCheckpoint;
    const report = await recoverInterruptedBatchJournals(mockDb.asFirestore(), {
      mode: 'resume',
      workerId: 'worker-B',
      journalIds: [jId],
    });
    mockDb.onBeforeBatchCommit = undefined;
    mockDb.onBeforeTxCommit = undefined;

    assert.equal(report.recoveredCount, 1);
    assert.equal(report.recoveredJournals[0].newStatus, 'COMPLETED');
    assert.ok(resumeCheckpoints.length >= 1, 'Resume mode must checkpoint committedBatches per batch');
    assert.equal(mockDb.getDocRaw('erp_customers', 'MCC-2026-27-000405')?.village, 'AfterResumeVillage');
  } finally {
    setFirestoreTestAdapter(null);
  }
});

test('SL-02B (D): More than 27 journal chunks are byte-bounded below Firestore request-size limits and verified via batched getAll', async () => {
  const mockDb = new Sl02bMockFirestore();
  mockDb.useGetAll = true;
  setFirestoreTestAdapter(mockDb.asFirestore());
  try {
    // ~10.8MB raw -> sealed base64 ~14.4MB -> ~40 chunks (>> 27!)
    const manifest = buildManifest('MBJ-SL02B-D-LARGE');
    const payloadJson = makeLargePayloadJson(10_800_000);

    await persistJournalChunksAndManifest(mockDb.asFirestore(), manifest, payloadJson);

    assert.ok(manifest.sharded);
    assert.ok(
      manifest.chunkCount > 27,
      `Expected > 27 chunks, got ${manifest.chunkCount}`
    );
    assert.ok(mockDb.getDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, manifest.journalId));
    assert.ok(mockDb.getAllCalls.length >= 1, 'Chunk verification should use batched getAll() when available');

    const chunkSetBatches = mockDb.batchCommits.filter(
      (ops) => ops.length > 0 && ops.every((o) => o.kind === 'set' && o.col === MULTI_BATCH_JOURNAL_CHUNK_COLLECTION)
    );
    assert.ok(chunkSetBatches.length >= 5, `Expected multiple chunk batches, got ${chunkSetBatches.length}`);
    for (let i = 0; i < chunkSetBatches.length; i += 1) {
      assert.ok(
        chunkSetBatches[i].length <= MAX_JOURNAL_CHUNKS_PER_BATCH,
        `Batch ${i} had ${chunkSetBatches[i].length} chunks > ${MAX_JOURNAL_CHUNKS_PER_BATCH}`
      );
      const batchBytes = chunkSetBatches[i].reduce(
        (sum, o) => sum + Buffer.byteLength(JSON.stringify(o.data ?? {}), 'utf8'),
        0
      );
      assert.ok(
        batchBytes <= MAX_JOURNAL_CHUNK_BATCH_BYTES,
        `Batch ${i} size ${batchBytes} exceeded ${MAX_JOURNAL_CHUNK_BATCH_BYTES}`
      );
      assert.ok(batchBytes < 10_000_000, 'Batch must stay well below Firestore 10MB limit');
    }

    // Confirm packJournalChunkBatches unit invariant directly with 35 synthetic chunks
    const fakeOps: PendingDocOp[] = Array.from({ length: 35 }, (_, i) => ({
      collection: MULTI_BATCH_JOURNAL_CHUNK_COLLECTION,
      id: `chunk_${i}`,
      data: { chunkData: 'x'.repeat(360_000) },
    }));
    const packed = packJournalChunkBatches(fakeOps);
    assert.equal(packed.flat().length, 35);
    assert.ok(packed.every((b) => b.length <= MAX_JOURNAL_CHUNKS_PER_BATCH));
  } finally {
    setFirestoreTestAdapter(null);
  }
});

test('SL-02B (E): Concurrent writer conflict during rollback preserves newer edits and deletes without overwriting', async () => {
  const mockDb = new Sl02bMockFirestore();
  setFirestoreTestAdapter(mockDb.asFirestore());
  try {
    const jId = 'MBJ-SL02B-E-CONFLICT';
    const payload = {
      ops: [
        { collection: 'erp_customers', id: 'C-ROLLBACK', data: { fullName: 'BatchWrite', balance: 100 } },
        { collection: 'erp_customers', id: 'C-EDITED', data: { fullName: 'BatchWrite', balance: 100 } },
        { collection: 'erp_customers', id: 'C-DELETED', data: { fullName: 'BatchWrite', balance: 100 } },
      ],
      preImages: [
        { collection: 'erp_customers', id: 'C-ROLLBACK', existed: true, data: { fullName: 'Orig', balance: 10 } },
        { collection: 'erp_customers', id: 'C-EDITED', existed: true, data: { fullName: 'Orig', balance: 10 } },
        { collection: 'erp_customers', id: 'C-DELETED', existed: true, data: { fullName: 'Orig', balance: 10 } },
      ],
    };
    mockDb.setDocRaw('erp_customers', 'C-ROLLBACK', { fullName: 'BatchWrite', balance: 100 });
    mockDb.setDocRaw('erp_customers', 'C-EDITED', { fullName: 'NewerConcurrentWriter', balance: 999 });
    // C-DELETED deleted concurrently

    const sealed = JSON.stringify({ v: 2, sealed: encryptSensitiveField(JSON.stringify(payload)) });
    const sha = crypto.createHash('sha256').update(sealed, 'utf8').digest('hex');
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, jId, {
      journalId: jId,
      status: 'FAILED_PARTIAL',
      committedBatches: 1,
      totalBatches: 2,
      totalOps: 3,
      sharded: false,
      chunkCount: 0,
      chunkIds: [],
      payloadSha256: sha,
      payloadJson: sealed,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const report = await recoverInterruptedBatchJournals(mockDb.asFirestore(), {
      mode: 'rollback',
      journalIds: [jId],
      workerId: 'worker-e',
    });
    assert.equal(report.recoveredCount, 1);
    assert.equal(report.recoveredJournals[0].skippedConflicts, 2);
    assert.deepEqual(mockDb.getDocRaw('erp_customers', 'C-ROLLBACK'), { fullName: 'Orig', balance: 10 });
    assert.deepEqual(mockDb.getDocRaw('erp_customers', 'C-EDITED'), {
      fullName: 'NewerConcurrentWriter',
      balance: 999,
    });
    assert.equal(mockDb.getDocRaw('erp_customers', 'C-DELETED'), undefined);
  } finally {
    setFirestoreTestAdapter(null);
  }
});

test('SL-02B (F): Duplicate financial operation prevention preserves idempotency and skips already checkpointed batches on resume', async () => {
  const mockDb = new Sl02bMockFirestore();
  try {
    createBundle(mockDb);
    let paymentExecutions = 0;
    const makeReq = (key: string) =>
      ({
        header: (name: string) => (name.toLowerCase() === 'idempotency-key' ? key : undefined),
        headers: { 'idempotency-key': key },
      }) as never;

    const firstRes = { locals: {} as { onFirestoreCommit?: Array<() => Promise<void>> } };
    const first = await executeIdempotentMutation({
      req: makeReq('IDEMP-PAY-SL02B-001'),
      res: firstRes as never,
      scope: 'erp:payments:create',
      actorUserId: 'MC2627110001',
      lockKey: 'erp:payments:SL02B-1',
      run: () => {
        paymentExecutions += 1;
        return { paymentId: 'PAY-1', amount: 500 };
      },
    });
    assert.equal(first.duplicate, false);
    assert.equal(paymentExecutions, 1);

    // Before first mutation commits, a concurrent duplicate MUST be rejected with DUPLICATE_IDEMPOTENT_REQUEST
    await assert.rejects(
      () =>
        executeIdempotentMutation({
          req: makeReq('IDEMP-PAY-SL02B-001'),
          res: { locals: {} } as never,
          scope: 'erp:payments:create',
          actorUserId: 'MC2627110001',
          lockKey: 'erp:payments:SL02B-1',
          run: () => {
            paymentExecutions += 1;
            return { paymentId: 'PAY-SHOULD-NOT-RUN', amount: 500 };
          },
        }),
      (err: unknown) =>
        err instanceof FirestorePersistenceError && err.code === 'DUPLICATE_IDEMPOTENT_REQUEST'
    );
    assert.equal(paymentExecutions, 1);

    // After first mutation commits, replay returns duplicate=true with original result without re-executing
    for (const hook of firstRes.locals.onFirestoreCommit ?? []) {
      await hook();
    }
    const replay = await executeIdempotentMutation({
      req: makeReq('IDEMP-PAY-SL02B-001'),
      res: { locals: {} } as never,
      scope: 'erp:payments:create',
      actorUserId: 'MC2627110001',
      lockKey: 'erp:payments:SL02B-1',
      run: () => {
        paymentExecutions += 1;
        return { paymentId: 'PAY-SHOULD-NOT-RUN', amount: 500 };
      },
    });
    assert.equal(replay.duplicate, true);
    assert.equal(paymentExecutions, 1);
    assert.deepEqual(replay.result, { paymentId: 'PAY-1', amount: 500 });

    // Confirm operation lock serializes concurrent execution cleanly
    const lockOrder: string[] = [];
    await Promise.all([
      withOperationLock('erp:payments:lock-test', async () => {
        lockOrder.push('a-start');
        await new Promise((r) => setTimeout(r, 15));
        lockOrder.push('a-end');
      }),
      withOperationLock('erp:payments:lock-test', async () => {
        lockOrder.push('b-start');
        lockOrder.push('b-end');
      }),
    ]);
    assert.deepEqual(lockOrder, ['a-start', 'a-end', 'b-start', 'b-end']);

    // Simulate a 2-batch journal where batch 0 (a payment insert) ALREADY committed and checkpointed.
    const jId = 'MBJ-SL02B-F-DUP';
    const ops: PendingDocOp[] = Array.from({ length: 405 }, (_, i) => ({
      collection: 'payments',
      id: `PAY-${i + 1}`,
      data: { paymentId: `PAY-${i + 1}`, amount: 100 },
    }));
    const payload = { ops, preImages: [] };
    const sealed = JSON.stringify({ v: 2, sealed: encryptSensitiveField(JSON.stringify(payload)) });
    const sha = crypto.createHash('sha256').update(sealed, 'utf8').digest('hex');

    mockDb.setDocRaw('payments', 'PAY-1', { paymentId: 'PAY-1', amount: 100 });
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, jId, {
      journalId: jId,
      status: 'FAILED_PARTIAL',
      committedBatches: 1,
      committedOpsCount: 400,
      totalBatches: 2,
      totalOps: 405,
      sharded: false,
      chunkCount: 0,
      chunkIds: [],
      payloadSha256: sha,
      payloadJson: sealed,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    let paymentBatchWriteCount = 0;
    const writtenPaymentIds = new Set<string>();
    mockDb.onBeforeBatchCommit = (batchOps) => {
      for (const o of batchOps) {
        if (o.col === 'payments') {
          paymentBatchWriteCount += 1;
          writtenPaymentIds.add(o.id);
        }
      }
    };

    const report = await recoverInterruptedBatchJournals(mockDb.asFirestore(), {
      mode: 'resume',
      journalIds: [jId],
      workerId: 'worker-f',
    });
    assert.equal(report.recoveredCount, 1);
    assert.equal(paymentBatchWriteCount, 5, 'Resume must ONLY apply the remaining 5 uncheckpointed ops');
    assert.equal(writtenPaymentIds.has('PAY-1'), false, 'Already committed PAY-1 must NOT be re-applied');
    assert.equal(writtenPaymentIds.has('PAY-405'), true);
  } finally {
    setFirestoreTestAdapter(null);
  }
});

test('SL-02B (G): Backward compatibility with legacy unencrypted/unsharded journals and SHA-256 tamper rejection', async () => {
  const mockDb = new Sl02bMockFirestore();
  setFirestoreTestAdapter(mockDb.asFirestore());
  try {
    // 1. Legacy plain JSON, unsharded, empty payloadSha256
    const legacyId = 'MBJ-SL02B-G-LEGACY';
    mockDb.setDocRaw('erp_customers', 'C-LEG', { fullName: 'DirtyLegacy' });
    const legacyPayload = JSON.stringify({
      ops: [{ collection: 'erp_customers', id: 'C-LEG', data: { fullName: 'DirtyLegacy' } }],
      preImages: [{ collection: 'erp_customers', id: 'C-LEG', existed: true, data: { fullName: 'CleanOrig' } }],
    });
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, legacyId, {
      journalId: legacyId,
      status: 'FAILED_PARTIAL',
      committedBatches: 1,
      totalBatches: 2,
      totalOps: 1,
      sharded: false,
      chunkCount: 0,
      chunkIds: [],
      payloadSha256: '',
      payloadJson: legacyPayload,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const repLegacy = await recoverInterruptedBatchJournals(mockDb.asFirestore(), {
      mode: 'rollback',
      journalIds: [legacyId],
    });
    assert.equal(repLegacy.recoveredCount, 1);
    assert.deepEqual(mockDb.getDocRaw('erp_customers', 'C-LEG'), { fullName: 'CleanOrig' });

    // 2. Legacy sharded chunk missing optional chunkCount/payloadSha256
    const legacyShardId = 'MBJ-SL02B-G-SHARD';
    const legacyChunkId = `${legacyShardId}_chunk_0`;
    mockDb.setDocRaw('erp_customers', 'C-SHARD', { fullName: 'DirtyShard' });
    const shardPayload = JSON.stringify({
      ops: [{ collection: 'erp_customers', id: 'C-SHARD', data: { fullName: 'DirtyShard' } }],
      preImages: [{ collection: 'erp_customers', id: 'C-SHARD', existed: true, data: { fullName: 'CleanShard' } }],
    });
    const sealed = JSON.stringify({ v: 2, sealed: encryptSensitiveField(shardPayload) });
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_CHUNK_COLLECTION, legacyChunkId, {
      journalId: legacyShardId,
      chunkIndex: 0,
      chunkData: sealed,
      updatedAt: new Date().toISOString(),
    });
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, legacyShardId, {
      journalId: legacyShardId,
      status: 'FAILED_PARTIAL',
      committedBatches: 1,
      totalBatches: 2,
      totalOps: 1,
      sharded: true,
      chunkCount: 1,
      chunkIds: [legacyChunkId],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const repShard = await recoverInterruptedBatchJournals(mockDb.asFirestore(), {
      mode: 'rollback',
      journalIds: [legacyShardId],
    });
    assert.equal(repShard.recoveredCount, 1);
    assert.deepEqual(mockDb.getDocRaw('erp_customers', 'C-SHARD'), { fullName: 'CleanShard' });

    // 3. Corrupted SHA-256 must fail closed
    const badShaId = 'MBJ-SL02B-G-BADSHA';
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, badShaId, {
      journalId: badShaId,
      status: 'FAILED_PARTIAL',
      committedBatches: 1,
      totalBatches: 2,
      totalOps: 1,
      sharded: false,
      chunkCount: 0,
      chunkIds: [],
      payloadSha256: 'deadbeef'.repeat(8),
      payloadJson: legacyPayload,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await assert.rejects(
      () => recoverInterruptedBatchJournals(mockDb.asFirestore(), { mode: 'rollback', journalIds: [badShaId] }),
      /corrupted or missing payload chunks/i
    );
  } finally {
    setFirestoreTestAdapter(null);
  }
});

test('SL-02B (H): Timeout with uncertain commit status preserves chunks, avoids blind retry/rollback, and marks FAILED_PARTIAL for safe recovery', async () => {
  // H1: Timeout during chunk batch -> manifest NOT created, chunks NOT deleted, no blind retry
  const mockChunkTo = new Sl02bMockFirestore();
  mockChunkTo.useGetAll = true;
  setFirestoreTestAdapter(mockChunkTo.asFirestore());
  try {
    const manifest = buildManifest('MBJ-SL02B-H-CHUNK');
    let chunkAttempts = 0;
    mockChunkTo.onBeforeBatchCommit = (ops) => {
      if (ops.every((o) => o.kind === 'set' && o.col === MULTI_BATCH_JOURNAL_CHUNK_COLLECTION)) {
        chunkAttempts += 1;
        if (chunkAttempts === 1) {
          throw new FirestorePersistenceError(
            'Cloud Firestore chunk timed out after 8000ms.',
            504,
            'FIRESTORE_TIMEOUT'
          );
        }
      }
    };
    await assert.rejects(
      () => persistJournalChunksAndManifest(mockChunkTo.asFirestore(), manifest, makeLargePayloadJson(1_200_000)),
      (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'FIRESTORE_TIMEOUT'
    );
    assert.equal(mockChunkTo.getDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, manifest.journalId), undefined);
    // No retry on the timed-out batch (only in-flight workers up to cap may have run once)
    assert.ok(chunkAttempts <= JOURNAL_CHUNK_WRITE_CONCURRENCY);
    // Delete was NOT issued for uncertain timeout
    assert.equal(
      mockChunkTo.eventLog.some((e) => e.startsWith('chunk_delete:')),
      false,
      'Uncertain timeout on chunks must NOT immediately delete chunks'
    );
  } finally {
    setFirestoreTestAdapter(null);
  }

  // H2: Timeout during manifest commit -> chunks preserved for recovery
  const mockManTo = new Sl02bMockFirestore();
  mockManTo.useGetAll = true;
  setFirestoreTestAdapter(mockManTo.asFirestore());
  try {
    const manifest = buildManifest('MBJ-SL02B-H-MANIFEST');
    mockManTo.onBeforeBatchCommit = (ops) => {
      if (ops.some((o) => o.col === MULTI_BATCH_JOURNAL_COLLECTION)) {
        throw new FirestorePersistenceError(
          'Cloud Firestore manifest timed out after 8000ms.',
          504,
          'FIRESTORE_TIMEOUT'
        );
      }
    };
    await assert.rejects(
      () => persistJournalChunksAndManifest(mockManTo.asFirestore(), manifest, makeLargePayloadJson(600_000)),
      (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'FIRESTORE_TIMEOUT'
    );
    assert.ok(
      mockManTo.listCollectionRaw(MULTI_BATCH_JOURNAL_CHUNK_COLLECTION).length > 0,
      'Uncertain timeout on manifest commit MUST preserve chunks for recovery'
    );
  } finally {
    setFirestoreTestAdapter(null);
  }

  // H3: Timeout during data batch 0 -> FAILED_PARTIAL (NOT FAILED!), uncertainCommit: true, chunks preserved,
  //     no blind auto-rollback, and subsequent recovery reconciles live state safely!
  const mockDataTo = new Sl02bMockFirestore();
  try {
    const { bundle } = createBundle(mockDataTo);
    seedCustomers(bundle.erpStore, 405, 'PreTimeoutVillage');
    await commitDomainToFirestore('erp', bundle, { forceFull: true });

    for (const c of bundle.erpStore.customers) {
      c.village = 'UncertainBatch0Village';
      c.updatedAt = '2026-08-05T00:00:00.000Z';
    }
    let batch0TimedOut = false;
    mockDataTo.onBeforeBatchCommit = (ops) => {
      if (!batch0TimedOut && ops.some((o) => o.col === 'erp_customers')) {
        batch0TimedOut = true;
        // Simulate write actually landing in Firestore despite client timeout!
        mockDataTo.setDocRaw('erp_customers', 'MCC-2026-27-000001', {
          ...mockDataTo.getDocRaw('erp_customers', 'MCC-2026-27-000001')!,
          village: 'UncertainBatch0Village',
          updatedAt: '2026-08-05T00:00:00.000Z',
        });
        throw new FirestorePersistenceError(
          'Cloud Firestore data batch timed out after 8000ms.',
          504,
          'FIRESTORE_TIMEOUT'
        );
      }
    };

    await assert.rejects(
      () => commitDomainToFirestore('erp', bundle),
      (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'FIRESTORE_TIMEOUT'
    );
    mockDataTo.onBeforeBatchCommit = undefined;

    const interrupted = await listInterruptedBatchJournals(mockDataTo.asFirestore());
    assert.equal(interrupted.length, 1, 'Uncertain batch 0 timeout MUST remain visible for recovery');
    const jRec = interrupted[0];
    assert.equal(jRec.status, 'FAILED_PARTIAL');
    assert.equal(jRec.uncertainCommit, true);
    assert.equal(jRec.errorCode, 'FIRESTORE_TIMEOUT');
    assert.equal(jRec.committedBatches, 0);
    assert.ok(
      mockDataTo.listCollectionRaw(MULTI_BATCH_JOURNAL_CHUNK_COLLECTION).length > 0 ||
        (typeof jRec.payloadJson === 'string' && jRec.payloadJson.length > 0),
      'Journal payload/chunks MUST be preserved on uncertain timeout'
    );

    // Recovery rollback MUST inspect uncertain batch 0 and roll back MCC-2026-27-000001
    const recReport = await recoverInterruptedBatchJournals(mockDataTo.asFirestore(), {
      mode: 'rollback',
      journalIds: [jRec.journalId],
      workerId: 'worker-h3',
    });
    assert.equal(recReport.recoveredCount, 1);
    assert.equal(
      mockDataTo.getDocRaw('erp_customers', 'MCC-2026-27-000001')?.village,
      'PreTimeoutVillage',
      'Recovery rollback must revert uncertain batch 0 doc that actually landed'
    );
  } finally {
    setFirestoreTestAdapter(null);
  }
});
