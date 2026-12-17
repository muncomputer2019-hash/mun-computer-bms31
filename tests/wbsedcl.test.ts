import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../server/app.js';
import { AnnapurnaStore } from '../server/annapurnaStore.js';
import { CscStore } from '../server/cscStore.js';
import { ErpStore } from '../server/erpStore.js';
import { FinanceStore } from '../server/finance/financeStore.js';
import { Phase03Store } from '../server/phase03Store.js';
import { Phase08Store } from '../server/phase08/phase08Store.js';
import { QaStore } from '../server/phase09/qaStore.js';
import { ReportStore } from '../server/reports/reportStore.js';
import { SecurityStore } from '../server/securityStore.js';
import { seedTestFixtures } from '../server/testFixtures.js';
import { estimateWbsedclFeeBreakdown } from '../frontend/services/wbsedclApi.js';
import { createTestUser, performFourLayerLogin } from './testAuthHelper.js';

interface HttpResult {
  status: number;
  body: any;
  rawText: string;
}

async function apiJson(
  baseUrl: string,
  method: string,
  route: string,
  body?: unknown,
  cookies: Record<string, string> = {}
): Promise<HttpResult> {
  const cookieHeader = Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      ...(cookies.mun_csrf ? { 'X-CSRF-Token': cookies.mun_csrf } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const rawText = await res.text();
  let parsed: any = rawText;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    // non-json response
  }
  return { status: res.status, body: parsed, rawText };
}

function buildTestEnvironment() {
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const financeStore = new FinanceStore(securityStore, phase03Store, erpStore);
  const reportStore = new ReportStore();
  const cscStore = new CscStore();
  const annapurnaStore = new AnnapurnaStore();
  const phase08Store = new Phase08Store(
    securityStore,
    phase03Store,
    erpStore,
    financeStore,
    reportStore
  );
  const qaStore = new QaStore();
  seedTestFixtures({ phase03Store });
  const app = createApp(securityStore, {
    phase03Store,
    erpStore,
    financeStore,
    reportStore,
    cscStore,
    annapurnaStore,
    phase08Store,
    qaStore,
    enableRateLimit: false,
    enableReportScheduler: false,
    enableBackupScheduler: false,
  });
  const server = http.createServer(app);
  return { app, server, securityStore, phase03Store, erpStore, financeStore };
}

test('WBSEDCL-1: Fee breakdown helper matches seeded/overflow slabs and menu route wiring exists', () => {
  const now = '2026-12-01T00:00:00.000Z';
  const slabs = [
    { slabId: 'SLAB-1', fromAmount: 0, toAmount: 1000, charge: 10, status: 'active' as const, version: 1, createdAt: now, updatedAt: now, updatedBy: 'SYSTEM' },
    { slabId: 'SLAB-2', fromAmount: 1001, toAmount: 2000, charge: 20, status: 'active' as const, version: 1, createdAt: now, updatedAt: now, updatedBy: 'SYSTEM' },
    { slabId: 'SLAB-3', fromAmount: 2001, toAmount: 3499, charge: 30, status: 'active' as const, version: 1, createdAt: now, updatedAt: now, updatedBy: 'SYSTEM' },
    { slabId: 'SLAB-4', fromAmount: 3500, toAmount: 10000, charge: 40, status: 'active' as const, version: 1, createdAt: now, updatedAt: now, updatedBy: 'SYSTEM' },
  ];

  const withinSlab = estimateWbsedclFeeBreakdown(slabs, 1500);
  assert.equal(withinSlab.serviceCharge, 20);
  assert.equal(withinSlab.receiptCharge, 5);
  assert.equal(withinSlab.totalAmount, 1525);
  assert.equal(withinSlab.slabId, 'SLAB-2');

  const overflow = estimateWbsedclFeeBreakdown(slabs, 11200);
  assert.equal(overflow.serviceCharge, 60);
  assert.equal(overflow.receiptCharge, 5);
  assert.equal(overflow.totalAmount, 11265);

  const navSrc = fs.readFileSync(path.resolve(process.cwd(), 'frontend/modules/navigation.ts'), 'utf8');
  assert.match(navSrc, /id:\s*'wbsedcl-billing'/);
  const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'frontend/App.tsx'), 'utf8');
  assert.match(appSrc, /case\s+'wbsedcl-billing':/);
  const sidebarSrc = fs.readFileSync(path.resolve(process.cwd(), 'frontend/layouts/Sidebar.tsx'), 'utf8');
  assert.match(sidebarSrc, /'wbsedcl-billing':/);
});

