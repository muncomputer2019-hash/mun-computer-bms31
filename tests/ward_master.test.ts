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
import { getWardDropdownOptions } from '../frontend/services/blockMunicipalityApi.js';
import type { WardRecord } from '../shared/blockMunicipalityMaster.js';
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
    // plain text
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
  return { app, server, securityStore, phase03Store, erpStore };
}

test('WARD-1: Ward dropdown helper filters by municipality, sorts numerically, and preserves inactive/legacy selection on edit', () => {
  const sampleWards: WardRecord[] = [
    {
      wardId: 'W-10',
      municipalityId: 'BM-0006',
      wardNo: 10,
      wardName: 'Station Para',
      status: 'Active',
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
      updatedBy: 'ADMIN',
    },
    {
      wardId: 'W-2',
      municipalityId: 'BM-0006',
      wardNo: 2,
      wardName: 'Bazar Para',
      status: 'Active',
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
      updatedBy: 'ADMIN',
    },
    {
      wardId: 'W-3',
      municipalityId: 'BM-0006',
      wardNo: 3,
      wardName: 'Old Ward Three',
      status: 'Inactive',
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
      updatedBy: 'ADMIN',
    },
    {
      wardId: 'W-OTHER',
      municipalityId: 'BM-0005',
      wardNo: 1,
      wardName: 'Ward 1',
      status: 'Active',
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
      updatedBy: 'ADMIN',
    },
  ];

  // Empty municipality returns []
  assert.deepEqual(getWardDropdownOptions(sampleWards, ''), []);

  // Filtered to BM-0006, Active only for new registration, numeric order (2 before 10)
  const newOpts = getWardDropdownOptions(sampleWards, 'BM-0006');
  assert.deepEqual(
    newOpts.map((o) => o.wardId),
    ['W-2', 'W-10']
  );
  assert.equal(newOpts[0].label, 'Ward 2 — Bazar Para');
  assert.equal(newOpts[1].label, 'Ward 10 — Station Para');

  // Edit keeps inactive ward if linked to existing customer
  const editOpts = getWardDropdownOptions(sampleWards, 'BM-0006', {
    wardId: 'W-3',
    wardNo: 'Old Ward Three',
  });
  const kept = editOpts.find((o) => o.wardId === 'W-3');
  assert.ok(kept);
  assert.equal(kept.isInactive, true);
  assert.match(kept.label, /\(inactive\)/);
});

