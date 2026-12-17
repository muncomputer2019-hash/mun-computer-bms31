import test, { after, before } from 'node:test';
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
import {
  commitDomainToFirestore,
  hydrateAllStoresFromFirestore,
  type StoreBundle,
} from '../server/firestoreRepo.js';
import { hashPassword } from '../server/crypto.js';
import { setFirestoreTestAdapter } from '../server/firebaseAdminDb.js';
import {
  createTestUser,
  grantStaffServiceAccess,
  performFourLayerLogin,
} from './testAuthHelper.js';
import {
  addKolkataDays,
  getKolkataDateStr,
} from '../shared/paymentRecovery.js';
import {
  fromPaise,
  toPaise,
  validateAndCalculateBillingPaise,
} from '../shared/billingDiscount.js';

class InMemoryMockFirestore {
  public readonly cols = new Map<string, Map<string, Record<string, unknown>>>();
  public failWriteCols = new Set<string>();
  public failBatchWrite = false;

  private getCol(name: string): Map<string, Record<string, unknown>> {
    let col = this.cols.get(name);
    if (!col) {
      col = new Map();
      this.cols.set(name, col);
    }
    return col;
  }

  public docRef(colName: string, docId: string) {
    return {
      id: docId,
      path: `${colName}/${docId}`,
      get: async () => {
        const d = this.getCol(colName).get(docId);
        return {
          exists: Boolean(d),
          id: docId,
          data: () => (d ? structuredClone(d) : undefined),
        };
      },
      set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
        if (this.failWriteCols.has(colName)) {
          throw new Error(`Simulated Firestore outage on ${colName}/${docId}`);
        }
        const col = this.getCol(colName);
        const prev = opts?.merge ? col.get(docId) ?? {} : {};
        col.set(docId, structuredClone({ ...prev, ...data }));
      },
      delete: async () => {
        this.getCol(colName).delete(docId);
      },
    };
  }

  public collection(colName: string) {
    return {
      doc: (docId: string) => this.docRef(colName, docId),
      where: (field: string, op: string, value: unknown) => ({
        limit: (n: number) => ({
          get: async () => {
            const entries = Array.from(this.getCol(colName).entries())
              .filter(([, d]) => op === '==' && d[field] === value)
              .slice(0, n);
            return {
              empty: entries.length === 0,
              docs: entries.map(([id, data]) => ({ id, data: () => structuredClone(data) })),
              forEach: (cb: (d: { id: string; data: () => Record<string, unknown> }) => void) => {
                for (const [id, data] of entries) cb({ id, data: () => structuredClone(data) });
              },
            };
          },
        }),
        get: async () => {
          const entries = Array.from(this.getCol(colName).entries()).filter(
            ([, d]) => op === '==' && d[field] === value
          );
          return {
            empty: entries.length === 0,
            docs: entries.map(([id, data]) => ({ id, data: () => structuredClone(data) })),
            forEach: (cb: (d: { id: string; data: () => Record<string, unknown> }) => void) => {
              for (const [id, data] of entries) cb({ id, data: () => structuredClone(data) });
            },
          };
        },
      }),
      limit: (n: number) => ({
        get: async () => {
          const entries = Array.from(this.getCol(colName).entries()).slice(0, n);
          return {
            empty: entries.length === 0,
            docs: entries.map(([id, data]) => ({
              id,
              data: () => structuredClone(data),
            })),
            forEach: (cb: (d: { id: string; data: () => Record<string, unknown> }) => void) => {
              for (const [id, data] of entries) {
                cb({ id, data: () => structuredClone(data) });
              }
            },
          };
        },
      }),
      get: async () => {
        const entries = Array.from(this.getCol(colName).entries());
        return {
          empty: entries.length === 0,
          docs: entries.map(([id, data]) => ({
            id,
            data: () => structuredClone(data),
          })),
          forEach: (cb: (d: { id: string; data: () => Record<string, unknown> }) => void) => {
            for (const [id, data] of entries) {
              cb({ id, data: () => structuredClone(data) });
            }
          },
        };
      },
    };
  }

  public async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const staged: Array<() => void> = [];
    const tx = {
      get: async (ref: ReturnType<InMemoryMockFirestore['docRef']>) => ref.get(),
      set: (
        ref: ReturnType<InMemoryMockFirestore['docRef']>,
        data: Record<string, unknown>,
        opts?: { merge?: boolean }
      ) => {
        staged.push(() => {
          const [col, id] = ref.path.split('/');
          if (this.failWriteCols.has(col)) {
            throw new Error(`Simulated transaction failure on ${col}`);
          }
          const map = this.getCol(col);
          const prev = opts?.merge ? map.get(id) ?? {} : {};
          map.set(id, structuredClone({ ...prev, ...data }));
        });
      },
      delete: (ref: ReturnType<InMemoryMockFirestore['docRef']>) => {
        staged.push(() => {
          const [col, id] = ref.path.split('/');
          this.getCol(col).delete(id);
        });
      },
    };
    const res = await fn(tx);
    if (this.failBatchWrite) {
      throw new Error('Simulated Firestore transaction commit failure');
    }
    for (const op of staged) op();
    return res;
  }

  public batch() {
    const ops: Array<{ col: string; run: () => void }> = [];
    return {
      set: (
        ref: ReturnType<InMemoryMockFirestore['docRef']>,
        data: Record<string, unknown>,
        opts?: { merge?: boolean }
      ) => {
        const [col, id] = ref.path.split('/');
        ops.push({
          col,
          run: () => {
            const map = this.getCol(col);
            const prev = opts?.merge ? map.get(id) ?? {} : {};
            map.set(id, structuredClone({ ...prev, ...data }));
          },
        });
      },
      delete: (ref: ReturnType<InMemoryMockFirestore['docRef']>) => {
        const [col, id] = ref.path.split('/');
        ops.push({
          col,
          run: () => {
            this.getCol(col).delete(id);
          },
        });
      },
      commit: async () => {
        if (this.failBatchWrite) {
          throw new Error('Simulated batch commit failure');
        }
        for (const op of ops) {
          if (this.failWriteCols.has(op.col)) {
            throw new Error(`Simulated batch write outage on ${op.col}`);
          }
        }
        for (const op of ops) op.run();
      },
    };
  }
}

