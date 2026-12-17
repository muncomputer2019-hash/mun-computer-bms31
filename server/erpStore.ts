import crypto from 'node:crypto';
import {
  buildPrivateStorageFileUrl,
  isSafeCustomerPhotoUrl,
  isSafeStorageRelativePath,
} from '../shared/photoPolicy.js';
import {
  ApplicationAssignmentEvent,
  ApplicationDeliveryRecord,
  ApplicationDocumentRecord,
  ApplicationFollowUp,
  ApplicationNote,
  ApplicationReferenceEntry,
  AppointmentRecord,
  AppointmentSettings,
  CancellationRequestRecord,
  ConsentCategoryKey,
  CustomerConsentState,
  DynamicFormFieldDef,
  ErpActivityEntry,
  ErpApplication,
  ErpApplicationStatus,
  ErpCustomer,
  ErpExpenseRecord,
  ErpExportLog,
  ErpFeedbackRecord,
  ErpIncomeRecord,
  ErpNotificationDispatch,
  ErpPaymentRecord,
  ErpRefundRecord,
  ErpService,
  PaymentCorrectionRecord,
  ReassignmentRequest,
  ReferenceFieldDefinition,
  RoleName,
  ServiceCategory,
  ServiceRequiredDocumentDef,
  ServiceSubcategory,
} from './erpTypes.js';
import { encryptSensitiveField, maskAadhaar, sanitizeText } from './crypto.js';
import { Phase03Store } from './phase03Store.js';
import { SecurityStore } from './securityStore.js';
import { compareCustomerFreshness } from './customerIntegrity.js';
import { fastCloneSnapshotValue } from './snapshotClone.js';
import {
  ADDITIVE_PAN_TAX_SERVICE_NAMES,
  AGRICULTURE_CATEGORY_CODE,
  AGRICULTURE_SERVICE_INSTRUCTIONS,
  buildStandardizedCat22FormFields,
  CATALOG_CATEGORIES_21,
  CATALOG_SERVICES_675,
  CATALOG_SUBCATEGORIES,
  MAX_SEEDED_SERVICE_NUM,
  OLD_AGRICULTURE_INSTRUCTIONS,
  RETIRED_SEED_SERVICE_CODES,
  type SeedServiceDef,
} from '../shared/servicesCatalog675.js';
import {
  dedupeServicesByNormalizedName,
  normalizeServiceName,
} from '../shared/serviceDedupe.js';
import {
  FARMER_ID_SERVICE_ID,
  normalizeCustomerMaskedAadhaar,
} from '../shared/farmerFormHelpers.js';
import {
  buildInitialPvcCardTypeNameMap,
  normalizePvcCardTypeName,
} from '../shared/cscCatalogSeed.js';
import type { PvcCardType } from '../shared/cscTypes.js';
import {
  clampMaxServicesPerAppointment,
  createSeededWbOfficialHolidays,
  DEFAULT_LUNCH_END_TIME,
  DEFAULT_LUNCH_START_TIME,
  DEFAULT_MAX_CUSTOMERS_PER_SLOT,
  DEFAULT_MAX_SERVICES_PER_APPOINTMENT,
  DEFAULT_MIN_ADVANCE_MINUTES,
  DEFAULT_OFFICE_END_TIME,
  DEFAULT_OFFICE_START_TIME,
  DEFAULT_SLOT_DURATION_MINUTES,
} from '../shared/appointmentHelpers.js';
import type {
  CampaignRateAuditRecord,
  ReferralEarningRecord,
  RewardCampaignSettings,
  RewardLedgerEntry,
  ScratchCardRecord,
} from '../shared/rewardsTypes.js';
import type {
  CustomerPromiseRecord,
  PaymentAuditLogRecord,
  PaymentFollowUpRecord,
  ReminderEventRecord,
} from '../shared/paymentRecovery.js';

export const DEFAULT_CONSENT_DEFINITIONS: Array<{
  category: ConsentCategoryKey;
  label: string;
}> = [
  { category: 'SMS_CONSENT', label: 'SMS Message Consent' },
  { category: 'WHATSAPP_CONSENT', label: 'WhatsApp Message Consent' },
  { category: 'STATUS_UPDATE_CONSENT', label: 'Application Status Update Consent' },
  { category: 'PAYMENT_REMINDER_CONSENT', label: 'Payment Reminder Consent' },
  { category: 'SERVICE_NOTIFICATION_CONSENT', label: 'Service-related Notification Consent' },
  { category: 'PROMOTIONAL_CONSENT', label: 'Promotional / Offer Message Consent' },
  { category: 'DATA_PRIVACY_CONSENT', label: 'Personal Data Processing & Privacy Consent' },
];

export const ALL_APPLICATION_STATUSES: ErpApplicationStatus[] = [
  'Draft',
  'Submitted',
  'Under Review',
  'Processing',
  'Pending Customer',
  'Pending Office',
  'Approved',
  'Rejected',
  'Completed',
  'Cancelled',
  'On Hold',
  'Reopened',
];

export const ALLOWED_STATUS_TRANSITIONS: Record<ErpApplicationStatus, ErpApplicationStatus[]> = {
  Draft: ['Submitted', 'Completed', 'Cancelled'],
  Submitted: ['Under Review', 'Processing', 'Pending Customer', 'Completed', 'On Hold', 'Cancelled', 'Rejected'],
  'Under Review': ['Processing', 'Pending Customer', 'Pending Office', 'Approved', 'Completed', 'Rejected', 'On Hold', 'Cancelled'],
  Processing: ['Pending Customer', 'Pending Office', 'Approved', 'Completed', 'Rejected', 'On Hold', 'Cancelled'],
  'Pending Customer': ['Under Review', 'Processing', 'Completed', 'On Hold', 'Cancelled', 'Rejected'],
  'Pending Office': ['Under Review', 'Processing', 'Approved', 'Completed', 'Rejected', 'On Hold', 'Cancelled'],
  Approved: ['Processing', 'Completed', 'Cancelled', 'On Hold'],
  Rejected: ['Reopened'],
  Completed: ['Reopened'],
  Cancelled: ['Reopened'],
  'On Hold': ['Under Review', 'Processing', 'Pending Customer', 'Pending Office', 'Completed', 'Cancelled', 'Rejected'],
  Reopened: ['Under Review', 'Processing', 'Pending Customer', 'Pending Office', 'Approved', 'Completed', 'Cancelled'],
};

export const REASONS_REQUIRED_STATUSES: ErpApplicationStatus[] = [
  'Rejected',
  'Cancelled',
  'On Hold',
  'Reopened',
];

function createDefaultConsents(actor: string, presetGranted = false): CustomerConsentState[] {
  const now = presetGranted ? new Date().toISOString() : null;
  return DEFAULT_CONSENT_DEFINITIONS.map((def) => ({
    category: def.category,
    label: def.label,
    granted: presetGranted && def.category !== 'PROMOTIONAL_CONSENT',
    recordedAt: presetGranted && def.category !== 'PROMOTIONAL_CONSENT' ? now : null,
    recordedBy: actor,
    verificationMethod: presetGranted && def.category !== 'PROMOTIONAL_CONSENT' ? 'Digital Signature' : 'Not Set',
  }));
}

export function isCustomerOtpConsentLocked(customer?: Partial<ErpCustomer> | null): boolean {
  if (!customer) return false;
  if (typeof customer.mobileOtpVerifiedAt === 'string' && customer.mobileOtpVerifiedAt.trim().length > 0) {
    return true;
  }
  const vs = String(customer.verificationStatus || '').trim();
  if (vs === 'Fully Verified' || vs === 'OTP Verified') {
    return true;
  }
  if (Array.isArray(customer.consents) && customer.consents.some((c) => Boolean(c?.locked))) {
    return true;
  }
  return false;
}

export function applyPermanentOtpConsentLockToCustomer(
  customer: ErpCustomer,
  options?: { actorUserId?: string; verifiedAt?: string; recordHistory?: boolean }
): ErpCustomer {
  const verifiedAt =
    (typeof customer.mobileOtpVerifiedAt === 'string' && customer.mobileOtpVerifiedAt.trim().length > 0
      ? customer.mobileOtpVerifiedAt
      : options?.verifiedAt) ||
    customer.updatedAt ||
    customer.createdAt ||
    new Date().toISOString();
  const actorUserId = options?.actorUserId || customer.createdBy || 'SYSTEM';
  const existingConsents = Array.isArray(customer.consents) ? customer.consents : [];
  const nextHistory = Array.isArray(customer.consentHistory) ? [...customer.consentHistory] : [];

  const lockedConsents: CustomerConsentState[] = DEFAULT_CONSENT_DEFINITIONS.map((def) => {
    const existing = existingConsents.find((c) => c?.category === def.category);
    if (options?.recordHistory && (!existing || !existing.granted || !existing.locked)) {
      nextHistory.unshift({
        id: nextHistory.length + 1,
        category: def.category,
        previousGranted: Boolean(existing?.granted),
        newGranted: true,
        actorUserId,
        method: 'OTP Verified + Digital Signature',
        notes: 'Auto-completed & permanently locked upon OTP verification',
        recordedAt: verifiedAt,
      });
    }
    return {
      category: def.category,
      label: def.label,
      granted: true,
      recordedAt:
        existing?.granted && typeof existing?.recordedAt === 'string' && existing.recordedAt.trim().length > 0
          ? existing.recordedAt
          : verifiedAt,
      recordedBy:
        existing?.granted && typeof existing?.recordedBy === 'string' && existing.recordedBy.trim().length > 0
          ? existing.recordedBy
          : actorUserId,
      verificationMethod: 'OTP Verified + Digital Signature',
      locked: true,
      lockedAt:
        typeof existing?.lockedAt === 'string' && existing.lockedAt.trim().length > 0
          ? existing.lockedAt
          : verifiedAt,
    };
  });

  return {
    ...customer,
    verificationStatus: 'Fully Verified',
    mobileOtpVerifiedAt: verifiedAt,
    consents: lockedConsents,
    consentHistory: nextHistory.slice(0, 100),
  };
}

export function addDaysIso(startIso: string, days: number): string {
  const d = new Date(startIso);
  if (Number.isNaN(d.getTime())) return startIso.slice(0, 10);
  d.setUTCDate(d.getUTCDate() + Math.max(1, days));
  return d.toISOString().slice(0, 10);
}

export interface ErpSnapshot {
  customers: ErpCustomer[];
  serviceCategories?: ServiceCategory[];
  serviceSubcategories?: ServiceSubcategory[];
  services?: ErpService[];
  referenceFields?: ReferenceFieldDefinition[];
  applications: ErpApplication[];
  documents: ApplicationDocumentRecord[];
  reassignmentRequests: ReassignmentRequest[];
  followUps: ApplicationFollowUp[];
  notes: ApplicationNote[];
  deliveries: ApplicationDeliveryRecord[];
  cancellationRequests: CancellationRequestRecord[];
  payments: ErpPaymentRecord[];
  paymentCorrections?: PaymentCorrectionRecord[];
  refunds: ErpRefundRecord[];
  expenses: ErpExpenseRecord[];
  incomeVouchers?: ErpIncomeRecord[];
  feedbacks?: ErpFeedbackRecord[];
  notifications: ErpNotificationDispatch[];
  activities: ErpActivityEntry[];
  exportLogs: ErpExportLog[];
  nextIds: Record<string, number>;
  serviceCodeSequences: Record<string, number>;
  issuedServiceCodes: string[];
  deletedServiceIds?: string[];
  deletedServiceCodes?: string[];
  deletedServiceNames?: string[];
  deletedCategoryCodes?: string[];
  deletedSubcategoryCodes?: string[];
  deletedCustomerIds?: string[];
  deletedApplicationNos?: string[];
  appointments?: AppointmentRecord[];
  appointmentSettings?: AppointmentSettings;
  appointmentTokenSequences?: Record<string, number>;
  rewardCampaignSettings?: RewardCampaignSettings;
  scratchCards?: ScratchCardRecord[];
  rewardLedger?: RewardLedgerEntry[];
  referralEarnings?: ReferralEarningRecord[];
  campaignAuditLogs?: CampaignRateAuditRecord[];
  customerPromises?: CustomerPromiseRecord[];
  recoveryFollowUps?: PaymentFollowUpRecord[];
  reminderEvents?: ReminderEventRecord[];
  paymentAuditLogs?: PaymentAuditLogRecord[];
}

