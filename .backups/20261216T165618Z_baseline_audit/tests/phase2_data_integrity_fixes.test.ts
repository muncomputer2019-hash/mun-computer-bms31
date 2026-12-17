import test, { describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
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
import { setFirestoreTestAdapter } from '../server/firebaseAdminDb';
import {
  captureDomainSnapshots,
  commitDomainToFirestore,
  getLastMultiBatchFailure,
  getQuarantinedCustomerDocs,
  hydrateAllStoresFromFirestore,
  listInterruptedBatchJournals,
  recoverInterruptedBatchJournals,
  restoreDomainSnapshots,
  type StoreBundle,
} from '../server/firestoreRepo';
import {
  classifyAndNormalizeCustomerDoc,
  compareCustomerFreshness,
  parseValidTimestampMs,
} from '../server/customerIntegrity';
import type { ErpCustomer } from '../server/erpTypes';
import type { CscCustomerExtended } from '../server/cscTypes';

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
    for (const d of this.docs) cb(d);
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

  constructor(private readonly db: MockFirestore) {}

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

class MockFirestore {
  private readonly store = new Map<string, Map<string, PlainDoc>>();
  public readonly failNextWriteCols = new Map<string, number>();
  public readonly batchCommitLog: Array<{ size: number; cols: string[] }> = [];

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
    return new MockDocSnapshot(id, this.store.get(col)?.get(id));
  }

  queryCollection(col: string, filters: WhereFilter[], limitCount?: number): MockQuerySnapshot {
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
    const map = this.getColMap(col);
    if (!map.has(id)) throw new Error(`NOT_FOUND: ${col}/${id}`);
    map.set(id, { ...map.get(id)!, ...structuredClone(data) });
  }

  deleteDoc(col: string, id: string): void {
    this.maybeThrowWriteFault(col);
    this.store.get(col)?.delete(id);
  }

  batch(): MockWriteBatch {
    return new MockWriteBatch(this);
  }

  async runTransaction<T>(
    fn: (tx: {
      get: (ref: MockDocRef) => Promise<MockDocSnapshot>;
      set: (ref: MockDocRef, data: PlainDoc, opts?: { merge?: boolean }) => void;
      update: (ref: MockDocRef, data: PlainDoc) => void;
      delete: (ref: MockDocRef) => void;
    }) => Promise<T>
  ): Promise<T> {
    const staged: Array<
      | { kind: 'set'; ref: MockDocRef; data: PlainDoc; merge?: boolean }
      | { kind: 'update'; ref: MockDocRef; data: PlainDoc }
      | { kind: 'delete'; ref: MockDocRef }
    > = [];
    const result = await fn({
      get: async (ref) => ref.get(),
      set: (ref, data, opts) => {
        staged.push({ kind: 'set', ref, data: structuredClone(data), merge: Boolean(opts?.merge) });
      },
      update: (ref, data) => {
        staged.push({ kind: 'update', ref, data: structuredClone(data) });
      },
      delete: (ref) => {
        staged.push({ kind: 'delete', ref });
      },
    });
    if (staged.length > 0) {
      this.applyBatch(staged);
    }
    return result;
  }

  applyBatch(
    ops: Array<
      | { kind: 'set'; ref: MockDocRef; data: PlainDoc; merge?: boolean }
      | { kind: 'update'; ref: MockDocRef; data: PlainDoc }
      | { kind: 'delete'; ref: MockDocRef }
    >
  ): void {
    // Check faults atomically before applying any op in this batch
    for (const op of ops) {
      this.maybeThrowWriteFault(op.ref.collectionName);
    }
    const colsSet = new Set<string>();
    for (const op of ops) {
      colsSet.add(op.ref.collectionName);
      const map = this.getColMap(op.ref.collectionName);
      if (op.kind === 'delete') {
        map.delete(op.ref.id);
      } else if (op.kind === 'update') {
        if (!map.has(op.ref.id)) throw new Error(`NOT_FOUND: ${op.ref.path}`);
        map.set(op.ref.id, { ...map.get(op.ref.id)!, ...op.data });
      } else if (op.merge && map.has(op.ref.id)) {
        map.set(op.ref.id, { ...map.get(op.ref.id)!, ...op.data });
      } else {
        map.set(op.ref.id, structuredClone(op.data));
      }
    }
    this.batchCommitLog.push({ size: ops.length, cols: Array.from(colsSet) });
  }
}

