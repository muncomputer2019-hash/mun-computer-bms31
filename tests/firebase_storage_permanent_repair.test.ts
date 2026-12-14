import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store } from '../server/phase03Store';
import { ErpStore } from '../server/erpStore';
import { seedTestFixtures } from '../server/testFixtures';
import {
  buildAdminCustomerRecord,
  checkFirebaseConnectionHealth,
  type FirebaseStorageBucketLike,
  type FirebaseStorageFileLike,
  type FirebaseStorageTestAdapter,
  isFirebaseStorageInitialized,
  resetFirebaseStorageHealthCache,
  setStorageTestAdapter,
  verifyFirebaseStorageBucket,
} from '../server/firebaseAdminDb';
import { performFourLayerLogin, seedLegacyTestUser } from './testAuthHelper';
import { isSafeRemotePhotoUrl } from '../frontend/utils/customerValidation';
import { buildPrivateStorageFileUrl, isStorageUrlWithPublicToken } from '../shared/photoPolicy';

// Minimal valid binary signatures
const VALID_PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);
const VALID_PNG_B64 = VALID_PNG_BYTES.toString('base64');
const VALID_JPEG_BYTES = Buffer.from('ffd8ffe000104a46494600010101004800480000ffd9', 'hex');
const VALID_JPEG_B64 = VALID_JPEG_BYTES.toString('base64');
const VALID_PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'utf8');
const VALID_PDF_B64 = VALID_PDF_BYTES.toString('base64');

function createInMemoryAdminBucketAdapter(): {
  adapter: FirebaseStorageTestAdapter;
  objects: Map<string, { buffer: Buffer; contentType: string; metadata: Record<string, unknown> }>;
  setExists: (next: boolean) => void;
} {
  const objects = new Map<
    string,
    { buffer: Buffer; contentType: string; metadata: Record<string, unknown> }
  >();
  let bucketExistsFlag = true;
  const makeFile = (objectPath: string): FirebaseStorageFileLike => ({
    name: objectPath,
    async save(data, options = {}) {
      if (!bucketExistsFlag) {
        throw new Error('Bucket does not exist.');
      }
      const buf = Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(data);
      const rawMeta = options.metadata || {};
      objects.set(objectPath, {
        buffer: buf,
        contentType: options.contentType || 'application/octet-stream',
        metadata: {
          contentType: options.contentType || 'application/octet-stream',
          size: buf.length,
          ...(typeof rawMeta.metadata === 'object' && rawMeta.metadata
            ? { metadata: rawMeta.metadata }
            : {}),
        },
      });
    },
    async download() {
      const entry = objects.get(objectPath);
      if (!entry) throw new Error('404 No such object: ' + objectPath);
      return [Buffer.from(entry.buffer)];
    },
    async exists() {
      return [objects.has(objectPath)];
    },
    async getMetadata() {
      const entry = objects.get(objectPath);
      if (!entry) throw new Error('404 No such object: ' + objectPath);
      return [
        {
          contentType: entry.contentType,
          size: entry.buffer.length,
          updated: new Date().toISOString(),
          metadata: entry.metadata,
        },
      ];
    },
    async delete() {
      objects.delete(objectPath);
      return [];
    },
  });

  const bucketObj: FirebaseStorageBucketLike = {
    name: 'appmuncomputerorg.firebasestorage.app',
    async exists() {
      return [bucketExistsFlag];
    },
    file(objectPath: string) {
      return makeFile(objectPath);
    },
    async getFiles(opts) {
      const prefix = opts?.prefix || '';
      const matched = Array.from(objects.entries())
        .filter(([k]) => !prefix || k.startsWith(prefix))
        .map(([k, v]) => ({ name: k, metadata: v.metadata }));
      return [matched];
    },
  };

  return {
    adapter: {
      bucket() {
        return bucketObj;
      },
    },
    objects,
    setExists: (next: boolean) => {
      bucketExistsFlag = next;
    },
  };
}

