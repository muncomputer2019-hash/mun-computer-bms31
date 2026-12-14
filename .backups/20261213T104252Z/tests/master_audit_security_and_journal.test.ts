import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import * as OTPAuth from 'otpauth';
import type { Firestore } from 'firebase-admin/firestore';

import { createApp } from '../server/app.js';
import { SecurityStore } from '../server/securityStore.js';
import { Phase03Store } from '../server/phase03Store.js';
import { ErpStore } from '../server/erpStore.js';
import { CscStore } from '../server/cscStore.js';
import { AnnapurnaStore } from '../server/annapurnaStore.js';
import { FinanceStore } from '../server/finance/financeStore.js';
import { ReportStore } from '../server/reports/reportStore.js';
import { Phase08Store } from '../server/phase08/phase08Store.js';
import { QaStore } from '../server/phase09/qaStore.js';
import { decryptSensitiveField, encryptTotpSecret, hashPassword } from '../server/crypto.js';
import { issueSvgCaptcha, verifyServerCaptcha } from '../server/captchaService.js';
import { setFirestoreTestAdapter } from '../server/firebaseAdminDb.js';
import {
  MULTI_BATCH_JOURNAL_COLLECTION,
  MULTI_BATCH_JOURNAL_CHUNK_COLLECTION,
  acquireJournalLease,
  captureDomainSnapshots,
  commitDomainToFirestore,
  hydrateAllStoresFromFirestore,
  listInterruptedBatchJournals,
  pruneResolvedBatchJournals,
  recoverInterruptedBatchJournals,
  restoreDomainSnapshots,
  type StoreBundle,
} from '../server/firestoreRepo.js';

interface StoredDoc {
  id: string;
  data: Record<string, unknown>;
}

class TransactionalMockFirestore {
  private readonly cols = new Map<string, Map<string, Record<string, unknown>>>();
  public readonly failNextWriteCols = new Map<string, number>();

  private getCol(name: string): Map<string, Record<string, unknown>> {
    let m = this.cols.get(name);
    if (!m) {
      m = new Map();
      this.cols.set(name, m);
    }
    return m;
  }

  public setDocRaw(col: string, id: string, data: Record<string, unknown>): void {
    this.getCol(col).set(id, structuredClone(data));
  }

  public getDocRaw(col: string, id: string): Record<string, unknown> | undefined {
    const val = this.getCol(col).get(id);
    return val ? structuredClone(val) : undefined;
  }

  public deleteDocRaw(col: string, id: string): void {
    this.getCol(col).delete(id);
  }

  public listCollectionRaw(col: string): StoredDoc[] {
    return Array.from(this.getCol(col).entries()).map(([id, data]) => ({
      id,
      data: structuredClone(data),
    }));
  }

  private applySet(col: string, id: string, data: Record<string, unknown>, merge?: boolean): void {
    const map = this.getCol(col);
    const prev = merge ? map.get(id) ?? {} : {};
    map.set(id, structuredClone({ ...prev, ...data }));
  }

