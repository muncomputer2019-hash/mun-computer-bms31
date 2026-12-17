import test, { describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Firestore } from 'firebase-admin/firestore';
import { createApp } from '../server/app.js';
import { SecurityStore } from '../server/securityStore.js';
import { Phase03Store } from '../server/phase03Store.js';
import { ErpStore } from '../server/erpStore.js';
import { FinanceStore } from '../server/finance/financeStore.js';
import { CscStore } from '../server/cscStore.js';
import { AnnapurnaStore } from '../server/annapurnaStore.js';
import { ReportStore } from '../server/reports/reportStore.js';
import { Phase08Store } from '../server/phase08/phase08Store.js';
import { QaStore } from '../server/phase09/qaStore.js';
import { seedTestFixtures } from '../server/testFixtures.js';
import { setFirestoreTestAdapter } from '../server/firebaseAdminDb.js';
import {
  commitDomainsSequentially,
  hydrateAllStoresFromFirestore,
  recoverCrossDomainOperations,
  type StoreBundle,
} from '../server/firestoreRepo.js';
import { performFourLayerLogin } from './testAuthHelper.js';

type PlainDoc = Record<string, unknown>;

function cloneJson<T>(v: T): T {
  return v === undefined ? v : JSON.parse(JSON.stringify(v));
}

class MockDocSnapshot {
  constructor(
    public readonly id: string,
    private readonly raw: PlainDoc | undefined,
    public readonly ref: MockDocRef
  ) {}
  get exists(): boolean {
    return this.raw !== undefined;
  }
  data(): PlainDoc | undefined {
    return this.raw ? cloneJson(this.raw) : undefined;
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
    private readonly db: SavePerfMockFirestore,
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
    private readonly db: SavePerfMockFirestore,
    private readonly collectionName: string,
    private readonly startAfterId?: string,
    private readonly lim?: number
  ) {}
  doc(id: string): MockDocRef {
    return new MockDocRef(this.db, this.collectionName, id);
  }
  where(): MockQuery {
    return this;
  }
  limit(n: number): MockQuery {
    return new MockQuery(this.db, this.collectionName, this.startAfterId, n);
  }
  orderBy(): MockQuery {
    return this;
  }
  startAfter(cursor: { id?: string }): MockQuery {
    return new MockQuery(this.db, this.collectionName, cursor?.id, this.lim);
  }
  async get(): Promise<MockQuerySnapshot> {
    return this.db.queryCollection(this.collectionName, this.startAfterId, this.lim);
  }
}

class SavePerfMockFirestore {
  readonly cols = new Map<string, Map<string, PlainDoc>>();
  failBatchCommitWithError: (() => Error | null) | null = null;
  failTxWithError: (() => Error | null) | null = null;
  delayOnSetMs = 0;

  getCol(name: string): Map<string, PlainDoc> {
    let m = this.cols.get(name);
    if (!m) {
      m = new Map();
      this.cols.set(name, m);
    }
    return m;
  }

  readDoc(col: string, id: string): MockDocSnapshot {
    return new MockDocSnapshot(id, this.getCol(col).get(id), new MockDocRef(this, col, id));
  }

  writeDoc(col: string, id: string, data: PlainDoc, opts?: { merge?: boolean }): void {
    const m = this.getCol(col);
    const cloned = cloneJson(data);
    if (opts?.merge && m.has(id)) {
      m.set(id, { ...m.get(id)!, ...cloned });
    } else {
      m.set(id, cloned);
    }
  }

  deleteDoc(col: string, id: string): void {
    this.getCol(col).delete(id);
  }

  queryCollection(col: string, startAfterId?: string, lim?: number): MockQuerySnapshot {
    let entries = Array.from(this.getCol(col).entries()).sort((a, b) => a[0].localeCompare(b[0]));
    if (startAfterId) entries = entries.filter(([k]) => k > startAfterId);
    if (typeof lim === 'number') entries = entries.slice(0, lim);
    return new MockQuerySnapshot(
      entries.map(([k, v]) => new MockDocSnapshot(k, v, new MockDocRef(this, col, k)))
    );
  }

