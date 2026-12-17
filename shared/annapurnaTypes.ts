export type LegacyAnnapurnaCaseStatus =
  | 'Draft'
  | 'Submitted'
  | 'Document Verification'
  | 'Verified'
  | 'Approved'
  | 'Disbursed'
  | 'Completed'
  | 'On Hold'
  | 'Rejected';

export type CaseManagementAnnapurnaStatus =
  | 'New Application'
  | 'Under Process'
  | 'Under Further Verification'
  | 'Document Verification Pending'
  | 'Sent to Higher Authority'
  | 'Approved'
  | 'Rejected'
  | 'Payment Pending'
  | 'Payment Released'
  | 'Disposed / Closed';

export type AnnapurnaCaseStatus = LegacyAnnapurnaCaseStatus | CaseManagementAnnapurnaStatus;

export const CASE_MANAGEMENT_DEFAULT_STATUSES: CaseManagementAnnapurnaStatus[] = [
  'New Application',
  'Under Process',
  'Under Further Verification',
  'Document Verification Pending',
  'Sent to Higher Authority',
  'Approved',
  'Rejected',
  'Payment Pending',
  'Payment Released',
  'Disposed / Closed',
];

export const ALL_ANNAPURNA_CASE_STATUSES: AnnapurnaCaseStatus[] = [
  ...CASE_MANAGEMENT_DEFAULT_STATUSES,
  'Draft',
  'Submitted',
  'Document Verification',
  'Verified',
  'Disbursed',
  'Completed',
  'On Hold',
];

export const ALLOWED_ANNAPURNA_TRANSITIONS: Record<string, AnnapurnaCaseStatus[]> = {
  // Legacy transitions preserved for existing test suites
  Draft: ['Submitted', 'Document Verification', 'On Hold', 'Rejected'],
  Submitted: ['Document Verification', 'Verified', 'On Hold', 'Rejected'],
  'Document Verification': ['Verified', 'Approved', 'On Hold', 'Rejected'],
  Verified: ['Approved', 'On Hold', 'Rejected'],
  Approved: [
    'Payment Pending',
    'Payment Released',
    'Disposed / Closed',
    'Disbursed',
    'Completed',
    'On Hold',
    'Rejected',
  ],
  Disbursed: ['Disbursed', 'Completed', 'Disposed / Closed', 'On Hold'],
  'On Hold': ['Submitted', 'Document Verification', 'Verified', 'Approved', 'Rejected'],
  Completed: [],
  Rejected: [],
  // Case Management workflow transitions
  'New Application': [
    'Under Process',
    'Under Further Verification',
    'Document Verification Pending',
    'Sent to Higher Authority',
    'Approved',
    'Rejected',
    'Disposed / Closed',
  ],
  'Under Process': [
    'Under Further Verification',
    'Document Verification Pending',
    'Sent to Higher Authority',
    'Approved',
    'Rejected',
    'Payment Pending',
    'Disposed / Closed',
  ],
  'Under Further Verification': [
    'Under Process',
    'Document Verification Pending',
    'Sent to Higher Authority',
    'Approved',
    'Rejected',
    'Disposed / Closed',
  ],
  'Document Verification Pending': [
    'Under Process',
    'Under Further Verification',
    'Sent to Higher Authority',
    'Approved',
    'Rejected',
    'Disposed / Closed',
  ],
  'Sent to Higher Authority': [
    'Under Further Verification',
    'Document Verification Pending',
    'Approved',
    'Rejected',
    'Payment Pending',
    'Disposed / Closed',
  ],
  'Payment Pending': ['Payment Released', 'Disposed / Closed'],
  'Payment Released': ['Disposed / Closed'],
  'Disposed / Closed': [],
};

export const ADMIN_MANAGER_ONLY_ANNAPURNA_STATUSES = new Set<AnnapurnaCaseStatus>([
  'Approved',
  'Payment Released',
  'Disbursed',
  'Completed',
  'Disposed / Closed',
  'Rejected',
]);

export type RationCardCategory =
  | 'PHH'
  | 'AAY'
  | 'SPHH'
  | 'RKSY-I'
  | 'RKSY-II'
  | 'Annapurna'
  | 'BPL';

export type CaseManagementRationCategory =
  | 'PHH'
  | 'AAY'
  | 'SPHH'
  | 'RKSY-I'
  | 'RKSY-II';