export function createDefaultRewardCampaignSettings(actor = 'MC2627110001'): RewardCampaignSettings {
  return {
    feedbackEnabled: true,
    scratchEnabled: true,
    referralEnabled: true,
    paused: false,
    campaignStartDate: null,
    campaignEndDate: null,
    dailyPoolAmount: 90,
    prizeTiers: [
      { id: 'TIER-10', label: '₹10 Prize', amount: 10, count: 2 },
      { id: 'TIER-5', label: '₹5 Prize', amount: 5, count: 8 },
      { id: 'TIER-3', label: '₹3 Prize', amount: 3, count: 10 },
    ],
    consolationPoolSlots: 10,
    consolationMessage: 'Better luck next time! Thank you for choosing MUN COMPUTER.',
    scratchExpiryDays: 30,
    allowPartialRedemption: true,
    eligibleServiceIds: 'ALL',
    minInvoiceAmount: 0,
    maxDiscountPerInvoice: null,
    allowStacking: true,
    applyMode: 'AUTO',
    referralRateType: 'FIXED',
    referralRateValue: 10,
    referralRateEffectiveDate: '2026-01-01',
    referralRatePolicy: 'FUTURE_ONLY',
    updatedAt: '2026-11-16T09:00:00.000Z',
    updatedBy: actor,
  };
}

export interface WbsedclChargeSlab {
  slabId: string;
  fromAmount: number;
  toAmount: number;
  charge: number;
  status: 'active' | 'inactive';
  version: number;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
}

export interface WbsedclTransactionRecord {
  transactionId: string;
  receiptNo: string;
  customerId: string;
  installmentId: string;
  billAmount: number;
  serviceCharge: number;
  receiptCharge: number;
  amount: number;
  slabId: string;
  slabVersion: number;
  paymentMethod: string;
  verificationStatus: string;
  serviceId: string;
  serviceName: string;
  customerName: string;
  recordedBy: string;
  createdAt: string;
  idempotencyKey?: string;
}

export class ErpStore {
  public customers: ErpCustomer[] = [];
  public serviceCategories: ServiceCategory[] = [];
  public serviceSubcategories: ServiceSubcategory[] = [];
  public services: ErpService[] = [];
  public wbsedclChargeSlabs: WbsedclChargeSlab[] = [];
  public wbsedclTransactions: WbsedclTransactionRecord[] = [];
  public referenceFields: ReferenceFieldDefinition[] = [];
  public applications: ErpApplication[] = [];
  public documents: ApplicationDocumentRecord[] = [];
  public reassignmentRequests: ReassignmentRequest[] = [];
  public followUps: ApplicationFollowUp[] = [];
  public notes: ApplicationNote[] = [];
  public deliveries: ApplicationDeliveryRecord[] = [];
  public cancellationRequests: CancellationRequestRecord[] = [];
  public payments: ErpPaymentRecord[] = [];
  public paymentCorrections: PaymentCorrectionRecord[] = [];
  public refunds: ErpRefundRecord[] = [];
  public expenses: ErpExpenseRecord[] = [];
  public incomeVouchers: ErpIncomeRecord[] = [];
  public feedbacks: ErpFeedbackRecord[] = [];
  public notifications: ErpNotificationDispatch[] = [];
  public activities: ErpActivityEntry[] = [];
  public exportLogs: ErpExportLog[] = [];
  public appointments: AppointmentRecord[] = [];
  public appointmentSettings: AppointmentSettings = {
    publicBookingEnabled: true,
    confirmationMode: 'AUTOMATIC',
    otpRequired: true,
    publicSlotsRequireOtp: true,
    dailyCapacity: 30,
    slotDurationMinutes: DEFAULT_SLOT_DURATION_MINUTES,
    timezone: 'Asia/Kolkata',
    workingDays: [1, 2, 3, 4, 5, 6],
    startTime: DEFAULT_OFFICE_START_TIME,
    endTime: DEFAULT_OFFICE_END_TIME,
    lunchBreakEnabled: true,
    lunchStartTime: DEFAULT_LUNCH_START_TIME,
    lunchEndTime: DEFAULT_LUNCH_END_TIME,
    advanceBookingDays: 14,
    minAdvanceBookingMinutes: DEFAULT_MIN_ADVANCE_MINUTES,
    cancelCutoffMinutes: 60,
    maxCustomersPerSlot: DEFAULT_MAX_CUSTOMERS_PER_SLOT,
    maxServicesPerAppointment: DEFAULT_MAX_SERVICES_PER_APPOINTMENT,
    perServiceSettings: {},
    holidays: createSeededWbOfficialHolidays('MC2627110001'),
    updatedAt: '2026-11-16T09:00:00.000Z',
    updatedBy: 'MC2627110001',
  };
  private appointmentTokenSequences: Record<string, number> = {};
  private appointmentMutex: Promise<void> = Promise.resolve();

  public rewardCampaignSettings: RewardCampaignSettings = createDefaultRewardCampaignSettings();
  public scratchCards: ScratchCardRecord[] = [];
  public rewardLedger: RewardLedgerEntry[] = [];
  public referralEarnings: ReferralEarningRecord[] = [];
  public campaignAuditLogs: CampaignRateAuditRecord[] = [];
  public customerPromises: CustomerPromiseRecord[] = [];
  public recoveryFollowUps: PaymentFollowUpRecord[] = [];
  public reminderEvents: ReminderEventRecord[] = [];
  public paymentAuditLogs: PaymentAuditLogRecord[] = [];
  private rewardMutex: Promise<void> = Promise.resolve();

  private serviceCodeSequences: Record<string, number> = {};
  private issuedServiceCodes: Set<string> = new Set();
  private serviceCodeMutex: Promise<void> = Promise.resolve();

  public deletedServiceIds: Set<string> = new Set();
  public deletedServiceCodes: Set<string> = new Set();
  public deletedServiceNames: Set<string> = new Set();
  public deletedCategoryCodes: Set<string> = new Set();
  public deletedSubcategoryCodes: Set<string> = new Set();
  public deletedCustomerIds: Set<string> = new Set();
  public deletedApplicationNos: Set<string> = new Set();

  private nextIds = {
    customer: 1,
    category: 1,
    subcategory: 1,
    service: 1,
    refField: 1,
    appRef: 1,
    app: 1,
    doc: 1,
    assign: 1,
    reassignReq: 1,
    statusEvt: 1,
    followUp: 1,
    note: 1,
    delivery: 1,
    cancelReq: 1,
    payment: 1,
    paymentCorrection: 1,
    refund: 1,
    expense: 1,
    income: 1,
    feedback: 1,
    notif: 1,
    activity: 1,
    exportLog: 1,
    appointment: 1,
  };

  constructor(
    public readonly securityStore: SecurityStore,
    public readonly phase03Store: Phase03Store
  ) {
    this.seedEnterpriseBaseline();
  }

  public nextNumericId(key: keyof typeof this.nextIds): number {
    return this.nextIds[key]++;
  }

