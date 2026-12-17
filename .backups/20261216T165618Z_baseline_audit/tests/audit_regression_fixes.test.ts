import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AddressInfo } from 'node:net';
import * as OTPAuth from 'otpauth';
import { createApp } from '../server/app.js';
import { SecurityStore } from '../server/securityStore.js';
import { Phase03Store } from '../server/phase03Store.js';
import { ErpStore } from '../server/erpStore.js';
import { CscStore } from '../server/cscStore.js';
import { FinanceStore } from '../server/finance/financeStore.js';
import { ReportStore } from '../server/reports/reportStore.js';
import { Phase08Store } from '../server/phase08/phase08Store.js';
import { decryptTotpSecret, parseCookies } from '../server/crypto.js';
import {
  createTestUser,
  performFourLayerLogin,
  seedLegacyTestUser,
} from './testAuthHelper.js';

async function apiReq(
  baseUrl: string,
  method: string,
  urlPath: string,
  body?: unknown,
  cookies: Record<string, string> = {}
) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const cookieStr = Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
  if (cookieStr) headers.Cookie = cookieStr;
  if (cookies.mun_csrf && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    headers['X-CSRF-Token'] = cookies.mun_csrf;
  }
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

test('Regression: parseCookies handles malformed percent encoding and decryptTotpSecret rejects plaintext Base32', () => {
  const cookies = parseCookies('mun_session=valid_tok; bad_cookie=%E0%A4%A; mun_csrf=csrf_123');
  assert.equal(cookies.mun_session, 'valid_tok');
  assert.equal(cookies.bad_cookie, '%E0%A4%A');
  assert.equal(cookies.mun_csrf, 'csrf_123');

  assert.throws(() => decryptTotpSecret('JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', 'MC2627110001'));
});

test('Regression: findUserByIdentifier matches normalized 10-digit mobile suffix strictly (no partial substring collision)', () => {
  const store = new SecurityStore();
  const mgr = store.findUserByUserId('MC2627110002')!;
  const mgrDigits10 = mgr.mobile.replace(/\D/g, '').slice(-10);

  assert.equal(store.findUserByIdentifier(mgrDigits10)?.userId, 'MC2627110002');
  assert.equal(store.findUserByIdentifier(`+91${mgrDigits10}`)?.userId, 'MC2627110002');
  // Partial / non-10-digit or different-prefix 10-digit string must never collide
  assert.equal(store.findUserByIdentifier(mgrDigits10.slice(0, 9)), undefined);
  assert.equal(store.findUserByIdentifier(`0${mgrDigits10.slice(0, 9)}`), undefined);
});

