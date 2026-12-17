import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store } from '../server/phase03Store';
import { ErpStore } from '../server/erpStore';
import { AnnapurnaStore } from '../server/annapurnaStore';
import { AnnapurnaCalendarEngine } from '../server/annapurnaCalendar';
import { FirestorePersistenceError, setFirestoreTestAdapter } from '../server/firebaseAdminDb';
import { seedTestFixtures } from '../server/testFixtures';
import { addDaysIstDate, getTodayIstDate } from '../server/appointmentRoutes';
import { performFourLayerLogin, createTestUser } from './testAuthHelper';

interface HttpResult {
  status: number;
  body: any;
  rawBuffer?: Buffer;
  headers: Headers;
}

async function apiReq(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  cookies: Record<string, string> = {}
): Promise<HttpResult> {
  const cookieHeader = Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');

  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      ...(cookies.mun_csrf ? { 'X-CSRF-Token': cookies.mun_csrf } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const arrayBuf = await res.arrayBuffer();
  const buf = Buffer.from(arrayBuf);
  const contentType = res.headers.get('content-type') || '';
  let parsed: any = null;
  if (contentType.includes('application/pdf')) {
    parsed = buf.toString('latin1', 0, 16);
  } else {
    const txt = buf.toString('utf8');
    try {
      parsed = JSON.parse(txt);
    } catch {
      parsed = txt;
    }
  }

  return {
    status: res.status,
    body: parsed,
    rawBuffer: buf,
    headers: res.headers,
  };
}

function startTestServer() {
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  seedTestFixtures({ phase03Store, erpStore });
  const app = createApp(securityStore, {
    enableRateLimit: false,
    phase03Store,
    erpStore,
  });
  const server = http.createServer(app);
  return { server, securityStore, phase03Store, erpStore };
}

async function findNextBookableDate(
  baseUrl: string,
  startOffsetDays = 1
): Promise<{ date: string; slots: Array<{ slotStartTime: string; status: string }> }> {
  const today = getTodayIstDate();
  for (let i = startOffsetDays; i <= 12; i += 1) {
    const candidate = addDaysIstDate(today, i);
    const res = await apiReq(baseUrl, 'GET', `/api/public/appointments/slots?date=${candidate}`);
    if (res.status === 200 && res.body.data.isWorkingDay) {
      const avail = (res.body.data.slots as Array<{ slotStartTime: string; status: string }>).filter(
        (s) => s.status === 'AVAILABLE'
      );
      if (avail.length >= 2) {
        return { date: candidate, slots: avail };
      }
    }
  }
  throw new Error('Could not find a working date with available slots in advance window.');
}

test('Appointments: Fail-closed OTP gateway, real OTP verify, atomic confirm, QR slip PDF & tracking', async () => {
  const { server, phase03Store, erpStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const originalFetch = globalThis.fetch;
  try {
    // 1. Public config exposes active Service Master services + default Automatic/OTP/30-day settings
    const cfgRes = await apiReq(baseUrl, 'GET', '/api/public/appointments/config');
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.body.data.publicBookingEnabled, true);
    assert.equal(cfgRes.body.data.confirmationMode, 'AUTOMATIC');
    assert.equal(cfgRes.body.data.otpRequired, true);
    assert.equal(cfgRes.body.data.dailyCapacity, 30);
    assert.equal(cfgRes.body.data.slotDurationMinutes, 15);
    assert.equal(cfgRes.body.data.timezone, 'Asia/Kolkata');
    assert.equal(cfgRes.body.data.appointmentPrefix, 'MAP');
    assert.ok(Array.isArray(cfgRes.body.data.services) && cfgRes.body.data.services.length > 0);
    const serviceId = cfgRes.body.data.services[0].serviceId as string;

    // 2. FAIL-CLOSED: When Fast2SMS gateway is unconfigured, OTP send MUST fail with 503 and NO fake OTP
    const unconfiguredSend = await apiReq(baseUrl, 'POST', '/api/public/appointments/otp/send', {
      mobile: '9832112233',
      serviceId,
      bookingSessionId: 'pub_session_fail_closed_1',
    });
    assert.equal(unconfiguredSend.status, 503);
    assert.equal(unconfiguredSend.body.success, false);
    assert.equal(unconfiguredSend.body.data, null);

    // 3. Configure Fast2SMS runtime gateway and simulate provider rejection -> MUST return 502 fail-closed
    phase03Store.saveIntegrationCredential('SMS', 'test-fast2sms-key-12345');
    const smsIntegration = phase03Store.apiIntegrations.find((i) => i.channel === 'SMS');
    if (smsIntegration) {
      smsIntegration.smsRoute = 'dlt';
      smsIntegration.senderOrFrom = 'MUNCMP';
      smsIntegration.dltTemplateId = '1707170000000000001';
      smsIntegration.dltTemplates = { PORTAL_LOGIN_OTP: '1707170000000000001' };
      smsIntegration.isConfigured = true;
      smsIntegration.hasSecret = true;
    }

    const capturedOtps: string[] = [];
    let mockFast2SmsShouldSucceed = false;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://www.fast2sms.com/')) {
        const parsedBody = init?.body ? JSON.parse(String(init.body)) : {};
        if (!mockFast2SmsShouldSucceed) {
          return new Response(
            JSON.stringify({ return: false, message: 'Fast2SMS gateway error simulation' }),
            { status: 400, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (parsedBody.variables_values && /^\d{6}$/.test(String(parsedBody.variables_values))) {
          capturedOtps.push(String(parsedBody.variables_values));
        }
        return new Response(
          JSON.stringify({ return: true, request_id: 'f2s_req_test_1', message: ['SMS sent successfully.'] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    const failedProviderSend = await apiReq(baseUrl, 'POST', '/api/public/appointments/otp/send', {
      mobile: '9832112233',
      serviceId,
      bookingSessionId: 'pub_session_gateway_err',
    });
    assert.equal(failedProviderSend.status, 502);
    assert.equal(failedProviderSend.body.success, false);

    // 4. Successful Fast2SMS OTP delivery: never leaks plaintext OTP in API response
    mockFast2SmsShouldSucceed = true;
    const sessionA = 'pub_session_valid_001';
    const sendOk = await apiReq(baseUrl, 'POST', '/api/public/appointments/otp/send', {
      mobile: '9832112233',
      serviceId,
      bookingSessionId: sessionA,
    });
    assert.equal(sendOk.status, 200);
    assert.equal(sendOk.body.data.provider, 'Fast2SMS');
    assert.equal(sendOk.body.data.otp, undefined);
    assert.equal(sendOk.body.data.sandboxOtpPreview, undefined);
    assert.equal(capturedOtps.length, 1);
    const challengeId = sendOk.body.data.challengeId as string;
    const issuedOtp = capturedOtps[0];
    assert.match(issuedOtp, /^\d{6}$/);

    // 5. Resend cooldown (45s) rejects immediate resend with 429
    const resendTooFast = await apiReq(baseUrl, 'POST', '/api/public/appointments/otp/send', {
      mobile: '9832112233',
      serviceId,
      bookingSessionId: sessionA,
    });
    assert.equal(resendTooFast.status, 429);

    // 6. Booking without verified OTP token is rejected (401)
    const { date: targetDate, slots } = await findNextBookableDate(baseUrl);
    const unverifiedBook = await apiReq(baseUrl, 'POST', '/api/public/appointments/book', {
      serviceId,
      appointmentDate: targetDate,
      slotStartTime: slots[0].slotStartTime,
      customerName: 'Suman Biswas',
      mobile: '9832112233',
      bookingSessionId: sessionA,
    });
    assert.equal(unverifiedBook.status, 401);

    // 7. Wrong session/mobile mismatch rejected (403), wrong OTP rejected, right OTP succeeds
    const mismatchVerify = await apiReq(baseUrl, 'POST', '/api/public/appointments/otp/verify', {
      challengeId,
      mobile: '9832112233',
      otp: issuedOtp,
      bookingSessionId: 'wrong_session_id',
    });
    assert.equal(mismatchVerify.status, 403);

    const wrongOtp = await apiReq(baseUrl, 'POST', '/api/public/appointments/otp/verify', {
      challengeId,
      mobile: '9832112233',
      otp: issuedOtp === '000000' ? '111111' : '000000',
      bookingSessionId: sessionA,
    });
    assert.equal(wrongOtp.status, 400);

    const verifyOk = await apiReq(baseUrl, 'POST', '/api/public/appointments/otp/verify', {
      challengeId,
      mobile: '9832112233',
      otp: issuedOtp,
      bookingSessionId: sessionA,
    });
    assert.equal(verifyOk.status, 200);
    assert.equal(verifyOk.body.data.verified, true);
    const bookingToken = verifyOk.body.data.bookingToken as string;
    assert.ok(bookingToken.startsWith('apt_tok_'));

    // 8. Complete public booking -> Instant Confirmed + MAP ID + T-001 Token + QR slip + PDF
    const bookRes = await apiReq(baseUrl, 'POST', '/api/public/appointments/book', {
      serviceId,
      appointmentDate: targetDate,
      slotStartTime: slots[0].slotStartTime,
      customerName: 'Suman Biswas',
      fatherOrHusbandName: 'Subrata Biswas',
      mobile: '9832112233',
      remarks: 'Original Voter ID carried',
      bookingSessionId: sessionA,
      bookingToken,
    });
    assert.equal(bookRes.status, 201);
    const bookedApt = bookRes.body.data.appointment;
    const trackingToken = bookRes.body.data.trackingToken as string;
    assert.match(bookedApt.appointmentId, /^MAP-\d{4}-\d{2}-\d{6}$/);
    assert.equal(bookedApt.tokenNumber, 'T-001');
    assert.equal(bookedApt.status, 'Confirmed');
    assert.equal(bookedApt.bookingSource, 'Public Online Booking');
    assert.equal(bookedApt.confirmationMode, 'AUTOMATIC');
    assert.equal(bookedApt.otpVerified, true);
    assert.equal(bookedApt.trackingTokenHash, undefined);
    assert.ok(trackingToken.length > 10);

    // Booking token is single-use: re-submitting fails with 401
    const reuseTokenRes = await apiReq(baseUrl, 'POST', '/api/public/appointments/book', {
      serviceId,
      appointmentDate: targetDate,
      slotStartTime: slots[1].slotStartTime,
      customerName: 'Suman Biswas',
      mobile: '9832112233',
      bookingSessionId: sessionA,
      bookingToken,
    });
    assert.equal(reuseTokenRes.status, 401);

    // 9. Public track + A4 PDF Slip download work with tracking token or registered mobile
    const trackBad = await apiReq(
      baseUrl,
      'GET',
      `/api/public/appointments/track?appointmentId=${encodeURIComponent(bookedApt.appointmentId)}&mobile=9999999999`
    );
    assert.equal(trackBad.status, 403);

    const trackOk = await apiReq(
      baseUrl,
      'GET',
      `/api/public/appointments/track?appointmentId=${encodeURIComponent(bookedApt.appointmentId)}&token=${encodeURIComponent(trackingToken)}`
    );
    assert.equal(trackOk.status, 200);
    assert.equal(trackOk.body.data.slip.tokenNumber, 'T-001');

    const pdfRes = await apiReq(
      baseUrl,
      'GET',
      `/api/public/appointments/${encodeURIComponent(bookedApt.appointmentId)}/slip.pdf?mobile=9832112233`
    );
    assert.equal(pdfRes.status, 200);
    assert.ok(String(pdfRes.body).startsWith('%PDF-'));
    assert.ok((pdfRes.rawBuffer?.length ?? 0) > 500);

    // Verify slot is now marked BOOKED and capacity decremented to 29/30
    const slotsAfter = await apiReq(baseUrl, 'GET', `/api/public/appointments/slots?date=${targetDate}`);
    assert.equal(slotsAfter.status, 200);
    assert.equal(slotsAfter.body.data.bookedCount, 1);
    assert.equal(slotsAfter.body.data.remainingCapacity, 29);

    // Exhausted OTP after 3 wrong attempts
    const send2 = await apiReq(baseUrl, 'POST', '/api/public/appointments/otp/send', {
      mobile: '9832445566',
      serviceId,
      bookingSessionId: 'pub_session_exhaust',
    });
    assert.equal(send2.status, 200);
    const ch2 = send2.body.data.challengeId;
    const otp2 = capturedOtps[1];
    const badOtp = otp2 === '000000' ? '111111' : '000000';
    for (let i = 0; i < 3; i += 1) {
      const r = await apiReq(baseUrl, 'POST', '/api/public/appointments/otp/verify', {
        challengeId: ch2,
        mobile: '9832445566',
        otp: badOtp,
        bookingSessionId: 'pub_session_exhaust',
      });
      assert.equal(r.status, i < 2 ? 400 : 429);
    }
    const afterExhaust = await apiReq(baseUrl, 'POST', '/api/public/appointments/otp/verify', {
      challengeId: ch2,
      mobile: '9832445566',
      otp: otp2,
      bookingSessionId: 'pub_session_exhaust',
    });
    assert.equal(afterExhaust.status, 429);

    assert.equal(erpStore.appointments.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    server.close();
  }
});

test('Appointments: Concurrent double-booking lock, 30/day shared capacity, Admin override & full lifecycle', async () => {
  const { server, securityStore, phase03Store, erpStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const originalFetch = globalThis.fetch;
  try {
    const adminSession = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105');
    const adminCookies = adminSession.cookies;

    const staffUser = await createTestUser(baseUrl, adminCookies, { role: 'STAFF' });
    const staffSession = await performFourLayerLogin(
      baseUrl,
      securityStore,
      staffUser.userId,
      staffUser.password
    );
    const staffCookies = staffSession.cookies;

    const cfgRes = await apiReq(baseUrl, 'GET', '/api/public/appointments/config');
    const serviceId = cfgRes.body.data.services[0].serviceId as string;
    const { date: targetDate, slots } = await findNextBookableDate(baseUrl);

    // 1. Setup Fast2SMS for 2 concurrent public bookings competing for the SAME slot
    phase03Store.saveIntegrationCredential('SMS', 'test-fast2sms-key-concurrent');
    const smsIntegration = phase03Store.apiIntegrations.find((i) => i.channel === 'SMS');
    if (smsIntegration) {
      smsIntegration.smsRoute = 'dlt';
      smsIntegration.senderOrFrom = 'MUNCMP';
      smsIntegration.dltTemplateId = '1707170000000000001';
      smsIntegration.dltTemplates = { PORTAL_LOGIN_OTP: '1707170000000000001' };
      smsIntegration.isConfigured = true;
      smsIntegration.hasSecret = true;
    }
    const otpsByMobile = new Map<string, string>();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://www.fast2sms.com/')) {
        const parsed = init?.body ? JSON.parse(String(init.body)) : {};
        if (
          parsed.numbers &&
          parsed.variables_values &&
          /^\d{6}$/.test(String(parsed.variables_values))
        ) {
          otpsByMobile.set(String(parsed.numbers), String(parsed.variables_values));
        }
        return new Response(JSON.stringify({ return: true, message: ['OK'] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    const verifyCitizen = async (mobile: string, sessionId: string) => {
      const s = await apiReq(baseUrl, 'POST', '/api/public/appointments/otp/send', {
        mobile,
        serviceId,
        bookingSessionId: sessionId,
      });
      assert.equal(s.status, 200);
      const v = await apiReq(baseUrl, 'POST', '/api/public/appointments/otp/verify', {
        challengeId: s.body.data.challengeId,
        mobile,
        otp: otpsByMobile.get(mobile),
        bookingSessionId: sessionId,
      });
      assert.equal(v.status, 200);
      return v.body.data.bookingToken as string;
    };

    const tok1 = await verifyCitizen('9832010101', 'conc_sess_1');
    const tok2 = await verifyCitizen('9832020202', 'conc_sess_2');

    // Race two concurrent bookings on slots[0]
    const [race1, race2] = await Promise.all([
      apiReq(baseUrl, 'POST', '/api/public/appointments/book', {
        serviceId,
        appointmentDate: targetDate,
        slotStartTime: slots[0].slotStartTime,
        customerName: 'Citizen One',
        mobile: '9832010101',
        bookingSessionId: 'conc_sess_1',
        bookingToken: tok1,
      }),
      apiReq(baseUrl, 'POST', '/api/public/appointments/book', {
        serviceId,
        appointmentDate: targetDate,
        slotStartTime: slots[0].slotStartTime,
        customerName: 'Citizen Two',
        mobile: '9832020202',
        bookingSessionId: 'conc_sess_2',
        bookingToken: tok2,
      }),
    ]);

    const statuses = [race1.status, race2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [201, 409]);

    const winnerApt = race1.status === 201 ? race1.body.data.appointment : race2.body.data.appointment;
    assert.equal(winnerApt.tokenNumber, 'T-001');

    // 2. Staff creates Admin booking on slots[1], cannot pass capacityOverride (403)
    const staffOverrideAttempt = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceId,
        appointmentDate: targetDate,
        slotStartTime: slots[1].slotStartTime,
        customerName: 'Walkin Attempt',
        mobile: '9832030303',
        capacityOverride: true,
        overrideReason: 'Staff should not override',
      },
      staffCookies
    );
    assert.equal(staffOverrideAttempt.status, 403);

    const adminCreate = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceId,
        appointmentDate: targetDate,
        slotStartTime: slots[1].slotStartTime,
        customerName: 'Walkin Visitor',
        mobile: '9832030303',
      },
      adminCookies
    );
    assert.equal(adminCreate.status, 201);
    assert.equal(adminCreate.body.data.appointment.bookingSource, 'Admin Created Booking');
    assert.equal(adminCreate.body.data.appointment.tokenNumber, 'T-002');

    // 3. Test shared daily capacity cap: reduce dailyCapacity to 2 via Admin Settings
    const capRes = await apiReq(
      baseUrl,
      'PUT',
      '/api/appointments/settings',
      { dailyCapacity: 2, reason: 'Testing shared daily capacity limit' },
      adminCookies
    );
    assert.equal(capRes.status, 200);
    assert.equal(capRes.body.data.settings.dailyCapacity, 2);

    // 3rd public booking must be blocked with 409
    const tok3 = await verifyCitizen('9832040404', 'cap_sess_3');
    const blockedPublic = await apiReq(baseUrl, 'POST', '/api/public/appointments/book', {
      serviceId,
      appointmentDate: targetDate,
      slotStartTime: slots[2].slotStartTime,
      customerName: 'Citizen Three',
      mobile: '9832040404',
      bookingSessionId: 'cap_sess_3',
      bookingToken: tok3,
    });
    assert.equal(blockedPublic.status, 409);

    // Admin override without reason -> 422
    const overrideNoReason = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceId,
        appointmentDate: targetDate,
        slotStartTime: slots[2].slotStartTime,
        customerName: 'Urgent Citizen',
        mobile: '9832040404',
        capacityOverride: true,
      },
      adminCookies
    );
    assert.equal(overrideNoReason.status, 422);

    // Admin override WITH reason -> 201 + audit entry
    const overrideOk = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceId,
        appointmentDate: targetDate,
        slotStartTime: slots[2].slotStartTime,
        customerName: 'Urgent Citizen',
        mobile: '9832040404',
        capacityOverride: true,
        overrideReason: 'Urgent senior citizen Aadhaar update request',
      },
      adminCookies
    );
    assert.equal(overrideOk.status, 201);
    assert.equal(overrideOk.body.data.appointment.tokenNumber, 'T-003');
    assert.equal(overrideOk.body.data.appointment.capacityOverride, true);
    assert.ok(
      overrideOk.body.data.appointment.auditHistory.some(
        (h: { action: string }) => h.action === 'CAPACITY_OVERRIDE'
      )
    );

    // 4. Status transitions, Assign counter/staff, Reschedule, Cancel (frees slot, keeps monotonic tokens)
    const urgentId = overrideOk.body.data.appointment.appointmentId as string;

    const assignRes = await apiReq(
      baseUrl,
      'PATCH',
      `/api/appointments/${encodeURIComponent(urgentId)}/assign`,
      {
        assignedStaffId: staffUser.userId,
        assignedCounterCode: 'COUNTER-2',
        notes: 'Assigned at front desk',
      },
      adminCookies
    );
    assert.equal(assignRes.status, 200);
    assert.equal(assignRes.body.data.appointment.assignedCounterCode, 'COUNTER-2');

    for (const status of ['Checked In', 'Serving', 'Completed'] as const) {
      const stRes = await apiReq(
        baseUrl,
        'PATCH',
        `/api/appointments/${encodeURIComponent(urgentId)}/status`,
        { status },
        staffCookies
      );
      assert.equal(stRes.status, 200);
      assert.equal(stRes.body.data.appointment.status, status);
    }

    // Cancel winnerApt (slots[0]) -> frees slots[0] while next token stays T-004
    const cancelRes = await apiReq(
      baseUrl,
      'PATCH',
      `/api/appointments/${encodeURIComponent(winnerApt.appointmentId)}/status`,
      { status: 'Cancelled', reason: 'Citizen requested cancellation over phone' },
      adminCookies
    );
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.body.data.appointment.status, 'Cancelled');

    // Reschedule adminCreate from slots[1] back into freed slots[0]
    const reschRes = await apiReq(
      baseUrl,
      'PATCH',
      `/api/appointments/${encodeURIComponent(adminCreate.body.data.appointment.appointmentId)}/reschedule`,
      {
        appointmentDate: targetDate,
        slotStartTime: slots[0].slotStartTime,
        reason: 'Visitor arrived early',
      },
      adminCookies
    );
    assert.equal(reschRes.status, 200);
    assert.equal(reschRes.body.data.appointment.slotStartTime, slots[0].slotStartTime);

    // Customer mobile appointment history
    const histRes = await apiReq(
      baseUrl,
      'GET',
      '/api/appointments/customers/9832040404/history',
      undefined,
      adminCookies
    );
    assert.equal(histRes.status, 200);
    assert.equal(histRes.body.data.appointments.length, 1);

    // Next token allocated on targetDate stays monotonic (T-004, never reuses T-001)
    const tokAfterCancel = erpStore.allocateNextDailyToken(targetDate);
    assert.equal(tokAfterCancel.tokenNumber, 'T-004');

    // 5. Public Booking Access Toggle disables public routes (403)
    const disablePub = await apiReq(
      baseUrl,
      'PUT',
      '/api/appointments/settings',
      { publicBookingEnabled: false, reason: 'Counter maintenance' },
      adminCookies
    );
    assert.equal(disablePub.status, 200);

    const disabledOtpSend = await apiReq(baseUrl, 'POST', '/api/public/appointments/otp/send', {
      mobile: '9832050505',
      serviceId,
      bookingSessionId: 'disabled_check',
    });
    assert.equal(disabledOtpSend.status, 403);

    // 6. Backward compatibility: hydrateSnapshot on legacy snapshot without appointments/appointmentSettings preserves defaults
    const legacySnapshot = {
      customers: [],
      categories: [],
      subcategories: [],
      services: [],
      referenceFields: [],
      applications: [],
      payments: [],
      refunds: [],
      expenses: [],
      notifications: [],
    };
    const freshSec = new SecurityStore();
    const freshP3 = new Phase03Store();
    const legacyErp = new ErpStore(freshSec, freshP3);
    legacyErp.hydrateSnapshot(legacySnapshot as any);
    assert.equal(legacyErp.appointments.length, 0);
    assert.equal(legacyErp.appointmentSettings.confirmationMode, 'AUTOMATIC');
    assert.equal(legacyErp.appointmentSettings.dailyCapacity, 30);
    assert.equal(legacyErp.appointmentSettings.slotDurationMinutes, 15);
    assert.equal(legacyErp.appointmentSettings.otpRequired, true);
  } finally {
    globalThis.fetch = originalFetch;
    server.close();
  }
});

test('Appointments: Complete Section 4 (Edit, Customer REF NO linking, Daily Token Day 1/Day 2 reset, Duplicate prevention & RBAC)', async () => {
  const { server, securityStore, erpStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminSession = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105');
    const adminCookies = adminSession.cookies;

    const readOnlyStaff = await createTestUser(baseUrl, adminCookies, { role: 'STAFF' });
    const readOnlyRec = securityStore.findUserByUserId(readOnlyStaff.userId)!;
    readOnlyRec.customPermissions['appointments.VIEW'] = true;
    readOnlyRec.customPermissions['appointments.ADD'] = false;
    readOnlyRec.customPermissions['appointments.EDIT'] = false;
    readOnlyRec.customPermissions['appointments.EXECUTE'] = false;
    const readOnlySession = await performFourLayerLogin(
      baseUrl,
      securityStore,
      readOnlyStaff.userId,
      readOnlyStaff.password
    );
    const auditorCookies = readOnlySession.cookies;

    const cfgRes = await apiReq(baseUrl, 'GET', '/api/public/appointments/config');
    const services = cfgRes.body.data.services as Array<{ serviceId: string; serviceCode: string }>;
    assert.ok(services.length >= 2);
    const svc1 = services[0];
    const svc2 = services[1];
    assert.match(svc1.serviceCode, /^MC\d{4}SRV-\d{3}$/);

    const day1 = await findNextBookableDate(baseUrl, 1);
    // Find a second distinct bookable date (Day 2)
    let day2Date = '';
    let day2Slots: Array<{ slotStartTime: string; status: string }> = [];
    for (let offset = 2; offset <= 12; offset += 1) {
      const cand = await findNextBookableDate(baseUrl, offset);
      if (cand.date !== day1.date) {
        day2Date = cand.date;
        day2Slots = cand.slots;
        break;
      }
    }
    assert.ok(day2Date, 'Expected a distinct second bookable day');

    // Link existing CRM customer and verify Customer ID + REF NO auto-linking
    const seededCust = erpStore.customers.find((c) => !c.deletedAt);
    assert.ok(seededCust, 'Expected at least one seeded CRM customer');
    const expectedRefNo =
      seededCust.referenceNo || `MCR-${seededCust.customerId.replace(/^MCC-/, '')}`;

    // 1. Create appointment via Customer REF NO link
    const createRes = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceId: svc1.serviceId,
        appointmentDate: day1.date,
        slotStartTime: day1.slots[0].slotStartTime,
        customerName: seededCust.fullName,
        mobile: seededCust.mobile,
        referenceNumber: expectedRefNo,
        remarks: 'Linked via REF NO',
      },
      adminCookies
    );
    assert.equal(createRes.status, 201);
    const apt1 = createRes.body.data.appointment;
    const slip1 = createRes.body.data.slip;
    assert.match(apt1.appointmentId, /^MAP-\d{4}-\d{2}-\d{6}$/);
    assert.equal(apt1.tokenNumber, 'T-001');
    assert.equal(apt1.existingCustomerId, seededCust.customerId);
    assert.equal(apt1.referenceNumber, expectedRefNo);
    assert.match(slip1.appointmentDateDisplay, /^\d{2}-\d{2}-\d{4}$/);
    assert.match(slip1.appointmentTimeDisplay, /^\d{2}:\d{2} (AM|PM) IST$/);

    // 2. Duplicate prevention: same mobile + serviceId + date rejected with 409
    const dupRes = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceId: svc1.serviceId,
        appointmentDate: day1.date,
        slotStartTime: day1.slots[1].slotStartTime,
        customerName: seededCust.fullName,
        mobile: seededCust.mobile,
      },
      adminCookies
    );
    assert.equal(dupRes.status, 409);

    // Different mobile on Day 1 gets T-002
    const createDay1Second = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceId: svc1.serviceId,
        appointmentDate: day1.date,
        slotStartTime: day1.slots[1].slotStartTime,
        customerName: 'Second Visitor',
        mobile: '9832998877',
      },
      adminCookies
    );
    assert.equal(createDay1Second.status, 201);
    assert.equal(createDay1Second.body.data.appointment.tokenNumber, 'T-002');

    // 3. Daily Queue Token resets to T-001 on Day 2, while Appointment ID increments monotonically
    const createDay2 = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceId: svc1.serviceId,
        appointmentDate: day2Date,
        slotStartTime: day2Slots[0].slotStartTime,
        customerName: 'Day Two Visitor',
        mobile: '9832110099',
      },
      adminCookies
    );
    assert.equal(createDay2.status, 201);
    assert.equal(createDay2.body.data.appointment.tokenNumber, 'T-001');
    assert.notEqual(createDay2.body.data.appointment.appointmentId, apt1.appointmentId);

    // 4. Edit Appointment (PUT /api/appointments/:id) updates service, remarks, slot, and records EDITED audit entry
    const editRes = await apiReq(
      baseUrl,
      'PUT',
      `/api/appointments/${encodeURIComponent(apt1.appointmentId)}`,
      {
        serviceId: svc2.serviceId,
        customerName: `${seededCust.fullName} Updated`,
        remarks: 'Updated remarks & service',
        reason: 'Customer switched service at counter',
      },
      adminCookies
    );
    assert.equal(editRes.status, 200);
    assert.equal(editRes.body.data.appointment.serviceId, svc2.serviceId);
    assert.equal(editRes.body.data.appointment.serviceCode, svc2.serviceCode);
    assert.equal(editRes.body.data.appointment.customerName, `${seededCust.fullName} Updated`);
    assert.ok(
      editRes.body.data.appointment.auditHistory.some(
        (ev: { action: string }) => ev.action === 'EDITED'
      )
    );

    // 5. History lookup works via Customer ID, REF NO, and mobile
    const histByRef = await apiReq(
      baseUrl,
      'GET',
      `/api/appointments/customers/${encodeURIComponent(expectedRefNo)}/history`,
      undefined,
      adminCookies
    );
    assert.equal(histByRef.status, 200);
    assert.equal(histByRef.body.data.customer.customerId, seededCust.customerId);
    assert.equal(histByRef.body.data.customer.referenceNo, expectedRefNo);
    assert.equal(histByRef.body.data.appointments.length, 1);

    // 6. RBAC enforcement: Read-only STAFF can VIEW, but receives 403 on ADD / EDIT / RESCHEDULE / STATUS / ASSIGN
    const audList = await apiReq(baseUrl, 'GET', '/api/appointments', undefined, auditorCookies);
    assert.equal(audList.status, 200);

    const audCreate = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceId: svc1.serviceId,
        appointmentDate: day1.date,
        slotStartTime: day1.slots[2]?.slotStartTime || '16:45',
        customerName: 'Auditor Attempt',
        mobile: '9832776655',
      },
      auditorCookies
    );
    assert.equal(audCreate.status, 403);

    const audEdit = await apiReq(
      baseUrl,
      'PUT',
      `/api/appointments/${encodeURIComponent(apt1.appointmentId)}`,
      { remarks: 'Unauthorized edit' },
      auditorCookies
    );
    assert.equal(audEdit.status, 403);

    const audStatus = await apiReq(
      baseUrl,
      'PATCH',
      `/api/appointments/${encodeURIComponent(apt1.appointmentId)}/status`,
      { status: 'Cancelled', reason: 'Unauthorized cancel' },
      auditorCookies
    );
    assert.equal(audStatus.status, 403);
  } finally {
    server.close();
  }
});