  public async runAppointmentAtomic<T>(fn: () => Promise<T> | T): Promise<T> {
    const prev = this.appointmentMutex;
    let release!: () => void;
    this.appointmentMutex = new Promise<void>((res) => {
      release = res;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  public async runRewardAtomic<T>(fn: () => Promise<T> | T): Promise<T> {
    const prev = this.rewardMutex;
    let release!: () => void;
    this.rewardMutex = new Promise<void>((res) => {
      release = res;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  public allocateNextDailyToken(appointmentDate: string): { tokenNumber: string; tokenSequence: number } {
    const sameDayRecords = this.appointments.filter((a) => a.appointmentDate === appointmentDate);
    const existingMax = sameDayRecords.reduce(
      (max, a) => Math.max(max, Number(a.tokenSequence) || 0),
      0
    );
    const usedTokens = new Set(sameDayRecords.map((a) => a.tokenNumber));
    let nextSeq = Math.max(this.appointmentTokenSequences[appointmentDate] ?? 0, existingMax) + 1;
    let candidate = `T-${String(nextSeq).padStart(3, '0')}`;
    while (usedTokens.has(candidate)) {
      nextSeq += 1;
      candidate = `T-${String(nextSeq).padStart(3, '0')}`;
    }
    this.appointmentTokenSequences[appointmentDate] = nextSeq;
    return {
      tokenNumber: candidate,
      tokenSequence: nextSeq,
    };
  }

  public seedCustomerSequenceFromId(customerId?: string | null): void {
    if (!customerId) return;
    const match = /^MCC-(\d{4}-\d{2})-(\d{6})$/.exec(String(customerId).trim());
    if (match) {
      this.phase03Store.docSequence.seed('CUSTOMER', 'MCC', match[1], Number(match[2]));
    }
  }

  public seedAppointmentTokenSequence(appointmentDate?: string | null, seq?: number): void {
    const cleanDate = String(appointmentDate || '').trim();
    const numSeq = Number(seq);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate) || !Number.isFinite(numSeq) || numSeq <= 0) {
      return;
    }
    this.appointmentTokenSequences[cleanDate] = Math.max(
      this.appointmentTokenSequences[cleanDate] ?? 0,
      Math.trunc(numSeq)
    );
  }

  public getAppointmentTokenSequence(appointmentDate: string): number {
    return this.appointmentTokenSequences[appointmentDate] ?? 0;
  }

  public restoreAppointmentTokenSequence(appointmentDate: string, seq: number): void {
    if (seq <= 0) {
      delete this.appointmentTokenSequences[appointmentDate];
    } else {
      this.appointmentTokenSequences[appointmentDate] = Math.trunc(seq);
    }
  }

  public getIndianFinancialYearCode(date = new Date()): string {
    try {
      const parts = new Intl.DateTimeFormat('en-IN', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: 'numeric',
      }).formatToParts(date);
      const year = Number(parts.find((p) => p.type === 'year')?.value || date.getFullYear());
      const month = Number(parts.find((p) => p.type === 'month')?.value || date.getMonth() + 1);
      const startYear = month >= 4 ? year : year - 1;
      const endYear = startYear + 1;
      return `${String(startYear).slice(-2)}${String(endYear).slice(-2)}`;
    } catch {
      const y = date.getFullYear();
      const m = date.getMonth() + 1;
      const startYear = m >= 4 ? y : y - 1;
      return `${String(startYear).slice(-2)}${String(startYear + 1).slice(-2)}`;
    }
  }

  public allocateNextServiceCodeSync(
    fyCodeOverride?: string
  ): { serviceCode: string; fyCode: string; seqNumber: number } {
    const fyCode =
      fyCodeOverride && /^\d{4}$/.test(fyCodeOverride)
        ? fyCodeOverride
        : this.getIndianFinancialYearCode();
    let nextSeq = (this.serviceCodeSequences[fyCode] ?? 0) + 1;
    let candidate = `MC${fyCode}SRV-${String(nextSeq).padStart(3, '0')}`;
    while (
      this.issuedServiceCodes.has(candidate) ||
      this.deletedServiceCodes.has(candidate) ||
      this.services.some((s) => s.serviceCode === candidate)
    ) {
      nextSeq += 1;
      candidate = `MC${fyCode}SRV-${String(nextSeq).padStart(3, '0')}`;
    }
    this.serviceCodeSequences[fyCode] = nextSeq;
    this.issuedServiceCodes.add(candidate);
    return { serviceCode: candidate, fyCode, seqNumber: nextSeq };
  }

  public async allocateNextServiceCode(
    fyCodeOverride?: string
  ): Promise<{ serviceCode: string; fyCode: string; seqNumber: number }> {
    const prev = this.serviceCodeMutex;
    let release!: () => void;
    this.serviceCodeMutex = new Promise<void>((res) => {
      release = res;
    });
    await prev;
    try {
      return this.allocateNextServiceCodeSync(fyCodeOverride);
    } finally {
      release();
    }
  }

  public reindexServiceDisplayOrder(): void {
    const active = this.services
      .filter((s) => !s.deletedAt)
      .sort((a, b) => (a.displayOrder ?? a.id) - (b.displayOrder ?? b.id) || a.id - b.id);
    active.forEach((svc, idx) => {
      svc.displayOrder = idx + 1;
      svc.serialNumber = String(idx + 1).padStart(3, '0');
    });
  }

  public backfillPvcServiceMappings(): void {
    const pvcNameMap = buildInitialPvcCardTypeNameMap();
    const pvcSub = this.serviceSubcategories.find(
      (sc) => sc.code === 'SUB-08-03' || normalizePvcCardTypeName(sc.name) === 'pvc card types'
    );
    for (const s of this.services) {
      if (s.deletedAt) continue;
      if (s.pvcCardTypeId) continue;
      const inPvcSub =
        (pvcSub && s.subcategoryId === pvcSub.id) ||
        normalizePvcCardTypeName(s.subcategoryName || '') === 'pvc card types';
      if (!inPvcSub) continue;
      const mappedId = pvcNameMap.get(normalizePvcCardTypeName(s.name));
      if (mappedId) {
        s.pvcCardTypeId = mappedId;
      }
    }
  }

  public syncCustomPvcCardTypeService(params: {
    pvcCardType: PvcCardType;
    actorUserId?: string;
  }): { service: ErpService; created: boolean } {
    const { pvcCardType } = params;
    const actorUserId = params.actorUserId || 'MC2627110001';
    const now = new Date().toISOString();
    const normCardName = normalizePvcCardTypeName(pvcCardType.name);

    const cat =
      this.serviceCategories.find((c) => c.code === 'CAT-08') ??
      this.serviceCategories.find((c) => /pvc/i.test(c.name)) ??
      this.serviceCategories.find((c) => c.id === 8);
    const sub =
      this.serviceSubcategories.find((sc) => sc.code === 'SUB-08-03') ??
      this.serviceSubcategories.find((sc) => normalizePvcCardTypeName(sc.name) === 'pvc card types');

    const categoryId = cat?.id ?? sub?.categoryId ?? 8;
    const categoryName = cat?.name ?? sub?.categoryName ?? 'PVC Card Printing & Photo';
    const subcategoryId = sub?.id ?? 33;
    const subcategoryName = sub?.name ?? 'PVC Card Types';

    const existing =
      this.services.find((s) => !s.deletedAt && s.pvcCardTypeId === pvcCardType.id) ??
      this.services.find(
        (s) =>
          !s.deletedAt &&
          (s.subcategoryId === subcategoryId ||
            normalizePvcCardTypeName(s.subcategoryName || '') === 'pvc card types') &&
          normalizePvcCardTypeName(s.name) === normCardName
      );

    if (existing) {
      existing.pvcCardTypeId = pvcCardType.id;
      existing.name = sanitizeText(pvcCardType.name);
      existing.status = pvcCardType.active ? 'Active' : 'Inactive';
      existing.availability = pvcCardType.active ? 'Available' : 'Unavailable';
      existing.updatedBy = actorUserId;
      existing.updatedAt = now;
      return { service: existing, created: false };
    }

    // Ensure sequential code & service ID strictly follow MAX_SEEDED_SERVICE_NUM (653) and are never reused
    this.serviceCodeSequences['2627'] = Math.max(
      this.serviceCodeSequences['2627'] ?? 0,
      MAX_SEEDED_SERVICE_NUM
    );
    this.phase03Store.docSequence.seed('SERVICE', 'MCS', '2026-27', MAX_SEEDED_SERVICE_NUM);

    const { serviceCode, seqNumber } = this.allocateNextServiceCodeSync('2627');
    let nextServiceId = this.phase03Store.docSequence.allocateNextSync('SERVICE', 'MCS');
    while (
      this.deletedServiceIds.has(nextServiceId) ||
      this.services.some((s) => s.serviceId === nextServiceId)
    ) {
      nextServiceId = this.phase03Store.docSequence.allocateNextSync('SERVICE', 'MCS');
    }
    const minServiceIdFromSeq = `MCS-2026-27-${String(seqNumber).padStart(6, '0')}`;
    if (nextServiceId < minServiceIdFromSeq && !this.deletedServiceIds.has(minServiceIdFromSeq) && !this.services.some((s) => s.serviceId === minServiceIdFromSeq)) {
      nextServiceId = minServiceIdFromSeq;
    }

    const numId = this.nextNumericId('service');
    const created: ErpService = {
      id: numId,
      serviceId: nextServiceId,
      serviceCode,
      name: sanitizeText(pvcCardType.name),
      categoryId,
      categoryName,
      subcategoryId,
      subcategoryName,
      pvcCardTypeId: pvcCardType.id,
      description: sanitizeText(
        pvcCardType.description || `${categoryName} · ${subcategoryName} — ${pvcCardType.name}`
      ),
      serviceCharge: 0,
      serviceCost: 0,
      govtFee: 0,
      additionalCharges: 0,
      totalCustomerCharge: 0,
      customerCharge: 0,
      profitAmount: 0,
      status: pvcCardType.active ? 'Active' : 'Inactive',
      availability: pvcCardType.active ? 'Available' : 'Unavailable',
      serviceInstructions: 'PVC rates apply automatically by combined card order quantity slab.',
      termsAndConditions: 'PVC card printing follows active shop/slab pricing rules.',
      displayOrder: this.services.filter((s) => !s.deletedAt).length + 1,
      sla: {
        processingMode: 'FIXED',
        expectedDays: 1,
        minDays: 1,
        maxDays: 2,
        dayType: 'WORKING',
        excludeHolidays: true,
        startEvent: 'ON_SUBMIT',
        pauseOnStatuses: ['Pending Customer', 'Pending Office', 'On Hold'],
        warningThresholdPct: 75,
        breachThresholdHours: 48,
        escalateToManagerAtWarning: true,
        escalateToAdminAtBreach: true,
      },
      requiredDocuments: [
        {
          docKey: 'applicant_id_proof',
          label: 'Applicant ID Proof / Print Reference Document',
          category: 'Identity Proof',
          required: false,
          allowMultiple: false,
          allowedFormats: ['PDF', 'JPG', 'JPEG', 'PNG'],
          maxSizeMb: 10,
          instructions: 'Optional document or reference PDF/image for PVC printing.',
          enabled: true,
        },
      ],
      currentFormVersion: 1,
      formVersions: [
        {
          versionNo: 1,
          publishedAt: now,
          publishedBy: actorUserId,
          status: 'published',
          fields: [
            { fieldKey: 'applicant_name', label: 'Applicant Full Name', fieldType: 'short_text', required: true, displayOrder: 1, enabled: true },
            { fieldKey: 'applicant_mobile', label: 'Mobile Number', fieldType: 'mobile', required: true, displayOrder: 2, enabled: true },
            { fieldKey: 'service_notes', label: 'PVC Print Notes / Card Details', fieldType: 'long_text', required: false, displayOrder: 3, enabled: true },
          ],
        },
      ],
      automationRules: [],
      processingTimeHistory: [],
      deletedAt: null,
      createdBy: actorUserId,
      updatedBy: actorUserId,
      createdAt: now,
      updatedAt: now,
    };
    this.services.push(created);
    this.reindexServiceDisplayOrder();
    return { service: created, created: true };
  }

  public deduplicateServicesByName(): {
    removedCount: number;
    keptCount: number;
    removedIds: string[];
    removedCodes: string[];
    mergedGroups: Array<{ normalizedName: string; keptId: string; keptCode: string; removedIds: string[] }>;
  } {
    const { masters, duplicates, deletedPreserved, groups } = dedupeServicesByNormalizedName(this.services);
    if (duplicates.length === 0) {
      return {
        removedCount: 0,
        keptCount: masters.length,
        removedIds: [],
        removedCodes: [],
        mergedGroups: [],
      };
    }

    const dupToKeeper = new Map<string, string>();
    for (const grp of groups) {
      for (const rem of grp.removed) {
        dupToKeeper.set(rem.serviceId, grp.kept.serviceId);
        if (rem.serviceCode) dupToKeeper.set(rem.serviceCode, grp.kept.serviceId);
      }
    }

    // Reassign historical application serviceId links to kept master (immutable serviceSnapshot remains intact)
    for (const app of this.applications) {
      const keeperId = dupToKeeper.get(app.serviceId);
      if (keeperId) {
        app.serviceId = keeperId;
      }
    }

    // Reassign payment serviceId references if present
    for (const pay of this.payments) {
      if (pay.serviceId) {
        const keeperId = dupToKeeper.get(pay.serviceId);
        if (keeperId) pay.serviceId = keeperId;
      }
    }

    const removedIds: string[] = [];
    const removedCodes: string[] = [];
    const removedCodeSet = new Set<string>();
    for (const dup of duplicates) {
      if (dup.serviceId) {
        this.deletedServiceIds.add(dup.serviceId);
        removedIds.push(dup.serviceId);
      }
      if (dup.serviceCode) {
        this.deletedServiceCodes.add(dup.serviceCode);
        removedCodes.push(dup.serviceCode);
        removedCodeSet.add(dup.serviceCode);
      }
    }

    this.phase03Store.serviceRates = this.phase03Store.serviceRates.filter(
      (r) => !removedCodeSet.has(r.serviceCode)
    );

    this.services = [...masters, ...deletedPreserved];
    this.reindexServiceDisplayOrder();

    return {
      removedCount: duplicates.length,
      keptCount: masters.length,
      removedIds,
      removedCodes,
      mergedGroups: groups.map((g) => ({
        normalizedName: g.normalizedName,
        keptId: g.kept.serviceId,
        keptCode: g.kept.serviceCode,
        removedIds: g.removed.map((r) => r.serviceId),
      })),
    };
  }

  public getActiveServiceSerialMap(): Map<string, string> {
    const map = new Map<string, string>();
    const active = this.services
      .filter((s) => !s.deletedAt)
      .sort((a, b) => (a.displayOrder ?? a.id) - (b.displayOrder ?? b.id) || a.id - b.id);
    active.forEach((svc, idx) => {
      map.set(svc.serviceId, String(idx + 1).padStart(3, '0'));
    });
    return map;
  }

  public withServiceSerial<T extends ErpService>(
    svc: T,
    serialMap?: Map<string, string>
  ): T & { serialNumber: string } {
    const map = serialMap ?? this.getActiveServiceSerialMap();
    return {
      ...svc,
      serialNumber: svc.deletedAt
        ? 'ARCHIVED'
        : map.get(svc.serviceId) ?? String(svc.displayOrder ?? svc.id).padStart(3, '0'),
    };
  }

  public addActivity(
    entry: Omit<ErpActivityEntry, 'id' | 'createdAt'>
  ): ErpActivityEntry {
    const item: ErpActivityEntry = {
      id: this.nextNumericId('activity'),
      ...entry,
      createdAt: new Date().toISOString(),
    };
    this.activities.unshift(item);
    return item;
  }

  public sanitizePublicCustomer(c: ErpCustomer, includeUnmaskedAadhaar = false) {
    const isSafeUrl = (u: unknown): u is string =>
      typeof u === 'string' &&
      isSafeCustomerPhotoUrl(u, { allowLegacyBase64: true, allowLocalAssets: true });
    const rawCandidate = isSafeUrl(c.photoDownloadURL)
      ? c.photoDownloadURL
      : isSafeUrl(c.photoUrl)
      ? c.photoUrl
      : undefined;
    const derivedPrivateUrl =
      !rawCandidate &&
      typeof c.photoStoragePath === 'string' &&
      isSafeStorageRelativePath(c.photoStoragePath, new Set(['customers']))
        ? buildPrivateStorageFileUrl(c.photoStoragePath)
        : undefined;
    const safeDownloadUrl = rawCandidate || derivedPrivateUrl;
    const base = isCustomerOtpConsentLocked(c) ? applyPermanentOtpConsentLockToCustomer(c) : c;
    const resolvedBlock = this.phase03Store.resolveBlockMunicipality({
      blockMunicipalityId: base.blockMunicipalityId,
      blockMunicipality: base.blockMunicipality,
      areaType: base.areaType,
    });
    const photoNicVerified =
      typeof base.photoNicVerified === 'boolean'
        ? base.photoNicVerified
        : Boolean(safeDownloadUrl);
    return {
      ...base,
      ...(resolvedBlock.areaType ? { areaType: resolvedBlock.areaType } : {}),
      ...(resolvedBlock.blockMunicipalityId ? { blockMunicipalityId: resolvedBlock.blockMunicipalityId } : {}),
      ...(resolvedBlock.blockMunicipality ? { blockMunicipality: resolvedBlock.blockMunicipality } : {}),
      referenceNo: base.referenceNo || (base.customerId ? `MCR-${base.customerId.replace(/^MCC-/, '')}` : undefined),
      referralCode:
        base.referralCode || (base.customerId ? `REF-${base.customerId.replace(/^MCC-/, '')}` : undefined),
      referredByCustomerId: base.referredByCustomerId ?? null,
      referralCodeUsed: base.referralCodeUsed ?? null,
      referredAt: base.referredAt ?? null,
      referralLocked: Boolean(base.referralLocked || base.referredByCustomerId),
      photoStoragePath: base.photoStoragePath || undefined,
      photoDownloadURL: safeDownloadUrl,
      photoUrl: safeDownloadUrl,
      photoNicVerified,
      photoNicVerifiedAt:
        base.photoNicVerifiedAt ?? (photoNicVerified && safeDownloadUrl ? base.updatedAt || base.createdAt : null),
      photoNicVerifiedBy:
        base.photoNicVerifiedBy ?? (photoNicVerified && safeDownloadUrl ? base.createdBy || 'SYSTEM' : null),
      mergedIntoCustomerId: base.mergedIntoCustomerId ?? null,
      mergedAt: base.mergedAt ?? null,
      mergedFromCustomerIds: Array.isArray(base.mergedFromCustomerIds) ? base.mergedFromCustomerIds : [],
      isArchived: Boolean(base.isArchived || base.deletedAt),
      aadhaarEncrypted: undefined,
      aadhaarMasked: base.aadhaarLast4
        ? `XXXX-XXXX-${base.aadhaarLast4}`
        : normalizeCustomerMaskedAadhaar(
            (base as unknown as { aadhaarMasked?: unknown }).aadhaarMasked,
            (base as unknown as { aadhaar?: unknown }).aadhaar
          ) || undefined,
      aadhaarUnmasked:
        includeUnmaskedAadhaar && base.aadhaarLast4 ? `XXXX-XXXX-${base.aadhaarLast4} (Protected Vault)` : undefined,
    };
  }

  public getTombstones() {
    return {
      deletedServiceIds: Array.from(this.deletedServiceIds),
      deletedServiceCodes: Array.from(this.deletedServiceCodes),
      deletedServiceNames: Array.from(this.deletedServiceNames),
      deletedCategoryCodes: Array.from(this.deletedCategoryCodes),
      deletedSubcategoryCodes: Array.from(this.deletedSubcategoryCodes),
      deletedCustomerIds: Array.from(this.deletedCustomerIds),
      deletedApplicationNos: Array.from(this.deletedApplicationNos),
    };
  }

  public purgeDemoRecords(demoOnly = false): void {
    if (!demoOnly) {
      throw new Error('Full destructive purge is blocked. Only demo_only mode is permitted.');
    }

    const isDemoStr = (val: unknown) => {
      const s = String(val ?? '').trim().toLowerCase();
      if (!s) return false;
      return (
        s.includes('+880') ||
        s.includes('dhaka') ||
        s.includes('bangladesh') ||
        s.includes('rabiul sk') ||
        s.includes('sultana khatun') ||
        s.includes('9830100991') ||
        s.includes('9830100992') ||
        /\b(demo|sample|dummy|fixture|test_seed)\b/i.test(s)
      );
    };

    const activeAppCustomerIds = new Set(
      this.applications.filter((a) => !a.archivedAt && a.customerId).map((a) => a.customerId)
    );
    const removedCustomerIds = new Set<string>();
    this.customers = this.customers.filter((c) => {
      const isProtectedVerified =
        Boolean(c.mobileOtpVerifiedAt) ||
        c.verificationStatus === 'Fully Verified' ||
        c.photoNicVerified === true ||
        Boolean(c.photoDownloadURL || c.photoUrl) ||
        (Array.isArray(c.consents) && c.consents.some((x) => Boolean(x.locked))) ||
        activeAppCustomerIds.has(c.customerId);
      if (isProtectedVerified) return true;

      const demo =
        isDemoStr(c.fullName) ||
        isDemoStr(c.mobile) ||
        isDemoStr(c.village) ||
        isDemoStr(c.country) ||
        isDemoStr(c.customerId);
      if (demo && c.customerId) {
        removedCustomerIds.add(c.customerId);
        this.deletedCustomerIds.add(c.customerId);
      }
      return !demo;
    });

    const removedAppNos = new Set<string>();
    this.applications = this.applications.filter((a) => {
      const demo =
        removedCustomerIds.has(a.customerId) ||
        isDemoStr(a.customerSnapshot?.fullName) ||
        isDemoStr(a.customerSnapshot?.mobile) ||
        isDemoStr(a.applicationNo);
      if (demo && a.applicationNo) {
        removedAppNos.add(a.applicationNo);
        this.deletedApplicationNos.add(a.applicationNo);
      }
      return !demo;
    });

    this.documents = this.documents.filter((d) => !removedAppNos.has(d.applicationNo));
    this.reassignmentRequests = this.reassignmentRequests.filter((r) => !removedAppNos.has(r.applicationNo));
    this.followUps = this.followUps.filter((f) => !removedAppNos.has(f.applicationNo));
    this.notes = this.notes.filter((n) => !removedAppNos.has(n.applicationNo));
    this.deliveries = this.deliveries.filter((d) => !removedAppNos.has(d.applicationNo));
    this.cancellationRequests = this.cancellationRequests.filter((c) => !removedAppNos.has(c.applicationNo));
    this.payments = this.payments.filter(
      (p) => !removedAppNos.has(p.applicationNo) && !removedCustomerIds.has(p.customerId) && !isDemoStr(p.customerName)
    );
    this.refunds = this.refunds.filter(
      (r) => !removedAppNos.has(r.applicationNo) && !removedCustomerIds.has(r.customerId)
    );
    this.expenses = this.expenses.filter((e) => !isDemoStr(e.description));
    this.incomeVouchers = this.incomeVouchers.filter((v) => !isDemoStr(v.description));
    this.feedbacks = this.feedbacks.filter((f) => !isDemoStr(f.customerName) && !isDemoStr(f.mobile));
    this.notifications = this.notifications.filter((n) => !removedAppNos.has(n.applicationNo || ''));
  }

  public exportSnapshot(): ErpSnapshot {
    return {
      customers: this.customers,
      serviceCategories: this.serviceCategories,
      serviceSubcategories: this.serviceSubcategories,
      services: this.services,
      referenceFields: this.referenceFields,
      applications: this.applications,
      documents: this.documents,
      reassignmentRequests: this.reassignmentRequests,
      followUps: this.followUps,
      notes: this.notes,
      deliveries: this.deliveries,
      cancellationRequests: this.cancellationRequests,
      payments: this.payments,
      paymentCorrections: this.paymentCorrections,
      refunds: this.refunds,
      expenses: this.expenses,
      incomeVouchers: this.incomeVouchers,
      feedbacks: this.feedbacks,
      notifications: this.notifications,
      activities: this.activities,
      exportLogs: this.exportLogs,
      nextIds: { ...this.nextIds },
      serviceCodeSequences: { ...this.serviceCodeSequences },
      issuedServiceCodes: Array.from(this.issuedServiceCodes.values()),
      deletedServiceIds: Array.from(this.deletedServiceIds),
      deletedServiceCodes: Array.from(this.deletedServiceCodes),
      deletedServiceNames: Array.from(this.deletedServiceNames),
      deletedCategoryCodes: Array.from(this.deletedCategoryCodes),
      deletedSubcategoryCodes: Array.from(this.deletedSubcategoryCodes),
      deletedCustomerIds: Array.from(this.deletedCustomerIds),
      deletedApplicationNos: Array.from(this.deletedApplicationNos),
      appointments: this.appointments,
      appointmentSettings: this.appointmentSettings,
      appointmentTokenSequences: { ...this.appointmentTokenSequences },
      rewardCampaignSettings: this.rewardCampaignSettings,
      scratchCards: this.scratchCards,
      rewardLedger: this.rewardLedger,
      referralEarnings: this.referralEarnings,
      campaignAuditLogs: this.campaignAuditLogs,
      customerPromises: this.customerPromises,
      recoveryFollowUps: this.recoveryFollowUps,
      reminderEvents: this.reminderEvents,
      paymentAuditLogs: this.paymentAuditLogs,
    };
  }

  public hydrateSnapshot(
    snapshot?: Partial<ErpSnapshot> | null,
    opts?: { exactRestore?: boolean; overwriteCustomers?: boolean }
  ): void {
    if (!snapshot || typeof snapshot !== 'object') return;
    const exact = Boolean(opts?.exactRestore);
    const overwriteCustomers = exact || Boolean(opts?.overwriteCustomers);

    if (exact) {
      this.deletedServiceIds = new Set(
        Array.isArray(snapshot.deletedServiceIds) ? snapshot.deletedServiceIds.filter(Boolean) : []
      );
      this.deletedServiceCodes = new Set(
        Array.isArray(snapshot.deletedServiceCodes) ? snapshot.deletedServiceCodes.filter(Boolean) : []
      );
      this.deletedServiceNames = new Set(
        Array.isArray(snapshot.deletedServiceNames)
          ? snapshot.deletedServiceNames.map((n) => normalizeServiceName(n)).filter(Boolean)
          : []
      );
      this.deletedCategoryCodes = new Set(
        Array.isArray(snapshot.deletedCategoryCodes) ? snapshot.deletedCategoryCodes.filter(Boolean) : []
      );
      this.deletedSubcategoryCodes = new Set(
        Array.isArray(snapshot.deletedSubcategoryCodes)
          ? snapshot.deletedSubcategoryCodes.filter(Boolean)
          : []
      );
      this.deletedCustomerIds = new Set(
        Array.isArray(snapshot.deletedCustomerIds) ? snapshot.deletedCustomerIds.filter(Boolean) : []
      );
      this.deletedApplicationNos = new Set(
        Array.isArray(snapshot.deletedApplicationNos)
          ? snapshot.deletedApplicationNos.filter(Boolean)
          : []
      );
    } else {
      for (const id of Array.isArray(snapshot.deletedServiceIds) ? snapshot.deletedServiceIds : []) {
        if (id) this.deletedServiceIds.add(id);
      }
      for (const code of Array.isArray(snapshot.deletedServiceCodes) ? snapshot.deletedServiceCodes : []) {
        if (code) this.deletedServiceCodes.add(code);
      }
      for (const name of Array.isArray(snapshot.deletedServiceNames) ? snapshot.deletedServiceNames : []) {
        const norm = normalizeServiceName(name);
        if (norm) this.deletedServiceNames.add(norm);
      }
      for (const code of Array.isArray(snapshot.deletedCategoryCodes) ? snapshot.deletedCategoryCodes : []) {
        if (code) this.deletedCategoryCodes.add(code);
      }
      for (const code of Array.isArray(snapshot.deletedSubcategoryCodes) ? snapshot.deletedSubcategoryCodes : []) {
        if (code) this.deletedSubcategoryCodes.add(code);
      }
      for (const id of Array.isArray(snapshot.deletedCustomerIds) ? snapshot.deletedCustomerIds : []) {
        if (id) this.deletedCustomerIds.add(id);
      }
      for (const appNo of Array.isArray(snapshot.deletedApplicationNos) ? snapshot.deletedApplicationNos : []) {
        if (appNo) this.deletedApplicationNos.add(appNo);
      }
    }

    if (Array.isArray(snapshot.customers)) {
      const normalizeNonExactCustomer = (c: ErpCustomer): ErpCustomer => {
        const normalized: ErpCustomer = {
          ...c,
          country: String(c.country || 'India').trim() || 'India',
          referenceNo:
            c.referenceNo || (c.customerId ? `MCR-${c.customerId.replace(/^MCC-/, '')}` : undefined),
          isArchived: Boolean(c.isArchived || c.deletedAt),
        };
        return isCustomerOtpConsentLocked(normalized)
          ? applyPermanentOtpConsentLockToCustomer(normalized)
          : normalized;
      };

      if (overwriteCustomers) {
        this.customers = snapshot.customers
          .filter((c) => c && !this.deletedCustomerIds.has(c.customerId))
          .map((c) => {
            this.seedCustomerSequenceFromId(c.customerId);
            return exact
              ? fastCloneSnapshotValue(c)
              : normalizeNonExactCustomer(fastCloneSnapshotValue(c));
          });
      } else {
        const mergedById = new Map<string, ErpCustomer>();
        for (const live of this.customers) {
          if (!live || !live.customerId || this.deletedCustomerIds.has(live.customerId)) continue;
          this.seedCustomerSequenceFromId(live.customerId);
          mergedById.set(live.customerId, live);
        }
        for (const snapRaw of snapshot.customers) {
          if (!snapRaw || !snapRaw.customerId || this.deletedCustomerIds.has(snapRaw.customerId)) continue;
          this.seedCustomerSequenceFromId(snapRaw.customerId);
          const normalizedSnap = normalizeNonExactCustomer(fastCloneSnapshotValue(snapRaw));
          const existingLive = mergedById.get(normalizedSnap.customerId);
          if (!existingLive) {
            mergedById.set(normalizedSnap.customerId, normalizedSnap);
            continue;
          }
          const freshness = compareCustomerFreshness(normalizedSnap, existingLive, 1, 2);
          if (freshness > 0) {
            mergedById.set(normalizedSnap.customerId, normalizedSnap);
          }
        }
        this.customers = Array.from(mergedById.values());
      }
    }
    if (Array.isArray(snapshot.serviceCategories)) {
      this.serviceCategories = snapshot.serviceCategories.filter(
        (c) => c && !this.deletedCategoryCodes.has(c.code)
      );
    }
    if (Array.isArray(snapshot.serviceSubcategories)) {
      this.serviceSubcategories = snapshot.serviceSubcategories.filter(
        (sc) => sc && !this.deletedSubcategoryCodes.has(sc.code)
      );
    }
    if (Array.isArray(snapshot.services)) {
      this.services = snapshot.services.filter(
        (s) =>
          s &&
          !this.deletedServiceIds.has(s.serviceId) &&
          !this.deletedServiceCodes.has(s.serviceCode)
      );
      this.backfillPvcServiceMappings();
      if (!exact) {
        this.standardizeHydratedCat22Services('SYSTEM');
      }
    }
    if (Array.isArray(snapshot.referenceFields)) {
      this.referenceFields = snapshot.referenceFields;
    }
    if (Array.isArray(snapshot.applications)) {
      this.applications = snapshot.applications.filter(
        (a) => a && !this.deletedApplicationNos.has(a.applicationNo)
      );
    }
    if (Array.isArray(snapshot.documents)) this.documents = snapshot.documents;
    if (Array.isArray(snapshot.reassignmentRequests)) {
      this.reassignmentRequests = snapshot.reassignmentRequests;
    }
    if (Array.isArray(snapshot.followUps)) this.followUps = snapshot.followUps;
    if (Array.isArray(snapshot.notes)) this.notes = snapshot.notes;
    if (Array.isArray(snapshot.deliveries)) this.deliveries = snapshot.deliveries;
    if (Array.isArray(snapshot.cancellationRequests)) {
      this.cancellationRequests = snapshot.cancellationRequests;
    }
    if (Array.isArray(snapshot.payments)) this.payments = snapshot.payments;
    if (Array.isArray(snapshot.paymentCorrections)) {
      this.paymentCorrections = snapshot.paymentCorrections;
    }
    if (Array.isArray(snapshot.refunds)) this.refunds = snapshot.refunds;
    if (Array.isArray(snapshot.expenses)) this.expenses = snapshot.expenses;
    if (Array.isArray(snapshot.incomeVouchers)) this.incomeVouchers = snapshot.incomeVouchers;
    if (Array.isArray(snapshot.feedbacks)) this.feedbacks = snapshot.feedbacks;
    if (Array.isArray(snapshot.notifications)) this.notifications = snapshot.notifications;
    if (Array.isArray(snapshot.activities)) this.activities = snapshot.activities;
    if (Array.isArray(snapshot.exportLogs)) this.exportLogs = snapshot.exportLogs;
    if (Array.isArray(snapshot.customerPromises)) this.customerPromises = snapshot.customerPromises;
    if (Array.isArray(snapshot.recoveryFollowUps)) this.recoveryFollowUps = snapshot.recoveryFollowUps;
    if (Array.isArray(snapshot.reminderEvents)) this.reminderEvents = snapshot.reminderEvents;
    if (Array.isArray(snapshot.paymentAuditLogs)) this.paymentAuditLogs = snapshot.paymentAuditLogs;

    if (snapshot.nextIds && typeof snapshot.nextIds === 'object') {
      for (const [k, v] of Object.entries(snapshot.nextIds)) {
        if (k in this.nextIds && typeof v === 'number' && Number.isFinite(v)) {
          const typedKey = k as keyof typeof this.nextIds;
          this.nextIds[typedKey] = exact ? v : Math.max(this.nextIds[typedKey], v);
        }
      }
    }
    if (snapshot.serviceCodeSequences && typeof snapshot.serviceCodeSequences === 'object') {
      if (exact) {
        for (const k of Object.keys(this.serviceCodeSequences)) {
          delete this.serviceCodeSequences[k];
        }
      }
      for (const [k, v] of Object.entries(snapshot.serviceCodeSequences)) {
        if (typeof v === 'number' && Number.isFinite(v)) {
          this.serviceCodeSequences[k] = exact ? v : Math.max(this.serviceCodeSequences[k] ?? 0, v);
        }
      }
    }
    if (Array.isArray(snapshot.issuedServiceCodes)) {
      if (exact) {
        this.issuedServiceCodes.clear();
      }
      for (const code of snapshot.issuedServiceCodes) {
        if (typeof code === 'string' && code) this.issuedServiceCodes.add(code);
      }
    }
    if (Array.isArray(snapshot.appointments)) {
      this.appointments = snapshot.appointments.filter((a) => a && typeof a.appointmentId === 'string');
    }
    if (snapshot.appointmentSettings && typeof snapshot.appointmentSettings === 'object') {
      this.appointmentSettings = {
        ...this.appointmentSettings,
        ...snapshot.appointmentSettings,
        publicSlotsRequireOtp:
          snapshot.appointmentSettings.publicSlotsRequireOtp !== undefined
            ? Boolean(snapshot.appointmentSettings.publicSlotsRequireOtp)
            : (this.appointmentSettings.publicSlotsRequireOtp ?? true),
        dailyCapacity: Math.max(
          1,
          Number(snapshot.appointmentSettings.dailyCapacity ?? this.appointmentSettings.dailyCapacity ?? 30)
        ),
        slotDurationMinutes: Math.max(
          5,
          Number(snapshot.appointmentSettings.slotDurationMinutes ?? this.appointmentSettings.slotDurationMinutes ?? 15)
        ),
        maxServicesPerAppointment: clampMaxServicesPerAppointment(
          snapshot.appointmentSettings.maxServicesPerAppointment ??
            this.appointmentSettings.maxServicesPerAppointment,
          DEFAULT_MAX_SERVICES_PER_APPOINTMENT
        ),
        timezone: 'Asia/Kolkata',
        workingDays:
          Array.isArray(snapshot.appointmentSettings.workingDays) &&
          snapshot.appointmentSettings.workingDays.length > 0
            ? snapshot.appointmentSettings.workingDays
            : this.appointmentSettings.workingDays,
        holidays:
          Array.isArray(snapshot.appointmentSettings.holidays) &&
          snapshot.appointmentSettings.holidays.length > 0
            ? snapshot.appointmentSettings.holidays
            : this.appointmentSettings.holidays,
        perServiceSettings:
          snapshot.appointmentSettings.perServiceSettings &&
          typeof snapshot.appointmentSettings.perServiceSettings === 'object'
            ? snapshot.appointmentSettings.perServiceSettings
            : this.appointmentSettings.perServiceSettings,
      };
    }
    if (snapshot.rewardCampaignSettings && typeof snapshot.rewardCampaignSettings === 'object') {
      this.rewardCampaignSettings = {
        ...this.rewardCampaignSettings,
        ...snapshot.rewardCampaignSettings,
        prizeTiers:
          Array.isArray(snapshot.rewardCampaignSettings.prizeTiers) &&
          snapshot.rewardCampaignSettings.prizeTiers.length > 0
            ? snapshot.rewardCampaignSettings.prizeTiers
            : this.rewardCampaignSettings.prizeTiers,
      };
    }
    if (Array.isArray(snapshot.scratchCards)) {
      this.scratchCards = snapshot.scratchCards.filter((c) => c && typeof c.cardId === 'string');
    }
    if (Array.isArray(snapshot.rewardLedger)) {
      this.rewardLedger = snapshot.rewardLedger.filter((e) => e && typeof e.ledgerId === 'string');
    }
    if (Array.isArray(snapshot.referralEarnings)) {
      this.referralEarnings = snapshot.referralEarnings.filter((r) => r && typeof r.earningId === 'string');
    }
    if (Array.isArray(snapshot.campaignAuditLogs)) {
      this.campaignAuditLogs = snapshot.campaignAuditLogs.filter((a) => a && typeof a.auditId === 'string');
    }
    if (snapshot.appointmentTokenSequences && typeof snapshot.appointmentTokenSequences === 'object') {
      if (exact) {
        for (const k of Object.keys(this.appointmentTokenSequences)) {
          delete this.appointmentTokenSequences[k];
        }
      }
      for (const [dt, seq] of Object.entries(snapshot.appointmentTokenSequences)) {
        if (typeof seq === 'number' && Number.isFinite(seq)) {
          this.appointmentTokenSequences[dt] = exact
            ? seq
            : Math.max(this.appointmentTokenSequences[dt] ?? 0, seq);
        }
      }
    }
    this.deduplicateServicesByName();
    this.reindexServiceDisplayOrder();
    this.syncSequencesFromCollections();
  }

  /**
   * Ensures all sequence counters (Customer, Service, Service Code, Application, Receipt,
   * Invoice, Delivery, Refund) stay strictly >= the maximum existing record suffix and never
   * move backward across snapshot hydrations or catalog syncs.
   */
  public syncSequencesFromCollections(): void {
    const parsePrefixSeq = (val: unknown, prefix: string): { fy: string; seq: number } | null => {
      const s = String(val ?? '').trim();
      const m = new RegExp(`^${prefix}-(\\d{4}-\\d{2})-(\\d{6})$`).exec(s);
      if (!m) return null;
      return { fy: m[1], seq: Number(m[2]) };
    };

    for (const c of this.customers) {
      this.seedCustomerSequenceFromId(c.customerId);
    }
    for (const retiredCode of RETIRED_SEED_SERVICE_CODES) {
      this.issuedServiceCodes.add(retiredCode);
    }
    this.serviceCodeSequences['2627'] = Math.max(
      this.serviceCodeSequences['2627'] ?? 0,
      MAX_SEEDED_SERVICE_NUM
    );
    this.phase03Store.docSequence.seed('SERVICE', 'MCS', '2026-27', MAX_SEEDED_SERVICE_NUM);
    for (const svc of this.services) {
      const mCode = /^MC(\d{4})SRV-(\d+)$/.exec(String(svc.serviceCode ?? '').trim());
      if (mCode) {
        const fy = mCode[1];
        const num = Number(mCode[2]);
        this.serviceCodeSequences[fy] = Math.max(this.serviceCodeSequences[fy] ?? 0, num);
        this.issuedServiceCodes.add(svc.serviceCode);
      }
      const mId = parsePrefixSeq(svc.serviceId, 'MCS');
      if (mId) {
        this.phase03Store.docSequence.seed('SERVICE', 'MCS', mId.fy, mId.seq);
      }
    }
    for (const app of this.applications) {
      const mApp = parsePrefixSeq(app.applicationNo, this.phase03Store.globalConfig.prefixes.APPLICATION || 'MCA');
      if (mApp) {
        this.phase03Store.docSequence.seed(
          'APPLICATION',
          this.phase03Store.globalConfig.prefixes.APPLICATION || 'MCA',
          mApp.fy,
          mApp.seq
        );
      }
    }
    for (const pay of this.payments) {
      const rPrefix = this.phase03Store.globalConfig.prefixes.RECEIPT || 'MCR';
      const iPrefix = this.phase03Store.globalConfig.prefixes.INVOICE || 'MCI';
      const mRcp = parsePrefixSeq(pay.receiptNo, rPrefix);
      if (mRcp) this.phase03Store.docSequence.seed('RECEIPT', rPrefix, mRcp.fy, mRcp.seq);
      const mInv = parsePrefixSeq(pay.invoiceNo, iPrefix);
      if (mInv) this.phase03Store.docSequence.seed('INVOICE', iPrefix, mInv.fy, mInv.seq);
    }
    for (const del of this.deliveries) {
      const mDel = parsePrefixSeq(del.deliveryId, 'MCD');
      if (mDel) this.phase03Store.docSequence.seed('DELIVERY', 'MCD', mDel.fy, mDel.seq);
    }
    for (const ref of this.refunds) {
      const mRef = parsePrefixSeq(ref.refundId, 'MCRF');
      if (mRef) this.phase03Store.docSequence.seed('REFUND', 'MCRF', mRef.fy, mRef.seq);
    }
    for (const corr of this.paymentCorrections) {
      const mCorr = parsePrefixSeq(corr.correctionId, 'MCPC');
      if (mCorr) this.phase03Store.docSequence.seed('PAYMENT_CORRECTION', 'MCPC', mCorr.fy, mCorr.seq);
    }
    const aptPrefix = this.phase03Store.globalConfig.prefixes.APPOINTMENT || 'MAP';
    for (const apt of this.appointments) {
      const mApt = parsePrefixSeq(apt.appointmentId, aptPrefix);
      if (mApt) {
        this.phase03Store.docSequence.seed('APPOINTMENT', aptPrefix, mApt.fy, mApt.seq);
      }
      if (apt.appointmentDate && typeof apt.tokenSequence === 'number') {
        this.appointmentTokenSequences[apt.appointmentDate] = Math.max(
          this.appointmentTokenSequences[apt.appointmentDate] ?? 0,
          apt.tokenSequence
        );
      }
    }
  }

  public sanitizePublicDocument(doc: ApplicationDocumentRecord) {
    const { contentBase64: _omit, ...safe } = doc;
    return safe;
  }

  public computeDocumentChecklist(
    app: ErpApplication,
    preFilteredAppDocs?: ApplicationDocumentRecord[]
  ) {
    const appDocs = preFilteredAppDocs
      ? preFilteredAppDocs.filter((d) => !d.deletedAt)
      : this.documents.filter((d) => d.applicationNo === app.applicationNo && !d.deletedAt);
    const reqDefs = (app.serviceSnapshot.requiredDocsSnapshot || []).filter(
      (d) => d.enabled !== false
    );
    const mandatoryDefs = reqDefs.filter((d) => d.required !== false);
    const optionalDefs = reqDefs.filter((d) => d.required === false);

    let verifiedCount = 0;
    let pendingCount = 0;
    let rejectedCount = 0;

    for (const doc of appDocs) {
      if (doc.verificationStatus === 'Verified') verifiedCount += 1;
      else if (doc.verificationStatus === 'Pending') pendingCount += 1;
      else if (doc.verificationStatus === 'Rejected') rejectedCount += 1;
    }

    const activeSatisfyingDocs = appDocs.filter((d) => d.verificationStatus !== 'Rejected');
    const isDefSatisfied = (def: ServiceRequiredDocumentDef) => {
      const defKey = String(def.docKey || '').trim().toLowerCase();
      const defCat = String(def.category || '').trim().toLowerCase();
      return activeSatisfyingDocs.some((doc) => {
        const docKey = String(doc.docKey || '').trim().toLowerCase();
        const docCat = String(doc.category || '').trim().toLowerCase();
        if (defKey && docKey === defKey) return true;
        if (
          defKey === 'applicant_id_proof' &&
          (docKey === 'aadhaar_copy' ||
            docCat.includes('aadhaar') ||
            docCat.includes('identity'))
        ) {
          return true;
        }
        if (defCat && docCat === defCat) return true;
        return false;
      });
    };

    const missingRequiredDefs = mandatoryDefs.filter((def) => !isDefSatisfied(def));
    const uploadedMandatoryCount = mandatoryDefs.length - missingRequiredDefs.length;
    const missingRequiredLabels = missingRequiredDefs.map((d) => d.label);

    return {
      requiredDocuments: mandatoryDefs.length,
      optionalDocuments: optionalDefs.length,
      uploadedDocuments: appDocs.length,
      uploadedMandatoryCount,
      verifiedDocuments: verifiedCount,
      pendingVerification: pendingCount,
      rejectedDocuments: rejectedCount,
      missingCount: missingRequiredLabels.length,
      missingRequiredLabels,
      isSubmissionReady:
        missingRequiredLabels.length === 0 || Boolean(app.mandatoryDocExceptionReason?.trim()),
    };
  }

  private readonly slaDueMsCache = new Map<string, number>();

  public computeSlaStatus(app: ErpApplication) {
    if (app.status === 'Cancelled' || app.status === 'Rejected') {
      return { label: 'Closed', badge: 'neutral' as const };
    }
    const now = Date.now();
    let dueMs = this.slaDueMsCache.get(app.expectedCompletionDate);
    if (dueMs === undefined) {
      dueMs = new Date(`${app.expectedCompletionDate}T23:59:59+05:30`).getTime();
      if (this.slaDueMsCache.size > 2000) this.slaDueMsCache.clear();
      this.slaDueMsCache.set(app.expectedCompletionDate, dueMs);
    }

    if (app.status === 'Completed' || app.status === 'Approved') {
      const completedMs = app.actualCompletionDate
        ? new Date(app.actualCompletionDate).getTime()
        : now;
      return completedMs <= dueMs
        ? { label: 'Completed Within SLA', badge: 'success' as const }
        : { label: 'Completed After SLA', badge: 'warning' as const };
    }

    if (app.status === 'Pending Customer' || app.status === 'Pending Office' || app.status === 'On Hold') {
      return { label: 'SLA Paused', badge: 'neutral' as const };
    }

    const hoursLeft = (dueMs - now) / (1000 * 60 * 60);
    if (hoursLeft < 0) return { label: 'Overdue', badge: 'danger' as const };
    if (hoursLeft <= 48) return { label: 'Approaching Deadline', badge: 'warning' as const };
    return { label: 'Within SLA', badge: 'success' as const };
  }

  public validateDynamicFormData(
    fields: DynamicFormFieldDef[],
    submitted: Record<string, unknown>,
    enforceRequired: boolean
  ): { valid: boolean; errors: Record<string, string>; cleaned: Record<string, unknown> } {
    const errors: Record<string, string> = {};
    const cleaned: Record<string, unknown> = {};
    const enabledFields = fields.filter((f) => f.enabled);
    const allowedKeys = new Set(enabledFields.map((f) => f.fieldKey));

    // Reject unexpected manipulated keys
    for (const key of Object.keys(submitted ?? {})) {
      if (!allowedKeys.has(key)) {
        errors[key] = `Unexpected form field "${key}" rejected by server schema validation.`;
      }
    }

    for (const field of enabledFields) {
      const raw = submitted?.[field.fieldKey];
      const strVal = raw === undefined || raw === null ? '' : String(raw).trim();

      if (enforceRequired && field.required) {
        if (field.fieldType === 'checkbox' && raw !== true && strVal !== 'true') {
          errors[field.fieldKey] = `${field.label} must be checked.`;
          continue;
        }
        if (field.fieldType === 'multi_select') {
          if (!Array.isArray(raw) || raw.length === 0) {
            errors[field.fieldKey] = `${field.label} requires at least one selection.`;
            continue;
          }
        } else if (!strVal) {
          errors[field.fieldKey] = `${field.label} is required.`;
          continue;
        }
      }

      if (!strVal && field.fieldType !== 'multi_select' && field.fieldType !== 'checkbox') {
        cleaned[field.fieldKey] = '';
        continue;
      }

      switch (field.fieldType) {
        case 'number': {
          const num = Number(raw);
          if (Number.isNaN(num)) {
            errors[field.fieldKey] = `${field.label} must be a valid number.`;
          } else {
            if (field.minValue !== undefined && num < field.minValue) {
              errors[field.fieldKey] = `${field.label} must be at least ${field.minValue}.`;
            }
            if (field.maxValue !== undefined && num > field.maxValue) {
              errors[field.fieldKey] = `${field.label} must not exceed ${field.maxValue}.`;
            }
            cleaned[field.fieldKey] = num;
          }
          break;
        }
        case 'mobile': {
          const digits = strVal.replace(/[\s+-]/g, '');
          if (!/^(91)?[6-9]\d{9}$|^\d{10,14}$/.test(digits)) {
            errors[field.fieldKey] = `${field.label} must be a valid mobile number.`;
          } else {
            cleaned[field.fieldKey] = sanitizeText(strVal);
          }
          break;
        }
        case 'email': {
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(strVal)) {
            errors[field.fieldKey] = `${field.label} must be a valid email address.`;
          } else {
            cleaned[field.fieldKey] = sanitizeText(strVal);
          }
          break;
        }
        case 'date': {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(strVal) && !/^\d{2}\/\d{2}\/\d{4}$/.test(strVal)) {
            errors[field.fieldKey] = `${field.label} must be a valid date.`;
          } else {
            cleaned[field.fieldKey] = strVal;
          }
          break;
        }
        case 'aadhaar': {
          const maskedMatch = /^X{4}-?X{4}-?(\d{4}|\d{12})$/i.exec(strVal);
          if (maskedMatch) {
            cleaned[field.fieldKey] = maskAadhaar(maskedMatch[1].slice(-4));
            break;
          }
          const digits = strVal.replace(/[\s-]/g, '');
          if (!/^\d{12}$/.test(digits)) {
            errors[field.fieldKey] = `${field.label} must be 12 digits or masked format (XXXX-XXXX-1234).`;
          } else {
            cleaned[field.fieldKey] = maskAadhaar(digits.slice(-4));
          }
          break;
        }
        case 'pan': {
          const upper = strVal.toUpperCase();
          if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(upper)) {
            errors[field.fieldKey] = `${field.label} must match Indian PAN format (ABCDE1234F).`;
          } else {
            cleaned[field.fieldKey] = upper;
          }
          break;
        }
        case 'dropdown':
        case 'radio': {
          const opts = field.options ?? [];
          if (opts.length > 0 && !opts.includes(strVal)) {
            errors[field.fieldKey] = `${field.label} selection is invalid.`;
          } else {
            cleaned[field.fieldKey] = strVal;
          }
          break;
        }
        case 'yes_no': {
          if (!['Yes', 'No'].includes(strVal)) {
            errors[field.fieldKey] = `${field.label} must be Yes or No.`;
          } else {
            cleaned[field.fieldKey] = strVal;
          }
          break;
        }
        case 'multi_select': {
          const arr = Array.isArray(raw) ? raw.map(String) : [];
          const opts = field.options ?? [];
          const invalidChoice = arr.find((item) => opts.length > 0 && !opts.includes(item));
          if (invalidChoice) {
            errors[field.fieldKey] = `${field.label} contains invalid selection "${invalidChoice}".`;
          } else {
            cleaned[field.fieldKey] = arr;
          }
          break;
        }
        case 'checkbox': {
          cleaned[field.fieldKey] = Boolean(raw === true || strVal === 'true');
          break;
        }
        default: {
          cleaned[field.fieldKey] = sanitizeText(strVal);
          break;
        }
      }
    }

    return {
      valid: Object.keys(errors).length === 0,
      errors,
      cleaned,
    };
  }