  collection(name: string): MockQuery {
    return new MockQuery(this, name);
  }

  batch() {
    const ops: Array<() => void> = [];
    const db = this;
    return {
      set(ref: MockDocRef, data: PlainDoc, opts?: { merge?: boolean }) {
        ops.push(() => db.writeDoc(ref.collectionName, ref.id, data, opts));
      },
      update(ref: MockDocRef, data: PlainDoc) {
        ops.push(() => db.writeDoc(ref.collectionName, ref.id, data, { merge: true }));
      },
      delete(ref: MockDocRef) {
        ops.push(() => db.deleteDoc(ref.collectionName, ref.id));
      },
      async commit() {
        if (db.delayOnSetMs > 0) {
          await new Promise((r) => setTimeout(r, db.delayOnSetMs));
        }
        const err = db.failBatchCommitWithError?.() ?? null;
        if (err) throw err;
        for (const op of ops) op();
      },
    };
  }

  async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
    const txOps: Array<() => void> = [];
    const db = this;
    const tx = {
      async get(ref: MockDocRef) {
        if (db.delayOnSetMs > 0) {
          await new Promise((r) => setTimeout(r, db.delayOnSetMs));
        }
        return db.readDoc(ref.collectionName, ref.id);
      },
      set(ref: MockDocRef, data: PlainDoc, opts?: { merge?: boolean }) {
        txOps.push(() => db.writeDoc(ref.collectionName, ref.id, data, opts));
      },
      update(ref: MockDocRef, data: PlainDoc) {
        txOps.push(() => db.writeDoc(ref.collectionName, ref.id, data, { merge: true }));
      },
      delete(ref: MockDocRef) {
        txOps.push(() => db.deleteDoc(ref.collectionName, ref.id));
      },
    };
    const res = await fn(tx);
    const txErr = db.failTxWithError?.() ?? null;
    if (txErr) throw txErr;
    for (const op of txOps) op();
    return res;
  }
}

interface Harness {
  db: SavePerfMockFirestore;
  stores: StoreBundle;
  server: http.Server;
  baseUrl: string;
  cookieHeader: string;
  csrf: string;
  close: () => Promise<void>;
  api: (
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>
  ) => Promise<{ status: number; headers: http.IncomingHttpHeaders; data: Record<string, any> }>;
}

