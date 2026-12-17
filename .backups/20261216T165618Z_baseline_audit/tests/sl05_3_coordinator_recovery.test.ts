import test, { describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import type { Firestore } from 'firebase-admin/firestore';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store } from '../server/phase03Store';
import { ErpStore } from '../server/erpStore';
import { FinanceStore } from '../server/finance/financeStore';
import { CscStore } from '../server/cscStore';
import { AnnapurnaStore } from '../server/annapurnaStore';
import { ReportStore } from '../server/reports/reportStore';
import { Phase08Store } from '../server/phase08/phase08Store';
import { QaStore } from '../server/phase09/qaStore';
import { seedTestFixtures } from '../server/testFixtures';
import {
  FirestorePersistenceError,
  setFirestoreTestAdapter,
} from '../server/firebaseAdminDb';
import {
  acquireOperationLease,
  bumpRemoteCacheEpoch,
  checkStaleCacheInstance,
  claimCoordinatorAndIdempotency,
  commitDomainsSequentially,
  commitRecordRevisionsAtomic,
  createOperationExecutionContext,
  finalizeCoordinatorWithFenceCheck,
  getCacheConsistencyState,
  hydrateAllStoresFromFirestore,
  operationContextStorage,
  persistOperationCoordinatorStart,
  recoverCrossDomainOperations,
  rehydrateDirtyDomainsFromFirestore,
  upsertEntityWithRevision,
  type CrossDomainOperationRecord,
  type CrossDomainOperationIntentRecord,
  type StoreBundle,
} from '../server/firestoreRepo';
import { decryptSensitiveField } from '../server/crypto';
import { performFourLayerLogin } from './testAuthHelper';

type PlainDoc = Record<string, unknown>;

class MockDocSnapshot {
  constructor(
    public readonly id: string,
    private readonly raw: PlainDoc | undefined,
    public readonly ref?: MockDocRef
  ) {}
  get exists(): boolean {
    return this.raw !== undefined;
  }
  data(): PlainDoc | undefined {
    return this.raw ? structuredClone(this.raw) : undefined;
  }
}

class MockQuerySnapshot {
  constructor(public readonly docs: MockDocSnapshot[]) {}
  get empty(): boolean {
    return this.docs.length === 0;
  }
  get size(): number {
    return this.docs.length;
  }
  forEach(cb: (doc: MockDocSnapshot) => void): void {
    for (const d of this.docs) cb(d);
  }
}

class MockDocRef {
  constructor(
    private readonly db: Sl053MockFirestore,
    public readonly collectionName: string,
    public readonly id: string
  ) {}
  get path(): string {
    return `${this.collectionName}/${this.id}`;
  }
  async get(): Promise<MockDocSnapshot> {
    return this.db.readDoc(this.collectionName, this.id);
  }
  async set(data: PlainDoc, opts?: { merge?: boolean }): Promise<void> {
    this.db.writeDoc(this.collectionName, this.id, data, opts);
  }
  async update(data: PlainDoc): Promise<void> {
    this.db.writeDoc(this.collectionName, this.id, data, { merge: true });
  }
  async delete(): Promise<void> {
    this.db.deleteDoc(this.collectionName, this.id);
  }
}

class MockQuery {
  constructor(
    private readonly db: Sl053MockFirestore,
    private readonly collectionName: string
  ) {}
  doc(id: string): MockDocRef {
    return new MockDocRef(this.db, this.collectionName, id);
  }
  where(): MockQuery {
    return this;
  }
  limit(): MockQuery {
    return this;
  }
  orderBy(): MockQuery {
    return this;
  }
  async get(): Promise<MockQuerySnapshot> {
    return this.db.queryCollection(this.collectionName);
  }
}

class MockWriteBatch {
  private readonly ops: Array<{
    kind: 'set' | 'update' | 'delete';
    ref: MockDocRef;
    data?: PlainDoc;
    merge?: boolean;
  }> = [];
  constructor(private readonly db: Sl053MockFirestore) {}
  set(ref: MockDocRef, data: PlainDoc, opts?: { merge?: boolean }): this {
    this.ops.push({ kind: 'set', ref, data: structuredClone(data), merge: Boolean(opts?.merge) });
    return this;
  }
  update(ref: MockDocRef, data: PlainDoc): this {
    this.ops.push({ kind: 'update', ref, data: structuredClone(data) });
    return this;
  }
  delete(ref: MockDocRef): this {
    this.ops.push({ kind: 'delete', ref });
    return this;
  }
  async commit(): Promise<void> {
    this.db.applyBatch(this.ops);
  }
}