  public dispatchNotification(params: {
    customer: ErpCustomer;
    applicationNo?: string;
    channel: 'DASHBOARD' | 'SMS' | 'EMAIL_SMTP' | 'WHATSAPP';
    eventKey: string;
    consentCategory: ConsentCategoryKey;
    messagePreview: string;
    actorUserId: string;
  }): ErpNotificationDispatch {
    const consent = params.customer.consents.find((c) => c.category === params.consentCategory);
    const consentGranted = Boolean(consent?.granted);

    let recipient = params.customer.mobile;
    if (params.channel === 'EMAIL_SMTP') recipient = params.customer.email || 'Not Provided';
    if (params.channel === 'WHATSAPP') recipient = params.customer.whatsapp || params.customer.mobile;
    if (params.channel === 'DASHBOARD') recipient = params.customer.customerId;

    let status: ErpNotificationDispatch['status'] = 'Delivered (Internal)';
    let statusReason = 'Recorded inside MUN COMPUTER dashboard alert queue.';

    if (params.channel !== 'DASHBOARD') {
      if (!consentGranted) {
        status = 'Skipped (No Consent)';
        statusReason = `Blocked: Customer has not granted ${params.consentCategory}.`;
      } else {
        const integration = this.phase03Store.apiIntegrations.find((i) => i.channel === params.channel);
        if (!integration?.isConfigured) {
          status = 'Not Configured';
          statusReason = `${params.channel} gateway credentials are not configured in Master Settings.`;
        } else {
          status = 'Pending Provider';
          statusReason = `Queued for ${integration.providerName}; live delivery webhook confirmation pending.`;
        }
      }
    }

    const record: ErpNotificationDispatch = {
      id: this.nextNumericId('notif'),
      applicationNo: params.applicationNo,
      customerId: params.customer.customerId,
      channel: params.channel,
      eventKey: params.eventKey,
      recipient,
      messagePreview: sanitizeText(params.messagePreview),
      consentChecked: true,
      consentGranted,
      status,
      statusReason,
      createdBy: params.actorUserId,
      createdAt: new Date().toISOString(),
    };
    this.notifications.unshift(record);
    return record;
  }

