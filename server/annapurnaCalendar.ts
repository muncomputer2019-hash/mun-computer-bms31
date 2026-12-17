import {
  AnnapurnaCalendarSettings,
  AnnapurnaHalfDayRule,
  AnnapurnaHolidayEntry,
} from '../shared/annapurnaTypes.js';
import {
  AppointmentHolidayRecord,
  calculateDayBookedUnits,
  evaluateSlotContiguousAvailability,
  formatTime12h,
  generateOperatingDaySlots,
  parseTimeToMinutes,
} from '../shared/appointmentHelpers.js';
import { AppointmentRecord, AppointmentSettings, AppointmentSlotInfo } from './erpTypes.js';

export interface AnnapurnaAuditLogEntrySeed {
  auditId?: string;
  timestamp?: string;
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
}

export interface AnnapurnaFollowUpSlotBookingRef {
  caseId: string;
  followUpDate?: string | null;
  followUpSlotId?: string | null;
  linkedAppointmentIds?: string[];
  isArchived?: boolean;
  status?: string;
}

export interface ResolvedDaySchedule {
  date: string;
  dayOfWeek: number;
  isWorkingDay: boolean;
  isWeeklyOff: boolean;
  isHalfDay: boolean;
  isHoliday: boolean;
  isSpecialWorkingDay: boolean;
  isClosed: boolean;
  closedReason: string | null;
  holidayInfo: AnnapurnaHolidayEntry | AppointmentHolidayRecord | null;
  startTime: string;
  endTime: string;
  startTimeDisplay: string;
  endTimeDisplay: string;
  tiffinEnabled: boolean;
  tiffinStartTime: string;
  tiffinEndTime: string;
  tiffinStartDisplay: string;
  tiffinEndDisplay: string;
  slotDurationMinutes: number;
  maxCustomersPerSlot: number;
  dailyCapacity: number;
  totalGeneratedSlots: number;
  totalSlotCapacity: number;
  capacityMismatchWarning: string | null;
}

export class AnnapurnaCalendarEngine {
  public static getTodayIstDate(now = new Date()): string {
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
    const ist = new Date(now.getTime() + 330 * 60_000);
    return ist.toISOString().slice(0, 10);
  }