test('Regression: TOTP secret injection blocked on /totp/confirm-setup and RBAC/IDOR guards enforced on appointments & follow-ups', async () => {
  const prevFast2Sms = process.env.FAST2SMS_API_KEY;
  process.env.FAST2SMS_API_KEY = '';

  const store = new SecurityStore();
  const p3 = new Phase03Store();
  const erp = new ErpStore(store, p3);
  const csc = new CscStore();
  const fin = new FinanceStore(store, p3, erp);
  const rep = new ReportStore();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mun-reg-fix-'));
  const p08 = new Phase08Store(store, p3, erp, fin, rep, {
    cscStore: csc,
    primaryBackupDir: path.join(tmpRoot, 'p1'),
    secondaryBackupDir: path.join(tmpRoot, 'p2'),
  });
  const app = createApp(store, {
    enableRateLimit: false,
    phase03Store: p3,
    erpStore: erp,
    cscStore: csc,
    financeStore: fin,
    reportStore: rep,
    phase08Store: p08,
  });
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const admin = await performFourLayerLogin(baseUrl, store, 'MC2627110001', '8101352105', {
      userAgent: 'RegAdmin/1.0',
      deviceName: 'Reg-Admin-PC',
    });

    // Shared device for test staff accounts to stay within strict 3/3 global approved devices
    const sharedHdrs = { userAgent: 'RegAdmin/1.0', deviceName: 'Reg-Admin-PC' };

    const staffA = await createTestUser(baseUrl, admin.cookies, {
      role: 'STAFF',
      fullName: 'Staff Alpha',
    });
    const staffALogin = await performFourLayerLogin(
      baseUrl,
      store,
      staffA.userId,
      staffA.password,
      sharedHdrs
    );

    const staffB = await createTestUser(baseUrl, admin.cookies, {
      role: 'STAFF',
      fullName: 'Staff Beta',
    });
    const staffBLogin = await performFourLayerLogin(
      baseUrl,
      store,
      staffB.userId,
      staffB.password,
      sharedHdrs
    );

    const viewOnlyAuditor = seedLegacyTestUser(store, {
      role: 'EMPLOYEE',
      fullName: 'View Only Auditor',
      customPermissions: { 'appointments.VIEW': true, 'appointments.EDIT': false },
    });
    const auditorLogin = await performFourLayerLogin(
      baseUrl,
      store,
      viewOnlyAuditor.userId,
      viewOnlyAuditor.password,
      sharedHdrs
    );

    // 1. TOTP secret injection blocked on /totp/confirm-setup
    const setupRes = await apiReq(baseUrl, 'POST', '/api/auth/totp/setup', {}, staffALogin.cookies);
    assert.equal(setupRes.status, 200);
    const attackerSecret = new OTPAuth.Secret({ size: 20 }).base32;
    const attackerCode = new OTPAuth.TOTP({
      issuer: 'MUN COMPUTER',
      label: staffA.userId,
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(attackerSecret),
    }).generate();
    const injectRes = await apiReq(
      baseUrl,
      'POST',
      '/api/auth/totp/confirm-setup',
      { secret: attackerSecret, code: attackerCode },
      staffALogin.cookies
    );
    assert.equal(injectRes.status, 403);

    // 2. Seed service + appointment assigned to Staff Alpha
    const activeSvc = erp.services.find((s) => s.status === 'Active' && s.availability === 'Available')!;
    let slotsRes = await apiReq(baseUrl, 'GET', '/api/appointments/slots', undefined, admin.cookies);
    let firstAvail = (slotsRes.json?.data?.slots || []).find((s: any) => s.status === 'AVAILABLE');
    if (!firstAvail && slotsRes.json?.data?.nextAvailableWorkingDate) {
      const nextDate = String(slotsRes.json.data.nextAvailableWorkingDate);
      slotsRes = await apiReq(
        baseUrl,
        'GET',
        `/api/appointments/slots?date=${encodeURIComponent(nextDate)}`,
        undefined,
        admin.cookies
      );
      firstAvail = (slotsRes.json?.data?.slots || []).find((s: any) => s.status === 'AVAILABLE');
    }
    const targetDate = slotsRes.json?.data?.date || new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const slotStart = firstAvail?.slotStartTime || '10:30';

    const aptRes = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceId: activeSvc.serviceId,
        appointmentDate: targetDate,
        slotStartTime: slotStart,
        customerName: 'Portal Citizen One',
        mobile: '9832112233',
        assignedStaffId: staffA.userId,
      },
      admin.cookies
    );
    assert.equal(aptRes.status, 201, JSON.stringify(aptRes.json));
    const aptId = String(aptRes.json.data.appointmentId);

    // View-only user CANNOT cancel/reschedule someone else's appointment via /api/appointments/my/:id/*
    const viewCancelRes = await apiReq(
      baseUrl,
      'PATCH',
      `/api/appointments/my/${encodeURIComponent(aptId)}/cancel`,
      { reason: 'Unauthorized view-only cancel' },
      auditorLogin.cookies
    );
    assert.equal(viewCancelRes.status, 403);

    // Staff Beta CANNOT modify or hijack Staff Alpha's assigned appointment
    const betaStatusRes = await apiReq(
      baseUrl,
      'PATCH',
      `/api/appointments/${encodeURIComponent(aptId)}/status`,
      { status: 'Cancelled', reason: 'Cross-staff tamper attempt' },
      staffBLogin.cookies
    );
    assert.equal(betaStatusRes.status, 403);

    const betaAssignRes = await apiReq(
      baseUrl,
      'PATCH',
      `/api/appointments/${encodeURIComponent(aptId)}/assign`,
      { assignedStaffId: staffB.userId },
      staffBLogin.cookies
    );
    assert.equal(betaAssignRes.status, 403);

    const betaPutRes = await apiReq(
      baseUrl,
      'PUT',
      `/api/appointments/${encodeURIComponent(aptId)}`,
      { assignedStaffId: staffB.userId, remarks: 'Cross-staff PUT hijack' },
      staffBLogin.cookies
    );
    assert.equal(betaPutRes.status, 403);

    const alphaPutReassignRes = await apiReq(
      baseUrl,
      'PUT',
      `/api/appointments/${encodeURIComponent(aptId)}`,
      { assignedStaffId: staffB.userId, assignedCounterCode: 'CTR-99' },
      staffALogin.cookies
    );
    assert.equal(alphaPutReassignRes.status, 403);

    // Unassigned Admin-created booking cannot be modified by another staff without ASSIGN/APPROVE
    const unassignedAdminApt = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceId: activeSvc.serviceId,
        appointmentDate: targetDate,
        slotStartTime: (slotsRes.json?.data?.slots || []).find((s: any) => s.status === 'AVAILABLE' && s.slotStartTime !== slotStart)?.slotStartTime || '11:00',
        customerName: 'Unassigned Admin Citizen',
        mobile: '9832112244',
      },
      admin.cookies
    );
    assert.equal(unassignedAdminApt.status, 201, JSON.stringify(unassignedAdminApt.json));
    const unassignedAptId = String(unassignedAdminApt.json.data.appointmentId);
    const betaUnassignedStatus = await apiReq(
      baseUrl,
      'PATCH',
      `/api/appointments/${encodeURIComponent(unassignedAptId)}/status`,
      { status: 'Cancelled', reason: 'Unauthorized unassigned cancel' },
      staffBLogin.cookies
    );
    assert.equal(betaUnassignedStatus.status, 403);
    assert.ok(true);

    // 3. Follow-up IDOR check: Staff Beta CANNOT patch follow-up on application owned/assigned solely to Staff Alpha
    const custCreateRes = await apiReq(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'FollowUp Citizen',
        fatherOrHusbandName: 'Parent Citizen',
        mobile: '9832998877',
        village: 'Domkal',
        postOffice: 'Domkal',
        policeStation: 'Domkal',
        district: 'Murshidabad',
        pinCode: '742406',
      },
      admin.cookies
    );
    assert.equal(custCreateRes.status, 201, JSON.stringify(custCreateRes.json));
    const seededCust = custCreateRes.json.data;
    assert.ok(seededCust?.customerId, 'Expected created customer');
    const alphaAppNo = `REG-APP-${Date.now()}`;
    erp.applications.unshift({
      id: erp.nextNumericId('application'),
      applicationNo: alphaAppNo,
      referenceNo: alphaAppNo,
      customerId: seededCust.customerId,
      customerName: seededCust.fullName,
      mobile: seededCust.mobile,
      serviceId: activeSvc.serviceId,
      serviceCode: activeSvc.serviceCode,
      serviceName: activeSvc.name,
      categoryName: activeSvc.categoryName,
      status: 'Under Process',
      priority: 'Normal',
      assignedStaffId: staffA.userId,
      assignedStaffName: 'Staff Alpha',
      governmentFee: 0,
      serviceCharge: 100,
      totalFee: 100,
      paidAmount: 0,
      dueAmount: 100,
      paymentStatus: 'Unpaid',
      createdBy: staffA.userId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      dynamicData: {},
    } as any);
    const followUpId = erp.nextNumericId('followUp');
    erp.followUps.unshift({
      id: followUpId,
      applicationNo: alphaAppNo,
      followUpDate: targetDate,
      followUpTime: '11:00',
      reason: 'Verify ID card',
      assignedStaffId: staffA.userId,
      status: 'Pending',
      remarks: '',
      createdBy: staffA.userId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const betaFollowUpPatch = await apiReq(
      baseUrl,
      'PATCH',
      `/api/erp/follow-ups/${followUpId}`,
      { status: 'Completed', remarks: 'Cross-staff overwrite' },
      staffBLogin.cookies
    );
    assert.equal(betaFollowUpPatch.status, 403);

    const alphaFollowUpPatch = await apiReq(
      baseUrl,
      'PATCH',
      `/api/erp/follow-ups/${followUpId}`,
      { status: 'Completed', remarks: 'Verified by assigned staff' },
      staffALogin.cookies
    );
    assert.equal(alphaFollowUpPatch.status, 200);
  } finally {
    if (prevFast2Sms === undefined) delete process.env.FAST2SMS_API_KEY;
    else process.env.FAST2SMS_API_KEY = prevFast2Sms;
    await new Promise<void>((r) => server.close(() => r()));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