  public runAutomationsForEvent(params: {
    trigger:
      | 'APPLICATION_CREATED'
      | 'APPLICATION_SUBMITTED'
      | 'STATUS_CHANGED'
      | 'DOCUMENT_UPLOADED'
      | 'DOCUMENT_VERIFIED'
      | 'DOCUMENT_REJECTED'
      | 'PAYMENT_RECEIVED'
      | 'PAYMENT_PENDING'
      | 'APPLICATION_COMPLETED';
    app: ErpApplication;
    actorUserId: string;
    actorRole: RoleName;
  }): void {
    const svc = this.services.find((s) => s.serviceId === params.app.serviceId);
    if (!svc) return;

    for (const rule of svc.automationRules) {
      if (!rule.enabled || rule.trigger !== params.trigger) continue;
      if (rule.conditionStatus && rule.conditionStatus !== 'ANY' && rule.conditionStatus !== params.app.status) {
        continue;
      }

      try {
        if (rule.actionType === 'CREATE_FOLLOWUP') {
          const due = addDaysIso(new Date().toISOString(), Number(rule.actionParam || '2'));
          this.followUps.unshift({
            id: this.nextNumericId('followUp'),
            applicationNo: params.app.applicationNo,
            followUpDate: due,
            followUpTime: '11:00',
            reason: `Automation: ${rule.name}`,
            assignedStaffId: params.app.assignedStaffId || 'Unassigned',
            status: 'Pending',
            remarks: 'Auto-created by service automation rule.',
            createdBy: 'SYSTEM_AUTOMATION',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });
        } else if (rule.actionType === 'ASSIGN_COUNTER' && !params.app.assignedCounterCode) {
          params.app.assignedCounterCode = rule.actionParam || 'COUNTER-2';
        } else if (rule.actionType === 'GENERATE_NOTIFICATION') {
          const customer = this.customers.find((c) => c.customerId === params.app.customerId);
          if (customer) {
            this.dispatchNotification({
              customer,
              applicationNo: params.app.applicationNo,
              channel: 'DASHBOARD',
              eventKey: params.trigger,
              consentCategory: 'STATUS_UPDATE_CONSENT',
              messagePreview: `${params.app.applicationNo} (${params.app.serviceSnapshot.name}): ${params.app.status}`,
              actorUserId: 'SYSTEM_AUTOMATION',
            });
          }
        }
        rule.executionCount += 1;
        rule.lastRunAt = new Date().toISOString();
      } catch (err) {
        rule.lastError = err instanceof Error ? err.message : 'Execution failed';
      }
    }
  }

