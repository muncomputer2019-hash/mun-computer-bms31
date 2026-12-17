import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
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
import { encryptSensitiveField, encryptTotpSecret, hashPassword } from '../server/crypto.js';
import { hmacOtp } from '../server/captchaCrypto.js';
import { verifyServerCaptcha } from '../server/captchaService.js';
import {
  setFirestoreTestAdapter,
  syncOtpChallengeToFirebase,
  inspectOtpChallengeInFirebase,
} from '../server/firebaseAdminDb.js';
import {
  MULTI_BATCH_JOURNAL_COLLECTION,
  MULTI_BATCH_JOURNAL_CHUNK_COLLECTION,
  acquireJournalLease,
  verifyAndRenewJournalLease,
  recoverInterruptedBatchJournals,
  pruneResolvedBatchJournals,
  commitDomainToFirestore,
  type StoreBundle,
} from '../server/firestoreRepo.js';
import { validateCloudRunForwardUrl, tryForwardToCloudRun } from '../server/backup/backupRoutes.js';
import { performFourLayerLogin, createTestUser, extractCookiesFromHeaders } from './testAuthHelper.js';
import type { OtpChallenge, ServerUser } from '../server/types.js';

class TransactionalMockFirestore {
  private readonly cols = new Map<string, Map<string, Record<string, unknown>>>();
  public readonly failNextWriteCols = new Map<string, number>();
  public onBeforeBatchCommit?: (
    ops: Array<{ kind: 'set' | 'delete'; col: string; id: string; data?: Record<string, unknown> }>
  ) => void;
  public onDocGet?: (col: string, id: string) => void;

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

