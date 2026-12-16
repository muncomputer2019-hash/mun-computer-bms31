import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store } from '../server/phase03Store';
import { ErpStore } from '../server/erpStore';
import { seedTestFixtures } from '../server/testFixtures';
import { getResolvedFirebaseAdminConfig } from '../server/firebaseAdminDb';
import { performFourLayerLogin } from './testAuthHelper';

async function apiJson<T = any>(
  baseUrl: string,
  method: string,
  urlPath: string,
  headers: Record<string, string> = {},
  body?: unknown
): Promise<{ status: number; headers: Headers; body: T }> {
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
    headers: res.headers,
    body: JSON.parse(text) as T,
  };
}

test('Firebase Config: client & server resolve configuration from firebase-applet-config.json', () => {
  const root = process.cwd();
  const appletCfg = JSON.parse(fs.readFileSync(path.join(root, 'firebase-applet-config.json'), 'utf8')) as {
    projectId: string;
    apiKey: string;
    authDomain: string;
    storageBucket: string;
    firestoreDatabaseId: string;
  };
  const firebaseClientCode = fs.readFileSync(path.join(root, 'frontend/services/firebase.ts'), 'utf8');
  assert.ok(firebaseClientCode.includes("import firebaseAppletConfig from '../../firebase-applet-config.json'"));
  assert.equal(firebaseClientCode.includes('invertible-oarlock-4bcxw'), false);

  const adminCfg = getResolvedFirebaseAdminConfig();
  assert.equal(adminCfg.projectId, appletCfg.projectId);
  assert.equal(adminCfg.storageBucket, appletCfg.storageBucket);
  assert.equal(adminCfg.firestoreDatabaseId, appletCfg.firestoreDatabaseId || '(default)');
});

