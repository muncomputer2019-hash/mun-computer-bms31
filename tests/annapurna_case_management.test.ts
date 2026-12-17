import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import test from 'node:test';
import { AnnapurnaCalendarEngine } from '../server/annapurnaCalendar.js';
import { AnnapurnaStore, getCurrentFinancialYearIst } from '../server/annapurnaStore.js';
import { createApp } from '../server/app.js';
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

test('Annapurna Ration Card Categories: supports PHH, AAY, SPHH, RKSY-I, RKSY-II, rejects GEN/None, filters, and audits PATCH updates', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { CASE_MANAGEMENT_RATION_CATEGORIES } = await import('../shared/annapurnaTypes.js');

  assert.deepEqual(CASE_MANAGEMENT_RATION_CATEGORIES, ['PHH', 'AAY', 'SPHH', 'RKSY-I', 'RKSY-II']);
  assert.equal((CASE_MANAGEMENT_RATION_CATEGORIES as string[]).includes('GEN'), false);
  assert.equal((CASE_MANAGEMENT_RATION_CATEGORIES as string[]).includes('None'), false);

  const pageSrc = fs.readFileSync(
    path.join(process.cwd(), 'frontend/pages/csc/AnnapurnaYojanaPage.tsx'),
    'utf8'
  );
  const modalSrc = fs.readFileSync(
    path.join(process.cwd(), 'frontend/components/annapurna/AnnapurnaCaseDossierModal.tsx'),
    'utf8'
  );
  assert.ok(pageSrc.includes('useState<CaseManagementRationCategory>'));
  assert.ok(pageSrc.includes('CASE_MANAGEMENT_RATION_CATEGORY_LABELS'));
  assert.ok(modalSrc.includes('CASE_MANAGEMENT_RATION_CATEGORIES'));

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

    const custRes = await apiJson(
      baseUrl,
      'POST',
      '/api/erp/customers',
      {
        fullName: 'Sufiya Khatun',
        fatherOrHusbandName: 'Karim Ali',
        mobile: '9830998877',
        village: 'Domkal',
        district: 'Murshidabad',
        pinCode: '742406',
      },
      admin.cookies
    );
    assert.equal(custRes.status, 201);
    const customerId = custRes.body.data.customerId;

    // Default when omitted in CASE_MANAGEMENT is PHH
    const defaultCatRes = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        caseFormMode: 'CASE_MANAGEMENT',
        customerId,
        rationCardNumber: 'DEF-WB-10001',
      },
      admin.cookies
    );
    assert.equal(defaultCatRes.status, 201);
    assert.equal(defaultCatRes.body.data.rationCardCategory, 'PHH');

    // Create cases for each new category (SPHH, RKSY-I, RKSY-II) and AAY
    const createdByCategory: Record<string, string> = {};
    for (const [idx, cat] of ['AAY', 'SPHH', 'RKSY-I', 'RKSY-II'].entries()) {
      const res = await apiJson(
        baseUrl,
        'POST',
        '/api/annapurna/cases',
        {
          caseFormMode: 'CASE_MANAGEMENT',
          customerId,
          rationCardCategory: cat,
          rationCardNumber: `${cat}-WB-900${idx}`,
          duplicateOverride: true,
          duplicateOverrideReason: `Testing category ${cat}`,
        },
        admin.cookies
      );
      assert.equal(res.status, 201, `Expected 201 for category ${cat}`);
      assert.equal(res.body.data.rationCardCategory, cat);
      createdByCategory[cat] = res.body.data.caseId;
    }

    // Filter by RKSY-I and SPHH via API
    const rksy1List = await apiJson(
      baseUrl,
      'GET',
      '/api/annapurna/cases?rationCardCategory=RKSY-I',
      undefined,
      admin.cookies
    );
    assert.equal(rksy1List.status, 200);
    assert.equal(rksy1List.body.data.length, 1);
    assert.equal(rksy1List.body.data[0].caseId, createdByCategory['RKSY-I']);

    // Reject GEN, None, Annapurna in CASE_MANAGEMENT create with updated 422 message
    for (const invalidCat of ['GEN', 'None', 'Annapurna', 'INVALID_CAT']) {
      const badRes = await apiJson(
        baseUrl,
        'POST',
        '/api/annapurna/cases',
        {
          caseFormMode: 'CASE_MANAGEMENT',
          customerId,
          rationCardCategory: invalidCat,
          rationCardNumber: `BAD-${invalidCat}-101`,
          duplicateOverride: true,
          duplicateOverrideReason: 'Negative validation test',
        },
        admin.cookies
      );
      assert.equal(badRes.status, 422, `Expected 422 for invalid category ${invalidCat}`);
      assert.equal(
        badRes.body.message,
        'Ration Card Category must be PHH, AAY, SPHH, RKSY-I, or RKSY-II.'
      );
    }

    // PATCH category update succeeds for RKSY-II -> SPHH and rejects GEN
    const patchBad = await apiJson(
      baseUrl,
      'PATCH',
      `/api/annapurna/cases/${createdByCategory['RKSY-II']}`,
      { rationCardCategory: 'GEN' },
      admin.cookies
    );
    assert.equal(patchBad.status, 422);
    assert.equal(
      patchBad.body.message,
      'Ration Card Category must be PHH, AAY, SPHH, RKSY-I, or RKSY-II.'
    );

    const patchGood = await apiJson(
      baseUrl,
      'PATCH',
      `/api/annapurna/cases/${createdByCategory['RKSY-II']}`,
      { rationCardCategory: 'SPHH' },
      admin.cookies
    );
    assert.equal(patchGood.status, 200);
    assert.equal(patchGood.body.data.rationCardCategory, 'SPHH');
    assert.ok(
      patchGood.body.data.auditTrail.some((a: any) => a.action === 'RATION_CARD_CATEGORY_UPDATED')
    );

    // Legacy Annapurna category preserved untouched if edited without changing category
    const legacyRes = await apiJson(
      baseUrl,
      'POST',
      '/api/annapurna/cases',
      {
        beneficiaryName: 'Legacy Beneficiary',
        mobile: '9830112299',
        rationCardNumber: 'LEG-ANN-0001',
        rationCardCategory: 'Annapurna',
      },
      admin.cookies
    );
    assert.equal(legacyRes.status, 201);
    assert.equal(legacyRes.body.data.rationCardCategory, 'Annapurna');

    const patchLegacyRemarks = await apiJson(
      baseUrl,
      'PATCH',
      `/api/annapurna/cases/${legacyRes.body.data.caseId}`,
      { rationCardCategory: 'Annapurna', remarks: 'Preserved legacy category' },
      admin.cookies
    );
    assert.equal(patchLegacyRemarks.status, 200);
    assert.equal(patchLegacyRemarks.body.data.rationCardCategory, 'Annapurna');
  } finally {
    await new Promise<void>((r) => env.server.close(() => r()));
  }
});