  public docRef(colName: string, docId: string) {
    return {
      id: docId,
      path: `${colName}/${docId}`,
      _col: colName,
      get: async () => {
        const d = this.getCol(colName).get(docId);
        return {
          exists: Boolean(d),
          id: docId,
          data: () => (d ? structuredClone(d) : undefined),
        };
      },
      set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
        const fails = this.failNextWriteCols.get(colName) ?? 0;
        if (fails > 0) {
          this.failNextWriteCols.set(colName, fails - 1);
          throw new Error(`Simulated transient failure on ${colName}/${docId}`);
        }
        this.applySet(colName, docId, data, Boolean(opts?.merge));
      },
      delete: async () => {
        this.getCol(colName).delete(docId);
      },
    };
  }

  public collection(colName: string) {
    return {
      doc: (docId: string) => this.docRef(colName, docId),
      limit: (n: number) => ({
        get: async () => {
          const all = Array.from(this.getCol(colName).entries()).slice(0, n);
          return {
            empty: all.length === 0,
            forEach: (cb: (d: { id: string; data: () => Record<string, unknown> }) => void) => {
              for (const [id, data] of all) {
                cb({ id, data: () => structuredClone(data) });
              }
            },
          };
        },
      }),
      get: async () => {
        const entries = Array.from(this.getCol(colName).entries());
        return {
          empty: entries.length === 0,
          forEach: (cb: (d: { id: string; data: () => Record<string, unknown> }) => void) => {
            for (const [id, data] of entries) {
              cb({ id, data: () => structuredClone(data) });
            }
          },
        };
      },
    };
  }

  public async runTransaction<T>(
    fn: (tx: {
      get: (ref: ReturnType<TransactionalMockFirestore['docRef']>) => Promise<{
        exists: boolean;
        id: string;
        data: () => Record<string, unknown> | undefined;
      }>;
      set: (
        ref: ReturnType<TransactionalMockFirestore['docRef']>,
        data: Record<string, unknown>,
        opts?: { merge?: boolean }
      ) => void;
      delete: (ref: ReturnType<TransactionalMockFirestore['docRef']>) => void;
    }) => Promise<T>
  ): Promise<T> {
    const staged: Array<{
      kind: 'set' | 'delete';
      col: string;
      id: string;
      data?: Record<string, unknown>;
      merge?: boolean;
    }> = [];
    const result = await fn({
      get: async (ref) => ref.get(),
      set: (ref, data, opts) => {
        staged.push({
          kind: 'set',
          col: ref._col,
          id: ref.id,
          data,
          merge: Boolean(opts?.merge),
        });
      },
      delete: (ref) => {
        staged.push({ kind: 'delete', col: ref._col, id: ref.id });
      },
    });
    for (const op of staged) {
      if (op.kind === 'delete') {
        this.getCol(op.col).delete(op.id);
      } else {
        this.applySet(op.col, op.id, op.data ?? {}, op.merge);
      }
    }
    return result;
  }

  public batch() {
    const ops: Array<{
      kind: 'set' | 'delete';
      col: string;
      id: string;
      data?: Record<string, unknown>;
      merge?: boolean;
    }> = [];
    return {
      set: (
        ref: ReturnType<TransactionalMockFirestore['docRef']>,
        data: Record<string, unknown>,
        opts?: { merge?: boolean }
      ) => {
        ops.push({ kind: 'set', col: ref._col, id: ref.id, data, merge: Boolean(opts?.merge) });
      },
      delete: (ref: ReturnType<TransactionalMockFirestore['docRef']>) => {
        ops.push({ kind: 'delete', col: ref._col, id: ref.id });
      },
      commit: async () => {
        for (const op of ops) {
          const fails = this.failNextWriteCols.get(op.col) ?? 0;
          if (fails > 0) {
            this.failNextWriteCols.set(op.col, fails - 1);
            throw new Error(`Simulated transient batch write failure on ${op.col}`);
          }
        }
        for (const op of ops) {
          if (op.kind === 'delete') {
            this.getCol(op.col).delete(op.id);
          } else {
            this.applySet(op.col, op.id, op.data ?? {}, op.merge);
          }
        }
      },
    };
  }
}

function createBundle(mockDb: TransactionalMockFirestore): {
  bundle: StoreBundle;
  app: ReturnType<typeof createApp>;
  securityStore: SecurityStore;
  erpStore: ErpStore;
  phase08Store: Phase08Store;
} {
  setFirestoreTestAdapter(mockDb as unknown as Firestore);
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const cscStore = new CscStore();
  const annapurnaStore = new AnnapurnaStore();
  const financeStore = new FinanceStore(securityStore, phase03Store, erpStore);
  const reportStore = new ReportStore();
  const phase08Store = new Phase08Store(securityStore, phase03Store, erpStore, financeStore, reportStore, {
    cscStore,
    annapurnaStore,
  });
  const qaStore = new QaStore();
  const app = createApp(securityStore, {
    enableRateLimit: false,
    enableReportScheduler: false,
    enableBackupScheduler: false,
    phase03Store,
    erpStore,
    financeStore,
    cscStore,
    annapurnaStore,
    reportStore,
    phase08Store,
    qaStore,
  });
  return {
    bundle: app.locals.storeBundle as StoreBundle,
    app,
    securityStore,
    erpStore,
    phase08Store,
  };
}