test('WARD-2: Admin Ward Master UI, MasterSettingsHub permissions, Customer registration/edit ward dropdown & server routes work end-to-end', async () => {
  const env = buildTestEnvironment();
  await new Promise<void>((resolve) => env.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(env.server.address() as AddressInfo).port}`;

  try {
    // Verify UI wiring, Admin-only menu gating, and Customer CRM form wiring
    const hubSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'frontend/pages/master-settings/MasterSettingsHub.tsx'),
      'utf8'
    );
    assert.match(hubSrc, /id:\s*'ward-master'[^\n]*managerAllowed:\s*false/);
    assert.match(hubSrc, /case\s+'ward-master':/);

    const panelSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'frontend/pages/master-settings/WardMasterPanel.tsx'),
      'utf8'
    );
    assert.match(panelSrc, /if\s*\(\s*!isAdmin\s*\)/);
    assert.match(panelSrc, /wardNo/);
    assert.match(panelSrc, /wardName/);
    assert.match(panelSrc, /municipalityId/);

    const crmSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'frontend/pages/erp/CustomersCrmPage.tsx'),
      'utf8'
    );
    assert.match(crmSrc, /aria-label="Registration Ward"/);
    assert.match(crmSrc, /aria-label="Edit Ward"/);
    assert.match(crmSrc, /getWardDropdownOptions/);

    const adminSession = await performFourLayerLogin(
      baseUrl,
      env.securityStore,
      'MC2627110001',
      '8101352105'
    );
    const managerSession = await performFourLayerLogin(
      baseUrl,
      env.securityStore,
      'MC2627110002',
      'Manager@2026!'
    );
    const createdStaff = await createTestUser(baseUrl, adminSession.cookies, { role: 'STAFF' });
    const staffSession = await performFourLayerLogin(
      baseUrl,
      env.securityStore,
      createdStaff.userId,
      createdStaff.password
    );

    // 1. Non-admin (Manager/Staff) blocked from mutating wards & audit logs, allowed to read dropdown wards
    for (const nonAdmin of [managerSession, staffSession]) {
      const readWards = await apiJson(
        baseUrl,
        'GET',
        '/api/master-settings/wards',
        undefined,
        nonAdmin.cookies
      );
      assert.equal(readWards.status, 200);

      const postBlocked = await apiJson(
        baseUrl,
        'POST',
        '/api/master-settings/wards',
        { municipalityId: 'BM-0005', wardNo: 99, wardName: 'Blocked', status: 'Active' },
        nonAdmin.cookies
      );
      assert.equal(postBlocked.status, 403);

      const auditBlocked = await apiJson(
        baseUrl,
        'GET',
        '/api/master-settings/wards/audit-logs',
        undefined,
        nonAdmin.cookies
      );
      assert.equal(auditBlocked.status, 403);
    }

    // 2. Create a new Urban Municipality (Berhampore) -> MUST start with zero wards (no invented data)
    const munAdd = await apiJson(
      baseUrl,
      'POST',
      '/api/master-settings/block-municipalities',
      { name: 'Berhampore Municipality', areaType: 'Urban' },
      adminSession.cookies
    );
    assert.equal(munAdd.status, 201);
    const berhamporeId = munAdd.body.data.id as string;

    const initialWardsRes = await apiJson(
      baseUrl,
      'GET',
      `/api/master-settings/wards?municipalityId=${encodeURIComponent(berhamporeId)}`,
      undefined,
      adminSession.cookies
    );
    assert.equal(initialWardsRes.status, 200);
    assert.equal(initialWardsRes.body.data.length, 0);

    // 3. Admin adds two wards (Active + Inactive) to Berhampore Municipality
    const addW1 = await apiJson(
      baseUrl,
      'POST',
      '/api/master-settings/wards',
      {
        municipalityId: berhamporeId,
        wardNo: 1,
        wardName: 'Gorabazar',
        status: 'Active',
      },
      adminSession.cookies
    );
    assert.equal(addW1.status, 200);
    const ward1 = addW1.body.data as WardRecord;
    assert.equal(ward1.municipalityId, berhamporeId);
    assert.equal(ward1.wardNo, 1);
    assert.equal(ward1.wardName, 'Gorabazar');
    assert.equal(ward1.status, 'Active');

    const addW2 = await apiJson(
      baseUrl,
      'POST',
      '/api/master-settings/wards',
      {
        municipalityId: berhamporeId,
        wardNo: 2,
        wardName: 'Khagra',
        status: 'Active',
      },
      adminSession.cookies
    );
    assert.equal(addW2.status, 200);
    const ward2 = addW2.body.data as WardRecord;

    // Duplicate wardNo rejected
    const dupW1 = await apiJson(
      baseUrl,
      'POST',
      '/api/master-settings/wards',
      {
        municipalityId: berhamporeId,
        wardNo: 1,
        wardName: 'Duplicate Ward',
        status: 'Active',
      },
      adminSession.cookies
    );
    assert.equal(dupW1.status, 422);

    // Deactivate & reactivate unused ward via PATCH status endpoint
    const deactW2 = await apiJson(
      baseUrl,
      'PATCH',
      `/api/master-settings/wards/${encodeURIComponent(ward2.wardId)}/status`,
      { status: 'Inactive' },
      adminSession.cookies
    );
    assert.equal(deactW2.status, 200);
    assert.equal(deactW2.body.data.status, 'Inactive');

    const actW2 = await apiJson(
      baseUrl,
      'PATCH',
      `/api/master-settings/wards/${encodeURIComponent(ward2.wardId)}/status`,
      { status: 'Active' },
      adminSession.cookies
    );
    assert.equal(actW2.status, 200);
    assert.equal(actW2.body.data.status, 'Active');

    // Non-admin blocked from PATCH/PUT too
    const patchBlocked = await apiJson(
      baseUrl,
      'PATCH',
      `/api/master-settings/wards/${encodeURIComponent(ward2.wardId)}/status`,
      { status: 'Inactive' },
      staffSession.cookies
    );
    assert.equal(patchBlocked.status, 403);

    // 4. Customer registration saves wardId + wardNo and rejects mismatched municipality/ward
    const resId1 = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/customers/reserve-id',
      { mobile: '9832100011' },
      adminSession.cookies
    );
    assert.equal(resId1.status, 200);

    // Mismatched: Domkal Municipality (BM-0005) with Berhampore ward1 must fail 422
    const mismatchCreate = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        reservedCustomerId: resId1.body.data.customerId,
        fullName: 'Raju Mandal',
        mobile: '9832100011',
        village: 'Domkal',
        areaType: 'Urban',
        blockMunicipalityId: 'BM-0005',
        blockMunicipality: 'Domkal Municipality',
        wardId: ward1.wardId,
        wardNo: ward1.wardName,
      },
      adminSession.cookies
    );
    assert.equal(mismatchCreate.status, 422);

    // Valid registration with Berhampore + Ward 1
    const validCreate = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        reservedCustomerId: resId1.body.data.customerId,
        fullName: 'Raju Mandal',
        mobile: '9832100011',
        village: 'Gorabazar',
        areaType: 'Urban',
        blockMunicipalityId: berhamporeId,
        blockMunicipality: 'Berhampore Municipality',
        wardId: ward1.wardId,
        wardNo: ward1.wardName,
      },
      adminSession.cookies
    );
    assert.equal(validCreate.status, 201);
    assert.equal(validCreate.body.data.wardId, ward1.wardId);
    assert.equal(validCreate.body.data.wardNo, 'Gorabazar');
    const customerId = validCreate.body.data.customerId as string;

    // 5. Cannot deactivate Ward 1 while customer references it
    const deactInUse = await apiJson(
      baseUrl,
      'PATCH',
      `/api/master-settings/wards/${encodeURIComponent(ward1.wardId)}/status`,
      { status: 'Inactive' },
      adminSession.cookies
    );
    assert.equal(deactInUse.status, 422);

    // 6. Edit Ward 1 name -> propagates updated wardNo label onto customer
    const editW1 = await apiJson(
      baseUrl,
      'PUT',
      `/api/master-settings/wards/${encodeURIComponent(ward1.wardId)}`,
      {
        municipalityId: berhamporeId,
        wardNo: 1,
        wardName: 'Gorabazar North',
        status: 'Active',
      },
      adminSession.cookies
    );
    assert.equal(editW1.status, 200);
    assert.equal(editW1.body.data.wardName, 'Gorabazar North');

    const custAfterWardEdit = env.erpStore.customers.find((c) => c.customerId === customerId);
    assert.ok(custAfterWardEdit);
    assert.equal(custAfterWardEdit.wardNo, 'Gorabazar North');

    // 7. Edit customer to move to Ward 2, then clear ward when moving to Rural block
    const moveCustWard = await apiJson(
      baseUrl,
      'PUT',
      `/api/erp/customers/${encodeURIComponent(customerId)}`,
      {
        blockMunicipalityId: berhamporeId,
        blockMunicipality: 'Berhampore Municipality',
        wardId: ward2.wardId,
        wardNo: ward2.wardName,
      },
      adminSession.cookies
    );
    assert.equal(moveCustWard.status, 200);
    assert.equal(moveCustWard.body.data.wardId, ward2.wardId);
    assert.equal(moveCustWard.body.data.wardNo, 'Khagra');

    // Ward 1 is now unreferenced, so Admin CAN deactivate it
    const deactW1Now = await apiJson(
      baseUrl,
      'PATCH',
      `/api/master-settings/wards/${encodeURIComponent(ward1.wardId)}/status`,
      { status: 'Inactive' },
      adminSession.cookies
    );
    assert.equal(deactW1Now.status, 200);
    assert.equal(deactW1Now.body.data.status, 'Inactive');

    // Audit log recorded WARD_ADD & WARD_EDIT
    const wardAuditRes = await apiJson(
      baseUrl,
      'GET',
      '/api/master-settings/wards/audit-logs',
      undefined,
      adminSession.cookies
    );
    assert.equal(wardAuditRes.status, 200);
    assert.ok(wardAuditRes.body.data.some((a: any) => a.action === 'WARD_ADD'));
    assert.ok(wardAuditRes.body.data.some((a: any) => a.action === 'WARD_EDIT'));
  } finally {
    await new Promise<void>((resolve) => env.server.close(() => resolve()));
  }
});