  public listCollectionRaw(col: string): Array<{ id: string; data: Record<string, unknown> }> {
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
        this.onDocGet?.(colName, docId);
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
          throw new Error(`Simulated failure on ${colName}/${docId}`);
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
    if (staged.length > 0 && this.onBeforeBatchCommit) {
      this.onBeforeBatchCommit(staged);
    }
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
        this.onBeforeBatchCommit?.(ops);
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

function createTestBundle(mockDb?: TransactionalMockFirestore) {
  if (mockDb) {
    setFirestoreTestAdapter(mockDb as unknown as Firestore);
  }
  const securityStore = new SecurityStore();
  const seededAdmin = securityStore.findUserByUserId('MC2627110001');
  if (seededAdmin) {
    seededAdmin.passwordHash = hashPassword('AuditPass#12345');
    seededAdmin.passwordAlgo = 'bcrypt-12';
    seededAdmin.mustChangePassword = false;
    seededAdmin.passwordMigrationRequired = false;
    seededAdmin.isFirstLogin = false;
    seededAdmin.passwordChanged = true;
  }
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
    phase03Store,
    erpStore,
    financeStore,
    phase08Store,
    qaStore,
  };
}

async function reqApi(
  baseUrl: string,
  method: string,
  urlPath: string,
  body?: unknown,
  cookies: Record<string, string> = {}
) {
  const cookieHeader = Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      ...(cookies.mun_csrf ? { 'X-CSRF-Token': cookies.mun_csrf } : {}),
      'User-Agent': 'DevilsAdvocateTestUA',
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  const setCookies =
    typeof (res.headers as any).getSetCookie === 'function'
      ? (res.headers as any).getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie')!]
        : [];
  return { status: res.status, text, json, cookies: extractCookiesFromHeaders(setCookies) };
}

function seedSimpleCustomer(erpStore: ErpStore, idx: number, overrides: Partial<(typeof erpStore.customers)[0]> = {}) {
  const iso = new Date('2026-09-01T00:00:00.000Z').toISOString();
  const cid = `MCC-2026-27-${String(idx).padStart(6, '0')}`;
  const rec = {
    id: idx,
    customerId: cid,
    referenceNo: `MCR-2026-27-${String(idx).padStart(6, '0')}`,
    fullName: `DA Customer ${idx}`,
    fatherOrHusbandName: 'Parent',
    dob: '1992-01-01',
    gender: 'Male' as const,
    mobile: `97${String(idx).padStart(8, '0')}`,
    whatsapp: `97${String(idx).padStart(8, '0')}`,
    email: '',
    village: 'Juginda',
    postOffice: 'Juginda',
    policeStation: 'Domkal',
    district: 'Murshidabad',
    pinCode: '742406',
    presentAddress: 'Juginda, Domkal',
    permanentAddress: 'Juginda, Domkal',
    sameAsPresent: true,
    segment: 'Regular' as const,
    crmTag: 'New' as const,
    status: 'Active' as const,
    verificationStatus: 'Unverified' as const,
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
    ...overrides,
  };
  erpStore.customers.push(rec);
  return rec;
}

test('DA-P0-1 [Unit+Integration]: Bare email spoofing cannot escalate to Master Admin in stores or API routes', async () => {
  const mockDb = new TransactionalMockFirestore();
  let server: http.Server | null = null;
  try {
    const inst = createTestBundle(mockDb);
    const { securityStore, phase08Store, qaStore } = inst;

    // 1. Direct unit checks: spoofed email on STAFF, MANAGER, and secondary ADMIN
    const baseStaff: ServerUser = {
      ...securityStore.findUserByUserId('MC2627110001')!,
      id: 9001,
      userId: 'MC2627220099',
      firebaseUid: 'spoofed-staff-uid',
      role: 'STAFF',
      isMasterAdmin: false,
      email: 'sarminakhatun482@gmail.com',
    };
    assert.equal(securityStore.isMasterAdminUser(baseStaff), false);

    const pinnedManagerSpoofed: ServerUser = {
      ...baseStaff,
      id: 9002,
      userId: 'MC2627110002',
      firebaseUid: 'fVhllWK74PaSS8Hr6ZzSltsx0Az2',
      role: 'ADMIN',
      isMasterAdmin: true,
      email: 'sarminakhatun482@gmail.com',
    };
    assert.equal(securityStore.isMasterAdminUser(pinnedManagerSpoofed), false);

    const secondaryAdminSpoofed: ServerUser = {
      ...baseStaff,
      id: 9003,
      userId: 'MC2627110099',
      firebaseUid: 'secondary-admin-uid',
      role: 'ADMIN',
      isMasterAdmin: false,
      email: 'sarminakhatun482@gmail.com',
    };
    assert.equal(securityStore.isMasterAdminUser(secondaryAdminSpoofed), false);

    // Master Admin itself still recognized
    const realMaster = securityStore.findUserByUserId('MC2627110001')!;
    assert.equal(securityStore.isMasterAdminUser(realMaster), true);

    // phase08Store.reviewPermanentDelete rejects spoofed-email non-master
    assert.throws(
      () =>
        phase08Store.reviewPermanentDelete({
          requestId: 'DEL-NONEXISTENT',
          actor: secondaryAdminSpoofed,
          decision: 'APPROVED',
          remarks: 'spoof test',
        }),
      /Forbidden|Master Admin/i
    );

    // qaStore.approveRelease rejects spoofed-email non-master and pinned manager
    assert.throws(
      () =>
        qaStore.approveRelease({
          actor: secondaryAdminSpoofed,
          releaseVersion: '1.1.0',
          releaseNotes: 'spoof',
        }),
      /Forbidden|Master Admin/i
    );
    assert.throws(
      () =>
        qaStore.approveRelease({
          actor: pinnedManagerSpoofed,
          releaseVersion: '1.1.0',
          releaseNotes: 'spoof',
        }),
      /Forbidden|Master Admin/i
    );

    // 2. HTTP route checks: PUT /api/users/:id, POST /api/users, POST /api/registration-requests
    server = http.createServer(inst.app);
    await new Promise<void>((r) => server!.listen(0, r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const adminLogin = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', 'AuditPass#12345');
    const createdStaff = await createTestUser(baseUrl, adminLogin.cookies, {
      role: 'STAFF',
      fullName: 'DA Staff User',
      mobile: '9830011223',
      email: 'dastaff@example.test',
    });

    // POST /api/users with reserved core admin email -> 403
    const createReserved = await reqApi(
      baseUrl,
      'POST',
      '/api/users',
      {
        fullName: 'Spoof Attempt',
        role: 'STAFF',
        mobile: '+919830011224',
        email: 'SarminaKhatun482@GMAIL.com',
        address: 'Domkal Service Desk, Murshidabad',
        departmentCode: 'DEPT-CSC',
        useStandardDefaultPassword: true,
      },
      adminLogin.cookies
    );
    assert.equal(createReserved.status, 403);

    // POST /api/users with reserved core manager email -> 403
    const createReservedMgr = await reqApi(
      baseUrl,
      'POST',
      '/api/users',
      {
        fullName: 'Spoof Mgr Attempt',
        role: 'STAFF',
        mobile: '+919830011225',
        email: 'mamunreja482@gmail.com',
        address: 'Domkal Service Desk, Murshidabad',
        departmentCode: 'DEPT-CSC',
        useStandardDefaultPassword: true,
      },
      adminLogin.cookies
    );
    assert.equal(createReservedMgr.status, 403);

    // Staff attempting self-email change via PUT /api/users/:id -> 403
    const staffLogin = await performFourLayerLogin(
      baseUrl,
      securityStore,
      createdStaff.userId,
      createdStaff.password
    );
    const selfSpoof = await reqApi(
      baseUrl,
      'PUT',
      `/api/users/${encodeURIComponent(createdStaff.userId)}`,
      { email: 'sarminakhatun482@gmail.com' },
      staffLogin.cookies
    );
    assert.equal(selfSpoof.status, 403);
    assert.equal(
      securityStore.findUserByUserId(createdStaff.userId)?.email.toLowerCase(),
      'dastaff@example.test'
    );

    // POST /api/registration-requests with reserved core email -> 403
    const regReserved = await reqApi(
      baseUrl,
      'POST',
      '/api/registration-requests',
      {
        applicantName: 'Public Spoof',
        role: 'STAFF',
        mobile: '9830099887',
        email: 'sarminakhatun482@gmail.com',
        address: 'Juginda, Domkal, Murshidabad',
        useStandardDefaultPassword: true,
        mobileVerificationToken: 'dummy-token',
      },
      adminLogin.cookies
    );
    assert.equal(regReserved.status, 403);
  } finally {
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    setFirestoreTestAdapter(null);
  }
});

test('DA-P1-1 [MockFirestore]: Journal lease fencing prevents stale worker writes, chunk deletion, and clearing active worker lease', async () => {
  const mockDb = new TransactionalMockFirestore();
  try {
    setFirestoreTestAdapter(mockDb as unknown as Firestore);
    const jId = 'MBJ-LEASE-FENCE-001';
    const chunkId = `${jId}_chunk_0`;

    const plainPayload = JSON.stringify({
      ops: [{ collection: 'erp_customers', id: 'C-1', data: { name: 'AfterOp1' } }],
      preImages: [{ collection: 'erp_customers', id: 'C-1', existed: true, data: { name: 'Before' } }],
    });
    const sealed = JSON.stringify({ v: 2, sealed: encryptSensitiveField(plainPayload) });

    mockDb.setDocRaw('erp_customers', 'C-1', { name: 'AfterOp1' });
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_CHUNK_COLLECTION, chunkId, {
      journalId: jId,
      chunkIndex: 0,
      chunkData: sealed,
      updatedAt: new Date().toISOString(),
    });
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, jId, {
      journalId: jId,
      status: 'FAILED_PARTIAL',
      committedBatches: 1,
      totalBatches: 2,
      totalOps: 1,
      sharded: true,
      chunkCount: 1,
      chunkIds: [chunkId],
      leaseOwner: null,
      leaseExpiresAt: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    // Worker A acquires lease; verify succeeds
    const gotA = await acquireJournalLease(mockDb as unknown as Firestore, jId, 'worker-A', 5_000);
    assert.equal(gotA, true);
    assert.equal(
      await verifyAndRenewJournalLease(mockDb as unknown as Firestore, jId, 'worker-A'),
      true
    );

    // Worker B cannot hijack active lease
    assert.equal(
      await acquireJournalLease(mockDb as unknown as Firestore, jId, 'worker-B', 60_000),
      false
    );

    // Expire Worker A lease, Worker B acquires it
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, jId, {
      ...mockDb.getDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, jId)!,
      leaseExpiresAt: new Date(Date.now() - 1_000).toISOString(),
    });
    assert.equal(
      await verifyAndRenewJournalLease(mockDb as unknown as Firestore, jId, 'worker-A'),
      false
    );
    const gotB = await acquireJournalLease(mockDb as unknown as Firestore, jId, 'worker-B', 60_000);
    assert.equal(gotB, true);
    assert.equal(
      await verifyAndRenewJournalLease(mockDb as unknown as Firestore, jId, 'worker-A'),
      false
    );

    // Simulate Worker A losing lease mid-flight after acquireJournalLease (right as chunk is read)
    const jIdMid = 'MBJ-LEASE-MIDFLIGHT-002';
    const chunkIdMid = `${jIdMid}_chunk_0`;
    mockDb.setDocRaw('erp_customers', 'C-MID', { name: 'AfterOp1' });
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_CHUNK_COLLECTION, chunkIdMid, {
      journalId: jIdMid,
      chunkIndex: 0,
      chunkData: JSON.stringify({
        v: 2,
        sealed: encryptSensitiveField(
          JSON.stringify({
            ops: [{ collection: 'erp_customers', id: 'C-MID', data: { name: 'AfterOp1' } }],
            preImages: [
              { collection: 'erp_customers', id: 'C-MID', existed: true, data: { name: 'Before' } },
            ],
          })
        ),
      }),
      updatedAt: new Date().toISOString(),
    });
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, jIdMid, {
      journalId: jIdMid,
      status: 'FAILED_PARTIAL',
      committedBatches: 1,
      totalBatches: 2,
      totalOps: 1,
      sharded: true,
      chunkCount: 1,
      chunkIds: [chunkIdMid],
      leaseOwner: null,
      leaseExpiresAt: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    let hijacked = false;
    mockDb.onDocGet = (col, id) => {
      if (!hijacked && col === MULTI_BATCH_JOURNAL_CHUNK_COLLECTION && id === chunkIdMid) {
        hijacked = true;
        // Worker B legitimately takes over after simulated GC pause & expiry
        mockDb.setDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, jIdMid, {
          ...mockDb.getDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, jIdMid)!,
          leaseOwner: 'worker-B',
          leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
        });
      }
    };

    const staleReport = await recoverInterruptedBatchJournals(mockDb as unknown as Firestore, {
      mode: 'rollback',
      journalIds: [jIdMid],
      workerId: 'worker-A',
    });
    mockDb.onDocGet = undefined;

    assert.equal(staleReport.recoveredCount, 0);
    // Stale Worker A did NOT overwrite C-MID, did NOT delete chunk, did NOT clear Worker B's lease
    assert.deepEqual(mockDb.getDocRaw('erp_customers', 'C-MID'), { name: 'AfterOp1' });
    assert.ok(mockDb.getDocRaw(MULTI_BATCH_JOURNAL_CHUNK_COLLECTION, chunkIdMid));
    const manifestMid = mockDb.getDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, jIdMid)!;
    assert.equal(manifestMid.leaseOwner, 'worker-B');
    assert.equal(manifestMid.status, 'FAILED_PARTIAL');

