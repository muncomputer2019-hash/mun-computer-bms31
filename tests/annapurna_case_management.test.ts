import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { AnnapurnaCalendarEngine } from '../server/annapurnaCalendar.js';
import { AnnapurnaStore, getCurrentFinancialYearIst } from '../server/annapurnaStore.js';
import { createApp } from '../server/app.js';
import { encryptSensitiveField } from '../server/crypto.js';
import { CscStore } from '../server/cscStore.js';
import { ErpStore } from '../server/erpStore.js';
import { FinanceStore } from '../server/finance/financeStore.js';
import { Phase03Store } from '../server/phase03Store.js';
import { Phase08Store } from '../server/phase08/phase08Store.js';
import { QaStore } from '../server/phase09/qaStore.js';
import { ReportStore } from '../server/reports/reportStore.js';
import { SecurityStore } from '../server/securityStore.js';
import { createDefaultAnnapurnaSettings } from '../shared/annapurnaTypes.js';
import { createTestUser, performFourLayerLogin } from './testAuthHelper.js';

async function apiJson(
  baseUrl: string,
  method: string,
  route: string,
  body?: unknown,
  cookies: Record<string, string> = {}
): Promise<{ status: number; body: any }> {
  const cookieHeader = Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      ...(cookies.mun_csrf ? { 'X-CSRF-Token': cookies.mun_csrf } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // non-json
  }
  return { status: res.status, body: parsed };
}

function buildTestEnvironment() {
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const financeStore = new FinanceStore(securityStore, phase03Store, erpStore);
  const reportStore = new ReportStore();
  const cscStore = new CscStore();
  const annapurnaStore = new AnnapurnaStore();
  const phase08Store = new Phase08Store(
    securityStore,
    phase03Store,
    erpStore,
    financeStore,
    reportStore
  );
  const qaStore = new QaStore();
  const app = createApp(securityStore, {
    phase03Store,
    erpStore,
    financeStore,
    reportStore,
    cscStore,
    annapurnaStore,
    phase08Store,
    qaStore,
    enableRateLimit: false,
    enableReportScheduler: false,
    enableBackupScheduler: false,
  });
  const server = http.createServer(app);
  return { server, securityStore, phase03Store, erpStore, annapurnaStore };
}

test('Annapurna Store FY ID counter resets automatically across Financial Year boundary (2026-27 -> 2027-28)', () => {
  const store = new AnnapurnaStore();
  const fy26 = getCurrentFinancialYearIst(new Date('2027-03-31T10:00:00Z'));
  const fy27 = getCurrentFinancialYearIst(new Date('2027-04-01T10:00:00Z'));
  assert.equal(fy26, '2026-27');
  assert.equal(fy27, '2027-28');

  const id1 = store.nextCaseId(new Date('2027-03-31T10:00:00Z'));
  const id2 = store.nextCaseId(new Date('2027-03-31T11:00:00Z'));
  const idNewFy = store.nextCaseId(new Date('2027-04-01T10:00:00Z'));
  assert.equal(id1, 'ANN-2026-27-000001');
  assert.equal(id2, 'ANN-2026-27-000002');
  assert.equal(idNewFy, 'ANN-2027-28-000001');
});

test('Annapurna Calendar Engine: Sunday Off, Friday Half-day 09:00 AM-01:00 PM (Tiffin off), Mismatch Warning & Holiday Follow-up Shift', () => {
  const erp = new ErpStore(new SecurityStore(), new Phase03Store());
  const calendar = createDefaultAnnapurnaSettings().calendar;

  // Sunday 2026-04-05 -> Full day off
  const sun = AnnapurnaCalendarEngine.resolveScheduleForDate(erp.appointmentSettings, calendar, '2026-04-05');
  assert.equal(sun.isWeeklyOff, true);
  assert.equal(sun.isClosed, true);

  // Friday 2026-04-10 -> Half day 09:00 AM - 01:00 PM, Tiffin off (16 slots vs dailyCapacity 30 mismatch warning)
  const fri = AnnapurnaCalendarEngine.buildSlotsForDate({
    dateStr: '2026-04-10',
    schedulerSettings: erp.appointmentSettings,
    calendar,
    existingAppointments: [],
    now: new Date('2026-04-01T00:00:00Z'),
  });
  assert.equal(fri.isHalfDay, true);
  assert.equal(fri.isClosed, false);
  assert.equal(fri.startTimeDisplay, '09:00 AM');
  assert.equal(fri.endTimeDisplay, '01:00 PM');
  assert.equal(fri.tiffinEnabled, false);
  assert.equal(fri.totalGeneratedSlots, 16);
  assert.ok(fri.capacityMismatchWarning && fri.capacityMismatchWarning.includes('16'));

  // Follow-up from 2026-04-02 + 3 days = 2026-04-05 (Sunday) -> auto shifts to Monday 2026-04-06
  const shifted = AnnapurnaCalendarEngine.computeNextWorkingFollowUpDate(
    '2026-04-02',
    3,
    erp.appointmentSettings,
    calendar
  );
  assert.equal(shifted.originalComputedDate, '2026-04-05');
  assert.equal(shifted.scheduledDate, '2026-04-06');
  assert.ok(shifted.shiftReason?.includes('2026-04-05'));
});