class Sl053MockFirestore {
  readonly cols = new Map<string, Map<string, PlainDoc>>();
  private faultHook:
    | ((
        ops: Array<{ kind: string; ref: MockDocRef; data?: PlainDoc }>
      ) => Error | null)
    | null = null;
  public docWriteHook:
    | ((col: string, id: string, data: PlainDoc) => Error | null)
    | null = null;

  private ensureCol(name: string): Map<string, PlainDoc> {
    let m = this.cols.get(name);
    if (!m) {
      m = new Map<string, PlainDoc>();
      this.cols.set(name, m);
    }
    return m;
  }

  seedDoc(col: string, id: string, data: PlainDoc): void {
    this.ensureCol(col).set(id, structuredClone(data));
  }

  getDocData(col: string, id: string): PlainDoc | undefined {
    const raw = this.cols.get(col)?.get(id);
    return raw ? structuredClone(raw) : undefined;
  }

  getColDocs(col: string): Array<{ id: string; data: PlainDoc }> {
    const m = this.cols.get(col);
    if (!m) return [];
    return Array.from(m.entries()).map(([id, data]) => ({ id, data: structuredClone(data) }));
  }

  setBatchFault(
    fn: ((ops: Array<{ kind: string; ref: MockDocRef; data?: PlainDoc }>) => Error | null) | null
  ): void {
    this.faultHook = fn;
  }

  collection(name: string): MockQuery {
    return new MockQuery(this, name);
  }

  batch(): MockWriteBatch {
    return new MockWriteBatch(this);
  }

  readDoc(col: string, id: string): MockDocSnapshot {
    const ref = new MockDocRef(this, col, id);
    return new MockDocSnapshot(id, this.cols.get(col)?.get(id), ref);
  }

  async getAll(...refs: MockDocRef[]): Promise<MockDocSnapshot[]> {
    return refs.map((r) => this.readDoc(r.collectionName, r.id));
  }

  writeDoc(col: string, id: string, data: PlainDoc, opts?: { merge?: boolean }): void {
    if (this.docWriteHook) {
      const err = this.docWriteHook(col, id, data);
      if (err) throw err;
    }
    const m = this.ensureCol(col);
    const prev = opts?.merge ? m.get(id) : undefined;
    m.set(id, prev ? { ...prev, ...structuredClone(data) } : structuredClone(data));
  }

  deleteDoc(col: string, id: string): void {
    this.cols.get(col)?.delete(id);
  }

  queryCollection(col: string): MockQuerySnapshot {
    const m = this.cols.get(col);
    if (!m) return new MockQuerySnapshot([]);
    return new MockQuerySnapshot(
      Array.from(m.entries()).map(([id, d]) => new MockDocSnapshot(id, d, new MockDocRef(this, col, id)))
    );
  }

  applyBatch(
    ops: Array<{ kind: 'set' | 'update' | 'delete'; ref: MockDocRef; data?: PlainDoc; merge?: boolean }>
  ): void {
    if (this.faultHook) {
      const err = this.faultHook(ops);
      if (err) throw err;
    }
    for (const op of ops) {
      if (op.kind === 'delete') {
        this.deleteDoc(op.ref.collectionName, op.ref.id);
      } else {
        this.writeDoc(op.ref.collectionName, op.ref.id, op.data ?? {}, { merge: op.merge });
      }
    }
  }

  private txTail: Promise<unknown> = Promise.resolve();

  async runTransaction<T>(
    fn: (tx: {
      get: (ref: MockDocRef) => Promise<MockDocSnapshot>;
      set: (ref: MockDocRef, data: PlainDoc, opts?: { merge?: boolean }) => void;
      update: (ref: MockDocRef, data: PlainDoc) => void;
      delete: (ref: MockDocRef) => void;
    }) => Promise<T>
  ): Promise<T> {
    const run = async () => {
      const staged: Array<{ kind: 'set' | 'delete'; ref: MockDocRef; data?: PlainDoc; merge?: boolean }> = [];
      const tx = {
        get: async (ref: MockDocRef) => this.readDoc(ref.collectionName, ref.id),
        set: (ref: MockDocRef, data: PlainDoc, opts?: { merge?: boolean }) => {
          staged.push({ kind: 'set', ref, data: structuredClone(data), merge: Boolean(opts?.merge) });
        },
        update: (ref: MockDocRef, data: PlainDoc) => {
          staged.push({ kind: 'set', ref, data: structuredClone(data), merge: true });
        },
        delete: (ref: MockDocRef) => {
          staged.push({ kind: 'delete', ref });
        },
      };
      const res = await fn(tx);
      for (const s of staged) {
        if (s.kind === 'delete') {
          this.deleteDoc(s.ref.collectionName, s.ref.id);
        } else {
          this.writeDoc(s.ref.collectionName, s.ref.id, s.data ?? {}, { merge: s.merge });
        }
      }
      return res;
    };
    const next = this.txTail.then(run, run);
    this.txTail = next.catch(() => {});
    return next;
  }
}

