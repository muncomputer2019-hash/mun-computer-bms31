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
import { seedTestFixtures } from '../server/testFixtures';
import {
  FirestorePersistenceError,
  setFirestoreTestAdapter,
} from '../server/firebaseAdminDb';
import {
  claimIdempotencyKey,
  commitDomainToFirestore,
  hydrateAllStoresFromFirestore,
  isStoreHydratedFromCloud,
  upsertEntityWithRevision,
  type StoreBundle,
} from '../server/firestoreRepo';
import { CscStore } from '../server/cscStore';
import { AnnapurnaStore } from '../server/annapurnaStore';
import { ReportStore } from '../server/reports/reportStore';
import { Phase08Store } from '../server/phase08/phase08Store';
import { QaStore } from '../server/phase09/qaStore';
import { performFourLayerLogin } from './testAuthHelper';

type PlainDoc = Record<string, unknown>;

interface WhereFilter {
  field: string;
  op: string;
  value: unknown;
}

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
  public readonly docs: MockDocSnapshot[];

  constructor(docs: MockDocSnapshot[]) {
    this.docs = docs;
  }

  get empty(): boolean {
    return this.docs.length === 0;
  }

  get size(): number {
    return this.docs.length;
  }

  forEach(cb: (doc: MockDocSnapshot) => void): void {
    for (const d of this.docs) {
      cb(d);
    }
  }
}

class MockDocRef {
  constructor(
    private readonly db: MockFirestore,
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
    this.db.updateDoc(this.collectionName, this.id, data);
  }

  async delete(): Promise<void> {
    this.db.deleteDoc(this.collectionName, this.id);
  }
}

class MockQuery {
  constructor(
    private readonly db: MockFirestore,
    private readonly collectionName: string,
    private readonly filters: WhereFilter[] = [],
    private readonly limitCount?: number
  ) {}

  doc(id: string): MockDocRef {
    return new MockDocRef(this.db, this.collectionName, id);
  }

  where(field: string, op: string, value: unknown): MockQuery {
    return new MockQuery(
      this.db,
      this.collectionName,
      [...this.filters, { field, op, value }],
      this.limitCount
    );
  }

  limit(n: number): MockQuery {
    return new MockQuery(this.db, this.collectionName, this.filters, n);
  }

  orderBy(_field: string, _dir: 'asc' | 'desc' = 'asc'): MockQuery {
    return this;
  }

  async get(): Promise<MockQuerySnapshot> {
    return this.db.queryCollection(this.collectionName, this.filters, this.limitCount);
  }
}

class MockWriteBatch {
  private readonly ops: Array<
    | { kind: 'set'; ref: MockDocRef; data: PlainDoc; merge?: boolean }
    | { kind: 'update'; ref: MockDocRef; data: PlainDoc }
    | { kind: 'delete'; ref: MockDocRef }
  > = [];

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

  constructor(private readonly db: MockFirestore) {}
}

class MockFirestore {
  private readonly store = new Map<string, Map<string, PlainDoc>>();
  public readonly failNextWriteCols = new Map<string, number>();
  public readonly failNextReadCols = new Map<string, number>();
  public readonly persistentFailReadCols = new Set<string>();
  public readonly writtenCollectionsLog: string[] = [];
  private txTail: Promise<unknown> = Promise.resolve();

  private getColMap(col: string): Map<string, PlainDoc> {
    let map = this.store.get(col);
    if (!map) {
      map = new Map<string, PlainDoc>();
      this.store.set(col, map);
    }
    return map;
  }

  seed(col: string, id: string, data: PlainDoc): void {
    this.getColMap(col).set(id, structuredClone(data));
  }

  getDocRaw(col: string, id: string): PlainDoc | undefined {
    const d = this.store.get(col)?.get(id);
    return d ? structuredClone(d) : undefined;
  }

  listDocsRaw(col: string): Array<{ id: string; data: PlainDoc }> {
    const map = this.store.get(col);
    if (!map) return [];
    return Array.from(map.entries()).map(([id, data]) => ({ id, data: structuredClone(data) }));
  }

  private maybeThrowReadFault(col: string): void {
    if (this.persistentFailReadCols.has(col)) {
      throw new Error(`14 UNAVAILABLE: simulated persistent read failure on ${col}`);
    }
    const count = this.failNextReadCols.get(col) ?? 0;
    if (count > 0) {
      if (count <= 1) this.failNextReadCols.delete(col);
      else this.failNextReadCols.set(col, count - 1);
      throw new Error(`14 UNAVAILABLE: simulated transient read failure on ${col}`);
    }
  }

