import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { AddressInfo } from 'node:net';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';
import { StoreBundle, buildChunkedBlobOps, pushShardedBundleOps, reconstructChunkedBlobFromDocs, reconstructShardedBundle, validateBatchOpsSizes } from '../server/firestoreRepo';
import { assertValidPdfBuffer, generatePdfBuffer } from '../server/reports/pdfExportService';
import { MAX_REPORT_ARCHIVE_BLOB_BYTES } from '../server/reports/reportStore';
import { FirestorePersistenceError } from '../server/firebaseAdminDb';
import { createTestUser, grantStaffServiceAccess, performFourLayerLogin, seedLegacyTestUser } from './testAuthHelper';

function cookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
}

async function reqJson(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  cookies: Record<string, string> = {}
) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(Object.keys(cookies).length > 0 ? { Cookie: cookieHeader(cookies) } : {}),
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
  return { status: res.status, body: parsed, headers: res.headers };
}

async function reqBinary(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  cookies: Record<string, string> = {}
) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(Object.keys(cookies).length > 0 ? { Cookie: cookieHeader(cookies) } : {}),
      ...(cookies.mun_csrf ? { 'X-CSRF-Token': cookies.mun_csrf } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const arr = Buffer.from(await res.arrayBuffer());
  return { status: res.status, buffer: arr, headers: res.headers };
}

async function withServer(
  fn: (baseUrl: string, store: SecurityStore, bundle: StoreBundle) => Promise<void>
) {
  const store = new SecurityStore();
  const app = createApp(store, {
    enableRateLimit: false,
    enableReportScheduler: false,
    enableBackupScheduler: false,
  });
  const bundle = app.locals.storeBundle as StoreBundle;
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl, store, bundle);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
}

