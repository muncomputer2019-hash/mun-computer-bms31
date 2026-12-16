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
import { ReportDataEngine } from '../server/reports/reportDataEngine.js';
import { generateCsvBuffer } from '../server/reports/excelExportService.js';
import { ReportStore } from '../server/reports/reportStore.js';
import { SecurityStore } from '../server/securityStore.js';
import { seedTestFixtures } from '../server/testFixtures.js';
import {
  BLOCK_MUNICIPALITY_SEED,
  getBlockMunicipalityDropdownOptions,
  resolveBlockMunicipalityDisplay,
  validateBlockMunicipalityInput,
} from '../shared/blockMunicipalityMaster.js';
import {
  buildCustomerAddressDisplay,
  buildCustomerCardData,
} from '../frontend/components/CustomerIdCard.js';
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
  const reportEngine = new ReportDataEngine(
    securityStore,
    phase03Store,
    erpStore,
    financeStore,
    reportStore,
    cscStore
  );
  return {
    server,
    securityStore,
    phase03Store,
    erpStore,
    cscStore,
    annapurnaStore,
    reportEngine,
  };
}

test('BM-1: Seed initialized once (Rural: Domkal, Raninagar I, Raninagar II, Jalangi; Urban: Domkal Municipality) and never overwritten after admin changes', () => {
  const p3 = new Phase03Store();
  assert.equal(p3.blockMunicipalityMaster.length, 5);
  assert.deepEqual(
    p3.blockMunicipalityMaster.map((r) => `${r.areaType}:${r.name}:${r.status}`),
    [
      'Rural:Domkal:Active',
      'Rural:Raninagar I:Active',
      'Rural:Raninagar II:Active',
      'Rural:Jalangi:Active',
      'Urban:Domkal Municipality:Active',
    ]
  );

  // Simulate admin editing/deleting records and hydrating from persisted snapshot
  const snapshot = p3.exportSnapshot();
  snapshot.blockMunicipalityMaster = snapshot.blockMunicipalityMaster.filter(
    (r) => r.name !== 'Jalangi'
  );
  snapshot.blockMunicipalityMaster.push({
    id: 'BM-0006',
    name: 'Berhampore',
    areaType: 'Urban',
    status: 'Active',
    createdAt: '2026-04-02T00:00:00.000Z',
    updatedAt: '2026-04-02T00:00:00.000Z',
  });
  snapshot.blockMunicipalityMasterSeeded = true;
  snapshot.blockMunicipalityNextSeq = 7;

  const p3Reloaded = new Phase03Store();
  p3Reloaded.hydrateSnapshot(snapshot);
  assert.equal(p3Reloaded.blockMunicipalityMaster.some((r) => r.name === 'Jalangi'), false);
  assert.equal(p3Reloaded.blockMunicipalityMaster.some((r) => r.name === 'Berhampore'), true);
  assert.equal(p3Reloaded.exportSnapshot().blockMunicipalityNextSeq, 7);

  // Even if an admin explicitly empties the list, initialized flag prevents reseeding
  const emptySnap = p3Reloaded.exportSnapshot();
  emptySnap.blockMunicipalityMaster = [];
  emptySnap.blockMunicipalityMasterSeeded = true;
  const p3Empty = new Phase03Store();
  p3Empty.hydrateSnapshot(emptySnap);
  assert.equal(p3Empty.blockMunicipalityMaster.length, 0);
  assert.ok(BLOCK_MUNICIPALITY_SEED.length === 5);
});