    // Corrupted payload must NOT clear another worker's lease if ownership changed mid-read
    const jIdCorrupt = 'MBJ-CORRUPT-003';
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, jIdCorrupt, {
      journalId: jIdCorrupt,
      status: 'FAILED_PARTIAL',
      committedBatches: 1,
      totalBatches: 2,
      totalOps: 1,
      sharded: true,
      chunkCount: 1,
      chunkIds: ['missing-chunk'],
      leaseOwner: null,
      leaseExpiresAt: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    mockDb.onDocGet = (col, id) => {
      if (col === MULTI_BATCH_JOURNAL_CHUNK_COLLECTION && id === 'missing-chunk') {
        mockDb.setDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, jIdCorrupt, {
          ...mockDb.getDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, jIdCorrupt)!,
          leaseOwner: 'worker-B',
          leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
        });
      }
    };
    await assert.rejects(
      () =>
        recoverInterruptedBatchJournals(mockDb as unknown as Firestore, {
          mode: 'rollback',
          journalIds: [jIdCorrupt],
          workerId: 'worker-A',
        }),
      /corrupted or missing payload chunks/i
    );
    mockDb.onDocGet = undefined;
    assert.equal(mockDb.getDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, jIdCorrupt)?.leaseOwner, 'worker-B');
  } finally {
    setFirestoreTestAdapter(null);
  }
});