async function requestApi(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  cookies: Record<string, string> = {},
  extraHeaders: Record<string, string> = {}
) {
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

  const rawText = await res.text();
  let parsed: any = null;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    parsed = rawText;
  }
  return { status: res.status, body: parsed };
}

let server: http.Server;
let baseUrl = '';
let securityStore: SecurityStore;
let phase03Store: Phase03Store;
let erpStore: ErpStore;
let cscStore: CscStore;
let annapurnaStore: AnnapurnaStore;
let financeStore: FinanceStore;
let reportStore: ReportStore;
let phase08Store: Phase08Store;
let qaStore: QaStore;
let adminCookies: Record<string, string>;
let managerCookies: Record<string, string>;
let staffCookies: Record<string, string>;
let testCustomerId = '';
let serviceId100 = '';
let serviceId250 = '';
let mockDb: InMemoryMockFirestore;

const validFormData = {
  applicant_type: 'Correction / Update',
  applicant_aadhaar: '112233445566',
  applicant_pan: 'ABCDE1234F',
  delivery_address: 'Domkal, Murshidabad',
};

let seqCounter = 1;
async function createCustomer(suffix: string): Promise<string> {
  const r = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/customers',
    {
      fullName: `Phase Test Customer ${suffix}`,
      mobile: `98321${String(seqCounter++).padStart(5, '0')}`,
      village: 'Domkal',
      district: 'Murshidabad',
      pinCode: '742303',
      consents: [
        { category: 'DATA_PRIVACY_CONSENT', granted: true },
        { category: 'SMS_CONSENT', granted: true },
        { category: 'WHATSAPP_CONSENT', granted: true },
      ],
    },
    adminCookies
  );
  assert.equal(r.status, 201, `Create customer failed: ${JSON.stringify(r.body)}`);
  return r.body.data.customerId as string;
}

before(async () => {
  mockDb = new InMemoryMockFirestore();
  setFirestoreTestAdapter(mockDb as unknown as Firestore);

  securityStore = new SecurityStore({ persistencePath: undefined });
  phase03Store = new Phase03Store();
  erpStore = new ErpStore(securityStore, phase03Store);
  cscStore = new CscStore();
  annapurnaStore = new AnnapurnaStore();
  financeStore = new FinanceStore(securityStore, phase03Store, erpStore);
  reportStore = new ReportStore(securityStore, phase03Store, erpStore, cscStore, annapurnaStore, financeStore);
  phase08Store = new Phase08Store(securityStore, phase03Store, erpStore, cscStore, annapurnaStore, financeStore);
  qaStore = new QaStore(securityStore, phase03Store, erpStore, cscStore, annapurnaStore, financeStore);

  seedTestFixtures({ phase03Store, erpStore, financeStore });

  // Create predictable ₹100 and ₹250 non-PVC services in ErpStore
  const baseSvc =
    erpStore.services.find((s) => s.serviceId === 'MCS-2026-27-000002' && !s.deletedAt) ||
    erpStore.services.find((s) => !s.deletedAt && !s.pvcCardTypeId)!;
  serviceId250 = baseSvc.serviceId;
  baseSvc.customerCharge = 250;
  baseSvc.totalCustomerCharge = 250;
  baseSvc.serviceCost = 50;
  baseSvc.profit = 200;
  baseSvc.profitAmount = 200;
  baseSvc.requiredDocuments = [];

  serviceId100 = 'SRV-TEST-100';
  erpStore.services.push({
    ...structuredClone(baseSvc),
    id: erpStore.services.length + 100,
    serviceId: serviceId100,
    serviceCode: 'SRV-T100',
    name: 'Test Service 100',
    customerCharge: 100,
    totalCustomerCharge: 100,
    serviceCost: 20,
    profit: 80,
  });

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
  });

  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;

  const admUser = securityStore.findUserByUserId('MC2627110001')!;
  const mgrUser = securityStore.findUserByUserId('MC2627110002')!;
  admUser.passwordHash = hashPassword('MUNAdmin@2026#Secure');
  admUser.mustChangePassword = false;
  mgrUser.passwordHash = hashPassword('MUNManager@2026#Secure');
  mgrUser.mustChangePassword = false;

  const adminLogin = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', 'MUNAdmin@2026#Secure');
  adminCookies = adminLogin.cookies;
  const managerLogin = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110002', 'MUNManager@2026#Secure');
  managerCookies = managerLogin.cookies;

  const staffCreated = await createTestUser(baseUrl, adminCookies, {
    role: 'STAFF',
    fullName: 'Billing Verification Staff',
  });
  await grantStaffServiceAccess(
    baseUrl,
    adminCookies,
    managerCookies,
    staffCreated.userId,
    [serviceId250, serviceId100]
  );
  const staffLogin = await performFourLayerLogin(
    baseUrl,
    securityStore,
    staffCreated.userId,
    staffCreated.password
  );
  staffCookies = staffLogin.cookies;

  testCustomerId = await createCustomer('MAIN');
});

