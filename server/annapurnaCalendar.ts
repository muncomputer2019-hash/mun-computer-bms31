import {
  AnnapurnaCalendarSettings,
  AnnapurnaHalfDayRule,
  AnnapurnaHolidayEntry,
} from '../shared/annapurnaTypes.js';
import {
  AppointmentHolidayRecord,
  buildFollowUpSlotKey,
  formatSlotRange12h,
  formatTime12h,
  generateOperatingDaySlots,
  parseFollowUpSlotKey,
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
  followUpSlotStatus?: string | null;
  followUpAppointmentId?: string | null;
  linkedAppointmentIds?: string[];
  isArchived?: boolean;
  status?: string;
}

export interface AnnapurnaSlotLockEntry {
  slotStartTime?: string;
  followUpSlotId?: string | null;
  capacity?: number;
  bookedCount?: number;
  bookedCaseIds?: string[];
  bookedAppointmentIds?: string[];
  locked?: boolean;
  isFull?: boolean;
  active?: boolean;
}

export interface AnnapurnaSlotLockOverlay {
  dayBooked?: number;
  dailyCapacity?: number;
  slots?: Record<string, number | AnnapurnaSlotLockEntry>;
  slotLocks?: Record<string, AnnapurnaSlotLockEntry>;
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
    slotLockOverlay?: AnnapurnaSlotLockOverlay | null;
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

    const inactiveApptIds = new Set<string>();
    const inactiveApptRefs = new Set<string>();
    const activeDayAppointments: AppointmentRecord[] = [];
    for (const appt of params.existingAppointments) {
      if (appt.status === 'Cancelled' || appt.status === 'Rescheduled') {
        inactiveApptIds.add(appt.appointmentId);
        if (appt.referenceNumber && /^ANN-/i.test(appt.referenceNumber)) {
          inactiveApptRefs.add(appt.referenceNumber);
        }
        continue;
      }
      if (appt.appointmentDate === params.dateStr) {
        activeDayAppointments.push(appt);
      }
    }

    const activeApptById = new Map<string, AppointmentRecord>();
    const bySlot = new Map<string, AppointmentRecord[]>();
    const slotBookingCounts = new Map<string, number>();
    const slotApptIds = new Map<string, Set<string>>();
    const slotCaseIds = new Map<string, Set<string>>();

    for (const appt of activeDayAppointments) {
      activeApptById.set(appt.appointmentId, appt);
      const arr = bySlot.get(appt.slotStartTime);
      if (arr) arr.push(appt);
      else bySlot.set(appt.slotStartTime, [appt]);
      slotBookingCounts.set(appt.slotStartTime, (slotBookingCounts.get(appt.slotStartTime) ?? 0) + 1);
      if (!slotApptIds.has(appt.slotStartTime)) slotApptIds.set(appt.slotStartTime, new Set());
      slotApptIds.get(appt.slotStartTime)!.add(appt.appointmentId);
      if (appt.referenceNumber && /^ANN-/i.test(appt.referenceNumber)) {
        inactiveApptRefs.delete(appt.referenceNumber);
        if (!slotCaseIds.has(appt.slotStartTime)) slotCaseIds.set(appt.slotStartTime, new Set());
        slotCaseIds.get(appt.slotStartTime)!.add(appt.referenceNumber);
      }
    }