function seedCustomers(erpStore: ErpStore, count: number, village = 'InitialVillage'): void {
  const baseMs = Date.parse('2026-08-01T00:00:00.000Z');
  for (let i = 1; i <= count; i += 1) {
    const cid = `MCC-2026-27-${String(i).padStart(6, '0')}`;
    const iso = new Date(baseMs + i * 1000).toISOString();
    erpStore.customers.push({
      id: i,
      customerId: cid,
      referenceNo: `MCR-2026-27-${String(i).padStart(6, '0')}`,
      fullName: `Journal Test Customer ${i}`,
      fatherOrHusbandName: 'Parent',
      dob: '1990-01-01',
      gender: 'Male',
      mobile: `98${String(i).padStart(8, '0')}`,
      whatsapp: `98${String(i).padStart(8, '0')}`,
      email: '',
      village,
      postOffice: 'Juginda',
      policeStation: 'Domkal',
      district: 'Murshidabad',
      pinCode: '742406',
      presentAddress: `${village}, Domkal`,
      permanentAddress: `${village}, Domkal`,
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
      statusHistory: [],
      isArchived: false,
      deletedAt: null,
      deletedBy: null,
      createdBy: 'MC2627110001',
      createdAt: iso,
      updatedAt: iso,
    });
  }
}

function solveSvgChallenge(captchaResponse: { questionHint: string; svg: string }): string {
  const letters = Array.from(
    captchaResponse.svg.matchAll(/<text[^>]*>([A-Z0-9]+)<\/text>/gi),
    (m) => m[1]
  ).join('');
  if (letters.length > 0) return letters.toUpperCase();
  const mathMatch = captchaResponse.questionHint.match(/(\d+)\s*\+\s*(\d+)/);
  if (mathMatch) return String(Number(mathMatch[1]) + Number(mathMatch[2]));
  throw new Error(`Cannot extract CAPTCHA answer from ${captchaResponse.questionHint}`);
}