function toCookieHeader(jar: Record<string, string>): string {
  return Object.entries(jar)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function buildStores(): {
  securityStore: SecurityStore;
  phase03Store: Phase03Store;
  erpStore: ErpStore;
  financeStore: FinanceStore;
  cscStore: CscStore;
  annapurnaStore: AnnapurnaStore;
  reportStore: ReportStore;
  phase08Store: Phase08Store;
  qaStore: QaStore;
  bundle: StoreBundle;
} {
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
  seedTestFixtures({ phase03Store, erpStore, financeStore });
  const bundle: StoreBundle = {
    securityStore,
    phase03Store,
    erpStore,
    financeStore,
    cscStore,
    annapurnaStore,
    reportStore,
    phase08Store,
    qaStore,
  };
  return {
    securityStore,
    phase03Store,
    erpStore,
    financeStore,
    cscStore,
    annapurnaStore,
    reportStore,
    phase08Store,
    qaStore,
    bundle,
  };
}

function startHttpTestServer(stores: ReturnType<typeof buildStores>): Promise<{
  baseUrl: string;
  app: ReturnType<typeof createApp>;
  close: () => Promise<void>;
}> {
  const app = createApp(stores.securityStore, {
    phase03Store: stores.phase03Store,
    erpStore: stores.erpStore,
    cscStore: stores.cscStore,
    annapurnaStore: stores.annapurnaStore,
    financeStore: stores.financeStore,
    reportStore: stores.reportStore,
    phase08Store: stores.phase08Store,
    qaStore: stores.qaStore,
    enableRateLimit: false,
    enableBackupScheduler: false,
    enableReportScheduler: false,
  });
  return new Promise((resolve) => {
    const srv = http.createServer(app);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        app,
        close: () => new Promise<void>((r) => srv.close(() => r())),
      });
    });
  });
}

