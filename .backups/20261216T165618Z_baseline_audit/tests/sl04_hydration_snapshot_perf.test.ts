import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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
  DEFAULT_COLLECTION_PAGE_SIZE,
  captureDomainSnapshots,
  commitDomainToFirestore,
  commitDomainsSequentially,
  fastCloneSnapshotValue,
  hydrateAllStoresFromFirestore,
  hydrateLazyGroupFromFirestore,
  isLazyGroupHydrated,
  orderDomainsCausally,
  readCollectionDocsPaginated,
  restoreDomainSnapshots,
  type RepoDomain,
  type StoreBundle,
} from '../server/firestoreRepo.js';

interface MockDoc {
  id: string;
  data: Record<string, unknown>;
}

class PaginatedMockFirestore {
  private readonly cols = new Map<string, Map<string, Record<string, unknown>>>();
  public readonly collectionReadCounts = new Map<string, number>();
  public readonly writeCalls: Array<{ kind: 'set' | 'delete'; col: string; id: string }> = [];
  public failCollection?: string;
  public injectDuplicateAtPage?: { col: string; docId: string };
  public stallCursorOnCol?: string;
  public readDelayMs = 0;
  public supportPagination = true;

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

  private bumpRead(col: string): void {
    this.collectionReadCounts.set(col, (this.collectionReadCounts.get(col) ?? 0) + 1);
  }

  private toSnap(docs: MockDoc[]) {
    const wrapped = docs.map((d) => ({
      id: d.id,
      exists: true,
      ref: { path: `mock/${d.id}`, id: d.id },
      data: () => structuredClone(d.data),
    }));
    return {
      docs: wrapped,
      empty: wrapped.length === 0,
      size: wrapped.length,
      forEach: (cb: (doc: (typeof wrapped)[number]) => void) => {
        for (const item of wrapped) cb(item);
      },
    };
  }

