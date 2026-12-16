import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Firestore } from 'firebase-admin/firestore';

import { createApp } from '../server/app.js';
import { SecurityStore } from '../server/securityStore.js';
import { Phase03Store } from '../server/phase03Store.js';
import { ErpStore } from '../server/erpStore.js';
import { CscStore } from '../server/cscStore.js';
import { AnnapurnaStore } from '../server/annapurnaStore.js';
import { FinanceStore } from '../server/finance/financeStore.js';
import { ReportStore } from '../server/reports/reportStore.js';
import { Phase08Store } from '../server/phase08/phase08Store.js';
import { QaStore } from '../server/phase09/qaStore.js';
import { seedTestFixtures } from '../server/testFixtures.js';
import { setFirestoreTestAdapter } from '../server/firebaseAdminDb.js';
import {
  commitDomainsSequentially,
  hydrateAllStoresFromFirestore,
  orderDomainsCausally,
  resolveDomainsForApiPath,
  resolveSseTopicsForDomains,
  type StoreBundle,
} from '../server/firestoreRepo.js';
import { performFourLayerLogin } from './testAuthHelper.js';

interface MockDoc {
  id: string;
  data: Record<string, unknown>;
}

class IsolatedMockFirestore {
  private readonly cols = new Map<string, Map<string, Record<string, unknown>>>();
  public readonly writes: Array<{ kind: 'set' | 'delete'; col: string; id: string }> = [];

  private getCol(name: string): Map<string, Record<string, unknown>> {
    let m = this.cols.get(name);
    if (!m) {
      m = new Map();
      this.cols.set(name, m);
    }
    return m;
  }

  public getDocRaw(col: string, id: string): Record<string, unknown> | undefined {
    const val = this.getCol(col).get(id);
    return val ? structuredClone(val) : undefined;
  }

  public listDocs(col: string): MockDoc[] {
    return Array.from(this.getCol(col).entries()).map(([id, data]) => ({
      id,
      data: structuredClone(data),
    }));
  }

  public countWrites(col: string): number {
    return this.writes.filter((w) => w.col === col).length;
  }