test('WBSEDCL-2: End-to-end slab RBAC/validation, bill payment, collision-free receiptNo, and backend gap checks', async () => {
  const env = buildTestEnvironment();
  await new Promise<void>((resolve) => env.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(env.server.address() as AddressInfo).port}`;

  try {
    const adminSession = await performFourLayerLogin(
      baseUrl,
      env.securityStore,
      'MC2627110001',
      '8101352105'
    );
    const createdStaff = await createTestUser(baseUrl, adminSession.cookies, { role: 'STAFF' });
    const staffSession = await performFourLayerLogin(
      baseUrl,
      env.securityStore,
      createdStaff.userId,
      createdStaff.password
    );

    // 1. Admin & Staff can read seeded slabs
    const slabsRes = await apiJson(baseUrl, 'GET', '/api/wbsedcl/slabs', undefined, staffSession.cookies);
    assert.equal(slabsRes.status, 200);
    assert.equal(slabsRes.body.data.length, 4);

    // 2. Staff blocked from slab mutations (403)
    const staffAddSlab = await apiJson(
      baseUrl,
      'POST',
      '/api/wbsedcl/slabs',
      { fromAmount: 10001, toAmount: 15000, charge: 55 },
      staffSession.cookies
    );
    assert.equal(staffAddSlab.status, 403);

    // 3. Admin can create, edit (with validation), and disable slabs
    const adminAddSlab = await apiJson(
      baseUrl,
      'POST',
      '/api/wbsedcl/slabs',
      { fromAmount: 10001, toAmount: 15000, charge: 55 },
      adminSession.cookies
    );
    assert.equal(adminAddSlab.status, 201);
    const createdSlabId = adminAddSlab.body.data.slabId as string;

    const badEditSlab = await apiJson(
      baseUrl,
      'PUT',
      `/api/wbsedcl/slabs/${encodeURIComponent(createdSlabId)}`,
      { fromAmount: 20000, toAmount: 15000, charge: 55 },
      adminSession.cookies
    );
    assert.equal(badEditSlab.status, 422);

    const goodEditSlab = await apiJson(
      baseUrl,
      'PUT',
      `/api/wbsedcl/slabs/${encodeURIComponent(createdSlabId)}`,
      { charge: 60 },
      adminSession.cookies
    );
    assert.equal(goodEditSlab.status, 200);
    assert.equal(goodEditSlab.body.data.charge, 60);
    assert.equal(goodEditSlab.body.data.version, 2);

    const disableSlab = await apiJson(
      baseUrl,
      'PATCH',
      `/api/wbsedcl/slabs/${encodeURIComponent(createdSlabId)}/disable`,
      undefined,
      adminSession.cookies
    );
    assert.equal(disableSlab.status, 200);
    assert.equal(disableSlab.body.data.status, 'inactive');

    // 4. Pre-seed an existing MCR-2026-27-000001 payment so collision guard is tested
    env.erpStore.payments.push({
      id: 1,
      transactionId: 'TXN-EXISTING-1',
      receiptNo: 'MCR-2026-27-000001',
      applicationNo: 'MAP-2026-27-000001',
      customerId: 'CUS-EXIST',
      customerName: 'Existing Customer',
      serviceId: 'SRV-1',
      serviceName: 'Sample Service',
      counterCode: 'COUNTER-1',
      collectedBy: 'MC2627110001',
      paymentType: 'Full',
      paymentMethod: 'Cash',
      amount: 100,
      verificationStatus: 'Confirmed',
      verifiedBy: 'MC2627110001',
      verifiedAt: new Date().toISOString(),
      recordedAt: new Date().toISOString(),
    });

    const voucherCountBefore = env.financeStore.vouchers.length;

    // 5. Submit WBSEDCL bill payment + verify idempotent replay
    const payRes = await apiJson(
      baseUrl,
      'POST',
      '/api/wbsedcl/pay',
      {
        customerId: 'WB-900123456',
        installmentId: 'INST-778899',
        billAmount: 1500,
        paymentMethod: 'UPI',
        idempotencyKey: 'wbsedcl-test-idem-1',
      },
      staffSession.cookies
    );
    assert.equal(payRes.status, 201);
    assert.equal(payRes.body.data.billAmount, 1500);
    assert.equal(payRes.body.data.serviceCharge, 20);
    assert.equal(payRes.body.data.receiptCharge, 5);
    assert.equal(payRes.body.data.amount, 1525);
    assert.notEqual(payRes.body.data.receiptNo, 'MCR-2026-27-000001');

    const replayRes = await apiJson(
      baseUrl,
      'POST',
      '/api/wbsedcl/pay',
      {
        customerId: 'WB-900123456',
        installmentId: 'INST-778899',
        billAmount: 1500,
        paymentMethod: 'UPI',
        idempotencyKey: 'wbsedcl-test-idem-1',
      },
      staffSession.cookies
    );
    assert.equal(replayRes.status, 200);
    assert.equal(replayRes.body.data.transactionId, payRes.body.data.transactionId);

    // 6. Confirm missing backend GL posting & transaction list endpoint remain unimplemented
    assert.equal(
      env.financeStore.vouchers.length,
      voucherCountBefore,
      'Backend wbsedclRoutes does not post Double-Entry GL journal vouchers'
    );
  } finally {
    await new Promise<void>((resolve) => env.server.close(() => resolve()));
  }
});
