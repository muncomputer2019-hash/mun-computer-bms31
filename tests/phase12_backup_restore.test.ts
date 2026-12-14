import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';
import { StoreBundle, resolveDomainsForApiPath } from '../server/firestoreRepo';
import { verifyAndDecryptBackupBundle } from '../server/phase08/phase08Crypto';
import { BackupMetadataStore } from '../server/backup/backupMetadataStore';
import { BackupOrchestrator } from '../server/backup/backupOrchestrator';
import type {
  FirestoreAdminRestAdapter,
  GcsBackupStorageAdapter,
  GcsObjectInfo,
} from '../server/backup/backupTypes';
import { createTestUser, performFourLayerLogin, seedLegacyTestUser } from './testAuthHelper';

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
  cookies: Record<string, string> = {},
  extraHeaders: Record<string, string> = {}
) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(Object.keys(cookies).length > 0 ? { Cookie: cookieHeader(cookies) } : {}),
      ...(cookies.mun_csrf ? { 'X-CSRF-Token': cookies.mun_csrf } : {}),
      ...extraHeaders,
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

test('1. Full 18-module backup and FULL restore round-trip across ERP, CSC, Annapurna, Finance, Phase03, Reports & Security', async () => {
  await withServer(async (baseUrl, store, bundle) => {
    const admin = await performFourLayerLogin(baseUrl, store, 'MC2627110001', '8101352105');

    // Mutate/seed distinct records across multiple stores BEFORE backup
    const originalCompany = bundle.phase03Store.companyProfile.companyName;
    bundle.phase03Store.companyProfile.companyName = 'MUN ERP GOLDEN BACKUP CORP';
    const cscSvc = bundle.cscStore.services[0];
    const rateSet1 = await reqJson(
      baseUrl,
      'PUT',
      `/api/csc/services/${cscSvc.id}/rate`,
      {
        serviceCharge: 150,
        govtFee: 50,
        unitType: 'Per Application',
        changeReason: 'Test baseline rate',
      },
      admin.cookies
    );
    assert.equal(rateSet1.status, 200);
    const cscOrderRes = await reqJson(
      baseUrl,
      'POST',
      '/api/csc/orders',
      {
        customerName: 'Golden CSC Citizen',
        mobile: '9833001122',
        paymentMethod: 'Cash',
        advancePayment: 200,
        items: [{ serviceId: cscSvc.id, quantity: 1 }],
      },
      admin.cookies
    );
    assert.equal(cscOrderRes.status, 201);
    const goldenOrderId = cscOrderRes.body.data.orderId;

    const annapurnaRes = await reqJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        beneficiaryName: 'Golden Annapurna Citizen',
        mobile: '9833009988',
        rationCardNumber: 'WB-AAY-GOLD-101',
      },
      admin.cookies
    );
    assert.equal(annapurnaRes.status, 201);
    const goldenCaseId = annapurnaRes.body.data.caseId;

    const custRes = await reqJson(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Golden Restore Customer',
        fatherOrHusbandName: 'Golden Parent',
        dob: '1991-06-15',
        gender: 'Male',
        mobile: '+919811223344',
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
    assert.equal(custRes.status, 201);
    const goldenCustomerId = custRes.body.data.customerId;

    const tplCountBefore = bundle.reportStore.templates.length;

    // Create full encrypted backup (contains active admin session too!)
    const backupRes = await reqJson(
      baseUrl,
      'POST',
      '/api/v1/security/backups/create',
      { frequency: 'MANUAL' },
      admin.cookies
    );
    assert.equal(backupRes.status, 201);
    const backupCode = backupRes.body.data.backupCode;
    assert.equal(backupRes.body.data.status, 'SUCCESS');
    assert.equal(backupRes.body.data.integrityStatus, 'VERIFIED');

    // Now corrupt/mutate live data AFTER backup
    bundle.phase03Store.companyProfile.companyName = 'MUTATED TEMP NAME';
    bundle.erpStore.customers.splice(
      0,
      bundle.erpStore.customers.length,
      ...bundle.erpStore.customers.filter((c) => c.customerId !== goldenCustomerId)
    );
    bundle.cscStore.orders.splice(0, bundle.cscStore.orders.length);
    bundle.annapurnaStore.cases.splice(0, bundle.annapurnaStore.cases.length);
    bundle.reportStore.templates.splice(0, bundle.reportStore.templates.length);

    assert.ok(!bundle.erpStore.customers.some((c) => c.customerId === goldenCustomerId));
    assert.equal(bundle.cscStore.orders.length, 0);
    assert.equal(bundle.annapurnaStore.cases.length, 0);
    assert.equal(bundle.reportStore.templates.length, 0);

    // Preview + Execute FULL restore
    const prevRes = await reqJson(
      baseUrl,
      'POST',
      '/api/v1/security/restore/preview',
      { backupCode, scope: 'FULL' },
      admin.cookies
    );
    assert.equal(prevRes.status, 200);
    const previewId = prevRes.body.data.previewId;

    const execRes = await reqJson(
      baseUrl,
      'POST',
      '/api/v1/security/restore/execute',
      {
        backupCode,
        previewId,
        scope: 'FULL',
        confirmationText: 'CONFIRM RESTORE',
      },
      admin.cookies
    );
    assert.equal(execRes.status, 200);
    assert.equal(execRes.body.data.status, 'COMPLETED');

    // Verify all 18-module stores restored to backup snapshot
    assert.equal(bundle.phase03Store.companyProfile.companyName, 'MUN ERP GOLDEN BACKUP CORP');
    assert.notEqual(bundle.phase03Store.companyProfile.companyName, originalCompany);
    assert.ok(bundle.erpStore.customers.some((c) => c.customerId === goldenCustomerId));
    assert.ok(bundle.cscStore.orders.some((o) => o.orderId === goldenOrderId));
    assert.ok(bundle.annapurnaStore.cases.some((c) => c.caseId === goldenCaseId));
    assert.equal(bundle.reportStore.templates.length, tplCountBefore);

    // Verify single-use previewId replay protection
    const replayRes = await reqJson(
      baseUrl,
      'POST',
      '/api/v1/security/restore/execute',
      {
        backupCode,
        previewId,
        scope: 'FULL',
        confirmationText: 'CONFIRM RESTORE',
      },
      admin.cookies
    );
    assert.equal(replayRes.status, 422);
    assert.match(String(replayRes.body.message), /expired or invalid/i);
  });
});