test('DA-P1-2 [MockFirestore]: Intermediate multi-op state rolls back cleanly while true concurrent edits are skipped', async () => {
  const mockDb = new TransactionalMockFirestore();
  try {
    setFirestoreTestAdapter(mockDb as unknown as Firestore);
    const jId = 'MBJ-MULTI-OP-001';
    const chunkId = `${jId}_chunk_0`;

    const payload = {
      ops: [
        { collection: 'erp_customers', id: 'DOC-INTERMEDIATE', data: { step: 1, note: 'batch-op-1' } },
        { collection: 'erp_customers', id: 'DOC-CONFLICT', data: { step: 1, note: 'batch-op-1' } },
        { collection: 'erp_customers', id: 'DOC-INTERMEDIATE', data: { step: 2, note: 'batch-op-2' } },
      ],
      preImages: [
        { collection: 'erp_customers', id: 'DOC-INTERMEDIATE', existed: true, data: { step: 0, note: 'orig' } },
        { collection: 'erp_customers', id: 'DOC-CONFLICT', existed: true, data: { step: 0, note: 'orig' } },
      ],
    };

    // Simulate crash AFTER op 1 & op 2 landed, BEFORE op 3 landed; external writer edited DOC-CONFLICT
    mockDb.setDocRaw('erp_customers', 'DOC-INTERMEDIATE', { step: 1, note: 'batch-op-1' });
    mockDb.setDocRaw('erp_customers', 'DOC-CONFLICT', { step: 99, note: 'newer-user-edit' });

    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_CHUNK_COLLECTION, chunkId, {
      journalId: jId,
      chunkIndex: 0,
      chunkData: JSON.stringify({ v: 2, sealed: encryptSensitiveField(JSON.stringify(payload)) }),
      updatedAt: new Date().toISOString(),
    });
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, jId, {
      journalId: jId,
      status: 'IN_PROGRESS',
      committedBatches: 0,
      totalBatches: 2,
      totalOps: 3,
      sharded: true,
      chunkCount: 1,
      chunkIds: [chunkId],
      leaseOwner: null,
      leaseExpiresAt: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const report = await recoverInterruptedBatchJournals(mockDb as unknown as Firestore, {
      mode: 'rollback',
      journalIds: [jId],
      workerId: 'worker-recovery',
    });

    assert.equal(report.recoveredCount, 1);
    assert.deepEqual(mockDb.getDocRaw('erp_customers', 'DOC-INTERMEDIATE'), { step: 0, note: 'orig' });
    // True concurrent modification MUST be preserved
    assert.deepEqual(mockDb.getDocRaw('erp_customers', 'DOC-CONFLICT'), {
      step: 99,
      note: 'newer-user-edit',
    });
    assert.equal(report.recoveredJournals[0].skippedConflicts, 1);
    assert.ok(
      report.recoveredJournals[0].skippedConflictDocs?.[0]?.includes('erp_customers/DOC-CONFLICT')
    );
  } finally {
    setFirestoreTestAdapter(null);
  }
});

test('DA-P1-3 [MockFirestore]: flushOpsInBatches keeps active lease during auto-compensating rollback on FAILED_PARTIAL', async () => {
  const mockDb = new TransactionalMockFirestore();
  try {
    const inst = createTestBundle(mockDb);
    // 410 customers spans >1 Firestore batch (MAX_BATCH_OPS = 400)
    for (let i = 1; i <= 410; i += 1) {
      seedSimpleCustomer(inst.erpStore, i);
    }

    let seenFailedPartialLeaseOwner: string | null | undefined;
    let seenFailedPartialLeaseExpires: string | null | undefined;
    let customerBatchCount = 0;

    mockDb.onBeforeBatchCommit = (ops) => {
      if (ops.some((o) => o.col === 'erp_customers')) {
        customerBatchCount += 1;
        // Fail the second erp_customers batch to trigger FAILED_PARTIAL + auto-compensation
        if (customerBatchCount === 2) {
          mockDb.failNextWriteCols.set('erp_customers', 1);
        }
      }
      for (const o of ops) {
        if (o.col === MULTI_BATCH_JOURNAL_COLLECTION && o.data?.status === 'FAILED_PARTIAL') {
          seenFailedPartialLeaseOwner = o.data.leaseOwner as string | null | undefined;
          seenFailedPartialLeaseExpires = o.data.leaseExpiresAt as string | null | undefined;
        }
      }
    };

    await assert.rejects(() => commitDomainToFirestore('erp', inst.bundle));
    mockDb.onBeforeBatchCommit = undefined;

    assert.ok(
      typeof seenFailedPartialLeaseOwner === 'string' && seenFailedPartialLeaseOwner.length > 0,
      'FAILED_PARTIAL must retain active leaseOwner during auto-compensating rollback'
    );
    assert.ok(
      typeof seenFailedPartialLeaseExpires === 'string' &&
        Date.parse(seenFailedPartialLeaseExpires) > Date.now() - 1000,
      'FAILED_PARTIAL must retain valid leaseExpiresAt during auto-compensating rollback'
    );
  } finally {
    setFirestoreTestAdapter(null);
  }
});