test('Master Audit C4 [MockFirestore]: Distributed journal lease contention, conflict-safe rollback, encrypted payload & bounded pruning', async () => {
  const mockDb = new TransactionalMockFirestore();
  try {
    const { bundle } = createBundle(mockDb);
    seedCustomers(bundle.erpStore, 405, 'PreCommitVillage');
    await commitDomainToFirestore('erp', bundle, { forceFull: true });

    // Capture rollback baseline and trigger partial batch 0 commit + batch 1 failure
    const preSnap = captureDomainSnapshots(['erp'], bundle);
    for (const c of bundle.erpStore.customers) {
      c.village = 'InterruptedWriteVillage';
      c.updatedAt = '2026-08-05T00:00:00.000Z';
    }
    bundle.erpStore.applications.push({
      id: 101,
      applicationNo: 'MCA-2026-27-000101',
      customerId: 'MCC-2026-27-000001',
      customerName: 'Journal Test Customer 1',
      customerMobile: '9800000001',
      serviceId: 1,
      serviceCode: 'SVC-001',
      serviceSnapshot: {
        serviceId: 1,
        serviceCode: 'SVC-001',
        serviceName: 'Pan Card',
        categoryCode: 'CAT-01',
        categoryName: 'ID',
        subcategoryCode: 'SUB-01',
        subcategoryName: 'PAN',
        govtFeeSnapshot: 107,
        serviceChargeSnapshot: 100,
        customerChargeSnapshot: 207,
        gstPercent: 0,
        gstAmount: 0,
        slaHours: 24,
        requiredDocuments: [],
        snapshotAt: '2026-08-05T00:00:00.000Z',
      },
      status: 'Submitted',
      priority: 'Normal',
      assignedStaffId: 'MC2627110001',
      documents: [],
      statusHistory: [],
      notes: [],
      createdBy: 'MC2627110001',
      createdAt: '2026-08-05T00:00:00.000Z',
      updatedAt: '2026-08-05T00:00:00.000Z',
    } as never);

    mockDb.failNextWriteCols.set('applications', 1);
    await assert.rejects(
      () => commitDomainToFirestore('erp', bundle, { skipAutoCompensate: true }),
      /Simulated transient batch write failure on applications/i
    );
    restoreDomainSnapshots(bundle, preSnap);

    const interrupted = await listInterruptedBatchJournals(mockDb as unknown as Firestore);
    assert.equal(interrupted.length, 1);
    const jId = interrupted[0].journalId;

    // 1. Verify stored journal & chunks DO NOT leak plaintext customer names/villages
    const storedManifest = mockDb.getDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, jId);
    assert.ok(storedManifest);
    const chunkSerialized = JSON.stringify(
      mockDb.listCollectionRaw(MULTI_BATCH_JOURNAL_CHUNK_COLLECTION)
    );
    const manifestSerialized = JSON.stringify(storedManifest);
    assert.equal(manifestSerialized.includes('InterruptedWriteVillage'), false);
    assert.equal(chunkSerialized.includes('InterruptedWriteVillage'), false);
    assert.equal(chunkSerialized.includes('Journal Test Customer 1'), false);

    // 2. Active distributed lease held by worker-A must block worker-B recovery
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, jId, {
      ...storedManifest,
      leaseOwner: 'worker-A-active',
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const skippedWhileLeased = await recoverInterruptedBatchJournals(mockDb as unknown as Firestore, {
      mode: 'rollback',
      workerId: 'worker-B-competing',
    });
    assert.equal(skippedWhileLeased.detectedCount, 0);
    assert.equal(skippedWhileLeased.recoveredCount, 0);
    assert.equal(
      await acquireJournalLease(mockDb as unknown as Firestore, jId, 'worker-B-competing'),
      false
    );

    // 3. Once lease expires, simulate concurrent newer writes on doc #2 (modified) & doc #3 (deleted)
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, jId, {
      ...storedManifest,
      leaseOwner: 'worker-A-crashed',
      leaseExpiresAt: new Date(Date.now() - 5_000).toISOString(),
    });
    const doc2 = mockDb.getDocRaw('erp_customers', 'MCC-2026-27-000002')!;
    mockDb.setDocRaw('erp_customers', 'MCC-2026-27-000002', {
      ...doc2,
      village: 'NewerConcurrentWriterVillage',
      updatedAt: '2026-08-06T00:00:00.000Z',
    });
    mockDb.deleteDocRaw('erp_customers', 'MCC-2026-27-000003');

    const conflictSafeReport = await recoverInterruptedBatchJournals(mockDb as unknown as Firestore, {
      mode: 'rollback',
      workerId: 'worker-B-recovery',
      stores: bundle,
    });
    assert.equal(conflictSafeReport.detectedCount, 1);
    assert.equal(conflictSafeReport.recoveredCount, 1);
    assert.equal(conflictSafeReport.recoveredJournals[0].skippedConflicts, 2);

    // Untouched doc #1 rolled back; newer concurrent edit (#2) & delete (#3) were NOT clobbered
    assert.equal(
      mockDb.getDocRaw('erp_customers', 'MCC-2026-27-000001')?.village,
      'PreCommitVillage'
    );
    assert.equal(
      mockDb.getDocRaw('erp_customers', 'MCC-2026-27-000002')?.village,
      'NewerConcurrentWriterVillage'
    );
    assert.equal(mockDb.getDocRaw('erp_customers', 'MCC-2026-27-000003'), undefined);

    // Repeat recovery must be strictly idempotent
    const secondRun = await recoverInterruptedBatchJournals(mockDb as unknown as Firestore, {
      mode: 'rollback',
    });
    assert.equal(secondRun.detectedCount, 0);
    assert.equal(secondRun.recoveredCount, 0);

    // 4. Backward compatibility for legacy unencrypted plain-JSON journals + bounded pruning
    const legacyPlainPayload = JSON.stringify({
      ops: [
        {
          collection: 'erp_customers',
          id: 'MCC-2026-27-000004',
          data: { ...mockDb.getDocRaw('erp_customers', 'MCC-2026-27-000004'), village: 'LegacyDirty' },
        },
      ],
      preImages: [
        {
          collection: 'erp_customers',
          id: 'MCC-2026-27-000004',
          existed: true,
          data: mockDb.getDocRaw('erp_customers', 'MCC-2026-27-000004'),
        },
      ],
    });
    mockDb.setDocRaw('erp_customers', 'MCC-2026-27-000004', {
      ...mockDb.getDocRaw('erp_customers', 'MCC-2026-27-000004'),
      village: 'LegacyDirty',
    });
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, 'MBJ-LEGACY-PLAIN', {
      journalId: 'MBJ-LEGACY-PLAIN',
      context: 'legacyTest',
      domain: 'erp',
      status: 'FAILED_PARTIAL',
      totalOps: 401,
      totalBatches: 2,
      committedBatches: 1,
      committedOpsCount: 400,
      sharded: false,
      chunkCount: 0,
      chunkIds: [],
      totalBytes: Buffer.byteLength(legacyPlainPayload, 'utf8'),
      payloadSha256: '',
      payloadJson: legacyPlainPayload,
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z',
    });
    const legacyRep = await recoverInterruptedBatchJournals(mockDb as unknown as Firestore, {
      mode: 'rollback',
    });
    assert.equal(legacyRep.recoveredCount, 1);
    assert.equal(
      mockDb.getDocRaw('erp_customers', 'MCC-2026-27-000004')?.village,
      'PreCommitVillage'
    );

    // Prune expired / excess resolved journals cleanly while keeping active IN_PROGRESS intact
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, 'MBJ-OLD-RESOLVED', {
      journalId: 'MBJ-OLD-RESOLVED',
      status: 'COMPLETED',
      resolvedAt: new Date(Date.now() - 10 * 86_400_000).toISOString(),
      chunkIds: [],
    });
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, 'MBJ-ACTIVE-KEEP', {
      journalId: 'MBJ-ACTIVE-KEEP',
      status: 'IN_PROGRESS',
      leaseOwner: 'worker-Z',
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      chunkIds: [],
    });
    const pruned = await pruneResolvedBatchJournals(mockDb as unknown as Firestore, {
      maxRetained: 2,
    });
    assert.ok(pruned >= 1);
    assert.equal(mockDb.getDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, 'MBJ-OLD-RESOLVED'), undefined);
    assert.ok(mockDb.getDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, 'MBJ-ACTIVE-KEEP'));

    // Fresh hydration should still detect only MBJ-ACTIVE-KEEP if unleased (here it's leased)
    mockDb.deleteDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, 'MBJ-ACTIVE-KEEP');
    const fresh = createBundle(mockDb);
    await hydrateAllStoresFromFirestore(fresh.bundle);
    assert.equal(fresh.erpStore.customers.length, 404);
  } finally {
    setFirestoreTestAdapter(null);
  }
});