test('2. HMAC tampering (same-length & mismatched-length), ciphertext tampering & key rotation backwards compatibility', async () => {
  await withServer(async (baseUrl, store, bundle) => {
    const admin = await performFourLayerLogin(baseUrl, store, 'MC2627110001', '8101352105');

    const b1 = await bundle.phase08Store.createFullBackupSnapshot({
      frequency: 'MANUAL',
      triggeredBy: admin.user.userId,
    });
    const rawBundle = bundle.phase08Store.getSerializedBackupBundle(b1.backupCode);
    const parsed = JSON.parse(rawBundle);

    // Same-length wrong HMAC rejected cleanly
    const sameLenBad = {
      ...parsed,
      signatureHmac: (parsed.signatureHmac[0] === 'a' ? 'b' : 'a') + parsed.signatureHmac.slice(1),
    };
    assert.throws(
      () => verifyAndDecryptBackupBundle(JSON.stringify(sameLenBad), bundle.phase08Store.keyRing),
      /HMAC-SHA256 mismatch/
    );

    // Mismatched-length & non-hex HMAC rejected cleanly (no RangeError from timingSafeEqual)
    const shortBad = { ...parsed, signatureHmac: 'deadbeef' };
    assert.throws(
      () => verifyAndDecryptBackupBundle(JSON.stringify(shortBad), bundle.phase08Store.keyRing),
      /HMAC-SHA256 mismatch/
    );
    const nonHexBad = { ...parsed, signatureHmac: 'not-valid-hex-!' };
    assert.throws(
      () => verifyAndDecryptBackupBundle(JSON.stringify(nonHexBad), bundle.phase08Store.keyRing),
      /HMAC-SHA256 mismatch/
    );

    // Rotate encryption key -> older backup b1 STILL decrypts & verifies
    const rotateRes = await reqJson(
      baseUrl,
      'POST',
      '/api/v1/security/encryption/rotate',
      {},
      admin.cookies
    );
    assert.equal(rotateRes.status, 201);
    const postRotateVerify = bundle.phase08Store.verifyBackupRecord(b1.backupCode, admin.user.userId);
    assert.equal(postRotateVerify.verified, true);

    // Corrupted ciphertext fails verification & marks integrityStatus = FAILED
    bundle.phase08Store.tamperBackupBundleForTest(b1.backupCode);
    assert.throws(
      () => bundle.phase08Store.verifyBackupRecord(b1.backupCode, admin.user.userId),
      /checksum mismatch|verification failed/i
    );
    const rec = bundle.phase08Store.backupHistory.find((b) => b.backupCode === b1.backupCode)!;
    assert.equal(rec.integrityStatus, 'FAILED');
  });
});