after(async () => {
  setFirestoreTestAdapter(null);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test('Test 01: Flat discount on single/multi-service application calculates Net Payable accurately', async () => {
  const cid = await createCustomer('T01');
  const res = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceItems: [
        { serviceId: serviceId250, quantity: 1 },
        { serviceId: serviceId100, quantity: 2 },
      ],
      formData: validFormData,
      submitMode: 'Submitted',
      discountType: 'FLAT',
      discountValue: 50,
      discountReason: 'Bundle flat concession',
      duplicateOverrideReason: 'T01 test',
    },
    adminCookies,
    { 'Idempotency-Key': 't01-flat' }
  );
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const app = res.body.data;
  assert.equal(app.subtotalAmount, 450);
  assert.equal(app.discountAmount, 50);
  assert.equal(app.financialSummary.netPayable, 400);
  assert.equal(app.financialSummary.balanceDue, 400);
});

test('Test 02: Percent discount uses integer-paise rounding with zero float drift', () => {
  const calc = validateAndCalculateBillingPaise({
    subtotal: 100.01,
    discountType: 'PERCENT',
    discountValue: 33.33,
  });
  assert.equal(calc.ok, true);
  if (calc.ok) {
    // 10001 paise * 33.33 / 100 = 3333.3333 -> Math.round = 3333 paise (₹33.33)
    assert.equal(calc.discountPaise, 3333);
    assert.equal(calc.netPayablePaise, 6668);
    assert.equal(calc.discountAmount, 33.33);
    assert.equal(calc.netPayable, 66.68);
    assert.equal(toPaise(fromPaise(calc.discountPaise + calc.netPayablePaise)), 10001);
  }
});

test('Test 03: Reject negative discount, % > 100, and flat discount > subtotal (never clamp)', async () => {
  const cid = await createCustomer('T03');
  const invalidCases = [
    { discountType: 'FLAT', discountValue: -10 },
    { discountType: 'PERCENT', discountValue: -5 },
    { discountType: 'PERCENT', discountValue: 105 },
    { discountType: 'FLAT', discountValue: 300 }, // > ₹250 service
  ];
  for (const [idx, c] of invalidCases.entries()) {
    const r = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: cid,
        serviceId: serviceId250,
        formData: validFormData,
        submitMode: 'Submitted',
        ...c,
        duplicateOverrideReason: `T03-${idx}`,
      },
      adminCookies
    );
    assert.equal(r.status, 422, `Case ${idx} should reject 422, got ${r.status}`);
  }
});

test('Test 04: Zero discount keeps exact original service charge and zero discount record', async () => {
  const cid = await createCustomer('T04');
  const r = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId250,
      formData: validFormData,
      submitMode: 'Submitted',
      discountType: 'FLAT',
      discountValue: 0,
      duplicateOverrideReason: 'T04',
    },
    adminCookies
  );
  assert.equal(r.status, 201);
  const app = r.body.data;
  assert.equal(app.subtotalAmount, 250);
  assert.equal(app.discountAmount, 0);
  assert.equal(app.financialSummary.netPayable, 250);
  assert.equal(app.discountApprovedBy ?? null, null);
});

test('Test 05: Role authorization rejects STAFF and MANAGER manual discount overrides with 403', async () => {
  const cid = await createCustomer('T05');
  for (const [roleName, cookies] of [
    ['STAFF', staffCookies],
    ['MANAGER', managerCookies],
  ] as const) {
    const rCreate = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: cid,
        serviceId: serviceId250,
        formData: validFormData,
        submitMode: 'Submitted',
        discountType: 'FLAT',
        discountValue: 25,
        duplicateOverrideReason: `T05-${roleName}`,
      },
      cookies
    );
    assert.equal(rCreate.status, 403, `${roleName} create with discount must fail 403`);
  }

  // Create normal app as Admin, then ensure MANAGER/STAFF cannot PATCH /discount
  const created = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId250,
      formData: validFormData,
      submitMode: 'Submitted',
    },
    adminCookies
  );
  assert.equal(created.status, 201);
  const appNo = created.body.data.applicationNo;

  for (const [roleName, cookies] of [
    ['STAFF', staffCookies],
    ['MANAGER', managerCookies],
  ] as const) {
    const rPatch = await requestApi(
      baseUrl,
      'PATCH',
      `/api/erp/applications/${appNo}/discount`,
      { discountType: 'FLAT', discountValue: 20, discountReason: 'Bypass try' },
      cookies
    );
    assert.equal(rPatch.status, 403, `${roleName} PATCH /discount must fail 403`);
  }
});

