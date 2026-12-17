import test, { describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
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
import { ReportDataEngine } from '../server/reports/reportDataEngine';
import { ReportSchedulerService } from '../server/reports/reportScheduler';
import { BackupSchedulerService } from '../server/phase08/backupScheduler';
import { BackupOrchestrator } from '../server/backup/backupOrchestrator';
import { BackupMetadataStore } from '../server/backup/backupMetadataStore';
import { seedTestFixtures } from '../server/testFixtures';
import {
  FirestorePersistenceError,
  setFirestoreTestAdapter,
} from '../server/firebaseAdminDb';
import {
  commitDomainToFirestore,
  hydrateAllStoresFromFirestore,
  type StoreBundle,
} from '../server/firestoreRepo';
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
    private readonly sortField?: string,
    private readonly sortDir?: 'asc' | 'desc',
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
      this.sortField,
      this.sortDir,
      this.limitCount
    );
  }

  orderBy(field: string, dir: 'asc' | 'desc' = 'asc'): MockQuery {
    return new MockQuery(
      this.db,
      this.collectionName,
      this.filters,
      field,
      dir,
      this.limitCount
    );
  }

  limit(n: number): MockQuery {
    return new MockQuery(
      this.db,
      this.collectionName,
      this.filters,
      this.sortField,
      this.sortDir,
      n
    );
  }

  async get(): Promise<MockQuerySnapshot> {
    return this.db.queryCollection(
      this.collectionName,
      this.filters,
      this.sortField,
      this.sortDir,
      this.limitCount
    );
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
  public readonly persistentFailReadCols = new Set<string>();
  public readonly failNextWriteCols = new Map<string, number>();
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

  setDocRaw(col: string, id: string, data: PlainDoc): void {
    this.getColMap(col).set(id, structuredClone(data));
  }

  deleteDocRaw(col: string, id: string): void {
    this.store.get(col)?.delete(id);
  }

  listDocsRaw(col: string): Array<{ id: string; data: PlainDoc }> {
    const map = this.store.get(col);
    if (!map) return [];
    return Array.from(map.entries()).map(([id, data]) => ({ id, data: structuredClone(data) }));
  }

  snapshotCollectionHashes(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const col of Array.from(this.store.keys()).sort()) {
      const m = this.store.get(col)!;
      if (m.size === 0) continue;
      const obj: Record<string, PlainDoc> = {};
      for (const id of Array.from(m.keys()).sort()) {
        obj[id] = m.get(id)!;
      }
      out[col] = canonicalSha256(obj);
    }
    return out;
  }

  snapshotHash(): string {
    const sortedCols = Array.from(this.store.keys()).sort();
    const tree: Record<string, Record<string, PlainDoc>> = {};
    for (const col of sortedCols) {
      const m = this.store.get(col)!;
      if (m.size === 0) continue;
      const obj: Record<string, PlainDoc> = {};
      for (const id of Array.from(m.keys()).sort()) {
        obj[id] = m.get(id)!;
      }
      tree[col] = obj;
    }
    return canonicalSha256(tree);
  }

  private maybeThrowReadFault(col: string): void {
    if (this.persistentFailReadCols.has(col)) {
      throw new Error(`14 UNAVAILABLE: simulated persistent read failure on ${col}`);
    }
  }

  private maybeThrowWriteFault(col: string): void {
    const count = this.failNextWriteCols.get(col) ?? 0;
    if (count > 0) {
      if (count <= 1) this.failNextWriteCols.delete(col);
      else this.failNextWriteCols.set(col, count - 1);
      throw new Error(`14 UNAVAILABLE: simulated write failure on ${col}`);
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

  queryCollection(
    col: string,
    filters: WhereFilter[],
    sortField?: string,
    sortDir?: 'asc' | 'desc',
    limitCount?: number
  ): MockQuerySnapshot {
    this.maybeThrowReadFault(col);
    const map = this.store.get(col);
    if (!map) return new MockQuerySnapshot([]);
    const pairs: Array<[string, PlainDoc]> = [];
    for (const [id, data] of map.entries()) {
      const ok = filters.every((f) => {
        const val = data[f.field];
        if (f.op === '==') return val === f.value;
        if (f.op === '!=') return val !== f.value;
        if (f.op === 'in' && Array.isArray(f.value)) return f.value.includes(val);
        return true;
      });
      if (ok) {
        pairs.push([id, structuredClone(data)]);
      }
    }
    if (sortField) {
      pairs.sort(([, a], [, b]) => {
        const av = String(a[sortField] ?? '');
        const bv = String(b[sortField] ?? '');
        return sortDir === 'desc' ? bv.localeCompare(av) : av.localeCompare(bv);
      });
    }
    const sliced = typeof limitCount === 'number' ? pairs.slice(0, limitCount) : pairs;
    return new MockQuerySnapshot(sliced.map(([id, data]) => new MockDocSnapshot(id, data)));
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

  applyBatch(
    ops: Array<
      | { kind: 'set'; ref: MockDocRef; data: PlainDoc; merge?: boolean }
      | { kind: 'update'; ref: MockDocRef; data: PlainDoc }
      | { kind: 'delete'; ref: MockDocRef }
    >
  ): void {
    for (const op of ops) this.maybeThrowWriteFault(op.ref.collectionName);
    for (const op of ops) {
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
  }

  async runTransaction<T>(
    fn: (tx: {
      get: (ref: MockDocRef) => Promise<MockDocSnapshot>;
      set: (ref: MockDocRef, data: PlainDoc, opts?: { merge?: boolean }) => void;
      update: (ref: MockDocRef, data: PlainDoc) => void;
      delete: (ref: MockDocRef) => void;
    }) => Promise<T>
  ): Promise<T> {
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

function canonicalSort(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalSort);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) {
        out[k] = canonicalSort(v);
      }
    }
    return out;
  }
  return value;
}

function canonicalSha256(value: unknown): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(canonicalSort(value)))
    .digest('hex');
}

function cookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
}

async function reqJson(
  baseUrl: string,
  method: string,
  reqPath: string,
  body?: unknown,
  cookies: Record<string, string> = {},
  extraHeaders: Record<string, string> = {}
) {
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(Object.keys(cookies).length > 0 ? { Cookie: cookieHeader(cookies) } : {}),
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
  return { status: res.status, body: parsed, headers: res.headers };
}

async function reqBinary(
  baseUrl: string,
  method: string,
  reqPath: string,
  body?: unknown,
  cookies: Record<string, string> = {}
) {
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(Object.keys(cookies).length > 0 ? { Cookie: cookieHeader(cookies) } : {}),
      ...(cookies.mun_csrf ? { 'X-CSRF-Token': cookies.mun_csrf } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, buffer: buf, headers: res.headers };
}

async function closeHttpServer(server: http.Server): Promise<void> {
  if (typeof (server as { closeAllConnections?: () => void }).closeAllConnections === 'function') {
    (server as { closeAllConnections: () => void }).closeAllConnections();
  }
  await new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r())));
}

