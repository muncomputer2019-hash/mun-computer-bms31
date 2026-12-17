import crypto from 'node:crypto';
import { Express, Request, Response } from 'express';
import QRCode from 'qrcode';
import { SecurityStore } from './securityStore.js';
import { Phase03Store } from './phase03Store.js';
import { ErpStore } from './erpStore.js';
import {
  AppointmentRecord,
  AppointmentSettings,
  AppointmentSlotInfo,
  AppointmentStatus,
} from './erpTypes.js';
import { ModuleKey, PermissionType, ServerUser } from './types.js';
import {
  generateNumericOtp,
  generateToken,
  hmacOtp,
  sanitizeText,
  sha256,
  verifyTimingSafeHex,
} from './crypto.js';
import { getServerSecret } from './captchaCrypto.js';
import {
  isFast2SmsConfigured,
  resolveFast2SmsTemplateId,
  sendFast2SmsOtp,
  sendFast2SmsTemplateMessage,
} from './fast2smsService.js';
import {
  assertRequiredAdminFirestoreWrite,
  buildAuthoritativeAuthPersistenceError,
  FirestorePersistenceError,
  getFirebaseAdminFirestore,
  hydratePhase03IntegrationsFromFirebase,
  isAuthoritativeFirestoreRequired,
  isTestRuntimeWithoutEmulator,
  sanitizeKey,
  stripUndefinedDeep,
  syncAppointmentSettingsToFirebase,
  syncAppointmentToFirebase,
  syncNotificationToFirebase,
} from './firebaseAdminDb.js';
import {
  commitDirectOpsAtomic,
  hasContextDurableOrUncertainWrites,
  isFirestoreTimeoutError,
  operationContextStorage,
  runCoordinatorProtectedDirectWrite,
} from './firestoreRepo.js';
import { getClientIp } from './clientIp.js';
import {
  applyRateLimitHeaders,
  evaluateRequestRateLimit,
  formatRateLimitUnavailableMessage,
  resolveRateLimitPolicies,
  type RateLimitBackend,
} from './rateLimiter.js';
import { assertValidPdfBuffer } from './reports/pdfExportService.js';
import {
  AppointmentHolidayRecord,
  AppointmentServiceItem,
  DEFAULT_LUNCH_END_TIME,
  DEFAULT_LUNCH_START_TIME,
  DEFAULT_MAX_SERVICES_PER_APPOINTMENT,
  DEFAULT_OFFICE_END_TIME,
  DEFAULT_OFFICE_START_TIME,
  DEFAULT_SLOT_DURATION_MINUTES,
  MAX_SERVICES_PER_APPOINTMENT,
  MIN_SERVICES_PER_APPOINTMENT,
  ServiceAppointmentSetting,
  calculateCapacityUnits,
  calculateDayBookedUnits,
  evaluateSlotContiguousAvailability,
  formatDateTime12hIST,
  formatMinutesToHHMM,
  formatSlotRange12h,
  formatTime12h,
  generateOperatingDaySlots,
  getAppointmentCapacityUnits,
  getAppointmentEffectiveDurationMinutes,
  mapParentStatusToServiceItemStatus,
  normalizeTimeTo24h,
  parseTimeToMinutes,
  resolveBaseSlotMinutes,
  resolveMaxServicesPerAppointment,
  resolvePublicSlotsRequireOtp,
  resolveServiceDurationMinutes,
  synthesizeAppointmentServiceItems,
} from '../shared/appointmentHelpers.js';
import { COUNTER_1_KIOSK, COUNTER_2_SHOP } from './finance/counterMigration.js';

interface AuthedRequest extends Request {
  authUser?: ServerUser;
}

interface PublicOtpChallengeRecord {
  challengeId: string;
  mobile: string;
  bookingSessionId: string;
  otpHash: string;
  salt: string;
  attempts: number;
  maxAttempts: number;
  verified: boolean;
  consumed: boolean;
  createdAtMs: number;
  expiresAtMs: number;
}

interface VerifiedBookingTokenRecord {
  tokenHash: string;
  mobile: string;
  bookingSessionId: string;
  challengeId: string;
  verifiedAt: string;
  expiresAtMs: number;
  consumed: boolean;
}

const INACTIVE_SLOT_STATUSES = new Set<AppointmentStatus>(['Cancelled', 'Rescheduled']);
const OTP_TTL_MS = 5 * 60 * 1000;
const OTP_RESEND_COOLDOWN_MS = 45 * 1000;
const OTP_MAX_ATTEMPTS = 3;
const BOOKING_TOKEN_TTL_MS = 15 * 60 * 1000;
const SLOT_SESSION_TTL_MS = 15 * 60 * 1000;
const MOBILE_SEND_WINDOW_MS = 10 * 60 * 1000;
const MOBILE_MAX_SENDS_PER_WINDOW = 5;

interface SignedSlotSessionPayload {
  v: 1;
  purpose: 'PUBLIC_APPT_SLOTS';
  mobile: string;
  iat: number;
  exp: number;
}

function createSignedSlotSessionToken(mobile: string, ttlMs = SLOT_SESSION_TTL_MS): string {
  const now = Date.now();
  const payload: SignedSlotSessionPayload = {
    v: 1,
    purpose: 'PUBLIC_APPT_SLOTS',
    mobile,
    iat: now,
    exp: now + ttlMs,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sigHex = crypto
    .createHmac('sha256', getServerSecret())
    .update(payloadB64)
    .digest('hex');
  return `aptslot_${payloadB64}.${sigHex}`;
}

function verifySignedSlotSessionToken(
  rawToken: unknown
): { valid: true; mobile: string; exp: number } | { valid: false; reason: 'MISSING' | 'EXPIRED' | 'INVALID' } {
  const token = String(rawToken || '').trim();
  if (!token) return { valid: false, reason: 'MISSING' };
  if (!token.startsWith('aptslot_')) return { valid: false, reason: 'INVALID' };
  const body = token.slice('aptslot_'.length);
  const dotIdx = body.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx >= body.length - 1) return { valid: false, reason: 'INVALID' };
  const payloadB64 = body.slice(0, dotIdx);
  const sigHex = body.slice(dotIdx + 1);
  if (!/^[a-f0-9]+$/i.test(sigHex)) return { valid: false, reason: 'INVALID' };
  try {
    const expectedHex = crypto
      .createHmac('sha256', getServerSecret())
      .update(payloadB64)
      .digest('hex');
    if (!verifyTimingSafeHex(sigHex.toLowerCase(), expectedHex)) {
      return { valid: false, reason: 'INVALID' };
    }
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as Partial<SignedSlotSessionPayload>;
    if (
      parsed?.v !== 1 ||
      parsed?.purpose !== 'PUBLIC_APPT_SLOTS' ||
      typeof parsed.mobile !== 'string' ||
      !/^[6-9]\d{9}$/.test(parsed.mobile) ||
      typeof parsed.exp !== 'number' ||
      !Number.isFinite(parsed.exp)
    ) {
      return { valid: false, reason: 'INVALID' };
    }
    if (Date.now() > parsed.exp) {
      return { valid: false, reason: 'EXPIRED' };
    }
    return { valid: true, mobile: parsed.mobile, exp: parsed.exp };
  } catch {
    return { valid: false, reason: 'INVALID' };
  }
}

function ok(res: Response, data: unknown, message = 'OK', status = 200) {
  return res.status(status).json({
    success: true,
    message,
    data,
    meta: { timestamp: new Date().toISOString() },
  });
}

function fail(
  res: Response,
  message: string,
  status = 400,
  data: unknown = null
) {
  return res.status(status).json({
    success: false,
    message,
    data,
    meta: { timestamp: new Date().toISOString() },
  });
}

export function normalizeAppointmentMobile(raw: unknown): {
  valid: boolean;
  mobile: string;
  message?: string;
} {
  const cleaned = String(raw ?? '').replace(/\D/g, '');
  let normalized = cleaned;
  if (normalized.length === 12 && normalized.startsWith('91')) {
    normalized = normalized.slice(2);
  } else if (normalized.length === 11 && normalized.startsWith('0')) {
    normalized = normalized.slice(1);
  }
  if (!/^[6-9]\d{9}$/.test(normalized)) {
    return {
      valid: false,
      mobile: normalized.slice(-10),
      message: 'Enter a valid 10-digit Indian mobile number starting with 6-9.',
    };
  }
  return { valid: true, mobile: normalized };
}

function maskMobile(mobile: string): string {
  if (mobile.length < 4) return '******';
  return `${mobile.slice(0, 2)}XXXXXX${mobile.slice(-2)}`;
}

export function getTodayIstDate(now = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // Fallback below
  }
  const ist = new Date(now.getTime() + 330 * 60 * 1000);
  return ist.toISOString().slice(0, 10);
}

export function getCurrentIstMinutes(now = new Date()): number {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(now);
    let h = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
    const m = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
    if (h === 24) h = 0;
    return h * 60 + m;
  } catch {
    const ist = new Date(now.getTime() + 330 * 60 * 1000);
    return ist.getUTCHours() * 60 + ist.getUTCMinutes();
  }
}

export function addDaysIstDate(dateStr: string, days: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return dateStr;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  return d.toISOString().slice(0, 10);
}

export function getDayOfWeekIst(dateStr: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return -1;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay();
}

function isValidIsoDate(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  const check = new Date(Date.UTC(y, m - 1, d));
  return (
    check.getUTCFullYear() === y &&
    check.getUTCMonth() === m - 1 &&
    check.getUTCDate() === d
  );
}

function parseHhMmToMinutes(hhmm: string): number {
  const normalized = normalizeTimeTo24h(hhmm);
  if (!normalized) return -1;
  const [hhStr, mmStr] = normalized.split(':');
  return Number(hhStr) * 60 + Number(mmStr);
}

function formatMinutesToHhMm(totalMins: number): string {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, totalMins));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function formatSlotLabel(start: string, end: string): string {
  return formatSlotRange12h(start, end);
}

function sanitizeAppointmentForResponse(record: AppointmentRecord) {
  const { trackingTokenHash: _omit, ...safe } = record;
  return {
    ...safe,
    slotStartTimeDisplay: formatTime12h(safe.slotStartTime),
    slotEndTimeDisplay: formatTime12h(safe.slotEndTime),
    slotLabelDisplay: formatSlotRange12h(safe.slotStartTime, safe.slotEndTime),
  };
}

function sanitizeCustomerFacingAppointment(record: AppointmentRecord) {
  const {
    trackingTokenHash: _omitHash,
    capacityOverrideReason: _omitOverrideReason,
    capacityOverride: _omitOverrideFlag,
    assignedStaffId: _omitStaffId,
    otpChallengeId: _omitOtpChallenge,
    auditHistory: _omitAuditHistory,
    ...safe
  } = record as AppointmentRecord & { staffRemarks?: unknown };
  delete (safe as Record<string, unknown>).staffRemarks;
  const items = synthesizeAppointmentServiceItems(record);
  const totalFee =
    typeof record.totalFee === 'number' && Number.isFinite(record.totalFee)
      ? record.totalFee
      : items.reduce((sum, item) => sum + Number(item.feeSnapshot || 0), 0);
  const totalDurationMinutes =
    typeof record.totalDurationMinutes === 'number' && Number.isFinite(record.totalDurationMinutes)
      ? record.totalDurationMinutes
      : record.slotDurationMinutes;
  const totalCapacityUnits =
    typeof record.totalCapacityUnits === 'number' && Number.isFinite(record.totalCapacityUnits)
      ? record.totalCapacityUnits
      : getAppointmentCapacityUnits(record);

  return {
    ...safe,
    serviceItems: items,
    totalServices: record.totalServices ?? items.length,
    totalFee,
    totalDurationMinutes,
    totalCapacityUnits,
    assignedStaffName: null,
    auditHistory: [] as AppointmentRecord['auditHistory'],
    slotStartTimeDisplay: formatTime12h(safe.slotStartTime),
    slotEndTimeDisplay: formatTime12h(safe.slotEndTime),
    slotLabelDisplay: formatSlotRange12h(safe.slotStartTime, safe.slotEndTime),
  };
}

function formatDateDdMmYyyy(isoDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : isoDate;
}

function getCustomerReferenceNo(customer: { customerId: string; referenceNo?: string }): string {
  return (
    customer.referenceNo?.trim() ||
    (customer.customerId ? `MCR-${customer.customerId.replace(/^MCC-/, '')}` : '')
  );
}

function resolveLinkedCustomer(
  erp: ErpStore,
  params: { existingCustomerId?: string; referenceNumber?: string; mobile?: string }
) {
  const cleanCid = String(params.existingCustomerId || '').trim().toUpperCase();
  const cleanRef = String(params.referenceNumber || '').trim().toUpperCase();
  const cleanMob = normalizeAppointmentMobile(params.mobile || '').mobile;

  if (cleanCid) {
    const byId = erp.customers.find(
      (c) => !c.deletedAt && c.customerId.toUpperCase() === cleanCid
    );
    if (byId) return byId;
  }
  if (cleanRef) {
    const byRef = erp.customers.find(
      (c) => !c.deletedAt && getCustomerReferenceNo(c).toUpperCase() === cleanRef
    );
    if (byRef) return byRef;
  }
  if (cleanMob && cleanMob.length === 10) {
    const byMob = erp.customers.find(
      (c) => !c.deletedAt && c.mobile.slice(-10) === cleanMob
    );
    if (byMob) return byMob;
  }
  return undefined;
}

const ALLOWED_APPOINTMENT_COUNTERS = new Set<string>([COUNTER_1_KIOSK, COUNTER_2_SHOP]);

function findDuplicateActiveAppointment(
  erp: ErpStore,
  params: {
    mobile: string;
    serviceId?: string;
    serviceIds?: string[];
    appointmentDate: string;
    excludeAppointmentId?: string;
  }
): AppointmentRecord | undefined {
  const targetIds = new Set(
    (params.serviceIds && params.serviceIds.length > 0
      ? params.serviceIds
      : params.serviceId
        ? [params.serviceId]
        : []
    ).filter(Boolean)
  );
  if (targetIds.size === 0) return undefined;

  return erp.appointments.find((a) => {
    if (a.appointmentId === params.excludeAppointmentId) return false;
    if (a.mobile !== params.mobile || a.appointmentDate !== params.appointmentDate) return false;
    if (INACTIVE_SLOT_STATUSES.has(a.status) || a.status === 'Completed' || a.status === 'No Show') {
      return false;
    }
    const existingIds =
      Array.isArray(a.serviceItems) && a.serviceItems.length > 0
        ? a.serviceItems.filter((i) => i.serviceStatus !== 'Cancelled').map((i) => i.serviceId)
        : [a.serviceId];
    return existingIds.some((id) => targetIds.has(id));
  });
}

function findDuplicateServiceConflictDetail(
  erp: ErpStore,
  params: {
    mobile: string;
    serviceIds: string[];
    appointmentDate: string;
    excludeAppointmentId?: string;
  }
): { appointment: AppointmentRecord; serviceId: string } | null {
  const targetSet = new Set(params.serviceIds.filter(Boolean));
  for (const a of erp.appointments) {
    if (a.appointmentId === params.excludeAppointmentId) continue;
    if (a.mobile !== params.mobile || a.appointmentDate !== params.appointmentDate) continue;
    if (INACTIVE_SLOT_STATUSES.has(a.status) || a.status === 'Completed' || a.status === 'No Show') {
      continue;
    }
    const existingIds =
      Array.isArray(a.serviceItems) && a.serviceItems.length > 0
        ? a.serviceItems.filter((i) => i.serviceStatus !== 'Cancelled').map((i) => i.serviceId)
        : [a.serviceId];
    const matchedId = existingIds.find((id) => targetSet.has(id));
    if (matchedId) {
      return { appointment: a, serviceId: matchedId };
    }
  }
  return null;
}

function buildConfirmationSlip(
  record: AppointmentRecord,
  p3: Phase03Store
) {
  const cp = p3.companyProfile;
  const addressParts = [
    cp.addressLine,
    cp.postOffice ? `PO: ${cp.postOffice}` : '',
    cp.policeStation ? `PS: ${cp.policeStation}` : '',
    cp.district ? `Dist: ${cp.district}` : '',
    cp.stateName,
    cp.pinCode ? `PIN: ${cp.pinCode}` : '',
  ].filter(Boolean);

  const items = synthesizeAppointmentServiceItems(record);
  const totalServices = record.totalServices ?? items.length;
  const totalFee =
    typeof record.totalFee === 'number' && Number.isFinite(record.totalFee)
      ? record.totalFee
      : items.reduce((sum, i) => sum + Number(i.feeSnapshot || 0), 0);
  const totalDurationMinutes =
    typeof record.totalDurationMinutes === 'number' && Number.isFinite(record.totalDurationMinutes)
      ? record.totalDurationMinutes
      : record.slotDurationMinutes;
  const totalCapacityUnits =
    typeof record.totalCapacityUnits === 'number' && Number.isFinite(record.totalCapacityUnits)
      ? record.totalCapacityUnits
      : getAppointmentCapacityUnits(record);

  return {
    appointmentId: record.appointmentId,
    tokenNumber: record.tokenNumber,
    status: record.status,
    confirmationMode: record.confirmationMode,
    bookingSource: record.bookingSource,
    appointmentDate: record.appointmentDate,
    appointmentDateDisplay: formatDateDdMmYyyy(record.appointmentDate),
    slotStartTime: record.slotStartTime,
    slotEndTime: record.slotEndTime,
    slotStartTimeDisplay: formatTime12h(record.slotStartTime),
    slotEndTimeDisplay: formatTime12h(record.slotEndTime),
    appointmentTimeDisplay: `${formatTime12h(record.slotStartTime)} IST`,
    slotRangeIst: `${formatSlotRange12h(record.slotStartTime, record.slotEndTime)} IST`,
    slotLabel: formatSlotRange12h(record.slotStartTime, record.slotEndTime),
    slotDurationMinutes: record.slotDurationMinutes,
    serviceCode: record.serviceCode,
    serviceName: record.serviceName,
    categoryName: record.categoryName,
    estimatedCharge: record.estimatedCharge,
    serviceItems: items,
    totalServices,
    totalFee,
    totalDurationMinutes,
    totalCapacityUnits,
    customerName: record.customerName,
    fatherOrHusbandName: record.fatherOrHusbandName || '',
    mobile: record.mobile,
    existingCustomerId: record.existingCustomerId || '',
    referenceNumber: record.referenceNumber || '',
    remarks: record.remarks || '',
    assignedCounterCode: record.assignedCounterCode || 'Counter Allocation at Desk',
    assignedStaffName: record.assignedStaffName || 'Assigned at Check-In',
    qrPayload: record.qrPayload || record.appointmentId,
    bookedAt: record.createdAt,
    company: {
      companyName: cp.companyName,
      fullAddress: addressParts.join(', '),
      mobile: cp.mobile,
      whatsapp: cp.whatsapp,
      email: cp.email,
      website: cp.website,
      logoUrl: cp.logoUrl,
      stampUrl: cp.stampUrl,
      signatureUrl: cp.signatureUrl,
    },
    instructions: [
      `Arrive 10 minutes before your scheduled time (${formatTime12h(record.slotStartTime)} IST / ${formatSlotRange12h(record.slotStartTime, record.slotEndTime)}).`,
      'Carry original identity proof and supporting service documents.',
      `Present Appointment ID (${record.appointmentId}) or Token (${record.tokenNumber}) at the MUN COMPUTER counter.`,
    ],
  };
}

export type ScheduleServiceFilterRef =
  | string
  | string[]
  | {
      serviceId?: string;
      serviceIds?: string[];
      requiredDurationMinutes?: number;
      requiredUnits?: number;
      excludeAppointmentId?: string;
    };

function normalizeScheduleFilterRef(serviceRef?: ScheduleServiceFilterRef): {
  serviceIds: string[];
  requiredDurationOverride?: number;
  requiredUnitsOverride?: number;
  excludeAppointmentId?: string;
} {
  if (!serviceRef) return { serviceIds: [] };
  if (typeof serviceRef === 'string') {
    const clean = serviceRef.trim();
    return { serviceIds: clean ? [clean] : [] };
  }
  if (Array.isArray(serviceRef)) {
    return {
      serviceIds: serviceRef.map((s) => String(s || '').trim()).filter(Boolean),
    };
  }
  const ids =
    Array.isArray(serviceRef.serviceIds) && serviceRef.serviceIds.length > 0
      ? serviceRef.serviceIds.map((s) => String(s || '').trim()).filter(Boolean)
      : serviceRef.serviceId
        ? [String(serviceRef.serviceId).trim()].filter(Boolean)
        : [];
  return {
    serviceIds: ids,
    requiredDurationOverride: serviceRef.requiredDurationMinutes,
    requiredUnitsOverride: serviceRef.requiredUnits,
    excludeAppointmentId: serviceRef.excludeAppointmentId,
  };
}

export function resolveEffectiveDaySchedule(
  settings: AppointmentSettings,
  dateStr: string,
  serviceRef?: ScheduleServiceFilterRef
) {
  const {
    serviceIds,
    requiredDurationOverride,
    requiredUnitsOverride,
  } = normalizeScheduleFilterRef(serviceRef);
  const svcSetting =
    serviceIds.length === 1 ? settings.perServiceSettings?.[serviceIds[0]] : undefined;
  const bookingEnabled =
    serviceIds.length > 0
      ? serviceIds.every((id) => settings.perServiceSettings?.[id]?.bookingEnabled !== false)
      : true;
  let startTime = svcSetting?.startTime || settings.startTime || DEFAULT_OFFICE_START_TIME;
  let endTime = svcSetting?.endTime || settings.endTime || DEFAULT_OFFICE_END_TIME;
  const lunchBreakEnabled =
    svcSetting?.lunchBreakEnabled !== undefined
      ? svcSetting.lunchBreakEnabled
      : settings.lunchBreakEnabled !== false;
  let lunchStartTime = svcSetting?.lunchStartTime || settings.lunchStartTime || DEFAULT_LUNCH_START_TIME;
  let lunchEndTime = svcSetting?.lunchEndTime || settings.lunchEndTime || DEFAULT_LUNCH_END_TIME;
  const slotDurationMinutes = resolveBaseSlotMinutes(settings);

  const computedDurationMinutes =
    serviceIds.length > 0
      ? serviceIds.reduce((sum, id) => sum + resolveServiceDurationMinutes(id, settings), 0)
      : slotDurationMinutes;
  const requiredDurationMinutes =
    typeof requiredDurationOverride === 'number' &&
    Number.isFinite(requiredDurationOverride) &&
    requiredDurationOverride > 0
      ? Math.round(requiredDurationOverride)
      : computedDurationMinutes;
  const computedUnits =
    serviceIds.length > 0
      ? serviceIds.reduce(
          (sum, id) =>
            sum + calculateCapacityUnits(resolveServiceDurationMinutes(id, settings), slotDurationMinutes),
          0
        )
      : 1;
  const requiredUnits =
    typeof requiredUnitsOverride === 'number' &&
    Number.isFinite(requiredUnitsOverride) &&
    requiredUnitsOverride > 0
      ? Math.trunc(requiredUnitsOverride)
      : computedUnits;

  const workingDays =
    svcSetting?.workingDays && svcSetting.workingDays.length > 0
      ? svcSetting.workingDays
      : settings.workingDays;
  const maxCustomersPerSlot = Math.max(
    1,
    Math.min(20, Math.round(Number(svcSetting?.maxCustomersPerSlot || settings.maxCustomersPerSlot || 1)))
  );
  const advanceBookingDays = Math.max(
    1,
    Math.min(90, Math.round(Number(svcSetting?.advanceBookingDays || settings.advanceBookingDays || 7)))
  );
  const minAdvanceBookingMinutes = Math.max(
    0,
    Math.min(
      1440,
      Math.round(
        Number(
          svcSetting?.minAdvanceBookingMinutes !== undefined
            ? svcSetting.minAdvanceBookingMinutes
            : settings.minAdvanceBookingMinutes ?? 30
        )
      )
    )
  );

  const dow = getDayOfWeekIst(dateStr);
  const dateHolidays = (settings.holidays || []).filter((h) => h.date === dateStr);
  const specialWorking = dateHolidays.find((h) => h.type === 'SPECIAL_WORKING_DAY' || !h.isClosed);
  const closedHoliday =
    dateHolidays.find((h) => h.type === 'OFFICE_HOLIDAY' && h.isClosed) ||
    dateHolidays.find((h) => h.type === 'OFFICIAL_WB' && h.isClosed);

  let isWorkingDay = workingDays.includes(dow);
  let isHoliday = false;
  let isClosed = !isWorkingDay;
  let isSpecialWorkingDay = false;
  let holidayInfo: AppointmentHolidayRecord | null = null;
  let closedReason: string | null = !isWorkingDay
    ? dow === 0
      ? 'Sunday Weekly Off'
      : 'Non-Working Day'
    : null;

  if (specialWorking) {
    isWorkingDay = true;
    isHoliday = false;
    isClosed = false;
    isSpecialWorkingDay = true;
    holidayInfo = specialWorking;
    closedReason = null;
    if (specialWorking.customStartTime && parseHhMmToMinutes(specialWorking.customStartTime) >= 0) {
      startTime = specialWorking.customStartTime;
    }
    if (specialWorking.customEndTime && parseHhMmToMinutes(specialWorking.customEndTime) >= 0) {
      endTime = specialWorking.customEndTime;
    }
    if (specialWorking.customLunchStartTime && parseHhMmToMinutes(specialWorking.customLunchStartTime) >= 0) {
      lunchStartTime = specialWorking.customLunchStartTime;
    }
    if (specialWorking.customLunchEndTime && parseHhMmToMinutes(specialWorking.customLunchEndTime) >= 0) {
      lunchEndTime = specialWorking.customLunchEndTime;
    }
  } else if (closedHoliday) {
    isWorkingDay = false;
    isHoliday = true;
    isClosed = true;
    holidayInfo = closedHoliday;
    closedReason = closedHoliday.name;
  } else if (dow === 0) {
    isHoliday = false;
    isClosed = true;
  }

  const rawSlots = generateOperatingDaySlots({
    startTime,
    endTime,
    slotDurationMinutes,
    lunchBreakEnabled,
    lunchStartTime,
    lunchEndTime,
  });

  const hasCustomServiceDims = Boolean(
    svcSetting &&
      (svcSetting.startTime ||
        svcSetting.endTime ||
        svcSetting.lunchBreakEnabled !== undefined ||
        svcSetting.maxCustomersPerSlot)
  );
  const dailyCapacity =
    svcSetting?.dailyCapacity !== undefined && Number.isFinite(Number(svcSetting.dailyCapacity))
      ? Math.max(1, Math.trunc(Number(svcSetting.dailyCapacity)))
      : hasCustomServiceDims
      ? Math.max(1, rawSlots.length * maxCustomersPerSlot)
      : specialWorking && (specialWorking.customStartTime || specialWorking.customEndTime)
      ? Math.max(1, rawSlots.length * maxCustomersPerSlot)
      : Math.max(1, settings.dailyCapacity);

  return {
    bookingEnabled,
    startTime,
    endTime,
    lunchBreakEnabled,
    lunchStartTime,
    lunchEndTime,
    slotDurationMinutes,
    requiredDurationMinutes,
    requiredUnits,
    workingDays,
    maxCustomersPerSlot,
    advanceBookingDays,
    minAdvanceBookingMinutes,
    dailyCapacity,
    isWorkingDay,
    isHoliday,
    isClosed,
    isSpecialWorkingDay,
    holidayInfo,
    closedReason,
    rawSlots,
    serviceSettingsApplied: Boolean(svcSetting),
  };
}

function groupActiveAppointmentsByDate(erp: ErpStore): Map<string, AppointmentRecord[]> {
  const byDate = new Map<string, AppointmentRecord[]>();
  for (const a of erp.appointments) {
    if (INACTIVE_SLOT_STATUSES.has(a.status)) continue;
    const arr = byDate.get(a.appointmentDate);
    if (arr) arr.push(a);
    else byDate.set(a.appointmentDate, [a]);
  }
  return byDate;
}