test('1. Customer Data Report (CUST_COMPLETE_LIST) totals, PDF binary validity, row limit guard & role masking', async () => {
  await withServer(async (baseUrl, store, bundle) => {
    const admin = await performFourLayerLogin(baseUrl, store, 'MC2627110001', '8101352105');
    const manager = await performFourLayerLogin(baseUrl, store, 'MC2627110002', 'Manager@2026!');

    // Create sample active customers + application
    const c1 = await reqJson(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Aarav Mondal',
        fatherOrHusbandName: 'Subrata Mondal',
        dob: '1994-03-11',
        gender: 'Male',
        mobile: '+919800112233',
        village: 'Domkal',
        postOffice: 'Domkal',
        policeStation: 'Domkal',
        district: 'Murshidabad',
        pinCode: '742303',
        presentAddress: 'Domkal Main Bazar',
        permanentAddress: 'Domkal Main Bazar',
        sameAsPresent: true,
        consents: { dataPrivacy: true, whatsappSms: true, serviceProcessing: true },
      },
      admin.cookies
    );
    assert.equal(c1.status, 201);

    // Report JSON check for Admin
    const reportRes = await reqJson(
      baseUrl,
      'POST',
      '/api/v1/reports/generate',
      { reportKey: 'CUST_COMPLETE_LIST', filters: {} },
      admin.cookies
    );
    assert.equal(reportRes.status, 200);
    const ds = reportRes.body.data;
    assert.equal(ds.reportKey, 'CUST_COMPLETE_LIST');
    assert.ok(ds.rows.length >= 1);
    assert.ok(Array.isArray(ds.summaryCards) && ds.summaryCards.length === 4);
    assert.equal(ds.totals.customerCount, ds.rows.length);
    assert.equal(typeof ds.totals.appCount, 'number');

    // PDF export + archive code check
    const pdfRes = await reqBinary(
      baseUrl,
      'POST',
      '/api/v1/reports/export/pdf',
      { reportKey: 'CUST_COMPLETE_LIST', filters: {}, saveToArchive: true },
      admin.cookies
    );
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
    assert.ok(pdfRes.headers.get('x-archive-code'), 'Expected X-Archive-Code header');
    assertValidPdfBuffer(pdfRes.buffer, 'CUST_COMPLETE_LIST API export');

    // Verify re-download of archived PDF works cleanly with exact SHA-256 match
    const archiveCode = pdfRes.headers.get('x-archive-code')!;
    const redownload = await reqBinary(
      baseUrl,
      'GET',
      `/api/v1/reports/archives/${encodeURIComponent(archiveCode)}/download`,
      undefined,
      admin.cookies
    );
    assert.equal(redownload.status, 200);
    assert.equal(redownload.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(redownload.buffer, pdfRes.buffer);

    // STAFF only sees own customers and receives masked mobile numbers in CUST_COMPLETE_LIST
    const staffInfo = await createTestUser(baseUrl, admin.cookies, {
      role: 'STAFF',
      fullName: 'Doc Audit Staff',
    });
    const staffObj = store.findUserByUserId(staffInfo.userId)!;
    staffObj.customPermissions['report.view'] = true;
    staffObj.customPermissions['customers.ADD'] = true;
    const staff = await performFourLayerLogin(baseUrl, store, staffInfo.userId, staffInfo.password);
    const staffCust = await reqJson(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Staff Citizen',
        fatherOrHusbandName: 'Staff Parent',
        dob: '1995-07-07',
        gender: 'Female',
        mobile: '+919800445566',
        village: 'Domkal',
        postOffice: 'Domkal',
        policeStation: 'Domkal',
        district: 'Murshidabad',
        pinCode: '742303',
        presentAddress: 'Domkal',
        permanentAddress: 'Domkal',
        sameAsPresent: true,
        consents: { dataPrivacy: true, whatsappSms: true, serviceProcessing: true },
      },
      staff.cookies
    );
    assert.equal(staffCust.status, 201);
    const staffSvc = bundle.erpStore.services[0];
    await grantStaffServiceAccess(baseUrl, admin.cookies, manager.cookies, staffInfo.userId, [staffSvc.serviceId]);
    const staffApp = await reqJson(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: staffCust.body.data.customerId,
        serviceId: staffSvc.serviceId,
        submitMode: 'Draft',
        formData: {},
      },
      staff.cookies
    );
    assert.equal(staffApp.status, 201);
    const staffReport = await reqJson(
      baseUrl,
      'POST',
      '/api/v1/reports/generate',
      { reportKey: 'CUST_COMPLETE_LIST', filters: {} },
      staff.cookies
    );
    assert.equal(staffReport.status, 200);
    assert.ok(
      !staffReport.body.data.rows.some((r: any) => r.fullName === 'Aarav Mondal'),
      'Staff must not see unassigned Admin customers in CUST_COMPLETE_LIST'
    );
    const staffRow = staffReport.body.data.rows.find((r: any) => r.fullName === 'Staff Citizen');
    assert.ok(staffRow, 'Expected Staff Citizen in staff report');
    assert.notEqual(staffRow.mobile, '+919800445566');
    assert.ok(staffRow.mobile === 'Restricted' || /\*+/.test(String(staffRow.mobile)));

    // Pre-existing legacy CUSTOMER blocked from customer data report
    const custInfo = seedLegacyTestUser(store, {
      role: 'CUSTOMER',
      fullName: 'Customer Blocked',
    });
    const customer = await performFourLayerLogin(baseUrl, store, custInfo.userId, custInfo.password);
    const custReport = await reqJson(
      baseUrl,
      'POST',
      '/api/v1/reports/generate',
      { reportKey: 'CUST_COMPLETE_LIST', filters: {} },
      customer.cookies
    );
    assert.equal(custReport.status, 403);

    // Direct PDF generator tests: 120-row multi-page PDF succeeds; exceeding row limit rejects cleanly
    const syntheticRows = Array.from({ length: 120 }, (_, i) => ({
      customerId: `MC-C-${1000 + i}`,
      fullName: `Citizen ${i + 1}`,
      mobile: '+919800000000',
      village: 'Domkal',
      verificationStatus: 'Verified',
      status: 'Active',
      appCount: 1,
      netPaid: 250,
      due: 0,
    }));
    const multiPageDataset = { ...ds, rows: syntheticRows };
    const multiPageBuf = await generatePdfBuffer([multiPageDataset], bundle.phase03Store.companyProfile);
    assertValidPdfBuffer(multiPageBuf, '120-row multi-page customer PDF');

    await assert.rejects(
      () => generatePdfBuffer([multiPageDataset], bundle.phase03Store.companyProfile, { maxRows: 50 }),
      /PDF export row limit exceeded/
    );
    void manager;
  });
});

