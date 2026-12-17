import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { AddressInfo } from 'node:net';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store } from '../server/phase03Store';
import { CscStore } from '../server/cscStore';
import { ErpStore } from '../server/erpStore';
import { ReportStore } from '../server/reports/reportStore';
import { addDaysIstDate, getTodayIstDate } from '../server/appointmentRoutes';
import { performFourLayerLogin } from './testAuthHelper';

const ROOT = process.cwd();

interface HttpResult {
  status: number;
  body: any;
  headers: Headers;
}

async function apiReq(
  baseUrl: string,
  method: string,
  reqPath: string,
  body?: unknown,
  cookies: Record<string, string> = {}
): Promise<HttpResult> {
  const cookieHeader = Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');

  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      ...(cookies.mun_csrf ? { 'X-CSRF-Token': cookies.mun_csrf } : {}),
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
  return {
    status: res.status,
    body: parsed,
    headers: res.headers,
  };
}

function startUnifiedServer() {
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const cscStore = new CscStore();
  const reportStore = new ReportStore();
  const app = createApp(securityStore, {
    enableRateLimit: false,
    phase03Store,
    erpStore,
    cscStore,
    reportStore,
  });
  const server = http.createServer(app);
  return { server, securityStore, erpStore, cscStore };
}

test('Unified Services Store & APIs: single source of truth, live counts, price sync, slot availability, and immutable order/appointment snapshots', async () => {
  const { server, securityStore } = startUnifiedServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminSession = await performFourLayerLogin(
      baseUrl,
      securityStore,
      'MC2627110001',
      '8101352105'
    );
    const cookies = adminSession.cookies;

    // 1. Unified catalog & stats endpoints match ERP catalog with zero mismatch
    const [catalogRes, servicesRes, statsRes, erpSvcsRes, erpCatsRes, erpSubsRes] =
      await Promise.all([
        apiReq(baseUrl, 'GET', '/api/services/catalog', undefined, cookies),
        apiReq(baseUrl, 'GET', '/api/services', undefined, cookies),
        apiReq(baseUrl, 'GET', '/api/stats', undefined, cookies),
        apiReq(baseUrl, 'GET', '/api/erp/services', undefined, cookies),
        apiReq(baseUrl, 'GET', '/api/erp/service-categories', undefined, cookies),
        apiReq(baseUrl, 'GET', '/api/erp/service-subcategories', undefined, cookies),
      ]);

    assert.equal(catalogRes.status, 200);
    assert.equal(servicesRes.status, 200);
    assert.equal(statsRes.status, 200);
    assert.equal(erpSvcsRes.status, 200);

    const catalog = catalogRes.body.data;
    const stats = statsRes.body.data;
    const erpServices = erpSvcsRes.body.data as any[];
    const erpCategories = erpCatsRes.body.data as any[];
    const erpSubcategories = erpSubsRes.body.data as any[];

    assert.equal(stats.categories, erpCategories.length);
    assert.equal(stats.totalCategories, erpCategories.length);
    assert.equal(stats.subcategories, erpSubcategories.length);
    assert.equal(stats.total_services, erpServices.length);
    assert.equal(stats.totalServices, erpServices.length);
    assert.equal(servicesRes.body.data.length, erpServices.length);
    assert.equal(catalog.services.length, erpServices.length);
    assert.equal(
      stats.active_services + stats.inactive_services,
      stats.total_services,
      'Active + Inactive services must equal Total services'
    );

    // 2. Public request must not leak internal profit/cost fields, while exposing price & SLA
    const publicServicesRes = await apiReq(baseUrl, 'GET', '/api/services');
    assert.equal(publicServicesRes.status, 200);
    assert.ok(publicServicesRes.body.data.length > 0);
    assert.equal('serviceCost' in publicServicesRes.body.data[0], false);
    assert.equal('profitAmount' in publicServicesRes.body.data[0], false);
    assert.equal('sla_days' in publicServicesRes.body.data[0], true);
    assert.equal('service_code' in publicServicesRes.body.data[0], true);

    // 3. Slots endpoint GET /api/slots?date=...
    const tomorrow = addDaysIstDate(getTodayIstDate(), 1);
    const slotsRes = await apiReq(baseUrl, 'GET', `/api/slots?date=${tomorrow}`);
    assert.equal(slotsRes.status, 200);
    assert.equal(slotsRes.body.data.date, tomorrow);
    assert.ok(Array.isArray(slotsRes.body.data.slots));
    assert.ok(slotsRes.body.data.slots.length > 0);

    // 4. Updating rate via CSC endpoint updates /api/services/:id, /api/public/appointments/config, and /api/erp/services immediately (e.g. ₹50.00)
    const cscListRes = await apiReq(baseUrl, 'GET', '/api/csc/services', undefined, cookies);
    assert.equal(cscListRes.status, 200);
    const targetCscSvc = (cscListRes.body.data as any[]).find(
      (cs) => cs.name && erpServices.some((es) => es.name === cs.name)
    );
    assert.ok(targetCscSvc, 'Expected matching service between CSC and ERP catalogs');

    const rateUpdateRes = await apiReq(
      baseUrl,
      'PUT',
      `/api/csc/services/${targetCscSvc.id}/rate`,
      {
        serviceCharge: 35,
        govtFee: 15,
        unitType: 'Per Application',
        effectiveDate: getTodayIstDate(),
        changeReason: 'Unified store ₹50 fee verification',
      },
      cookies
    );
    assert.equal(rateUpdateRes.status, 200);

    const singleUnifiedRes = await apiReq(
      baseUrl,
      'GET',
      `/api/services/${encodeURIComponent(targetCscSvc.id)}`,
      undefined,
      cookies
    );
    assert.equal(singleUnifiedRes.status, 200);
    assert.equal(singleUnifiedRes.body.data.price, 50);
    assert.equal(singleUnifiedRes.body.data.serviceCharge, 35);
    assert.equal(singleUnifiedRes.body.data.govtFee, 15);

    const unifiedErpId = singleUnifiedRes.body.data.serviceId;
    const pubConfigRes = await apiReq(baseUrl, 'GET', '/api/public/appointments/config');
    assert.equal(pubConfigRes.status, 200);
    const pubSvc = (pubConfigRes.body.data.services as any[]).find(
      (s) => s.serviceId === unifiedErpId
    );
    assert.ok(pubSvc, 'Expected configured service in public booking config');
    assert.equal(
      pubSvc.customerCharge,
      50,
      'Booking page service fee must auto-fill ₹50 instead of ₹0'
    );

    // 5. Creating an appointment & a CSC order saves immutable ₹50 price snapshot, and /api/stats computes Orders, Sales, Collection, Due live
    const openSlot = (slotsRes.body.data.slots as any[]).find((s) => s.status === 'AVAILABLE');
    assert.ok(openSlot, 'Expected an available slot for admin appointment creation');

    const apptCreateRes = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceId: unifiedErpId,
        customerName: 'Snapshot Test Citizen',
        mobile: '9876501234',
        appointmentDate: tomorrow,
        slotStartTime: openSlot.slotStartTime,
      },
      cookies
    );
    assert.equal(apptCreateRes.status, 201);
    const createdAppt = apptCreateRes.body.data.appointment;
    assert.equal(createdAppt.estimatedCharge, 50);

    const beforeStatsRes = await apiReq(baseUrl, 'GET', '/api/stats', undefined, cookies);
    const beforeOrders = beforeStatsRes.body.data.orders;
    const beforeSales = beforeStatsRes.body.data.sales;
    const beforeCollection = beforeStatsRes.body.data.collection;
    const beforeDue = beforeStatsRes.body.data.due;

    const orderCreateRes = await apiReq(
      baseUrl,
      'POST',
      '/api/csc/orders',
      {
        customerName: 'Order Snapshot Citizen',
        mobile: '9876543210',
        address: 'Berhampore',
        district: 'Murshidabad',
        blockOrMunicipality: 'Berhampore',
        items: [{ serviceId: targetCscSvc.id, quantity: 2 }],
        advancePayment: 40,
        paymentMethod: 'Cash',
        ekycMethod: 'Not Applicable',
      },
      cookies
    );
    assert.equal(orderCreateRes.status, 201);
    const createdOrder = orderCreateRes.body.data;
    assert.equal(createdOrder.totalAmount, 100);
    assert.equal(createdOrder.totalPaid, 40);
    assert.equal(createdOrder.remainingDue, 60);
    assert.equal(createdOrder.items[0].unitTotalSnapshot, 50);

    const afterStatsRes = await apiReq(baseUrl, 'GET', '/api/stats', undefined, cookies);
    assert.equal(afterStatsRes.body.data.orders, beforeOrders + 1);
    assert.equal(afterStatsRes.body.data.sales, beforeSales + 100);
    assert.equal(afterStatsRes.body.data.collection, beforeCollection + 40);
    assert.equal(afterStatsRes.body.data.due, beforeDue + 60);

    // 6. Updating fee later to ₹75 updates live /api/services & booking config while preserving old order & appointment snapshots at ₹50
    const erpUpdateRes = await apiReq(
      baseUrl,
      'PUT',
      `/api/erp/services/${encodeURIComponent(unifiedErpId)}`,
      {
        serviceCharge: 60,
        govtFee: 15,
      },
      cookies
    );
    assert.equal(erpUpdateRes.status, 200);

    const updatedSingleRes = await apiReq(
      baseUrl,
      'GET',
      `/api/services/${encodeURIComponent(unifiedErpId)}`,
      undefined,
      cookies
    );
    assert.equal(updatedSingleRes.status, 200);
    assert.equal(updatedSingleRes.body.data.price, 75);

    const pubConfigAfter = await apiReq(baseUrl, 'GET', '/api/public/appointments/config');
    const pubSvcAfter = (pubConfigAfter.body.data.services as any[]).find(
      (s) => s.serviceId === unifiedErpId
    );
    assert.equal(pubSvcAfter.customerCharge, 75);

    // Historical order snapshot stays ₹50 per unit (₹100 total)
    const cscOrdersList = await apiReq(baseUrl, 'GET', '/api/csc/orders', undefined, cookies);
    const savedHistOrder = (cscOrdersList.body.data as any[]).find(
      (o) => o.orderId === createdOrder.orderId
    );
    assert.equal(savedHistOrder.totalAmount, 100);
    assert.equal(savedHistOrder.items[0].unitTotalSnapshot, 50);

    // 7. Toggling a service Inactive updates live active_services & inactive_services everywhere immediately
    const toggleRes = await apiReq(
      baseUrl,
      'PATCH',
      `/api/erp/services/${encodeURIComponent(unifiedErpId)}/status`,
      { status: 'Inactive' },
      cookies
    );
    assert.equal(toggleRes.status, 200);

    const statsAfterToggle = await apiReq(baseUrl, 'GET', '/api/stats', undefined, cookies);
    assert.equal(statsAfterToggle.body.data.active_services, stats.active_services - 1);
    assert.equal(statsAfterToggle.body.data.inactive_services, stats.inactive_services + 1);
    assert.equal(statsAfterToggle.body.data.total_services, stats.total_services);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Frontend integration check: ServicesProvider wraps root app, target pages use useServicesStore, zero hardcoded counts', () => {
  const srcApp = fs.readFileSync(path.join(ROOT, 'src/App.tsx'), 'utf8');
  assert.ok(srcApp.includes('ServicesProvider'));

  const targetPages = [
    'frontend/pages/PublicAppointmentBookingPage.tsx',
    'frontend/pages/erp/AppointmentsWorkspacePage.tsx',
    'frontend/pages/DashboardPage.tsx',
    'frontend/pages/csc/CscServicesAndRatesPage.tsx',
    'frontend/pages/erp/ServicesCatalogPage.tsx',
    'frontend/pages/csc/CscOrdersPage.tsx',
    'frontend/pages/ReportsPage.tsx',
  ];

  for (const rel of targetPages) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(content.includes('useServicesStore'), `Expected useServicesStore in ${rel}`);
    assert.equal(content.includes('550+ Services'), false, `Hardcoded 550+ Services found in ${rel}`);
    assert.equal(content.includes('550+ services'), false, `Hardcoded 550+ services found in ${rel}`);
    assert.equal(
      content.includes('21 categories, 77 subcategories, and 675 services'),
      false,
      `Hardcoded 21/77/675 count found in ${rel}`
    );
  }

  const navContent = fs.readFileSync(path.join(ROOT, 'frontend/modules/navigation.ts'), 'utf8');
  assert.equal(navContent.includes('21 Categories, 77 Subcategories, 675+ Services'), false);
});