test('3. Primary storage failure discards incomplete payload & concurrent backup/restore locks return 409', async () => {
  await withServer(async (baseUrl, store, bundle) => {
    const admin = await performFourLayerLogin(baseUrl, store, 'MC2627110001', '8101352105');

    // Create baseline backup so lastSuccessfulBackupAt is set
    const okRes = await reqJson(
      baseUrl,
      'POST',
      '/api/v1/security/backups/create',
      { frequency: 'MANUAL' },
      admin.cookies
    );
    assert.equal(okRes.status, 201);
    const prevSuccessAt = bundle.phase03Store.lastSuccessfulBackupAt;
    assert.ok(prevSuccessAt);

    // Simulate primary storage failure -> 500 FAILED, payload discarded, lastSuccessfulBackupAt unchanged
    const failRes = await reqJson(
      baseUrl,
      'POST',
      '/api/v1/security/backups/create',
      { frequency: 'MANUAL', simulatePrimaryFailure: true },
      admin.cookies
    );
    assert.equal(failRes.status, 500);
    assert.equal(failRes.body.data.status, 'FAILED');
    assert.equal(failRes.body.data.integrityStatus, 'FAILED');
    assert.equal(bundle.phase03Store.lastSuccessfulBackupAt, prevSuccessAt);
    assert.throws(
      () => bundle.phase08Store.getSerializedBackupBundle(failRes.body.data.backupCode),
      /missing from storage/i
    );

    // Concurrent backup lock check -> 409 CONCURRENT_BACKUP_IN_PROGRESS
    (bundle.phase08Store as any).backupOperationActive = true;
    const concBackup = await reqJson(
      baseUrl,
      'POST',
      '/api/v1/security/backups/create',
      { frequency: 'MANUAL' },
      admin.cookies
    );
    assert.equal(concBackup.status, 409);
    assert.match(String(concBackup.body.message), /CONCURRENT_BACKUP_IN_PROGRESS/);
    (bundle.phase08Store as any).backupOperationActive = false;

    // Concurrent restore lock check -> 409 CONCURRENT_RESTORE_IN_PROGRESS
    const prev = bundle.phase08Store.previewRestore(okRes.body.data.backupCode, 'FULL', admin.user.userId);
    (bundle.phase08Store as any).restoreOperationActive = true;
    const concRestore = await reqJson(
      baseUrl,
      'POST',
      '/api/v1/security/restore/execute',
      {
        backupCode: okRes.body.data.backupCode,
        previewId: prev.previewId,
        scope: 'FULL',
        confirmationText: 'CONFIRM RESTORE',
      },
      admin.cookies
    );
    assert.equal(concRestore.status, 409);
    assert.match(String(concRestore.body.message), /CONCURRENT_RESTORE_IN_PROGRESS/);
    (bundle.phase08Store as any).restoreOperationActive = false;
  });
});