test('BM-2: Validation & shared dropdown helper enforce trim, max 60 chars, case-insensitive same-Area-Type uniqueness, Active filter & "(inactive)" edit option', () => {
  const seed = [...BLOCK_MUNICIPALITY_SEED];

  const dupRural = validateBlockMunicipalityInput(seed, {
    name: '  raninagar   i  ',
    areaType: 'Rural',
  });
  assert.equal(dupRural.ok, false);
  if (!dupRural.ok) {
    assert.match(dupRural.error, /already exists in Rural/i);
  }

  // Same name in different Area Type is permitted if needed
  const diffArea = validateBlockMunicipalityInput(seed, {
    name: 'Domkal Town',
    areaType: 'Urban',
  });
  assert.equal(diffArea.ok, true);

  const tooLong = validateBlockMunicipalityInput(seed, {
    name: 'X'.repeat(61),
    areaType: 'Rural',
  });
  assert.equal(tooLong.ok, false);
  if (!tooLong.ok) {
    assert.match(tooLong.error, /60 characters/i);
  }

  const withInactive = seed.map((r) =>
    r.name === 'Raninagar II' ? { ...r, status: 'Inactive' as const } : r
  );

  // New-entry dropdown hides inactive Raninagar II
  const ruralNewOpts = getBlockMunicipalityDropdownOptions(withInactive, 'Rural');
  assert.equal(ruralNewOpts.some((o) => o.name === 'Raninagar II'), false);
  assert.equal(ruralNewOpts.some((o) => o.name === 'Domkal'), true);

  // Edit dropdown keeps old customer's inactive block labeled "(inactive)"
  const ruralEditOpts = getBlockMunicipalityDropdownOptions(withInactive, 'Rural', {
    id: 'BM-0003',
    name: 'Raninagar II',
  });
  const legacyOpt = ruralEditOpts.find((o) => o.id === 'BM-0003');
  assert.ok(legacyOpt);
  assert.equal(legacyOpt.isInactive, true);
  assert.equal(legacyOpt.label, 'Raninagar II (inactive)');
});