test('Master Audit C2 [Unit]: Non-exact scoped restore preserves deleted service/category/application tombstones while exactRestore replaces them', () => {
  const sec = new SecurityStore();
  const p3 = new Phase03Store();
  const erp = new ErpStore(sec, p3);

  erp.deletedServiceIds.add('SVC-LIVE-DEL');
  erp.deletedServiceCodes.add('CODE-LIVE-DEL');
  erp.deletedCategoryCodes.add('CAT-LIVE-DEL');
  erp.deletedSubcategoryCodes.add('SUB-LIVE-DEL');
  erp.deletedCustomerIds.add('MCC-LIVE-DEL');
  erp.deletedApplicationNos.add('MCA-LIVE-DEL');

  erp.hydrateSnapshot(
    {
      deletedServiceIds: ['SVC-SNAP-DEL'],
      customers: [],
    },
    { exactRestore: false }
  );

  assert.ok(erp.deletedServiceIds.has('SVC-LIVE-DEL'));
  assert.ok(erp.deletedServiceIds.has('SVC-SNAP-DEL'));
  assert.ok(erp.deletedServiceCodes.has('CODE-LIVE-DEL'));
  assert.ok(erp.deletedCategoryCodes.has('CAT-LIVE-DEL'));
  assert.ok(erp.deletedSubcategoryCodes.has('SUB-LIVE-DEL'));
  assert.ok(erp.deletedCustomerIds.has('MCC-LIVE-DEL'));
  assert.ok(erp.deletedApplicationNos.has('MCA-LIVE-DEL'));

  erp.hydrateSnapshot(
    {
      deletedServiceIds: ['SVC-EXACT-ONLY'],
      deletedServiceCodes: [],
      deletedCategoryCodes: [],
      deletedSubcategoryCodes: [],
      deletedCustomerIds: [],
      deletedApplicationNos: [],
      customers: [],
    },
    { exactRestore: true }
  );

  assert.equal(erp.deletedServiceIds.has('SVC-LIVE-DEL'), false);
  assert.equal(erp.deletedServiceIds.has('SVC-EXACT-ONLY'), true);
  assert.equal(erp.deletedApplicationNos.has('MCA-LIVE-DEL'), false);
});