test('DA-P1-4 [MockFirestore]: pruneResolvedBatchJournals deletes stale orphan chunks while preserving active and fresh chunks', async () => {
  const mockDb = new TransactionalMockFirestore();
  try {
    setFirestoreTestAdapter(mockDb as unknown as Firestore);
    const oldIso = new Date(Date.now() - 600_000).toISOString();
    const freshIso = new Date().toISOString();

    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_COLLECTION, 'MBJ-ACTIVE-1', {
      journalId: 'MBJ-ACTIVE-1',
      status: 'IN_PROGRESS',
      leaseOwner: 'worker-live',
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      chunkIds: ['MBJ-ACTIVE-1_chunk_0'],
      updatedAt: oldIso,
    });
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_CHUNK_COLLECTION, 'MBJ-ACTIVE-1_chunk_0', {
      journalId: 'MBJ-ACTIVE-1',
      chunkIndex: 0,
      data: 'keep-active',
      updatedAt: oldIso,
    });
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_CHUNK_COLLECTION, 'MBJ-ORPHAN-OLD_chunk_0', {
      journalId: 'MBJ-ORPHAN-OLD',
      chunkIndex: 0,
      data: 'delete-me',
      updatedAt: oldIso,
    });
    mockDb.setDocRaw(MULTI_BATCH_JOURNAL_CHUNK_COLLECTION, 'MBJ-ORPHAN-FRESH_chunk_0', {
      journalId: 'MBJ-ORPHAN-FRESH',
      chunkIndex: 0,
      data: 'keep-fresh',
      updatedAt: freshIso,
    });

    await pruneResolvedBatchJournals(mockDb as unknown as Firestore, { orphanGraceMs: 60_000 });

    assert.equal(
      mockDb.getDocRaw(MULTI_BATCH_JOURNAL_CHUNK_COLLECTION, 'MBJ-ORPHAN-OLD_chunk_0'),
      undefined
    );
    assert.ok(mockDb.getDocRaw(MULTI_BATCH_JOURNAL_CHUNK_COLLECTION, 'MBJ-ACTIVE-1_chunk_0'));
    assert.ok(mockDb.getDocRaw(MULTI_BATCH_JOURNAL_CHUNK_COLLECTION, 'MBJ-ORPHAN-FRESH_chunk_0'));
  } finally {
    setFirestoreTestAdapter(null);
  }
});