  private seedEnterpriseBaseline(): void {
    const now = '2026-11-16T09:00:00.000Z';

    // 1. Production Clean State: Customers list starts clean with zero sample records
    this.customers = [];

    // 2. Service Categories (Exact 21 Categories)
    this.serviceCategories = CATALOG_CATEGORIES_21.map((cat) => {
      const id = this.nextNumericId('category');
      return {
        id,
        code: cat.code,
        name: cat.name,
        description: cat.description,
        displayOrder: cat.displayOrder,
        status: 'active' as const,
        proposedBy: 'MC2627110001',
        approvedBy: 'MC2627110001',
        createdBy: 'MC2627110001',
        updatedBy: 'MC2627110001',
        createdAt: now,
        updatedAt: now,
      };
    });

    // 2b. Service Subcategories (All Subcategories preserve immutable ids/codes & link by unique categoryId)
    let maxSubId = 0;
    const subIdByCode = new Map<string, number>();
    this.serviceSubcategories = CATALOG_SUBCATEGORIES.map((sub) => {
      maxSubId = Math.max(maxSubId, sub.id);
      subIdByCode.set(sub.code, sub.id);
      return {
        id: sub.id,
        code: sub.code,
        categoryId: sub.categoryId,
        categoryName: sub.categoryName,
        name: sub.name,
        description: sub.description,
        displayOrder: sub.displayOrder,
        status: 'active' as const,
        createdBy: 'MC2627110001',
        updatedBy: 'MC2627110001',
        createdAt: now,
        updatedAt: now,
      };
    });
    this.nextIds.subcategory = Math.max(this.nextIds.subcategory, maxSubId + 1);

    // 3. Complete Services Catalog Integration (Category -> Subcategory -> Individual Service)
    this.services = CATALOG_SERVICES_675.map((def) => {
      const numId = this.nextNumericId('service');
      this.issuedServiceCodes.add(def.serviceCode);
      return {
        id: numId,
        serviceId: def.serviceId,
        serviceCode: def.serviceCode,
        name: def.name,
        categoryId: def.categoryId,
        categoryName: def.categoryName,
        subcategoryId: subIdByCode.get(def.subcategoryCode) ?? def.subcategoryId,
        subcategoryName: def.subcategoryName,
        ...(def.pvcCardTypeId ? { pvcCardTypeId: def.pvcCardTypeId } : {}),
        description: def.description,
        serviceCharge: 0,
        serviceCost: 0,
        govtFee: 0,
        additionalCharges: 0,
        totalCustomerCharge: 0,
        customerCharge: 0,
        profitAmount: 0,
        status: 'Active',
        availability: 'Available',
        serviceInstructions: def.serviceInstructions,
        termsAndConditions: def.serviceInstructions,
        displayOrder: def.displayOrder,
        sla: {
          processingMode: 'FIXED',
          expectedDays: def.expectedDays,
          minDays: 1,
          maxDays: Math.max(def.expectedDays + 2, 3),
          dayType: 'WORKING',
          excludeHolidays: true,
          startEvent: 'ON_SUBMIT',
          pauseOnStatuses: ['Pending Customer', 'Pending Office', 'On Hold'],
          warningThresholdPct: 75,
          breachThresholdHours: 72,
          escalateToManagerAtWarning: true,
          escalateToAdminAtBreach: true,
        },
        requiredDocuments: def.requiredDocuments.map((d) => ({
          docKey: d.docKey,
          label: d.label,
          category: d.category,
          required: d.required,
          allowMultiple: false,
          allowedFormats: ['PDF', 'JPG', 'JPEG', 'PNG'] as Array<'PDF' | 'JPG' | 'JPEG' | 'PNG'>,
          maxSizeMb: 10,
          instructions: 'Valid government identity proof.',
          enabled: true,
        })),
        currentFormVersion: 1,
        formVersions: [
          {
            versionNo: 1,
            publishedAt: now,
            publishedBy: 'MC2627110001',
            status: 'published',
            fields:
              Array.isArray(def.formFields) && def.formFields.length > 0
                ? def.formFields.map((f) => ({ ...f }))
                : [
                    { fieldKey: 'applicant_name', label: 'Applicant Full Name', fieldType: 'short_text', required: true, displayOrder: 1, enabled: true },
                    { fieldKey: 'applicant_mobile', label: 'Mobile Number', fieldType: 'mobile', required: true, displayOrder: 2, enabled: true },
                    { fieldKey: 'service_notes', label: 'Service Request Notes / Details', fieldType: 'long_text', required: false, displayOrder: 3, enabled: true },
                  ],
          },
        ],
        automationRules: [
          {
            id: 'AUTO-GEN-1',
            name: 'Auto-generate Application Reference Number',
            trigger: 'APPLICATION_SUBMITTED',
            conditionStatus: 'Submitted',
            actionType: 'GENERATE_REF_NO',
            actionParam: 'MCS_PREFIX',
            enabled: true,
            versionNo: 1,
            executionCount: 0,
            lastRunAt: null,
            lastError: null,
          },
        ],
        processingTimeHistory: [],
        deletedAt: null,
        createdBy: 'MC2627110001',
        updatedBy: 'MC2627110001',
        createdAt: now,
        updatedAt: now,
      };
    });
    for (const retiredCode of RETIRED_SEED_SERVICE_CODES) {
      this.issuedServiceCodes.add(retiredCode);
    }
    this.serviceCodeSequences['2627'] = MAX_SEEDED_SERVICE_NUM;
    this.phase03Store.docSequence.seed('SERVICE', 'MCS', '2026-27', MAX_SEEDED_SERVICE_NUM);

    // 4. Default 7 Dynamic Reference Fields (Section 4 & 36)
    const refDefs: Array<[string, string, 'text' | 'number' | 'date', 'NONE' | 'GLOBAL' | 'PER_SERVICE']> = [
      ['application_number', 'Application Number', 'text', 'PER_SERVICE'],
      ['acknowledgement_number', 'Acknowledgement Number', 'text', 'GLOBAL'],
      ['external_reference_number', 'External Reference Number', 'text', 'NONE'],
      ['tracking_number', 'Tracking Number', 'text', 'NONE'],
      ['transaction_id', 'Transaction ID', 'text', 'GLOBAL'],
      ['receipt_number', 'Receipt Number', 'text', 'NONE'],
      ['department_reference_number', 'Department Reference Number', 'text', 'NONE'],
    ];

    this.referenceFields = refDefs.map(([fieldKey, label, inputType, uniqueScope]) => ({
      id: this.nextNumericId('refField'),
      fieldKey,
      label,
      inputType,
      serviceId: 'ALL',
      required: false,
      uniqueScope,
      enabled: true,
      createdBy: 'MC2627110001',
      createdAt: now,
    }));

    // 5. Production Clean State: Applications, Payments, Deliveries, Documents, Follow-ups & Expenses start empty
    this.applications = [];
    this.payments = [];
    this.deliveries = [];
    this.documents = [];
    this.followUps = [];
    this.expenses = [];
    this.reindexServiceDisplayOrder();
  }