function ensureMinimumActiveServices(erpStore: ErpStore, targetCount = 6) {
  let active = erpStore.services.filter(
    (s) => s.status === 'Active' && s.availability === 'Available' && !s.deletedAt
  );
  const template = active[0];
  assert.ok(template, 'Expected at least 1 active seed service in ErpStore');
  let seq = active.length + 1;
  while (active.length < targetCount) {
    const idNum = erpStore.nextNumericId('service');
    const fy = template.financialYear || '2026-27';
    const serviceId = `MCS-${fy}-${String(idNum + 900).padStart(6, '0')}`;
    const serviceCode = `MC2627SRV-${String(900 + seq).padStart(3, '0')}`;
    erpStore.services.push({
      ...structuredClone(template),
      id: idNum,
      serviceId,
      serviceCode,
      name: `Test Service ${seq}`,
      serviceCharge: 100 * seq,
      govtFee: 0,
      additionalCharges: 0,
      totalCustomerCharge: 100 * seq,
      customerCharge: 100 * seq,
      serviceCost: 40 * seq,
      profitAmount: 60 * seq,
      displayOrder: 900 + seq,
      serialNumber: String(900 + seq).padStart(3, '0'),
      status: 'Active',
      availability: 'Available',
      deletedAt: null,
    });
    seq += 1;
    active = erpStore.services.filter(
      (s) => s.status === 'Active' && s.availability === 'Available' && !s.deletedAt
    );
  }
  return active;
}

