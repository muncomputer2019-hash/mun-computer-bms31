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
  buildOperationCommitResult,
  commitDomainsSequentially,
  createOperationExecutionContext,
  hydrateAllStoresFromFirestore,
  operationContextStorage,
  type RepoDomain,
  type StoreBundle,
} from '../server/firestoreRepo';
import { performFourLayerLogin } from './testAuthHelper';

type PlainDoc = Record<string, unknown>;

class MockDocSnapshot {
  constructor(
    public readonly id: string,
    private readonly raw: PlainDoc | undefined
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
    private readonly db: Sl052MockFirestore,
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
    private readonly db: Sl052MockFirestore,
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
  constructor(private readonly db: Sl052MockFirestore) {}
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

class Sl052MockFirestore {
  private readonly store = new Map<string, Map<string, PlainDoc>>();
  public readonly failNextWriteCols = new Map<string, { count: number; error: Error }>();
  private txTail: Promise<unknown> = Promise.resolve();

  private getColMap(col: string): Map<string, PlainDoc> {
    let map = this.store.get(col);
    if (!map) {
      map = new Map<string, PlainDoc>();
      this.store.set(col, map);
    }
    return map;
  }

  injectWriteFault(col: string, error: Error, count = 1): void {
    this.failNextWriteCols.set(col, { count, error });
  }

  getDocRaw(col: string, id: string): PlainDoc | undefined {
    const raw = this.store.get(col)?.get(id);
    return raw ? structuredClone(raw) : undefined;
  }

  listDocsRaw(col: string): Array<{ id: string; data: PlainDoc }> {
    const m = this.store.get(col);
    if (!m) return [];
    return Array.from(m.entries()).map(([id, data]) => ({ id, data: structuredClone(data) }));
  }

  private maybeThrowWriteFault(col: string): void {
    const entry = this.failNextWriteCols.get(col);
    if (entry && entry.count > 0) {
      entry.count -= 1;
      if (entry.count <= 0) this.failNextWriteCols.delete(col);
      throw entry.error;
    }
  }

  collection(name: string): MockQuery {
    return new MockQuery(this, name);
  }

  doc(path: string): MockDocRef {
    const [col, id] = path.split('/');
    return new MockDocRef(this, col, id);
  }

  readDoc(col: string, id: string): MockDocSnapshot {
    return new MockDocSnapshot(id, this.store.get(col)?.get(id));
  }

  queryCollection(col: string): MockQuerySnapshot {
    const map = this.store.get(col);
    if (!map) return new MockQuerySnapshot([]);
    const docs = Array.from(map.entries()).map(([id, d]) => new MockDocSnapshot(id, structuredClone(d)));
    return new MockQuerySnapshot(docs);
  }

  writeDoc(col: string, id: string, data: PlainDoc, opts?: { merge?: boolean }): void {
    this.maybeThrowWriteFault(col);
    const map = this.getColMap(col);
    const clean = structuredClone(data);
    if (opts?.merge && map.has(id)) {
      map.set(id, { ...map.get(id)!, ...clean });
    } else {
      map.set(id, clean);
    }
  }

  deleteDoc(col: string, id: string): void {
    this.maybeThrowWriteFault(col);
    this.store.get(col)?.delete(id);
  }

  batch(): MockWriteBatch {
    return new MockWriteBatch(this);
  }

  applyBatch(
    ops: Array<{ kind: 'set' | 'update' | 'delete'; ref: MockDocRef; data?: PlainDoc; merge?: boolean }>
  ): void {
    for (const op of ops) {
      this.maybeThrowWriteFault(op.ref.collectionName);
    }
    for (const op of ops) {
      const map = this.getColMap(op.ref.collectionName);
      if (op.kind === 'delete') {
        map.delete(op.ref.id);
      } else if (op.merge && map.has(op.ref.id)) {
        map.set(op.ref.id, { ...map.get(op.ref.id)!, ...(op.data ?? {}) });
      } else {
        map.set(op.ref.id, structuredClone(op.data ?? {}));
      }
    }
  }

  async runTransaction<T>(fn: (tx: {
    get: (ref: MockDocRef) => Promise<MockDocSnapshot>;
    set: (ref: MockDocRef, data: PlainDoc, opts?: { merge?: boolean }) => void;
    update: (ref: MockDocRef, data: PlainDoc) => void;
    delete: (ref: MockDocRef) => void;
  }) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const staged: Array<{ kind: 'set' | 'update' | 'delete'; ref: MockDocRef; data?: PlainDoc; merge?: boolean }> = [];
      const tx = {
        get: async (ref: MockDocRef) => this.readDoc(ref.collectionName, ref.id),
        set: (ref: MockDocRef, data: PlainDoc, opts?: { merge?: boolean }) => {
          staged.push({ kind: 'set', ref, data: structuredClone(data), merge: Boolean(opts?.merge) });
        },
        update: (ref: MockDocRef, data: PlainDoc) => {
          staged.push({ kind: 'update', ref, data: structuredClone(data) });
        },
        delete: (ref: MockDocRef) => {
          staged.push({ kind: 'delete', ref });
        },
      };
      const result = await fn(tx);
      this.applyBatch(staged);
      return result;
    };
    const next = this.txTail.then(run, run);
    this.txTail = next.catch(() => {});
    return next;
  }
}

function createIsolatedBundle(skipSeed = false): {
  securityStore: SecurityStore;
  phase03Store: Phase03Store;
  erpStore: ErpStore;
  cscStore: CscStore;
  annapurnaStore: AnnapurnaStore;
  financeStore: FinanceStore;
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
  if (!skipSeed) {
    seedTestFixtures({ phase03Store, erpStore, financeStore });
  }
  const bundle: StoreBundle = {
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
    bundle,
  };
}

async function apiReq(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  cookies: Record<string, string> = {},
  extraHeaders: Record<string, string> = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: any }> {
  const cookieHeader = Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...extraHeaders,
  };
  if (cookieHeader) headers.Cookie = cookieHeader;
  if (cookies.mun_csrf && method !== 'GET') {
    headers['X-CSRF-Token'] = cookies.mun_csrf;
  }