export const CASE_MANAGEMENT_RATION_CATEGORIES: CaseManagementRationCategory[] = [
  'PHH',
  'AAY',
  'SPHH',
  'RKSY-I',
  'RKSY-II',
];

export const CASE_MANAGEMENT_RATION_CATEGORY_LABELS: Record<CaseManagementRationCategory, string> = {
  PHH: 'PHH (Priority Household)',
  AAY: 'AAY (Antyodaya Anna Yojana)',
  SPHH: 'SPHH (Special Priority Household)',
  'RKSY-I': 'RKSY-I (Rajya Khadya Suraksha Yojana I)',
  'RKSY-II': 'RKSY-II (Rajya Khadya Suraksha Yojana II)',
};

export const RATION_CARD_CATEGORIES: RationCardCategory[] = [
  'PHH',
  'AAY',
  'SPHH',
  'RKSY-I',
  'RKSY-II',
  'Annapurna',
  'BPL',
];

export type RationCardFieldMode = 'MANDATORY' | 'OPTIONAL' | 'HIDDEN';

export type AnnapurnaRoleKey = 'ADMIN' | 'MANAGER' | 'STAFF' | 'AUDITOR' | 'EMPLOYEE' | 'CUSTOMER';

export interface AnnapurnaDocumentCheckItem {
  key: string;
  label: string;
  required: boolean;
  verified: boolean;
  referenceNo?: string;
  verifiedBy?: string;
  verifiedAt?: string;
  note?: string;
}

export interface AnnapurnaTrancheRecord {
  trancheId: string;
  trancheNo: number;
  amount: number;
  entitlementKg?: number;
  installmentMonth: string;
  paymentMode: 'DBT' | 'Bank Transfer' | 'Cash' | 'Food Grain Voucher';
  referenceNo: string;
  disbursedBy: string;
  disbursedAt: string;
  remarks?: string;
}

export interface AnnapurnaCaseAuditEntry {
  auditId?: string;
  timestamp: string;
  actorUserId: string;
  actorRole: string;
  action: string;
  caseId?: string;
  fromStatus?: string;
  toStatus?: string;
  reason?: string;
  beforeValues?: Record<string, unknown> | null;
  afterValues?: Record<string, unknown> | null;
  note?: string;
  customerId?: string;
  date?: string;
  slot?: string;
  window?: number;
}

export interface AnnapurnaStatusHistoryEntry {
  id: string;
  oldStatus: string;
  newStatus: string;
  changedBy: string;
  changedByRole: string;
  timestamp: string;
  reason?: string;
  confirmed?: boolean;
}

export interface AnnapurnaRemarksHistoryEntry {
  id: string;
  previousRemarks: string;
  newRemarks: string;
  changedBy: string;
  changedByRole: string;
  timestamp: string;
}

export interface AnnapurnaCustomerSnapshot {
  temporaryApplicationId?: string;
  customerId: string;
  customerDocId: string;
  fullName: string;
  fatherOrHusbandName: string;
  mobile: string;
  whatsapp?: string;
  whatsappSameAsMobile?: boolean;
  aadhaarMasked?: string;
  panMasked?: string;
  village: string;
  areaType?: 'Rural' | 'Urban';
  blockMunicipalityId?: string;
  blockMunicipality: string;
  wardId?: string;
  wardNo?: string;
  district: string;
  pinCode: string;
  country?: string;
  smsConsent?: boolean;
  whatsappConsent?: boolean;
  customerUpdatedAt?: string;
  capturedAt: string;
  snapshotAt?: string;
}

export type AnnapurnaReferenceStatus =
  | 'Open'
  | 'In Progress'
  | 'Pending Response'
  | 'Re-appeal'
  | 'Closed';

export interface AnnapurnaReferenceHistoryEntry {
  timestamp: string;
  actorUserId: string;
  actorRole: string;
  oldStatus?: string;
  newStatus?: string;
  oldRemarks?: string;
  newRemarks?: string;
  note?: string;
}