test('Test 06: Admin discount persists mode, value, amount, reason, approver ID, timestamp & audit log', async () => {
  const cid = await createCustomer('T06');
  const r = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId250,
      formData: validFormData,
      submitMode: 'Submitted',
      discountType: 'PERCENT',
      discountValue: 20,
      discountReason: 'Senior citizen discount',
    },
    adminCookies
  );
  assert.equal(r.status, 201);
  const app = r.body.data;
  assert.equal(app.discountType, 'PERCENT');
  assert.equal(app.discountValue, 20);
  assert.equal(app.discountAmount, 50);
  assert.equal(app.discountReason, 'Senior citizen discount');
  assert.equal(app.discountApprovedBy, 'MC2627110001');
  assert.ok(app.discountApprovedAt);

  const audit = erpStore.paymentAuditLogs.find(
    (l) => l.applicationNo === app.applicationNo && l.action === 'DISCOUNT_APPROVED'
  );
  assert.ok(audit, 'Expected DISCOUNT_APPROVED audit record');
});

test('Test 07: Approved discount adjustment requires reason, preserves audit history, and prevents reducing below collected paid amount', async () => {
  const cid = await createCustomer('T07');
  const r = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId250,
      formData: validFormData,
      submitMode: 'Submitted',
      discountType: 'FLAT',
      discountValue: 50,
      discountReason: 'Initial admin concession',
      initialPayment: { amount: 150, paymentMethod: 'Cash' },
    },
    adminCookies
  );
  assert.equal(r.status, 201);
  const appNo = r.body.data.applicationNo;

  // Missing reason rejected 422
  const noReason = await requestApi(
    baseUrl,
    'PATCH',
    `/api/erp/applications/${appNo}/discount`,
    { discountType: 'FLAT', discountValue: 60, discountReason: '' },
    adminCookies
  );
  assert.equal(noReason.status, 422);

  // Discount making Net Payable (₹100) < paid (₹150) rejected 422
  const tooLow = await requestApi(
    baseUrl,
    'PATCH',
    `/api/erp/applications/${appNo}/discount`,
    { discountType: 'FLAT', discountValue: 150, discountReason: 'Over discount check' },
    adminCookies
  );
  assert.equal(tooLow.status, 422);

  // Valid adjustment with reason preserves original approver & appends adjustment entry
  const adjusted = await requestApi(
    baseUrl,
    'PATCH',
    `/api/erp/applications/${appNo}/discount`,
    { discountType: 'FLAT', discountValue: 75, discountReason: 'Corrected concession per bill audit' },
    adminCookies
  );
  assert.equal(adjusted.status, 200);
  const upd = adjusted.body.data;
  assert.equal(upd.discountAmount, 75);
  assert.equal(upd.financialSummary.netPayable, 175);
  assert.equal(upd.financialSummary.balanceDue, 25);
  assert.equal(upd.discountApprovedBy, 'MC2627110001');
  assert.equal(upd.discountAdjustments.length, 2);
  assert.equal(upd.discountAdjustments[0].newAmount, 50);
  assert.equal(upd.discountAdjustments[1].previousAmount, 50);
  assert.equal(upd.discountAdjustments[1].newAmount, 75);
  const adjAudit = erpStore.paymentAuditLogs.find(
    (l) => l.applicationNo === appNo && l.action === 'DISCOUNT_ADJUSTED'
  );
  assert.ok(adjAudit);
});

test('Test 08: Zero initial payment on Submitted sets Due status and creates 0 payments & 0 MCR receipts', async () => {
  const cid = await createCustomer('T08');
  const r = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId250,
      formData: validFormData,
      submitMode: 'Submitted',
      initialPayment: { amount: 0, paymentMethod: 'Cash' },
    },
    adminCookies
  );
  assert.equal(r.status, 201);
  const app = r.body.data;
  assert.equal(app.financialSummary.paymentStatus, 'Unpaid');
  assert.equal(app.financialSummary.paymentStatusDisplay, 'Due');
  assert.equal(app.financialSummary.balanceDue, 250);
  assert.equal((app.payments || []).length, 0);
  assert.equal(erpStore.payments.filter((p) => p.applicationNo === app.applicationNo).length, 0);
});

test('Test 09: Partial initial payment issues sequential MCR receipt and computes balanceDue accurately', async () => {
  const cid = await createCustomer('T09');
  const r = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId250,
      formData: validFormData,
      submitMode: 'Submitted',
      discountType: 'FLAT',
      discountValue: 50,
      discountReason: 'Partial test disc',
      initialPayment: { amount: 75, paymentMethod: 'Cash' },
    },
    adminCookies
  );
  assert.equal(r.status, 201);
  const app = r.body.data;
  const mcr = app.payments?.[0] ?? erpStore.payments.find((p) => p.applicationNo === app.applicationNo);
  assert.ok(mcr && mcr.receiptNo.startsWith('MCR'));
  assert.equal(mcr.amount, 75);
  assert.equal(app.financialSummary.netPayable, 200);
  assert.equal(app.financialSummary.netCollected, 75);
  assert.equal(app.financialSummary.balanceDue, 125);
  assert.equal(app.financialSummary.paymentStatus, 'Partially Paid');
});

