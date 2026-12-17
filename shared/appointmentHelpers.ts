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

export interface AppointmentServiceItem {
  serviceId: string;
  serviceCode?: string;
  serviceName: string;
  category?: string;
  estimatedFee?: number;
  qty?: number;
  remark?: string;
}

export function getAppointmentServices(appointment: {
  serviceId?: string;
  serviceCode?: string;
  serviceName?: string;
  category?: string;
  estimatedFee?: number;
  fee?: number;
  services?: AppointmentServiceItem[];
}): AppointmentServiceItem[] {
  if (Array.isArray(appointment?.services) && appointment.services.length > 0) {
    return appointment.services.map((s) => ({
      serviceId: s.serviceId || '',
      serviceCode: s.serviceCode || '',
      serviceName: s.serviceName || 'Service',
      category: s.category || '',
      estimatedFee: Number(s.estimatedFee ?? 0),
      qty: Number(s.qty ?? 1),
      remark: s.remark || '',
    }));
  }
  return [
    {
      serviceId: appointment?.serviceId || '',
      serviceCode: appointment?.serviceCode || '',
      serviceName: appointment?.serviceName || 'Appointment Service',
      category: appointment?.category || '',
      estimatedFee: Number(appointment?.estimatedFee ?? appointment?.fee ?? 0),
      qty: 1,
      remark: '',
    },
  ];
}