describe('SL-05.3: Durable Coordinator & Recovery', () => {
  let mockDb: Sl053MockFirestore;
  const prevEnv = {
    ALLOW_TEST_RUNTIME_FIRESTORE_BYPASS: process.env.ALLOW_TEST_RUNTIME_FIRESTORE_BYPASS,
    FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID,
    ALLOW_DEV_FALLBACK_SECRETS: process.env.ALLOW_DEV_FALLBACK_SECRETS,
    FIREBASE_REQUIRED: process.env.FIREBASE_REQUIRED,
    MUN_DISABLE_DISK_PERSISTENCE: process.env.MUN_DISABLE_DISK_PERSISTENCE,
  };

  beforeEach(() => {
    process.env.ALLOW_TEST_RUNTIME_FIRESTORE_BYPASS = '0';
    process.env.FIREBASE_PROJECT_ID = 'mun-sl053-test';
    process.env.ALLOW_DEV_FALLBACK_SECRETS = '1';
    process.env.FIREBASE_REQUIRED = '1';
    process.env.MUN_DISABLE_DISK_PERSISTENCE = '1';
    mockDb = new Sl053MockFirestore();
    setFirestoreTestAdapter(mockDb as unknown as Firestore);
  });

  afterEach(() => {
    setFirestoreTestAdapter(null);
    process.env.ALLOW_TEST_RUNTIME_FIRESTORE_BYPASS = prevEnv.ALLOW_TEST_RUNTIME_FIRESTORE_BYPASS;
    process.env.FIREBASE_PROJECT_ID = prevEnv.FIREBASE_PROJECT_ID;
    process.env.ALLOW_DEV_FALLBACK_SECRETS = prevEnv.ALLOW_DEV_FALLBACK_SECRETS;
    process.env.FIREBASE_REQUIRED = prevEnv.FIREBASE_REQUIRED;
    process.env.MUN_DISABLE_DISK_PERSISTENCE = prevEnv.MUN_DISABLE_DISK_PERSISTENCE;
  });

  test('Scenario 1: Crash after Domain 1 commit, before Domain 2 -> marks NEEDS_RECONCILIATION and preserves financial doc', async () => {
    const stores = buildStores();
    const ctx = createOperationExecutionContext({
      operationId: 'OP-SL053-PARTIAL-01',
      actorUserId: 'ADMIN-01',
      method: 'POST',
      path: '/api/erp/payments',
      plannedDomains: ['finance', 'erp', 'phase08'],
      leaseOwner: 'worker-dead-1',
    });
    mockDb.seedDoc('financeVouchers', 'VCH-SL053-1', { voucherNo: 'VCH-SL053-1', amount: 1500 });
    await persistOperationCoordinatorStart(mockDb as unknown as Firestore, ctx, { amount: 1500 });
    await finalizeCoordinatorWithFenceCheck(
      mockDb as unknown as Firestore,
      ctx.operationId,
      'worker-dead-1',
      1,
      {
        state: 'PARTIAL_COMMIT',
        committedDomains: ['finance'],
        durablyWrittenDomains: ['finance'],
        failedDomain: 'erp',
        durableCommit: true,
        rolledBack: false,
        rollbackComplete: false,
        requiresReconciliation: true,
        dirtyDomains: ['finance', 'erp', 'phase08'],
        directWrites: [{ collection: 'financeVouchers', docId: 'VCH-SL053-1', revision: 1 }],
      }
    );

    const report = await recoverCrossDomainOperations(mockDb as unknown as Firestore, {
      stores: stores.bundle,
      workerId: 'worker-recovery-1',
      nowMs: Date.now() + 120_000,
    });

    assert.equal(report.inspectedCount, 1);
    assert.equal(report.needsReconciliationCount, 1);
    assert.equal(report.outcomes[0].newState, 'NEEDS_RECONCILIATION');

    const coord = mockDb.getDocData('crossDomainOperations', 'OP-SL053-PARTIAL-01');
    assert.equal(coord?.state, 'NEEDS_RECONCILIATION');
    assert.equal(coord?.requiresReconciliation, true);
    // Critical safety: financial voucher MUST NOT be blindly deleted!
    assert.equal(mockDb.getDocData('financeVouchers', 'VCH-SL053-1')?.amount, 1500);
    assert.ok(getCacheConsistencyState(stores.bundle).dirtyDomains.includes('erp'));
  });

  test('Scenario 2: Crash after DOMAIN_COMMITTED before idempotency finalization -> promotes to RECOVERED without double-wrapping replay', async () => {
    const stores = buildStores();
    await commitDomainsSequentially(['all'], stores.bundle, { forceFull: true });
    const srv = await startHttpTestServer(stores);
    try {
      const admin = await performFourLayerLogin(srv.baseUrl, stores.securityStore, 'MC2627110001', '8101352105');
      const targetApp = stores.erpStore.applications.find(
        (a) => !stores.erpStore.payments.some((p) => p.applicationNo === a.applicationNo) && a.status !== 'Completed'
      );
      assert.ok(targetApp);

      // Fault Stage 4 idempotency finalization on the first request ONLY
      let failIdempOnce = true;
      mockDb.docWriteHook = (col, _id, data) => {
        if (failIdempOnce && col === 'idempotencyKeys' && data?.status === 'COMMITTED') {
          failIdempOnce = false;
          return new Error('Simulated crash after DOMAIN_COMMITTED before Stage 4 idempotency finalization');
        }
        return null;
      };

      const idemKey = 'sl053-domain-committed-crash-01';
      const payload = {
        applicationNo: targetApp.applicationNo,
        amount: targetApp.serviceSnapshot.customerChargeSnapshot,
        paymentMethod: 'Cash',
        notes: 'SL-05.3 Scenario 2 crash test',
      };

      const r1 = await fetch(`${srv.baseUrl}/api/erp/payments`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: toCookieHeader(admin.cookies),
          'X-CSRF-Token': admin.cookies.mun_csrf || '',
          'Idempotency-Key': idemKey,
        },
        body: JSON.stringify(payload),
      });
      assert.equal(r1.status, 503);
      const b1 = (await r1.json()) as { data?: { code?: string; state?: string; durableCommit?: boolean } };
      assert.equal(b1.data?.code, 'IDEMPOTENCY_FINALIZATION_FAILED');
      assert.equal(b1.data?.state, 'NEEDS_RECONCILIATION');
      assert.equal(b1.data?.durableCommit, true);
      mockDb.docWriteHook = null;

      // Simulate coordinator captured in DOMAIN_COMMITTED before crash
      const coordEntries = mockDb.getColDocs('crossDomainOperations');
      const paymentCoord = coordEntries.find((c) => String(c.data?.normalizedPath || '').includes('/erp/payments'));
      assert.ok(paymentCoord);
      const opId = paymentCoord.id;
      const coordRef = paymentCoord.data as unknown as CrossDomainOperationRecord;
      assert.ok(coordRef.resultSnapshot, 'Coordinator must persist unwrapped resultSnapshot');
      assert.equal((coordRef.resultSnapshot as { success?: boolean }).success, undefined);

      // Simulate recovery seeing DOMAIN_COMMITTED (with expired lease)
      mockDb.seedDoc('crossDomainOperations', opId, {
        ...coordRef,
        state: 'DOMAIN_COMMITTED',
        requiresReconciliation: false,
        leaseOwner: 'crashed-worker',
        leaseExpiresAt: new Date(Date.now() - 60_000).toISOString(),
      });

      const coldStores = buildStores();
      await hydrateAllStoresFromFirestore(coldStores.bundle);

      const coordAfter = mockDb.getDocData('crossDomainOperations', opId);
      assert.equal(coordAfter?.state, 'RECOVERED');
      assert.equal(coordAfter?.requiresReconciliation, false);

      const idempDoc = mockDb.getColDocs('idempotencyKeys').find((d) => d.id.includes(idemKey))?.data;
      assert.equal(idempDoc?.status, 'RECOVERED');
      assert.ok(idempDoc?.resultSnapshot);

      // Replay with the same idempotency key after recovery -> returns exact single snapshot cleanly!
      const vouchersBeforeReplay = mockDb.getColDocs('financeVouchers').length;
      const r2 = await fetch(`${srv.baseUrl}/api/erp/payments`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: toCookieHeader(admin.cookies),
          'X-CSRF-Token': admin.cookies.mun_csrf || '',
          'Idempotency-Key': idemKey,
        },
        body: JSON.stringify(payload),
      });
      assert.equal(r2.status, 200);
      assert.equal(r2.headers.get('x-idempotent-replay'), '1');
      const b2 = (await r2.json()) as { data?: { amount?: number; receiptNo?: string; success?: boolean } };
      assert.equal(b2.data?.success, undefined, 'Replay snapshot must NOT double-wrap { success, data }');
      assert.equal(b2.data?.amount, targetApp.serviceSnapshot.customerChargeSnapshot);
      assert.equal(mockDb.getColDocs('financeVouchers').length, vouchersBeforeReplay);
    } finally {
      await srv.close();
    }
  });

  test('Scenario 3 & 4: Multi-batch journal linkage + COMMIT_STATUS_UNCERTAIN never auto-replays or deletes', async () => {
    const stores = buildStores();
    const ctx = createOperationExecutionContext({
      operationId: 'OP-SL053-UNCERTAIN-01',
      actorUserId: 'ADMIN-01',
      method: 'POST',
      path: '/api/erp/customers/bulk-import',
      plannedDomains: ['erp'],
      leaseOwner: 'dead-worker-uncertain',
    });
    await persistOperationCoordinatorStart(mockDb as unknown as Firestore, ctx, { count: 450 });
    mockDb.seedDoc('erp_customers', 'CUST-KEEP-1', { customerId: 'CUST-KEEP-1', fullName: 'Keep Safe' });
    mockDb.seedDoc('multiBatchJournals', 'MBJ-SL053-01', {
      journalId: 'MBJ-SL053-01',
      operationId: ctx.operationId,
      fenceToken: 1,
      status: 'FAILED_PARTIAL',
      uncertainCommit: true,
    });
    await finalizeCoordinatorWithFenceCheck(
      mockDb as unknown as Firestore,
      ctx.operationId,
      'dead-worker-uncertain',
      1,
      {
        state: 'COMMIT_STATUS_UNCERTAIN',
        uncertainDomain: 'erp',
        uncertainDirectWrite: true,
        durableCommit: true,
        rolledBack: false,
        rollbackComplete: false,
        requiresReconciliation: true,
        journalIds: ['MBJ-SL053-01'],
      }
    );

    const report = await recoverCrossDomainOperations(mockDb as unknown as Firestore, {
      stores: stores.bundle,
      workerId: 'recovery-worker-u',
      nowMs: Date.now() + 120_000,
    });

    assert.equal(report.needsReconciliationCount, 1);
    assert.equal(report.outcomes[0].newState, 'NEEDS_RECONCILIATION');
    assert.equal(mockDb.getDocData('erp_customers', 'CUST-KEEP-1')?.fullName, 'Keep Safe');
  });

  test('Scenario 5: Stale worker fence rejection across upsertEntityWithRevision, commitRecordRevisionsAtomic, and finalizeCoordinatorWithFenceCheck', async () => {
    const ctx = createOperationExecutionContext({
      operationId: 'OP-SL053-FENCE-01',
      actorUserId: 'ADMIN-01',
      method: 'POST',
      path: '/api/erp/payments',
      plannedDomains: ['finance', 'erp'],
      leaseOwner: 'worker-A',
    });
    await persistOperationCoordinatorStart(mockDb as unknown as Firestore, ctx, { amount: 100 });

    // Force lease expiry & let worker-B acquire lease (bumping fenceToken 1 -> 2)
    mockDb.seedDoc('crossDomainOperations', ctx.operationId, {
      ...mockDb.getDocData('crossDomainOperations', ctx.operationId),
      leaseExpiresAt: new Date(Date.now() - 10_000).toISOString(),
    });
    const leaseB = await acquireOperationLease(mockDb as unknown as Firestore, ctx.operationId, 'worker-B', {
      expectRecovery: true,
    });
    assert.equal(leaseB.acquired, true);
    assert.equal(leaseB.fenceToken, 2);

    // Stale worker-A (still holding fenceGuard token 1) attempts fenced operations -> ALL must fail closed!
    await assert.rejects(
      () =>
        finalizeCoordinatorWithFenceCheck(
          mockDb as unknown as Firestore,
          ctx.operationId,
          'worker-A',
          1,
          { state: 'FULL_SUCCESS' }
        ),
      (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'STALE_LEASE_FENCE'
    );

    await assert.rejects(
      () =>
        operationContextStorage.run(ctx, () =>
          upsertEntityWithRevision('payments', 'PAY-STALE-1', { paymentId: 'PAY-STALE-1', amount: 100 })
        ),
      (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'STALE_LEASE_FENCE'
    );

    await assert.rejects(
      () =>
        operationContextStorage.run(ctx, () =>
          commitRecordRevisionsAtomic({
            req: { app: {}, header: () => undefined, headers: {} } as never,
            entries: [{ collection: 'payments', docId: 'PAY-STALE-2', record: { paymentId: 'PAY-STALE-2' } }],
          })
        ),
      (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'STALE_LEASE_FENCE'
    );

    assert.equal(mockDb.getDocData('payments', 'PAY-STALE-1'), undefined);
    assert.equal(mockDb.getDocData('payments', 'PAY-STALE-2'), undefined);
  });

  test('Scenario 6 & 7: Tampered intentHash fails recovery; active lease on another worker is skipped', async () => {
    const stores = buildStores();

    // Active lease op
    const activeCtx = createOperationExecutionContext({
      operationId: 'OP-SL053-ACTIVE-01',
      actorUserId: 'ADMIN-01',
      method: 'POST',
      path: '/api/erp/payments',
      plannedDomains: ['finance', 'erp'],
      leaseOwner: 'live-worker-1',
    });
    await persistOperationCoordinatorStart(mockDb as unknown as Firestore, activeCtx, { amount: 200 });

    // Tampered intent op (expired lease)
    const tamperedCtx = createOperationExecutionContext({
      operationId: 'OP-SL053-TAMPER-01',
      actorUserId: 'ADMIN-01',
      method: 'POST',
      path: '/api/erp/payments',
      plannedDomains: ['finance', 'erp'],
      leaseOwner: 'dead-worker-2',
    });
    await persistOperationCoordinatorStart(mockDb as unknown as Firestore, tamperedCtx, { amount: 300 });
    const coordTampered = mockDb.getDocData('crossDomainOperations', tamperedCtx.operationId)!;
    mockDb.seedDoc('crossDomainOperations', tamperedCtx.operationId, {
      ...coordTampered,
      intentHash: 'deadbeef'.repeat(8),
      leaseExpiresAt: new Date(Date.now() - 30_000).toISOString(),
    });

    const report = await recoverCrossDomainOperations(mockDb as unknown as Firestore, {
      stores: stores.bundle,
      workerId: 'recovery-worker-check',
    });

    assert.equal(report.skippedActiveLeaseCount, 1);
    assert.equal(report.needsReconciliationCount, 1);
    assert.equal(mockDb.getDocData('crossDomainOperations', tamperedCtx.operationId)?.errorCode, 'INTENT_VERIFICATION_FAILED');
    assert.equal(mockDb.getDocData('crossDomainOperations', activeCtx.operationId)?.state, 'IN_PROGRESS');
  });

  test('Scenario 8: Intent payload & summary redact Aadhaar, PAN, mobile, password, OTP, TOTP secret, and API tokens', async () => {
    const ctx = createOperationExecutionContext({
      operationId: 'OP-SL053-REDACT-01',
      actorUserId: 'ADMIN-01',
      method: 'POST',
      path: '/api/erp/customers',
      plannedDomains: ['erp'],
      leaseOwner: 'worker-redact',
    });
    const sensitiveBody = {
      fullName: 'Test Citizen',
      aadhaar: '123456789012',
      pan: 'ABCDE1234F',
      mobile: '9876543210',
      password: 'SuperSecretPassword!9',
      otp: '654321',
      totpSecret: 'JBSWY3DPEHPK3PXP',
      apiKey: 'AIzaSyFakeSecretKey12345',
      amount: 500,
    };

    await persistOperationCoordinatorStart(mockDb as unknown as Firestore, ctx, sensitiveBody);
    const intentDoc = mockDb.getDocData('crossDomainOperationIntents', ctx.operationId) as unknown as CrossDomainOperationIntentRecord;
    const rawIntentJson = JSON.stringify(intentDoc);
    const decryptedSealed = decryptSensitiveField(intentDoc.sealedPayload);

    for (const secret of [
      '123456789012',
      'ABCDE1234F',
      '9876543210',
      'SuperSecretPassword!9',
      '654321',
      'JBSWY3DPEHPK3PXP',
      'AIzaSyFakeSecretKey12345',
    ]) {
      assert.equal(rawIntentJson.includes(secret), false, `Unredacted secret ${secret} leaked into intent doc`);
      assert.equal(decryptedSealed.includes(secret), false, `Unredacted secret ${secret} leaked into sealedPayload`);
    }
    assert.equal((intentDoc.redactedSummary as { amount?: number }).amount, 500);
  });

  test('Scenario 9: Atomic initial claim writes all 3 docs and recovery detects & flags orphan idempotency records', async () => {
    const stores = buildStores();
    const ctx = createOperationExecutionContext({
      operationId: 'OP-SL053-ATOMIC-01',
      actorUserId: 'STAFF-01',
      method: 'POST',
      path: '/api/erp/payments',
      plannedDomains: ['finance', 'erp'],
      leaseOwner: 'worker-atomic',
    });
    const claim = await claimCoordinatorAndIdempotency({
      firestore: mockDb as unknown as Firestore,
      ctx,
      cleanKey: 'erp:payments__atomic-key-1',
      rawKey: 'atomic-key-1',
      scope: 'erp:payments',
      actorUserId: 'STAFF-01',
      requestHash: ctx.requestHash,
      rawBody: { amount: 900 },
    });
    assert.equal(claim.duplicate, false);
    assert.ok(mockDb.getDocData('idempotencyKeys', 'erp:payments__atomic-key-1'));
    assert.ok(mockDb.getDocData('crossDomainOperations', ctx.operationId));
    assert.ok(mockDb.getDocData('crossDomainOperationIntents', ctx.operationId));

    // Seed an orphan expired IN_PROGRESS idempotencyKey whose coordinator doc does not exist
    mockDb.seedDoc('idempotencyKeys', 'orphan_scope__orphan-key', {
      status: 'IN_PROGRESS',
      operationId: 'OP-NONEXISTENT-999',
      leaseExpiresAt: new Date(Date.now() - 60_000).toISOString(),
      updatedAt: new Date(Date.now() - 120_000).toISOString(),
    });

    const report = await recoverCrossDomainOperations(mockDb as unknown as Firestore, {
      stores: stores.bundle,
      workerId: 'worker-orphan-scan',
    });
    assert.equal(report.orphanIdempotencyResolvedCount, 1);
    const fixedOrphan = mockDb.getDocData('idempotencyKeys', 'orphan_scope__orphan-key');
    assert.equal(fixedOrphan?.status, 'NEEDS_RECONCILIATION');
    assert.equal(fixedOrphan?.errorCode, 'ORPHAN_IDEMPOTENCY_RECORD');
  });

  test('Scenario 10 & 11: Cache dirty mark on Stage 5, next-request auto-rehydration & remote stale-instance epoch detection', async () => {
    const stores = buildStores();
    await commitDomainsSequentially(['all'], stores.bundle, { forceFull: true });
    const srv = await startHttpTestServer(stores);
    try {
      const admin = await performFourLayerLogin(srv.baseUrl, stores.securityStore, 'MC2627110001', '8101352105');
      const genBefore = getCacheConsistencyState(stores.bundle).cacheGeneration;

      // Mount a test route that throws in Stage 5 onCacheSync AFTER committing erp customer change
      const targetCust = stores.erpStore.customers[0];
      const targetCustId = targetCust.customerId;

      const appAny = srv.app as unknown as {
        post: (p: string, h: (req: http.IncomingMessage, res: { locals: Record<string, unknown>; status: (s: number) => { json: (b: unknown) => void } }) => void) => void;
        _router?: { stack: unknown[] };
      };
      appAny.post('/api/erp/_test_stage5_dirty_cache', (_req, res) => {
        targetCust.fullName = 'Updated Name Persisted In Firestore';
        targetCust.updatedAt = new Date(Date.now() + 1000).toISOString();
        res.locals.onCacheSync = [
          async () => {
            throw new Error('Simulated Stage 5 cache hook failure');
          },
        ];
        res.status(200).json({ success: true, data: { updated: true } });
      });
      // Move newly appended test route before Express catch-all /api/* 404/error layers
      if (appAny._router?.stack && appAny._router.stack.length >= 3) {
        const layer = appAny._router.stack.pop();
        appAny._router.stack.splice(appAny._router.stack.length - 2, 0, layer);
      }

      const stage5Res = await fetch(`${srv.baseUrl}/api/erp/_test_stage5_dirty_cache`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: toCookieHeader(admin.cookies),
          'X-CSRF-Token': admin.cookies.mun_csrf || '',
        },
        body: JSON.stringify({}),
      });
      assert.equal(stage5Res.status, 200);
      assert.ok(stage5Res.headers.get('x-cache-dirty-domains')?.includes('erp'));
      assert.ok(getCacheConsistencyState(stores.bundle).dirtyDomains.includes('erp'));
      assert.equal(mockDb.getDocData('erp_customers', targetCustId)?.fullName, 'Updated Name Persisted In Firestore');

      // Corrupt RAM locally vs Firestore truth, then trigger next API request -> auto rehydrates dirty domain!
      targetCust.fullName = 'STALE CORRUPTED RAM VALUE';
      const healthFollowUp = await fetch(`${srv.baseUrl}/api/erp/customers`, {
        headers: { Cookie: toCookieHeader(admin.cookies) },
      });
      assert.equal(healthFollowUp.status, 200);
      assert.equal(
        stores.erpStore.customers.find((c) => c.customerId === targetCustId)?.fullName,
        'Updated Name Persisted In Firestore'
      );
      assert.equal(getCacheConsistencyState(stores.bundle).dirtyDomains.length, 0);
      assert.ok(getCacheConsistencyState(stores.bundle).cacheGeneration > genBefore);

      // Scenario 11: Simulate another instance bumping remote cacheConsistencyEpoch
      const epoch = await bumpRemoteCacheEpoch(mockDb as unknown as Firestore, ['finance', 'erp']);
      assert.ok(epoch >= 1);

      const staleCheck = await checkStaleCacheInstance(mockDb as unknown as Firestore, stores.bundle);
      assert.equal(staleCheck.stale, true);
      assert.equal(staleCheck.remoteEpoch, epoch);

      await rehydrateDirtyDomainsFromFirestore(stores.bundle);
      const cleanCheck = await checkStaleCacheInstance(mockDb as unknown as Firestore, stores.bundle);
      assert.equal(cleanCheck.stale, false);
      assert.equal(cleanCheck.localEpoch, epoch);
    } finally {
      await srv.close();
    }
  });
});