test('Master Audit B [Unit]: Phase08Store encrypts cloudCredentialEncrypted at rest and preserves snapshot roundtrip', () => {
  const sec = new SecurityStore();
  const p3 = new Phase03Store();
  const erp = new ErpStore(sec, p3);
  const fin = new FinanceStore(sec, p3, erp);
  const rep = new ReportStore();
  const p8 = new Phase08Store(sec, p3, erp, fin, rep);

  const rawSecret = 'sk_live_cloud_backup_token_998877';
  p8.configureCloudStorage({
    providerName: 'GCS Bucket',
    endpointOrPath: 'https://storage.example.test/backups',
    credentialsSecret: rawSecret,
  });

  const internalBefore = (p8 as unknown as { cloudCredentialEncrypted: string | null })
    .cloudCredentialEncrypted;
  assert.ok(internalBefore);
  assert.notEqual(internalBefore, rawSecret);
  assert.equal(decryptSensitiveField(internalBefore!), rawSecret);

  const snap = p8.exportSnapshot();
  assert.ok(snap.cloudCredentialSealed);
  assert.equal(JSON.stringify(snap).includes(rawSecret), false);

  const p8Restored = new Phase08Store(sec, p3, erp, fin, rep);
  p8Restored.hydrateSnapshot(snap, { exactRestore: true });
  const internalAfter = (p8Restored as unknown as { cloudCredentialEncrypted: string | null })
    .cloudCredentialEncrypted;
  assert.ok(internalAfter);
  assert.notEqual(internalAfter, rawSecret);
  assert.equal(decryptSensitiveField(internalAfter!), rawSecret);
});