test('2. ReportStore archive rejects empty, oversized (>3.5 MB), and truncated PDF buffers before writing metadata', async () => {
  await withServer(async (_baseUrl, _store, bundle) => {
    const beforeCount = bundle.reportStore.archives.length;

    assert.throws(
      () =>
        bundle.reportStore.saveToArchive({
          reportKey: 'CUST_COMPLETE_LIST',
          reportTitle: 'Empty Archive',
          category: 'CUSTOMER',
          financialYear: '2026-27',
          exportFormat: 'PDF',
          rowCount: 0,
          filtersSnapshot: {},
          fileBuffer: Buffer.alloc(0),
          passwordProtected: false,
          generatedBy: 'MC2627110001',
          generatedRole: 'ADMIN',
        }),
      /Cannot archive an empty report file/
    );

    assert.throws(
      () =>
        bundle.reportStore.saveToArchive({
          reportKey: 'CUST_COMPLETE_LIST',
          reportTitle: 'Corrupt Truncated PDF',
          category: 'CUSTOMER',
          financialYear: '2026-27',
          exportFormat: 'PDF',
          rowCount: 1,
          filtersSnapshot: {},
          fileBuffer: Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n', 'ascii'),
          passwordProtected: false,
          generatedBy: 'MC2627110001',
          generatedRole: 'ADMIN',
        }),
      /missing %%EOF trailer/
    );

    const oversizedBuf = Buffer.alloc(MAX_REPORT_ARCHIVE_BLOB_BYTES + 1024, 0x41);
    assert.throws(
      () =>
        bundle.reportStore.saveToArchive({
          reportKey: 'CUST_COMPLETE_LIST',
          reportTitle: 'Oversized Archive',
          category: 'CUSTOMER',
          financialYear: '2026-27',
          exportFormat: 'XLSX',
          rowCount: 1,
          filtersSnapshot: {},
          fileBuffer: oversizedBuf,
          passwordProtected: false,
          generatedBy: 'MC2627110001',
          generatedRole: 'ADMIN',
        }),
      /exceeds maximum allowed Firestore archive size/
    );

    assert.equal(
      bundle.reportStore.archives.length,
      beforeCount,
      'Rejected archive attempts must not write partial metadata'
    );
  });
});

