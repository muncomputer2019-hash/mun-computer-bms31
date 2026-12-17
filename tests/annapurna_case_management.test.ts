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

test('Annapurna Section 4 & 5: WBSEDCL additive migration, Portal References repeater, duplicate checks, follow-up quick/custom/manual/holiday shift, and legacy cases', async () => {
  const env = buildTestEnvironment();
  // Seed legacy saved settings WITHOUT WBSEDCL and WITHOUT wbsedclDepartmentMigrated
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
      wbsedclDepartmentMigrated: undefined,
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

    // 1. WBSEDCL additive once-only migration preserves existing departments
    const settingsRes = await apiJson(baseUrl, 'GET', '/api/annapurna/settings', undefined, admin.cookies);
    assert.equal(settingsRes.status, 200);
    const depts: any[] = settingsRes.body.data.settings.departments;
    const cmoDept = depts.find((d) => d.code === 'CMO');
    const customDept = depts.find((d) => d.code === 'CUSTOM_DEPT');
    const wbsedclDept = depts.find((d) => d.code === 'WBSEDCL');
    assert.ok(cmoDept && cmoDept.name === 'CMO Custom Existing' && cmoDept.defaultFollowUpIntervalDays === 9);
    assert.ok(customDept && customDept.name === 'Custom Existing Dept');
    assert.ok(wbsedclDept && wbsedclDept.name === 'WBSEDCL' && wbsedclDept.active === true);
    assert.equal(settingsRes.body.data.settings.wbsedclDepartmentMigrated, true);

    // Verify migration runs once: if admin updates departments without WBSEDCL, GET /settings does not re-add it
    const withoutWbsedcl = depts.filter((d) => d.code !== 'WBSEDCL');
    const patchDeptsRes = await apiJson(
      baseUrl,
      'PATCH',
      '/api/annapurna/settings/departments',
      { departments: withoutWbsedcl },
      admin.cookies
    );
    assert.equal(patchDeptsRes.status, 200);
    const settingsAfterRemove = await apiJson(baseUrl, 'GET', '/api/annapurna/settings', undefined, admin.cookies);
    assert.equal(
      settingsAfterRemove.body.data.settings.departments.some((d: any) => d.code === 'WBSEDCL'),
      false
    );

    // Restore WBSEDCL for the remainder of the test
    await apiJson(
      baseUrl,
      'PATCH',
      '/api/annapurna/settings/departments',
      { departments: [...withoutWbsedcl, wbsedclDept] },
      admin.cookies
    );

    // 2. Old legacy cases still open and match search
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
    assert.equal(legacyListRes.body.data[0].portalReferences?.[0]?.consumerNo, 'LEGACY-CON-99');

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

    // 3. Reject refNo without scope and reject GEN/NONE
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
          { scope: 'wbsedcl', refNo: ' WBS-5678 ' },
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
      scope: 'WBSEDCL',
      refNo: 'WBS-5678',
    });
    // Legacy copy = LATEST valid row
    assert.equal(case1.portalClaimRefNo, 'WBS-5678');
    assert.equal(case1.portalClaimDepartmentCode, 'WBSEDCL');
    assert.equal(case1.followUpIntervalDays, quickButtonDays);
    assert.equal(case1.nextFollowUpDate, previewQuick.body.data.scheduledDate);

    // Search matches any row's refNo
    const searchRow1 = await apiJson(baseUrl, 'GET', '/api/annapurna/cases?q=CMO-1234', undefined, staff.cookies);
    assert.equal(searchRow1.status, 200);
    assert.ok(searchRow1.body.data.some((c: any) => c.caseId === case1.caseId));
    const searchRow2 = await apiJson(baseUrl, 'GET', '/api/annapurna/cases?q=WBS-5678', undefined, staff.cookies);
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

    // UI contains conditional Inline Mail Sending Service, Send Mail / Log Mail, and merged constant
    const pageSrc = fs.readFileSync(
      path.join(process.cwd(), 'frontend/pages/csc/AnnapurnaYojanaPage.tsx'),
      'utf8'
    );
    assert.ok(pageSrc.includes('Inline Mail Sending Service'));
    assert.ok(pageSrc.includes('Recipient Department Email'));
    assert.ok(pageSrc.includes('Mail Subject / Brief Summary'));
    assert.ok(pageSrc.includes('Reference No / Mail Ref ID'));
    assert.ok(pageSrc.includes('Send Mail'));
    assert.ok(pageSrc.includes('Log Mail'));
    assert.ok(pageSrc.includes('mailto:'));
  } finally {
    await new Promise<void>((r) => env.server.close(() => r()));
  }
});

