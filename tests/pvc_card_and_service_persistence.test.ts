import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import QRCode from 'qrcode';
import { createApp } from '../server/app';
import { ErpStore } from '../server/erpStore';
import { Phase03Store } from '../server/phase03Store';
import { SecurityStore } from '../server/securityStore';
import { seedTestFixtures } from '../server/testFixtures';
import { performFourLayerLogin } from './testAuthHelper';
import {
  buildCustomerCardData,
  buildCustomerQrPayload,
  CR80_EXPORT_HEIGHT_PX,
  CR80_EXPORT_SCALE,
  CR80_EXPORT_WIDTH_PX,
  CR80_HEIGHT_MM,
  CR80_WIDTH_MM,
  getCustomerIdCardFilename,
} from '../frontend/components/CustomerIdCard';
import {
  buildCustomerServiceNotesSummary,
  computeFormDataForSelection,
} from '../frontend/pages/erp/ApplicationCreateWizard';
import { DynamicFormFieldDef, ErpCustomerItem } from '../frontend/modules/types';
import { isSafeRemotePhotoUrl, resolveCustomerPhotoCandidate } from '../frontend/utils/customerValidation';
import { optionalTimestampToIso } from '../frontend/services/firebase';
import {
  mapFirestoreServiceDoc,
  stripUndefinedDeep,
} from '../frontend/services/servicesFirestore';

async function apiJson<T = Record<string, unknown>>(
  baseUrl: string,
  method: string,
  urlPath: string,
  headers: Record<string, string> = {},
  body?: unknown
): Promise<{ status: number; body: T }> {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: JSON.parse(text) as T,
  };
}