    const inactiveCaseIds = new Set<string>(inactiveApptRefs);
    let caseExtraDayBooked = 0;
    for (const c of params.caseFollowUpSlots || []) {
      if (!c || c.isArchived || c.followUpSlotStatus === 'CANCELLED' || c.status === 'Rejected') {
        if (c?.caseId) inactiveCaseIds.add(c.caseId);
        continue;
      }
      if (params.excludeCaseId && c.caseId === params.excludeCaseId) {
        continue;
      }
      const parsed = parseFollowUpSlotKey(c.followUpSlotId);
      if (!parsed || parsed.date !== params.dateStr) {
        continue;
      }
      const slotKey = parsed.slotStartTime;
      const linkedApptIds = [
        ...(c.followUpAppointmentId ? [c.followUpAppointmentId] : []),
        ...(Array.isArray(c.linkedAppointmentIds) ? c.linkedAppointmentIds : []),
      ].filter(Boolean);

      const alreadyCountedInAppts =
        activeDayAppointments.some(
          (a) => a.referenceNumber === c.caseId && a.slotStartTime === slotKey
        ) ||
        linkedApptIds.some((id) => {
          const matched = activeApptById.get(id);
          return Boolean(matched && matched.slotStartTime === slotKey);
        });
      if (alreadyCountedInAppts) {
        if (c.caseId) inactiveCaseIds.delete(c.caseId);
        if (!slotCaseIds.has(slotKey)) slotCaseIds.set(slotKey, new Set());
        slotCaseIds.get(slotKey)!.add(c.caseId);
        continue;
      }

      // If this case had an explicit follow-up appointment that was cancelled/rescheduled
      // and no other active appointment holds the slot, do not keep the cancelled slot blocked.
      if (
        c.followUpAppointmentId &&
        inactiveApptIds.has(c.followUpAppointmentId) &&
        !linkedApptIds.some((id) => activeApptById.has(id))
      ) {
        if (c.caseId) inactiveCaseIds.add(c.caseId);
        continue;
      }

      if (c.caseId) inactiveCaseIds.delete(c.caseId);
      const alreadyTrackedCase = slotCaseIds.get(slotKey)?.has(c.caseId);
      if (!alreadyTrackedCase) {
        if (!slotCaseIds.has(slotKey)) slotCaseIds.set(slotKey, new Set());
        slotCaseIds.get(slotKey)!.add(c.caseId);
        slotBookingCounts.set(slotKey, (slotBookingCounts.get(slotKey) ?? 0) + 1);
        caseExtraDayBooked += 1;
      }
    }

    const overlayLockedSlots = new Set<string>();
    const overlay = params.slotLockOverlay;
    if (overlay) {
      const mergeSlotLock = (slotKey: string, entry: number | AnnapurnaSlotLockEntry | undefined) => {
        if (!slotKey || entry === undefined || entry === null) return;
        if (typeof entry === 'number') {
          const currentCount = slotBookingCounts.get(slotKey) ?? 0;
          if (Number.isFinite(entry) && entry > currentCount) {
            slotBookingCounts.set(slotKey, Math.max(0, Math.trunc(entry)));
          }
          return;
        }
        const entryCaseIds = (Array.isArray(entry.bookedCaseIds) ? entry.bookedCaseIds : []).filter(
          (id) => Boolean(id) && !inactiveCaseIds.has(id) && id !== params.excludeCaseId
        );
        const entryApptIds = (Array.isArray(entry.bookedAppointmentIds) ? entry.bookedAppointmentIds : []).filter(
          (id) => Boolean(id) && !inactiveApptIds.has(id)
        );
        if (!slotCaseIds.has(slotKey)) slotCaseIds.set(slotKey, new Set());
        if (!slotApptIds.has(slotKey)) slotApptIds.set(slotKey, new Set());
        let unseenCaseCount = 0;
        let unseenApptCount = 0;
        for (const cid of entryCaseIds) {
          if (!slotCaseIds.get(slotKey)!.has(cid)) {
            slotCaseIds.get(slotKey)!.add(cid);
            const hasApptForCase = Array.from(slotApptIds.get(slotKey) || []).some(
              (aid) => activeApptById.get(aid)?.referenceNumber === cid
            );
            if (!hasApptForCase) unseenCaseCount += 1;
          }
        }
        for (const aid of entryApptIds) {
          if (!slotApptIds.get(slotKey)!.has(aid)) {
            slotApptIds.get(slotKey)!.add(aid);
            unseenApptCount += 1;
          }
        }
        const rawOverlayCount = Number(entry.bookedCount);
        const rawTrackedTotal =
          (Array.isArray(entry.bookedCaseIds) ? entry.bookedCaseIds.length : 0) +
          (Array.isArray(entry.bookedAppointmentIds) ? entry.bookedAppointmentIds.length : 0);
        const currentCount = slotBookingCounts.get(slotKey) ?? 0;
        let addedDistinct =
          unseenCaseCount > 0 && unseenApptCount > 0
            ? Math.max(unseenCaseCount, unseenApptCount)
            : unseenCaseCount + unseenApptCount;
        if (Number.isFinite(rawOverlayCount) && rawOverlayCount >= 0 && addedDistinct > rawOverlayCount) {
          addedDistinct = Math.max(0, Math.trunc(rawOverlayCount));
        }
        // If explicit IDs were supplied and some were known-cancelled/archived, trust live IDs + new distinct ones;
        // otherwise honor numeric bookedCount when higher than in-memory state.
        const nextCount =
          rawTrackedTotal > 0
            ? currentCount + addedDistinct
            : Number.isFinite(rawOverlayCount)
              ? Math.max(currentCount, Math.max(0, Math.trunc(rawOverlayCount)))
              : currentCount;
        slotBookingCounts.set(slotKey, nextCount);

        if (entry.active === false) {
          overlayLockedSlots.add(slotKey);
        } else if (entry.locked && rawTrackedTotal === 0 && nextCount >= (entry.capacity ?? schedule.maxCustomersPerSlot)) {
          overlayLockedSlots.add(slotKey);
        }
      };

      for (const [slotKey, entry] of Object.entries(overlay.slots || {})) {
        mergeSlotLock(slotKey, entry);
      }
      for (const [slotKey, entry] of Object.entries(overlay.slotLocks || {})) {
        mergeSlotLock(slotKey, entry);
      }
    }