  private toSnap(docs: MockDoc[]) {
    const wrapped = docs.map((d) => ({
      id: d.id,
      exists: true,
      ref: { path: `${d.id}`, id: d.id },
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

  private makeDocRef(colName: string, docId: string) {
    const self = this;
    return {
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
        const prev = opts?.merge ? (self.getCol(colName).get(docId) ?? {}) : {};
        self.getCol(colName).set(docId, structuredClone({ ...prev, ...data }));
        self.writes.push({ kind: 'set', col: colName, id: docId });
      },
      update: async (data: Record<string, unknown>) => {
        const prev = self.getCol(colName).get(docId) ?? {};
        self.getCol(colName).set(docId, structuredClone({ ...prev, ...data }));
        self.writes.push({ kind: 'set', col: colName, id: docId });
      },
      delete: async () => {
        self.getCol(colName).delete(docId);
        self.writes.push({ kind: 'delete', col: colName, id: docId });
      },
    };
  }

  public collection(colName: string) {
    const self = this;
    const executeQuery = async (state: { cursorId?: string; limitN?: number }) => {
      let docs = self.sortedDocs(colName);
      if (state.cursorId !== undefined) {
        const idx = docs.findIndex((d) => d.id === state.cursorId);
        docs = idx >= 0 ? docs.slice(idx + 1) : [];
      }
      if (typeof state.limitN === 'number') {
        docs = docs.slice(0, state.limitN);
      }
      return self.toSnap(docs);
    };

    const makeQuery = (state: { cursorId?: string; limitN?: number }) => ({
      get: () => executeQuery(state),
      orderBy: (_field: string) => makeQuery(state),
      where: (_field: string, _op: string, _value: unknown) => makeQuery(state),
      startAfter: (cursor: unknown) => {
        const cursorId =
          typeof cursor === 'string'
            ? cursor
            : cursor && typeof cursor === 'object' && 'id' in cursor
              ? String((cursor as { id: string }).id)
              : undefined;
        return makeQuery({ ...state, cursorId });
      },
      limit: (n: number) => makeQuery({ ...state, limitN: n }),
    });

    return {
      ...makeQuery({}),
      doc: (docId: string) => self.makeDocRef(colName, docId),
    };
  }

  public async getAll(...refs: Array<{ path: string; id: string }>) {
    const out = [];
    for (const ref of refs) {
      const col = ref.path.split('/')[0];
      const val = this.getCol(col).get(ref.id);
      out.push({
        id: ref.id,
        exists: Boolean(val),
        ref,
        data: () => (val ? structuredClone(val) : undefined),
      });
    }
    return out;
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
          const prev = opts?.merge ? (self.getCol(col).get(ref.id) ?? {}) : {};
          self.getCol(col).set(ref.id, structuredClone({ ...prev, ...data }));
          self.writes.push({ kind: 'set', col, id: ref.id });
        });
      },
      update: (ref: { path: string; id: string }, data: Record<string, unknown>) => {
        const col = ref.path.split('/')[0];
        ops.push(() => {
          const prev = self.getCol(col).get(ref.id) ?? {};
          self.getCol(col).set(ref.id, structuredClone({ ...prev, ...data }));
          self.writes.push({ kind: 'set', col, id: ref.id });
        });
      },
      delete: (ref: { path: string; id: string }) => {
        const col = ref.path.split('/')[0];
        ops.push(() => {
          self.getCol(col).delete(ref.id);
          self.writes.push({ kind: 'delete', col, id: ref.id });
        });
      },
      commit: async () => {
        for (const fn of ops) fn();
      },
    };
  }

  public async runTransaction<T>(
    fn: (tx: {
      get: (ref: { path: string; id: string }) => Promise<unknown>;
      set: (ref: { path: string; id: string }, data: Record<string, unknown>, opts?: { merge?: boolean }) => void;
      update: (ref: { path: string; id: string }, data: Record<string, unknown>) => void;
      delete: (ref: { path: string; id: string }) => void;
    }) => Promise<T>
  ): Promise<T> {
    const pending: Array<() => void> = [];
    const self = this;
    const result = await fn({
      get: async (ref) => {
        const col = ref.path.split('/')[0];
        const val = self.getCol(col).get(ref.id);
        return {
          id: ref.id,
          exists: Boolean(val),
          ref,
          data: () => (val ? structuredClone(val) : undefined),
        };
      },
      set: (ref, data, opts) => {
        const col = ref.path.split('/')[0];
        pending.push(() => {
          const prev = opts?.merge ? (self.getCol(col).get(ref.id) ?? {}) : {};
          self.getCol(col).set(ref.id, structuredClone({ ...prev, ...data }));
          self.writes.push({ kind: 'set', col, id: ref.id });
        });
      },
      update: (ref, data) => {
        const col = ref.path.split('/')[0];
        pending.push(() => {
          const prev = self.getCol(col).get(ref.id) ?? {};
          self.getCol(col).set(ref.id, structuredClone({ ...prev, ...data }));
          self.writes.push({ kind: 'set', col, id: ref.id });
        });
      },
      delete: (ref) => {
        const col = ref.path.split('/')[0];
        pending.push(() => {
          self.getCol(col).delete(ref.id);
          self.writes.push({ kind: 'delete', col, id: ref.id });
        });
      },
    });
    for (const op of pending) op();
    return result;
  }

  public asFirestore(): Firestore {
    return this as unknown as Firestore;
  }
}

