import test, { describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import type { Request } from 'express';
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
  commitDirectOpsAtomic,
  commitDomainsSequentially,
  commitRecordRevisionsAtomic,
  createOperationExecutionContext,
  finalizeCoordinatorWithFenceCheck,
  operationContextStorage,
  persistOperationCoordinatorStart,
  recoverCrossDomainOperations,
  runCoordinatorProtectedDirectWrite,
  type CrossDomainOperationRecord,
  type StoreBundle,
} from '../server/firestoreRepo';
import {
  issueScratchCardForInvoice,
  redeemRewardsForInvoice,
} from '../server/rewardsService';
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
    private readonly db: Sl056MockFirestore,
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
    private readonly db: Sl056MockFirestore,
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
  constructor(private readonly db: Sl056MockFirestore) {}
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

class Sl056MockFirestore {
  readonly cols = new Map<string, Map<string, PlainDoc>>();
  public docWriteHook:
    | ((col: string, id: string, data: PlainDoc, opts?: { merge?: boolean }) => Error | null)
    | null = null;
  public batchHook:
    | ((ops: Array<{ kind: string; ref: MockDocRef; data?: PlainDoc }>) => Error | null)
    | null = null;
  public txCommitHook:
    | ((staged: Array<{ kind: string; ref: MockDocRef; data?: PlainDoc }>) => Error | null)
    | null = null;
  public txTail: Promise<unknown> = Promise.resolve();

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
      const err = this.docWriteHook(col, id, data, opts);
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
    if (this.batchHook) {
      const err = this.batchHook(ops);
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
      if (this.txCommitHook) {
        const err = this.txCommitHook(staged);
        if (err) throw err;
      }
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

function buildStores() {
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

describe('SL-05.6: Isolated Cross-Domain & Direct-Write Regression Suite', () => {
  let db: Sl056MockFirestore;
  const origEnv = { ...process.env };

  beforeEach(() => {
    db = new Sl056MockFirestore();
    setFirestoreTestAdapter(db as unknown as Firestore);
    process.env.ALLOW_TEST_RUNTIME_FIRESTORE_BYPASS = '0';
    process.env.FIREBASE_PROJECT_ID = 'mun-sl056-test';
    process.env.ALLOW_DEV_SECRET_FALLBACK = 'true';
    process.env.FIREBASE_REQUIRED = '1';
    process.env.MUN_DISABLE_DISK_PERSISTENCE = '1';
  });

  afterEach(() => {
    setFirestoreTestAdapter(null);
    process.env = { ...origEnv };
  });

  test('Scenario 1: Finance commit followed by ERP failure -> PARTIAL_COMMIT, durable docs preserved, RAM not wiped', async () => {
    const stores = buildStores();
    await commitDomainsSequentially(['all'], stores.bundle, { forceFull: true });
    const srv = await startHttpTestServer(stores);
    try {
      const admin = await performFourLayerLogin(srv.baseUrl, stores.securityStore, 'MC2627110001', '8101352105');
      const targetApp = stores.erpStore.applications.find(
        (a) => !stores.erpStore.payments.some((p) => p.applicationNo === a.applicationNo) && a.status !== 'Completed'
      );
      assert.ok(targetApp);
      const amt = targetApp.serviceSnapshot.customerChargeSnapshot;
      const beforePayments = stores.erpStore.payments.length;
      const beforeVouchers = stores.financeStore.vouchers.length;

      // Fail strictly when writing the `erp` domain (`receipts`), AFTER `finance` commits!
      db.batchHook = (ops) => {
        if (ops.some((op) => op.ref.collectionName === 'receipts')) {
          return new FirestorePersistenceError('Injected ERP domain failure after finance commit', 503, 'ERP_WRITE_FAILED');
        }
        return null;
      };

      const res = await fetch(`${srv.baseUrl}/api/erp/payments`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: toCookieHeader(admin.cookies),
          'X-CSRF-Token': admin.cookies.mun_csrf,
          'Idempotency-Key': 'sl056-scen1-fin-then-erp-fail',
        },
        body: JSON.stringify({
          applicationNo: targetApp.applicationNo,
          paymentMethod: 'Cash',
          amount: amt,
          notes: 'SL-05.6 Scenario 1',
        }),
      });
      const body = (await res.json()) as {
        success: boolean;
        data: { rolledBack?: boolean };
        meta?: {
          operation?: {
            operationId: string;
            state: string;
            requiresReconciliation: boolean;
            durableCommit: boolean;
            durablyWrittenDomains: string[];
            dirtyDomains: string[];
          };
        };
      };
      assert.equal(res.status, 503);
      assert.equal(body.success, false);
      assert.equal(body.meta?.operation?.state, 'PARTIAL_COMMIT');
      assert.equal(body.meta?.operation?.requiresReconciliation, true);
      assert.equal(body.meta?.operation?.durableCommit, true);
      assert.ok(body.meta?.operation?.durablyWrittenDomains.includes('finance'));
      assert.ok(body.meta?.operation?.dirtyDomains.includes('erp'));

      // Durable financial vouchers committed in Firestore must NOT be deleted
      assert.ok(db.getColDocs('financeVouchers').length > beforeVouchers);
      // RAM must NOT be wiped to preSnap when finance durably committed
      assert.equal(stores.erpStore.payments.length, beforePayments + 1);
      assert.equal(stores.financeStore.vouchers.length, beforeVouchers + 1);
      // Coordinator finalized cleanly as PARTIAL_COMMIT
      const coord = db.getDocData('crossDomainOperations', body.meta!.operation!.operationId);
      assert.equal(coord?.state, 'PARTIAL_COMMIT');
      assert.deepEqual(coord?.committedDomains, ['finance']);
      assert.equal(coord?.failedDomain, 'erp');
    } finally {
      await srv.close();
    }
  });

  test('Scenario 2: Finance + ERP commits followed by CSC failure -> PARTIAL_COMMIT, committed domains kept intact', async () => {
    const stores = buildStores();
    await commitDomainsSequentially(['all'], stores.bundle, { forceFull: true });
    stores.cscStore.orders.push({
      id: 901,
      orderId: 'CSC-ORD-SL056-1',
      customerId: stores.erpStore.customers[0].customerId,
      customerName: stores.erpStore.customers[0].fullName,
      mobile: stores.erpStore.customers[0].mobile,
      serviceId: 'CSC-SVC-1',
      serviceCode: 'CSC-01',
      serviceName: 'Test CSC Service',
      quantity: 1,
      customerRate: 100,
      governmentFee: 0,
      discountAmount: 0,
      totalAmount: 100,
      paidAmount: 0,
      dueAmount: 100,
      paymentStatus: 'Unpaid',
      status: 'Received',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      createdBy: 'MC2627110001',
    } as never);

    stores.financeStore.vouchers[0].updatedAt = new Date().toISOString();
    stores.erpStore.applications[0].updatedAt = new Date().toISOString();
    stores.phase08Store.raiseSecurityAlert({
      category: 'BACKUP_FAILURE',
      severity: 'LOW',
      title: 'SL056 Phase08 Dirty Seed',
      description: 'Seed phase08 dirty op',
    });
    const ctx = createOperationExecutionContext({
      operationId: 'OP-SL056-FIN-CSC-ERP',
      actorUserId: 'MC2627110001',
      method: 'POST',
      path: '/api/csc/orders',
      plannedDomains: ['finance', 'csc', 'erp'],
      leaseOwner: 'worker-sl056-scen2',
    });
    await persistOperationCoordinatorStart(db as unknown as Firestore, ctx, { test: 'scen2' });

    // Real multi-domain commit (`finance` -> `csc` -> `erp`) fails on 3rd domain (`erp`) AFTER 1st & 2nd commit
    db.batchHook = (ops) => {
      if (ops.some((op) => op.ref.collectionName === 'applications' || op.ref.collectionName === 'erp_customers')) {
        return new FirestorePersistenceError('Injected ERP failure after finance+csc', 503, 'ERP_COMMIT_FAILED');
      }
      return null;
    };

    await assert.rejects(
      () => operationContextStorage.run(ctx, () => commitDomainsSequentially(['finance', 'csc', 'erp'], stores.bundle)),
      (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'ERP_COMMIT_FAILED'
    );

    assert.deepEqual(ctx.committedDomains, ['finance', 'csc']);
    assert.deepEqual(ctx.durablyWrittenDomains, ['finance', 'csc']);
    assert.equal(ctx.failedDomain, 'erp');
    assert.equal(ctx.durableCommit, true);
    assert.ok(db.getColDocs('financeVouchers').length > 0);
    assert.ok(db.getColDocs('cscOrders').length > 0);

    // Also verify Finance + ERP commit followed by 3rd-stage domain failure marks PARTIAL_COMMIT cleanly
    const ctx2 = createOperationExecutionContext({
      operationId: 'OP-SL056-FIN-ERP-REW',
      actorUserId: 'MC2627110001',
      method: 'POST',
      path: '/api/erp/payments',
      plannedDomains: ['finance', 'erp', 'rewards'],
      leaseOwner: 'worker-sl056-scen2b',
    });
    db.batchHook = null;
    await persistOperationCoordinatorStart(db as unknown as Firestore, ctx2, { test: 'scen2b' });
    await assert.rejects(
      () =>
        operationContextStorage.run(ctx2, () =>
          commitDomainsSequentially(['finance', 'erp', 'rewards'], stores.bundle, {
            committer: async (dom) => {
              if (dom === 'finance' || dom === 'erp') return 1;
              if (dom === 'rewards') {
                throw new FirestorePersistenceError('Injected rewards failure after finance+erp', 503, 'REWARDS_COMMIT_FAILED');
              }
              return 0;
            },
          })
        ),
      (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'REWARDS_COMMIT_FAILED'
    );
    assert.deepEqual(ctx2.committedDomains, ['finance', 'erp']);
    assert.equal(ctx2.failedDomain, 'rewards');

    await finalizeCoordinatorWithFenceCheck(
      db as unknown as Firestore,
      ctx.operationId,
      ctx.leaseOwner,
      ctx.fenceGuard!.fenceToken,
      {
        state: 'PARTIAL_COMMIT',
        committedDomains: [...ctx.committedDomains],
        durablyWrittenDomains: [...ctx.durablyWrittenDomains],
        failedDomain: ctx.failedDomain,
        durableCommit: true,
        rolledBack: false,
        rollbackComplete: false,
        requiresReconciliation: true,
        dirtyDomains: ['finance', 'csc', 'erp'],
      }
    );
    const coord = db.getDocData('crossDomainOperations', ctx.operationId);
    assert.equal(coord?.state, 'PARTIAL_COMMIT');
    assert.deepEqual(coord?.committedDomains, ['finance', 'csc']);
    assert.equal(coord?.failedDomain, 'erp');
  });

  test('Scenario 3: Post-commit coordinator hook failure preserves durable financial & ERP docs and marks NEEDS_RECONCILIATION (rolledBack: false)', async () => {
    const stores = buildStores();
    await commitDomainsSequentially(['all'], stores.bundle, { forceFull: true });
    const srv = await startHttpTestServer(stores);
    try {
      const admin = await performFourLayerLogin(srv.baseUrl, stores.securityStore, 'MC2627110001', '8101352105');
      const targetApp = stores.erpStore.applications.find(
        (a) => !stores.erpStore.payments.some((p) => p.applicationNo === a.applicationNo) && a.status !== 'Completed'
      );
      assert.ok(targetApp);
      const amt = targetApp.serviceSnapshot.customerChargeSnapshot;
      const beforePayDocs = db.getColDocs('payments').length;
      const beforeVchDocs = db.getColDocs('financeVouchers').length;

      // Fail ONLY Stage 3 coordinator finalization (DOMAIN_COMMITTED update) AFTER domains commit
      let failStage3Once = true;
      db.txCommitHook = (staged) => {
        const isStage3 = staged.some(
          (s) =>
            s.ref.collectionName === 'crossDomainOperations' &&
            s.data?.state === 'DOMAIN_COMMITTED'
        );
        if (failStage3Once && isStage3) {
          failStage3Once = false;
          return new FirestorePersistenceError('Injected Stage 3 coordinator finalize fault', 503, 'COORD_FINALIZE_FAULT');
        }
        return null;
      };

      const res = await fetch(`${srv.baseUrl}/api/erp/payments`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: toCookieHeader(admin.cookies),
          'X-CSRF-Token': admin.cookies.mun_csrf,
          'Idempotency-Key': 'sl056-scen3-post-commit-hook',
        },
        body: JSON.stringify({
          applicationNo: targetApp.applicationNo,
          paymentMethod: 'Cash',
          amount: amt,
        }),
      });
      const body = (await res.json()) as {
        success: boolean;
        data: { code?: string; rolledBack?: boolean; durableCommit?: boolean };
        meta?: {
          operation?: {
            state: string;
            durableCommit: boolean;
            postCommitFinalizationFailed?: boolean;
            requiresReconciliation: boolean;
          };
        };
      };
      assert.equal(res.status, 503);
      assert.equal(body.data.code, 'COORD_FINALIZE_FAULT');
      assert.equal(body.data.rolledBack, false);
      assert.equal(body.meta?.operation?.state, 'NEEDS_RECONCILIATION');
      assert.equal(body.meta?.operation?.durableCommit, true);
      assert.equal(body.meta?.operation?.postCommitFinalizationFailed, true);
      assert.equal(body.meta?.operation?.requiresReconciliation, true);
      assert.ok(db.getColDocs('payments').length > beforePayDocs);
      assert.ok(db.getColDocs('financeVouchers').length > beforeVchDocs);
    } finally {
      await srv.close();
    }
  });

  test('Scenario 4: Stage 4 idempotency finalization failure -> cold-boot recovery -> safe replay without duplicate writes', async () => {
    const stores = buildStores();
    await commitDomainsSequentially(['all'], stores.bundle, { forceFull: true });
    const srv = await startHttpTestServer(stores);
    try {
      const admin = await performFourLayerLogin(srv.baseUrl, stores.securityStore, 'MC2627110001', '8101352105');
      const targetApp = stores.erpStore.applications.find(
        (a) => !stores.erpStore.payments.some((p) => p.applicationNo === a.applicationNo) && a.status !== 'Completed'
      );
      assert.ok(targetApp);
      const amt = targetApp.serviceSnapshot.customerChargeSnapshot;
      const beforePayments = stores.erpStore.payments.length;
      const beforeVouchers = stores.financeStore.vouchers.length;
      const key = 'sl056-scen4-idem-stage4-fail';

      // Fault ONLY the first Stage 4 idempotency finalization write (`status: 'COMMITTED'`)
      let failIdemOnce = true;
      db.docWriteHook = (col, _id, data) => {
        if (failIdemOnce && col === 'idempotencyKeys' && data.status === 'COMMITTED') {
          failIdemOnce = false;
          return new FirestorePersistenceError('Injected Stage 4 idempotency commit fault', 503, 'IDEM_STAGE4_FAULT');
        }
        return null;
      };

      const r1 = await fetch(`${srv.baseUrl}/api/erp/payments`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: toCookieHeader(admin.cookies),
          'X-CSRF-Token': admin.cookies.mun_csrf,
          'Idempotency-Key': key,
        },
        body: JSON.stringify({
          applicationNo: targetApp.applicationNo,
          paymentMethod: 'Cash',
          amount: amt,
        }),
      });
      assert.equal(r1.status, 503);
      const b1 = (await r1.json()) as {
        data: { code?: string; state?: string; durableCommit?: boolean };
        meta?: { operation?: { operationId: string; state: string; durableCommit: boolean } };
      };
      assert.equal(b1.data.code, 'IDEMPOTENCY_FINALIZATION_FAILED');
      assert.equal(b1.meta?.operation?.state, 'NEEDS_RECONCILIATION');
      assert.equal(b1.meta?.operation?.durableCommit, true);
      assert.equal(stores.erpStore.payments.length, beforePayments + 1);
      assert.equal(stores.financeStore.vouchers.length, beforeVouchers + 1);

      db.docWriteHook = null;
      // Simulate process interrupted with coordinator left in DOMAIN_COMMITTED (with Stage 3 resultSnapshot saved) & expired lease
      const opId = b1.meta!.operation!.operationId;
      const coord = db.getDocData('crossDomainOperations', opId) as unknown as CrossDomainOperationRecord;
      assert.ok(coord?.resultSnapshot);
      const expectedReceipt = (coord.resultSnapshot as { receiptNo?: string }).receiptNo;
      assert.ok(expectedReceipt);

      db.seedDoc('crossDomainOperations', opId, {
        ...coord,
        state: 'DOMAIN_COMMITTED',
        requiresReconciliation: false,
        leaseOwner: 'crashed-worker-04',
        leaseExpiresAt: new Date(Date.now() - 60_000).toISOString(),
      });

      const rec = await recoverCrossDomainOperations(db as unknown as Firestore, {
        stores: stores.bundle,
        workerId: 'recovery-boot-04',
        nowMs: Date.now(),
      });
      assert.equal(rec.recoveredCount, 1);
      assert.equal(db.getDocData('crossDomainOperations', opId)?.state, 'RECOVERED');

      // Replay with same Idempotency-Key -> HTTP 200 X-Idempotent-Replay without duplicate voucher/payment
      const r2 = await fetch(`${srv.baseUrl}/api/erp/payments`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: toCookieHeader(admin.cookies),
          'X-CSRF-Token': admin.cookies.mun_csrf,
          'Idempotency-Key': key,
        },
        body: JSON.stringify({
          applicationNo: targetApp.applicationNo,
          paymentMethod: 'Cash',
          amount: amt,
        }),
      });
      assert.equal(r2.status, 200);
      assert.equal(r2.headers.get('x-idempotent-replay'), '1');
      const b2 = (await r2.json()) as { data: { receiptNo: string } };
      assert.equal(b2.data.receiptNo, expectedReceipt);
      assert.equal(stores.erpStore.payments.length, beforePayments + 1);
      assert.equal(stores.financeStore.vouchers.length, beforeVouchers + 1);
    } finally {
      await srv.close();
    }
  });

  test('Scenario 5 & 6: Concurrent duplicate requests (same & different keys), payload mismatch 409, and single financial write', async () => {
    const stores = buildStores();
    await commitDomainsSequentially(['all'], stores.bundle, { forceFull: true });
    const srv = await startHttpTestServer(stores);
    try {
      const admin = await performFourLayerLogin(srv.baseUrl, stores.securityStore, 'MC2627110001', '8101352105');
      const apps = stores.erpStore.applications.filter(
        (a) => !stores.erpStore.payments.some((p) => p.applicationNo === a.applicationNo) && a.status !== 'Completed'
      );
      assert.ok(apps.length >= 2);
      const amt0 = apps[0].serviceSnapshot.customerChargeSnapshot;
      const amt1 = apps[1].serviceSnapshot.customerChargeSnapshot;

      const beforePayments = stores.erpStore.payments.length;
      const beforeVouchers = stores.financeStore.vouchers.length;
      const sameKey = 'sl056-scen5-concurrent-same';

      // 5a. Concurrent requests with the SAME Idempotency-Key
      const [c1, c2] = await Promise.all([
        fetch(`${srv.baseUrl}/api/erp/payments`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: toCookieHeader(admin.cookies),
            'X-CSRF-Token': admin.cookies.mun_csrf,
            'Idempotency-Key': sameKey,
          },
          body: JSON.stringify({
            applicationNo: apps[0].applicationNo,
            paymentMethod: 'Cash',
            amount: amt0,
          }),
        }),
        fetch(`${srv.baseUrl}/api/erp/payments`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: toCookieHeader(admin.cookies),
            'X-CSRF-Token': admin.cookies.mun_csrf,
            'Idempotency-Key': sameKey,
          },
          body: JSON.stringify({
            applicationNo: apps[0].applicationNo,
            paymentMethod: 'Cash',
            amount: amt0,
          }),
        }),
      ]);
      const statusesSame = [c1.status, c2.status].sort((a, b) => a - b);
      assert.ok(
        (statusesSame[0] === 200 && statusesSame[1] === 201) ||
          (statusesSame[0] === 201 && statusesSame[1] === 201) ||
          (statusesSame[0] === 201 && statusesSame[1] === 409)
      );
      assert.equal(stores.erpStore.payments.length, beforePayments + 1);
      assert.equal(stores.financeStore.vouchers.length, beforeVouchers + 1);

      // 6. Same Idempotency-Key with DIFFERENT payload -> 409 IDEMPOTENCY_KEY_PAYLOAD_MISMATCH
      const mismatchRes = await fetch(`${srv.baseUrl}/api/erp/payments`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: toCookieHeader(admin.cookies),
          'X-CSRF-Token': admin.cookies.mun_csrf,
          'Idempotency-Key': sameKey,
        },
        body: JSON.stringify({
          applicationNo: apps[0].applicationNo,
          paymentMethod: 'Cash',
          amount: amt0 + 50,
        }),
      });
      assert.equal(mismatchRes.status, 409);
      const mismatchBody = (await mismatchRes.json()) as { data?: { code?: string }; message?: string };
      assert.equal(mismatchBody.data?.code, 'IDEMPOTENCY_KEY_PAYLOAD_MISMATCH');
      assert.equal(stores.erpStore.payments.length, beforePayments + 1);
      assert.equal(stores.financeStore.vouchers.length, beforeVouchers + 1);

      // 5b. Concurrent DIFFERENT keys using the SAME duplicate Cash clientTxnRef (or UPI upiReference) -> only 1 succeeds
      const sharedRef = 'EXT-CASH-SL056-777';
      const [d1, d2] = await Promise.all([
        fetch(`${srv.baseUrl}/api/erp/payments`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: toCookieHeader(admin.cookies),
            'X-CSRF-Token': admin.cookies.mun_csrf,
            'Idempotency-Key': 'sl056-diff-key-A',
          },
          body: JSON.stringify({
            applicationNo: apps[1].applicationNo,
            paymentMethod: 'Cash',
            amount: 50,
            clientTxnRef: sharedRef,
          }),
        }),
        fetch(`${srv.baseUrl}/api/erp/payments`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: toCookieHeader(admin.cookies),
            'X-CSRF-Token': admin.cookies.mun_csrf,
            'Idempotency-Key': 'sl056-diff-key-B',
          },
          body: JSON.stringify({
            applicationNo: apps[1].applicationNo,
            paymentMethod: 'Cash',
            amount: 50,
            clientTxnRef: sharedRef,
          }),
        }),
      ]);
      const statusesDiff = [d1.status, d2.status].sort((a, b) => a - b);
      assert.deepEqual(statusesDiff, [201, 409]);
      assert.equal(stores.erpStore.payments.length, beforePayments + 2);
      assert.equal(stores.financeStore.vouchers.length, beforeVouchers + 2);
    } finally {
      await srv.close();
    }
  });

  test('Scenario 7 & 8: Interrupted partial commit & COMMIT_STATUS_UNCERTAIN recovery preserve financial docs without blind deletion', async () => {
    const stores = buildStores();
    const expiredAtIso = new Date(Date.now() - 120_000).toISOString();

    // Interrupted partial commit (`finance` committed, `erp` not committed)
    db.seedDoc('financeVouchers', 'VCH-SL056-KEEP', {
      voucherNo: 'VCH-SL056-KEEP',
      amount: 500,
      status: 'Posted',
    });
    db.seedDoc('financeLedgerEntries', 'LED-SL056-KEEP', {
      entryId: 'LED-SL056-KEEP',
      voucherNo: 'VCH-SL056-KEEP',
      debit: 500,
      credit: 500,
    });
    db.seedDoc('crossDomainOperations', 'OP-SL056-CRASH-PARTIAL', {
      operationId: 'OP-SL056-CRASH-PARTIAL',
      idempotencyDocId: 'erp:payments:create__sl056-crash-partial',
      route: '/api/erp/payments',
      method: 'POST',
      actorUserId: 'MC2627110001',
      plannedDomains: ['finance', 'erp', 'phase08'],
      committedDomains: ['finance'],
      durablyWrittenDomains: ['finance'],
      state: 'IN_PROGRESS',
      durableCommit: true,
      requiresReconciliation: false,
      fenceToken: 1,
      leaseOwner: 'crashed-worker-07',
      leaseExpiresAt: expiredAtIso,
      createdAt: new Date(Date.now() - 125_000).toISOString(),
      updatedAt: expiredAtIso,
    });
    db.seedDoc('idempotencyKeys', 'erp:payments:create__sl056-crash-partial', {
      key: 'sl056-crash-partial',
      scope: 'erp:payments:create',
      actorUserId: 'MC2627110001',
      requestHash: 'deadbeef',
      operationId: 'OP-SL056-CRASH-PARTIAL',
      status: 'IN_PROGRESS',
      leaseExpiresAt: expiredAtIso,
    });

    // Interrupted COMMIT_STATUS_UNCERTAIN direct write (`rewardLedger`)
    db.seedDoc('rewardLedger', 'RL-SL056-UNCERTAIN', {
      ledgerId: 'RL-SL056-UNCERTAIN',
      signedAmount: -20,
      customerId: 'CUST-1',
    });
    db.seedDoc('crossDomainOperations', 'OP-SL056-CRASH-UNCERTAIN', {
      operationId: 'OP-SL056-CRASH-UNCERTAIN',
      route: '/api/erp/applications',
      method: 'POST',
      actorUserId: 'MC2627110001',
      plannedDomains: ['erp', 'phase08'],
      committedDomains: [],
      durablyWrittenDomains: [],
      directWrites: [{ collection: 'rewardLedger', docId: 'RL-SL056-UNCERTAIN', uncertain: true }],
      uncertainDirectWrite: true,
      state: 'COMMIT_STATUS_UNCERTAIN',
      durableCommit: true,
      requiresReconciliation: true,
      fenceToken: 1,
      leaseOwner: 'crashed-worker-08',
      leaseExpiresAt: expiredAtIso,
      createdAt: new Date(Date.now() - 125_000).toISOString(),
      updatedAt: expiredAtIso,
    });

    const summary = await recoverCrossDomainOperations(db as unknown as Firestore, {
      stores: stores.bundle,
      workerId: 'recovery-boot-08',
      nowMs: Date.now(),
    });
    assert.equal(summary.needsReconciliationCount, 2);
    assert.ok(summary.outcomes.some((o) => o.operationId === 'OP-SL056-CRASH-PARTIAL' && o.newState === 'NEEDS_RECONCILIATION'));
    assert.ok(summary.outcomes.some((o) => o.operationId === 'OP-SL056-CRASH-UNCERTAIN' && o.newState === 'NEEDS_RECONCILIATION'));

    // Financial docs MUST remain intact (zero blind deletion)
    assert.equal(db.getDocData('financeVouchers', 'VCH-SL056-KEEP')?.voucherNo, 'VCH-SL056-KEEP');
    assert.equal(db.getDocData('financeLedgerEntries', 'LED-SL056-KEEP')?.entryId, 'LED-SL056-KEEP');
    assert.equal(db.getDocData('rewardLedger', 'RL-SL056-UNCERTAIN')?.ledgerId, 'RL-SL056-UNCERTAIN');

    const partialCoord = db.getDocData('crossDomainOperations', 'OP-SL056-CRASH-PARTIAL');
    assert.equal(partialCoord?.state, 'NEEDS_RECONCILIATION');
    assert.equal(partialCoord?.requiresReconciliation, true);
    const partialIdem = db.getDocData('idempotencyKeys', 'erp:payments:create__sl056-crash-partial');
    assert.equal(partialIdem?.status, 'NEEDS_RECONCILIATION');
    assert.equal(
      db.getDocData('crossDomainOperations', 'OP-SL056-CRASH-UNCERTAIN')?.state,
      'NEEDS_RECONCILIATION'
    );
  });

  test('Scenario 9: Stale lease / fencing token blocked (409 STALE_LEASE_FENCE) across coordinator, records, direct atomic ops & protected direct writes', async () => {
    const stores = buildStores();
    const ctx = createOperationExecutionContext({
      operationId: 'OP-SL056-FENCE-9',
      actorUserId: 'MC2627110001',
      method: 'POST',
      path: '/api/erp/rewards/wallet/adjust',
      plannedDomains: ['rewards', 'erp', 'phase08'],
      leaseOwner: 'worker-stale-9',
    });
    await persistOperationCoordinatorStart(db as unknown as Firestore, ctx, { amount: 50 });

    // Newer lease worker takes over fenceToken=2
    const current = db.getDocData('crossDomainOperations', ctx.operationId)!;
    db.seedDoc('crossDomainOperations', ctx.operationId, {
      ...current,
      fenceToken: 2,
      leaseOwner: 'worker-new-owner',
    });

    await assert.rejects(
      () =>
        operationContextStorage.run(ctx, () =>
          commitDirectOpsAtomic({
            ops: [{ collection: 'rewardLedger', docId: 'RL-STALE-1', data: { signedAmount: 50 } }],
            label: 'rewardLedger/RL-STALE-1',
          })
        ),
      (err: unknown) =>
        err instanceof FirestorePersistenceError && err.statusCode === 409 && err.code === 'STALE_LEASE_FENCE'
    );

    await assert.rejects(
      () =>
        operationContextStorage.run(ctx, () =>
          runCoordinatorProtectedDirectWrite({
            collection: 'appointments',
            docId: 'MAP-STALE-1',
            writeFn: async () => {
              throw new Error('Must not execute writeFn behind stale fence');
            },
          })
        ),
      (err: unknown) =>
        err instanceof FirestorePersistenceError && err.statusCode === 409 && err.code === 'STALE_LEASE_FENCE'
    );

    await assert.rejects(
      () =>
        operationContextStorage.run(ctx, () =>
          commitRecordRevisionsAtomic({
            req: { headers: {}, body: {} } as unknown as Request,
            entries: [{ collection: 'branches', docId: 'BR-STALE', record: { branchCode: 'BR-STALE' } }],
          })
        ),
      (err: unknown) =>
        err instanceof FirestorePersistenceError && err.statusCode === 409 && err.code === 'STALE_LEASE_FENCE'
    );

    await assert.rejects(
      () =>
        finalizeCoordinatorWithFenceCheck(
          db as unknown as Firestore,
          ctx.operationId,
          'worker-stale-9',
          1,
          {
            state: 'FULL_SUCCESS',
            committedDomains: ['rewards'],
            durablyWrittenDomains: ['rewards'],
          }
        ),
      (err: unknown) =>
        err instanceof FirestorePersistenceError && err.statusCode === 409 && err.code === 'STALE_LEASE_FENCE'
    );
    assert.equal(stores.erpStore.rewardLedger.length, 0);
  });

  test('Scenario 10: SL-05.5 pre-flush coordinator auto-start (no Idempotency-Key), atomic rewards commit & guarded timeout rollback', async () => {
    const stores = buildStores();
    await commitDomainsSequentially(['all'], stores.bundle, { forceFull: true });
    const srv = await startHttpTestServer(stores);
    try {
      const admin = await performFourLayerLogin(srv.baseUrl, stores.securityStore, 'MC2627110001', '8101352105');

      // 10a. Pre-flush coordinator auto-start on POST /api/branches WITHOUT Idempotency-Key
      const brRes = await fetch(`${srv.baseUrl}/api/branches`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: toCookieHeader(admin.cookies),
          'X-CSRF-Token': admin.cookies.mun_csrf,
        },
        body: JSON.stringify({
          branchCode: 'BR-SL056-01',
          name: 'SL056 Auto Coord Branch',
          address: '100 Audit Lane',
          pinCode: '700001',
        }),
      });
      assert.equal(brRes.status, 201);
      const brBody = (await brRes.json()) as {
        meta?: { operation?: { operationId: string; state: string; durableCommit: boolean } };
      };
      assert.ok(brBody.meta?.operation?.operationId);
      assert.equal(brBody.meta?.operation?.state, 'FULL_SUCCESS');
      const brCoord = db.getDocData('crossDomainOperations', brBody.meta!.operation!.operationId);
      assert.equal(brCoord?.state, 'FULL_SUCCESS');
      assert.equal(db.getDocData('branches', 'BR-SL056-01')?._rev, 1);

      // 10b. Atomic rewards write (commitDirectOpsAtomic -> _rev: 1 across rewardLedger + rewardScratchCards)
      const cust = stores.erpStore.customers[0];
      assert.ok(cust);
      stores.erpStore.rewardCampaignSettings.scratchEnabled = true;
      stores.erpStore.rewardCampaignSettings.referralEnabled = true;
      stores.erpStore.rewardCampaignSettings.paused = false;
      stores.erpStore.scratchCards.push({
        cardId: 'SC-SEED-SL056-1',
        idempotencyKey: 'SCRATCH-CARD:SEED-SL056-1',
        customerId: cust.customerId,
        customerName: cust.fullName,
        mobile: cust.mobile,
        invoiceRef: 'INV-SEED-SL056-1',
        serviceIds: [stores.erpStore.services[0].serviceId],
        serviceName: stores.erpStore.services[0].name,
        invoiceNetAmount: 500,
        status: 'SCRATCHED',
        outcome: 'WON',
        wonAmount: 30,
        redeemedAmount: 0,
        remainingAmount: 30,
        redemptionStatus: 'UNREDEEMED',
        consolationMessage: '',
        issuedAt: new Date(Date.now() - 10_000).toISOString(),
        scratchedAt: new Date(Date.now() - 5_000).toISOString(),
        expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        createdBy: admin.user.userId,
        createdAt: new Date(Date.now() - 10_000).toISOString(),
        updatedAt: new Date(Date.now() - 5_000).toISOString(),
      } as never);
      stores.erpStore.rewardLedger.push({
        ledgerId: 'RL-SEED-BAL-1',
        customerId: cust.customerId,
        walletType: 'SCRATCH',
        entryType: 'EARN_SCRATCH',
        signedAmount: 30,
        balanceAfter: 30,
        idempotencyKey: 'SEED-BAL-1',
        createdBy: admin.user.userId,
        createdAt: new Date().toISOString(),
      } as never);
      const rwCtx = createOperationExecutionContext({
        operationId: 'OP-SL056-REWARDS-10',
        actorUserId: admin.user.userId,
        method: 'POST',
        path: '/api/erp/applications',
        plannedDomains: ['rewards', 'erp', 'phase08'],
        leaseOwner: 'worker-rewards-10',
      });
      await operationContextStorage.run(rwCtx, async () => {
        const redeemed = await redeemRewardsForInvoice(stores.erpStore, {
          customerId: cust.customerId,
          invoiceRef: 'INV-SL056-RW-1',
          scratchDiscountAmount: 25,
          referralDiscountAmount: 0,
          actorUserId: admin.user.userId,
        });
        assert.equal(redeemed.scratchRedeemed, 25);
        const issued = await issueScratchCardForInvoice(stores.erpStore, {
          customerId: cust.customerId,
          invoiceRef: 'INV-SL056-RW-1',
          serviceIds: [stores.erpStore.services[0].serviceId],
          serviceName: stores.erpStore.services[0].name,
          invoiceNetAmount: 500,
          actorUserId: admin.user.userId,
        });
        assert.ok(issued.card);
      });
      assert.equal(rwCtx.durableCommit, true);
      assert.ok(rwCtx.directWrites.some((w) => w.collection === 'rewardLedger' && w.revision === 1));
      assert.ok(rwCtx.directWrites.some((w) => w.collection === 'rewardScratchCards' && w.revision === 1));
      assert.equal(db.getColDocs('rewardLedger')[0]?.data?._rev, 1);

      // 10c. Guarded rollback under FIRESTORE_TIMEOUT: RAM is NOT wiped & state becomes COMMIT_STATUS_UNCERTAIN
      db.txCommitHook = (staged) => {
        if (staged.some((s) => s.ref.collectionName === 'branches')) {
          return new FirestorePersistenceError('Simulated DEADLINE_EXCEEDED timeout', 504, 'FIRESTORE_TIMEOUT');
        }
        return null;
      };
      const branchesBeforeTimeout = stores.phase03Store.branches.length;
      const timeoutRes = await fetch(`${srv.baseUrl}/api/branches`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: toCookieHeader(admin.cookies),
          'X-CSRF-Token': admin.cookies.mun_csrf,
        },
        body: JSON.stringify({
          branchCode: 'BR-SL056-TO',
          name: 'Timeout Uncertain Branch',
          address: '101 Timeout St',
          pinCode: '700002',
        }),
      });
      assert.equal(timeoutRes.status, 504);
      const timeoutBody = (await timeoutRes.json()) as {
        meta?: {
          operation?: { operationId: string; state: string; durableCommit: boolean; requiresReconciliation: boolean };
        };
      };
      assert.equal(timeoutBody.meta?.operation?.state, 'COMMIT_STATUS_UNCERTAIN');
      assert.equal(timeoutBody.meta?.operation?.requiresReconciliation, true);
      assert.equal(stores.phase03Store.branches.length, branchesBeforeTimeout + 1);
      assert.equal(
        db.getDocData('crossDomainOperations', timeoutBody.meta!.operation!.operationId)?.state,
        'COMMIT_STATUS_UNCERTAIN'
      );
    } finally {
      await srv.close();
    }
  });
});