test('Full-App Cold-Start Auto-Recovery: all ERP, CSC, Finance & Master Settings data survive cold server restart with secrets stripped', async () => {
  // Server 1: starts cold cleanly
  const sec1 = new SecurityStore();
  const p3_1 = new Phase03Store();
  const erp1 = new ErpStore(sec1, p3_1);
  seedTestFixtures({ phase03Store: p3_1, erpStore: erp1 });
  const app1 = createApp(sec1, { enableRateLimit: false, phase03Store: p3_1, erpStore: erp1 });
  const srv1 = http.createServer(app1);
  await new Promise<void>((resolve) => srv1.listen(0, resolve));
  const url1 = `http://127.0.0.1:${(srv1.address() as AddressInfo).port}`;

  let snapshotFromServer1: any;
  let savedCustomerId = '';
  let deletedCustomerId = '';
  let savedServiceId = '';
  let savedAppNo = '';
  let savedCscOrderId = '';
  let savedVoucherNo = '';

  try {
    // 0. Health check confirms cold boot & configured Firebase config
    const appletCfg = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), 'firebase-applet-config.json'), 'utf8')
    ) as { projectId: string };
    const healthRes = await apiJson(url1, 'GET', '/api/health');
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.body.data.firebaseProjectId, appletCfg.projectId);
    assert.equal(healthRes.body.data.runtime.cold, true);
    assert.equal(healthRes.headers.get('x-runtime-cold'), '1');

    // Unauthenticated snapshot request must fail 401
    const unauthSnap = await apiJson(url1, 'GET', '/api/system/runtime-snapshot');
    assert.equal(unauthSnap.status, 401);

    const login1 = await performFourLayerLogin(url1, sec1, 'MC2627110001', '8101352105');
    const headers1 = {
      Cookie: Object.entries(login1.cookies)
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
        .join('; '),
      'X-CSRF-Token': login1.cookies.mun_csrf || '',
    };

    const consents = [
      'DATA_COLLECTION',
      'PRIVACY_POLICY',
      'DOCUMENT_PROCESSING',
      'APPLICATION_SUBMISSION',
      'DIGITAL_COMMUNICATION',
      'RECORD_STORAGE',
      'AUDIT_COMPLIANCE',
    ].map((code) => ({ consentCode: code, accepted: true }));

    // 1. Create two customers (with Aadhaar, then delete one to test tombstone preservation)
    const c1 = await apiJson(url1, 'POST', '/api/erp/customers', headers1, {
      fullName: 'Ruhul Amin',
      mobile: '9832110011',
      village: 'Mamudpur',
      district: 'Murshidabad',
      pinCode: '742406',
      aadhaarNumber: '987654321098',
      consents,
    });
    assert.equal(c1.status, 201);
    savedCustomerId = c1.body.data.customerId;
    assert.equal(c1.headers.get('x-runtime-cold'), '0');
    assert.ok(Number(c1.headers.get('x-runtime-revision')) >= 1);

    const c2 = await apiJson(url1, 'POST', '/api/erp/customers', headers1, {
      fullName: 'Deleted Client',
      mobile: '9832110022',
      village: 'Domkal',
      district: 'Murshidabad',
      pinCode: '742303',
      consents,
    });
    assert.equal(c2.status, 201);
    deletedCustomerId = c2.body.data.customerId;
    const delC2 = await apiJson(url1, 'DELETE', `/api/erp/customers/${deletedCustomerId}`, headers1);
    assert.equal(delC2.status, 200);

    // 2. Create Service & Application & Payment & Expense
    const [catsRes, subsRes] = await Promise.all([
      apiJson(url1, 'GET', '/api/erp/service-categories', headers1),
      apiJson(url1, 'GET', '/api/erp/service-subcategories', headers1),
    ]);
    assert.equal(catsRes.status, 200);
    assert.equal(subsRes.status, 200);
    const cat = catsRes.body.data[0];
    const sub = subsRes.body.data.find((s: any) => s.categoryId === cat.id) ?? subsRes.body.data[0];

    const svcRes = await apiJson(url1, 'POST', '/api/erp/services', headers1, {
      name: 'Urgent Caste Certificate Renewal',
      categoryId: cat.id,
      subcategoryId: sub.id,
      serviceCharge: 250,
      govtFee: 50,
      additionalCharges: 0,
      serviceCost: 20,
      estimatedDurationDays: 5,
    });
    assert.equal(svcRes.status, 201);
    savedServiceId = svcRes.body.data.serviceId;

    const actRes = await apiJson(
      url1,
      'PATCH',
      `/api/erp/services/${savedServiceId}/status`,
      headers1,
      { status: 'Active' }
    );
    assert.equal(actRes.status, 200);

    const appRes = await apiJson(url1, 'POST', '/api/erp/applications', headers1, {
      customerId: savedCustomerId,
      serviceId: savedServiceId,
      submitMode: 'Draft',
      formData: {},
      priority: 'Urgent',
      notes: 'Persisted before container restart',
    });
    assert.equal(appRes.status, 201);
    savedAppNo = appRes.body.data.applicationNo;

    const payRes = await apiJson(url1, 'POST', '/api/erp/payments', headers1, {
      applicationNo: savedAppNo,
      amount: 300,
      paymentMethod: 'Cash',
      remarks: 'Full cash receipt',
    });
    assert.equal(payRes.status, 201);

    const expRes = await apiJson(url1, 'POST', '/api/erp/expenses', headers1, {
      category: 'Office Supplies',
      description: 'PVC Ribbon Purchase',
      counterCode: 'COUNTER-2',
      amount: 180,
    });
    assert.equal(expRes.status, 201);

    // 3. Configure CSC service rate & create CSC Order
    const cscSvcsRes = await apiJson(url1, 'GET', '/api/csc/services', headers1);
    assert.equal(cscSvcsRes.status, 200);
    const cscSvc = cscSvcsRes.body.data[0];
    const rateSet = await apiJson(url1, 'PUT', `/api/csc/services/${cscSvc.id}/rate`, headers1, {
      serviceCharge: 100,
      govtFee: 0,
      unitType: 'Per Application',
      changeReason: 'Initial rate setup',
    });
    assert.equal(rateSet.status, 200);

    const cscOrderRes = await apiJson(url1, 'POST', '/api/csc/orders', headers1, {
      customerName: 'Ruhul Amin',
      mobile: '9832110011',
      items: [{ serviceId: cscSvc.id, quantity: 1 }],
      advancePayment: 100,
      paymentMethod: 'Cash',
    });
    assert.equal(cscOrderRes.status, 201);
    savedCscOrderId = cscOrderRes.body.data.orderId;
    assert.ok(savedCscOrderId);

    // 4. Create Finance Voucher
    const vRes = await apiJson(url1, 'POST', '/api/finance/vouchers', headers1, {
      voucherDate: '2026-11-22',
      narration: 'Toner Refill',
      lines: [
        { accountCode: '6030', debitAmount: 450, creditAmount: 0 },
        { accountCode: '1001', debitAmount: 0, creditAmount: 450 },
      ],
    });
    assert.equal(vRes.status, 201);
    savedVoucherNo = vRes.body.data.voucherNo;
    assert.ok(savedVoucherNo);

    // 5. Update Master Settings Company Profile
    const companyRes = await apiJson(
      url1,
      'PUT',
      '/api/master-settings/company-profile',
      headers1,
      {
        companyName: 'MUN COMPUTER ENTERPRISE HUB',
        addressLine: 'Mamudpur, Domkal, Murshidabad',
        pinCode: '742406',
        mobile: '+918101352105',
      }
    );
    assert.equal(companyRes.status, 200);

    // 6. Pull sanitized runtime snapshot & verify NO secrets leaked
    const snapRes = await apiJson(url1, 'GET', '/api/system/runtime-snapshot', headers1);
    assert.equal(snapRes.status, 200);
    assert.equal(snapRes.body.data.cold, false);
    assert.ok(snapRes.body.data.revision >= 8);
    snapshotFromServer1 = snapRes.body.data.snapshot;

    const snapSerialized = JSON.stringify(snapshotFromServer1);
    assert.equal(snapSerialized.includes('aadhaarEncrypted'), false);
    assert.equal(snapSerialized.includes('passwordHash'), false);
    assert.equal(snapSerialized.includes('totpSecretEncrypted'), false);
    assert.equal(snapSerialized.includes('recoveryCodeHashes'), false);
    assert.equal(snapSerialized.includes('cloudCredentialSealed'), false);
    assert.equal(snapSerialized.includes('encryptedBackupPayloads'), false);
    assert.equal(snapSerialized.includes('encryptedArchiveBlobs'), false);
  } finally {
    await new Promise<void>((resolve) => srv1.close(() => resolve()));
  }

  // Server 2: completely fresh container with empty runtime stores (cold boot)
  const sec2 = new SecurityStore();
  const app2 = createApp(sec2, { enableRateLimit: false });
  const srv2 = http.createServer(app2);
  await new Promise<void>((resolve) => srv2.listen(0, resolve));
  const url2 = `http://127.0.0.1:${(srv2.address() as AddressInfo).port}`;

  try {
    const login2 = await performFourLayerLogin(url2, sec2, 'MC2627110001', '8101352105');
    const headers2 = {
      Cookie: Object.entries(login2.cookies)
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
        .join('; '),
      'X-CSRF-Token': login2.cookies.mun_csrf || '',
    };

    // Confirm Server 2 initially reports cold = true and does NOT have Server 1 data yet
    const statusBefore = await apiJson(url2, 'GET', '/api/system/runtime-status', headers2);
    assert.equal(statusBefore.status, 200);
    assert.equal(statusBefore.body.data.cold, true);
    assert.equal(statusBefore.headers.get('x-runtime-cold'), '1');

    // Auto-restore using snapshot captured from Server 1
    const restoreRes = await apiJson(url2, 'POST', '/api/system/runtime-snapshot/restore', headers2, {
      snapshot: snapshotFromServer1,
      clientRevision: snapshotFromServer1.revision,
    });
    assert.equal(restoreRes.status, 200);
    assert.equal(restoreRes.body.data.restored, true);
    assert.equal(restoreRes.body.data.cold, false);
    assert.equal(restoreRes.headers.get('x-runtime-cold'), '0');

    // Verify ALL modules recovered cleanly
    const custRes = await apiJson(url2, 'GET', `/api/erp/customers/${savedCustomerId}`, headers2);
    assert.equal(custRes.status, 200);
    assert.equal(custRes.body.data.customer.fullName, 'Ruhul Amin');

    // Verify deleted customer stayed deleted (tombstone preserved!)
    const tombCustRes = await apiJson(url2, 'GET', `/api/erp/customers/${deletedCustomerId}`, headers2);
    assert.equal(tombCustRes.status, 404);

    const svcGet = await apiJson(url2, 'GET', '/api/erp/services', headers2);
    assert.ok(svcGet.body.data.some((s: any) => s.serviceId === savedServiceId));

    const appGet = await apiJson(url2, 'GET', `/api/erp/applications/${savedAppNo}`, headers2);
    assert.equal(appGet.status, 200);
    assert.equal(appGet.body.data.application.financialSummary.totalPaid, 300);

    const cscOrdersRes = await apiJson(url2, 'GET', '/api/csc/orders', headers2);
    assert.ok(cscOrdersRes.body.data.some((o: any) => o.orderId === savedCscOrderId));

    const finVouchersRes = await apiJson(url2, 'GET', '/api/finance/vouchers', headers2);
    assert.ok(finVouchersRes.body.data.some((v: any) => v.voucherNo === savedVoucherNo));

    const ovRes = await apiJson(url2, 'GET', '/api/master-settings/overview', headers2);
    assert.equal(ovRes.body.data.companyProfile.companyName, 'MUN COMPUTER ENTERPRISE HUB');

    // Second restore call on warm server MUST NOT overwrite live state
    const secondRestore = await apiJson(url2, 'POST', '/api/system/runtime-snapshot/restore', headers2, {
      snapshot: snapshotFromServer1,
    });
    assert.equal(secondRestore.status, 200);
    assert.equal(secondRestore.body.data.restored, false);
    assert.equal(secondRestore.body.data.reason, 'server_already_warm');
  } finally {
    await new Promise<void>((resolve) => srv2.close(() => resolve()));
  }
});