export interface AnnapurnaCaseReference {
  referenceId: string;
  caseId: string;
  departmentCode: string;
  departmentName: string;
  otherOptionName?: string;
  contactMethod: string;
  referenceNumber: string;
  filingDate: string; // YYYY-MM-DD (IST)
  status: AnnapurnaReferenceStatus;
  remarks: string;
  followUpIntervalDays: number | null;
  nextFollowUpDate: string | null; // YYYY-MM-DD (IST working day)
  isReappeal?: boolean;
  parentReferenceId?: string | null;
  statusHistory: AnnapurnaReferenceHistoryEntry[];
  remarksHistory: AnnapurnaReferenceHistoryEntry[];
  isArchived?: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export type AnnapurnaFollowUpStatus = 'Open' | 'Completed' | 'Auto-Closed' | 'Rescheduled';

export type AnnapurnaFollowUpSlotStatus =
  | 'CONFIRMED'
  | 'PENDING_SLOT_ALLOCATION'
  | 'NOT_APPLICABLE'
  | 'CANCELLED';

export interface AnnapurnaFollowUpTask {
  followUpId: string;
  caseId: string;
  customerId?: string;
  beneficiaryName: string;
  mobile: string;
  referenceId?: string | null;
  departmentCode?: string;
  departmentName?: string;
  referenceNumber?: string;
  startingDate: string; // YYYY-MM-DD
  intervalDays: number;
  scheduledDate: string; // YYYY-MM-DD (shifted to working day)
  originalComputedDate: string; // YYYY-MM-DD before holiday shift
  shiftReason?: string | null;
  status: AnnapurnaFollowUpStatus;
  notes: string;
  linkedAppointmentId?: string | null;
  completedBy?: string | null;
  completedAt?: string | null;
  completionNotes?: string | null;
  rescheduleHistory?: Array<{
    fromDate: string;
    toDate: string;
    reason: string;
    changedBy: string;
    changedAt: string;
  }>;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface AnnapurnaDepartmentConfig {
  code: string;
  name: string;
  contactMethods: string[];
  defaultFollowUpIntervalDays: number | null;
  defaultRecipientEmail?: string;
  isOtherType?: boolean;
  otherSubOptions?: string[];
  active: boolean;
  archivedAt?: string | null;
  displayOrder: number;
  updatedBy?: string;
  updatedAt?: string;
}

export interface AnnapurnaStatusConfig {
  code: string;
  label: string;
  displayOrder: number;
  isDefault?: boolean;
  isTerminal?: boolean;
  isRejected?: boolean;
  allowsReappeal?: boolean;
  requiresConfirmation?: boolean;
  requiresApprovalPermission?: boolean;
  active: boolean;
  archivedAt?: string | null;
  updatedBy?: string;
  updatedAt?: string;
}

export interface AnnapurnaHalfDayRule {
  enabled: boolean;
  startTime: string; // 24h HH:mm e.g. '09:00'
  endTime: string; // 24h HH:mm e.g. '13:00'
  tiffinEnabled: boolean; // Friday default false
}

export type AnnapurnaHolidayCategory =
  | 'GOVERNMENT_HOLIDAY'
  | 'LOCAL_HOLIDAY'
  | 'SPECIAL_SHOP_CLOSURE'
  | 'SPECIAL_WORKING_DAY';

export interface AnnapurnaHolidayEntry {
  holidayId: string;
  date: string; // YYYY-MM-DD
  name: string;
  category: AnnapurnaHolidayCategory;
  closureType: 'FULL_DAY' | 'HALF_DAY';
  startTime?: string; // for SPECIAL_WORKING_DAY or HALF_DAY closure open window
  endTime?: string;
  tiffinEnabled?: boolean;
  active: boolean;
  archivedAt?: string | null;
  notes?: string;
  history: Array<{
    action: 'CREATED' | 'UPDATED' | 'ARCHIVED' | 'RESTORED';
    actorUserId: string;
    timestamp: string;
    note?: string;
  }>;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface AnnapurnaCalendarSettings {
  weeklyOffDays: number[]; // 0=Sun..6=Sat (default [0] Sunday off)
  halfDayRules: Record<number, AnnapurnaHalfDayRule>; // default { 5: { enabled: true, startTime: '09:00', endTime: '13:00', tiffinEnabled: false } }
  holidays: AnnapurnaHolidayEntry[];
  updatedAt: string;
  updatedBy: string;
}

export interface AnnapurnaPermissionMatrix {
  manageSettings: AnnapurnaRoleKey[];
  createCase: AnnapurnaRoleKey[];
  editCase: AnnapurnaRoleKey[];
  archiveCase: AnnapurnaRoleKey[];
  createReference: AnnapurnaRoleKey[];
  createFollowUp: AnnapurnaRoleKey[];
  approveStatus: AnnapurnaRoleKey[];
  duplicateOverride: AnnapurnaRoleKey[];
  viewFullRationCard: AnnapurnaRoleKey[];
  viewFamilyDetails: AnnapurnaRoleKey[];
  bookAppointment: AnnapurnaRoleKey[];
  advanceBooking?: AnnapurnaRoleKey[];
  viewAuditLogs: AnnapurnaRoleKey[];
}

export interface AnnapurnaPortalReference {
  scope: string;
  refNo: string;
  recipientEmail?: string;
  mailSubject?: string;
  mailStatus?: 'SENT' | 'LOGGED' | 'DRAFT';
  mailSentAt?: string;
  mailLoggedBy?: string;
  mailDeliveryMethod?: 'MAILTO' | 'EMAIL_SERVICE' | 'MANUAL_LOG';
}

export interface AnnapurnaModuleSettings {
  rationCardMode: RationCardFieldMode;
  defaultServiceCharge: number | null;
  defaultGovtFee: number | null;
  departments: AnnapurnaDepartmentConfig[];
  wbsedclDepartmentMigrated?: boolean;
  wbsedclRemovedFromDefaults?: boolean;
  wcdSocialWelfareMerged?: boolean;
  statuses: AnnapurnaStatusConfig[];
  calendar: AnnapurnaCalendarSettings;
  permissionMatrix: AnnapurnaPermissionMatrix;
  updatedAt: string;
  updatedBy: string;
}

export interface AnnapurnaCaseRecord {
  id: number;
  caseId: string; // ANN-YYYY-YY-NNNNNN (temporaryApplicationId)
  temporaryApplicationId?: string;
  financialYear?: string;
  beneficiaryName: string;
  guardianName: string;
  mobile: string;
  whatsapp?: string;
  whatsappSameAsMobile?: boolean;
  altMobile?: string;
  customerId?: string;
  customerDocId?: string;
  customerUid?: string;
  customerSnapshot?: AnnapurnaCustomerSnapshot;
  headOfFamilyName?: string;
  rationCardNumber: string;
  rationCardMasked?: string;
  rationCardRedacted?: boolean;
  rationCardCategory: RationCardCategory;
  aadhaarMasked?: string;
  aadhaarLast4?: string;
  panMasked?: string;
  familyMembersCount: number;
  headOfFamilyAge?: number;
  village: string;
  areaType?: 'Rural' | 'Urban';
  blockMunicipalityId?: string;
  blockMunicipality: string;
  wardId?: string;
  wardNo?: string;
  district: string;
  pinCode: string;
  country?: string;
  bankAccountMasked?: string;
  ifscCode?: string;
  schemeSubType?: 'Annapurna Anna Yojana' | 'Antyodaya Senior Support' | 'State Food Subsidy Assistance';
  entitlementKgPerMonth: number;
  monthlySubsidyAmount: number;
  serviceCharge: number | null;
  govtFee: number | null;
  totalFee: number;
  paidAmount: number;
  portalClaimRefNo?: string;
  portalClaimDepartmentCode?: string;
  portalReferences?: AnnapurnaPortalReference[];
  followUpIntervalDays?: number | null;
  nextFollowUpDate?: string | null;
  followUpDate?: string | null;
  scheduledDate?: string | null;
  followUpSlotId?: string | null;
  followUpSlotLabel?: string | null;
  followUpAppointmentId?: string | null;
  followUpSlotStatus?: AnnapurnaFollowUpSlotStatus;
  followUpOriginalComputedDate?: string | null;
  followUpShiftReason?: string | null;
  slotAutoSyncedAt?: string | null;
  advanceBookingOverrideUsed?: boolean;
  advanceBookingReason?: string | null;
  smsConsentGranted?: boolean;
  whatsappConsentGranted?: boolean;
  status: AnnapurnaCaseStatus;
  references?: AnnapurnaCaseReference[];
  statusHistory?: AnnapurnaStatusHistoryEntry[];
  remarksHistory?: AnnapurnaRemarksHistoryEntry[];
  linkedAppointmentIds?: string[];
  duplicateOverrideUsed?: boolean;
  duplicateOverrideReason?: string | null;
  duplicateMatchedCaseIds?: string[];
  trancheHistory: AnnapurnaTrancheRecord[];
  documentsChecklist: AnnapurnaDocumentCheckItem[];
  assignedStaffId?: string;
  createdBy: string;
  createdByUid: string;
  remarks?: string;
  rejectionReason?: string;
  holdReason?: string;
  isArchived?: boolean;
  archivedAt?: string | null;
  archivedBy?: string | null;
  archiveReason?: string | null;
  createdAt: string;
  updatedAt: string;
  auditTrail: AnnapurnaCaseAuditEntry[];
  // Dynamic UI fields computed at read time
  profileSyncAvailable?: boolean;
  profileDiffFields?: string[];
}

export const DEFAULT_ANNAPURNA_CHECKLIST: AnnapurnaDocumentCheckItem[] = [
  { key: 'ration_card', label: 'Valid Digital Ration Card', required: true, verified: false },
  { key: 'aadhaar_ekyc', label: 'Aadhaar e-KYC Verification (Last 4 Only)', required: true, verified: false },
  { key: 'age_proof', label: 'Eligibility & Identity Document Check', required: true, verified: false },
  { key: 'income_cert', label: 'Head of Family / Address Verification', required: false, verified: false },
  { key: 'bank_passbook', label: 'Supporting Portal Receipt / Acknowledgement', required: false, verified: false },
];

export function maskRationCardNumber(raw?: string | null): string {
  const clean = String(raw || '').trim();
  if (!clean) return '';
  if (clean.length <= 4) return clean;
  return `${'X'.repeat(Math.max(4, clean.length - 4))}${clean.slice(-4)}`;
}

export const MERGED_WCD_SWM_DEPT_CODE = 'WCD_SOCIAL_WELFARE_MAIL';
export const MERGED_WCD_SWM_DEPT_NAME = 'Women & Child Department / Social Welfare Mail';

export function isWcdSocialWelfareDepartment(value?: string | null): boolean {
  const clean = String(value || '').trim();
  if (!clean) return false;
  const upper = clean.toUpperCase();
  const normalizedCode = upper.replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  if (
    normalizedCode === 'WCD' ||
    normalizedCode === 'SOCIAL_WELFARE_MAIL' ||
    normalizedCode === MERGED_WCD_SWM_DEPT_CODE
  ) {
    return true;
  }
  const lower = clean.toLowerCase().replace(/\s+/g, ' ');
  return (
    lower === 'women & child development' ||
    lower === 'women and child development' ||
    lower === 'social welfare mail' ||
    lower === 'women & child department / social welfare mail' ||
    lower === 'women and child department / social welfare mail'
  );
}

export function isWbsedclDepartment(value?: string | null): boolean {
  const clean = String(value || '').trim();
  if (!clean) return false;
  const upper = clean.toUpperCase();
  const normalizedCode = upper.replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  if (normalizedCode === 'WBSEDCL') return true;
  const lower = clean.toLowerCase().replace(/\s+/g, ' ');
  return lower.includes('wbsedcl') || lower.includes('electricity office');
}

export function filterSelectableAnnapurnaPortalDepartments(
  departments: AnnapurnaDepartmentConfig[]
): AnnapurnaDepartmentConfig[] {
  const list = Array.isArray(departments) ? departments : [];
  return list.filter(
    (d) =>
      d &&
      d.active !== false &&
      !d.archivedAt &&
      !isWbsedclDepartment(d.code) &&
      !isWbsedclDepartment(d.name)
  );
}

export function normalizePortalDepartmentScope(scope?: string | null): string {
  const upper = String(scope || '').trim().toUpperCase();
  if (!upper) return '';
  if (isWcdSocialWelfareDepartment(upper)) {
    return MERGED_WCD_SWM_DEPT_CODE;
  }
  return upper;
}

export function formatPortalScopeLabel(
  scope?: string | null,
  departments?: AnnapurnaDepartmentConfig[]
): string {
  const raw = String(scope || '').trim();
  if (!raw) return 'CITIZEN_PORTAL';
  const upper = raw.toUpperCase();
  if (upper === 'CITIZEN_PORTAL') return 'Citizen Portal';
  if (isWcdSocialWelfareDepartment(raw)) {
    const configured = (departments || []).find(
      (d) => normalizePortalDepartmentScope(d.code) === MERGED_WCD_SWM_DEPT_CODE
    );
    return configured?.name || MERGED_WCD_SWM_DEPT_NAME;
  }
  const matched = (departments || []).find(
    (d) => String(d.code || '').trim().toUpperCase() === upper
  );
  return matched?.name || raw;
}

export function mergeWcdAndSocialWelfareDepartments(
  departments: AnnapurnaDepartmentConfig[],
  nowIso: string = new Date().toISOString()
): { departments: AnnapurnaDepartmentConfig[]; changed: boolean } {
  const list = Array.isArray(departments) ? departments : [];
  const matching = list.filter(
    (d) => isWcdSocialWelfareDepartment(d.code) || isWcdSocialWelfareDepartment(d.name)
  );
  if (matching.length === 0) {
    return { departments: [...list], changed: false };
  }

  const alreadySingleCanonical =
    matching.length === 1 &&
    String(matching[0].code || '').trim().toUpperCase() === MERGED_WCD_SWM_DEPT_CODE &&
    String(matching[0].name || '').trim() === MERGED_WCD_SWM_DEPT_NAME;

  if (alreadySingleCanonical) {
    return { departments: [...list], changed: false };
  }

  const contactMethods: string[] = [];
  const seenMethods = new Set<string>();
  for (const d of matching) {
    for (const m of d.contactMethods || []) {
      const cleanM = String(m || '').trim();
      if (cleanM && !seenMethods.has(cleanM.toLowerCase())) {
        seenMethods.add(cleanM.toLowerCase());
        contactMethods.push(cleanM);
      }
    }
  }
  for (const defM of [
    'Official Email',
    'Department Portal',
    'District Office Mail',
    'Block Office Submission',
  ]) {
    if (!seenMethods.has(defM.toLowerCase())) {
      seenMethods.add(defM.toLowerCase());
      contactMethods.push(defM);
    }
  }

  const existingCanonical = matching.find(
    (d) => String(d.code || '').trim().toUpperCase() === MERGED_WCD_SWM_DEPT_CODE
  );
  const firstInterval =
    matching.find(
      (d) =>
        d.defaultFollowUpIntervalDays !== null &&
        d.defaultFollowUpIntervalDays !== undefined
    )?.defaultFollowUpIntervalDays ?? 10;
  const firstEmail =
    matching.map((d) => String(d.defaultRecipientEmail || '').trim()).find(Boolean) || '';
  const anyActive = matching.some((d) => d.active !== false && !d.archivedAt);
  const minDisplayOrder = matching.reduce(
    (min, d) => Math.min(min, Number(d.displayOrder) || 999),
    999
  );

  const mergedEntry: AnnapurnaDepartmentConfig = {
    ...(existingCanonical || matching[0]),
    code: MERGED_WCD_SWM_DEPT_CODE,
    name: MERGED_WCD_SWM_DEPT_NAME,
    contactMethods,
    defaultFollowUpIntervalDays: firstInterval,
    ...(firstEmail ? { defaultRecipientEmail: firstEmail } : {}),
    active: anyActive,
    archivedAt: anyActive ? null : matching[0]?.archivedAt || nowIso,
    displayOrder: minDisplayOrder === 999 ? 5 : minDisplayOrder,
    updatedAt: nowIso,
  };

  let inserted = false;
  const nextList: AnnapurnaDepartmentConfig[] = [];
  for (const d of list) {
    if (isWcdSocialWelfareDepartment(d.code) || isWcdSocialWelfareDepartment(d.name)) {
      if (!inserted) {
        nextList.push(mergedEntry);
        inserted = true;
      }
    } else {
      nextList.push(d);
    }
  }

  return { departments: nextList, changed: true };
}

export function createDefaultAnnapurnaDepartments(): AnnapurnaDepartmentConfig[] {
  const now = '2026-04-01T00:00:00.000Z';
  return [
    {
      code: 'CMO',
      name: 'CMO',
      contactMethods: ['CMO Portal', 'Official Email', 'Physical Grievance'],
      defaultFollowUpIntervalDays: 7,
      active: true,
      displayOrder: 1,
      updatedAt: now,
    },
    {
      code: 'MLA',
      name: 'MLA',
      contactMethods: ['MLA Office Letter', 'In Person', 'Email'],
      defaultFollowUpIntervalDays: 7,
      active: true,
      displayOrder: 2,
      updatedAt: now,
    },
    {
      code: 'CPGRAMS',
      name: 'CPGRAMS',
      contactMethods: ['CPGRAMS Online Portal'],
      defaultFollowUpIntervalDays: 15,
      active: true,
      displayOrder: 3,
      updatedAt: now,
    },
    {
      code: 'RTI_FILE',
      name: 'RTI File',
      contactMethods: ['RTI Online Portal', 'Registered Post / Speed Post'],
      defaultFollowUpIntervalDays: 30,
      active: true,
      displayOrder: 4,
      updatedAt: now,
    },
    {
      code: MERGED_WCD_SWM_DEPT_CODE,
      name: MERGED_WCD_SWM_DEPT_NAME,
      contactMethods: [
        'Official Email',
        'Department Portal',
        'District Office Mail',
        'Block Office Submission',
      ],
      defaultFollowUpIntervalDays: 10,
      defaultRecipientEmail: '',
      active: true,
      displayOrder: 5,
      updatedAt: now,
    },
    {
      code: 'OTHER',
      name: 'Other',
      contactMethods: ['Admin Listed Channel', 'Official Portal', 'Written Application'],
      defaultFollowUpIntervalDays: 7,
      isOtherType: true,
      otherSubOptions: ['BDO Office Desk', 'SDO Office Desk', 'DM Grievance Cell', 'Food & Supplies Inspector'],
      active: true,
      displayOrder: 6,
      updatedAt: now,
    },
  ];
}

export function createDefaultAnnapurnaStatuses(): AnnapurnaStatusConfig[] {
  const now = '2026-04-01T00:00:00.000Z';
  return CASE_MANAGEMENT_DEFAULT_STATUSES.map((label, index) => ({
    code: label.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, ''),
    label,
    displayOrder: index + 1,
    isDefault: label === 'New Application',
    isTerminal: label === 'Disposed / Closed',
    isRejected: label === 'Rejected',
    allowsReappeal: label === 'Rejected',
    requiresConfirmation: label === 'Approved' || label === 'Payment Released',
    requiresApprovalPermission:
      label === 'Approved' || label === 'Payment Released' || label === 'Disposed / Closed' || label === 'Rejected',
    active: true,
    updatedAt: now,
  }));
}

export function createDefaultAnnapurnaSettings(): AnnapurnaModuleSettings {
  const now = '2026-04-01T00:00:00.000Z';
  return {
    rationCardMode: 'OPTIONAL',
    defaultServiceCharge: null,
    defaultGovtFee: null,
    departments: createDefaultAnnapurnaDepartments(),
    statuses: createDefaultAnnapurnaStatuses(),
    calendar: {
      weeklyOffDays: [0], // Sunday full-day off
      halfDayRules: {
        5: {
          enabled: true,
          startTime: '09:00',
          endTime: '13:00',
          tiffinEnabled: false,
        },
      },
      holidays: [],
      updatedAt: now,
      updatedBy: 'SYSTEM',
    },
    permissionMatrix: {
      manageSettings: ['ADMIN'],
      createCase: ['ADMIN', 'MANAGER', 'STAFF'],
      editCase: ['ADMIN', 'MANAGER', 'STAFF'],
      archiveCase: ['ADMIN', 'MANAGER'],
      createReference: ['ADMIN', 'MANAGER', 'STAFF'],
      createFollowUp: ['ADMIN', 'MANAGER', 'STAFF'],
      approveStatus: ['ADMIN', 'MANAGER'],
      duplicateOverride: ['ADMIN', 'MANAGER'],
      viewFullRationCard: ['ADMIN', 'MANAGER'],
      viewFamilyDetails: ['ADMIN', 'MANAGER', 'STAFF'],
      bookAppointment: ['ADMIN', 'MANAGER', 'STAFF'],
      advanceBooking: ['ADMIN', 'MANAGER'],
      viewAuditLogs: ['ADMIN', 'MANAGER', 'AUDITOR'],
    },
    updatedAt: now,
    updatedBy: 'SYSTEM',
  };
}