test('Annapurna Case Management E2E: Customer link & sync prompt, Financial/Ration/Masking, Duplicate Override RBAC, Multiple Refs, Re-appeal, Status Confirm, Follow-ups, Holiday Reschedule & Slots', async () => {
  const env = buildTestEnvironment();
  await new Promise<void>((r) => env.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(env.server.address() as AddressInfo).port}`;

  try {
    const admin = await performFourLayerLogin(
      baseUrl,
      env.securityStore,
      'MC2627110001',
      process.env.ADMIN_DEFAULT_PASSWORD || '8101352105'
    );
    const staffAcc = await createTestUser(baseUrl, admin.cookies, {
      role: 'STAFF',
      fullName: 'Case Operator Staff',
      password: 'StaffCaseUser#2026',
    });
    const staff = await performFourLayerLogin(
      baseUrl,
      env.securityStore,
      staffAcc.userId,
      'StaffCaseUser#2026'
    );

    // Create an existing Customer in ERP without altering existing Customer schema
    const custCreateRes = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Ramesh Mondal',
        fatherOrHusbandName: 'Haripada Mondal',
        mobile: '9830011223',
        village: 'Mamudpur',
        postOffice: 'Domkal',
        policeStation: 'Domkal',
        district: 'Murshidabad',
        pinCode: '742406',
        smsConsent: true,
        whatsappConsent: false,
      },
      staff.cookies
    );
    assert.equal(custCreateRes.status, 201);
    const customer = env.erpStore.customers.find(
      (c) => c.customerId === custCreateRes.body.data.customerId
    )!;
    assert.ok(customer, 'ERP store should contain the created customer');
    const initialCustomerCount = env.erpStore.customers.length;

    // 1. Search Existing Customer (Name, Guardian, Mobile, Address fields for auto-fill)
    const searchRes = await apiJson(
      baseUrl,
      'GET',
      `/api/annapurna/customers/search?q=${encodeURIComponent(customer.customerId)}`,
      undefined,
      staff.cookies
    );
    assert.equal(searchRes.status, 200);
    const searchItem = searchRes.body.data[0];
    assert.equal(searchItem.customerId, customer.customerId);
    assert.equal(searchItem.fullName, 'Ramesh Mondal');
    assert.equal(searchItem.guardianName, 'Haripada Mondal');
    assert.equal(searchItem.mobile, '9830011223');
    assert.equal(searchItem.village, 'Mamudpur');
    assert.equal(searchItem.blockMunicipality, 'Domkal');
    assert.equal(searchItem.district, 'Murshidabad');
    assert.equal(searchItem.pinCode, '742406');

    // 2. Negative Fee Rejected & Zero Hardcoded Defaults
    const negFeeRes = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId: customer.customerId,
        rationCardCategory: 'PHH',
        rationCardNumber: 'PHH-WB-11223344',
        serviceCharge: -50,
      },
      staff.cookies
    );
    assert.equal(negFeeRes.status, 422);

    // 3. Create Case Linked to Existing Customer (No duplicate Customer created, Snapshot saved, Aadhaar masked only)
    const createRes = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId: customer.customerId,
        customerDocId: customer.customerId,
        beneficiaryName: customer.fullName,
        guardianName: 'Late Guardian Edited',
        mobile: customer.mobile,
        village: customer.village,
        blockMunicipality: 'Domkal',
        district: customer.district,
        pinCode: '742406',
        headOfFamilyName: customer.fullName,
        rationCardNumber: 'PHH-WB-99887766',
        rationCardCategory: 'PHH',
        aadhaarNumber: '123456789012',
        portalClaimRefNo: 'CP-PORTAL-001',
        smsConsentGranted: true,
      },
      staff.cookies
    );
    assert.equal(createRes.status, 201);
    const createdCase = createRes.body.data;
    assert.match(createdCase.caseId, /^ANN-\d{4}-\d{2}-\d{6}$/);
    assert.equal(env.erpStore.customers.length, initialCustomerCount);
    assert.equal(createdCase.serviceCharge, null);
    assert.equal(createdCase.govtFee, null);
    assert.equal(createdCase.aadhaarMasked, 'XXXX-XXXX-9012');
    assert.equal(createdCase.status, 'New Application');
    // Staff sees masked Ration Card
    assert.equal(createdCase.rationCardRedacted, true);
    assert.match(createdCase.rationCardNumber, /^X+7766$/);

    // Admin sees full Ration Card
    const adminCasesRes = await apiJson(baseUrl, 'GET', '/api/annapurna/cases', undefined, admin.cookies);
    assert.equal(adminCasesRes.status, 200);
    const adminViewCase = adminCasesRes.body.data.find((c: any) => c.caseId === createdCase.caseId);
    assert.equal(adminViewCase.rationCardNumber, 'PHH-WB-99887766');
    assert.equal(adminViewCase.rationCardRedacted, false);

    // 4. Customer Profile Drift Detection & Manual Sync
    customer.village = 'Updated New Village';
    customer.updatedAt = new Date(Date.now() + 5000).toISOString();
    const driftListRes = await apiJson(baseUrl, 'GET', '/api/annapurna/cases', undefined, staff.cookies);
    const driftedCase = driftListRes.body.data.find((c: any) => c.caseId === createdCase.caseId);
    assert.equal(driftedCase.profileSyncAvailable, true);
    assert.ok(driftedCase.profileDiffFields.includes('Village / Ward'));
    assert.notEqual(driftedCase.village, 'Updated New Village'); // Never auto-overwrites!

    const syncRes = await apiJson(
      baseUrl,
      'POST',
      `/api/annapurna/cases/${createdCase.caseId}/sync-customer`,
      {},
      staff.cookies
    );
    assert.equal(syncRes.status, 200);
    assert.equal(syncRes.body.data.village, 'Updated New Village');
    assert.equal(syncRes.body.data.profileSyncAvailable, false);

    // 5. Duplicate Warning & Authorized Override RBAC
    const dupBlockStaff = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId: customer.customerId,
        rationCardCategory: 'AAY',
        rationCardNumber: 'PHH-WB-99887766',
        duplicateOverride: true,
        duplicateOverrideReason: 'Staff override attempt',
      },
      staff.cookies
    );
    assert.equal(dupBlockStaff.status, 403);

    const dupNoReasonAdmin = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId: customer.customerId,
        rationCardCategory: 'AAY',
        duplicateOverride: true,
        duplicateOverrideReason: '',
      },
      admin.cookies
    );
    assert.equal(dupNoReasonAdmin.status, 422);

    const dupAllowedAdmin = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId: customer.customerId,
        rationCardCategory: 'AAY',
        duplicateOverride: true,
        duplicateOverrideReason: 'Separate financial year grievance filing authorized by Admin',
      },
      admin.cookies
    );
    assert.equal(dupAllowedAdmin.status, 201);
    const secondCaseId = dupAllowedAdmin.body.data.caseId;

    // 6. Ration Card Mode MANDATORY / HIDDEN Enforcement
    const setMandatory = await apiJson(
      baseUrl,
      'PATCH',
      '/api/annapurna/settings',
      { rationCardMode: 'MANDATORY' },
      admin.cookies
    );
    assert.equal(setMandatory.status, 200);

    const missingRation = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId: customer.customerId,
        rationCardCategory: 'PHH',
        duplicateOverride: true,
        duplicateOverrideReason: 'Test mandatory rule',
      },
      admin.cookies
    );
    assert.equal(missingRation.status, 422);

    await apiJson(
      baseUrl,
      'PATCH',
      '/api/annapurna/settings',
      { rationCardMode: 'OPTIONAL' },
      admin.cookies
    );

    // 7. Fee Edit Audit Trail
    const feeUpdate = await apiJson(
      baseUrl,
      'PATCH',
      `/api/annapurna/cases/${createdCase.caseId}`,
      { serviceCharge: 120, govtFee: 0, feeChangeReason: 'CSC processing agreed' },
      staff.cookies
    );
    assert.equal(feeUpdate.status, 200);
    assert.equal(feeUpdate.body.data.serviceCharge, 120);
    assert.equal(feeUpdate.body.data.govtFee, 0);

    // 8. Multiple References + "Other" Free-Text Block + Dept Unique Ref + Auto-Close Follow-up
    const otherFreeTextFail = await apiJson(
      baseUrl,
      'POST',
      `/api/annapurna/cases/${createdCase.caseId}/references`,
      {
        departmentCode: 'OTHER',
        contactMethod: 'Official Portal',
        otherOptionName: 'Random Free Text Dept',
        referenceNumber: 'OTH-1001',
        filingDate: '2026-04-06',
      },
      staff.cookies
    );
    assert.equal(otherFreeTextFail.status, 422);

    const ref1 = await apiJson(
      baseUrl,
      'POST',
      `/api/annapurna/cases/${createdCase.caseId}/references`,
      {
        departmentCode: 'CMO',
        contactMethod: 'CMO Portal',
        referenceNumber: 'CMO-2026-7001',
        filingDate: '2026-04-06',
        remarks: 'Initial grievance uploaded to CMO',
      },
      staff.cookies
    );
    assert.equal(ref1.status, 201);
    assert.ok(ref1.body.data.followUp);
    const ref1Id = ref1.body.data.reference.referenceId;
    const fup1Id = ref1.body.data.followUp.followUpId;

    // Duplicate Ref under same dept rejected
    const dupRef = await apiJson(
      baseUrl,
      'POST',
      `/api/annapurna/cases/${secondCaseId}/references`,
      {
        departmentCode: 'CMO',
        contactMethod: 'CMO Portal',
        referenceNumber: 'CMO-2026-7001',
        filingDate: '2026-04-06',
      },
      staff.cookies
    );
    assert.equal(dupRef.status, 409);

    // Second Reference on same case preserved without overwriting first
    const ref2 = await apiJson(
      baseUrl,
      'POST',
      `/api/annapurna/cases/${createdCase.caseId}/references`,
      {
        departmentCode: 'CPGRAMS',
        contactMethod: 'CPGRAMS Online Portal',
        referenceNumber: 'CPG-2026-8801',
        filingDate: '2026-04-06',
      },
      staff.cookies
    );
    assert.equal(ref2.status, 201);
    const allRefs = await apiJson(
      baseUrl,
      'GET',
      `/api/annapurna/cases/${createdCase.caseId}/references`,
      undefined,
      staff.cookies
    );
    assert.equal(allRefs.body.data.length, 2);

    // Closing Ref 1 auto-closes its linked Follow-up
    const closeRef1 = await apiJson(
      baseUrl,
      'PATCH',
      `/api/annapurna/cases/${createdCase.caseId}/references/${ref1Id}`,
      { status: 'Closed', note: 'CMO grievance resolved' },
      staff.cookies
    );
    assert.equal(closeRef1.status, 200);
    const fupCheck = await apiJson(
      baseUrl,
      'GET',
      `/api/annapurna/follow-ups?caseId=${createdCase.caseId}`,
      undefined,
      staff.cookies
    );
    const autoClosedFup = fupCheck.body.data.all.find((f: any) => f.followUpId === fup1Id);
    assert.equal(autoClosedFup.status, 'Auto-Closed');

    // 9. Confirmation Step Before Approved & Rejected -> Re-appeal Only & Terminal Disposed Lock
    const confirmRequiredFail = await apiJson(
      baseUrl,
      'POST',
      `/api/annapurna/cases/${createdCase.caseId}/status`,
      { nextStatus: 'Approved', requireConfirmStep: true },
      admin.cookies
    );
    assert.equal(confirmRequiredFail.status, 422);

    const approveOk = await apiJson(
      baseUrl,
      'POST',
      `/api/annapurna/cases/${createdCase.caseId}/status`,
      { nextStatus: 'Approved', confirmed: true, remarks: 'Verified by Admin' },
      admin.cookies
    );
    assert.equal(approveOk.status, 200);

    const disposeOk = await apiJson(
      baseUrl,
      'POST',
      `/api/annapurna/cases/${createdCase.caseId}/status`,
      { nextStatus: 'Disposed / Closed', remarks: 'Final closure' },
      admin.cookies
    );
    assert.equal(disposeOk.status, 200);

    const revertBlocked = await apiJson(
      baseUrl,
      'POST',
      `/api/annapurna/cases/${createdCase.caseId}/status`,
      { nextStatus: 'Under Process' },
      admin.cookies
    );
    assert.equal(revertBlocked.status, 422);

    // Rejected -> Normal status blocked -> Re-appeal adds Re-appeal Reference
    await apiJson(
      baseUrl,
      'POST',
      `/api/annapurna/cases/${secondCaseId}/status`,
      { nextStatus: 'Rejected', remarks: 'Incomplete proof' },
      admin.cookies
    );
    const blockedAfterReject = await apiJson(
      baseUrl,
      'POST',
      `/api/annapurna/cases/${secondCaseId}/status`,
      { nextStatus: 'Under Process' },
      admin.cookies
    );
    assert.equal(blockedAfterReject.status, 422);

    const reappealRes = await apiJson(
      baseUrl,
      'POST',
      `/api/annapurna/cases/${secondCaseId}/reappeal`,
      {
        departmentCode: 'OTHER',
        contactMethod: 'Written Application',
        otherOptionName: 'BDO Office Desk',
        referenceNumber: 'REAPP-2026-01',
        filingDate: '2026-04-07',
        remarks: 'Updated proof submitted for re-appeal',
      },
      staff.cookies
    );
    assert.equal(reappealRes.status, 201);
    assert.equal(reappealRes.body.data.reference.isReappeal, true);

    // 10. Optional Appointment Booking + Holiday Affected Bookings/Follow-ups & Reschedule
    const futureWorkingDate = AnnapurnaCalendarEngine.computeNextWorkingFollowUpDate(
      AnnapurnaCalendarEngine.getTodayIstDate(),
      3,
      env.erpStore.appointmentSettings,
      env.annapurnaStore.settings.calendar
    ).scheduledDate;

    const slotsRes = await apiJson(
      baseUrl,
      'GET',
      `/api/annapurna/slots?date=${futureWorkingDate}`,
      undefined,
      staff.cookies
    );
    assert.equal(slotsRes.status, 200);
    const firstOpenSlot = slotsRes.body.data.slots.find((s: any) => s.status === 'AVAILABLE');
    assert.ok(firstOpenSlot, 'Expected at least one open slot on future working day');
    assert.match(firstOpenSlot.label, /(AM|PM)/);

    const apptRes = await apiJson(
      baseUrl,
      'POST',
      `/api/annapurna/cases/${createdCase.caseId}/appointments`,
      {
        appointmentDate: futureWorkingDate,
        slotStartTime: firstOpenSlot.slotStartTime,
        smsConsent: true,
        notifyCustomer: true,
      },
      staff.cookies
    );
    assert.equal(apptRes.status, 201);

    // Add Holiday on that futureWorkingDate -> detects affectedBooking without cancelling
    const addHolidayRes = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/calendar/holidays',
      {
        date: futureWorkingDate,
        name: 'Emergency Local Closure',
        category: 'SPECIAL_SHOP_CLOSURE',
        closureType: 'FULL_DAY',
      },
      admin.cookies
    );
    assert.equal(addHolidayRes.status, 201);
    assert.ok(
      addHolidayRes.body.data.affectedBookings.some(
        (b: any) => b.appointmentId === apptRes.body.data.appointmentId
      )
    );

    // Soft-Archive Case (No Hard Delete)
    const delAttempt = await apiJson(
      baseUrl,
      'DELETE',
      `/api/annapurna/cases/${secondCaseId}`,
      undefined,
      admin.cookies
    );
    assert.equal(delAttempt.status, 404);

    const archiveRes = await apiJson(
      baseUrl,
      'POST',
      `/api/annapurna/cases/${secondCaseId}/archive`,
      { reason: 'Duplicate superseded test dossier' },
      admin.cookies
    );
    assert.equal(archiveRes.status, 200);
    assert.equal(archiveRes.body.data.isArchived, true);

    // Append-Only Audit Log accessible to Admin, blocked for Staff
    const staffAuditDeny = await apiJson(baseUrl, 'GET', '/api/annapurna/audit-logs', undefined, staff.cookies);
    assert.equal(staffAuditDeny.status, 403);
    const adminAuditOk = await apiJson(baseUrl, 'GET', '/api/annapurna/audit-logs', undefined, admin.cookies);
    assert.equal(adminAuditOk.status, 200);
    assert.ok(adminAuditOk.body.data.some((l: any) => l.action === 'FEE_UPDATED'));
    assert.ok(adminAuditOk.body.data.some((l: any) => l.action === 'DUPLICATE_OVERRIDE'));
    assert.ok(adminAuditOk.body.data.some((l: any) => l.action === 'CASE_SOFT_ARCHIVED'));
  } finally {
    await new Promise<void>((r) => env.server.close(() => r()));
  }
});

test('Annapurna Section 4 & 5: WBSEDCL permanent removal from defaults/dropdowns, legacy WBSEDCL case preservation, Portal References repeater, duplicate checks, follow-up quick/custom/manual/holiday shift', async () => {
  const {
    createDefaultAnnapurnaDepartments,
    filterSelectableAnnapurnaPortalDepartments,
  } = await import('../shared/annapurnaTypes.js');

  // 0. Default seed never includes WBSEDCL and retains required standard departments
  const defaultDepts = createDefaultAnnapurnaDepartments();
  assert.equal(
    defaultDepts.some((d) => String(d.code || '').toUpperCase() === 'WBSEDCL' || String(d.name || '').toUpperCase() === 'WBSEDCL'),
    false
  );
  for (const expectedCode of ['CMO', 'MLA', 'CPGRAMS', 'RTI_FILE', 'WCD_SOCIAL_WELFARE_MAIL', 'OTHER']) {
    assert.ok(defaultDepts.some((d) => d.code === expectedCode), `Missing default department ${expectedCode}`);
  }

  // Dropdown filter strips WBSEDCL even if stale local/Firestore config contains it
  const filteredFromStale = filterSelectableAnnapurnaPortalDepartments([
    ...defaultDepts,
    {
      code: 'WBSEDCL',
      name: 'WBSEDCL',
      contactMethods: ['Portal'],
      defaultFollowUpIntervalDays: 7,
      active: true,
      displayOrder: 99,
    },
    {
      code: 'DYNAMIC_BDO',
      name: 'Dynamic BDO Desk',
      contactMethods: ['Portal'],
      defaultFollowUpIntervalDays: 7,
      active: true,
      displayOrder: 100,
    },
  ]);
  assert.equal(filteredFromStale.some((d) => d.code === 'WBSEDCL'), false);
  assert.equal(filteredFromStale.some((d) => d.code === 'DYNAMIC_BDO'), true);

  const env = buildTestEnvironment();
  // Seed legacy saved settings THAT STILL CONTAIN WBSEDCL from older migration, plus a legacy WBSEDCL case
  env.annapurnaStore.hydrateSnapshot({
    cases: [
      {
        id: 1,
        caseId: 'ANN-2025-26-000099',
        beneficiaryName: 'Legacy Beneficiary',
        guardianName: 'Legacy Guardian',
        mobile: '9830000099',
        rationCardNumber: 'PHH-OLD-99',
        rationCardCategory: 'PHH',
        familyMembersCount: 1,
        village: 'Old Village',
        blockMunicipality: 'Domkal',
        district: 'Murshidabad',
        pinCode: '742406',
        entitlementKgPerMonth: 0,
        monthlySubsidyAmount: 0,
        serviceCharge: null,
        govtFee: null,
        totalFee: 0,
        paidAmount: 0,
        portalClaimRefNo: 'LEGACY-REF-099',
        portalClaimDepartmentCode: 'CMO',
        portalReferences: [
          { scope: 'WBSEDCL', refNo: 'LEGACY-WBS-99', consumerNo: 'LEGACY-CON-99' } as any,
        ],
        status: 'New Application',
        trancheHistory: [],
        documentsChecklist: [],
        createdBy: 'MC2627110001',
        createdByUid: 'uid-admin',
        createdAt: '2026-01-10T10:00:00.000Z',
        updatedAt: '2026-01-10T10:00:00.000Z',
        auditTrail: [],
      },
    ],
    caseCounter: 1,
    settings: {
      ...createDefaultAnnapurnaSettings(),
      wbsedclDepartmentMigrated: true,
      wbsedclRemovedFromDefaults: undefined,
      departments: [
        {
          code: 'CMO',
          name: 'CMO Custom Existing',
          contactMethods: ['CMO Portal'],
          defaultFollowUpIntervalDays: 9,
          active: true,
          displayOrder: 1,
        },
        {
          code: 'CUSTOM_DEPT',
          name: 'Custom Existing Dept',
          contactMethods: ['Portal'],
          defaultFollowUpIntervalDays: 12,
          active: true,
          displayOrder: 2,
        },
        {
          code: 'WBSEDCL',
          name: 'WBSEDCL',
          contactMethods: ['WBSEDCL Online Portal'],
          defaultFollowUpIntervalDays: 7,
          active: true,
          displayOrder: 3,
        },
      ],
    },
  });

  await new Promise<void>((r) => env.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(env.server.address() as AddressInfo).port}`;

  try {
    const admin = await performFourLayerLogin(
      baseUrl,
      env.securityStore,
      'MC2627110001',
      process.env.ADMIN_DEFAULT_PASSWORD || '8101352105'
    );
    const staffAcc = await createTestUser(baseUrl, admin.cookies, {
      role: 'STAFF',
      fullName: 'Portal Followup Staff',
      password: 'StaffPortal#2026',
    });
    const staff = await performFourLayerLogin(
      baseUrl,
      env.securityStore,
      staffAcc.userId,
      'StaffPortal#2026'
    );

    // 1. Settings load removes legacy seeded WBSEDCL cleanly, keeps custom departments, and never re-injects WBSEDCL
    const settingsRes = await apiJson(baseUrl, 'GET', '/api/annapurna/settings', undefined, admin.cookies);
    assert.equal(settingsRes.status, 200);
    const depts: any[] = settingsRes.body.data.settings.departments;
    const cmoDept = depts.find((d) => d.code === 'CMO');
    const customDept = depts.find((d) => d.code === 'CUSTOM_DEPT');
    assert.ok(cmoDept && cmoDept.name === 'CMO Custom Existing' && cmoDept.defaultFollowUpIntervalDays === 9);
    assert.ok(customDept && customDept.name === 'Custom Existing Dept');
    assert.equal(depts.some((d) => d.code === 'WBSEDCL'), false);
    assert.equal(settingsRes.body.data.settings.wbsedclRemovedFromDefaults, true);

    // Reload settings again to confirm WBSEDCL never re-appears
    const settingsReload = await apiJson(baseUrl, 'GET', '/api/annapurna/settings', undefined, admin.cookies);
    assert.equal(settingsReload.status, 200);
    assert.equal(
      settingsReload.body.data.settings.departments.some((d: any) => d.code === 'WBSEDCL'),
      false
    );

    // 2. Old legacy cases (including stored WBSEDCL reference) still open, match search, and allow editing remarks
    const legacyListRes = await apiJson(
      baseUrl,
      'GET',
      '/api/annapurna/cases?q=LEGACY-REF-099',
      undefined,
      staff.cookies
    );
    assert.equal(legacyListRes.status, 200);
    assert.equal(legacyListRes.body.data.length, 1);
    assert.equal(legacyListRes.body.data[0].caseId, 'ANN-2025-26-000099');
    assert.equal(legacyListRes.body.data[0].portalClaimRefNo, 'LEGACY-REF-099');
    assert.equal(legacyListRes.body.data[0].portalReferences?.[0]?.scope, 'WBSEDCL');
    assert.equal(legacyListRes.body.data[0].portalReferences?.[0]?.consumerNo, 'LEGACY-CON-99');

    const legacySearchByWbsRef = await apiJson(
      baseUrl,
      'GET',
      '/api/annapurna/cases?q=LEGACY-WBS-99',
      undefined,
      staff.cookies
    );
    assert.equal(legacySearchByWbsRef.status, 200);
    assert.equal(legacySearchByWbsRef.body.data.length, 1);

    const legacyEditRes = await apiJson(
      baseUrl,
      'PATCH',
      '/api/annapurna/cases/ANN-2025-26-000099',
      { remarks: 'Legacy record still editable cleanly' },
      staff.cookies
    );
    assert.equal(legacyEditRes.status, 200);

    // Create customer for new case tests
    const custRes = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Anwar Hossain',
        fatherOrHusbandName: 'Jamal Hossain',
        mobile: '9830445566',
        village: 'Kharibona',
        district: 'Murshidabad',
        pinCode: '742406',
      },
      staff.cookies
    );
    assert.equal(custRes.status, 201);
    const customerId = custRes.body.data.customerId;

    // 3. Reject refNo without scope, reject GEN/NONE, and reject WBSEDCL for new case selections
    const missingScopeRes = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId,
        rationCardCategory: 'PHH',
        portalReferences: [{ scope: '', refNo: 'NO-SCOPE-1' }],
      },
      staff.cookies
    );
    assert.equal(missingScopeRes.status, 422);

    const genScopeRes = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId,
        rationCardCategory: 'PHH',
        portalReferences: [{ scope: 'GEN', refNo: 'GEN-1' }],
      },
      staff.cookies
    );
    assert.equal(genScopeRes.status, 422);

    const wbsedclRejectedRes = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId,
        rationCardCategory: 'PHH',
        portalReferences: [{ scope: 'WBSEDCL', refNo: 'WBS-NEW-1' }],
      },
      staff.cookies
    );
    assert.equal(wbsedclRejectedRes.status, 422);

    // 4. Reject duplicate scope + refNo inside one submission
    const sameSubmissionDupRes = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId,
        rationCardCategory: 'PHH',
        portalReferences: [
          { scope: 'CMO', refNo: 'DUP-IN-ONE' },
          { scope: 'cmo', refNo: ' dup-in-one ' },
        ],
      },
      staff.cookies
    );
    assert.equal(sameSubmissionDupRes.status, 409);

    // 5. Save repeater with empty row ignored, legacy field copied from LATEST valid row,
    //    and follow-up via quick button + holiday/Sunday shift
    const quickButtonDays = 14;
    const previewQuick = await apiJson(
      baseUrl,
      'GET',
      `/api/annapurna/follow-ups/preview?intervalDays=${quickButtonDays}`,
      undefined,
      staff.cookies
    );
    assert.equal(previewQuick.status, 200);
    assert.equal(previewQuick.body.data.intervalDays, quickButtonDays);
    assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(previewQuick.body.data.scheduledDate));

    const case1Res = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId,
        rationCardCategory: 'PHH',
        portalReferences: [
          { scope: '', refNo: '' },
          { scope: 'cmo', refNo: ' CMO-1234 ' },
          { scope: 'custom_dept', refNo: ' CUST-5678 ' },
        ],
        followUpIntervalDays: quickButtonDays,
      },
      staff.cookies
    );
    assert.equal(case1Res.status, 201);
    const case1 = case1Res.body.data;
    assert.equal(case1.portalReferences.length, 2);
    assert.deepEqual(case1.portalReferences[0], { scope: 'CMO', refNo: 'CMO-1234' });
    assert.deepEqual(case1.portalReferences[1], {
      scope: 'CUSTOM_DEPT',
      refNo: 'CUST-5678',
    });
    // Legacy copy = LATEST valid row
    assert.equal(case1.portalClaimRefNo, 'CUST-5678');
    assert.equal(case1.portalClaimDepartmentCode, 'CUSTOM_DEPT');
    assert.equal(case1.followUpIntervalDays, quickButtonDays);
    assert.equal(case1.nextFollowUpDate, previewQuick.body.data.scheduledDate);

    // Search matches any row's refNo
    const searchRow1 = await apiJson(baseUrl, 'GET', '/api/annapurna/cases?q=CMO-1234', undefined, staff.cookies);
    assert.equal(searchRow1.status, 200);
    assert.ok(searchRow1.body.data.some((c: any) => c.caseId === case1.caseId));
    const searchRow2 = await apiJson(baseUrl, 'GET', '/api/annapurna/cases?q=CUST-5678', undefined, staff.cookies);
    assert.equal(searchRow2.status, 200);
    assert.ok(searchRow2.body.data.some((c: any) => c.caseId === case1.caseId));

    // 6. Duplicate against another case rejected in createCase AND in references endpoint
    const cust2Res = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Salma Khatun',
        fatherOrHusbandName: 'Karim Sk',
        mobile: '9830778899',
        village: 'Domkal',
        district: 'Murshidabad',
        pinCode: '742406',
      },
      staff.cookies
    );
    assert.equal(cust2Res.status, 201);
    const customer2Id = cust2Res.body.data.customerId;

    const dupAgainstCase1 = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId: customer2Id,
        rationCardCategory: 'AAY',
        portalReferences: [{ scope: 'CMO', refNo: 'cmo-1234' }],
      },
      staff.cookies
    );
    assert.equal(dupAgainstCase1.status, 409);

    // 7. Follow-up via custom days with holiday/Sunday shift + Follow-ups queue
    // Pick a deterministic future Sunday + also add a holiday on the following Monday
    const todayIst = AnnapurnaCalendarEngine.getTodayIstDate();
    let futureSunday = AnnapurnaCalendarEngine.addCalendarDays(todayIst, 1);
    while (new Date(`${futureSunday}T00:00:00Z`).getUTCDay() !== 0) {
      futureSunday = AnnapurnaCalendarEngine.addCalendarDays(futureSunday, 1);
    }
    const holidayMonday = AnnapurnaCalendarEngine.addCalendarDays(futureSunday, 1);
    const customShiftRes = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/calendar/holidays',
      {
        date: holidayMonday,
        name: 'Test State Holiday',
        category: 'GOVERNMENT_HOLIDAY',
        closureType: 'FULL_DAY',
      },
      admin.cookies
    );
    assert.equal(customShiftRes.status, 201);

    const daysUntilSunday = Math.round(
      (new Date(`${futureSunday}T00:00:00Z`).getTime() - new Date(`${todayIst}T00:00:00Z`).getTime()) /
        86_400_000
    );
    const previewHolidayShift = await apiJson(
      baseUrl,
      'GET',
      `/api/annapurna/follow-ups/preview?intervalDays=${daysUntilSunday}`,
      undefined,
      staff.cookies
    );
    assert.equal(previewHolidayShift.status, 200);
    assert.equal(previewHolidayShift.body.data.originalComputedDate, futureSunday);
    assert.ok(previewHolidayShift.body.data.scheduledDate > holidayMonday);
    assert.ok(previewHolidayShift.body.data.shiftReason?.includes(futureSunday));
    assert.ok(previewHolidayShift.body.data.shiftReason?.includes(holidayMonday));

    const case2Res = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId: customer2Id,
        rationCardCategory: 'SPHH',
        portalReferences: [{ scope: 'CUSTOM_DEPT', refNo: 'CUS-42' }],
        followUpIntervalDays: daysUntilSunday,
      },
      staff.cookies
    );
    assert.equal(case2Res.status, 201);
    const case2 = case2Res.body.data;
    assert.equal(case2.followUpIntervalDays, daysUntilSunday);
    assert.equal(case2.nextFollowUpDate, previewHolidayShift.body.data.scheduledDate);

    // Reference endpoint also rejects duplicate against case1.portalReferences
    const refDupConflict = await apiJson(
      baseUrl,
      'POST',
      `/api/annapurna/cases/${case2.caseId}/references`,
      {
        departmentCode: 'CMO',
        contactMethod: 'CMO Portal',
        referenceNumber: 'CMO-1234',
        filingDate: todayIst,
      },
      staff.cookies
    );
    assert.equal(refDupConflict.status, 409);

    // 8. Manual follow-up date: past date rejected, valid future date clears interval & creates Follow-ups queue task
    const pastDate = AnnapurnaCalendarEngine.addCalendarDays(todayIst, -2);
    const pastPreview = await apiJson(
      baseUrl,
      'GET',
      `/api/annapurna/follow-ups/preview?manualDate=${pastDate}`,
      undefined,
      staff.cookies
    );
    assert.equal(pastPreview.status, 422);

    const pastCreate = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId: customer2Id,
        rationCardCategory: 'RKSY-I',
        duplicateOverride: true,
        duplicateOverrideReason: 'Manual past date check',
        nextFollowUpDate: pastDate,
      },
      admin.cookies
    );
    assert.equal(pastCreate.status, 422);

    const manualWorkingTarget = AnnapurnaCalendarEngine.computeNextWorkingFollowUpDate(
      todayIst,
      5,
      env.erpStore.appointmentSettings,
      env.annapurnaStore.settings.calendar
    ).scheduledDate;

    const case3Res = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId: customer2Id,
        rationCardCategory: 'RKSY-II',
        duplicateOverride: true,
        duplicateOverrideReason: 'Manual follow-up date test case',
        followUpIntervalDays: null,
        nextFollowUpDate: manualWorkingTarget,
      },
      admin.cookies
    );
    assert.equal(case3Res.status, 201);
    const case3 = case3Res.body.data;
    assert.equal(case3.followUpIntervalDays, null);
    assert.equal(case3.nextFollowUpDate, manualWorkingTarget);

    // Check Follow-ups queue contains tasks for case1, case2, case3 in Upcoming
    const fupQueueRes = await apiJson(baseUrl, 'GET', '/api/annapurna/follow-ups', undefined, staff.cookies);
    assert.equal(fupQueueRes.status, 200);
    assert.ok(fupQueueRes.body.data.upcoming.some((f: any) => f.caseId === case1.caseId));
    assert.ok(fupQueueRes.body.data.upcoming.some((f: any) => f.caseId === case2.caseId));
    assert.ok(fupQueueRes.body.data.upcoming.some((f: any) => f.caseId === case3.caseId));
  } finally {
    await new Promise<void>((r) => env.server.close(() => r()));
  }
});