  public syncCatalog675(
    actorUserId = 'MC2627110001',
    options?: { restoreDeleted?: boolean }
  ): void {
    const restoreDeleted = Boolean(options?.restoreDeleted);
    if (restoreDeleted) {
      this.deletedCategoryCodes.clear();
      this.deletedSubcategoryCodes.clear();
      this.deletedServiceIds.clear();
      this.deletedServiceCodes.clear();
      this.deletedServiceNames.clear();
    }

    const now = new Date().toISOString();
    for (const cat of CATALOG_CATEGORIES_21) {
      if (!restoreDeleted && this.deletedCategoryCodes.has(cat.code)) continue;
      if (!this.serviceCategories.some((c) => c.code === cat.code)) {
        const id = Math.max(this.nextNumericId('category'), cat.id);
        this.serviceCategories.push({
          id,
          code: cat.code,
          name: cat.name,
          description: cat.description,
          displayOrder: cat.displayOrder,
          status: 'active',
          proposedBy: actorUserId,
          approvedBy: actorUserId,
          createdBy: actorUserId,
          updatedBy: actorUserId,
          createdAt: now,
          updatedAt: now,
        });
      }
    }

    const activeCatIds = new Set(this.serviceCategories.map((c) => c.id));
    for (const sub of CATALOG_SUBCATEGORIES) {
      if (!restoreDeleted && this.deletedSubcategoryCodes.has(sub.code)) continue;
      if (!restoreDeleted && !activeCatIds.has(sub.categoryId)) continue;
      if (!this.serviceSubcategories.some((sc) => sc.code === sub.code)) {
        const id = Math.max(this.nextNumericId('subcategory'), sub.id);
        this.serviceSubcategories.push({
          id,
          code: sub.code,
          categoryId: sub.categoryId,
          categoryName: sub.categoryName,
          name: sub.name,
          description: sub.description,
          displayOrder: sub.displayOrder,
          status: 'active',
          createdBy: actorUserId,
          updatedBy: actorUserId,
          createdAt: now,
          updatedAt: now,
        });
      }
    }

    this.deduplicateServicesByName();
    this.syncSequencesFromCollections();
    const existingNormalizedNames = new Set(
      this.services
        .filter((s) => !s.deletedAt)
        .map((s) => normalizeServiceName(s.name))
        .filter(Boolean)
    );
    const additiveAllocatableNames = new Set(
      ADDITIVE_PAN_TAX_SERVICE_NAMES.map((name) => normalizeServiceName(name))
    );

    for (const def of CATALOG_SERVICES_675) {
      const normName = normalizeServiceName(def.name);
      const isAdditiveAllocatable = additiveAllocatableNames.has(normName);
      if (
        !restoreDeleted &&
        (this.deletedServiceIds.has(def.serviceId) ||
          this.deletedServiceCodes.has(def.serviceCode) ||
          (normName && this.deletedServiceNames.has(normName)) ||
          !activeCatIds.has(def.categoryId))
      ) {
        continue;
      }

      const existingMatch = this.services.find(
        (s) => s.serviceId === def.serviceId || s.serviceCode === def.serviceCode
      );
      if (normName && existingNormalizedNames.has(normName)) {
        if (existingMatch && !existingMatch.deletedAt && def.categoryCode === AGRICULTURE_CATEGORY_CODE) {
          this.standardizePersistedCat22Service(existingMatch, def, actorUserId, now);
        }
        continue;
      }

      let targetServiceId = def.serviceId;
      let targetServiceCode = def.serviceCode;
      let targetDisplayOrder = def.displayOrder;

      if (existingMatch) {
        if (!isAdditiveAllocatable) {
          if (!existingMatch.deletedAt && def.categoryCode === AGRICULTURE_CATEGORY_CODE) {
            this.standardizePersistedCat22Service(existingMatch, def, actorUserId, now);
          }
          continue;
        }

        // Collision on an existing custom service at this slot: preserve custom service untouched and allocate next free sequential ID/code
        let nextIdCandidate = this.phase03Store.docSequence.allocateNextSync('SERVICE', 'MCS');
        while (
          this.deletedServiceIds.has(nextIdCandidate) ||
          this.services.some((s) => s.serviceId === nextIdCandidate)
        ) {
          nextIdCandidate = this.phase03Store.docSequence.allocateNextSync('SERVICE', 'MCS');
        }
        targetServiceId = nextIdCandidate;
        targetServiceCode = this.allocateNextServiceCodeSync().serviceCode;
        targetDisplayOrder = this.services.filter((s) => !s.deletedAt).length + 1;
      }

      if (normName) existingNormalizedNames.add(normName);
      const numId = Math.max(this.nextNumericId('service'), def.id);
      this.issuedServiceCodes.add(targetServiceCode);
      this.services.push({
        id: numId,
        serviceId: targetServiceId,
        serviceCode: targetServiceCode,
        name: def.name,
        categoryId: def.categoryId,
        categoryName: def.categoryName,
        subcategoryId: def.subcategoryId,
        subcategoryName: def.subcategoryName,
        ...(def.pvcCardTypeId ? { pvcCardTypeId: def.pvcCardTypeId } : {}),
        description: def.description,
        serviceCharge: 0,
        serviceCost: 0,
        govtFee: 0,
        additionalCharges: 0,
        totalCustomerCharge: 0,
        customerCharge: 0,
        profitAmount: 0,
        status: 'Active',
        availability: 'Available',
        serviceInstructions: def.serviceInstructions,
        termsAndConditions: def.serviceInstructions,
        displayOrder: targetDisplayOrder,
          sla: {
            processingMode: 'FIXED',
            expectedDays: def.expectedDays,
            minDays: 1,
            maxDays: Math.max(def.expectedDays + 2, 3),
            dayType: 'WORKING',
            excludeHolidays: true,
            startEvent: 'ON_SUBMIT',
            pauseOnStatuses: ['Pending Customer', 'Pending Office', 'On Hold'],
            warningThresholdPct: 75,
            breachThresholdHours: 72,
            escalateToManagerAtWarning: true,
            escalateToAdminAtBreach: true,
          },
          requiredDocuments: def.requiredDocuments.map((d) => ({
            docKey: d.docKey,
            label: d.label,
            category: d.category,
            required: d.required,
            allowMultiple: false,
            allowedFormats: ['PDF', 'JPG', 'JPEG', 'PNG'] as Array<'PDF' | 'JPG' | 'JPEG' | 'PNG'>,
            maxSizeMb: 10,
            instructions: 'Valid government identity proof.',
            enabled: true,
          })),
          currentFormVersion: 1,
          formVersions: [
            {
              versionNo: 1,
              publishedAt: now,
              publishedBy: actorUserId,
              status: 'published',
              fields:
                Array.isArray(def.formFields) && def.formFields.length > 0
                  ? def.formFields.map((f) => ({ ...f }))
                  : [
                      { fieldKey: 'applicant_name', label: 'Applicant Full Name', fieldType: 'short_text', required: true, displayOrder: 1, enabled: true },
                      { fieldKey: 'applicant_mobile', label: 'Mobile Number', fieldType: 'mobile', required: true, displayOrder: 2, enabled: true },
                      { fieldKey: 'service_notes', label: 'Service Request Notes / Details', fieldType: 'long_text', required: false, displayOrder: 3, enabled: true },
                    ],
            },
          ],
          automationRules: [
            {
              id: 'AUTO-GEN-1',
              name: 'Auto-generate Application Reference Number',
              trigger: 'APPLICATION_SUBMITTED',
              conditionStatus: 'Submitted',
              actionType: 'GENERATE_REF_NO',
              actionParam: 'MCS_PREFIX',
              enabled: true,
              versionNo: 1,
              executionCount: 0,
              lastRunAt: null,
              lastError: null,
            },
          ],
          processingTimeHistory: [],
        deletedAt: null,
        createdBy: actorUserId,
        updatedBy: actorUserId,
        createdAt: now,
        updatedAt: now,
      });
    }
    for (const retiredCode of RETIRED_SEED_SERVICE_CODES) {
      this.issuedServiceCodes.add(retiredCode);
    }
    this.serviceCodeSequences['2627'] = Math.max(
      this.serviceCodeSequences['2627'] ?? 0,
      MAX_SEEDED_SERVICE_NUM
    );
    this.phase03Store.docSequence.seed('SERVICE', 'MCS', '2026-27', MAX_SEEDED_SERVICE_NUM);
    this.backfillPvcServiceMappings();
    this.reindexServiceDisplayOrder();
    this.syncSequencesFromCollections();
  }

