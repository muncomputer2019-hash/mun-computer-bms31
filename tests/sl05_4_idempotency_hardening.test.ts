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
  setFirestoreTestAdapter,
} from '../server/firebaseAdminDb';
import {
  claimCoordinatorAndIdempotency,
  computeCanonicalRequestHash,
  createOperationExecutionContext,
  markDomainWrittenInFirestore,
  pruneExpiredIdempotencyRecords,
  redactPiiAndSecretsDeep,
  type StoreBundle,
} from '../server/firestoreRepo';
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
    private readonly db: Sl054MockFirestore,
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
    private readonly db: Sl054MockFirestore,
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
  constructor(private readonly db: Sl054MockFirestore) {}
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

class Sl054MockFirestore {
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
        close: () => new Promise<void>((r) => srv.close(() => r())),
      });
    });
  });
}

describe('SL-05.4 Idempotency Hardening — 13 Adversarial Scenarios', () => {
  let db: Sl054MockFirestore;
  const origEnv = { ...process.env };

  beforeEach(() => {
    db = new Sl054MockFirestore();
    setFirestoreTestAdapter(db as unknown as Firestore);
    process.env.ALLOW_DEV_SECRET_FALLBACK = 'true';
    process.env.REQUIRE_DURABLE_FIRESTORE_AUTH = 'false';
  });

  afterEach(() => {
    setFirestoreTestAdapter(null);
    process.env = { ...origEnv };
  });

  test('Scenario 1, 2, 3: Exact replay (shuffled JSON + reordered query), payload mismatch (409), and actor mismatch (409)', async () => {
    const stores = buildStores();
    const srv = await startHttpTestServer(stores);
    try {
      const admin = await performFourLayerLogin(srv.baseUrl, stores.securityStore, 'MC2627110001', '8101352105');
      const manager = await performFourLayerLogin(srv.baseUrl, stores.securityStore, 'MC2627110002', 'Manager@2026!');

      const targetApp = stores.erpStore.applications.find(
        (a) => !stores.erpStore.payments.some((p) => p.applicationNo === a.applicationNo) && a.status !== 'Completed'
      );
      assert.ok(targetApp);
      const beforePayments = stores.erpStore.payments.length;
      const beforeVouchers = stores.financeStore.vouchers.length;
      const key = 'sl054-scen1-key-001';

      // Request 1
      const r1 = await fetch(`${srv.baseUrl}/api/erp/payments?source=web&mode=counter`, {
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
          amount: 100,
          counterCode: 'COUNTER-2',
          notes: 'SL-05.4 test',
        }),
      });
      assert.equal(r1.status, 201);
      const b1 = (await r1.json()) as { data: { transactionId: string; receiptNo: string; amount: number } };
      assert.equal(b1.data.amount, 100);
      assert.equal(stores.erpStore.payments.length, beforePayments + 1);
      assert.equal(stores.financeStore.vouchers.length, beforeVouchers + 1);

      // Scenario 1 replay: Shuffled JSON keys + reordered query parameters + timestamp cache-buster
      const r2 = await fetch(`${srv.baseUrl}/api/erp/payments?mode=counter&_t=999999&source=web`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: toCookieHeader(admin.cookies),
          'X-CSRF-Token': admin.cookies.mun_csrf,
          'Idempotency-Key': key,
        },
        body: JSON.stringify({
          notes: 'SL-05.4 test',
          counterCode: 'COUNTER-2',
          amount: 100,
          paymentMethod: 'Cash',
          applicationNo: targetApp.applicationNo,
        }),
      });
      assert.equal(r2.status, 200);
      assert.equal(r2.headers.get('x-idempotent-replay'), '1');
      const b2 = (await r2.json()) as {
        idempotentReplay?: boolean;
        data: { transactionId: string; receiptNo: string; amount: number };
      };
      assert.equal(b2.idempotentReplay, true);
      assert.equal(b2.data.transactionId, b1.data.transactionId);
      assert.equal(stores.erpStore.payments.length, beforePayments + 1, 'No duplicate payment created');
      assert.equal(stores.financeStore.vouchers.length, beforeVouchers + 1, 'No duplicate GL voucher created');

      // Scenario 2: Same actor, same key, DIFFERENT payload -> 409 IDEMPOTENCY_KEY_PAYLOAD_MISMATCH
      const rMismatchPayload = await fetch(`${srv.baseUrl}/api/erp/payments`, {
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
          amount: 120,
          counterCode: 'COUNTER-2',
          notes: 'SL-05.4 test',
        }),
      });
      assert.equal(rMismatchPayload.status, 409);
      const errPayloadBody = (await rMismatchPayload.json()) as { message: string };
      assert.match(errPayloadBody.message, /different request payload/i);
      assert.equal(stores.erpStore.payments.length, beforePayments + 1);

      // Scenario 3: DIFFERENT actor reusing same key + same payload -> 409 IDEMPOTENCY_KEY_ACTOR_MISMATCH
      const rMismatchActor = await fetch(`${srv.baseUrl}/api/erp/payments`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: toCookieHeader(manager.cookies),
          'X-CSRF-Token': manager.cookies.mun_csrf,
          'Idempotency-Key': key,
        },
        body: JSON.stringify({
          applicationNo: targetApp.applicationNo,
          paymentMethod: 'Cash',
          amount: 100,
          counterCode: 'COUNTER-2',
          notes: 'SL-05.4 test',
        }),
      });
      assert.equal(rMismatchActor.status, 409);
      const errActorBody = (await rMismatchActor.json()) as { message: string };
      assert.match(errActorBody.message, /different actor/i);
      assert.equal(stores.erpStore.payments.length, beforePayments + 1);
    } finally {
      await srv.close();
    }
  });

  test('Scenario 4, 5, 6, 7: Concurrent in-flight 409, FAILED_BEFORE_COMMIT clean retry, expired IN_PROGRESS reconciliation block, and unsafe state blocks', async () => {
    const actorUserId = 'MC2627110001';
    const body = { amount: 250, category: 'Office', counterCode: 'COUNTER-2' };
    const reqHash = computeCanonicalRequestHash({
      method: 'POST',
      path: '/api/erp/expenses',
      body,
      actorScope: actorUserId,
    });

    // Scenario 4: Active IN_PROGRESS -> DUPLICATE_IDEMPOTENT_REQUEST (409)
    const nowIso = new Date().toISOString();
    db.seedDoc('idempotencyKeys', 'erp:expenses:create__inflight_01', {
      key: 'erp:expenses:create__inflight_01',
      scope: 'erp:expenses:create',
      actorUserId,
      requestHash: reqHash,
      operationId: 'OP-INFLIGHT-1',
      status: 'IN_PROGRESS',
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      updatedAt: nowIso,
    });
    const ctx4 = createOperationExecutionContext({
      actorUserId,
      method: 'POST',
      path: '/api/erp/expenses',
      plannedDomains: ['erp', 'finance'],
      leaseOwner: 'W-1',
      requestHash: reqHash,
    });
    await assert.rejects(
      () =>
        claimCoordinatorAndIdempotency({
          firestore: db as unknown as Firestore,
          ctx: ctx4,
          cleanKey: 'erp:expenses:create__inflight_01',
          rawKey: 'inflight_01',
          scope: 'erp:expenses:create',
          actorUserId,
          requestHash: reqHash,
          rawBody: body,
        }),
      (err: unknown) => (err as { code?: string; statusCode?: number }).code === 'DUPLICATE_IDEMPOTENT_REQUEST'
    );

    // Scenario 5: FAILED_BEFORE_COMMIT -> clean HTTP retry allowed
    const stores = buildStores();
    const srv = await startHttpTestServer(stores);
    try {
      const admin = await performFourLayerLogin(srv.baseUrl, stores.securityStore, actorUserId, '8101352105');
      const retryKey = 'sl054-failed-before-commit-retry';
      // 1st attempt fails validation BEFORE any Firestore write (amount = 0 rejected before idemp claim, OR transient pre-commit abort)
      // Simulate pre-commit aborted idempotency + coordinator record:
      const preBody = {
        category: 'Stationery',
        description: 'Retryable paper box',
        counterCode: 'COUNTER-2',
        amount: 220,
      };
      const preHash = computeCanonicalRequestHash({
        method: 'POST',
        path: '/api/erp/expenses',
        body: preBody,
        actorScope: actorUserId,
      });
      db.seedDoc('crossDomainOperations', 'OP-FAILED-PRE-1', {
        operationId: 'OP-FAILED-PRE-1',
        state: 'FAILED_BEFORE_COMMIT',
        durablyWrittenDomains: [],
        directWrites: [],
        journalIds: [],
        uncertainDirectWrite: false,
      });
      db.seedDoc('idempotencyKeys', `erp:expenses:create__${retryKey}`, {
        key: `erp:expenses:create__${retryKey}`,
        scope: 'erp:expenses:create',
        actorUserId,
        requestHash: preHash,
        operationId: 'OP-FAILED-PRE-1',
        status: 'FAILED_BEFORE_COMMIT',
        updatedAt: nowIso,
      });
      const rRetry = await fetch(`${srv.baseUrl}/api/erp/expenses`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: toCookieHeader(admin.cookies),
          'X-CSRF-Token': admin.cookies.mun_csrf,
          'Idempotency-Key': retryKey,
        },
        body: JSON.stringify(preBody),
      });
      assert.equal(rRetry.status, 201, 'Retry after FAILED_BEFORE_COMMIT succeeds cleanly once');

      // Scenario 6: Expired IN_PROGRESS lease WITH journal/coordinator durable evidence -> blocks 409
      db.seedDoc('crossDomainOperations', 'OP-EXPIRED-JOURNAL-1', {
        operationId: 'OP-EXPIRED-JOURNAL-1',
        state: 'IN_PROGRESS',
        durablyWrittenDomains: ['erp'],
        directWrites: [],
        journalIds: ['MBJ-EXP-1'],
        uncertainDirectWrite: false,
      });
      db.seedDoc('multiBatchWriteJournals', 'MBJ-EXP-1', {
        journalId: 'MBJ-EXP-1',
        operationId: 'OP-EXPIRED-JOURNAL-1',
        status: 'COMMITTED',
      });
      db.seedDoc('idempotencyKeys', 'erp:expenses:create__expired_with_journal', {
        key: 'erp:expenses:create__expired_with_journal',
        scope: 'erp:expenses:create',
        actorUserId,
        requestHash: preHash,
        operationId: 'OP-EXPIRED-JOURNAL-1',
        status: 'IN_PROGRESS',
        leaseExpiresAt: new Date(Date.now() - 60_000).toISOString(),
        updatedAt: new Date(Date.now() - 120_000).toISOString(),
      });
      const rExp = await fetch(`${srv.baseUrl}/api/erp/expenses`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: toCookieHeader(admin.cookies),
          'X-CSRF-Token': admin.cookies.mun_csrf,
          'Idempotency-Key': 'expired_with_journal',
        },
        body: JSON.stringify(preBody),
      });
      assert.equal(rExp.status, 409);
      const updatedExpIdemp = db.getDocData('idempotencyKeys', 'erp:expenses:create__expired_with_journal');
      assert.equal(updatedExpIdemp?.status, 'NEEDS_RECONCILIATION');

      // Scenario 7: Replay blocked on PARTIAL_COMMIT, COMMIT_STATUS_UNCERTAIN, NEEDS_RECONCILIATION, RECOVERY_IN_PROGRESS
      for (const blockedState of [
        'PARTIAL_COMMIT',
        'COMMIT_STATUS_UNCERTAIN',
        'NEEDS_RECONCILIATION',
        'RECOVERY_IN_PROGRESS',
      ]) {
        const k = `blocked_${blockedState.toLowerCase()}`;
        db.seedDoc('idempotencyKeys', `erp:expenses:create__${k}`, {
          key: `erp:expenses:create__${k}`,
          scope: 'erp:expenses:create',
          actorUserId,
          requestHash: preHash,
          operationId: `OP-${blockedState}`,
          status: blockedState,
          updatedAt: nowIso,
        });
        const rBlk = await fetch(`${srv.baseUrl}/api/erp/expenses`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: toCookieHeader(admin.cookies),
            'X-CSRF-Token': admin.cookies.mun_csrf,
            'Idempotency-Key': k,
          },
          body: JSON.stringify(preBody),
        });
        assert.equal(rBlk.status, 409, `${blockedState} must block unsafe retry with 409`);
      }
    } finally {
      await srv.close();
    }
  });

  test('Scenario 8: Post-commit coordinator or cache sync failure preserves idempotency doc and replays safely', async () => {
    const stores = buildStores();
    const srv = await startHttpTestServer(stores);
    try {
      const admin = await performFourLayerLogin(srv.baseUrl, stores.securityStore, 'MC2627110001', '8101352105');
      const targetApp = stores.erpStore.applications.find(
        (a) => !stores.erpStore.payments.some((p) => p.applicationNo === a.applicationNo) && a.status !== 'Completed'
      );
      assert.ok(targetApp);
      const key = 'sl054-scen8-postcommit-fail';

      // Inject temporary fault when Stage 4 finalizes coordinator to FULL_SUCCESS (AFTER idempCommitHooks persisted COMMITTED)
      let failOnce = true;
      db.docWriteHook = (col, _id, data) => {
        if (
          failOnce &&
          col === 'crossDomainOperations' &&
          data.state === 'FULL_SUCCESS'
        ) {
          failOnce = false;
          throw new Error('Injected transient Stage 4 coordinator finalization fault');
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
          amount: 110,
          counterCode: 'COUNTER-2',
        }),
      });
      assert.equal(r1.status, 503);
      const r1Body = (await r1.json()) as { data?: { durableCommit?: boolean; rolledBack?: boolean; requiresReconciliation?: boolean } };
      assert.equal(r1Body.data?.durableCommit, true);
      assert.equal(r1Body.data?.rolledBack, false);
      assert.equal(r1Body.data?.requiresReconciliation, true);

      db.docWriteHook = null;
      const idempDoc = db.getDocData('idempotencyKeys', `erp:payments:create__${key}`);
      assert.ok(idempDoc, 'Idempotency record MUST NOT be deleted after post-commit fault');
      assert.equal(idempDoc?.status, 'COMMITTED');

      // Replay hits COMMITTED resultSnapshot without creating a duplicate payment
      const beforeCount = stores.erpStore.payments.length;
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
          amount: 110,
          counterCode: 'COUNTER-2',
        }),
      });
      assert.equal(r2.status, 200);
      assert.equal(r2.headers.get('x-idempotent-replay'), '1');
      assert.equal(stores.erpStore.payments.length, beforeCount);
    } finally {
      await srv.close();
    }
  });

  test('Scenario 9 & 10: Concurrent payments & refunds with DIFFERENT idempotency keys are blocked by uniqueRefs / terminal state guards', async () => {
    const stores = buildStores();
    const srv = await startHttpTestServer(stores);
    try {
      const admin = await performFourLayerLogin(srv.baseUrl, stores.securityStore, 'MC2627110001', '8101352105');
      const targetApp = stores.erpStore.applications.find(
        (a) => !stores.erpStore.payments.some((p) => p.applicationNo === a.applicationNo) && a.status !== 'Completed'
      );
      assert.ok(targetApp);

      // Scenario 9A: Two concurrent UPI payments with SAME upiReference but DIFFERENT Idempotency-Keys -> single payment created
      const beforeUpiPayments = stores.erpStore.payments.length;
      const [u1, u2] = await Promise.all([
        fetch(`${srv.baseUrl}/api/erp/payments`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: toCookieHeader(admin.cookies),
            'X-CSRF-Token': admin.cookies.mun_csrf,
            'Idempotency-Key': 'diff-key-upi-A',
          },
          body: JSON.stringify({
            applicationNo: targetApp.applicationNo,
            paymentMethod: 'UPI',
            upiReference: 'UTR-SL054-998877',
            amount: 50,
            counterCode: 'COUNTER-2',
          }),
        }),
        fetch(`${srv.baseUrl}/api/erp/payments`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: toCookieHeader(admin.cookies),
            'X-CSRF-Token': admin.cookies.mun_csrf,
            'Idempotency-Key': 'diff-key-upi-B',
          },
          body: JSON.stringify({
            applicationNo: targetApp.applicationNo,
            paymentMethod: 'UPI',
            upiReference: 'UTR-SL054-998877',
            amount: 50,
            counterCode: 'COUNTER-2',
          }),
        }),
      ]);
      const upiStatuses = [u1.status, u2.status].sort((a, b) => a - b);
      assert.deepEqual(upiStatuses, [201, 409]);
      assert.equal(stores.erpStore.payments.length, beforeUpiPayments + 1);

      // Scenario 9B: Concurrent Cash payments with same clientTxnRef and DIFFERENT Idempotency-Keys -> single payment created
      const [c1, c2] = await Promise.all([
        fetch(`${srv.baseUrl}/api/erp/payments`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: toCookieHeader(admin.cookies),
            'X-CSRF-Token': admin.cookies.mun_csrf,
            'Idempotency-Key': 'diff-key-cash-A',
          },
          body: JSON.stringify({
            applicationNo: targetApp.applicationNo,
            paymentMethod: 'Cash',
            clientTxnRef: 'EXT-CASH-REF-001',
            amount: 50,
            counterCode: 'COUNTER-2',
          }),
        }),
        fetch(`${srv.baseUrl}/api/erp/payments`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: toCookieHeader(admin.cookies),
            'X-CSRF-Token': admin.cookies.mun_csrf,
            'Idempotency-Key': 'diff-key-cash-B',
          },
          body: JSON.stringify({
            applicationNo: targetApp.applicationNo,
            paymentMethod: 'Cash',
            clientTxnRef: 'EXT-CASH-REF-001',
            amount: 50,
            counterCode: 'COUNTER-2',
          }),
        }),
      ]);
      assert.deepEqual([c1.status, c2.status].sort((a, b) => a - b), [201, 409]);
      assert.equal(stores.erpStore.payments.length, beforeUpiPayments + 2);
      const createdCash = ((await (c1.status === 201 ? c1 : c2).json()) as { data: { transactionId: string } }).data;

      // Scenario 10A: Concurrent refund initiation with DIFFERENT Idempotency-Keys & full remaining balance -> single refund only
      const beforeRefunds = stores.erpStore.refunds.length;
      const [rf1, rf2] = await Promise.all([
        fetch(`${srv.baseUrl}/api/erp/refunds`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: toCookieHeader(admin.cookies),
            'X-CSRF-Token': admin.cookies.mun_csrf,
            'Idempotency-Key': 'diff-key-refund-A',
          },
          body: JSON.stringify({
            applicationNo: targetApp.applicationNo,
            originalTransactionId: createdCash.transactionId,
            refundType: 'Full',
            refundAmount: 50,
            refundMethod: 'Cash',
            refundReason: 'Duplicate check test',
            clientTxnRef: 'EXT-RF-001',
          }),
        }),
        fetch(`${srv.baseUrl}/api/erp/refunds`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: toCookieHeader(admin.cookies),
            'X-CSRF-Token': admin.cookies.mun_csrf,
            'Idempotency-Key': 'diff-key-refund-B',
          },
          body: JSON.stringify({
            applicationNo: targetApp.applicationNo,
            originalTransactionId: createdCash.transactionId,
            refundType: 'Full',
            refundAmount: 50,
            refundMethod: 'Cash',
            refundReason: 'Duplicate check test',
            clientTxnRef: 'EXT-RF-001',
          }),
        }),
      ]);
      assert.deepEqual([rf1.status, rf2.status].sort((a, b) => a - b), [201, 409]);
      assert.equal(stores.erpStore.refunds.length, beforeRefunds + 1);

      // Scenario 10B: Pending refund rejected -> subsequent Process with DIFFERENT key blocked 409
      const cash2Res = await fetch(`${srv.baseUrl}/api/erp/payments`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: toCookieHeader(admin.cookies),
          'X-CSRF-Token': admin.cookies.mun_csrf,
        },
        body: JSON.stringify({
          applicationNo: targetApp.applicationNo,
          paymentMethod: 'Cash',
          amount: 40,
          counterCode: 'COUNTER-2',
        }),
      });
      assert.equal(cash2Res.status, 201);
      const cash2 = ((await cash2Res.json()) as { data: { transactionId: string } }).data;
      const pendingRefund = {
        id: stores.erpStore.nextNumericId('refund'),
        refundId: 'MCRF-SL054-PEND-1',
        applicationNo: targetApp.applicationNo,
        customerId: targetApp.customerId,
        originalTransactionId: cash2.transactionId,
        refundType: 'Full' as const,
        refundAmount: 40,
        refundMethod: 'Cash' as const,
        refundReason: 'Pending refund terminal test',
        status: 'Pending' as const,
        requestedBy: 'MC2627110002',
        approvedBy: null,
        processedBy: null,
        transactionRef: 'RF-PEND-1',
        remarks: 'Pending',
        createdAt: new Date().toISOString(),
        processedAt: null,
      };
      stores.erpStore.refunds.unshift(pendingRefund);

      const rejRes = await fetch(`${srv.baseUrl}/api/erp/refunds/${pendingRefund.refundId}/process`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: toCookieHeader(admin.cookies),
          'X-CSRF-Token': admin.cookies.mun_csrf,
          'Idempotency-Key': 'proc-reject-1',
        },
        body: JSON.stringify({ decision: 'Rejected', remarks: 'Invalid claim' }),
      });
      assert.equal(rejRes.status, 200);

      const procAfterReject = await fetch(`${srv.baseUrl}/api/erp/refunds/${pendingRefund.refundId}/process`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: toCookieHeader(admin.cookies),
          'X-CSRF-Token': admin.cookies.mun_csrf,
          'Idempotency-Key': 'proc-after-reject-diff-key',
        },
        body: JSON.stringify({ decision: 'Processed', remarks: 'Retry override attempt' }),
      });
      assert.equal(procAfterReject.status, 409, 'Rejected refund must NEVER transition to Processed on retry');
    } finally {
      await srv.close();
    }
  });

  test('Scenario 11 & 12: Concurrent voucher reversal, payroll run, franchise settle, supplier bill, & voucher approval with DIFFERENT keys -> single execution', async () => {
    const stores = buildStores();
    const srv = await startHttpTestServer(stores);
    try {
      const admin = await performFourLayerLogin(srv.baseUrl, stores.securityStore, 'MC2627110001', '8101352105');
      const manager = await performFourLayerLogin(srv.baseUrl, stores.securityStore, 'MC2627110002', 'Manager@2026!');

      // Manager creates high-value voucher -> Pending_Approval
      const createVRes = await fetch(`${srv.baseUrl}/api/finance/vouchers`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: toCookieHeader(manager.cookies),
          'X-CSRF-Token': manager.cookies.mun_csrf,
        },
        body: JSON.stringify({
          voucherDate: '2026-11-16',
          voucherType: 'Expense',
          narration: 'Concurrent Approval & Reversal Test',
          lines: [
            { accountCode: '6030', debitAmount: 6500, creditAmount: 0 },
            { accountCode: '1010', debitAmount: 0, creditAmount: 6500 },
          ],
        }),
      });
      assert.equal(createVRes.status, 201);
      const pendingV = ((await createVRes.json()) as { data: { voucherNo: string } }).data;

      // Scenario 12D: Concurrent voucher approvals with DIFFERENT keys -> single approval only
      const [ap1, ap2] = await Promise.all([
        fetch(`${srv.baseUrl}/api/finance/vouchers/${pendingV.voucherNo}/approve`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: toCookieHeader(admin.cookies),
            'X-CSRF-Token': admin.cookies.mun_csrf,
            'Idempotency-Key': 'diff-key-approve-A',
          },
          body: JSON.stringify({}),
        }),
        fetch(`${srv.baseUrl}/api/finance/vouchers/${pendingV.voucherNo}/approve`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: toCookieHeader(admin.cookies),
            'X-CSRF-Token': admin.cookies.mun_csrf,
            'Idempotency-Key': 'diff-key-approve-B',
          },
          body: JSON.stringify({}),
        }),
      ]);
      const apStatuses = [ap1.status, ap2.status].sort((a, b) => a - b);
      assert.equal(apStatuses[0], 200);
      assert.ok(apStatuses[1] === 400 || apStatuses[1] === 409);

      // Scenario 11: Concurrent voucher reversals with DIFFERENT keys -> single reversal voucher created
      const beforeReversals = stores.financeStore.vouchers.length;
      const [rev1, rev2] = await Promise.all([
        fetch(`${srv.baseUrl}/api/finance/vouchers/${pendingV.voucherNo}/reverse`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: toCookieHeader(admin.cookies),
            'X-CSRF-Token': admin.cookies.mun_csrf,
            'Idempotency-Key': 'diff-key-rev-A',
          },
          body: JSON.stringify({ reason: 'Double reversal race 1' }),
        }),
        fetch(`${srv.baseUrl}/api/finance/vouchers/${pendingV.voucherNo}/reverse`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: toCookieHeader(admin.cookies),
            'X-CSRF-Token': admin.cookies.mun_csrf,
            'Idempotency-Key': 'diff-key-rev-B',
          },
          body: JSON.stringify({ reason: 'Double reversal race 2' }),
        }),
      ]);
      const revStatuses = [rev1.status, rev2.status].sort((a, b) => a - b);
      assert.equal(revStatuses[0], 200);
      assert.ok(revStatuses[1] === 400 || revStatuses[1] === 409);
      assert.equal(stores.financeStore.vouchers.length, beforeReversals + 1);

      // Scenario 12A: Concurrent Payroll Runs for same month with DIFFERENT keys -> single payroll only
      const beforePayrolls = stores.financeStore.payrollRuns.length;
      const [py1, py2] = await Promise.all([
        fetch(`${srv.baseUrl}/api/finance/payroll/run`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: toCookieHeader(admin.cookies),
            'X-CSRF-Token': admin.cookies.mun_csrf,
            'Idempotency-Key': 'diff-key-pay-A',
          },
          body: JSON.stringify({ monthCode: '2026-12' }),
        }),
        fetch(`${srv.baseUrl}/api/finance/payroll/run`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: toCookieHeader(admin.cookies),
            'X-CSRF-Token': admin.cookies.mun_csrf,
            'Idempotency-Key': 'diff-key-pay-B',
          },
          body: JSON.stringify({ monthCode: '2026-12' }),
        }),
      ]);
      const pyStatuses = [py1.status, py2.status].sort((a, b) => a - b);
      assert.equal(pyStatuses[0], 201);
      assert.ok(pyStatuses[1] === 400 || pyStatuses[1] === 409);
      assert.equal(stores.financeStore.payrollRuns.length, beforePayrolls + 1);

      // Scenario 12B: Concurrent Franchise Settlements for full balance with DIFFERENT keys -> single settlement
      if (stores.financeStore.franchises.length === 0) {
        stores.financeStore.franchises.push({
          franchiseCode: 'FRN-SL054-01',
          partnerName: 'Synthetic Franchise Partner',
          location: 'Domkal',
          royaltyPct: 10,
          monthlyGrossRevenue: 15000,
          royaltyPayableOrReceivable: 1500,
          settledYtd: 0,
          status: 'Pending Settlement',
        });
      }
      const franchise = stores.financeStore.franchises[0];
      assert.ok(franchise && franchise.royaltyPayableOrReceivable > 0);
      const dueAmt = franchise.royaltyPayableOrReceivable;
      const [fr1, fr2] = await Promise.all([
        fetch(`${srv.baseUrl}/api/finance/franchises/${franchise.franchiseCode}/settle`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: toCookieHeader(admin.cookies),
            'X-CSRF-Token': admin.cookies.mun_csrf,
            'Idempotency-Key': 'diff-key-fran-A',
          },
          body: JSON.stringify({ amount: dueAmt, clientTxnRef: 'FRAN-TXN-1' }),
        }),
        fetch(`${srv.baseUrl}/api/finance/franchises/${franchise.franchiseCode}/settle`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: toCookieHeader(admin.cookies),
            'X-CSRF-Token': admin.cookies.mun_csrf,
            'Idempotency-Key': 'diff-key-fran-B',
          },
          body: JSON.stringify({ amount: dueAmt, clientTxnRef: 'FRAN-TXN-1' }),
        }),
      ]);
      const frStatuses = [fr1.status, fr2.status].sort((a, b) => a - b);
      assert.equal(frStatuses[0], 200);
      assert.ok(frStatuses[1] === 400 || frStatuses[1] === 409);
      assert.equal(franchise.royaltyPayableOrReceivable, 0);

      // Scenario 12C: Concurrent Supplier Bills with same supplierInvoiceNo & DIFFERENT keys -> single bill
      const beforeBills = stores.financeStore.supplierBills.length;
      const [sb1, sb2] = await Promise.all([
        fetch(`${srv.baseUrl}/api/finance/supplier-bills`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: toCookieHeader(admin.cookies),
            'X-CSRF-Token': admin.cookies.mun_csrf,
            'Idempotency-Key': 'diff-key-sb-A',
          },
          body: JSON.stringify({
            supplierId: 'SUP-001',
            supplierInvoiceNo: 'INV-SUP-SL054-88',
            subtotal: 500,
            gstAmount: 90,
            tdsRatePct: 2,
          }),
        }),
        fetch(`${srv.baseUrl}/api/finance/supplier-bills`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: toCookieHeader(admin.cookies),
            'X-CSRF-Token': admin.cookies.mun_csrf,
            'Idempotency-Key': 'diff-key-sb-B',
          },
          body: JSON.stringify({
            supplierId: 'SUP-001',
            supplierInvoiceNo: 'INV-SUP-SL054-88',
            subtotal: 500,
            gstAmount: 90,
            tdsRatePct: 2,
          }),
        }),
      ]);
      assert.deepEqual([sb1.status, sb2.status].sort((a, b) => a - b), [201, 409]);
      assert.equal(stores.financeStore.supplierBills.length, beforeBills + 1);
    } finally {
      await srv.close();
    }
  });

  test('Scenario 13: Zero unredacted Aadhaar/PAN/passwords/OTP/TOTP/secrets + safe pruning of expired keys', async () => {
    const rawSensitivePayload = {
      aadhaarNumber: '987654321098',
      panNumber: 'ABCDE1234F',
      password: 'UltraSecretPassword!',
      totpSecret: 'JBSWY3DPEHPK3PXP',
      otpCode: '654321',
      notes: 'Customer Aadhaar 987654321098 and PAN ABCDE1234F bearer Bearer eyJhbGciOi.payload.sig',
      amount: 500,
    };
    const redacted = redactPiiAndSecretsDeep(rawSensitivePayload);
    const serialized = JSON.stringify(redacted);
    assert.ok(!serialized.includes('987654321098'), 'Aadhaar must never appear unredacted');
    assert.ok(!serialized.includes('ABCDE1234F'), 'PAN must never appear unredacted');
    assert.ok(!serialized.includes('UltraSecretPassword!'), 'Password must never appear unredacted');
    assert.ok(!serialized.includes('JBSWY3DPEHPK3PXP'), 'TOTP secret must never appear unredacted');
    assert.ok(!serialized.includes('654321'), 'OTP must never appear unredacted');
    assert.ok(!serialized.includes('eyJhbGciOi.payload.sig'), 'JWT must never appear unredacted');
    assert.equal((redacted as Record<string, unknown>).amount, 500);

    // Seed expired idempotency records: prunable vs unsafe
    const pastIso = new Date(Date.now() - 86_400_000).toISOString();
    const futureIso = new Date(Date.now() + 86_400_000).toISOString();

    db.seedDoc('idempotencyKeys', 'k_exp_committed', { status: 'COMMITTED', expiresAt: pastIso });
    db.seedDoc('idempotencyKeys', 'k_exp_failed_pre', { status: 'FAILED_BEFORE_COMMIT', expiresAt: pastIso });
    db.seedDoc('idempotencyKeys', 'k_exp_recovered', { status: 'RECOVERED', expiresAt: pastIso });
    db.seedDoc('idempotencyKeys', 'k_exp_partial', { status: 'PARTIAL_COMMIT', expiresAt: pastIso });
    db.seedDoc('idempotencyKeys', 'k_exp_uncertain', { status: 'COMMIT_STATUS_UNCERTAIN', expiresAt: pastIso });
    db.seedDoc('idempotencyKeys', 'k_exp_reconcile', { status: 'NEEDS_RECONCILIATION', expiresAt: pastIso });
    db.seedDoc('idempotencyKeys', 'k_exp_inflight', { status: 'IN_PROGRESS', expiresAt: pastIso });
    db.seedDoc('idempotencyKeys', 'k_exp_rec_inprog', { status: 'RECOVERY_IN_PROGRESS', expiresAt: pastIso });
    db.seedDoc('idempotencyKeys', 'k_active_committed', { status: 'COMMITTED', expiresAt: futureIso });

    const pruneRes = await pruneExpiredIdempotencyRecords(db as unknown as Firestore, {
      nowMs: Date.now(),
      maxDeletes: 100,
    });
    assert.equal(pruneRes.prunedCount, 3, 'Only expired safe COMMITTED/FAILED_BEFORE_COMMIT/RECOVERED records pruned');
    assert.equal(pruneRes.preservedUnsafeCount, 5, 'All 5 unsafe expired records preserved');

    assert.equal(db.getDocData('idempotencyKeys', 'k_exp_committed'), undefined);
    assert.equal(db.getDocData('idempotencyKeys', 'k_exp_failed_pre'), undefined);
    assert.equal(db.getDocData('idempotencyKeys', 'k_exp_recovered'), undefined);

    assert.ok(db.getDocData('idempotencyKeys', 'k_exp_partial'));
    assert.ok(db.getDocData('idempotencyKeys', 'k_exp_uncertain'));
    assert.ok(db.getDocData('idempotencyKeys', 'k_exp_reconcile'));
    assert.ok(db.getDocData('idempotencyKeys', 'k_exp_inflight'));
    assert.ok(db.getDocData('idempotencyKeys', 'k_exp_rec_inprog'));
    assert.ok(db.getDocData('idempotencyKeys', 'k_active_committed'));
  });
});