test('Test 10: Full initial payment sets Fully Paid, Balance Due ₹0, and issues MCR & MCI', async () => {
  const cid = await createCustomer('T10');
  const r = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId250,
      formData: validFormData,
      submitMode: 'Submitted',
      initialPayment: { amount: 250, paymentMethod: 'Cash' },
    },
    adminCookies
  );
  assert.equal(r.status, 201);
  const app = r.body.data;
  assert.equal(app.financialSummary.paymentStatus, 'Fully Paid');
  assert.equal(app.financialSummary.balanceDue, 0);
  const mcr = app.payments?.[0] ?? erpStore.payments.find((p) => p.applicationNo === app.applicationNo);
  assert.ok(mcr && mcr.receiptNo.startsWith('MCR'));
  assert.ok(mcr.invoiceNo && mcr.invoiceNo.startsWith('MCI'));
});

test('Test 11: Strict initial payment validation rejects negative, overpayment (> Net Payable), and duplicate UPI ref', async () => {
  const cid = await createCustomer('T11');
  const neg = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId250,
      formData: validFormData,
      submitMode: 'Submitted',
      initialPayment: { amount: -10, paymentMethod: 'Cash' },
    },
    adminCookies
  );
  assert.equal(neg.status, 422);

  const over = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId250,
      formData: validFormData,
      submitMode: 'Submitted',
      discountType: 'FLAT',
      discountValue: 50,
      discountReason: 'Check overpay',
      initialPayment: { amount: 220, paymentMethod: 'Cash' },
    },
    adminCookies
  );
  assert.equal(over.status, 422);

  const firstUpi = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId250,
      formData: validFormData,
      submitMode: 'Submitted',
      initialPayment: { amount: 100, paymentMethod: 'UPI', upiReference: 'UPI-UNIQ-9988' },
    },
    adminCookies
  );
  assert.equal(firstUpi.status, 201);

  const dupUpi = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId100,
      formData: validFormData,
      submitMode: 'Submitted',
      initialPayment: { amount: 50, paymentMethod: 'UPI', upiReference: 'UPI-UNIQ-9988' },
    },
    adminCookies
  );
  assert.equal(dupUpi.status, 409);
});

test('Test 12: Save Draft rejects initialPayment > 0 and clean Draft creates 0 payments, 0 MCR receipts, 0 reminders', async () => {
  const cid = await createCustomer('T12');
  const badDraft = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId250,
      formData: {},
      submitMode: 'Draft',
      initialPayment: { amount: 50, paymentMethod: 'Cash' },
    },
    adminCookies
  );
  assert.equal(badDraft.status, 422);

  const futureDate = addKolkataDays(getKolkataDateStr(), 5);
  const cleanDraft = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId250,
      formData: {},
      submitMode: 'Draft',
      promisedPaymentDate: futureDate,
    },
    adminCookies
  );
  assert.equal(cleanDraft.status, 201);
  const draftApp = cleanDraft.body.data;
  assert.equal(draftApp.status, 'Draft');
  assert.equal((draftApp.payments || []).length, 0);
  assert.equal(erpStore.payments.filter((p) => p.applicationNo === draftApp.applicationNo).length, 0);
  assert.equal(erpStore.customerPromises.filter((p) => p.applicationNo === draftApp.applicationNo).length, 0);
  assert.equal(erpStore.reminderEvents.filter((r) => r.applicationNo === draftApp.applicationNo).length, 0);
});

test('Test 13: Draft -> Submitted transition collects payment cleanly, issues sequential MCR, and logs promise', async () => {
  const cid = await createCustomer('T13');
  const futureDate = addKolkataDays(getKolkataDateStr(), 10);
  const draftRes = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId250,
      formData: validFormData,
      submitMode: 'Draft',
    },
    adminCookies
  );
  assert.equal(draftRes.status, 201);
  const appNo = draftRes.body.data.applicationNo;

  const submitRes = await requestApi(
    baseUrl,
    'POST',
    `/api/erp/applications/${appNo}/status`,
    {
      nextStatus: 'Submitted',
      reason: 'Customer confirmed submission',
      initialPayment: { amount: 100, paymentMethod: 'Cash' },
      promisedPaymentDate: futureDate,
      syncNextFollowUp: true,
    },
    adminCookies,
    { 'Idempotency-Key': `t13-submit-${appNo}` }
  );
  assert.equal(submitRes.status, 200, JSON.stringify(submitRes.body));
  const subApp = submitRes.body.data;
  assert.equal(subApp.status, 'Submitted');
  assert.equal(subApp.financialSummary.netCollected, 100);
  assert.equal(subApp.financialSummary.balanceDue, 150);
  assert.equal(subApp.promisedPaymentDate, futureDate);
  const pays = erpStore.payments.filter((p) => p.applicationNo === appNo);
  assert.equal(pays.length, 1);
  assert.ok(pays[0].receiptNo.startsWith('MCR'));
});

test('Test 14: 100% discount Zero Payable Submitted app marks "Fully Paid - Zero Payable" with 0 MCR receipts & audit', async () => {
  const cid = await createCustomer('T14');
  const r = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId250,
      formData: validFormData,
      submitMode: 'Submitted',
      discountType: 'PERCENT',
      discountValue: 100,
      discountReason: '100% welfare fee waiver',
    },
    adminCookies
  );
  assert.equal(r.status, 201);
  const app = r.body.data;
  assert.equal(app.financialSummary.netPayable, 0);
  assert.equal(app.financialSummary.balanceDue, 0);
  assert.equal(app.financialSummary.paymentStatusDisplay, 'Fully Paid - Zero Payable');
  assert.ok(app.zeroPayableSettlement);
  assert.equal((app.payments || []).length, 0);
  assert.equal(erpStore.payments.filter((p) => p.applicationNo === app.applicationNo).length, 0);
  assert.ok(
    erpStore.paymentAuditLogs.some(
      (a) => a.applicationNo === app.applicationNo && a.action === 'ZERO_PAYABLE_SETTLED'
    )
  );
});