test('Master Audit D [MockFirestore][Integration]: Cross-instance cap1., ch1., ch2., ch3., and fp1. replay attacks fail closed across independent servers', async () => {
  const mockDb = new TransactionalMockFirestore();
  let serverA: http.Server | null = null;
  let serverB: http.Server | null = null;
  const prevFast2Sms = process.env.FAST2SMS_API_KEY;
  process.env.FAST2SMS_API_KEY = '';

  try {
    const instA = createBundle(mockDb);
    const instB = createBundle(mockDb);

    // Sync Admin password + TOTP secret so both independent instances share identical user credentials
    const totpSecret = new OTPAuth.Secret({ size: 20 });
    const sharedPwdHash = hashPassword('AuditAdmin#12345');
    const sharedTotpEnc = encryptTotpSecret(totpSecret.base32);
    const adminA = instA.securityStore.findUserByUserId('MC2627110001')!;
    const adminB = instB.securityStore.findUserByUserId('MC2627110001')!;
    for (const u of [adminA, adminB]) {
      u.passwordHash = sharedPwdHash;
      u.passwordAlgo = 'bcrypt-12';
      u.totpEnabled = true;
      u.totpSecretEncrypted = sharedTotpEnc;
      u.mustChangePassword = false;
      u.passwordMigrationRequired = false;
      u.isFirstLogin = false;
      u.passwordChanged = true;
    }

    serverA = http.createServer(instA.app);
    serverB = http.createServer(instB.app);
    await new Promise<void>((resolve) => serverA!.listen(0, resolve));
    await new Promise<void>((resolve) => serverB!.listen(0, resolve));
    const urlA = `http://127.0.0.1:${(serverA.address() as AddressInfo).port}`;
    const urlB = `http://127.0.0.1:${(serverB.address() as AddressInfo).port}`;

    // 1. Cross-instance cap1. CAPTCHA replay test
    const capIssued = issueSvgCaptcha(instA.securityStore);
    assert.ok(capIssued.captchaId.startsWith('cap1.'));
    const capAnswer = solveSvgChallenge(capIssued);

    const firstVerify = await verifyServerCaptcha({
      store: instA.securityStore,
      captchaId: capIssued.captchaId,
      captchaAnswer: capAnswer,
    });
    assert.equal(firstVerify.valid, true);

    const replayOnB = await verifyServerCaptcha({
      store: instB.securityStore,
      captchaId: capIssued.captchaId,
      captchaAnswer: capAnswer,
    });
    assert.equal(replayOnB.valid, false);

    // 2. Cross-instance 4-layer auth replay: ch1. -> ch2. -> ch3. across Instance A & B
    const step1Resp = await fetch(`${urlA}/api/auth/login-credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'AuditCrossInstanceUA' },
      body: JSON.stringify({ userId: 'MC2627110001', password: 'AuditAdmin#12345' }),
    });
    assert.equal(step1Resp.status, 200);
    const step1Json = (await step1Resp.json()) as { data: { challengeId: string } };
    const ch1Id = step1Json.data.challengeId;
    assert.ok(ch1Id.startsWith('ch1.'));

    // Fetch & solve CAPTCHA on A, advance ch1Id -> ch2Id on A
    const capARes = await fetch(`${urlA}/api/auth/captcha`);
    const capA = (await capARes.json()) as {
      data: { challengeId: string; svg: string; questionHint: string };
    };
    const step2Resp = await fetch(`${urlA}/api/auth/verify-captcha`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'AuditCrossInstanceUA' },
      body: JSON.stringify({
        challengeId: ch1Id,
        captchaId: capA.data.challengeId,
        captchaAnswer: solveSvgChallenge(capA.data),
      }),
    });
    assert.equal(step2Resp.status, 200);
    const step2Json = (await step2Resp.json()) as {
      data: { challengeId: string; sandboxOtpPreview?: string };
    };
    const ch2Id = step2Json.data.challengeId;
    const smsOtp = step2Json.data.sandboxOtpPreview!;
    assert.ok(ch2Id.startsWith('ch2.'));
    assert.ok(/^\d{6}$/.test(smsOtp));

    // Replay consumed ch1Id on Instance B -> must return 403
    const capBRes = await fetch(`${urlB}/api/auth/captcha`);
    const capB = (await capBRes.json()) as {
      data: { challengeId: string; svg: string; questionHint: string };
    };
    const ch1ReplayOnB = await fetch(`${urlB}/api/auth/verify-captcha`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'AuditCrossInstanceUA' },
      body: JSON.stringify({
        challengeId: ch1Id,
        captchaId: capB.data.challengeId,
        captchaAnswer: solveSvgChallenge(capB.data),
      }),
    });
    assert.equal(ch1ReplayOnB.status, 403);

    // Advance ch2Id -> ch3Id on Instance B (Layer 3 -> Layer 4 TOTP required)
    const step3OnB = await fetch(`${urlB}/api/auth/verify-sms-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'AuditCrossInstanceUA' },
      body: JSON.stringify({ challengeId: ch2Id, otp: smsOtp }),
    });
    assert.equal(step3OnB.status, 200);
    const step3Json = (await step3OnB.json()) as {
      data: { challengeId: string; nextStep: string };
    };
    assert.equal(step3Json.data.nextStep, 'TOTP');
    const ch3Id = step3Json.data.challengeId;
    assert.ok(ch3Id.startsWith('ch3.'), 'Expected ch3 TOTP challenge after SMS OTP verification');

    // Replay consumed ch2Id on Instance A -> must return 403
    const ch2ReplayOnA = await fetch(`${urlA}/api/auth/verify-sms-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'AuditCrossInstanceUA' },
      body: JSON.stringify({ challengeId: ch2Id, otp: smsOtp }),
    });
    assert.equal(ch2ReplayOnA.status, 403);

    // Complete Layer 4 TOTP verification on Instance B across instances!
    const currentStep = Math.floor(Date.now() / 30_000);
    const loginTotpObj = new OTPAuth.TOTP({
      issuer: 'MUN COMPUTER',
      label: adminB.userId,
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: totpSecret,
    });
    const loginTotpCode = loginTotpObj.generate({ timestamp: currentStep * 30_000 });
    const step4OnB = await fetch(`${urlB}/api/auth/verify-totp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'AuditCrossInstanceUA' },
      body: JSON.stringify({ challengeId: ch3Id, code: loginTotpCode }),
    });
    assert.equal(step4OnB.status, 200);
    const step4Json = (await step4OnB.json()) as {
      data: { accessToken: string; user: { userId: string } };
    };
    assert.ok(step4Json.data.accessToken, 'Expected accessToken after TOTP verification');
    assert.equal(step4Json.data.user.userId, 'MC2627110001');

    // Replay consumed ch3Id on Instance A -> must return 403
    const ch3ReplayOnA = await fetch(`${urlA}/api/auth/verify-totp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'AuditCrossInstanceUA' },
      body: JSON.stringify({ challengeId: ch3Id, code: loginTotpCode }),
    });
    assert.equal(ch3ReplayOnA.status, 403);

    // Cross-instance post-login TOTP enrollment on B + verification/replay check on A
    const authedHeaders = {
      'Content-Type': 'application/json',
      'User-Agent': 'AuditCrossInstanceUA',
      Authorization: `Bearer ${step4Json.data.accessToken}`,
    };
    const setupRes = await fetch(`${urlB}/api/auth/totp/setup`, {
      method: 'POST',
      headers: authedHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(setupRes.status, 200);
    const setupJson = (await setupRes.json()) as { data: { manualSecret: string } };
    const totpObj = new OTPAuth.TOTP({
      issuer: 'MUN COMPUTER',
      label: adminA.userId,
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(setupJson.data.manualSecret),
    });
    const confirmStep = currentStep + 1;
    const confirmCode = totpObj.generate({ timestamp: confirmStep * 30_000 });
    const confirmOnB = await fetch(`${urlB}/api/auth/totp/confirm-setup`, {
      method: 'POST',
      headers: authedHeaders,
      body: JSON.stringify({ code: confirmCode }),
    });
    assert.equal(confirmOnB.status, 200);

    // Sync enrolled user + active session to Instance A and verify replay of same TOTP step fails with 401 on A
    const adminSynced = instB.securityStore.findUserByUserId('MC2627110001')!;
    adminA.totpSecretEncrypted = adminSynced.totpSecretEncrypted;
    adminA.totpEnabled = adminSynced.totpEnabled;
    adminA.recoveryCodeHashes = adminSynced.recoveryCodeHashes;
    adminA.lastTotpStepUsed = adminSynced.lastTotpStepUsed;
    for (const [tok, sess] of instB.securityStore.sessions.entries()) {
      instA.securityStore.sessions.set(tok, structuredClone(sess));
    }

    const replayTotpOnA = await fetch(`${urlA}/api/auth/totp/verify-code`, {
      method: 'POST',
      headers: authedHeaders,
      body: JSON.stringify({ code: confirmCode }),
    });
    assert.equal(replayTotpOnA.status, 401);

    // 3. Cross-instance fp1. password reset resend + completion replay blocking
    const mgrA = instA.securityStore.findUserByUserId('MC2627110002')!;
    const mgrB = instB.securityStore.findUserByUserId('MC2627110002')!;
    mgrA.totpEnabled = false;
    mgrA.totpSecretEncrypted = undefined;
    mgrB.totpEnabled = false;
    mgrB.totpSecretEncrypted = undefined;
    instA.securityStore.otpResendCooldownMs = 0;
    instB.securityStore.otpResendCooldownMs = 0;

    const fpInitRes = await fetch(`${urlA}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: mgrA.userId }),
    });
    assert.equal(fpInitRes.status, 200);
    const fpInitJson = (await fpInitRes.json()) as { data: { challengeId: string } };
    const fp1Initial = fpInitJson.data.challengeId;
    assert.ok(fp1Initial.startsWith('fp1.'));

    // Resend on Instance B -> rotates & consumes fp1Initial in Firestore
    const fpResendB = await fetch(`${urlB}/api/auth/resend-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId: fp1Initial }),
    });
    assert.equal(fpResendB.status, 200);
    const fpResendJson = (await fpResendB.json()) as {
      data: { challengeId: string; sandboxOtpPreview?: string };
    };
    const fp1Resent = fpResendJson.data.challengeId;
    const resetOtp = fpResendJson.data.sandboxOtpPreview!;
    assert.ok(fp1Resent.startsWith('fp1.'));
    assert.notEqual(fp1Resent, fp1Initial);

    // Attempting to use superseded fp1Initial on Instance A fails closed (400)
    const fpReplaySuperseded = await fetch(`${urlA}/api/auth/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        challengeId: fp1Initial,
        otp: '000000',
        newPassword: 'StaffNew#Password91',
        confirmPassword: 'StaffNew#Password91',
      }),
    });
    assert.equal(fpReplaySuperseded.status, 400);

    // Complete password reset on Instance A using fp1Resent
    const fpResetA = await fetch(`${urlA}/api/auth/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        challengeId: fp1Resent,
        otp: resetOtp,
        newPassword: 'StaffNew#Password91',
        confirmPassword: 'StaffNew#Password91',
      }),
    });
    assert.equal(fpResetA.status, 200);

    // Replaying consumed fp1Resent on Instance B fails closed (400)
    const fpReplayUsedOnB = await fetch(`${urlB}/api/auth/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        challengeId: fp1Resent,
        otp: resetOtp,
        newPassword: 'StaffNew#Password92',
        confirmPassword: 'StaffNew#Password92',
      }),
    });
    assert.equal(fpReplayUsedOnB.status, 400);
  } finally {
    setFirestoreTestAdapter(null);
    if (prevFast2Sms === undefined) delete process.env.FAST2SMS_API_KEY;
    else process.env.FAST2SMS_API_KEY = prevFast2Sms;
    await Promise.all([
      serverA ? new Promise<void>((r) => serverA!.close(() => r())) : Promise.resolve(),
      serverB ? new Promise<void>((r) => serverB!.close(() => r())) : Promise.resolve(),
    ]);
  }
});