test('3. Firestore chunking, batch pre-validation, checksum & ordering checks detect corruption cleanly', async () => {
  // 3a. Upfront batch size check fails BEFORE writing if any doc exceeds 900 KB
  assert.throws(
    () =>
      validateBatchOpsSizes([
        { collection: 'erp_customers', id: 'OK_1', data: { name: 'Valid' } },
        { collection: 'erp_customers', id: 'TOO_BIG', data: { junk: 'X'.repeat(920_000) } },
      ]),
    (err: unknown) =>
      err instanceof FirestorePersistenceError && err.code === 'STORAGE_NOT_ENABLED' && err.statusCode === 503
  );

  // 3b. Chunked blob round-trip & missing/order/checksum failure tests
  const samplePayload = JSON.stringify({
    encryptedData: crypto.randomBytes(3200).toString('base64'),
  });
  const ops = buildChunkedBlobOps({
    parentCollection: 'reportArchiveBlobs',
    chunkCollection: 'reportArchiveBlobChunks',
    parentId: 'ARC-TEST-001',
    idFieldName: 'storageFileName',
    blobFieldName: 'encryptedBlob',
    rawKey: 'ARC-TEST-001.enc.bin',
    payload: samplePayload,
    shardBytes: 900,
  });
  assert.ok(ops.length >= 4, 'Expected multiple chunk ops + manifest op');

  const manifestOp = ops[ops.length - 1];
  const chunkMap = new Map<string, Record<string, unknown>>(
    ops.slice(0, -1).map((o) => [o.id, { ...o.data }])
  );

  const restored = reconstructChunkedBlobFromDocs({
    parentCollection: 'reportArchiveBlobs',
    parentId: 'ARC-TEST-001',
    manifest: manifestOp.data,
    blobFieldName: 'encryptedBlob',
    chunkDocsById: chunkMap,
  });
  assert.equal(restored, samplePayload);

  // Missing chunk throws FIRESTORE_CHUNK_MISSING
  const missingMap = new Map(chunkMap);
  const firstChunkId = (manifestOp.data.chunkIds as string[])[0];
  missingMap.delete(firstChunkId);
  assert.throws(
    () =>
      reconstructChunkedBlobFromDocs({
        parentCollection: 'reportArchiveBlobs',
        parentId: 'ARC-TEST-001',
        manifest: manifestOp.data,
        blobFieldName: 'encryptedBlob',
        chunkDocsById: missingMap,
      }),
    (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'FIRESTORE_CHUNK_MISSING'
  );

  // Out-of-order chunkIndex throws FIRESTORE_CHUNK_ORDER_INVALID
  const orderBadMap = new Map(
    Array.from(chunkMap.entries()).map(([k, v]) => [k, { ...v }])
  );
  orderBadMap.get(firstChunkId)!.chunkIndex = 99;
  assert.throws(
    () =>
      reconstructChunkedBlobFromDocs({
        parentCollection: 'reportArchiveBlobs',
        parentId: 'ARC-TEST-001',
        manifest: manifestOp.data,
        blobFieldName: 'encryptedBlob',
        chunkDocsById: orderBadMap,
      }),
    (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'FIRESTORE_CHUNK_ORDER_INVALID'
  );

  // Corrupted chunk data throws FIRESTORE_CHUNK_CORRUPT
  const corruptMap = new Map(
    Array.from(chunkMap.entries()).map(([k, v]) => [k, { ...v }])
  );
  const origStr = String(corruptMap.get(firstChunkId)!.chunkData);
  corruptMap.get(firstChunkId)!.chunkData = (origStr[0] === 'A' ? 'B' : 'A') + origStr.slice(1);
  assert.throws(
    () =>
      reconstructChunkedBlobFromDocs({
        parentCollection: 'reportArchiveBlobs',
        parentId: 'ARC-TEST-001',
        manifest: manifestOp.data,
        blobFieldName: 'encryptedBlob',
        chunkDocsById: corruptMap,
      }),
    (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'FIRESTORE_CHUNK_CORRUPT'
  );

  // Exceeding 4.5 MB chunk cap fails cleanly with STORAGE_NOT_ENABLED
  assert.throws(
    () =>
      buildChunkedBlobOps({
        parentCollection: 'reportArchiveBlobs',
        chunkCollection: 'reportArchiveBlobChunks',
        parentId: 'ARC-TOO-LARGE',
        idFieldName: 'storageFileName',
        blobFieldName: 'encryptedBlob',
        rawKey: 'ARC-TOO-LARGE.enc.bin',
        payload: 'A'.repeat(4_600_000),
      }),
    (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'STORAGE_NOT_ENABLED'
  );

  // 3c. Sharded bundle reconstruction verifies missing/corrupt shard never skips silently
  const shardOps: Array<{ collection: string; id: string; data?: Record<string, unknown>; delete?: boolean }> = [];
  const bigObject = { payload: 'Z'.repeat(30_000) };
  pushShardedBundleOps(shardOps, {
    manifestCollection: 'erpDomain',
    manifestId: 'state',
    shardCollection: 'erpShards',
    bundle: {
      items: [{ id: 1 }, { id: 2 }],
      bigObject,
    },
  });
  const shardManifest = shardOps[shardOps.length - 1].data!;
  const shards = shardOps.slice(0, -1).map((o) => ({ id: o.id, data: { ...(o.data || {}) } }));
  const rebuilt = reconstructShardedBundle(undefined, shardManifest, shards);
  assert.equal((rebuilt.items as any[]).length, 2);
  assert.deepEqual(rebuilt.bigObject, bigObject);

  // Remove one shard -> throws FIRESTORE_CHUNK_MISSING
  assert.throws(
    () => reconstructShardedBundle(undefined, shardManifest, shards.slice(1)),
    (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'FIRESTORE_CHUNK_MISSING'
  );
});

test('4. Disabled Firebase Storage returns explicit 503 STORAGE_NOT_ENABLED on inline base64 uploads without partial writes', async () => {
  await withServer(async (baseUrl, store, bundle) => {
    const admin = await performFourLayerLogin(baseUrl, store, 'MC2627110001', '8101352105');

    // Create customer + application
    const cRes = await reqJson(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Storage Test Citizen',
        fatherOrHusbandName: 'Test Parent',
        dob: '1992-05-05',
        gender: 'Female',
        mobile: '+919800223344',
        village: 'Domkal',
        postOffice: 'Domkal',
        policeStation: 'Domkal',
        district: 'Murshidabad',
        pinCode: '742303',
        presentAddress: 'Domkal',
        permanentAddress: 'Domkal',
        sameAsPresent: true,
        consents: { dataPrivacy: true, whatsappSms: true, serviceProcessing: true },
      },
      admin.cookies
    );
    assert.equal(cRes.status, 201);

    const svc = bundle.erpStore.services[0];
    const appRes = await reqJson(
      baseUrl,
      'POST',
      '/api/erp/applications',
      {
        customerId: cRes.body.data.customerId,
        serviceId: svc.serviceId,
        submitMode: 'Draft',
        formData: {},
      },
      admin.cookies
    );
    assert.equal(appRes.status, 201);
    const appNo = appRes.body.data.applicationNo;

    const beforeErpDocs = bundle.phase03Store.uploadedDocuments.length;
    const erpUpload = await reqJson(
      baseUrl,
      'POST',
      `/api/erp/applications/${encodeURIComponent(appNo)}/documents`,
      {
        docKey: 'aadhaar_copy',
        category: 'KYC',
        originalName: 'aadhaar.pdf',
        mimeType: 'application/pdf',
        contentBase64: 'JVBERi0xLjcK',
      },
      admin.cookies
    );
    assert.equal(erpUpload.status, 503);
    assert.equal(erpUpload.body.data.code, 'STORAGE_NOT_ENABLED');
    assert.equal(bundle.phase03Store.uploadedDocuments.length, beforeErpDocs);

    const beforeCscDocs = bundle.cscStore.documents.length;
    const cscUpload = await reqJson(
      baseUrl,
      'POST',
      '/api/csc/documents',
      {
        customerId: cRes.body.data.customerId,
        docName: 'PAN Card.pdf',
        category: 'IDENTITY',
        mimeType: 'application/pdf',
        contentBase64: 'JVBERi0xLjcK',
      },
      admin.cookies
    );
    assert.equal(cscUpload.status, 503);
    assert.equal(cscUpload.body.data.code, 'STORAGE_NOT_ENABLED');
    assert.equal(bundle.cscStore.documents.length, beforeCscDocs);
  });
});

test('5. Financial report archive RBAC across all 6 roles & appointment slip PDF validation', async () => {
  await withServer(async (baseUrl, store, bundle) => {
    const admin = await performFourLayerLogin(baseUrl, store, 'MC2627110001', '8101352105');
    const manager = await performFourLayerLogin(baseUrl, store, 'MC2627110002', 'Manager@2026!');

    const staffUser = await createTestUser(baseUrl, admin.cookies, { role: 'STAFF', fullName: 'RBAC Staff' });
    const empUser = seedLegacyTestUser(store, { role: 'EMPLOYEE', fullName: 'RBAC Employee' });
    const auditorUser = seedLegacyTestUser(store, { role: 'AUDITOR', fullName: 'RBAC Auditor' });
    const custUser = seedLegacyTestUser(store, { role: 'CUSTOMER', fullName: 'RBAC Customer' });

    const staff = await performFourLayerLogin(baseUrl, store, staffUser.userId, staffUser.password);
    const employee = await performFourLayerLogin(baseUrl, store, empUser.userId, empUser.password);
    const auditor = await performFourLayerLogin(baseUrl, store, auditorUser.userId, auditorUser.password);
    const customer = await performFourLayerLogin(baseUrl, store, custUser.userId, custUser.password);

    // Grant staff report.archive.view & report.view for RBAC test
    const srv = bundle.erpStore.services[0];
    if (srv) {
      await grantStaffServiceAccess(baseUrl, admin.cookies, manager.cookies, staffUser.userId, [srv.serviceId]);
    }
    const staffObj = store.findUserByUserId(staffUser.userId)!;
    staffObj.customPermissions['report.archive.view'] = true;
    staffObj.customPermissions['report.view'] = true;
    staffObj.customPermissions['report.print'] = true;

    // Strip finance_engine.VIEW from Auditor copy so we verify archive-level financial guard independently
    const auditorObj = store.findUserByUserId(auditorUser.userId)!;
    auditorObj.customPermissions['finance_engine.VIEW'] = false;

    // Admin creates both a financial archive and a customer archive
    const finPdf = await reqBinary(
      baseUrl,
      'POST',
      '/api/v1/reports/export/pdf',
      { reportKey: 'FIN_PNL_STATEMENT', filters: {}, saveToArchive: true },
      admin.cookies
    );
    assert.equal(finPdf.status, 200);
    const finCode = finPdf.headers.get('x-archive-code')!;
    assertValidPdfBuffer(finPdf.buffer, 'FIN_PNL_STATEMENT PDF');

    const custPdf = await reqBinary(
      baseUrl,
      'POST',
      '/api/v1/reports/export/pdf',
      { reportKey: 'CUST_COMPLETE_LIST', filters: {}, saveToArchive: true },
      admin.cookies
    );
    assert.equal(custPdf.status, 200);
    const custCode = custPdf.headers.get('x-archive-code')!;

    // Manager (default has finance_engine.VIEW? Let's test both financial download and non-admin isolation)
    // Remove finance_engine.VIEW from Manager for deterministic check
    const mgrObj = store.findUserByUserId('MC2627110002')!;
    mgrObj.customPermissions['finance_engine.VIEW'] = false;

    for (const actorSession of [manager, staff, employee, auditor, customer]) {
      const dlFin = await reqJson(
        baseUrl,
        'GET',
        `/api/v1/reports/archives/${encodeURIComponent(finCode)}/download`,
        undefined,
        actorSession.cookies
      );
      assert.equal(
        dlFin.status,
        403,
        `Expected 403 for ${actorSession.user.role} downloading financial archive`
      );

      const reprintFin = await reqJson(
        baseUrl,
        'POST',
        `/api/v1/reports/archives/${encodeURIComponent(finCode)}/reprint`,
        {},
        actorSession.cookies
      );
      assert.equal(
        reprintFin.status,
        403,
        `Expected 403 for ${actorSession.user.role} reprinting financial archive`
      );
    }

    // Staff cannot download Admin's non-financial archive either (owner isolation)
    const staffDownloadAdminCust = await reqJson(
      baseUrl,
      'GET',
      `/api/v1/reports/archives/${encodeURIComponent(custCode)}/download`,
      undefined,
      staff.cookies
    );
    assert.equal(staffDownloadAdminCust.status, 403);

    // Admin sees & downloads financial archive
    const adminList = await reqJson(baseUrl, 'GET', '/api/v1/reports/archives', undefined, admin.cookies);
    assert.equal(adminList.status, 200);
    assert.ok(adminList.body.data.some((a: any) => a.archiveCode === finCode));

    // Appointment confirmation slip PDF test via booked appointment
    const appt = bundle.erpStore.appointments[0];
    if (appt) {
      const slipRes = await reqBinary(
        baseUrl,
        'GET',
        `/api/appointments/${encodeURIComponent(appt.appointmentId)}/slip.pdf`,
        undefined,
        admin.cookies
      );
      assert.equal(slipRes.status, 200);
      assertValidPdfBuffer(slipRes.buffer, 'Appointment slip PDF');
    }
  });
});