  private standardizeHydratedCat22Services(actorUserId = 'SYSTEM'): void {
    const now = new Date().toISOString();
    for (const def of CATALOG_SERVICES_675) {
      if (def.categoryCode !== AGRICULTURE_CATEGORY_CODE) continue;
      const existing = this.services.find(
        (s) => !s.deletedAt && (s.serviceId === def.serviceId || s.serviceCode === def.serviceCode)
      );
      if (existing) {
        this.standardizePersistedCat22Service(existing, def, actorUserId, now);
      }
    }
  }

  private standardizePersistedCat22Service(
    svc: ErpService,
    def: SeedServiceDef,
    actorUserId: string,
    now: string
  ): void {
    let changed = false;

    if (svc.categoryId === 1) {
      svc.categoryId = def.categoryId;
      svc.categoryName = def.categoryName;
      svc.subcategoryId = def.subcategoryId;
      svc.subcategoryName = def.subcategoryName;
      changed = true;
    }

    if (
      !svc.serviceInstructions ||
      svc.serviceInstructions === OLD_AGRICULTURE_INSTRUCTIONS ||
      /bank\s*account\s*&\s*ifsc/i.test(svc.serviceInstructions)
    ) {
      svc.serviceInstructions = AGRICULTURE_SERVICE_INSTRUCTIONS;
      changed = true;
    }
    if (
      svc.termsAndConditions === OLD_AGRICULTURE_INSTRUCTIONS ||
      (svc.termsAndConditions && /bank\s*account\s*&\s*ifsc/i.test(svc.termsAndConditions))
    ) {
      svc.termsAndConditions = AGRICULTURE_SERVICE_INSTRUCTIONS;
      changed = true;
    }

    const activeVer =
      svc.formVersions.find((v) => v.versionNo === svc.currentFormVersion) ??
      svc.formVersions[svc.formVersions.length - 1];
    const activeFields = activeVer?.fields ?? [];

    if (svc.serviceId === FARMER_ID_SERVICE_ID && Array.isArray(def.formFields) && def.formFields.length > 0) {
      const canonicalFieldsMatch =
        activeFields.length === def.formFields.length &&
        def.formFields.every((target, idx) => {
          const cur = activeFields[idx];
          if (!cur) return false;
          return (
            cur.fieldKey === target.fieldKey &&
            cur.label === target.label &&
            cur.fieldType === target.fieldType &&
            Boolean(cur.required) === Boolean(target.required) &&
            (cur.displayOrder ?? idx + 1) === (target.displayOrder ?? idx + 1) &&
            (cur.colSpan ?? 2) === (target.colSpan ?? 2) &&
            (cur.enabled !== false) === (target.enabled !== false)
          );
        });

      if (!canonicalFieldsMatch) {
        for (const v of svc.formVersions) {
          if (v.status === 'published') v.status = 'archived';
        }
        const nextVerNo = Math.max(0, ...svc.formVersions.map((v) => v.versionNo)) + 1;
        svc.formVersions.push({
          versionNo: nextVerNo,
          publishedAt: now,
          publishedBy: actorUserId,
          status: 'published',
          fields: def.formFields.map((f) => ({ ...f })),
        });
        svc.currentFormVersion = nextVerNo;
        changed = true;
      }
    } else {
      const hasRemovedKey = activeFields.some(
        (f) => f.fieldKey === 'land_khatian_dag' || f.fieldKey === 'bank_account_ifsc'
      );
      const missingSeparatedLand = ['mouza', 'jlNo', 'khatian', 'dagDetails'].some(
        (k) => !activeFields.some((f) => f.fieldKey === k)
      );
      const hasOldVillageLabel = activeFields.some(
        (f) => f.fieldKey === 'village_mouza_block' && f.label === 'Village / Mouza / Block'
      );

      if (hasRemovedKey || missingSeparatedLand || hasOldVillageLabel) {
        for (const v of svc.formVersions) {
          if (v.status === 'published') v.status = 'archived';
        }
        const nextVerNo = Math.max(0, ...svc.formVersions.map((v) => v.versionNo)) + 1;
        const standardizedFields = buildStandardizedCat22FormFields(activeFields, {
          requireCoreLand: false,
        }) as DynamicFormFieldDef[];
        svc.formVersions.push({
          versionNo: nextVerNo,
          publishedAt: now,
          publishedBy: actorUserId,
          status: 'published',
          fields: standardizedFields,
        });
        svc.currentFormVersion = nextVerNo;
        changed = true;
      }
    }

    if (changed) {
      svc.updatedBy = actorUserId;
      svc.updatedAt = now;
    }
  }

  public ensureWbsedclSlabsSeeded(): void {
    if (this.wbsedclChargeSlabs.length === 0) {
      const now = new Date().toISOString();
      this.wbsedclChargeSlabs = [
        { slabId: 'SLAB-1', fromAmount: 0, toAmount: 1000, charge: 10, status: 'active', version: 1, createdAt: now, updatedAt: now, updatedBy: 'SYSTEM' },
        { slabId: 'SLAB-2', fromAmount: 1001, toAmount: 2000, charge: 20, status: 'active', version: 1, createdAt: now, updatedAt: now, updatedBy: 'SYSTEM' },
        { slabId: 'SLAB-3', fromAmount: 2001, toAmount: 3499, charge: 30, status: 'active', version: 1, createdAt: now, updatedAt: now, updatedBy: 'SYSTEM' },
        { slabId: 'SLAB-4', fromAmount: 3500, toAmount: 10000, charge: 40, status: 'active', version: 1, createdAt: now, updatedAt: now, updatedBy: 'SYSTEM' },
      ];
    }
  }

  public computeWbsedclCharge(billAmount: number): { serviceCharge: number; slabId: string; slabVersion: number } {
    this.ensureWbsedclSlabsSeeded();
    const activeSlabs = this.wbsedclChargeSlabs.filter((s) => s.status === 'active').sort((a, b) => a.fromAmount - b.fromAmount);
    const matched = activeSlabs.find((s) => billAmount >= s.fromAmount && billAmount <= s.toAmount);
    if (matched) {
      return { serviceCharge: matched.charge, slabId: matched.slabId, slabVersion: matched.version };
    }
    const lastSlab = activeSlabs[activeSlabs.length - 1];
    if (lastSlab && billAmount > lastSlab.toAmount) {
      const extra = billAmount - lastSlab.toAmount;
      const extraSteps = Math.ceil(extra / 1000);
      const charge = lastSlab.charge + extraSteps * 10;
      return { serviceCharge: charge, slabId: lastSlab.slabId, slabVersion: lastSlab.version };
    }
    const charge = Math.max(10, Math.ceil(billAmount / 1000) * 10);
    return { serviceCharge: charge, slabId: 'DEFAULT', slabVersion: 1 };
  }
}