test('BM-3: End-to-end verification of all 7 requirements + reports + CSV export + ID card + Verify + Annapurna auto-fill', async () => {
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
    const adminUser = env.securityStore.findUserByUserId('MC2627110001')!;

    // -----------------------------------------------------------------------
    // REQUIREMENT 6: Non-admin user cannot open or call Master Screen actions
    // -----------------------------------------------------------------------
    for (const nonAdmin of [managerSession, staffSession]) {
      const addBlocked = await apiJson(
        baseUrl,
        'POST',
        '/api/master-settings/block-municipalities',
        { name: 'Unauthorized Block', areaType: 'Rural' },
        nonAdmin.cookies
      );
      assert.equal(addBlocked.status, 403);

      const editBlocked = await apiJson(
        baseUrl,
        'PUT',
        '/api/master-settings/block-municipalities/BM-0001',
        { name: 'Tampered', areaType: 'Rural' },
        nonAdmin.cookies
      );
      assert.equal(editBlocked.status, 403);

      const toggleBlocked = await apiJson(
        baseUrl,
        'PATCH',
        '/api/master-settings/block-municipalities/BM-0001/status',
        { status: 'Inactive' },
        nonAdmin.cookies
      );
      assert.equal(toggleBlocked.status, 403);

      const delBlocked = await apiJson(
        baseUrl,
        'DELETE',
        '/api/master-settings/block-municipalities/BM-0001',
        undefined,
        nonAdmin.cookies
      );
      assert.equal(delBlocked.status, 403);

      const auditBlocked = await apiJson(
        baseUrl,
        'GET',
        '/api/master-settings/block-municipalities/audit-logs',
        undefined,
        nonAdmin.cookies
      );
      assert.equal(auditBlocked.status, 403);

      // Non-admin CAN still read the active dropdown list via GET
      const readAllowed = await apiJson(
        baseUrl,
        'GET',
        '/api/master-settings/block-municipalities',
        undefined,
        nonAdmin.cookies
      );
      assert.equal(readAllowed.status, 200);
    }

    // Verify MasterSettingsHub restricts 'block-municipalities' to Admin only in UI config
    const hubSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'frontend/pages/master-settings/MasterSettingsHub.tsx'),
      'utf8'
    );
    assert.match(hubSrc, /id:\s*'block-municipalities'[^\n]*managerAllowed:\s*false/);
    const panelSrc = fs.readFileSync(
      path.resolve(
        process.cwd(),
        'frontend/pages/master-settings/BlockMunicipalityMasterPanel.tsx'
      ),
      'utf8'
    );
    assert.match(panelSrc, /if\s*\(\s*!isAdmin\s*\)/);

    // -----------------------------------------------------------------------
    // REQUIREMENT 1: As Admin, add "Raninagar III" (Rural) -> appears in Register Customer dropdown
    // -----------------------------------------------------------------------
    const addRes = await apiJson(
      baseUrl,
      'POST',
      '/api/master-settings/block-municipalities',
      { name: '  Raninagar   III  ', areaType: 'Rural' },
      adminSession.cookies
    );
    assert.equal(addRes.status, 201);
    const r3Record = addRes.body.data;
    assert.equal(r3Record.id, 'BM-0006');
    assert.equal(r3Record.name, 'Raninagar III');
    assert.equal(r3Record.areaType, 'Rural');
    assert.equal(r3Record.status, 'Active');

    const listAfterAdd = await apiJson(
      baseUrl,
      'GET',
      '/api/master-settings/block-municipalities',
      undefined,
      staffSession.cookies
    );
    assert.equal(listAfterAdd.status, 200);
    const ruralDropdownAfterAdd = getBlockMunicipalityDropdownOptions(
      listAfterAdd.body.data.items,
      'Rural'
    );
    assert.equal(ruralDropdownAfterAdd.some((o) => o.id === 'BM-0006' && o.name === 'Raninagar III'), true);
    const urbanDropdownAfterAdd = getBlockMunicipalityDropdownOptions(
      listAfterAdd.body.data.items,
      'Urban'
    );
    assert.equal(urbanDropdownAfterAdd.some((o) => o.id === 'BM-0006'), false);

    // Create Customer A linked to Raninagar III
    const custARes = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Faruk Hossain',
        fatherOrHusbandName: 'Karim Hossain',
        mobile: '9832000101',
        village: 'Ghoramara',
        postOffice: 'Katlamari',
        policeStation: 'Raninagar',
        district: 'Murshidabad',
        state: 'West Bengal',
        pinCode: '742308',
        areaType: 'Rural',
        blockMunicipalityId: 'BM-0006',
        blockMunicipality: 'Raninagar III',
        segment: 'Individual',
      },
      staffSession.cookies
    );
    assert.equal(custARes.status, 201);
    const custA = custARes.body.data;
    assert.equal(custA.blockMunicipalityId, 'BM-0006');
    assert.equal(custA.blockMunicipality, 'Raninagar III');

    // Also link an Annapurna case and a CSC grievance to Customer A / BM-0006
    const annRes = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId: custA.customerId,
        customerDocId: custA.customerId,
        beneficiaryName: custA.fullName,
        guardianName: custA.fatherOrHusbandName,
        mobile: custA.mobile,
        village: custA.village,
        areaType: 'Rural',
        blockMunicipalityId: 'BM-0006',
        blockMunicipality: 'Raninagar III',
        district: custA.district,
        pinCode: custA.pinCode,
        headOfFamilyName: custA.fullName,
        rationCardNumber: 'PHH-WB-11223344',
        rationCardCategory: 'PHH',
        aadhaarNumber: '123456789012',
        portalClaimRefNo: 'CP-PORTAL-BM1',
        smsConsentGranted: true,
      },
      staffSession.cookies
    );
    assert.equal(annRes.status, 201);

    const grvRes = await apiJson(
      baseUrl,
      'POST',
      '/api/csc/grievances',
      {
        customerId: custA.customerId,
        customerName: custA.fullName,
        mobile: custA.mobile,
        areaType: 'Rural',
        blockMunicipalityId: 'BM-0006',
        blockOrMunicipality: 'Raninagar III',
        district: 'Murshidabad',
        complaintCategory: 'WB RTI Act Filing',
        serviceType: 'RTI & Appeal Assistance',
        department: 'Food & Supplies',
        complaintSubject: 'Block link propagation check',
        complaintDetails: 'Applied 30 days ago for verification.',
      },
      staffSession.cookies
    );
    assert.equal(grvRes.status, 201);

    // -----------------------------------------------------------------------
    // Area Type change blocked while in use with exact required message
    // -----------------------------------------------------------------------
    const areaChangeBlocked = await apiJson(
      baseUrl,
      'PUT',
      '/api/master-settings/block-municipalities/BM-0006',
      { name: 'Raninagar III', areaType: 'Urban' },
      adminSession.cookies
    );
    assert.equal(areaChangeBlocked.status, 409);
    assert.equal(
      areaChangeBlocked.body.message,
      'This block is already used. Create a new one or deactivate this one instead.'
    );

    // -----------------------------------------------------------------------
    // REQUIREMENT 2: Rename "Raninagar III" -> "Raninagar 3"
    // Existing customers, Annapurna cases, CSC cases, ID card, Verify page, reports & exports update automatically
    // -----------------------------------------------------------------------
    const renameRes = await apiJson(
      baseUrl,
      'PUT',
      '/api/master-settings/block-municipalities/BM-0006',
      { name: 'Raninagar 3', areaType: 'Rural' },
      adminSession.cookies
    );
    assert.equal(renameRes.status, 200);
    assert.equal(renameRes.body.data.id, 'BM-0006');
    assert.equal(renameRes.body.data.name, 'Raninagar 3');

    // Customer list & detail
    const custListAfterRename = await apiJson(
      baseUrl,
      'GET',
      '/api/erp/customers',
      undefined,
      staffSession.cookies
    );
    assert.equal(custListAfterRename.status, 200);
    const custAUpdated = (custListAfterRename.body.data as any[]).find(
      (c: any) => c.customerId === custA.customerId
    );
    assert.equal(custAUpdated.blockMunicipalityId, 'BM-0006');
    assert.equal(custAUpdated.blockMunicipality, 'Raninagar 3');

    // Annapurna search & case list show "Raninagar 3"
    const annSearchAfterRename = await apiJson(
      baseUrl,
      'GET',
      `/api/annapurna/customers/search?q=${encodeURIComponent(custA.customerId)}`,
      undefined,
      staffSession.cookies
    );
    assert.equal(annSearchAfterRename.status, 200);
    assert.equal(annSearchAfterRename.body.data[0].blockMunicipalityId, 'BM-0006');
    assert.equal(annSearchAfterRename.body.data[0].blockMunicipality, 'Raninagar 3');

    const annCasesAfterRename = await apiJson(
      baseUrl,
      'GET',
      '/api/annapurna/cases',
      undefined,
      staffSession.cookies
    );
    assert.equal(annCasesAfterRename.status, 200);
    const annCaseA = (annCasesAfterRename.body.data as any[]).find(
      (k: any) => k.caseId === annRes.body.data.caseId
    );
    assert.equal(annCaseA.blockMunicipality, 'Raninagar 3');

    // CSC grievances & customer profile show "Raninagar 3"
    const grvListAfterRename = await apiJson(
      baseUrl,
      'GET',
      '/api/csc/grievances',
      undefined,
      staffSession.cookies
    );
    assert.equal(grvListAfterRename.status, 200);
    const grvA = grvListAfterRename.body.data.find(
      (g: any) => g.id === grvRes.body.data.id
    );
    assert.equal(grvA.blockOrMunicipality, 'Raninagar 3');

    // Public Verify Page API & CR80 ID Card Address Display show "Raninagar 3"
    const verifyRes = await apiJson(
      baseUrl,
      'GET',
      `/api/public/customers/verify/${encodeURIComponent(custA.customerId)}`
    );
    assert.equal(verifyRes.status, 200);
    assert.equal(verifyRes.body.data.blockMunicipality, 'Raninagar 3');
    assert.match(verifyRes.body.data.addressDisplay, /Raninagar 3/);

    const cardDataA = buildCustomerCardData(custAUpdated);
    assert.equal(cardDataA.blockMunicipality, 'Raninagar 3');
    assert.match(buildCustomerAddressDisplay(cardDataA), /Raninagar 3/);

    // ERP Reports, CSC Reports & CSV Export show "Raninagar 3"
    const custReport = env.reportEngine.generateReport('CUST_COMPLETE_LIST', adminUser, {});
    const reportRowA = custReport.rows.find((r) => r.customerId === custA.customerId);
    assert.ok(reportRowA);
    assert.equal(reportRowA.blockMunicipality, 'Raninagar 3');
    const csvOut = generateCsvBuffer(custReport).toString('utf8');
    assert.match(csvOut, /Raninagar 3/);

    const cscRpt19 = env.reportEngine.generateReport('CSC_RPT_19', adminUser, {});
    const grvReportRow = cscRpt19.rows.find(
      (r) => r.internalTrackingId === grvRes.body.data.internalTrackingId
    );
    assert.ok(grvReportRow);
    assert.equal(grvReportRow.blockOrMunicipality, 'Raninagar 3');

    // -----------------------------------------------------------------------
    // REQUIREMENT 3 & 4: Delete "Raninagar II" while in use -> blocked with Deactivate offer;
    // Deactivate it -> hidden from new-entry dropdowns, old customer still shows it
    // -----------------------------------------------------------------------
    const custBRes = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Sulekha Bibi',
        fatherOrHusbandName: 'Jabbar Ali',
        mobile: '9832000202',
        village: 'Kalinagar',
        postOffice: 'Godhanpara',
        policeStation: 'Raninagar',
        district: 'Murshidabad',
        state: 'West Bengal',
        pinCode: '742304',
        areaType: 'Rural',
        blockMunicipalityId: 'BM-0003',
        blockMunicipality: 'Raninagar II',
        segment: 'Individual',
      },
      staffSession.cookies
    );
    assert.equal(custBRes.status, 201);
    const custB = custBRes.body.data;

    // Attempt DELETE Raninagar II while customer B uses it
    const delInUse = await apiJson(
      baseUrl,
      'DELETE',
      '/api/master-settings/block-municipalities/BM-0003',
      undefined,
      adminSession.cookies
    );
    assert.equal(delInUse.status, 409);
    assert.equal(delInUse.body.data.canDeactivate, true);
    assert.match(
      delInUse.body.message,
      /Used by 1 customers \/ cases\. You can deactivate it instead\./
    );

    // Admin deactivates Raninagar II
    const deactivateRes = await apiJson(
      baseUrl,
      'PATCH',
      '/api/master-settings/block-municipalities/BM-0003/status',
      { status: 'Inactive' },
      adminSession.cookies
    );
    assert.equal(deactivateRes.status, 200);
    assert.equal(deactivateRes.body.data.status, 'Inactive');

    // Disappears from new-entry dropdowns & rejected for brand new customers
    const listAfterDeact = await apiJson(
      baseUrl,
      'GET',
      '/api/master-settings/block-municipalities',
      undefined,
      staffSession.cookies
    );
    const newRuralOpts = getBlockMunicipalityDropdownOptions(
      listAfterDeact.body.data.items,
      'Rural'
    );
    assert.equal(newRuralOpts.some((o) => o.id === 'BM-0003'), false);

    const newCustWithInactive = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Blocked New Cust',
        mobile: '9832000303',
        village: 'Test',
        areaType: 'Rural',
        blockMunicipalityId: 'BM-0003',
        blockMunicipality: 'Raninagar II',
      },
      staffSession.cookies
    );
    assert.equal(newCustWithInactive.status, 422);

    // Old customer B STILL displays "Raninagar II" cleanly, and edit dropdown marks it "(inactive)"
    const custListAfterDeact = await apiJson(
      baseUrl,
      'GET',
      '/api/erp/customers',
      undefined,
      staffSession.cookies
    );
    const custBAfter = (custListAfterDeact.body.data as any[]).find(
      (c: any) => c.customerId === custB.customerId
    );
    assert.equal(custBAfter.blockMunicipality, 'Raninagar II');

    const editRuralOpts = getBlockMunicipalityDropdownOptions(
      listAfterDeact.body.data.items,
      'Rural',
      { id: custBAfter.blockMunicipalityId, name: custBAfter.blockMunicipality }
    );
    assert.equal(
      editRuralOpts.find((o) => o.id === 'BM-0003')?.label,
      'Raninagar II (inactive)'
    );

    // -----------------------------------------------------------------------
    // REQUIREMENT 5: Delete unused "Raninagar 3" -> removed permanently & ID never reused
    // (Move Customer A + Annapurna case + CSC grievance to Domkal first so Raninagar 3 becomes unused)
    // -----------------------------------------------------------------------
    const moveCustA = await apiJson(
      baseUrl,
      'PUT',
      `/api/erp/customers/${encodeURIComponent(custA.customerId)}`,
      {
        areaType: 'Rural',
        blockMunicipalityId: 'BM-0001',
        blockMunicipality: 'Domkal',
      },
      adminSession.cookies
    );
    assert.equal(moveCustA.status, 200);

    const moveAnn = await apiJson(
      baseUrl,
      'PATCH',
      `/api/annapurna/cases/${encodeURIComponent(annRes.body.data.caseId)}`,
      {
        areaType: 'Rural',
        blockMunicipalityId: 'BM-0001',
        blockMunicipality: 'Domkal',
      },
      adminSession.cookies
    );
    assert.equal(moveAnn.status, 200);

    // Clear link on CSC grievance/customer so BM-0006 has 0 references
    const targetGrv = env.cscStore.grievances.find((g) => g.id === grvRes.body.data.id)!;
    targetGrv.blockMunicipalityId = 'BM-0001';
    targetGrv.blockOrMunicipality = 'Domkal';
    const targetCscCust = env.cscStore.customers.find(
      (c) => c.customerId === custA.customerId
    );
    if (targetCscCust) {
      targetCscCust.blockMunicipalityId = 'BM-0001';
      targetCscCust.blockOrMunicipality = 'Domkal';
    }

    const delUnused = await apiJson(
      baseUrl,
      'DELETE',
      '/api/master-settings/block-municipalities/BM-0006',
      undefined,
      adminSession.cookies
    );
    assert.equal(delUnused.status, 200);

    const listAfterDel = await apiJson(
      baseUrl,
      'GET',
      '/api/master-settings/block-municipalities',
      undefined,
      adminSession.cookies
    );
    assert.equal(
      listAfterDel.body.data.items.some((r: any) => r.id === 'BM-0006'),
      false
    );

    // Verify ID BM-0006 is NEVER reused on subsequent add
    const nextAdd = await apiJson(
      baseUrl,
      'POST',
      '/api/master-settings/block-municipalities',
      { name: 'Nabagram', areaType: 'Rural' },
      adminSession.cookies
    );
    assert.equal(nextAdd.status, 201);
    assert.equal(nextAdd.body.data.id, 'BM-0007');

    // -----------------------------------------------------------------------
    // REQUIREMENT 7: ID Card, Verify Page & Annapurna Auto-fill all work cleanly after edits
    // -----------------------------------------------------------------------
    const custAFinal = (
      (await apiJson(baseUrl, 'GET', '/api/erp/customers', undefined, staffSession.cookies))
        .body.data as any[]
    ).find((c: any) => c.customerId === custA.customerId);
    assert.equal(custAFinal.blockMunicipality, 'Domkal');
    const cardFinal = buildCustomerCardData(custAFinal);
    assert.equal(cardFinal.blockMunicipality, 'Domkal');
    assert.match(buildCustomerAddressDisplay(cardFinal), /Domkal/);

    const verifyFinal = await apiJson(
      baseUrl,
      'GET',
      `/api/public/customers/verify/${encodeURIComponent(custA.customerId)}`
    );
    assert.equal(verifyFinal.status, 200);
    assert.equal(verifyFinal.body.data.blockMunicipality, 'Domkal');

    const annAutoFillFinal = await apiJson(
      baseUrl,
      'GET',
      `/api/annapurna/customers/search?q=${encodeURIComponent(custA.customerId)}`,
      undefined,
      staffSession.cookies
    );
    assert.equal(annAutoFillFinal.status, 200);
    assert.equal(annAutoFillFinal.body.data[0].areaType, 'Rural');
    assert.equal(annAutoFillFinal.body.data[0].blockMunicipalityId, 'BM-0001');
    assert.equal(annAutoFillFinal.body.data[0].blockMunicipality, 'Domkal');

    // Verify Audit Log captured ADD, RENAME, DEACTIVATE, DELETE with IST timestamps
    const auditRes = await apiJson(
      baseUrl,
      'GET',
      '/api/master-settings/block-municipalities/audit-logs',
      undefined,
      adminSession.cookies
    );
    assert.equal(auditRes.status, 200);
    const logs = auditRes.body.data as any[];
    for (const action of ['ADD', 'RENAME', 'DEACTIVATE', 'DELETE']) {
      const entry = logs.find((l) => l.action === action);
      assert.ok(entry, `Audit log must contain ${action} entry`);
      assert.match(entry.timestampIst, /IST/);
      assert.equal(entry.actorUserId, 'MC2627110001');
    }

    // Verify helper display helper fallback matches
    const resolvedFallback = resolveBlockMunicipalityDisplay(env.phase03Store.blockMunicipalityMaster, {
      blockMunicipalityId: 'BM-0003',
      blockMunicipality: 'Old Stale Name',
    });
    assert.equal(resolvedFallback.blockMunicipality, 'Raninagar II');
    assert.equal(resolvedFallback.masterStatus, 'Inactive');
  } finally {
    await new Promise<void>((resolve, reject) =>
      env.server.close((err) => (err ? reject(err) : resolve()))
    );
  }
});
