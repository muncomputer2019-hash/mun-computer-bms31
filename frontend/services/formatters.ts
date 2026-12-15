export {
  DEFAULT_COUNTRY,
  formatIndianMobile,
  normalizeIndianMobile10,
} from '../utils/customerValidation';

export function formatINR(amount: number): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(safe);
}

export function formatDateIST(input: string | Date | null | undefined): string {
  if (!input) return '—';
  // If already DD/MM/YYYY
  if (typeof input === 'string' && /^\d{2}\/\d{2}\/\d{4}$/.test(input.trim())) {
    return input.trim();
  }
  const date = typeof input === 'string' ? new Date(input) : input;
  if (Number.isNaN(date.getTime())) return String(input);

  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).formatToParts(date);

  const d = parts.find((p) => p.type === 'day')?.value ?? '01';
  const m = parts.find((p) => p.type === 'month')?.value ?? '01';
  const y = parts.find((p) => p.type === 'year')?.value ?? '2026';
  return `${d}/${m}/${y}`;
}

export function formatDateTimeIST(input: string | Date | null | undefined): string {
  if (!input) return '—';
  const date = typeof input === 'string' ? new Date(input) : input;
  if (Number.isNaN(date.getTime())) return String(input);

  const dateStr = formatDateIST(date);
  const timeStr = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);

  return `${dateStr} ${timeStr} IST`;
}

export function formatAppointmentDateDDMMYYYY(input: string | Date | null | undefined): string {
  if (!input) return '—';
  if (typeof input === 'string') {
    const trimmed = input.trim();
    const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
    if (isoMatch) return `${isoMatch[3]}-${isoMatch[2]}-${isoMatch[1]}`;
    const slashMatch = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(trimmed);
    if (slashMatch) return `${slashMatch[1]}-${slashMatch[2]}-${slashMatch[3]}`;
    if (/^\d{2}-\d{2}-\d{4}$/.test(trimmed)) return trimmed;
  }
  const formatted = formatDateIST(input);
  return formatted.includes('/') ? formatted.replace(/\//g, '-') : formatted;
}

/** Converts "15:45" to "03:45 PM". Values that are already 12-hour (AM/PM) are returned as they are. */
export function formatTime12hIST(hhmm: string | null | undefined): string {
  if (!hhmm) return '—';
  const clean = String(hhmm).trim().replace(/\s*IST$/i, '');
  if (/(am|pm)$/i.test(clean)) return clean.toUpperCase();
  const m = /^(\d{1,2}):(\d{2})$/.exec(clean);
  if (!m) return clean;
  const hh24 = Number(m[1]) % 24;
  const mm = Number(m[2]);
  if (!Number.isFinite(hh24) || !Number.isFinite(mm) || mm > 59) return clean;
  const meridiem = hh24 >= 12 ? 'PM' : 'AM';
  const hh12 = hh24 % 12 === 0 ? 12 : hh24 % 12;
  return `${String(hh12).padStart(2, '0')}:${String(mm).padStart(2, '0')} ${meridiem}`;
}

/** Slot start time in 12-hour format, e.g. "03:45 PM". */
export function formatTimeIST(hhmm: string | null | undefined): string {
  return formatTime12hIST(hhmm);
}

/** Slot range in 12-hour format, e.g. "03:45 PM - 04:00 PM". */
export function formatSlotRangeIST(
  startHHMM: string | null | undefined,
  endHHMM: string | null | undefined
): string {
  if (!startHHMM) return '—';
  if (!endHHMM) return formatTime12hIST(startHHMM);
  return `${formatTime12hIST(startHHMM)} - ${formatTime12hIST(endHHMM)}`;
}

export function getTodayIsoIST(offsetDays = 0): string {
  const target = new Date(Date.now() + offsetDays * 86_400_000);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(target);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // Fallback to UTC ISO
  }
  return target.toISOString().slice(0, 10);
}

export function getCurrentFyLabelIST(date = new Date()): string {
  const iso = getTodayIsoIST(0);
  const [yStr, mStr] = iso.split('-');
  const y = Number(yStr) || date.getFullYear();
  const m = Number(mStr) || date.getMonth() + 1;
  const startYear = m >= 4 ? y : y - 1;
  const endShort = String(startYear + 1).slice(-2);
  return `FY ${startYear}–${endShort}`;
}

const ONES = [
  '',
  'One',
  'Two',
  'Three',
  'Four',
  'Five',
  'Six',
  'Seven',
  'Eight',
  'Nine',
  'Ten',
  'Eleven',
  'Twelve',
  'Thirteen',
  'Fourteen',
  'Fifteen',
  'Sixteen',
  'Seventeen',
  'Eighteen',
  'Nineteen',
];

const TENS = [
  '',
  '',
  'Twenty',
  'Thirty',
  'Forty',
  'Fifty',
  'Sixty',
  'Seventy',
  'Eighty',
  'Ninety',
];

function twoDigitsToWords(n: number): string {
  const num = Math.floor(n);
  if (num <= 0) return '';
  if (num < 20) return ONES[num];
  const t = Math.floor(num / 10);
  const o = num % 10;
  return o > 0 ? `${TENS[t]}-${ONES[o]}` : TENS[t];
}

function threeDigitsToWords(n: number): string {
  const num = Math.floor(n);
  if (num <= 0) return '';
  const h = Math.floor(num / 100);
  const rem = num % 100;
  const parts: string[] = [];
  if (h > 0) parts.push(`${ONES[h]} Hundred`);
  if (rem > 0) parts.push(twoDigitsToWords(rem));
  return parts.join(' ');
}

function integerToIndianWords(intVal: number): string {
  let n = Math.floor(Math.max(0, intVal));
  if (n === 0) return 'Zero';

  const parts: string[] = [];
  const crores = Math.floor(n / 10_000_000);
  n %= 10_000_000;
  if (crores > 0) {
    parts.push(`${crores >= 100 ? integerToIndianWords(crores) : twoDigitsToWords(crores)} Crore`);
  }

  const lakhs = Math.floor(n / 100_000);
  n %= 100_000;
  if (lakhs > 0) {
    parts.push(`${twoDigitsToWords(lakhs)} Lakh`);
  }

  const thousands = Math.floor(n / 1_000);
  n %= 1_000;
  if (thousands > 0) {
    parts.push(`${twoDigitsToWords(thousands)} Thousand`);
  }

  if (n > 0) {
    parts.push(threeDigitsToWords(n));
  }

  return parts.join(' ').trim();
}

export function formatAmountInWordsINR(amount: number): string {
  const safe = Number.isFinite(amount) ? Math.max(0, amount) : 0;
  const roundedPaiseTotal = Math.round(safe * 100);
  const rupees = Math.floor(roundedPaiseTotal / 100);
  const paise = roundedPaiseTotal % 100;

  const rupeeWords = integerToIndianWords(rupees);
  if (paise > 0) {
    const paiseWords = twoDigitsToWords(paise);
    if (rupees === 0) {
      return `${paiseWords} Paise Only`;
    }
    return `Rupees ${rupeeWords} and ${paiseWords} Paise Only`;
  }
  return `Rupees ${rupeeWords} Only`;
}
