import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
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
import { BackupMetadataStore } from '../server/backup/backupMetadataStore';
import { seedTestFixtures } from '../server/testFixtures';
import { setFirestoreTestAdapter } from '../server/firebaseAdminDb';
import { resolveDomainsForApiPath } from '../server/firestoreRepo';
import { performFourLayerLogin, seedLegacyTestUser } from './testAuthHelper';
import { erpApi } from '../frontend/services/erpApi';
import {
  SecurityApiError,
  setAuthToken,
  setCsrfToken,
} from '../frontend/services/securityApi';
import {
  classifyCustomerRegistrationError,
  recoverCustomerReservationAfterUncertainError,
} from '../frontend/services/customerReservationRecovery';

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
    private readonly db: ReservationMockFirestore,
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
    private readonly db: ReservationMockFirestore,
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
  constructor(private readonly db: ReservationMockFirestore) {}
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

class ReservationMockFirestore {
  readonly cols = new Map<string, Map<string, PlainDoc>>();
  public txDelayMs = 0;
  public docWriteHook:
    | ((col: string, id: string, data: PlainDoc, opts?: { merge?: boolean }) => Error | null)
    | null = null;
  public txCommitHook:
    | ((staged: Array<{ kind: string; ref: MockDocRef; data?: PlainDoc }>) => Error | null)
    | null = null;
  private txTail: Promise<unknown> = Promise.resolve();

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
      if (this.txDelayMs > 0) {
        await new Promise((r) => setTimeout(r, this.txDelayMs));
      }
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
    this.txTail = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }
}