export function generateSlotsForDate(
  erp: ErpStore,
  dateStr: string,
  now = new Date(),
  serviceRef?: ScheduleServiceFilterRef,
  includeNextLookup = true,
  preGroupedByDate?: Map<string, AppointmentRecord[]>,
  options?: { excludeAppointmentId?: string }
): {
  date: string;
  isWorkingDay: boolean;
  isClosed: boolean;
  isHoliday: boolean;
  isSpecialWorkingDay: boolean;
  closedReason: string | null;
  holidayInfo: AppointmentHolidayRecord | null;
  bookingEnabled: boolean;
  isPastDate: boolean;
  isWithinWindow: boolean;
  dailyCapacity: number;
  bookedCount: number;
  remainingCapacity: number;
  requiredDurationMinutes: number;
  requiredUnits: number;
  startTime: string;
  endTime: string;
  startTimeDisplay: string;
  endTimeDisplay: string;
  lunchBreakEnabled: boolean;
  lunchStartTime: string;
  lunchEndTime: string;
  lunchStartTimeDisplay: string;
  lunchEndTimeDisplay: string;
  slotDurationMinutes: number;
  maxCustomersPerSlot: number;
  minAdvanceBookingMinutes: number;
  nextAvailableWorkingDate?: string | null;
  nextAvailableSlot?: string | null;
  slots: AppointmentSlotInfo[];
} {
  const settings = erp.appointmentSettings;
  const normalizedRef = normalizeScheduleFilterRef(serviceRef);
  const excludeAppointmentId =
    options?.excludeAppointmentId || normalizedRef.excludeAppointmentId;
  const eff = resolveEffectiveDaySchedule(settings, dateStr, serviceRef);
  const todayIst = getTodayIstDate(now);
  const nowMinutesIst = getCurrentIstMinutes(now);
  const maxDateIst = addDaysIstDate(todayIst, Math.max(1, eff.advanceBookingDays));
  const isPastDate = dateStr < todayIst;
  const isWithinWindow = !isPastDate && dateStr <= maxDateIst;

  const dateIndex = preGroupedByDate ?? groupActiveAppointmentsByDate(erp);
  const dayAppointments = dateIndex.get(dateStr) ?? [];
  const bookedCount = calculateDayBookedUnits(dayAppointments, dateStr, excludeAppointmentId);
  const remainingCapacity = Math.max(0, eff.dailyCapacity - bookedCount);

  const slots: AppointmentSlotInfo[] = evaluateSlotContiguousAvailability({
    rawSlots: eff.rawSlots,
    dayAppointments,
    excludeAppointmentId,
    baseSlotMinutes: eff.slotDurationMinutes,
    requiredDurationMinutes: eff.requiredDurationMinutes,
    requiredUnits: eff.requiredUnits,
    dailyCapacity: eff.dailyCapacity,
    bookedUnitsForDay: bookedCount,
    maxCustomersPerSlot: eff.maxCustomersPerSlot,
    dayStartTime: eff.startTime,
    dayEndTime: eff.endTime,
    lunchBreakEnabled: eff.lunchBreakEnabled,
    lunchStartTime: eff.lunchStartTime,
    lunchEndTime: eff.lunchEndTime,
    isClosed: eff.isClosed,
    isWorkingDay: eff.isWorkingDay,
    bookingEnabled: eff.bookingEnabled,
    isPastDate,
    isWithinWindow,
    dateStr,
    todayIst,
    nowMinutesIst,
    minAdvanceBookingMinutes: eff.minAdvanceBookingMinutes,
  });

  let nextAvailableWorkingDate: string | null = null;
  let nextAvailableSlot: string | null = null;
  if (includeNextLookup) {
    const hasOpenToday =
      eff.bookingEnabled &&
      eff.isWorkingDay &&
      !eff.isClosed &&
      isWithinWindow &&
      remainingCapacity >= eff.requiredUnits &&
      slots.some((s) => s.status === 'AVAILABLE');
    if (hasOpenToday) {
      const firstOpen = slots.find((s) => s.status === 'AVAILABLE');
      nextAvailableWorkingDate = dateStr;
      nextAvailableSlot = firstOpen ? firstOpen.label : null;
    } else {
      for (let i = 1; i <= Math.max(14, eff.advanceBookingDays); i += 1) {
        const candDate = addDaysIstDate(dateStr < todayIst ? todayIst : dateStr, i);
        const candInfo = generateSlotsForDate(
          erp,
          candDate,
          now,
          serviceRef,
          false,
          dateIndex,
          options
        );
        const firstOpen = candInfo.slots.find((s) => s.status === 'AVAILABLE');
        if (
          candInfo.bookingEnabled &&
          candInfo.isWorkingDay &&
          !candInfo.isClosed &&
          candInfo.isWithinWindow &&
          firstOpen
        ) {
          nextAvailableWorkingDate = candDate;
          nextAvailableSlot = firstOpen.label;
          break;
        }
      }
    }
  }

  return {
    date: dateStr,
    isWorkingDay: eff.isWorkingDay,
    isClosed: eff.isClosed,
    isHoliday: eff.isHoliday,
    isSpecialWorkingDay: eff.isSpecialWorkingDay,
    closedReason: eff.closedReason,
    holidayInfo: eff.holidayInfo,
    bookingEnabled: eff.bookingEnabled,
    isPastDate,
    isWithinWindow,
    dailyCapacity: eff.dailyCapacity,
    bookedCount,
    remainingCapacity,
    requiredDurationMinutes: eff.requiredDurationMinutes,
    requiredUnits: eff.requiredUnits,
    startTime: eff.startTime,
    endTime: eff.endTime,
    startTimeDisplay: formatTime12h(eff.startTime),
    endTimeDisplay: formatTime12h(eff.endTime),
    lunchBreakEnabled: eff.lunchBreakEnabled,
    lunchStartTime: eff.lunchStartTime,
    lunchEndTime: eff.lunchEndTime,
    lunchStartTimeDisplay: formatTime12h(eff.lunchStartTime),
    lunchEndTimeDisplay: formatTime12h(eff.lunchEndTime),
    slotDurationMinutes: eff.slotDurationMinutes,
    maxCustomersPerSlot: eff.maxCustomersPerSlot,
    minAdvanceBookingMinutes: eff.minAdvanceBookingMinutes,
    ...(includeNextLookup ? { nextAvailableWorkingDate, nextAvailableSlot } : {}),
    slots,
  };
}

function getNextAvailableDates(
  erp: ErpStore,
  startDate: string,
  now = new Date(),
  serviceRef?: ScheduleServiceFilterRef
): string[] {
  const out: string[] = [];
  const maxDays = Math.max(7, erp.appointmentSettings.advanceBookingDays);
  const dateIndex = groupActiveAppointmentsByDate(erp);
  for (let i = 1; i <= maxDays; i += 1) {
    const d = addDaysIstDate(startDate, i);
    const info = generateSlotsForDate(erp, d, now, serviceRef, false, dateIndex);
    if (
      info.bookingEnabled &&
      info.isWorkingDay &&
      !info.isClosed &&
      info.isWithinWindow &&
      info.remainingCapacity >= info.requiredUnits &&
      info.slots.some((s) => s.status === 'AVAILABLE')
    ) {
      out.push(d);
      if (out.length >= 5) break;
    }
  }
  return out;
}

async function generateAppointmentSlipPdfBuffer(
  record: AppointmentRecord,
  p3: Phase03Store
): Promise<Buffer> {
  const { default: PDFDocument } = await import('pdfkit');
  const slip = buildConfirmationSlip(record, p3);
  const qrBuffer = await QRCode.toBuffer(slip.qrPayload, {
    width: 140,
    margin: 1,
    errorCorrectionLevel: 'M',
  });

  const rawPdf = await new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40 });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    // Header
    doc
      .font('Helvetica-Bold')
      .fontSize(16)
      .fillColor('#0f172a')
      .text(slip.company.companyName || 'MUN COMPUTER', 40, 42);
    doc
      .font('Helvetica')
      .fontSize(9)
      .fillColor('#475569')
      .text(slip.company.fullAddress || 'Main Service Center', 40, 62, { width: 340 });
    doc.text(
      `Mob: ${slip.company.mobile || ''}${slip.company.email ? ` | Email: ${slip.company.email}` : ''}`,
      40,
      86
    );

    doc
      .font('Helvetica-Bold')
      .fontSize(12)
      .fillColor('#0A2E8A')
      .text('APPOINTMENT CONFIRMATION SLIP', 340, 42, { width: 215, align: 'right' });
    doc
      .font('Helvetica-Bold')
      .fontSize(11)
      .fillColor('#0f172a')
      .text(slip.appointmentId, 340, 60, { width: 215, align: 'right' });
    doc
      .font('Helvetica')
      .fontSize(9)
      .fillColor('#059669')
      .text(`Status: ${slip.status.toUpperCase()}`, 340, 76, { width: 215, align: 'right' });

    doc.moveTo(40, 108).lineTo(555, 108).strokeColor('#cbd5e1').lineWidth(1).stroke();

    // Token + Schedule Highlight Box
    doc.roundedRect(40, 122, 515, 76, 6).fillAndStroke('#f8fafc', '#cbd5e1');
    doc
      .font('Helvetica')
      .fontSize(9)
      .fillColor('#64748b')
      .text('QUEUE TOKEN', 56, 134);
    doc
      .font('Helvetica-Bold')
      .fontSize(24)
      .fillColor('#0A2E8A')
      .text(slip.tokenNumber, 56, 150);

    doc
      .font('Helvetica')
      .fontSize(9)
      .fillColor('#64748b')
      .text('APPOINTMENT DATE (IST)', 195, 134);
    doc
      .font('Helvetica-Bold')
      .fontSize(12)
      .fillColor('#0f172a')
      .text(slip.appointmentDateDisplay, 195, 150);
    doc
      .font('Helvetica')
      .fontSize(9)
      .fillColor('#334155')
      .text(slip.bookingSource, 195, 170);

    doc
      .font('Helvetica')
      .fontSize(9)
      .fillColor('#64748b')
      .text('TIME SLOT (IST)', 365, 134);
    doc
      .font('Helvetica-Bold')
      .fontSize(12)
      .fillColor('#0f172a')
      .text(`${slip.appointmentTimeDisplay} (${slip.slotLabel})`, 365, 150);
    doc
      .font('Helvetica')
      .fontSize(9)
      .fillColor('#334155')
      .text(`Duration: ${slip.totalDurationMinutes || slip.slotDurationMinutes} mins`, 365, 170);

    // Citizen & Service Details + QR
    const detailsTop = 218;
    const isMultiServiceSlip = slip.serviceItems.length > 1;
    const rows: Array<[string, string]> = [
      ['Appointment ID', slip.appointmentId],
      ['Booking Mode', `${slip.confirmationMode} Confirmation (${slip.bookingSource})`],
      ['Applicant Name', slip.customerName],
      ['Father / Husband', slip.fatherOrHusbandName || 'Not Provided'],
      ['Mobile Number', `${slip.mobile}${record.otpVerified ? ' (OTP Verified)' : ''}`],
      ...(isMultiServiceSlip
        ? ([
            [
              `Services (${slip.totalServices})`,
              slip.serviceItems
                .map(
                  (item, idx) =>
                    `${idx + 1}. ${item.serviceName} (${item.serviceCode}) - INR ${Number(item.feeSnapshot || 0).toFixed(2)} · ${item.durationSnapshot}m`
                )
                .join('\n'),
            ],
            ['Total Service Fee', `INR ${Number(slip.totalFee || 0).toFixed(2)}`],
          ] as Array<[string, string]>)
        : ([
            ['Service Selected', `${slip.serviceName} (${slip.serviceCode})`],
            ['Service Category', slip.categoryName || 'General Service'],
            ['Estimated Charge', `INR ${Number(slip.estimatedCharge || 0).toFixed(2)}`],
          ] as Array<[string, string]>)),
      ['Existing Customer ID', slip.existingCustomerId || 'Walk-In / New Visitor'],
      ['Reference No', slip.referenceNumber || 'N/A'],
      ['Counter / Staff', `${slip.assignedCounterCode} · ${slip.assignedStaffName}`],
      ['Remarks', slip.remarks || 'None'],
    ];

    let y = detailsTop;
    for (const [label, value] of rows) {
      doc.font('Helvetica-Bold').fontSize(9).fillColor('#475569').text(label, 40, y, { width: 135 });
      doc.font('Helvetica').fontSize(9.5).fillColor('#0f172a').text(value, 180, y, { width: 235 });
      const textHeight = doc.font('Helvetica').fontSize(9.5).heightOfString(value, { width: 235 });
      y += Math.max(20, Math.ceil(textHeight) + 6);
    }

    // QR Code Block on right
    doc.roundedRect(430, detailsTop, 125, 155, 6).strokeColor('#cbd5e1').stroke();
    doc.image(qrBuffer, 442, detailsTop + 10, { width: 100, height: 100 });
    doc
      .font('Helvetica-Bold')
      .fontSize(8)
      .fillColor('#0f172a')
      .text('SCAN TO VERIFY / TRACK', 435, detailsTop + 118, { width: 115, align: 'center' });
    doc
      .font('Helvetica')
      .fontSize(7.5)
      .fillColor('#64748b')
      .text(slip.appointmentId, 435, detailsTop + 132, { width: 115, align: 'center' });

    // Instructions
    let instY = Math.max(y + 18, detailsTop + 178);
    if (instY > 685) {
      doc.addPage();
      instY = 44;
    }
    doc.moveTo(40, instY).lineTo(555, instY).strokeColor('#e2e8f0').stroke();
    doc
      .font('Helvetica-Bold')
      .fontSize(10)
      .fillColor('#0f172a')
      .text('Important Citizen Instructions', 40, instY + 12);

    let bulletY = instY + 30;
    for (const line of slip.instructions) {
      doc.font('Helvetica').fontSize(9).fillColor('#334155').text(`• ${line}`, 46, bulletY, { width: 500 });
      bulletY += 16;
    }

    doc
      .font('Helvetica')
      .fontSize(8)
      .fillColor('#64748b')
      .text(
        `Generated by MUN COMPUTER Appointment Desk | Booked on ${formatDateTime12hIST(slip.bookedAt)}`,
        40,
        770,
        { width: 515, align: 'center' }
      );

    doc.end();
  });
  return assertValidPdfBuffer(rawPdf, 'Appointment confirmation slip PDF');
}