  return new Promise((resolve, reject) => {
    const req = http.request(
      `${baseUrl}${path}`,
      { method, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: any = text;
          try {
            parsed = JSON.parse(text);
          } catch {
            // ignore
          }
          resolve({ status: res.statusCode ?? 500, headers: res.headers, body: parsed });
        });
      }
    );
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

describe('SL-05.2: Commit Result & Response Safety', () => {
  const prevEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of ['FIREBASE_REQUIRED', 'MUN_DISABLE_DISK_PERSISTENCE']) {
      prevEnv[k] = process.env[k];
    }
    process.env.FIREBASE_REQUIRED = '1';
    process.env.MUN_DISABLE_DISK_PERSISTENCE = '1';
  });

  afterEach(() => {
    setFirestoreTestAdapter(null);
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test('Scenario 1: Domain 1 fails before any durable write -> FAILED_BEFORE_COMMIT, rolledBack: true, rollbackComplete: true', async () => {
    const mockDb = new Sl052MockFirestore();
    setFirestoreTestAdapter(mockDb as unknown as Firestore);
    const { bundle } = createIsolatedBundle();
    await hydrateAllStoresFromFirestore(bundle, { includeDeferredArchives: false });

    const ctx = createOperationExecutionContext({
      actorUserId: 'MC2627110001',
      method: 'POST',
      path: '/api/erp/payments',
      plannedDomains: ['finance', 'erp', 'phase08'],
      leaseOwner: 'test_worker',
    });

    await assert.rejects(() =>
      commitDomainsSequentially(['finance', 'erp', 'phase08'], bundle, {
        operationContext: ctx,
        committer: async (dom) => {
          if (dom === 'finance') {
            throw new FirestorePersistenceError('Finance batch rejected before commit', 503, 'FIRESTORE_WRITE_FAILED');
          }
          return 2;
        },
      })
    );

    const res = buildOperationCommitResult(ctx);
    assert.equal(res.state, 'FAILED_BEFORE_COMMIT');
    assert.equal(res.durableCommit, false);
    assert.equal(res.rolledBack, true);
    assert.equal(res.rollbackComplete, true);
    assert.equal(res.requiresReconciliation, false);
    assert.equal(res.failedDomain, 'finance');
    assert.deepEqual(res.committedDomains, []);
  });

  test('Scenario 2: Domain 1 commits durably and Domain 2 fails -> PARTIAL_COMMIT, rolledBack: false, NO stale RAM overwrite', async () => {
    const mockDb = new Sl052MockFirestore();
    setFirestoreTestAdapter(mockDb as unknown as Firestore);
    const { erpStore, financeStore, securityStore, phase03Store, cscStore, annapurnaStore, reportStore, phase08Store, qaStore, bundle } =
      createIsolatedBundle();
    await commitDomainsSequentially(['all'], bundle, { forceFull: true });
    const app = createApp(securityStore, {
      phase03Store,
      erpStore,
      cscStore,
      annapurnaStore,
      financeStore,
      reportStore,
      phase08Store,
      qaStore,
      enableRateLimit: false,
      enableBackupScheduler: false,
      enableReportScheduler: false,
    });
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const admin = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105');
      const targetApp = erpStore.applications.find(
        (a) => !erpStore.payments.some((p) => p.applicationNo === a.applicationNo) && a.status !== 'Completed'
      );
      assert.ok(targetApp);
      const amt = targetApp.serviceSnapshot.customerChargeSnapshot;

      // POST /api/erp/payments commits `finance` first and then `erp` (`receipts` collection).
      mockDb.injectWriteFault('receipts', new Error('Simulated ERP domain failure after finance commit'), 1);

      const payRes = await apiReq(
        baseUrl,
        'POST',
        '/api/erp/payments',
        {
          applicationNo: targetApp.applicationNo,
          amount: amt,
          paymentMethod: 'Cash',
          notes: 'SL-05.2 partial commit test',
        },
        admin.cookies,
        { 'Idempotency-Key': 'sl052-partial-domain-001' }
      );

      assert.equal(payRes.status, 503);
      const op = payRes.body?.meta?.operation;
      assert.ok(op, 'Expected meta.operation on partial failure response');
      assert.equal(op.state, 'PARTIAL_COMMIT');
      assert.equal(op.durableCommit, true);
      assert.equal(op.rolledBack, false, 'Must NEVER lie rolledBack: true when finance/payment already committed!');
      assert.equal(op.rollbackComplete, false);
      assert.equal(op.requiresReconciliation, true);
      assert.equal(payRes.body?.data?.rolledBack, false);
      assert.ok(op.durablyWrittenDomains.includes('finance'));
      assert.equal(op.failedDomain, 'erp');

      // Crucial SL-05.2 invariant: RAM MUST NOT be reset to stale preSnap over committed payment/voucher!
      const committedPayment = mockDb.listDocsRaw('payments').find((d) => d.data.applicationNo === targetApp.applicationNo);
      assert.ok(committedPayment, 'Payment was committed durably inside atomic transaction');
      assert.ok(
        erpStore.payments.some((p) => p.transactionId === committedPayment.id),
        'RAM must retain committed payment instead of restoring stale preSnap over Firestore truth'
      );
      assert.equal(
        mockDb.getDocRaw('idempotencyKeys', 'erp:payments:create__sl052-partial-domain-001')?.status,
        'PARTIAL_COMMIT',
        'Idempotency key MUST NOT be deleted after durable partial commit'
      );
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  test('Scenario 3: Timeout with unknown commit status -> COMMIT_STATUS_UNCERTAIN, rolledBack: false, NO deletion', async () => {
    const mockDb = new Sl052MockFirestore();
    setFirestoreTestAdapter(mockDb as unknown as Firestore);
    const { bundle } = createIsolatedBundle();
    await hydrateAllStoresFromFirestore(bundle, { includeDeferredArchives: false });

    const ctx = createOperationExecutionContext({
      actorUserId: 'MC2627110001',
      method: 'POST',
      path: '/api/erp/payments',
      plannedDomains: ['finance', 'erp', 'phase08'],
      leaseOwner: 'test_worker',
    });

    await assert.rejects(() =>
      commitDomainsSequentially(['finance', 'erp', 'phase08'], bundle, {
        operationContext: ctx,
        committer: async (dom) => {
          if (dom === 'finance') return 1;
          throw new FirestorePersistenceError(
            'DEADLINE_EXCEEDED: Firestore write timed out',
            504,
            'FIRESTORE_TIMEOUT'
          );
        },
      })
    );

    const res = buildOperationCommitResult(ctx);
    assert.equal(res.state, 'COMMIT_STATUS_UNCERTAIN');
    assert.equal(res.durableCommit, true);
    assert.equal(res.rolledBack, false);
    assert.equal(res.rollbackComplete, false);
    assert.equal(res.requiresReconciliation, true);
    assert.equal(res.uncertainDomain, 'erp');
    assert.equal(res.errorCode, 'FIRESTORE_TIMEOUT');
  });

  test('Scenario 4: Multi-batch compensated rollback succeeds completely (0 skipped conflicts) -> rolledBack: true, rollbackComplete: true', async () => {
    const mockDb = new Sl052MockFirestore();
    setFirestoreTestAdapter(mockDb as unknown as Firestore);
    const { bundle } = createIsolatedBundle();
    await hydrateAllStoresFromFirestore(bundle, { includeDeferredArchives: false });

    // Create 450 distinct expense docs so `erp` performs a 2-batch multi-batch commit (>400 ops).
    for (let i = 0; i < 450; i += 1) {
      const id = bundle.erpStore.nextNumericId('expense');
      bundle.erpStore.expenses.push({
        id,
        voucherNo: `EXP-SL052-${String(i).padStart(4, '0')}`,
        category: 'Stationery',
        description: `val-${i}`,
        counterCode: 'COUNTER-2',
        amount: 10,
        expenseDate: '2026-12-13',
        recordedBy: 'MC2627110001',
        status: 'Approved',
        createdAt: '2026-12-13T00:00:00.000Z',
      });
    }

    // Inject failure on 2nd write batch touching `expenses` AFTER batch 0 commits
    mockDb.failNextWriteCols.clear();
    let expBatchCalls = 0;
    const origApply = mockDb.applyBatch.bind(mockDb);
    mockDb.applyBatch = (ops) => {
      if (ops.some((o) => o.ref.collectionName === 'expenses') && ops[0]?.kind === 'set') {
        expBatchCalls += 1;
        if (expBatchCalls === 2) {
          throw new Error('14 UNAVAILABLE: simulated batch 1 network drop');
        }
      }
      return origApply(ops);
    };

    const ctx = createOperationExecutionContext({
      actorUserId: 'MC2627110001',
      method: 'POST',
      path: '/api/erp/customers',
      plannedDomains: ['erp'],
      leaseOwner: 'test_worker',
    });

    await assert.rejects(() =>
      operationContextStorage.run(ctx, () => commitDomainsSequentially(['erp'], bundle))
    );

    const res = buildOperationCommitResult(ctx);
    assert.equal(res.state, 'PARTIAL_COMMIT');
    assert.equal(res.compensatedRollback, true);
    assert.equal(res.rolledBack, true);
    assert.equal(res.rollbackComplete, true);
    assert.equal(res.durableCommit, false);
    assert.equal(res.requiresReconciliation, false);
    assert.equal(res.journalIds.length, 1);
  });

  test('Scenario 5: Multi-batch rollback skips concurrent conflict doc -> rolledBack: false, rollbackComplete: false, requiresReconciliation: true', async () => {
    const mockDb = new Sl052MockFirestore();
    setFirestoreTestAdapter(mockDb as unknown as Firestore);
    const { bundle } = createIsolatedBundle();
    await hydrateAllStoresFromFirestore(bundle, { includeDeferredArchives: false });

    for (let i = 0; i < 450; i += 1) {
      const id = bundle.erpStore.nextNumericId('expense');
      bundle.erpStore.expenses.push({
        id,
        voucherNo: `EXP-SL052-C-${String(i).padStart(4, '0')}`,
        category: 'Stationery',
        description: `init-${i}`,
        counterCode: 'COUNTER-2',
        amount: 10,
        expenseDate: '2026-12-13',
        recordedBy: 'MC2627110001',
        status: 'Approved',
        createdAt: '2026-12-13T00:00:00.000Z',
      });
    }

    let expBatchCalls = 0;
    const origApply = mockDb.applyBatch.bind(mockDb);
    mockDb.applyBatch = (ops) => {
      if (ops.some((o) => o.ref.collectionName === 'expenses') && ops[0]?.kind === 'set') {
        expBatchCalls += 1;
        if (expBatchCalls === 2) {
          // Mutate one doc from batch 0 concurrently before throwing!
          const firstExp = mockDb.listDocsRaw('expenses').find((d) => d.id.startsWith('EXP-SL052-C-'));
          if (firstExp) {
            mockDb.writeDoc('expenses', firstExp.id, {
              ...firstExp.data,
              description: 'CONCURRENT_WRITER_EDIT',
            });
          }
          throw new Error('14 UNAVAILABLE: simulated batch 1 fault with concurrent conflict');
        }
      }
      return origApply(ops);
    };

    const ctx = createOperationExecutionContext({
      actorUserId: 'MC2627110001',
      method: 'POST',
      path: '/api/erp/customers',
      plannedDomains: ['erp'],
      leaseOwner: 'test_worker',
    });

    await assert.rejects(() =>
      operationContextStorage.run(ctx, () => commitDomainsSequentially(['erp'], bundle))
    );

    const res = buildOperationCommitResult(ctx);
    assert.equal(res.state, 'PARTIAL_COMMIT');
    assert.equal(res.compensatedRollback, true);
    assert.ok((res.skippedConflictDocs?.length ?? 0) >= 1, 'Expected skippedConflictDocs');
    assert.equal(res.rolledBack, false, 'Skipped conflict doc means NOT completely rolled back');
    assert.equal(res.rollbackComplete, false);
    assert.equal(res.durableCommit, true);
    assert.equal(res.requiresReconciliation, true);
  });

  test('Scenario 6: Stage 3 (coordinator) or Stage 4 (idempotency) post-commit failure -> NEEDS_RECONCILIATION, durableCommit: true, rolledBack: false', async () => {
    const mockDb = new Sl052MockFirestore();
    setFirestoreTestAdapter(mockDb as unknown as Firestore);
    const stores = createIsolatedBundle();
    await commitDomainsSequentially(['all'], stores.bundle, { forceFull: true });
    await commitDomainsSequentially(['all'], stores.bundle, { forceFull: true });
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
    // Inject Stage 3 coordinator finalization failure hook before `/api` 404 middleware
    app.post('/api/erp/test-stage3-fail', (_req, res) => {
      const locals = res.locals as { onCoordinatorCommit?: Array<() => Promise<void>> };
      locals.onCoordinatorCommit = [
        async () => {
          throw new FirestorePersistenceError('Simulated Stage 3 coordinator finalization outage', 503, 'COORDINATOR_FINALIZATION_FAILED');
        },
      ];
      return res.status(201).json({ success: true, data: { marker: 'stage3-test' }, meta: { timestamp: new Date().toISOString() } });
    });
    {
      const stack = (app as unknown as { _router: { stack: unknown[] } })._router.stack;
      const added = stack.pop();
      if (added) stack.splice(Math.max(0, stack.length - 2), 0, added);
    }

    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const admin = await performFourLayerLogin(baseUrl, stores.securityStore, 'MC2627110001', '8101352105');

      // Subcase A: Stage 3 coordinator failure via /api/erp/... domain commit
      stores.erpStore.addActivity({
        actorUserId: admin.user.userId,
        actorRole: admin.user.role,
        action: 'STAGE3_PRECOMMIT',
        newValue: 'kept-in-firestore',
        ipAddress: '127.0.0.1',
      });
      const stage3Res = await apiReq(baseUrl, 'POST', '/api/erp/test-stage3-fail', {}, admin.cookies);
      assert.equal(stage3Res.status, 503);
      assert.equal(stage3Res.body?.data?.state, 'NEEDS_RECONCILIATION');
      assert.equal(stage3Res.body?.data?.durableCommit, true);
      assert.equal(stage3Res.body?.data?.rolledBack, false);
      assert.equal(stage3Res.body?.data?.requiresReconciliation, true);
      assert.equal(stage3Res.body?.data?.postCommitFinalizationFailed, true);

      // Subcase B: Stage 4 idempotency finalization failure after payment commit
      const targetApp = stores.erpStore.applications.find(
        (a) => !stores.erpStore.payments.some((p) => p.applicationNo === a.applicationNo) && a.status !== 'Completed'
      );
      assert.ok(targetApp);
      // Note: initial idempotency claim uses runTransaction (`applyBatch`), whereas Stage 4 finalization uses `ref.set` (`writeDoc`).
      const origWriteDoc = mockDb.writeDoc.bind(mockDb);
      mockDb.writeDoc = (col, id, data, opts) => {
        if (col === 'idempotencyKeys') {
          throw new Error('Simulated Stage 4 idempotency commit outage');
        }
        return origWriteDoc(col, id, data, opts);
      };

      const payRes = await apiReq(
        baseUrl,
        'POST',
        '/api/erp/payments',
        {
          applicationNo: targetApp.applicationNo,
          amount: targetApp.serviceSnapshot.customerChargeSnapshot,
          paymentMethod: 'Cash',
          notes: 'SL-05.2 Stage 4 fail test',
        },
        admin.cookies,
        { 'Idempotency-Key': 'sl052-stage4-fail-001' }
      );
      assert.equal(payRes.status, 503);
      assert.equal(payRes.body?.data?.state, 'NEEDS_RECONCILIATION');
      assert.equal(payRes.body?.data?.durableCommit, true);
      assert.equal(payRes.body?.data?.rolledBack, false);
      assert.equal(payRes.body?.data?.requiresReconciliation, true);
      assert.equal(payRes.body?.data?.errorCode, 'IDEMPOTENCY_FINALIZATION_FAILED');
      // Payment itself MUST remain persisted in Firestore and NOT falsely rolled back!
      const persistedPayment = mockDb.listDocsRaw('payments').find((d) => d.data.applicationNo === targetApp.applicationNo);
      assert.ok(persistedPayment, 'Business payment must stay durably committed when Stage 4 fails');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  test('Scenario 7 & 8: Stage 5 (cache sync) & Stage 6 (SSE/notifications) failures preserve business success without rolledBack: true', async () => {
    const mockDb = new Sl052MockFirestore();
    setFirestoreTestAdapter(mockDb as unknown as Firestore);
    const stores = createIsolatedBundle();
    await commitDomainsSequentially(['security', 'phase03', 'erp', 'finance', 'csc', 'annapurna'], stores.bundle);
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

    app.post('/api/erp/test-stage5-fail', (_req, res) => {
      const locals = res.locals as { onCacheSync?: Array<() => Promise<void>> };
      locals.onCacheSync = [
        async () => {
          throw new Error('Disk cache sync failure');
        },
      ];
      return res.status(201).json({ success: true, data: { saved: true }, meta: { timestamp: new Date().toISOString() } });
    });

    app.post('/api/erp/test-stage6-fail', (_req, res) => {
      const locals = res.locals as { onPostCommitNotify?: Array<() => Promise<void>> };
      locals.onPostCommitNotify = [
        async () => {
          throw new Error('SSE broadcast channel failure');
        },
      ];
      return res.status(201).json({ success: true, data: { saved: true }, meta: { timestamp: new Date().toISOString() } });
    });
    {
      const stack = (app as unknown as { _router: { stack: unknown[] } })._router.stack;
      const r6 = stack.pop();
      const r5 = stack.pop();
      if (r5 && r6) stack.splice(Math.max(0, stack.length - 2), 0, r5, r6);
    }

    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const admin = await performFourLayerLogin(baseUrl, stores.securityStore, 'MC2627110001', '8101352105');

      const s5 = await apiReq(baseUrl, 'POST', '/api/erp/test-stage5-fail', {}, admin.cookies);
      assert.equal(s5.status, 201, 'Stage 5 cache failure must NOT fail or roll back committed response');
      assert.equal(s5.body?.success, true);
      assert.equal(s5.body?.meta?.operation?.state, 'DOMAIN_COMMITTED');
      assert.equal(s5.body?.meta?.operation?.cacheSyncFailed, true);
      assert.equal(s5.body?.meta?.operation?.durableCommit, true);
      assert.equal(s5.body?.meta?.operation?.rolledBack, false);
      assert.ok((s5.body?.meta?.operation?.dirtyDomains?.length ?? 0) > 0);

      const s6 = await apiReq(baseUrl, 'POST', '/api/erp/test-stage6-fail', {}, admin.cookies);
      assert.equal(s6.status, 201, 'Stage 6 SSE notification failure must NOT fail or roll back committed response');
      assert.equal(s6.body?.success, true);
      assert.equal(s6.body?.meta?.operation?.state, 'DOMAIN_COMMITTED');
      assert.equal(s6.body?.meta?.operation?.notificationFailed, true);
      assert.equal(s6.body?.meta?.operation?.durableCommit, true);
      assert.equal(s6.body?.meta?.operation?.rolledBack, false);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  test('Scenario 9: Successful response includes FULL_SUCCESS operation metadata + headers cleanly', async () => {
    const mockDb = new Sl052MockFirestore();
    setFirestoreTestAdapter(mockDb as unknown as Firestore);
    const stores = createIsolatedBundle();
    await commitDomainsSequentially(['security', 'phase03', 'erp', 'finance', 'csc', 'annapurna'], stores.bundle);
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
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const admin = await performFourLayerLogin(baseUrl, stores.securityStore, 'MC2627110001', '8101352105');
      const targetApp = stores.erpStore.applications.find(
        (a) => !stores.erpStore.payments.some((p) => p.applicationNo === a.applicationNo) && a.status !== 'Completed'
      );
      assert.ok(targetApp);
      const res = await apiReq(
        baseUrl,
        'POST',
        '/api/erp/payments',
        {
          applicationNo: targetApp.applicationNo,
          amount: targetApp.serviceSnapshot.customerChargeSnapshot,
          paymentMethod: 'Cash',
          notes: 'SL-05.2 full success check',
        },
        admin.cookies,
        { 'Idempotency-Key': 'sl052-full-success-001' }
      );
      assert.equal(res.status, 201);
      assert.equal(res.body?.success, true);
      assert.ok(typeof res.headers['x-operation-id'] === 'string');
      assert.equal(res.headers['x-operation-state'], 'FULL_SUCCESS');
      const op = res.body?.meta?.operation;
      assert.equal(op.state, 'FULL_SUCCESS');
      assert.equal(op.durableCommit, true);
      assert.equal(op.rolledBack, false);
      assert.equal(op.rollbackComplete, false);
      assert.equal(op.requiresReconciliation, false);
      assert.deepEqual(op.plannedDomains, ['finance', 'erp', 'phase08']);
      assert.deepEqual(op.committedDomains, ['finance', 'erp', 'phase08']);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
