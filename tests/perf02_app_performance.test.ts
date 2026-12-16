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
  clearSecurityReadCache,
  securityRequest,
  setAuthToken,
  setCsrfToken,
} from '../frontend/services/securityApi';
import { API_SYNC_TOPICS, emitApiSyncTopic } from '../frontend/services/realtimeApiSync';
import {
  computeCustomerSummaryMetrics,
  detectDuplicateCustomers,
  mergeTwoCustomerRecordsMonotonic,
} from '../frontend/services/customerCrmHelpers';
import { ErpCustomerItem } from '../frontend/services/erpApi';

function createSampleJpegDataUrl(sizeBytes = 4096): string {
  const buf = Buffer.alloc(sizeBytes, 0x41);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  return `data:image/jpeg;base64,${buf.toString('base64')}`;
}

async function rawRequest(
  baseUrl: string,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: unknown
): Promise<{ status: number; headers: http.IncomingHttpHeaders; buffer: Buffer; json: any }> {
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
          const buffer = Buffer.concat(chunks);
          let parsed: any = null;
          const ct = String(res.headers['content-type'] || '');
          if (ct.includes('application/json')) {
            try {
              parsed = JSON.parse(buffer.toString('utf8'));
            } catch {
              parsed = null;
            }
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, buffer, json: parsed });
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