test('Full-App Cold-Start Purge Guard: purged server refuses stale pre-purge snapshots', async () => {
  const sec = new SecurityStore();
  const app = createApp(sec, { enableRateLimit: false });
  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, resolve));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

  try {
    const login = await performFourLayerLogin(url, sec, 'MC2627110001', '8101352105');
    const headers = {
      Cookie: Object.entries(login.cookies)
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
        .join('; '),
      'X-CSRF-Token': login.cookies.mun_csrf || '',
    };

    const purgeRes = await apiJson(url, 'POST', '/api/v1/security/purge-demo-data', headers, {
      mode: 'demo_only',
      confirmationText: 'CLEAR DEMO DATA',
    });
    assert.equal(purgeRes.status, 200);
    assert.equal(purgeRes.body.data.purged, true);
    assert.ok(purgeRes.body.data.purgedAt);

    // An older snapshot from before purge must be ignored
    const restoreOld = await apiJson(url, 'POST', '/api/system/runtime-snapshot/restore', headers, {
      snapshot: {
        version: 1,
        savedAt: '2020-01-01T00:00:00.000Z',
        erp: { customers: [{ customerId: 'MCC-OLD-01' }] },
      },
    });
    assert.equal(restoreOld.status, 200);
    assert.equal(restoreOld.body.data.restored, false);
    assert.equal(restoreOld.body.data.reason, 'server_recently_purged');
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test('Cold-Server Pre-Request Tracking: X-Runtime-Was-Cold distinguishes unrestored cold writes from restored warm writes', async () => {
  const secCold = new SecurityStore();
  const appCold = createApp(secCold, { enableRateLimit: false });
  const srvCold = http.createServer(appCold);
  await new Promise<void>((resolve) => srvCold.listen(0, resolve));
  const urlCold = `http://127.0.0.1:${(srvCold.address() as AddressInfo).port}`;

  try {
    const login = await performFourLayerLogin(urlCold, secCold, 'MC2627110001', '8101352105');
    const headers = {
      Cookie: Object.entries(login.cookies)
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
        .join('; '),
      'X-CSRF-Token': login.cookies.mun_csrf || '',
    };

    // Unrestored write on cold server flags X-Runtime-Was-Cold: 1 even though response becomes warm (0)
    const firstWrite = await apiJson(urlCold, 'PUT', '/api/master-settings/appearance', headers, {
      theme: 'dark',
    });
    assert.equal(firstWrite.status, 200);
    assert.equal(firstWrite.headers.get('x-runtime-was-cold'), '1');
    assert.equal(firstWrite.headers.get('x-runtime-cold'), '0');

    // Subsequent write on warm server reports X-Runtime-Was-Cold: 0
    const secondWrite = await apiJson(urlCold, 'PUT', '/api/master-settings/appearance', headers, {
      theme: 'light',
    });
    assert.equal(secondWrite.status, 200);
    assert.equal(secondWrite.headers.get('x-runtime-was-cold'), '0');
    assert.equal(secondWrite.headers.get('x-runtime-cold'), '0');
  } finally {
    await new Promise<void>((resolve) => srvCold.close(() => resolve()));
  }
});
