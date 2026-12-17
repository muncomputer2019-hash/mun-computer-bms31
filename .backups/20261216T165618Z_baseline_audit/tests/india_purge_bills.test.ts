import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../server/app';
import { ErpStore } from '../server/erpStore';
import { Phase03Store } from '../server/phase03Store';
import { SecurityStore } from '../server/securityStore';
import { seedTestFixtures } from '../server/testFixtures';
import { performFourLayerLogin } from './testAuthHelper';
import { buildCustomerCardData } from '../frontend/components/CustomerIdCard';
import {
  DEFAULT_COUNTRY,
  formatIndianMobile,
  normalizeIndianMobile10,
} from '../frontend/utils/customerValidation';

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

test('India country default and +91 mobile formatting work consistently across helpers and PVC card', () => {
  assert.equal(DEFAULT_COUNTRY, 'India');
  assert.equal(normalizeIndianMobile10('9876543210'), '9876543210');
  assert.equal(normalizeIndianMobile10('+91 98765 43210'), '9876543210');
  assert.equal(normalizeIndianMobile10('919876543210'), '9876543210');
  assert.equal(formatIndianMobile('9876543210'), '+91 9876543210');
  assert.equal(formatIndianMobile('+91-9876543210'), '+91 9876543210');

  const card = buildCustomerCardData({
    customerId: 'MCC-2026-27-000301',
    fullName: 'Subham Das',
    mobile: '9876543210',
    village: 'Berhampore',
    district: 'Murshidabad',
    photoDownloadURL: 'https://firebasestorage.googleapis.com/v0/b/demo.appspot.com/o/subham.jpg?alt=media',
  });
  assert.equal(card.country, 'India');
  assert.equal(card.mobile, '+91 9876543210');
  assert.equal(
    card.photoUrl,
    'https://firebasestorage.googleapis.com/v0/b/demo.appspot.com/o/subham.jpg?alt=media'
  );
});

test('Selective demo_only purge removes seeded demo records while preserving real user-created records and admin accounts', async () => {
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

    // Create a genuine user-created customer (should default to India and survive demo_only purge)
    const createCust = await apiJson<{
      success: boolean;
      data: { customerId: string; country?: string; mobile: string };
    }>(baseUrl, 'POST', '/api/erp/customers', authHeaders, {
      fullName: 'Real Citizen Customer',
      mobile: '9830011223',
      village: 'Lalbagh',
      district: 'Murshidabad',
    });
    assert.equal(createCust.status, 201);
    assert.equal(createCust.body.data.country, 'India');

    // Add a sample demo customer that should be purged by demo_only mode
    const demoCust = await apiJson<{
      success: boolean;
      data: { customerId: string };
    }>(baseUrl, 'POST', '/api/erp/customers', authHeaders, {
      fullName: 'Demo Sample Citizen',
      mobile: '9830100991',
      village: 'Dhaka',
      district: 'Dhaka',
      country: 'Bangladesh',
    });
    assert.equal(demoCust.status, 201);

    // Run Clear Demo Data (mode: demo_only)
    const purgeRes = await apiJson<{
      success: boolean;
      data: { purged: boolean };
    }>(baseUrl, 'POST', '/api/v1/security/purge-demo-data', authHeaders, {
      mode: 'demo_only',
      confirmationText: 'CLEAR DEMO DATA',
    });
    assert.equal(purgeRes.status, 200);
    assert.equal(purgeRes.body.data.purged, true);

    // Demo customer should be removed, real customer and Admin/Manager must survive
    const listCust = await apiJson<{
      success: boolean;
      data: Array<{ customerId: string; fullName: string; country?: string }>;
    }>(baseUrl, 'GET', '/api/erp/customers', authHeaders);
    assert.equal(listCust.status, 200);
    assert.equal(
      listCust.body.data.some((c) => c.customerId === createCust.body.data.customerId),
      true,
      'Real user-created customer must survive Clear Demo Data'
    );
    assert.equal(
      listCust.body.data.some((c) => c.customerId === demoCust.body.data.customerId),
      false,
      'Seeded demo customer must be purged'
    );
    assert.ok(store.findUserByUserId('MC2627110001'), 'Master Admin must remain intact');
    assert.ok(store.findUserByUserId('MC2627110002'), 'Manager account must remain intact');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