function createFreshBundle(mockDb?: MockFirestore): StoreBundle {
  if (mockDb) {
    setFirestoreTestAdapter(mockDb as unknown as Firestore);
  }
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

function makeErpCustomer(
  customerId: string,
  overrides: Partial<ErpCustomer> = {}
): ErpCustomer {
  const now = overrides.updatedAt || '2026-06-01T10:00:00.000Z';
  return {
    id: overrides.id ?? 1,
    customerId,
    referenceNo: overrides.referenceNo ?? `MCR-${customerId.replace(/^MCC-/, '')}`,
    fullName: overrides.fullName ?? `Customer ${customerId}`,
    fatherOrHusbandName: overrides.fatherOrHusbandName ?? 'Guardian Name',
    dob: overrides.dob ?? '1990-01-01',
    gender: overrides.gender ?? 'Male',
    mobile: overrides.mobile ?? '9832000001',
    whatsapp: overrides.whatsapp ?? '9832000001',
    email: overrides.email ?? '',
    village: overrides.village ?? 'Mamudpur',
    postOffice: overrides.postOffice ?? 'Juginda',
    policeStation: overrides.policeStation ?? 'Domkal',
    district: overrides.district ?? 'Murshidabad',
    country: overrides.country ?? 'India',
    pinCode: overrides.pinCode ?? '742406',
    presentAddress: overrides.presentAddress ?? 'Mamudpur, Domkal',
    permanentAddress: overrides.permanentAddress ?? 'Mamudpur, Domkal',
    sameAsPresent: overrides.sameAsPresent ?? true,
    segment: overrides.segment ?? 'Regular',
    crmTag: overrides.crmTag ?? 'Active',
    status: overrides.status ?? 'Active',
    verificationStatus: overrides.verificationStatus ?? 'Unverified',
    mobileOtpVerifiedAt: overrides.mobileOtpVerifiedAt ?? null,
    consents: overrides.consents ?? [],
    consentHistory: overrides.consentHistory ?? [],
    contactHistory: overrides.contactHistory ?? [],
    notesAndFollowUps: overrides.notesAndFollowUps ?? [],
    statusHistory: overrides.statusHistory ?? [],
    deletedAt: overrides.deletedAt ?? null,
    createdBy: overrides.createdBy ?? 'MC2627110001',
    createdAt: overrides.createdAt ?? now,
    updatedAt: now,
    ...overrides,
  };
}

function makeCscCustomer(
  customerId: string,
  overrides: Partial<CscCustomerExtended> = {}
): CscCustomerExtended {
  const now = overrides.updatedAt || '2026-06-01T10:00:00.000Z';
  return {
    id: overrides.id ?? customerId,
    customerId,
    customerCode: customerId,
    name: overrides.name ?? `CSC Customer ${customerId}`,
    mobile: overrides.mobile ?? '9832550001',
    altMobile: overrides.altMobile ?? '',
    email: overrides.email ?? '',
    address: overrides.address ?? 'Domkal Bazar',
    blockOrMunicipality: overrides.blockOrMunicipality ?? 'Domkal',
    district: overrides.district ?? 'Murshidabad',
    pinCode: overrides.pinCode ?? '742303',
    aadhaarMasked: overrides.aadhaarMasked ?? 'XXXX-XXXX-1234',
    accountStatus: overrides.accountStatus ?? 'Active',
    registrationDate: overrides.registrationDate ?? '2026-01-15',
    notes: overrides.notes ?? '',
    createdBy: overrides.createdBy ?? 'MC2627110001',
    createdAt: overrides.createdAt ?? now,
    updatedAt: now,
    ...overrides,
  };
}

describe('Phase 2 Data Integrity Critical Fixes Regression Suite', () => {
  afterEach(() => {
    setFirestoreTestAdapter(null);
  });

  test('Issue 1: Duplicate customerId conflict across customers & erp_customers preserves newer updatedAt & deterministic tie-breaking', async () => {
    const mockDb = new MockFirestore();

    // Case A: `customers` has newer ISO updatedAt than `erp_customers`
    mockDb.seed(
      'customers',
      'MCC-2026-27-000101',
      makeErpCustomer('MCC-2026-27-000101', {
        fullName: 'Newer Legacy Name',
        village: 'NewerVillage-LegacyCol',
        updatedAt: '2026-08-15T12:00:00.000Z',
        createdAt: '2026-01-01T00:00:00.000Z',
      }) as unknown as PlainDoc
    );
    mockDb.seed(
      'erp_customers',
      'MCC-2026-27-000101',
      makeErpCustomer('MCC-2026-27-000101', {
        fullName: 'Stale Erp Name',
        village: 'StaleVillage-ErpCol',
        updatedAt: '2026-05-01T08:00:00.000Z',
        createdAt: '2026-01-01T00:00:00.000Z',
      }) as unknown as PlainDoc
    );

    // Case B: `erp_customers` has newer Timestamp object than `customers`
    mockDb.seed(
      'customers',
      'MCC-2026-27-000102',
      makeErpCustomer('MCC-2026-27-000102', {
        fullName: 'Older Legacy Name',
        updatedAt: '2026-04-01T00:00:00.000Z',
      }) as unknown as PlainDoc
    );
    mockDb.seed('erp_customers', 'MCC-2026-27-000102', {
      ...(makeErpCustomer('MCC-2026-27-000102', {
        fullName: 'Newer Firestore Timestamp Name',
      }) as unknown as PlainDoc),
      updatedAt: { seconds: Math.floor(Date.parse('2026-09-01T00:00:00.000Z') / 1000), nanoseconds: 0 },
    });

    // Case C: `customers` has valid updatedAt, `erp_customers` has missing/invalid updatedAt -> valid wins
    mockDb.seed(
      'customers',
      'MCC-2026-27-000103',
      makeErpCustomer('MCC-2026-27-000103', {
        fullName: 'Valid Timestamp In Legacy',
        updatedAt: '2026-03-10T09:30:00.000Z',
      }) as unknown as PlainDoc
    );
    mockDb.seed('erp_customers', 'MCC-2026-27-000103', {
      ...(makeErpCustomer('MCC-2026-27-000103', {
        fullName: 'Corrupt Timestamp In Erp',
      }) as unknown as PlainDoc),
      updatedAt: 'not-a-valid-date',
    });

    // Case D: Equal updatedAt & equal createdAt -> canonical `erp_customers` wins deterministically
    mockDb.seed(
      'customers',
      'MCC-2026-27-000104',
      makeErpCustomer('MCC-2026-27-000104', {
        fullName: 'Tie Legacy',
        createdAt: '2026-02-01T00:00:00.000Z',
        updatedAt: '2026-07-01T00:00:00.000Z',
      }) as unknown as PlainDoc
    );
    mockDb.seed(
      'erp_customers',
      'MCC-2026-27-000104',
      makeErpCustomer('MCC-2026-27-000104', {
        fullName: 'Tie Canonical Erp',
        createdAt: '2026-02-01T00:00:00.000Z',
        updatedAt: '2026-07-01T00:00:00.000Z',
      }) as unknown as PlainDoc
    );

    // Case E: CSC extended customer (`CSC-CSC-CUST-0001`) + unrelated ERP customer (`MCC-2026-27-000105`) preserved independently
    mockDb.seed('erp_customers', 'CSC-CSC-CUST-0001', {
      ...(makeCscCustomer('CSC-CUST-0001', {
        name: 'CSC Extended Owned Customer',
        updatedAt: '2026-06-20T00:00:00.000Z',
      }) as unknown as PlainDoc),
      _cscExtended: true,
    });
    mockDb.seed(
      'erp_customers',
      'MCC-2026-27-000105',
      makeErpCustomer('MCC-2026-27-000105', {
        fullName: 'Unique ERP Only Customer',
        updatedAt: '2026-06-21T00:00:00.000Z',
      }) as unknown as PlainDoc
    );

    const bundle = createFreshBundle(mockDb);
    const hydrated = await hydrateAllStoresFromFirestore(bundle);
    assert.equal(hydrated, true);

    assert.equal(bundle.erpStore.customers.length, 5, '5 distinct ERP customer IDs must exist after dedup');
    assert.equal(bundle.cscStore.customers.length, 1, 'CSC extended customer must remain in cscStore');
    assert.equal(getQuarantinedCustomerDocs(bundle).length, 0);

    const byId = new Map(bundle.erpStore.customers.map((c) => [c.customerId, c]));
    assert.equal(byId.get('MCC-2026-27-000101')?.fullName, 'Newer Legacy Name');
    assert.equal(byId.get('MCC-2026-27-000101')?.village, 'NewerVillage-LegacyCol');
    assert.equal(byId.get('MCC-2026-27-000102')?.fullName, 'Newer Firestore Timestamp Name');
    assert.equal(byId.get('MCC-2026-27-000103')?.fullName, 'Valid Timestamp In Legacy');
    assert.equal(byId.get('MCC-2026-27-000104')?.fullName, 'Tie Canonical Erp');
    assert.equal(byId.get('MCC-2026-27-000105')?.fullName, 'Unique ERP Only Customer');
    assert.equal(bundle.cscStore.customers[0].customerId, 'CSC-CUST-0001');
    assert.equal(bundle.cscStore.customers[0].name, 'CSC Extended Owned Customer');

    // Verify timestamp parser edge cases directly
    assert.equal(parseValidTimestampMs(''), null);
    assert.equal(parseValidTimestampMs('invalid-ts'), null);
    assert.equal(parseValidTimestampMs(-50), null);
    assert.ok(parseValidTimestampMs({ toMillis: () => 1780000000000 }) === 1780000000000);
  });

  test('Issue 2: Non-exact restore preserves newer live records and safe missing timestamps while exactRestore overwrites cleanly', async () => {
    const bundle = createFreshBundle();
    const liveNewer = makeErpCustomer('MCC-2026-27-000201', {
      id: 201,
      fullName: 'Live Newer Name',
      mobile: '9832999201',
      village: 'LiveNewerVillage',
      updatedAt: '2026-09-10T10:00:00.000Z',
    });
    const liveOlder = makeErpCustomer('MCC-2026-27-000202', {
      id: 202,
      fullName: 'Live Older Name',
      mobile: '9832999202',
      updatedAt: '2026-02-01T10:00:00.000Z',
    });
    const liveOnly = makeErpCustomer('MCC-2026-27-000203', {
      id: 203,
      fullName: 'Created After Backup',
      mobile: '9832999203',
      updatedAt: '2026-09-15T10:00:00.000Z',
    });
    bundle.erpStore.hydrateSnapshot(
      { customers: [liveNewer, liveOlder, liveOnly] },
      { exactRestore: true }
    );

    const beforeCount = bundle.erpStore.customers.length;
    assert.equal(beforeCount, 3);

    // Older snapshot (defaults to non-exact restore)
    const olderSnapCust201 = makeErpCustomer('MCC-2026-27-000201', {
      id: 201,
      fullName: 'Older Snapshot Should Not Overwrite',
      village: 'OldSnapshotVillage',
      updatedAt: '2026-03-01T10:00:00.000Z',
    });
    const newerSnapCust202 = makeErpCustomer('MCC-2026-27-000202', {
      id: 202,
      fullName: 'Snapshot Actually Newer Name',
      updatedAt: '2026-08-01T10:00:00.000Z',
    });
    const missingTsSnapCust203 = {
      ...makeErpCustomer('MCC-2026-27-000203', {
        id: 203,
        fullName: 'Corrupt Missing TS Snapshot',
      }),
      updatedAt: '',
      createdAt: '',
    } as unknown as ErpCustomer;
    const restoredMissingLive = makeErpCustomer('MCC-2026-27-000204', {
      id: 204,
      fullName: 'Historical Customer Not In Live',
      updatedAt: '2026-03-01T10:00:00.000Z',
    });

    bundle.erpStore.hydrateSnapshot({
      customers: [olderSnapCust201, newerSnapCust202, missingTsSnapCust203, restoredMissingLive],
    });

    assert.equal(bundle.erpStore.customers.length, 4, 'Non-exact restore retains live + adds missing historical customer');
    const afterMap = new Map(bundle.erpStore.customers.map((c) => [c.customerId, c]));
    assert.equal(afterMap.get('MCC-2026-27-000201')?.fullName, 'Live Newer Name');
    assert.equal(afterMap.get('MCC-2026-27-000201')?.village, 'LiveNewerVillage');
    assert.equal(afterMap.get('MCC-2026-27-000202')?.fullName, 'Snapshot Actually Newer Name');
    assert.equal(afterMap.get('MCC-2026-27-000203')?.fullName, 'Created After Backup');
    assert.equal(afterMap.get('MCC-2026-27-000204')?.fullName, 'Historical Customer Not In Live');

    // Phase08Store backup + CUSTOMERS scoped restore must also protect live newer customers
    const adminActor = bundle.securityStore.users[0];
    assert.ok(adminActor, 'Expected admin fixture user in SecurityStore');
    const olderBackup = await bundle.phase08Store.createFullBackupSnapshot({
      frequency: 'MANUAL',
      triggeredBy: adminActor.userId,
    });
    // Advance live customer MCC-2026-27-000201 further after backup
    const cust201Live = bundle.erpStore.customers.find((c) => c.customerId === 'MCC-2026-27-000201')!;
    cust201Live.fullName = 'Post-Backup Live Update';
    cust201Live.updatedAt = '2026-10-01T00:00:00.000Z';

    const preview = bundle.phase08Store.previewRestore(
      olderBackup.backupCode,
      'CUSTOMERS',
      adminActor.userId
    );
    const custRestore = await bundle.phase08Store.executeRestore({
      backupCode: olderBackup.backupCode,
      previewId: preview.previewId,
      scope: 'CUSTOMERS',
      confirmationText: 'CONFIRM RESTORE',
      actor: adminActor,
      ipAddress: '127.0.0.1',
      deviceInfo: 'phase2-regression-test',
    });
    assert.equal(custRestore.status, 'COMPLETED');
    assert.equal(
      bundle.erpStore.customers.find((c) => c.customerId === 'MCC-2026-27-000201')?.fullName,
      'Post-Backup Live Update'
    );

    // Exact FULL restore MUST restore the exact historical snapshot intended
    const fullPreview = bundle.phase08Store.previewRestore(
      olderBackup.backupCode,
      'FULL',
      adminActor.userId
    );
    const fullRestore = await bundle.phase08Store.executeRestore({
      backupCode: olderBackup.backupCode,
      previewId: fullPreview.previewId,
      scope: 'FULL',
      confirmationText: 'CONFIRM RESTORE',
      actor: adminActor,
      ipAddress: '127.0.0.1',
      deviceInfo: 'phase2-regression-test',
    });
    assert.equal(fullRestore.status, 'COMPLETED');
    assert.equal(
      bundle.erpStore.customers.find((c) => c.customerId === 'MCC-2026-27-000201')?.fullName,
      'Live Newer Name'
    );

    // CscStore non-exact restore vs exact restore
    bundle.cscStore.hydrateSnapshot(
      {
        customers: [
          makeCscCustomer('CSC-CUST-888', {
            name: 'Live Newer CSC',
            updatedAt: '2026-09-20T00:00:00.000Z',
          }),
        ],
      },
      { exactRestore: true }
    );
    bundle.cscStore.hydrateSnapshot(
      {
        customers: [
          makeCscCustomer('CSC-CUST-888', {
            name: 'Stale Snapshot CSC',
            updatedAt: '2026-01-01T00:00:00.000Z',
          }),
        ],
      },
      { exactRestore: false }
    );
    assert.equal(bundle.cscStore.customers[0].name, 'Live Newer CSC');

    bundle.cscStore.hydrateSnapshot(
      {
        customers: [
          makeCscCustomer('CSC-CUST-888', {
            name: 'Stale Snapshot CSC',
            updatedAt: '2026-01-01T00:00:00.000Z',
          }),
        ],
      },
      { exactRestore: true }
    );
    assert.equal(bundle.cscStore.customers[0].name, 'Stale Snapshot CSC');

    // Sanity check freshness comparator symmetry
    assert.ok(
      compareCustomerFreshness(
        { updatedAt: '2026-09-01T00:00:00Z' },
        { updatedAt: '2026-08-01T00:00:00Z' },
        1,
        2
      ) > 0
    );
  });

  test('Issue 3: Recoverable legacy customer docs classify safely while unclassifiable/conflicting docs are quarantined & preserved', async () => {
    const mockDb = new MockFirestore();

    // 1) Recoverable legacy CSC doc (no _cscExtended, no customerId, but CSC-CSC-* docId + customerCode + CSC schema fields)
    mockDb.seed('erp_customers', 'CSC-CSC-CUST-0901', {
      customerCode: 'CSC-CUST-0901',
      name: 'Legacy CSC Recovered',
      mobile: '9832440901',
      blockOrMunicipality: 'Domkal',
      accountStatus: 'Active',
      registrationDate: '2025-11-01',
      updatedAt: '2026-04-01T00:00:00.000Z',
    });

    // 2) Recoverable legacy ERP doc in `customers` (no _cscExtended, no customerId, MCC-* docId + village/consents)
    mockDb.seed('customers', 'MCC-2025-26-000902', {
      fullName: 'Legacy ERP Recovered From Customers',
      mobile: '9832440902',
      village: 'Juginda',
      consents: [],
      crmTag: 'Regular',
      updatedAt: '2026-04-02T00:00:00.000Z',
    });

    // 3) Recoverable legacy ERP doc in `erp_customers` (no _cscExtended, no customerId, derived from referenceNo MCR-* + ERP fields)
    mockDb.seed('erp_customers', 'MCC-2025-26-000903', {
      referenceNo: 'MCR-2025-26-000903',
      fullName: 'Legacy ERP Recovered From Ref',
      mobile: '9832440903',
      fatherOrHusbandName: 'Abdul Karim',
      village: 'Domkal',
      updatedAt: '2026-04-03T00:00:00.000Z',
    });

    // 4) Unclassifiable generic doc (no _cscExtended, no customerId, no canonical prefix or ownership schema fields)
    mockDb.seed('erp_customers', 'LEGACY_RAW_404', {
      fullName: 'Ambiguous Plain Doc',
      mobile: '9832440904',
    });

    // 5) Ambiguous CSC-* prefix doc without _cscExtended, customerId, or CSC fields
    mockDb.seed('erp_customers', 'CSC-AMB-0905', {
      fullName: 'Ambiguous CSC Prefix Doc',
      mobile: '9832440905',
    });

    // 6) Conflicting doc with BOTH CSC and ERP fields and missing _cscExtended + customerId
    mockDb.seed('erp_customers', 'LEGACY_CONFLICT_0906', {
      fullName: 'Conflicting Schema Doc',
      mobile: '9832440906',
      blockOrMunicipality: 'Domkal',
      accountStatus: 'Active',
      consents: [],
      village: 'Mamudpur',
    });

    const bundle = createFreshBundle(mockDb);
    await hydrateAllStoresFromFirestore(bundle);

    // Recovered counts: 2 ERP + 1 CSC; Quarantined: 3
    assert.equal(bundle.erpStore.customers.length, 2);
    assert.equal(bundle.cscStore.customers.length, 1);
    const quarantined = getQuarantinedCustomerDocs(bundle);
    assert.equal(quarantined.length, 3);
    assert.deepEqual(
      quarantined.map((q) => q.docId).sort(),
      ['CSC-AMB-0905', 'LEGACY_CONFLICT_0906', 'LEGACY_RAW_404']
    );

    // Verify recovered payloads & normalized customerIds
    assert.equal(bundle.cscStore.customers[0].customerId, 'CSC-CUST-0901');
    const erpIds = bundle.erpStore.customers.map((c) => c.customerId).sort();
    assert.deepEqual(erpIds, ['MCC-2025-26-000902', 'MCC-2025-26-000903']);

    // Verify quarantined docs are reported through Phase 08 security alerts + tamper audit logs
    const qAlert = bundle.phase08Store.securityAlerts.find((a) =>
      a.title.includes('Quarantined 3 Unclassifiable Legacy Customer Document')
    );
    assert.ok(qAlert, 'Phase 08 security alert must report quarantined customer documents');
    assert.equal(
      bundle.phase08Store.tamperAuditLogs.filter(
        (l) => l.actionType === 'QUARANTINE_MALFORMED_CUSTOMER_DOC'
      ).length,
      3
    );

    // Subsequent domain commits MUST NOT silently delete quarantined documents from Firestore!
    await commitDomainToFirestore('erp', bundle, { forceFull: true });
    await commitDomainToFirestore('csc', bundle, { forceFull: true });
    await commitDomainToFirestore('all', bundle, { forceFull: true });

    assert.ok(mockDb.getDocRaw('erp_customers', 'LEGACY_RAW_404'), 'Quarantined doc must remain in Firestore');
    assert.ok(mockDb.getDocRaw('erp_customers', 'CSC-AMB-0905'), 'Ambiguous CSC doc must remain in Firestore');
    assert.ok(
      mockDb.getDocRaw('erp_customers', 'LEGACY_CONFLICT_0906'),
      'Conflicting schema doc must remain in Firestore'
    );

    // Unit check: missing identity is always quarantined even on MCC-* key
    const emptyRes = classifyAndNormalizeCustomerDoc(
      { id: 'MCC-2025-26-999999', data: { foo: 'bar' } },
      'erp_customers'
    );
    assert.equal(emptyRes.kind, 'QUARANTINE');
  });

  test('Multi-batch (>400 ops) partial failure: batch 1 commits then batch 2 fails -> auto compensating rollback & journaled recovery', async () => {
    const mockDb = new MockFirestore();

    // Seed 410 existing ERP customers in Firestore so any bulk mutation + application write exceeds MAX_BATCH_OPS (400)
    const totalCustomers = 410;
    for (let i = 1; i <= totalCustomers; i += 1) {
      const cid = `MCC-2026-27-${String(i).padStart(6, '0')}`;
      mockDb.seed(
        'erp_customers',
        cid,
        makeErpCustomer(cid, {
          id: i,
          fullName: `Original Client ${i}`,
          mobile: `98000${String(i).padStart(5, '0')}`,
          village: 'OriginalVillage',
          updatedAt: '2026-06-01T00:00:00.000Z',
        }) as unknown as PlainDoc
      );
    }

    const bundle = createFreshBundle(mockDb);
    await hydrateAllStoresFromFirestore(bundle);
    assert.equal(bundle.erpStore.customers.length, totalCustomers);

    // --- PART A: Automatic compensating rollback when batch 2 fails after batch 1 commits ---
    const preSnapA = captureDomainSnapshots(['erp'], bundle);
    for (const c of bundle.erpStore.customers) {
      c.village = 'MutatedVillageV2';
      c.updatedAt = '2026-07-01T00:00:00.000Z';
    }
    bundle.erpStore.applications.push({
      id: 1,
      applicationNo: 'MCA-2026-27-000001',
      customerId: 'MCC-2026-27-000001',
      customerName: 'Original Client 1',
      customerMobile: '9800000001',
      serviceId: 1,
      serviceCode: 'SVC-001',
      serviceSnapshot: {
        serviceId: 1,
        serviceCode: 'SVC-001',
        serviceName: 'Pan Card',
        categoryCode: 'CAT-01',
        categoryName: 'ID Services',
        subcategoryCode: 'SUB-01',
        subcategoryName: 'PAN',
        govtFeeSnapshot: 107,
        serviceChargeSnapshot: 100,
        customerChargeSnapshot: 207,
        gstPercent: 0,
        gstAmount: 0,
        slaHours: 24,
        requiredDocuments: [],
        snapshotAt: '2026-07-01T00:00:00.000Z',
      },
      status: 'Submitted',
      priority: 'Normal',
      assignedStaffId: 'MC2627110001',
      documents: [],
      statusHistory: [],
      notes: [],
      createdBy: 'MC2627110001',
      createdAt: '2026-07-01T00:00:00.000Z',
      updatedAt: '2026-07-01T00:00:00.000Z',
    } as never);

    // Batch 0 commits 400 erp_customers; batch 1 includes remaining 10 erp_customers + applications -> fault batch 1
    mockDb.batchCommitLog.length = 0;
    mockDb.failNextWriteCols.set('applications', 1);

    await assert.rejects(() => commitDomainToFirestore('erp', bundle), /simulated transient write failure on applications/i);

    // Batch 0 HAD committed (400 writes), then batch 1 failed, then compensating rollback batch (400 restores) ran!
    assert.ok(mockDb.batchCommitLog.some((b) => b.size === 400 && b.cols.includes('erp_customers')));
    // Firestore batch 0 doc MUST be restored to pre-image ('OriginalVillage'), NOT left dirty ('MutatedVillageV2')
    assert.equal(mockDb.getDocRaw('erp_customers', 'MCC-2026-27-000001')?.village, 'OriginalVillage');
    assert.equal(mockDb.getDocRaw('erp_customers', 'MCC-2026-27-000400')?.village, 'OriginalVillage');
    assert.equal(mockDb.getDocRaw('applications', 'MCA-2026-27-000001'), undefined);

    // RAM restore + Phase 08 audit/alert reporting
    restoreDomainSnapshots(bundle, preSnapA);
    assert.equal(bundle.erpStore.customers.length, totalCustomers);
    assert.equal(bundle.erpStore.customers[0].village, 'OriginalVillage');
    assert.equal(bundle.erpStore.applications.length, 0);

    const mbFailure = getLastMultiBatchFailure(bundle);
    assert.ok(mbFailure);
    assert.equal(mbFailure?.status, 'ROLLED_BACK');
    assert.equal(mbFailure?.compensatedRollback, true);
    assert.ok((mbFailure?.committedBatches ?? 0) >= 1, 'At least batch 0 must have committed before subsequent batch failure');
    assert.equal(mbFailure?.failedBatchIndex, mbFailure?.committedBatches);
    assert.ok((mbFailure?.totalBatches ?? 0) > (mbFailure?.committedBatches ?? 0));

    const rbJournal = mockDb.getDocRaw('firestore_operation_journals', mbFailure!.journalId);
    assert.equal(rbJournal?.status, 'ROLLED_BACK');
    assert.equal(rbJournal?.recoveryMode, 'COMPENSATED_ROLLBACK');
    assert.ok(
      bundle.phase08Store.tamperAuditLogs.some(
        (l) => l.actionType === 'MULTI_BATCH_PARTIAL_FAILURE_ROLLBACK'
      )
    );

    // --- PART B: Interrupted FAILED_PARTIAL state detected & recovered on cold hydration ---
    const preSnapB = captureDomainSnapshots(['erp'], bundle);
    for (const c of bundle.erpStore.customers) {
      c.village = 'DirtyInterruptedVillage';
      c.updatedAt = '2026-08-01T00:00:00.000Z';
    }
    bundle.erpStore.applications.push({
      id: 2,
      applicationNo: 'MCA-2026-27-000002',
      customerId: 'MCC-2026-27-000001',
      customerName: 'Original Client 1',
      customerMobile: '9800000001',
      serviceId: 1,
      serviceCode: 'SVC-001',
      serviceSnapshot: {
        serviceId: 1,
        serviceCode: 'SVC-001',
        serviceName: 'Pan Card',
        categoryCode: 'CAT-01',
        categoryName: 'ID Services',
        subcategoryCode: 'SUB-01',
        subcategoryName: 'PAN',
        govtFeeSnapshot: 107,
        serviceChargeSnapshot: 100,
        customerChargeSnapshot: 207,
        gstPercent: 0,
        gstAmount: 0,
        slaHours: 24,
        requiredDocuments: [],
        snapshotAt: '2026-08-01T00:00:00.000Z',
      },
      status: 'Submitted',
      priority: 'Normal',
      assignedStaffId: 'MC2627110001',
      documents: [],
      statusHistory: [],
      notes: [],
      createdBy: 'MC2627110001',
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z',
    } as never);

    // Simulate crash/rollback outage by skipping auto-compensation after batch 0 committed and batch 1 failed
    mockDb.failNextWriteCols.set('applications', 1);
    await assert.rejects(
      () => commitDomainToFirestore('erp', bundle, { skipAutoCompensate: true }),
      /simulated transient write failure on applications/i
    );
    restoreDomainSnapshots(bundle, preSnapB);

    // Confirm Firestore is genuinely partially updated right now (batch 0 dirty, batch 1 missing)
    assert.equal(
      mockDb.getDocRaw('erp_customers', 'MCC-2026-27-000001')?.village,
      'DirtyInterruptedVillage'
    );
    assert.equal(mockDb.getDocRaw('applications', 'MCA-2026-27-000002'), undefined);

    const interrupted = await listInterruptedBatchJournals(mockDb as unknown as Firestore);
    assert.equal(interrupted.length, 1);
    assert.equal(interrupted[0].status, 'FAILED_PARTIAL');
    assert.ok(interrupted[0].committedBatches >= 1);
    assert.equal(interrupted[0].failedBatchIndex, interrupted[0].committedBatches);
    const interruptedId = interrupted[0].journalId;

    // Fresh instance cold-start hydration detects & rolls back the interrupted multi-batch operation automatically
    const freshBundle = createFreshBundle(mockDb);
    await hydrateAllStoresFromFirestore(freshBundle);

    assert.equal(freshBundle.erpStore.customers.length, totalCustomers);
    assert.equal(
      freshBundle.erpStore.customers.find((c) => c.customerId === 'MCC-2026-27-000001')?.village,
      'OriginalVillage'
    );
    assert.equal(mockDb.getDocRaw('erp_customers', 'MCC-2026-27-000001')?.village, 'OriginalVillage');
    assert.equal(mockDb.getDocRaw('firestore_operation_journals', interruptedId)?.status, 'ROLLED_BACK');
    assert.equal(
      mockDb.getDocRaw('firestore_operation_journals', interruptedId)?.recoveryMode,
      'INTERRUPTED_ROLLBACK'
    );
    assert.ok(
      freshBundle.phase08Store.securityAlerts.some((a) =>
        a.title.includes('Recovered 1 Interrupted Multi-Batch Operation')
      )
    );

    // --- PART C: Forward-resume recovery (`mode: 'resume'`) completes remaining batch 1 ---
    for (const c of freshBundle.erpStore.customers) {
      c.village = 'ResumedVillageV3';
      c.updatedAt = '2026-09-01T00:00:00.000Z';
    }
    freshBundle.erpStore.applications.push({
      id: 3,
      applicationNo: 'MCA-2026-27-000003',
      customerId: 'MCC-2026-27-000001',
      customerName: 'Original Client 1',
      customerMobile: '9800000001',
      serviceId: 1,
      serviceCode: 'SVC-001',
      serviceSnapshot: {
        serviceId: 1,
        serviceCode: 'SVC-001',
        serviceName: 'Pan Card',
        categoryCode: 'CAT-01',
        categoryName: 'ID Services',
        subcategoryCode: 'SUB-01',
        subcategoryName: 'PAN',
        govtFeeSnapshot: 107,
        serviceChargeSnapshot: 100,
        customerChargeSnapshot: 207,
        gstPercent: 0,
        gstAmount: 0,
        slaHours: 24,
        requiredDocuments: [],
        snapshotAt: '2026-09-01T00:00:00.000Z',
      },
      status: 'Submitted',
      priority: 'Normal',
      assignedStaffId: 'MC2627110001',
      documents: [],
      statusHistory: [],
      notes: [],
      createdBy: 'MC2627110001',
      createdAt: '2026-09-01T00:00:00.000Z',
      updatedAt: '2026-09-01T00:00:00.000Z',
    } as never);

    mockDb.failNextWriteCols.set('applications', 1);
    await assert.rejects(
      () => commitDomainToFirestore('erp', freshBundle, { skipAutoCompensate: true }),
      /simulated transient write failure on applications/i
    );

    const resumeReport = await recoverInterruptedBatchJournals(mockDb as unknown as Firestore, {
      mode: 'resume',
    });
    assert.equal(resumeReport.detectedCount, 1);
    assert.equal(resumeReport.recoveredCount, 1);
    assert.equal(resumeReport.recoveredJournals[0].newStatus, 'COMPLETED');
    assert.equal(mockDb.getDocRaw('erp_customers', 'MCC-2026-27-000410')?.village, 'ResumedVillageV3');
    assert.ok(mockDb.getDocRaw('applications', 'MCA-2026-27-000003'));
  });
});
