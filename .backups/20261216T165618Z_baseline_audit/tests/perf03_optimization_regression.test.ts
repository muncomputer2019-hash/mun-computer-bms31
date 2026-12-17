import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store } from '../server/phase03Store';
import { ErpStore } from '../server/erpStore';
import { FinanceStore } from '../server/finance/financeStore';
import { ReportStore } from '../server/reports/reportStore';
import { ReportDataEngine } from '../server/reports/reportDataEngine';
import { CscStore } from '../server/cscStore';
import { seedTestFixtures } from '../server/testFixtures';
import { performFourLayerLogin } from './testAuthHelper';
import {
  API_SYNC_TOPICS,
  emitApiSyncTopic,
  getRealtimeSyncStats,
  setActiveServerApiSession,
  subscribeApiResource,
} from '../frontend/services/realtimeApiSync';
import { clearSecurityReadCache } from '../frontend/services/securityApi';

async function rawRequest(
  baseUrl: string,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: unknown
): Promise<{ status: number; json: any }> {
  const target = new URL(path, baseUrl);
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  return new Promise((resolve, reject) => {
    const req = http.request(
      target,
      {
        method,
        headers: {
          ...(payload
            ? {
                'Content-Type': 'application/json',
                'Content-Length': String(Buffer.byteLength(payload)),
              }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: any = null;
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = null;
          }
          resolve({ status: res.statusCode ?? 0, json: parsed });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function buildCookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
}

test('PERF-03 (1): Pre-indexed ERP services, deliveries, invoices, receipts, reports summary & SLA calculation parity', async () => {
  process.env.NODE_ENV = 'test';
  const security = new SecurityStore();
  const phase03 = new Phase03Store();
  const erp = new ErpStore(security, phase03);
  const finance = new FinanceStore(security, phase03, erp);
  seedTestFixtures({ phase03Store: phase03, erpStore: erp, financeStore: finance });

  const svc = erp.services[0];
  const cust = erp.customers[0];

  // Add second application with missing mandatory doc + overdue SLA + partial payment
  erp.applications.push({
    applicationNo: 'APP-PERF3-OVERDUE',
    id: 95001,
    financialYear: '2026-27',
    customerId: cust.customerId,
    customerSnapshot: {
      customerId: cust.customerId,
      fullName: cust.fullName,
      fatherOrHusbandName: cust.fatherOrHusbandName || 'Father',
      dob: cust.dob || '1990-01-01',
      gender: cust.gender || 'Male',
      mobile: cust.mobile,
      whatsapp: cust.whatsapp || cust.mobile,
      village: cust.village,
      presentAddress: cust.presentAddress,
    },
    serviceId: svc.serviceId,
    serviceSnapshot: {
      serviceId: svc.serviceId,
      serviceCode: svc.serviceCode,
      name: svc.name,
      categoryName: svc.categoryName,
      appliedFormVersion: svc.currentFormVersion,
      formFieldsSnapshot: [],
      requiredDocsSnapshot: svc.requiredDocuments,
      customerChargeSnapshot: 1000,
      serviceCostSnapshot: 250,
      profitSnapshot: 750,
      termsSnapshot: svc.termsAndConditions,
    },
    subtotalAmount: 1000,
    discountAmount: 0,
    formData: {},
    status: 'Processing',
    assignedStaffId: 'MC2627110001',
    assignedCounterCode: 'COUNTER-2',
    submissionDate: '2025-01-01T10:00:00.000Z',
    expectedCompletionDate: '2025-01-05',
    actualCompletionDate: null,
    slaPausedMinutes: 0,
    references: [],
    statusHistory: [],
    assignmentHistory: [],
    archivedAt: null,
    archivedBy: null,
    createdBy: 'MC2627110001',
    createdAt: '2025-01-01T10:00:00.000Z',
    updatedAt: '2025-01-01T10:00:00.000Z',
  } as any);

  erp.payments.push(
    {
      transactionId: 'TXN-PERF3-1',
      receiptNo: 'MCR-PERF3-1',
      id: 95101,
      applicationNo: 'APP-PERF3-OVERDUE',
      customerId: cust.customerId,
      customerName: cust.fullName,
      serviceId: svc.serviceId,
      serviceName: svc.name,
      counterCode: 'COUNTER-2',
      collectedBy: 'MC2627110001',
      paymentType: 'Partial',
      amount: 400,
      paymentMethod: 'Cash',
      verificationStatus: 'Confirmed',
      verifiedBy: 'MC2627110001',
      verifiedAt: new Date().toISOString(),
      recordedAt: new Date().toISOString(),
    } as any,
    {
      transactionId: 'TXN-PERF3-2-PENDING',
      receiptNo: 'MCR-PERF3-2',
      id: 95102,
      applicationNo: 'APP-PERF3-OVERDUE',
      customerId: cust.customerId,
      customerName: cust.fullName,
      serviceId: svc.serviceId,
      serviceName: svc.name,
      counterCode: 'COUNTER-2',
      collectedBy: 'MC2627110001',
      paymentType: 'Partial',
      amount: 200,
      paymentMethod: 'UPI',
      verificationStatus: 'Pending Verification',
      verifiedBy: null,
      verifiedAt: null,
      recordedAt: new Date().toISOString(),
    } as any
  );

  erp.deliveries.push({
    deliveryCode: 'DEL-PERF3-1',
    applicationNo: 'APP-PERF3-OVERDUE',
    customerId: cust.customerId,
    customerName: cust.fullName,
    deliveredBy: 'MC2627110001',
    deliveryMode: 'Counter Handover',
    deliveredAt: new Date().toISOString(),
  } as any);

  // Repeated SLA calls hit bounded date parse cache cleanly
  const sla1 = erp.computeSlaStatus(erp.applications[erp.applications.length - 1]);
  const sla2 = erp.computeSlaStatus(erp.applications[erp.applications.length - 1]);
  assert.equal(sla1.badge, 'danger');
  assert.deepEqual(sla2, sla1);

  const app = createApp(security, {
    enableRateLimit: false,
    phase03Store: phase03,
    erpStore: erp,
    financeStore: finance,
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminSession = await performFourLayerLogin(
      baseUrl,
      security,
      'MC2627110001',
      '8101352105'
    );
    const authHeaders = {
      Cookie: buildCookieHeader(adminSession.cookies),
      'x-csrf-token': adminSession.cookies.mun_csrf,
    };

    const [servicesRes, deliveriesRes, invoicesRes, receiptsRes, summaryRes, finOverviewRes] =
      await Promise.all([
        rawRequest(baseUrl, 'GET', '/api/erp/services', authHeaders),
        rawRequest(baseUrl, 'GET', '/api/erp/deliveries', authHeaders),
        rawRequest(baseUrl, 'GET', '/api/erp/invoices', authHeaders),
        rawRequest(baseUrl, 'GET', '/api/erp/receipts', authHeaders),
        rawRequest(baseUrl, 'GET', '/api/erp/reports/summary', authHeaders),
        rawRequest(baseUrl, 'GET', '/api/finance/overview?entityCode=ENT-MAIN', authHeaders),
      ]);

    assert.equal(servicesRes.status, 200);
    const firstSvc = servicesRes.json.data.find((s: any) => s.serviceId === svc.serviceId);
    assert.ok(firstSvc);
    const expectedSvcCount = erp.applications.filter(
      (a) => !a.archivedAt && a.serviceId === svc.serviceId
    ).length;
    assert.equal(firstSvc.applicationCount, expectedSvcCount);

    assert.equal(deliveriesRes.status, 200);
    const delRow = deliveriesRes.json.data.find((d: any) => d.deliveryCode === 'DEL-PERF3-1');
    assert.ok(delRow);
    assert.equal(delRow.applicationNo, 'APP-PERF3-OVERDUE');

    assert.equal(invoicesRes.status, 200);
    const overdueInv = invoicesRes.json.data.find(
      (inv: any) => inv.applicationNo === 'APP-PERF3-OVERDUE'
    );
    assert.ok(overdueInv);
    assert.equal(overdueInv.paidAmount, 400);
    assert.equal(overdueInv.balanceDue, 600);
    assert.equal(overdueInv.status, 'Partial');

    assert.equal(receiptsRes.status, 200);
    assert.ok(receiptsRes.json.data.some((r: any) => r.receiptNo === 'MCR-PERF3-1'));

    assert.equal(summaryRes.status, 200);
    assert.ok(typeof summaryRes.json.data.totalApplications === 'number');
    assert.ok(summaryRes.json.data.overdueSlaApps.some((a: any) => a.applicationNo === 'APP-PERF3-OVERDUE'));
    assert.equal(
      summaryRes.json.data.staffWorkload.find((s: any) => s.staffId === 'MC2627110001')?.total >= 1,
      true
    );

    assert.equal(finOverviewRes.status, 200);
    const expectedReceivables = erp.applications
      .filter((a) => !a.archivedAt && a.status !== 'Cancelled' && a.status !== 'Rejected')
      .reduce((sum, a) => {
        const paid = erp.payments
          .filter((p) => p.verificationStatus === 'Confirmed' && p.applicationNo === a.applicationNo)
          .reduce((s, p) => s + p.amount, 0);
        return sum + Math.max(0, a.serviceSnapshot.customerChargeSnapshot - paid);
      }, 0);
    assert.equal(
      finOverviewRes.json.data.kpis.customerReceivablesEstimated,
      Math.round(expectedReceivables * 100) / 100
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('PERF-03 (2): Pre-indexed ReportDataEngine, CSC reports (11/18/25) & Appointment slot aggregation parity', async () => {
  process.env.NODE_ENV = 'test';
  const security = new SecurityStore();
  const phase03 = new Phase03Store();
  const erp = new ErpStore(security, phase03);
  const finance = new FinanceStore(security, phase03, erp);
  const reports = new ReportStore();
  const csc = new CscStore();
  seedTestFixtures({ phase03Store: phase03, erpStore: erp, financeStore: finance });

  // Seed CSC shop, PVC order & grievance matched by customerId AND mobile to test Set deduplication
  const shop = csc.wholesaleShops[0] ?? {
    id: 'SHOP-1',
    shopCode: 'SH-01',
    shopName: 'Test Shop',
    ownerName: 'Owner',
    mobile: '9800000001',
    active: true,
    createdAt: new Date().toISOString(),
  };
  if (csc.wholesaleShops.length === 0) csc.wholesaleShops.push(shop as any);
  const cscCust = csc.customers[0] ?? {
    customerId: 'CSC-CUST-1',
    fullName: 'CSC Customer 1',
    mobile: '9811111111',
    accountStatus: 'Active',
    createdAt: new Date().toISOString(),
  };
  if (csc.customers.length === 0) csc.customers.push(cscCust as any);

  csc.pvcOrders.push({
    orderId: 'PVC-PERF3-1',
    orderDate: new Date().toISOString().slice(0, 10),
    orderMode: 'WHOLESALE',
    shopId: shop.id,
    shopName: shop.shopName,
    shopOwnerName: shop.ownerName,
    customerId: cscCust.customerId,
    customerName: cscCust.fullName,
    mobile: cscCust.mobile,
    items: [{ cardTypeName: 'Aadhaar', quantity: 5, ratePerCard: 40 }],
    totalCards: 5,
    grandTotal: 200,
    totalPaid: 150,
    remainingDue: 50,
    paymentStatus: 'Partial',
    deliveryStatus: 'Pending',
    operatorId: 'MC2627110001',
    operatorName: 'Admin',
  } as any);

  const adminUser = security.findUserByUserId('MC2627110001')!;
  const engine = new ReportDataEngine(security, phase03, erp, finance, reports, csc);

  const svcRev = engine.generateReport('SVC_REVENUE_REPORT', adminUser, {});
  const appCol = engine.generateReport('APP_COLLECTION_REPORT', adminUser, {});
  const appCustomer = engine.generateReport('APP_CUSTOMER_WISE', adminUser, {});
  const finLedger = engine.generateReport('FIN_CUSTOMER_LEDGER', adminUser, {});
  const finDue = engine.generateReport('FIN_OUTSTANDING_DUE', adminUser, {});
  const csc11 = engine.generateReport('CSC_RPT_11', adminUser, {});
  const csc18 = engine.generateReport('CSC_RPT_18', adminUser, {});
  const csc25 = engine.generateReport('CSC_RPT_25', adminUser, {});
  const analytics = engine.getAnalyticsDashboard(adminUser);

  assert.ok(svcRev.rows.length > 0);
  assert.ok(appCol.rows.length > 0);
  assert.equal(appCustomer.rows.length, erp.customers.filter((c) => !c.deletedAt && !c.isArchived).length);
  assert.equal(finLedger.rows.length, appCustomer.rows.length);
  assert.ok(Array.isArray(finDue.rows));
  assert.ok(Array.isArray(analytics.staffPerformanceComparison));

  const shopRow = csc18.rows.find((r: any) => r.shopCode === shop.shopCode);
  assert.ok(shopRow);
  assert.equal(shopRow.totalCardsPrinted, 5);
  assert.equal(shopRow.totalAmount, 200);
  assert.equal(shopRow.pendingDue, 50);

  const custRow11 = csc11.rows.find((r: any) => r.customerId === cscCust.customerId);
  const custRow25 = csc25.rows.find((r: any) => r.customerId === cscCust.customerId);
  assert.equal(custRow11?.pvcOrders, 1);
  assert.equal(custRow25?.pvcOrders, 1);
  assert.equal(custRow25?.totalValue, 200);

  // Appointment slots & reports parity
  const app = createApp(security, {
    enableRateLimit: false,
    phase03Store: phase03,
    erpStore: erp,
    financeStore: finance,
    cscStore: csc,
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminSession = await performFourLayerLogin(
      baseUrl,
      security,
      'MC2627110001',
      '8101352105'
    );
    const authHeaders = {
      Cookie: buildCookieHeader(adminSession.cookies),
      'x-csrf-token': adminSession.cookies.mun_csrf,
    };
    const [slotsRes, apptRepRes] = await Promise.all([
      rawRequest(baseUrl, 'GET', '/api/appointments/slots', authHeaders),
      rawRequest(baseUrl, 'GET', '/api/appointments/reports', authHeaders),
    ]);
    assert.equal(slotsRes.status, 200);
    assert.ok(Array.isArray(slotsRes.json.data.slots));
    assert.ok(typeof slotsRes.json.data.dailyCapacity === 'number');
    assert.equal(apptRepRes.status, 200);
    assert.ok(apptRepRes.json.data.counts);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('PERF-03 (3): SharedResourceHub coalesces concurrent subscriptions and invalidates cleanly on emitApiSyncTopic', async () => {
  const prevWindow = (globalThis as any).window;
  const prevCustomEvent = (globalThis as any).CustomEvent;
  const listeners = new Map<string, Set<(evt: any) => void>>();

  (globalThis as any).CustomEvent = class MockCustomEvent {
    type: string;
    detail: unknown;
    constructor(type: string, init?: { detail?: unknown }) {
      this.type = type;
      this.detail = init?.detail;
    }
  };
  (globalThis as any).window = {
    addEventListener: (type: string, fn: (evt: any) => void) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: (evt: any) => void) => {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent: (evt: { type: string }) => {
      const set = listeners.get(evt.type);
      if (set) {
        for (const fn of Array.from(set)) fn(evt);
      }
      return true;
    },
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };

  try {
    setActiveServerApiSession({ authenticated: true, userId: 'MC2627110001', role: 'ADMIN' });
    let fetchCount = 0;
    const receivedA: number[] = [];
    const receivedB: number[] = [];

    const fetcher = async () => {
      fetchCount += 1;
      return { version: fetchCount };
    };

    const unsubA = subscribeApiResource(
      API_SYNC_TOPICS.payments,
      fetcher,
      (d) => receivedA.push(d.version),
      undefined,
      { resourceKey: 'perf03:test:payments', pollIntervalMs: 15_000 }
    );
    const unsubB = subscribeApiResource(
      API_SYNC_TOPICS.payments,
      fetcher,
      (d) => receivedB.push(d.version),
      undefined,
      { resourceKey: 'perf03:test:payments', pollIntervalMs: 15_000 }
    );

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fetchCount, 1, 'Concurrent keyed subscriptions must share a single initial fetch');
    assert.equal(getRealtimeSyncStats().pollSubscriberCount, 1);
    assert.deepEqual(receivedA, [1]);
    assert.deepEqual(receivedB, [1]);

    // Mounting a 3rd subscriber while active delivers current snapshot without redundant fetch
    const receivedC: number[] = [];
    const unsubC = subscribeApiResource(
      API_SYNC_TOPICS.payments,
      fetcher,
      (d) => receivedC.push(d.version),
      undefined,
      { resourceKey: 'perf03:test:payments', pollIntervalMs: 15_000 }
    );
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(fetchCount, 1);
    assert.deepEqual(receivedC, [1]);

    // Emitting topic MUST invalidate and immediately refetch fresh data across all 3 subscribers
    emitApiSyncTopic(API_SYNC_TOPICS.payments, { transactionId: 'NEW' });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fetchCount, 2, 'emitApiSyncTopic must invalidate and refetch fresh financial data');
    assert.deepEqual(receivedA, [1, 2]);
    assert.deepEqual(receivedB, [1, 2]);
    assert.deepEqual(receivedC, [1, 2]);

    unsubA();
    unsubB();
    unsubC();
    assert.equal(getRealtimeSyncStats().pollSubscriberCount, 0);
  } finally {
    setActiveServerApiSession({ authenticated: false });
    clearSecurityReadCache();
    (globalThis as any).window = prevWindow;
    (globalThis as any).CustomEvent = prevCustomEvent;
  }
});
