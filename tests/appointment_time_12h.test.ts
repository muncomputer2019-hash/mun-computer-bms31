import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import {
  formatDateTime12hIST,
  formatSlotRange12h,
  formatTime12h,
  isValid12hTime,
  normalizeTimeTo24h,
  parse12hTimeTo24h,
} from '../shared/appointmentHelpers';
import { formatDateTimeIST, formatTimeIST } from '../frontend/services/formatters';
import { parse24To12Parts, parts12To24 } from '../frontend/components/annapurna/AmPmTimePicker';
import { formatDateTimeISTServer } from '../server/reports/reportDataEngine';
import { createApp } from '../server/app';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store } from '../server/phase03Store';
import { ErpStore } from '../server/erpStore';
import { seedTestFixtures } from '../server/testFixtures';
import { addDaysIstDate, getTodayIstDate } from '../server/appointmentRoutes';
import { performFourLayerLogin } from './testAuthHelper';

async function apiReq(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  cookies: Record<string, string> = {}
) {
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

  const buf = Buffer.from(await res.arrayBuffer());
  const ct = res.headers.get('content-type') || '';
  let parsed: any = null;
  if (ct.includes('application/pdf')) {
    parsed = buf.toString('latin1', 0, 16);
  } else {
    const txt = buf.toString('utf8');
    try {
      parsed = JSON.parse(txt);
    } catch {
      parsed = txt;
    }
  }
  return { status: res.status, body: parsed, rawBuffer: buf, headers: res.headers };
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

test('12-hour AM/PM formatting, parsing, and midnight/noon validation rules', () => {
  // Mandatory display formatting cases
  assert.equal(formatTime12h('09:00'), '09:00 AM');
  assert.equal(formatTime12h('10:15'), '10:15 AM');
  assert.equal(formatTime12h('12:00'), '12:00 PM');
  assert.equal(formatTime12h('13:30'), '01:30 PM');
  assert.equal(formatTime12h('16:00'), '04:00 PM');
  assert.equal(formatTime12h('00:00'), '12:00 AM');
  assert.equal(formatSlotRange12h('13:00', '16:00'), '01:00 PM - 04:00 PM');

  // Frontend IST formatter never leaks 24h time
  assert.equal(formatTimeIST('13:00'), '01:00 PM IST');
  assert.equal(formatTimeIST('16:00'), '04:00 PM IST');
  assert.equal(formatTimeIST('12:00'), '12:00 PM IST');
  assert.equal(formatTimeIST('00:00'), '12:00 AM IST');
  assert.equal(formatTimeIST('01:30 pm'), '01:30 PM IST');

  // Midnight & noon strict 12h validation and conversion
  assert.equal(parse12hTimeTo24h('12:00 AM'), '00:00');
  assert.equal(parse12hTimeTo24h('12:00 PM'), '12:00');
  assert.equal(parse12hTimeTo24h('01:30 PM'), '13:30');
  assert.equal(parse12hTimeTo24h('04:00 PM IST'), '16:00');
  assert.equal(isValid12hTime('12:00 AM'), true);
  assert.equal(isValid12hTime('12:00 PM'), true);

  // Reject out-of-range 12h times
  assert.equal(parse12hTimeTo24h('00:00 AM'), null);
  assert.equal(parse12hTimeTo24h('13:00 PM'), null);
  assert.equal(parse12hTimeTo24h('12:60 PM'), null);
  assert.equal(parse12hTimeTo24h('14:00'), null);
  assert.equal(isValid12hTime('00:00 AM'), false);
  assert.equal(isValid12hTime('13:00 PM'), false);

  // normalizeTimeTo24h accepts both 12h AM/PM and canonical HH:mm, rejects invalid
  assert.equal(normalizeTimeTo24h('12:00 AM'), '00:00');
  assert.equal(normalizeTimeTo24h('12:00 PM'), '12:00');
  assert.equal(normalizeTimeTo24h('04:00 PM'), '16:00');
  assert.equal(normalizeTimeTo24h('16:00'), '16:00');
  assert.equal(normalizeTimeTo24h('25:00'), null);
  assert.equal(normalizeTimeTo24h('13:00 PM'), null);

  // AmPmTimePicker helper round-trips including non-5-minute intervals and noon/midnight
  assert.deepEqual(parse24To12Parts('00:00'), { hour12: '12', minute: '00', meridiem: 'AM' });
  assert.deepEqual(parse24To12Parts('12:00'), { hour12: '12', minute: '00', meridiem: 'PM' });
  assert.deepEqual(parse24To12Parts('13:37'), { hour12: '01', minute: '37', meridiem: 'PM' });
  assert.equal(parts12To24('12', '00', 'AM'), '00:00');
  assert.equal(parts12To24('12', '00', 'PM'), '12:00');
  assert.equal(parts12To24('04', '00', 'PM'), '16:00');

  // IST DateTime formatters use Asia/Kolkata and 12h AM/PM (2026-06-15T10:30:00.000Z = 04:00 PM IST)
  const expectedIst = '15/06/2026 04:00 PM IST';
  assert.equal(formatDateTime12hIST('2026-06-15T10:30:00.000Z'), expectedIst);
  assert.equal(formatDateTimeIST('2026-06-15T10:30:00.000Z'), expectedIst);
  assert.equal(formatDateTimeISTServer('2026-06-15T10:30:00.000Z'), expectedIst);

  // Midnight (12:00 AM IST) & Noon (12:00 PM IST) UTC->IST date/meridiem boundaries
  assert.equal(formatDateTime12hIST('2026-06-14T18:30:00.000Z'), '15/06/2026 12:00 AM IST');
  assert.equal(formatDateTimeIST('2026-06-14T18:30:00.000Z'), '15/06/2026 12:00 AM IST');
  assert.equal(formatDateTimeISTServer('2026-06-14T18:30:00.000Z'), '15/06/2026 12:00 AM IST');
  assert.equal(formatDateTime12hIST('2026-06-15T06:30:00.000Z'), '15/06/2026 12:00 PM IST');
  assert.equal(formatDateTimeIST('2026-06-15T06:30:00.000Z'), '15/06/2026 12:00 PM IST');
  assert.equal(formatDateTimeISTServer('2026-06-15T06:30:00.000Z'), '15/06/2026 12:00 PM IST');

  // Pre-formatted DD/MM/YYYY 12h IST strings remain intact without day/month flip
  assert.equal(formatDateTime12hIST('06/12/2026 04:00 PM IST'), '06/12/2026 04:00 PM IST');
  assert.equal(formatDateTime12hIST('06/12/2026 12:00 am'), '06/12/2026 12:00 AM IST');
});

test('Booking, rescheduling, cancellation notifications, slips, follow-ups & legacy Firebase records enforce 12-hour AM/PM IST', async () => {
  const { server, securityStore, erpStore } = startTestServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const adminSession = await performFourLayerLogin(baseUrl, securityStore, 'MC2627110001', '8101352105');
    const adminCookies = adminSession.cookies;

    // Find next open working day (skip today/holidays)
    const startOffset = 2;
    let targetDate = addDaysIstDate(getTodayIstDate(), startOffset);
    let openSlots: any[] = [];
    for (let i = 0; i < 14; i += 1) {
      const candidate = addDaysIstDate(getTodayIstDate(), startOffset + i);
      const res = await apiReq(baseUrl, 'GET', `/api/appointments/slots?date=${candidate}`, undefined, adminCookies);
      if (res.status === 200 && res.body?.data?.slots?.some((s: any) => s.status === 'AVAILABLE')) {
        targetDate = candidate;
        openSlots = res.body.data.slots;
        break;
      }
    }
    assert.ok(openSlots.length > 0, 'Expected open slots on an upcoming working date');

    // Verify all calendar slot labels use 12-hour AM/PM and have no 24-hour times >= 13:00
    for (const s of openSlots) {
      assert.match(s.slotStartTimeDisplay, /^\d{2}:\d{2} (AM|PM)$/);
      assert.match(s.label, /^\d{2}:\d{2} (AM|PM) - \d{2}:\d{2} (AM|PM)$/);
    }

    const svc = erpStore.services.find((s) => s.status === 'Active' && s.availability === 'Available' && !s.deletedAt)!;
    const afternoonSlot = openSlots.find((s) => Number(s.slotStartTime.split(':')[0]) >= 13 && s.status === 'AVAILABLE')
      || openSlots.find((s) => s.status === 'AVAILABLE')!;

    // 1. Admin booking accepts 12-hour AM/PM time (e.g. "04:00 PM" / slot display) AND stores canonical HH:mm untouched
    const createRes = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceId: svc.serviceId,
        appointmentDate: targetDate,
        slotStartTime: formatTime12h(afternoonSlot.slotStartTime),
        customerName: 'Test Citizen AM PM',
        mobile: '9832445566',
        remarks: '12h test booking',
      },
      adminCookies
    );
    assert.equal(createRes.status, 201);
    const createdAppt = createRes.body.data.appointment;
    const createdSlip = createRes.body.data.slip;
    // Storage compatibility: canonical HH:mm preserved
    assert.equal(createdAppt.slotStartTime, afternoonSlot.slotStartTime);
    // Display fields: 12-hour AM/PM IST
    assert.equal(createdAppt.slotStartTimeDisplay, formatTime12h(afternoonSlot.slotStartTime));
    assert.equal(createdSlip.appointmentTimeDisplay, `${formatTime12h(afternoonSlot.slotStartTime)} IST`);
    assert.match(createdSlip.appointmentTimeDisplay, /^\d{2}:\d{2} (AM|PM) IST$/);

    // 2. Reject invalid 12-hour inputs cleanly (00:00 AM, 13:00 PM)
    const invalidRes = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments',
      {
        serviceId: svc.serviceId,
        appointmentDate: targetDate,
        slotStartTime: '13:00 PM',
        customerName: 'Invalid Time',
        mobile: '9832445567',
      },
      adminCookies
    );
    assert.equal(invalidRes.status, 400);

    // 3. Reschedule to 12:00 PM (noon) via override & check notification + audit + slip
    const reschedRes = await apiReq(
      baseUrl,
      'PATCH',
      `/api/appointments/${encodeURIComponent(createdAppt.appointmentId)}/reschedule`,
      {
        appointmentDate: targetDate,
        slotStartTime: '12:00 PM',
        reason: 'Customer requested noon visit',
        capacityOverride: true,
      },
      adminCookies
    );
    assert.equal(reschedRes.status, 200);
    assert.equal(reschedRes.body.data.appointment.slotStartTime, '12:00');
    assert.equal(reschedRes.body.data.appointment.slotStartTimeDisplay, '12:00 PM');
    assert.equal(reschedRes.body.data.slip.appointmentTimeDisplay, '12:00 PM IST');
    assert.match(reschedRes.body.message, /12:00 PM IST/);

    const reschedNotif = erpStore.notifications.find(
      (n) => n.applicationNo === createdAppt.appointmentId && n.eventKey === 'APPOINTMENT_RESCHEDULED'
    );
    assert.ok(reschedNotif, 'Expected reschedule notification');
    assert.match(reschedNotif.messagePreview, /12:00 PM/);

    // 4. PDF Slip endpoint returns valid PDF bytes
    const pdfRes = await apiReq(
      baseUrl,
      'GET',
      `/api/appointments/${encodeURIComponent(createdAppt.appointmentId)}/slip.pdf`,
      undefined,
      adminCookies
    );
    assert.equal(pdfRes.status, 200);
    assert.ok(String(pdfRes.body).startsWith('%PDF-'), 'Expected valid PDF output');

    // 5. Cancel appointment & verify notification contains 12h AM/PM time
    const cancelRes = await apiReq(
      baseUrl,
      'PATCH',
      `/api/appointments/${encodeURIComponent(createdAppt.appointmentId)}/status`,
      {
        status: 'Cancelled',
        reason: 'Customer unavailable',
      },
      adminCookies
    );
    assert.equal(cancelRes.status, 200);
    const cancelNotif = erpStore.notifications.find(
      (n) => n.applicationNo === createdAppt.appointmentId && n.eventKey === 'APPOINTMENT_CANCELLED'
    );
    assert.ok(cancelNotif, 'Expected cancellation notification');
    assert.match(cancelNotif.messagePreview, /12:00 PM IST/);

    // 6. Legacy appointment record (with stale/24h slotStartTime '16:00' and no migration) displays '04:00 PM'
    erpStore.appointments.unshift({
      ...createdAppt,
      appointmentId: 'MAP-2026-27-999999',
      status: 'Confirmed',
      slotStartTime: '16:00',
      slotEndTime: '16:15',
      slotStartTimeDisplay: undefined,
      slotEndTimeDisplay: undefined,
      slotLabelDisplay: undefined,
    });
    const listRes = await apiReq(baseUrl, 'GET', `/api/appointments?date=${targetDate}`, undefined, adminCookies);
    assert.equal(listRes.status, 200);
    const legacyRow = listRes.body.data.appointments.find((a: any) => a.appointmentId === 'MAP-2026-27-999999');
    assert.ok(legacyRow, 'Legacy record should remain intact');
    assert.equal(legacyRow.slotStartTime, '16:00');
    assert.equal(legacyRow.slotStartTimeDisplay, '04:00 PM');
    assert.equal(legacyRow.slotLabelDisplay, '04:00 PM - 04:15 PM');

    // 7. Follow-up scheduling accepts 12-hour AM/PM time and stores canonical HH:mm
    const existingApp = erpStore.applications[0];
    if (existingApp) {
      const fuRes = await apiReq(
        baseUrl,
        'POST',
        `/api/erp/applications/${encodeURIComponent(existingApp.applicationNo)}/follow-ups`,
        {
          followUpDate: targetDate,
          followUpTime: '03:45 PM',
          reason: 'Verify acknowledgement receipt',
        },
        adminCookies
      );
      assert.equal(fuRes.status, 201);
      assert.equal(fuRes.body.data.followUpTime, '15:45');
    }

    // 8. Special Working Day holiday create & PUT update normalize 12h AM/PM customStartTime/customEndTime
    const holDate = addDaysIstDate(targetDate, 20);
    const holCreate = await apiReq(
      baseUrl,
      'POST',
      '/api/appointments/holidays',
      {
        date: holDate,
        name: 'Special Sunday Camp',
        type: 'SPECIAL_WORKING_DAY',
        customStartTime: '10:00 AM',
        customEndTime: '02:30 PM',
      },
      adminCookies
    );
    assert.equal(holCreate.status, 201);
    const holId = holCreate.body.data.holiday.holidayId;
    assert.equal(holCreate.body.data.holiday.customStartTime, '10:00');
    assert.equal(holCreate.body.data.holiday.customEndTime, '14:30');

    const holUpdate = await apiReq(
      baseUrl,
      'PUT',
      `/api/appointments/holidays/${encodeURIComponent(holId)}`,
      {
        customStartTime: '12:00 PM',
        customEndTime: '05:00 PM',
      },
      adminCookies
    );
    assert.equal(holUpdate.status, 200);
    assert.equal(holUpdate.body.data.holiday.customStartTime, '12:00');
    assert.equal(holUpdate.body.data.holiday.customEndTime, '17:00');

    const holBadUpdate = await apiReq(
      baseUrl,
      'PUT',
      `/api/appointments/holidays/${encodeURIComponent(holId)}`,
      { customStartTime: '13:00 PM' },
      adminCookies
    );
    assert.equal(holBadUpdate.status, 400);
  } finally {
    server.close();
  }
});