    const totalSlotCountsSum = Array.from(slotBookingCounts.values()).reduce((acc, n) => acc + n, 0);
    const hasExplicitInactiveOverrides = inactiveApptIds.size > 0 || inactiveCaseIds.size > 0;
    const rawOverlayDayCount =
      !hasExplicitInactiveOverrides && Number.isFinite(Number(overlay?.dayBooked))
        ? Math.max(0, Math.trunc(Number(overlay?.dayBooked)))
        : 0;
    const bookedCount = Math.max(
      activeDayAppointments.length + caseExtraDayBooked,
      totalSlotCountsSum,
      rawOverlayDayCount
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

    const slots: Array<
      AppointmentSlotInfo & {
        slotId: string;
        followUpSlotId: string;
        capacity: number;
        isFull: boolean;
        isLocked: boolean;
        bookedCaseIds: string[];
        bookedAppointmentIds: string[];
      }
    > = rawSlots.map((raw) => {
      const slotBookings = bySlot.get(raw.slotStartTime) ?? [];
      const slotBookedCount = slotBookingCounts.get(raw.slotStartTime) ?? 0;
      const startMin = parseTimeToMinutes(raw.slotStartTime);
      const slotCapacity = schedule.maxCustomersPerSlot;
      const remainingSlotCapacity = Math.max(0, slotCapacity - slotBookedCount);
      const slotFullOrLocked =
        slotBookedCount >= slotCapacity ||
        remainingCapacity <= 0 ||
        overlayLockedSlots.has(raw.slotStartTime);

      let status: AppointmentSlotInfo['status'] = 'AVAILABLE';
      if (isPastDate || (params.dateStr === todayIst && startMin < nowMinutesIst + minAdvance)) {
        status = 'PAST';
      } else if (schedule.isClosed || !schedule.isWorkingDay || !isWithinWindow) {
        status = 'CLOSED';
      } else if (slotFullOrLocked) {
        status = 'BOOKED';
      }

      return {
        slotId: raw.slotStartTime,
        followUpSlotId: buildFollowUpSlotKey(params.dateStr, raw.slotStartTime),
        slotStartTime: raw.slotStartTime,
        slotEndTime: raw.slotEndTime,
        slotStartTimeDisplay: formatTime12h(raw.slotStartTime),
        slotEndTimeDisplay: formatTime12h(raw.slotEndTime),
        session: raw.session,
        label: formatSlotRange12h(raw.slotStartTime, raw.slotEndTime),
        status,
        bookedCount: slotBookedCount,
        capacity: slotCapacity,
        maxCustomersPerSlot: slotCapacity,
        remainingSlotCapacity: status === 'AVAILABLE' ? remainingSlotCapacity : 0,
        capacityRemainingForDay: remainingCapacity,
        dailyCapacity: schedule.dailyCapacity,
        isFull: slotFullOrLocked,
        isLocked: status !== 'AVAILABLE',
        bookedCaseIds: Array.from(slotCaseIds.get(raw.slotStartTime) || []),
        bookedAppointmentIds: Array.from(slotApptIds.get(raw.slotStartTime) || []),
        ...(slotBookings[0] ? { appointmentId: slotBookings[0].appointmentId } : {}),
      };
    });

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