test('CR80 Customer PVC Card specifications match 85.60mm x 53.98mm and >= 3x high-DPI PNG', async () => {
  assert.equal(CR80_WIDTH_MM, 85.6);
  assert.equal(CR80_HEIGHT_MM, 53.98);
  assert.ok(CR80_EXPORT_SCALE >= 3, 'Export scale must be >= 3x for sharp PVC print');
  assert.ok(CR80_EXPORT_WIDTH_PX >= 1011, 'Export canvas width must satisfy high-DPI CR80 resolution');
  assert.ok(CR80_EXPORT_HEIGHT_PX >= 638, 'Export canvas height must satisfy high-DPI CR80 resolution');

  const aspectDiff = Math.abs(
    CR80_EXPORT_WIDTH_PX / CR80_EXPORT_HEIGHT_PX - CR80_WIDTH_MM / CR80_HEIGHT_MM
  );
  assert.ok(aspectDiff < 0.01, `Export pixel aspect ratio must match CR80 physical proportions (diff=${aspectDiff})`);

  const card = buildCustomerCardData({
    customerId: 'MCC-2026-27-000105',
    fullName: 'Ayan Mondal',
    mobile: '9876543210',
    village: 'Berhampore',
    district: 'Murshidabad',
    pinCode: '742101',
    verificationStatus: 'Verified',
  });

  assert.equal(card.customerId, 'MCC-2026-27-000105');
  assert.equal(card.referenceNo, 'MCR-2026-27-000105');
  assert.equal(getCustomerIdCardFilename(card.customerId), 'MCC-Card-MCC-2026-27-000105.png');

  const qrPayload = buildCustomerQrPayload(card);
  assert.match(qrPayload, /^https?:\/\//);
  assert.match(qrPayload, /\?verifyCustomer=MCC-2026-27-000105/);
  const qrDataUrl = await QRCode.toDataURL(qrPayload, {
    width: 240,
    margin: 1,
    errorCorrectionLevel: 'H',
  });
  assert.ok(qrDataUrl.startsWith('data:image/png;base64,'), 'QR code must encode cleanly to PNG data URL');
});

test('stripUndefinedDeep and optionalTimestampToIso prevent silent write failures and pending-snapshot reverts', () => {
  const dirty = {
    fieldKey: 'card_type',
    label: 'Card Type',
    fieldType: 'dropdown',
    options: ['PVC Glossy', undefined, 'PVC Matte'],
    description: undefined,
    nested: { a: 1, b: undefined },
  };
  const clean = stripUndefinedDeep(dirty) as Record<string, unknown>;
  assert.equal('description' in clean, false);
  assert.deepEqual(clean.options, ['PVC Glossy', 'PVC Matte']);
  assert.deepEqual(clean.nested, { a: 1 });

  assert.equal(optionalTimestampToIso(null), null);
  assert.equal(optionalTimestampToIso(undefined), null);
  assert.equal(optionalTimestampToIso(''), null);

  // Pending Firestore snapshot without resolved serverTimestamp must yield empty updatedAt
  // so Date.parse(updatedAt) || 0 = 0 and never overwrites a confirmed API save.
  const mappedPending = mapFirestoreServiceDoc('SRV-TEST-001', {
    serviceId: 'SRV-TEST-001',
    serviceCode: 'SRV-TEST-001',
    name: 'Test Service',
    updatedAt: null,
    createdAt: null,
  });
  assert.equal(mappedPending.updatedAt, '');
  assert.equal(Date.parse(mappedPending.updatedAt || '') || 0, 0);
});

test('Service Options (Dynamic Form, Pricing, Docs, SLA, Automation) persist without revert', async () => {
  const store = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(store, phase03Store);
  seedTestFixtures({ phase03Store, erpStore });

  const app = createApp(store, {
    phase03Store,
    erpStore,
    enableRateLimit: false,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const login = await performFourLayerLogin(baseUrl, store, 'MC2627110001', '8101352105');
    const authHeaders = {
      Cookie: Object.entries(login.cookies)
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
        .join('; '),
      'X-CSRF-Token': login.cookies.mun_csrf || '',
    };

    assert.ok(erpStore.services.length > 0);
    const targetSvc = erpStore.services[0];

    // 1. Update Pricing, Details, Required Docs, SLA, Automation
    const updateRes = await apiJson<{
      success: boolean;
      data: {
        totalCustomerCharge: number;
        profitAmount: number;
        requiredDocuments: unknown[];
        sla: { expectedDays: number };
        automationRules: unknown[];
      };
    }>(baseUrl, 'PUT', `/api/erp/services/${encodeURIComponent(targetSvc.serviceId)}`, authHeaders, {
      name: `${targetSvc.name} Updated`,
      serviceCharge: 180,
      govtFee: 50,
      additionalCharges: 20,
      serviceCost: 40,
      requiredDocuments: [
        {
          docKey: 'aadhaar_copy',
          label: 'Aadhaar Card Copy',
          category: 'Identity Proof',
          required: true,
          allowMultiple: false,
          allowedFormats: ['PDF', 'JPG'],
          maxSizeMb: 5,
          instructions: 'Clear scan',
          enabled: true,
        },
      ],
      sla: {
        processingMode: 'RANGE',
        expectedDays: 4,
        minDays: 2,
        maxDays: 6,
        dayType: 'WORKING',
        excludeHolidays: true,
        startEvent: 'ON_SUBMIT',
        pauseOnStatuses: ['Pending Customer'],
        warningThresholdPct: 80,
        breachThresholdHours: 96,
        escalateToManagerAtWarning: true,
        escalateToAdminAtBreach: true,
      },
      automationRules: [
        {
          id: 'AUTO-PERSIST-1',
          name: 'Auto Notify Customer',
          trigger: 'APPLICATION_SUBMITTED',
          conditionStatus: 'ANY',
          actionType: 'GENERATE_NOTIFICATION',
          actionParam: 'SMS_ALERT',
          enabled: true,
          versionNo: 1,
          executionCount: 0,
        },
      ],
    });

    assert.equal(updateRes.status, 200);
    assert.equal(updateRes.body.data.totalCustomerCharge, 250);
    assert.equal(updateRes.body.data.profitAmount, 160);
    assert.equal(updateRes.body.data.requiredDocuments.length, 1);
    assert.equal(updateRes.body.data.sla.expectedDays, 4);
    assert.equal(updateRes.body.data.automationRules.length, 1);

    // 2. Publish Dynamic Form Version with dropdown/radio options and confirm no undefined keys
    const formRes = await apiJson<{
      success: boolean;
      data: {
        currentFormVersion: number;
        formVersions: Array<{
          fields: Array<{ fieldKey: string; options?: string[]; [key: string]: unknown }>;
        }>;
      };
    }>(
      baseUrl,
      'POST',
      `/api/erp/services/${encodeURIComponent(targetSvc.serviceId)}/form-versions`,
      authHeaders,
      {
        fields: [
          {
            fieldKey: 'delivery_mode',
            label: 'Delivery Mode',
            fieldType: 'dropdown',
            required: true,
            displayOrder: 1,
            options: ['Counter Pickup', 'WhatsApp PDF', 'Speed Post'],
            enabled: true,
          },
          {
            fieldKey: 'remarks',
            label: 'Remarks',
            fieldType: 'short_text',
            required: false,
            displayOrder: 2,
            enabled: true,
          },
        ],
      }
    );

    assert.equal(formRes.status, 201);
    const savedVersion = formRes.body.data.formVersions.at(-1);
    assert.ok(savedVersion);
    assert.equal(savedVersion.fields[0].fieldKey, 'delivery_mode');
    assert.deepEqual(savedVersion.fields[0].options, ['Counter Pickup', 'WhatsApp PDF', 'Speed Post']);
    assert.equal('options' in savedVersion.fields[1], false);

    // 3. Re-read from GET /api/erp/services to confirm persistence without reversion
    const listRes = await apiJson<{
      success: boolean;
      data: Array<{
        serviceId: string;
        totalCustomerCharge: number;
        currentFormVersion: number;
        formVersions: Array<{ fields: Array<{ options?: string[] }> }>;
      }>;
    }>(baseUrl, 'GET', '/api/erp/services', authHeaders);

    assert.equal(listRes.status, 200);
    const reloaded = listRes.body.data.find((s) => s.serviceId === targetSvc.serviceId);
    assert.ok(reloaded, 'Updated service must remain in service catalog list');
    assert.equal(reloaded.totalCustomerCharge, 250);
    assert.equal(reloaded.currentFormVersion, formRes.body.data.currentFormVersion);
    assert.deepEqual(reloaded.formVersions.at(-1)?.fields[0].options, [
      'Counter Pickup',
      'WhatsApp PDF',
      'Speed Post',
    ]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Customer photo aliases, A4 left-aligned CR80 print CSS, and image proxy security checks pass', async () => {
  for (const field of ['photoDownloadURL', 'photoUrl', 'avatarUrl', 'profilePhoto', 'photo', 'image', 'avatar'] as const) {
    const sampleUrl = `https://firebasestorage.googleapis.com/v0/b/demo.appspot.com/o/${field}.jpg?alt=media`;
    const card = buildCustomerCardData({
      customerId: 'MCC-2026-27-000201',
      fullName: 'Riya Khatun',
      mobile: '9876543211',
      [field]: sampleUrl,
    });
    assert.equal(card.photoUrl, sampleUrl, `Expected ${field} to resolve cleanly into card.photoUrl`);
  }

  assert.equal(isSafeRemotePhotoUrl('javascript:alert(1)'), false);
  assert.equal(isSafeRemotePhotoUrl('data:image/svg+xml;base64,PHN2Zz4='), false);
  assert.equal(isSafeRemotePhotoUrl('data:image/jpeg;base64,/9j/4AAQSkZJRg=='), true);
  assert.equal(resolveCustomerPhotoCandidate({ avatar: 'https://example.com/a.jpg' }), 'https://example.com/a.jpg');

  const cssContent = fs.readFileSync(path.resolve(process.cwd(), 'frontend/css/theme.css'), 'utf8');
  assert.match(cssContent, /#mun-cr80-print-portal\s*\{[\s\S]*justify-content:\s*flex-start\s*!important/);
  assert.match(cssContent, /#mun-cr80-print-portal\s*\{[\s\S]*align-items:\s*flex-start\s*!important/);
  assert.match(cssContent, /\.mun-cr80-card-sheet\s*\{[\s\S]*width:\s*85\.60mm\s*!important[\s\S]*height:\s*53\.98mm\s*!important/);

  const cardComponent = fs.readFileSync(
    path.resolve(process.cwd(), 'frontend/components/CustomerIdCard.tsx'),
    'utf8'
  );
  assert.match(cardComponent, /@page\s*\{\s*size:\s*A4 portrait;\s*margin:\s*10mm;\s*\}/);
  assert.match(cardComponent, /crossOrigin="anonymous"/);
  assert.match(cardComponent, /onError=\{.*setPhotoFailed\(true\)/);

  // Proxy route rejects non-Firebase hosts to prevent SSRF
  const store = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(store, phase03Store);
  seedTestFixtures({ phase03Store, erpStore });
  const app = createApp(store, { phase03Store, erpStore, enableRateLimit: false });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const login = await performFourLayerLogin(baseUrl, store, 'MC2627110001', '8101352105');
    const authHeaders = {
      Cookie: Object.entries(login.cookies)
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
        .join('; '),
    };
    const ssrfRes = await fetch(
      `${baseUrl}/api/erp/storage/proxy-image?url=${encodeURIComponent('http://127.0.0.1:3000/secret')}`,
      { headers: authHeaders }
    );
    assert.equal(ssrfRes.status, 403);
    const ssrfBody = (await ssrfRes.json()) as { success?: boolean; message?: string };
    assert.equal(ssrfBody.success, false);
    assert.match(String(ssrfBody.message || ''), /forbidden|allowed/i);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('ApplicationCreateWizard auto-populates customer fields without clobbering manual edits and persists cleanly', async () => {
  const defaultFields: DynamicFormFieldDef[] = [
    { fieldKey: 'applicant_name', label: 'Applicant Full Name', fieldType: 'short_text', required: true, displayOrder: 1, enabled: true },
    { fieldKey: 'applicant_mobile', label: 'Mobile Number', fieldType: 'mobile', required: true, displayOrder: 2, enabled: true },
    { fieldKey: 'service_notes', label: 'Service Request Notes / Details', fieldType: 'long_text', required: false, displayOrder: 3, enabled: true },
  ];

  const makeCustomer = (overrides: Partial<ErpCustomerItem>): ErpCustomerItem => ({
    id: 1,
    customerId: 'MCC-2026-27-000002',
    referenceNo: 'MCR-2026-27-000002',
    fullName: 'MAMUN REJA',
    fatherOrHusbandName: '',
    dob: '',
    gender: 'Male',
    mobile: '9876543210',
    whatsapp: '9876543210',
    email: '',
    village: 'MMAUDPUR JUGINDA DOMKAL MSD WB',
    postOffice: '',
    policeStation: '',
    district: 'Murshidabad',
    pinCode: '',
    presentAddress: 'MMAUDPUR JUGINDA DOMKAL MSD WB',
    permanentAddress: 'MMAUDPUR JUGINDA DOMKAL MSD WB',
    sameAsPresent: true,
    segment: 'Regular',
    crmTag: 'New',
    status: 'Active',
    verificationStatus: 'Unverified',
    mobileOtpVerifiedAt: null,
    consents: [],
    consentHistory: [],
    contactHistory: [],
    notesAndFollowUps: [],
    deletedAt: null,
    createdAt: new Date().toISOString(),
    ...overrides,
  });

  const custA = makeCustomer({});
  const custB = makeCustomer({
    id: 2,
    customerId: 'MCC-2026-27-000009',
    referenceNo: 'MCR-2026-27-000009',
    fullName: 'SAHINA PARVIN',
    mobile: '9123456789',
    presentAddress: 'BERHAMPORE',
    village: 'BERHAMPORE',
    district: 'Murshidabad',
    notesAndFollowUps: [{ id: 1, type: 'INTERNAL_NOTE', text: 'Urgent Aadhaar update', authorUserId: 'MC2627110001', createdAt: '' }],
  });

  const summaryA = buildCustomerServiceNotesSummary(custA);
  assert.equal(summaryA, 'Customer ID: MCC-2026-27-000002 | Address: MMAUDPUR JUGINDA DOMKAL MSD WB, Murshidabad');

  // 1. Selecting Customer A auto-populates all 3 fields
  const editedKeys = new Set<string>();
  const initialFilled = computeFormDataForSelection({
    fields: defaultFields,
    customer: custA,
    prevFormData: {},
    isServiceChange: true,
    isCustomerChange: true,
    manuallyEditedKeys: editedKeys,
  });
  assert.equal(initialFilled.applicant_name, 'MAMUN REJA');
  assert.equal(initialFilled.applicant_mobile, '9876543210');
  assert.equal(initialFilled.service_notes, summaryA);

  // 2. Manual edit while typing inside Service Request Notes is preserved across same-customer re-syncs
  editedKeys.add('service_notes');
  const afterManualEdit = {
    ...initialFilled,
    service_notes: `${summaryA} — Need laminated urgent copy`,
  };
  const afterSnapshotRefresh = computeFormDataForSelection({
    fields: defaultFields,
    customer: { ...custA },
    prevFormData: afterManualEdit,
    isServiceChange: false,
    isCustomerChange: false,
    manuallyEditedKeys: editedKeys,
  });
  assert.equal(afterSnapshotRefresh.service_notes, `${summaryA} — Need laminated urgent copy`);

  // 3. Selecting a DIFFERENT customer updates all 3 fields immediately
  editedKeys.delete('applicant_name');
  editedKeys.delete('applicant_mobile');
  editedKeys.delete('service_notes');
  const switchedToB = computeFormDataForSelection({
    fields: defaultFields,
    customer: custB,
    prevFormData: afterSnapshotRefresh,
    isServiceChange: false,
    isCustomerChange: true,
    manuallyEditedKeys: editedKeys,
  });
  assert.equal(switchedToB.applicant_name, 'SAHINA PARVIN');
  assert.equal(switchedToB.applicant_mobile, '9123456789');
  assert.match(String(switchedToB.service_notes), /Customer ID: MCC-2026-27-000009/);
  assert.match(String(switchedToB.service_notes), /Urgent Aadhaar update/);

  // 4. Persisting pre-filled application payload retains formData & Ref No / Application No
  const store = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(store, phase03Store);
  seedTestFixtures({ phase03Store, erpStore });
  const app = createApp(store, { phase03Store, erpStore, enableRateLimit: false });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const login = await performFourLayerLogin(baseUrl, store, 'MC2627110001', '8101352105');
    const authHeaders = {
      Cookie: Object.entries(login.cookies)
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
        .join('; '),
      'X-CSRF-Token': login.cookies.mun_csrf || '',
    };
    const targetCustomer = erpStore.customers[0];
    const targetService = erpStore.services[0];
    assert.ok(targetCustomer && targetService);
    targetService.serviceCharge = 250;
    targetService.totalCustomerCharge = 250;
    targetService.customerCharge = 250;

    const prefilled = computeFormDataForSelection({
      fields: targetService.formVersions[0].fields,
      customer: targetCustomer as unknown as ErpCustomerItem,
      prevFormData: {},
      isServiceChange: true,
      isCustomerChange: true,
      manuallyEditedKeys: new Set(),
    });

    const createRes = await apiJson<{
      success: boolean;
      data: {
        applicationNo: string;
        formData: Record<string, unknown>;
        payments: Array<{ receiptNo: string }>;
      };
    }>(baseUrl, 'POST', '/api/erp/applications', authHeaders, {
      customerId: targetCustomer.customerId,
      serviceId: targetService.serviceId,
      submitMode: 'Draft',
      formData: prefilled,
      initialDocuments: [],
      initialPayment: { amount: 50, paymentMethod: 'Cash' },
    });

    assert.equal(createRes.status, 201);
    const createdNo = createRes.body.data.applicationNo;
    assert.ok(createdNo.startsWith('MCA-'));
    assert.equal(createRes.body.data.formData.applicant_name, targetCustomer.fullName);
    assert.equal(createRes.body.data.formData.applicant_mobile, targetCustomer.mobile);
    assert.ok(String(createRes.body.data.formData.service_notes || '').includes(targetCustomer.customerId));
    assert.ok(createRes.body.data.payments[0]?.receiptNo?.startsWith('MCR-'));

    const detailRes = await apiJson<{
      success: boolean;
      data: {
        application: {
          applicationNo: string;
          formData: Record<string, unknown>;
          payments: Array<{ receiptNo: string }>;
        };
      };
    }>(baseUrl, 'GET', `/api/erp/applications/${encodeURIComponent(createdNo)}`, authHeaders);
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.body.data.application.applicationNo, createdNo);
    assert.equal(detailRes.body.data.application.formData.applicant_name, targetCustomer.fullName);
    assert.equal(detailRes.body.data.application.formData.applicant_mobile, targetCustomer.mobile);
    assert.equal(
      detailRes.body.data.application.payments[0]?.receiptNo,
      createRes.body.data.payments[0]?.receiptNo
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