test('Annapurna Follow-up Slot Booking: effective date shift, auto/manual reservation, shared capacity, PENDING_SLOT_ALLOCATION fallback, Admin/Manager alert, advanceBooking RBAC, atomicity & UI lock', async () => {
  const { formatIsoDateDdMmYyyy, buildFollowUpSlotKey } = await import(
    '../shared/appointmentHelpers.js'
  );
  const env = buildTestEnvironment();
  // Seed a simple deterministic schedule: Mon-Sat 10:00-11:00, 30 min slots (2 slots/day), 1 customer/slot, 2 daily capacity
  env.erpStore.appointmentSettings = {
    ...env.erpStore.appointmentSettings,
    workingDays: [1, 2, 3, 4, 5, 6],
    startTime: '10:00',
    endTime: '11:00',
    lunchBreakEnabled: false,
    slotDurationMinutes: 30,
    maxCustomersPerSlot: 1,
    dailyCapacity: 2,
    advanceBookingDays: 14,
  };
  env.annapurnaStore.settings.calendar = {
    ...env.annapurnaStore.settings.calendar,
    weeklySchedule: [1, 2, 3, 4, 5, 6].map((d) => ({
      dayOfWeek: d,
      isOpen: true,
      startTime: '10:00',
      endTime: '11:00',
      hasLunchBreak: false,
      lunchStartTime: '13:00',
      lunchEndTime: '14:00',
      isHalfDay: false,
    })),
    holidays: [],
  };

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
      fullName: 'Slot Staff Operator',
      password: 'StaffSlot#2026',
    });
    const staff = await performFourLayerLogin(
      baseUrl,
      env.securityStore,
      staffAcc.userId,
      'StaffSlot#2026'
    );
    const { seedLegacyTestUser } = await import('./testAuthHelper.js');
    const custPortalAcc = seedLegacyTestUser(env.securityStore, {
      role: 'CUSTOMER',
      fullName: 'Portal Viewer',
      password: 'CustomerSlot#2026',
    });
    const custPortal = await performFourLayerLogin(
      baseUrl,
      env.securityStore,
      custPortalAcc.userId,
      'CustomerSlot#2026'
    );

    const createCust = async (name: string, mobile: string) => {
      const r = await apiJson(
        baseUrl,
        'POST',
        '/api/erp/customers',
        {
          fullName: name,
          fatherOrHusbandName: 'Guardian',
          mobile,
          village: 'Domkal',
          district: 'Murshidabad',
          pinCode: '742406',
        },
        staff.cookies
      );
      assert.equal(r.status, 201);
      return r.body.data.customerId as string;
    };

    const custA = await createCust('Beneficiary Alpha', '9830111101');
    const custB = await createCust('Beneficiary Beta', '9830111102');
    const custC = await createCust('Beneficiary Gamma', '9830111103');
    const custD = await createCust('Beneficiary Delta', '9830111104');

    const todayIst = AnnapurnaCalendarEngine.getTodayIstDate();

    // 1. Resolve Sunday -> Monday effective working date first, then load slots for that resolved date
    let sundayDate = AnnapurnaCalendarEngine.addCalendarDays(todayIst, 1);
    while (new Date(`${sundayDate}T00:00:00Z`).getUTCDay() !== 0) {
      sundayDate = AnnapurnaCalendarEngine.addCalendarDays(sundayDate, 1);
    }
    const previewSunRes = await apiJson(
      baseUrl,
      'GET',
      `/api/annapurna/follow-ups/preview?manualDate=${sundayDate}`,
      undefined,
      staff.cookies
    );
    assert.equal(previewSunRes.status, 200);
    assert.equal(previewSunRes.body.data.originalComputedDate, sundayDate);
    assert.notEqual(previewSunRes.body.data.scheduledDate, sundayDate);
    assert.ok(previewSunRes.body.data.shiftReason?.includes('Sunday'));
    const workingDay1 = previewSunRes.body.data.scheduledDate as string;

    const slotsDay1Res = await apiJson(
      baseUrl,
      'GET',
      `/api/annapurna/slots?date=${workingDay1}&context=followup`,
      undefined,
      staff.cookies
    );
    assert.equal(slotsDay1Res.status, 200);
    assert.equal(slotsDay1Res.body.data.date, workingDay1);
    assert.equal(slotsDay1Res.body.data.advanceBookingDays, 14);
    assert.equal(slotsDay1Res.body.data.canOverrideAdvanceBooking, false);
    assert.equal(slotsDay1Res.body.data.slots.length, 2);
    assert.equal(slotsDay1Res.body.data.slots[0].slotStartTime, '10:00');
    assert.equal(slotsDay1Res.body.data.slots[0].bookedCount, 0);
    assert.equal(slotsDay1Res.body.data.slots[0].maxCustomersPerSlot, 1);

    // 2. Auto-Assign Mode on Case Creation -> creates ONE real Appointment, links on Case & Follow-up task
    const autoCaseRes = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId: custA,
        rationCardCategory: 'PHH',
        nextFollowUpDate: sundayDate, // intentionally pass Sunday to ensure server resolves effective date cleanly
        followUpSlotMode: 'AUTO',
        slotAutoSyncedAt: new Date().toISOString(),
      },
      staff.cookies
    );
    assert.equal(autoCaseRes.status, 201);
    const autoCase = autoCaseRes.body.data;
    assert.equal(autoCase.followUpDate, workingDay1);
    assert.equal(autoCase.scheduledDate, workingDay1);
    assert.equal(autoCase.nextFollowUpDate, workingDay1);
    assert.equal(autoCase.followUpSlotStatus, 'CONFIRMED');
    assert.equal(autoCase.followUpSlotId, buildFollowUpSlotKey(workingDay1, '10:00'));
    assert.equal(autoCase.followUpSlotLabel, '10:00 AM - 10:30 AM');
    assert.ok(autoCase.followUpAppointmentId);
    assert.ok(autoCase.slotAutoSyncedAt);
    assert.deepEqual(autoCase.linkedAppointmentIds, [autoCase.followUpAppointmentId]);

    const bookedAppt1 = env.erpStore.appointments.find(
      (a) => a.appointmentId === autoCase.followUpAppointmentId
    );
    assert.ok(bookedAppt1);
    assert.equal(bookedAppt1!.bookingSource, 'Admin Created Booking');
    assert.equal(bookedAppt1!.referenceNumber, autoCase.caseId);
    assert.equal(bookedAppt1!.mobile, '9830111101');
    assert.equal(bookedAppt1!.appointmentDate, workingDay1);
    assert.equal(bookedAppt1!.slotStartTime, '10:00');
    assert.equal(bookedAppt1!.status, 'Confirmed');

    const linkedFollowUp = env.annapurnaStore.followUps.find((f) => f.caseId === autoCase.caseId);
    assert.ok(linkedFollowUp);
    assert.equal(linkedFollowUp!.linkedAppointmentId, autoCase.followUpAppointmentId);
    assert.equal(linkedFollowUp!.status, 'Open');

    // 3. Shared capacity visible in Admin (/api/appointments/slots) and Annapurna (/api/annapurna/slots)
    const [adminSlotsCheck, annaSlotsCheck] = await Promise.all([
      apiJson(baseUrl, 'GET', `/api/appointments/slots?date=${workingDay1}`, undefined, admin.cookies),
      apiJson(baseUrl, 'GET', `/api/annapurna/slots?date=${workingDay1}&context=followup`, undefined, staff.cookies),
    ]);
    assert.equal(adminSlotsCheck.status, 200);
    assert.equal(annaSlotsCheck.status, 200);
    assert.equal(adminSlotsCheck.body.data.slots[0].bookedCount, 1);
    assert.equal(adminSlotsCheck.body.data.slots[0].status, 'BOOKED');
    assert.equal(annaSlotsCheck.body.data.slots[0].bookedCount, 1);
    assert.equal(annaSlotsCheck.body.data.slots[0].status, 'BOOKED');

    // 4. Manual slot selection of FULL slot (10:00) rejects 409 SLOT_UNAVAILABLE and creates NEITHER case NOR appointment
    const caseCountBeforeReject = env.annapurnaStore.cases.length;
    const apptCountBeforeReject = env.erpStore.appointments.length;
    const manualFullReject = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId: custB,
        rationCardCategory: 'PHH',
        nextFollowUpDate: workingDay1,
        followUpSlotMode: 'MANUAL',
        followUpSlotId: buildFollowUpSlotKey(workingDay1, '10:00'),
        followUpSlotStartTime: '10:00',
      },
      staff.cookies
    );
    assert.equal(manualFullReject.status, 409);
    assert.equal(manualFullReject.body.data.code, 'SLOT_UNAVAILABLE');
    assert.equal(env.annapurnaStore.cases.length, caseCountBeforeReject);
    assert.equal(env.erpStore.appointments.length, apptCountBeforeReject);

    // 5. Concurrent manual requests for the last remaining slot (10:30) -> exactly 1 succeeds, 1 rejects cleanly (atomicity)
    const [raceA, raceB] = await Promise.all([
      apiJson(
        baseUrl,
        'POST',
        '/api/annapurna/cases',
        {
          caseFormMode: 'CASE_MANAGEMENT',
          customerId: custB,
          rationCardCategory: 'AAY',
          nextFollowUpDate: workingDay1,
          followUpSlotMode: 'MANUAL',
          followUpSlotStartTime: '10:30',
        },
        staff.cookies
      ),
      apiJson(
        baseUrl,
        'POST',
        '/api/annapurna/cases',
        {
          caseFormMode: 'CASE_MANAGEMENT',
          customerId: custC,
          rationCardCategory: 'SPHH',
          nextFollowUpDate: workingDay1,
          followUpSlotMode: 'MANUAL',
          followUpSlotStartTime: '10:30',
        },
        staff.cookies
      ),
    ]);
    const raceStatuses = [raceA.status, raceB.status].sort((a, b) => a - b);
    assert.deepEqual(raceStatuses, [201, 409]);

    // 6. All slots full on workingDay1 -> Case is STILL created as PENDING_SLOT_ALLOCATION, NO appointment created, Admin/Manager notified
    const pendingFullRes = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId: custD,
        rationCardCategory: 'PHH',
        nextFollowUpDate: workingDay1,
        followUpSlotMode: 'AUTO',
      },
      staff.cookies
    );
    assert.equal(pendingFullRes.status, 201);
    const pendingCase = pendingFullRes.body.data;
    assert.equal(pendingCase.followUpDate, workingDay1);
    assert.equal(pendingCase.scheduledDate, workingDay1);
    assert.equal(pendingCase.followUpSlotStatus, 'PENDING_SLOT_ALLOCATION');
    assert.equal(pendingCase.followUpAppointmentId, null);
    assert.equal(pendingCase.followUpSlotId, null);
    assert.deepEqual(pendingCase.linkedAppointmentIds, []);

    const pendingFupTask = env.annapurnaStore.followUps.find((f) => f.caseId === pendingCase.caseId);
    assert.ok(pendingFupTask);
    assert.equal(pendingFupTask!.linkedAppointmentId, null);

    // Admin/Manager notification exists and Customer cannot see it
    const adminNotifs = await apiJson(baseUrl, 'GET', '/api/erp/notifications', undefined, admin.cookies);
    assert.equal(adminNotifs.status, 200);
    assert.ok(
      adminNotifs.body.data.some(
        (n: any) =>
          n.eventKey === 'ANNAPURNA_SLOT_PENDING_ALLOCATION' &&
          n.applicationNo === pendingCase.caseId &&
          n.customerId === 'ADMIN_MANAGER'
      )
    );
    const custNotifs = await apiJson(baseUrl, 'GET', '/api/erp/notifications', undefined, custPortal.cookies);
    assert.equal(custNotifs.status, 200);
    assert.equal(
      custNotifs.body.data.some((n: any) => n.eventKey === 'ANNAPURNA_SLOT_PENDING_ALLOCATION'),
      false
    );

    // 7. Admin frees a slot by increasing capacity via /api/appointments/settings; then Dossier "Allocate slot" converts PENDING_SLOT_ALLOCATION -> CONFIRMED
    const raiseCapRes = await apiJson(
      baseUrl,
      'PUT',
      '/api/appointments/settings',
      { maxCustomersPerSlot: 2, dailyCapacity: 4 },
      admin.cookies
    );
    assert.equal(raiseCapRes.status, 200);

    const allocateRes = await apiJson(
      baseUrl,
      'POST',
      `/api/annapurna/cases/${pendingCase.caseId}/appointments`,
      {
        appointmentDate: workingDay1,
        slotStartTime: '10:00',
        allocatePendingFollowUp: true,
        followUpId: pendingFupTask!.followUpId,
      },
      admin.cookies
    );
    assert.equal(allocateRes.status, 201);
    const allocatedAppt = allocateRes.body.data;

    const refreshedPendingRes = await apiJson(
      baseUrl,
      'GET',
      `/api/annapurna/cases?q=${encodeURIComponent(pendingCase.caseId)}`,
      undefined,
      admin.cookies
    );
    assert.equal(refreshedPendingRes.status, 200);
    const updatedPendingCase = refreshedPendingRes.body.data.find((c: any) => c.caseId === pendingCase.caseId);
    assert.equal(updatedPendingCase.followUpSlotStatus, 'CONFIRMED');
    assert.equal(updatedPendingCase.followUpAppointmentId, allocatedAppt.appointmentId);
    assert.equal(updatedPendingCase.followUpSlotId, buildFollowUpSlotKey(workingDay1, '10:00'));
    assert.equal(updatedPendingCase.followUpSlotLabel, '10:00 AM - 10:30 AM');
    assert.equal(pendingFupTask!.linkedAppointmentId, allocatedAppt.appointmentId);

    // 8. Advance Booking RBAC Permission Matrix: Staff blocked beyond 14 days unless granted 'advanceBooking'
    const farWorkingDate = AnnapurnaCalendarEngine.computeNextWorkingFollowUpDate(
      todayIst,
      25,
      env.erpStore.appointmentSettings,
      env.annapurnaStore.settings.calendar
    ).scheduledDate;

    const custAdv1 = await createCust('Advance Beneficiary One', '9830111105');
    const custAdv2 = await createCust('Advance Beneficiary Two', '9830111106');

    // Staff blocked on MANUAL beyond advanceBookingDays (403 ADVANCE_BOOKING_FORBIDDEN)
    const staffFarManualBlocked = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId: custAdv1,
        rationCardCategory: 'PHH',
        nextFollowUpDate: farWorkingDate,
        followUpSlotMode: 'MANUAL',
        followUpSlotStartTime: '10:00',
      },
      staff.cookies
    );
    assert.equal(staffFarManualBlocked.status, 403);
    assert.equal(staffFarManualBlocked.body.data.code, 'ADVANCE_BOOKING_FORBIDDEN');

    // Admin has advanceBooking by default -> missing reason fails 422, valid reason succeeds & logs ADVANCE_BOOKING_OVERRIDE
    const adminMissingReason = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId: custAdv1,
        rationCardCategory: 'PHH',
        nextFollowUpDate: farWorkingDate,
        followUpSlotMode: 'MANUAL',
        followUpSlotStartTime: '10:00',
      },
      admin.cookies
    );
    assert.equal(adminMissingReason.status, 422);

    const adminAdvOk = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId: custAdv1,
        rationCardCategory: 'PHH',
        nextFollowUpDate: farWorkingDate,
        followUpSlotMode: 'MANUAL',
        followUpSlotStartTime: '10:00',
        advanceBookingReason: 'Urgent camp review scheduled 25 days ahead',
      },
      admin.cookies
    );
    assert.equal(adminAdvOk.status, 201);
    assert.equal(adminAdvOk.body.data.followUpSlotStatus, 'CONFIRMED');
    assert.equal(adminAdvOk.body.data.advanceBookingOverrideUsed, true);
    assert.equal(
      adminAdvOk.body.data.advanceBookingReason,
      'Urgent camp review scheduled 25 days ahead'
    );
    const advAppt = env.erpStore.appointments.find(
      (a) => a.appointmentId === adminAdvOk.body.data.followUpAppointmentId
    );
    assert.ok(advAppt?.auditHistory.some((a) => a.action === 'ADVANCE_BOOKING_OVERRIDE'));

    // Grant STAFF 'advanceBooking' via matrix and verify Staff can now fetch advance slots & book with reason
    const currentSettings = await apiJson(baseUrl, 'GET', '/api/annapurna/settings', undefined, admin.cookies);
    const permRes = await apiJson(
      baseUrl,
      'PATCH',
      '/api/annapurna/settings/permissions',
      {
        permissionMatrix: {
          ...currentSettings.body.data.settings.permissionMatrix,
          advanceBooking: ['ADMIN', 'STAFF'],
        },
      },
      admin.cookies
    );
    assert.equal(permRes.status, 200);

    const staffAdvSlots = await apiJson(
      baseUrl,
      'GET',
      `/api/annapurna/slots?date=${farWorkingDate}&context=followup`,
      undefined,
      staff.cookies
    );
    assert.equal(staffAdvSlots.status, 200);
    assert.equal(staffAdvSlots.body.data.isBeyondAdvanceWindow, true);
    assert.equal(staffAdvSlots.body.data.canOverrideAdvanceBooking, true);
    assert.equal(staffAdvSlots.body.data.slots[0].status, 'AVAILABLE');
    assert.equal(staffAdvSlots.body.data.slots[1].status, 'AVAILABLE');

    const staffAdvCreate = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId: custAdv2,
        rationCardCategory: 'PHH',
        nextFollowUpDate: farWorkingDate,
        followUpSlotMode: 'AUTO',
        advanceBookingReason: 'Staff granted advance booking permission',
      },
      staff.cookies
    );
    assert.equal(staffAdvCreate.status, 201);
    assert.equal(staffAdvCreate.body.data.followUpSlotStatus, 'CONFIRMED');
    assert.equal(staffAdvCreate.body.data.followUpSlotId, buildFollowUpSlotKey(farWorkingDate, '10:00'));

    // 8b. Admin live edits schedule (endTime 10:30 removes 10:30 slot) -> stale manual 10:30 rejected 409 SLOT_UNAVAILABLE
    const shortenEndRes = await apiJson(
      baseUrl,
      'PUT',
      '/api/appointments/settings',
      { endTime: '10:30' },
      admin.cookies
    );
    assert.equal(shortenEndRes.status, 200);
    env.annapurnaStore.settings.calendar.weeklySchedule =
      env.annapurnaStore.settings.calendar.weeklySchedule.map((d) => ({ ...d, endTime: '10:30' }));

    const custAdv3 = await createCust('Advance Stale Beneficiary', '9830111108');
    const staleManualRes = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId: custAdv3,
        rationCardCategory: 'PHH',
        nextFollowUpDate: farWorkingDate,
        followUpSlotMode: 'MANUAL',
        followUpSlotId: buildFollowUpSlotKey(farWorkingDate, '10:30'),
        followUpSlotStartTime: '10:30',
        advanceBookingReason: 'Testing removed slot rejection',
      },
      staff.cookies
    );
    assert.equal(staleManualRes.status, 409);
    assert.equal(staleManualRes.body.data.code, 'SLOT_UNAVAILABLE');

    // 9. Atomicity on unexpected persistence failure: neither case nor appointment saved
    await apiJson(
      baseUrl,
      'PUT',
      '/api/appointments/settings',
      { endTime: '11:00', maxCustomersPerSlot: 5, dailyCapacity: 10 },
      admin.cookies
    );
    env.annapurnaStore.settings.calendar.weeklySchedule =
      env.annapurnaStore.settings.calendar.weeklySchedule.map((d) => ({ ...d, endTime: '11:00' }));

    const casesLenBeforeFail = env.annapurnaStore.cases.length;
    const apptsLenBeforeFail = env.erpStore.appointments.length;
    const fupsLenBeforeFail = env.annapurnaStore.followUps.length;
    const origAllocateNext = env.phase03Store.docSequence.allocateNext.bind(env.phase03Store.docSequence);
    env.phase03Store.docSequence.allocateNext = async (docType: any, prefix: any) => {
      if (docType === 'APPOINTMENT') {
        throw new Error('Simulated atomic appointment allocation failure');
      }
      return origAllocateNext(docType, prefix);
    };
    const custFail = await createCust('Rollback Beneficiary', '9830111107');
    const atomicFailRes = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId: custFail,
        rationCardCategory: 'PHH',
        nextFollowUpDate: farWorkingDate,
        followUpSlotMode: 'AUTO',
        advanceBookingReason: 'Testing rollback',
      },
      admin.cookies
    );
    env.phase03Store.docSequence.allocateNext = origAllocateNext;
    assert.equal(atomicFailRes.status, 503);
    assert.equal(env.annapurnaStore.cases.length, casesLenBeforeFail);
    assert.equal(env.erpStore.appointments.length, apptsLenBeforeFail);
    assert.equal(env.annapurnaStore.followUps.length, fupsLenBeforeFail);

    // 10. UI & Dossier Lock + Live Sync Verification (zero raw onSnapshot listeners, exact strings/order)
    const pageSrc = fs.readFileSync(
      path.join(process.cwd(), 'frontend/pages/csc/AnnapurnaYojanaPage.tsx'),
      'utf8'
    );
    const dossierSrc = fs.readFileSync(
      path.join(process.cwd(), 'frontend/components/annapurna/AnnapurnaCaseDossierModal.tsx'),
      'utf8'
    );
    const noteText =
      'Date follows calendar rules: Sunday or holiday moves to the next working day, with the reason shown.';
    const idxNote = pageSrc.indexOf(noteText);
    const idxDropdown = pageSrc.indexOf('Follow-up Slot Booking');
    const idxCancelBtn = pageSrc.indexOf('Create Case &amp; Sync Snapshot');
    assert.ok(idxNote > 0 && idxDropdown > idxNote && idxCancelBtn > idxDropdown);
    assert.ok(pageSrc.includes('Auto-Assign Next Available Slot'));
    assert.ok(pageSrc.includes('updated just now'));
    assert.ok(pageSrc.includes('Slot timing/availability updated automatically'));
    assert.ok(pageSrc.includes('Use next available slot'));
    assert.ok(pageSrc.includes('No slot available'));
    assert.ok(pageSrc.includes('subscribeApiResource'));
    assert.ok(pageSrc.includes('API_SYNC_TOPICS.appointments'));
    assert.ok(pageSrc.includes('API_SYNC_TOPICS.annapurna'));
    assert.ok(pageSrc.includes('API_SYNC_TOPICS.masterSettings'));
    assert.equal(pageSrc.includes('onSnapshot'), false);
    assert.ok(dossierSrc.includes('Next Follow-up Date (Reminder)'));
    assert.ok(dossierSrc.includes('Follow-up Appointment / Slot Booking'));
    assert.ok(dossierSrc.includes('Allocate slot'));
    assert.ok(dossierSrc.includes('Pending Slot Allocation'));
    assert.ok(formatIsoDateDdMmYyyy(workingDay1).includes('/'));
  } finally {
    await new Promise<void>((r) => env.server.close(() => r()));
  }
});

