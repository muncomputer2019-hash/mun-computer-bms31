export type HolidayType = 'OFFICIAL_WB' | 'OFFICE_HOLIDAY' | 'SPECIAL_WORKING_DAY';

export interface AppointmentHolidayRecord {
  holidayId: string;
  date: string; // YYYY-MM-DD
  name: string;
  type: HolidayType;
  isClosed: boolean; // true for holidays, false for Special Working Days
  customStartTime?: string; // HH:mm optional for SPECIAL_WORKING_DAY
  customEndTime?: string; // HH:mm optional for SPECIAL_WORKING_DAY
  customLunchStartTime?: string;
  customLunchEndTime?: string;
  notes?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ServiceAppointmentSetting {
  serviceId: string;
  bookingEnabled: boolean;
  slotDurationMinutes?: number;
  startTime?: string;
  endTime?: string;
  lunchBreakEnabled?: boolean;
  lunchStartTime?: string;
  lunchEndTime?: string;
  workingDays?: number[];
  maxCustomersPerSlot?: number;
  advanceBookingDays?: number;
  minAdvanceBookingMinutes?: number;
  dailyCapacity?: number;
  updatedAt?: string;
  updatedBy?: string;
}

export const DEFAULT_OFFICE_START_TIME = '09:30';
export const DEFAULT_OFFICE_END_TIME = '16:00';
export const DEFAULT_LUNCH_START_TIME = '13:00';
export const DEFAULT_LUNCH_END_TIME = '14:00';
export const DEFAULT_SLOT_DURATION_MINUTES = 15;
export const DEFAULT_MIN_ADVANCE_MINUTES = 30;
export const DEFAULT_MAX_CUSTOMERS_PER_SLOT = 1;

export function parse12hTimeTo24h(input: string): string | null {
  const clean = String(input || '').trim().replace(/\s*IST$/i, '').trim();
  const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(clean);
  if (!m) return null;
  const hh12 = Number(m[1]);
  const mm = Number(m[2]);
  const meridiem = m[3].toUpperCase() as 'AM' | 'PM';
  if (!Number.isInteger(hh12) || hh12 < 1 || hh12 > 12) return null;
  if (!Number.isInteger(mm) || mm < 0 || mm > 59) return null;

  let hh24 = hh12;
  if (meridiem === 'AM') {
    hh24 = hh12 === 12 ? 0 : hh12;
  } else {
    hh24 = hh12 === 12 ? 12 : hh12 + 12;
  }
  return `${String(hh24).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

export function isValid12hTime(input: string): boolean {
  return parse12hTimeTo24h(input) !== null;
}

export function normalizeTimeTo24h(input: string): string | null {
  const clean = String(input || '').trim().replace(/\s*IST$/i, '').trim();
  if (!clean) return null;
  if (/\b(AM|PM)\b/i.test(clean)) {
    return parse12hTimeTo24h(clean);
  }
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(clean);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

export function parseTimeToMinutes(hhmm: string): number {
  const normalized = normalizeTimeTo24h(hhmm);
  if (!normalized) return NaN;
  const [hhStr, mmStr] = normalized.split(':');
  return Number(hhStr) * 60 + Number(mmStr);
}

export function formatMinutesToHHMM(totalMinutes: number): string {
  const hh = Math.floor(totalMinutes / 60);
  const mm = totalMinutes % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

export function formatTime12h(hhmm: string): string {
  const total = parseTimeToMinutes(hhmm);
  if (!Number.isFinite(total)) return hhmm;
  const hh24 = Math.floor(total / 60) % 24;
  const mm = total % 60;
  const meridiem = hh24 >= 12 ? 'PM' : 'AM';
  const hh12 = hh24 % 12 === 0 ? 12 : hh24 % 12;
  return `${String(hh12).padStart(2, '0')}:${String(mm).padStart(2, '0')} ${meridiem}`;
}

export function formatSlotRange12h(startHHMM: string, endHHMM: string): string {
  return `${formatTime12h(startHHMM)} - ${formatTime12h(endHHMM)}`;
}

export function formatDateTime12hIST(input: string | Date | null | undefined): string {
  if (!input) return '—';
  if (typeof input === 'string') {
    const trimmed = input.trim();
    const preformatted = /^(\d{2}\/\d{2}\/\d{4}\s+\d{1,2}:\d{2}\s+(?:AM|PM))(?:\s+IST)?$/i.exec(
      trimmed
    );
    if (preformatted) {
      return `${preformatted[1].replace(/\b(am|pm)\b/i, (m) => m.toUpperCase())} IST`;
    }
  }
  const date = typeof input === 'string' ? new Date(input) : input;
  if (Number.isNaN(date.getTime())) return String(input);

  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(date);
    const day = parts.find((p) => p.type === 'day')?.value ?? '01';
    const month = parts.find((p) => p.type === 'month')?.value ?? '01';
    const year = parts.find((p) => p.type === 'year')?.value ?? '2026';
    let hh = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
    const mm = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
    if (hh === 24) hh = 0;
    const time12 = formatTime12h(`${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`);
    return `${day}/${month}/${year} ${time12} IST`;
  } catch {
    const ist = new Date(date.getTime() + 330 * 60 * 1000);
    const day = String(ist.getUTCDate()).padStart(2, '0');
    const month = String(ist.getUTCMonth() + 1).padStart(2, '0');
    const year = ist.getUTCFullYear();
    const time12 = formatTime12h(
      `${String(ist.getUTCHours()).padStart(2, '0')}:${String(ist.getUTCMinutes()).padStart(2, '0')}`
    );
    return `${day}/${month}/${year} ${time12} IST`;
  }
}

export function createSeededWbOfficialHolidays(actor = 'SYSTEM'): AppointmentHolidayRecord[] {
  const now = '2026-01-01T00:00:00.000Z';
  const list: Array<[string, string]> = [
    // 2026 West Bengal Official Holidays
    ['2026-01-12', 'Swami Vivekananda Jayanti (WB)'],
    ['2026-01-23', 'Netaji Subhas Chandra Bose Jayanti & Saraswati Puja (WB)'],
    ['2026-01-26', 'Republic Day'],
    ['2026-03-03', 'Doljatra (Holi - WB)'],
    ['2026-03-21', 'Eid-ul-Fitr'],
    ['2026-04-03', 'Good Friday'],
    ['2026-04-14', 'Dr. B.R. Ambedkar Jayanti'],
    ['2026-04-15', 'Bengali New Year (Poila Boishakh - WB)'],
    ['2026-05-01', 'May Day & Buddha Purnima'],
    ['2026-05-09', 'Rabindra Jayanti (WB)'],
    ['2026-05-28', 'Eid-uz-Zoha (Bakrid)'],
    ['2026-06-26', 'Muharram'],
    ['2026-08-15', 'Independence Day'],
    ['2026-10-02', 'Mahatma Gandhi Jayanti'],
    ['2026-10-18', 'Durga Puja - Maha Saptami (WB)'],
    ['2026-10-19', 'Durga Puja - Maha Ashtami (WB)'],
    ['2026-10-20', 'Durga Puja - Maha Navami (WB)'],
    ['2026-10-21', 'Durga Puja - Vijaya Dashami (WB)'],
    ['2026-10-25', 'Lakshmi Puja (WB)'],
    ['2026-11-08', 'Kali Puja / Diwali (WB)'],
    ['2026-11-15', 'Chhath Puja & Birsa Munda Jayanti (WB)'],
    ['2026-11-24', 'Guru Nanak Jayanti'],
    ['2026-12-25', 'Christmas Day'],
    // 2027 West Bengal Official Holidays
    ['2027-01-12', 'Swami Vivekananda Jayanti (WB)'],
    ['2027-01-23', 'Netaji Subhas Chandra Bose Jayanti (WB)'],
    ['2027-01-26', 'Republic Day'],
    ['2027-02-11', 'Saraswati Puja (WB)'],
    ['2027-03-10', 'Eid-ul-Fitr'],
    ['2027-03-22', 'Doljatra (Holi - WB)'],
    ['2027-03-26', 'Good Friday'],
    ['2027-04-14', 'Dr. B.R. Ambedkar Jayanti'],
    ['2027-04-15', 'Bengali New Year (Poila Boishakh - WB)'],
    ['2027-05-01', 'May Day'],
    ['2027-05-09', 'Rabindra Jayanti (WB)'],
    ['2027-05-17', 'Eid-uz-Zoha (Bakrid)'],
    ['2027-08-15', 'Independence Day'],
    ['2027-10-02', 'Mahatma Gandhi Jayanti'],
    ['2027-10-07', 'Durga Puja - Maha Saptami (WB)'],
    ['2027-10-08', 'Durga Puja - Maha Ashtami (WB)'],
    ['2027-10-09', 'Durga Puja - Maha Navami (WB)'],
    ['2027-10-10', 'Durga Puja - Vijaya Dashami (WB)'],
    ['2027-10-29', 'Kali Puja / Diwali (WB)'],
    ['2027-12-25', 'Christmas Day'],
  ];
  return list.map(([date, name]) => ({
    holidayId: `HOL-WB-${date}`,
    date,
    name,
    type: 'OFFICIAL_WB',
    isClosed: true,
    createdBy: actor,
    createdAt: now,
    updatedAt: now,
  }));
}

export interface RawGeneratedSlot {
  slotStartTime: string;
  slotEndTime: string;
  label: string;
  session: 'MORNING' | 'AFTERNOON';
}

export function generateOperatingDaySlots(params: {
  startTime: string;
  endTime: string;
  slotDurationMinutes: number;
  lunchBreakEnabled?: boolean;
  lunchStartTime?: string;
  lunchEndTime?: string;
}): RawGeneratedSlot[] {
  const startMin = parseTimeToMinutes(params.startTime);
  const endMin = parseTimeToMinutes(params.endTime);
  const dur = Math.max(5, Math.min(240, Math.round(Number(params.slotDurationMinutes) || 10)));
  if (!Number.isFinite(startMin) || !Number.isFinite(endMin) || endMin <= startMin) {
    return [];
  }

  const lunchEnabled = params.lunchBreakEnabled !== false;
  const lunchStart = lunchEnabled ? parseTimeToMinutes(params.lunchStartTime || DEFAULT_LUNCH_START_TIME) : NaN;
  const lunchEnd = lunchEnabled ? parseTimeToMinutes(params.lunchEndTime || DEFAULT_LUNCH_END_TIME) : NaN;
  const hasValidLunch =
    lunchEnabled && Number.isFinite(lunchStart) && Number.isFinite(lunchEnd) && lunchEnd > lunchStart;

  const slots: RawGeneratedSlot[] = [];
  let cursor = startMin;
  while (cursor + dur <= endMin) {
    const slotEnd = cursor + dur;
    if (hasValidLunch && cursor < lunchEnd && slotEnd > lunchStart) {
      // Jump cleanly to end of lunch break so no slot overlaps lunch!
      cursor = Math.max(cursor + 1, lunchEnd);
      continue;
    }
    const sStr = formatMinutesToHHMM(cursor);
    const eStr = formatMinutesToHHMM(slotEnd);
    const session: 'MORNING' | 'AFTERNOON' =
      hasValidLunch && cursor >= lunchEnd ? 'AFTERNOON' : 'MORNING';
    slots.push({
      slotStartTime: sStr,
      slotEndTime: eStr,
      label: formatSlotRange12h(sStr, eStr),
      session,
    });
    cursor = slotEnd;
  }
  return slots;
}

export function formatIsoDateDdMmYyyy(isoDate?: string | null): string {
  const raw = String(isoDate || '').trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!match) return raw || '—';
  return `${match[3]}/${match[2]}/${match[1]}`;
}

export function buildFollowUpSlotKey(dateIso: string, slotStartTime: string): string {
  const cleanDate = String(dateIso || '').trim();
  const normalized = normalizeTimeTo24h(slotStartTime) || String(slotStartTime || '').trim();
  return `${cleanDate}::${normalized}`;
}

export function parseFollowUpSlotKey(
  rawKey?: string | null
): { date: string; slotStartTime: string } | null {
  const raw = String(rawKey || '').trim();
  if (!raw) return null;
  const match = /^(\d{4}-\d{2}-\d{2})(?:::|\||_)(\d{1,2}:\d{2}(?:\s*(?:AM|PM))?)$/i.exec(raw);
  if (!match) return null;
  const normalized = normalizeTimeTo24h(match[2]);
  if (!normalized) return null;
  return {
    date: match[1],
    slotStartTime: normalized,
  };
}

// =========================================================================
// PHASE 1 MULTI-SERVICE APPOINTMENT HELPERS & SHARED UNIT CAPACITY ENGINE
// =========================================================================

export const DEFAULT_MAX_SERVICES_PER_APPOINTMENT = 4;
export const MIN_SERVICES_PER_APPOINTMENT = 1;
export const MAX_SERVICES_PER_APPOINTMENT = 20;

export type AppointmentServiceItemStatus =
  | 'Pending'
  | 'In Progress'
  | 'Completed'
  | 'On Hold'
  | 'Cancelled';

export interface AppointmentServiceItem {
  itemId: string;
  serviceId: string;
  serviceCode: string;
  serviceName: string;
  categoryName: string;
  feeSnapshot: number;
  durationSnapshot: number;
  capacityUnits: number;
  serviceStatus: AppointmentServiceItemStatus;
}

export interface AppointmentUnitSettingsLike {
  slotDurationMinutes?: number;
  perServiceSettings?: Record<string, ServiceAppointmentSetting>;
  dailyCapacity?: number;
  maxCustomersPerSlot?: number;
  maxServicesPerAppointment?: number;
  publicSlotsRequireOtp?: boolean;
}

export interface AppointmentCapacitySubject {
  appointmentId?: string;
  status?: string;
  serviceId?: string;
  serviceCode?: string;
  serviceName?: string;
  categoryName?: string;
  estimatedCharge?: number;
  appointmentDate?: string;
  slotStartTime?: string;
  slotEndTime?: string;
  slotDurationMinutes?: number;
  serviceItems?: AppointmentServiceItem[];
  totalCapacityUnits?: number;
  totalDurationMinutes?: number;
}

export interface EvaluatedSlotAvailability {
  slotStartTime: string;
  slotEndTime: string;
  slotStartTimeDisplay: string;
  slotEndTimeDisplay: string;
  bookingEndTime: string;
  bookingEndTimeDisplay: string;
  session: 'MORNING' | 'AFTERNOON';
  label: string;
  status: 'AVAILABLE' | 'BOOKED' | 'PAST' | 'CLOSED';
  bookedCount: number;
  maxCustomersPerSlot: number;
  remainingSlotCapacity: number;
  capacityRemainingForDay: number;
  dailyCapacity: number;
  requiredDurationMinutes: number;
  requiredUnits: number;
  contiguousFit: boolean;
  appointmentId?: string;
}

const INACTIVE_APPOINTMENT_STATUSES = new Set(['Cancelled', 'Rescheduled']);

export function resolvePublicSlotsRequireOtp(
  settings?: AppointmentUnitSettingsLike | null
): boolean {
  return settings?.publicSlotsRequireOtp !== false;
}

export function clampMaxServicesPerAppointment(
  raw: unknown,
  fallback = DEFAULT_MAX_SERVICES_PER_APPOINTMENT
): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(
    MIN_SERVICES_PER_APPOINTMENT,
    Math.min(MAX_SERVICES_PER_APPOINTMENT, Math.trunc(num))
  );
}

export function resolveMaxServicesPerAppointment(
  settings?: AppointmentUnitSettingsLike | null
): number {
  return clampMaxServicesPerAppointment(
    settings?.maxServicesPerAppointment,
    DEFAULT_MAX_SERVICES_PER_APPOINTMENT
  );
}

export function resolveBaseSlotMinutes(
  settings?: AppointmentUnitSettingsLike | null
): number {
  return Math.max(
    5,
    Math.min(120, Math.round(Number(settings?.slotDurationMinutes) || DEFAULT_SLOT_DURATION_MINUTES))
  );
}

export function resolveServiceDurationMinutes(
  serviceId?: string | null,
  settings?: AppointmentUnitSettingsLike | null
): number {
  const baseSlotMinutes = resolveBaseSlotMinutes(settings);
  if (!serviceId) return baseSlotMinutes;
  const perSvc = settings?.perServiceSettings?.[serviceId];
  const rawDur = Number(perSvc?.slotDurationMinutes);
  if (Number.isFinite(rawDur) && rawDur > 0) {
    return Math.max(5, Math.min(240, Math.round(rawDur)));
  }
  return baseSlotMinutes;
}

export function calculateCapacityUnits(
  durationMinutes: number,
  baseSlotMinutes: number
): number {
  const base = Math.max(5, Math.round(Number(baseSlotMinutes) || DEFAULT_SLOT_DURATION_MINUTES));
  const dur = Math.max(1, Math.round(Number(durationMinutes) || base));
  return Math.max(1, Math.ceil(dur / base));
}

export function mapParentStatusToServiceItemStatus(
  parentStatus?: string
): AppointmentServiceItemStatus {
  if (parentStatus === 'Cancelled') return 'Cancelled';
  if (parentStatus === 'Completed') return 'Completed';
  if (parentStatus === 'In Progress' || parentStatus === 'Serving') return 'In Progress';
  return 'Pending';
}

export function synthesizeAppointmentServiceItems(
  record: AppointmentCapacitySubject,
  settings?: AppointmentUnitSettingsLike | null
): AppointmentServiceItem[] {
  if (Array.isArray(record.serviceItems) && record.serviceItems.length > 0) {
    return record.serviceItems;
  }
  const durationSnapshot =
    typeof record.totalDurationMinutes === 'number' &&
    Number.isFinite(record.totalDurationMinutes) &&
    record.totalDurationMinutes > 0
      ? Math.round(record.totalDurationMinutes)
      : typeof record.slotDurationMinutes === 'number' &&
          Number.isFinite(record.slotDurationMinutes) &&
          record.slotDurationMinutes > 0
        ? Math.round(record.slotDurationMinutes)
        : resolveServiceDurationMinutes(record.serviceId, settings);

  // Legacy appointments without serviceItems count as 1 unit
  return [
    {
      itemId: 'item-1',
      serviceId: String(record.serviceId || ''),
      serviceCode: String(record.serviceCode || ''),
      serviceName: String(record.serviceName || ''),
      categoryName: String(record.categoryName || ''),
      feeSnapshot: Number(record.estimatedCharge || 0),
      durationSnapshot,
      capacityUnits: 1,
      serviceStatus: mapParentStatusToServiceItemStatus(record.status),
    },
  ];
}

export function getAppointmentCapacityUnits(record: AppointmentCapacitySubject): number {
  if (record.status && INACTIVE_APPOINTMENT_STATUSES.has(record.status)) {
    return 0;
  }
  if (Array.isArray(record.serviceItems) && record.serviceItems.length > 0) {
    const activeItems = record.serviceItems.filter(
      (item) => item && item.serviceStatus !== 'Cancelled'
    );
    if (activeItems.length === 0) return 0;
    return activeItems.reduce(
      (sum, item) => sum + Math.max(1, Math.trunc(Number(item.capacityUnits) || 1)),
      0
    );
  }
  if (
    typeof record.totalCapacityUnits === 'number' &&
    Number.isFinite(record.totalCapacityUnits) &&
    record.totalCapacityUnits > 0
  ) {
    return Math.trunc(record.totalCapacityUnits);
  }
  // Legacy appointment without serviceItems counts as 1 unit
  return 1;
}

export function getAppointmentEffectiveDurationMinutes(
  record: AppointmentCapacitySubject,
  baseSlotMinutes: number
): number {
  if (
    typeof record.totalDurationMinutes === 'number' &&
    Number.isFinite(record.totalDurationMinutes) &&
    record.totalDurationMinutes > 0
  ) {
    return Math.round(record.totalDurationMinutes);
  }
  if (Array.isArray(record.serviceItems) && record.serviceItems.length > 0) {
    const activeSum = record.serviceItems
      .filter((item) => item && item.serviceStatus !== 'Cancelled')
      .reduce((sum, item) => sum + Math.max(5, Math.round(Number(item.durationSnapshot) || baseSlotMinutes)), 0);
    if (activeSum > 0) return activeSum;
  }
  if (
    typeof record.slotDurationMinutes === 'number' &&
    Number.isFinite(record.slotDurationMinutes) &&
    record.slotDurationMinutes > 0
  ) {
    return Math.round(record.slotDurationMinutes);
  }
  return Math.max(5, Math.round(baseSlotMinutes || DEFAULT_SLOT_DURATION_MINUTES));
}

export function getAppointmentOccupiedIntervalMinutes(
  record: AppointmentCapacitySubject,
  baseSlotMinutes: number
): { startMin: number; endMin: number; units: number } | null {
  const units = getAppointmentCapacityUnits(record);
  if (units <= 0) return null;
  const startMin = parseTimeToMinutes(String(record.slotStartTime || ''));
  if (!Number.isFinite(startMin)) return null;
  const endMinRaw = parseTimeToMinutes(String(record.slotEndTime || ''));
  const durMin = getAppointmentEffectiveDurationMinutes(record, baseSlotMinutes);
  const endMin =
    Number.isFinite(endMinRaw) && endMinRaw > startMin
      ? Math.max(endMinRaw, startMin + durMin)
      : startMin + durMin;
  return { startMin, endMin, units };
}

export function calculateDayBookedUnits(
  appointments: readonly AppointmentCapacitySubject[],
  dateStr: string,
  excludeAppointmentId?: string
): number {
  let total = 0;
  for (const a of appointments) {
    if (!a || a.appointmentDate !== dateStr) continue;
    if (excludeAppointmentId && a.appointmentId === excludeAppointmentId) continue;
    total += getAppointmentCapacityUnits(a);
  }
  return total;
}

export function evaluateSlotContiguousAvailability(params: {
  rawSlots: RawGeneratedSlot[];
  dayAppointments: readonly AppointmentCapacitySubject[];
  excludeAppointmentId?: string;
  baseSlotMinutes: number;
  requiredDurationMinutes?: number;
  requiredUnits?: number;
  dailyCapacity: number;
  bookedUnitsForDay: number;
  maxCustomersPerSlot: number;
  dayStartTime: string;
  dayEndTime: string;
  lunchBreakEnabled: boolean;
  lunchStartTime: string;
  lunchEndTime: string;
  isClosed: boolean;
  isWorkingDay: boolean;
  bookingEnabled: boolean;
  isPastDate: boolean;
  isWithinWindow: boolean;
  dateStr: string;
  todayIst: string;
  nowMinutesIst: number;
  minAdvanceBookingMinutes: number;
}): EvaluatedSlotAvailability[] {
  const baseSlot = Math.max(5, Math.round(Number(params.baseSlotMinutes) || DEFAULT_SLOT_DURATION_MINUTES));
  const reqDuration = Math.max(baseSlot, Math.round(Number(params.requiredDurationMinutes) || baseSlot));
  const reqUnits = Math.max(1, Math.trunc(Number(params.requiredUnits) || 1));
  const maxPerSlot = Math.max(1, Math.trunc(Number(params.maxCustomersPerSlot) || 1));
  const dailyCap = Math.max(1, Math.trunc(Number(params.dailyCapacity) || 1));
  const remainingDayUnits = Math.max(0, dailyCap - Math.max(0, params.bookedUnitsForDay));

  const dayStartMin = parseTimeToMinutes(params.dayStartTime);
  const dayEndMin = parseTimeToMinutes(params.dayEndTime);
  const lunchStartMin = params.lunchBreakEnabled ? parseTimeToMinutes(params.lunchStartTime) : NaN;
  const lunchEndMin = params.lunchBreakEnabled ? parseTimeToMinutes(params.lunchEndTime) : NaN;
  const hasValidLunch =
    params.lunchBreakEnabled &&
    Number.isFinite(lunchStartMin) &&
    Number.isFinite(lunchEndMin) &&
    lunchEndMin > lunchStartMin;

  const occupiedIntervals: Array<{
    startMin: number;
    endMin: number;
    appointmentId?: string;
  }> = [];
  const directBySlot = new Map<string, AppointmentCapacitySubject[]>();

  for (const appt of params.dayAppointments) {
    if (!appt) continue;
    if (params.excludeAppointmentId && appt.appointmentId === params.excludeAppointmentId) continue;
    const interval = getAppointmentOccupiedIntervalMinutes(appt, baseSlot);
    if (!interval) continue;
    occupiedIntervals.push({
      startMin: interval.startMin,
      endMin: interval.endMin,
      appointmentId: appt.appointmentId,
    });
    const slotKey = String(appt.slotStartTime || '');
    const arr = directBySlot.get(slotKey);
    if (arr) arr.push(appt);
    else directBySlot.set(slotKey, [appt]);
  }

  const getPeakConcurrency = (winStart: number, winEnd: number): number => {
    const overlapping = occupiedIntervals.filter(
      (iv) => iv.startMin < winEnd && iv.endMin > winStart
    );
    if (overlapping.length === 0) return 0;
    if (overlapping.length === 1) return 1;
    const events: Array<{ t: number; delta: number }> = [];
    for (const iv of overlapping) {
      events.push({ t: Math.max(winStart, iv.startMin), delta: 1 });
      events.push({ t: Math.min(winEnd, iv.endMin), delta: -1 });
    }
    events.sort((a, b) => (a.t !== b.t ? a.t - b.t : a.delta - b.delta));
    let cur = 0;
    let peak = 0;
    for (const ev of events) {
      cur += ev.delta;
      if (cur > peak) peak = cur;
    }
    return peak;
  };

  return params.rawSlots.map((raw) => {
    const slotStartMin = parseTimeToMinutes(raw.slotStartTime);
    const slotEndMin = parseTimeToMinutes(raw.slotEndTime);
    const bookingEndMin = slotStartMin + reqDuration;
    const bookingEndTime = formatMinutesToHHMM(Math.min(23 * 60 + 59, bookingEndMin));

    const directBookings = directBySlot.get(raw.slotStartTime) ?? [];
    const overlappingHere = occupiedIntervals.filter(
      (iv) => iv.startMin < slotEndMin && iv.endMin > slotStartMin
    );
    const slotPeakOccupancy = getPeakConcurrency(slotStartMin, slotEndMin);
    const spanPeakOccupancy = getPeakConcurrency(slotStartMin, bookingEndMin);

    const withinHours =
      Number.isFinite(dayStartMin) &&
      Number.isFinite(dayEndMin) &&
      slotStartMin >= dayStartMin &&
      bookingEndMin <= dayEndMin;
    const overlapsLunch =
      hasValidLunch && slotStartMin < lunchEndMin && bookingEndMin > lunchStartMin;

    const fitsScheduleContiguous = withinHours && !overlapsLunch;
    const fitsSlotCapacity = spanPeakOccupancy < maxPerSlot;
    const fitsDayCapacity = remainingDayUnits >= reqUnits;
    const contiguousFit = fitsScheduleContiguous && fitsSlotCapacity;

    const remainingSlotCap = Math.max(0, maxPerSlot - spanPeakOccupancy);

    let status: EvaluatedSlotAvailability['status'] = 'AVAILABLE';
    if (!params.bookingEnabled) {
      status = 'CLOSED';
    } else if (
      params.isPastDate ||
      (params.dateStr === params.todayIst &&
        slotStartMin < params.nowMinutesIst + params.minAdvanceBookingMinutes)
    ) {
      status = 'PAST';
    } else if (!params.isWorkingDay || params.isClosed || !params.isWithinWindow) {
      status = 'CLOSED';
    } else if (!fitsSlotCapacity || !fitsDayCapacity) {
      status = 'BOOKED';
    } else if (!fitsScheduleContiguous) {
      status = 'CLOSED';
    }

    const firstApptId = directBookings[0]?.appointmentId || overlappingHere[0]?.appointmentId;

    return {
      slotStartTime: raw.slotStartTime,
      slotEndTime: raw.slotEndTime,
      slotStartTimeDisplay: formatTime12h(raw.slotStartTime),
      slotEndTimeDisplay: formatTime12h(raw.slotEndTime),
      bookingEndTime,
      bookingEndTimeDisplay: formatTime12h(bookingEndTime),
      session: raw.session,
      label: raw.label,
      status,
      bookedCount: slotPeakOccupancy,
      maxCustomersPerSlot: maxPerSlot,
      remainingSlotCapacity: status === 'AVAILABLE' ? remainingSlotCap : 0,
      capacityRemainingForDay: remainingDayUnits,
      dailyCapacity: dailyCap,
      requiredDurationMinutes: reqDuration,
      requiredUnits: reqUnits,
      contiguousFit,
      ...(firstApptId ? { appointmentId: firstApptId } : {}),
    };
  });
}