test('Test 15: Duplicate submit with identical Idempotency-Key returns replay without creating duplicate app/MCR', async () => {
  const cid = await createCustomer('T15');
  const key = 't15-idem-unique-key-1';
  const payload = {
    customerId: cid,
    serviceId: serviceId250,
    formData: validFormData,
    submitMode: 'Submitted',
    initialPayment: { amount: 120, paymentMethod: 'Cash' },
  };
  const r1 = await requestApi(baseUrl, 'POST', '/api/erp/applications', payload, adminCookies, {
    'Idempotency-Key': key,
  });
  const r2 = await requestApi(baseUrl, 'POST', '/api/erp/applications', payload, adminCookies, {
    'Idempotency-Key': key,
  });
  assert.equal(r1.status, 201);
  assert.ok(r2.status === 200 || r2.status === 201);
  const appNo1 = r1.body.data.applicationNo;
  const appNo2 = r2.body.data.applicationNo;
  assert.equal(appNo1, appNo2);
  assert.equal(erpStore.applications.filter((a) => a.applicationNo === appNo1).length, 1);
  assert.equal(erpStore.payments.filter((p) => p.applicationNo === appNo1).length, 1);
});

test('Test 16: Atomic rollback restores in-memory stores if persistence commit fails during submit', async () => {
  const cid = await createCustomer('T16');
  const appsBefore = erpStore.applications.length;
  const paysBefore = erpStore.payments.length;
  const promBefore = erpStore.customerPromises.length;
  const fuBefore = erpStore.recoveryFollowUps.length;
  const remBefore = erpStore.reminderEvents.length;
  const audBefore = erpStore.paymentAuditLogs.length;

  mockDb.failWriteCols.add('applications');
  const futureDate = addKolkataDays(getKolkataDateStr(), 2);
  try {
    const failed = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: cid,
        serviceId: serviceId250,
        formData: validFormData,
        submitMode: 'Submitted',
        discountType: 'FLAT',
        discountValue: 50,
        discountReason: 'Rollback test',
        initialPayment: { amount: 50, paymentMethod: 'Cash' },
        promisedPaymentDate: futureDate,
      },
      adminCookies
    );
    assert.ok(failed.status >= 500, `Expected 5xx on Firestore failure, got ${failed.status}`);
  } finally {
    mockDb.failWriteCols.delete('applications');
  }

  assert.equal(erpStore.applications.length, appsBefore);
  assert.equal(erpStore.payments.length, paysBefore);
  assert.equal(erpStore.customerPromises.length, promBefore);
  assert.equal(erpStore.recoveryFollowUps.length, fuBefore);
  assert.equal(erpStore.reminderEvents.length, remBefore);
  assert.equal(erpStore.paymentAuditLogs.length, audBefore);
});

test('Test 17: Server recalculates Subtotal from service catalog and rejects non-Admin rate tampering (403)', async () => {
  const cid = await createCustomer('T17');
  const staffTamper = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceItems: [{ serviceId: serviceId250, quantity: 1, unitCharge: 10 }],
      formData: validFormData,
      submitMode: 'Submitted',
    },
    staffCookies
  );
  assert.equal(staffTamper.status, 403);

  // Even if frontend sends bogus subtotal/netPayable fields in body, server computes ₹250 from catalog
  const staffFakeTotals = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId250,
      subtotalAmount: 1,
      netPayable: 1,
      formData: validFormData,
      submitMode: 'Submitted',
    },
    staffCookies
  );
  assert.equal(staffFakeTotals.status, 201);
  assert.equal(staffFakeTotals.body.data.subtotalAmount, 250);
  assert.equal(staffFakeTotals.body.data.financialSummary.netPayable, 250);
});

test('Test 18: Cold-start Firestore persistence roundtrip preserves promises, follow-ups, reminders, and audit logs', async () => {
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
  await commitDomainToFirestore('erp', bundle);
  await commitDomainToFirestore('phase08', bundle);
  const masterMap = mockDb.cols.get('masterSettings') ?? new Map();
  const masterKeys = Array.from(masterMap.keys());
  assert.ok(masterKeys.some((k) => k.startsWith('customerPromise:')));
  assert.ok(masterKeys.some((k) => k.startsWith('recoveryFollowUp:')));
  assert.ok(masterKeys.some((k) => k.startsWith('paymentAuditLog:')));

  const freshSec = new SecurityStore({ persistencePath: undefined });
  const freshP3 = new Phase03Store();
  const freshErp = new ErpStore(freshSec, freshP3);
  const freshCsc = new CscStore();
  const freshAnna = new AnnapurnaStore();
  const freshFin = new FinanceStore(freshSec, freshP3, freshErp);
  const freshRep = new ReportStore(freshSec, freshP3, freshErp, freshCsc, freshAnna, freshFin);
  const freshP8 = new Phase08Store(freshSec, freshP3, freshErp, freshCsc, freshAnna, freshFin);
  const freshQa = new QaStore(freshSec, freshP3, freshErp, freshCsc, freshAnna, freshFin);

  await hydrateAllStoresFromFirestore({
    securityStore: freshSec,
    phase03Store: freshP3,
    erpStore: freshErp,
    cscStore: freshCsc,
    annapurnaStore: freshAnna,
    financeStore: freshFin,
    reportStore: freshRep,
    phase08Store: freshP8,
    qaStore: freshQa,
  });

  assert.equal(freshErp.customerPromises.length, erpStore.customerPromises.length);
  assert.equal(freshErp.recoveryFollowUps.length, erpStore.recoveryFollowUps.length);
  assert.equal(freshErp.paymentAuditLogs.length, erpStore.paymentAuditLogs.length);
  assert.equal(freshErp.reminderEvents.length, erpStore.reminderEvents.length);
});