test('PERF-02 (1): Customer pagination, compact photo offloading, lazy endpoints, and Base64 write-protection', async () => {
  process.env.NODE_ENV = 'test';
  const security = new SecurityStore();
  const phase03 = new Phase03Store();
  const erp = new ErpStore(security, phase03);
  const finance = new FinanceStore(security, phase03, erp);
  seedTestFixtures({ phase03Store: phase03, erpStore: erp, financeStore: finance });

  const largeJpeg = createSampleJpegDataUrl(6000);
  for (let i = 1; i <= 25; i += 1) {
    const cid = `MCC-PERF2-${String(i).padStart(4, '0')}`;
    const isDeleted = i > 20;
    erp.customers.push({
      id: 90000 + i,
      customerId: cid,
      referenceNo: `MCR-PERF2-${i}`,
      fullName: `Perf Customer ${i}`,
      fatherOrHusbandName: 'Perf Father',
      dob: '1992-01-01',
      gender: 'Male',
      mobile: `9831${String(100000 + i)}`,
      whatsapp: `9831${String(100000 + i)}`,
      email: `perf${i}@example.com`,
      village: 'Berhampore',
      district: 'Murshidabad',
      pinCode: '742101',
      presentAddress: 'Berhampore, Murshidabad',
      permanentAddress: 'Berhampore, Murshidabad',
      sameAsPresent: true,
      photoDownloadURL: largeJpeg,
      photoUrl: largeJpeg,
      photoNicVerified: true,
      segment: 'Regular',
      crmTag: 'Active',
      status: isDeleted ? 'Inactive' : 'Active',
      verificationStatus: 'Consent Verified',
      consents: [],
      consentHistory: [
        {
          id: `CH-${i}`,
          category: 'DATA_PRIVACY_CONSENT',
          label: 'Data Privacy Consent',
          granted: true,
          recordedAt: new Date().toISOString(),
          recordedBy: 'MC2627110001',
          verificationMethod: 'Digital Signature',
        },
      ],
      contactHistory: [
        {
          id: `CN-${i}`,
          type: 'CALL',
          note: 'Followup',
          by: 'MC2627110001',
          at: new Date().toISOString(),
        },
      ],
      notesAndFollowUps: [
        {
          id: `NT-${i}`,
          text: 'Note preserved',
          by: 'MC2627110001',
          at: new Date().toISOString(),
        },
      ],
      isArchived: isDeleted,
      deletedAt: isDeleted ? new Date().toISOString() : null,
      createdBy: 'MC2627110001',
      createdAt: new Date(Date.now() - i * 1000).toISOString(),
      updatedAt: new Date().toISOString(),
    });
  }

  const svc = erp.services[0];
  erp.applications.push({
    applicationNo: 'APP-PERF2-0001',
    id: 91001,
    financialYear: '2026-27',
    customerId: 'MCC-PERF2-0001',
    customerSnapshot: {
      customerId: 'MCC-PERF2-0001',
      fullName: 'Perf Customer 1',
      fatherOrHusbandName: 'Perf Father',
      dob: '1992-01-01',
      gender: 'Male',
      mobile: '9831100001',
      whatsapp: '9831100001',
      village: 'Berhampore',
      presentAddress: 'Berhampore, Murshidabad',
    },
    serviceId: svc.serviceId,
    serviceSnapshot: {
      serviceId: svc.serviceId,
      serviceCode: svc.serviceCode,
      name: svc.name,
      categoryName: svc.categoryName,
      appliedFormVersion: svc.currentFormVersion,
      formFieldsSnapshot: svc.formVersions[0]?.fields ?? [],
      requiredDocsSnapshot: svc.requiredDocuments,
      customerChargeSnapshot: 500,
      serviceCostSnapshot: 100,
      profitSnapshot: 400,
      termsSnapshot: svc.termsAndConditions,
    },
    subtotalAmount: 500,
    discountAmount: 0,
    formData: {},
    status: 'Submitted',
    assignedStaffId: 'MC2627110001',
    assignedCounterCode: 'COUNTER-2',
    submissionDate: new Date().toISOString(),
    expectedCompletionDate: '2026-12-31',
    actualCompletionDate: null,
    slaPausedMinutes: 0,
    references: [],
    statusHistory: [],
    assignmentHistory: [],
    archivedAt: null,
    archivedBy: null,
    createdBy: 'MC2627110001',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as any);
  erp.payments.push({
    transactionId: 'TXN-PERF2-0001',
    receiptNo: 'MCR-PERF2-0001',
    id: 92001,
    applicationNo: 'APP-PERF2-0001',
    customerId: 'MCC-PERF2-0001',
    customerName: 'Perf Customer 1',
    serviceId: svc.serviceId,
    serviceName: svc.name,
    counterCode: 'COUNTER-2',
    collectedBy: 'MC2627110001',
    paymentType: 'Partial',
    amount: 300,
    paymentMethod: 'Cash',
    verificationStatus: 'Confirmed',
    verifiedBy: 'MC2627110001',
    verifiedAt: new Date().toISOString(),
    recordedAt: new Date().toISOString(),
  } as any);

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

    // 1. Paginated compact active-only retrieval
    const page1 = await rawRequest(
      baseUrl,
      'GET',
      '/api/erp/customers?compact=true&includeDeleted=false&page=1&limit=10',
      authHeaders
    );
    assert.equal(page1.status, 200);
    assert.equal(page1.json.success, true);
    assert.equal(page1.json.data.length, 10);
    assert.ok(page1.json.meta?.pagination);
    assert.equal(page1.json.meta.pagination.page, 1);
    assert.equal(page1.json.meta.pagination.limit, 10);
    assert.ok(page1.json.meta.pagination.total >= 20);

    // Deleted customers excluded when includeDeleted=false
    const allActiveCompact = await rawRequest(
      baseUrl,
      'GET',
      '/api/erp/customers?compact=true&includeDeleted=false',
      authHeaders
    );
    assert.equal(
      allActiveCompact.json.data.some((c: any) => c.customerId === 'MCC-PERF2-0021'),
      false,
      'Archived/deleted customers must not be returned when includeDeleted=false'
    );

    const compactPerf1 = allActiveCompact.json.data.find(
      (c: any) => c.customerId === 'MCC-PERF2-0001'
    );
    assert.ok(compactPerf1);
    assert.equal(compactPerf1.photoDownloadURL, '/api/erp/customers/MCC-PERF2-0001/photo');
    assert.equal(compactPerf1.hasPhoto, true);
    assert.equal(compactPerf1.photoInlineStripped, true);
    assert.deepEqual(compactPerf1.consentHistory, []);
    assert.equal(compactPerf1.stats.applicationCount, 1);
    assert.equal(compactPerf1.stats.totalPaid, 300);
    assert.equal(compactPerf1.stats.pendingBalance, 200);

    // 2. Binary lazy photo endpoint returns valid JPEG bytes + nosniff & rejects unauthenticated callers
    const unauthPhoto = await rawRequest(
      baseUrl,
      'GET',
      '/api/erp/customers/MCC-PERF2-0001/photo'
    );
    assert.equal(unauthPhoto.status, 401);

    const photoBin = await rawRequest(
      baseUrl,
      'GET',
      '/api/erp/customers/MCC-PERF2-0001/photo',
      authHeaders
    );
    assert.equal(photoBin.status, 200);
    assert.equal(photoBin.headers['content-type'], 'image/jpeg');
    assert.equal(photoBin.headers['x-content-type-options'], 'nosniff');
    assert.equal(photoBin.buffer.length, 6000);
    assert.equal(photoBin.buffer[0], 0xff);
    assert.equal(photoBin.buffer[1], 0xd8);

    // 3. Batch photo hydration
    const batchRes = await rawRequest(
      baseUrl,
      'POST',
      '/api/erp/customers/photos-batch',
      authHeaders,
      { customerIds: ['MCC-PERF2-0001', 'MCC-PERF2-0002'] }
    );
    assert.equal(batchRes.status, 200);
    assert.equal(batchRes.json.data.photos['MCC-PERF2-0001'], largeJpeg);
    assert.equal(batchRes.json.data.photos['MCC-PERF2-0002'], largeJpeg);

    // 4. Write-protection: echoing compact pointer back to PUT MUST preserve stored Base64 photo
    const putEcho = await rawRequest(
      baseUrl,
      'PUT',
      '/api/erp/customers/MCC-PERF2-0001',
      authHeaders,
      {
        fullName: 'Perf Customer 1 Updated',
        photoDownloadURL: '/api/erp/customers/MCC-PERF2-0001/photo',
        photoUrl: '/api/erp/customers/MCC-PERF2-0001/photo',
      }
    );
    assert.equal(putEcho.status, 200);
    assert.equal(putEcho.json.data.photoDownloadURL, largeJpeg);

    // 5. Cross-customer photo pointer injection rejected 403
    const crossCustomerPut = await rawRequest(
      baseUrl,
      'PUT',
      '/api/erp/customers/MCC-PERF2-0001',
      authHeaders,
      {
        photoDownloadURL: '/api/erp/customers/MCC-PERF2-0002/photo',
      }
    );
    assert.equal(crossCustomerPut.status, 403);

    // 6. Write-protection on POST /api/erp/customers/sync MUST preserve Base64 photo & histories
    const syncEcho = await rawRequest(
      baseUrl,
      'POST',
      '/api/erp/customers/sync',
      authHeaders,
      {
        customers: [
          {
            ...compactPerf1,
            fullName: 'Perf Customer 1 Synced',
            updatedAt: new Date(Date.now() + 60_000).toISOString(),
          },
        ],
      }
    );
    assert.equal(syncEcho.status, 200);

    // Full profile endpoint returns complete Base64 photo and complete history arrays
    const fullProfile = await rawRequest(
      baseUrl,
      'GET',
      '/api/erp/customers/MCC-PERF2-0001',
      authHeaders
    );
    assert.equal(fullProfile.status, 200);
    assert.equal(fullProfile.json.data.customer.photoDownloadURL, largeJpeg);
    assert.equal(fullProfile.json.data.customer.consentHistory.length, 1);
    assert.equal(fullProfile.json.data.customer.notesAndFollowUps.length, 1);

    // 7. Applications pagination works & enriches properly
    const appPage = await rawRequest(
      baseUrl,
      'GET',
      '/api/erp/applications?page=1&limit=5',
      authHeaders
    );
    assert.equal(appPage.status, 200);
    assert.equal(appPage.json.data.length, 5);
    assert.ok(appPage.json.meta?.pagination?.total >= 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('PERF-02 (2): Pre-indexed ReportDataEngine produces exact customer/financial/analytics figures', () => {
  const security = new SecurityStore();
  const phase03 = new Phase03Store();
  const erp = new ErpStore(security, phase03);
  const finance = new FinanceStore(security, phase03, erp);
  const reports = new ReportStore();
  const csc = new CscStore();
  seedTestFixtures({ phase03Store: phase03, erpStore: erp, financeStore: finance });

  const engine = new ReportDataEngine(security, phase03, erp, finance, reports, csc);
  const activeCustomers = erp.customers.filter((c) => !c.deletedAt && !c.isArchived);

  const adminUser = security.findUserByUserId('MC2627110001')!;
  const completeReport = engine.generateReport('CUST_COMPLETE_LIST', adminUser, {});
  assert.equal(completeReport.rows.length, activeCustomers.length);
  const totalPaidFromReport = completeReport.rows.reduce(
    (s, r) => s + Number(r.netCollected || 0),
    0
  );
  const sumConfirmedForActiveCust = erp.payments
    .filter(
      (p) =>
        p.verificationStatus === 'Confirmed' &&
        activeCustomers.some((c) => c.customerId === p.customerId)
    )
    .reduce((s, p) => s + Number(p.amount || 0), 0);
  assert.equal(totalPaidFromReport, sumConfirmedForActiveCust);
  assert.equal(Number(completeReport.totals.netCollected), sumConfirmedForActiveCust);

  const dashboard = engine.getReportingDashboard(adminUser);
  assert.equal(dashboard.kpis.totalCustomers, activeCustomers.length);

  const analytics = engine.getAnalyticsDashboard(adminUser);
  assert.ok(Array.isArray(analytics.top10Services));
  assert.ok(Array.isArray(analytics.top10Customers));
});

test('PERF-02 (3): Frontend securityRequest GET deduplication, TTL caching, invalidation, monotonic photo safety & metrics equivalence', async () => {
  const originalFetch = globalThis.fetch;
  clearSecurityReadCache();
  setAuthToken('test-token');
  setCsrfToken('test-csrf');

  try {
    let networkCalls = 0;
    globalThis.fetch = (async () => {
      networkCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return new Response(
        JSON.stringify({ success: true, data: { callNo: networkCalls } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    // Concurrent GETs coalesce into 1 network request
    const [r1, r2, r3] = await Promise.all([
      securityRequest<{ callNo: number }>('/api/erp/customers?compact=true', { cacheTtlMs: 2000 }),
      securityRequest<{ callNo: number }>('/api/erp/customers?compact=true', { cacheTtlMs: 2000 }),
      securityRequest<{ callNo: number }>('/api/erp/customers?compact=true', { cacheTtlMs: 2000 }),
    ]);
    assert.equal(networkCalls, 1);
    assert.equal(r1.data?.callNo, 1);
    assert.equal(r2.data?.callNo, 1);
    assert.equal(r3.data?.callNo, 1);

    // Sequential read within TTL uses cached response
    const r4 = await securityRequest<{ callNo: number }>('/api/erp/customers?compact=true', {
      cacheTtlMs: 2000,
    });
    assert.equal(networkCalls, 1);
    assert.equal(r4.data?.callNo, 1);

    // Mutation clears cache cleanly
    await securityRequest('/api/erp/customers', {
      method: 'POST',
      body: { fullName: 'Invalidate Test' },
    });
    assert.equal(networkCalls, 2);

    const r5 = await securityRequest<{ callNo: number }>('/api/erp/customers?compact=true', {
      cacheTtlMs: 2000,
    });
    assert.equal(networkCalls, 3);
    assert.equal(r5.data?.callNo, 3);

    // Sync topic emission invalidates read cache
    emitApiSyncTopic(API_SYNC_TOPICS.customers);
    const r6 = await securityRequest<{ callNo: number }>('/api/erp/customers?compact=true', {
      cacheTtlMs: 2000,
    });
    assert.equal(networkCalls, 4);
    assert.equal(r6.data?.callNo, 4);
  } finally {
    globalThis.fetch = originalFetch;
    clearSecurityReadCache();
    setAuthToken(null);
    setCsrfToken(null);
  }

  // Client monotonic merge preserves full Base64 photo over compact /photo pointer
  const fullDataUrl = createSampleJpegDataUrl(2048);
  const baseCustomer: ErpCustomerItem = {
    id: 1,
    customerId: 'MCC-MERGE-1',
    referenceNo: 'MCR-MERGE-1',
    fullName: 'Merge Test',
    mobile: '9876543210',
    village: 'V1',
    district: 'Murshidabad',
    pinCode: '742101',
    presentAddress: 'Addr',
    segment: 'Regular',
    status: 'Active',
    photoDownloadURL: fullDataUrl,
    photoUrl: fullDataUrl,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const compactIncoming: ErpCustomerItem = {
    ...baseCustomer,
    fullName: 'Merge Test Newer',
    photoDownloadURL: '/api/erp/customers/MCC-MERGE-1/photo',
    photoUrl: '/api/erp/customers/MCC-MERGE-1/photo',
    updatedAt: '2026-01-02T00:00:00.000Z',
  };
  const merged = mergeTwoCustomerRecordsMonotonic(baseCustomer, compactIncoming, true);
  assert.equal(merged.fullName, 'Merge Test Newer');
  assert.equal(merged.photoDownloadURL, fullDataUrl);

  // Precomputed duplicate analysis yields exact same summary metrics
  const list: ErpCustomerItem[] = [
    baseCustomer,
    { ...baseCustomer, id: 2, customerId: 'MCC-MERGE-2', referenceNo: 'MCR-MERGE-2' },
    {
      ...baseCustomer,
      id: 3,
      customerId: 'MCC-MERGE-3',
      referenceNo: 'MCR-MERGE-3',
      fullName: 'Unique Three',
      mobile: '9998887776',
      village: 'OtherVillage',
      segment: 'VIP',
    },
  ];
  const dupAnalysis = detectDuplicateCustomers(list);
  const directMetrics = computeCustomerSummaryMetrics(list);
  const reusedMetrics = computeCustomerSummaryMetrics(list, dupAnalysis);
  assert.deepEqual(reusedMetrics, directMetrics);
  assert.equal(reusedMetrics.duplicateCustomerCount, 2);
});