test('DA-P1-5 [MockFirestore][Integration]: Cross-instance OTP token replay blocked on customer verify-mobile, registration-requests, verify-otp, and reset-password TOTP attempts', async () => {
  const mockDb = new TransactionalMockFirestore();
  let serverA: http.Server | null = null;
  let serverB: http.Server | null = null;
  try {
    const instA = createTestBundle(mockDb);
    const instB = createTestBundle(mockDb);

    // Sync Admin credentials across A and B
    const totpSecret = new OTPAuth.Secret({ size: 20 });
    const sharedPwdHash = hashPassword('AuditPass#12345');
    const sharedTotpEnc = encryptTotpSecret(totpSecret.base32);
    for (const s of [instA.securityStore, instB.securityStore]) {
      const adm = s.findUserByUserId('MC2627110001')!;
      adm.passwordHash = sharedPwdHash;
      adm.passwordAlgo = 'bcrypt-12';
      adm.totpEnabled = true;
      adm.totpSecretEncrypted = sharedTotpEnc;
      adm.mustChangePassword = false;
      adm.passwordMigrationRequired = false;
      adm.isFirstLogin = false;
      adm.passwordChanged = true;
    }

    const custA1 = seedSimpleCustomer(instA.erpStore, 1, { mobile: '9800000001' });
    const custB2 = seedSimpleCustomer(instB.erpStore, 2, { mobile: '9800000002' });

    serverA = http.createServer(instA.app);
    serverB = http.createServer(instB.app);
    await new Promise<void>((r) => serverA!.listen(0, r));
    await new Promise<void>((r) => serverB!.listen(0, r));
    const urlA = `http://127.0.0.1:${(serverA.address() as AddressInfo).port}`;
    const urlB = `http://127.0.0.1:${(serverB.address() as AddressInfo).port}`;

    const loginA = await performFourLayerLogin(
      urlA,
      instA.securityStore,
      'MC2627110001',
      'AuditPass#12345'
    );
    // Allow independent test setup login on Instance B within the same 30s TOTP window
    const syncedAdm = mockDb.getDocRaw('auth_users', 'MC2627110001');
    if (syncedAdm) {
      syncedAdm.lastTotpStepUsed = null;
      mockDb.setDocRaw('auth_users', 'MC2627110001', syncedAdm);
    }
    const instBAdm = instB.securityStore.findUserByUserId('MC2627110001');
    if (instBAdm) {
      instBAdm.lastTotpStepUsed = undefined;
    }
    const loginB = await performFourLayerLogin(
      urlB,
      instB.securityStore,
      'MC2627110001',
      'AuditPass#12345'
    );

    // 1. Customer verify-mobile verificationToken consumed atomically cross-instance
    const mobTokenId = 'OTP-MOB-REPLAY-001';
    const mobChallenge: OtpChallenge = {
      id: mobTokenId,
      target: '9811112222',
      channel: 'MOBILE',
      purpose: 'MOBILE_VERIFICATION',
      otpHash: hmacOtp('123456', mobTokenId),
      expiresAt: Date.now() + 300_000,
      attempts: 1,
      maxAttempts: 5,
      verified: true,
      createdAt: Date.now(),
    };
    instA.securityStore.otpChallenges.set(mobTokenId, structuredClone(mobChallenge));
    instB.securityStore.otpChallenges.set(mobTokenId, structuredClone(mobChallenge));
    await syncOtpChallengeToFirebase(mobChallenge);

    const firstVerifyMob = await reqApi(
      urlA,
      'POST',
      `/api/erp/customers/${custA1.customerId}/verify-mobile`,
      { newMobile: '9811112222', verificationToken: mobTokenId },
      loginA.cookies
    );
    assert.equal(firstVerifyMob.status, 200);

    // Same-instance replay -> 422
    const sameInstanceReplay = await reqApi(
      urlA,
      'POST',
      `/api/erp/customers/${custA1.customerId}/verify-mobile`,
      { newMobile: '9811113333', verificationToken: mobTokenId },
      loginA.cookies
    );
    assert.equal(sameInstanceReplay.status, 422);

    // Cross-instance replay on Instance B (even though B still had a stale RAM copy) -> 422
    const crossInstanceReplay = await reqApi(
      urlB,
      'POST',
      `/api/erp/customers/${custB2.customerId}/verify-mobile`,
      { newMobile: '9811112222', verificationToken: mobTokenId },
      loginB.cookies
    );
    assert.equal(crossInstanceReplay.status, 422);

    // 2. registration-requests mobileVerificationToken consumed cross-instance
    const regTokenId = 'OTP-REG-REPLAY-002';
    const regChallenge: OtpChallenge = {
      id: regTokenId,
      target: '9822223333',
      channel: 'MOBILE',
      purpose: 'MOBILE_VERIFICATION',
      otpHash: hmacOtp('654321', regTokenId),
      expiresAt: Date.now() + 300_000,
      attempts: 1,
      maxAttempts: 5,
      verified: true,
      createdAt: Date.now(),
    };
    instA.securityStore.otpChallenges.set(regTokenId, structuredClone(regChallenge));
    instB.securityStore.otpChallenges.set(regTokenId, structuredClone(regChallenge));
    await syncOtpChallengeToFirebase(regChallenge);

    const reg1 = await reqApi(
      urlA,
      'POST',
      '/api/registration-requests',
      {
        applicantName: 'First Applicant',
        role: 'STAFF',
        mobile: '9822223333',
        email: 'first.app@example.test',
        address: 'Juginda, Domkal, Murshidabad',
        useStandardDefaultPassword: true,
        mobileVerificationToken: regTokenId,
      },
      loginA.cookies
    );
    assert.equal(reg1.status, 201);

    const reg2ReplayOnB = await reqApi(
      urlB,
      'POST',
      '/api/registration-requests',
      {
        applicantName: 'Second Replay Applicant',
        role: 'STAFF',
        mobile: '9822223333',
        email: 'second.app@example.test',
        address: 'Juginda, Domkal, Murshidabad',
        useStandardDefaultPassword: true,
        mobileVerificationToken: regTokenId,
      },
      loginB.cookies
    );
    assert.equal(reg2ReplayOnB.status, 422);

    // 3. POST /api/auth/verify-otp inspects cloud state & blocks cross-instance replay
    const verifyOtpId = 'OTP-VERIFY-CROSS-003';
    const verifyChallenge: OtpChallenge = {
      id: verifyOtpId,
      target: '9833334444',
      channel: 'MOBILE',
      purpose: 'MOBILE_VERIFICATION',
      otpHash: hmacOtp('246810', verifyOtpId),
      expiresAt: Date.now() + 300_000,
      attempts: 0,
      maxAttempts: 3,
      verified: false,
      createdAt: Date.now(),
    };
    instA.securityStore.otpChallenges.set(verifyOtpId, structuredClone(verifyChallenge));
    instB.securityStore.otpChallenges.set(verifyOtpId, structuredClone(verifyChallenge));
    await syncOtpChallengeToFirebase(verifyChallenge);

    // Wrong OTP on A increments cloud attempts
    const badOtpA = await reqApi(urlA, 'POST', '/api/auth/verify-otp', {
      challengeId: verifyOtpId,
      otp: '000000',
    });
    assert.equal(badOtpA.status, 401);
    // Correct OTP on B succeeds
    const goodOtpB = await reqApi(urlB, 'POST', '/api/auth/verify-otp', {
      challengeId: verifyOtpId,
      otp: '246810',
    });
    assert.equal(goodOtpB.status, 200);
    // Replay on A fails because cloud challenge is marked verified/consumed
    const replayOtpA = await reqApi(urlA, 'POST', '/api/auth/verify-otp', {
      challengeId: verifyOtpId,
      otp: '246810',
    });
    assert.equal(replayOtpA.status, 400);

    // 4. POST /api/auth/reset-password syncs incremented attempts on wrong TOTP code across instances
    const resetId = 'OTP-RESET-TOTP-004';
    const resetChallenge: OtpChallenge = {
      id: resetId,
      userId: 'MC2627110001',
      target: '9800000000',
      channel: 'MOBILE',
      purpose: 'PASSWORD_RESET',
      otpHash: hmacOtp('135791', resetId),
      expiresAt: Date.now() + 300_000,
      attempts: 0,
      maxAttempts: 2,
      verified: false,
      createdAt: Date.now(),
    };
    instA.securityStore.otpChallenges.set(resetId, structuredClone(resetChallenge));
    instB.securityStore.otpChallenges.set(resetId, structuredClone(resetChallenge));
    await syncOtpChallengeToFirebase(resetChallenge);

    const wrongTotpA = await reqApi(urlA, 'POST', '/api/auth/reset-password', {
      challengeId: resetId,
      otp: '135791',
      totpCode: '000000',
      newPassword: 'NewStrongPass#98765',
      confirmPassword: 'NewStrongPass#98765',
    });
    assert.equal(wrongTotpA.status, 401);
    const inspectedAfter1 = await inspectOtpChallengeInFirebase(resetId);
    assert.equal(inspectedAfter1.challenge?.attempts, 1);

    const wrongTotpB = await reqApi(urlB, 'POST', '/api/auth/reset-password', {
      challengeId: resetId,
      otp: '135791',
      totpCode: '111111',
      newPassword: 'NewStrongPass#98765',
      confirmPassword: 'NewStrongPass#98765',
    });
    assert.equal(wrongTotpB.status, 401);

    // Third attempt across instance A hits maxAttempts (429) because attempts synced across instances
    const lockedA = await reqApi(urlA, 'POST', '/api/auth/reset-password', {
      challengeId: resetId,
      otp: '135791',
      totpCode: '222222',
      newPassword: 'NewStrongPass#98765',
      confirmPassword: 'NewStrongPass#98765',
    });
    assert.equal(lockedA.status, 429);
  } finally {
    if (serverA) await new Promise<void>((r) => serverA!.close(() => r()));
    if (serverB) await new Promise<void>((r) => serverB!.close(() => r()));
    setFirestoreTestAdapter(null);
  }
});