export function registerAppointmentRoutes(
  app: Express,
  securityStore: SecurityStore,
  p3: Phase03Store,
  erp: ErpStore,
  requireAuth: (req: AuthedRequest, res: Response, next: () => void) => void,
  onPersistRuntime?: () => void,
  rateLimitOptions?: {
    enableRateLimit?: boolean;
    rateLimitBackend?: RateLimitBackend;
  }
) {
  const publicOtpChallenges = new Map<string, PublicOtpChallengeRecord>();
  const verifiedBookingTokens = new Map<string, VerifiedBookingTokenRecord>();
  const mobileSendTimestamps = new Map<string, number[]>();

  const APPOINTMENT_OTP_CHALLENGES_COL = 'appointment_otp_challenges';
  const APPOINTMENT_BOOKING_TOKENS_COL = 'appointment_booking_tokens';
  const APPOINTMENT_OTP_RATE_LIMITS_COL = 'appointment_otp_rate_limits';

  const getAppointmentOtpFirestore = () => {
    if (isTestRuntimeWithoutEmulator()) return null;
    const db = getFirebaseAdminFirestore();
    if (!db && isAuthoritativeFirestoreRequired()) {
      throw buildAuthoritativeAuthPersistenceError('appointment OTP verification');
    }
    return db;
  };

  const pruneEphemMaps = () => {
    const now = Date.now();
    for (const [id, ch] of publicOtpChallenges.entries()) {
      if (now > ch.expiresAtMs + 60_000) {
        publicOtpChallenges.delete(id);
      }
    }
    for (const [tokHash, rec] of verifiedBookingTokens.entries()) {
      if (now > rec.expiresAtMs + 60_000) {
        verifiedBookingTokens.delete(tokHash);
      }
    }
  };

  const cleanupExpiredAppointmentOtpDocs = async (db: NonNullable<ReturnType<typeof getFirebaseAdminFirestore>>) => {
    const cutoff = Date.now() - 60_000;
    try {
      const [chSnap, tokSnap] = await Promise.all([
        db.collection(APPOINTMENT_OTP_CHALLENGES_COL).get(),
        db.collection(APPOINTMENT_BOOKING_TOKENS_COL).get(),
      ]);
      const batch = db.batch();
      let deletions = 0;
      chSnap.docs.forEach((d) => {
        const data = d.data() as Partial<PublicOtpChallengeRecord> | undefined;
        if (typeof data?.expiresAtMs === 'number' && data.expiresAtMs < cutoff && deletions < 200) {
          batch.delete(db.collection(APPOINTMENT_OTP_CHALLENGES_COL).doc(d.id));
          deletions += 1;
        }
      });
      tokSnap.docs.forEach((d) => {
        const data = d.data() as Partial<VerifiedBookingTokenRecord> | undefined;
        if (typeof data?.expiresAtMs === 'number' && data.expiresAtMs < cutoff && deletions < 400) {
          batch.delete(db.collection(APPOINTMENT_BOOKING_TOKENS_COL).doc(d.id));
          deletions += 1;
        }
      });
      if (deletions > 0) {
        await batch.commit();
      }
    } catch {
      // Opportunistic expired-doc cleanup must not block valid requests
    }
  };

  const requireAppointmentPerm =
    (perm: PermissionType) =>
    (req: AuthedRequest, res: Response, next: () => void) => {
      const actor = req.authUser;
      if (!actor) return fail(res, 'Unauthorized.', 401);
      if (!securityStore.hasPermission(actor, 'appointments' as ModuleKey, perm)) {
        return fail(
          res,
          `Forbidden: ${actor.role} lacks appointments.${perm} permission.`,
          403
        );
      }
      return next();
    };

  const canModifyAppointmentRecord = (actor: ServerUser, record: AppointmentRecord): boolean => {
    if (
      securityStore.isMasterAdminUser(actor) ||
      actor.role === 'ADMIN' ||
      actor.role === 'MANAGER' ||
      securityStore.hasPermission(actor, 'appointments', 'APPROVE') ||
      securityStore.hasPermission(actor, 'appointments', 'ASSIGN')
    ) {
      return true;
    }
    if (record.assignedStaffId && record.assignedStaffId !== actor.userId) {
      return false;
    }
    if (
      !record.assignedStaffId &&
      record.bookingSource === 'Admin Created Booking' &&
      record.createdBy &&
      record.createdBy !== actor.userId
    ) {
      return false;
    }
    return true;
  };

  const dispatchAppointmentNotifications = async (params: {
    record: AppointmentRecord;
    eventKey: 'APPOINTMENT_CONFIRMED' | 'APPOINTMENT_RESCHEDULED' | 'APPOINTMENT_CANCELLED';
    actorUserId: string;
    messagePreview: string;
  }) => {
    const { record, eventKey, actorUserId, messagePreview } = params;
    const matchedCust = record.existingCustomerId
      ? erp.customers.find((c) => c.customerId === record.existingCustomerId && !c.deletedAt)
      : erp.customers.find((c) => c.mobile.slice(-10) === record.mobile && !c.deletedAt);

    const addedNotifIds: string[] = [];
    const persistedOrUncertainIds = new Set<string>();
    const prevDispatched = record.notificationDispatched;
    const prevSummary = record.notificationChannelSummary;

    const rollbackAddedNotifs = () => {
      if (addedNotifIds.length > 0) {
        const addedSet = new Set(
          addedNotifIds.filter((nid) => !persistedOrUncertainIds.has(nid))
        );
        if (addedSet.size > 0) {
          for (let i = erp.notifications.length - 1; i >= 0; i -= 1) {
            const nid = erp.notifications[i].notificationId || `NOTIF-${erp.notifications[i].id}`;
            if (addedSet.has(nid)) {
              erp.notifications.splice(i, 1);
            }
          }
        }
      }
      if (persistedOrUncertainIds.size === 0) {
        record.notificationDispatched = prevDispatched;
        record.notificationChannelSummary = prevSummary;
      }
    };

    try {
      const dashNotifId = erp.nextNumericId('notif');
      const dashNotificationId = `NOTIF-${dashNotifId}`;
      const dashNotif = {
        id: dashNotifId,
        notificationId: dashNotificationId,
        applicationNo: record.appointmentId,
        customerId: matchedCust?.customerId || record.appointmentId,
        channel: 'DASHBOARD' as const,
        eventKey,
        recipient: record.mobile,
        recipientUserId: matchedCust?.portalUid || '',
        recipientUid: matchedCust?.portalUid || '',
        messagePreview: sanitizeText(messagePreview),
        consentChecked: true,
        consentGranted: true,
        status: 'Delivered (Internal)' as const,
        statusReason: `Recorded inside MUN COMPUTER Appointments desk (${record.bookingSource}).`,
        isRead: false,
        readAt: null,
        createdBy: actorUserId,
        createdAt: new Date().toISOString(),
      };
      erp.notifications.unshift(dashNotif);
      addedNotifIds.push(dashNotificationId);
      try {
        await runCoordinatorProtectedDirectWrite({
          collection: 'notifications',
          docId: dashNotificationId,
          label: `notifications/${dashNotificationId}`,
          writeFn: () => syncNotificationToFirebase(dashNotif),
        });
        persistedOrUncertainIds.add(dashNotificationId);
      } catch (err) {
        if (isFirestoreTimeoutError(err)) {
          persistedOrUncertainIds.add(dashNotificationId);
        }
        throw err;
      }

      let smsDispatched = false;
      let smsSummary = 'Dashboard alert recorded';

      const smsCfg = p3.getSmsGatewayConfig();
      if (isFast2SmsConfigured(smsCfg)) {
        const smsRes = await sendFast2SmsTemplateMessage({
          mobile: record.mobile,
          purpose: 'SERVICE_REQUEST',
          variables: [record.customerName, record.appointmentId, record.tokenNumber],
          fallbackText: messagePreview,
          runtimeConfig: smsCfg,
        }).catch((err) => {
          console.warn(
            '[Fast2SMS Warning] appointment notification SMS:',
            err instanceof Error ? err.message : 'SMS dispatch failed'
          );
          return {
            sent: false,
            providerConfigured: true,
            sandboxMode: false,
            detail: 'SMS dispatch failed',
          };
        });

        smsDispatched = Boolean(smsRes.sent && !smsRes.sandboxMode);
        smsSummary = smsDispatched ? 'Dashboard + Fast2SMS SMS sent' : `Dashboard (${smsRes.detail})`;
        const smsNotifId = erp.nextNumericId('notif');
        const smsNotificationId = `NOTIF-${smsNotifId}`;
        const smsNotif = {
          id: smsNotifId,
          notificationId: smsNotificationId,
          applicationNo: record.appointmentId,
          customerId: matchedCust?.customerId || record.appointmentId,
          channel: 'SMS' as const,
          eventKey,
          recipient: record.mobile,
          recipientUserId: matchedCust?.portalUid || '',
          recipientUid: matchedCust?.portalUid || '',
          messagePreview: sanitizeText(messagePreview),
          consentChecked: true,
          consentGranted: true,
          status: (smsDispatched ? 'Pending Provider' : 'Failed') as 'Pending Provider' | 'Failed',
          statusReason: smsRes.detail,
          isRead: false,
          readAt: null,
          createdBy: actorUserId,
          createdAt: new Date().toISOString(),
        };
        erp.notifications.unshift(smsNotif);
        addedNotifIds.push(smsNotificationId);
        try {
          await runCoordinatorProtectedDirectWrite({
            collection: 'notifications',
            docId: smsNotificationId,
            label: `notifications/${smsNotificationId}`,
            writeFn: () => syncNotificationToFirebase(smsNotif),
          });
          persistedOrUncertainIds.add(smsNotificationId);
        } catch (err) {
          if (isFirestoreTimeoutError(err)) {
            persistedOrUncertainIds.add(smsNotificationId);
          }
          throw err;
        }
      }

      record.notificationDispatched = true;
      record.notificationChannelSummary = smsSummary;
    } catch (err) {
      rollbackAddedNotifs();
      throw err;
    }
  };

  const buildPublicServicesList = (req: Request, settings: AppointmentSettings) => {
    const perSvc = settings.perServiceSettings || {};
    const unifiedStore = req.app?.locals?.unifiedServicesStore;
    return erp.services
      .filter((s) => s.status === 'Active' && s.availability === 'Available' && !s.deletedAt)
      .sort((a, b) => (a.displayOrder ?? 9999) - (b.displayOrder ?? 9999))
      .map((s) => {
        const unified =
          unifiedStore?.getServiceById?.(s.serviceId) ??
          unifiedStore?.getServiceById?.(s.serviceCode);
        const resolvedPrice = Number(
          unified?.price ??
            (Number(s.totalCustomerCharge ?? 0) > 0
              ? s.totalCustomerCharge
              : Number(s.customerCharge ?? 0) > 0
                ? s.customerCharge
                : Number(s.serviceCharge ?? 0) +
                  Number(s.govtFee ?? 0) +
                  Number(s.additionalCharges ?? 0))
        );
        const override = perSvc[s.serviceId];
        return {
          serviceId: s.serviceId,
          serviceCode: s.serviceCode,
          name: unified?.name || s.name,
          categoryName: unified?.categoryName || s.categoryName,
          subcategoryName: unified?.subcategoryName ?? s.subcategoryName ?? null,
          description: unified?.description || s.description || '',
          price: resolvedPrice,
          customerCharge: resolvedPrice,
          totalCustomerCharge: resolvedPrice,
          serviceCharge: Number(unified?.serviceCharge ?? s.serviceCharge ?? 0),
          govtFee: Number(unified?.govtFee ?? s.govtFee ?? 0),
          slaDays: Number(unified?.slaDays ?? s.sla?.expectedDays ?? 3),
          estimatedTimeHours: (unified?.slaDays ?? s.sla?.expectedDays ?? 1) * 24,
          appointmentBookingEnabled: override ? override.bookingEnabled : true,
          appointmentSettings: override ?? null,
        };
      });
  };

  const resolveAppointmentServices = (
    req: Request,
    settings: AppointmentSettings,
    rawBody: Record<string, unknown> | undefined,
    opts?: {
      existingItems?: AppointmentServiceItem[];
      requireActiveAndAvailable?: boolean;
    }
  ):
    | {
        ok: true;
        serviceIds: string[];
        items: AppointmentServiceItem[];
        totalServices: number;
        totalFee: number;
        totalDurationMinutes: number;
        totalCapacityUnits: number;
        serviceListSummary: string;
        primaryService: ErpStore['services'][number];
      }
    | { ok: false; errorStatus: number; errorMessage: string } => {
    let parsedIds: string[] = [];
    if (rawBody?.serviceIds !== undefined) {
      if (!Array.isArray(rawBody.serviceIds)) {
        return {
          ok: false,
          errorStatus: 400,
          errorMessage: 'serviceIds must be an array of service IDs.',
        };
      }
      parsedIds = rawBody.serviceIds.map((id) => sanitizeText(String(id || ''))).filter(Boolean);
      if (parsedIds.length === 0 || parsedIds.length !== rawBody.serviceIds.length) {
        return {
          ok: false,
          errorStatus: 400,
          errorMessage: 'Select at least one valid service.',
        };
      }
    } else if (rawBody?.serviceId !== undefined) {
      const single = sanitizeText(String(rawBody.serviceId || ''));
      if (!single) {
        return { ok: false, errorStatus: 400, errorMessage: 'Service selection is required.' };
      }
      parsedIds = [single];
    } else if (opts?.existingItems && opts.existingItems.length > 0) {
      parsedIds = opts.existingItems.map((item) => item.serviceId).filter(Boolean);
    }

    if (parsedIds.length === 0) {
      return { ok: false, errorStatus: 400, errorMessage: 'Service selection is required.' };
    }

    const seenIds = new Set<string>();
    for (const id of parsedIds) {
      if (seenIds.has(id)) {
        return {
          ok: false,
          errorStatus: 400,
          errorMessage: 'Duplicate service selection is not allowed within a single appointment.',
        };
      }
      seenIds.add(id);
    }

    const maxAllowed = resolveMaxServicesPerAppointment(settings);
    if (parsedIds.length > maxAllowed) {
      return {
        ok: false,
        errorStatus: 400,
        errorMessage: `Maximum ${maxAllowed} service(s) allowed per appointment.`,
      };
    }

    const baseSlotMinutes = resolveBaseSlotMinutes(settings);
    const items: AppointmentServiceItem[] = [];
    let primaryService: ErpStore['services'][number] | null = null;
    const existingByServiceId = new Map<string, AppointmentServiceItem>(
      (opts?.existingItems || []).map((item) => [item.serviceId, item])
    );

    for (const id of parsedIds) {
      const service = erp.services.find((s) => s.serviceId === id && !s.deletedAt);
      if (!service) {
        return {
          ok: false,
          errorStatus: opts?.requireActiveAndAvailable ? 400 : 404,
          errorMessage: opts?.requireActiveAndAvailable
            ? 'Selected service is inactive or unavailable.'
            : `Selected service (${id}) not found.`,
        };
      }
      if (
        opts?.requireActiveAndAvailable &&
        (service.status !== 'Active' || service.availability !== 'Available')
      ) {
        return {
          ok: false,
          errorStatus: 400,
          errorMessage: 'Selected service is inactive or unavailable.',
        };
      }
      if (!primaryService) primaryService = service;

      // Always resolve fee and duration server-side; ignore client-sent fee/duration.
      const unified =
        req.app?.locals?.unifiedServicesStore?.getServiceById?.(service.serviceId) ??
        req.app?.locals?.unifiedServicesStore?.getServiceById?.(service.serviceCode);
      const feeSnapshot = Number(
        unified?.price ??
          (Number(service.totalCustomerCharge ?? 0) > 0
            ? service.totalCustomerCharge
            : Number(service.customerCharge ?? 0) > 0
              ? service.customerCharge
              : Number(service.serviceCharge ?? 0) +
                Number(service.govtFee ?? 0) +
                Number(service.additionalCharges ?? 0))
      );
      const durationSnapshot = resolveServiceDurationMinutes(service.serviceId, settings);
      const capacityUnits = calculateCapacityUnits(durationSnapshot, baseSlotMinutes);
      const prevItem = existingByServiceId.get(service.serviceId);

      items.push({
        itemId: prevItem?.itemId || `ASI-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
        serviceId: service.serviceId,
        serviceCode: service.serviceCode,
        serviceName: service.name,
        categoryName: service.categoryName,
        feeSnapshot,
        durationSnapshot,
        capacityUnits,
        serviceStatus: prevItem?.serviceStatus || 'Pending',
      });
    }

    const totalServices = items.length;
    const totalFee = items.reduce((sum, item) => sum + Number(item.feeSnapshot || 0), 0);
    const totalDurationMinutes = items.reduce(
      (sum, item) => sum + Number(item.durationSnapshot || 0),
      0
    );
    const totalCapacityUnits = items.reduce(
      (sum, item) => sum + Number(item.capacityUnits || 1),
      0
    );
    const serviceListSummary = items
      .map((item) => `${item.serviceName} (${item.serviceCode})`)
      .join(', ');

    return {
      ok: true,
      serviceIds: parsedIds,
      items,
      totalServices,
      totalFee,
      totalDurationMinutes,
      totalCapacityUnits,
      serviceListSummary,
      primaryService: primaryService!,
    };
  };

  const parseQueryServiceIds = (req: Request): string[] => {
    const rawServiceIdsParam = req.query.serviceIds;
    if (Array.isArray(rawServiceIdsParam)) {
      return rawServiceIdsParam
        .flatMap((v) => String(v || '').split(','))
        .map((s) => sanitizeText(s))
        .filter(Boolean);
    }
    if (typeof rawServiceIdsParam === 'string' && rawServiceIdsParam.trim()) {
      return rawServiceIdsParam
        .split(',')
        .map((s) => sanitizeText(s))
        .filter(Boolean);
    }
    if (typeof req.query.serviceId === 'string' && req.query.serviceId.trim()) {
      return [sanitizeText(req.query.serviceId)].filter(Boolean);
    }
    return [];
  };

  // =========================================================================
  // PUBLIC ONLINE APPOINTMENT BOOKING & TRACKING ROUTES
  // =========================================================================

  app.get('/api/public/appointments/config', (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const cp = p3.companyProfile;
    const settings = erp.appointmentSettings;
    const perSvc = settings.perServiceSettings || {};
    const activeServices = buildPublicServicesList(req, settings);

    return ok(res, {
      publicBookingEnabled: settings.publicBookingEnabled,
      confirmationMode: settings.confirmationMode,
      otpRequired: settings.otpRequired,
      publicSlotsRequireOtp: resolvePublicSlotsRequireOtp(settings),
      dailyCapacity: settings.dailyCapacity,
      slotDurationMinutes: settings.slotDurationMinutes,
      timezone: settings.timezone,
      workingDays: settings.workingDays,
      startTime: settings.startTime,
      endTime: settings.endTime,
      startTimeDisplay: formatTime12h(settings.startTime),
      endTimeDisplay: formatTime12h(settings.endTime),
      lunchBreakEnabled: settings.lunchBreakEnabled !== false,
      lunchStartTime: settings.lunchStartTime || DEFAULT_LUNCH_START_TIME,
      lunchEndTime: settings.lunchEndTime || DEFAULT_LUNCH_END_TIME,
      lunchStartTimeDisplay: formatTime12h(settings.lunchStartTime || DEFAULT_LUNCH_START_TIME),
      lunchEndTimeDisplay: formatTime12h(settings.lunchEndTime || DEFAULT_LUNCH_END_TIME),
      advanceBookingDays: settings.advanceBookingDays,
      minAdvanceBookingMinutes: settings.minAdvanceBookingMinutes ?? 30,
      cancelCutoffMinutes: settings.cancelCutoffMinutes ?? 60,
      maxCustomersPerSlot: settings.maxCustomersPerSlot ?? 1,
      maxServicesPerAppointment: resolveMaxServicesPerAppointment(settings),
      perServiceSettings: perSvc,
      holidays: settings.holidays || [],
      appointmentPrefix: p3.globalConfig.prefixes.APPOINTMENT || 'MAP',
      todayIst: getTodayIstDate(),
      company: {
        companyName: cp.companyName,
        addressLine: cp.addressLine,
        postOffice: cp.postOffice,
        policeStation: cp.policeStation,
        district: cp.district,
        stateName: cp.stateName,
        countryName: cp.countryName,
        pinCode: cp.pinCode,
        mobile: cp.mobile,
        whatsapp: cp.whatsapp,
        email: cp.email,
        website: cp.website,
        logoUrl: cp.logoUrl,
      },
      services: activeServices,
    });
  });

  app.post('/api/public/appointments/otp/send', async (req, res) => {
    pruneEphemMaps();
    if (!erp.appointmentSettings.publicBookingEnabled) {
      return fail(res, 'Public online appointment booking is currently disabled by the center.', 403);
    }

    if (rateLimitOptions?.enableRateLimit !== false) {
      const otpPolicy = resolveRateLimitPolicies().public_appointment_otp;
      const ipDecision = await evaluateRequestRateLimit({
        req,
        policy: otpPolicy,
        backend: rateLimitOptions?.rateLimitBackend,
        localBucketsMap: securityStore.rateLimitBuckets,
        dedupeKey: 'public_appointment_otp',
      });
      applyRateLimitHeaders(res, ipDecision);
      if (!ipDecision.allowed) {
        if (ipDecision.unavailable) {
          return fail(
            res,
            formatRateLimitUnavailableMessage(ipDecision),
            503
          );
        }
        return fail(res, otpPolicy.message, 429);
      }
    }

    const bookingSessionId = sanitizeText(String(req.body?.bookingSessionId || ''));
    const mobCheck = normalizeAppointmentMobile(req.body?.mobile);

    if (!mobCheck.valid) {
      return fail(res, mobCheck.message || 'Valid 10-digit mobile number is required.', 400);
    }
    const svcSel = resolveAppointmentServices(req, erp.appointmentSettings, req.body, {
      requireActiveAndAvailable: true,
    });
    if (!svcSel.ok) {
      return fail(
        res,
        svcSel.errorMessage,
        svcSel.errorStatus === 404 ? 400 : svcSel.errorStatus
      );
    }
    if (!bookingSessionId || bookingSessionId.length < 8 || bookingSessionId.length > 120) {
      return fail(res, 'Invalid booking session identifier. Please refresh and try again.', 400);
    }

    const now = Date.now();
    const mobile = mobCheck.mobile;

    let otpDb: ReturnType<typeof getAppointmentOtpFirestore> = null;
    try {
      otpDb = getAppointmentOtpFirestore();
    } catch (err) {
      const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
      return fail(res, err instanceof Error ? err.message : 'Appointment OTP persistence unavailable.', status);
    }

    let mobRecent: number[] = [];
    if (otpDb) {
      try {
        const rateSnap = await otpDb.collection(APPOINTMENT_OTP_RATE_LIMITS_COL).doc(mobile).get();
        if (rateSnap.exists) {
          const data = rateSnap.data() as {
            lastSentAtMs?: number;
            timestamps?: number[];
          };
          if (
            typeof data?.lastSentAtMs === 'number' &&
            now - data.lastSentAtMs < OTP_RESEND_COOLDOWN_MS
          ) {
            const retryAfter = Math.ceil((OTP_RESEND_COOLDOWN_MS - (now - data.lastSentAtMs)) / 1000);
            return fail(
              res,
              `Please wait ${retryAfter} seconds before requesting another OTP.`,
              429,
              { retryAfterSeconds: retryAfter }
            );
          }
          mobRecent = Array.isArray(data?.timestamps)
            ? data.timestamps.filter((t) => typeof t === 'number' && now - t < MOBILE_SEND_WINDOW_MS)
            : [];
        }
      } catch (err) {
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return fail(
          res,
          err instanceof Error ? err.message : 'Unable to read appointment OTP rate-limit state.',
          status
        );
      }
    } else {
      // 45-second resend cooldown per mobile (local/test fallback without Firestore)
      for (const ch of publicOtpChallenges.values()) {
        if (
          ch.mobile === mobile &&
          !ch.consumed &&
          now - ch.createdAtMs < OTP_RESEND_COOLDOWN_MS
        ) {
          const retryAfter = Math.ceil((OTP_RESEND_COOLDOWN_MS - (now - ch.createdAtMs)) / 1000);
          return fail(
            res,
            `Please wait ${retryAfter} seconds before requesting another OTP.`,
            429,
            { retryAfterSeconds: retryAfter }
          );
        }
      }
      mobRecent = (mobileSendTimestamps.get(mobile) || []).filter(
        (t) => now - t < MOBILE_SEND_WINDOW_MS
      );
    }

    // Per-mobile window rate limit
    if (mobRecent.length >= MOBILE_MAX_SENDS_PER_WINDOW) {
      return fail(
        res,
        'Too many OTP requests for this mobile number. Please wait 10 minutes before retrying.',
        429
      );
    }

    // Strict Fail-Closed Gateway Check BEFORE claiming delivery (ensure cold-start Firestore SMS config is loaded)
    await hydratePhase03IntegrationsFromFirebase(p3);
    const smsCfg = p3.getSmsGatewayConfig();
    if (!isFast2SmsConfigured(smsCfg)) {
      return fail(
        res,
        'SMS OTP service is not configured on the server. Please configure FAST2SMS_API_KEY in deployment env or Master Settings → API Integrations.',
        503
      );
    }
    const route = String(smsCfg.route || 'dlt').trim().toLowerCase();
    if ((route === 'dlt' || route === 'dlt_manual') && !resolveFast2SmsTemplateId('PORTAL_LOGIN_OTP', smsCfg)) {
      return fail(
        res,
        'SMS OTP DLT template is not configured on the server. Public OTP delivery cannot proceed.',
        503
      );
    }

    const challengeId = `aptotp_${generateToken(12)}`;
    const salt = crypto.randomBytes(16).toString('hex');
    const otp = generateNumericOtp(6);
    const otpHash = hmacOtp(otp, `${challengeId}:${salt}`);

    const challenge: PublicOtpChallengeRecord = {
      challengeId,
      mobile,
      bookingSessionId,
      otpHash,
      salt,
      attempts: 0,
      maxAttempts: OTP_MAX_ATTEMPTS,
      verified: false,
      consumed: false,
      createdAtMs: now,
      expiresAtMs: now + OTP_TTL_MS,
    };

    const smsResult = await sendFast2SmsOtp({
      mobile,
      otp,
      purpose: 'PORTAL_LOGIN_OTP',
      runtimeConfig: smsCfg,
    });

    if (!smsResult.sent || smsResult.sandboxMode) {
      return fail(
        res,
        smsResult.detail || 'Unable to deliver SMS OTP via Fast2SMS gateway.',
        smsResult.providerConfigured ? 502 : 503
      );
    }

    if (otpDb) {
      try {
        await assertRequiredAdminFirestoreWrite(`${APPOINTMENT_OTP_CHALLENGES_COL}/${challengeId}`, async () => {
          const batch = otpDb!.batch();
          batch.set(
            otpDb!.collection(APPOINTMENT_OTP_CHALLENGES_COL).doc(challengeId),
            challenge as unknown as Record<string, unknown>
          );
          batch.set(
            otpDb!.collection(APPOINTMENT_OTP_RATE_LIMITS_COL).doc(mobile),
            {
              mobile,
              lastSentAtMs: now,
              timestamps: [...mobRecent, now],
              updatedAtMs: now,
            }
          );
          await batch.commit();
        });
        void cleanupExpiredAppointmentOtpDocs(otpDb);
      } catch (err) {
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return fail(
          res,
          err instanceof Error ? err.message : 'Unable to persist appointment OTP challenge.',
          status
        );
      }
    } else {
      publicOtpChallenges.set(challengeId, challenge);
      mobileSendTimestamps.set(mobile, [...mobRecent, now]);
    }

    return ok(
      res,
      {
        challengeId,
        maskedMobile: maskMobile(mobile),
        expiresInSeconds: Math.round(OTP_TTL_MS / 1000),
        resendAfterSeconds: Math.round(OTP_RESEND_COOLDOWN_MS / 1000),
        provider: 'Fast2SMS',
      },
      `6-digit OTP sent to ${maskMobile(mobile)}.`
    );
  });

  app.post('/api/public/appointments/otp/verify', async (req, res) => {
    pruneEphemMaps();
    if (!erp.appointmentSettings.publicBookingEnabled) {
      return fail(res, 'Public online appointment booking is currently disabled.', 403);
    }

    if (rateLimitOptions?.enableRateLimit !== false) {
      const otpVerifyPolicy = resolveRateLimitPolicies().public_appointment_otp_verify;
      const ipDecision = await evaluateRequestRateLimit({
        req,
        policy: otpVerifyPolicy,
        backend: rateLimitOptions?.rateLimitBackend,
        localBucketsMap: securityStore.rateLimitBuckets,
        dedupeKey: 'public_appointment_otp_verify',
      });
      applyRateLimitHeaders(res, ipDecision);
      if (!ipDecision.allowed) {
        if (ipDecision.unavailable) {
          return fail(
            res,
            formatRateLimitUnavailableMessage(ipDecision),
            503
          );
        }
        return fail(res, otpVerifyPolicy.message, 429);
      }
    }

    const challengeId = sanitizeText(String(req.body?.challengeId || ''));
    const bookingSessionId = sanitizeText(String(req.body?.bookingSessionId || ''));
    const rawOtp = String(req.body?.otp || '').replace(/\D/g, '');
    const mobCheck = normalizeAppointmentMobile(req.body?.mobile);

    if (!challengeId || !mobCheck.valid || !/^\d{6}$/.test(rawOtp)) {
      return fail(res, 'Challenge ID, valid 10-digit mobile, and 6-digit OTP are required.', 400);
    }

    let otpDb: ReturnType<typeof getAppointmentOtpFirestore> = null;
    try {
      otpDb = getAppointmentOtpFirestore();
    } catch (err) {
      const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
      return fail(res, err instanceof Error ? err.message : 'Appointment OTP persistence unavailable.', status);
    }

    const now = Date.now();
    if (otpDb) {
      try {
        const challengeRef = otpDb.collection(APPOINTMENT_OTP_CHALLENGES_COL).doc(challengeId);
        const txResult = await otpDb.runTransaction(async (tx) => {
          const snap = await tx.get(challengeRef);
          if (!snap.exists) {
            return { ok: false as const, status: 400, message: 'OTP challenge is invalid or has expired. Please request a new OTP.' };
          }
          const ch = snap.data() as PublicOtpChallengeRecord;
          if (now > ch.expiresAtMs) {
            tx.delete(challengeRef);
            return { ok: false as const, status: 410, message: 'OTP has expired. Please request a new 6-digit OTP.' };
          }
          if (ch.consumed || ch.verified) {
            return { ok: false as const, status: 400, message: 'This OTP has already been used. Please request a new OTP if needed.' };
          }
          if (ch.mobile !== mobCheck.mobile || ch.bookingSessionId !== bookingSessionId) {
            return { ok: false as const, status: 403, message: 'Mobile number or booking session does not match the OTP request.' };
          }
          if (ch.attempts >= ch.maxAttempts) {
            return { ok: false as const, status: 429, message: 'Maximum OTP verification attempts exceeded. Request a new OTP.' };
          }

          const candidateHash = hmacOtp(rawOtp, `${ch.challengeId}:${ch.salt}`);
          if (!verifyTimingSafeHex(ch.otpHash, candidateHash)) {
            const nextAttempts = ch.attempts + 1;
            tx.set(challengeRef, { ...ch, attempts: nextAttempts });
            const remaining = Math.max(0, ch.maxAttempts - nextAttempts);
            if (remaining === 0) {
              return { ok: false as const, status: 429, message: 'Maximum OTP verification attempts exceeded. Request a new OTP.' };
            }
            return { ok: false as const, status: 400, message: `Incorrect OTP. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.` };
          }

          const bookingToken = `apt_tok_${generateToken(24)}`;
          const tokenHash = sha256(bookingToken);
          const tokenRecord: VerifiedBookingTokenRecord = {
            tokenHash,
            mobile: ch.mobile,
            bookingSessionId: ch.bookingSessionId,
            challengeId: ch.challengeId,
            verifiedAt: new Date(now).toISOString(),
            expiresAtMs: now + BOOKING_TOKEN_TTL_MS,
            consumed: false,
          };
          tx.set(challengeRef, { ...ch, verified: true, consumed: true });
          tx.set(
            otpDb!.collection(APPOINTMENT_BOOKING_TOKENS_COL).doc(tokenHash),
            tokenRecord as unknown as Record<string, unknown>
          );
          return { ok: true as const, bookingToken, mobile: ch.mobile };
        });

        if (!txResult.ok) {
          return fail(res, txResult.message, txResult.status);
        }
        const slotSessionToken = createSignedSlotSessionToken(txResult.mobile);
        return ok(
          res,
          {
            verified: true,
            bookingToken: txResult.bookingToken,
            slotSessionToken,
            slotSessionExpiresInSeconds: Math.round(SLOT_SESSION_TTL_MS / 1000),
            expiresInSeconds: Math.round(BOOKING_TOKEN_TTL_MS / 1000),
            mobile: txResult.mobile,
          },
          'Mobile number verified. Select an available slot to confirm your appointment.'
        );
      } catch (err) {
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return fail(
          res,
          err instanceof Error ? err.message : 'Unable to verify appointment OTP against Cloud Firestore.',
          status
        );
      }
    }

    const ch = publicOtpChallenges.get(challengeId);
    if (!ch) {
      return fail(res, 'OTP challenge is invalid or has expired. Please request a new OTP.', 400);
    }

    if (now > ch.expiresAtMs) {
      publicOtpChallenges.delete(challengeId);
      return fail(res, 'OTP has expired. Please request a new 6-digit OTP.', 410);
    }
    if (ch.consumed || ch.verified) {
      return fail(res, 'This OTP has already been used. Please request a new OTP if needed.', 400);
    }
    if (ch.mobile !== mobCheck.mobile || ch.bookingSessionId !== bookingSessionId) {
      return fail(res, 'Mobile number or booking session does not match the OTP request.', 403);
    }
    if (ch.attempts >= ch.maxAttempts) {
      return fail(res, 'Maximum OTP verification attempts exceeded. Request a new OTP.', 429);
    }

    const candidateHash = hmacOtp(rawOtp, `${ch.challengeId}:${ch.salt}`);
    if (!verifyTimingSafeHex(ch.otpHash, candidateHash)) {
      ch.attempts += 1;
      const remaining = Math.max(0, ch.maxAttempts - ch.attempts);
      if (remaining === 0) {
        return fail(res, 'Maximum OTP verification attempts exceeded. Request a new OTP.', 429);
      }
      return fail(res, `Incorrect OTP. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`, 400);
    }

    ch.verified = true;
    ch.consumed = true;

    const bookingToken = `apt_tok_${generateToken(24)}`;
    const tokenHash = sha256(bookingToken);
    verifiedBookingTokens.set(tokenHash, {
      tokenHash,
      mobile: ch.mobile,
      bookingSessionId: ch.bookingSessionId,
      challengeId: ch.challengeId,
      verifiedAt: new Date(now).toISOString(),
      expiresAtMs: now + BOOKING_TOKEN_TTL_MS,
      consumed: false,
    });

    const slotSessionToken = createSignedSlotSessionToken(ch.mobile);
    return ok(
      res,
      {
        verified: true,
        bookingToken,
        slotSessionToken,
        slotSessionExpiresInSeconds: Math.round(SLOT_SESSION_TTL_MS / 1000),
        expiresInSeconds: Math.round(BOOKING_TOKEN_TTL_MS / 1000),
        mobile: ch.mobile,
      },
      'Mobile number verified. Select an available slot to confirm your appointment.'
    );
  });

  app.get('/api/public/appointments/slots', (req, res) => {
    const settings = erp.appointmentSettings;
    if (resolvePublicSlotsRequireOtp(settings)) {
      const authHeader = String(req.headers.authorization || '').trim();
      const bearerToken = authHeader.toLowerCase().startsWith('bearer ')
        ? authHeader.slice(7).trim()
        : '';
      const rawSlotToken =
        (typeof req.headers['x-slot-session-token'] === 'string'
          ? req.headers['x-slot-session-token']
          : '') ||
        bearerToken ||
        (typeof req.query.slotSessionToken === 'string' ? req.query.slotSessionToken : '');

      if (!rawSlotToken.trim()) {
        return fail(res, 'Verify your mobile number first', 401);
      }

      const tokenCheck = verifySignedSlotSessionToken(rawSlotToken);
      if (!tokenCheck.valid) {
        return fail(
          res,
          tokenCheck.reason === 'EXPIRED'
            ? 'Slot verification session expired. Verify your mobile number first'
            : 'Verify your mobile number first',
          401
        );
      }

      const rawSuppliedMobile =
        (typeof req.query.mobile === 'string' ? req.query.mobile.trim() : '') ||
        (typeof req.headers['x-slot-mobile'] === 'string'
          ? req.headers['x-slot-mobile'].trim()
          : '') ||
        (typeof req.headers['x-mobile'] === 'string' ? req.headers['x-mobile'].trim() : '');
      if (rawSuppliedMobile) {
        const mobCheck = normalizeAppointmentMobile(rawSuppliedMobile);
        if (!mobCheck.valid || mobCheck.mobile !== tokenCheck.mobile) {
          return fail(
            res,
            'Slot verification token belongs to a different mobile number.',
            403
          );
        }
      }
    }

    const requestedDate =
      typeof req.query.date === 'string' && req.query.date.trim()
        ? req.query.date.trim()
        : getTodayIstDate();

    if (!isValidIsoDate(requestedDate)) {
      return fail(res, 'Invalid date format. Use YYYY-MM-DD.', 400);
    }

    const parsedServiceIds = parseQueryServiceIds(req);
    let scheduleFilter: ScheduleServiceFilterRef | undefined;
    if (parsedServiceIds.length > 0) {
      const svcSel = resolveAppointmentServices(
        req,
        settings,
        { serviceIds: parsedServiceIds },
        { requireActiveAndAvailable: true }
      );
      if (!svcSel.ok) {
        return fail(res, svcSel.errorMessage, svcSel.errorStatus);
      }
      scheduleFilter = {
        serviceIds: svcSel.serviceIds,
        requiredDurationMinutes: svcSel.totalDurationMinutes,
        requiredUnits: svcSel.totalCapacityUnits,
      };
    }

    const slotInfo = generateSlotsForDate(erp, requestedDate, new Date(), scheduleFilter, true);
    return ok(res, {
      ...slotInfo,
      publicBookingEnabled: settings.publicBookingEnabled,
      timezone: settings.timezone,
    });
  });

  app.post('/api/public/appointments/book', async (req, res) => {
    pruneEphemMaps();
    const settings = erp.appointmentSettings;
    if (!settings.publicBookingEnabled) {
      return fail(res, 'Public online appointment booking is currently disabled.', 403);
    }

    const customerName = sanitizeText(String(req.body?.customerName || ''));
    const fatherOrHusbandName = sanitizeText(String(req.body?.fatherOrHusbandName || ''));
    const existingCustomerId = sanitizeText(String(req.body?.existingCustomerId || ''));
    const referenceNumber = sanitizeText(String(req.body?.referenceNumber || ''));
    const remarks = sanitizeText(String(req.body?.remarks || '')).slice(0, 400);
    const appointmentDate = String(req.body?.appointmentDate || '').trim();
    const rawSlotStart = String(req.body?.slotStartTime || '').trim();
    const slotStartTime = normalizeTimeTo24h(rawSlotStart) || rawSlotStart;
    const bookingSessionId = sanitizeText(String(req.body?.bookingSessionId || ''));
    const bookingToken = String(req.body?.bookingToken || '').trim();
    const mobCheck = normalizeAppointmentMobile(req.body?.mobile);

    if (!customerName || customerName.length < 2) {
      return fail(res, 'Customer full name is required (minimum 2 characters).', 400);
    }
    if (!mobCheck.valid) {
      return fail(res, mobCheck.message || 'Valid 10-digit mobile number is required.', 400);
    }
    const svcSel = resolveAppointmentServices(req, settings, req.body, {
      requireActiveAndAvailable: true,
    });
    if (!svcSel.ok) {
      return fail(res, svcSel.errorMessage, svcSel.errorStatus);
    }
    if (!isValidIsoDate(appointmentDate)) {
      return fail(res, 'Valid appointment date (YYYY-MM-DD) is required.', 400);
    }
    if (parseHhMmToMinutes(slotStartTime) < 0) {
      return fail(res, 'Valid appointment time (12-hour AM/PM IST) is required.', 400);
    }

    let otpDb: ReturnType<typeof getAppointmentOtpFirestore> = null;
    try {
      otpDb = getAppointmentOtpFirestore();
    } catch (err) {
      const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
      return fail(res, err instanceof Error ? err.message : 'Appointment OTP persistence unavailable.', status);
    }

    // Verify OTP booking token binding before entering atomic booking lock
    let tokenRecord: VerifiedBookingTokenRecord | undefined;
    const tokenHash = bookingToken ? sha256(bookingToken) : '';
    if (settings.otpRequired) {
      if (!bookingToken || !bookingSessionId) {
        return fail(res, 'Mandatory mobile OTP verification is required before booking.', 401);
      }
      if (otpDb) {
        try {
          const tokSnap = await otpDb.collection(APPOINTMENT_BOOKING_TOKENS_COL).doc(tokenHash).get();
          if (tokSnap.exists) {
            tokenRecord = tokSnap.data() as VerifiedBookingTokenRecord;
          }
        } catch (err) {
          const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
          return fail(res, err instanceof Error ? err.message : 'Unable to verify booking token in Cloud Firestore.', status);
        }
      } else {
        tokenRecord = verifiedBookingTokens.get(tokenHash);
      }

      if (!tokenRecord || tokenRecord.consumed) {
        return fail(res, 'OTP verification token is missing, invalid, or already used.', 401);
      }
      if (Date.now() > tokenRecord.expiresAtMs) {
        if (otpDb) {
          await otpDb.collection(APPOINTMENT_BOOKING_TOKENS_COL).doc(tokenHash).delete().catch(() => {});
        } else {
          verifiedBookingTokens.delete(tokenHash);
        }
        return fail(res, 'OTP verification session expired. Please verify mobile OTP again.', 401);
      }
      if (
        tokenRecord.mobile !== mobCheck.mobile ||
        tokenRecord.bookingSessionId !== bookingSessionId
      ) {
        return fail(
          res,
          'Mobile number or session mismatch with OTP verification.',
          403
        );
      }
    }

    const atomicResult = await erp.runAppointmentAtomic(async () => {
      const liveSettings = erp.appointmentSettings;
      if (liveSettings.otpRequired && (!tokenRecord || tokenRecord.consumed)) {
        return { errorStatus: 401, errorMessage: 'OTP verification token was already consumed.' };
      }

      const liveSvcSel = resolveAppointmentServices(req, liveSettings, req.body, {
        requireActiveAndAvailable: true,
      });
      if (!liveSvcSel.ok) {
        return { errorStatus: liveSvcSel.errorStatus, errorMessage: liveSvcSel.errorMessage };
      }

      const svcFilter: ScheduleServiceFilterRef = {
        serviceIds: liveSvcSel.serviceIds,
        requiredDurationMinutes: liveSvcSel.totalDurationMinutes,
        requiredUnits: liveSvcSel.totalCapacityUnits,
      };
      const dayInfo = generateSlotsForDate(erp, appointmentDate, new Date(), svcFilter, true);
      if (!dayInfo.bookingEnabled) {
        return {
          errorStatus: 400,
          errorMessage: `Appointment booking is currently disabled for ${liveSvcSel.primaryService.name}.`,
        };
      }
      if (dayInfo.isPastDate) {
        return { errorStatus: 400, errorMessage: 'Cannot book appointments for past dates.' };
      }
      if (!dayInfo.isWorkingDay || dayInfo.isClosed) {
        return {
          errorStatus: 400,
          errorMessage: 'Appointments are not available on this holiday. Please select another working day.',
          extraData: {
            holidayInfo: dayInfo.holidayInfo,
            closedReason: dayInfo.closedReason,
            nextAvailableWorkingDate: dayInfo.nextAvailableWorkingDate,
            nextAvailableSlot: dayInfo.nextAvailableSlot,
            alternativeDates: getNextAvailableDates(erp, appointmentDate, new Date(), svcFilter),
          },
        };
      }
      if (!dayInfo.isWithinWindow) {
        return {
          errorStatus: 400,
          errorMessage: `Appointments can only be booked up to ${liveSettings.advanceBookingDays} days in advance.`,
        };
      }

      const requestedSlot = dayInfo.slots.find((s) => s.slotStartTime === slotStartTime);
      if (!requestedSlot) {
        const slotMinVal = parseHhMmToMinutes(slotStartTime);
        const lStart = parseHhMmToMinutes(dayInfo.lunchStartTime);
        const lEnd = parseHhMmToMinutes(dayInfo.lunchEndTime);
        if (dayInfo.lunchBreakEnabled && slotMinVal >= lStart && slotMinVal < lEnd) {
          return {
            errorStatus: 400,
            errorMessage: `Appointments cannot be booked during the lunch break (${dayInfo.lunchStartTimeDisplay} - ${dayInfo.lunchEndTimeDisplay}).`,
          };
        }
        return { errorStatus: 400, errorMessage: 'Selected time slot does not exist on center schedule.' };
      }
      if (requestedSlot.status === 'PAST') {
        return {
          errorStatus: 400,
          errorMessage: 'Selected time slot has already passed or is within the minimum advance booking cutoff. Choose an upcoming slot.',
        };
      }
      if (dayInfo.bookedCount + liveSvcSel.totalCapacityUnits > dayInfo.dailyCapacity) {
        return {
          errorStatus: 409,
          errorMessage: `Daily booking limit (${dayInfo.bookedCount}/${dayInfo.dailyCapacity} units used, ${liveSvcSel.totalCapacityUnits} units needed) is exceeded for ${formatDateDdMmYyyy(appointmentDate)}.`,
          extraData: {
            alternativeDates: getNextAvailableDates(erp, appointmentDate, new Date(), svcFilter),
            nextAvailableWorkingDate: dayInfo.nextAvailableWorkingDate,
            nextAvailableSlot: dayInfo.nextAvailableSlot,
          },
        };
      }
      if (requestedSlot.contiguousFit === false) {
        return {
          errorStatus: 400,
          errorMessage: `Selected slot ${formatTime12h(slotStartTime)} does not have ${liveSvcSel.totalDurationMinutes} contiguous minutes available before lunch break or closing time.`,
        };
      }
      if (requestedSlot.status === 'BOOKED') {
        return {
          errorStatus: 409,
          errorMessage: 'Selected time slot was just booked or overlaps another reservation. Please select another available slot.',
          extraData: {
            alternativeSlots: dayInfo.slots.filter((s) => s.status === 'AVAILABLE').slice(0, 8),
          },
        };
      }

      const dupConflict = findDuplicateServiceConflictDetail(erp, {
        mobile: mobCheck.mobile,
        serviceIds: liveSvcSel.serviceIds,
        appointmentDate,
      });
      if (dupConflict) {
        const conflictItem = liveSvcSel.items.find((i) => i.serviceId === dupConflict.serviceId);
        return {
          errorStatus: 409,
          errorMessage: `Duplicate booking prevented: Mobile ${mobCheck.mobile} already has an active appointment (${dupConflict.appointment.appointmentId} · Token ${dupConflict.appointment.tokenNumber}) for ${conflictItem?.serviceName || dupConflict.serviceId} on ${formatDateDdMmYyyy(appointmentDate)}.`,
        };
      }

      // Consume verified OTP token single-use ONLY after all checks succeed
      if (tokenRecord && !otpDb) {
        tokenRecord.consumed = true;
      }

      const prevDocSeq = p3.docSequence.exportState();
      const prevTokenSeq = erp.getAppointmentTokenSequence(appointmentDate);
      const prefix = p3.globalConfig.prefixes.APPOINTMENT || 'MAP';
      const formattedAppointmentId = await p3.docSequence.allocateNext('APPOINTMENT', prefix);
      const financialYear = p3.docSequence.getCurrentFinancialYear();
      const tokenAlloc = erp.allocateNextDailyToken(appointmentDate);
      const trackingToken = generateToken(18);
      const trackingTokenHash = sha256(trackingToken);
      const nowIso = new Date().toISOString();
      const matchedCustomer = resolveLinkedCustomer(erp, {
        existingCustomerId,
        referenceNumber,
        mobile: mobCheck.mobile,
      });
      const resolvedCustomerId = matchedCustomer?.customerId || (existingCustomerId || undefined);
      const resolvedReferenceNo =
        referenceNumber || (matchedCustomer ? getCustomerReferenceNo(matchedCustomer) : undefined);

      const qrPayload = `?trackAppointment=${encodeURIComponent(formattedAppointmentId)}&token=${encodeURIComponent(trackingToken)}`;
      const firstItem = liveSvcSel.items[0];
      const slotEndTime =
        requestedSlot.bookingEndTime ||
        formatMinutesToHhMm(parseHhMmToMinutes(requestedSlot.slotStartTime) + liveSvcSel.totalDurationMinutes);

      const record: AppointmentRecord = {
        id: erp.nextNumericId('appointment'),
        appointmentId: formattedAppointmentId,
        financialYear,
        tokenNumber: tokenAlloc.tokenNumber,
        tokenSequence: tokenAlloc.tokenSequence,
        bookingSource: 'Public Online Booking',
        confirmationMode: liveSettings.confirmationMode,
        status: 'Confirmed',
        serviceId: firstItem.serviceId,
        serviceCode: firstItem.serviceCode,
        serviceName: firstItem.serviceName,
        categoryName: firstItem.categoryName,
        estimatedCharge: firstItem.feeSnapshot,
        serviceItems: liveSvcSel.items,
        totalServices: liveSvcSel.totalServices,
        totalFee: liveSvcSel.totalFee,
        totalDurationMinutes: liveSvcSel.totalDurationMinutes,
        totalCapacityUnits: liveSvcSel.totalCapacityUnits,
        appointmentDate,
        slotStartTime: requestedSlot.slotStartTime,
        slotEndTime,
        slotDurationMinutes: liveSvcSel.totalDurationMinutes,
        customerName,
        fatherOrHusbandName: fatherOrHusbandName || undefined,
        mobile: mobCheck.mobile,
        existingCustomerId: resolvedCustomerId,
        referenceNumber: resolvedReferenceNo,
        remarks: remarks || undefined,
        otpVerified: Boolean(liveSettings.otpRequired),
        otpVerifiedAt: tokenRecord?.verifiedAt ?? null,
        otpChallengeId: tokenRecord?.challengeId ?? null,
        assignedStaffId: null,
        assignedStaffName: null,
        assignedCounterCode: null,
        capacityOverride: false,
        capacityOverrideReason: null,
        trackingTokenHash,
        qrPayload,
        auditHistory: [
          {
            at: nowIso,
            actorUserId: 'PUBLIC_PORTAL',
            actorRole: 'PUBLIC',
            action: 'BOOKED',
            newValue: `${formatDateDdMmYyyy(appointmentDate)} ${formatTime12h(requestedSlot.slotStartTime)} IST (${tokenAlloc.tokenNumber})`,
            notes: `Automatic confirmation via Public Online Booking (${mobCheck.mobile}) · Services (${liveSvcSel.totalServices}): ${liveSvcSel.serviceListSummary}`,
          },
        ],
        createdBy: 'PUBLIC_PORTAL',
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      erp.appointments.unshift(record);
      try {
        if (otpDb && liveSettings.otpRequired && tokenHash) {
          const safeAppId = sanitizeKey(record.appointmentId);
          const { trackingTokenHash: _omitHash, ...safeAppointmentPayload } = record;
          await runCoordinatorProtectedDirectWrite({
            collection: 'appointments',
            docId: record.appointmentId,
            label: `appointments/${record.appointmentId}`,
            rawBody: req.body,
            writeFn: () =>
              otpDb!.runTransaction(async (tx) => {
                const tokenRef = otpDb!.collection(APPOINTMENT_BOOKING_TOKENS_COL).doc(tokenHash);
                const tSnap = await tx.get(tokenRef);
                if (!tSnap.exists) {
                  throw new FirestorePersistenceError('OTP verification token is missing or expired.', 401, 'OTP_TOKEN_INVALID');
                }
                const liveTok = tSnap.data() as VerifiedBookingTokenRecord;
                if (
                  liveTok.consumed ||
                  Date.now() > liveTok.expiresAtMs ||
                  liveTok.mobile !== mobCheck.mobile ||
                  liveTok.bookingSessionId !== bookingSessionId
                ) {
                  throw new FirestorePersistenceError('OTP verification token was already consumed or mismatched.', 401, 'OTP_TOKEN_CONSUMED');
                }
                tx.set(tokenRef, { ...liveTok, consumed: true });
                tx.set(
                  otpDb!.collection('appointments').doc(safeAppId),
                  stripUndefinedDeep(safeAppointmentPayload) as Record<string, unknown>
                );
              }),
          });
          if (tokenRecord) tokenRecord.consumed = true;
        } else {
          await runCoordinatorProtectedDirectWrite({
            collection: 'appointments',
            docId: record.appointmentId,
            label: `appointments/${record.appointmentId}`,
            rawBody: req.body,
            writeFn: () => syncAppointmentToFirebase(record),
          });
        }
      } catch (err) {
        const opCtx = operationContextStorage.getStore();
        if (!hasContextDurableOrUncertainWrites(opCtx) && !isFirestoreTimeoutError(err)) {
          const idx = erp.appointments.indexOf(record);
          if (idx >= 0) erp.appointments.splice(idx, 1);
          p3.docSequence.restoreState(prevDocSeq);
          erp.restoreAppointmentTokenSequence(appointmentDate, prevTokenSeq);
          if (tokenRecord && !otpDb) tokenRecord.consumed = false;
        }
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        const msg = err instanceof FirestorePersistenceError ? err.message : 'Unable to persist appointment booking to Cloud Firestore.';
        return { errorStatus: status, errorMessage: msg };
      }

      try {
        await dispatchAppointmentNotifications({
          record,
          eventKey: 'APPOINTMENT_CONFIRMED',
          actorUserId: 'PUBLIC_PORTAL',
          messagePreview: `Appointment ${record.appointmentId} (${record.tokenNumber}) confirmed for ${record.customerName} on ${formatDateDdMmYyyy(record.appointmentDate)} ${formatSlotLabel(record.slotStartTime, record.slotEndTime)}.`,
        });
      } catch (err) {
        const opCtx = operationContextStorage.getStore();
        if (!hasContextDurableOrUncertainWrites(opCtx) && !isFirestoreTimeoutError(err)) {
          const idx = erp.appointments.indexOf(record);
          if (idx >= 0) erp.appointments.splice(idx, 1);
          p3.docSequence.restoreState(prevDocSeq);
          erp.restoreAppointmentTokenSequence(appointmentDate, prevTokenSeq);
          if (tokenRecord && !otpDb) tokenRecord.consumed = false;
        }
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        const msg = err instanceof FirestorePersistenceError ? err.message : 'Unable to persist appointment notification to Cloud Firestore.';
        return { errorStatus: status, errorMessage: msg };
      }

      onPersistRuntime?.();

      return {
        record,
        trackingToken,
      };
    });

    if ('errorStatus' in atomicResult && atomicResult.errorStatus) {
      return fail(
        res,
        atomicResult.errorMessage,
        atomicResult.errorStatus,
        atomicResult.extraData ?? null
      );
    }

    const { record, trackingToken } = atomicResult as {
      record: AppointmentRecord;
      trackingToken: string;
    };

    return ok(
      res,
      {
        appointment: sanitizeCustomerFacingAppointment(record),
        trackingToken,
        slip: buildConfirmationSlip(record, p3),
      },
      `Appointment ${record.appointmentId} confirmed automatically! Queue Token: ${record.tokenNumber}.`,
      201
    );
  });

  app.get('/api/public/appointments/track', (req, res) => {
    const appointmentId = sanitizeText(String(req.query.appointmentId || '')).toUpperCase();
    const trackingToken = String(req.query.trackingToken || req.query.token || '').trim();
    const rawMobile = String(req.query.mobile || '').trim();

    if (!appointmentId) {
      return fail(res, 'Appointment ID is required.', 400);
    }

    const record = erp.appointments.find(
      (a) => a.appointmentId.toUpperCase() === appointmentId
    );
    if (!record) {
      return fail(res, 'Appointment not found.', 404);
    }

    const tokenMatches =
      Boolean(trackingToken) &&
      Boolean(record.trackingTokenHash) &&
      verifyTimingSafeHex(record.trackingTokenHash!, sha256(trackingToken));

    let mobileMatches = false;
    if (rawMobile) {
      const mobCheck = normalizeAppointmentMobile(rawMobile);
      mobileMatches = mobCheck.valid && mobCheck.mobile === record.mobile;
    }

    if (!tokenMatches && !mobileMatches) {
      return fail(
        res,
        'Enter the registered 10-digit mobile number or valid slip tracking token to view appointment details.',
        403
      );
    }

    return ok(res, {
      appointment: sanitizeCustomerFacingAppointment(record),
      slip: buildConfirmationSlip(record, p3),
    });
  });

  app.get('/api/public/appointments/:appointmentId/slip.pdf', async (req, res) => {
    const appointmentId = sanitizeText(String(req.params.appointmentId || '')).toUpperCase();
    const trackingToken = String(req.query.trackingToken || req.query.token || '').trim();
    const rawMobile = String(req.query.mobile || '').trim();

    const record = erp.appointments.find(
      (a) => a.appointmentId.toUpperCase() === appointmentId
    );
    if (!record) {
      return fail(res, 'Appointment not found.', 404);
    }

    const tokenMatches =
      Boolean(trackingToken) &&
      Boolean(record.trackingTokenHash) &&
      verifyTimingSafeHex(record.trackingTokenHash!, sha256(trackingToken));

    let mobileMatches = false;
    if (rawMobile) {
      const mobCheck = normalizeAppointmentMobile(rawMobile);
      mobileMatches = mobCheck.valid && mobCheck.mobile === record.mobile;
    }

    if (!tokenMatches && !mobileMatches) {
      return fail(res, 'Valid mobile number or tracking token is required to download slip PDF.', 403);
    }

    try {
      const pdfBuf = await generateAppointmentSlipPdfBuffer(record, p3);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="MUN_Appointment_${record.appointmentId}.pdf"`
      );
      return res.status(200).send(pdfBuf);
    } catch (err) {
      return fail(
        res,
        err instanceof Error ? err.message : 'Unable to generate PDF slip.',
        500
      );
    }
  });

  // =========================================================================
  // ADMIN / STAFF PROTECTED APPOINTMENT ROUTES
  // =========================================================================

  app.get('/api/appointments/settings', requireAuth, requireAppointmentPerm('VIEW'), (_req, res) => {
    return ok(res, {
      settings: erp.appointmentSettings,
      appointmentPrefix: p3.globalConfig.prefixes.APPOINTMENT || 'MAP',
      publicBookingPath: '?bookAppointment=1',
    });
  });

  app.put('/api/appointments/settings', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      !securityStore.isMasterAdminUser(actor) &&
      !securityStore.hasPermission(actor, 'settings', 'EDIT')
    ) {
      return fail(res, 'Forbidden: Missing settings.EDIT permission to modify appointment settings.', 403);
    }

    const cur = erp.appointmentSettings;
    const prevSnapshot = JSON.stringify(cur);

    const nextSlotDuration =
      req.body?.slotDurationMinutes !== undefined
        ? Math.trunc(Number(req.body.slotDurationMinutes))
        : cur.slotDurationMinutes;
    const nextAdvanceDays =
      req.body?.advanceBookingDays !== undefined
        ? Math.trunc(Number(req.body.advanceBookingDays))
        : cur.advanceBookingDays;
    const rawStartTime =
      typeof req.body?.startTime === 'string' && req.body.startTime.trim()
        ? req.body.startTime.trim()
        : cur.startTime;
    const rawEndTime =
      typeof req.body?.endTime === 'string' && req.body.endTime.trim()
        ? req.body.endTime.trim()
        : cur.endTime;
    const nextStartTime = normalizeTimeTo24h(rawStartTime) || '';
    const nextEndTime = normalizeTimeTo24h(rawEndTime) || '';

    const nextLunchEnabled =
      typeof req.body?.lunchBreakEnabled === 'boolean'
        ? req.body.lunchBreakEnabled
        : cur.lunchBreakEnabled !== false;
    const rawLunchStartTime =
      typeof req.body?.lunchStartTime === 'string' && req.body.lunchStartTime.trim()
        ? req.body.lunchStartTime.trim()
        : cur.lunchStartTime || DEFAULT_LUNCH_START_TIME;
    const rawLunchEndTime =
      typeof req.body?.lunchEndTime === 'string' && req.body.lunchEndTime.trim()
        ? req.body.lunchEndTime.trim()
        : cur.lunchEndTime || DEFAULT_LUNCH_END_TIME;
    const nextLunchStartTime = normalizeTimeTo24h(rawLunchStartTime) || '';
    const nextLunchEndTime = normalizeTimeTo24h(rawLunchEndTime) || '';

    const nextMinAdvance =
      req.body?.minAdvanceBookingMinutes !== undefined
        ? Math.trunc(Number(req.body.minAdvanceBookingMinutes))
        : cur.minAdvanceBookingMinutes ?? 30;
    const nextCancelCutoff =
      req.body?.cancelCutoffMinutes !== undefined
        ? Math.trunc(Number(req.body.cancelCutoffMinutes))
        : cur.cancelCutoffMinutes ?? 60;
    const nextMaxPerSlot =
      req.body?.maxCustomersPerSlot !== undefined
        ? Math.trunc(Number(req.body.maxCustomersPerSlot))
        : cur.maxCustomersPerSlot ?? 1;
    const nextMaxServices =
      req.body?.maxServicesPerAppointment !== undefined
        ? Math.trunc(Number(req.body.maxServicesPerAppointment))
        : cur.maxServicesPerAppointment ?? DEFAULT_MAX_SERVICES_PER_APPOINTMENT;

    if (!Number.isFinite(nextSlotDuration) || nextSlotDuration < 5 || nextSlotDuration > 120) {
      return fail(res, 'Slot duration must be between 5 and 120 minutes.', 400);
    }
    if (!Number.isFinite(nextAdvanceDays) || nextAdvanceDays < 1 || nextAdvanceDays > 90) {
      return fail(res, 'Advance booking window must be between 1 and 90 days.', 400);
    }
    if (!Number.isFinite(nextMinAdvance) || nextMinAdvance < 0 || nextMinAdvance > 1440) {
      return fail(res, 'Minimum advance booking notice must be between 0 and 1440 minutes.', 400);
    }
    if (!Number.isFinite(nextCancelCutoff) || nextCancelCutoff < 0 || nextCancelCutoff > 1440) {
      return fail(res, 'Cancel/reschedule cutoff must be between 0 and 1440 minutes.', 400);
    }
    if (!Number.isFinite(nextMaxPerSlot) || nextMaxPerSlot < 1 || nextMaxPerSlot > 20) {
      return fail(res, 'Max customers per slot must be between 1 and 20.', 400);
    }
    if (
      !Number.isFinite(nextMaxServices) ||
      nextMaxServices < MIN_SERVICES_PER_APPOINTMENT ||
      nextMaxServices > MAX_SERVICES_PER_APPOINTMENT
    ) {
      return fail(
        res,
        `Max services per appointment must be between ${MIN_SERVICES_PER_APPOINTMENT} and ${MAX_SERVICES_PER_APPOINTMENT}.`,
        400
      );
    }
    const startMin = parseHhMmToMinutes(nextStartTime);
    const endMin = parseHhMmToMinutes(nextEndTime);
    if (startMin < 0 || endMin <= startMin) {
      return fail(res, 'Opening and closing times must be valid IST times with closing after opening.', 400);
    }
    if (nextLunchEnabled) {
      const lStart = parseHhMmToMinutes(nextLunchStartTime);
      const lEnd = parseHhMmToMinutes(nextLunchEndTime);
      if (lStart < 0 || lEnd <= lStart || lStart < startMin || lEnd > endMin) {
        return fail(res, 'Lunch break start/end times must be within office opening and closing hours.', 400);
      }
    }

    const computedCapacity =
      generateOperatingDaySlots({
        startTime: nextStartTime,
        endTime: nextEndTime,
        slotDurationMinutes: nextSlotDuration,
        lunchBreakEnabled: nextLunchEnabled,
        lunchStartTime: nextLunchStartTime,
        lunchEndTime: nextLunchEndTime,
      }).length * nextMaxPerSlot;

    const nextDailyCapacity =
      req.body?.dailyCapacity !== undefined
        ? Math.trunc(Number(req.body.dailyCapacity))
        : req.body?.startTime !== undefined ||
          req.body?.endTime !== undefined ||
          req.body?.slotDurationMinutes !== undefined ||
          req.body?.lunchBreakEnabled !== undefined ||
          req.body?.lunchStartTime !== undefined ||
          req.body?.lunchEndTime !== undefined ||
          req.body?.maxCustomersPerSlot !== undefined
        ? Math.max(1, computedCapacity)
        : cur.dailyCapacity;

    if (!Number.isFinite(nextDailyCapacity) || nextDailyCapacity < 1 || nextDailyCapacity > 500) {
      return fail(res, 'Daily capacity must be between 1 and 500.', 400);
    }

    const nextWorkingDays: number[] = Array.isArray(req.body?.workingDays)
      ? Array.from(
          new Set<number>(
            req.body.workingDays
              .map((n: unknown) => Number(n))
              .filter((n: number) => Number.isInteger(n) && n >= 0 && n <= 6)
          )
        )
      : cur.workingDays;
    if (nextWorkingDays.length === 0) {
      return fail(res, 'Select at least one working day.', 400);
    }

    const updated: AppointmentSettings = {
      publicBookingEnabled:
        typeof req.body?.publicBookingEnabled === 'boolean'
          ? req.body.publicBookingEnabled
          : cur.publicBookingEnabled,
      confirmationMode:
        req.body?.confirmationMode === 'MANUAL' ? 'MANUAL' : cur.confirmationMode === 'MANUAL' && req.body?.confirmationMode === undefined ? 'MANUAL' : 'AUTOMATIC',
      otpRequired:
        typeof req.body?.otpRequired === 'boolean' ? req.body.otpRequired : cur.otpRequired,
      publicSlotsRequireOtp:
        typeof req.body?.publicSlotsRequireOtp === 'boolean'
          ? req.body.publicSlotsRequireOtp
          : (cur.publicSlotsRequireOtp ?? true),
      dailyCapacity: nextDailyCapacity,
      slotDurationMinutes: nextSlotDuration,
      timezone: 'Asia/Kolkata',
      workingDays: nextWorkingDays,
      startTime: nextStartTime,
      endTime: nextEndTime,
      lunchBreakEnabled: nextLunchEnabled,
      lunchStartTime: nextLunchStartTime,
      lunchEndTime: nextLunchEndTime,
      advanceBookingDays: nextAdvanceDays,
      minAdvanceBookingMinutes: nextMinAdvance,
      cancelCutoffMinutes: nextCancelCutoff,
      maxCustomersPerSlot: nextMaxPerSlot,
      maxServicesPerAppointment: nextMaxServices,
      perServiceSettings: cur.perServiceSettings || {},
      holidays: cur.holidays || [],
      updatedAt: new Date().toISOString(),
      updatedBy: actor.userId,
    };

    const prevSettingsRef = erp.appointmentSettings;
    erp.appointmentSettings = updated;

    try {
      await runCoordinatorProtectedDirectWrite({
        collection: 'appointmentSettings',
        docId: 'appointmentSettings',
        label: 'appointmentSettings/default',
        rawBody: req.body,
        writeFn: () => syncAppointmentSettingsToFirebase(erp.appointmentSettings),
      });
    } catch (err) {
      const opCtx = operationContextStorage.getStore();
      if (!hasContextDurableOrUncertainWrites(opCtx) && !isFirestoreTimeoutError(err)) {
        erp.appointmentSettings = prevSettingsRef;
      }
      const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
      return fail(res, err instanceof Error ? err.message : 'Unable to persist appointment settings to Cloud Firestore.', status);
    }

    p3.addHistory({
      settingModule: 'Global Configuration',
      settingName: 'Appointment Booking Settings',
      oldValue: prevSnapshot,
      newValue: JSON.stringify(updated),
      changeReason: sanitizeText(String(req.body?.reason || 'Updated appointment booking settings')),
      changedBy: actor.userId,
      approvedBy: actor.userId,
    });
    securityStore.addSecurityLog({
      actorUserId: actor.userId,
      eventType: 'SENSITIVE_ACTION',
      result: 'SUCCESS',
      ipAddress: getClientIp(req),
      deviceInfo: String(req.headers['user-agent'] || 'Web'),
      summary: `Updated Appointment Booking Settings (publicEnabled=${updated.publicBookingEnabled}, capacity=${updated.dailyCapacity}/day, maxServices=${updated.maxServicesPerAppointment}, otpRequired=${updated.otpRequired}, publicSlotsRequireOtp=${resolvePublicSlotsRequireOtp(updated)}).`,
    });

    onPersistRuntime?.();
    return ok(res, { settings: updated }, 'Appointment settings saved.');
  });

  app.put('/api/appointments/services/:serviceId/settings', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      !securityStore.hasPermission(actor, 'appointments', 'APPROVE') &&
      !securityStore.hasPermission(actor, 'settings', 'EDIT')
    ) {
      return fail(res, 'Forbidden: Missing appointments.APPROVE or settings.EDIT permission.', 403);
    }
    const service = erp.services.find((s) => s.serviceId === req.params.serviceId && !s.deletedAt);
    if (!service) {
      return fail(res, 'Service not found.', 404);
    }

    const b = req.body ?? {};
    const cur = erp.appointmentSettings;
    const prev = cur.perServiceSettings?.[service.serviceId];
    const rawStartTime =
      typeof b.startTime === 'string' && b.startTime.trim() ? b.startTime.trim() : prev?.startTime;
    const rawEndTime =
      typeof b.endTime === 'string' && b.endTime.trim() ? b.endTime.trim() : prev?.endTime;
    const startTime = rawStartTime ? normalizeTimeTo24h(rawStartTime) || '' : undefined;
    const endTime = rawEndTime ? normalizeTimeTo24h(rawEndTime) || '' : undefined;
    if (rawStartTime && (!startTime || parseHhMmToMinutes(startTime) < 0)) {
      return fail(res, 'Invalid service start time (IST).', 400);
    }
    if (rawEndTime && (!endTime || parseHhMmToMinutes(endTime) < 0)) {
      return fail(res, 'Invalid service end time (IST).', 400);
    }
    const effStart = startTime || cur.startTime;
    const effEnd = endTime || cur.endTime;
    if (parseHhMmToMinutes(effEnd) <= parseHhMmToMinutes(effStart)) {
      return fail(res, 'Service closing time must be after opening time.', 400);
    }

    const slotDurationMinutes =
      b.slotDurationMinutes !== undefined
        ? Math.max(5, Math.min(120, Math.trunc(Number(b.slotDurationMinutes))))
        : prev?.slotDurationMinutes;
    const maxCustomersPerSlot =
      b.maxCustomersPerSlot !== undefined
        ? Math.max(1, Math.min(20, Math.trunc(Number(b.maxCustomersPerSlot))))
        : prev?.maxCustomersPerSlot;
    const advanceBookingDays =
      b.advanceBookingDays !== undefined
        ? Math.max(1, Math.min(90, Math.trunc(Number(b.advanceBookingDays))))
        : prev?.advanceBookingDays;
    const minAdvanceBookingMinutes =
      b.minAdvanceBookingMinutes !== undefined
        ? Math.max(0, Math.min(1440, Math.trunc(Number(b.minAdvanceBookingMinutes))))
        : prev?.minAdvanceBookingMinutes;

    const rawLunchStart =
      typeof b.lunchStartTime === 'string' && b.lunchStartTime.trim()
        ? b.lunchStartTime.trim()
        : prev?.lunchStartTime;
    const rawLunchEnd =
      typeof b.lunchEndTime === 'string' && b.lunchEndTime.trim()
        ? b.lunchEndTime.trim()
        : prev?.lunchEndTime;
    const normalizedLunchStart = rawLunchStart ? normalizeTimeTo24h(rawLunchStart) || undefined : undefined;
    const normalizedLunchEnd = rawLunchEnd ? normalizeTimeTo24h(rawLunchEnd) || undefined : undefined;
    if ((rawLunchStart && !normalizedLunchStart) || (rawLunchEnd && !normalizedLunchEnd)) {
      return fail(res, 'Invalid service lunch break start/end time (IST).', 400);
    }

    const entry: ServiceAppointmentSetting = {
      serviceId: service.serviceId,
      bookingEnabled:
        typeof b.bookingEnabled === 'boolean'
          ? b.bookingEnabled
          : prev?.bookingEnabled ?? true,
      slotDurationMinutes,
      startTime,
      endTime,
      lunchBreakEnabled:
        typeof b.lunchBreakEnabled === 'boolean' ? b.lunchBreakEnabled : prev?.lunchBreakEnabled,
      lunchStartTime: normalizedLunchStart,
      lunchEndTime: normalizedLunchEnd,
      workingDays: Array.isArray(b.workingDays)
        ? b.workingDays.map((n: unknown) => Number(n)).filter((n: number) => Number.isInteger(n) && n >= 0 && n <= 6)
        : prev?.workingDays,
      maxCustomersPerSlot,
      advanceBookingDays,
      minAdvanceBookingMinutes,
      dailyCapacity:
        b.dailyCapacity !== undefined && Number.isFinite(Number(b.dailyCapacity))
          ? Math.max(1, Math.trunc(Number(b.dailyCapacity)))
          : prev?.dailyCapacity,
      updatedAt: new Date().toISOString(),
      updatedBy: actor.userId,
    };

    const prevPerService = cur.perServiceSettings ? { ...cur.perServiceSettings } : undefined;
    if (!cur.perServiceSettings) cur.perServiceSettings = {};
    cur.perServiceSettings[service.serviceId] = entry;
    try {
      await runCoordinatorProtectedDirectWrite({
        collection: 'appointmentSettings',
        docId: 'appointmentSettings',
        label: `appointmentSettings/service/${service.serviceId}`,
        rawBody: req.body,
        writeFn: () => syncAppointmentSettingsToFirebase(erp.appointmentSettings),
      });
    } catch (err) {
      const opCtx = operationContextStorage.getStore();
      if (!hasContextDurableOrUncertainWrites(opCtx) && !isFirestoreTimeoutError(err)) {
        cur.perServiceSettings = prevPerService;
      }
      const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
      return fail(res, err instanceof Error ? err.message : 'Unable to persist service appointment settings.', status);
    }
    onPersistRuntime?.();
    return ok(
      res,
      { serviceSetting: entry, perServiceSettings: cur.perServiceSettings },
      `Service appointment settings updated for ${service.name}.`
    );
  });

  app.get('/api/appointments/holidays', requireAuth, (req: AuthedRequest, res) => {
    const year = typeof req.query.year === 'string' ? req.query.year.trim() : '';
    const type = typeof req.query.type === 'string' ? req.query.type.trim() : '';
    let list = [...(erp.appointmentSettings.holidays || [])];
    if (year) list = list.filter((h) => h.date.startsWith(year));
    if (type && type !== 'ALL') list = list.filter((h) => h.type === type);
    list.sort((a, b) => a.date.localeCompare(b.date));
    return ok(res, list);
  });

  app.post('/api/appointments/holidays', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      !securityStore.isMasterAdminUser(actor) &&
      !securityStore.hasPermission(actor, 'settings', 'EDIT')
    ) {
      return fail(res, 'Forbidden: Missing settings.EDIT permission to manage office holidays.', 403);
    }
    const date = String(req.body?.date || '').trim();
    const name = sanitizeText(String(req.body?.name || '')).slice(0, 140);
    const type = String(req.body?.type || 'OFFICE_HOLIDAY') as AppointmentHolidayRecord['type'];
    if (!isValidIsoDate(date)) {
      return fail(res, 'Valid holiday date (YYYY-MM-DD) is required.', 400);
    }
    if (!name || name.length < 2) {
      return fail(res, 'Holiday or Special Working Day name is required (min 2 characters).', 400);
    }
    if (!['OFFICIAL_WB', 'OFFICE_HOLIDAY', 'SPECIAL_WORKING_DAY'].includes(type)) {
      return fail(res, 'Holiday type must be OFFICIAL_WB, OFFICE_HOLIDAY, or SPECIAL_WORKING_DAY.', 400);
    }

    const nowIso = new Date().toISOString();
    const isClosed = type !== 'SPECIAL_WORKING_DAY';
    const rawCustomStart =
      !isClosed && typeof req.body?.customStartTime === 'string' && req.body.customStartTime.trim()
        ? req.body.customStartTime.trim()
        : undefined;
    const rawCustomEnd =
      !isClosed && typeof req.body?.customEndTime === 'string' && req.body.customEndTime.trim()
        ? req.body.customEndTime.trim()
        : undefined;
    const customStartTime = rawCustomStart ? normalizeTimeTo24h(rawCustomStart) || '' : undefined;
    const customEndTime = rawCustomEnd ? normalizeTimeTo24h(rawCustomEnd) || '' : undefined;
    if (
      (rawCustomStart && (!customStartTime || parseHhMmToMinutes(customStartTime) < 0)) ||
      (rawCustomEnd && (!customEndTime || parseHhMmToMinutes(customEndTime) < 0))
    ) {
      return fail(res, 'Custom start/end times must be valid IST times.', 400);
    }

    const record: AppointmentHolidayRecord = {
      holidayId: `HOL-${date}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
      date,
      name,
      type,
      isClosed,
      ...(customStartTime ? { customStartTime } : {}),
      ...(customEndTime ? { customEndTime } : {}),
      notes: req.body?.notes ? sanitizeText(String(req.body.notes)).slice(0, 240) : undefined,
      createdBy: actor.userId,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const prevHolidays = [...(erp.appointmentSettings.holidays || [])];
    if (!erp.appointmentSettings.holidays) erp.appointmentSettings.holidays = [];
    erp.appointmentSettings.holidays = erp.appointmentSettings.holidays.filter(
      (h) => !(h.date === date && h.type === type)
    );
    erp.appointmentSettings.holidays.push(record);
    erp.appointmentSettings.holidays.sort((a, b) => a.date.localeCompare(b.date));

    // Check active appointments on this date without deleting/cancelling them!
    const affectedAppointments = erp.appointments
      .filter(
        (a) =>
          a.appointmentDate === date &&
          !INACTIVE_SLOT_STATUSES.has(a.status) &&
          a.status !== 'Completed' &&
          a.status !== 'No Show'
      )
      .map(sanitizeAppointmentForResponse);

    let holNotif:
      | {
          id: number;
          notificationId: string;
          applicationNo: string;
          customerId: string;
          channel: 'DASHBOARD';
          eventKey: string;
          recipient: string;
          recipientUserId: string;
          recipientUid: string;
          messagePreview: string;
          consentChecked: boolean;
          consentGranted: boolean;
          status: 'Delivered (Internal)';
          statusReason: string;
          isRead: boolean;
          readAt: null;
          createdBy: string;
          createdAt: string;
        }
      | null = null;

    if (isClosed && affectedAppointments.length > 0) {
      const holNotifId = erp.nextNumericId('notif');
      const holNotificationId = `NOTIF-${holNotifId}`;
      holNotif = {
        id: holNotifId,
        notificationId: holNotificationId,
        applicationNo: record.holidayId,
        customerId: 'ADMIN_ALERT',
        channel: 'DASHBOARD' as const,
        eventKey: 'HOLIDAY_CONFLICT_NOTICE',
        recipient: actor.userId,
        recipientUserId: actor.userId,
        recipientUid: actor.firebaseUid || '',
        messagePreview: `Holiday "${name}" added for ${formatDateDdMmYyyy(date)}. ${affectedAppointments.length} active appointment(s) already exist and were preserved for Admin review/reschedule.`,
        consentChecked: true,
        consentGranted: true,
        status: 'Delivered (Internal)' as const,
        statusReason: 'Non-destructive holiday notice for existing appointments.',
        isRead: false,
        readAt: null,
        createdBy: actor.userId,
        createdAt: nowIso,
      };
      erp.notifications.unshift(holNotif);
    }

    try {
      const settingsNow = erp.appointmentSettings.updatedAt || nowIso;
      const holidayOps: Array<{
        collection: string;
        docId: string;
        data: Record<string, unknown>;
      }> = [
        {
          collection: 'settings',
          docId: 'appointmentSettings',
          data: stripUndefinedDeep({
            ...erp.appointmentSettings,
            settingKey: 'appointmentSettings',
            updatedByUid: 'SYSTEM',
            createdAt: settingsNow,
            updatedAt: settingsNow,
          }) as Record<string, unknown>,
        },
      ];
      if (holNotif) {
        holidayOps.push({
          collection: 'notifications',
          docId: holNotif.notificationId,
          data: {
            notificationId: holNotif.notificationId,
            id: holNotif.id,
            applicationNo: holNotif.applicationNo,
            customerId: holNotif.customerId,
            channel: holNotif.channel,
            eventKey: holNotif.eventKey,
            recipient: holNotif.recipient,
            messagePreview: holNotif.messagePreview,
            consentChecked: holNotif.consentChecked,
            consentGranted: holNotif.consentGranted,
            status: holNotif.status,
            statusReason: holNotif.statusReason,
            recipientUid: holNotif.recipientUid,
            recipientUserId: holNotif.recipientUserId,
            isRead: false,
            readAt: null,
            createdBy: holNotif.createdBy,
            createdByUid: holNotif.createdBy,
            createdAt: holNotif.createdAt,
            updatedAt: holNotif.createdAt,
          },
        });
      }
      await commitDirectOpsAtomic({
        ops: holidayOps,
        actorUserId: actor.userId,
        label: `appointmentSettings/holiday/${record.holidayId}`,
        rawBody: req.body,
      });
    } catch (err) {
      const opCtx = operationContextStorage.getStore();
      if (!hasContextDurableOrUncertainWrites(opCtx) && !isFirestoreTimeoutError(err)) {
        erp.appointmentSettings.holidays = prevHolidays;
        if (holNotif) {
          const targetHolNotifId = holNotif.notificationId || `NOTIF-${holNotif.id}`;
          const notifIdx = erp.notifications.findIndex(
            (n) => (n.notificationId || `NOTIF-${n.id}`) === targetHolNotifId
          );
          if (notifIdx >= 0) erp.notifications.splice(notifIdx, 1);
        }
      }
      const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
      return fail(res, err instanceof Error ? err.message : 'Unable to persist holiday record to Cloud Firestore.', status);
    }

    onPersistRuntime?.();
    return ok(
      res,
      {
        holiday: record,
        holidays: erp.appointmentSettings.holidays,
        affectedAppointmentsCount: affectedAppointments.length,
        affectedAppointments,
      },
      isClosed && affectedAppointments.length > 0
        ? `Holiday added for ${formatDateDdMmYyyy(date)}. Note: ${affectedAppointments.length} existing active appointment(s) were preserved.`
        : `${type === 'SPECIAL_WORKING_DAY' ? 'Special Working Day' : 'Holiday'} saved for ${formatDateDdMmYyyy(date)}.`,
      201
    );
  });

  app.put('/api/appointments/holidays/:holidayId', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      !securityStore.isMasterAdminUser(actor) &&
      !securityStore.hasPermission(actor, 'settings', 'EDIT')
    ) {
      return fail(res, 'Forbidden: Missing settings.EDIT permission to edit holidays.', 403);
    }
    const list = erp.appointmentSettings.holidays || [];
    const target = list.find((h) => h.holidayId === req.params.holidayId);
    if (!target) return fail(res, 'Holiday record not found.', 404);
    const prevHoliday = { ...target };
    if (req.body?.name !== undefined) {
      const cleaned = sanitizeText(String(req.body.name || '')).slice(0, 140);
      if (cleaned.length < 2) return fail(res, 'Holiday name is too short.', 400);
      target.name = cleaned;
    }
    if (req.body?.type && ['OFFICIAL_WB', 'OFFICE_HOLIDAY', 'SPECIAL_WORKING_DAY'].includes(String(req.body.type))) {
      target.type = req.body.type;
      target.isClosed = target.type !== 'SPECIAL_WORKING_DAY';
    }
    if (req.body?.customStartTime !== undefined) {
      const rawStart = String(req.body.customStartTime || '').trim();
      if (!rawStart) {
        target.customStartTime = undefined;
      } else {
        const normalizedStart = normalizeTimeTo24h(rawStart);
        if (!normalizedStart || parseHhMmToMinutes(normalizedStart) < 0) {
          return fail(res, 'Custom start time must be a valid IST time.', 400);
        }
        target.customStartTime = normalizedStart;
      }
    }
    if (req.body?.customEndTime !== undefined) {
      const rawEnd = String(req.body.customEndTime || '').trim();
      if (!rawEnd) {
        target.customEndTime = undefined;
      } else {
        const normalizedEnd = normalizeTimeTo24h(rawEnd);
        if (!normalizedEnd || parseHhMmToMinutes(normalizedEnd) < 0) {
          return fail(res, 'Custom end time must be a valid IST time.', 400);
        }
        target.customEndTime = normalizedEnd;
      }
    }
    if (req.body?.notes !== undefined) target.notes = sanitizeText(String(req.body.notes || '')).slice(0, 240);
    target.updatedAt = new Date().toISOString();
    try {
      await runCoordinatorProtectedDirectWrite({
        collection: 'appointmentSettings',
        docId: 'appointmentSettings',
        label: `appointmentSettings/holiday/${target.holidayId}`,
        rawBody: req.body,
        writeFn: () => syncAppointmentSettingsToFirebase(erp.appointmentSettings),
      });
    } catch (err) {
      const opCtx = operationContextStorage.getStore();
      if (!hasContextDurableOrUncertainWrites(opCtx) && !isFirestoreTimeoutError(err)) {
        Object.assign(target, prevHoliday);
      }
      const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
      return fail(res, err instanceof Error ? err.message : 'Unable to persist holiday update.', status);
    }
    onPersistRuntime?.();
    return ok(res, { holiday: target, holidays: list }, 'Holiday updated.');
  });

  app.delete('/api/appointments/holidays/:holidayId', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (
      !securityStore.isMasterAdminUser(actor) &&
      !securityStore.hasPermission(actor, 'settings', 'EDIT')
    ) {
      return fail(res, 'Forbidden: Missing settings.EDIT permission to delete holidays.', 403);
    }
    const list = erp.appointmentSettings.holidays || [];
    const idx = list.findIndex((h) => h.holidayId === req.params.holidayId);
    if (idx === -1) return fail(res, 'Holiday record not found.', 404);
    const [removed] = list.splice(idx, 1);
    try {
      await runCoordinatorProtectedDirectWrite({
        collection: 'appointmentSettings',
        docId: 'appointmentSettings',
        label: `appointmentSettings/holiday/delete/${removed.holidayId}`,
        rawBody: req.body,
        writeFn: () => syncAppointmentSettingsToFirebase(erp.appointmentSettings),
      });
    } catch (err) {
      const opCtx = operationContextStorage.getStore();
      if (!hasContextDurableOrUncertainWrites(opCtx) && !isFirestoreTimeoutError(err)) {
        list.splice(idx, 0, removed);
      }
      const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
      return fail(res, err instanceof Error ? err.message : 'Unable to persist holiday deletion.', status);
    }
    onPersistRuntime?.();
    return ok(res, { removed, holidays: list }, 'Holiday removed from calendar.');
  });

  app.get('/api/appointments/slots', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (actor.role !== 'CUSTOMER' && !securityStore.hasPermission(actor, 'appointments' as ModuleKey, 'VIEW')) {
      return fail(res, `Forbidden: ${actor.role} lacks appointments.VIEW permission.`, 403);
    }
    const requestedDate =
      typeof req.query.date === 'string' && req.query.date.trim()
        ? req.query.date.trim()
        : getTodayIstDate();

    const rawServiceIdsParam = req.query.serviceIds;
    let parsedServiceIds: string[] = [];
    if (Array.isArray(rawServiceIdsParam)) {
      parsedServiceIds = rawServiceIdsParam
        .flatMap((v) => String(v || '').split(','))
        .map((s) => sanitizeText(s))
        .filter(Boolean);
    } else if (typeof rawServiceIdsParam === 'string' && rawServiceIdsParam.trim()) {
      parsedServiceIds = rawServiceIdsParam
        .split(',')
        .map((s) => sanitizeText(s))
        .filter(Boolean);
    } else if (typeof req.query.serviceId === 'string' && req.query.serviceId.trim()) {
      parsedServiceIds = [sanitizeText(req.query.serviceId)];
    }

    const excludeAppointmentId =
      typeof req.query.excludeAppointmentId === 'string' && req.query.excludeAppointmentId.trim()
        ? sanitizeText(req.query.excludeAppointmentId).toUpperCase()
        : undefined;

    if (!isValidIsoDate(requestedDate)) {
      return fail(res, 'Invalid date format. Use YYYY-MM-DD.', 400);
    }

    const slotInfo = generateSlotsForDate(
      erp,
      requestedDate,
      new Date(),
      parsedServiceIds.length > 0 || excludeAppointmentId
        ? {
            ...(parsedServiceIds.length > 0 ? { serviceIds: parsedServiceIds } : {}),
            ...(excludeAppointmentId ? { excludeAppointmentId } : {}),
          }
        : undefined,
      true
    );
    return ok(res, {
      ...slotInfo,
      settings: erp.appointmentSettings,
    });
  });

  app.get('/api/appointments/customers/:mobile/history', requireAuth, requireAppointmentPerm('VIEW'), (req, res) => {
    const rawLookup = sanitizeText(String(req.params.mobile || '')).trim();
    const upperLookup = rawLookup.toUpperCase();

    let matchedCustomer =
      erp.customers.find(
        (c) =>
          !c.deletedAt &&
          (c.customerId.toUpperCase() === upperLookup ||
            getCustomerReferenceNo(c).toUpperCase() === upperLookup)
      ) ?? null;

    let targetMobile = '';
    if (!matchedCustomer) {
      const mobCheck = normalizeAppointmentMobile(rawLookup);
      if (!mobCheck.valid) {
        return fail(
          res,
          mobCheck.message || 'Valid 10-digit mobile number, Customer ID, or Customer REF NO required.',
          400
        );
      }
      targetMobile = mobCheck.mobile;
      matchedCustomer =
        erp.customers.find((c) => !c.deletedAt && c.mobile.slice(-10) === targetMobile) ?? null;
    } else {
      targetMobile = matchedCustomer.mobile.slice(-10);
    }

    const matchedRefNo = matchedCustomer ? getCustomerReferenceNo(matchedCustomer) : '';
    const history = erp.appointments
      .filter(
        (a) =>
          (targetMobile && a.mobile === targetMobile) ||
          (matchedCustomer && a.existingCustomerId?.toUpperCase() === matchedCustomer.customerId.toUpperCase()) ||
          (matchedRefNo && a.referenceNumber?.toUpperCase() === matchedRefNo.toUpperCase()) ||
          a.existingCustomerId?.toUpperCase() === upperLookup ||
          a.referenceNumber?.toUpperCase() === upperLookup
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(sanitizeAppointmentForResponse);

    return ok(res, {
      mobile: targetMobile,
      lookupKey: rawLookup,
      customer: matchedCustomer
        ? {
            customerId: matchedCustomer.customerId,
            referenceNo: getCustomerReferenceNo(matchedCustomer),
            fullName: matchedCustomer.fullName,
            fatherOrHusbandName: matchedCustomer.fatherOrHusbandName,
            village: matchedCustomer.village,
            mobile: matchedCustomer.mobile,
            verificationStatus: matchedCustomer.verificationStatus,
          }
        : null,
      appointments: history,
    });
  });

  app.get('/api/appointments', requireAuth, requireAppointmentPerm('VIEW'), (req, res) => {
    const dateFilter = typeof req.query.date === 'string' ? req.query.date.trim() : '';
    const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim() : '';
    const sourceFilter = typeof req.query.bookingSource === 'string' ? req.query.bookingSource.trim() : '';
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const serviceFilter = typeof req.query.serviceId === 'string' ? req.query.serviceId.trim() : '';
    const todayIst = getTodayIstDate();

    const filtered = erp.appointments
      .filter((a) => {
        if (dateFilter && dateFilter !== 'ALL' && a.appointmentDate !== dateFilter) return false;
        if (statusFilter && statusFilter !== 'ALL' && a.status !== statusFilter) return false;
        if (sourceFilter && sourceFilter !== 'ALL' && a.bookingSource !== sourceFilter) return false;
        if (serviceFilter && serviceFilter !== 'ALL') {
          const matchesService =
            a.serviceId === serviceFilter ||
            (Array.isArray(a.serviceItems) && a.serviceItems.some((item) => item.serviceId === serviceFilter));
          if (!matchesService) return false;
        }
        if (q) {
          const itemHay = (a.serviceItems || [])
            .map((item) => `${item.serviceName} ${item.serviceCode}`)
            .join(' ');
          const hay = [
            a.appointmentId,
            a.tokenNumber,
            a.customerName,
            a.mobile,
            a.serviceName,
            a.serviceCode,
            itemHay,
            a.existingCustomerId || '',
            a.referenceNumber || '',
          ]
            .join(' ')
            .toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (a.appointmentDate !== b.appointmentDate) {
          return a.appointmentDate.localeCompare(b.appointmentDate);
        }
        return a.slotStartTime.localeCompare(b.slotStartTime);
      })
      .map(sanitizeAppointmentForResponse);

    const targetSummaryDate = dateFilter && dateFilter !== 'ALL' ? dateFilter : todayIst;
    const dateRecords = erp.appointments.filter((a) => a.appointmentDate === targetSummaryDate);
    const activeOnDate = dateRecords.filter((a) => !INACTIVE_SLOT_STATUSES.has(a.status));
    const totalActiveUnitsForDate = calculateDayBookedUnits(dateRecords, targetSummaryDate);

    const staffList = securityStore.users
      .filter((u) => u.status === 'ACTIVE' && ['ADMIN', 'MANAGER', 'STAFF', 'EMPLOYEE'].includes(u.role))
      .map((u) => ({ userId: u.userId, fullName: u.fullName, role: u.role }));

    return ok(res, {
      appointments: filtered,
      todayIst,
      summaryDate: targetSummaryDate,
      summary: {
        totalActiveForDate: totalActiveUnitsForDate,
        dailyCapacity: erp.appointmentSettings.dailyCapacity,
        remainingForDate: Math.max(0, erp.appointmentSettings.dailyCapacity - totalActiveUnitsForDate),
        confirmedCount: dateRecords.filter((a) => a.status === 'Confirmed').length,
        checkedInCount: dateRecords.filter((a) => a.status === 'Checked In').length,
        waitingCount: dateRecords.filter((a) => a.status === 'Waiting').length,
        servingCount: dateRecords.filter((a) => a.status === 'Serving').length,
        inProgressCount: dateRecords.filter((a) => a.status === 'In Progress').length,
        completedCount: dateRecords.filter((a) => a.status === 'Completed').length,
        cancelledCount: dateRecords.filter((a) => a.status === 'Cancelled').length,
        noShowCount: dateRecords.filter((a) => a.status === 'No Show').length,
        publicCount: activeOnDate.filter((a) => a.bookingSource === 'Public Online Booking').length,
        portalCount: activeOnDate.filter((a) => a.bookingSource === 'Customer Portal Booking').length,
        adminCount: activeOnDate.filter((a) => a.bookingSource === 'Admin Created Booking').length,
      },
      settings: erp.appointmentSettings,
      staffDirectory: staffList,
      counters: p3.counters.filter(
        (c) => c.status === 'active' && ALLOWED_APPOINTMENT_COUNTERS.has(c.counterCode)
      ),
    });
  });

  app.post('/api/appointments', requireAuth, requireAppointmentPerm('ADD'), async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const settings = erp.appointmentSettings;

    const customerName = sanitizeText(String(req.body?.customerName || ''));
    const fatherOrHusbandName = sanitizeText(String(req.body?.fatherOrHusbandName || ''));
    const existingCustomerId = sanitizeText(String(req.body?.existingCustomerId || ''));
    const referenceNumber = sanitizeText(String(req.body?.referenceNumber || ''));
    const remarks = sanitizeText(String(req.body?.remarks || '')).slice(0, 400);
    const appointmentDate = String(req.body?.appointmentDate || '').trim();
    const rawSlotStart = String(req.body?.slotStartTime || '').trim();
    const slotStartTime = normalizeTimeTo24h(rawSlotStart) || rawSlotStart;
    const assignedStaffId = sanitizeText(String(req.body?.assignedStaffId || '')) || null;
    const assignedCounterCode = sanitizeText(String(req.body?.assignedCounterCode || '')) || null;
    const capacityOverride = Boolean(req.body?.capacityOverride);
    const overrideReason = sanitizeText(String(req.body?.overrideReason || ''));
    const mobCheck = normalizeAppointmentMobile(req.body?.mobile);

    if (!customerName || customerName.length < 2) {
      return fail(res, 'Customer full name is required (minimum 2 characters).', 400);
    }
    if (!mobCheck.valid) {
      return fail(res, mobCheck.message || 'Valid 10-digit mobile number is required.', 400);
    }
    if (assignedCounterCode && !ALLOWED_APPOINTMENT_COUNTERS.has(assignedCounterCode)) {
      return fail(
        res,
        'Invalid counter code. Only COUNTER-1 (Kiosk) and COUNTER-2 (Shop) are allowed.',
        400
      );
    }

    const svcSel = resolveAppointmentServices(req, settings, req.body);
    if (!svcSel.ok) {
      return fail(res, svcSel.errorMessage, svcSel.errorStatus);
    }

    if (!isValidIsoDate(appointmentDate)) {
      return fail(res, 'Valid appointment date (YYYY-MM-DD) is required.', 400);
    }
    const slotMins = parseHhMmToMinutes(slotStartTime);
    if (slotMins < 0) {
      return fail(res, 'Valid appointment time (12-hour AM/PM IST) is required.', 400);
    }

    if (capacityOverride) {
      if (
        !securityStore.isMasterAdminUser(actor) &&
        !securityStore.hasPermission(actor, 'settings', 'EDIT')
      ) {
        return fail(res, 'Forbidden: capacity override requires Master Admin or settings.EDIT permission.', 403);
      }
      if (!overrideReason || overrideReason.length < 5) {
        return fail(res, 'Time and capacity override requires a detailed justification reason (min 5 characters).', 422);
      }
    }

    const canAssignOthersOnCreate =
      securityStore.isMasterAdminUser(actor) ||
      actor.role === 'ADMIN' ||
      actor.role === 'MANAGER' ||
      securityStore.hasPermission(actor, 'appointments', 'ASSIGN');
    if (
      !canAssignOthersOnCreate &&
      assignedStaffId &&
      assignedStaffId.toUpperCase() !== actor.userId.toUpperCase()
    ) {
      return fail(
        res,
        'Forbidden: Missing appointments.ASSIGN permission to assign appointments to other staff.',
        403
      );
    }

    const atomicRes = await erp.runAppointmentAtomic(async () => {
      const liveSettings = erp.appointmentSettings;
      const liveSvcSel = resolveAppointmentServices(req, liveSettings, req.body);
      if (!liveSvcSel.ok) {
        return { errorStatus: liveSvcSel.errorStatus, errorMessage: liveSvcSel.errorMessage };
      }

      const dayInfo = generateSlotsForDate(
        erp,
        appointmentDate,
        new Date(),
        {
          serviceIds: liveSvcSel.serviceIds,
          requiredDurationMinutes: liveSvcSel.totalDurationMinutes,
          requiredUnits: liveSvcSel.totalCapacityUnits,
        },
        true
      );
      if (dayInfo.isPastDate) {
        return { errorStatus: 400, errorMessage: 'Cannot create appointments on a past date.' };
      }
      if (!dayInfo.bookingEnabled && !capacityOverride) {
        return {
          errorStatus: 400,
          errorMessage: `Appointment booking is disabled for ${liveSvcSel.primaryService.name}.`,
        };
      }
      if ((dayInfo.isClosed || !dayInfo.isWorkingDay) && !capacityOverride) {
        return {
          errorStatus: 400,
          errorMessage: dayInfo.isHoliday
            ? `Appointments are not available on this holiday (${dayInfo.closedReason || 'Closed'}). Please select another working day.`
            : 'Selected date is outside center working days.',
          extraData: {
            nextAvailableWorkingDate: dayInfo.nextAvailableWorkingDate || null,
            nextAvailableSlot: dayInfo.nextAvailableSlot || null,
          },
        };
      }

      const matchingSlot = dayInfo.slots.find((s) => s.slotStartTime === slotStartTime);
      if (!matchingSlot && !capacityOverride) {
        return {
          errorStatus: 400,
          errorMessage: 'Selected slot is outside configured operating hours or falls during the Lunch Break.',
        };
      }
      if (matchingSlot?.status === 'PAST' && !capacityOverride) {
        return { errorStatus: 400, errorMessage: 'Selected slot has already passed in IST.' };
      }

      if (
        dayInfo.bookedCount + liveSvcSel.totalCapacityUnits > dayInfo.dailyCapacity &&
        !capacityOverride
      ) {
        return {
          errorStatus: 409,
          errorMessage: `Daily capacity (${dayInfo.bookedCount}/${dayInfo.dailyCapacity} units used, ${liveSvcSel.totalCapacityUnits} units needed) is exceeded for ${formatDateDdMmYyyy(appointmentDate)}. Enable Admin Capacity Override with reason if urgent.`,
        };
      }

      if (matchingSlot && matchingSlot.contiguousFit === false && !capacityOverride) {
        return {
          errorStatus: 400,
          errorMessage: `Selected slot ${formatTime12h(slotStartTime)} does not have ${liveSvcSel.totalDurationMinutes} contiguous minutes available before lunch break or closing time.`,
        };
      }

      if (matchingSlot && matchingSlot.status === 'BOOKED' && !capacityOverride) {
        return {
          errorStatus: 409,
          errorMessage: `Slot ${formatTime12h(slotStartTime)} (${liveSvcSel.totalDurationMinutes} min) on ${formatDateDdMmYyyy(appointmentDate)} conflicts with an occupied slot or reached max slot capacity (${matchingSlot.bookedCount}/${dayInfo.maxCustomersPerSlot}).`,
        };
      }

      const dupConflict = findDuplicateServiceConflictDetail(erp, {
        mobile: mobCheck.mobile,
        serviceIds: liveSvcSel.serviceIds,
        appointmentDate,
      });
      if (dupConflict) {
        const conflictItem = liveSvcSel.items.find((i) => i.serviceId === dupConflict.serviceId);
        return {
          errorStatus: 409,
          errorMessage: `Duplicate booking prevented: Mobile ${mobCheck.mobile} already has an active appointment (${dupConflict.appointment.appointmentId} · Token ${dupConflict.appointment.tokenNumber}) for ${conflictItem?.serviceName || dupConflict.serviceId} on ${formatDateDdMmYyyy(appointmentDate)}.`,
        };
      }

      const prevDocSeq = p3.docSequence.exportState();
      const prevTokenSeq = erp.getAppointmentTokenSequence(appointmentDate);

      const prefix = p3.globalConfig.prefixes.APPOINTMENT || 'MAP';
      const formattedAppointmentId = await p3.docSequence.allocateNext('APPOINTMENT', prefix);
      const financialYear = p3.docSequence.getCurrentFinancialYear();
      const tokenAlloc = erp.allocateNextDailyToken(appointmentDate);
      const trackingToken = generateToken(18);
      const trackingTokenHash = sha256(trackingToken);
      const nowIso = new Date().toISOString();

      const matchedCustomer = resolveLinkedCustomer(erp, {
        existingCustomerId,
        referenceNumber,
        mobile: mobCheck.mobile,
      });
      const resolvedCustomerId = matchedCustomer?.customerId || (existingCustomerId || undefined);
      const resolvedReferenceNo =
        referenceNumber || (matchedCustomer ? getCustomerReferenceNo(matchedCustomer) : undefined);

      const staffUser = assignedStaffId
        ? securityStore.findUserByUserId(assignedStaffId)
        : undefined;

      const slotEndTime =
        matchingSlot?.bookingEndTime ||
        formatMinutesToHhMm(slotMins + Math.max(5, liveSvcSel.totalDurationMinutes));

      const auditHistory: AppointmentRecord['auditHistory'] = [
        {
          at: nowIso,
          actorUserId: actor.userId,
          actorRole: actor.role,
          action: 'BOOKED',
          newValue: `${formatDateDdMmYyyy(appointmentDate)} ${formatTime12h(slotStartTime)} IST (${tokenAlloc.tokenNumber})`,
          notes: `Admin Created Booking by ${actor.userId} · Services (${liveSvcSel.totalServices}): ${liveSvcSel.serviceListSummary}`,
        },
      ];

      if (capacityOverride) {
        auditHistory.push({
          at: nowIso,
          actorUserId: actor.userId,
          actorRole: actor.role,
          action: 'CAPACITY_OVERRIDE',
          previousValue: `${dayInfo.bookedCount}/${liveSettings.dailyCapacity} units`,
          newValue: `${dayInfo.bookedCount + liveSvcSel.totalCapacityUnits}/${liveSettings.dailyCapacity} units`,
          reason: overrideReason,
          notes: `Admin capacity/schedule override applied on ${formatDateDdMmYyyy(appointmentDate)} ${formatTime12h(slotStartTime)} IST (${liveSvcSel.totalCapacityUnits} unit(s))`,
        });
        securityStore.addSecurityLog({
          actorUserId: actor.userId,
          eventType: 'SENSITIVE_ACTION',
          result: 'SUCCESS',
          ipAddress: getClientIp(req),
          deviceInfo: String(req.headers['user-agent'] || 'Web'),
          summary: `Admin Capacity Override on Appointment ${formattedAppointmentId} (${formatDateDdMmYyyy(appointmentDate)} ${formatTime12h(slotStartTime)} IST): ${overrideReason}`,
        });
      }

      const firstItem = liveSvcSel.items[0];
      const record: AppointmentRecord = {
        id: erp.nextNumericId('appointment'),
        appointmentId: formattedAppointmentId,
        financialYear,
        tokenNumber: tokenAlloc.tokenNumber,
        tokenSequence: tokenAlloc.tokenSequence,
        bookingSource: 'Admin Created Booking',
        confirmationMode: liveSettings.confirmationMode,
        status: 'Confirmed',
        serviceId: firstItem.serviceId,
        serviceCode: firstItem.serviceCode,
        serviceName: firstItem.serviceName,
        categoryName: firstItem.categoryName,
        estimatedCharge: firstItem.feeSnapshot,
        serviceItems: liveSvcSel.items,
        totalServices: liveSvcSel.totalServices,
        totalFee: liveSvcSel.totalFee,
        totalDurationMinutes: liveSvcSel.totalDurationMinutes,
        totalCapacityUnits: liveSvcSel.totalCapacityUnits,
        appointmentDate,
        slotStartTime,
        slotEndTime,
        slotDurationMinutes: liveSvcSel.totalDurationMinutes,
        customerName,
        fatherOrHusbandName: fatherOrHusbandName || undefined,
        mobile: mobCheck.mobile,
        existingCustomerId: resolvedCustomerId,
        referenceNumber: resolvedReferenceNo,
        remarks: remarks || undefined,
        otpVerified: false,
        otpVerifiedAt: null,
        otpChallengeId: null,
        assignedStaffId: staffUser?.userId || assignedStaffId,
        assignedStaffName: staffUser?.fullName || null,
        assignedCounterCode,
        capacityOverride,
        capacityOverrideReason: capacityOverride ? overrideReason : null,
        trackingTokenHash,
        qrPayload: `?trackAppointment=${encodeURIComponent(formattedAppointmentId)}&token=${encodeURIComponent(trackingToken)}`,
        auditHistory,
        createdBy: actor.userId,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      erp.appointments.unshift(record);
      try {
        await runCoordinatorProtectedDirectWrite({
          collection: 'appointments',
          docId: record.appointmentId,
          label: `appointments/${record.appointmentId}`,
          rawBody: req.body,
          writeFn: () => syncAppointmentToFirebase(record),
        });
      } catch (err) {
        const opCtx = operationContextStorage.getStore();
        if (!hasContextDurableOrUncertainWrites(opCtx) && !isFirestoreTimeoutError(err)) {
          const idx = erp.appointments.indexOf(record);
          if (idx >= 0) erp.appointments.splice(idx, 1);
          p3.docSequence.restoreState(prevDocSeq);
          erp.restoreAppointmentTokenSequence(appointmentDate, prevTokenSeq);
        }
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        const msg = err instanceof FirestorePersistenceError ? err.message : 'Unable to persist appointment to Cloud Firestore.';
        return { errorStatus: status, errorMessage: msg };
      }

      try {
        await dispatchAppointmentNotifications({
          record,
          eventKey: 'APPOINTMENT_CONFIRMED',
          actorUserId: actor.userId,
          messagePreview: `Appointment ${record.appointmentId} (${record.tokenNumber}) confirmed for ${record.customerName} on ${formatDateDdMmYyyy(record.appointmentDate)} ${formatSlotLabel(record.slotStartTime, record.slotEndTime)}.`,
        });
      } catch (err) {
        const opCtx = operationContextStorage.getStore();
        if (!hasContextDurableOrUncertainWrites(opCtx) && !isFirestoreTimeoutError(err)) {
          const idx = erp.appointments.indexOf(record);
          if (idx >= 0) erp.appointments.splice(idx, 1);
          p3.docSequence.restoreState(prevDocSeq);
          erp.restoreAppointmentTokenSequence(appointmentDate, prevTokenSeq);
        }
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        const msg = err instanceof FirestorePersistenceError ? err.message : 'Unable to persist appointment notification to Cloud Firestore.';
        return { errorStatus: status, errorMessage: msg };
      }

      onPersistRuntime?.();

      return { record, trackingToken };
    });

    if ('errorStatus' in atomicRes && atomicRes.errorStatus) {
      return fail(res, atomicRes.errorMessage, atomicRes.errorStatus, (atomicRes as { extraData?: unknown }).extraData ?? null);
    }

    const { record, trackingToken } = atomicRes as {
      record: AppointmentRecord;
      trackingToken: string;
    };

    return ok(
      res,
      {
        appointmentId: record.appointmentId,
        appointment: sanitizeAppointmentForResponse(record),
        trackingToken,
        slip: buildConfirmationSlip(record, p3),
      },
      `Appointment ${record.appointmentId} created & confirmed (${record.tokenNumber}).`,
      201
    );
  });

  app.put('/api/appointments/:appointmentId', requireAuth, requireAppointmentPerm('EDIT'), async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const appointmentId = sanitizeText(String(req.params.appointmentId || '')).toUpperCase();
    const capacityOverride = Boolean(req.body?.capacityOverride);
    if (
      capacityOverride &&
      !securityStore.isMasterAdminUser(actor) &&
      !securityStore.hasPermission(actor, 'settings', 'EDIT')
    ) {
      return fail(res, 'Forbidden: capacity override requires Master Admin or settings.EDIT permission.', 403);
    }

    const result = await erp.runAppointmentAtomic(async () => {
      const record = erp.appointments.find(
        (a) => a.appointmentId.toUpperCase() === appointmentId
      );
      if (!record) {
        return { errorStatus: 404, errorMessage: 'Appointment not found.' };
      }
      if (!canModifyAppointmentRecord(actor, record)) {
        return { errorStatus: 403, errorMessage: 'Forbidden: Appointment is assigned to another staff member.' };
      }
      const prevRecordSnapshot = {
        ...record,
        serviceItems: record.serviceItems ? record.serviceItems.map((i) => ({ ...i })) : undefined,
        auditHistory: [...record.auditHistory],
      };
      if (record.status === 'Completed' || record.status === 'Cancelled') {
        return {
          errorStatus: 400,
          errorMessage: `Cannot edit a ${record.status} appointment.`,
        };
      }

      const nextCustomerName =
        req.body?.customerName !== undefined
          ? sanitizeText(String(req.body.customerName || ''))
          : record.customerName;
      if (!nextCustomerName || nextCustomerName.length < 2) {
        return { errorStatus: 400, errorMessage: 'Customer full name is required (minimum 2 characters).' };
      }

      const nextMobileCheck =
        req.body?.mobile !== undefined
          ? normalizeAppointmentMobile(req.body.mobile)
          : { valid: true, mobile: record.mobile, message: undefined };
      if (!nextMobileCheck.valid) {
        return {
          errorStatus: 400,
          errorMessage: nextMobileCheck.message || 'Valid 10-digit mobile number is required.',
        };
      }

      const existingSynthesized = synthesizeAppointmentServiceItems(record);
      const servicesFieldSent =
        req.body?.serviceIds !== undefined || req.body?.serviceId !== undefined;
      let nextServiceIds: string[] = existingSynthesized.map((i) => i.serviceId);
      let nextServiceItems: AppointmentServiceItem[] | undefined = record.serviceItems
        ? record.serviceItems.map((i) => ({ ...i }))
        : undefined;
      let nextTotalServices = record.totalServices ?? existingSynthesized.length;
      let nextTotalFee = record.totalFee ?? Number(record.estimatedCharge || 0);
      let nextTotalDurationMinutes = getAppointmentEffectiveDurationMinutes(
        record,
        resolveBaseSlotMinutes(erp.appointmentSettings)
      );
      let nextTotalCapacityUnits = getAppointmentCapacityUnits(record);
      let nextPrimaryService = {
        serviceId: record.serviceId,
        serviceCode: record.serviceCode,
        name: record.serviceName,
        categoryName: record.categoryName,
        estimatedCharge: record.estimatedCharge,
      };
      let nextServiceListSummary = existingSynthesized
        .map((i) => `${i.serviceName} (${i.serviceCode})`)
        .join(', ');

      if (servicesFieldSent) {
        const svcSel = resolveAppointmentServices(
          req,
          erp.appointmentSettings,
          req.body,
          { existingItems: existingSynthesized }
        );
        if (!svcSel.ok) {
          return { errorStatus: svcSel.errorStatus, errorMessage: svcSel.errorMessage };
        }
        nextServiceIds = svcSel.serviceIds;
        nextServiceItems = svcSel.items;
        nextTotalServices = svcSel.totalServices;
        nextTotalFee = svcSel.totalFee;
        nextTotalDurationMinutes = svcSel.totalDurationMinutes;
        nextTotalCapacityUnits = svcSel.totalCapacityUnits;
        nextPrimaryService = {
          serviceId: svcSel.items[0].serviceId,
          serviceCode: svcSel.items[0].serviceCode,
          name: svcSel.items[0].serviceName,
          categoryName: svcSel.items[0].categoryName,
          estimatedCharge: svcSel.items[0].feeSnapshot,
        };
        nextServiceListSummary = svcSel.serviceListSummary;
      }

      const prevServiceSignature = existingSynthesized.map((i) => i.serviceId).join('|');
      const nextServiceSignature = nextServiceIds.join('|');
      const servicesChanged = prevServiceSignature !== nextServiceSignature;

      const nextDate =
        req.body?.appointmentDate !== undefined
          ? String(req.body.appointmentDate || '').trim()
          : record.appointmentDate;
      const rawNextSlot =
        req.body?.slotStartTime !== undefined
          ? String(req.body.slotStartTime || '').trim()
          : record.slotStartTime;
      const nextSlotStart = normalizeTimeTo24h(rawNextSlot) || '';

      if (!isValidIsoDate(nextDate)) {
        return { errorStatus: 400, errorMessage: 'Valid appointment date (YYYY-MM-DD) is required.' };
      }
      const slotMins = parseHhMmToMinutes(nextSlotStart);
      if (slotMins < 0) {
        return { errorStatus: 400, errorMessage: 'Valid appointment time (12-hour AM/PM IST) is required.' };
      }

      const scheduleChanged = nextDate !== record.appointmentDate || nextSlotStart !== record.slotStartTime;
      const dateChanged = nextDate !== record.appointmentDate;
      let resolvedSlotEnd = record.slotEndTime;
      let resolvedSlotDuration = record.slotDurationMinutes;

      if (scheduleChanged || servicesChanged) {
        const dayInfo = generateSlotsForDate(
          erp,
          nextDate,
          new Date(),
          {
            serviceIds: nextServiceIds,
            requiredDurationMinutes: nextTotalDurationMinutes,
            requiredUnits: nextTotalCapacityUnits,
            excludeAppointmentId: record.appointmentId,
          },
          true
        );
        if (dayInfo.isPastDate) {
          return { errorStatus: 400, errorMessage: 'Cannot move appointment to a past date.' };
        }
        if ((dayInfo.isClosed || !dayInfo.isWorkingDay) && !capacityOverride) {
          return {
            errorStatus: 400,
            errorMessage: dayInfo.isHoliday
              ? `Appointments are not available on this holiday (${dayInfo.closedReason || 'Closed'}). Please select another working day.`
              : 'Target date is outside center working days.',
          };
        }
        const matchingSlot = dayInfo.slots.find((s) => s.slotStartTime === nextSlotStart);
        if (!matchingSlot && !capacityOverride) {
          return { errorStatus: 400, errorMessage: 'Target slot is outside configured operating hours or falls during the Lunch Break.' };
        }
        if (matchingSlot?.status === 'PAST' && !capacityOverride) {
          return { errorStatus: 400, errorMessage: 'Target time slot has already passed in IST.' };
        }
        if (
          dayInfo.bookedCount + nextTotalCapacityUnits > dayInfo.dailyCapacity &&
          !capacityOverride
        ) {
          return {
            errorStatus: 409,
            errorMessage: `Daily capacity (${dayInfo.bookedCount}/${dayInfo.dailyCapacity} units used, ${nextTotalCapacityUnits} units needed) exceeded on ${formatDateDdMmYyyy(nextDate)}.`,
          };
        }
        if (matchingSlot && matchingSlot.contiguousFit === false && !capacityOverride) {
          return {
            errorStatus: 400,
            errorMessage: `Slot ${formatTime12h(nextSlotStart)} IST does not have ${nextTotalDurationMinutes} contiguous minutes available before lunch break or closing time.`,
          };
        }
        if (matchingSlot && matchingSlot.status === 'BOOKED' && !capacityOverride) {
          return {
            errorStatus: 409,
            errorMessage: `Slot ${formatTime12h(nextSlotStart)} IST on ${formatDateDdMmYyyy(nextDate)} conflicts with an occupied slot or is already full (${matchingSlot.bookedCount}/${dayInfo.maxCustomersPerSlot}).`,
          };
        }
        resolvedSlotDuration = nextTotalDurationMinutes;
        resolvedSlotEnd =
          matchingSlot?.bookingEndTime ||
          formatMinutesToHhMm(slotMins + Math.max(5, nextTotalDurationMinutes));
      }

      const dupConflict = findDuplicateServiceConflictDetail(erp, {
        mobile: nextMobileCheck.mobile,
        serviceIds: nextServiceIds,
        appointmentDate: nextDate,
        excludeAppointmentId: record.appointmentId,
      });
      if (dupConflict) {
        const conflictItem = (nextServiceItems || existingSynthesized).find(
          (i) => i.serviceId === dupConflict.serviceId
        );
        return {
          errorStatus: 409,
          errorMessage: `Duplicate booking prevented: Mobile ${nextMobileCheck.mobile} already has ${dupConflict.appointment.appointmentId} for ${conflictItem?.serviceName || dupConflict.serviceId} on ${formatDateDdMmYyyy(nextDate)}.`,
        };
      }

      const nextExistingCustomerId =
        req.body?.existingCustomerId !== undefined
          ? sanitizeText(String(req.body.existingCustomerId || ''))
          : record.existingCustomerId || '';
      const nextReferenceNumber =
        req.body?.referenceNumber !== undefined
          ? sanitizeText(String(req.body.referenceNumber || ''))
          : record.referenceNumber || '';

      const matchedCustomer = resolveLinkedCustomer(erp, {
        existingCustomerId: nextExistingCustomerId,
        referenceNumber: nextReferenceNumber,
        mobile: nextMobileCheck.mobile,
      });
      const resolvedCustomerId =
        matchedCustomer?.customerId || (nextExistingCustomerId || undefined);
      const resolvedRefNo =
        nextReferenceNumber ||
        (matchedCustomer ? getCustomerReferenceNo(matchedCustomer) : undefined);

      const nextFatherOrHusband =
        req.body?.fatherOrHusbandName !== undefined
          ? sanitizeText(String(req.body.fatherOrHusbandName || '')) || undefined
          : record.fatherOrHusbandName;
      const nextRemarks =
        req.body?.remarks !== undefined
          ? sanitizeText(String(req.body.remarks || '')).slice(0, 400) || undefined
          : record.remarks;

      const canAssignOthers =
        securityStore.isMasterAdminUser(actor) ||
        actor.role === 'ADMIN' ||
        actor.role === 'MANAGER' ||
        securityStore.hasPermission(actor, 'appointments', 'ASSIGN');

      let nextStaffId = record.assignedStaffId ?? null;
      let nextStaffName = record.assignedStaffName ?? null;
      if (req.body?.assignedStaffId !== undefined) {
        const cleanStaff = sanitizeText(String(req.body.assignedStaffId || '')) || null;
        if (!canAssignOthers && cleanStaff !== (record.assignedStaffId ?? null)) {
          const isSelfClaimOfUnassigned =
            !record.assignedStaffId &&
            Boolean(cleanStaff && cleanStaff.toUpperCase() === actor.userId.toUpperCase());
          if (!isSelfClaimOfUnassigned) {
            return {
              errorStatus: 403,
              errorMessage: 'Forbidden: Missing appointments.ASSIGN permission to reassign appointments.',
            };
          }
        }
        if (cleanStaff) {
          const staffUser = securityStore.findUserByUserId(cleanStaff);
          if (!staffUser) {
            return { errorStatus: 404, errorMessage: 'Selected staff user not found.' };
          }
          nextStaffId = staffUser.userId;
          nextStaffName = staffUser.fullName;
        } else {
          nextStaffId = null;
          nextStaffName = null;
        }
      }
      const nextCounterCode =
        req.body?.assignedCounterCode !== undefined
          ? sanitizeText(String(req.body.assignedCounterCode || '')) || null
          : record.assignedCounterCode ?? null;
      if (
        nextCounterCode &&
        nextCounterCode !== (record.assignedCounterCode ?? null) &&
        !ALLOWED_APPOINTMENT_COUNTERS.has(nextCounterCode)
      ) {
        return {
          errorStatus: 400,
          errorMessage: 'Invalid counter code. Only COUNTER-1 (Kiosk) and COUNTER-2 (Shop) are allowed.',
        };
      }
      if (!canAssignOthers && nextCounterCode !== (record.assignedCounterCode ?? null)) {
        return {
          errorStatus: 403,
          errorMessage: 'Forbidden: Missing appointments.ASSIGN permission to change counter assignment.',
        };
      }

      const changedFields: string[] = [];
      if (nextCustomerName !== record.customerName) changedFields.push('customerName');
      if (nextMobileCheck.mobile !== record.mobile) changedFields.push('mobile');
      if (servicesChanged || nextPrimaryService.serviceId !== record.serviceId) {
        changedFields.push('services');
      }
      if ((resolvedCustomerId || '') !== (record.existingCustomerId || '')) changedFields.push('customerId');
      if ((resolvedRefNo || '') !== (record.referenceNumber || '')) changedFields.push('referenceNumber');
      if (scheduleChanged) changedFields.push('schedule');
      if ((nextCounterCode || '') !== (record.assignedCounterCode || '')) changedFields.push('counter');
      if ((nextStaffId || '') !== (record.assignedStaffId || '')) changedFields.push('staff');

      const prevSummary = `${record.customerName} (${record.mobile}) · ${existingSynthesized.map((i) => i.serviceCode).join('+')} · ${formatDateDdMmYyyy(record.appointmentDate)} ${formatTime12h(record.slotStartTime)} IST`;

      const prevNextDateTokenSeq = dateChanged
        ? erp.getAppointmentTokenSequence(nextDate)
        : undefined;
      if (dateChanged) {
        const nextTok = erp.allocateNextDailyToken(nextDate);
        record.tokenNumber = nextTok.tokenNumber;
        record.tokenSequence = nextTok.tokenSequence;
      }

      const nowIso = new Date().toISOString();
      record.customerName = nextCustomerName;
      record.fatherOrHusbandName = nextFatherOrHusband;
      record.mobile = nextMobileCheck.mobile;
      record.existingCustomerId = resolvedCustomerId;
      record.referenceNumber = resolvedRefNo;
      record.serviceId = nextPrimaryService.serviceId;
      record.serviceCode = nextPrimaryService.serviceCode;
      record.serviceName = nextPrimaryService.name;
      record.categoryName = nextPrimaryService.categoryName;
      record.estimatedCharge = nextPrimaryService.estimatedCharge;
      if (nextServiceItems) {
        record.serviceItems = nextServiceItems;
        record.totalServices = nextTotalServices;
        record.totalFee = nextTotalFee;
        record.totalDurationMinutes = nextTotalDurationMinutes;
        record.totalCapacityUnits = nextTotalCapacityUnits;
      }
      record.appointmentDate = nextDate;
      record.slotStartTime = nextSlotStart;
      record.slotEndTime = resolvedSlotEnd;
      record.slotDurationMinutes = resolvedSlotDuration;
      record.remarks = nextRemarks;
      record.assignedStaffId = nextStaffId;
      record.assignedStaffName = nextStaffName;
      record.assignedCounterCode = nextCounterCode;
      record.updatedAt = nowIso;

      const newSummary = `${record.customerName} (${record.mobile}) · ${nextServiceIds.length} service(s) · ${formatDateDdMmYyyy(record.appointmentDate)} ${formatTime12h(record.slotStartTime)} IST (${record.tokenNumber})`;
      const reason = sanitizeText(String(req.body?.reason || ''));
      record.auditHistory.push({
        at: nowIso,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'EDITED',
        previousValue: prevSummary,
        newValue: newSummary,
        reason: reason || undefined,
        notes: `${
          changedFields.length > 0
            ? `Updated fields: ${changedFields.join(', ')}`
            : 'Appointment details saved'
        } · Services (${nextTotalServices}): ${nextServiceListSummary}`,
      });

      try {
        await runCoordinatorProtectedDirectWrite({
          collection: 'appointments',
          docId: record.appointmentId,
          label: `appointments/${record.appointmentId}`,
          rawBody: req.body,
          writeFn: () => syncAppointmentToFirebase(record),
        });
      } catch (err) {
        const opCtx = operationContextStorage.getStore();
        if (!hasContextDurableOrUncertainWrites(opCtx) && !isFirestoreTimeoutError(err)) {
          Object.assign(record, prevRecordSnapshot);
          if (dateChanged && prevNextDateTokenSeq !== undefined) {
            erp.restoreAppointmentTokenSequence(nextDate, prevNextDateTokenSeq);
          }
        }
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        const msg = err instanceof FirestorePersistenceError ? err.message : 'Unable to persist appointment edit to Cloud Firestore.';
        return { errorStatus: status, errorMessage: msg };
      }

      onPersistRuntime?.();

      return { record };
    });

    if ('errorStatus' in result && result.errorStatus) {
      return fail(res, result.errorMessage, result.errorStatus);
    }

    const { record } = result as { record: AppointmentRecord };
    return ok(
      res,
      {
        appointment: sanitizeAppointmentForResponse(record),
        slip: buildConfirmationSlip(record, p3),
      },
      `Appointment ${record.appointmentId} updated successfully.`
    );
  });

  app.patch('/api/appointments/:appointmentId/reschedule', requireAuth, requireAppointmentPerm('EDIT'), async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const appointmentId = sanitizeText(String(req.params.appointmentId || '')).toUpperCase();
    const newDate = String(req.body?.appointmentDate || '').trim();
    const rawNewSlotStart = String(req.body?.slotStartTime || '').trim();
    const newSlotStart = normalizeTimeTo24h(rawNewSlotStart) || rawNewSlotStart;
    const reason = sanitizeText(String(req.body?.reason || ''));
    const capacityOverride = Boolean(req.body?.capacityOverride);

    if (!isValidIsoDate(newDate) || parseHhMmToMinutes(newSlotStart) < 0) {
      return fail(res, 'Valid target appointmentDate (YYYY-MM-DD) and appointment time (12-hour AM/PM IST) are required.', 400);
    }
    if (!reason || reason.length < 3) {
      return fail(res, 'Reschedule reason is required.', 422);
    }
    if (
      capacityOverride &&
      !securityStore.isMasterAdminUser(actor) &&
      !securityStore.hasPermission(actor, 'settings', 'EDIT')
    ) {
      return fail(res, 'Forbidden: capacity override requires Master Admin or settings.EDIT permission.', 403);
    }

    const result = await erp.runAppointmentAtomic(async () => {
      const record = erp.appointments.find(
        (a) => a.appointmentId.toUpperCase() === appointmentId
      );
      if (!record) {
        return { errorStatus: 404, errorMessage: 'Appointment not found.' };
      }
      if (!canModifyAppointmentRecord(actor, record)) {
        return { errorStatus: 403, errorMessage: 'Forbidden: Appointment is assigned to another staff member.' };
      }
      if (record.status === 'Completed' || record.status === 'Cancelled') {
        return {
          errorStatus: 400,
          errorMessage: `Cannot reschedule a ${record.status} appointment.`,
        };
      }

      const effectiveServiceIds =
        Array.isArray(record.serviceItems) && record.serviceItems.length > 0
          ? record.serviceItems.map((i) => i.serviceId).filter(Boolean)
          : [record.serviceId].filter(Boolean);
      const effectiveDurationMinutes = getAppointmentEffectiveDurationMinutes(
        record,
        resolveBaseSlotMinutes(erp.appointmentSettings)
      );
      const effectiveUnits = getAppointmentCapacityUnits(record);

      const dayInfo = generateSlotsForDate(
        erp,
        newDate,
        new Date(),
        {
          serviceIds: effectiveServiceIds,
          requiredDurationMinutes: effectiveDurationMinutes,
          requiredUnits: effectiveUnits,
          excludeAppointmentId: record.appointmentId,
        },
        true
      );
      if (dayInfo.isPastDate) {
        return { errorStatus: 400, errorMessage: 'Cannot reschedule into a past date.' };
      }
      if ((dayInfo.isClosed || !dayInfo.isWorkingDay) && !capacityOverride) {
        return {
          errorStatus: 400,
          errorMessage: dayInfo.isHoliday
            ? `Appointments are not available on this holiday (${dayInfo.closedReason || 'Closed'}). Please select another working day.`
            : 'Target date is outside center working days.',
        };
      }

      const matchingSlot = dayInfo.slots.find((s) => s.slotStartTime === newSlotStart);
      if (!matchingSlot && !capacityOverride) {
        return { errorStatus: 400, errorMessage: 'Target slot is outside configured working hours or falls during the Lunch Break.' };
      }
      if (matchingSlot?.status === 'PAST' && !capacityOverride) {
        return { errorStatus: 400, errorMessage: 'Target time slot has already passed in IST.' };
      }

      if (
        dayInfo.bookedCount + effectiveUnits > dayInfo.dailyCapacity &&
        !capacityOverride
      ) {
        return {
          errorStatus: 409,
          errorMessage: `Target date ${formatDateDdMmYyyy(newDate)} has reached daily capacity (${dayInfo.bookedCount}/${dayInfo.dailyCapacity} units).`,
        };
      }

      if (matchingSlot && matchingSlot.contiguousFit === false && !capacityOverride) {
        return {
          errorStatus: 400,
          errorMessage: `Target slot ${formatTime12h(newSlotStart)} does not have ${effectiveDurationMinutes} contiguous minutes available before lunch break or closing time.`,
        };
      }

      if (matchingSlot && matchingSlot.status === 'BOOKED' && !capacityOverride) {
        return {
          errorStatus: 409,
          errorMessage: `Target slot ${formatTime12h(newSlotStart)} on ${formatDateDdMmYyyy(newDate)} conflicts with an occupied slot or has reached max slot capacity (${matchingSlot.bookedCount}/${dayInfo.maxCustomersPerSlot}).`,
        };
      }

      const prevDateVal = record.appointmentDate;
      const prevSlotVal = record.slotStartTime;
      const prevEndVal = record.slotEndTime;
      const prevDurVal = record.slotDurationMinutes;
      const prevTokenNum = record.tokenNumber;
      const prevTokenSeq = record.tokenSequence;
      const prevReschDate = record.rescheduledFromDate;
      const prevReschSlot = record.rescheduledFromSlot;
      const prevStatusVal = record.status;
      const prevUpdatedVal = record.updatedAt;
      const prevAuditLen = record.auditHistory.length;

      const sameDayMove = record.appointmentDate === newDate;
      const prevNewDateTokenSeq = !sameDayMove
        ? erp.getAppointmentTokenSequence(newDate)
        : undefined;

      const prevDate = record.appointmentDate;
      const prevSlot = record.slotStartTime;
      const nowIso = new Date().toISOString();

      if (!sameDayMove) {
        const nextTok = erp.allocateNextDailyToken(newDate);
        record.tokenNumber = nextTok.tokenNumber;
        record.tokenSequence = nextTok.tokenSequence;
      }

      record.rescheduledFromDate = prevDate;
      record.rescheduledFromSlot = prevSlot;
      record.appointmentDate = newDate;
      record.slotStartTime = newSlotStart;
      record.slotEndTime =
        matchingSlot?.bookingEndTime ||
        formatMinutesToHhMm(parseHhMmToMinutes(newSlotStart) + Math.max(5, effectiveDurationMinutes));
      record.slotDurationMinutes = effectiveDurationMinutes;
      record.status = 'Confirmed';
      record.updatedAt = nowIso;
      record.auditHistory.push({
        at: nowIso,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'RESCHEDULED',
        previousValue: `${formatDateDdMmYyyy(prevDate)} ${formatTime12h(prevSlot)} IST`,
        newValue: `${formatDateDdMmYyyy(newDate)} ${formatTime12h(newSlotStart)} IST (${record.tokenNumber})`,
        reason,
      });

      try {
        await runCoordinatorProtectedDirectWrite({
          collection: 'appointments',
          docId: record.appointmentId,
          label: `appointments/${record.appointmentId}`,
          rawBody: req.body,
          writeFn: () => syncAppointmentToFirebase(record),
        });
      } catch (err) {
        const opCtx = operationContextStorage.getStore();
        if (!hasContextDurableOrUncertainWrites(opCtx) && !isFirestoreTimeoutError(err)) {
          record.appointmentDate = prevDateVal;
          record.slotStartTime = prevSlotVal;
          record.slotEndTime = prevEndVal;
          record.slotDurationMinutes = prevDurVal;
          record.tokenNumber = prevTokenNum;
          record.tokenSequence = prevTokenSeq;
          record.rescheduledFromDate = prevReschDate;
          record.rescheduledFromSlot = prevReschSlot;
          record.status = prevStatusVal;
          record.updatedAt = prevUpdatedVal;
          record.auditHistory.length = prevAuditLen;
          if (!sameDayMove && prevNewDateTokenSeq !== undefined) {
            erp.restoreAppointmentTokenSequence(newDate, prevNewDateTokenSeq);
          }
        }
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        const msg = err instanceof FirestorePersistenceError ? err.message : 'Unable to persist reschedule to Cloud Firestore.';
        return { errorStatus: status, errorMessage: msg };
      }

      try {
        await dispatchAppointmentNotifications({
          record,
          eventKey: 'APPOINTMENT_RESCHEDULED',
          actorUserId: actor.userId,
          messagePreview: `Appointment ${record.appointmentId} rescheduled to ${formatDateDdMmYyyy(record.appointmentDate)} ${formatSlotLabel(record.slotStartTime, record.slotEndTime)} (Token ${record.tokenNumber}).`,
        });
      } catch (err) {
        const opCtx = operationContextStorage.getStore();
        if (!hasContextDurableOrUncertainWrites(opCtx) && !isFirestoreTimeoutError(err)) {
          record.appointmentDate = prevDateVal;
          record.slotStartTime = prevSlotVal;
          record.slotEndTime = prevEndVal;
          record.slotDurationMinutes = prevDurVal;
          record.tokenNumber = prevTokenNum;
          record.tokenSequence = prevTokenSeq;
          record.rescheduledFromDate = prevReschDate;
          record.rescheduledFromSlot = prevReschSlot;
          record.status = prevStatusVal;
          record.updatedAt = prevUpdatedVal;
          record.auditHistory.length = prevAuditLen;
          if (!sameDayMove && prevNewDateTokenSeq !== undefined) {
            erp.restoreAppointmentTokenSequence(newDate, prevNewDateTokenSeq);
          }
        }
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        const msg = err instanceof FirestorePersistenceError ? err.message : 'Unable to persist reschedule notification to Cloud Firestore.';
        return { errorStatus: status, errorMessage: msg };
      }

      onPersistRuntime?.();

      return { record };
    });

    if ('errorStatus' in result && result.errorStatus) {
      return fail(res, result.errorMessage, result.errorStatus);
    }

    const { record } = result as { record: AppointmentRecord };
    return ok(
      res,
      {
        appointment: sanitizeAppointmentForResponse(record),
        slip: buildConfirmationSlip(record, p3),
      },
      `Appointment ${record.appointmentId} rescheduled to ${formatDateDdMmYyyy(record.appointmentDate)} · ${formatTime12h(record.slotStartTime)} IST (${record.tokenNumber}).`
    );
  });

  app.patch('/api/appointments/:appointmentId/status', requireAuth, requireAppointmentPerm('EDIT'), async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const appointmentId = sanitizeText(String(req.params.appointmentId || '')).toUpperCase();
    const targetStatus = String(req.body?.status || '').trim() as AppointmentStatus;
    const reason = sanitizeText(String(req.body?.reason || ''));
    const notes = sanitizeText(String(req.body?.notes || ''));

    const allowedTargets: AppointmentStatus[] = [
      'Confirmed',
      'Checked In',
      'Waiting',
      'Serving',
      'In Progress',
      'Completed',
      'Cancelled',
      'No Show',
      'Rescheduled',
    ];
    if (!allowedTargets.includes(targetStatus)) {
      return fail(res, 'Invalid target appointment status.', 400);
    }
    if (targetStatus === 'Cancelled' && (!reason || reason.length < 3)) {
      return fail(res, 'Cancellation requires a reason (minimum 3 characters).', 422);
    }

    const result = await erp.runAppointmentAtomic(async () => {
      const record = erp.appointments.find(
        (a) => a.appointmentId.toUpperCase() === appointmentId
      );
      if (!record) {
        return { errorStatus: 404, errorMessage: 'Appointment not found.' };
      }
      if (!canModifyAppointmentRecord(actor, record)) {
        return { errorStatus: 403, errorMessage: 'Forbidden: Appointment is assigned to another staff member.' };
      }
      if (record.status === 'Cancelled' && targetStatus !== 'Cancelled') {
        return { errorStatus: 400, errorMessage: 'Cancelled appointments cannot be reopened. Create a new booking instead.' };
      }

      const prevStatus = record.status;
      const prevCancelReason = record.cancelReason;
      const prevUpdatedAt = record.updatedAt;
      const prevAuditLen = record.auditHistory.length;
      const nowIso = new Date().toISOString();
      record.status = targetStatus;
      if (targetStatus === 'Cancelled') {
        record.cancelReason = reason;
      }
      record.updatedAt = nowIso;
      record.auditHistory.push({
        at: nowIso,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: targetStatus === 'Cancelled' ? 'CANCELLED' : 'STATUS_CHANGED',
        previousValue: prevStatus,
        newValue: targetStatus,
        reason: reason || undefined,
        notes: notes || undefined,
      });

      try {
        await runCoordinatorProtectedDirectWrite({
          collection: 'appointments',
          docId: record.appointmentId,
          label: `appointments/${record.appointmentId}`,
          rawBody: req.body,
          writeFn: () => syncAppointmentToFirebase(record),
        });
      } catch (err) {
        const opCtx = operationContextStorage.getStore();
        if (!hasContextDurableOrUncertainWrites(opCtx) && !isFirestoreTimeoutError(err)) {
          record.status = prevStatus;
          record.cancelReason = prevCancelReason;
          record.updatedAt = prevUpdatedAt;
          record.auditHistory.length = prevAuditLen;
        }
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        const msg = err instanceof FirestorePersistenceError ? err.message : 'Unable to persist appointment status to Cloud Firestore.';
        return { errorStatus: status, errorMessage: msg };
      }

      if (targetStatus === 'Cancelled') {
        try {
          await dispatchAppointmentNotifications({
            record,
            eventKey: 'APPOINTMENT_CANCELLED',
            actorUserId: actor.userId,
            messagePreview: `Appointment ${record.appointmentId} for ${formatDateDdMmYyyy(record.appointmentDate)} at ${formatTime12h(record.slotStartTime)} IST has been cancelled. Reason: ${reason}.`,
          });
        } catch (err) {
          const opCtx = operationContextStorage.getStore();
          if (!hasContextDurableOrUncertainWrites(opCtx) && !isFirestoreTimeoutError(err)) {
            record.status = prevStatus;
            record.cancelReason = prevCancelReason;
            record.updatedAt = prevUpdatedAt;
            record.auditHistory.length = prevAuditLen;
          }
          const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
          const msg = err instanceof FirestorePersistenceError ? err.message : 'Unable to persist cancellation notification to Cloud Firestore.';
          return { errorStatus: status, errorMessage: msg };
        }
      }

      onPersistRuntime?.();
      return { record };
    });

    if ('errorStatus' in result && result.errorStatus) {
      return fail(res, result.errorMessage, result.errorStatus);
    }

    const { record } = result as { record: AppointmentRecord };
    return ok(
      res,
      { appointment: sanitizeAppointmentForResponse(record) },
      `Appointment ${record.appointmentId} marked as ${record.status}.`
    );
  });

  app.patch('/api/appointments/:appointmentId/assign', requireAuth, requireAppointmentPerm('EDIT'), async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const appointmentId = sanitizeText(String(req.params.appointmentId || '')).toUpperCase();
    const assignedStaffId = sanitizeText(String(req.body?.assignedStaffId || '')) || null;
    const assignedCounterCode = sanitizeText(String(req.body?.assignedCounterCode || '')) || null;
    const notes = sanitizeText(String(req.body?.notes || ''));

    if (assignedCounterCode && !ALLOWED_APPOINTMENT_COUNTERS.has(assignedCounterCode)) {
      return fail(
        res,
        'Invalid counter code. Only COUNTER-1 (Kiosk) and COUNTER-2 (Shop) are allowed.',
        400
      );
    }

    const result = await erp.runAppointmentAtomic(async () => {
      const record = erp.appointments.find(
        (a) => a.appointmentId.toUpperCase() === appointmentId
      );
      if (!record) {
        return { errorStatus: 404, errorMessage: 'Appointment not found.' };
      }
      if (!canModifyAppointmentRecord(actor, record)) {
        return { errorStatus: 403, errorMessage: 'Forbidden: Appointment is assigned to another staff member.' };
      }
      const canAssignOthers =
        securityStore.isMasterAdminUser(actor) ||
        actor.role === 'ADMIN' ||
        actor.role === 'MANAGER' ||
        securityStore.hasPermission(actor, 'appointments', 'ASSIGN');
      if (!canAssignOthers && assignedStaffId && assignedStaffId.toUpperCase() !== actor.userId.toUpperCase()) {
        return {
          errorStatus: 403,
          errorMessage: 'Forbidden: Missing appointments.ASSIGN permission to assign appointments to other staff.',
        };
      }

      const staffUser = assignedStaffId ? securityStore.findUserByUserId(assignedStaffId) : undefined;
      if (assignedStaffId && !staffUser) {
        return { errorStatus: 404, errorMessage: 'Selected staff user not found.' };
      }

      const prevStaffId = record.assignedStaffId;
      const prevStaffName = record.assignedStaffName;
      const prevCounter = record.assignedCounterCode;
      const prevUpdatedAt = record.updatedAt;
      const prevAuditLen = record.auditHistory.length;

      const prevAssign = `${record.assignedStaffId || 'Unassigned'} / ${record.assignedCounterCode || 'No Counter'}`;
      record.assignedStaffId = staffUser?.userId || null;
      record.assignedStaffName = staffUser?.fullName || null;
      record.assignedCounterCode = assignedCounterCode;
      record.updatedAt = new Date().toISOString();
      record.auditHistory.push({
        at: record.updatedAt,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'STAFF_ASSIGNED',
        previousValue: prevAssign,
        newValue: `${record.assignedStaffId || 'Unassigned'} / ${record.assignedCounterCode || 'No Counter'}`,
        notes: notes || undefined,
      });

      try {
        await runCoordinatorProtectedDirectWrite({
          collection: 'appointments',
          docId: record.appointmentId,
          label: `appointments/${record.appointmentId}`,
          rawBody: req.body,
          writeFn: () => syncAppointmentToFirebase(record),
        });
      } catch (err) {
        const opCtx = operationContextStorage.getStore();
        if (!hasContextDurableOrUncertainWrites(opCtx) && !isFirestoreTimeoutError(err)) {
          record.assignedStaffId = prevStaffId;
          record.assignedStaffName = prevStaffName;
          record.assignedCounterCode = prevCounter;
          record.updatedAt = prevUpdatedAt;
          record.auditHistory.length = prevAuditLen;
        }
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        return {
          errorStatus: status,
          errorMessage: err instanceof Error ? err.message : 'Unable to persist assignment to Cloud Firestore.',
        };
      }

      onPersistRuntime?.();
      return { record };
    });

    if ('errorStatus' in result && result.errorStatus) {
      return fail(res, result.errorMessage, result.errorStatus);
    }

    const { record } = result as { record: AppointmentRecord };
    return ok(
      res,
      { appointment: sanitizeAppointmentForResponse(record) },
      `Updated counter/staff assignment for ${record.appointmentId}.`
    );
  });

  app.get('/api/appointments/:appointmentId/slip.pdf', requireAuth, requireAppointmentPerm('VIEW'), async (req, res) => {
    const appointmentId = sanitizeText(String(req.params.appointmentId || '')).toUpperCase();
    const record = erp.appointments.find(
      (a) => a.appointmentId.toUpperCase() === appointmentId
    );
    if (!record) {
      return fail(res, 'Appointment not found.', 404);
    }
    try {
      const pdfBuf = await generateAppointmentSlipPdfBuffer(record, p3);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="MUN_Appointment_${record.appointmentId}.pdf"`
      );
      return res.status(200).send(pdfBuf);
    } catch (err) {
      return fail(
        res,
        err instanceof Error ? err.message : 'Unable to generate PDF slip.',
        500
      );
    }
  });

  // =========================================================================
  // APPOINTMENT ANALYTICS & REPORTS (RBAC PROTECTED)
  // =========================================================================

  app.get('/api/appointments/reports', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (actor.role === 'CUSTOMER') {
      return fail(res, 'Forbidden: Customers cannot view center-wide appointment reports.', 403);
    }
    if (!securityStore.hasPermission(actor, 'appointments' as ModuleKey, 'VIEW')) {
      return fail(res, `Forbidden: ${actor.role} lacks appointments.VIEW permission.`, 403);
    }

    const todayIst = getTodayIstDate();
    const dateFrom = typeof req.query.dateFrom === 'string' && isValidIsoDate(req.query.dateFrom.trim()) ? req.query.dateFrom.trim() : '';
    const dateTo = typeof req.query.dateTo === 'string' && isValidIsoDate(req.query.dateTo.trim()) ? req.query.dateTo.trim() : '';
    const serviceFilter = typeof req.query.serviceId === 'string' ? req.query.serviceId.trim() : '';
    const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim() : '';

    const matched = erp.appointments.filter((a) => {
      if (dateFrom && a.appointmentDate < dateFrom) return false;
      if (dateTo && a.appointmentDate > dateTo) return false;
      if (serviceFilter && serviceFilter !== 'ALL') {
        const matchesService =
          a.serviceId === serviceFilter ||
          (Array.isArray(a.serviceItems) && a.serviceItems.some((item) => item.serviceId === serviceFilter));
        if (!matchesService) return false;
      }
      if (statusFilter && statusFilter !== 'ALL' && a.status !== statusFilter) return false;
      return true;
    });

    const serviceMap = new Map<string, {
      serviceId: string;
      serviceName: string;
      total: number;
      completed: number;
      cancelled: number;
      noShow: number;
      upcoming: number;
      estimatedRevenue: number;
    }>();

    const dateMap = new Map<string, {
      date: string;
      dateDisplay: string;
      totalBooked: number;
      activeCount: number;
      dailyCapacity: number;
      remainingCapacity: number;
      completed: number;
      cancelled: number;
      noShow: number;
      waitingOrQueue: number;
    }>();

    const scheduleCache = new Map<string, ReturnType<typeof resolveEffectiveDaySchedule>>();
    const counts = {
      total: matched.length,
      today: 0,
      upcoming: 0,
      confirmed: 0,
      checkedIn: 0,
      waiting: 0,
      serving: 0,
      inProgress: 0,
      completed: 0,
      cancelled: 0,
      noShow: 0,
    };
    const sourceBreakdown = {
      publicOnline: 0,
      customerPortal: 0,
      adminDesk: 0,
    };

    for (const a of matched) {
      if (a.appointmentDate === todayIst) counts.today += 1;
      if (
        a.appointmentDate >= todayIst &&
        !INACTIVE_SLOT_STATUSES.has(a.status) &&
        a.status !== 'Completed' &&
        a.status !== 'No Show'
      ) {
        counts.upcoming += 1;
      }
      if (a.status === 'Confirmed') counts.confirmed += 1;
      else if (a.status === 'Checked In') counts.checkedIn += 1;
      else if (a.status === 'Waiting') counts.waiting += 1;
      else if (a.status === 'Serving') counts.serving += 1;
      else if (a.status === 'In Progress') counts.inProgress += 1;
      else if (a.status === 'Completed') counts.completed += 1;
      else if (a.status === 'Cancelled') counts.cancelled += 1;
      else if (a.status === 'No Show') counts.noShow += 1;

      if (a.bookingSource === 'Public Online Booking') sourceBreakdown.publicOnline += 1;
      else if (a.bookingSource === 'Customer Portal Booking') sourceBreakdown.customerPortal += 1;
      else if (a.bookingSource === 'Admin Created Booking') sourceBreakdown.adminDesk += 1;

      const items = synthesizeAppointmentServiceItems(a);
      for (const item of items) {
        if (serviceFilter && serviceFilter !== 'ALL' && item.serviceId !== serviceFilter) continue;
        const sEntry = serviceMap.get(item.serviceId) ?? {
          serviceId: item.serviceId,
          serviceName: item.serviceName,
          total: 0,
          completed: 0,
          cancelled: 0,
          noShow: 0,
          upcoming: 0,
          estimatedRevenue: 0,
        };
        sEntry.total += 1;
        if (a.status === 'Completed' || item.serviceStatus === 'Completed') sEntry.completed += 1;
        if (a.status === 'Cancelled' || item.serviceStatus === 'Cancelled') sEntry.cancelled += 1;
        if (a.status === 'No Show') sEntry.noShow += 1;
        if (
          a.appointmentDate >= todayIst &&
          !INACTIVE_SLOT_STATUSES.has(a.status) &&
          a.status !== 'Completed' &&
          a.status !== 'No Show' &&
          item.serviceStatus !== 'Cancelled'
        ) {
          sEntry.upcoming += 1;
        }
        if (
          !INACTIVE_SLOT_STATUSES.has(a.status) &&
          a.status !== 'No Show' &&
          item.serviceStatus !== 'Cancelled'
        ) {
          sEntry.estimatedRevenue += Number(item.feeSnapshot || 0);
        }
        serviceMap.set(item.serviceId, sEntry);
      }

      let dEntry = dateMap.get(a.appointmentDate);
      if (!dEntry) {
        const cacheKey = `${a.appointmentDate}|${serviceFilter && serviceFilter !== 'ALL' ? serviceFilter : ''}`;
        let dInfo = scheduleCache.get(cacheKey);
        if (!dInfo) {
          dInfo = resolveEffectiveDaySchedule(
            erp.appointmentSettings,
            a.appointmentDate,
            serviceFilter && serviceFilter !== 'ALL' ? serviceFilter : undefined
          );
          scheduleCache.set(cacheKey, dInfo);
        }
        dEntry = {
          date: a.appointmentDate,
          dateDisplay: formatDateDdMmYyyy(a.appointmentDate),
          totalBooked: 0,
          activeCount: 0,
          dailyCapacity: dInfo.dailyCapacity,
          remainingCapacity: dInfo.dailyCapacity,
          completed: 0,
          cancelled: 0,
          noShow: 0,
          waitingOrQueue: 0,
        };
        dateMap.set(a.appointmentDate, dEntry);
      }
      dEntry.totalBooked += 1;
      dEntry.activeCount += getAppointmentCapacityUnits(a);
      if (a.status === 'Completed') dEntry.completed += 1;
      if (a.status === 'Cancelled') dEntry.cancelled += 1;
      if (a.status === 'No Show') dEntry.noShow += 1;
      if (a.status === 'Confirmed' || a.status === 'Checked In' || a.status === 'Waiting' || a.status === 'Serving' || a.status === 'In Progress') {
        dEntry.waitingOrQueue += 1;
      }
      dEntry.remainingCapacity = Math.max(0, dEntry.dailyCapacity - dEntry.activeCount);
    }

    const todaySummary = generateSlotsForDate(erp, todayIst, new Date(), serviceFilter && serviceFilter !== 'ALL' ? serviceFilter : undefined, false);

    return ok(res, {
      todayIst,
      filters: { dateFrom: dateFrom || null, dateTo: dateTo || null, serviceId: serviceFilter || null, status: statusFilter || null },
      counts,
      sourceBreakdown,
      serviceBreakdown: Array.from(serviceMap.values()).sort((a, b) => b.total - a.total),
      dailyQueueSummary: Array.from(dateMap.values()).sort((a, b) => b.date.localeCompare(a.date)),
      slotCapacitySummary: {
        date: todayIst,
        dailyCapacity: todaySummary.dailyCapacity,
        bookedCount: todaySummary.bookedCount,
        remainingCapacity: todaySummary.remainingCapacity,
        totalSlotCount: todaySummary.slots.length,
        availableSlotsCount: todaySummary.slots.filter((s) => s.status === 'AVAILABLE').length,
        startTimeDisplay: todaySummary.startTimeDisplay,
        endTimeDisplay: todaySummary.endTimeDisplay,
        lunchStartTimeDisplay: todaySummary.lunchStartTimeDisplay,
        lunchEndTimeDisplay: todaySummary.lunchEndTimeDisplay,
      },
    });
  });

  // =========================================================================
  // LOGGED-IN CUSTOMER PORTAL APPOINTMENT ROUTES
  // =========================================================================

  const resolvePortalActorProfile = (actor: ServerUser) => {
    const actorMobile = normalizeAppointmentMobile(actor.mobile || '').mobile;
    const matchedCust = erp.customers.find(
      (c) =>
        !c.deletedAt &&
        ((actor.customerId && c.customerId.toUpperCase() === actor.customerId.toUpperCase()) ||
          (actorMobile && c.mobile.slice(-10) === actorMobile) ||
          (actor.email && c.email && c.email.toLowerCase() === actor.email.toLowerCase()))
    );
    return {
      actorMobile,
      matchedCust,
      resolvedMobile: actorMobile || (matchedCust ? matchedCust.mobile.slice(-10) : ''),
      resolvedName: matchedCust?.fullName || actor.fullName || actor.username,
      resolvedCustomerId: matchedCust?.customerId || actor.customerId || undefined,
      resolvedReferenceNo: matchedCust ? getCustomerReferenceNo(matchedCust) : undefined,
    };
  };

  const isPortalAppointmentOwner = (record: AppointmentRecord, actor: ServerUser): boolean => {
    const prof = resolvePortalActorProfile(actor);
    if (record.createdBy === actor.userId) return true;
    if (prof.resolvedMobile && record.mobile === prof.resolvedMobile) return true;
    if (prof.resolvedCustomerId && record.existingCustomerId?.toUpperCase() === prof.resolvedCustomerId.toUpperCase()) return true;
    if (
      actor.role !== 'CUSTOMER' &&
      (securityStore.isMasterAdminUser(actor) ||
        actor.role === 'MANAGER' ||
        securityStore.hasPermission(actor, 'appointments', 'APPROVE'))
    ) {
      return true;
    }
    return false;
  };

  const checkCustomerPortalCutoff = (record: AppointmentRecord): { allowed: boolean; message?: string } => {
    const cutoffMinutes = Math.max(0, Number(erp.appointmentSettings.cancelCutoffMinutes ?? 60));
    const todayIst = getTodayIstDate();
    if (record.appointmentDate < todayIst) {
      return { allowed: false, message: 'Cannot cancel or reschedule a past appointment.' };
    }
    if (record.appointmentDate === todayIst && cutoffMinutes > 0) {
      const nowMins = getCurrentIstMinutes();
      const slotMins = parseHhMmToMinutes(record.slotStartTime);
      if (slotMins - nowMins < cutoffMinutes) {
        return {
          allowed: false,
          message: `Changes must be requested at least ${cutoffMinutes} minutes before your scheduled slot (${formatTime12h(record.slotStartTime)} IST). Please contact MUN COMPUTER helpdesk.`,
        };
      }
    }
    return { allowed: true };
  };

  app.get('/api/appointments/my', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const prof = resolvePortalActorProfile(actor);
    const mine = erp.appointments
      .filter((a) => isPortalAppointmentOwner(a, actor) && (actor.role === 'CUSTOMER' ? true : a.createdBy === actor.userId || (prof.resolvedMobile && a.mobile === prof.resolvedMobile)))
      .sort((a, b) => {
        if (a.appointmentDate !== b.appointmentDate) return b.appointmentDate.localeCompare(a.appointmentDate);
        return b.slotStartTime.localeCompare(a.slotStartTime);
      })
      .map(sanitizeCustomerFacingAppointment);

    return ok(res, {
      appointments: mine,
      customerProfile: {
        fullName: prof.resolvedName,
        mobile: prof.resolvedMobile,
        existingCustomerId: prof.resolvedCustomerId || '',
        referenceNumber: prof.resolvedReferenceNo || '',
        fatherOrHusbandName: prof.matchedCust?.fatherOrHusbandName || '',
      },
      settings: {
        ...erp.appointmentSettings,
        publicSlotsRequireOtp: resolvePublicSlotsRequireOtp(erp.appointmentSettings),
        maxServicesPerAppointment: resolveMaxServicesPerAppointment(erp.appointmentSettings),
      },
      services: buildPublicServicesList(req, erp.appointmentSettings),
      todayIst: getTodayIstDate(),
    });
  });

  app.post('/api/appointments/my/book', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const prof = resolvePortalActorProfile(actor);
    const settings = erp.appointmentSettings;

    const appointmentDate = String(req.body?.appointmentDate || '').trim();
    const rawSlotStart = String(req.body?.slotStartTime || '').trim();
    const slotStartTime = normalizeTimeTo24h(rawSlotStart) || rawSlotStart;
    const remarks = sanitizeText(String(req.body?.remarks || '')).slice(0, 400);
    const customerName = sanitizeText(String(req.body?.customerName || prof.resolvedName || ''));
    const fatherOrHusbandName = sanitizeText(String(req.body?.fatherOrHusbandName || prof.matchedCust?.fatherOrHusbandName || ''));

    if (actor.role === 'CUSTOMER' && prof.resolvedMobile && req.body?.mobile !== undefined && String(req.body.mobile).trim() !== '') {
      const requestedMobCheck = normalizeAppointmentMobile(req.body.mobile);
      if (!requestedMobCheck.valid || requestedMobCheck.mobile !== prof.resolvedMobile) {
        return fail(res, 'Forbidden: You can only book appointments for your registered mobile number.', 403);
      }
    }

    const mobCheck = normalizeAppointmentMobile(
      actor.role === 'CUSTOMER' && prof.resolvedMobile
        ? prof.resolvedMobile
        : req.body?.mobile || prof.resolvedMobile
    );

    if (!customerName || customerName.length < 2) {
      return fail(res, 'Customer full name is required (minimum 2 characters).', 400);
    }
    if (!mobCheck.valid) {
      return fail(res, mobCheck.message || 'Valid 10-digit mobile number is required on your profile.', 400);
    }
    const svcSel = resolveAppointmentServices(req, settings, req.body, {
      requireActiveAndAvailable: true,
    });
    if (!svcSel.ok) {
      return fail(res, svcSel.errorMessage, svcSel.errorStatus);
    }
    if (!isValidIsoDate(appointmentDate)) {
      return fail(res, 'Valid appointment date (YYYY-MM-DD) is required.', 400);
    }
    if (parseHhMmToMinutes(slotStartTime) < 0) {
      return fail(res, 'Valid appointment time (12-hour AM/PM IST) is required.', 400);
    }

    const atomicRes = await erp.runAppointmentAtomic(async () => {
      const liveSettings = erp.appointmentSettings;
      const liveSvcSel = resolveAppointmentServices(req, liveSettings, req.body, {
        requireActiveAndAvailable: true,
      });
      if (!liveSvcSel.ok) {
        return { errorStatus: liveSvcSel.errorStatus, errorMessage: liveSvcSel.errorMessage };
      }

      const svcFilter: ScheduleServiceFilterRef = {
        serviceIds: liveSvcSel.serviceIds,
        requiredDurationMinutes: liveSvcSel.totalDurationMinutes,
        requiredUnits: liveSvcSel.totalCapacityUnits,
      };
      const dayInfo = generateSlotsForDate(erp, appointmentDate, new Date(), svcFilter, true);
      if (dayInfo.isPastDate) {
        return { errorStatus: 400, errorMessage: 'Past dates cannot be booked.' };
      }
      if (!dayInfo.bookingEnabled) {
        return { errorStatus: 400, errorMessage: `Online appointment booking is disabled for ${liveSvcSel.primaryService.name}.` };
      }
      if (!dayInfo.isWithinWindow) {
        return {
          errorStatus: 400,
          errorMessage: `Appointments can only be booked up to ${liveSettings.advanceBookingDays} days in advance.`,
        };
      }
      if (dayInfo.isClosed || !dayInfo.isWorkingDay) {
        return {
          errorStatus: 400,
          errorMessage: 'Appointments are not available on this holiday. Please select another working day.',
          extraData: {
            closedReason: dayInfo.closedReason,
            nextAvailableWorkingDate: dayInfo.nextAvailableWorkingDate || null,
            nextAvailableSlot: dayInfo.nextAvailableSlot || null,
          },
        };
      }

      const requestedSlot = dayInfo.slots.find((s) => s.slotStartTime === slotStartTime);
      if (!requestedSlot) {
        return {
          errorStatus: 400,
          errorMessage: 'Selected time slot is invalid or falls during the Lunch Break.',
        };
      }
      if (requestedSlot.status === 'PAST') {
        return { errorStatus: 400, errorMessage: 'Selected slot has already passed in IST or is within minimum advance notice.' };
      }
      if (dayInfo.bookedCount + liveSvcSel.totalCapacityUnits > dayInfo.dailyCapacity) {
        return {
          errorStatus: 409,
          errorMessage: `Daily capacity (${dayInfo.bookedCount}/${dayInfo.dailyCapacity} units used, ${liveSvcSel.totalCapacityUnits} units needed) is exceeded for ${formatDateDdMmYyyy(appointmentDate)}.`,
          extraData: {
            nextAvailableWorkingDate: dayInfo.nextAvailableWorkingDate || null,
            nextAvailableSlot: dayInfo.nextAvailableSlot || null,
          },
        };
      }
      if (requestedSlot.contiguousFit === false) {
        return {
          errorStatus: 400,
          errorMessage: `Selected slot ${formatTime12h(slotStartTime)} does not have ${liveSvcSel.totalDurationMinutes} contiguous minutes available before lunch break or closing time.`,
        };
      }
      if (requestedSlot.status !== 'AVAILABLE') {
        return {
          errorStatus: 409,
          errorMessage: `Slot ${requestedSlot.label} on ${formatDateDdMmYyyy(appointmentDate)} is already full or overlaps another reservation. Please select another slot.`,
        };
      }

      const dupConflict = findDuplicateServiceConflictDetail(erp, {
        mobile: mobCheck.mobile,
        serviceIds: liveSvcSel.serviceIds,
        appointmentDate,
      });
      if (dupConflict) {
        const conflictItem = liveSvcSel.items.find((i) => i.serviceId === dupConflict.serviceId);
        return {
          errorStatus: 409,
          errorMessage: `Duplicate booking prevented: You already have an active appointment (${dupConflict.appointment.appointmentId} · Token ${dupConflict.appointment.tokenNumber}) for ${conflictItem?.serviceName || dupConflict.serviceId} on ${formatDateDdMmYyyy(appointmentDate)}.`,
        };
      }

      const prevDocSeq = p3.docSequence.exportState();
      const prevTokenSeq = erp.getAppointmentTokenSequence(appointmentDate);
      const prefix = p3.globalConfig.prefixes.APPOINTMENT || 'MAP';
      const formattedAppointmentId = await p3.docSequence.allocateNext('APPOINTMENT', prefix);
      const financialYear = p3.docSequence.getCurrentFinancialYear();
      const tokenAlloc = erp.allocateNextDailyToken(appointmentDate);
      const trackingToken = generateToken(18);
      const trackingTokenHash = sha256(trackingToken);
      const nowIso = new Date().toISOString();
      const firstItem = liveSvcSel.items[0];
      const slotEndTime =
        requestedSlot.bookingEndTime ||
        formatMinutesToHhMm(parseHhMmToMinutes(requestedSlot.slotStartTime) + liveSvcSel.totalDurationMinutes);

      const record: AppointmentRecord = {
        id: erp.nextNumericId('appointment'),
        appointmentId: formattedAppointmentId,
        financialYear,
        tokenNumber: tokenAlloc.tokenNumber,
        tokenSequence: tokenAlloc.tokenSequence,
        bookingSource: 'Customer Portal Booking',
        confirmationMode: 'AUTOMATIC',
        status: 'Confirmed',
        serviceId: firstItem.serviceId,
        serviceCode: firstItem.serviceCode,
        serviceName: firstItem.serviceName,
        categoryName: firstItem.categoryName,
        estimatedCharge: firstItem.feeSnapshot,
        serviceItems: liveSvcSel.items,
        totalServices: liveSvcSel.totalServices,
        totalFee: liveSvcSel.totalFee,
        totalDurationMinutes: liveSvcSel.totalDurationMinutes,
        totalCapacityUnits: liveSvcSel.totalCapacityUnits,
        appointmentDate,
        slotStartTime: requestedSlot.slotStartTime,
        slotEndTime,
        slotDurationMinutes: liveSvcSel.totalDurationMinutes,
        customerName,
        fatherOrHusbandName: fatherOrHusbandName || undefined,
        mobile: mobCheck.mobile,
        existingCustomerId: prof.resolvedCustomerId,
        referenceNumber: prof.resolvedReferenceNo,
        remarks: remarks || undefined,
        otpVerified: true,
        otpVerifiedAt: nowIso,
        otpChallengeId: null,
        assignedStaffId: null,
        assignedStaffName: null,
        assignedCounterCode: null,
        capacityOverride: false,
        capacityOverrideReason: null,
        trackingTokenHash,
        qrPayload: `?trackAppointment=${encodeURIComponent(formattedAppointmentId)}&token=${encodeURIComponent(trackingToken)}`,
        auditHistory: [
          {
            at: nowIso,
            actorUserId: actor.userId,
            actorRole: actor.role,
            action: 'BOOKED',
            newValue: `${formatDateDdMmYyyy(appointmentDate)} ${formatTime12h(requestedSlot.slotStartTime)} IST (${tokenAlloc.tokenNumber})`,
            notes: `Booked via logged-in Customer Portal (${mobCheck.mobile}) · Services (${liveSvcSel.totalServices}): ${liveSvcSel.serviceListSummary}`,
          },
        ],
        createdBy: actor.userId,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      erp.appointments.unshift(record);
      try {
        await runCoordinatorProtectedDirectWrite({
          collection: 'appointments',
          docId: record.appointmentId,
          label: `appointments/${record.appointmentId}`,
          rawBody: req.body,
          writeFn: () => syncAppointmentToFirebase(record),
        });
      } catch (err) {
        const opCtx = operationContextStorage.getStore();
        if (!hasContextDurableOrUncertainWrites(opCtx) && !isFirestoreTimeoutError(err)) {
          const idx = erp.appointments.indexOf(record);
          if (idx >= 0) erp.appointments.splice(idx, 1);
          p3.docSequence.restoreState(prevDocSeq);
          erp.restoreAppointmentTokenSequence(appointmentDate, prevTokenSeq);
        }
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        const msg = err instanceof FirestorePersistenceError ? err.message : 'Unable to persist appointment to Cloud Firestore.';
        return { errorStatus: status, errorMessage: msg };
      }

      try {
        await dispatchAppointmentNotifications({
          record,
          eventKey: 'APPOINTMENT_CONFIRMED',
          actorUserId: actor.userId,
          messagePreview: `Appointment ${record.appointmentId} (${record.tokenNumber}) confirmed via Customer Portal for ${formatDateDdMmYyyy(record.appointmentDate)} ${formatSlotLabel(record.slotStartTime, record.slotEndTime)}.`,
        });
      } catch (err) {
        const opCtx = operationContextStorage.getStore();
        if (!hasContextDurableOrUncertainWrites(opCtx) && !isFirestoreTimeoutError(err)) {
          const idx = erp.appointments.indexOf(record);
          if (idx >= 0) erp.appointments.splice(idx, 1);
          p3.docSequence.restoreState(prevDocSeq);
          erp.restoreAppointmentTokenSequence(appointmentDate, prevTokenSeq);
        }
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        const msg = err instanceof FirestorePersistenceError ? err.message : 'Unable to persist appointment notification to Cloud Firestore.';
        return { errorStatus: status, errorMessage: msg };
      }

      onPersistRuntime?.();

      return { record, trackingToken };
    });

    if ('errorStatus' in atomicRes && atomicRes.errorStatus) {
      return fail(res, atomicRes.errorMessage, atomicRes.errorStatus, (atomicRes as { extraData?: unknown }).extraData ?? null);
    }

    const { record, trackingToken } = atomicRes as { record: AppointmentRecord; trackingToken: string };
    return ok(
      res,
      {
        appointment: sanitizeCustomerFacingAppointment(record),
        trackingToken,
        slip: buildConfirmationSlip(record, p3),
      },
      `Appointment ${record.appointmentId} confirmed! Token: ${record.tokenNumber}.`,
      201
    );
  });

  app.patch('/api/appointments/my/:appointmentId/cancel', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const appointmentId = sanitizeText(String(req.params.appointmentId || '')).toUpperCase();
    const reason = sanitizeText(String(req.body?.reason || '')) || 'Cancelled by customer from portal';

    const result = await erp.runAppointmentAtomic(async () => {
      const record = erp.appointments.find((a) => a.appointmentId.toUpperCase() === appointmentId);
      if (!record) return { errorStatus: 404, errorMessage: 'Appointment not found.' };
      if (!isPortalAppointmentOwner(record, actor)) {
        return { errorStatus: 403, errorMessage: 'Forbidden: You can only cancel your own appointments.' };
      }
      if (record.status === 'Completed' || record.status === 'Cancelled' || record.status === 'No Show') {
        return { errorStatus: 400, errorMessage: `Cannot cancel a ${record.status} appointment.` };
      }
      const cutoff = checkCustomerPortalCutoff(record);
      if (!cutoff.allowed) {
        return { errorStatus: 400, errorMessage: cutoff.message! };
      }

      const prevStatus = record.status;
      const prevCancelReason = record.cancelReason;
      const prevUpdatedAt = record.updatedAt;
      const prevAuditLen = record.auditHistory.length;
      const prevServiceItems = record.serviceItems ? structuredClone(record.serviceItems) : undefined;
      const nowIso = new Date().toISOString();
      record.status = 'Cancelled';
      record.cancelReason = reason;
      record.updatedAt = nowIso;
      if (Array.isArray(record.serviceItems) && record.serviceItems.length > 0) {
        record.serviceItems = record.serviceItems.map((item) => ({
          ...item,
          serviceStatus: item.serviceStatus === 'Completed' ? item.serviceStatus : 'Cancelled',
        }));
      }
      record.auditHistory.push({
        at: nowIso,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'CANCELLED',
        previousValue: prevStatus,
        newValue: 'Cancelled',
        reason,
        notes: 'Cancelled via Customer Portal',
      });

      try {
        await runCoordinatorProtectedDirectWrite({
          collection: 'appointments',
          docId: record.appointmentId,
          label: `appointments/${record.appointmentId}`,
          rawBody: req.body,
          writeFn: () => syncAppointmentToFirebase(record),
        });
      } catch (err) {
        const opCtx = operationContextStorage.getStore();
        if (!hasContextDurableOrUncertainWrites(opCtx) && !isFirestoreTimeoutError(err)) {
          record.status = prevStatus;
          record.cancelReason = prevCancelReason;
          record.updatedAt = prevUpdatedAt;
          record.serviceItems = prevServiceItems;
          record.auditHistory.length = prevAuditLen;
        }
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        const msg = err instanceof FirestorePersistenceError ? err.message : 'Unable to persist appointment cancellation to Cloud Firestore.';
        return { errorStatus: status, errorMessage: msg };
      }

      try {
        await dispatchAppointmentNotifications({
          record,
          eventKey: 'APPOINTMENT_CANCELLED',
          actorUserId: actor.userId,
          messagePreview: `Appointment ${record.appointmentId} for ${formatDateDdMmYyyy(record.appointmentDate)} at ${formatTime12h(record.slotStartTime)} IST cancelled by customer.`,
        });
      } catch (err) {
        const opCtx = operationContextStorage.getStore();
        if (!hasContextDurableOrUncertainWrites(opCtx) && !isFirestoreTimeoutError(err)) {
          record.status = prevStatus;
          record.cancelReason = prevCancelReason;
          record.updatedAt = prevUpdatedAt;
          record.serviceItems = prevServiceItems;
          record.auditHistory.length = prevAuditLen;
        }
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        const msg = err instanceof FirestorePersistenceError ? err.message : 'Unable to persist cancellation notification to Cloud Firestore.';
        return { errorStatus: status, errorMessage: msg };
      }

      onPersistRuntime?.();
      return { record };
    });

    if ('errorStatus' in result && result.errorStatus) {
      return fail(res, result.errorMessage, result.errorStatus);
    }
    const { record } = result as { record: AppointmentRecord };
    return ok(res, { appointment: sanitizeCustomerFacingAppointment(record) }, `Appointment ${record.appointmentId} cancelled.`);
  });

  app.patch('/api/appointments/my/:appointmentId/reschedule', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const appointmentId = sanitizeText(String(req.params.appointmentId || '')).toUpperCase();
    const newDate = String(req.body?.appointmentDate || '').trim();
    const rawNewSlotStart = String(req.body?.slotStartTime || '').trim();
    const newSlotStart = normalizeTimeTo24h(rawNewSlotStart) || rawNewSlotStart;
    const reason = sanitizeText(String(req.body?.reason || '')) || 'Rescheduled by customer from portal';

    if (!isValidIsoDate(newDate) || parseHhMmToMinutes(newSlotStart) < 0) {
      return fail(res, 'Valid target appointmentDate (YYYY-MM-DD) and appointment time (12-hour AM/PM IST) are required.', 400);
    }

    const result = await erp.runAppointmentAtomic(async () => {
      const record = erp.appointments.find((a) => a.appointmentId.toUpperCase() === appointmentId);
      if (!record) return { errorStatus: 404, errorMessage: 'Appointment not found.' };
      if (!isPortalAppointmentOwner(record, actor)) {
        return { errorStatus: 403, errorMessage: 'Forbidden: You can only reschedule your own appointments.' };
      }
      if (record.status === 'Completed' || record.status === 'Cancelled' || record.status === 'No Show') {
        return { errorStatus: 400, errorMessage: `Cannot reschedule a ${record.status} appointment.` };
      }
      const cutoff = checkCustomerPortalCutoff(record);
      if (!cutoff.allowed) {
        return { errorStatus: 400, errorMessage: cutoff.message! };
      }

      const settings = erp.appointmentSettings;
      const baseSlot = resolveBaseSlotMinutes(settings);
      const activeItems = synthesizeAppointmentServiceItems(record, settings).filter(
        (item) => item.serviceStatus !== 'Cancelled'
      );
      const reqServiceIds = activeItems.map((item) => item.serviceId).filter(Boolean);
      const effectiveDurationMinutes = getAppointmentEffectiveDurationMinutes(record, baseSlot);
      const effectiveUnits = getAppointmentCapacityUnits(record) || 1;

      const dayInfo = generateSlotsForDate(
        erp,
        newDate,
        new Date(),
        {
          serviceIds: reqServiceIds,
          requiredDurationMinutes: effectiveDurationMinutes,
          requiredUnits: effectiveUnits,
          excludeAppointmentId: record.appointmentId,
        },
        true
      );
      if (dayInfo.isPastDate) {
        return { errorStatus: 400, errorMessage: 'Cannot reschedule into a past date.' };
      }
      if (!dayInfo.bookingEnabled) {
        return { errorStatus: 400, errorMessage: 'Booking is currently disabled for one or more selected services.' };
      }
      if (!dayInfo.isWithinWindow) {
        return {
          errorStatus: 400,
          errorMessage: `Appointments can only be scheduled up to ${settings.advanceBookingDays} days in advance.`,
        };
      }
      if (dayInfo.isClosed || !dayInfo.isWorkingDay) {
        return {
          errorStatus: 400,
          errorMessage: 'Appointments are not available on this holiday. Please select another working day.',
        };
      }
      const matchingSlot = dayInfo.slots.find((s) => s.slotStartTime === newSlotStart);
      if (!matchingSlot) {
        return { errorStatus: 400, errorMessage: 'Target slot is outside operating hours or falls during Lunch Break.' };
      }
      if (matchingSlot.status === 'PAST') {
        return { errorStatus: 400, errorMessage: 'Target time slot has already passed in IST.' };
      }
      const sameDayMove = record.appointmentDate === newDate;
      if (!sameDayMove && dayInfo.bookedCount + effectiveUnits > dayInfo.dailyCapacity) {
        return {
          errorStatus: 409,
          errorMessage: `Target date ${formatDateDdMmYyyy(newDate)} has reached daily capacity (${dayInfo.bookedCount}/${dayInfo.dailyCapacity} units).`,
        };
      }
      if (matchingSlot.contiguousFit === false) {
        return {
          errorStatus: 400,
          errorMessage: `Target slot ${formatTime12h(newSlotStart)} does not have ${effectiveDurationMinutes} contiguous minutes available before lunch break or closing time.`,
        };
      }
      if (matchingSlot.status !== 'AVAILABLE') {
        return {
          errorStatus: 409,
          errorMessage: `Target slot ${matchingSlot.label} on ${formatDateDdMmYyyy(newDate)} is already full or overlaps another booking.`,
        };
      }

      const prevReschDate = record.rescheduledFromDate;
      const prevReschSlot = record.rescheduledFromSlot;
      const prevEndTime = record.slotEndTime;
      const prevDuration = record.slotDurationMinutes;
      const prevStatusVal = record.status;
      const prevTokenNum = record.tokenNumber;
      const prevTokenSeq = record.tokenSequence;
      const prevUpdatedVal = record.updatedAt;
      const prevAuditLen = record.auditHistory.length;
      const prevNewDateTokenSeq = !sameDayMove
        ? erp.getAppointmentTokenSequence(newDate)
        : undefined;

      const prevDate = record.appointmentDate;
      const prevSlot = record.slotStartTime;
      const nowIso = new Date().toISOString();
      if (!sameDayMove) {
        const nextTok = erp.allocateNextDailyToken(newDate);
        record.tokenNumber = nextTok.tokenNumber;
        record.tokenSequence = nextTok.tokenSequence;
      }

      record.rescheduledFromDate = prevDate;
      record.rescheduledFromSlot = prevSlot;
      record.appointmentDate = newDate;
      record.slotStartTime = newSlotStart;
      record.slotEndTime =
        matchingSlot.bookingEndTime ||
        formatMinutesToHhMm(parseHhMmToMinutes(newSlotStart) + Math.max(5, effectiveDurationMinutes));
      record.slotDurationMinutes = effectiveDurationMinutes;
      record.status = 'Confirmed';
      record.updatedAt = nowIso;
      record.auditHistory.push({
        at: nowIso,
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'RESCHEDULED',
        previousValue: `${formatDateDdMmYyyy(prevDate)} ${formatTime12h(prevSlot)} IST`,
        newValue: `${formatDateDdMmYyyy(newDate)} ${formatTime12h(newSlotStart)} IST (${record.tokenNumber})`,
        reason,
        notes: 'Rescheduled via Customer Portal',
      });

      try {
        await runCoordinatorProtectedDirectWrite({
          collection: 'appointments',
          docId: record.appointmentId,
          label: `appointments/${record.appointmentId}`,
          rawBody: req.body,
          writeFn: () => syncAppointmentToFirebase(record),
        });
      } catch (err) {
        const opCtx = operationContextStorage.getStore();
        if (!hasContextDurableOrUncertainWrites(opCtx) && !isFirestoreTimeoutError(err)) {
          record.rescheduledFromDate = prevReschDate;
          record.rescheduledFromSlot = prevReschSlot;
          record.appointmentDate = prevDate;
          record.slotStartTime = prevSlot;
          record.slotEndTime = prevEndTime;
          record.slotDurationMinutes = prevDuration;
          record.status = prevStatusVal;
          record.tokenNumber = prevTokenNum;
          record.tokenSequence = prevTokenSeq;
          record.updatedAt = prevUpdatedVal;
          record.auditHistory.length = prevAuditLen;
          if (!sameDayMove && prevNewDateTokenSeq !== undefined) {
            erp.restoreAppointmentTokenSequence(newDate, prevNewDateTokenSeq);
          }
        }
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        const msg = err instanceof FirestorePersistenceError ? err.message : 'Unable to persist reschedule to Cloud Firestore.';
        return { errorStatus: status, errorMessage: msg };
      }

      try {
        await dispatchAppointmentNotifications({
          record,
          eventKey: 'APPOINTMENT_RESCHEDULED',
          actorUserId: actor.userId,
          messagePreview: `Appointment ${record.appointmentId} rescheduled via Customer Portal to ${formatDateDdMmYyyy(record.appointmentDate)} ${formatSlotLabel(record.slotStartTime, record.slotEndTime)}.`,
        });
      } catch (err) {
        const opCtx = operationContextStorage.getStore();
        if (!hasContextDurableOrUncertainWrites(opCtx) && !isFirestoreTimeoutError(err)) {
          record.rescheduledFromDate = prevReschDate;
          record.rescheduledFromSlot = prevReschSlot;
          record.appointmentDate = prevDate;
          record.slotStartTime = prevSlot;
          record.slotEndTime = prevEndTime;
          record.slotDurationMinutes = prevDuration;
          record.status = prevStatusVal;
          record.tokenNumber = prevTokenNum;
          record.tokenSequence = prevTokenSeq;
          record.updatedAt = prevUpdatedVal;
          record.auditHistory.length = prevAuditLen;
          if (!sameDayMove && prevNewDateTokenSeq !== undefined) {
            erp.restoreAppointmentTokenSequence(newDate, prevNewDateTokenSeq);
          }
        }
        const status = err instanceof FirestorePersistenceError ? err.statusCode : 503;
        const msg = err instanceof FirestorePersistenceError ? err.message : 'Unable to persist reschedule notification to Cloud Firestore.';
        return { errorStatus: status, errorMessage: msg };
      }

      onPersistRuntime?.();
      return { record };
    });

    if ('errorStatus' in result && result.errorStatus) {
      return fail(res, result.errorMessage, result.errorStatus);
    }
    const { record } = result as { record: AppointmentRecord };
    return ok(
      res,
      {
        appointment: sanitizeCustomerFacingAppointment(record),
        slip: buildConfirmationSlip(record, p3),
      },
      `Appointment ${record.appointmentId} rescheduled to ${formatDateDdMmYyyy(record.appointmentDate)}.`
    );
  });

  app.get('/api/appointments/my/:appointmentId/slip.pdf', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const appointmentId = sanitizeText(String(req.params.appointmentId || '')).toUpperCase();
    const record = erp.appointments.find((a) => a.appointmentId.toUpperCase() === appointmentId);
    if (!record) return fail(res, 'Appointment not found.', 404);
    if (!isPortalAppointmentOwner(record, actor)) {
      return fail(res, 'Forbidden: You can only download slips for your own appointments.', 403);
    }
    try {
      const pdfBuf = await generateAppointmentSlipPdfBuffer(record, p3);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="MUN_Appointment_${record.appointmentId}.pdf"`);
      return res.status(200).send(pdfBuf);
    } catch (err) {
      return fail(res, err instanceof Error ? err.message : 'Unable to generate PDF slip.', 500);
    }
  });
}
