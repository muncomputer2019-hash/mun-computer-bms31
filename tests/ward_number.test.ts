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

async function apiReq(baseUrl: string, method: string, reqPath: string, body?: unknown, cookies: Record<string, string> = {}) {
  const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ');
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
  let parsed: any;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

test('Ward Number Feature Comprehensive Test Suite', async () => {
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
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminSession = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105');
    const cookies = adminSession.cookies;

    // 1. Verify Domkal Municipality Wards Seed (21 wards under BM-0005, 0 under BM-0001..0004)
    const wardsRes = await apiReq(baseUrl, 'GET', '/api/master-settings/wards', undefined, cookies);
    assert.equal(wardsRes.status, 200);
    const allWards = wardsRes.body.data as any[];
    const domkalWards = allWards.filter((w) => w.municipalityId === 'BM-0005');
    assert.equal(domkalWards.length, 21, 'Domkal Municipality must have exactly 21 wards');

    for (let i = 1; i <= 21; i++) {
      const found = domkalWards.find((w) => Number(w.wardNo) === i);
      assert.ok(found, `Ward ${i} should exist for BM-0005`);
      assert.equal(found.status, 'Active');
    }

    for (let bId of ['BM-0001', 'BM-0002', 'BM-0003', 'BM-0004']) {
      const ruralWards = allWards.filter((w) => w.municipalityId === bId);
      assert.equal(ruralWards.length, 0, `Rural block ${bId} should have 0 wards`);
    }

    // Re-running seed creates no duplicates
    const seedRes = await apiReq(baseUrl, 'POST', '/api/master-settings/block-municipalities/BM-0005/wards/seed-domkal', {}, cookies);
    assert.equal(seedRes.status, 200);
    const wardsRes2 = await apiReq(baseUrl, 'GET', '/api/master-settings/wards?municipalityId=BM-0005', undefined, cookies);
    assert.equal(wardsRes2.body.data.length, 21, 'Re-running seed should create no duplicates');

    // 2. Test Customer Creation with Ward
    const custRes = await apiReq(baseUrl, 'POST', '/api/erp/customers', {
      fullName: 'Ward Test Customer',
      fatherOrHusbandName: 'Test Father',
      dob: '1990-01-01',
      gender: 'Male',
      mobile: '+919876543210',
      whatsapp: '+919876543210',
      email: 'wardtest@muncomputer.local',
      village: 'Domkal Town',
      postOffice: 'Domkal',
      policeStation: 'Domkal',
      areaType: 'Urban',
      blockMunicipalityId: 'BM-0005',
      wardNo: '9',
      district: 'Murshidabad',
      pinCode: '742406',
      presentAddress: 'Ward 9 Domkal',
      permanentAddress: 'Ward 9 Domkal',
      sameAsPresent: true,
    }, cookies);
    assert.equal(custRes.status, 201, `Customer creation failed: ${JSON.stringify(custRes.body)}`);
    const createdCust = custRes.body.data;
    assert.equal(createdCust.wardNo, 'Ward 9');
    assert.ok(createdCust.wardId);

    // 3. Test existing customer without ward loads/saves successfully
    const existingCust = erpStore.customers[0];
    assert.ok(existingCust);
    const updateRes = await apiReq(baseUrl, 'PUT', `/api/erp/customers/${existingCust.customerId}`, {
      fullName: existingCust.fullName,
      mobile: existingCust.mobile,
      whatsapp: existingCust.whatsapp,
      email: existingCust.email,
      village: existingCust.village,
      postOffice: existingCust.postOffice,
      policeStation: existingCust.policeStation,
      district: existingCust.district,
      pinCode: existingCust.pinCode,
      presentAddress: existingCust.presentAddress,
      permanentAddress: existingCust.permanentAddress,
      sameAsPresent: existingCust.sameAsPresent,
      areaType: existingCust.areaType,
      blockMunicipalityId: existingCust.blockMunicipalityId,
    }, cookies);
    assert.equal(updateRes.status, 200, 'Existing customer without ward should update successfully');

  } finally {
    server.close();
  }
});
