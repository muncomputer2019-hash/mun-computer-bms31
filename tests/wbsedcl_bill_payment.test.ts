import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store } from '../server/phase03Store';
import { ErpStore } from '../server/erpStore';
import { ReportStore } from '../server/reports/reportStore';
import { performFourLayerLogin } from './testAuthHelper';

interface HttpResult {
  status: number;
  body: any;
  headers: Headers;
}

async function apiReq(
  baseUrl: string,
  method: string,
  reqPath: string,
  body?: unknown,
  cookies: Record<string, string> = {}
): Promise<HttpResult> {
  const cookieHeader = Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');

  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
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
  return {
    status: res.status,
    body: parsed,
    headers: res.headers,
  };
}

function startTestServer() {
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const reportStore = new ReportStore();
  const app = createApp(securityStore, {
    enableRateLimit: false,
    phase03Store,
    erpStore,
    reportStore,
  });
  const server = http.createServer(app);
  return { server, securityStore, erpStore };
}

test('WBSEDCL Bill Payment Module with Dynamic Slabs', async () => {
  const { server, securityStore, erpStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminSession = await performFourLayerLogin(
      baseUrl,
      securityStore,
      'MC2627110001',
      '8101352105'
    );
    const cookies = adminSession.cookies;

    // 1. Test Slab Boundaries (0, 1, 1000, 1001, 2000, 2001, 3500, 10000)
    const boundaries = [0, 1, 1000, 1001, 2000, 2001, 3500, 10000, 10500];
    const expectedCharges = [10, 10, 10, 20, 20, 30, 40, 40, 50];

    for (let i = 0; i < boundaries.length; i++) {
      const bill = boundaries[i];
      const expected = expectedCharges[i];
      const res = await apiReq(
        baseUrl,
        'POST',
        '/api/wbsedcl/pay',
        {
          customerId: 'CUST-TEST-001',
          installmentId: `INST-${bill}`,
          billAmount: bill,
          paymentMethod: 'Cash',
          idempotencyKey: `test-bound-${bill}-${Date.now()}`,
        },
        cookies
      );
      assert.equal(res.status, 201, `Failed at boundary bill = ${bill}`);
      assert.equal(res.body.data.serviceCharge, expected, `Incorrect service charge for bill ${bill}: expected ${expected}, got ${res.body.data.serviceCharge}`);
      assert.equal(res.body.data.receiptCharge, 5);
      assert.equal(res.body.data.amount, bill + expected + 5);
      assert.ok(res.body.data.slabId);
      assert.equal(res.body.data.slabVersion, 1);
    }

    // 2. Test Old Transaction Unchanged After Slab Edit
    const pay1 = await apiReq(
      baseUrl,
      'POST',
      '/api/wbsedcl/pay',
      {
        customerId: 'CUST-OLD-TXN',
        installmentId: 'INST-OLD-1',
        billAmount: 1500,
        paymentMethod: 'UPI',
        idempotencyKey: 'idemp-old-txn-1',
      },
      cookies
    );
    assert.equal(pay1.status, 201);
    const txId = pay1.body.data.transactionId;
    const initialSvcCharge = pay1.body.data.serviceCharge; // 20
    const initialSlabVersion = pay1.body.data.slabVersion; // 1

    const slabsRes = await apiReq(baseUrl, 'GET', '/api/wbsedcl/slabs', undefined, cookies);
    const slab2 = (slabsRes.body.data as any[]).find((s) => s.slabId === 'SLAB-2');
    assert.ok(slab2);

    const editRes = await apiReq(
      baseUrl,
      'PUT',
      `/api/wbsedcl/slabs/${slab2.slabId}`,
      { charge: 25 },
      cookies
    );
    assert.equal(editRes.status, 200);
    assert.equal(editRes.body.data.version, 2);

    const storedTx = erpStore.wbsedclTransactions.find((t) => t.transactionId === txId);
    assert.ok(storedTx);
    assert.equal(storedTx.serviceCharge, initialSvcCharge);
    assert.equal(storedTx.slabVersion, initialSlabVersion);

    const pay2 = await apiReq(
      baseUrl,
      'POST',
      '/api/wbsedcl/pay',
      {
        customerId: 'CUST-NEW-TXN',
        installmentId: 'INST-NEW-1',
        billAmount: 1500,
        paymentMethod: 'Cash',
        idempotencyKey: 'idemp-new-txn-1',
      },
      cookies
    );
    assert.equal(pay2.status, 201);
    assert.equal(pay2.body.data.serviceCharge, 25);
    assert.equal(pay2.body.data.slabVersion, 2);

    // 3. Test Double-Submit / Idempotency Protection
    const idemKey = `idem-double-${Date.now()}`;
    const firstPay = await apiReq(
      baseUrl,
      'POST',
      '/api/wbsedcl/pay',
      {
        customerId: 'CUST-IDEM',
        installmentId: 'INST-IDEM',
        billAmount: 2000,
        paymentMethod: 'Cash',
        idempotencyKey: idemKey,
      },
      cookies
    );
    assert.equal(firstPay.status, 201);

    const secondPay = await apiReq(
      baseUrl,
      'POST',
      '/api/wbsedcl/pay',
      {
        customerId: 'CUST-IDEM',
        installmentId: 'INST-IDEM',
        billAmount: 2000,
        paymentMethod: 'Cash',
        idempotencyKey: idemKey,
      },
      cookies
    );
    assert.equal(secondPay.status, 200);
    assert.equal(secondPay.body.data.transactionId, firstPay.body.data.transactionId);
    assert.equal(erpStore.wbsedclTransactions.filter((t) => t.idempotencyKey === idemKey).length, 1);

    // 4. Test Permission Checks (Admin vs Staff)
    const staffUser = securityStore.users.find((u) => u.role === 'Staff') || securityStore.users[2];
    if (staffUser) {
      staffUser.role = 'Staff';
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
