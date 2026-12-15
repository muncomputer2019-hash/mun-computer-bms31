import React from 'react';
import { formatTime12h, normalizeTimeTo24h } from '../../../shared/appointmentHelpers';

interface AmPmTimePickerProps {
  label?: string;
  value24: string; // HH:mm
  onChange24: (nextHHMM: string) => void;
  disabled?: boolean;
  showPreview?: boolean;
  className?: string;
}

export function parse24To12Parts(value24: string): { hour12: string; minute: string; meridiem: 'AM' | 'PM' } {
  const normalized = normalizeTimeTo24h(value24) || '09:00';
  const [hhStr, mmStr] = normalized.split(':');
  const hh24 = Math.min(23, Math.max(0, Number(hhStr) || 0));
  const mm = Math.min(59, Math.max(0, Number(mmStr) || 0));
  const meridiem: 'AM' | 'PM' = hh24 >= 12 ? 'PM' : 'AM';
  const h12 = hh24 % 12 === 0 ? 12 : hh24 % 12;
  return {
    hour12: String(h12).padStart(2, '0'),
    minute: String(mm).padStart(2, '0'),
    meridiem,
  };
}

export function parts12To24(hour12: string, minute: string, meridiem: 'AM' | 'PM'): string {
  const rawH = Number(hour12);
  const clampedH12 = Number.isInteger(rawH) && rawH >= 1 && rawH <= 12 ? rawH : 12;
  const rawM = Number(minute);
  const clampedM = Number.isInteger(rawM) && rawM >= 0 && rawM <= 59 ? rawM : 0;

  let h24 = clampedH12;
  if (meridiem === 'AM') {
    h24 = clampedH12 === 12 ? 0 : clampedH12;
  } else {
    h24 = clampedH12 === 12 ? 12 : clampedH12 + 12;
  }
  return `${String(h24).padStart(2, '0')}:${String(clampedM).padStart(2, '0')}`;
}

const HOURS_12 = ['12', '01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11'];
const MINUTES_5 = ['00', '05', '10', '15', '20', '25', '30', '35', '40', '45', '50', '55'];

export const AmPmTimePicker: React.FC<AmPmTimePickerProps> = ({
  label,
  value24,
  onChange24,
  disabled = false,
  showPreview = true,
  className = '',
}) => {
  const safe24 = normalizeTimeTo24h(value24) || '09:00';
  const { hour12, minute, meridiem } = parse24To12Parts(safe24);
  const minuteOptions = MINUTES_5.includes(minute)
    ? MINUTES_5
    : [...MINUTES_5, minute].sort((a, b) => Number(a) - Number(b));

  return (
    <div className={className}>
      {label && <label className="block font-medium mb-1 text-xs">{label}</label>}
      <div className="inline-flex items-center gap-1 rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-1.5 h-9">
        <select
          disabled={disabled}
          aria-label={label ? `${label} Hour` : 'Hour'}
          value={hour12}
          onChange={(e) => onChange24(parts12To24(e.target.value, minute, meridiem))}
          className="bg-transparent text-xs font-mono focus:outline-none"
        >
          {HOURS_12.map((h) => (
            <option key={h} value={h}>
              {h}
            </option>
          ))}
        </select>
        <span className="text-neutral-400 font-mono">:</span>
        <select
          disabled={disabled}
          aria-label={label ? `${label} Minute` : 'Minute'}
          value={minute}
          onChange={(e) => onChange24(parts12To24(hour12, e.target.value, meridiem))}
          className="bg-transparent text-xs font-mono focus:outline-none"
        >
          {minuteOptions.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </select>
        <select
          disabled={disabled}
          aria-label={label ? `${label} AM/PM` : 'AM/PM'}
          value={meridiem}
          onChange={(e) => onChange24(parts12To24(hour12, minute, e.target.value as 'AM' | 'PM'))}
          className="bg-neutral-100 dark:bg-neutral-800 rounded px-1.5 py-0.5 text-[11px] font-semibold focus:outline-none"
        >
          <option value="AM">AM</option>
          <option value="PM">PM</option>
        </select>
      </div>
      {showPreview && (
        <div className="text-[10px] text-neutral-500 mt-0.5 font-mono">
          {formatTime12h(safe24)} IST
        </div>
      )}
    </div>
  );
};