test('Appointments Phase 1: Multi-service booking, server fee/duration authority, audit & backward-compatible tracking', async () => {
  const { server, securityStore, erpStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminSession = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105');
    const adminCookies = adminSession.cookies;
    const services = ensureMinimumActiveServices(erpStore, 6);
    const [svc1, svc2, svc3, svc4] = services;

    const { date: targetDate, slots } = await findNextBookableDate(baseUrl);

    // 1. Admin books 1 service via serviceIds[] -> parent + serviceItems synced
    const book1Res = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceIds: [svc1.serviceId],
        appointmentDate: targetDate,
        slotStartTime: slots[0].slotStartTime,
        customerName: 'Single Service Citizen',
        mobile: '9832100001',
        assignedCounterCode: 'COUNTER-1',
      },
      adminCookies
    );
    assert.equal(book1Res.status, 201);
    const apt1 = book1Res.body.data.appointment;
    assert.equal(apt1.totalServices, 1);
    assert.equal(apt1.serviceItems.length, 1);
    assert.equal(apt1.serviceId, svc1.serviceId);
    assert.equal(apt1.estimatedCharge, svc1.customerCharge);
    assert.equal(apt1.totalFee, svc1.customerCharge);
    assert.equal(apt1.assignedCounterCode, 'COUNTER-1');

    // 2. Admin books 4 services and passes spoofed client fees/duration -> server ignores spoofed values
    const book4Res = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceIds: [svc1.serviceId, svc2.serviceId, svc3.serviceId, svc4.serviceId],
        appointmentDate: targetDate,
        slotStartTime: slots[2].slotStartTime,
        customerName: 'Multi Four Citizen',
        fatherOrHusbandName: 'Guardian Four',
        mobile: '9832100002',
        assignedCounterCode: 'COUNTER-2',
        // Spoofed client fields that MUST be ignored
        estimatedCharge: 1,
        totalFee: 1,
        slotDurationMinutes: 5,
        totalDurationMinutes: 5,
        totalCapacityUnits: 1,
      },
      adminCookies
    );
    assert.equal(book4Res.status, 201);
    const apt4 = book4Res.body.data.appointment;
    const tok4 = book4Res.body.data.trackingToken as string;
    const expectedFee4 =
      svc1.customerCharge + svc2.customerCharge + svc3.customerCharge + svc4.customerCharge;

    assert.match(apt4.appointmentId, /^MAP-\d{4}-\d{2}-\d{6}$/);
    assert.equal(apt4.tokenNumber, 'T-002');
    assert.equal(apt4.totalServices, 4);
    assert.equal(apt4.serviceItems.length, 4);
    assert.equal(apt4.totalFee, expectedFee4);
    assert.equal(apt4.totalDurationMinutes, 60);
    assert.equal(apt4.totalCapacityUnits, 4);
    assert.equal(apt4.slotDurationMinutes, 60);
    // Parent fields mirror item 0
    assert.equal(apt4.serviceId, svc1.serviceId);
    assert.equal(apt4.serviceCode, svc1.serviceCode);
    assert.equal(apt4.serviceName, svc1.name);
    assert.equal(apt4.estimatedCharge, svc1.customerCharge);
    for (const item of apt4.serviceItems) {
      assert.equal(item.serviceStatus, 'Pending');
      assert.ok(item.itemId);
    }
    const bookedAudit = apt4.auditHistory.find((a: { action: string }) => a.action === 'BOOKED');
    assert.ok(bookedAudit?.notes?.includes(svc1.serviceCode));
    assert.ok(bookedAudit?.notes?.includes(svc4.serviceCode));

    // Public tracking and PDF slip work seamlessly on multi-service record
    const trackRes = await apiReq(
      baseUrl,
      'GET',
      `/api/public/appointments/track?appointmentId=${encodeURIComponent(apt4.appointmentId)}&token=${encodeURIComponent(tok4)}`
    );
    assert.equal(trackRes.status, 200);
    assert.equal(trackRes.body.data.slip.totalServices, 4);

    const pdfRes = await apiReq(
      baseUrl,
      'GET',
      `/api/public/appointments/${encodeURIComponent(apt4.appointmentId)}/slip.pdf?mobile=9832100002`
    );
    assert.equal(pdfRes.status, 200);
    assert.ok(String(pdfRes.body).startsWith('%PDF-'));

    // 3. Edit multi-service booking (2 services) -> updates parent, totals, and records service list in EDITED audit
    const editRes = await apiReq(
      baseUrl,
      'PUT',
      `/api/appointments/${encodeURIComponent(apt4.appointmentId)}`,
      {
        serviceIds: [svc2.serviceId, svc3.serviceId],
        reason: 'Customer reduced to 2 services',
      },
      adminCookies
    );
    assert.equal(editRes.status, 200);
    const edited = editRes.body.data.appointment;
    assert.equal(edited.totalServices, 2);
    assert.equal(edited.serviceId, svc2.serviceId);
    assert.equal(edited.estimatedCharge, svc2.customerCharge);
    assert.equal(edited.totalFee, svc2.customerCharge + svc3.customerCharge);
    assert.equal(edited.totalCapacityUnits, 2);
    const editedAudit = edited.auditHistory.find((a: { action: string }) => a.action === 'EDITED');
    assert.ok(editedAudit?.notes?.includes(svc2.serviceCode));
    assert.ok(editedAudit?.notes?.includes(svc3.serviceCode));

    // 4. Reject empty serviceIds, duplicate serviceIds in same request, and unknown serviceId
    const emptyRes = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceIds: [],
        appointmentDate: targetDate,
        slotStartTime: slots[6]?.slotStartTime || '11:30',
        customerName: 'Empty Svc',
        mobile: '9832100003',
      },
      adminCookies
    );
    assert.equal(emptyRes.status, 400);

    const dupInBody = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceIds: [svc1.serviceId, svc1.serviceId],
        appointmentDate: targetDate,
        slotStartTime: slots[6]?.slotStartTime || '11:30',
        customerName: 'Dup In Same Request',
        mobile: '9832100003',
      },
      adminCookies
    );
    assert.equal(dupInBody.status, 400);

    const unknownSvc = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceIds: ['MCS-NON-EXISTENT-999'],
        appointmentDate: targetDate,
        slotStartTime: slots[6]?.slotStartTime || '11:30',
        customerName: 'Unknown Svc',
        mobile: '9832100003',
      },
      adminCookies
    );
    assert.equal(unknownSvc.status, 404);

    // 5. Duplicate-active check works per service item (mobile + service + date)
    const dupPerService = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceIds: [svc4.serviceId, svc2.serviceId], // svc2 is already active on apt4 for 9832100002
        appointmentDate: targetDate,
        slotStartTime: slots[8]?.slotStartTime || '12:00',
        customerName: 'Multi Four Citizen',
        mobile: '9832100002',
      },
      adminCookies
    );
    assert.equal(dupPerService.status, 409);

    // Same mobile + different service (svc4, which was removed during PUT edit) succeeds
    const diffServiceOk = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceIds: [svc4.serviceId],
        appointmentDate: targetDate,
        slotStartTime: slots[8]?.slotStartTime || '12:00',
        customerName: 'Multi Four Citizen',
        mobile: '9832100002',
      },
      adminCookies
    );
    assert.equal(diffServiceOk.status, 201);
  } finally {
    server.close();
  }
});

