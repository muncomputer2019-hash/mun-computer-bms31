import test, { describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store } from '../server/phase03Store';
import { ErpStore } from '../server/erpStore';
import { CscStore } from '../server/cscStore';
import { AnnapurnaStore } from '../server/annapurnaStore';
import { FinanceStore } from '../server/finance/financeStore';
import { ReportStore } from '../server/reports/reportStore';
import { Phase08Store } from '../server/phase08/phase08Store';
import { QaStore } from '../server/phase09/qaStore';
import { FirestorePersistenceError, setFirestoreTestAdapter } from '../server/firebaseAdminDb';
import { encryptSensitiveField } from '../server/crypto';
import {
  acquireJournalLease,
  acquireOperationLease,
  commitDomainToFirestore,
  createOperationExecutionContext,
  finalizeCoordinatorWithFenceCheck,
  listInterruptedBatchJournals,
  MULTI_BATCH_JOURNAL_CHUNK_COLLECTION,
  MULTI_BATCH_JOURNAL_COLLECTION,
  persistOperationCoordinatorStart,
  recoverInterruptedBatchJournals,
  type StoreBundle,
  verifyAndRenewJournalLease,
  verifyAndRenewOperationLease,
} from '../server/firestoreRepo';

class Sl06MockDocSnap {
  constructor(
    public readonly id: string,
    private readonly raw: Record<string, unknown> | undefined
  ) {}

  get exists(): boolean {
    return this.raw !== undefined;
  }

  data(): Record<string, unknown> | undefined {
    return this.raw ? structuredClone(this.raw) : undefined;
  }
}

class Sl06MockDocRef {
  constructor(
    private readonly db: Sl06MockFirestore,
    public readonly col: string,
    public readonly id: string
  ) {}

  get path(): string {
    return `${this.col}/${this.id}`;
  }

  async get(): Promise<Sl06MockDocSnap> {
    const raw = this.db.getDocRaw(this.col, this.id);
    return new Sl06MockDocSnap(this.id, raw);
  }

  async set(data: Record<string, unknown>, opts?: { merge?: boolean }): Promise<void> {
    this.db.writeDoc(this.col, this.id, data, Boolean(opts?.merge));
  }

  async delete(): Promise<void> {
    this.db.deleteDocRaw(this.col, this.id);
  }
}

class Sl06MockFirestore {
  private readonly cols = new Map<string, Map<string, Record<string, unknown>>>();
  public txHook:
    | ((staged: Array<{ col: string; id: string; data?: Record<string, unknown>; kind: string }>) => Error | null)
    | null = null;
  public batchHook:
    | ((ops: Array<{ col: string; id: string; data?: Record<string, unknown>; kind: string }>) => Error | null)
    | null = null;
  public dataBatchCommits: Array<{ col: string; count: number }> = [];

  private mapFor(col: string): Map<string, Record<string, unknown>> {
    let m = this.cols.get(col);
    if (!m) {
      m = new Map();
      this.cols.set(col, m);
    }
    return m;
  }

  seed(col: string, id: string, data: Record<string, unknown>): void {
    this.mapFor(col).set(id, structuredClone(data));
  }

  getDocRaw(col: string, id: string): Record<string, unknown> | undefined {
    const d = this.cols.get(col)?.get(id);
    return d ? structuredClone(d) : undefined;
  }

  deleteDocRaw(col: string, id: string): void {
    this.cols.get(col)?.delete(id);
  }

  listColRaw(col: string): Array<{ id: string; data: Record<string, unknown> }> {
    return Array.from(this.mapFor(col).entries()).map(([id, data]) => ({
      id,
      data: structuredClone(data),
    }));
  }

  writeDoc(col: string, id: string, data: Record<string, unknown>, merge: boolean): void {
    const map = this.mapFor(col);
    if (merge && map.has(id)) {
      map.set(id, structuredClone({ ...map.get(id)!, ...data }));
    } else {
      map.set(id, structuredClone(data));
    }
  }