async function apiJson(
  baseUrl: string,
  method: string,
  reqPath: string,
  body?: unknown,
  cookies: Record<string, string> = {},
  extraHeaders: Record<string, string> = {}
): Promise<{ status: number; body: any; rawText: string; headers: Headers }> {
  const cookieHeader = Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      ...(cookies.mun_csrf ? { 'X-CSRF-Token': cookies.mun_csrf } : {}),
      ...extraHeaders,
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
  return { status: res.status, body: parsed, rawText, headers: res.headers };
}

test('Permanent Firebase Storage Repair Suite: Auth, Privacy, RBAC, Admin SDK, Legacy Base64 & Graceful Fallback', async () => {
  const prevEnableEnv = process.env.ENABLE_FIREBASE_STORAGE;
  const prevProjEnv = process.env.FIREBASE_PROJECT_ID;
  const prevBucketEnv = process.env.FIREBASE_STORAGE_BUCKET;
  process.env.ENABLE_FIREBASE_STORAGE = 'true';
  process.env.FIREBASE_PROJECT_ID = 'appmuncomputerorg';
  process.env.FIREBASE_STORAGE_BUCKET = 'appmuncomputerorg.firebasestorage.app';
  resetFirebaseStorageHealthCache();

  const memBucket = createInMemoryAdminBucketAdapter();
  setStorageTestAdapter(memBucket.adapter);

  const store = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(store, phase03Store);
  seedTestFixtures(store, phase03Store, erpStore);

  // Create two isolated customers for cross-customer & legacy Base64 checks
  const custARec = {
    ...erpStore.customers[0],
    id: erpStore.nextNumericId('customer'),
    customerId: 'MCC-2026-27-000501',
    referenceNo: 'MCR-2026-27-000501',
    fullName: 'Isolated Customer A',
    mobile: '9830000501',
    whatsapp: '9830000501',
    village: 'Domkal',
    photoDownloadURL: `data:image/png;base64,${VALID_PNG_B64}`,
    photoUrl: `data:image/png;base64,${VALID_PNG_B64}`,
    photoNicVerified: true,
    deletedAt: null,
    isArchived: false,
  };
  const custBRec = {
    ...erpStore.customers[0],
    id: erpStore.nextNumericId('customer'),
    customerId: 'MCC-2026-27-000502',
    referenceNo: 'MCR-2026-27-000502',
    fullName: 'Isolated Customer B',
    mobile: '9830000502',
    whatsapp: '9830000502',
    village: 'Jalangi',
    photoStoragePath: 'customers/MCC-2026-27-000502/secret.png',
    photoDownloadURL: '/api/erp/storage/files/customers/MCC-2026-27-000502/secret.png',
    photoUrl: '/api/erp/storage/files/customers/MCC-2026-27-000502/secret.png',
    photoNicVerified: true,
    deletedAt: null,
    isArchived: false,
  };
  erpStore.customers.unshift(custARec, custBRec);
  await memBucket.adapter
    .bucket('appmuncomputerorg.firebasestorage.app')
    .file('customers/MCC-2026-27-000502/secret.png')
    .save(VALID_PNG_BYTES, {
      contentType: 'image/png',
      resumable: false,
      metadata: { metadata: { customerId: 'MCC-2026-27-000502' } },
    });

  // Seed CUSTOMER A portal user + STAFF with & without customers.VIEW permission
  const custAUser = seedLegacyTestUser(store, {
    role: 'CUSTOMER',
    mobile: '+919830000501',
    fullName: 'Isolated Customer A',
  });
  const staffNoPerm = seedLegacyTestUser(store, {
    role: 'STAFF',
    fullName: 'Restricted Staff User',
    customPermissions: {
      'customers.VIEW': false,
      'customers.ADD': false,
      'customers.EDIT': false,
      'customers.DELETE': false,
      'documents.VIEW': false,
      'documents.ADD': false,
      'applications.VIEW': false,
      'applications.EDIT': false,
      'employees.VIEW': false,
      'employees.EDIT': false,
      'csc.docUpload': false,
      'settings.EDIT': false,
    },
  });

  const app = createApp(store, { phase03Store, erpStore, enableRateLimit: false });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    assert.equal(isFirebaseStorageInitialized(), true);
    const bucketProbe = await verifyFirebaseStorageBucket(true);
    assert.equal(bucketProbe.verified, true);
    assert.equal(bucketProbe.bucketName, 'appmuncomputerorg.firebasestorage.app');

    // 1. Missing session -> HTTP 401 across ALL storage endpoints
    const unauthUpload = await apiJson(baseUrl, 'POST', '/api/erp/storage/upload', {
      folder: 'customers/temp',
      fileName: 'avatar.png',
      contentType: 'image/png',
      imageOnly: true,
      base64: VALID_PNG_B64,
    });
    assert.equal(unauthUpload.status, 401);

    const unauthGet = await fetch(`${baseUrl}/api/erp/storage/files/customers/MCC-2026-27-000502/secret.png`);
    assert.equal(unauthGet.status, 401);

    const unauthDel = await apiJson(
      baseUrl,
      'DELETE',
      '/api/erp/storage/files/customers/MCC-2026-27-000502/secret.png'
    );
    assert.equal(unauthDel.status, 401);

    const unauthProxy = await fetch(
      `${baseUrl}/api/erp/storage/proxy-image?url=${encodeURIComponent('https://firebasestorage.googleapis.com/v0/b/appmuncomputerorg.firebasestorage.app/o/customers%2Ftest.png?alt=media')}`
    );
    assert.equal(unauthProxy.status, 401);

    // Sign in Admin, Customer A, and Restricted Staff
    const adminLogin = await performFourLayerLogin(baseUrl, store, 'MC2627110001', '8101352105');
    const custALogin = await performFourLayerLogin(baseUrl, store, custAUser.userId, custAUser.password);
    const staffNoPermLogin = await performFourLayerLogin(
      baseUrl,
      store,
      staffNoPerm.userId,
      staffNoPerm.password
    );

    // 2. Expired session -> HTTP 401
    const targetSessionId = String(staffNoPermLogin.session?.id || '');
    assert.ok(targetSessionId, 'Expected login session.id');
    const expSessionObj = Array.from(store.sessions.values()).find(
      (s) => s.id === targetSessionId
    );
    assert.ok(expSessionObj);
    expSessionObj.expiresAt = Date.now() - 10_000;
    const expiredRes = await apiJson(
      baseUrl,
      'GET',
      '/api/erp/storage/files/customers/MCC-2026-27-000502/secret.png',
      undefined,
      staffNoPermLogin.cookies
    );
    assert.equal(expiredRes.status, 401);
    expSessionObj.status = 'ACTIVE';
    expSessionObj.expiresAt = Date.now() + 3600_000; // restore for RBAC check below

    // 3. Revoked session -> HTTP 401 immediately (zero cache bypass)
    const revLogin = await performFourLayerLogin(baseUrl, store, custAUser.userId, custAUser.password);
    const logoutRes = await apiJson(baseUrl, 'POST', '/api/auth/logout', {}, revLogin.cookies);
    assert.equal(logoutRes.status, 200);
    const revokedRes = await apiJson(
      baseUrl,
      'GET',
      '/api/erp/storage/files/customers/MCC-2026-27-000501/own.png',
      undefined,
      revLogin.cookies
    );
    assert.equal(revokedRes.status, 401);

    // 4. Unauthorized role checks -> HTTP 403
    const custAssetUpload = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/storage/upload',
      {
        folder: 'companyAssets/logo',
        fileName: 'logo.png',
        contentType: 'image/png',
        imageOnly: true,
        base64: VALID_PNG_B64,
      },
      custALogin.cookies
    );
    assert.equal(custAssetUpload.status, 403);

    const restrictedStaffDownload = await apiJson(
      baseUrl,
      'GET',
      '/api/erp/storage/files/customers/MCC-2026-27-000502/secret.png',
      undefined,
      staffNoPermLogin.cookies
    );
    assert.equal(restrictedStaffDownload.status, 403);

    // 5. Cross-customer access blocked -> HTTP 403
    const crossCustomerDownload = await apiJson(
      baseUrl,
      'GET',
      '/api/erp/storage/files/customers/MCC-2026-27-000502/secret.png',
      undefined,
      custALogin.cookies
    );
    assert.equal(crossCustomerDownload.status, 403);

    const crossCustomerUpload = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/storage/upload',
      {
        folder: 'customers/MCC-2026-27-000502',
        fileName: 'spoof.png',
        contentType: 'image/png',
        imageOnly: true,
        base64: VALID_PNG_B64,
      },
      custALogin.cookies
    );
    assert.equal(crossCustomerUpload.status, 403);

    // 6. Path traversal & SSRF blocked -> HTTP 403
    const traversalUpload = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/storage/upload',
      {
        folder: 'customers/../secrets',
        fileName: '../../evil.png',
        contentType: 'image/png',
        imageOnly: true,
        base64: VALID_PNG_B64,
      },
      adminLogin.cookies
    );
    assert.equal(traversalUpload.status, 403);

    const encodedTraversalDownload = await apiJson(
      baseUrl,
      'GET',
      '/api/erp/storage/files/customers/%2e%2e/secrets/evil.png',
      undefined,
      adminLogin.cookies
    );
    assert.equal(encodedTraversalDownload.status, 403);

    const ssrfProxy = await apiJson(
      baseUrl,
      'GET',
      `/api/erp/storage/proxy-image?url=${encodeURIComponent('http://127.0.0.1:3000/secret')}`,
      undefined,
      adminLogin.cookies
    );
    assert.equal(ssrfProxy.status, 403);

    // 7. Invalid MIME, executable extension & magic-byte spoofing -> HTTP 422
    const svgReject = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/storage/upload',
      {
        folder: 'customers/MCC-2026-27-000502',
        fileName: 'xss.svg',
        contentType: 'image/svg+xml',
        imageOnly: true,
        base64: Buffer.from('<svg onload=alert(1)>').toString('base64'),
      },
      adminLogin.cookies
    );
    assert.equal(svgReject.status, 422);

    const magicSpoofReject = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/storage/upload',
      {
        folder: 'customers/MCC-2026-27-000502',
        fileName: 'fake.jpg',
        contentType: 'image/jpeg',
        imageOnly: true,
        base64: Buffer.from('NOT_A_REAL_JPEG_EXECUTABLE_PAYLOAD').toString('base64'),
      },
      adminLogin.cookies
    );
    assert.equal(magicSpoofReject.status, 422);

    const phpExtReject = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/storage/upload',
      {
        folder: 'customers/MCC-2026-27-000502',
        fileName: 'shell.php',
        contentType: 'image/png',
        imageOnly: true,
        base64: VALID_PNG_B64,
      },
      adminLogin.cookies
    );
    assert.equal(phpExtReject.status, 422);

    const pdfOnImageOnlyReject = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/storage/upload',
      {
        folder: 'customers/MCC-2026-27-000502',
        fileName: 'doc.pdf',
        contentType: 'application/pdf',
        imageOnly: true,
        base64: VALID_PDF_B64,
      },
      adminLogin.cookies
    );
    assert.equal(pdfOnImageOnlyReject.status, 422);

    // 8. Oversized file (> 5 MB photo) rejected -> HTTP 422
    const bigPhotoB64 = Buffer.concat([
      VALID_JPEG_BYTES,
      Buffer.alloc(5 * 1024 * 1024 + 512, 0),
    ]).toString('base64');
    const oversizedReject = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/storage/upload',
      {
        folder: 'customers/MCC-2026-27-000502',
        fileName: 'huge.jpg',
        contentType: 'image/jpeg',
        imageOnly: true,
        base64: bigPhotoB64,
      },
      adminLogin.cookies
    );
    assert.equal(oversizedReject.status, 422);

    // 9. Authorized upload -> Private object path, NO public token URL
    const validUpload = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/storage/upload',
      {
        folder: 'customers/MCC-2026-27-000502',
        fileName: 'portrait.jpg',
        contentType: 'image/jpeg',
        imageOnly: true,
        base64: VALID_JPEG_B64,
      },
      adminLogin.cookies
    );
    assert.equal(validUpload.status, 201);
    const uploadedPath = String(validUpload.body?.data?.storagePath || '');
    const uploadedUrl = String(validUpload.body?.data?.downloadUrl || '');
    assert.ok(uploadedPath.startsWith('customers/MCC-2026-27-000502/'));
    assert.equal(uploadedUrl, buildPrivateStorageFileUrl(uploadedPath));
    assert.equal(isStorageUrlWithPublicToken(uploadedUrl), false);
    assert.ok(memBucket.objects.has(uploadedPath));

    // 10. Authorized download + metadata + security headers + proxy-image + delete
    const metaRes = await apiJson(
      baseUrl,
      'GET',
      `${uploadedUrl}?metadata=1`,
      undefined,
      adminLogin.cookies
    );
    assert.equal(metaRes.status, 200);
    assert.equal(metaRes.body?.data?.storagePath, uploadedPath);
    assert.equal(metaRes.body?.data?.sizeBytes, VALID_JPEG_BYTES.length);

    const downloadCookie = Object.entries(adminLogin.cookies)
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('; ');
    const binRes = await fetch(`${baseUrl}${uploadedUrl}`, {
      headers: { Cookie: downloadCookie },
    });
    assert.equal(binRes.status, 200);
    assert.equal(binRes.headers.get('x-content-type-options'), 'nosniff');
    assert.match(String(binRes.headers.get('cache-control') || ''), /private/i);
    assert.match(String(binRes.headers.get('cache-control') || ''), /no-store/i);
    const fetchedBuf = Buffer.from(await binRes.arrayBuffer());
    assert.equal(fetchedBuf.equals(VALID_JPEG_BYTES), true);

    const allowedFirebaseUrl = `https://firebasestorage.googleapis.com/v0/b/appmuncomputerorg.firebasestorage.app/o/${encodeURIComponent(uploadedPath)}?alt=media`;
    const proxyRes = await fetch(
      `${baseUrl}/api/erp/storage/proxy-image?url=${encodeURIComponent(allowedFirebaseUrl)}`,
      { headers: { Cookie: downloadCookie } }
    );
    assert.equal(proxyRes.status, 200);
    assert.equal(Buffer.from(await proxyRes.arrayBuffer()).equals(VALID_JPEG_BYTES), true);

    // 11. Legacy Base64 preservation + Public PII strip + Update preserves legacy Base64 + rejects new Base64
    const adminCustList = await apiJson(baseUrl, 'GET', '/api/erp/customers', undefined, adminLogin.cookies);
    assert.equal(adminCustList.status, 200);
    const legacyRow = adminCustList.body.data.find((c: any) => c.customerId === 'MCC-2026-27-000501');
    assert.ok(legacyRow);
    assert.equal(legacyRow.photoDownloadURL, `data:image/png;base64,${VALID_PNG_B64}`);
    assert.equal(isSafeRemotePhotoUrl(legacyRow.photoDownloadURL), true);

    const normalizedAdminDoc = buildAdminCustomerRecord(custARec as any);
    assert.equal(normalizedAdminDoc.photoDownloadURL, `data:image/png;base64,${VALID_PNG_B64}`);

    // Unauthenticated verify must NEVER leak legacy Base64 PII
    const publicVerify = await apiJson(baseUrl, 'GET', '/api/public/customers/verify/MCC-2026-27-000501');
    assert.equal(publicVerify.status, 200);
    assert.equal(publicVerify.body?.data?.photoUrl ?? null, null);

    // Updating unrelated field (village) MUST preserve legacy Base64 photo intact
    const unrelatedUpdate = await apiJson(
      baseUrl,
      'PUT',
      '/api/erp/customers/MCC-2026-27-000501',
      {
        village: 'Updated Domkal Village',
        photoDownloadURL: legacyRow.photoDownloadURL,
      },
      adminLogin.cookies
    );
    assert.equal(unrelatedUpdate.status, 200);
    assert.equal(unrelatedUpdate.body.data.village, 'Updated Domkal Village');
    assert.equal(unrelatedUpdate.body.data.photoDownloadURL, `data:image/png;base64,${VALID_PNG_B64}`);

    // Submitting a NEW Base64 photo on registration or update MUST be rejected with 422
    const rejectNewBase64Create = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'New Base64 Reject',
        mobile: '9830000599',
        village: 'Domkal',
        photoDownloadURL: `data:image/jpeg;base64,${VALID_JPEG_B64}`,
      },
      adminLogin.cookies
    );
    assert.equal(rejectNewBase64Create.status, 422);

    // Cross-customer photoStoragePath injection on create/update blocked with 403
    const crossCreatePathReject = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        reservedCustomerId: 'MCC-2026-27-000588',
        fullName: 'Cross Path Reject',
        mobile: '9830000588',
        village: 'Domkal',
        photoStoragePath: 'customers/MCC-2026-27-000502/secret.png',
      },
      adminLogin.cookies
    );
    assert.equal(crossCreatePathReject.status, 403);

    // 12. Storage unavailable (503) graceful registration & non-duplicate retry
    memBucket.setExists(false);
    resetFirebaseStorageHealthCache();
    const reserveRes = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/customers/reserve-id',
      {
        fullName: 'Graceful Fallback Citizen',
        mobile: '9830000577',
        village: 'Domkal',
      },
      adminLogin.cookies
    );
    assert.equal(reserveRes.status, 200);
    const reservedId = reserveRes.body.data.customerId;

    // Save customer first without duplicate
    const idemKey = `reg-fallback-${Date.now()}`;
    const createGraceful = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        reservedCustomerId: reservedId,
        referenceNo: reserveRes.body.data.referenceNo,
        fullName: 'Graceful Fallback Citizen',
        mobile: '9830000577',
        village: 'Domkal',
        photoStoragePath: '',
        photoDownloadURL: '',
      },
      adminLogin.cookies,
      { 'Idempotency-Key': idemKey }
    );
    assert.equal(createGraceful.status, 201);

    // Attempt photo upload while bucket unavailable -> MUST fail explicitly with 503 (never silent fake success)
    const unavailableUpload = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/storage/upload',
      {
        folder: `customers/${reservedId}`,
        fileName: 'fallback_retry.jpg',
        contentType: 'image/jpeg',
        imageOnly: true,
        base64: VALID_JPEG_B64,
      },
      adminLogin.cookies
    );
    assert.equal(unavailableUpload.status, 503);
    assert.equal(unavailableUpload.body?.data?.code, 'STORAGE_UNAVAILABLE');

    // Replay with same Idempotency-Key -> zero duplicate customer created
    const replayCreate = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        reservedCustomerId: reservedId,
        referenceNo: reserveRes.body.data.referenceNo,
        fullName: 'Graceful Fallback Citizen',
        mobile: '9830000577',
        village: 'Domkal',
        photoStoragePath: '',
        photoDownloadURL: '',
      },
      adminLogin.cookies,
      { 'Idempotency-Key': idemKey }
    );
    assert.equal(replayCreate.status, 200);
    assert.equal(
      erpStore.customers.filter((c) => c.mobile === '9830000577' && !c.deletedAt).length,
      1
    );

    // Restore storage availability -> Retry upload + PUT binds photo safely with 0 duplicate customers
    memBucket.setExists(true);
    resetFirebaseStorageHealthCache();
    const retryUpload = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/storage/upload',
      {
        folder: `customers/${reservedId}`,
        fileName: 'fallback_retry.jpg',
        contentType: 'image/jpeg',
        imageOnly: true,
        base64: VALID_JPEG_B64,
      },
      adminLogin.cookies
    );
    assert.equal(retryUpload.status, 201);

    const bindRes = await apiJson(
      baseUrl,
      'PUT',
      `/api/erp/customers/${reservedId}`,
      {
        photoStoragePath: retryUpload.body.data.storagePath,
        photoDownloadURL: retryUpload.body.data.downloadUrl,
        photoUrl: retryUpload.body.data.downloadUrl,
        photoNicVerified: true,
      },
      adminLogin.cookies
    );
    assert.equal(bindRes.status, 200);
    assert.equal(bindRes.body.data.photoStoragePath, retryUpload.body.data.storagePath);
    assert.equal(bindRes.body.data.photoDownloadURL, retryUpload.body.data.downloadUrl);
    assert.equal(
      erpStore.customers.filter((c) => c.mobile === '9830000577' && !c.deletedAt).length,
      1
    );

    // 13. Health check reflects Storage health accurately
    const health = await checkFirebaseConnectionHealth();
    assert.equal(health.storageConnected, true);
    assert.equal(health.storageBucket, 'appmuncomputerorg.firebasestorage.app');

    // 14. Authorized DELETE removes private object
    const deleteRes = await apiJson(
      baseUrl,
      'DELETE',
      uploadedUrl,
      undefined,
      adminLogin.cookies
    );
    assert.equal(deleteRes.status, 200);
    assert.equal(memBucket.objects.has(uploadedPath), false);

    // 15. Static architecture verification: zero direct frontend firebase/storage imports & storage.rules stays global deny
    const storageRulesText = fs.readFileSync(path.resolve(process.cwd(), 'storage.rules'), 'utf8');
    assert.match(storageRulesText, /allow read, write: if false;/);
    const fbClientSrc = fs.readFileSync(path.resolve(process.cwd(), 'frontend/services/firebase.ts'), 'utf8');
    assert.doesNotMatch(fbClientSrc, /firebase\/storage/);
    assert.match(fbClientSrc, /export const ENABLE_FIREBASE_STORAGE = false;/);
    const photoStorageSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'frontend/services/customerPhotoStorage.ts'),
      'utf8'
    );
    assert.doesNotMatch(photoStorageSrc, /firebase\/storage/);
    assert.doesNotMatch(photoStorageSrc, /uploadBytesResumable|getDownloadURL|deleteObject/);
    assert.doesNotMatch(photoStorageSrc, /photoStoragePath:\s*`local_fallback\//);
    assert.doesNotMatch(photoStorageSrc, /photoDownloadURL:\s*dataUrl/);
  } finally {
    setStorageTestAdapter(null);
    resetFirebaseStorageHealthCache();
    if (prevEnableEnv === undefined) {
      delete process.env.ENABLE_FIREBASE_STORAGE;
    } else {
      process.env.ENABLE_FIREBASE_STORAGE = prevEnableEnv;
    }
    if (prevProjEnv === undefined) {
      delete process.env.FIREBASE_PROJECT_ID;
    } else {
      process.env.FIREBASE_PROJECT_ID = prevProjEnv;
    }
    if (prevBucketEnv === undefined) {
      delete process.env.FIREBASE_STORAGE_BUCKET;
    } else {
      process.env.FIREBASE_STORAGE_BUCKET = prevBucketEnv;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