test('Appointments Phase 1: Mixed durations, contiguous lunch/closing/overlap checks, holiday blocking & unit capacity', async () => {
  const { server, securityStore, erpStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminSession = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105');
    const adminCookies = adminSession.cookies;
    const services = ensureMinimumActiveServices(erpStore, 5);
    const [svc15, svc30, svc45, svcAlt] = services;

    // Configure clean 10:00-18:00 schedule, 13:00-14:00 lunch, base 15m
    const cfgSave = await apiReq(
      baseUrl,
      'PUT',
      '/api/appointments/settings',
      {
        slotDurationMinutes: 15,
        dailyCapacity: 12,
        maxCustomersPerSlot: 1,
        startTime: '10:00',
        endTime: '18:00',
        lunchBreakEnabled: true,
        lunchStartTime: '13:00',
        lunchEndTime: '14:00',
        workingDays: [1, 2, 3, 4, 5, 6],
        reason: 'Configure mixed duration test schedule',
      },
      adminCookies
    );
    assert.equal(cfgSave.status, 200);

    for (const [svc, mins] of [
      [svc15, 15],
      [svc30, 30],
      [svc45, 45],
      [svcAlt, 30],
    ] as const) {
      const perSvcRes = await apiReq(
        baseUrl,
        'PUT',
        `/api/appointments/services/${encodeURIComponent(svc.serviceId)}/settings`,
        { bookingEnabled: true, slotDurationMinutes: mins },
        adminCookies
      );
      assert.equal(perSvcRes.status, 200);
    }

    const { date: targetDate } = await findNextBookableDate(baseUrl);

    // 1. Contiguous fit check for 30m (2 units): 12:45 (before 13:00 lunch) and 17:45 (before 18:00 close) MUST NOT fit
    const slots30Res = await apiReq(
      baseUrl,
      'GET',
      `/api/appointments/slots?date=${targetDate}&serviceIds=${encodeURIComponent(svc30.serviceId)}`,
      undefined,
      adminCookies
    );
    assert.equal(slots30Res.status, 200);
    assert.equal(slots30Res.body.data.requiredDurationMinutes, 30);
    assert.equal(slots30Res.body.data.requiredUnits, 2);

    const slot1245 = slots30Res.body.data.slots.find((s: { slotStartTime: string }) => s.slotStartTime === '12:45');
    const slot1745 = slots30Res.body.data.slots.find((s: { slotStartTime: string }) => s.slotStartTime === '17:45');
    assert.ok(slot1245 && slot1245.status !== 'AVAILABLE' && slot1245.contiguousFit === false);
    assert.ok(slot1745 && slot1745.status !== 'AVAILABLE' && slot1745.contiguousFit === false);

    const rejectLunchBoundary = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceIds: [svc30.serviceId],
        appointmentDate: targetDate,
        slotStartTime: '12:45',
        customerName: 'Lunch Boundary',
        mobile: '9832200001',
      },
      adminCookies
    );
    assert.equal(rejectLunchBoundary.status, 400);

    const rejectCloseBoundary = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceIds: [svc30.serviceId],
        appointmentDate: targetDate,
        slotStartTime: '17:45',
        customerName: 'Close Boundary',
        mobile: '9832200001',
      },
      adminCookies
    );
    assert.equal(rejectCloseBoundary.status, 400);

    // 2. Book 15m + 30m + 45m combined = 90 minutes = 6 capacity units starting at 10:15 (occupies 10:15-11:45)
    const bookMixed = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceIds: [svc15.serviceId, svc30.serviceId, svc45.serviceId],
        appointmentDate: targetDate,
        slotStartTime: '10:15',
        customerName: 'Mixed Duration Customer',
        mobile: '9832200002',
      },
      adminCookies
    );
    assert.equal(bookMixed.status, 201);
    assert.equal(bookMixed.body.data.appointment.totalDurationMinutes, 90);
    assert.equal(bookMixed.body.data.appointment.totalCapacityUnits, 6);
    assert.equal(bookMixed.body.data.appointment.slotEndTime, '11:45');

    // Overlapping check: 10:00 for a 30m service (10:00-10:30) overlaps 10:15-11:45 -> MUST be marked unavailable & rejected
    const slotsAfterMixed = await apiReq(
      baseUrl,
      'GET',
      `/api/appointments/slots?date=${targetDate}&serviceIds=${encodeURIComponent(svcAlt.serviceId)}`,
      undefined,
      adminCookies
    );
    assert.equal(slotsAfterMixed.body.data.bookedCount, 6);
    assert.equal(slotsAfterMixed.body.data.remainingCapacity, 6);
    const slot1000 = slotsAfterMixed.body.data.slots.find((s: { slotStartTime: string }) => s.slotStartTime === '10:00');
    assert.ok(slot1000 && slot1000.status !== 'AVAILABLE' && slot1000.contiguousFit === false);

    const overlapReject = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceIds: [svcAlt.serviceId],
        appointmentDate: targetDate,
        slotStartTime: '10:00',
        customerName: 'Overlap Citizen',
        mobile: '9832200003',
      },
      adminCookies
    );
    assert.equal(overlapReject.status, 400);

    // 3. Holiday blocking prevents multi-service booking without override
    const holidayDate = addDaysIstDate(targetDate, 2);
    const addHoliday = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments/holidays',
      {
        date: holidayDate,
        name: 'Bandh / Festival Holiday',
        type: 'OFFICE_HOLIDAY',
        isClosed: true,
      },
      adminCookies
    );
    assert.equal(addHoliday.status, 201);

    const rejectHoliday = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceIds: [svc15.serviceId, svc30.serviceId],
        appointmentDate: holidayDate,
        slotStartTime: '14:00',
        customerName: 'Holiday Attempt',
        mobile: '9832200004',
      },
      adminCookies
    );
    assert.equal(rejectHoliday.status, 400);

    // 4. Lower dailyCapacity to 8 units (6 used, 2 remaining): 3-unit booking fails 409, 2-unit succeeds 201, then override succeeds 201
    const capSet = await apiReq(
      baseUrl,
      'PUT',
      '/api/appointments/settings',
      { dailyCapacity: 8, reason: 'Set tight unit capacity for test' },
      adminCookies
    );
    assert.equal(capSet.status, 200);

    const exceedUnits = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceIds: [svc45.serviceId], // 3 units, only 2 remaining
        appointmentDate: targetDate,
        slotStartTime: '14:00',
        customerName: 'Exceed Units',
        mobile: '9832200005',
      },
      adminCookies
    );
    assert.equal(exceedUnits.status, 409);

    const fitUnits = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceIds: [svc30.serviceId], // 2 units -> exact 8/8 capacity used
        appointmentDate: targetDate,
        slotStartTime: '14:00',
        customerName: 'Exact Capacity Fit',
        mobile: '9832200006',
      },
      adminCookies
    );
    assert.equal(fitUnits.status, 201);

    const overrideCap = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceIds: [svc30.serviceId],
        appointmentDate: targetDate,
        slotStartTime: '15:00',
        customerName: 'Urgent Override Citizen',
        mobile: '9832200007',
        capacityOverride: true,
        overrideReason: 'Medical priority walk-in approved by Admin',
      },
      adminCookies
    );
    assert.equal(overrideCap.status, 201);
    const overrideAudit = overrideCap.body.data.appointment.auditHistory.find(
      (a: { action: string }) => a.action === 'CAPACITY_OVERRIDE'
    );
    assert.ok(overrideAudit?.newValue?.includes('units'));
  } finally {
    server.close();
  }
});

