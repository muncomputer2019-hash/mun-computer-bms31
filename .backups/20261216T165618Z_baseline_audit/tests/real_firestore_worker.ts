import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AddressInfo } from 'node:net';
import { createApp } from '../server/app.js';
import { SecurityStore } from '../server/securityStore.js';
import { Phase03Store } from '../server/phase03Store.js';
import { ErpStore } from '../server/erpStore.js';
import { FinanceStore } from '../server/finance/financeStore.js';
import { ReportStore } from '../server/reports/reportStore.js';
import { Phase08Store } from '../server/phase08/phase08Store.js';
import { CscStore } from '../server/cscStore.js';
import { AnnapurnaStore } from '../server/annapurnaStore.js';
import { QaStore } from '../server/phase09/qaStore.js';
import { hashPassword } from '../server/crypto.js';
import {
  preloadFirebaseAdminModules,
  syncUserRecordToFirebase,
} from '../server/firebaseAdminDb.js';
import { commitDomainToFirestore, type StoreBundle } from '../server/firestoreRepo.js';
import type { RoleName, ServerUser } from '../server/types.js';

function upsertTestUser(
  store: SecurityStore,
  opts: {
    userId: string;
    role: RoleName;
    fullName: string;
    mobile: string;
    email: string;
    password: string;
  }
): ServerUser {
  const now = new Date().toISOString();
  const existing = store.findUserByUserId(opts.userId);
  if (existing) {
    existing.passwordHash = hashPassword(opts.password);
    existing.passwordAlgo = 'bcrypt-12';
    existing.mustChangePassword = false;
    existing.passwordMigrationRequired = false;
    existing.isFirstLogin = false;
    existing.passwordChanged = true;
    existing.passwordChangedAt = now;
    existing.status = 'ACTIVE';
    existing.failedLoginAttempts = 0;
    existing.lockedUntil = null;
    existing.totpEnabled = false;
    existing.totpSecretEncrypted = undefined;
    existing.totpEnrolledAt = undefined;
    existing.lastTotpStepUsed = undefined;
    existing.recoveryCodeHashes = undefined;
    existing.updatedAt = now;
    return existing;
  }

  const created: ServerUser = {
    id: store.users.reduce((m, u) => Math.max(m, u.id), 0) + 1,
    userId: opts.userId,
    isMasterAdmin: opts.role === 'ADMIN' && opts.userId === 'MC2627110001',
    fullName: opts.fullName,
    role: opts.role,
    mobile: opts.mobile,
    email: opts.email,
    address: 'Domkal Service Desk, Murshidabad',
    designation: `${opts.role} Operator`,
    departmentCode: 'DEPT-CSC',
    joiningDate: '2026-01-01',
    passwordHash: hashPassword(opts.password),
    passwordAlgo: 'bcrypt-12',
    mustChangePassword: false,
    passwordMigrationRequired: false,
    isFirstLogin: false,
    passwordChanged: true,
    branch: 'Main Service Center',
    status: 'ACTIVE',
    mobileVerified: true,
    emailVerified: true,
    failedLoginAttempts: 0,
    lockedUntil: null,
    createdBy: 'MC2627110001',
    createdAt: now,
    updatedAt: now,
    passwordChangedAt: now,
    customPermissions: {},
  };
  store.users.push(created);
  return created;
}

async function main() {
  const shouldSeed = process.argv.includes('--seed-test-accounts');
  const tmpBackupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mun-emu-worker-'));

  const store = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(store, phase03Store);
  const financeStore = new FinanceStore(store, phase03Store, erpStore);
  const reportStore = new ReportStore();
  const cscStore = new CscStore();
  const annapurnaStore = new AnnapurnaStore();
  const qaStore = new QaStore();
  const phase08Store = new Phase08Store(store, phase03Store, erpStore, financeStore, reportStore, {
    cscStore,
    annapurnaStore,
    primaryBackupDir: path.join(tmpBackupDir, 'primary'),
    secondaryBackupDir: path.join(tmpBackupDir, 'secondary'),
    offsiteBackupDir: path.join(tmpBackupDir, 'offsite'),
  });

  await preloadFirebaseAdminModules();

  if (shouldSeed) {
    const seededUsers = [
      upsertTestUser(store, {
        userId: 'MC2627110001',
        role: 'ADMIN',
        fullName: 'SARMINA KHATUN',
        mobile: '+919735407045',
        email: 'SARMINAKHATUN482@GMAIL.COM',
        password: process.env.TEST_ADMIN_PWD || 'TestAdmin!Synth#2026',
      }),
      upsertTestUser(store, {
        userId: 'MC2627110002',
        role: 'MANAGER',
        fullName: 'MAMUN REJA',
        mobile: '+918101352105',
        email: 'mamunreja482@GMAIL.COM',
        password: process.env.TEST_MANAGER_PWD || 'TestMgr!Synth#2026',
      }),
      upsertTestUser(store, {
        userId: 'MC2627110003',
        role: 'STAFF',
        fullName: 'EMU STAFF ONE',
        mobile: '+919800110003',
        email: 'staff1.emu@muncomputer.local',
        password: process.env.TEST_STAFF_PWD || 'TestStaff!Synth#2026',
      }),
      upsertTestUser(store, {
        userId: 'MC2627110004',
        role: 'STAFF',
        fullName: 'EMU STAFF TWO',
        mobile: '+919800110004',
        email: 'staff2.emu@muncomputer.local',
        password: process.env.TEST_STAFF_PWD || 'TestStaff!Synth#2026',
      }),
    ];

    await Promise.all(seededUsers.map((u) => syncUserRecordToFirebase(u)));

    const bundle: StoreBundle = {
      securityStore: store,
      phase03Store,
      erpStore,
      cscStore,
      annapurnaStore,
      financeStore,
      reportStore,
      phase08Store,
      qaStore,
    };
    await commitDomainToFirestore('erp', bundle);
    await commitDomainToFirestore('phase03', bundle);
    await commitDomainToFirestore('phase08', bundle);
  }

  const app = createApp(store, {
    enableRateLimit: false,
    enableBackupScheduler: false,
    enableReportScheduler: false,
    phase03Store,
    erpStore,
    financeStore,
    reportStore,
    phase08Store,
    cscStore,
    annapurnaStore,
    qaStore,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  process.stdout.write(`WORKER_READY ${JSON.stringify({ baseUrl, pid: process.pid })}\n`);

  const shutdown = () => {
    server.close(() => {
      try {
        fs.rmSync(tmpBackupDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  console.error('[real_firestore_worker] fatal error:', err);
  process.exit(1);
});