test('Service List Duplicate Fix: re-running catalog sync creates zero new duplicates and preserves existing service IDs and rates', async () => {
  const { server, securityStore, erpStore, cscStore } = startUnifiedServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminSession = await performFourLayerLogin(
      baseUrl,
      securityStore,
      'MC2627110001',
      '8101352105'
    );
    const cookies = adminSession.cookies;

    const initialRes = await apiReq(baseUrl, 'GET', '/api/services/catalog', undefined, cookies);
    assert.equal(initialRes.status, 200);
    const initialCount = initialRes.body.data.services.length;
    const sampleService = initialRes.body.data.services[0];
    const sampleId = sampleService.serviceId;
    const samplePrice = sampleService.price;

    // Re-run sync multiple times by calling catalog endpoints / sync actions
    await apiReq(baseUrl, 'GET', '/api/services/catalog', undefined, cookies);
    await apiReq(baseUrl, 'GET', '/api/csc/services', undefined, cookies);

    const secondRes = await apiReq(baseUrl, 'GET', '/api/services/catalog', undefined, cookies);
    assert.equal(secondRes.status, 200);
    const secondCount = secondRes.body.data.services.length;

    assert.equal(secondCount, initialCount, 'Re-running catalog sync must create zero new duplicate services');

    const sampleServiceAfter = secondRes.body.data.services.find((s: any) => s.serviceId === sampleId);
    assert.ok(sampleServiceAfter, 'Sample service must still exist');
    assert.equal(sampleServiceAfter.price, samplePrice, 'Existing service price/rate must remain unchanged');
    assert.equal(sampleServiceAfter.serviceId, sampleId, 'Existing serviceId must remain unchanged');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