  collection(colName: string) {
    const self = this;
    return {
      doc: (id: string) => new Sl06MockDocRef(self, colName, id),
      limit: (n: number) => ({
        get: async () => {
          const entries = Array.from(self.mapFor(colName).entries()).slice(0, n);
          return {
            empty: entries.length === 0,
            docs: entries.map(([id, data]) => new Sl06MockDocSnap(id, data)),
            forEach: (cb: (snap: Sl06MockDocSnap) => void) => {
              for (const [id, data] of entries) cb(new Sl06MockDocSnap(id, data));
            },
          };
        },
      }),
      get: async () => {
        const entries = Array.from(self.mapFor(colName).entries());
        return {
          empty: entries.length === 0,
          docs: entries.map(([id, data]) => new Sl06MockDocSnap(id, data)),
          forEach: (cb: (snap: Sl06MockDocSnap) => void) => {
            for (const [id, data] of entries) cb(new Sl06MockDocSnap(id, data));
          },
        };
      },
    };
  }

  async getAll(...refs: Sl06MockDocRef[]): Promise<Sl06MockDocSnap[]> {
    return refs.map((r) => new Sl06MockDocSnap(r.id, this.getDocRaw(r.col, r.id)));
  }

  async runTransaction<T>(
    fn: (tx: {
      get: (ref: Sl06MockDocRef) => Promise<Sl06MockDocSnap>;
      set: (ref: Sl06MockDocRef, data: Record<string, unknown>, opts?: { merge?: boolean }) => void;
      delete: (ref: Sl06MockDocRef) => void;
    }) => Promise<T>
  ): Promise<T> {
    const staged: Array<{
      kind: 'set' | 'delete';
      col: string;
      id: string;
      data?: Record<string, unknown>;
      merge?: boolean;
    }> = [];
    const result = await fn({
      get: async (ref) => ref.get(),
      set: (ref, data, opts) => {
        staged.push({
          kind: 'set',
          col: ref.col,
          id: ref.id,
          data: structuredClone(data),
          merge: Boolean(opts?.merge),
        });
      },
      delete: (ref) => {
        staged.push({ kind: 'delete', col: ref.col, id: ref.id });
      },
    });
    if (this.txHook) {
      const err = this.txHook(staged);
      if (err) throw err;
    }
    for (const op of staged) {
      if (op.kind === 'delete') {
        this.deleteDocRaw(op.col, op.id);
      } else {
        this.writeDoc(op.col, op.id, op.data ?? {}, Boolean(op.merge));
      }
    }
    return result;
  }

  batch() {
    const ops: Array<{
      kind: 'set' | 'delete';
      col: string;
      id: string;
      data?: Record<string, unknown>;
      merge?: boolean;
    }> = [];
    const self = this;
    return {
      set(ref: Sl06MockDocRef, data: Record<string, unknown>, opts?: { merge?: boolean }) {
        ops.push({
          kind: 'set',
          col: ref.col,
          id: ref.id,
          data: structuredClone(data),
          merge: Boolean(opts?.merge),
        });
        return this;
      },
      delete(ref: Sl06MockDocRef) {
        ops.push({ kind: 'delete', col: ref.col, id: ref.id });
        return this;
      },
      async commit() {
        if (self.batchHook) {
          const err = self.batchHook(ops);
          if (err) throw err;
        }
        if (ops.length > 0) {
          self.dataBatchCommits.push({ col: ops[0].col, count: ops.length });
        }
        for (const op of ops) {
          if (op.kind === 'delete') {
            self.deleteDocRaw(op.col, op.id);
          } else {
            self.writeDoc(op.col, op.id, op.data ?? {}, Boolean(op.merge));
          }
        }
      },
    };
  }
}