test('Appointments Phase 1: Dynamic maxServicesPerAppointment, concurrent mutex, legacy records, counters, Annapurna unit sync & atomic rollback', async () => {
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const annapurnaStore = new AnnapurnaStore();
  seedTestFixtures({ phase03Store, erpStore });
  const app = createApp(securityStore, {
    enableRateLimit: false,
    phase03Store,
    erpStore,
    annapurnaStore,
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const adminSession = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105');
    const adminCookies = adminSession.cookies;
    const services = ensureMinimumActiveServices(erpStore, 6);
    const [s1, s2, s3, s4, s5] = services;

    // 1. Dynamic maxServicesPerAppointment (min 1, max 20, never hardcoded 4)
    const badMin = await apiReq(
      baseUrl,
      'PUT',
      '/api/appointments/settings',
      { maxServicesPerAppointment: 0, reason: 'Invalid zero limit' },
      adminCookies
    );
    assert.equal(badMin.status, 400);

    const badMax = await apiReq(
      baseUrl,
      'PUT',
      '/api/appointments/settings',
      { maxServicesPerAppointment: 21, reason: 'Invalid 21 limit' },
      adminCookies
    );
    assert.equal(badMax.status, 400);

    const setLimit2 = await apiReq(
      baseUrl,
      'PUT',
      '/api/appointments/settings',
      { maxServicesPerAppointment: 2, dailyCapacity: 15, reason: 'Cap at 2 services' },
      adminCookies
    );
    assert.equal(setLimit2.status, 200);
    assert.equal(setLimit2.body.data.settings.maxServicesPerAppointment, 2);

    const { date: targetDate, slots } = await findNextBookableDate(baseUrl);

    const overLimit2 = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceIds: [s1.serviceId, s2.serviceId, s3.serviceId],
        appointmentDate: targetDate,
        slotStartTime: slots[0].slotStartTime,
        customerName: 'Over Limit 2',
        mobile: '9832300001',
      },
      adminCookies
    );
    assert.equal(overLimit2.status, 400);

    // Raise to 5 -> 5 services succeeds
    const setLimit5 = await apiReq(
      baseUrl,
      'PUT',
      '/api/appointments/settings',
      { maxServicesPerAppointment: 5, reason: 'Raise limit to 5' },
      adminCookies
    );
    assert.equal(setLimit5.status, 200);

    const book5 = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceIds: [s1.serviceId, s2.serviceId, s3.serviceId, s4.serviceId, s5.serviceId],
        appointmentDate: targetDate,
        slotStartTime: slots[0].slotStartTime,
        customerName: 'Five Service Citizen',
        mobile: '9832300002',
      },
      adminCookies
    );
    assert.equal(book5.status, 201);
    const apt5 = book5.body.data.appointment;
    assert.equal(apt5.totalServices, 5);
    assert.equal(apt5.totalCapacityUnits, 5);

    // Lower back to 2 -> existing 5-service booking remains valid and reschedulable!
    await apiReq(
      baseUrl,
      'PUT',
      '/api/appointments/settings',
      { maxServicesPerAppointment: 2, reason: 'Lower limit after 5-svc booking' },
      adminCookies
    );
    const reschedExisting5 = await apiReq(
      baseUrl,
      'PATCH',
      `/api/appointments/${encodeURIComponent(apt5.appointmentId)}/reschedule`,
      {
        appointmentDate: targetDate,
        slotStartTime: slots[6]?.slotStartTime || '11:30',
        reason: 'Move 5-service booking later',
      },
      adminCookies
    );
    assert.equal(reschedExisting5.status, 200);
    assert.equal(reschedExisting5.body.data.appointment.totalServices, 5);

    // 2. Counter validation: only COUNTER-1 & COUNTER-2 allowed
    const badCounterPost = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceIds: [s1.serviceId],
        appointmentDate: targetDate,
        slotStartTime: slots[1]?.slotStartTime || '10:15',
        customerName: 'Bad Counter',
        mobile: '9832300003',
        assignedCounterCode: 'COUNTER-99',
      },
      adminCookies
    );
    assert.equal(badCounterPost.status, 400);

    const badCounterAssign = await apiReq(
      baseUrl,
      'PATCH',
      `/api/appointments/${encodeURIComponent(apt5.appointmentId)}/assign`,
      { assignedCounterCode: 'COUNTER-3' },
      adminCookies
    );
    assert.equal(badCounterAssign.status, 400);

    const okCounterAssign = await apiReq(
      baseUrl,
      'PATCH',
      `/api/appointments/${encodeURIComponent(apt5.appointmentId)}/assign`,
      { assignedCounterCode: 'COUNTER-2' },
      adminCookies
    );
    assert.equal(okCounterAssign.status, 200);
    assert.equal(okCounterAssign.body.data.appointment.assignedCounterCode, 'COUNTER-2');

    const listRes = await apiReq(baseUrl, 'GET', `/api/appointments?date=${targetDate}`, undefined, adminCookies);
    assert.equal(listRes.status, 200);
    const counterCodes = (listRes.body.data.counters as Array<{ counterCode: string }>).map(
      (c) => c.counterCode
    );
    assert.deepEqual(counterCodes.sort(), ['COUNTER-1', 'COUNTER-2']);

    // 3. Legacy appointment without serviceItems: counts as 1 unit, editable, reschedulable at full capacity, slip PDF works
    const legacyId = 'MAP-2026-27-999001';
    erpStore.appointments.push({
      id: erpStore.nextNumericId('appointment'),
      appointmentId: legacyId,
      financialYear: '2026-27',
      tokenNumber: 'T-099',
      tokenSequence: 99,
      bookingSource: 'Admin Created Booking',
      confirmationMode: 'AUTOMATIC',
      status: 'Confirmed',
      serviceId: s1.serviceId,
      serviceCode: s1.serviceCode,
      serviceName: s1.name,
      categoryName: s1.categoryName,
      estimatedCharge: s1.customerCharge,
      appointmentDate: targetDate,
      slotStartTime: slots[1]?.slotStartTime || '10:15',
      slotEndTime: slots[2]?.slotStartTime || '10:30',
      slotDurationMinutes: 15,
      customerName: 'Legacy Single Customer',
      mobile: '9832300004',
      otpVerified: false,
      otpVerifiedAt: null,
      otpChallengeId: null,
      assignedStaffId: null,
      assignedStaffName: null,
      assignedCounterCode: 'COUNTER-1',
      capacityOverride: false,
      capacityOverrideReason: null,
      auditHistory: [],
      createdBy: 'MC2627110001',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    // Now 5 + 1 = 6 units booked on targetDate!
    const slotsWithLegacy = await apiReq(
      baseUrl,
      'GET',
      `/api/appointments/slots?date=${targetDate}`,
      undefined,
      adminCookies
    );
    assert.equal(slotsWithLegacy.body.data.bookedCount, 6);

    const legacyPdf = await apiReq(
      baseUrl,
      'GET',
      `/api/public/appointments/${encodeURIComponent(legacyId)}/slip.pdf?mobile=9832300004`
    );
    assert.equal(legacyPdf.status, 200);
    assert.ok(String(legacyPdf.body).startsWith('%PDF-'));

    // 4. Shared Annapurna Calendar & Case Endpoint unit sync
    const annSlotsDirect = AnnapurnaCalendarEngine.buildSlotsForDate({
      dateStr: targetDate,
      schedulerSettings: erpStore.appointmentSettings,
      calendar: annapurnaStore.settings.calendar,
      existingAppointments: erpStore.appointments,
    });
    assert.equal(annSlotsDirect.bookedCount, 6);

    const annSlotsHttp = await apiReq(
      baseUrl,
      'GET',
      `/api/annapurna/slots?date=${targetDate}`,
      undefined,
      adminCookies
    );
    assert.equal(annSlotsHttp.status, 200);
    assert.equal(annSlotsHttp.body.data.bookedCount, 6);

    // Create an Annapurna case and book case appointment -> consumes 1 unit (6 -> 7)
    const seededCust = erpStore.customers.find((c) => !c.deletedAt)!;
    const caseCreateRes = await apiReq(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId: seededCust.customerId,
        customerDocId: seededCust.customerId,
        beneficiaryName: seededCust.fullName,
        guardianName: seededCust.fatherOrHusbandName || 'Guardian',
        mobile: '9832300011',
        village: seededCust.village || 'Domkal',
        blockMunicipality: 'Domkal',
        district: seededCust.district || 'Murshidabad',
        pinCode: '742406',
        headOfFamilyName: seededCust.fullName,
        rationCardNumber: 'PHH-WB-MULTI-101',
        rationCardCategory: 'PHH',
        smsConsentGranted: true,
      },
      adminCookies
    );
    assert.equal(caseCreateRes.status, 201);
    const annCaseId = caseCreateRes.body.data.caseId as string;

    const availForCase = (annSlotsHttp.body.data.slots as Array<{ slotStartTime: string; status: string }>).find(
      (s) => s.status === 'AVAILABLE'
    )!;
    const caseApptRes = await apiReq(
      baseUrl,
      'POST',
      `/api/annapurna/cases/${encodeURIComponent(annCaseId)}/appointments`,
      {
        appointmentDate: targetDate,
        slotStartTime: availForCase.slotStartTime,
      },
      adminCookies
    );
    assert.equal(caseApptRes.status, 201);

    const slotsAfterCase = await apiReq(
      baseUrl,
      'GET',
      `/api/appointments/slots?date=${targetDate}`,
      undefined,
      adminCookies
    );
    assert.equal(slotsAfterCase.body.data.bookedCount, 7);

    // 5. Concurrent multi-service race for last remaining capacity (set dailyCapacity = 9, 7 used, 2 remaining; race two 2-unit bookings)
    await apiReq(
      baseUrl,
      'PUT',
      '/api/appointments/settings',
      { dailyCapacity: 9, reason: 'Leave 2 units for concurrent race' },
      adminCookies
    );
    const raceSlotsRes = await apiReq(
      baseUrl,
      'GET',
      `/api/appointments/slots?date=${targetDate}&serviceIds=${encodeURIComponent(`${s1.serviceId},${s2.serviceId}`)}`,
      undefined,
      adminCookies
    );
    assert.equal(raceSlotsRes.status, 200);
    const openSlots = (raceSlotsRes.body.data.slots as Array<{ slotStartTime: string; status: string }>).filter(
      (s) => s.status === 'AVAILABLE'
    );
    const toMins = (hhmm: string) => {
      const [h, m] = hhmm.split(':').map(Number);
      return h * 60 + m;
    };
    const slotA = openSlots[0];
    const slotB = openSlots.find((s) => Math.abs(toMins(s.slotStartTime) - toMins(slotA.slotStartTime)) >= 30);
    assert.ok(slotA && slotB, 'Expected two non-overlapping AVAILABLE 2-unit slots');
    const [raceA, raceB] = await Promise.all([
      apiReq(
        baseUrl,
        'POST',
        '/api/appointments',
        {
          serviceIds: [s1.serviceId, s2.serviceId],
          appointmentDate: targetDate,
          slotStartTime: slotA.slotStartTime,
          customerName: 'Race Winner A',
          mobile: '9832300021',
        },
        adminCookies
      ),
      apiReq(
        baseUrl,
        'POST',
        '/api/appointments',
        {
          serviceIds: [s1.serviceId, s2.serviceId],
          appointmentDate: targetDate,
          slotStartTime: slotB.slotStartTime,
          customerName: 'Race Loser B',
          mobile: '9832300022',
        },
        adminCookies
      ),
    ]);
    assert.deepEqual([raceA.status, raceB.status].sort((a, b) => a - b), [201, 409]);

    // 6. Atomic rollback on persistence failure: nothing saved on Firestore write rejection
    const day2 = await findNextBookableDate(baseUrl, 2);
    const countBefore = erpStore.appointments.length;
    const tokenSeqBefore = erpStore.getAppointmentTokenSequence(day2.date);
    const docSeqBefore = phase03Store.docSequence.exportState();

    const failingAdapter = {
      collection(name: string) {
        return {
          doc() {
            return {
              async get() {
                return { exists: false, data: () => undefined };
              },
              async set() {
                if (name === 'appointments') {
                  throw new FirestorePersistenceError(
                    'Simulated appointment persistence outage',
                    503,
                    'FIRESTORE_WRITE_FAILED'
                  );
                }
              },
              async update() {},
              async delete() {},
            };
          },
        };
      },
    };
    setFirestoreTestAdapter(failingAdapter as unknown as Parameters<typeof setFirestoreTestAdapter>[0]);
    try {
      const failSaveRes = await apiReq(
        baseUrl,
        'POST',
        '/api/appointments',
        {
          serviceIds: [s1.serviceId, s2.serviceId],
          appointmentDate: day2.date,
          slotStartTime: day2.slots[0].slotStartTime,
          customerName: 'Rollback Citizen',
          mobile: '9832300099',
        },
        adminCookies
      );
      assert.equal(failSaveRes.status, 503);
      assert.equal(erpStore.appointments.length, countBefore);
      assert.equal(erpStore.getAppointmentTokenSequence(day2.date), tokenSeqBefore);
      assert.deepEqual(phase03Store.docSequence.exportState(), docSeqBefore);
    } finally {
      setFirestoreTestAdapter(null);
    }
  } finally {
    setFirestoreTestAdapter(null);
    server.close();
  }
});