test('Annapurna Slot Booking: interval buttons (7/14/16/30/35/45), Manager advanceBooking RBAC, holiday/capacity block with override, idempotent double-click, snapshot immutability, Admin/Public/My visibility, old cases & modal lock', async () => {
  const { seedLegacyTestUser } = await import('./testAuthHelper.js');
  const env = buildTestEnvironment();
  // Seed legacy pre-slot-feature case to verify old cases still work cleanly
  env.annapurnaStore.hydrateSnapshot({
    cases: [
      {
        id: 1,
        caseId: 'ANN-2025-26-000123',
        beneficiaryName: 'Old Legacy Case',
        guardianName: 'Guardian Legacy',
        mobile: '9830100100',
        rationCardNumber: 'PHH-LEGACY-123',
        rationCardCategory: 'PHH',
        familyMembersCount: 2,
        village: 'Domkal',
        blockMunicipality: 'Domkal',
        district: 'Murshidabad',
        pinCode: '742406',
        entitlementKgPerMonth: 0,
        monthlySubsidyAmount: 0,
        serviceCharge: 50,
        govtFee: 0,
        totalFee: 50,
        paidAmount: 50,
        nextFollowUpDate: '2026-03-10',
        status: 'New Application',
        trancheHistory: [],
        documentsChecklist: [],
        createdBy: 'MC2627110001',
        createdByUid: 'uid-admin',
        createdAt: '2026-02-15T08:00:00.000Z',
        updatedAt: '2026-02-15T08:00:00.000Z',
        auditTrail: [],
      },
    ],
    caseCounter: 1,
    settings: createDefaultAnnapurnaSettings(),
  });
  env.erpStore.appointmentSettings = {
    ...env.erpStore.appointmentSettings,
    workingDays: [1, 2, 3, 4, 5, 6],
    startTime: '10:00',
    endTime: '11:00',
    lunchBreakEnabled: false,
    slotDurationMinutes: 30,
    maxCustomersPerSlot: 2,
    dailyCapacity: 4,
    advanceBookingDays: 14,
  };
  env.annapurnaStore.settings.calendar = {
    ...env.annapurnaStore.settings.calendar,
    weeklySchedule: [1, 2, 3, 4, 5, 6].map((d) => ({
      dayOfWeek: d,
      isOpen: true,
      startTime: '10:00',
      endTime: '11:00',
      hasLunchBreak: false,
      lunchStartTime: '13:00',
      lunchEndTime: '14:00',
      isHalfDay: false,
    })),
    holidays: [],
  };

  await new Promise<void>((r) => env.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(env.server.address() as AddressInfo).port}`;

  try {
    const admin = await performFourLayerLogin(
      baseUrl,
      env.securityStore,
      'MC2627110001',
      process.env.ADMIN_DEFAULT_PASSWORD || '8101352105'
    );
    const managerAcc = await createTestUser(baseUrl, admin.cookies, {
      role: 'MANAGER',
      fullName: 'Slot Manager User',
      password: 'ManagerSlot#2026',
    });
    const manager = await performFourLayerLogin(
      baseUrl,
      env.securityStore,
      managerAcc.userId,
      'ManagerSlot#2026'
    );

    // 1. Old legacy case still works cleanly in list and status history/dossier endpoints
    const oldCasesList = await apiJson(
      baseUrl,
      'GET',
      '/api/annapurna/cases?q=ANN-2025-26-000123',
      undefined,
      admin.cookies
    );
    assert.equal(oldCasesList.status, 200);
    assert.equal(oldCasesList.body.data.length, 1);
    assert.equal(oldCasesList.body.data[0].caseId, 'ANN-2025-26-000123');
    assert.equal(oldCasesList.body.data[0].followUpAppointmentId ?? null, null);

    // 2. All interval buttons (7, 14, 16, 30, 35, 45) & custom days (e.g. 9) resolve effective date first & load slots
    for (const days of [7, 14, 16, 30, 35, 45, 9]) {
      const prev = await apiJson(
        baseUrl,
        'GET',
        `/api/annapurna/follow-ups/preview?intervalDays=${days}`,
        undefined,
        admin.cookies
      );
      assert.equal(prev.status, 200);
      assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(prev.body.data.scheduledDate));
      const sl = await apiJson(
        baseUrl,
        'GET',
        `/api/annapurna/slots?date=${prev.body.data.scheduledDate}&context=followup`,
        undefined,
        admin.cookies
      );
      assert.equal(sl.status, 200);
      assert.equal(sl.body.data.date, prev.body.data.scheduledDate);
      assert.ok(sl.body.data.slots.length >= 2);
      assert.equal(sl.body.data.slots[0].label, '10:00 AM - 10:30 AM');
    }

    // Create a linked CRM customer + matching CUSTOMER portal account + a second unrelated customer
    const custLinkedRes = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Amina Khatun Portal',
        fatherOrHusbandName: 'Rahim Sk',
        mobile: '9830222201',
        village: 'Domkal',
        district: 'Murshidabad',
        pinCode: '742406',
      },
      admin.cookies
    );
    assert.equal(custLinkedRes.status, 201);
    const linkedCustomerId = custLinkedRes.body.data.customerId as string;

    const custOtherRes = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Other Confidential Citizen',
        fatherOrHusbandName: 'Other Guardian',
        mobile: '9830222299',
        village: 'Domkal',
        district: 'Murshidabad',
        pinCode: '742406',
      },
      admin.cookies
    );
    assert.equal(custOtherRes.status, 201);
    const otherCustomerId = custOtherRes.body.data.customerId as string;

    const portalCustAcc = seedLegacyTestUser(env.securityStore, {
      role: 'CUSTOMER',
      fullName: 'Amina Khatun Portal',
      mobile: '9830222201',
      customerId: linkedCustomerId,
      password: 'AminaPortal#2026',
    });
    const portalCust = await performFourLayerLogin(
      baseUrl,
      env.securityStore,
      portalCustAcc.userId,
      'AminaPortal#2026'
    );

    const todayIst = AnnapurnaCalendarEngine.getTodayIstDate();
    const nearDate = AnnapurnaCalendarEngine.computeNextWorkingFollowUpDate(
      todayIst,
      3,
      env.erpStore.appointmentSettings,
      env.annapurnaStore.settings.calendar
    ).scheduledDate;
    const farDate = AnnapurnaCalendarEngine.computeNextWorkingFollowUpDate(
      todayIst,
      20,
      env.erpStore.appointmentSettings,
      env.annapurnaStore.settings.calendar
    ).scheduledDate;

    // 3. Double-click idempotency: two submits with identical Idempotency-Key book ONCE
    const idempCookieHeader = Object.entries(admin.cookies)
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('; ');
    const createPayload = JSON.stringify({
      caseFormMode: 'CASE_MANAGEMENT',
      customerId: linkedCustomerId,
      rationCardCategory: 'PHH',
      remarks: 'CONFIDENTIAL OPERATOR INTERNAL NOTE DO NOT SHOW CUSTOMER',
      nextFollowUpDate: nearDate,
      followUpSlotMode: 'MANUAL',
      followUpSlotStartTime: '10:00',
    });
    const headers = {
      'Content-Type': 'application/json',
      Cookie: idempCookieHeader,
      'X-CSRF-Token': admin.cookies.mun_csrf,
      'Idempotency-Key': 'annapurna-double-click-key-1',
    };
    const [dc1Res, dc2Res] = await Promise.all([
      fetch(`${baseUrl}/api/annapurna/cases`, { method: 'POST', headers, body: createPayload }),
      fetch(`${baseUrl}/api/annapurna/cases`, { method: 'POST', headers, body: createPayload }),
    ]);
    const dc1Body = await dc1Res.json();
    const dc2Body = await dc2Res.json();
    const dcStatuses = [dc1Res.status, dc2Res.status].sort((a, b) => a - b);
    assert.deepEqual(dcStatuses, [200, 201]);
    assert.equal(dc1Body.data.caseId, dc2Body.data.caseId);
    assert.equal(dc1Body.data.followUpAppointmentId, dc2Body.data.followUpAppointmentId);
    assert.equal(
      env.erpStore.appointments.filter((a) => a.referenceNumber === dc1Body.data.caseId).length,
      1
    );

    const savedCaseId = dc1Body.data.caseId as string;
    const savedApptId = dc1Body.data.followUpAppointmentId as string;

    // Book another case for unrelated customer to confirm cross-customer isolation
    const otherCaseRes = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId: otherCustomerId,
        rationCardCategory: 'AAY',
        nextFollowUpDate: nearDate,
        followUpSlotMode: 'MANUAL',
        followUpSlotStartTime: '10:30',
      },
      admin.cookies
    );
    assert.equal(otherCaseRes.status, 201);

    // 4. Visibility checks: Admin register + Public capacity reduction + Customer My Appointments (no internal remarks, no other customers)
    const adminApptsRes = await apiJson(
      baseUrl,
      'GET',
      `/api/appointments?date=${nearDate}`,
      undefined,
      admin.cookies
    );
    assert.equal(adminApptsRes.status, 200);
    const regAppt = adminApptsRes.body.data.appointments.find(
      (a: any) => a.appointmentId === savedApptId
    );
    assert.ok(regAppt);
    assert.equal(regAppt.bookingSource, 'Admin Created Booking');
    assert.equal(regAppt.referenceNumber, savedCaseId);

    const publicSlotsRes = await apiJson(
      baseUrl,
      'GET',
      `/api/public/appointments/slots?date=${nearDate}`
    );
    assert.equal(publicSlotsRes.status, 200);
    assert.equal(publicSlotsRes.body.data.slots[0].bookedCount, 1);
    assert.equal(publicSlotsRes.body.data.slots[1].bookedCount, 1);
    assert.equal(publicSlotsRes.body.data.remainingCapacity, 2);

    const myApptsRes = await apiJson(
      baseUrl,
      'GET',
      '/api/appointments/my',
      undefined,
      portalCust.cookies
    );
    assert.equal(myApptsRes.status, 200);
    assert.equal(myApptsRes.body.data.appointments.length, 1);
    const myAppt = myApptsRes.body.data.appointments[0];
    assert.equal(myAppt.appointmentId, savedApptId);
    assert.equal(myAppt.appointmentDate, nearDate);
    assert.equal(myAppt.slotLabelDisplay, '10:00 AM - 10:30 AM');
    assert.equal(myAppt.status, 'Confirmed');
    assert.equal(myAppt.referenceNumber, savedCaseId);
    const myJson = JSON.stringify(myApptsRes.body);
    assert.equal(myJson.includes('CONFIDENTIAL OPERATOR INTERNAL NOTE DO NOT SHOW CUSTOMER'), false);
    assert.equal(myJson.includes('Other Confidential Citizen'), false);

    // 5. Manager blocked by default until Admin enables advanceBooking in permission matrix; Admin override still blocked on holiday / full capacity
    const mgrBlockedRes = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId: linkedCustomerId,
        rationCardCategory: 'PHH',
        duplicateOverride: true,
        duplicateOverrideReason: 'Manager beyond window check',
        nextFollowUpDate: farDate,
        followUpSlotMode: 'MANUAL',
        followUpSlotStartTime: '10:00',
        advanceBookingReason: 'Manager trying before enabled',
      },
      manager.cookies
    );
    assert.equal(mgrBlockedRes.status, 403);
    assert.equal(mgrBlockedRes.body.data.code, 'ADVANCE_BOOKING_FORBIDDEN');

    // Beyond-window day marked as FULL_DAY holiday STILL blocks even Admin with advanceBooking + reason
    const holidayFarDate = AnnapurnaCalendarEngine.addCalendarDays(farDate, 1);
    await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/calendar/holidays',
      {
        date: holidayFarDate,
        name: 'Beyond Window Closure',
        category: 'GOVERNMENT_HOLIDAY',
        closureType: 'FULL_DAY',
      },
      admin.cookies
    );
    const adminHolidayFarBlocked = await apiJson(
      baseUrl,
      'POST',
      `/api/annapurna/cases/${savedCaseId}/appointments`,
      {
        appointmentDate: holidayFarDate,
        slotStartTime: '10:00',
        advanceBookingReason: 'Override must never bypass holiday',
      },
      admin.cookies
    );
    assert.equal(adminHolidayFarBlocked.status, 422);

    // Enable MANAGER in permissionMatrix -> Manager can now book beyond window + full audit logged
    const curSettings = await apiJson(baseUrl, 'GET', '/api/annapurna/settings', undefined, admin.cookies);
    assert.deepEqual(curSettings.body.data.settings.permissionMatrix.advanceBooking, ['ADMIN']);
    const enableMgr = await apiJson(
      baseUrl,
      'PATCH',
      '/api/annapurna/settings/permissions',
      {
        permissionMatrix: {
          ...curSettings.body.data.settings.permissionMatrix,
          advanceBooking: ['ADMIN', 'MANAGER'],
        },
      },
      admin.cookies
    );
    assert.equal(enableMgr.status, 200);

    const mgrFarOk = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId: linkedCustomerId,
        rationCardCategory: 'PHH',
        duplicateOverride: true,
        duplicateOverrideReason: 'Manager beyond window enabled check',
        nextFollowUpDate: farDate,
        followUpSlotMode: 'MANUAL',
        followUpSlotStartTime: '10:00',
        advanceBookingReason: 'Manager enabled by Admin for district camp',
      },
      manager.cookies
    );
    assert.equal(mgrFarOk.status, 201);
    const mgrCase = mgrFarOk.body.data;
    const mgrAdvAudit = mgrCase.auditTrail.find((e: any) => e.action === 'ADVANCE_BOOKING_OVERRIDE');
    assert.ok(mgrAdvAudit);
    assert.equal(mgrAdvAudit.actorUserId, managerAcc.userId);
    assert.equal(mgrAdvAudit.actorRole, 'MANAGER');
    assert.equal(mgrAdvAudit.caseId, mgrCase.caseId);
    assert.equal(mgrAdvAudit.customerId, linkedCustomerId);
    assert.equal(mgrAdvAudit.date, farDate);
    assert.ok(String(mgrAdvAudit.slot).includes('10:00'));
    assert.equal(mgrAdvAudit.reason, 'Manager enabled by Admin for district camp');
    assert.equal(mgrAdvAudit.window, 14);

    // 6. Post-save Snapshot Immutability: Admin changes slotDurationMinutes/startTime/endTime and closes working day -> saved case & appointment stay untouched & active
    const updateSchedAfterSave = await apiJson(
      baseUrl,
      'PUT',
      '/api/appointments/settings',
      {
        startTime: '11:00',
        endTime: '12:00',
        slotDurationMinutes: 60,
        workingDays: [1],
      },
      admin.cookies
    );
    assert.equal(updateSchedAfterSave.status, 200);

    const refetchSavedAppt = env.erpStore.appointments.find((a) => a.appointmentId === savedApptId);
    assert.ok(refetchSavedAppt);
    assert.equal(refetchSavedAppt!.status, 'Confirmed');
    assert.equal(refetchSavedAppt!.appointmentDate, nearDate);
    assert.equal(refetchSavedAppt!.slotStartTime, '10:00');
    assert.equal(refetchSavedAppt!.slotLabelDisplay, '10:00 AM - 10:30 AM');

    const refetchSavedCase = await apiJson(
      baseUrl,
      'GET',
      `/api/annapurna/cases?q=${encodeURIComponent(savedCaseId)}`,
      undefined,
      admin.cookies
    );
    assert.equal(refetchSavedCase.status, 200);
    const persistedCase = refetchSavedCase.body.data.find((c: any) => c.caseId === savedCaseId);
    assert.equal(persistedCase.scheduledDate, nearDate);
    assert.equal(persistedCase.followUpSlotLabel, '10:00 AM - 10:30 AM');
    assert.equal(persistedCase.followUpSlotStatus, 'CONFIRMED');

    // 7. Strict Modal Lock Verification: all other sections & buttons untouched
    const pageSrc = fs.readFileSync(
      path.join(process.cwd(), 'frontend/pages/csc/AnnapurnaYojanaPage.tsx'),
      'utf8'
    );
    for (const lockedMarker of [
      'A. Beneficiary Information',
      'B. Service Charges',
      'C. Ration Card',
      'Application Status and Follow-up',
      '19. Initial Application Status *',
      '20. Next Follow-up Date',
      'Aadhaar and Remarks',
      'SMS Notification Consent Granted',
      'WhatsApp Notification Consent Granted',
      'Cancel',
      'Create Case &amp; Sync Snapshot',
      'Follow-up Slot Booking',
    ]) {
      assert.ok(pageSrc.includes(lockedMarker), `Missing locked marker: ${lockedMarker}`);
    }
  } finally {
    await new Promise<void>((r) => env.server.close(() => r()));
  }
});