  private maybeThrowWriteFault(col: string): void {
    const count = this.failNextWriteCols.get(col) ?? 0;
    if (count > 0) {
      if (count <= 1) this.failNextWriteCols.delete(col);
      else this.failNextWriteCols.set(col, count - 1);
      throw new Error(`14 UNAVAILABLE: simulated transient write failure on ${col}`);
    }
  }

  collection(colName: string): MockQuery {
    return new MockQuery(this, colName);
  }

  doc(path: string): MockDocRef {
    const [colName, id] = path.split('/');
    return new MockDocRef(this, colName, id);
  }

  readDoc(col: string, id: string): MockDocSnapshot {
    this.maybeThrowReadFault(col);
    return new MockDocSnapshot(id, this.store.get(col)?.get(id));
  }

  queryCollection(col: string, filters: WhereFilter[], limitCount?: number): MockQuerySnapshot {
    this.maybeThrowReadFault(col);
    const map = this.store.get(col);
    if (!map) return new MockQuerySnapshot([]);
    const matched: MockDocSnapshot[] = [];
    for (const [id, data] of map.entries()) {
      const ok = filters.every((f) => {
        const val = data[f.field];
        if (f.op === '==') return val === f.value;
        if (f.op === '!=') return val !== f.value;
        if (f.op === 'in' && Array.isArray(f.value)) return f.value.includes(val);
        return true;
      });
      if (ok) {
        matched.push(new MockDocSnapshot(id, structuredClone(data)));
        if (typeof limitCount === 'number' && matched.length >= limitCount) break;
      }
    }
    return new MockQuerySnapshot(matched);
  }

  writeDoc(col: string, id: string, data: PlainDoc, opts?: { merge?: boolean }): void {
    this.maybeThrowWriteFault(col);
    this.writtenCollectionsLog.push(col);
    const map = this.getColMap(col);
    const clean = structuredClone(data);
    if (opts?.merge && map.has(id)) {
      map.set(id, { ...map.get(id)!, ...clean });
    } else {
      map.set(id, clean);
    }
  }

  updateDoc(col: string, id: string, data: PlainDoc): void {
    this.maybeThrowWriteFault(col);
    this.writtenCollectionsLog.push(col);
    const map = this.getColMap(col);
    if (!map.has(id)) {
      throw new Error(`NOT_FOUND: ${col}/${id} does not exist`);
    }
    map.set(id, { ...map.get(id)!, ...structuredClone(data) });
  }

  deleteDoc(col: string, id: string): void {
    this.maybeThrowWriteFault(col);
    this.writtenCollectionsLog.push(col);
    this.store.get(col)?.delete(id);
  }

  batch(): MockWriteBatch {
    return new MockWriteBatch(this);
  }