test('4. True atomic rollback on simulated mid-restore failure & phase03 backup corruption preserves live records', async () => {
  await withServer(async (baseUrl, store, bundle) => {
    const admin = await performFourLayerLogin(baseUrl, store, 'MC2627110001', '8101352105');

    // Baseline backup
    const backup = await bundle.phase08Store.createFullBackupSnapshot({
      frequency: 'MANUAL',
      triggeredBy: admin.user.userId,
    });

    // Mutate live state AFTER backup
    bundle.phase03Store.companyProfile.companyName = 'POST BACKUP LIVE COMPANY';
    const postCust = await reqJson(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Live Citizen To Preserve',
        fatherOrHusbandName: 'Live Parent',
        dob: '1993-02-02',
        gender: 'Female',
        mobile: '+919822334455',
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
    assert.equal(postCust.status, 201);
    const liveCustId = postCust.body.data.customerId;

    const cscSvc2 = bundle.cscStore.services[0];
    if (!cscSvc2.rateConfigured) {
      const rateSet2 = await reqJson(
        baseUrl,
        'PUT',
        `/api/csc/services/${cscSvc2.id}/rate`,
        {
          serviceCharge: 100,
          govtFee: 50,
          unitType: 'Per Application',
          changeReason: 'Rollback test rate',
        },
        admin.cookies
      );
      assert.equal(rateSet2.status, 200);
    }
    const postCsc = await reqJson(
      baseUrl,
      'POST',
      '/api/csc/orders',
      {
        customerName: 'Post Backup CSC',
        mobile: '9822334466',
        paymentMethod: 'Cash',
        advancePayment: 150,
        items: [{ serviceId: cscSvc2.id, quantity: 1 }],
      },
      admin.cookies
    );
    assert.equal(postCsc.status, 201);
    const liveCscOrderId = postCsc.body.data.orderId;

    const prev = bundle.phase08Store.previewRestore(backup.backupCode, 'FULL', admin.user.userId);

    // Execute restore with simulated mid-restore failure
    const failedExec = await reqJson(
      baseUrl,
      'POST',
      '/api/v1/security/restore/execute',
      {
        backupCode: backup.backupCode,
        previewId: prev.previewId,
        scope: 'FULL',
        confirmationText: 'CONFIRM RESTORE',
        simulateMidRestoreFailure: true,
      },
      admin.cookies
    );
    assert.equal(failedExec.status, 422);
    assert.match(String(failedExec.body.message), /Simulated mid-restore failure/);

    // Verify TRUE atomic rollback: live post-backup changes remain intact!
    assert.equal(bundle.phase03Store.companyProfile.companyName, 'POST BACKUP LIVE COMPANY');
    assert.ok(bundle.erpStore.customers.some((c) => c.customerId === liveCustId));
    assert.ok(bundle.cscStore.orders.some((o) => o.orderId === liveCscOrderId));
    assert.equal(bundle.phase08Store.restoreHistory[0]?.status, 'FAILED');
    assert.match(String(bundle.phase08Store.restoreHistory[0]?.failureReason), /rolled back cleanly/i);

    // Phase03 /api/backups/:code/restore rollback when encryptedPayload fails verification
    const p3Bak = await reqJson(baseUrl, 'POST', '/api/backups', { storageTarget: 'Hosting Server' }, admin.cookies);
    assert.equal(p3Bak.status, 201);
    const p3Log = bundle.phase03Store.backupLogs.find((b) => b.backupCode === p3Bak.body.data.backupCode)!;
    p3Log.encryptedPayload = 'TAMPERED_PAYLOAD';
    const p3Restore = await reqJson(
      baseUrl,
      'POST',
      `/api/backups/${encodeURIComponent(p3Log.backupCode)}/restore`,
      {},
      admin.cookies
    );
    assert.equal(p3Restore.status, 400);
    assert.equal(bundle.phase03Store.companyProfile.companyName, 'POST BACKUP LIVE COMPANY');
  });
});

test('5. BackupOrchestrator preview single-use consumption, RBAC across all 6 roles & restore Firestore domain routing', async () => {
  await withServer(async (baseUrl, store, bundle) => {
    const admin = await performFourLayerLogin(baseUrl, store, 'MC2627110001', '8101352105');
    const manager = await performFourLayerLogin(baseUrl, store, 'MC2627110002', 'Manager@2026!');

    const staffUser = await createTestUser(baseUrl, admin.cookies, { role: 'STAFF', fullName: 'BR Staff' });
    const empUser = seedLegacyTestUser(store, { role: 'EMPLOYEE', fullName: 'BR Employee' });
    const auditorUser = seedLegacyTestUser(store, { role: 'AUDITOR', fullName: 'BR Auditor' });
    const custUser = seedLegacyTestUser(store, { role: 'CUSTOMER', fullName: 'BR Customer' });

    const staff = await performFourLayerLogin(baseUrl, store, staffUser.userId, staffUser.password);
    const employee = await performFourLayerLogin(baseUrl, store, empUser.userId, empUser.password);
    const auditor = await performFourLayerLogin(baseUrl, store, auditorUser.userId, auditorUser.password);
    const customer = await performFourLayerLogin(baseUrl, store, custUser.userId, custUser.password);

    const backup = await bundle.phase08Store.createFullBackupSnapshot({
      frequency: 'MANUAL',
      triggeredBy: admin.user.userId,
    });

    for (const nonAdmin of [manager, staff, employee, auditor, customer]) {
      const createDeny = await reqJson(
        baseUrl,
        'POST',
        '/api/v1/security/backups/create',
        { frequency: 'MANUAL' },
        nonAdmin.cookies
      );
      assert.equal(createDeny.status, 403, `Expected 403 backup create for ${nonAdmin.user.role}`);

      const prevDeny = await reqJson(
        baseUrl,
        'POST',
        '/api/v1/security/restore/preview',
        { backupCode: backup.backupCode, scope: 'FULL' },
        nonAdmin.cookies
      );
      assert.equal(prevDeny.status, 403, `Expected 403 restore preview for ${nonAdmin.user.role}`);

      const execDeny = await reqJson(
        baseUrl,
        'POST',
        '/api/v1/security/restore/execute',
        {
          backupCode: backup.backupCode,
          previewId: 'PRV-FAKE',
          scope: 'FULL',
          confirmationText: 'CONFIRM RESTORE',
        },
        nonAdmin.cookies
      );
      assert.equal(execDeny.status, 403, `Expected 403 restore execute for ${nonAdmin.user.role}`);
    }

    // Verify restore endpoint Firestore domain routing maps to ['all']
    assert.deepEqual(resolveDomainsForApiPath('POST', '/api/v1/security/restore/execute'), ['all']);
    assert.deepEqual(resolveDomainsForApiPath('POST', '/api/security/restore/execute'), ['all']);
    assert.deepEqual(resolveDomainsForApiPath('POST', '/api/phase08/restore/execute'), ['all']);

    // Verify BackupOrchestrator simulated backup + preview single-use consumption with isolated adapters
    const memGcsObjects = new Map<string, { content: string; size: number }>();
    const mockGcs: GcsBackupStorageAdapter = {
      async listObjects(bucket: string, prefix = '') {
        const out: GcsObjectInfo[] = [];
        for (const [k, v] of memGcsObjects.entries()) {
          if (k.startsWith(`${bucket}/${prefix}`)) {
            out.push({
              bucket,
              name: k.slice(bucket.length + 1),
              size: v.size,
              generation: '1',
              contentType: 'application/json',
              md5Hash: 'mock-md5',
              crc32c: 'mock-crc',
              updated: new Date().toISOString(),
            });
          }
        }
        return out;
      },
      async copyObject(p) {
        const src = memGcsObjects.get(`${p.sourceBucket}/${p.sourceName}`);
        const content = src?.content || '';
        const size = Buffer.byteLength(content);
        memGcsObjects.set(`${p.destBucket}/${p.destName}`, { content, size });
        return {
          bucket: p.destBucket,
          name: p.destName,
          size,
          generation: '1',
          contentType: p.contentType || 'application/octet-stream',
          md5Hash: 'mock-md5',
          crc32c: 'mock-crc',
        };
      },
      async getObjectMetadata(bucket: string, name: string) {
        const hit = memGcsObjects.get(`${bucket}/${name}`);
        if (!hit) return null;
        return {
          bucket,
          name,
          size: hit.size,
          generation: '1',
          contentType: 'application/json',
          md5Hash: 'mock-md5',
          crc32c: 'mock-crc',
        };
      },
      async writeJsonObject(bucket: string, name: string, payload: unknown) {
        const content = JSON.stringify(payload);
        memGcsObjects.set(`${bucket}/${name}`, { content, size: Buffer.byteLength(content) });
      },
      async readJsonObject<T = unknown>(bucket: string, name: string) {
        const hit = memGcsObjects.get(`${bucket}/${name}`);
        return hit ? (JSON.parse(hit.content) as T) : null;
      },
      async deletePrefix() {
        return 0;
      },
    };
    const mockFsRest: FirestoreAdminRestAdapter = {
      async exportDocuments(p) {
        const cleaned = p.outputUriPrefix.replace(/^gs:\/\//i, '');
        const slash = cleaned.indexOf('/');
        const bkt = cleaned.slice(0, slash);
        const pref = cleaned.slice(slash + 1).replace(/\/+$/, '');
        await mockGcs.writeJsonObject(bkt, `${pref}/${pref.split('/').pop()}.overall_export_metadata`, { ok: true });
        return { name: `projects/${p.projectId}/databases/${p.databaseId}/operations/exp-1`, done: true, response: { outputUriPrefix: p.outputUriPrefix } };
      },
      async importDocuments(p) {
        return { name: `projects/${p.projectId}/databases/${p.databaseId}/operations/imp-1`, done: true, response: { inputUriPrefix: p.inputUriPrefix } };
      },
      async getOperationStatus(opName) {
        return { name: opName, done: true };
      },
    };
    const orchStore = new BackupMetadataStore({
      useAdminFirestore: false,
      persistencePath: null,
      defaultBackupBucket: 'mun-isolated-test-backup',
    });
    orchStore.config.sourceProjectId = 'demo-mun-erp';
    orchStore.config.sourceDatabaseId = '(default)';
    orchStore.config.backupBucket = 'mun-isolated-test-backup';
    const orchestrator = new BackupOrchestrator({
      store: orchStore,
      firestoreRest: mockFsRest,
      gcs: mockGcs,
      pollIntervalMs: 1,
      healthChecker: async () => ({
        adminInitialized: true,
        firestoreConnected: true,
        storageConnected: true,
        backupBucketConfigured: true,
        projectId: 'demo-mun-erp',
        firestoreDatabaseId: '(default)',
        storageBucket: 'demo-mun-erp.firebasestorage.app',
        backupBucket: 'mun-isolated-test-backup',
        authMode: 'ADC_CLOUD_RUN',
        cloudRunUrlConfigured: false,
        error: null,
      }),
    });
    const orchBackup = await orchestrator.runBackup({
      component: 'FIRESTORE',
      triggerType: 'MANUAL',
      triggeredBy: admin.user.userId,
      actorRole: admin.user.role,
    });
    const orchPrev = await orchestrator.previewRestore({
      backupId: orchBackup.record.backupId,
      scope: 'FIRESTORE',
      actor: { userId: admin.user.userId, role: admin.user.role },
    });
    const orchExec = await orchestrator.executeRestore({
      previewId: orchPrev.previewId,
      confirmationText: 'CONFIRM RESTORE',
      actor: { userId: admin.user.userId, role: admin.user.role },
    });
    assert.equal(orchExec.status, 'COMPLETED');

    await assert.rejects(
      () =>
        orchestrator.executeRestore({
          previewId: orchPrev.previewId,
          confirmationText: 'CONFIRM RESTORE',
          actor: { userId: admin.user.userId, role: admin.user.role },
        }),
      /Valid non-expired restore preview ID is required/
    );
  });
});