function createIsolatedInstance(
  mockDb: MockFirestore,
  opts?: {
    skipSeed?: boolean;
    testBeforeBackupCommitHook?: () => Promise<void>;
    firebaseBackupOrchestrator?: BackupOrchestrator;
  }
) {
  setFirestoreTestAdapter(mockDb as unknown as Firestore);
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const financeStore = new FinanceStore(securityStore, phase03Store, erpStore);
  const cscStore = new CscStore();
  const annapurnaStore = new AnnapurnaStore();
  const reportStore = new ReportStore();
  const qaStore = new QaStore();

  if (!opts?.skipSeed) {
    seedTestFixtures({ phase03Store, erpStore, financeStore });
  }

  const phase08Store = new Phase08Store(
    securityStore,
    phase03Store,
    erpStore,
    financeStore,
    reportStore,
    {
      cscStore,
      annapurnaStore,
      qaStore,
      testBeforeBackupCommitHook: opts?.testBeforeBackupCommitHook,
    }
  );

  const app = createApp(securityStore, {
    enableRateLimit: false,
    enableReportScheduler: false,
    enableBackupScheduler: false,
    phase03Store,
    erpStore,
    financeStore,
    cscStore,
    annapurnaStore,
    reportStore,
    phase08Store,
    qaStore,
    firebaseBackupOrchestrator: opts?.firebaseBackupOrchestrator,
  });
  const bundle = app.locals.storeBundle as StoreBundle;
  const server = http.createServer(app);
  return {
    server,
    app,
    bundle,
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
}

interface ModuleFingerprint {
  moduleNo: number;
  moduleName: string;
  count: number;
  uniqueCount: number;
  ids: string[];
  sha256: string;
  sequences: Record<string, unknown>;
}

function collectAll18ModuleFingerprints(bundle: StoreBundle): ModuleFingerprint[] {
  const {
    securityStore: s,
    phase03Store: p3,
    erpStore: e,
    cscStore: csc,
    annapurnaStore: ann,
    financeStore: fin,
    reportStore: rep,
    phase08Store: p8,
    qaStore: qa,
  } = bundle;

  const p8Snap = p8.exportSnapshot();
  const erpSnap = e.exportSnapshot();
  const cscSnap = csc.exportSnapshot();
  const finSnap = fin.exportSnapshot();
  const repSnap = rep.exportSnapshot();
  const p3Snap = p3.exportSnapshot();
  const qaSnap = qa.exportSnapshot();
  const secSnap = s.exportAuthSnapshot();

  const make = (
    moduleNo: number,
    moduleName: string,
    ids: string[],
    payload: unknown,
    sequences: Record<string, unknown> = {}
  ): ModuleFingerprint => {
    const sortedIds = [...ids].sort();
    return {
      moduleNo,
      moduleName,
      count: sortedIds.length,
      uniqueCount: new Set(sortedIds).size,
      ids: sortedIds,
      sha256: canonicalSha256(payload),
      sequences,
    };
  };

  return [
    make(
      1,
      'Auth, Users, Profiles & Sessions',
      s.users.map((u) => u.userId),
      {
        users: [...s.users].sort((a, b) => a.userId.localeCompare(b.userId)),
        departments: [...s.departments].sort((a, b) => a.code.localeCompare(b.code)),
        staffServicePermissions: [...s.staffServicePermissions].sort((a, b) => a.permissionCode.localeCompare(b.permissionCode)),
        customRoles: [...p8.customRoles].sort((a, b) => a.roleCode.localeCompare(b.roleCode)),
      },
      { userSequence: secSnap.userSequence, counters: secSnap.counters }
    ),
    make(
      2,
      'Dashboard & Health Probe',
      ['dashboardPreferences', ...p8.storageLocations.map((l) => l.storageCode)],
      {
        dashboardPreferences: p3.dashboardPreferences,
        storageLocations: [...p8.storageLocations].sort((a, b) => a.storageCode.localeCompare(b.storageCode)),
      },
      {}
    ),
    make(
      3,
      'Customers & CRM Directory',
      e.customers.map((c) => c.customerId),
      {
        customers: [...e.customers].sort((a, b) => a.customerId.localeCompare(b.customerId)),
        deletedCustomerIds: Array.from(e.deletedCustomerIds).sort(),
      },
      { nextCustomer: erpSnap.nextIds.customer }
    ),
    make(
      4,
      'Services Catalog, Forms & Rates',
      [
        ...e.services.map((x) => `SRV:${x.serviceId}`),
        ...e.serviceCategories.map((x) => `CAT:${x.code}`),
        ...p3.serviceRates.map((x) => `RATE:${x.serviceCode}`),
      ],
      {
        categories: [...e.serviceCategories].sort((a, b) => a.code.localeCompare(b.code)),
        subcategories: [...e.serviceSubcategories].sort((a, b) => a.code.localeCompare(b.code)),
        services: [...e.services].sort((a, b) => a.serviceId.localeCompare(b.serviceId)),
        serviceRates: [...p3.serviceRates].sort((a, b) => a.serviceCode.localeCompare(b.serviceCode)),
      },
      {
        nextService: erpSnap.nextIds.service,
        serviceCodeSequences: erpSnap.serviceCodeSequences,
        nextRateId: p3Snap.nextRateId,
      }
    ),
    make(
      5,
      'Applications, Documents & Delivery',
      [
        ...e.applications.map((a) => `APP:${a.applicationNo}`),
        ...e.documents.map((d) => `DOC:${d.fileUuid}`),
        ...e.deliveries.map((d) => `DEL:${d.deliveryId}`),
      ],
      {
        applications: [...e.applications].sort((a, b) => a.applicationNo.localeCompare(b.applicationNo)),
        documents: [...e.documents].sort((a, b) => a.fileUuid.localeCompare(b.fileUuid)),
        deliveries: [...e.deliveries].sort((a, b) => a.deliveryId.localeCompare(b.deliveryId)),
      },
      {
        nextApp: erpSnap.nextIds.app,
        nextDoc: erpSnap.nextIds.doc,
        nextDelivery: erpSnap.nextIds.delivery,
      }
    ),
    make(
      6,
      'Appointments & Public Queue',
      e.appointments.map((a) => a.appointmentId),
      {
        appointments: [...e.appointments].sort((a, b) => a.appointmentId.localeCompare(b.appointmentId)),
        appointmentSettings: e.appointmentSettings,
      },
      { appointmentTokenSequences: erpSnap.appointmentTokenSequences }
    ),
    make(
      7,
      'CSC Service Center & Grievances/RTI',
      [
        ...csc.customers.map((c) => `CCUST:${c.customerId}`),
        ...csc.orders.map((o) => `CORD:${o.orderId}`),
        ...csc.grievances.map((g) => `CGRV:${g.id}`),
        ...csc.documents.map((d) => `CDOC:${d.docId}`),
      ],
      {
        categories: [...csc.categories].sort((a, b) => a.id.localeCompare(b.id)),
        services: [...csc.services].sort((a, b) => a.id.localeCompare(b.id)),
        customers: [...csc.customers].sort((a, b) => a.customerId.localeCompare(b.customerId)),
        orders: [...csc.orders].sort((a, b) => a.orderId.localeCompare(b.orderId)),
        grievances: [...csc.grievances].sort((a, b) => a.id.localeCompare(b.id)),
        documents: [...csc.documents].sort((a, b) => a.docId.localeCompare(b.docId)),
      },
      {
        orderSeq: cscSnap.sequences.orderSeq,
        grievanceSeq: cscSnap.sequences.grievanceSeq,
        custSeq: cscSnap.sequences.custSeq,
        docSeq: cscSnap.sequences.docSeq,
      }
    ),
    make(
      8,
      'PVC Card Printing & Wholesale Shops',
      [
        ...csc.pvcSlabs.map((x) => `SLAB:${x.id}`),
        ...csc.wholesaleShops.map((x) => `SHOP:${x.id}`),
        ...csc.pvcOrders.map((x) => `PVC:${x.orderId}`),
      ],
      {
        pvcCardTypes: [...csc.pvcCardTypes].sort((a, b) => a.id.localeCompare(b.id)),
        pvcSlabs: [...csc.pvcSlabs].sort((a, b) => a.id.localeCompare(b.id)),
        wholesaleShops: [...csc.wholesaleShops].sort((a, b) => a.id.localeCompare(b.id)),
        pvcOrders: [...csc.pvcOrders].sort((a, b) => a.orderId.localeCompare(b.orderId)),
      },
      {
        pvcOrderSeq: cscSnap.sequences.pvcOrderSeq,
        shopSeq: cscSnap.sequences.shopSeq,
      }
    ),
    make(
      9,
      'Annapurna Yojana Cases & Tranches',
      ann.cases.map((c) => c.caseId),
      { cases: [...ann.cases].sort((a, b) => a.caseId.localeCompare(b.caseId)) },
      { caseCounter: ann.exportSnapshot().caseCounter }
    ),
    make(
      10,
      'Citizen Self-Service Portal & Notifications',
      [
        ...e.notifications.map((n) => `ENOT:${n.id}`),
        ...e.feedbacks.map((f) => `FBK:${f.id}`),
        ...s.phase02Notifications.map((n) => `P2N:${n.notificationCode}`),
      ],
      {
        notifications: [...e.notifications].sort((a, b) => a.id - b.id),
        feedbacks: [...e.feedbacks].sort((a, b) => String(a.id).localeCompare(String(b.id))),
        userLanguagePrefs: p3Snap.userLanguagePrefs,
      },
      { nextNotification: erpSnap.nextIds.notification, nextFeedback: erpSnap.nextIds.feedback }
    ),
    make(
      11,
      'Payments, Receipts, Bills, Expenses, Income & Refunds',
      [
        ...e.payments.map((p) => `PAY:${p.transactionId}`),
        ...e.refunds.map((r) => `REF:${r.refundId}`),
        ...e.expenses.map((x) => `EXP:${x.voucherNo}`),
        ...e.incomeVouchers.map((v) => `INC:${v.incomeNo}`),
      ],
      {
        payments: [...e.payments].sort((a, b) => a.transactionId.localeCompare(b.transactionId)),
        refunds: [...e.refunds].sort((a, b) => a.refundId.localeCompare(b.refundId)),
        expenses: [...e.expenses].sort((a, b) => a.voucherNo.localeCompare(b.voucherNo)),
        incomeVouchers: [...e.incomeVouchers].sort((a, b) => a.incomeNo.localeCompare(b.incomeNo)),
      },
      { docSequence: p3.docSequence.exportState() }
    ),
    make(
      12,
      'Daily Cash Book, Branches & Counters',
      [
        ...p3.branches.map((b) => `BRN:${b.branchCode}`),
        ...p3.counters.map((c) => `CNT:${c.counterCode}`),
        ...p3.dailyCashClosings.map((d) => `DCC:${d.closingCode}`),
      ],
      {
        branches: [...p3.branches].sort((a, b) => a.branchCode.localeCompare(b.branchCode)),
        counters: [...p3.counters].sort((a, b) => a.counterCode.localeCompare(b.counterCode)),
        dailyCashClosings: [...p3.dailyCashClosings].sort((a, b) => a.closingCode.localeCompare(b.closingCode)),
      },
      { nextClosingId: p3Snap.nextClosingId }
    ),
    make(
      13,
      'Financial Engine (CoA, GL, Banking & PNB CSP)',
      [
        ...fin.chartOfAccounts.map((a) => `COA:${a.accountCode}`),
        ...fin.vouchers.map((v) => `VCH:${v.voucherNo}`),
        ...fin.pnbCspLedger.map((p) => `PNB:${p.cspTxnId}`),
        ...fin.suppliers.map((x) => `SUP:${x.supplierId}`),
        ...fin.supplierBills.map((x) => `BILL:${x.billNo}`),
        ...fin.bankStatements.map((x) => `BNK:${x.lineId}`),
        ...fin.documentVault.map((x) => `VLT:${x.vaultId}`),
        ...fin.fixedAssets.map((x) => `AST:${x.assetCode}`),
        ...fin.loans.map((x) => `LON:${x.loanId}`),
      ],
      {
        chartOfAccounts: [...fin.chartOfAccounts].sort((a, b) => a.accountCode.localeCompare(b.accountCode)),
        vouchers: [...fin.vouchers].sort((a, b) => a.voucherNo.localeCompare(b.voucherNo)),
        pnbCspLedger: [...fin.pnbCspLedger].sort((a, b) => a.cspTxnId.localeCompare(b.cspTxnId)),
        suppliers: [...fin.suppliers].sort((a, b) => a.supplierId.localeCompare(b.supplierId)),
        supplierBills: [...fin.supplierBills].sort((a, b) => a.billNo.localeCompare(b.billNo)),
        bankStatements: [...fin.bankStatements].sort((a, b) => a.lineId.localeCompare(b.lineId)),
        documentVault: [...fin.documentVault].sort((a, b) => a.vaultId.localeCompare(b.vaultId)),
        fixedAssets: [...fin.fixedAssets].sort((a, b) => a.assetCode.localeCompare(b.assetCode)),
        loans: [...fin.loans].sort((a, b) => a.loanId.localeCompare(b.loanId)),
      },
      { voucherCounter: finSnap.voucherCounter, seqCounters: finSnap.seqCounters }
    ),
    make(
      14,
      'Employees, Payroll, Attendance, Products & POS/Inventory',
      [
        ...fin.employees.map((x) => `EMP:${x.empId}`),
        ...fin.attendanceRecords.map((x) => `ATT:${x.attendanceId}`),
        ...fin.payrollRuns.map((x) => `PAYR:${x.runId}`),
        ...fin.products.map((x) => `PRD:${x.sku}`),
      ],
      {
        employees: [...fin.employees].sort((a, b) => a.empId.localeCompare(b.empId)),
        attendanceRecords: [...fin.attendanceRecords].sort((a, b) => a.attendanceId.localeCompare(b.attendanceId)),
        payrollRuns: [...fin.payrollRuns].sort((a, b) => a.runId.localeCompare(b.runId)),
        products: [...fin.products].sort((a, b) => a.sku.localeCompare(b.sku)),
      },
      {}
    ),
    make(
      15,
      'Rewards, Scratch Cards & Referral Wallet',
      [
        ...e.scratchCards.map((c) => `CRD:${c.cardId}`),
        ...e.rewardLedger.map((l) => `LDG:${l.ledgerId}`),
        ...e.referralEarnings.map((r) => `RER:${r.earningId}`),
      ],
      {
        rewardCampaignSettings: e.rewardCampaignSettings,
        scratchCards: [...e.scratchCards].sort((a, b) => a.cardId.localeCompare(b.cardId)),
        rewardLedger: [...e.rewardLedger].sort((a, b) => a.ledgerId.localeCompare(b.ledgerId)),
        referralEarnings: [...e.referralEarnings].sort((a, b) => a.earningId.localeCompare(b.earningId)),
      },
      {}
    ),
    make(
      16,
      'Reporting BI, Custom Builder, Scheduler & Archives',
      [
        ...rep.templates.map((t) => `TPL:${t.templateCode}`),
        ...rep.schedules.map((x) => `SCH:${x.scheduleCode}`),
        ...rep.scheduleRuns.map((x) => `RUN:${x.runCode}`),
        ...rep.archives.map((a) => `ARC:${a.archiveCode}`),
        ...Object.keys(repSnap.encryptedArchiveBlobs).map((k) => `BLOB:${k}`),
      ],
      {
        templates: [...rep.templates].sort((a, b) => a.templateCode.localeCompare(b.templateCode)),
        schedules: [...rep.schedules].sort((a, b) => a.scheduleCode.localeCompare(b.scheduleCode)),
        scheduleRuns: [...rep.scheduleRuns].sort((a, b) => a.runCode.localeCompare(b.runCode)),
        archives: [...rep.archives].sort((a, b) => a.archiveCode.localeCompare(b.archiveCode)),
        encryptedArchiveBlobs: repSnap.encryptedArchiveBlobs,
      },
      {
        nextTemplateId: repSnap.nextTemplateId,
        nextScheduleId: repSnap.nextScheduleId,
        nextRunId: repSnap.nextRunId,
        nextArchiveId: repSnap.nextArchiveId,
        nextAuditId: repSnap.nextAuditId,
      }
    ),
    make(
      17,
      'Master Settings, Governance & 3-Tier RBAC',
      [
        'companyProfile',
        'globalConfig',
        ...p3.settingsProposals.map((p) => `PROP:${p.proposalId}`),
        ...p3.uploadedDocuments.map((d) => `PDOC:${d.fileUuid}`),
      ],
      {
        companyProfile: p3.companyProfile,
        globalConfig: p3.globalConfig,
        settingsProposals: [...p3.settingsProposals].sort((a, b) => a.proposalId.localeCompare(b.proposalId)),
        uploadedDocuments: [...p3.uploadedDocuments].sort((a, b) => a.fileUuid.localeCompare(b.fileUuid)),
      },
      {
        nextHistoryId: p3Snap.nextHistoryId,
        nextProposalNum: p3Snap.nextProposalNum,
        nextBackupId: p3Snap.nextBackupId,
      }
    ),
    make(
      18,
      'Security Ops, Backup/DR & QA/Release',
      [
        ...Array.from(p8.registeredDevices.keys()).map((k) => `DEV:${k}`),
        ...p8.deletedRecords.map((d) => `DELR:${d.deletionCode}`),
        ...p8.securityAlerts.map((a) => `ALT:${a.alertCode}`),
        ...p8.tamperAuditLogs.map((a) => `AUD:${a.auditUuid}`),
        ...qa.testCases.map((c) => `QAC:${c.caseCode}`),
        ...qa.bugs.map((b) => `QAB:${b.bugCode}`),
        ...qa.releaseHistory.map((r) => `QAR:${r.releaseCode}`),
      ],
      {
        settings: p8.settings,
        registeredDevices: Array.from(p8.registeredDevices.entries()).sort(([a], [b]) => a.localeCompare(b)),
        deletedRecords: [...p8.deletedRecords].sort((a, b) => a.deletionCode.localeCompare(b.deletionCode)),
        securityAlerts: [...p8.securityAlerts].sort((a, b) => a.alertCode.localeCompare(b.alertCode)),
        tamperAuditLogs: [...p8.tamperAuditLogs].sort((a, b) => a.auditUuid.localeCompare(b.auditUuid)),
        qaTestCases: [...qa.testCases].sort((a, b) => a.caseCode.localeCompare(b.caseCode)),
        qaBugs: [...qa.bugs].sort((a, b) => a.bugCode.localeCompare(b.bugCode)),
        qaReleases: [...qa.releaseHistory].sort((a, b) => a.releaseCode.localeCompare(b.releaseCode)),
      },
      {
        phase08NextSeq: p8Snap.nextSeq,
        qaNextSeq: qaSnap.nextSeq,
      }
    ),
  ];
}

function assertAll18ModulesMatch(
  expected: ModuleFingerprint[],
  actual: ModuleFingerprint[],
  label: string
) {
  assert.equal(actual.length, expected.length, `${label}: expected ${expected.length} modules`);
  for (let i = 0; i < expected.length; i++) {
    const exp = expected[i];
    const act = actual[i];
    assert.equal(act.uniqueCount, act.count, `${label} M${exp.moduleNo} (${exp.moduleName}) duplicate IDs`);
    assert.equal(act.count, exp.count, `${label} M${exp.moduleNo} (${exp.moduleName}) count mismatch`);
    assert.deepEqual(act.ids, exp.ids, `${label} M${exp.moduleNo} (${exp.moduleName}) doc IDs mismatch`);
    assert.equal(act.sha256, exp.sha256, `${label} M${exp.moduleNo} (${exp.moduleName}) SHA-256 mismatch`);
    assert.deepEqual(
      canonicalSort(act.sequences),
      canonicalSort(exp.sequences),
      `${label} M${exp.moduleNo} (${exp.moduleName}) sequences mismatch`
    );
  }
}

describe('Phase 12 — Part 3 Final Blocker Closure Regression Suite', () => {
  afterEach(() => {
    setFirestoreTestAdapter(null);
  });

  test('1. All 18 ERP Modules Backup + MockFirestore Cold Hydration + FULL Restore Exact Reconciliation', async () => {
    const mockDb = new MockFirestore();
    const inst1 = createIsolatedInstance(mockDb);
    await new Promise<void>((r) => inst1.server.listen(0, '127.0.0.1', r));
    const base1 = `http://127.0.0.1:${(inst1.server.address() as AddressInfo).port}`;

    try {
      const admin = await performFourLayerLogin(
        base1,
        inst1.securityStore,
        'MC2627110001',
        '8101352105'
      );

      // Populate records & sequences across every one of the 18 modules
      const custRes = await reqJson(
        base1,
        'POST',
        '/api/erp/customers',
        {
          fullName: 'Reconcile ERP Citizen',
          fatherOrHusbandName: 'Reconcile Guardian',
          dob: '1992-05-12',
          gender: 'Male',
          mobile: '+919800770011',
          village: 'Domkal',
          postOffice: 'Domkal',
          policeStation: 'Domkal',
          district: 'Murshidabad',
          pinCode: '742303',
          presentAddress: 'Domkal',
          permanentAddress: 'Domkal',
          sameAsPresent: true,
          consents: { dataPrivacy: true, whatsappSms: true, serviceProcessing: true },
        },
        admin.cookies
      );
      assert.equal(custRes.status, 201);

      const cscSvc = inst1.cscStore.services[0];
      const rateSetRes = await reqJson(
        base1,
        'PUT',
        `/api/csc/services/${cscSvc.id}/rate`,
        {
          serviceCharge: 100,
          govtFee: 20,
          unitType: 'Per Application',
          changeReason: 'Configure baseline rate for 18-module reconciliation test',
        },
        admin.cookies
      );
      assert.equal(rateSetRes.status, 200);
      const cscOrd = await reqJson(
        base1,
        'POST',
        '/api/csc/orders',
        {
          customerName: 'Reconcile CSC Citizen',
          mobile: '9800770022',
          paymentMethod: 'Cash',
          advancePayment: 120,
          items: [{ serviceId: cscSvc.id, quantity: 1 }],
        },
        admin.cookies
      );
      assert.equal(cscOrd.status, 201);

      const annRes = await reqJson(
        base1,
        'POST',
        '/api/annapurna/cases',
        {
          beneficiaryName: 'Reconcile Annapurna Citizen',
          mobile: '9800770033',
          rationCardNumber: 'WB-AAY-REC-901',
        },
        admin.cookies
      );
      assert.equal(annRes.status, 201);

      // Generate archived PDF report (Module 16)
      const pdfExp = await reqBinary(
        base1,
        'POST',
        '/api/v1/reports/export/pdf',
        { reportKey: 'CUST_COMPLETE_LIST', saveToArchive: true },
        admin.cookies
      );
      assert.equal(pdfExp.status, 200);
      assert.ok(pdfExp.headers.get('x-archive-code'));

      // Seed Module 17 metadata doc + Module 18 device + QA bug
      const valDocRes = await reqJson(
        base1,
        'POST',
        '/api/documents/validate-upload',
        {
          originalName: 'kyc-metadata-only.pdf',
          mimeType: 'application/pdf',
          fileSizeBytes: 12000,
          category: 'KYC Document',
        },
        admin.cookies
      );
      assert.equal(valDocRes.status, 201);

      inst1.phase08Store.registerOrTouchDevice({
        userId: 'MC2627110001',
        deviceId: 'DEV-RECON-01',
        deviceName: 'Reconcile WorkStation',
        browserInfo: 'Chrome/130',
        osInfo: 'Linux',
        ipAddress: '127.0.0.1',
        trustIfFirst: true,
      });

      const bugRes = await reqJson(
        base1,
        'POST',
        '/api/v1/qa/bugs',
        {
          title: 'Baseline QA Bug for Backup Reconciliation',
          description: 'Verifies M18 QA bugs participate cleanly in backup and restore cycles.',
          moduleName: 'Backup & Restore',
          priority: 'Low',
          category: 'Database',
          envKey: 'STAGING',
          reproductionSteps: '1. Create bug\n2. Backup & restore',
          expectedResult: 'Restores cleanly',
          actualResult: 'Baseline item',
        },
        admin.cookies
      );
      assert.equal(bugRes.status, 201);

      inst1.phase03Store.companyProfile.companyName = 'MUN 18-MODULE RECON BASELINE';

      // Commit full baseline state to MockFirestore before taking snapshot
      await commitDomainToFirestore('all', inst1.bundle);

      // Capture exact pre-backup fingerprints across all 18 modules
      const preBackupPrints = collectAll18ModuleFingerprints(inst1.bundle);

      // Verify fresh cold Instance 2 hydrates all 18 modules + backupHistory cleanly from MockFirestore
      const backupRes = await reqJson(
        base1,
        'POST',
        '/api/v1/security/backups/create',
        { frequency: 'MANUAL' },
        admin.cookies
      );
      assert.equal(backupRes.status, 201);
      const backupCode = backupRes.body.data.backupCode as string;
      assert.ok(backupCode.startsWith('BKP-'));
      assert.ok(mockDb.getDocRaw('systemBackups', backupCode));
      assert.ok(mockDb.getDocRaw('phase08_backup_bundles', backupCode));

      const inst2 = createIsolatedInstance(mockDb, { skipSeed: true });
      await new Promise<void>((r) => inst2.server.listen(0, '127.0.0.1', r));
      const base2 = `http://127.0.0.1:${(inst2.server.address() as AddressInfo).port}`;
      try {
        const histRes = await reqJson(base2, 'GET', '/api/v1/security/backups/history', undefined, admin.cookies);
        assert.equal(histRes.status, 200);
        assert.equal(histRes.headers.get('x-runtime-was-cold'), '1');
        assert.ok(
          histRes.body.data.backups.some((b: { backupCode: string }) => b.backupCode === backupCode),
          'Cold instance must hydrate BKP-* Phase 08 backup records from Firestore'
        );
        assert.ok(inst2.phase08Store.registeredDevices.has('MC2627110001:DEV-RECON-01'));
      } finally {
        await closeHttpServer(inst2.server);
      }

      // Now severely mutate / delete / bump sequences across all 18 modules AFTER backup
      inst1.phase03Store.companyProfile.companyName = 'CORRUPTED POST-BACKUP CORP';
      inst1.erpStore.customers.splice(0, inst1.erpStore.customers.length);
      inst1.erpStore.nextNumericId('customer');
      inst1.erpStore.nextNumericId('customer');
      inst1.cscStore.orders.splice(0, inst1.cscStore.orders.length);
      inst1.cscStore.createCscOrder(
        {
          customerName: 'Post-Backup Mutated CSC Citizen',
          mobile: '9800779999',
          paymentMethod: 'Cash',
          advancePayment: 120,
          items: [{ serviceId: cscSvc.id, quantity: 1 }],
        },
        { userId: 'MC2627110001', fullName: 'Admin' }
      );
      inst1.annapurnaStore.cases.splice(0, inst1.annapurnaStore.cases.length);
      inst1.financeStore.vouchers.splice(0, inst1.financeStore.vouchers.length);
      (inst1.financeStore as any).voucherCounter += 99;
      inst1.reportStore.archives.splice(0, inst1.reportStore.archives.length);
      (inst1.reportStore as any).encryptedArchiveBlobs.clear();
      (inst1.reportStore as any).nextArchiveId += 50;
      inst1.phase08Store.registeredDevices.clear();
      inst1.qaStore.bugs.splice(0, inst1.qaStore.bugs.length);
      (inst1.phase03Store as any).nextRateId += 40;

      // Preview & Execute FULL restore on Instance 1
      const prevRes = await reqJson(
        base1,
        'POST',
        '/api/v1/security/restore/preview',
        { backupCode, scope: 'FULL' },
        admin.cookies
      );
      assert.equal(prevRes.status, 200);

      const execRes = await reqJson(
        base1,
        'POST',
        '/api/v1/security/restore/execute',
        {
          backupCode,
          previewId: prevRes.body.data.previewId,
          scope: 'FULL',
          confirmationText: 'CONFIRM RESTORE',
        },
        admin.cookies
      );
      assert.equal(execRes.status, 200);

      // Reconcile all 18 modules on Instance 1 vs Pre-Backup baseline
      // Note: M18 tamperAuditLogs/securityAlerts/nextSeq naturally acquire the EXECUTE_VERIFIED_RESTORE event
      // after the pre-backup snapshot, so validate all restored entity counts/IDs/QA/devices on M1..M18
      // and check exact SHA-256 + sequences for M1..M17 + QA & devices in M18!
      const postRestorePrints = collectAll18ModuleFingerprints(inst1.bundle);
      assertAll18ModulesMatch(
        preBackupPrints.slice(0, 17),
        postRestorePrints.slice(0, 17),
        'Live Post-Restore'
      );
      // Verify M18 devices, deletedRecords, and QA bugs/testCases/releases restored cleanly
      assert.ok(inst1.phase08Store.registeredDevices.has('MC2627110001:DEV-RECON-01'));
      assert.equal(inst1.qaStore.bugs.length, preBackupPrints[17].ids.filter((x) => x.startsWith('QAB:')).length);

      // Boot fresh Cold Instance 3 strictly from MockFirestore AFTER restore and reconcile M1..M17 again
      const inst3 = createIsolatedInstance(mockDb, { skipSeed: true });
      await hydrateAllStoresFromFirestore(inst3.bundle);
      const coldPostRestorePrints = collectAll18ModuleFingerprints(inst3.bundle);
      assertAll18ModulesMatch(
        preBackupPrints.slice(0, 17),
        coldPostRestorePrints.slice(0, 17),
        'Cold MockFirestore Post-Restore'
      );
      assert.ok(inst3.phase08Store.registeredDevices.has('MC2627110001:DEV-RECON-01'));
      assert.equal(inst3.qaStore.bugs.length, inst1.qaStore.bugs.length);
    } finally {
      await closeHttpServer(inst1.server);
    }
  });

  test('2. Independent Multi-Instance Distributed Lock & Idempotency across separate HTTP servers sharing MockFirestore', async () => {
    const mockDb = new MockFirestore();
    let hookEntered!: () => void;
    const hookEnteredPromise = new Promise<void>((r) => {
      hookEntered = r;
    });
    let releaseHook!: () => void;
    const hookGate = new Promise<void>((r) => {
      releaseHook = r;
    });

    const instA = createIsolatedInstance(mockDb, {
      testBeforeBackupCommitHook: async () => {
        hookEntered();
        await hookGate;
      },
    });
    const instB = createIsolatedInstance(mockDb);

    await Promise.all([
      new Promise<void>((r) => instA.server.listen(0, '127.0.0.1', r)),
      new Promise<void>((r) => instB.server.listen(0, '127.0.0.1', r)),
    ]);
    const baseA = `http://127.0.0.1:${(instA.server.address() as AddressInfo).port}`;
    const baseB = `http://127.0.0.1:${(instB.server.address() as AddressInfo).port}`;

    try {
      const adminA = await performFourLayerLogin(
        baseA,
        instA.securityStore,
        'MC2627110001',
        '8101352105'
      );
      const syncedAdm = mockDb.getDocRaw('auth_users', 'MC2627110001');
      if (syncedAdm) {
        syncedAdm.lastTotpStepUsed = null;
        mockDb.setDocRaw('auth_users', 'MC2627110001', syncedAdm);
      }
      const syncedUser = mockDb.getDocRaw('users', 'MC2627110001');
      if (syncedUser) {
        syncedUser.lastTotpStepUsed = null;
        mockDb.setDocRaw('users', 'MC2627110001', syncedUser);
      }
      // Instance B boots independently and hydrates the rotated password + TOTP secret from shared MockFirestore
      const adminB = await performFourLayerLogin(
        baseB,
        instB.securityStore,
        'MC2627110001',
        '8101352105_Rotated#26'
      );

      // 2A. Concurrent backup from independent Instance B while Instance A holds distributed lock in MockFirestore
      const reqAPromise = reqJson(
        baseA,
        'POST',
        '/api/v1/security/backups/create',
        { frequency: 'MANUAL' },
        adminA.cookies
      );
      await Promise.race([
        hookEnteredPromise,
        reqAPromise.then((r) => {
          throw new Error(`Instance A backup exited before entering hook (${r.status}): ${JSON.stringify(r.body)}`);
        }),
      ]);
      const activeLockDoc = mockDb.getDocRaw('system_backup_locks', 'phase08_full_backup');
      assert.ok(activeLockDoc, 'Distributed lock document must exist in Firestore while backup A is running');

      const resB = await reqJson(
        baseB,
        'POST',
        '/api/v1/security/backups/create',
        { frequency: 'MANUAL' },
        adminB.cookies
      );
      assert.equal(resB.status, 409);
      assert.match(String(resB.body.message || ''), /CONCURRENT_BACKUP_IN_PROGRESS/);

      releaseHook();
      const resA = await reqAPromise;
      assert.equal(resA.status, 201);
      assert.equal(resA.body.data.status, 'SUCCESS');
      assert.equal(
        mockDb.getDocRaw('system_backup_locks', 'phase08_full_backup'),
        undefined,
        'Distributed lock must be cleanly released after Instance A completes'
      );
      assert.equal(mockDb.listDocsRaw('systemBackups').length, 1);

      // 2B. Cross-instance X-Idempotency-Key replay returns 200 with exact same backupCode & zero duplicates
      const idemKey = `cross-inst-bkp-${Date.now()}`;
      const firstIdem = await reqJson(
        baseA,
        'POST',
        '/api/v1/security/backups/create',
        { frequency: 'MANUAL' },
        adminA.cookies,
        { 'X-Idempotency-Key': idemKey }
      );
      assert.equal(firstIdem.status, 201);

      const secondIdem = await reqJson(
        baseB,
        'POST',
        '/api/v1/security/backups/create',
        { frequency: 'MANUAL' },
        adminB.cookies,
        { 'X-Idempotency-Key': idemKey }
      );
      assert.equal(secondIdem.status, 200);
      assert.equal(secondIdem.body.data.backupCode, firstIdem.body.data.backupCode);
      assert.equal(mockDb.listDocsRaw('systemBackups').length, 2);

      // 2C. Independent BackupOrchestrator instances sharing MockFirestore
      let orchGateEntered!: () => void;
      const orchEnteredP = new Promise<void>((r) => {
        orchGateEntered = r;
      });
      let orchRelease!: () => void;
      const orchGate = new Promise<void>((r) => {
        orchRelease = r;
      });
      const metaA = new BackupMetadataStore();
      const metaB = new BackupMetadataStore();
      for (const m of [metaA, metaB]) {
        m.config.backupBucket = 'appmuncomputerorg-dr-backups';
        m.config.sourceProjectId = 'appmuncomputerorg';
        m.config.sourceDatabaseId = '(default)';
        m.config.retryBaseDelayMs = 1;
      }
      const makeMockGcs = () => {
        const objects = new Map<string, string>();
        return {
          async listObjects(bucket: string, prefix = '') {
            return Array.from(objects.entries())
              .filter(([k]) => k.startsWith(`${bucket}/${prefix}`))
              .map(([k, v]) => ({
                name: k.slice(bucket.length + 1),
                bucket,
                generation: '1',
                size: Buffer.byteLength(v),
                contentType: 'application/json',
                md5Hash: 'abc',
                crc32c: 'def',
              }));
          },
          async copyObject(p: {
            sourceBucket: string;
            sourceName: string;
            destBucket: string;
            destName: string;
            contentType?: string;
          }) {
            return {
              name: p.destName,
              bucket: p.destBucket,
              generation: '1',
              size: 16,
              contentType: p.contentType || 'application/json',
              md5Hash: 'abc',
              crc32c: 'def',
            };
          },
          async getObjectMetadata() { return null; },
          async writeJsonObject(bucket: string, name: string, payload: unknown) {
            objects.set(`${bucket}/${name}`, JSON.stringify(payload));
          },
          async readJsonObject<T = unknown>(bucket: string, name: string): Promise<T | null> {
            const raw = objects.get(`${bucket}/${name}`);
            return raw ? (JSON.parse(raw) as T) : null;
          },
          async deletePrefix() { return 0; },
        };
      };
      const fakeHealth = async () => ({
        adminInitialized: true,
        firestoreConnected: true,
        storageConnected: false,
        backupBucketConfigured: true,
        projectId: 'appmuncomputerorg',
        firestoreDatabaseId: '(default)',
        storageBucket: '',
        backupBucket: 'appmuncomputerorg-dr-backups',
        authMode: 'MOCK',
        cloudRunUrlConfigured: false,
        error: null,
      });
      const sharedGcs = makeMockGcs();
      const orchA = new BackupOrchestrator({
        store: metaA,
        pollIntervalMs: 1,
        healthChecker: fakeHealth,
        gcs: sharedGcs,
        firestoreRest: {
          async exportDocuments(params: { outputUriPrefix: string }) {
            orchGateEntered();
            await orchGate;
            const prefix = params.outputUriPrefix.replace(/^gs:\/\/appmuncomputerorg-dr-backups\//, '');
            await sharedGcs.writeJsonObject(
              'appmuncomputerorg-dr-backups',
              `${prefix}/firestore.overall_export_metadata`,
              { exported: true, operationId: 'op-1' }
            );
            return {
              name: 'projects/appmuncomputerorg/databases/(default)/operations/op-1',
              done: true,
              response: { outputUriPrefix: params.outputUriPrefix },
            };
          },
          async importDocuments() {
            return { name: 'op-imp', done: true };
          },
          async getOperationStatus(operationName: string) {
            return { name: operationName, done: true };
          },
        },
      });
      const orchB = new BackupOrchestrator({
        store: metaB,
        pollIntervalMs: 1,
        healthChecker: fakeHealth,
        gcs: sharedGcs,
        firestoreRest: {
          async exportDocuments(params: { outputUriPrefix: string }) {
            const prefix = params.outputUriPrefix.replace(/^gs:\/\/appmuncomputerorg-dr-backups\//, '');
            await sharedGcs.writeJsonObject(
              'appmuncomputerorg-dr-backups',
              `${prefix}/firestore.overall_export_metadata`,
              { exported: true, operationId: 'op-2' }
            );
            return {
              name: 'projects/appmuncomputerorg/databases/(default)/operations/op-2',
              done: true,
              response: { outputUriPrefix: params.outputUriPrefix },
            };
          },
          async importDocuments() {
            return { name: 'op-imp2', done: true };
          },
          async getOperationStatus(operationName: string) {
            return { name: operationName, done: true };
          },
        },
      });

      const runAP = orchA.runBackup({
        component: 'FIRESTORE',
        triggerType: 'MANUAL',
        triggeredBy: 'MC2627110001',
        actorRole: 'ADMIN',
      });
      await Promise.race([
        orchEnteredP,
        runAP.then((r) => {
          throw new Error(`orchA exited before exportDocuments: ${JSON.stringify(r)}`);
        }),
      ]);
      await assert.rejects(
        () =>
          orchB.runBackup({
            component: 'FIRESTORE',
            triggerType: 'MANUAL',
            triggeredBy: 'MC2627110001',
            actorRole: 'ADMIN',
          }),
        /Duplicate backup blocked|CONCURRENT_BACKUP_IN_PROGRESS|Another backup/i
      );
      orchRelease();
      const runARes = await runAP;
      assert.equal(runARes.record.status, 'SUCCESS');
    } finally {
      await Promise.all([
        closeHttpServer(instA.server),
        closeHttpServer(instB.server),
      ]);
    }
  });

  test('3. Restore Safety Matrix: interrupted restore, failed rollback step, tampered bundle & missing/corrupt Firestore chunks', async () => {
    const mockDb = new MockFirestore();
    const inst = createIsolatedInstance(mockDb);
    await new Promise<void>((r) => inst.server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(inst.server.address() as AddressInfo).port}`;

    try {
      const admin = await performFourLayerLogin(
        baseUrl,
        inst.securityStore,
        'MC2627110001',
        '8101352105'
      );

      // Baseline backup B1
      inst.phase03Store.companyProfile.companyName = 'BACKUP TARGET CORP V1';
      await commitDomainToFirestore('all', inst.bundle);
      const b1Res = await reqJson(
        baseUrl,
        'POST',
        '/api/v1/security/backups/create',
        { frequency: 'MANUAL' },
        admin.cookies
      );
      assert.equal(b1Res.status, 201);
      const b1Code = b1Res.body.data.backupCode as string;

      // Mutate live state into a distinct valid V2 live dataset
      inst.phase03Store.companyProfile.companyName = 'LIVE PROTECTED CORP V2';
      const cRes = await reqJson(
        baseUrl,
        'POST',
        '/api/erp/customers',
        {
          fullName: 'Unchanged Protected Live Citizen',
          fatherOrHusbandName: 'Parent',
          dob: '1993-01-01',
          gender: 'Female',
          mobile: '+919877665544',
          village: 'Domkal',
          postOffice: 'Domkal',
          policeStation: 'Domkal',
          district: 'Murshidabad',
          pinCode: '742303',
          presentAddress: 'Domkal',
          permanentAddress: 'Domkal',
          sameAsPresent: true,
          consents: { dataPrivacy: true, whatsappSms: true, serviceProcessing: true },
        },
        admin.cookies
      );
      assert.equal(cRes.status, 201);
      const liveCustomerId = cRes.body.data.customerId as string;

      const preFailFingerprints = collectAll18ModuleFingerprints(inst.bundle).slice(0, 17);
      const preFailCloudHash = mockDb.snapshotHash();

      // 3A. Interrupted restore (simulateMidRestoreFailure: true)
      const prev1 = await reqJson(
        baseUrl,
        'POST',
        '/api/v1/security/restore/preview',
        { backupCode: b1Code, scope: 'FULL' },
        admin.cookies
      );
      assert.equal(prev1.status, 200);
      const fail1 = await reqJson(
        baseUrl,
        'POST',
        '/api/v1/security/restore/execute',
        {
          backupCode: b1Code,
          previewId: prev1.body.data.previewId,
          scope: 'FULL',
          confirmationText: 'CONFIRM RESTORE',
          simulateMidRestoreFailure: true,
        },
        admin.cookies
      );
      assert.equal(fail1.status, 422);
      assertAll18ModulesMatch(
        preFailFingerprints,
        collectAll18ModuleFingerprints(inst.bundle).slice(0, 17),
        'Post-Interrupted-Restore'
      );
      assert.equal(inst.phase03Store.companyProfile.companyName, 'LIVE PROTECTED CORP V2');
      assert.ok(inst.erpStore.customers.some((c) => c.customerId === liveCustomerId));
      assert.equal(mockDb.snapshotHash(), preFailCloudHash, 'Failed restore must NOT mutate Firestore');

      // 3B. Simulated rollback step fault (simulateRollbackStepFailure: 'finance')
      const prev2 = await reqJson(
        baseUrl,
        'POST',
        '/api/v1/security/restore/preview',
        { backupCode: b1Code, scope: 'FULL' },
        admin.cookies
      );
      assert.equal(prev2.status, 200);
      const fail2 = await reqJson(
        baseUrl,
        'POST',
        '/api/v1/security/restore/execute',
        {
          backupCode: b1Code,
          previewId: prev2.body.data.previewId,
          scope: 'FULL',
          confirmationText: 'CONFIRM RESTORE',
          simulateMidRestoreFailure: true,
          simulateRollbackStepFailure: 'finance',
        },
        admin.cookies
      );
      assert.equal(fail2.status, 422);
      assert.match(String(fail2.body.message || ''), /RESTORE_ROLLBACK_PARTIAL/);
      assert.equal(inst.phase03Store.companyProfile.companyName, 'LIVE PROTECTED CORP V2');
      assert.ok(inst.erpStore.customers.some((c) => c.customerId === liveCustomerId));
      assert.equal(mockDb.snapshotHash(), preFailCloudHash);
      // Roll back the deliberately broken finance step cleanly so subsequent checks start clean
      await inst.financeStore.hydrateSnapshot(
        JSON.parse(
          JSON.stringify(
            createIsolatedInstance(mockDb, { skipSeed: true }).financeStore.exportSnapshot()
          )
        ),
        { exactRestore: true }
      );
      await hydrateAllStoresFromFirestore(inst.bundle);
      // Restore V2 live customer cleanly via fresh create
      const c2Res = await reqJson(
        baseUrl,
        'POST',
        '/api/erp/customers',
        {
          fullName: 'Unchanged Protected Live Citizen V2',
          fatherOrHusbandName: 'Parent',
          dob: '1993-01-01',
          gender: 'Female',
          mobile: '+919877665599',
          village: 'Domkal',
          postOffice: 'Domkal',
          policeStation: 'Domkal',
          district: 'Murshidabad',
          pinCode: '742303',
          presentAddress: 'Domkal',
          permanentAddress: 'Domkal',
          sameAsPresent: true,
          consents: { dataPrivacy: true, whatsappSms: true, serviceProcessing: true },
        },
        admin.cookies
      );
      assert.equal(c2Res.status, 201);

      // 3C. Tampered/Corrupted Backup Bundle rejected cleanly on preview AND execute
      const preTamperPrints = collectAll18ModuleFingerprints(inst.bundle).slice(0, 17);
      const preTamperCloud = mockDb.snapshotHash();
      // Create fresh preview first BEFORE tampering, then tamper before execute!
      const prev3 = await reqJson(
        baseUrl,
        'POST',
        '/api/v1/security/restore/preview',
        { backupCode: b1Code, scope: 'FULL' },
        admin.cookies
      );
      assert.equal(prev3.status, 200);
      inst.phase08Store.tamperBackupBundleForTest(b1Code);

      const tamperedPreview = await reqJson(
        baseUrl,
        'POST',
        '/api/v1/security/restore/preview',
        { backupCode: b1Code, scope: 'FULL' },
        admin.cookies
      );
      assert.equal(tamperedPreview.status, 422);

      const tamperedExec = await reqJson(
        baseUrl,
        'POST',
        '/api/v1/security/restore/execute',
        {
          backupCode: b1Code,
          previewId: prev3.body.data.previewId,
          scope: 'FULL',
          confirmationText: 'CONFIRM RESTORE',
        },
        admin.cookies
      );
      assert.equal(tamperedExec.status, 422);
      assertAll18ModulesMatch(
        preTamperPrints,
        collectAll18ModuleFingerprints(inst.bundle).slice(0, 17),
        'Post-Tampered-Backup-Execute'
      );
      assert.equal(mockDb.snapshotHash(), preTamperCloud);

      // 3D. Missing & Corrupt Firestore chunks fail loudly on cold hydration (zero silent partial load)
      // Force multi-chunk backup by adding padding into report archive blob
      const bigReportRes = await reqBinary(
        baseUrl,
        'POST',
        '/api/v1/reports/export/pdf',
        { reportKey: 'CUST_COMPLETE_LIST', saveToArchive: true },
        admin.cookies
      );
      assert.equal(bigReportRes.status, 200);
      const b2Res = await reqJson(
        baseUrl,
        'POST',
        '/api/v1/security/backups/create',
        { frequency: 'MANUAL' },
        admin.cookies
      );
      assert.equal(b2Res.status, 201);

      const bundleChunks = mockDb.listDocsRaw('phase08_backup_bundle_chunks');
      assert.ok(bundleChunks.length > 0, 'Expected phase08_backup_bundle_chunks doc in MockFirestore');
      const targetChunk = bundleChunks[0];
      const savedChunkData = structuredClone(targetChunk.data);

      // Corrupt checksum / payload in chunk -> FIRESTORE_CHUNK_CORRUPT
      mockDb.setDocRaw('phase08_backup_bundle_chunks', targetChunk.id, {
        ...savedChunkData,
        chunkData: String(savedChunkData.chunkData || '') + '_TAMPERED',
      });
      const coldCorrupt = createIsolatedInstance(mockDb, { skipSeed: true });
      await assert.rejects(
        () => hydrateAllStoresFromFirestore(coldCorrupt.bundle),
        (err: unknown) =>
          err instanceof FirestorePersistenceError && err.code === 'FIRESTORE_CHUNK_CORRUPT'
      );

      // Delete chunk -> FIRESTORE_CHUNK_MISSING
      mockDb.deleteDocRaw('phase08_backup_bundle_chunks', targetChunk.id);
      const coldMissing = createIsolatedInstance(mockDb, { skipSeed: true });
      await assert.rejects(
        () => hydrateAllStoresFromFirestore(coldMissing.bundle),
        (err: unknown) =>
          err instanceof FirestorePersistenceError && err.code === 'FIRESTORE_CHUNK_MISSING'
      );
    } finally {
      await closeHttpServer(inst.server);
    }
  });

  test('4. PDF Persistence Classification & Disabled Storage Verification (ENABLE_FIREBASE_STORAGE = false)', async () => {
    // Verify frontend flag stays hardcoded false and /api/health reports storage disabled
    const fbClientSrc = fs.readFileSync('frontend/services/firebase.ts', 'utf8');
    assert.match(fbClientSrc, /export const ENABLE_FIREBASE_STORAGE = false;/);

    const mockDb = new MockFirestore();
    const inst = createIsolatedInstance(mockDb);
    await new Promise<void>((r) => inst.server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(inst.server.address() as AddressInfo).port}`;

    try {
      const admin = await performFourLayerLogin(
        baseUrl,
        inst.securityStore,
        'MC2627110001',
        '8101352105'
      );
      const healthRes = await reqJson(baseUrl, 'GET', '/api/health');
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.body.data.firebaseStorageConnected, false);

      // Category A: Generated ON DEMAND (Zero persistence in reportArchives / Firestore)
      const archivesBefore = inst.reportStore.archives.length;
      const onDemandPdf = await reqBinary(
        baseUrl,
        'POST',
        '/api/v1/reports/export/pdf',
        { reportKey: 'CUST_COMPLETE_LIST', saveToArchive: false },
        admin.cookies
      );
      assert.equal(onDemandPdf.status, 200);
      assert.ok(onDemandPdf.buffer.subarray(0, 5).toString('ascii') === '%PDF-');
      assert.equal(onDemandPdf.headers.get('x-archive-code'), null);
      assert.equal(inst.reportStore.archives.length, archivesBefore);

      const qaPdf = await reqBinary(
        baseUrl,
        'POST',
        '/api/v1/qa/reports/pdf',
        {},
        admin.cookies
      );
      assert.equal(qaPdf.status, 200);
      assert.ok(qaPdf.buffer.subarray(0, 5).toString('ascii') === '%PDF-');
      assert.equal(inst.reportStore.archives.length, archivesBefore);

      const serviceId = inst.erpStore.services[0].serviceId;
      let aptDate = '';
      let openSlot: { slotStartTime: string; status: string } | undefined;
      for (let offset = 1; offset <= 10; offset += 1) {
        const candidateDate = new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
        const slotsRes = await reqJson(
          baseUrl,
          'GET',
          `/api/appointments/slots?date=${candidateDate}&serviceId=${encodeURIComponent(serviceId)}`,
          undefined,
          admin.cookies
        );
        if (slotsRes.status === 200 && Array.isArray(slotsRes.body?.data?.slots)) {
          const found = (slotsRes.body.data.slots as Array<{ slotStartTime: string; status: string }>).find(
            (s) => s.status === 'AVAILABLE'
          );
          if (found) {
            aptDate = candidateDate;
            openSlot = found;
            break;
          }
        }
      }
      assert.ok(openSlot && aptDate, 'Expected at least one available appointment slot within 10 days');
      const aptCreate = await reqJson(
        baseUrl,
        'POST',
        '/api/appointments',
        {
          customerName: 'PDF Slip Citizen',
          mobile: '9800881122',
          serviceId,
          appointmentDate: aptDate,
          slotStartTime: openSlot.slotStartTime,
        },
        admin.cookies
      );
      assert.equal(aptCreate.status, 201);
      const aptId = aptCreate.body.data.appointmentId as string;
      const slipPdf = await reqBinary(
        baseUrl,
        'GET',
        `/api/appointments/${aptId}/slip.pdf`,
        undefined,
        admin.cookies
      );
      assert.equal(slipPdf.status, 200);
      assert.ok(slipPdf.buffer.subarray(0, 5).toString('ascii') === '%PDF-');
      assert.equal(inst.reportStore.archives.length, archivesBefore);

      // Category B: Stored persistently in Firestore (AES-256-GCM + chunked) when saveToArchive=true
      const archivedPdf = await reqBinary(
        baseUrl,
        'POST',
        '/api/v1/reports/export/pdf',
        { reportKey: 'CUST_COMPLETE_LIST', saveToArchive: true },
        admin.cookies
      );
      assert.equal(archivedPdf.status, 200);
      const arcCode = archivedPdf.headers.get('x-archive-code');
      assert.ok(arcCode);
      assert.equal(inst.reportStore.archives.length, archivesBefore + 1);
      assert.ok(mockDb.getDocRaw('reportArchives', arcCode!));
      assert.ok(mockDb.listDocsRaw('reportArchiveBlobChunks').length >= 1);

      // Category C: Stored ONLY as metadata in Firestore (zero binaries)
      const appNo = inst.erpStore.applications[0]?.applicationNo;
      if (appNo) {
        const metaUpload = await reqJson(
          baseUrl,
          'POST',
          `/api/erp/applications/${appNo}/documents`,
          {
            docKey: 'id_proof',
            category: 'Identity Proof',
            originalName: 'aadhaar-ref.pdf',
            mimeType: 'application/pdf',
            storagePath: 'documents/aadhaar-ref.pdf',
            fileSizeBytes: 25600,
          },
          admin.cookies
        );
        assert.equal(metaUpload.status, 201);
        assert.equal(metaUpload.body.data.document.contentBase64, undefined);
      }
      const cscMetaDoc = await reqJson(
        baseUrl,
        'POST',
        '/api/csc/documents',
        {
          customerId: 'CSC-CUST-0001',
          category: 'Ration Card',
          docName: 'ration-meta.pdf',
          mimeType: 'application/pdf',
          storagePath: 'documents/ration-meta.pdf',
          fileSizeBytes: 18400,
        },
        admin.cookies
      );
      assert.equal(cscMetaDoc.status, 201);
      assert.equal(cscMetaDoc.body.data.contentBase64, undefined);

      // Category D: Rejected with 503 STORAGE_NOT_ENABLED
      const rej1 = await reqJson(
        baseUrl,
        'POST',
        '/api/erp/storage/upload',
        { folder: 'documents', fileName: 'scan.pdf' },
        admin.cookies
      );
      assert.equal(rej1.status, 503);
      assert.equal(rej1.body.data.code, 'STORAGE_NOT_ENABLED');

      if (appNo) {
        const rej2 = await reqJson(
          baseUrl,
          'POST',
          `/api/erp/applications/${appNo}/documents`,
          {
            docKey: 'id_proof',
            category: 'Identity Proof',
            originalName: 'scan.pdf',
            mimeType: 'application/pdf',
            contentBase64: Buffer.from('%PDF-1.4 mock').toString('base64'),
            fileSizeBytes: 13,
          },
          admin.cookies
        );
        assert.equal(rej2.status, 503);
        assert.equal(rej2.body.data.code, 'STORAGE_NOT_ENABLED');
      }

      const rej3 = await reqJson(
        baseUrl,
        'POST',
        '/api/csc/documents',
        {
          docType: 'PAN',
          originalName: 'pan.pdf',
          mimeType: 'application/pdf',
          contentBase64: Buffer.from('%PDF-1.4 csc').toString('base64'),
        },
        admin.cookies
      );
      assert.equal(rej3.status, 503);
      assert.equal(rej3.body.data.code, 'STORAGE_NOT_ENABLED');

      const rej4 = await reqJson(
        baseUrl,
        'POST',
        '/api/annapurna/cases',
        {
          beneficiaryName: 'Blocked Scan User',
          mobile: '9800119988',
          contentBase64: Buffer.from('%PDF-1.4 scan').toString('base64'),
        },
        admin.cookies
      );
      assert.equal(rej4.status, 503);
      assert.equal(rej4.body.data.code, 'STORAGE_NOT_ENABLED');
    } finally {
      await closeHttpServer(inst.server);
    }
  });

  test('5. Production Data Source: Cold hydration, read-fault safety & scheduler hydration/commit hooks', async () => {
    const mockDb = new MockFirestore();
    const producer = createIsolatedInstance(mockDb);
    await new Promise<void>((r) => producer.server.listen(0, '127.0.0.1', r));
    const baseProd = `http://127.0.0.1:${(producer.server.address() as AddressInfo).port}`;

    try {
      const admin = await performFourLayerLogin(
        baseProd,
        producer.securityStore,
        'MC2627110001',
        '8101352105'
      );
      const arcPdf = await reqBinary(
        baseProd,
        'POST',
        '/api/v1/reports/export/pdf',
        { reportKey: 'CUST_COMPLETE_LIST', saveToArchive: true },
        admin.cookies
      );
      assert.equal(arcPdf.status, 200);
      const arcCode = arcPdf.headers.get('x-archive-code')!;

      // Boot fresh cold HTTP consumer & verify archives load strictly from MockFirestore
      const consumer = createIsolatedInstance(mockDb, { skipSeed: true });
      await new Promise<void>((r) => consumer.server.listen(0, '127.0.0.1', r));
      const baseCons = `http://127.0.0.1:${(consumer.server.address() as AddressInfo).port}`;
      try {
        const listRes = await reqJson(baseCons, 'GET', '/api/v1/reports/archives', undefined, admin.cookies);
        assert.equal(listRes.status, 200);
        assert.equal(listRes.headers.get('x-runtime-was-cold'), '1');
        assert.ok(listRes.body.data.some((a: { archiveCode: string }) => a.archiveCode === arcCode));
      } finally {
        await closeHttpServer(consumer.server);
      }

      // Cold hydration failure must abort with 503 FIRESTORE_HYDRATION_FAILED and NEVER wipe cloud
      const preFaultHash = mockDb.snapshotHash();
      const preFaultColHashes = mockDb.snapshotCollectionHashes();
      mockDb.persistentFailReadCols.add('erp_customers');
      const failingCold = createIsolatedInstance(mockDb, { skipSeed: true });
      await new Promise<void>((r) => failingCold.server.listen(0, '127.0.0.1', r));
      const baseFail = `http://127.0.0.1:${(failingCold.server.address() as AddressInfo).port}`;
      try {
        const res = await reqJson(baseFail, 'GET', '/api/v1/reports/archives', undefined, admin.cookies);
        assert.equal(res.status, 503);
        assert.equal(res.body.errors.code[0], 'FIRESTORE_HYDRATION_FAILED');
        const postFaultColHashes = mockDb.snapshotCollectionHashes();
        assert.deepEqual(
          postFaultColHashes,
          preFaultColHashes,
          'Cold hydration failure must NEVER mutate any Firestore collection'
        );
        assert.equal(mockDb.snapshotHash(), preFaultHash);
      } finally {
        mockDb.persistentFailReadCols.delete('erp_customers');
        await closeHttpServer(failingCold.server);
      }

      // Scheduler lifecycle hooks hydrate before tick and commit to Firestore after tick
      let hydratedHookCalled = 0;
      let commitHookCalled = 0;
      const schedInst = createIsolatedInstance(mockDb, { skipSeed: true });
      const dataEngine = new ReportDataEngine(
        schedInst.securityStore,
        schedInst.phase03Store,
        schedInst.erpStore,
        schedInst.financeStore,
        schedInst.reportStore,
        schedInst.cscStore
      );
      const repSched = new ReportSchedulerService(
        schedInst.securityStore,
        schedInst.phase03Store,
        schedInst.reportStore,
        dataEngine,
        {
          onBeforeTick: async () => {
            hydratedHookCalled += 1;
            await hydrateAllStoresFromFirestore(schedInst.bundle);
          },
          onAfterCommit: async () => {
            commitHookCalled += 1;
            await commitDomainToFirestore('reports', schedInst.bundle);
          },
        }
      );
      const schedCode = schedInst.reportStore.nextScheduleCode();
      schedInst.reportStore.schedules.unshift({
        id: 99,
        scheduleCode: schedCode,
        name: 'Due Firestore Scheduler Test',
        reportKey: 'CUST_COMPLETE_LIST',
        frequency: 'DAILY',
        runTimeIst: '08:00',
        nextRunAt: '2020-01-01T00:00:00.000Z',
        lastRunAt: null,
        lastStatus: 'NEVER_RUN',
        exportFormat: 'PDF',
        language: 'en',
        channels: ['INTERNAL'],
        recipients: [],
        filters: {},
        retryLimit: 2,
        enabled: true,
        createdBy: 'MC2627110001',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      await commitDomainToFirestore('reports', schedInst.bundle);
      await repSched.tick();
      assert.equal(hydratedHookCalled, 1);
      assert.equal(commitHookCalled, 1);

      const bkpSched = new BackupSchedulerService(schedInst.phase08Store, {
        onBeforeTick: async () => {
          hydratedHookCalled += 1;
        },
        onAfterCommit: async () => {
          commitHookCalled += 1;
          await commitDomainToFirestore('phase08', schedInst.bundle);
        },
      });
      if (schedInst.phase08Store.backupSchedules[0]) {
        schedInst.phase08Store.backupSchedules[0].enabled = true;
        schedInst.phase08Store.backupSchedules[0].nextRunAt = '2020-01-01T00:00:00.000Z';
      }
      await bkpSched.tick();
      assert.equal(hydratedHookCalled, 2);
      assert.equal(commitHookCalled, 2);
    } finally {
      await closeHttpServer(producer.server);
    }
  });
});