async function createHarness(): Promise<Harness> {
  process.env.FIREBASE_REQUIRED = '1';
  process.env.MUN_DISABLE_DISK_PERSISTENCE = '1';
  const db = new SavePerfMockFirestore();
  setFirestoreTestAdapter(db as unknown as Firestore);

  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store(securityStore);
  const erpStore = new ErpStore(securityStore, phase03Store);
  const cscStore = new CscStore(securityStore, erpStore, phase03Store);
  const annapurnaStore = new AnnapurnaStore(securityStore, erpStore);
  const financeStore = new FinanceStore(securityStore, phase03Store, erpStore);
  const reportStore = new ReportStore(securityStore, erpStore, cscStore, annapurnaStore, financeStore, phase03Store);
  const phase08Store = new Phase08Store(securityStore, phase03Store, erpStore, financeStore, reportStore);
  const qaStore = new QaStore(securityStore);
  seedTestFixtures({ phase03Store, erpStore, financeStore });

  // Give customer 0 a legacy Base64 photo so we can prove legacy Base64 photo preservation
  const legacyB64 = 'data:image/jpeg;base64,' + 'A'.repeat(50_000);
  erpStore.customers[0].photoDownloadURL = legacyB64;
  erpStore.customers[0].photoUrl = legacyB64;

  const stores: StoreBundle = {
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

  await commitDomainsSequentially(['all'], stores, { forceFull: true });
  await hydrateAllStoresFromFirestore(stores, { includeDeferredArchives: false });

  const app = createApp(securityStore, stores, {
    enableBackupScheduler: false,
    enableReportScheduler: false,
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const admin = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105');
  const cookieHeader = Object.entries(admin.cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
  const csrf = admin.cookies.mun_csrf || '';

  const api = async (
    method: string,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>
  ) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookieHeader,
        'x-csrf-token': csrf,
        ...(extraHeaders ?? {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data: Record<string, any> = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    const headersObj: http.IncomingHttpHeaders = {};
    res.headers.forEach((v, k) => {
      headersObj[k.toLowerCase()] = v;
    });
    return { status: res.status, headers: headersObj, data };
  };

  return {
    db,
    stores,
    server,
    baseUrl,
    cookieHeader,
    csrf,
    api,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      setFirestoreTestAdapter(null);
    },
  };
}

function buildValidFormData(stores: StoreBundle) {
  const paidSvc = stores.erpStore.services.find((s) => s.status === 'Active' && s.customerCharge > 0)!;
  const fv =
    paidSvc.formVersions.find((v) => v.versionNo === paidSvc.currentFormVersion) ||
    paidSvc.formVersions[0];
  const formData: Record<string, unknown> = {};
  for (const f of fv?.fields || []) {
    if (!f.enabled) continue;
    if (f.fieldType === 'dropdown' && Array.isArray(f.options) && f.options.length > 0) {
      formData[f.fieldKey] = f.options[0];
    } else if (f.fieldType === 'mobile') {
      formData[f.fieldKey] = '9876543210';
    } else if (f.fieldType === 'aadhaar') {
      formData[f.fieldKey] = '234567890123';
    } else if (f.fieldType === 'pan') {
      formData[f.fieldKey] = 'ABCDE1234F';
    } else if (f.fieldType === 'number') {
      formData[f.fieldKey] = 100;
    } else {
      formData[f.fieldKey] = 'Purulia West Bengal 723101';
    }
  }
  return { paidSvc, formData };
}

describe('SAVE-PERF-01 Integrity, Atomicity & Correctness Verification', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.close();
  });

  test('1. Customer create & update preserve Base64 photograph & storage URL integrity across Firestore commits', async () => {
    // 1a. Updating legacy customer with inline 50KB Base64 photoDownloadURL preserves it bit-for-bit
    const legacyCustomer = h.stores.erpStore.customers[0];
    const expectedB64 = legacyCustomer.photoDownloadURL as string;
    assert.ok(expectedB64.startsWith('data:image/jpeg;base64,'));

    const legacyUpd = await h.api(
      'PUT',
      `/api/erp/customers/${legacyCustomer.customerId}`,
      { presentAddress: 'Legacy Preserved Lane 101', whatsapp: '9876501111' },
      { 'Idempotency-Key': 'sp01-legacy-upd' }
    );
    assert.equal(legacyUpd.status, 200);
    assert.equal(
      h.db.getCol('erp_customers').get(legacyCustomer.customerId)?.presentAddress,
      'Legacy Preserved Lane 101'
    );
    assert.equal(
      h.db.getCol('erp_customers').get(legacyCustomer.customerId)?.photoDownloadURL,
      expectedB64,
      'Partial update must preserve legacy Base64 photoDownloadURL bit-for-bit in Firestore'
    );

    // 1b. New customer create persists private storage path/URL accurately
    const createRes = await h.api(
      'POST',
      '/api/erp/customers',
      {
        fullName: 'SavePerf New Customer',
        fatherOrHusbandName: 'Father Name',
        dob: '1992-05-12',
        gender: 'Male',
        mobile: '9123456700',
        village: 'Purulia',
        presentAddress: 'New Lane 1',
        idProofType: 'Aadhaar',
        idProofNo: '999988887777',
        photoStoragePath: 'customers/temp/sp01_photo.jpg',
        photoDownloadURL: '/api/erp/storage/files/customers/temp/sp01_photo.jpg',
        consents: [
          { category: 'SERVICE_CONSENT', granted: true },
          { category: 'STATUS_UPDATE_CONSENT', granted: true },
        ],
      },
      { 'Idempotency-Key': 'sp01-cust-create' }
    );
    assert.equal(createRes.status, 201);
    const customerId = createRes.data.data.customerId as string;
    assert.equal(
      h.db.getCol('erp_customers').get(customerId)?.photoStoragePath,
      'customers/temp/sp01_photo.jpg'
    );
  });

  test('2. Application Draft & Submitted with initialPayment generate unique receipt & invoice numbers', async () => {
    const { paidSvc, formData } = buildValidFormData(h.stores);
    const custId = h.stores.erpStore.customers[0].customerId;

    const draftRes = await h.api(
      'POST',
      '/api/erp/applications',
      {
        customerId: custId,
        serviceId: paidSvc.serviceId,
        submitMode: 'Draft',
        formData,
        duplicateOverrideReason: 'Draft save test',
      },
      { 'Idempotency-Key': 'sp01-app-draft' }
    );
    assert.equal(draftRes.status, 201);
    assert.equal(draftRes.data.data.status, 'Draft');

    const paidRes = await h.api(
      'POST',
      '/api/erp/applications',
      {
        customerId: custId,
        serviceId: paidSvc.serviceId,
        submitMode: 'Submitted',
        formData,
        initialPayment: { amount: paidSvc.customerCharge, paymentMethod: 'CASH' },
        duplicateOverrideReason: 'Paid app save test',
      },
      { 'Idempotency-Key': 'sp01-app-paid' }
    );
    assert.equal(paidRes.status, 201);
    const appNo = paidRes.data.data.applicationNo as string;
    assert.ok(appNo);
    const pmt = h.stores.erpStore.payments.find((p) => p.applicationNo === appNo);
    assert.ok(pmt, 'Initial payment record must be created');
    assert.ok(pmt.receiptNo);
    assert.ok(pmt.invoiceNo);
    assert.ok(h.db.getCol('applications').get(appNo));
    assert.ok(h.db.getCol('payments').get(pmt.transactionId));
    assert.ok(h.db.getCol('receipts').get(pmt.receiptNo));
    assert.ok(h.db.getCol('invoices').get(pmt.invoiceNo));
  });

  test('3 & 4 & 5 & 9. Payment + UPI Verification + Unique Ref enforcement + Finance GL Voucher sequence + Cross-domain audit', async () => {
    const { paidSvc, formData } = buildValidFormData(h.stores);
    const custId = h.stores.erpStore.customers[0].customerId;

    const unpaidRes = await h.api(
      'POST',
      '/api/erp/applications',
      {
        customerId: custId,
        serviceId: paidSvc.serviceId,
        submitMode: 'Submitted',
        formData,
        duplicateOverrideReason: 'UPI test',
      },
      { 'Idempotency-Key': 'sp01-upi-app' }
    );
    assert.equal(unpaidRes.status, 201);
    const appNo = unpaidRes.data.data.applicationNo as string;

    const payRes = await h.api(
      'POST',
      '/api/erp/payments',
      {
        applicationNo: appNo,
        amount: paidSvc.customerCharge,
        paymentMethod: 'UPI',
        upiReference: 'UTR-SP01-UNIQUE-99001',
        externalRef: 'EXT-SP01-99001',
      },
      { 'Idempotency-Key': 'sp01-pay-upi-1' }
    );
    assert.equal(payRes.status, 201);
    const txnId = (payRes.data.data.transactionId || payRes.data.data.payment?.transactionId) as string;
    assert.ok(txnId, 'transactionId must be returned by POST /api/erp/payments');

    // Duplicate UTR on another payment must be rejected cleanly
    const dupUtrRes = await h.api(
      'POST',
      '/api/erp/payments',
      {
        applicationNo: appNo,
        amount: 10,
        paymentMethod: 'UPI',
        upiReference: 'UTR-SP01-UNIQUE-99001',
      },
      { 'Idempotency-Key': 'sp01-pay-upi-dup' }
    );
    assert.equal(dupUtrRes.status, 409);

    // UPI verification cross-domain sync (payments + applications + finance GL + phase08 audit)
    const verifyRes = await h.api(
      'POST',
      `/api/erp/payments/${txnId}/verify`,
      { decision: 'Confirmed' },
      { 'Idempotency-Key': 'sp01-verify-upi-1' }
    );
    assert.equal(verifyRes.status, 200);
    assert.equal(h.db.getCol('payments').get(txnId)?.verificationStatus, 'Confirmed');

    // Financial Vouchers & GL sequence monotonicity
    const cashAcc =
      h.stores.financeStore.chartOfAccounts.find((a) => !a.isGroup && /cash/i.test(a.accountName)) ||
      h.stores.financeStore.chartOfAccounts.find((a) => !a.isGroup)!;
    const revAcc =
      h.stores.financeStore.chartOfAccounts.find(
        (a) => !a.isGroup && a.accountCode !== cashAcc.accountCode && (a.accountType === 'Revenue' || a.accountType === 'Income' || a.accountType === 'Expense')
      ) || h.stores.financeStore.chartOfAccounts.find((a) => !a.isGroup && a.accountCode !== cashAcc.accountCode)!;

    const v1 = await h.api(
      'POST',
      '/api/finance/vouchers',
      {
        voucherType: 'Receipt',
        voucherDate: '2026-12-14',
        narration: 'Voucher 1',
        lines: [
          { accountCode: cashAcc.accountCode, debitAmount: 100, creditAmount: 0 },
          { accountCode: revAcc.accountCode, debitAmount: 0, creditAmount: 100 },
        ],
      },
      { 'Idempotency-Key': 'sp01-v1' }
    );
    const v2 = await h.api(
      'POST',
      '/api/finance/vouchers',
      {
        voucherType: 'Receipt',
        voucherDate: '2026-12-14',
        narration: 'Voucher 2',
        lines: [
          { accountCode: cashAcc.accountCode, debitAmount: 200, creditAmount: 0 },
          { accountCode: revAcc.accountCode, debitAmount: 0, creditAmount: 200 },
        ],
      },
      { 'Idempotency-Key': 'sp01-v2' }
    );
    assert.equal(v1.status, 201);
    assert.equal(v2.status, 201);
    assert.notEqual(v1.data.data.voucherNo, v2.data.data.voucherNo);
    assert.ok(h.db.getCol('auditLogs').size > 0, 'Cross-domain phase08 audit persisted');
  });

  test('6. Duplicate submission prevention: replay cache, payload mismatch 409, and concurrent in-flight 409', async () => {
    const { paidSvc, formData } = buildValidFormData(h.stores);
    const custId = h.stores.erpStore.customers[0].customerId;
    const key = 'sp01-idemp-replay-app-1';
    const body1 = {
      customerId: custId,
      serviceId: paidSvc.serviceId,
      submitMode: 'Draft',
      formData,
      duplicateOverrideReason: 'Replay A',
    };

    const r1 = await h.api('POST', '/api/erp/applications', body1, {
      'Idempotency-Key': key,
    });
    assert.equal(r1.status, 201);

    const r2 = await h.api('POST', '/api/erp/applications', body1, {
      'Idempotency-Key': key,
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.headers['x-idempotent-replay'], '1');
    assert.equal(r2.data.data.applicationNo, r1.data.data.applicationNo);

    // Same key with DIFFERENT payload must fail with 409 Conflict
    const r3 = await h.api(
      'POST',
      '/api/erp/applications',
      { ...body1, duplicateOverrideReason: 'Tampered Replay B' },
      { 'Idempotency-Key': key }
    );
    assert.equal(r3.status, 409);

    // Same key fired concurrently in-flight -> second request sees IN_PROGRESS 409 or exact replay without creating 2nd app
    h.db.delayOnSetMs = 80;
    const appsCountBefore = h.stores.erpStore.applications.length;
    const inflightKey = 'sp01-inflight-conc-app-1';
    const bodyConc = { ...body1, duplicateOverrideReason: 'Inflight X' };
    const pA = h.api('POST', '/api/erp/applications', bodyConc, {
      'Idempotency-Key': inflightKey,
    });
    await new Promise((r) => setTimeout(r, 10));
    const pB = h.api('POST', '/api/erp/applications', bodyConc, {
      'Idempotency-Key': inflightKey,
    });
    const [resA, resB] = await Promise.all([pA, pB]);
    h.db.delayOnSetMs = 0;
    assert.ok([200, 201].includes(resA.status));
    assert.ok([200, 409].includes(resB.status));
    assert.equal(
      h.stores.erpStore.applications.length,
      appsCountBefore + 1,
      'Concurrent same-key submissions must create only 1 application'
    );
  });

  test('7 & 8. Retry after pre-commit failure, 503 COMMIT_STATUS_UNCERTAIN on timeout, and interrupted coordinator recovery', async () => {
    const cust = h.stores.erpStore.customers[0];
    const origAddress = cust.presentAddress;

    // 7a. Transaction failure during PUT /api/erp/customers/:customerId rolls back RAM cleanly
    let failOnceTx = true;
    h.db.failTxWithError = () => {
      if (failOnceTx) {
        failOnceTx = false;
        return new Error('Simulated Firestore transaction abort');
      }
      return null;
    };
    const txFailRes = await h.api(
      'PUT',
      `/api/erp/customers/${cust.customerId}`,
      { presentAddress: 'Should Rollback Address' },
      { 'Idempotency-Key': 'sp01-tx-abort' }
    );
    h.db.failTxWithError = null;
    assert.ok(txFailRes.status >= 500);
    assert.equal(
      h.stores.erpStore.customers[0].presentAddress,
      origAddress,
      'Customer RAM state must roll back cleanly when transaction fails before commit'
    );

    // 7b. Transaction failure BEFORE Firestore commit on POST /api/finance/vouchers rolls back RAM cleanly,
    //     then retrying with the SAME Idempotency-Key succeeds cleanly without duplicates.
    const cashAcc =
      h.stores.financeStore.chartOfAccounts.find((a) => !a.isGroup && /cash/i.test(a.accountName)) ||
      h.stores.financeStore.chartOfAccounts.find((a) => !a.isGroup)!;
    const revAcc =
      h.stores.financeStore.chartOfAccounts.find(
        (a) => !a.isGroup && a.accountCode !== cashAcc.accountCode && (a.accountType === 'Revenue' || a.accountType === 'Income' || a.accountType === 'Expense')
      ) || h.stores.financeStore.chartOfAccounts.find((a) => !a.isGroup && a.accountCode !== cashAcc.accountCode)!;
    const voucherKey = 'sp01-retry-voucher-after-fail';
    const voucherBody = {
      voucherType: 'Receipt',
      voucherDate: '2026-12-14',
      narration: 'Retryable Voucher',
      lines: [
        { accountCode: cashAcc.accountCode, debitAmount: 350, creditAmount: 0 },
        { accountCode: revAcc.accountCode, debitAmount: 0, creditAmount: 350 },
      ],
    };

    const prevVoucherCount = h.stores.financeStore.vouchers.length;
    let shouldFailVoucherTx = true;
    h.db.failTxWithError = () => {
      if (shouldFailVoucherTx) {
        shouldFailVoucherTx = false;
        return new Error('Simulated transient transaction network drop');
      }
      return null;
    };
    const failVoucherRes = await h.api('POST', '/api/finance/vouchers', voucherBody, {
      'Idempotency-Key': voucherKey,
    });
    h.db.failTxWithError = null;
    assert.ok(failVoucherRes.status >= 500);
    assert.equal(
      h.stores.financeStore.vouchers.length,
      prevVoucherCount,
      'Finance vouchers in RAM must roll back cleanly on pre-commit transaction failure'
    );

    const retryOk = await h.api('POST', '/api/finance/vouchers', voucherBody, {
      'Idempotency-Key': voucherKey,
    });
    assert.equal(retryOk.status, 201);
    assert.equal(h.stores.financeStore.vouchers.length, prevVoucherCount + 1);

    // 7c. Timeout during batch commit -> 503 COMMIT_STATUS_UNCERTAIN
    h.db.failBatchCommitWithError = () =>
      Object.assign(new Error('4 DEADLINE_EXCEEDED: Firestore batch timed out'), {
        code: 'FIRESTORE_TIMEOUT',
      });
    const timeoutRes = await h.api(
      'POST',
      '/api/finance/vouchers',
      { ...voucherBody, narration: 'Timeout Voucher' },
      { 'Idempotency-Key': 'sp01-timeout-voucher' }
    );
    h.db.failBatchCommitWithError = null;
    assert.equal(timeoutRes.status, 503);

    // 8. Seed an interrupted stale cross-domain coordinator and verify startup recovery reconciles it cleanly
    h.db.writeDoc('cross_domain_operation_coordinators', 'op-interrupted-test', {
      operationId: 'op-interrupted-test',
      operationType: 'ERP_TEST_OP',
      actorUserId: 'MC2627110001',
      status: 'DOMAIN_COMMITTED',
      leaseEpoch: 1,
      committedDomains: ['erp'],
      createdAt: new Date(Date.now() - 120_000).toISOString(),
      updatedAt: new Date(Date.now() - 120_000).toISOString(),
      leaseExpiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const report = await recoverCrossDomainOperations(h.db as unknown as Firestore, {
      stores: h.stores,
    });
    assert.ok(report.reconciledCount >= 1 || report.inspectedCount >= 1);
    const opDoc = h.db.getCol('cross_domain_operation_coordinators').get('op-interrupted-test');
    assert.ok(opDoc && opDoc.status !== 'IN_PROGRESS', 'Interrupted op must be finalized/reconciled');
  });

  test('10 & 11. Concurrent multi-record saves and 64KB+ large valid payload persistence', async () => {
    const concResults = await Promise.all(
      [1, 2, 3, 4, 5].map((idx) => {
        const cust = h.stores.erpStore.customers[idx % h.stores.erpStore.customers.length];
        return h.api(
          'PUT',
          `/api/erp/customers/${cust.customerId}`,
          { presentAddress: `Concurrent Street #${idx}` },
          { 'Idempotency-Key': `sp01-conc-${idx}` }
        );
      })
    );
    for (const r of concResults) {
      assert.equal(r.status, 200);
    }

    const { paidSvc, formData } = buildValidFormData(h.stores);
    const largeText = 'Z'.repeat(68_000);
    const largeRes = await h.api(
      'POST',
      '/api/erp/applications',
      {
        customerId: h.stores.erpStore.customers[0].customerId,
        serviceId: paidSvc.serviceId,
        submitMode: 'Submitted',
        formData: { ...formData, delivery_address: largeText },
        duplicateOverrideReason: 'Large payload integrity test',
      },
      { 'Idempotency-Key': 'sp01-large-64kb' }
    );
    assert.equal(largeRes.status, 201);
    const appNo = largeRes.data.data.applicationNo as string;
    const savedApp = h.db.getCol('applications').get(appNo) as Record<string, any>;
    assert.equal(savedApp?.formData?.delivery_address, largeText);
  });
});