  applyBatch(
    ops: Array<
      | { kind: 'set'; ref: MockDocRef; data: PlainDoc; merge?: boolean }
      | { kind: 'update'; ref: MockDocRef; data: PlainDoc }
      | { kind: 'delete'; ref: MockDocRef }
    >
  ): void {
    // Check faults across all touched collections before mutating state (atomic batch)
    for (const op of ops) {
      this.maybeThrowWriteFault(op.ref.collectionName);
    }
    for (const op of ops) {
      this.writtenCollectionsLog.push(op.ref.collectionName);
      const map = this.getColMap(op.ref.collectionName);
      if (op.kind === 'delete') {
        map.delete(op.ref.id);
      } else if (op.kind === 'update') {
        if (!map.has(op.ref.id)) {
          throw new Error(`NOT_FOUND: ${op.ref.path}`);
        }
        map.set(op.ref.id, { ...map.get(op.ref.id)!, ...op.data });
      } else if (op.merge && map.has(op.ref.id)) {
        map.set(op.ref.id, { ...map.get(op.ref.id)!, ...op.data });
      } else {
        map.set(op.ref.id, structuredClone(op.data));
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
      const staged: Array<
        | { kind: 'set'; ref: MockDocRef; data: PlainDoc; merge?: boolean }
        | { kind: 'update'; ref: MockDocRef; data: PlainDoc }
        | { kind: 'delete'; ref: MockDocRef }
      > = [];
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

interface HttpResult {
  status: number;
  body: any;
}

async function apiReq(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  cookies: Record<string, string> = {},
  extraHeaders: Record<string, string> = {}
): Promise<HttpResult> {
  const cookieHeader = Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      ...(cookies.mun_csrf ? { 'X-CSRF-Token': cookies.mun_csrf } : {}),
      ...extraHeaders,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
}

function createServerWithMockDb(mockDb: MockFirestore, opts?: { skipSeed?: boolean }) {
  setFirestoreTestAdapter(mockDb as unknown as Firestore);
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const financeStore = new FinanceStore(securityStore, phase03Store, erpStore);
  if (!opts?.skipSeed) {
    seedTestFixtures({ phase03Store, erpStore, financeStore });
  }
  const app = createApp(securityStore, {
    enableRateLimit: false,
    phase03Store,
    erpStore,
    financeStore,
  });
  const server = http.createServer(app);
  return { server, securityStore, phase03Store, erpStore, financeStore };
}

describe('Phase 12 Part 1: Firestore Data Integrity & Duplicate Prevention', () => {
  afterEach(() => {
    setFirestoreTestAdapter(null);
  });

  test('Scenario 1: Concurrent updates to same customer & application record serialize safely with monotonic _rev', async () => {
    const mockDb = new MockFirestore();
    const { server, securityStore, erpStore } = createServerWithMockDb(mockDb);
    await new Promise<void>((r) => server.listen(0, r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const admin = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105');

      const custCreate = await apiReq(
        baseUrl,
        'POST',
        '/api/erp/customers',
        {
          fullName: 'Concurrent Target Customer',
          mobile: '9832110001',
          village: 'Mamudpur',
          district: 'Murshidabad',
          pinCode: '742406',
        },
        admin.cookies,
        { 'Idempotency-Key': 'idem-s1-cust-create' }
      );
      assert.equal(custCreate.status, 201);
      const custId = custCreate.body.data.customerId as string;
      const initialCloudCust = mockDb.getDocRaw('erp_customers', custId);
      assert.equal(initialCloudCust?._rev, 1);

      // Concurrent customer profile updates
      const [updA, updB] = await Promise.all([
        apiReq(
          baseUrl,
          'PUT',
          `/api/erp/customers/${custId}`,
          { postOffice: 'Juginda-A' },
          admin.cookies
        ),
        apiReq(
          baseUrl,
          'PUT',
          `/api/erp/customers/${custId}`,
          { policeStation: 'Domkal-B' },
          admin.cookies
        ),
      ]);
      assert.equal(updA.status, 200);
      assert.equal(updB.status, 200);
      const finalCloudCust = mockDb.getDocRaw('erp_customers', custId);
      assert.equal(finalCloudCust?._rev, 3);
      assert.equal(finalCloudCust?.postOffice, 'Juginda-A');
      assert.equal(finalCloudCust?.policeStation, 'Domkal-B');

      // Concurrent identical status transition on Pending Office application MCA-2026-27-000002
      const targetApp = erpStore.applications.find((a) => a.status === 'Pending Office');
      assert.ok(targetApp, 'Expected Pending Office fixture application');
      const [st1, st2] = await Promise.all([
        apiReq(
          baseUrl,
          'POST',
          `/api/erp/applications/${targetApp.applicationNo}/status`,
          { nextStatus: 'Processing', reason: 'Concurrent op 1' },
          admin.cookies
        ),
        apiReq(
          baseUrl,
          'POST',
          `/api/erp/applications/${targetApp.applicationNo}/status`,
          { nextStatus: 'Processing', reason: 'Concurrent op 2' },
          admin.cookies
        ),
      ]);
      const statuses = [st1.status, st2.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 422]);
      assert.equal(targetApp.status, 'Processing');
      const cloudApp = mockDb.getDocRaw('applications', targetApp.applicationNo);
      assert.equal(cloudApp?.status, 'Processing');
      assert.equal(
        targetApp.statusHistory.filter((h) => h.newStatus === 'Processing').length,
        1
      );
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  test('Scenario 2: Simultaneous customer creation & idempotent retry prevent duplicates', async () => {
    const mockDb = new MockFirestore();
    const { server, securityStore, erpStore } = createServerWithMockDb(mockDb);
    await new Promise<void>((r) => server.listen(0, r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const admin = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105');

      // A: Simultaneous creation with SAME mobile & DIFFERENT idempotency keys
      const [r1, r2] = await Promise.all([
        apiReq(
          baseUrl,
          'POST',
          '/api/erp/customers',
          {
            fullName: 'Race Customer Mobile',
            mobile: '9832220001',
            village: 'Domkal',
          },
          admin.cookies,
          { 'Idempotency-Key': 'idem-cust-diff-1' }
        ),
        apiReq(
          baseUrl,
          'POST',
          '/api/erp/customers',
          {
            fullName: 'Race Customer Mobile',
            mobile: '9832220001',
            village: 'Domkal',
          },
          admin.cookies,
          { 'Idempotency-Key': 'idem-cust-diff-2' }
        ),
      ]);
      const codePair = [r1.status, r2.status].sort((a, b) => a - b);
      assert.deepEqual(codePair, [201, 409]);
      const matches = erpStore.customers.filter((c) => c.mobile === '9832220001');
      assert.equal(matches.length, 1);

      // B: Sequential & concurrent idempotent retry with SAME Idempotency-Key
      const first = await apiReq(
        baseUrl,
        'POST',
        '/api/erp/customers',
        {
          fullName: 'Idempotent Customer',
          mobile: '9832220002',
          village: 'Juginda',
        },
        admin.cookies,
        { 'Idempotency-Key': 'idem-cust-same-key-99' }
      );
      assert.equal(first.status, 201);
      const createdId = first.body.data.customerId as string;

      const replay = await apiReq(
        baseUrl,
        'POST',
        '/api/erp/customers',
        {
          fullName: 'Idempotent Customer',
          mobile: '9832220002',
          village: 'Juginda',
        },
        admin.cookies,
        { 'Idempotency-Key': 'idem-cust-same-key-99' }
      );
      assert.equal(replay.status, 200);
      assert.equal(replay.body.data.customerId, createdId);
      assert.equal(erpStore.customers.filter((c) => c.mobile === '9832220002').length, 1);

      // Verify concurrent identical-key claims via claimIdempotencyKey directly against Firestore tx
      let execCount = 0;
      const [cA, cB] = await Promise.allSettled([
        claimIdempotencyKey('test:cust', 'same-tx-key', 'MC2627110001', async () => {
          execCount += 1;
          await new Promise((r) => setTimeout(r, 25));
          return { id: 'MCC-TX-1' };
        }),
        claimIdempotencyKey('test:cust', 'same-tx-key', 'MC2627110001', async () => {
          execCount += 1;
          return { id: 'MCC-TX-2' };
        }),
      ]);
      assert.equal(execCount, 1);
      assert.equal(cA.status, 'fulfilled');
      assert.equal(cB.status, 'rejected');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  test('Scenario 3: Duplicate payment submission (idempotency replay, concurrent double-pay, duplicate UPI ref)', async () => {
    const mockDb = new MockFirestore();
    const { server, securityStore, erpStore, financeStore } = createServerWithMockDb(mockDb);
    await new Promise<void>((r) => server.listen(0, r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const admin = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105');

      const unpaidApp = erpStore.applications.find(
        (a) =>
          !erpStore.payments.some((p) => p.applicationNo === a.applicationNo) &&
          a.status !== 'Completed'
      );
      assert.ok(unpaidApp, 'Expected unpaid fixture application');
      const netAmount = unpaidApp.serviceSnapshot.customerChargeSnapshot;
      const initialPaymentsCount = erpStore.payments.length;
      const initialVoucherCount = financeStore.vouchers.length;

      // Sub-test A: Sequential retry with identical Idempotency-Key returns same receipt/invoice & posts 1 GL voucher
      const pay1 = await apiReq(
        baseUrl,
        'POST',
        '/api/erp/payments',
        {
          applicationNo: unpaidApp.applicationNo,
          amount: netAmount,
          paymentMethod: 'Cash',
          paymentType: 'Full',
          notes: 'Full payment settlement',
        },
        admin.cookies,
        { 'Idempotency-Key': 'idem-pay-full-001' }
      );
      assert.equal(pay1.status, 201);
      const txnId = pay1.body.data.transactionId as string;
      const receiptNo = pay1.body.data.receiptNo as string;
      const invoiceNo = pay1.body.data.invoiceNo as string;
      assert.ok(receiptNo);
      assert.ok(invoiceNo);

      const payReplay = await apiReq(
        baseUrl,
        'POST',
        '/api/erp/payments',
        {
          applicationNo: unpaidApp.applicationNo,
          amount: netAmount,
          paymentMethod: 'Cash',
          paymentType: 'Full',
          notes: 'Full payment settlement',
        },
        admin.cookies,
        { 'Idempotency-Key': 'idem-pay-full-001' }
      );
      assert.equal(payReplay.status, 200);
      assert.equal(payReplay.body.data.transactionId, txnId);
      assert.equal(payReplay.body.data.receiptNo, receiptNo);
      assert.equal(payReplay.body.data.invoiceNo, invoiceNo);
      assert.equal(erpStore.payments.length, initialPaymentsCount + 1);
      assert.equal(financeStore.vouchers.length, initialVoucherCount + 1);

      // Verify committed docs in MockFirestore
      assert.ok(mockDb.getDocRaw('payments', txnId));
      assert.ok(mockDb.getDocRaw('receipts', receiptNo));
      assert.ok(mockDb.getDocRaw('invoices', invoiceNo));

      // Sub-test B: Simultaneous full payments with DIFFERENT keys on another unpaid app
      const unpaidApp2 = erpStore.applications.find(
        (a) =>
          a.applicationNo !== unpaidApp.applicationNo &&
          !erpStore.payments.some((p) => p.applicationNo === a.applicationNo) &&
          a.status !== 'Completed'
      );
      assert.ok(unpaidApp2, 'Expected second unpaid fixture application');
      const amt2 = unpaidApp2.serviceSnapshot.customerChargeSnapshot;

      const [simA, simB] = await Promise.all([
        apiReq(
          baseUrl,
          'POST',
          '/api/erp/payments',
          { applicationNo: unpaidApp2.applicationNo, amount: amt2, paymentMethod: 'Cash' },
          admin.cookies,
          { 'Idempotency-Key': 'idem-pay-race-a' }
        ),
        apiReq(
          baseUrl,
          'POST',
          '/api/erp/payments',
          { applicationNo: unpaidApp2.applicationNo, amount: amt2, paymentMethod: 'Cash' },
          admin.cookies,
          { 'Idempotency-Key': 'idem-pay-race-b' }
        ),
      ]);
      assert.deepEqual([simA.status, simB.status].sort((a, b) => a - b), [201, 422]);

      // Sub-test C: Duplicate UPI reference blocked (409)
      const unpaidApp3 = erpStore.applications.find(
        (a) =>
          a.applicationNo !== unpaidApp.applicationNo &&
          a.applicationNo !== unpaidApp2.applicationNo &&
          !erpStore.payments.some((p) => p.applicationNo === a.applicationNo) &&
          a.status !== 'Completed'
      );
      assert.ok(unpaidApp3, 'Expected third unpaid fixture application');
      const amt3 = Math.round(unpaidApp3.serviceSnapshot.customerChargeSnapshot / 2);

      const upi1 = await apiReq(
        baseUrl,
        'POST',
        '/api/erp/payments',
        {
          applicationNo: unpaidApp3.applicationNo,
          amount: amt3,
          paymentMethod: 'UPI',
          upiReference: 'UPI-REF-UNIQUE-777',
        },
        admin.cookies,
        { 'Idempotency-Key': 'idem-upi-1' }
      );
      assert.equal(upi1.status, 201);

      const upiDup = await apiReq(
        baseUrl,
        'POST',
        '/api/erp/payments',
        {
          applicationNo: unpaidApp3.applicationNo,
          amount: amt3,
          paymentMethod: 'UPI',
          upiReference: 'UPI-REF-UNIQUE-777',
        },
        admin.cookies,
        { 'Idempotency-Key': 'idem-upi-2' }
      );
      assert.equal(upiDup.status, 409);
      assert.equal(erpStore.payments.filter((p) => p.upiReference === 'UPI-REF-UNIQUE-777').length, 1);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  test('Scenario 4: Duplicate refund submission & duplicate refund processing blocked atomically', async () => {
    const mockDb = new MockFirestore();
    const { server, securityStore, erpStore, financeStore } = createServerWithMockDb(mockDb);
    await new Promise<void>((r) => server.listen(0, r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const admin = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105');
      const manager = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110002', 'Manager@2026!');

      const paidPayments = erpStore.payments.filter((p) => p.verificationStatus === 'Confirmed');
      assert.ok(paidPayments.length >= 2, 'Expected at least 2 confirmed seeded payments');
      const targetPay1 = paidPayments[0];
      const targetPay2 = paidPayments[1];

      // Sub-test A: Simultaneous full refunds on targetPay1 with different keys -> only 1 succeeds (201), 2nd rejected (422)
      const [rf1, rf2] = await Promise.all([
        apiReq(
          baseUrl,
          'POST',
          '/api/erp/refunds',
          {
            applicationNo: targetPay1.applicationNo,
            originalTransactionId: targetPay1.transactionId,
            refundType: 'Full',
            refundAmount: targetPay1.amount,
            refundMethod: 'Cash',
            refundReason: 'Customer cancelled before processing',
          },
          admin.cookies,
          { 'Idempotency-Key': 'idem-rf-race-1' }
        ),
        apiReq(
          baseUrl,
          'POST',
          '/api/erp/refunds',
          {
            applicationNo: targetPay1.applicationNo,
            originalTransactionId: targetPay1.transactionId,
            refundType: 'Full',
            refundAmount: targetPay1.amount,
            refundMethod: 'Cash',
            refundReason: 'Customer cancelled before processing',
          },
          admin.cookies,
          { 'Idempotency-Key': 'idem-rf-race-2' }
        ),
      ]);
      assert.deepEqual([rf1.status, rf2.status].sort((a, b) => a - b), [201, 422]);
      const createdRf1 = rf1.status === 201 ? rf1.body.data : rf2.body.data;
      assert.equal(
        erpStore.refunds.filter((r) => r.originalTransactionId === targetPay1.transactionId).length,
        1
      );

      // Idempotent retry on createdRf1 with same key replays 200 without duplicate GL voucher
      const vouchersBeforeReplay = financeStore.vouchers.length;
      const rfReplay = await apiReq(
        baseUrl,
        'POST',
        '/api/erp/refunds',
        {
          applicationNo: targetPay1.applicationNo,
          originalTransactionId: targetPay1.transactionId,
          refundType: 'Full',
          refundAmount: targetPay1.amount,
          refundMethod: 'Cash',
          refundReason: 'Customer cancelled before processing',
        },
        admin.cookies,
        {
          'Idempotency-Key':
            rf1.status === 201 ? 'idem-rf-race-1' : 'idem-rf-race-2',
        }
      );
      assert.equal(rfReplay.status, 200);
      assert.equal(rfReplay.body.data.refundId, createdRf1.refundId);
      assert.equal(financeStore.vouchers.length, vouchersBeforeReplay);

      // Sub-test B: Pending refund submitted by Manager, then simultaneous Admin /process calls -> only 1 processes
      const pendingReq = await apiReq(
        baseUrl,
        'POST',
        '/api/erp/refunds',
        {
          applicationNo: targetPay2.applicationNo,
          originalTransactionId: targetPay2.transactionId,
          refundType: 'Partial',
          refundAmount: 100,
          refundMethod: 'Cash',
          refundReason: 'Service scope reduced',
        },
        manager.cookies,
        { 'Idempotency-Key': 'idem-rf-pending-mgr' }
      );
      assert.equal(pendingReq.status, 201);
      assert.equal(pendingReq.body.data.status, 'Pending');
      const pendingRefundId = pendingReq.body.data.refundId as string;
      const vouchersBeforeProcess = financeStore.vouchers.length;

      const [proc1, proc2] = await Promise.all([
        apiReq(
          baseUrl,
          'POST',
          `/api/erp/refunds/${pendingRefundId}/process`,
          { decision: 'Processed', remarks: 'Approved once' },
          admin.cookies,
          { 'Idempotency-Key': 'idem-rf-proc-1' }
        ),
        apiReq(
          baseUrl,
          'POST',
          `/api/erp/refunds/${pendingRefundId}/process`,
          { decision: 'Processed', remarks: 'Approved duplicate' },
          admin.cookies,
          { 'Idempotency-Key': 'idem-rf-proc-2' }
        ),
      ]);
      assert.deepEqual([proc1.status, proc2.status].sort((a, b) => a - b), [200, 409]);
      assert.equal(financeStore.vouchers.length, vouchersBeforeProcess + 1);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  test('Scenario 5: Network failure rolls back in-memory & idempotency state; safe retry succeeds cleanly', async () => {
    const mockDb = new MockFirestore();
    const { server, securityStore, erpStore, financeStore, phase03Store } = createServerWithMockDb(mockDb);
    await new Promise<void>((r) => server.listen(0, r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const admin = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105');

      const targetApp = erpStore.applications.find(
        (a) =>
          !erpStore.payments.some((p) => p.applicationNo === a.applicationNo) &&
          a.status !== 'Completed'
      );
      assert.ok(targetApp, 'Expected unpaid fixture application');
      const payAmt = targetApp.serviceSnapshot.customerChargeSnapshot;
      const initialPaymentsCount = erpStore.payments.length;
      const initialVouchersCount = financeStore.vouchers.length;
      const initialDocSeq = structuredClone(phase03Store.docSequence.exportState());

      // Inject network failure on `payments` Firestore write
      mockDb.failNextWriteCols.set('payments', 1);

      const failedPay = await apiReq(
        baseUrl,
        'POST',
        '/api/erp/payments',
        {
          applicationNo: targetApp.applicationNo,
          amount: payAmt,
          paymentMethod: 'Cash',
          notes: 'Network failure simulation',
        },
        admin.cookies,
        { 'Idempotency-Key': 'idem-net-retry-777' }
      );
      assert.equal(failedPay.status, 503);
      assert.equal(erpStore.payments.length, initialPaymentsCount);
      assert.equal(financeStore.vouchers.length, initialVouchersCount);
      assert.deepEqual(phase03Store.docSequence.exportState(), initialDocSeq);
      const failedIdempDoc = mockDb.getDocRaw('idempotencyKeys', 'erp:payments:create__idem-net-retry-777');
      assert.equal(
        failedIdempDoc?.status,
        'FAILED_BEFORE_COMMIT',
        'Pre-commit failure must retain non-destructive FAILED_BEFORE_COMMIT idempotency state'
      );
      assert.equal(failedIdempDoc?.durableCommit, false);
      assert.equal(failedPay.body?.meta?.operation?.state, 'FAILED_BEFORE_COMMIT');
      assert.equal(failedPay.body?.meta?.operation?.rolledBack, true);

      // Retry same payload with the exact same Idempotency-Key once network recovers
      const recoveredPay = await apiReq(
        baseUrl,
        'POST',
        '/api/erp/payments',
        {
          applicationNo: targetApp.applicationNo,
          amount: payAmt,
          paymentMethod: 'Cash',
          notes: 'Network failure simulation',
        },
        admin.cookies,
        { 'Idempotency-Key': 'idem-net-retry-777' }
      );
      assert.equal(recoveredPay.status, 201);
      assert.equal(erpStore.payments.length, initialPaymentsCount + 1);
      assert.equal(financeStore.vouchers.length, initialVouchersCount + 1);
      const idempDoc = mockDb.getDocRaw('idempotencyKeys', 'erp:payments:create__idem-net-retry-777');
      assert.equal(idempDoc?.status, 'COMMITTED');

      const thirdRetry = await apiReq(
        baseUrl,
        'POST',
        '/api/erp/payments',
        {
          applicationNo: targetApp.applicationNo,
          amount: payAmt,
          paymentMethod: 'Cash',
          notes: 'Network failure simulation',
        },
        admin.cookies,
        { 'Idempotency-Key': 'idem-net-retry-777' }
      );
      assert.equal(thirdRetry.status, 200);
      assert.equal(thirdRetry.body.data.transactionId, recoveredPay.body.data.transactionId);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  test('Scenario 6: Cold-start hydration failure aborts cleanly with 503 and never overwrites existing cloud data', async () => {
    const mockDb = new MockFirestore();
    const existingCloudApp = {
      applicationNo: 'MCA-CLOUD-EXIST-001',
      customerId: 'MCC-CLOUD-001',
      status: 'Completed',
      _rev: 5,
    };
    mockDb.seed('applications', 'MCA-CLOUD-EXIST-001', existingCloudApp);
    // Persistent read failure on 'applications' simulates incomplete cold-start hydration
    mockDb.persistentFailReadCols.add('applications');

    const { server, securityStore, phase03Store, erpStore, financeStore } = createServerWithMockDb(
      mockDb,
      { skipSeed: true }
    );
    await new Promise<void>((r) => server.listen(0, r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const admin = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105', {
        preserveMustChangePassword: true,
      });

      // 1. Non-auth ERP route fails cleanly with 503 FIRESTORE_HYDRATION_FAILED
      const erpRes = await apiReq(baseUrl, 'GET', '/api/erp/customers', undefined, admin.cookies);
      assert.equal(erpRes.status, 503);
      assert.match(String(erpRes.body?.message || ''), /hydration/i);
      assert.deepEqual(erpRes.body?.errors?.code, ['FIRESTORE_HYDRATION_FAILED']);

      // 2. Auth/security mutation executes while coldHydrationStatus !== 'ready', must NOT wipe/overwrite non-security collections
      mockDb.writtenCollectionsLog.length = 0;
      const logoutRes = await apiReq(baseUrl, 'POST', '/api/auth/logout', {}, admin.cookies);
      assert.equal(logoutRes.status, 200);
      assert.equal(mockDb.writtenCollectionsLog.includes('applications'), false);
      assert.equal(mockDb.writtenCollectionsLog.includes('erp_customers'), false);
      assert.deepEqual(mockDb.getDocRaw('applications', 'MCA-CLOUD-EXIST-001'), existingCloudApp);

      // 3. Direct hydrateAllStoresFromFirestore check + domain commit guard check
      const reportStore = new ReportStore();
      const bundle: StoreBundle = {
        securityStore,
        phase03Store,
        erpStore,
        cscStore: new CscStore(),
        annapurnaStore: new AnnapurnaStore(),
        financeStore,
        reportStore,
        phase08Store: new Phase08Store(securityStore, phase03Store, erpStore, financeStore, reportStore),
        qaStore: new QaStore(),
      };
      await assert.rejects(
        () => hydrateAllStoresFromFirestore(bundle),
        (err: unknown) =>
          err instanceof FirestorePersistenceError && err.code === 'FIRESTORE_HYDRATION_FAILED'
      );
      assert.equal(isStoreHydratedFromCloud(bundle), false);
      // Unhydrated commitDomainToFirestore must NOT delete existing cloud doc 'MCA-CLOUD-EXIST-001'
      await commitDomainToFirestore('erp', bundle);
      assert.deepEqual(mockDb.getDocRaw('applications', 'MCA-CLOUD-EXIST-001'), existingCloudApp);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  test('Scenario 7: Revision conflict handling (stale _rev / If-Match returns 409; valid revision succeeds)', async () => {
    const mockDb = new MockFirestore();
    const { server, securityStore } = createServerWithMockDb(mockDb);
    await new Promise<void>((r) => server.listen(0, r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const admin = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105');

      const created = await apiReq(
        baseUrl,
        'POST',
        '/api/erp/customers',
        {
          fullName: 'Revision Check Client',
          mobile: '9832330001',
          village: 'InitialVillage',
        },
        admin.cookies,
        { 'Idempotency-Key': 'idem-rev-create-1' }
      );
      assert.equal(created.status, 201);
      const custId = created.body.data.customerId as string;
      assert.equal(mockDb.getDocRaw('erp_customers', custId)?._rev, 1);

      // Valid update with expectedRev: 1 -> advances to _rev: 2
      const validUpd1 = await apiReq(
        baseUrl,
        'PUT',
        `/api/erp/customers/${custId}`,
        { village: 'UpdatedVillageV2', expectedRev: 1 },
        admin.cookies
      );
      assert.equal(validUpd1.status, 200);
      assert.equal(validUpd1.body.data.village, 'UpdatedVillageV2');
      assert.equal(mockDb.getDocRaw('erp_customers', custId)?._rev, 2);

      // Stale update with expectedRev: 1 -> 409 REVISION_CONFLICT, memory & Firestore preserved at V2 / _rev 2
      const staleUpdBody = await apiReq(
        baseUrl,
        'PUT',
        `/api/erp/customers/${custId}`,
        { village: 'StaleOverwriteAttempt', expectedRev: 1 },
        admin.cookies
      );
      assert.equal(staleUpdBody.status, 409);
      assert.match(String(staleUpdBody.body?.message || ''), /conflict|revision/i);
      assert.equal(mockDb.getDocRaw('erp_customers', custId)?.village, 'UpdatedVillageV2');
      assert.equal(mockDb.getDocRaw('erp_customers', custId)?._rev, 2);

      // Stale update via If-Match header -> 409 REVISION_CONFLICT
      const staleIfMatch = await apiReq(
        baseUrl,
        'PUT',
        `/api/erp/customers/${custId}`,
        { village: 'StaleIfMatchAttempt' },
        admin.cookies,
        { 'If-Match': '"1"' }
      );
      assert.equal(staleIfMatch.status, 409);
      assert.equal(mockDb.getDocRaw('erp_customers', custId)?.village, 'UpdatedVillageV2');

      // Retry with current revision (If-Match: "2") succeeds -> _rev: 3
      const retryCurrent = await apiReq(
        baseUrl,
        'PUT',
        `/api/erp/customers/${custId}`,
        { village: 'CleanVillageV3' },
        admin.cookies,
        { 'If-Match': '"2"' }
      );
      assert.equal(retryCurrent.status, 200);
      assert.equal(mockDb.getDocRaw('erp_customers', custId)?.village, 'CleanVillageV3');
      assert.equal(mockDb.getDocRaw('erp_customers', custId)?._rev, 3);

      // Direct Firestore transaction race on upsertEntityWithRevision
      await upsertEntityWithRevision('erp_customers', custId, {
        customerId: custId,
        village: 'TxV4',
      }, { expectedRev: 3 });
      assert.equal(mockDb.getDocRaw('erp_customers', custId)?._rev, 4);

      await assert.rejects(
        () =>
          upsertEntityWithRevision(
            'erp_customers',
            custId,
            { customerId: custId, village: 'StaleTxAttempt' },
            { expectedRev: 3, strictRevision: true }
          ),
        (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'REVISION_CONFLICT'
      );
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