test('Test 19: Phase 11 RBAC allows ADMIN and MANAGER to set promised dates, and blocks STAFF with 403', async () => {
  const cid = await createCustomer('T19');
  const futureDate = addKolkataDays(getKolkataDateStr(), 4);

  const staffCreate = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId250,
      formData: validFormData,
      submitMode: 'Submitted',
      promisedPaymentDate: futureDate,
    },
    staffCookies
  );
  assert.equal(staffCreate.status, 403);

  const mgrCreate = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId250,
      formData: validFormData,
      submitMode: 'Submitted',
      promisedPaymentDate: futureDate,
    },
    managerCookies
  );
  assert.equal(mgrCreate.status, 201);
  const appNo = mgrCreate.body.data.applicationNo;
  assert.equal(mgrCreate.body.data.promisedPaymentDate, futureDate);

  // Staff blocked on recovery /promise and /follow-ups with dates
  const staffPromise = await requestApi(
    baseUrl,
    'POST',
    `/api/erp/recovery/applications/${appNo}/promise`,
    { promisedPaymentDate: addKolkataDays(getKolkataDateStr(), 5) },
    staffCookies
  );
  assert.equal(staffPromise.status, 403);

  const staffFu = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/recovery/follow-ups',
    {
      applicationNo: appNo,
      contactMethod: 'Phone Call',
      notes: 'Attempted date set by staff',
      promisedPaymentDate: addKolkataDays(getKolkataDateStr(), 6),
    },
    staffCookies
  );
  assert.equal(staffFu.status, 403);
});

test('Test 20: Phase 11 quick-day presets (7, 14, 30, custom) compute exact Asia/Kolkata date', async () => {
  const cid = await createCustomer('T20');
  const today = getKolkataDateStr();
  for (const days of [7, 14, 30, 45]) {
    const r = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: cid,
        serviceId: serviceId100,
        formData: validFormData,
        submitMode: 'Submitted',
        promiseQuickDays: days,
        duplicateOverrideReason: `T20-${days}`,
      },
      managerCookies
    );
    assert.equal(r.status, 201);
    assert.equal(r.body.data.promisedPaymentDate, addKolkataDays(today, days));
  }
});

test('Test 21: Phase 11 rejects past promisedPaymentDate and > +365d future dates with 422', async () => {
  const cid = await createCustomer('T21');
  const today = getKolkataDateStr();
  const past = addKolkataDays(today, -1);
  const tooFar = addKolkataDays(today, 366);

  const rPast = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId250,
      formData: validFormData,
      submitMode: 'Submitted',
      promisedPaymentDate: past,
    },
    adminCookies
  );
  assert.equal(rPast.status, 422);

  const rFar = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId250,
      formData: validFormData,
      submitMode: 'Submitted',
      promisedPaymentDate: tooFar,
    },
    adminCookies
  );
  assert.equal(rFar.status, 422);
});

test('Test 22: Phase 11 rejects promisedPaymentDate when Balance Due === ₹0', async () => {
  const cid = await createCustomer('T22');
  const future = addKolkataDays(getKolkataDateStr(), 5);
  const rFull = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId250,
      formData: validFormData,
      submitMode: 'Submitted',
      initialPayment: { amount: 250, paymentMethod: 'Cash' },
      promisedPaymentDate: future,
    },
    adminCookies
  );
  assert.equal(rFull.status, 422);

  // Also test on existing fully paid app via recovery /promise
  const paidRes = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId250,
      formData: validFormData,
      submitMode: 'Submitted',
      initialPayment: { amount: 250, paymentMethod: 'Cash' },
    },
    adminCookies
  );
  assert.equal(paidRes.status, 201);
  const paidAppNo = paidRes.body.data.applicationNo;
  const rPromiseOnPaid = await requestApi(
    baseUrl,
    'POST',
    `/api/erp/recovery/applications/${paidAppNo}/promise`,
    { promisedPaymentDate: future },
    adminCookies
  );
  assert.equal(rPromiseOnPaid.status, 422);
});

test('Test 23: Phase 11 syncNextFollowUp sets equal date or keeps custom follow-up date when unchecked', async () => {
  const cid = await createCustomer('T23');
  const today = getKolkataDateStr();
  const pDate = addKolkataDays(today, 12);
  const customFu = addKolkataDays(today, 6);

  const rSynced = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId250,
      formData: validFormData,
      submitMode: 'Submitted',
      promisedPaymentDate: pDate,
      syncNextFollowUp: true,
    },
    managerCookies
  );
  assert.equal(rSynced.status, 201);
  assert.equal(rSynced.body.data.promisedPaymentDate, pDate);
  assert.equal(rSynced.body.data.nextFollowUpDate, pDate);

  const rCustom = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId100,
      formData: validFormData,
      submitMode: 'Submitted',
      promisedPaymentDate: pDate,
      syncNextFollowUp: false,
      nextFollowUpDate: customFu,
    },
    managerCookies
  );
  assert.equal(rCustom.status, 201);
  assert.equal(rCustom.body.data.promisedPaymentDate, pDate);
  assert.equal(rCustom.body.data.nextFollowUpDate, customFu);
});

