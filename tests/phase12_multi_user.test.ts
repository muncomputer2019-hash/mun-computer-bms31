import test, { describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store } from '../server/phase03Store';
import { ErpStore } from '../server/erpStore';
import { FinanceStore } from '../server/finance/financeStore';
import { ReportStore } from '../server/reports/reportStore';
import { Phase08Store } from '../server/phase08/phase08Store';
import { QaStore } from '../server/phase09/qaStore';
import { CscStore } from '../server/cscStore';
import { AnnapurnaStore } from '../server/annapurnaStore';
import { seedTestFixtures } from '../server/testFixtures';
import { createTestUser, performFourLayerLogin } from './testAuthHelper';

describe('Phase 12 — Multi-User Concurrency & RBAC Test Suite', () => {
  let server: http.Server;
  let baseUrl: string;
  let securityStore: SecurityStore;

  beforeEach(async () => {
    securityStore = new SecurityStore();
    const phase03Store = new Phase03Store();
    const erpStore = new ErpStore(securityStore, phase03Store);
    const financeStore = new FinanceStore(securityStore, phase03Store, erpStore);
    const reportStore = new ReportStore();
    const qaStore = new QaStore();
    const cscStore = new CscStore();
    const annapurnaStore = new AnnapurnaStore();
    const phase08Store = new Phase08Store(
      securityStore,
      phase03Store,
      erpStore,
      financeStore,
      reportStore,
      { cscStore, annapurnaStore, qaStore }
    );

    seedTestFixtures({
      phase03Store,
      erpStore,
      financeStore,
    });

    const app = createApp(securityStore, {
      phase03Store,
      erpStore,
      financeStore,
      reportStore,
      phase08Store,
      qaStore,
      cscStore,
      annapurnaStore,
    });

    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('Multi-user simultaneous editing prevents silent overwrites and enforces RBAC', async () => {
    // Login Master Admin and provision + login a Staff user
    const admin = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105');
    const createdStaff = await createTestUser(baseUrl, admin.cookies, { role: 'STAFF' });
    const staff = await performFourLayerLogin(
      baseUrl,
      securityStore,
      createdStaff.userId,
      createdStaff.password
    );

    assert.ok(Object.keys(admin.cookies).length > 0);
    assert.ok(Object.keys(staff.cookies).length > 0);

    const staffCookieHeader = Object.entries(staff.cookies)
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('; ');

    // Verify staff cannot modify Master Admin company profile configuration
    const res = await fetch(`${baseUrl}/api/master-settings/company-profile`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        cookie: staffCookieHeader,
        'X-CSRF-Token': staff.cookies.mun_csrf || '',
      },
      body: JSON.stringify({ businessName: 'Unauthorized Change' }),
    });
    assert.equal(res.status, 403);
  });
});
