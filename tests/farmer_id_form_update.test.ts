import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store } from '../server/phase03Store';
import { ErpStore } from '../server/erpStore';
import { CscStore } from '../server/cscStore';
import { FinanceStore } from '../server/finance/financeStore';
import { ReportStore } from '../server/reports/reportStore';
import { ReportDataEngine } from '../server/reports/reportDataEngine';
import { seedTestFixtures } from '../server/testFixtures';
import { performFourLayerLogin } from './testAuthHelper';
import {
  buildFormDataSummaryText,
  collectDisplayableFormEntries,
  FARMER_ID_SERVICE_ID,
  isFarmerIdFieldReadOnly,
  resolveFieldColSpan,
} from '../shared/farmerFormHelpers';
import { computeFormDataForSelection } from '../frontend/pages/erp/ApplicationCreateWizard';
import type { ErpCustomerItem } from '../frontend/modules/types';
import {
  AGRICULTURE_CATEGORY_CODE,
  AGRICULTURE_SERVICE_INSTRUCTIONS,
  OLD_AGRICULTURE_INSTRUCTIONS,
} from '../shared/servicesCatalog675';

async function requestApi(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  cookies: Record<string, string> = {}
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

function startHarness() {
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const cscStore = new CscStore();
  const financeStore = new FinanceStore(securityStore, phase03Store, erpStore, cscStore);
  const reportStore = new ReportStore();
  const reportEngine = new ReportDataEngine(
    securityStore,
    phase03Store,
    erpStore,
    financeStore,
    reportStore,
    cscStore
  );
  seedTestFixtures({ phase03Store, erpStore, financeStore });
  const app = createApp(securityStore, {
    enableRateLimit: false,
    phase03Store,
    erpStore,
    cscStore,
    financeStore,
  });
  const server = http.createServer(app);
  return { server, securityStore, erpStore, reportEngine };
}

test('Farmer ID Card Creation schema, layout metadata, validation, edit flow, legacy compatibility, CAT-22 standardization, and reports', async () => {
  const { server, securityStore, erpStore, reportEngine } = startHarness();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminCookies = (
      await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105')
    ).cookies;

    // 1. Target service metadata preserved & form fields updated cleanly
    const farmerSvc = erpStore.services.find((s) => s.serviceId === 'MCS-2026-27-000641');
    assert.ok(farmerSvc, 'Farmer ID Card Creation service MCS-2026-27-000641 must exist');
    assert.equal(farmerSvc.serviceCode, 'MC2627SRV-641');
    assert.equal(farmerSvc.name, 'Farmer ID Card Creation');
    assert.equal(farmerSvc.sla.expectedDays, 5);
    assert.equal(farmerSvc.serviceInstructions, AGRICULTURE_SERVICE_INSTRUCTIONS);
    assert.equal(farmerSvc.serviceInstructions.includes('Bank Account & IFSC'), false);

    const activeFields =
      farmerSvc.formVersions.find((v) => v.versionNo === farmerSvc.currentFormVersion)?.fields ?? [];
    const byKey = new Map(activeFields.map((f) => [f.fieldKey, f]));

    // Preserved & renamed fields
    assert.equal(byKey.get('applicant_name')?.label, 'Farmer Name');
    assert.equal(byKey.get('applicant_name')?.required, true);
    assert.equal(byKey.get('father_or_husband_name')?.required, true);
    assert.equal(byKey.get('applicant_mobile')?.required, true);
    assert.equal(byKey.get('aadhaar_number')?.required, true);
    assert.equal(byKey.get('village_mouza_block')?.label, 'Village / Block');
    assert.equal(byKey.get('village_mouza_block')?.required, true);
    assert.equal(byKey.get('service_notes')?.required, false);

    // Separated land fields + 2-column grid metadata
    assert.equal(byKey.get('mouza')?.label, 'Mouza');
    assert.equal(byKey.get('mouza')?.required, true);
    assert.equal(resolveFieldColSpan(byKey.get('mouza')!), 2);

    assert.equal(byKey.get('jlNo')?.label, 'J.L. No');
    assert.equal(byKey.get('jlNo')?.required, false);
    assert.equal(resolveFieldColSpan(byKey.get('jlNo')!), 1);

    assert.equal(byKey.get('khatian')?.label, 'Khatian');
    assert.equal(byKey.get('khatian')?.required, true);
    assert.equal(resolveFieldColSpan(byKey.get('khatian')!), 1);

    assert.equal(byKey.get('dagDetails')?.label, 'Dag Details');
    assert.equal(byKey.get('dagDetails')?.fieldType, 'long_text');
    assert.equal(byKey.get('dagDetails')?.required, true);
    assert.equal(resolveFieldColSpan(byKey.get('dagDetails')!), 2);

    // Removed combined & bank text fields
    assert.equal(byKey.has('land_khatian_dag'), false);
    assert.equal(byKey.has('bank_account_ifsc'), false);

    // Document upload configuration untouched (including optional Bank Passbook copy)
    const docKeys = new Map(farmerSvc.requiredDocuments.map((d) => [d.docKey, d]));
    assert.equal(docKeys.get('applicant_id_proof')?.required, true);
    assert.equal(docKeys.get('land_khatian_porcha')?.required, true);
    assert.equal(docKeys.get('farmer_passport_photo')?.required, true);
    assert.equal(docKeys.get('bank_passbook_copy')?.required, false);
    assert.deepEqual(docKeys.get('bank_passbook_copy')?.allowedFormats, ['PDF', 'JPG', 'JPEG', 'PNG']);
    assert.equal(docKeys.get('bank_passbook_copy')?.maxSizeMb, 10);

    // 2. All CAT-22 services standardized without polluting non-farmer services
    const agriCat = erpStore.serviceCategories.find((c) => c.code === AGRICULTURE_CATEGORY_CODE);
    assert.ok(agriCat);
    const cat22Services = erpStore.services.filter((s) => s.categoryId === agriCat.id && !s.deletedAt);
    assert.equal(cat22Services.length, 16);
    for (const s of cat22Services) {
      const sVer = s.formVersions.find((v) => v.versionNo === s.currentFormVersion) ?? s.formVersions[0];
      const keys = sVer.fields.map((f) => f.fieldKey);
      assert.equal(new Set(keys).size, keys.length, `No duplicate keys in ${s.serviceId}`);
      assert.ok(keys.includes('mouza'), `${s.serviceId} missing mouza`);
      assert.ok(keys.includes('jlNo'), `${s.serviceId} missing jlNo`);
      assert.ok(keys.includes('khatian'), `${s.serviceId} missing khatian`);
      assert.ok(keys.includes('dagDetails'), `${s.serviceId} missing dagDetails`);
      assert.equal(keys.includes('land_khatian_dag'), false);
      assert.equal(keys.includes('bank_account_ifsc'), false);
      if (s.serviceId !== 'MCS-2026-27-000641') {
        assert.equal(
          sVer.fields.find((f) => f.fieldKey === 'mouza')?.required,
          false,
          `${s.serviceId} must preserve optionality for land fields`
        );
      }
    }

    const nonFarmerSvc = erpStore.services.find((s) => s.categoryId !== agriCat.id && !s.deletedAt);
    assert.ok(nonFarmerSvc);
    const nonFarmerVer =
      nonFarmerSvc.formVersions.find((v) => v.versionNo === nonFarmerSvc.currentFormVersion) ??
      nonFarmerSvc.formVersions[0];
    assert.equal(
      nonFarmerVer.fields.some((f) => f.fieldKey === 'mouza' || f.fieldKey === 'jlNo'),
      false,
      'Non-farmer service must remain untouched'
    );

    // 3. Submit validation + creation + Aadhaar masking + edit flow
    const custRes = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/customers',
      { fullName: 'Ramesh Mondal', mobile: '9831011223', village: 'Memari' },
      adminCookies
    );
    assert.equal(custRes.status, 201);
    const customerId = custRes.body.data.customerId as string;

    // Reject missing required land fields on Submitted mode
    const invalidSubmit = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId,
        serviceId: farmerSvc.serviceId,
        submitMode: 'Submitted',
        formData: {
          applicant_name: 'Ramesh Mondal',
          father_or_husband_name: 'Kartik Mondal',
          applicant_mobile: '9831011223',
          aadhaar_number: '123456789012',
          village_mouza_block: 'Memari / Block I',
          mouza: '',
          jlNo: '',
          khatian: '',
          dagDetails: '',
        },
      },
      adminCookies
    );
    assert.equal(invalidSubmit.status, 422);
    assert.ok(invalidSubmit.body?.errors?.mouza);
    assert.ok(invalidSubmit.body?.errors?.khatian);
    assert.ok(invalidSubmit.body?.errors?.dagDetails);
    assert.equal(invalidSubmit.body?.errors?.jlNo, undefined, 'J.L. No is optional');

    // Succeed with required land fields populated and optional J.L. No blank
    const validCreate = await requestApi(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId,
        serviceId: farmerSvc.serviceId,
        submitMode: 'Submitted',
        formData: {
          applicant_name: 'Ramesh Mondal',
          father_or_husband_name: 'Kartik Mondal',
          applicant_mobile: '9831011223',
          aadhaar_number: '123456789012',
          village_mouza_block: 'Memari / Block I',
          mouza: 'Bishnupur',
          jlNo: '',
          khatian: '1045',
          dagDetails: 'Plot 211, 212 (0.45 Acre)',
          service_notes: 'Priority farmer ID filing',
        },
      },
      adminCookies
    );
    assert.equal(validCreate.status, 201);
    const appNo = validCreate.body.data.applicationNo as string;
    assert.equal(validCreate.body.data.formData.aadhaar_number, 'XXXX-XXXX-9012');
    assert.equal(validCreate.body.data.formData.mouza, 'Bishnupur');
    assert.equal(validCreate.body.data.formData.khatian, '1045');
    assert.equal(validCreate.body.data.formData.dagDetails, 'Plot 211, 212 (0.45 Acre)');

    // Edit flow via PUT /form-data with already-masked Aadhaar & updated J.L. No
    const editRes = await requestApi(
      baseUrl,
      'PUT',
      `/api/erp/applications/${appNo}/form-data`,
      {
        formData: {
          applicant_name: 'Ramesh Mondal',
          father_or_husband_name: 'Kartik Mondal',
          applicant_mobile: '9831011223',
          aadhaar_number: 'XXXX-XXXX-9012',
          village_mouza_block: 'Memari / Block I',
          mouza: 'Bishnupur',
          jlNo: '48',
          khatian: '1045',
          dagDetails: 'Plot 211, 212 (0.45 Acre) verified',
          service_notes: 'Updated JL No during verification',
        },
      },
      adminCookies
    );
    assert.equal(editRes.status, 200);
    assert.equal(editRes.body.data.formData.jlNo, '48');
    assert.equal(editRes.body.data.formData.aadhaar_number, 'XXXX-XXXX-9012');

    // Confirm persistence on GET detail
    const getDetail = await requestApi(
      baseUrl,
      'GET',
      `/api/erp/applications/${appNo}`,
      undefined,
      adminCookies
    );
    assert.equal(getDetail.status, 200);
    assert.equal(getDetail.body.data.application.formData.jlNo, '48');

    // 4. Historical application preservation: land_khatian_dag & bank_account_ifsc remain readable and preserved
    const legacySnapshot = [
      { fieldKey: 'applicant_name', label: 'Farmer Name', fieldType: 'short_text', required: true, displayOrder: 1, enabled: true },
      { fieldKey: 'village_mouza_block', label: 'Village / Mouza / Block', fieldType: 'address', required: true, displayOrder: 2, enabled: true },
      { fieldKey: 'land_khatian_dag', label: 'Land Record / Khatian / Dag Details', fieldType: 'long_text', required: true, displayOrder: 3, enabled: true },
      { fieldKey: 'bank_account_ifsc', label: 'Bank Account & IFSC Details', fieldType: 'short_text', required: false, displayOrder: 4, enabled: true },
    ];
    const legacyFormData = {
      applicant_name: 'Old Farmer',
      village_mouza_block: 'Old Village',
      land_khatian_dag: 'Khatian 99, Dag 12',
      bank_account_ifsc: 'SBIN0001234',
    };
    const migratedSnapshotEntries = collectDisplayableFormEntries(
      activeFields,
      legacyFormData
    );
    assert.ok(
      migratedSnapshotEntries.some(
        (e) => e.fieldKey === 'land_khatian_dag' && e.valueText === 'Khatian 99, Dag 12' && e.isHistoricalExtra
      )
    );
    assert.ok(
      migratedSnapshotEntries.some(
        (e) => e.fieldKey === 'bank_account_ifsc' && e.valueText === 'SBIN0001234' && e.isHistoricalExtra
      )
    );
    assert.ok(
      buildFormDataSummaryText(legacyFormData, legacySnapshot).includes('Khatian 99, Dag 12')
    );

    // 5. Report engine exposes submitted form/land details in APP_TOTAL_REPORT
    const report = reportEngine.generateReport(
      'APP_TOTAL_REPORT',
      {
        id: 1,
        userId: 'MC2627110001',
        role: 'ADMIN',
        fullName: 'Admin',
        email: 'admin@muncomputer.test',
      } as any,
      {}
    );
    const appRow = report.rows.find((r) => r.applicationNo === appNo);
    assert.ok(appRow);
    assert.ok(String(appRow.formSummary).includes('Mouza: Bishnupur'));
    assert.ok(String(appRow.formSummary).includes('J.L. No: 48'));
    assert.ok(String(appRow.formSummary).includes('Khatian: 1045'));
    assert.ok(String(appRow.formSummary).includes('Dag Details: Plot 211, 212'));

    // 6. Non-destructive upgrade test: legacy persisted Farmer ID service keeps custom pricing & docs while archiving old schema
    farmerSvc.serviceCharge = 240;
    farmerSvc.totalCustomerCharge = 240;
    farmerSvc.customerCharge = 240;
    farmerSvc.serviceInstructions = OLD_AGRICULTURE_INSTRUCTIONS;
    farmerSvc.currentFormVersion = 1;
    farmerSvc.formVersions = [
      {
        versionNo: 1,
        publishedAt: '2026-11-16T09:00:00.000Z',
        publishedBy: 'MC2627110001',
        status: 'published',
        fields: [
          { fieldKey: 'applicant_name', label: 'Farmer Name', fieldType: 'short_text', required: true, displayOrder: 1, enabled: true },
          { fieldKey: 'father_or_husband_name', label: 'Father / Husband Name', fieldType: 'short_text', required: true, displayOrder: 2, enabled: true },
          { fieldKey: 'applicant_mobile', label: 'Mobile Number', fieldType: 'mobile', required: true, displayOrder: 3, enabled: true },
          { fieldKey: 'aadhaar_number', label: 'Aadhaar Number (Masked)', fieldType: 'aadhaar', required: true, displayOrder: 4, enabled: true },
          { fieldKey: 'village_mouza_block', label: 'Village / Mouza / Block', fieldType: 'address', required: true, displayOrder: 5, enabled: true },
          { fieldKey: 'land_khatian_dag', label: 'Land Record / Khatian / Dag Details', fieldType: 'long_text', required: true, displayOrder: 6, enabled: true },
          { fieldKey: 'bank_account_ifsc', label: 'Bank Account & IFSC Details', fieldType: 'short_text', required: false, displayOrder: 7, enabled: true },
          { fieldKey: 'service_notes', label: 'Service Request Notes / Details', fieldType: 'long_text', required: false, displayOrder: 8, enabled: true },
        ],
      },
    ];
    erpStore.syncCatalog675('MC2627110001');
    assert.equal(farmerSvc.totalCustomerCharge, 240, 'Custom rate must never be overwritten');
    assert.equal(farmerSvc.currentFormVersion, 2);
    assert.equal(farmerSvc.formVersions[0].status, 'archived');
    const v2Keys = new Set(farmerSvc.formVersions[1].fields.map((f) => f.fieldKey));
    assert.ok(v2Keys.has('mouza') && v2Keys.has('jlNo') && v2Keys.has('khatian') && v2Keys.has('dagDetails'));
    assert.equal(v2Keys.has('land_khatian_dag'), false);
    assert.equal(v2Keys.has('bank_account_ifsc'), false);
    assert.equal(farmerSvc.serviceInstructions, AGRICULTURE_SERVICE_INSTRUCTIONS);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Farmer ID Card Creation auto-fill populates available customer data as read-only, leaves unavailable fields & notes blank, and avoids cross-customer leakage', () => {
  const erpStore = new ErpStore(new SecurityStore(), new Phase03Store());
  const farmerSvc = erpStore.services.find((s) => s.serviceId === FARMER_ID_SERVICE_ID);
  assert.ok(farmerSvc);
  const fields = farmerSvc.formVersions[0].fields;

  assert.deepEqual(
    fields.map((f) => f.label),
    [
      'Farmer Name',
      'Father / Husband Name',
      'Mobile Number',
      'Aadhaar Number (Masked)',
      'Village / Block',
      'Mouza',
      'J.L. No',
      'Khatian',
      'Dag Details',
      'Service Request Notes / Details',
    ]
  );

  const fullCustomer: ErpCustomerItem = {
    id: 1,
    customerId: 'MCC-2026-27-000101',
    fullName: 'Ramesh Mondal',
    fatherOrHusbandName: 'Haripada Mondal',
    dob: '1980-05-12',
    gender: 'Male',
    mobile: '9831011223',
    whatsapp: '9831011223',
    email: '',
    aadhaarMasked: 'XXXX-XXXX-9012',
    village: 'Memari',
    blockMunicipality: 'Memari I',
    postOffice: '',
    policeStation: '',
    district: 'Purba Bardhaman',
    pinCode: '713146',
    presentAddress: 'Memari, Purba Bardhaman',
    permanentAddress: 'Memari, Purba Bardhaman',
    sameAsPresent: true,
    segment: 'Regular',
    crmTag: 'Active',
    status: 'Active',
    verificationStatus: 'Mobile Verified',
    mobileOtpVerifiedAt: null,
    consents: [],
    consentHistory: [],
    contactHistory: [],
    notesAndFollowUps: [{ id: 1, type: 'INTERNAL_NOTE', text: 'Internal staff remark', authorUserId: 'MC2627110001', createdAt: '' }],
    deletedAt: null,
    createdAt: '',
  };

  const filledFull = computeFormDataForSelection({
    fields,
    customer: fullCustomer,
    prevFormData: {},
    isServiceChange: true,
    isCustomerChange: true,
    manuallyEditedKeys: new Set(),
    serviceId: FARMER_ID_SERVICE_ID,
  });

  assert.equal(filledFull.applicant_name, 'Ramesh Mondal');
  assert.equal(filledFull.father_or_husband_name, 'Haripada Mondal');
  assert.equal(filledFull.applicant_mobile, '9831011223');
  assert.equal(filledFull.aadhaar_number, 'XXXX-XXXX-9012');
  assert.equal(filledFull.village_mouza_block, 'Memari, Memari I');
  assert.equal(filledFull.mouza, '');
  assert.equal(filledFull.jlNo, '');
  assert.equal(filledFull.khatian, '');
  assert.equal(filledFull.dagDetails, '');
  assert.equal(filledFull.service_notes, '', 'Service Request Notes must stay blank on Farmer ID form');

  for (const autoKey of [
    'applicant_name',
    'father_or_husband_name',
    'applicant_mobile',
    'aadhaar_number',
    'village_mouza_block',
  ]) {
    assert.equal(
      isFarmerIdFieldReadOnly({
        serviceId: FARMER_ID_SERVICE_ID,
        fieldKey: autoKey,
        customer: fullCustomer,
      }),
      true,
      `${autoKey} must be read-only when auto-filled from customer profile`
    );
  }
  for (const editableKey of ['mouza', 'jlNo', 'khatian', 'dagDetails', 'service_notes']) {
    assert.equal(
      isFarmerIdFieldReadOnly({
        serviceId: FARMER_ID_SERVICE_ID,
        fieldKey: editableKey,
        customer: fullCustomer,
      }),
      false,
      `${editableKey} must remain editable`
    );
  }

  // Partial customer with missing Father Name & sentinel "Not Provided" Aadhaar must stay blank
  const partialCustomer: ErpCustomerItem = {
    ...fullCustomer,
    id: 2,
    customerId: 'MCC-2026-27-000102',
    fullName: 'Karim Sk',
    fatherOrHusbandName: '',
    mobile: '9830001122',
    aadhaarMasked: 'Not Provided',
    village: '',
    blockMunicipality: '',
    presentAddress: '',
  };

  const switchedPartial = computeFormDataForSelection({
    fields,
    customer: partialCustomer,
    prevFormData: filledFull,
    isServiceChange: false,
    isCustomerChange: true,
    manuallyEditedKeys: new Set(),
    serviceId: FARMER_ID_SERVICE_ID,
  });

  assert.equal(switchedPartial.applicant_name, 'Karim Sk');
  assert.equal(switchedPartial.father_or_husband_name, '');
  assert.equal(switchedPartial.applicant_mobile, '9830001122');
  assert.equal(switchedPartial.aadhaar_number, '');
  assert.equal(switchedPartial.village_mouza_block, '');
  assert.equal(
    isFarmerIdFieldReadOnly({
      serviceId: FARMER_ID_SERVICE_ID,
      fieldKey: 'aadhaar_number',
      customer: partialCustomer,
    }),
    false
  );
  assert.equal(
    isFarmerIdFieldReadOnly({
      serviceId: FARMER_ID_SERVICE_ID,
      fieldKey: 'applicant_name',
      customer: partialCustomer,
    }),
    true
  );

  // Service-first flow: user types land details + Service Request Notes BEFORE selecting customer -> must preserve them
  const serviceFirstPrefilled = computeFormDataForSelection({
    fields,
    customer: null,
    prevFormData: {},
    isServiceChange: true,
    isCustomerChange: false,
    manuallyEditedKeys: new Set(),
    serviceId: FARMER_ID_SERVICE_ID,
  });
  const afterTyping = {
    ...serviceFirstPrefilled,
    mouza: 'Kalna',
    jlNo: '12',
    khatian: '550',
    dagDetails: 'Dag 77',
    service_notes: 'Urgent seasonal card request',
  };
  const afterPickingCustomer = computeFormDataForSelection({
    fields,
    customer: fullCustomer,
    prevFormData: afterTyping,
    isServiceChange: false,
    isCustomerChange: true,
    manuallyEditedKeys: new Set(['mouza', 'jlNo', 'khatian', 'dagDetails', 'service_notes']),
    serviceId: FARMER_ID_SERVICE_ID,
  });
  assert.equal(afterPickingCustomer.applicant_name, 'Ramesh Mondal');
  assert.equal(afterPickingCustomer.father_or_husband_name, 'Haripada Mondal');
  assert.equal(afterPickingCustomer.applicant_mobile, '9831011223');
  assert.equal(afterPickingCustomer.aadhaar_number, 'XXXX-XXXX-9012');
  assert.equal(afterPickingCustomer.village_mouza_block, 'Memari, Memari I');
  assert.equal(afterPickingCustomer.mouza, 'Kalna');
  assert.equal(afterPickingCustomer.jlNo, '12');
  assert.equal(afterPickingCustomer.khatian, '550');
  assert.equal(afterPickingCustomer.dagDetails, 'Dag 77');
  assert.equal(afterPickingCustomer.service_notes, 'Urgent seasonal card request');
});