test('DA-P1-6 [MockFirestore][Integration]: POST /api/erp/income writes to canonical income collection (not incomeVouchers)', async () => {
  const mockDb = new TransactionalMockFirestore();
  let server: http.Server | null = null;
  try {
    const inst = createTestBundle(mockDb);
    server = http.createServer(inst.app);
    await new Promise<void>((r) => server!.listen(0, r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const login = await performFourLayerLogin(baseUrl, inst.securityStore, 'MC2627110001', 'AuditPass#12345');
    const created = await reqApi(
      baseUrl,
      'POST',
      '/api/erp/income',
      {
        category: 'Service Fee',
        description: 'Canonical collection verification',
        paymentMethod: 'Cash',
        amount: 250,
      },
      login.cookies
    );
    assert.equal(created.status, 201);
    const incomeDocs = mockDb.listCollectionRaw('income');
    const legacyWrongDocs = mockDb.listCollectionRaw('incomeVouchers');
    assert.equal(incomeDocs.length, 1);
    assert.equal(legacyWrongDocs.length, 0);
  } finally {
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    setFirestoreTestAdapter(null);
  }
});

test('DA-P2-1 [Unit+Integration]: SSRF validation, backup forwarding timeout/error mapping, token redaction, and HTTP 422 on unsafe cloud endpoint', async () => {
  const blockedUrls = [
    'http://backups.example.com/hook',
    'https://localhost/hook',
    'https://sub.localhost/hook',
    'https://127.0.0.1/hook',
    'https://10.0.0.5/hook',
    'https://192.168.1.10/hook',
    'https://172.16.0.1/hook',
    'https://169.254.169.254/latest/meta-data',
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://[::1]/hook',
    'https://internal.service.local/hook',
    'ftp://files.example.com/backup',
  ];

  for (const bad of blockedUrls) {
    assert.equal(validateCloudRunForwardUrl(bad).ok, false, `Expected Cloud Run URL blocked: ${bad}`);
    assert.equal(
      Phase08Store.validateCloudEndpointUrl(bad).ok,
      false,
      `Expected Phase08 endpoint blocked: ${bad}`
    );
  }

  assert.equal(validateCloudRunForwardUrl('https://backup-worker.example.com/').ok, true);
  assert.equal(Phase08Store.validateCloudEndpointUrl('https://storage.example.com/backups').ok, true);
  assert.equal(Phase08Store.validateCloudEndpointUrl('local-cloud://vault').ok, true);
  assert.equal(Phase08Store.validateCloudEndpointUrl('memory-cloud://vault').ok, true);
  assert.equal(Phase08Store.validateCloudEndpointUrl('').ok, true);

  // tryForwardToCloudRun error handling & secret redaction
  const prevUrl = process.env.BACKUP_CLOUD_RUN_URL;
  const prevToken = process.env.BACKUP_SERVICE_AUTH_TOKEN;
  const origFetch = globalThis.fetch;
  try {
    process.env.BACKUP_SERVICE_AUTH_TOKEN = 'super-secret-backup-tok-xyz';

    // Unsafe URL -> 502 without invoking fetch
    process.env.BACKUP_CLOUD_RUN_URL = 'http://169.254.169.254';
    const unsafeRes = await tryForwardToCloudRun<any>('/run', 'POST', {}, undefined, {
      allowInTest: true,
    });
    assert.equal(unsafeRes.forwarded, true);
    assert.equal(unsafeRes.status, 502);

    // Timeout -> 504
    process.env.BACKUP_CLOUD_RUN_URL = 'https://backup-worker.example.com';
    globalThis.fetch = (async () => {
      const e = new Error('timed out');
      e.name = 'TimeoutError';
      throw e;
    }) as typeof fetch;
    const timeoutRes = await tryForwardToCloudRun<any>('/run', 'POST', {}, undefined, {
      allowInTest: true,
      timeoutMs: 100,
    });
    assert.equal(timeoutRes.forwarded, true);
    assert.equal(timeoutRes.status, 504);

    // Network failure -> 502
    globalThis.fetch = (async () => {
      throw new Error('ECONNREFUSED super-secret-backup-tok-xyz');
    }) as typeof fetch;
    const netRes = await tryForwardToCloudRun<any>('/run', 'POST', {}, undefined, {
      allowInTest: true,
    });
    assert.equal(netRes.forwarded, true);
    assert.equal(netRes.status, 502);
    assert.equal(JSON.stringify(netRes.payload).includes('super-secret-backup-tok-xyz'), false);

    // Non-JSON upstream echoing token -> token redacted
    globalThis.fetch = (async () =>
      new Response('Error echoing super-secret-backup-tok-xyz inside body', {
        status: 500,
        headers: { 'Content-Type': 'text/plain' },
      })) as typeof fetch;
    const redactRes = await tryForwardToCloudRun<any>('/run', 'POST', {}, undefined, {
      allowInTest: true,
    });
    assert.equal(redactRes.forwarded, true);
    assert.equal(redactRes.status, 500);
    assert.equal(JSON.stringify(redactRes.payload).includes('super-secret-backup-tok-xyz'), false);
    assert.ok(JSON.stringify(redactRes.payload).includes('[REDACTED]'));
  } finally {
    globalThis.fetch = origFetch;
    if (prevUrl === undefined) delete process.env.BACKUP_CLOUD_RUN_URL;
    else process.env.BACKUP_CLOUD_RUN_URL = prevUrl;
    if (prevToken === undefined) delete process.env.BACKUP_SERVICE_AUTH_TOKEN;
    else process.env.BACKUP_SERVICE_AUTH_TOKEN = prevToken;
  }

  // PUT /api/security/backups/storage/cloud returns HTTP 422 on unsafe URL
  const mockDb = new TransactionalMockFirestore();
  let server: http.Server | null = null;
  try {
    const inst = createTestBundle(mockDb);
    server = http.createServer(inst.app);
    await new Promise<void>((r) => server!.listen(0, r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const login = await performFourLayerLogin(baseUrl, inst.securityStore, 'MC2627110001', 'AuditPass#12345');

    const badResp = await reqApi(
      baseUrl,
      'PUT',
      '/api/security/backups/storage/cloud',
      {
        providerName: 'Metadata Test',
        endpointOrPath: 'https://169.254.169.254/latest/meta-data',
        credentialsSecret: 'tok-123',
      },
      login.cookies
    );
    assert.equal(badResp.status, 422);
  } finally {
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    setFirestoreTestAdapter(null);
  }
});

test('DA-P2-2 [Unit+Static]: Legacy fallback CAPTCHA timing-safe verify and ReportPrintModal textContent hardening', async () => {
  const store = new SecurityStore();
  const id = 'legacy-cap-001';
  store.captchaChallenges.set(id, {
    id,
    answerHash: hmacOtp('AB12', id),
    expiresAt: Date.now() + 60_000,
  });
  const bad = await verifyServerCaptcha({ store, captchaId: id, captchaAnswer: 'ZZZZ' });
  assert.equal(bad.valid, false);
  // Single-use deletion on first attempt
  assert.equal(store.captchaChallenges.has(id), false);

  const id2 = 'legacy-cap-002';
  store.captchaChallenges.set(id2, {
    id: id2,
    answerHash: hmacOtp('CD34', id2),
    expiresAt: Date.now() + 60_000,
  });
  const good = await verifyServerCaptcha({ store, captchaId: id2, captchaAnswer: 'cd34' });
  assert.equal(good.valid, true);

  // Static check on ReportPrintModal.tsx
  const modalPath = path.resolve(process.cwd(), 'frontend/pages/reports/ReportPrintModal.tsx');
  const modalSource = fs.readFileSync(modalPath, 'utf8');
  assert.equal(modalSource.includes('styleEl.innerHTML'), false);
  assert.ok(modalSource.includes('styleEl.textContent'));
  assert.ok(modalSource.includes('escapeCssString'));
});