function createBundle(): StoreBundle {
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const cscStore = new CscStore();
  const annapurnaStore = new AnnapurnaStore();
  const financeStore = new FinanceStore(securityStore, phase03Store, erpStore);
  const reportStore = new ReportStore();
  const phase08Store = new Phase08Store(
    securityStore,
    phase03Store,
    erpStore,
    financeStore,
    reportStore,
    cscStore,
    annapurnaStore
  );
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

function seedCustomers(erpStore: ErpStore, count: number): void {
  const startLen = erpStore.customers.length;
  for (let i = 1; i <= count; i += 1) {
    const cid = `MCC-2026-27-${String(9000 + i).padStart(6, '0')}`;
    erpStore.customers.push({
      id: startLen + i,
      customerId: cid,
      fullName: `SL06 Customer ${i}`,
      mobile: `98765${String(10000 + i).slice(-5)}`,
      village: 'InitialVillage',
      block: 'Block-1',
      district: 'Birbhum',
      createdAt: '2026-09-01T00:00:00.000Z',
      updatedAt: '2026-09-01T00:00:00.000Z',
    } as never);
  }
}

describe('SL-06: Journal & Operation Lease Hardening', () => {
  const prevEnv = {
    FIREBASE_REQUIRED: process.env.FIREBASE_REQUIRED,
    MUN_DISABLE_DISK_PERSISTENCE: process.env.MUN_DISABLE_DISK_PERSISTENCE,
    ALLOW_DEV_FALLBACK_SECRETS: process.env.ALLOW_DEV_FALLBACK_SECRETS,
  };
  let db: Sl06MockFirestore;

  beforeEach(() => {
    process.env.FIREBASE_REQUIRED = 'true';
    process.env.MUN_DISABLE_DISK_PERSISTENCE = 'true';
    process.env.ALLOW_DEV_FALLBACK_SECRETS = 'true';
    db = new Sl06MockFirestore();
    setFirestoreTestAdapter(db as unknown as Firestore);
  });

  afterEach(() => {
    setFirestoreTestAdapter(null);
    process.env.FIREBASE_REQUIRED = prevEnv.FIREBASE_REQUIRED;
    process.env.MUN_DISABLE_DISK_PERSISTENCE = prevEnv.MUN_DISABLE_DISK_PERSISTENCE;
    process.env.ALLOW_DEV_FALLBACK_SECRETS = prevEnv.ALLOW_DEV_FALLBACK_SECRETS;
  });

  test('SL-06.1: Expired lease finalization and null-owner reuse are rejected across coordinator and lease renewers', async () => {
    const ctx = createOperationExecutionContext({
      operationId: 'OP-SL06-EXP-1',
      actorUserId: 'MC2627110001',
      method: 'POST',
      path: '/api/erp/payments',
      plannedDomains: ['finance', 'erp'],
      leaseOwner: 'worker-exp-1',
    });
    await persistOperationCoordinatorStart(db as unknown as Firestore, ctx, { amount: 100 });

    // Force expired lease WITHOUT another worker stealing it yet
    db.seed('crossDomainOperations', ctx.operationId, {
      ...db.getDocRaw('crossDomainOperations', ctx.operationId)!,
      leaseExpiresAt: new Date(Date.now() - 5_000).toISOString(),
    });

    // verifyAndRenewOperationLease must reject expired lease
    const renewed = await verifyAndRenewOperationLease(
      db as unknown as Firestore,
      ctx.operationId,
      'worker-exp-1',
      1
    );
    assert.equal(renewed, false);

    // finalizeCoordinatorWithFenceCheck must reject expired lease (409 STALE_LEASE_FENCE)
    await assert.rejects(
      () =>
        finalizeCoordinatorWithFenceCheck(
          db as unknown as Firestore,
          ctx.operationId,
          'worker-exp-1',
          1,
          { state: 'FULL_SUCCESS' }
        ),
      (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'STALE_LEASE_FENCE'
    );

    // Already-finalized doc (leaseOwner: null) cannot be re-finalized even with same fenceToken
    db.seed('crossDomainOperations', ctx.operationId, {
      ...db.getDocRaw('crossDomainOperations', ctx.operationId)!,
      state: 'FULL_SUCCESS',
      leaseOwner: null,
      leaseExpiresAt: null,
    });
    await assert.rejects(
      () =>
        finalizeCoordinatorWithFenceCheck(
          db as unknown as Firestore,
          ctx.operationId,
          'worker-exp-1',
          1,
          { state: 'FAILED_BEFORE_COMMIT' }
        ),
      (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'STALE_LEASE_FENCE'
    );
  });

  test('SL-06.2 & SL-06.3: Stale lease during journalCheckpoint or journalFailure blocks lease overwrite, checkpoint swallow, and false rollback', async () => {
    const bundle = createBundle();
    seedCustomers(bundle.erpStore, 410);

    // Hijack journal lease mid-flush as soon as data batch 0 is about to commit!
    let hijackedJournalId = '';
    db.batchHook = (ops) => {
      if (ops[0]?.col === 'erp_customers') {
        const manifests = db.listColRaw(MULTI_BATCH_JOURNAL_COLLECTION);
        const active = manifests.find((m) => m.data.status === 'IN_PROGRESS');
        if (active) {
          hijackedJournalId = active.id;
          db.seed(MULTI_BATCH_JOURNAL_COLLECTION, hijackedJournalId, {
            ...active.data,
            leaseOwner: 'worker-recovery-B',
            leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
          });
        }
      }
      return null;
    };

    // Checkpoint sees lease lost (STALE_LEASE_FENCE), journalFailure refuses to overwrite worker-recovery-B's lease,
    // and auto-compensation MUST NOT run!
    await assert.rejects(
      () => commitDomainToFirestore('erp', bundle, { forceFull: true }),
      (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'STALE_LEASE_FENCE'
    );

    assert.ok(hijackedJournalId);
    const manifestAfter = db.getDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, hijackedJournalId)!;
    assert.equal(manifestAfter.leaseOwner, 'worker-recovery-B', 'Stale worker MUST NOT clobber hijacker lease');
    assert.equal(manifestAfter.status, 'IN_PROGRESS', 'Stale journalFailure MUST NOT overwrite hijacker status');
    // Crucially: only batch 0 ran (not batch 1) and NO auto-rollback delete ran over customer docs
    assert.ok(db.getDocRaw('erp_customers', 'MCC-2026-27-009001'), 'Stale worker MUST NOT run auto-rollback after losing lease');
    assert.equal(
      db.listColRaw('erp_customers').length,
      400,
      'Batch 1 must NOT execute after checkpoint detected lease loss'
    );

    // Also test SL-06.3: real checkpoint write failure propagates loudly instead of swallowing error
    db.batchHook = null;
    const bundle2 = createBundle();
    seedCustomers(bundle2.erpStore, 410);
    db.txHook = (staged) => {
      const isCheckpoint = staged.some(
        (s) => s.col === MULTI_BATCH_JOURNAL_COLLECTION && s.data?.committedBatches === 1 && s.data?.status === undefined
      );
      if (isCheckpoint) {
        return new FirestorePersistenceError('Injected checkpoint write outage', 503, 'CHECKPOINT_WRITE_FAILED');
      }
      return null;
    };

    await assert.rejects(
      () => commitDomainToFirestore('erp', bundle2, { forceFull: true }),
      (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'CHECKPOINT_WRITE_FAILED'
    );
  });

  test('SL-06.4: recoverInterruptedBatchJournals strictly blocks forward resume on uncertainCommit journals', async () => {
    const jId = 'MBJ-SL06-UNCERTAIN-01';
    const chunkId = `${jId}__chunk_0000`;
    const payload = JSON.stringify({
      ops: [
        { collection: 'erp_customers', id: 'CUST-UNCERTAIN-1', data: { customerId: 'CUST-UNCERTAIN-1', fullName: 'Batch 0 Doc' } },
        { collection: 'erp_customers', id: 'CUST-UNCERTAIN-2', data: { customerId: 'CUST-UNCERTAIN-2', fullName: 'Batch 1 Doc' } },
      ],
      preImages: [
        { collection: 'erp_customers', id: 'CUST-UNCERTAIN-1', existed: false },
        { collection: 'erp_customers', id: 'CUST-UNCERTAIN-2', existed: false },
      ],
    });
    const envelope = JSON.stringify({ v: 2, sealed: encryptSensitiveField(payload) });
    const sha = crypto.createHash('sha256').update(envelope, 'utf8').digest('hex');

    db.seed(MULTI_BATCH_JOURNAL_CHUNK_COLLECTION, chunkId, {
      journalId: jId,
      chunkIndex: 0,
      chunkCount: 1,
      payloadSha256: sha,
      chunkData: envelope,
      updatedAt: new Date().toISOString(),
    });
    db.seed(MULTI_BATCH_JOURNAL_COLLECTION, jId, {
      journalId: jId,
      context: 'commitDomain(erp)',
      domain: 'erp',
      status: 'FAILED_PARTIAL',
      uncertainCommit: true,
      uncertainBatchIndex: 0,
      errorCode: 'FIRESTORE_TIMEOUT',
      totalOps: 2,
      totalBatches: 2,
      committedBatches: 0,
      committedOpsCount: 0,
      sharded: true,
      chunkCount: 1,
      chunkIds: [chunkId],
      payloadSha256: sha,
      leaseOwner: null,
      leaseExpiresAt: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    await assert.rejects(
      () =>
        recoverInterruptedBatchJournals(db as unknown as Firestore, {
          mode: 'resume',
          journalIds: [jId],
          workerId: 'worker-resume-blocked',
        }),
      (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'UNCERTAIN_JOURNAL_RESUME_BLOCKED'
    );

    // Zero batch writes replayed, journal + chunk remain preserved for manual reconciliation or safe rollback
    assert.equal(db.dataBatchCommits.length, 0);
    const afterManifest = db.getDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, jId)!;
    assert.equal(afterManifest.status, 'FAILED_PARTIAL');
    assert.equal(afterManifest.uncertainCommit, true);
    assert.equal(afterManifest.leaseOwner, null, 'Lease must be released after blocking resume');
    assert.ok(db.getDocRaw(MULTI_BATCH_JOURNAL_CHUNK_COLLECTION, chunkId));
  });

  test('SL-06.5: Lease & coordinator helpers fail closed without runTransaction (zero non-transactional fallback)', async () => {
    const nonTxDb = {
      collection: db.collection.bind(db),
      getAll: db.getAll.bind(db),
      batch: db.batch.bind(db),
      // Deliberately omit runTransaction
    } as unknown as Firestore;

    await assert.rejects(
      () => acquireJournalLease(nonTxDb, 'MBJ-NO-TX', 'w1'),
      (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'FIRESTORE_TRANSACTION_REQUIRED'
    );
    await assert.rejects(
      () => verifyAndRenewJournalLease(nonTxDb, 'MBJ-NO-TX', 'w1'),
      (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'FIRESTORE_TRANSACTION_REQUIRED'
    );
    await assert.rejects(
      () => acquireOperationLease(nonTxDb, 'OP-NO-TX', 'w1'),
      (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'FIRESTORE_TRANSACTION_REQUIRED'
    );
    await assert.rejects(
      () => verifyAndRenewOperationLease(nonTxDb, 'OP-NO-TX', 'w1', 1),
      (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'FIRESTORE_TRANSACTION_REQUIRED'
    );
    await assert.rejects(
      () => finalizeCoordinatorWithFenceCheck(nonTxDb, 'OP-NO-TX', 'w1', 1, { state: 'FULL_SUCCESS' }),
      (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'FIRESTORE_TRANSACTION_REQUIRED'
    );
  });
});