async function createReservationServerInstance(options?: { seedFixtures?: boolean }) {
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const cscStore = new CscStore(erpStore, phase03Store);
  const annapurnaStore = new AnnapurnaStore(erpStore, phase03Store);
  const financeStore = new FinanceStore(securityStore, phase03Store, erpStore);
  const reportStore = new ReportStore();
  const phase08Store = new Phase08Store(securityStore, phase03Store);
  const qaStore = new QaStore();
  const backupMetadataStore = new BackupMetadataStore();
  if (options?.seedFixtures !== false) {
    seedTestFixtures({ phase03Store, erpStore, financeStore });
  }

  const app = createApp(securityStore, {
    enableRateLimit: false,
    phase03Store,
    erpStore,
    cscStore,
    annapurnaStore,
    financeStore,
    reportStore,
    phase08Store,
    qaStore,
    backupMetadataStore,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    server,
    baseUrl,
    securityStore,
    phase03Store,
    erpStore,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function buildSessionFetchProxy(
  originalFetch: typeof fetch,
  baseUrl: string,
  cookies: Record<string, string>,
  interceptor?: (url: string, init: RequestInit | undefined, proceed: () => Promise<Response>) => Promise<Response>
): typeof fetch {
  const cookieHeader = Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');

  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const resolvedUrl = rawUrl.startsWith('/') ? `${baseUrl}${rawUrl}` : rawUrl;
    const headers = new Headers(init?.headers);
    if (cookieHeader && !headers.has('Cookie')) {
      headers.set('Cookie', cookieHeader);
    }
    if (cookies.mun_csrf && !headers.has('X-CSRF-Token')) {
      headers.set('X-CSRF-Token', cookies.mun_csrf);
    }
    const nextInit: RequestInit = { ...init, headers };
    const proceed = () => originalFetch(resolvedUrl, nextInit);
    if (interceptor) {
      return interceptor(rawUrl, nextInit, proceed);
    }
    return proceed();
  }) as typeof fetch;
}

async function rawJson(
  baseUrl: string,
  method: string,
  urlPath: string,
  cookies: Record<string, string>,
  body?: unknown,
  extraHeaders?: Record<string, string>
) {
  const cookieHeader = Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      ...(cookies.mun_csrf ? { 'X-CSRF-Token': cookies.mun_csrf } : {}),
      ...(extraHeaders ?? {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const parsed = await res.json().catch(() => ({}));
  return { status: res.status, body: parsed };
}

test('Test 1: Normal customer registration reserves sequential ID atomically and commits customer + Firestore reservation state', async () => {
  const mockDb = new ReservationMockFirestore();
  setFirestoreTestAdapter(mockDb as unknown as Firestore);
  const inst = await createReservationServerInstance();
  const originalFetch = globalThis.fetch;

  try {
    const admin = await performFourLayerLogin(inst.baseUrl, inst.securityStore, 'MC2627110001', '8101352105');
    setCsrfToken(admin.cookies.mun_csrf);
    globalThis.fetch = buildSessionFetchProxy(originalFetch, inst.baseUrl, admin.cookies);

    const idemKey = '11111111-1111-4111-8111-111111111101';
    const correlationId = 'corr_test1_normal';
    const draft = {
      fullName: 'Amina Khatun',
      mobile: '9831001101',
      village: 'Domkal',
      pinCode: '742303',
    };

    const reserveRes = await erpApi.reserveCustomerId(draft, {
      idempotencyKey: idemKey,
      correlationId,
    });
    assert.equal(reserveRes.success, true);
    assert.match(reserveRes.data.customerId, /^MCC-\d{4}-\d{2}-\d{6}$/);
    assert.equal(reserveRes.data.status, 'RESERVED');

    const resDocBefore = mockDb.getDocData('customerReservations', reserveRes.data.customerId);
    assert.equal(resDocBefore?.status, 'RESERVED');

    const createRes = await erpApi.createCustomer(
      {
        ...draft,
        reservedCustomerId: reserveRes.data.customerId,
        referenceNo: reserveRes.data.referenceNo,
        reservationIdempotencyKey: idemKey,
      },
      { idempotencyKey: `${idemKey}:create:1`, correlationId }
    );
    assert.equal(createRes.success, true);
    assert.equal(createRes.data.customerId, reserveRes.data.customerId);
    assert.equal(createRes.data.fullName, 'Amina Khatun');

    const resDocAfter = mockDb.getDocData('customerReservations', reserveRes.data.customerId);
    assert.equal(resDocAfter?.status, 'COMMITTED');
    assert.ok(mockDb.getDocData('erp_customers', reserveRes.data.customerId));
  } finally {
    globalThis.fetch = originalFetch;
    setAuthToken(null);
    setCsrfToken(null);
    setFirestoreTestAdapter(null);
    await inst.close();
  }
});

test('Test 2: Slow Firestore response bypasses heavy multi-domain coordinator and completes cleanly without client timeout', async () => {
  assert.deepEqual(
    resolveDomainsForApiPath('POST', '/api/erp/customers/reserve-id'),
    [],
    'reserve-id must bypass full-domain coordinator flush'
  );
  assert.deepEqual(
    resolveDomainsForApiPath('POST', '/api/erp/customers/verify-reservation'),
    [],
    'verify-reservation must bypass full-domain coordinator flush'
  );

  const mockDb = new ReservationMockFirestore();
  mockDb.txDelayMs = 450; // Simulate slow Firestore transaction latency
  setFirestoreTestAdapter(mockDb as unknown as Firestore);
  const inst = await createReservationServerInstance();
  const originalFetch = globalThis.fetch;

  try {
    const admin = await performFourLayerLogin(inst.baseUrl, inst.securityStore, 'MC2627110001', '8101352105');
    setCsrfToken(admin.cookies.mun_csrf);
    globalThis.fetch = buildSessionFetchProxy(originalFetch, inst.baseUrl, admin.cookies);

    const t0 = Date.now();
    const reserveRes = await erpApi.reserveCustomerId(
      { fullName: 'Slow Firestore Customer', mobile: '9831001102', village: 'Jalangi' },
      { idempotencyKey: '22222222-2222-4222-8222-222222222202', correlationId: 'corr_test2_slow' }
    );
    const elapsed = Date.now() - t0;
    assert.equal(reserveRes.success, true);
    assert.ok(elapsed >= 400, `Expected slow Firestore tx delay >= 400ms, got ${elapsed}ms`);
    assert.match(reserveRes.data.customerId, /^MCC-\d{4}-\d{2}-\d{6}$/);
  } finally {
    globalThis.fetch = originalFetch;
    setAuthToken(null);
    setCsrfToken(null);
    setFirestoreTestAdapter(null);
    await inst.close();
  }
});

test('Test 3: Browser timeout while server continues processing recovers reserved ID via verify-reservation and avoids false duplicate override', async () => {
  const mockDb = new ReservationMockFirestore();
  mockDb.txDelayMs = 250; // Slow enough to outlast 60ms browser abort while server completes tx cleanly
  setFirestoreTestAdapter(mockDb as unknown as Firestore);
  const inst = await createReservationServerInstance();
  const originalFetch = globalThis.fetch;

  try {
    const admin = await performFourLayerLogin(inst.baseUrl, inst.securityStore, 'MC2627110001', '8101352105');
    setCsrfToken(admin.cookies.mun_csrf);

    let reserveFinishedOnServer = false;
    globalThis.fetch = buildSessionFetchProxy(
      originalFetch,
      inst.baseUrl,
      admin.cookies,
      async (url, _init, proceed) => {
        if (url.includes('/api/erp/customers/reserve-id')) {
          // Send request WITHOUT signal so server finishes the 250ms tx cleanly,
          // while racing against _init.signal so the browser fetch rejects at 60ms!
          const serverPromise = originalFetch(`${inst.baseUrl}${url}`, {
            method: 'POST',
            headers: _init?.headers,
            body: _init?.body,
          }).then((r) => {
            reserveFinishedOnServer = true;
            return r;
          });
          serverPromise.catch(() => undefined);

          if (_init?.signal) {
            return await new Promise<Response>((resolve, reject) => {
              const sig = _init.signal!;
              if (sig.aborted) {
                const reason = sig.reason instanceof Error ? sig.reason : new Error('Timed out');
                reject(reason);
                return;
              }
              const onAbort = () => {
                const reason = sig.reason instanceof Error ? sig.reason : new Error('Timed out');
                reject(reason);
              };
              sig.addEventListener('abort', onAbort, { once: true });
              serverPromise.then(
                (r) => {
                  sig.removeEventListener('abort', onAbort);
                  resolve(r);
                },
                (err) => {
                  sig.removeEventListener('abort', onAbort);
                  reject(err);
                }
              );
            });
          }
          return serverPromise;
        }
        return proceed();
      }
    );

    const idemKey = '33333333-3333-4333-8333-333333333303';
    const payload = { fullName: 'Timeout Recovery Customer', mobile: '9831001103', village: 'Raninagar' };

    let caughtErr: unknown = null;
    try {
      await erpApi.reserveCustomerId(payload, {
        idempotencyKey: idemKey,
        correlationId: 'corr_test3_timeout',
        timeoutMs: 60,
      });
    } catch (e) {
      caughtErr = e;
    }

    assert.ok(caughtErr instanceof SecurityApiError, 'Expected SecurityApiError on timeout');
    assert.equal(caughtErr.code, 'REQUEST_TIMEOUT');
    assert.equal(caughtErr.commitStatus, 'UNCERTAIN');
    assert.match(caughtErr.message, /to avoid duplicates/i);

    const classified = classifyCustomerRegistrationError(caughtErr);
    assert.equal(
      classified.kind,
      'UNCERTAIN_NEEDS_VERIFY',
      'Timeout containing "avoid duplicates" must NEVER classify as DUPLICATE_CONFLICT'
    );

    // Wait until server finishes the slow Firestore reservation transaction
    await new Promise((r) => setTimeout(r, 320));
    assert.equal(reserveFinishedOnServer, true, 'Server should have continued and finished reserve-id');

    // Recover using SAME idempotencyKey
    const recovery = await recoverCustomerReservationAfterUncertainError({
      idempotencyKey: idemKey,
      verifyFn: (k) => erpApi.verifyCustomerReservation({ idempotencyKey: k }, { correlationId: 'corr_test3_verify' }),
    });
    assert.equal(recovery.outcome, 'RESERVED_RECOVERED');
    if (recovery.outcome !== 'RESERVED_RECOVERED') throw new Error('Expected RESERVED_RECOVERED');
    assert.match(recovery.customerId, /^MCC-\d{4}-\d{2}-\d{6}$/);

    // Complete registration with the recovered reserved ID -> no second ID allocated!
    const created = await erpApi.createCustomer(
      {
        ...payload,
        reservedCustomerId: recovery.customerId,
        referenceNo: recovery.referenceNo,
        reservationIdempotencyKey: idemKey,
      },
      { idempotencyKey: `${idemKey}:create:1`, correlationId: 'corr_test3_commit' }
    );
    assert.equal(created.data.customerId, recovery.customerId);
    assert.equal(mockDb.getColDocs('customerReservations').length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    setAuthToken(null);
    setCsrfToken(null);
    setFirestoreTestAdapter(null);
    await inst.close();
  }
});

test('Test 4: Lost response after successful reservation & after successful customer commit recovers cleanly without extra ID', async () => {
  const mockDb = new ReservationMockFirestore();
  setFirestoreTestAdapter(mockDb as unknown as Firestore);
  const inst = await createReservationServerInstance();
  const originalFetch = globalThis.fetch;

  try {
    const admin = await performFourLayerLogin(inst.baseUrl, inst.securityStore, 'MC2627110001', '8101352105');
    setCsrfToken(admin.cookies.mun_csrf);

    let dropReserveResponse = true;
    let dropCreateResponse = true;
    globalThis.fetch = buildSessionFetchProxy(
      originalFetch,
      inst.baseUrl,
      admin.cookies,
      async (url, _init, proceed) => {
        if (url.includes('/api/erp/customers/reserve-id') && dropReserveResponse) {
          dropReserveResponse = false;
          await proceed(); // Server completes HTTP 200 & writes Firestore, then socket drops before client receives response
          throw new TypeError('network connection dropped after reserve commit');
        }
        if (url === '/api/erp/customers' && dropCreateResponse) {
          dropCreateResponse = false;
          await proceed(); // Server commits customer, then socket drops before client receives response
          throw new TypeError('network connection dropped after customer commit');
        }
        return proceed();
      }
    );

    const idemKey = '44444444-4444-4444-8444-444444444404';
    const payload = { fullName: 'Lost Response Customer', mobile: '9831001104', village: 'Lalgola' };

    // Stage A: Reserve response lost on wire
    await assert.rejects(
      () => erpApi.reserveCustomerId(payload, { idempotencyKey: idemKey, correlationId: 'corr_test4_res' }),
      (err: unknown) =>
        err instanceof SecurityApiError &&
        classifyCustomerRegistrationError(err).kind === 'UNCERTAIN_NEEDS_VERIFY'
    );

    const recA = await recoverCustomerReservationAfterUncertainError({
      idempotencyKey: idemKey,
      verifyFn: (k) => erpApi.verifyCustomerReservation({ idempotencyKey: k }),
    });
    assert.equal(recA.outcome, 'RESERVED_RECOVERED');
    if (recA.outcome !== 'RESERVED_RECOVERED') throw new Error('Expected RESERVED_RECOVERED');
    const recoveredId = recA.customerId;

    // Stage B: Create response lost on wire after server commits customer
    await assert.rejects(
      () =>
        erpApi.createCustomer(
          {
            ...payload,
            reservedCustomerId: recoveredId,
            referenceNo: recA.referenceNo,
            reservationIdempotencyKey: idemKey,
          },
          { idempotencyKey: `${idemKey}:create:1`, correlationId: 'corr_test4_create' }
        ),
      (err: unknown) =>
        err instanceof SecurityApiError &&
        classifyCustomerRegistrationError(err).kind === 'UNCERTAIN_NEEDS_VERIFY'
    );

    const recB = await recoverCustomerReservationAfterUncertainError({
      idempotencyKey: idemKey,
      verifyFn: (k) => erpApi.verifyCustomerReservation({ idempotencyKey: k }),
    });
    assert.equal(recB.outcome, 'COMMITTED_RECOVERED');
    if (recB.outcome !== 'COMMITTED_RECOVERED') throw new Error('Expected COMMITTED_RECOVERED');
    assert.equal(recB.customerId, recoveredId);
    assert.equal(recB.customer?.fullName, 'Lost Response Customer');
    assert.equal(mockDb.getColDocs('customerReservations').length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    setAuthToken(null);
    setCsrfToken(null);
    setFirestoreTestAdapter(null);
    await inst.close();
  }
});

test('Test 5: Same-key retry with identical canonical payload returns exact same Customer ID with replayed=true', async () => {
  const mockDb = new ReservationMockFirestore();
  setFirestoreTestAdapter(mockDb as unknown as Firestore);
  const inst = await createReservationServerInstance();

  try {
    const admin = await performFourLayerLogin(inst.baseUrl, inst.securityStore, 'MC2627110001', '8101352105');
    const idemKey = '55555555-5555-4555-8555-555555555505';

    const r1 = await rawJson(
      inst.baseUrl,
      'POST',
      '/api/erp/customers/reserve-id',
      admin.cookies,
      { fullName: 'Replay User', mobile: '9831001105', village: 'Berhampore' },
      { 'Idempotency-Key': idemKey }
    );
    assert.equal(r1.status, 200);

    // Canonical whitespace & phone formatting variation with same customer identity
    const r2 = await rawJson(
      inst.baseUrl,
      'POST',
      '/api/erp/customers/reserve-id',
      admin.cookies,
      { fullName: '  Replay   User ', mobile: '+91 9831001105', village: 'berhampore' },
      { 'Idempotency-Key': idemKey }
    );
    assert.equal(r2.status, 200);
    assert.equal(r2.body.data.customerId, r1.body.data.customerId);
    assert.equal(r2.body.data.replayed, true);
    assert.equal(mockDb.getColDocs('customerReservations').length, 1);
  } finally {
    setFirestoreTestAdapter(null);
    await inst.close();
  }
});

test('Test 6: Same-key with modified payload is rejected safely (409 IDEMPOTENCY_KEY_PAYLOAD_MISMATCH) without allocating a new ID', async () => {
  const mockDb = new ReservationMockFirestore();
  setFirestoreTestAdapter(mockDb as unknown as Firestore);
  const inst = await createReservationServerInstance();
  const originalFetch = globalThis.fetch;

  try {
    const admin = await performFourLayerLogin(inst.baseUrl, inst.securityStore, 'MC2627110001', '8101352105');
    setCsrfToken(admin.cookies.mun_csrf);
    globalThis.fetch = buildSessionFetchProxy(originalFetch, inst.baseUrl, admin.cookies);

    const idemKey = '66666666-6666-4666-8666-666666666606';
    const first = await erpApi.reserveCustomerId(
      { fullName: 'Original Name', mobile: '9831001106', village: 'Domkal' },
      { idempotencyKey: idemKey }
    );
    assert.equal(first.success, true);

    let errCaught: unknown = null;
    try {
      await erpApi.reserveCustomerId(
        { fullName: 'Completely Different Person', mobile: '9831009999', village: 'Islampur' },
        { idempotencyKey: idemKey }
      );
    } catch (e) {
      errCaught = e;
    }

    assert.ok(errCaught instanceof SecurityApiError);
    assert.equal(errCaught.status, 409);
    assert.equal(errCaught.code, 'IDEMPOTENCY_KEY_PAYLOAD_MISMATCH');
    const classified = classifyCustomerRegistrationError(errCaught);
    assert.equal(classified.kind, 'PAYLOAD_CONFLICT', 'Payload mismatch must NOT open duplicate override modal');
    assert.equal(mockDb.getColDocs('customerReservations').length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    setAuthToken(null);
    setCsrfToken(null);
    setFirestoreTestAdapter(null);
    await inst.close();
  }
});

test('Test 7: Concurrent requests from separate server instances allocate distinct sequential IDs and allow cross-instance Staff commit', async () => {
  const sharedDb = new ReservationMockFirestore();
  setFirestoreTestAdapter(sharedDb as unknown as Firestore);
  const instA = await createReservationServerInstance();
  const instB = await createReservationServerInstance();

  try {
    // Seed distinct Staff users in both instances so single-session policies never conflict concurrently,
    // and ensure staffA exists on instB for the cross-instance Staff commit check.
    const staffACreds = {
      role: 'STAFF' as const,
      fullName: 'Counter Staff A',
      mobile: '+919861112233',
      email: 'staff.a.concurrent@muncomputer.local',
      password: 'StaffStrong@2026!',
      customPermissions: { 'customers.VIEW': true, 'customers.ADD': true, 'customers.EDIT': false },
    };
    const staffBCreds = {
      role: 'STAFF' as const,
      fullName: 'Counter Staff B',
      mobile: '+919861112244',
      email: 'staff.b.concurrent@muncomputer.local',
      password: 'StaffStrong@2026!',
      customPermissions: { 'customers.VIEW': true, 'customers.ADD': true, 'customers.EDIT': false },
    };
    const staffA_onA = seedLegacyTestUser(instA.securityStore, staffACreds); // MCLEG0000003
    const staffA_onB = seedLegacyTestUser(instB.securityStore, staffACreds); // MCLEG0000003
    const staffB_onB = seedLegacyTestUser(instB.securityStore, staffBCreds); // MCLEG0000004
    assert.equal(staffA_onA.userId, staffA_onB.userId);

    const loginA = await performFourLayerLogin(instA.baseUrl, instA.securityStore, staffA_onA.userId, staffA_onA.password);
    const loginB = await performFourLayerLogin(instB.baseUrl, instB.securityStore, staffB_onB.userId, staffB_onB.password);
    const adminA = await performFourLayerLogin(instA.baseUrl, instA.securityStore, 'MC2627110001', '8101352105');
    const managerB = await performFourLayerLogin(instB.baseUrl, instB.securityStore, 'MC2627110002', 'Manager@2026!');

    const concurrentReqs = [
      rawJson(
        instA.baseUrl,
        'POST',
        '/api/erp/customers/reserve-id',
        loginA.cookies,
        { fullName: 'Conc 1', mobile: '9831001201', village: 'Domkal' },
        { 'Idempotency-Key': '77777777-0001-4000-8000-000000000001' }
      ),
      rawJson(
        instB.baseUrl,
        'POST',
        '/api/erp/customers/reserve-id',
        loginB.cookies,
        { fullName: 'Conc 2', mobile: '9831001202', village: 'Domkal' },
        { 'Idempotency-Key': '77777777-0002-4000-8000-000000000002' }
      ),
      rawJson(
        instA.baseUrl,
        'POST',
        '/api/erp/customers/reserve-id',
        adminA.cookies,
        { fullName: 'Conc 3', mobile: '9831001203', village: 'Jalangi' },
        { 'Idempotency-Key': '77777777-0003-4000-8000-000000000003' }
      ),
      rawJson(
        instB.baseUrl,
        'POST',
        '/api/erp/customers/reserve-id',
        managerB.cookies,
        { fullName: 'Conc 4', mobile: '9831001204', village: 'Lalgola' },
        { 'Idempotency-Key': '77777777-0004-4000-8000-000000000004' }
      ),
    ];

    const results = await Promise.all(concurrentReqs);
    for (const r of results) {
      assert.equal(r.status, 200, `Concurrent reserve failed: ${JSON.stringify(r.body)}`);
    }
    const ids = results.map((r) => String(r.body.data.customerId));
    assert.equal(new Set(ids).size, 4, `Expected 4 unique sequential IDs, got ${ids.join(', ')}`);

    // Cross-instance Staff commit: same Staff (staffA) reserved ID[0] on Instance A, now routes to Instance B and commits!
    const staffALoginOnB = await performFourLayerLogin(
      instB.baseUrl,
      instB.securityStore,
      staffA_onB.userId,
      staffA_onB.password
    );
    const crossCreate = await rawJson(instB.baseUrl, 'POST', '/api/erp/customers', staffALoginOnB.cookies, {
      fullName: 'Conc 1',
      mobile: '9831001201',
      village: 'Domkal',
      reservedCustomerId: ids[0],
      referenceNo: results[0].body.data.referenceNo,
      reservationIdempotencyKey: '77777777-0001-4000-8000-000000000001',
    });
    assert.equal(crossCreate.status, 201, `Cross-instance Staff commit failed: ${JSON.stringify(crossCreate.body)}`);
    assert.equal(crossCreate.body.data.customerId, ids[0]);
  } finally {
    setFirestoreTestAdapter(null);
    await Promise.all([instA.close(), instB.close()]);
  }
});

test('Test 8: Server restart followed by reservation verification & failed creation preserves reservation durably', async () => {
  const sharedDb = new ReservationMockFirestore();
  setFirestoreTestAdapter(sharedDb as unknown as Firestore);
  const inst1 = await createReservationServerInstance();

  const idemKey = '88888888-8888-4888-8888-888888888808';
  let reservedCid = '';
  let reservedRef = '';

  try {
    const admin1 = await performFourLayerLogin(inst1.baseUrl, inst1.securityStore, 'MC2627110001', '8101352105');
    const r = await rawJson(
      inst1.baseUrl,
      'POST',
      '/api/erp/customers/reserve-id',
      admin1.cookies,
      { fullName: 'Restart Survivors', mobile: '9831001108', village: 'Hariharpara' },
      { 'Idempotency-Key': idemKey }
    );
    assert.equal(r.status, 200);
    reservedCid = r.body.data.customerId;
    reservedRef = r.body.data.referenceNo;
  } finally {
    // Full server shutdown (RAM cleared completely)
    await inst1.close();
  }

  // Boot fresh server instance with zero prior RAM state (sharedDb retains inst1's rotated password hash)
  const inst2 = await createReservationServerInstance();
  try {
    const admin2 = await performFourLayerLogin(
      inst2.baseUrl,
      inst2.securityStore,
      'MC2627110001',
      '8101352105_Rotated#26'
    );

    // Step A: Verification works across cold restart
    const verified = await rawJson(inst2.baseUrl, 'POST', '/api/erp/customers/verify-reservation', admin2.cookies, {
      idempotencyKey: idemKey,
    });
    assert.equal(verified.status, 200);
    assert.equal(verified.body.data.recovered, true);
    assert.equal(verified.body.data.status, 'RESERVED');
    assert.equal(verified.body.data.customerId, reservedCid);

    // Step B: Simulate validation failure on customer creation -> reservation MUST stay RESERVED (not lost)
    const badCreate = await rawJson(inst2.baseUrl, 'POST', '/api/erp/customers', admin2.cookies, {
      fullName: 'X', // fails validation (< 2 chars)
      mobile: '9831001108',
      village: 'Hariharpara',
      reservedCustomerId: reservedCid,
      referenceNo: reservedRef,
      reservationIdempotencyKey: idemKey,
    });
    assert.equal(badCreate.status, 422);

    const verifiedAfterFail = await rawJson(
      inst2.baseUrl,
      'POST',
      '/api/erp/customers/verify-reservation',
      admin2.cookies,
      { idempotencyKey: idemKey }
    );
    assert.equal(verifiedAfterFail.status, 200);
    assert.equal(verifiedAfterFail.body.data.status, 'RESERVED');
    assert.equal(verifiedAfterFail.body.data.customerId, reservedCid);

    // Step C: Complete valid creation using the surviving reservation
    const okCreate = await rawJson(inst2.baseUrl, 'POST', '/api/erp/customers', admin2.cookies, {
      fullName: 'Restart Survivors',
      mobile: '9831001108',
      village: 'Hariharpara',
      reservedCustomerId: reservedCid,
      referenceNo: reservedRef,
      reservationIdempotencyKey: idemKey,
    });
    assert.equal(okCreate.status, 201);
    assert.equal(okCreate.body.data.customerId, reservedCid);
    assert.equal(sharedDb.getDocData('customerReservations', reservedCid)?.status, 'COMMITTED');
  } finally {
    setFirestoreTestAdapter(null);
    await inst2.close();
  }
});

test('Test 9: Genuine duplicate customer triggers HTTP 409 DUPLICATE_CUSTOMER_CONFLICT and classifies as DUPLICATE_CONFLICT', async () => {
  const mockDb = new ReservationMockFirestore();
  setFirestoreTestAdapter(mockDb as unknown as Firestore);
  const inst = await createReservationServerInstance();
  const originalFetch = globalThis.fetch;

  try {
    const admin = await performFourLayerLogin(inst.baseUrl, inst.securityStore, 'MC2627110001', '8101352105');
    setCsrfToken(admin.cookies.mun_csrf);
    globalThis.fetch = buildSessionFetchProxy(originalFetch, inst.baseUrl, admin.cookies);

    const firstIdem = '99999999-9999-4999-8999-999999999901';
    const r1 = await erpApi.reserveCustomerId(
      { fullName: 'Existing Duplicate Source', mobile: '9831001109', village: 'Domkal' },
      { idempotencyKey: firstIdem }
    );
    await erpApi.createCustomer({
      fullName: 'Existing Duplicate Source',
      mobile: '9831001109',
      village: 'Domkal',
      reservedCustomerId: r1.data.customerId,
      referenceNo: r1.data.referenceNo,
      reservationIdempotencyKey: firstIdem,
    });

    let dupErr: unknown = null;
    try {
      await erpApi.reserveCustomerId(
        { fullName: 'Duplicate Registrant', mobile: '9831001109', village: 'Domkal' },
        { idempotencyKey: '99999999-9999-4999-8999-999999999902' }
      );
    } catch (e) {
      dupErr = e;
    }

    assert.ok(dupErr instanceof SecurityApiError);
    assert.equal(dupErr.status, 409);
    assert.equal(dupErr.code, 'DUPLICATE_CUSTOMER_CONFLICT');
    const classified = classifyCustomerRegistrationError(dupErr);
    assert.equal(classified.kind, 'DUPLICATE_CONFLICT');
  } finally {
    globalThis.fetch = originalFetch;
    setAuthToken(null);
    setCsrfToken(null);
    setFirestoreTestAdapter(null);
    await inst.close();
  }
});

test('Test 10: Network failure, HTTP 500/503/504, timeout, and stale duplicate wording NEVER trigger duplicate override', async () => {
  const nonDuplicateErrors = [
    new SecurityApiError(
      'Request timed out while saving (POST /api/erp/customers/reserve-id). The server may still have processed this change — refresh and verify before submitting again to avoid duplicates.',
      { status: 0, code: 'REQUEST_TIMEOUT', commitStatus: 'UNCERTAIN' }
    ),
    new SecurityApiError(
      'Network interruption after submitting POST /api/erp/customers/reserve-id. Please verify before retrying to avoid duplicate entries.',
      { status: 0, code: 'NETWORK_ERROR', commitStatus: 'UNCERTAIN' }
    ),
    new SecurityApiError('Firestore transaction deadline exceeded', {
      status: 503,
      code: 'FIRESTORE_TIMEOUT',
      commitStatus: 'UNCERTAIN',
    }),
    new SecurityApiError('Gateway timeout', { status: 504, code: 'HTTP_504' }),
    new SecurityApiError('Duplicate request in progress', { status: 409, code: 'DUPLICATE_IDEMPOTENT_REQUEST' }),
    new SecurityApiError('Internal server failure', { status: 500, code: 'HTTP_500' }),
    new Error('Failed due to duplicate check connectivity problem'),
  ];

  for (const err of nonDuplicateErrors) {
    const classified = classifyCustomerRegistrationError(err);
    assert.notEqual(
      classified.kind,
      'DUPLICATE_CONFLICT',
      `Error "${err.message}" must NEVER classify as DUPLICATE_CONFLICT`
    );
  }

  // Structural guard on CustomersCrmPage.tsx: substring ".includes('duplicate')" bug must be gone
  const crmSrc = fs.readFileSync(path.resolve('frontend/pages/erp/CustomersCrmPage.tsx'), 'utf8');
  assert.equal(
    /\.includes\(\s*['"]duplicate['"]\s*\)/i.test(crmSrc),
    false,
    'CustomersCrmPage.tsx must not use naive substring .includes("duplicate") error classification'
  );
  assert.ok(
    crmSrc.includes('classifyCustomerRegistrationError'),
    'CustomersCrmPage.tsx must use classifyCustomerRegistrationError'
  );
});

test('Test 11: Unauthorized Staff duplicate override attempt is rejected with 403 and creates zero duplicate records', async () => {
  const mockDb = new ReservationMockFirestore();
  setFirestoreTestAdapter(mockDb as unknown as Firestore);
  const inst = await createReservationServerInstance();

  try {
    const admin = await performFourLayerLogin(inst.baseUrl, inst.securityStore, 'MC2627110001', '8101352105');
    const staff = seedLegacyTestUser(inst.securityStore, {
      role: 'STAFF',
      fullName: 'Restricted Counter Staff',
      customPermissions: { 'customers.VIEW': true, 'customers.ADD': true, 'customers.EDIT': false },
    });
    const staffLogin = await performFourLayerLogin(inst.baseUrl, inst.securityStore, staff.userId, staff.password);

    // Seed original customer via Admin
    const r0 = await rawJson(
      inst.baseUrl,
      'POST',
      '/api/erp/customers/reserve-id',
      admin.cookies,
      { fullName: 'Base Customer', mobile: '9831001111', village: 'Domkal' },
      { 'Idempotency-Key': 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaa1' }
    );
    await rawJson(inst.baseUrl, 'POST', '/api/erp/customers', admin.cookies, {
      fullName: 'Base Customer',
      mobile: '9831001111',
      village: 'Domkal',
      reservedCustomerId: r0.body.data.customerId,
      referenceNo: r0.body.data.referenceNo,
      reservationIdempotencyKey: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaa1',
    });

    const countBefore = inst.erpStore.customers.length;

    // Staff attempts reserve-id with overrideDuplicateReason
    const staffReserve = await rawJson(
      inst.baseUrl,
      'POST',
      '/api/erp/customers/reserve-id',
      staffLogin.cookies,
      {
        fullName: 'Forced Dup',
        mobile: '9831001111',
        village: 'Domkal',
        overrideDuplicateReason: 'Staff trying to bypass',
      },
      { 'Idempotency-Key': 'aaaaaaaa-2222-4222-8222-aaaaaaaaaaa2' }
    );
    assert.equal(staffReserve.status, 403);
    assert.equal(staffReserve.body.error?.code, 'FORBIDDEN_DUPLICATE_OVERRIDE');

    // Staff attempts direct create with overrideDuplicateReason
    const staffCreate = await rawJson(inst.baseUrl, 'POST', '/api/erp/customers', staffLogin.cookies, {
      fullName: 'Forced Dup',
      mobile: '9831001111',
      village: 'Domkal',
      overrideDuplicateReason: 'Staff trying direct bypass',
    });
    assert.equal(staffCreate.status, 403);
    assert.equal(staffCreate.body.error?.code, 'FORBIDDEN_DUPLICATE_OVERRIDE');
    assert.equal(inst.erpStore.customers.length, countBefore);
  } finally {
    setFirestoreTestAdapter(null);
    await inst.close();
  }
});

test('Test 12: Authorized Manager and Admin duplicate override succeeds cleanly after 409 conflict', async () => {
  const mockDb = new ReservationMockFirestore();
  setFirestoreTestAdapter(mockDb as unknown as Firestore);
  const inst = await createReservationServerInstance();

  try {
    const admin = await performFourLayerLogin(inst.baseUrl, inst.securityStore, 'MC2627110001', '8101352105');
    const manager = await performFourLayerLogin(inst.baseUrl, inst.securityStore, 'MC2627110002', 'Manager@2026!');

    // Base customer
    const r0 = await rawJson(
      inst.baseUrl,
      'POST',
      '/api/erp/customers/reserve-id',
      admin.cookies,
      { fullName: 'Family Primary Member', mobile: '9831001112', village: 'Domkal' },
      { 'Idempotency-Key': 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbb1' }
    );
    await rawJson(inst.baseUrl, 'POST', '/api/erp/customers', admin.cookies, {
      fullName: 'Family Primary Member',
      mobile: '9831001112',
      village: 'Domkal',
      reservedCustomerId: r0.body.data.customerId,
      referenceNo: r0.body.data.referenceNo,
      reservationIdempotencyKey: 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbb1',
    });

    // Manager hits 409 first without override, then retries same idempotencyKey WITH overrideDuplicateReason
    const mgrKey = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbb2';
    const mgrConflict = await rawJson(
      inst.baseUrl,
      'POST',
      '/api/erp/customers/reserve-id',
      manager.cookies,
      { fullName: 'Family Spouse Member', mobile: '9831001112', village: 'Domkal' },
      { 'Idempotency-Key': mgrKey }
    );
    assert.equal(mgrConflict.status, 409);
    assert.equal(mgrConflict.body.error?.code, 'DUPLICATE_CUSTOMER_CONFLICT');

    const mgrReserve = await rawJson(
      inst.baseUrl,
      'POST',
      '/api/erp/customers/reserve-id',
      manager.cookies,
      {
        fullName: 'Family Spouse Member',
        mobile: '9831001112',
        village: 'Domkal',
        overrideDuplicateReason: 'Spouse sharing household mobile number',
      },
      { 'Idempotency-Key': mgrKey }
    );
    assert.equal(mgrReserve.status, 200);

    const mgrCreate = await rawJson(inst.baseUrl, 'POST', '/api/erp/customers', manager.cookies, {
      fullName: 'Family Spouse Member',
      mobile: '9831001112',
      village: 'Domkal',
      reservedCustomerId: mgrReserve.body.data.customerId,
      referenceNo: mgrReserve.body.data.referenceNo,
      reservationIdempotencyKey: mgrKey,
      overrideDuplicateReason: 'Spouse sharing household mobile number',
    });
    assert.equal(mgrCreate.status, 201);

    // Admin override also succeeds
    const admKey = 'bbbbbbbb-3333-4333-8333-bbbbbbbbbbb3';
    const admReserve = await rawJson(
      inst.baseUrl,
      'POST',
      '/api/erp/customers/reserve-id',
      admin.cookies,
      {
        fullName: 'Family Dependent Member',
        mobile: '9831001112',
        village: 'Domkal',
        overrideDuplicateReason: 'Dependent authorized by Master Admin',
      },
      { 'Idempotency-Key': admKey }
    );
    assert.equal(admReserve.status, 200);

    const admCreate = await rawJson(inst.baseUrl, 'POST', '/api/erp/customers', admin.cookies, {
      fullName: 'Family Dependent Member',
      mobile: '9831001112',
      village: 'Domkal',
      reservedCustomerId: admReserve.body.data.customerId,
      referenceNo: admReserve.body.data.referenceNo,
      reservationIdempotencyKey: admKey,
      overrideDuplicateReason: 'Dependent authorized by Master Admin',
    });
    assert.equal(admCreate.status, 201);
  } finally {
    setFirestoreTestAdapter(null);
    await inst.close();
  }
});

test('Test 13: Historical customer ID format (MCC-YYYY-YY-NNNNNN / MCR-YYYY-YY-NNNNNN) and sequence continuity are preserved', async () => {
  const mockDb = new ReservationMockFirestore();
  // Seed historical Firestore erp_customers doc WITHOUT seeding sequences/docSequence
  const tmpStore = new Phase03Store();
  const currentFy = tmpStore.docSequence.getCurrentFinancialYear();
  const historicalId = `MCC-${currentFy}-000250`;
  mockDb.seedDoc('erp_customers', historicalId, {
    customerId: historicalId,
    referenceNo: `MCR-${currentFy}-000250`,
    fullName: 'Historical Customer 250',
    mobile: '9831000250',
    village: 'Domkal',
  });

  setFirestoreTestAdapter(mockDb as unknown as Firestore);
  const inst = await createReservationServerInstance({ seedFixtures: false });

  try {
    const admin = await performFourLayerLogin(inst.baseUrl, inst.securityStore, 'MC2627110001', '8101352105');
    const r = await rawJson(
      inst.baseUrl,
      'POST',
      '/api/erp/customers/reserve-id',
      admin.cookies,
      { fullName: 'Next Sequential Customer', mobile: '9831001113', village: 'Domkal' },
      { 'Idempotency-Key': 'cccccccc-1111-4111-8111-ccccccccccc1' }
    );
    assert.equal(r.status, 200);
    assert.equal(r.body.data.customerId, `MCC-${currentFy}-000251`);
    assert.equal(r.body.data.referenceNo, `MCR-${currentFy}-000251`);
    assert.ok(mockDb.getDocData('erp_customers', historicalId), 'Historical customer doc must remain untouched');
  } finally {
    setFirestoreTestAdapter(null);
    await inst.close();
  }
});

test('Test 14: Structured diagnostic logs include correlationId and contain ZERO PII (Aadhaar, PAN, mobile, password, tokens)', async () => {
  const mockDb = new ReservationMockFirestore();
  setFirestoreTestAdapter(mockDb as unknown as Firestore);
  const inst = await createReservationServerInstance();

  const capturedLogs: string[] = [];
  const origInfo = console.info;
  const origWarn = console.warn;
  const origErr = console.error;
  console.info = (...args: unknown[]) => {
    capturedLogs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
  console.warn = (...args: unknown[]) => {
    capturedLogs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
  console.error = (...args: unknown[]) => {
    capturedLogs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };

  const sentinelName = 'PII_SENTINEL_FULLNAME';
  const sentinelMobile = '9876543219';
  const sentinelAadhaar = '998877665544';
  const sentinelPan = 'ABCDE1234Z';
  const sentinelVillage = 'SecretPiiVillage';
  const correlationId = 'corr_pii_audit_014';

  try {
    const admin = await performFourLayerLogin(inst.baseUrl, inst.securityStore, 'MC2627110001', '8101352105');
    const idemKey = 'dddddddd-1111-4111-8111-ddddddddddd1';

    const r1 = await rawJson(
      inst.baseUrl,
      'POST',
      '/api/erp/customers/reserve-id',
      admin.cookies,
      {
        fullName: sentinelName,
        mobile: sentinelMobile,
        village: sentinelVillage,
        aadhaarNumber: sentinelAadhaar,
        panNumber: sentinelPan,
        pinCode: '742303',
      },
      { 'Idempotency-Key': idemKey, 'X-Correlation-Id': correlationId }
    );
    assert.equal(r1.status, 200);

    await rawJson(
      inst.baseUrl,
      'POST',
      '/api/erp/customers/verify-reservation',
      admin.cookies,
      { idempotencyKey: idemKey },
      { 'X-Correlation-Id': correlationId }
    );

    const c1 = await rawJson(
      inst.baseUrl,
      'POST',
      '/api/erp/customers',
      admin.cookies,
      {
        fullName: sentinelName,
        mobile: sentinelMobile,
        village: sentinelVillage,
        aadhaarNumber: sentinelAadhaar,
        panNumber: sentinelPan,
        pinCode: '742303',
        reservedCustomerId: r1.body.data.customerId,
        referenceNo: r1.body.data.referenceNo,
        reservationIdempotencyKey: idemKey,
      },
      { 'X-Correlation-Id': correlationId }
    );
    assert.equal(c1.status, 201);

    // Also test duplicate conflict & missing verify-reservation logs
    await rawJson(
      inst.baseUrl,
      'POST',
      '/api/erp/customers/reserve-id',
      admin.cookies,
      { fullName: sentinelName, mobile: sentinelMobile, village: sentinelVillage, aadhaarNumber: sentinelAadhaar },
      { 'Idempotency-Key': 'dddddddd-2222-4222-8222-ddddddddddd2', 'X-Correlation-Id': correlationId }
    );
    await rawJson(
      inst.baseUrl,
      'POST',
      '/api/erp/customers/verify-reservation',
      admin.cookies,
      { idempotencyKey: 'dddddddd-9999-4999-8999-ddddddddddd9' },
      { 'X-Correlation-Id': correlationId }
    );

    const resvLogs = capturedLogs.filter((l) => l.includes('CustomerReservation'));
    assert.ok(resvLogs.length >= 4, `Expected structured CustomerReservation logs, got ${resvLogs.length}`);
    assert.ok(
      resvLogs.some((l) => l.includes(correlationId)),
      'Expected correlationId inside structured reservation logs'
    );

    const combined = capturedLogs.join('\n');
    for (const secret of [
      sentinelName,
      sentinelMobile,
      sentinelAadhaar,
      sentinelPan,
      sentinelVillage,
      '8101352105',
      admin.cookies.mun_session || 'NO_SESS',
      admin.cookies.mun_csrf || 'NO_CSRF',
      'dddddddd-1111-4111-8111-ddddddddddd1',
    ]) {
      assert.equal(
        combined.includes(secret),
        false,
        `Sensitive value "${secret.slice(0, 6)}..." leaked into logs!`
      );
    }
  } finally {
    console.info = origInfo;
    console.warn = origWarn;
    console.error = origErr;
    setFirestoreTestAdapter(null);
    await inst.close();
  }
});