test('Hydrating legacy Firestore/disk snapshot upgrades Farmer ID Card Creation to exact 10 fields and preserves masked Aadhaar fallback', () => {
  const sec = new SecurityStore();
  const p3 = new Phase03Store();
  const erpStore = new ErpStore(sec, p3);
  const seedSnap = erpStore.exportSnapshot();
  const legacyFarmerSvc = structuredClone(
    seedSnap.services.find((s) => s.serviceId === FARMER_ID_SERVICE_ID)!
  );
  legacyFarmerSvc.serviceCharge = 240;
  legacyFarmerSvc.totalCustomerCharge = 240;
  legacyFarmerSvc.customerCharge = 240;
  legacyFarmerSvc.serviceInstructions = OLD_AGRICULTURE_INSTRUCTIONS;
  legacyFarmerSvc.currentFormVersion = 1;
  legacyFarmerSvc.formVersions = [
    {
      versionNo: 1,
      publishedAt: '2026-11-16T09:00:00.000Z',
      publishedBy: 'MC2627110001',
      status: 'published',
      fields: [
        { fieldKey: 'applicant_name', label: 'Applicant Full Name', fieldType: 'short_text', required: true, displayOrder: 1, enabled: true },
        { fieldKey: 'applicant_mobile', label: 'Mobile Number', fieldType: 'mobile', required: true, displayOrder: 2, enabled: true },
        { fieldKey: 'village_mouza_block', label: 'Village / Mouza / Block', fieldType: 'address', required: true, displayOrder: 3, enabled: true },
        { fieldKey: 'land_khatian_dag', label: 'Land Record / Khatian / Dag Details', fieldType: 'long_text', required: true, displayOrder: 4, enabled: true },
        { fieldKey: 'bank_account_ifsc', label: 'Bank Account & IFSC Details', fieldType: 'short_text', required: false, displayOrder: 5, enabled: true },
        { fieldKey: 'service_notes', label: 'Service Request Notes / Details', fieldType: 'long_text', required: false, displayOrder: 6, enabled: true },
      ],
    },
  ];

  // Hydrate into a fresh store without calling syncCatalog675 separately
  const hydratedStore = new ErpStore(new SecurityStore(), new Phase03Store());
  hydratedStore.hydrateSnapshot({
    services: [legacyFarmerSvc],
    customers: [
      {
        id: 501,
        customerId: 'MCC-2026-27-000501',
        fullName: 'Sujit Ghosh',
        fatherOrHusbandName: 'Bimal Ghosh',
        dob: '1985-01-10',
        gender: 'Male',
        mobile: '9830112233',
        whatsapp: '9830112233',
        email: '',
        aadhaarMasked: 'XXXX-XXXX-4321',
        village: 'Bhatar',
        blockMunicipality: 'Bhatar',
        postOffice: '',
        policeStation: '',
        district: 'Purba Bardhaman',
        pinCode: '713125',
        presentAddress: 'Bhatar',
        permanentAddress: 'Bhatar',
        sameAsPresent: true,
        segment: 'Regular',
        crmTag: 'Active',
        status: 'Active',
        verificationStatus: 'Mobile Verified',
        mobileOtpVerifiedAt: null,
        consents: [],
        consentHistory: [],
        contactHistory: [],
        notesAndFollowUps: [],
        deletedAt: null,
        createdBy: 'SYSTEM',
        createdAt: '2026-12-01T10:00:00.000Z',
        updatedAt: '2026-12-01T10:00:00.000Z',
      } as any,
      {
        id: 502,
        customerId: 'MCC-2026-27-000502',
        fullName: 'Arup Sen',
        fatherOrHusbandName: '',
        dob: '',
        gender: 'Male',
        mobile: '9830112244',
        whatsapp: '',
        email: '',
        aadhaarMasked: 'Not Provided',
        village: '',
        postOffice: '',
        policeStation: '',
        district: 'Purba Bardhaman',
        pinCode: '',
        presentAddress: '',
        permanentAddress: '',
        sameAsPresent: true,
        segment: 'Regular',
        crmTag: '',
        status: 'Active',
        verificationStatus: '',
        mobileOtpVerifiedAt: null,
        consents: [],
        consentHistory: [],
        contactHistory: [],
        notesAndFollowUps: [],
        deletedAt: null,
        createdBy: 'SYSTEM',
        createdAt: '2026-12-01T10:00:00.000Z',
        updatedAt: '2026-12-01T10:00:00.000Z',
      } as any,
    ],
  });

  const upgradedSvc = hydratedStore.services.find((s) => s.serviceId === FARMER_ID_SERVICE_ID);
  assert.ok(upgradedSvc);
  assert.equal(upgradedSvc.totalCustomerCharge, 240);
  assert.equal(upgradedSvc.currentFormVersion, 2);
  assert.equal(upgradedSvc.formVersions[0].status, 'archived');
  const activeV2 = upgradedSvc.formVersions.find((v) => v.versionNo === 2)!;
  assert.deepEqual(
    activeV2.fields.map((f) => [f.fieldKey, f.label]),
    [
      ['applicant_name', 'Farmer Name'],
      ['father_or_husband_name', 'Father / Husband Name'],
      ['applicant_mobile', 'Mobile Number'],
      ['aadhaar_number', 'Aadhaar Number (Masked)'],
      ['village_mouza_block', 'Village / Block'],
      ['mouza', 'Mouza'],
      ['jlNo', 'J.L. No'],
      ['khatian', 'Khatian'],
      ['dagDetails', 'Dag Details'],
      ['service_notes', 'Service Request Notes / Details'],
    ]
  );
  assert.ok(
    upgradedSvc.requiredDocuments.some((d) => d.docKey === 'bank_passbook_copy' && d.required === false)
  );

  // Re-hydrating the already-canonical service is idempotent (does not bump version to v3)
  hydratedStore.hydrateSnapshot({ services: [structuredClone(upgradedSvc)] });
  const rehydratedSvc = hydratedStore.services.find((s) => s.serviceId === FARMER_ID_SERVICE_ID)!;
  assert.equal(rehydratedSvc.currentFormVersion, 2);

  // Public customer sanitizer keeps masked Aadhaar when only aadhaarMasked is stored, ignores "Not Provided"
  const pubWithAadhaar = hydratedStore.sanitizePublicCustomer(
    hydratedStore.customers.find((c) => c.customerId === 'MCC-2026-27-000501')!
  );
  assert.equal(pubWithAadhaar.aadhaarMasked, 'XXXX-XXXX-4321');

  const pubSentinel = hydratedStore.sanitizePublicCustomer(
    hydratedStore.customers.find((c) => c.customerId === 'MCC-2026-27-000502')!
  );
  assert.equal(pubSentinel.aadhaarMasked, undefined);
});