  private sortedDocs(col: string): MockDoc[] {
    return Array.from(this.getCol(col).entries())
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([id, data]) => ({ id, data }));
  }

  public collection(colName: string) {
    const self = this;
    const executeQuery = async (opts: {
      cursorId?: string;
      limitN?: number;
      ordered?: boolean;
    }) => {
      self.bumpRead(colName);
      if (self.readDelayMs > 0) {
        await new Promise((r) => setTimeout(r, self.readDelayMs));
      }
      if (self.failCollection === colName) {
        throw new Error(`simulated Firestore read failure on ${colName}`);
      }
      if (self.stallCursorOnCol === colName && opts.limitN) {
        const all = self.sortedDocs(colName);
        return self.toSnap(all.slice(0, opts.limitN));
      }

      let docs = self.sortedDocs(colName);
      if (opts.cursorId !== undefined) {
        const idx = docs.findIndex((d) => d.id === opts.cursorId);
        if (self.injectDuplicateAtPage?.col === colName && self.injectDuplicateAtPage.docId === opts.cursorId && idx >= 0) {
          docs = docs.slice(idx);
        } else {
          docs = idx >= 0 ? docs.slice(idx + 1) : [];
        }
      }
      if (typeof opts.limitN === 'number') {
        docs = docs.slice(0, opts.limitN);
      }
      return self.toSnap(docs);
    };

    const makeQuery = (state: { cursorId?: string; limitN?: number; ordered?: boolean }) => {
      const q: Record<string, unknown> = {
        get: () => executeQuery(state),
      };
      if (self.supportPagination) {
        q.orderBy = (_field: string) => makeQuery({ ...state, ordered: true });
        q.startAfter = (cursor: unknown) => {
          const cursorId =
            typeof cursor === 'string'
              ? cursor
              : cursor && typeof cursor === 'object' && 'id' in cursor
                ? String((cursor as { id: string }).id)
                : undefined;
          return makeQuery({ ...state, cursorId });
        };
        q.limit = (n: number) => makeQuery({ ...state, limitN: n });
      }
      return q;
    };

    const colObj: Record<string, unknown> = {
      ...makeQuery({}),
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
    return colObj;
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

function createBundle(mockDb: PaginatedMockFirestore): StoreBundle {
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

function makeCustomerDoc(index: number) {
  const cid = `MCC-2026-27-${String(index).padStart(6, '0')}`;
  return {
    id: index,
    customerId: cid,
    referenceNo: `MCR-2026-27-${String(index).padStart(6, '0')}`,
    fullName: `SL04 Customer ${index}`,
    fatherOrHusbandName: 'Parent Name',
    dob: '1992-05-15',
    gender: 'MALE',
    mobile: `90000${String(index).padStart(5, '0')}`,
    address: 'Main Road',
    village: 'TestVillage',
    postOffice: 'TestPO',
    policeStation: 'TestPS',
    district: 'TestDistrict',
    state: 'West Bengal',
    pinCode: '700001',
    photoDataUrl: `data:image/jpeg;base64,${'A'.repeat(2048)}_${index}`,
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z',
  };
}

test('SL-04 A: cold-start hydration loads all eager collections and fails closed on read error', async () => {
  const mockDb = new PaginatedMockFirestore();
  mockDb.setDocRaw('erp_customers', 'MCC-2026-27-000001', makeCustomerDoc(1));
  mockDb.setDocRaw('payments', 'PAY-0001', {
    id: 1,
    paymentId: 'PAY-0001',
    customerId: 'MCC-2026-27-000001',
    amountPaid: 500,
    paymentMode: 'CASH',
    status: 'PAID',
    createdAt: '2026-08-01T00:00:00.000Z',
  });
  mockDb.setDocRaw('receipts', 'RCP-0001', {
    receiptNo: 'RCP-0001',
    paymentId: 'PAY-0001',
    customerId: 'MCC-2026-27-000001',
    amount: 500,
    createdAt: '2026-08-01T00:00:00.000Z',
  });
  mockDb.setDocRaw('invoices', 'INV-0001', {
    invoiceNo: 'INV-0001',
    customerId: 'MCC-2026-27-000001',
    amount: 500,
    createdAt: '2026-08-01T00:00:00.000Z',
  });
  // Deferred archive collection must NOT be read when includeDeferredArchives: false
  mockDb.setDocRaw('qaBugs', 'BUG-0001', { bugId: 'BUG-0001', title: 'Deferred Bug' });

  const bundle = createBundle(mockDb);
  const ok = await hydrateAllStoresFromFirestore(bundle, { includeDeferredArchives: false });
  assert.equal(ok, true);
  assert.equal(bundle.erpStore.customers.length, 1);
  assert.equal(bundle.erpStore.payments.length, 1);
  assert.equal(mockDb.collectionReadCounts.get('qaBugs') ?? 0, 0, 'deferred qaBugs must not be read on cold start');
  assert.equal(isLazyGroupHydrated(bundle, 'qa_registry'), false);

  // Read failure must abort hydration closed
  const failingDb = new PaginatedMockFirestore();
  failingDb.setDocRaw('erp_customers', 'MCC-2026-27-000001', makeCustomerDoc(1));
  failingDb.failCollection = 'payments';
  const failBundle = createBundle(failingDb);
  await assert.rejects(
    () => hydrateAllStoresFromFirestore(failBundle, { includeDeferredArchives: false }),
    (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'FIRESTORE_HYDRATION_FAILED'
  );
  assert.equal(failBundle.erpStore.customers.length, 0, 'aborted hydration must not expose partial customers');
});

test('SL-04 B: customer Base64 photos, payments, receipts, and invoices stay visible with zero orphan deletes or false rewrites', async () => {
  const mockDb = new PaginatedMockFirestore();
  const cust = makeCustomerDoc(1);
  mockDb.setDocRaw('erp_customers', cust.customerId, cust);
  mockDb.setDocRaw('payments', 'PAY-0001', {
    id: 1,
    paymentId: 'PAY-0001',
    applicationId: 'APP-0001',
    customerId: cust.customerId,
    amountPaid: 250,
    paymentMode: 'UPI',
    status: 'PAID',
    createdAt: '2026-08-01T00:00:00.000Z',
  });
  mockDb.setDocRaw('applications', 'APP-0001', {
    id: 1,
    applicationId: 'APP-0001',
    customerId: cust.customerId,
    serviceCode: 'SVC-01',
    status: 'SUBMITTED',
    createdAt: '2026-08-01T00:00:00.000Z',
  });
  mockDb.setDocRaw('receipts', 'RCP-LEGACY-ORPHAN', {
    receiptNo: 'RCP-LEGACY-ORPHAN',
    customerId: cust.customerId,
    amount: 250,
    createdAt: '2026-08-01T00:00:00.000Z',
  });
  mockDb.setDocRaw('invoices', 'INV-LEGACY-ORPHAN', {
    invoiceNo: 'INV-LEGACY-ORPHAN',
    customerId: cust.customerId,
    amount: 250,
    createdAt: '2026-08-01T00:00:00.000Z',
  });

  const bundle = createBundle(mockDb);
  await hydrateAllStoresFromFirestore(bundle, { includeDeferredArchives: false });

  assert.equal(bundle.erpStore.customers.length, 1);
  assert.equal(bundle.erpStore.customers[0].photoDataUrl, cust.photoDataUrl);
  assert.equal(bundle.erpStore.payments.length, 1);
  assert.equal(bundle.erpStore.applications.length, 1);

  // Commit erp with no new receipts/invoices — legacy orphan receipt & invoice MUST NOT be deleted
  await commitDomainToFirestore('erp', bundle);
  const deletedReceipts = mockDb.writeCalls.filter(
    (w) => w.kind === 'delete' && (w.col === 'receipts' || w.col === 'invoices')
  );
  assert.equal(deletedReceipts.length, 0, 'legacy receipts/invoices must never be auto-deleted');
  assert.ok(mockDb.getDocRaw('receipts', 'RCP-LEGACY-ORPHAN'));
  assert.ok(mockDb.getDocRaw('invoices', 'INV-LEGACY-ORPHAN'));
});

test('SL-04 C: concurrent lazy hydration requests deduplicate to a single read wave and recover after failure', async () => {
  const mockDb = new PaginatedMockFirestore();
  mockDb.readDelayMs = 20;
  mockDb.setDocRaw('qaBugs', 'BUG-1', { bugId: 'BUG-1', title: 'Concurrent Bug' });

  const bundle = createBundle(mockDb);
  await hydrateAllStoresFromFirestore(bundle, { includeDeferredArchives: false });

  const results = await Promise.all([
    hydrateLazyGroupFromFirestore(bundle, 'qa_registry'),
    hydrateLazyGroupFromFirestore(bundle, 'qa_registry'),
    hydrateLazyGroupFromFirestore(bundle, 'qa_registry'),
    hydrateLazyGroupFromFirestore(bundle, 'qa_registry'),
    hydrateLazyGroupFromFirestore(bundle, 'qa_registry'),
  ]);
  assert.deepEqual(results, [true, true, true, true, true]);
  assert.equal(mockDb.collectionReadCounts.get('qaBugs'), 1, 'concurrent callers must share one in-flight read');
  assert.equal(isLazyGroupHydrated(bundle, 'qa_registry'), true);
  assert.equal(bundle.qaStore.bugs.length, 1);

  // Failure path: resets in-flight promise, does not mark hydrated, retry succeeds
  const failDb = new PaginatedMockFirestore();
  failDb.readDelayMs = 10;
  failDb.failCollection = 'qaBugs';
  const failBundle = createBundle(failDb);
  await hydrateAllStoresFromFirestore(failBundle, { includeDeferredArchives: false });

  const settled = await Promise.allSettled([
    hydrateLazyGroupFromFirestore(failBundle, 'qa_registry'),
    hydrateLazyGroupFromFirestore(failBundle, 'qa_registry'),
  ]);
  assert.equal(settled[0].status, 'rejected');
  assert.equal(settled[1].status, 'rejected');
  assert.equal(isLazyGroupHydrated(failBundle, 'qa_registry'), false);

  failDb.failCollection = undefined;
  failDb.setDocRaw('qaBugs', 'BUG-RETRY', { bugId: 'BUG-RETRY', title: 'Recovered' });
  const retryOk = await hydrateLazyGroupFromFirestore(failBundle, 'qa_registry');
  assert.equal(retryOk, true);
  assert.equal(isLazyGroupHydrated(failBundle, 'qa_registry'), true);
  assert.equal(failBundle.qaStore.bugs.length, 1);
});

test('SL-04 D: cursor pagination reads 1,250 docs cleanly, deduplicates overlap, catches stalls, falls back for simple mocks, and lazy hydration never truncates at 500', async () => {
  assert.equal(DEFAULT_COLLECTION_PAGE_SIZE, 500);

  // 1) 1,250 docs across 3 pages of 500
  const mockDb = new PaginatedMockFirestore();
  for (let i = 1; i <= 1250; i++) {
    mockDb.setDocRaw('large_col', `DOC-${String(i).padStart(5, '0')}`, { idx: i });
  }
  const paged = await readCollectionDocsPaginated(mockDb.asFirestore(), 'large_col');
  assert.equal(paged.usedPagination, true);
  assert.equal(paged.pagesRead, 3);
  assert.equal(paged.docs.length, 1250);
  assert.equal(paged.deduplicatedCount, 0);
  assert.equal(paged.docs[0].id, 'DOC-00001');
  assert.equal(paged.docs[1249].id, 'DOC-01250');

  // 2) Duplicate cursor doc on page boundary is deduplicated without dropping docs
  const dupDb = new PaginatedMockFirestore();
  for (let i = 1; i <= 620; i++) {
    dupDb.setDocRaw('dup_col', `DOC-${String(i).padStart(5, '0')}`, { idx: i });
  }
  dupDb.injectDuplicateAtPage = { col: 'dup_col', docId: 'DOC-00500' };
  const dupRes = await readCollectionDocsPaginated(dupDb.asFirestore(), 'dup_col');
  assert.equal(dupRes.docs.length, 620);
  assert.equal(dupRes.deduplicatedCount, 1);
  assert.equal(new Set(dupRes.docs.map((d) => d.id)).size, 620);

  // 3) Stalled cursor throws FIRESTORE_PAGINATION_STALLED instead of looping or omitting
  const stallDb = new PaginatedMockFirestore();
  for (let i = 1; i <= 600; i++) {
    stallDb.setDocRaw('stall_col', `DOC-${String(i).padStart(5, '0')}`, { idx: i });
  }
  stallDb.stallCursorOnCol = 'stall_col';
  await assert.rejects(
    () => readCollectionDocsPaginated(stallDb.asFirestore(), 'stall_col'),
    (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'FIRESTORE_PAGINATION_STALLED'
  );

  // 4) Fallback for simple mocks without orderBy/startAfter
  const simpleDb = new PaginatedMockFirestore();
  simpleDb.supportPagination = false;
  for (let i = 1; i <= 15; i++) {
    simpleDb.setDocRaw('simple_col', `S-${String(i).padStart(3, '0')}`, { idx: i });
  }
  const simpleRes = await readCollectionDocsPaginated(simpleDb.asFirestore(), 'simple_col');
  assert.equal(simpleRes.usedPagination, false);
  assert.equal(simpleRes.pagesRead, 1);
  assert.equal(simpleRes.docs.length, 15);

  // 5) Lazy hydration MUST NOT silently truncate collections >500 docs
  const lazyDb = new PaginatedMockFirestore();
  for (let i = 1; i <= 620; i++) {
    lazyDb.setDocRaw('qaBugs', `BUG-${String(i).padStart(5, '0')}`, {
      bugId: `BUG-${String(i).padStart(5, '0')}`,
      title: `Bug ${i}`,
    });
  }
  const lazyBundle = createBundle(lazyDb);
  await hydrateAllStoresFromFirestore(lazyBundle, { includeDeferredArchives: false });
  await hydrateLazyGroupFromFirestore(lazyBundle, 'qa_registry');
  assert.equal(lazyBundle.qaStore.bugs.length, 620, 'lazy hydration must load all 620 docs without 500-doc truncation');
});

test('SL-04 E: fastCloneSnapshotValue preserves types/circular refs/zero-copy strings and rollback restores store cleanly', async () => {
  const largePhoto = `data:image/jpeg;base64,${'B'.repeat(4096)}`;
  const nullProto = Object.create(null) as Record<string, unknown>;
  nullProto.k = 'v';
  const source: Record<string, unknown> = {
    photo: largePhoto,
    nested: { items: [1, { name: 'a' }], count: 2 },
    when: new Date('2026-08-01T12:34:56.789Z'),
    regex: /mun-\d+/gi,
    map: new Map<string, { v: number }>([['one', { v: 1 }]]),
    set: new Set<string>(['x', 'y']),
    bytes: new Uint8Array([1, 2, 3]),
    buf: Buffer.from('hello'),
    ab: new Uint8Array([9, 8, 7]).buffer,
    dv: new DataView(new Uint8Array([4, 5, 6]).buffer),
    nullProto,
  };
  (source.regex as RegExp).lastIndex = 3;
  source.self = source;

  const cloned = fastCloneSnapshotValue(source);
  assert.notEqual(cloned, source);
  assert.equal(cloned.self, cloned, 'circular reference must point to clone root');
  assert.equal(cloned.photo, largePhoto);
  assert.notEqual(cloned.nested, source.nested);
  assert.notEqual((cloned.nested as { items: unknown[] }).items, (source.nested as { items: unknown[] }).items);
  assert.equal((cloned.when as Date).getTime(), (source.when as Date).getTime());
  assert.notEqual(cloned.when, source.when);
  assert.equal((cloned.regex as RegExp).source, 'mun-\\d+');
  assert.equal((cloned.regex as RegExp).flags, 'gi');
  assert.equal((cloned.regex as RegExp).lastIndex, 3);
  assert.notEqual(cloned.map, source.map);
  assert.notEqual((cloned.map as Map<string, { v: number }>).get('one'), (source.map as Map<string, { v: number }>).get('one'));
  assert.notEqual(cloned.set, source.set);
  assert.deepEqual(Array.from(cloned.bytes as Uint8Array), [1, 2, 3]);
  (cloned.bytes as Uint8Array)[0] = 99;
  assert.equal((source.bytes as Uint8Array)[0], 1, 'TypedArray mutation must not leak');
  assert.equal((cloned.buf as Buffer).toString('utf8'), 'hello');
  (cloned.buf as Buffer)[0] = 88;
  assert.equal((source.buf as Buffer).toString('utf8'), 'hello', 'Buffer mutation must not leak');
  assert.equal(new Uint8Array(cloned.ab as ArrayBuffer)[0], 9);
  assert.equal((cloned.dv as DataView).getUint8(1), 5);
  assert.equal(Object.getPrototypeOf(cloned.nullProto), null);

  // Domain snapshot + rollback integrity
  const mockDb = new PaginatedMockFirestore();
  const bundle = createBundle(mockDb);
  const cust = makeCustomerDoc(1);
  bundle.erpStore.customers.push(cust as never);

  const preSnap = captureDomainSnapshots(['erp', 'phase08'], bundle);
  bundle.erpStore.customers[0].fullName = 'MUTATED NAME';
  bundle.erpStore.customers.push(makeCustomerDoc(2) as never);

  assert.equal(preSnap.erp?.customers[0].fullName, 'SL04 Customer 1');
  assert.equal(preSnap.erp?.customers.length, 1);

  restoreDomainSnapshots(bundle, preSnap);
  assert.equal(bundle.erpStore.customers.length, 1);
  assert.equal(bundle.erpStore.customers[0].fullName, 'SL04 Customer 1');
  assert.equal(bundle.erpStore.customers[0].photoDataUrl, cust.photoDataUrl);
});

test('SL-04 F: causal sequential multi-domain commits prevent overlap and halt before phase08 audit on failure', async () => {
  const ordered = orderDomainsCausally([
    'phase08',
    'erp',
    'phase08',
    'finance',
    'csc',
    'reports',
    'erp',
  ]);
  assert.deepEqual(ordered, ['finance', 'csc', 'erp', 'reports', 'phase08']);
  assert.deepEqual(orderDomainsCausally(['erp', 'all', 'phase08']), ['all']);

  const mockDb = new PaginatedMockFirestore();
  const bundle = createBundle(mockDb);
  const events: string[] = [];
  let activeCount = 0;
  let maxConcurrent = 0;

  const total = await commitDomainsSequentially(
    ['phase08', 'erp', 'finance', 'csc'],
    bundle,
    {
      committer: async (dom: RepoDomain) => {
        activeCount++;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        events.push(`start:${dom}`);
        await new Promise((r) => setTimeout(r, 5));
        events.push(`end:${dom}`);
        activeCount--;
        return 2;
      },
    }
  );
  assert.equal(total, 8);
  assert.equal(maxConcurrent, 1, 'domains must commit strictly sequentially');
  assert.deepEqual(events, [
    'start:finance',
    'end:finance',
    'start:csc',
    'end:csc',
    'start:erp',
    'end:erp',
    'start:phase08',
    'end:phase08',
  ]);

  // Failure in finance stops sequence before erp or phase08 commit
  const seenAfterFail: string[] = [];
  await assert.rejects(
    () =>
      commitDomainsSequentially(['phase08', 'erp', 'finance'], bundle, {
        committer: async (dom: RepoDomain) => {
          seenAfterFail.push(dom);
          if (dom === 'finance') {
            throw new Error('simulated finance commit failure');
          }
          return 1;
        },
      }),
    /simulated finance commit failure/i
  );
  assert.deepEqual(seenAfterFail, ['finance'], 'failure must halt sequential commits before erp/phase08');

  // Guard server/app.ts wiring
  const appSrc = fs.readFileSync(path.resolve('server/app.ts'), 'utf8');
  assert.match(appSrc, /await commitDomainsSequentially\(domains, storeBundle\);/);
  assert.doesNotMatch(appSrc, /maxDocsPerCollection:\s*500/);
});