test('Annapurna CRM Auto-Fill, Masked Aadhaar/PAN Security, Ward/Country, Immutable Customer Snapshot & No consumerNo', async () => {
  const env = buildTestEnvironment();
  await new Promise<void>((r) => env.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(env.server.address() as AddressInfo).port}`;

  try {
    const admin = await performFourLayerLogin(
      baseUrl,
      env.securityStore,
      'MC2627110001',
      process.env.ADMIN_DEFAULT_PASSWORD || '8101352105'
    );
    const staffAcc = await createTestUser(baseUrl, admin.cookies, {
      role: 'STAFF',
      fullName: 'CRM Autofill Staff',
      password: 'StaffAutofill#2026',
    });
    const staff = await performFourLayerLogin(
      baseUrl,
      env.securityStore,
      staffAcc.userId,
      'StaffAutofill#2026'
    );

    // Verify Urban municipality and active Ward in Ward Master (never invented)
    const urbanBlock = env.phase03Store.blockMunicipalityMaster.find((b) => b.areaType === 'Urban');
    assert.ok(urbanBlock, 'Expected an Urban municipality in block master');
    const createdWard = env.phase03Store.wardMaster.find(
      (w) => w.municipalityId === urbanBlock!.id && w.status === 'Active'
    );
    assert.ok(createdWard, 'Expected an Active ward seeded for Domkal Municipality in Ward Master');
    const expectedWardNo = createdWard!.wardName || `Ward ${createdWard!.wardNo}`;

    const rawAadhaar = '987654321234';
    const rawPan = 'ABCDE1234F';

    // Customer 1: Full CRM fields including whatsapp, PAN, aadhaarEncrypted (without cached aadhaarLast4), Ward, Country
    const cust1Res = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Nadia Begum',
        fatherOrHusbandName: 'Rashid Mondal',
        mobile: '9830112233',
        whatsapp: '9830998877',
        panNumber: rawPan,
        aadhaarNumber: rawAadhaar,
        village: 'Ward 7 Station Road',
        areaType: 'Urban',
        blockMunicipalityId: urbanBlock!.id,
        blockMunicipality: urbanBlock!.name,
        wardId: createdWard!.wardId,
        wardNo: expectedWardNo,
        district: 'Murshidabad',
        pinCode: '742406',
        country: 'India',
      },
      staff.cookies
    );
    assert.equal(cust1Res.status, 201);
    const customer1Id = cust1Res.body.data.customerId as string;

    // Force-clear cached aadhaarLast4 on stored CRM record to verify server decrypts aadhaarEncrypted safely without leaking it
    const crmRecord1 = env.erpStore.customers.find((c) => c.customerId === customer1Id)!;
    assert.ok(crmRecord1);
    crmRecord1.aadhaarEncrypted = encryptSensitiveField(rawAadhaar);
    crmRecord1.aadhaarLast4 = '';

    // Customer 2: Sparse CRM record with missing optional values (stay empty & editable)
    const cust2Res = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Bilas Das',
        fatherOrHusbandName: 'Subal Das',
        mobile: '9830554433',
        village: 'Kharibona',
        district: 'Murshidabad',
        pinCode: '742406',
      },
      staff.cookies
    );
    assert.equal(cust2Res.status, 201);
    const customer2Id = cust2Res.body.data.customerId as string;
    const crmRecord2 = env.erpStore.customers.find((c) => c.customerId === customer2Id)!;
    crmRecord2.whatsapp = '';
    crmRecord2.country = '';
    crmRecord2.wardNo = '';

    // 1. Search endpoint returns all required auto-fill fields & NEVER returns aadhaarEncrypted, raw Aadhaar, or raw PAN
    const searchRes = await apiJson(
      baseUrl,
      'GET',
      `/api/annapurna/customers/search?q=${encodeURIComponent(customer1Id)}`,
      undefined,
      staff.cookies
    );
    assert.equal(searchRes.status, 200);
    assert.equal(searchRes.body.data.length, 1);
    const item1 = searchRes.body.data[0];
    assert.equal(item1.customerId, customer1Id);
    assert.equal(item1.whatsapp, '9830998877');
    assert.equal(item1.panMasked, 'ABCDE****F');
    assert.equal(item1.aadhaarMasked, 'XXXX XXXX 1234');
    assert.equal(item1.aadhaarLast4, '1234');
    assert.equal(item1.country, 'India');
    assert.equal(item1.areaType, 'Urban');
    assert.equal(item1.blockMunicipalityId, urbanBlock!.id);
    assert.equal(item1.blockMunicipality, urbanBlock!.name);
    assert.equal(item1.wardId, createdWard!.wardId);
    assert.equal(item1.wardNo, expectedWardNo);
    assert.equal('aadhaarEncrypted' in item1, false);
    assert.equal('panNumber' in item1, false);

    const searchJson = JSON.stringify(searchRes.body);
    assert.equal(searchJson.includes(rawAadhaar), false);
    assert.equal(searchJson.includes(rawPan), false);
    assert.equal(searchJson.includes('aadhaarEncrypted'), false);

    const search2Res = await apiJson(
      baseUrl,
      'GET',
      `/api/annapurna/customers/search?q=${encodeURIComponent(customer2Id)}`,
      undefined,
      staff.cookies
    );
    assert.equal(search2Res.status, 200);
    const item2 = search2Res.body.data[0];
    assert.equal(item2.whatsapp, '');
    assert.equal(item2.panMasked, '');
    assert.equal(item2.aadhaarMasked, '');
    assert.equal(item2.country, '');
    assert.equal(item2.wardNo, '');

    // 2. Create Annapurna case with case-only edits (same-as-mobile whatsapp, modified village/ward/country)
    const createCaseRes = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId: customer1Id,
        beneficiaryName: 'Nadia Begum',
        guardianName: 'Rashid Mondal',
        mobile: '9830112233',
        whatsapp: '9830112233',
        whatsappSameAsMobile: true,
        village: 'Case-Only Village Override',
        areaType: 'Urban',
        blockMunicipalityId: urbanBlock!.id,
        blockMunicipality: urbanBlock!.name,
        wardId: createdWard!.wardId,
        wardNo: expectedWardNo,
        district: 'Murshidabad',
        pinCode: '742406',
        country: 'India (Case Override)',
        serviceCharge: 120,
        govtFee: 0,
        rationCardCategory: 'AAY',
        rationCardNumber: 'AAY-778899',
        aadhaarLast4: '1234',
      },
      staff.cookies
    );
    assert.equal(createCaseRes.status, 201);
    const createdCase = createCaseRes.body.data;
    assert.ok(createdCase.customerSnapshot);
    assert.equal(createdCase.customerSnapshot.temporaryApplicationId, createdCase.caseId);
    assert.equal(createdCase.customerSnapshot.customerId, customer1Id);
    assert.equal(createdCase.customerSnapshot.whatsapp, '9830998877');
    assert.equal(createdCase.customerSnapshot.aadhaarMasked, 'XXXX XXXX 1234');
    assert.equal(createdCase.customerSnapshot.panMasked, 'ABCDE****F');
    assert.equal(createdCase.customerSnapshot.country, 'India');
    assert.equal(createdCase.customerSnapshot.wardId, createdWard!.wardId);
    assert.equal(createdCase.customerSnapshot.wardNo, expectedWardNo);
    assert.ok(createdCase.customerSnapshot.snapshotAt);

    // Case-level edited values stayed on case only and did NOT mutate CRM customer
    assert.equal(createdCase.village, 'Case-Only Village Override');
    assert.equal(createdCase.country, 'India (Case Override)');
    assert.equal(createdCase.whatsapp, '9830112233');
    assert.equal(createdCase.whatsappSameAsMobile, true);
    assert.equal(crmRecord1.village, 'Ward 7 Station Road');
    assert.equal(crmRecord1.country, 'India');
    assert.equal(crmRecord1.whatsapp, '9830998877');

    // Case API response never exposes full Aadhaar, full PAN, or aadhaarEncrypted
    const createCaseJson = JSON.stringify(createCaseRes.body);
    assert.equal(createCaseJson.includes(rawAadhaar), false);
    assert.equal(createCaseJson.includes(rawPan), false);
    assert.equal(createCaseJson.includes('aadhaarEncrypted'), false);

    // 3. Editing the case never writes back to CRM customer and never mutates snapshot
    const patchCaseRes = await apiJson(
      baseUrl,
      'PATCH',
      `/api/annapurna/cases/${createdCase.caseId}`,
      {
        village: 'Updated Case Village Only',
        wardNo: 'Ward 09 Case Edit',
        country: 'West Bengal Case Edit',
      },
      staff.cookies
    );
    assert.equal(patchCaseRes.status, 200);
    assert.equal(patchCaseRes.body.data.village, 'Updated Case Village Only');
    assert.equal(patchCaseRes.body.data.wardNo, 'Ward 09 Case Edit');
    assert.equal(crmRecord1.village, 'Ward 7 Station Road');
    assert.equal(crmRecord1.wardNo, expectedWardNo);
    assert.equal(crmRecord1.country, 'India');
    assert.equal(patchCaseRes.body.data.customerSnapshot.village, 'Ward 7 Station Road');

    // 4. Subsequent CRM customer update must NOT alter existing case customerSnapshot
    const crmPatchRes = await apiJson(
      baseUrl,
      'PUT',
      `/api/erp/customers/${customer1Id}`,
      {
        fullName: 'Nadia Begum CRM Renamed',
        whatsapp: '9830000001',
        village: 'CRM New Address 2027',
        country: 'Bangladesh',
      },
      admin.cookies
    );
    assert.equal(crmPatchRes.status, 200);

    const refetchCaseRes = await apiJson(
      baseUrl,
      'GET',
      `/api/annapurna/cases?q=${encodeURIComponent(createdCase.caseId)}`,
      undefined,
      staff.cookies
    );
    assert.equal(refetchCaseRes.status, 200);
    const refetched = refetchCaseRes.body.data.find((c: any) => c.caseId === createdCase.caseId);
    assert.ok(refetched);
    assert.equal(refetched.customerSnapshot.fullName, 'Nadia Begum');
    assert.equal(refetched.customerSnapshot.whatsapp, '9830998877');
    assert.equal(refetched.customerSnapshot.village, 'Ward 7 Station Road');
    assert.equal(refetched.customerSnapshot.country, 'India');
    assert.equal(refetched.customerSnapshot.panMasked, 'ABCDE****F');
    const refetchJson = JSON.stringify(refetchCaseRes.body);
    assert.equal(refetchJson.includes(rawAadhaar), false);
    assert.equal(refetchJson.includes(rawPan), false);
    assert.equal(refetchJson.includes('aadhaarEncrypted'), false);

    // 5. Verify UI layout order, same-as-mobile, Urban Ward Master logic, and complete absence of consumerNo from UI & types
    const pageSrc = fs.readFileSync(
      path.join(process.cwd(), 'frontend/pages/csc/AnnapurnaYojanaPage.tsx'),
      'utf8'
    );
    const dossierSrc = fs.readFileSync(
      path.join(process.cwd(), 'frontend/components/annapurna/AnnapurnaCaseDossierModal.tsx'),
      'utf8'
    );
    const typesSrc = fs.readFileSync(path.join(process.cwd(), 'shared/annapurnaTypes.ts'), 'utf8');

    assert.equal(pageSrc.includes('consumerNo'), false);
    assert.equal(pageSrc.includes('Consumer Number'), false);
    assert.equal(dossierSrc.includes('consumerNo'), false);
    assert.equal(dossierSrc.includes('Consumer Number'), false);
    assert.equal(typesSrc.includes('consumerNo'), false);

    assert.ok(pageSrc.includes('Same as Mobile Number'));
    assert.ok(pageSrc.includes('useWardMaster'));
    const idxA = pageSrc.indexOf('A. Beneficiary Information');
    const idxB = pageSrc.indexOf('B. Service Charges');
    const idxC = pageSrc.indexOf('C. Ration Card');
    const idxCat = pageSrc.indexOf('Ration Card Category *');
    const idxRcNum = pageSrc.indexOf('Ration Card Number');
    assert.ok(idxA > 0 && idxB > idxA && idxC > idxB);
    assert.ok(idxCat > idxC && idxRcNum > idxCat);
  } finally {
    await new Promise<void>((r) => env.server.close(() => r()));
  }
});

test('Annapurna Merged WCD / Social Welfare Mail Department, Legacy Mapping, Inline Mail Service & Firestore Reference Metadata', async () => {
  const {
    MERGED_WCD_SWM_DEPT_CODE,
    MERGED_WCD_SWM_DEPT_NAME,
    createDefaultAnnapurnaDepartments,
    mergeWcdAndSocialWelfareDepartments,
  } = await import('../shared/annapurnaTypes.js');

  // 1. Default departments contain ONLY the single combined option
  const defaultDepts = createDefaultAnnapurnaDepartments();
  const matchingDefaults = defaultDepts.filter(
    (d) =>
      d.code === MERGED_WCD_SWM_DEPT_CODE ||
      d.code === 'WCD' ||
      d.code === 'SOCIAL_WELFARE_MAIL' ||
      d.name === 'Women & Child Development' ||
      d.name === 'Social Welfare Mail' ||
      d.name === MERGED_WCD_SWM_DEPT_NAME
  );
  assert.equal(matchingDefaults.length, 1);
  assert.equal(matchingDefaults[0].code, MERGED_WCD_SWM_DEPT_CODE);
  assert.equal(matchingDefaults[0].name, MERGED_WCD_SWM_DEPT_NAME);

  // 2. Legacy settings migration merges separate WCD & SOCIAL_WELFARE_MAIL cleanly + preserves legacy cases
  const env = buildTestEnvironment();
  env.annapurnaStore.hydrateSnapshot({
    cases: [
      {
        id: 1,
        caseId: 'ANN-2025-26-000501',
        beneficiaryName: 'Legacy WCD Case',
        guardianName: 'Guardian One',
        mobile: '9830101010',
        rationCardNumber: 'PHH-WCD-1',
        rationCardCategory: 'PHH',
        familyMembersCount: 1,
        village: 'Domkal',
        blockMunicipality: 'Domkal',
        district: 'Murshidabad',
        pinCode: '742406',
        entitlementKgPerMonth: 0,
        monthlySubsidyAmount: 0,
        serviceCharge: null,
        govtFee: null,
        totalFee: 0,
        paidAmount: 0,
        portalClaimRefNo: 'LEGACY-WCD-501',
        portalClaimDepartmentCode: 'WCD',
        portalReferences: [{ scope: 'WCD', refNo: 'LEGACY-WCD-501' }],
        status: 'New Application',
        trancheHistory: [],
        documentsChecklist: [],
        createdBy: 'MC2627110001',
        createdByUid: 'uid-admin',
        createdAt: '2026-02-01T10:00:00.000Z',
        updatedAt: '2026-02-01T10:00:00.000Z',
        auditTrail: [],
      },
      {
        id: 2,
        caseId: 'ANN-2025-26-000502',
        beneficiaryName: 'Legacy SWM Case',
        guardianName: 'Guardian Two',
        mobile: '9830202020',
        rationCardNumber: 'AAY-SWM-2',
        rationCardCategory: 'AAY',
        familyMembersCount: 1,
        village: 'Domkal',
        blockMunicipality: 'Domkal',
        district: 'Murshidabad',
        pinCode: '742406',
        entitlementKgPerMonth: 0,
        monthlySubsidyAmount: 0,
        serviceCharge: null,
        govtFee: null,
        totalFee: 0,
        paidAmount: 0,
        portalClaimRefNo: 'LEGACY-SWM-502',
        portalClaimDepartmentCode: 'SOCIAL_WELFARE_MAIL',
        portalReferences: [{ scope: 'SOCIAL_WELFARE_MAIL', refNo: 'LEGACY-SWM-502' }],
        status: 'New Application',
        trancheHistory: [],
        documentsChecklist: [],
        createdBy: 'MC2627110001',
        createdByUid: 'uid-admin',
        createdAt: '2026-02-02T10:00:00.000Z',
        updatedAt: '2026-02-02T10:00:00.000Z',
        auditTrail: [],
      },
    ],
    caseCounter: 2,
    settings: {
      ...createDefaultAnnapurnaSettings(),
      wcdSocialWelfareMerged: undefined,
      departments: [
        {
          code: 'CMO',
          name: 'CMO',
          contactMethods: ['CMO Portal'],
          defaultFollowUpIntervalDays: 7,
          active: true,
          displayOrder: 1,
        },
        {
          code: 'WCD',
          name: 'Women & Child Development',
          contactMethods: ['Department Portal'],
          defaultFollowUpIntervalDays: 10,
          active: true,
          displayOrder: 2,
        },
        {
          code: 'SOCIAL_WELFARE_MAIL',
          name: 'Social Welfare Mail',
          contactMethods: ['Official Email', 'District Office Mail'],
          defaultFollowUpIntervalDays: 12,
          defaultRecipientEmail: 'sw-district@wb.gov.in',
          active: true,
          displayOrder: 3,
        },
      ],
    },
  });

  await new Promise<void>((r) => env.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(env.server.address() as AddressInfo).port}`;

  try {
    const admin = await performFourLayerLogin(
      baseUrl,
      env.securityStore,
      'MC2627110001',
      process.env.ADMIN_DEFAULT_PASSWORD || '8101352105'
    );
    const staffAcc = await createTestUser(baseUrl, admin.cookies, {
      role: 'STAFF',
      fullName: 'WCD Mail Staff',
      password: 'StaffWcdMail#2026',
    });
    const staff = await performFourLayerLogin(
      baseUrl,
      env.securityStore,
      staffAcc.userId,
      'StaffWcdMail#2026'
    );

    // Settings GET merges WCD & SOCIAL_WELFARE_MAIL into one combined entry and retains defaultRecipientEmail
    const settingsRes = await apiJson(baseUrl, 'GET', '/api/annapurna/settings', undefined, admin.cookies);
    assert.equal(settingsRes.status, 200);
    const depts: any[] = settingsRes.body.data.settings.departments;
    assert.equal(depts.some((d) => d.code === 'WCD'), false);
    assert.equal(depts.some((d) => d.code === 'SOCIAL_WELFARE_MAIL'), false);
    const mergedDept = depts.find((d) => d.code === MERGED_WCD_SWM_DEPT_CODE);
    assert.ok(mergedDept);
    assert.equal(mergedDept.name, MERGED_WCD_SWM_DEPT_NAME);
    assert.equal(mergedDept.defaultRecipientEmail, 'sw-district@wb.gov.in');
    assert.equal(settingsRes.body.data.settings.wcdSocialWelfareMerged, true);

    // Legacy filter compatibility: searching by old or new name matches both legacy cases
    const searchOldWcd = await apiJson(
      baseUrl,
      'GET',
      `/api/annapurna/cases?q=${encodeURIComponent('Women & Child Development')}`,
      undefined,
      staff.cookies
    );
    assert.equal(searchOldWcd.status, 200);
    assert.equal(searchOldWcd.body.data.length, 2);

    const searchOldSwm = await apiJson(
      baseUrl,
      'GET',
      `/api/annapurna/cases?q=${encodeURIComponent('Social Welfare Mail')}`,
      undefined,
      staff.cookies
    );
    assert.equal(searchOldSwm.status, 200);
    assert.equal(searchOldSwm.body.data.length, 2);

    // Create customer for mail-enabled case creation
    const custRes = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Rina Bibi',
        fatherOrHusbandName: 'Karim Sk',
        mobile: '9830991122',
        village: 'Domkal',
        district: 'Murshidabad',
        pinCode: '742406',
      },
      staff.cookies
    );
    assert.equal(custRes.status, 201);
    const customerId = custRes.body.data.customerId;

    // Duplicate ref check still catches conflict between legacy WCD refNo and new merged WCD_SOCIAL_WELFARE_MAIL scope
    const dupLegacyRes = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId,
        rationCardCategory: 'PHH',
        portalReferences: [
          {
            scope: MERGED_WCD_SWM_DEPT_CODE,
            refNo: 'LEGACY-WCD-501',
            recipientEmail: 'sw-district@wb.gov.in',
            mailSubject: 'Duplicate ref check',
          },
        ],
      },
      staff.cookies
    );
    assert.equal(dupLegacyRes.status, 409);

    // Invalid recipient email rejected
    const badEmailLogRes = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/portal-mail/log',
      {
        scope: MERGED_WCD_SWM_DEPT_CODE,
        recipientEmail: 'not-an-email',
        mailSubject: 'Test',
        action: 'SEND',
      },
      staff.cookies
    );
    assert.equal(badEmailLogRes.status, 422);

    // Valid Send Mail log endpoint records status SENT, MAILTO method, and timestamp
    const mailLogRes = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/portal-mail/log',
      {
        scope: MERGED_WCD_SWM_DEPT_CODE,
        recipientEmail: 'sw-district@wb.gov.in',
        mailSubject: 'Annapurna Application Submission for Rina Bibi',
        refNo: 'WCD-MAIL-2026-01',
        beneficiaryName: 'Rina Bibi',
        action: 'SEND',
      },
      staff.cookies
    );
    assert.equal(mailLogRes.status, 200);
    assert.equal(mailLogRes.body.data.mailStatus, 'SENT');
    assert.equal(mailLogRes.body.data.mailDeliveryMethod, 'MAILTO');
    assert.ok(mailLogRes.body.data.mailSentAt);

    // Create case saving mail metadata in merged entry, alongside a non-mail CMO entry
    const caseRes = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId,
        rationCardCategory: 'PHH',
        portalReferences: [
          {
            scope: MERGED_WCD_SWM_DEPT_CODE,
            refNo: 'WCD-MAIL-2026-01',
            recipientEmail: 'sw-district@wb.gov.in',
            mailSubject: 'Annapurna Application Submission for Rina Bibi',
            mailStatus: mailLogRes.body.data.mailStatus,
            mailSentAt: mailLogRes.body.data.mailSentAt,
            mailLoggedBy: mailLogRes.body.data.mailLoggedBy,
            mailDeliveryMethod: mailLogRes.body.data.mailDeliveryMethod,
          },
          {
            scope: 'CMO',
            refNo: 'CMO-8899',
            // Should be stripped because CMO does not use inline mail service
            recipientEmail: 'ignored@example.com',
            mailSubject: 'Should not persist on CMO',
          },
        ],
      },
      staff.cookies
    );
    assert.equal(caseRes.status, 201);
    const created = caseRes.body.data;
    assert.equal(created.portalReferences.length, 2);
    assert.deepEqual(created.portalReferences[0], {
      scope: MERGED_WCD_SWM_DEPT_CODE,
      refNo: 'WCD-MAIL-2026-01',
      recipientEmail: 'sw-district@wb.gov.in',
      mailSubject: 'Annapurna Application Submission for Rina Bibi',
      mailStatus: 'SENT',
      mailSentAt: mailLogRes.body.data.mailSentAt,
      mailLoggedBy: mailLogRes.body.data.mailLoggedBy,
      mailDeliveryMethod: 'MAILTO',
    });
    assert.deepEqual(created.portalReferences[1], {
      scope: 'CMO',
      refNo: 'CMO-8899',
    });

    // Helper merge idempotency check
    const mergedTwice = mergeWcdAndSocialWelfareDepartments(depts);
    assert.equal(mergedTwice.changed, false);

    // UI contains conditional Inline Mail Sending Service, Send Mail / Log Mail, and WBSEDCL dropdown filter
    const pageSrc = fs.readFileSync(
      path.join(process.cwd(), 'frontend/pages/csc/AnnapurnaYojanaPage.tsx'),
      'utf8'
    );
    const dossierSrc = fs.readFileSync(
      path.join(process.cwd(), 'frontend/components/annapurna/AnnapurnaCaseDossierModal.tsx'),
      'utf8'
    );
    assert.ok(pageSrc.includes('Inline Mail Sending Service'));
    assert.ok(pageSrc.includes('Recipient Department Email'));
    assert.ok(pageSrc.includes('Mail Subject / Brief Summary'));
    assert.ok(pageSrc.includes('Reference No / Mail Ref ID'));
    assert.ok(pageSrc.includes('Send Mail'));
    assert.ok(pageSrc.includes('Log Mail'));
    assert.ok(pageSrc.includes('mailto:'));
    assert.ok(pageSrc.includes('filterSelectableAnnapurnaPortalDepartments'));
    assert.ok(dossierSrc.includes('filterSelectableAnnapurnaPortalDepartments'));
  } finally {
    await new Promise<void>((r) => env.server.close(() => r()));
  }
});