function createFreshBundle(): StoreBundle {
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
    { cscStore, annapurnaStore }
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

async function requestApi(
  baseUrl: string,
  method: string,
  reqPath: string,
  body?: unknown,
  cookies: Record<string, string> = {},
  extraHeaders: Record<string, string> = {}
): Promise<{ status: number; body: any }> {
  const cookieHeader = Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      ...(cookies.mun_csrf ? { 'X-CSRF-Token': cookies.mun_csrf } : {}),
      ...extraHeaders,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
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

test('SL-05.1: resolveDomainsForApiPath maps all Finance-mutating ERP routes to finance+erp+phase08', () => {
  // Confirmed financeStore-mutating ERP routes
  assert.deepEqual(resolveDomainsForApiPath('POST', '/api/erp/payments'), ['finance', 'erp', 'phase08']);
  assert.deepEqual(resolveDomainsForApiPath('POST', '/api/erp/payments/TXN-001/verify'), ['finance', 'erp', 'phase08']);
  assert.deepEqual(resolveDomainsForApiPath('PUT', '/api/erp/payments/TXN-001'), ['finance', 'erp', 'phase08']);
  assert.deepEqual(resolveDomainsForApiPath('POST', '/api/erp/payments/TXN-001/reverse'), ['finance', 'erp', 'phase08']);
  assert.deepEqual(resolveDomainsForApiPath('POST', '/api/erp/refunds'), ['finance', 'erp', 'phase08']);
  assert.deepEqual(resolveDomainsForApiPath('POST', '/api/erp/refunds/MCRF-2026-27-000001/process'), ['finance', 'erp', 'phase08']);
  assert.deepEqual(resolveDomainsForApiPath('POST', '/api/erp/expenses'), ['finance', 'erp', 'phase08']);
  assert.deepEqual(resolveDomainsForApiPath('POST', '/api/erp/expenses/EXP-1?foo=bar'), ['finance', 'erp', 'phase08']);

  // Non-finance-mutating ERP routes MUST remain unchanged
  assert.deepEqual(resolveDomainsForApiPath('POST', '/api/erp/income'), ['erp', 'phase08']);
  assert.deepEqual(resolveDomainsForApiPath('POST', '/api/erp/applications'), ['erp', 'phase08']);
  assert.deepEqual(resolveDomainsForApiPath('POST', '/api/erp/customers'), ['erp', 'phase08']);
  assert.deepEqual(resolveDomainsForApiPath('POST', '/api/erp/services'), ['erp', 'phase03', 'phase08']);
  assert.deepEqual(resolveDomainsForApiPath('POST', '/api/erp/payments-summary'), ['erp', 'phase08']);
  assert.deepEqual(resolveDomainsForApiPath('POST', '/api/erp/refunds-preview'), ['erp', 'phase08']);
  assert.deepEqual(resolveDomainsForApiPath('POST', '/api/erp/expenses-report'), ['erp', 'phase08']);

  // Read-only GET must remain empty
  assert.deepEqual(resolveDomainsForApiPath('GET', '/api/erp/payments'), []);
  assert.deepEqual(resolveDomainsForApiPath('GET', '/api/erp/refunds'), []);
  assert.deepEqual(resolveDomainsForApiPath('GET', '/api/erp/expenses'), []);

  // Causal ordering and SSE notification topics include finance
  const domains = resolveDomainsForApiPath('POST', '/api/erp/payments');
  assert.deepEqual(orderDomainsCausally(domains), ['finance', 'erp', 'phase08']);
  assert.ok(resolveSseTopicsForDomains(domains).includes('finance'));
});

test('SL-05.1: ERP payment, verify/reverse, edit, refund, expense, duplicate & cold-start hydration persist Finance vouchers', async () => {
  const mockDb = new IsolatedMockFirestore();
  setFirestoreTestAdapter(mockDb.asFirestore());
  const bundle = createFreshBundle();
  const {
    securityStore,
    phase03Store,
    erpStore,
    cscStore,
    annapurnaStore,
    financeStore,
    reportStore,
    phase08Store,
    qaStore,
  } = bundle;

  seedTestFixtures({ phase03Store, erpStore, financeStore });
  // Seed initial state into mock Firestore so cold hydration baseline matches real boot
  await commitDomainsSequentially(['all'], bundle, { forceFull: true });
  const initialVoucherCount = mockDb.listDocs('financeVouchers').length;

  const app = createApp(securityStore, {
    enableRateLimit: false,
    enableReportScheduler: false,
    enableBackupScheduler: false,
    phase03Store,
    erpStore,
    financeStore,
    reportStore,
    phase08Store,
    qaStore,
    cscStore,
    annapurnaStore,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const adminUserId = 'MC2627110001';
    const session = await performFourLayerLogin(baseUrl, securityStore, adminUserId, '8101352105');
    const adminCookies = session.cookies;

    // 1. POST /api/erp/payments (Confirmed Cash) -> finance voucher immediately persisted
    const cashPayRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/payments',
      {
        applicationNo: 'MCA-2026-27-000002',
        amount: 120,
        paymentMethod: 'Cash',
        counterCode: 'COUNTER-2',
        notes: 'SL-05.1 cash persistence test',
      },
      adminCookies,
      { 'Idempotency-Key': 'sl051-cash-pay-001' }
    );
    assert.equal(cashPayRes.status, 201, JSON.stringify(cashPayRes.body));
    const cashTxnId = cashPayRes.body.data.transactionId as string;
    const cashReceiptNo = cashPayRes.body.data.receiptNo as string;
    assert.ok(cashTxnId && cashReceiptNo);

    const cashVoucherDoc = mockDb
      .listDocs('financeVouchers')
      .find((d) => d.data.idempotencyKey === `erp-payment:${cashTxnId}`);
    assert.ok(cashVoucherDoc, 'Cash payment GL voucher must be persisted to financeVouchers immediately');
    assert.equal(cashVoucherDoc.data.status, 'Posted');
    assert.equal((cashVoucherDoc.data.lines as Array<{ debitAmount: number }>)[0].debitAmount, 120);

    // 2. Duplicate Idempotency-Key replay -> NO duplicate voucher in Firestore
    const voucherCountBeforeDup = mockDb.listDocs('financeVouchers').length;
    const dupPayRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/payments',
      {
        applicationNo: 'MCA-2026-27-000002',
        amount: 120,
        paymentMethod: 'Cash',
        counterCode: 'COUNTER-2',
        notes: 'SL-05.1 cash persistence test',
      },
      adminCookies,
      { 'Idempotency-Key': 'sl051-cash-pay-001' }
    );
    assert.equal(dupPayRes.status, 200);
    assert.equal(dupPayRes.body.data.transactionId, cashTxnId);
    assert.equal(mockDb.listDocs('financeVouchers').length, voucherCountBeforeDup);

    // 3. POST /api/erp/payments (UPI Pending) -> 0 new vouchers; verify Confirmed -> voucher created; verify Rejected -> Reversed persisted
    const upiPayRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/payments',
      {
        applicationNo: 'MCA-2026-27-000002',
        amount: 75,
        paymentMethod: 'UPI',
        upiReference: 'UPI-SL051-001',
      },
      adminCookies,
      { 'Idempotency-Key': 'sl051-upi-pay-001' }
    );
    assert.equal(upiPayRes.status, 201, JSON.stringify(upiPayRes.body));
    const upiTxnId = upiPayRes.body.data.transactionId as string;
    assert.equal(
      mockDb.listDocs('financeVouchers').find((d) => d.data.idempotencyKey === `erp-payment:${upiTxnId}`),
      undefined,
      'Pending UPI payment must not post a GL voucher yet'
    );

    const verifyConfirmRes = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/payments/${upiTxnId}/verify`,
      { decision: 'Confirmed' },
      adminCookies,
      { 'Idempotency-Key': 'sl051-upi-verify-confirm-001' }
    );
    assert.equal(verifyConfirmRes.status, 200, JSON.stringify(verifyConfirmRes.body));
    const upiVoucherConfirmed = mockDb
      .listDocs('financeVouchers')
      .find((d) => d.data.idempotencyKey === `erp-payment:${upiTxnId}`);
    assert.ok(upiVoucherConfirmed, 'Verified UPI payment must persist GL voucher');
    assert.equal(upiVoucherConfirmed.data.status, 'Posted');

    // 4. PUT /api/erp/payments/:transactionId is metadata-only -> reject amount change (422), allow metadata edit (200) & resync voucher, then post linked adjustment correction
    const blockedAmountEditRes = await requestApi(
      baseUrl,
      'PUT',
      `/api/erp/payments/${upiTxnId}`,
      {
        amount: 90,
        editReason: 'Blocked in-place amount edit',
      },
      adminCookies
    );
    assert.equal(blockedAmountEditRes.status, 422);

    const editRes = await requestApi(
      baseUrl,
      'PUT',
      `/api/erp/payments/${upiTxnId}`,
      {
        paymentMethod: 'UPI',
        upiReference: 'UPI-SL051-001',
        counterCode: 'COUNTER-2',
        notes: 'SL-05.1 metadata correction test',
        editReason: 'SL-05.1 metadata correction test',
      },
      adminCookies
    );
    assert.equal(editRes.status, 200, JSON.stringify(editRes.body));
    const upiVoucherEdited = mockDb
      .listDocs('financeVouchers')
      .find((d) => d.data.idempotencyKey === `erp-payment:${upiTxnId}`);
    assert.ok(upiVoucherEdited);
    assert.equal((upiVoucherEdited.data.lines as Array<{ debitAmount: number }>)[0].debitAmount, 75);

    const adjRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/payments/corrections',
      {
        linkedTransactionId: upiTxnId,
        correctionType: 'ADJUSTMENT',
        adjustmentDirection: 'DECREASE',
        amount: 15,
        reason: 'SL-05.1 linked downward adjustment test',
      },
      adminCookies,
      { 'Idempotency-Key': 'sl051-upi-adj-001' }
    );
    assert.equal(adjRes.status, 201, JSON.stringify(adjRes.body));
    const adjCorrectionId = adjRes.body.data.correction.correctionId as string;
    const adjVoucherDoc = mockDb
      .listDocs('financeVouchers')
      .find((d) => d.data.idempotencyKey === `erp-correction:${adjCorrectionId}`);
    assert.ok(adjVoucherDoc, 'Linked payment correction GL voucher must persist to financeVouchers');
    assert.equal((adjVoucherDoc.data.lines as Array<{ debitAmount: number }>)[0].debitAmount, 15);

    // Verify Rejected -> GL voucher marked Reversed in Firestore
    const verifyRejectRes = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/payments/${upiTxnId}/verify`,
      { decision: 'Rejected' },
      adminCookies,
      { 'Idempotency-Key': 'sl051-upi-verify-reject-001' }
    );
    assert.equal(verifyRejectRes.status, 200, JSON.stringify(verifyRejectRes.body));
    const upiVoucherReversed = mockDb
      .listDocs('financeVouchers')
      .find((d) => d.data.idempotencyKey === `erp-payment:${upiTxnId}`);
    assert.ok(upiVoucherReversed);
    assert.equal(upiVoucherReversed.data.status, 'Reversed');

    // 5. POST /api/erp/refunds (Admin direct Processed) -> refund GL voucher persisted + duplicate check
    const refundRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/refunds',
      {
        applicationNo: 'MCA-2026-27-000002',
        originalTransactionId: cashTxnId,
        refundType: 'Partial',
        refundAmount: 20,
        refundMethod: 'Cash',
        refundReason: 'SL-05.1 partial refund persistence test',
      },
      adminCookies,
      { 'Idempotency-Key': 'sl051-refund-001' }
    );
    assert.equal(refundRes.status, 201, JSON.stringify(refundRes.body));
    const refundId = refundRes.body.data.refundId as string;
    const refundVoucherDoc = mockDb
      .listDocs('financeVouchers')
      .find((d) => d.data.idempotencyKey === `erp-refund:${refundId}`);
    assert.ok(refundVoucherDoc, 'Processed refund GL voucher must persist immediately');
    assert.equal((refundVoucherDoc.data.lines as Array<{ debitAmount: number }>)[0].debitAmount, 20);

    const voucherCountBeforeDupRefund = mockDb.listDocs('financeVouchers').length;
    const dupRefundRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/refunds',
      {
        applicationNo: 'MCA-2026-27-000002',
        originalTransactionId: cashTxnId,
        refundType: 'Partial',
        refundAmount: 20,
        refundMethod: 'Cash',
        refundReason: 'SL-05.1 partial refund persistence test',
      },
      adminCookies,
      { 'Idempotency-Key': 'sl051-refund-001' }
    );
    assert.equal(dupRefundRes.status, 200);
    assert.equal(dupRefundRes.body.data.refundId, refundId);
    assert.equal(mockDb.listDocs('financeVouchers').length, voucherCountBeforeDupRefund);

    // 6. POST /api/erp/refunds/:refundId/process (Pending -> Processed) -> GL voucher persisted
    const pendingRefund = {
      id: erpStore.nextNumericId('refund'),
      refundId: 'MCRF-2026-27-999001',
      applicationNo: 'MCA-2026-27-000002',
      customerId: erpStore.applications.find((a) => a.applicationNo === 'MCA-2026-27-000002')!.customerId,
      originalTransactionId: cashTxnId,
      refundType: 'Partial' as const,
      refundAmount: 10,
      refundMethod: 'Cash' as const,
      refundReason: 'Pending refund to be processed',
      status: 'Pending' as const,
      requestedBy: adminUserId,
      approvedBy: null,
      processedBy: null,
      transactionRef: 'RF-PEND-001',
      remarks: 'Awaiting approval',
      createdAt: new Date().toISOString(),
      processedAt: null,
    };
    erpStore.refunds.unshift(pendingRefund);
    const procRefundRes = await requestApi(
      baseUrl,
      'POST',
      `/api/erp/refunds/${pendingRefund.refundId}/process`,
      { decision: 'Processed', remarks: 'Approved in SL-05.1 test' },
      adminCookies,
      { 'Idempotency-Key': 'sl051-refund-proc-001' }
    );
    assert.equal(procRefundRes.status, 200, JSON.stringify(procRefundRes.body));
    const procRefundVoucher = mockDb
      .listDocs('financeVouchers')
      .find((d) => d.data.idempotencyKey === `erp-refund:${pendingRefund.refundId}`);
    assert.ok(procRefundVoucher, 'Processed pending refund GL voucher must persist immediately');

    // 7. POST /api/erp/expenses (Approved) -> expense GL voucher persisted
    const expRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/expenses',
      {
        category: 'Office Supplies',
        description: 'SL-05.1 toner refill test',
        counterCode: 'COUNTER-2',
        amount: 350,
      },
      adminCookies,
      { 'Idempotency-Key': 'sl051-expense-001' }
    );
    assert.equal(expRes.status, 201, JSON.stringify(expRes.body));
    const expVoucherNo = expRes.body.data.voucherNo as string;
    const expVoucherDoc = mockDb
      .listDocs('financeVouchers')
      .find((d) => d.data.idempotencyKey === `erp-expense:${expVoucherNo}`);
    assert.ok(expVoucherDoc, 'Approved expense GL voucher must persist immediately');
    assert.equal((expVoucherDoc.data.lines as Array<{ debitAmount: number }>)[0].debitAmount, 350);

    // Expect +6 net vouchers: cashPay, upiPay (Reversed), adjCorrection, refund1, refund2, expense1
    assert.equal(mockDb.listDocs('financeVouchers').length, initialVoucherCount + 6);

    // 8. Cold-start hydration into a brand-new empty StoreBundle recovers all payments, refunds, expenses & GL vouchers
    const coldBundle = createFreshBundle();
    await hydrateAllStoresFromFirestore(coldBundle);

    assert.ok(coldBundle.erpStore.payments.find((p) => p.transactionId === cashTxnId));
    assert.ok(coldBundle.erpStore.refunds.find((r) => r.refundId === refundId));
    assert.ok(coldBundle.erpStore.refunds.find((r) => r.refundId === pendingRefund.refundId));
    assert.ok(coldBundle.erpStore.expenses.find((e) => e.voucherNo === expVoucherNo));

    assert.equal(
      coldBundle.financeStore.vouchers.find((v) => v.idempotencyKey === `erp-payment:${cashTxnId}`)?.status,
      'Posted'
    );
    assert.equal(
      coldBundle.financeStore.vouchers.find((v) => v.idempotencyKey === `erp-payment:${upiTxnId}`)?.status,
      'Reversed'
    );
    assert.ok(
      coldBundle.financeStore.vouchers.find((v) => v.idempotencyKey === `erp-refund:${refundId}`)
    );
    assert.ok(
      coldBundle.financeStore.vouchers.find((v) => v.idempotencyKey === `erp-refund:${pendingRefund.refundId}`)
    );
    assert.ok(
      coldBundle.financeStore.vouchers.find((v) => v.idempotencyKey === `erp-expense:${expVoucherNo}`)
    );

    // Verify a redundant commit on the cold-hydrated bundle writes 0 changed ops
    const noopOps = await commitDomainsSequentially(['finance', 'erp', 'phase08'], coldBundle);
    assert.equal(noopOps, 0, 'Cold-hydrated bundle must have zero drift against Firestore');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    setFirestoreTestAdapter(null);
  }
});