  public static getCurrentIstMinutes(now = new Date()): number {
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
      const ist = new Date(now.getTime() + 330 * 60_000);
      return ist.getUTCHours() * 60 + ist.getUTCMinutes();
    }
  }

  public static addCalendarDays(isoDate: string, days: number): string {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
    if (!m) return isoDate;
    const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + Math.trunc(days)));
    return d.toISOString().slice(0, 10);
  }

  public static getDayOfWeekIst(isoDate: string): number {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
    if (!m) return -1;
    return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay();
  }

  public static resolveScheduleForDate(
    schedulerSettings: AppointmentSettings,
    calendar: AnnapurnaCalendarSettings,
    dateStr: string
  ): ResolvedDaySchedule {
    const dow = this.getDayOfWeekIst(dateStr);
    const weeklyOffSet = new Set(
      Array.isArray(calendar.weeklyOffDays) && calendar.weeklyOffDays.length > 0
        ? calendar.weeklyOffDays
        : [0]
    );
    const isWeeklyOff = weeklyOffSet.has(dow) || !schedulerSettings.workingDays.includes(dow);
    const halfRule: AnnapurnaHalfDayRule | undefined = calendar.halfDayRules?.[dow];

    const annDateEntries = (calendar.holidays || []).filter((h) => h.active && !h.archivedAt && h.date === dateStr);
    const specialWorking = annDateEntries.find((h) => h.category === 'SPECIAL_WORKING_DAY');
    const annClosed = annDateEntries.find((h) => h.category !== 'SPECIAL_WORKING_DAY');
    const schedulerClosed = (schedulerSettings.holidays || []).find((h) => h.date === dateStr && h.isClosed);
    const schedulerSpecial = (schedulerSettings.holidays || []).find(
      (h) => h.date === dateStr && (h.type === 'SPECIAL_WORKING_DAY' || !h.isClosed)
    );

    let isWorkingDay = !isWeeklyOff;
    let isHoliday = false;
    let isSpecialWorkingDay = false;
    let isClosed = isWeeklyOff;
    let isHalfDay = Boolean(halfRule?.enabled && !isWeeklyOff);
    let closedReason: string | null = isWeeklyOff ? (dow === 0 ? 'Sunday Weekly Off' : 'Weekly Off Day') : null;
    let holidayInfo: AnnapurnaHolidayEntry | AppointmentHolidayRecord | null = null;

    let startTime = schedulerSettings.startTime;
    let endTime = schedulerSettings.endTime;
    let tiffinEnabled = schedulerSettings.lunchBreakEnabled !== false;
    const tiffinStartTime = schedulerSettings.lunchStartTime || '13:00';
    const tiffinEndTime = schedulerSettings.lunchEndTime || '14:00';

    if (isHalfDay && halfRule) {
      startTime = halfRule.startTime || startTime;
      endTime = halfRule.endTime || '13:00';
      tiffinEnabled = Boolean(halfRule.tiffinEnabled);
    }

    if (specialWorking) {
      isWorkingDay = true;
      isClosed = false;
      isHoliday = false;
      isSpecialWorkingDay = true;
      closedReason = null;
      holidayInfo = specialWorking;
      isHalfDay = specialWorking.closureType === 'HALF_DAY';
      if (specialWorking.startTime && Number.isFinite(parseTimeToMinutes(specialWorking.startTime))) {
        startTime = specialWorking.startTime;
      }
      if (specialWorking.endTime && Number.isFinite(parseTimeToMinutes(specialWorking.endTime))) {
        endTime = specialWorking.endTime;
      }
      if (specialWorking.tiffinEnabled !== undefined) {
        tiffinEnabled = specialWorking.tiffinEnabled;
      }
    } else if (schedulerSpecial && !annClosed) {
      isWorkingDay = true;
      isClosed = false;
      isHoliday = false;
      isSpecialWorkingDay = true;
      closedReason = null;
      holidayInfo = schedulerSpecial;
      if (schedulerSpecial.customStartTime) startTime = schedulerSpecial.customStartTime;
      if (schedulerSpecial.customEndTime) endTime = schedulerSpecial.customEndTime;
    } else if (annClosed) {
      holidayInfo = annClosed;
      if (annClosed.closureType === 'HALF_DAY') {
        isWorkingDay = true;
        isClosed = false;
        isHoliday = true;
        isHalfDay = true;
        closedReason = `${annClosed.name} (Half-Day Closure)`;
        if (annClosed.startTime && Number.isFinite(parseTimeToMinutes(annClosed.startTime))) {
          startTime = annClosed.startTime;
        }
        if (annClosed.endTime && Number.isFinite(parseTimeToMinutes(annClosed.endTime))) {
          endTime = annClosed.endTime;
        } else {
          endTime = halfRule?.endTime || '13:00';
        }
        tiffinEnabled = annClosed.tiffinEnabled ?? false;
      } else {
        isWorkingDay = false;
        isClosed = true;
        isHoliday = true;
        closedReason = annClosed.name;
      }
    } else if (schedulerClosed) {
      isWorkingDay = false;
      isClosed = true;
      isHoliday = true;
      holidayInfo = schedulerClosed;
      closedReason = schedulerClosed.name;
    }

    const slotDurationMinutes = Math.max(5, Math.min(120, Math.round(Number(schedulerSettings.slotDurationMinutes) || 15)));
    const maxCustomersPerSlot = Math.max(1, Math.min(50, Math.round(Number(schedulerSettings.maxCustomersPerSlot) || 1)));
    const dailyCapacity = Math.max(1, Math.round(Number(schedulerSettings.dailyCapacity) || 1));

    const generated = isClosed
      ? []
      : generateOperatingDaySlots({
          startTime,
          endTime,
          slotDurationMinutes,
          lunchBreakEnabled: tiffinEnabled,
          lunchStartTime: tiffinStartTime,
          lunchEndTime: tiffinEndTime,
        });
    const totalGeneratedSlots = generated.length;
    const totalSlotCapacity = totalGeneratedSlots * maxCustomersPerSlot;

    let capacityMismatchWarning: string | null = null;
    if (!isClosed && totalSlotCapacity > 0 && totalSlotCapacity !== dailyCapacity) {
      if (totalSlotCapacity < dailyCapacity) {
        capacityMismatchWarning = `মোট Slot ${totalGeneratedSlots} (ধারণক্ষমতা ${totalSlotCapacity}), Daily Capacity ${dailyCapacity}: Slot Capacity বাড়ান বা Daily Capacity কমান`;
      } else {
        capacityMismatchWarning = `মোট Slot ${totalGeneratedSlots} (ধারণক্ষমতা ${totalSlotCapacity}), Daily Capacity ${dailyCapacity}: দৈনিক সর্বোচ্চ ${dailyCapacity}টি Booking নেওয়া হবে`;
      }
    }

    return {
      date: dateStr,
      dayOfWeek: dow,
      isWorkingDay,
      isWeeklyOff,
      isHalfDay,
      isHoliday,
      isSpecialWorkingDay,
      isClosed,
      closedReason,
      holidayInfo,
      startTime,
      endTime,
      startTimeDisplay: formatTime12h(startTime),
      endTimeDisplay: formatTime12h(endTime),
      tiffinEnabled,
      tiffinStartTime,
      tiffinEndTime,
      tiffinStartDisplay: formatTime12h(tiffinStartTime),
      tiffinEndDisplay: formatTime12h(tiffinEndTime),
      slotDurationMinutes,
      maxCustomersPerSlot,
      dailyCapacity,
      totalGeneratedSlots,
      totalSlotCapacity,
      capacityMismatchWarning,
    };
  }

  /**
   * Follow-up date = Starting Date + Interval (Calendar Days).
   * If result falls on Weekly Off / Holiday / Closure, moves forward to the next Working Day.
   */
  public static computeNextWorkingFollowUpDate(
    startingDate: string,
    intervalDays: number,
    schedulerSettings: AppointmentSettings,
    calendar: AnnapurnaCalendarSettings
  ): {
    originalComputedDate: string;
    scheduledDate: string;
    shiftReason: string | null;
  } {
    const cleanInterval = Math.max(0, Math.trunc(Number(intervalDays) || 0));
    const originalComputedDate = this.addCalendarDays(startingDate, cleanInterval);
    let candidate = originalComputedDate;
    const reasons: string[] = [];

    for (let i = 0; i < 60; i += 1) {
      const schedule = this.resolveScheduleForDate(schedulerSettings, calendar, candidate);
      if (schedule.isWorkingDay && !schedule.isClosed) {
        return {
          originalComputedDate,
          scheduledDate: candidate,
          shiftReason: reasons.length > 0 ? reasons.join(' -> ') : null,
        };
      }
      reasons.push(`${candidate} (${schedule.closedReason || 'Non-Working Day'})`);
      candidate = this.addCalendarDays(candidate, 1);
    }

    return {
      originalComputedDate,
      scheduledDate: candidate,
      shiftReason: reasons.length > 0 ? reasons.join(' -> ') : null,
    };
  }

  public static buildSlotsForDate(params: {
    dateStr: string;
    schedulerSettings: AppointmentSettings;
    calendar: AnnapurnaCalendarSettings;
    existingAppointments: AppointmentRecord[];
    now?: Date;
    ignoreAdvanceWindow?: boolean;
    caseFollowUpSlots?: AnnapurnaFollowUpSlotBookingRef[];
    excludeCaseId?: string;
    requiredDurationMinutes?: number;
    requiredUnits?: number;
    excludeAppointmentId?: string;
  }) {
    const now = params.now || new Date();
    const todayIst = this.getTodayIstDate(now);
    const nowMinutesIst = this.getCurrentIstMinutes(now);
    const minAdvance = Math.max(0, Math.round(Number(params.schedulerSettings.minAdvanceBookingMinutes ?? 0)));
    const schedule = this.resolveScheduleForDate(
      params.schedulerSettings,
      params.calendar,
      params.dateStr
    );

    const activeDayAppointments = params.existingAppointments.filter(
      (a) =>
        a.appointmentDate === params.dateStr &&
        a.status !== 'Cancelled' &&
        a.status !== 'Rescheduled' &&
        (!params.excludeAppointmentId || a.appointmentId !== params.excludeAppointmentId)
    );

    const bookedCount = calculateDayBookedUnits(
      activeDayAppointments,
      params.dateStr,
      params.excludeAppointmentId
    );
    const remainingCapacity = Math.max(0, schedule.dailyCapacity - bookedCount);

    const rawSlots = schedule.isClosed
      ? []
      : generateOperatingDaySlots({
          startTime: schedule.startTime,
          endTime: schedule.endTime,
          slotDurationMinutes: schedule.slotDurationMinutes,
          lunchBreakEnabled: schedule.tiffinEnabled,
          lunchStartTime: schedule.tiffinStartTime,
          lunchEndTime: schedule.tiffinEndTime,
        });

    const isPastDate = params.dateStr < todayIst;
    const advanceBookingDays = Math.max(
      1,
      Math.round(Number(params.schedulerSettings.advanceBookingDays) || 14)
    );
    const maxAdvanceDate = this.addCalendarDays(todayIst, advanceBookingDays);
    const isBeyondAdvanceWindow = !isPastDate && params.dateStr > maxAdvanceDate;
    const isWithinWindow = params.ignoreAdvanceWindow
      ? !isPastDate
      : !isPastDate && params.dateStr <= maxAdvanceDate;

    const evaluated = evaluateSlotContiguousAvailability({
      rawSlots,
      dayAppointments: activeDayAppointments,
      excludeAppointmentId: params.excludeAppointmentId,
      baseSlotMinutes: schedule.slotDurationMinutes,
      requiredDurationMinutes: params.requiredDurationMinutes ?? schedule.slotDurationMinutes,
      requiredUnits: params.requiredUnits ?? 1,
      dailyCapacity: schedule.dailyCapacity,
      bookedUnitsForDay: bookedCount,
      maxCustomersPerSlot: schedule.maxCustomersPerSlot,
      dayStartTime: schedule.startTime,
      dayEndTime: schedule.endTime,
      lunchBreakEnabled: schedule.tiffinEnabled,
      lunchStartTime: schedule.tiffinStartTime,
      lunchEndTime: schedule.tiffinEndTime,
      isClosed: schedule.isClosed,
      isWorkingDay: schedule.isWorkingDay,
      bookingEnabled: true,
      isPastDate,
      isWithinWindow,
      dateStr: params.dateStr,
      todayIst,
      nowMinutesIst,
      minAdvanceBookingMinutes: minAdvance,
    });

    const slots: Array<AppointmentSlotInfo & { slotId: string }> = evaluated.map((slot) => ({
      slotId: slot.slotStartTime,
      ...slot,
    }));

    return {
      ...schedule,
      isPastDate,
      advanceBookingDays,
      maxAdvanceDate,
      isBeyondAdvanceWindow,
      isWithinWindow,
      bookedCount,
      remainingCapacity,
      slots,
    };
  }
}