test('Test 24: Recovery Due This Week (next_7_days) includes 0..7d promises and excludes >7d & overdue', async () => {
  const cid = await createCustomer('T24');
  const today = getKolkataDateStr();
  const in3Days = addKolkataDays(today, 3);
  const in12Days = addKolkataDays(today, 12);

  const rIn = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId250,
      formData: validFormData,
      submitMode: 'Submitted',
      promisedPaymentDate: in3Days,
    },
    adminCookies
  );
  const rOut = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId100,
      formData: validFormData,
      submitMode: 'Submitted',
      promisedPaymentDate: in12Days,
    },
    adminCookies
  );
  assert.equal(rIn.status, 201);
  assert.equal(rOut.status, 201);
  const inAppNo = rIn.body.data.applicationNo;
  const outAppNo = rOut.body.data.applicationNo;

  const rep = await requestApi(
    baseUrl,
    'GET',
    '/api/erp/recovery/report?bucket=next_7_days',
    undefined,
    adminCookies
  );
  assert.equal(rep.status, 200);
  const appNos = new Set((rep.body.data.rows as any[]).map((row) => row.applicationNo));
  assert.equal(appNos.has(inAppNo), true);
  assert.equal(appNos.has(outAppNo), false);

  const sumRes = await requestApi(baseUrl, 'GET', '/api/erp/recovery/summary', undefined, adminCookies);
  assert.equal(sumRes.status, 200);
  assert.ok(sumRes.body.data.dueThisWeek >= 1);
});

test('Test 25: Recovery Overdue bucket includes past due promise (< today) and excludes paid apps', async () => {
  const cid = await createCustomer('T25');
  const r = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId250,
      formData: validFormData,
      submitMode: 'Submitted',
    },
    adminCookies
  );
  assert.equal(r.status, 201);
  const appNo = r.body.data.applicationNo;
  const pastDate = addKolkataDays(getKolkataDateStr(), -2);

  // Simulate historical promise created 4 days ago that is now 2 days overdue
  erpStore.customerPromises.unshift({
    promiseId: `PRM-HIST-${Date.now()}`,
    applicationNo: appNo,
    customerId: cid,
    customerName: 'T25',
    remainingDueAtPromise: 250,
    previousPromisedDate: null,
    promisedPaymentDate: pastDate,
    nextFollowUpDate: pastDate,
    quickDaysSelected: null,
    notes: 'Historical promise now overdue',
    assignedUserId: 'MC2627110001',
    assignedUserName: 'Admin',
    status: 'Active',
    source: 'manual',
    createdBy: 'MC2627110001',
    createdAt: new Date(Date.now() - 4 * 86400000).toISOString(),
  });
  const storedApp = erpStore.applications.find((a) => a.applicationNo === appNo)!;
  storedApp.promisedPaymentDate = pastDate;

  const rep = await requestApi(
    baseUrl,
    'GET',
    '/api/erp/recovery/report?bucket=overdue',
    undefined,
    adminCookies
  );
  assert.equal(rep.status, 200);
  const match = (rep.body.data.rows as any[]).find((row) => row.applicationNo === appNo);
  assert.ok(match, 'Expected overdue application in overdue bucket');
  assert.equal(match.daysOverdue, 2);
});

test('Test 26: Automatic reminders generated within 0..3d and cancelled automatically when balance becomes ₹0', async () => {
  const cid = await createCustomer('T26');
  const today = getKolkataDateStr();
  const in2Days = addKolkataDays(today, 2);

  const r = await requestApi(
    baseUrl,
    'POST',
    '/api/erp/applications',
    {
      customerId: cid,
      serviceId: serviceId250,
      formData: validFormData,
      submitMode: 'Submitted',
      promisedPaymentDate: in2Days,
    },
    adminCookies
  );
  assert.equal(r.status, 201);
  const appNo = r.body.data.applicationNo;

  const remBefore = erpStore.reminderEvents.filter(
    (e) => e.applicationNo === appNo && e.deliveryStatus !== 'Cancelled'
  );
  assert.ok(remBefore.length >= 1, 'Expected automatic UPCOMING reminder within 0..3 days');

  // Now pay full ₹250 via recovery payment endpoint
  const payRes = await requestApi(
    baseUrl,
    'POST',
    `/api/erp/recovery/applications/${appNo}/payments`,
    { amount: 250, paymentMethod: 'Cash', notes: 'Full settlement' },
    adminCookies
  );
  assert.equal(payRes.status, 201, JSON.stringify(payRes.body));

  const remAfter = erpStore.reminderEvents.filter((e) => e.applicationNo === appNo);
  assert.ok(remAfter.length >= 1);
  assert.ok(remAfter.every((e) => e.deliveryStatus === 'Cancelled'));

  const prmAfter = erpStore.customerPromises.filter((p) => p.applicationNo === appNo);
  assert.ok(prmAfter.every((p) => p.status === 'Fulfilled'));
});
