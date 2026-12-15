import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  Clock,
  History,
  Plus,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import {
  AnnapurnaCalendarSettings,
  AnnapurnaFollowUpTask,
  AnnapurnaHolidayCategory,
  AnnapurnaHolidayEntry,
} from '../../../shared/annapurnaTypes';
import { formatTime12h } from '../../../shared/appointmentHelpers';
import {
  annapurnaApi,
  AnnapurnaAffectedBookingItem,
  AnnapurnaDayScheduleResponse,
  AnnapurnaSchedulerSnapshot,
} from '../../services/annapurnaFirestore';
import { extractFriendlyErrorMessage } from '../../services/firebase';
import { formatDateIST, getTodayIsoIST } from '../../services/formatters';
import { Button } from '../Button';
import { AmPmTimePicker } from './AmPmTimePicker';

interface AnnapurnaCalendarAdminTabProps {
  calendar: AnnapurnaCalendarSettings;
  schedulerSnapshot: AnnapurnaSchedulerSnapshot | null;
  isAdmin: boolean;
  canEditCases: boolean;
  onCalendarUpdated: () => Promise<void>;
  onShowToast: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export const AnnapurnaCalendarAdminTab: React.FC<AnnapurnaCalendarAdminTabProps> = ({
  calendar,
  schedulerSnapshot,
  isAdmin,
  canEditCases,
  onCalendarUpdated,
  onShowToast,
}) => {
  const [inspectDate, setInspectDate] = useState<string>(() => getTodayIsoIST());
  const [slotPreview, setSlotPreview] = useState<AnnapurnaDayScheduleResponse | null>(null);
  const [loadingSlots, setLoadingSlots] = useState(false);

  // Weekly Off & Friday Half-day Editor
  const [weeklyOffDays, setWeeklyOffDays] = useState<number[]>(calendar.weeklyOffDays || [0]);
  const [fridayRule, setFridayRule] = useState(
    calendar.halfDayRules?.[5] || {
      enabled: true,
      startTime: '09:00',
      endTime: '13:00',
      tiffinEnabled: false,
    }
  );
  const [savingRules, setSavingRules] = useState(false);

  // Add Holiday / Closure / Special Working Day
  const [holidayDate, setHolidayDate] = useState<string>(() => getTodayIsoIST(1));
  const [holidayName, setHolidayName] = useState('');
  const [holidayCategory, setHolidayCategory] = useState<AnnapurnaHolidayCategory>('LOCAL_HOLIDAY');
  const [closureType, setClosureType] = useState<'FULL_DAY' | 'HALF_DAY'>('FULL_DAY');
  const [holidayStartTime, setHolidayStartTime] = useState('09:00');
  const [holidayEndTime, setHolidayEndTime] = useState('13:00');
  const [holidayTiffin, setHolidayTiffin] = useState(false);
  const [holidayNotes, setHolidayNotes] = useState('');
  const [savingHoliday, setSavingHoliday] = useState(false);

  // Affected Bookings & Follow-ups Rescheduler
  const [affectedTitle, setAffectedTitle] = useState<string>('');
  const [affectedFollowUps, setAffectedFollowUps] = useState<AnnapurnaFollowUpTask[]>([]);
  const [affectedBookings, setAffectedBookings] = useState<AnnapurnaAffectedBookingItem[]>([]);
  const [selectedFollowUpIds, setSelectedFollowUpIds] = useState<string[]>([]);
  const [rescheduleTargetDate, setRescheduleTargetDate] = useState<string>('');
  const [rescheduleSlotDate, setRescheduleSlotDate] = useState<string>(() => getTodayIsoIST(2));
  const [rescheduleSlots, setRescheduleSlots] = useState<AnnapurnaDayScheduleResponse | null>(null);
  const [bookingMoveTargets, setBookingMoveTargets] = useState<Record<string, string>>({});
  const [rescheduling, setRescheduling] = useState(false);
  const [showArchivedHolidays, setShowArchivedHolidays] = useState(false);

  useEffect(() => {
    setWeeklyOffDays(calendar.weeklyOffDays || [0]);
    if (calendar.halfDayRules?.[5]) {
      setFridayRule(calendar.halfDayRules[5]);
    }
  }, [calendar]);

  const loadSlotsForDate = useCallback(async (date: string) => {
    setLoadingSlots(true);
    try {
      const res = await annapurnaApi.getSlots(date);
      setSlotPreview(res.data);
    } catch (err) {
      onShowToast('error', 'Failed to inspect day schedule', extractFriendlyErrorMessage(err));
    } finally {
      setLoadingSlots(false);
    }
  }, [onShowToast]);

  useEffect(() => {
    void loadSlotsForDate(inspectDate);
  }, [inspectDate, loadSlotsForDate]);

  useEffect(() => {
    if (affectedBookings.length === 0) return;
    annapurnaApi
      .getSlots(rescheduleSlotDate)
      .then((res) => setRescheduleSlots(res.data))
      .catch(() => {});
  }, [affectedBookings.length, rescheduleSlotDate]);

  const toggleWeeklyOff = (dow: number) => {
    setWeeklyOffDays((prev) =>
      prev.includes(dow) ? prev.filter((d) => d !== dow) : [...prev, dow].sort()
    );
  };

  const handleSaveRules = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingRules(true);
    try {
      await annapurnaApi.updateCalendarRules({
        weeklyOffDays,
        halfDayRules: {
          ...(calendar.halfDayRules || {}),
          5: fridayRule,
        },
      });
      await onCalendarUpdated();
      await loadSlotsForDate(inspectDate);
      onShowToast('success', 'Working Day Rules Updated', 'Weekly Off & Friday half-day rules saved.');
    } catch (err) {
      onShowToast('error', 'Failed to update rules', extractFriendlyErrorMessage(err));
    } finally {
      setSavingRules(false);
    }
  };

  const handleAddHoliday = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingHoliday(true);
    try {
      const needsCustomHours = holidayCategory === 'SPECIAL_WORKING_DAY' || closureType === 'HALF_DAY';
      const res = await annapurnaApi.addHoliday({
        date: holidayDate,
        name: holidayName,
        category: holidayCategory,
        closureType,
        ...(needsCustomHours
          ? {
              startTime: holidayStartTime,
              endTime: holidayEndTime,
              tiffinEnabled: holidayTiffin,
            }
          : {}),
        notes: holidayNotes || undefined,
      });
      setHolidayName('');
      setHolidayNotes('');
      await onCalendarUpdated();
      await loadSlotsForDate(holidayDate);
      setInspectDate(holidayDate);

      const bookings = res.data.affectedBookings || [];
      const fups = res.data.affectedFollowUps || [];
      setAffectedBookings(bookings);
      setAffectedFollowUps(fups);
      setSelectedFollowUpIds(fups.map((f) => f.followUpId));
      setAffectedTitle(`${res.data.holiday.name} (${formatDateIST(res.data.holiday.date)})`);

      if (bookings.length > 0 || fups.length > 0) {
        onShowToast(
          'info',
          'Affected Bookings ও Follow-ups পাওয়া গেছে',
          `${bookings.length}টি Booking ও ${fups.length}টি Follow-up তালিকাভুক্ত হয়েছে — Cancel করা হয়নি, Reschedule করুন।`
        );
      } else {
        onShowToast('success', 'Calendar Entry Saved', `${res.data.holiday.name} saved.`);
      }
    } catch (err) {
      onShowToast('error', 'Failed to save calendar entry', extractFriendlyErrorMessage(err));
    } finally {
      setSavingHoliday(false);
    }
  };

  const handleToggleHolidayArchive = async (entry: AnnapurnaHolidayEntry) => {
    try {
      const res = await annapurnaApi.updateHoliday(entry.holidayId, {
        active: !entry.active,
        note: entry.active ? 'Archived by Admin' : 'Restored by Admin',
      });
      await onCalendarUpdated();
      await loadSlotsForDate(entry.date);
      if (res.data.affectedBookings.length > 0 || res.data.affectedFollowUps.length > 0) {
        setAffectedBookings(res.data.affectedBookings);
        setAffectedFollowUps(res.data.affectedFollowUps);
        setSelectedFollowUpIds(res.data.affectedFollowUps.map((f) => f.followUpId));
        setAffectedTitle(`${entry.name} (${formatDateIST(entry.date)})`);
      }
      onShowToast('success', entry.active ? 'Entry Archived' : 'Entry Restored', entry.name);
    } catch (err) {
      onShowToast('error', 'Action Failed', extractFriendlyErrorMessage(err));
    }
  };

  const handleRescheduleAffected = async () => {
    setRescheduling(true);
    try {
      const appointmentMoves = Object.entries(bookingMoveTargets)
        .filter(([, slotTime]) => Boolean(slotTime))
        .map(([appointmentId, newSlotStartTime]) => ({
          appointmentId,
          newDate: rescheduleSlotDate,
          newSlotStartTime,
        }));

      const res = await annapurnaApi.rescheduleAffected({
        followUpIds: selectedFollowUpIds,
        targetDate: rescheduleTargetDate || undefined,
        appointmentMoves,
      });
      await onCalendarUpdated();
      setAffectedFollowUps((prev) =>
        prev.filter((f) => !res.data.rescheduledFollowUps.some((rf) => rf.followUpId === f.followUpId))
      );
      setAffectedBookings((prev) =>
        prev.filter((b) => !res.data.rescheduledBookings.some((rb) => rb.appointmentId === b.appointmentId))
      );
      onShowToast(
        'success',
        'Reschedule Completed',
        `Moved ${res.data.rescheduledFollowUps.length} follow-up(s) & ${res.data.rescheduledBookings.length} booking(s).`
      );
    } catch (err) {
      onShowToast('error', 'Reschedule Failed', extractFriendlyErrorMessage(err));
    } finally {
      setRescheduling(false);
    }
  };

  const visibleHolidays = (calendar.holidays || []).filter((h) =>
    showArchivedHolidays ? true : h.active
  );

  return (
    <div className="space-y-5 text-xs">
      {/* Scheduler Snapshot & Live Day Inspector */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-semibold text-sm text-neutral-950 dark:text-white flex items-center gap-2">
              <Clock className="h-4 w-4 text-blue-700" />
              <span>ERP Appointment Scheduler Snapshot (Read-Only Sync)</span>
            </h3>
            <span className="font-mono text-[11px] text-neutral-500">
              {schedulerSnapshot?.timezone || 'Asia/Kolkata'}
            </span>
          </div>
          {schedulerSnapshot ? (
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
              <div className="p-2.5 rounded bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800">
                <div className="text-neutral-500">Normal Working Hours</div>
                <div className="font-mono font-semibold mt-0.5">
                  {schedulerSnapshot.startTimeDisplay} – {schedulerSnapshot.endTimeDisplay}
                </div>
              </div>
              <div className="p-2.5 rounded bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800">
                <div className="text-neutral-500">Tiffin Break</div>
                <div className="font-mono font-semibold mt-0.5">
                  {schedulerSnapshot.lunchBreakEnabled
                    ? `${schedulerSnapshot.lunchStartDisplay} – ${schedulerSnapshot.lunchEndDisplay}`
                    : 'Disabled'}
                </div>
              </div>
              <div className="p-2.5 rounded bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800">
                <div className="text-neutral-500">Slot &amp; Capacity</div>
                <div className="font-mono font-semibold mt-0.5">
                  {schedulerSnapshot.slotDurationMinutes} min · {schedulerSnapshot.maxCustomersPerSlot}/slot · {schedulerSnapshot.dailyCapacity}/day
                </div>
              </div>
            </div>
          ) : (
            <div className="text-neutral-500">Scheduler settings loading...</div>
          )}

          {/* Day Schedule Inspector */}
          <div className="pt-2 border-t border-neutral-100 dark:border-neutral-800 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="font-semibold text-neutral-800 dark:text-neutral-200">
                Check Date Working Status &amp; Slots (12h AM/PM)
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="date"
                  value={inspectDate}
                  onChange={(e) => setInspectDate(e.target.value)}
                  className="h-8 px-2 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded"
                />
                <Button
                  size="sm"
                  variant="outline"
                  loading={loadingSlots}
                  onClick={() => void loadSlotsForDate(inspectDate)}
                  icon={<RefreshCw className="h-3 w-3" />}
                >
                  Check
                </Button>
              </div>
            </div>

            {slotPreview && (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded bg-neutral-50 dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-800">
                  <div>
                    <span className="font-semibold">
                      {WEEKDAY_NAMES[slotPreview.dayOfWeek] || ''} ({formatDateIST(slotPreview.date)})
                    </span>{' '}
                    ·{' '}
                    {slotPreview.isClosed ? (
                      <span className="text-red-600 font-semibold">
                        Closed ({slotPreview.closedReason})
                      </span>
                    ) : (
                      <span className="text-emerald-700 dark:text-emerald-400 font-semibold">
                        {slotPreview.isHalfDay ? 'Half-Day Working' : slotPreview.isSpecialWorkingDay ? 'Special Working Day' : 'Working Day'} (
                        {slotPreview.startTimeDisplay} – {slotPreview.endTimeDisplay})
                      </span>
                    )}
                  </div>
                  <div className="font-mono text-[11px]">
                    Generated Slots: <strong>{slotPreview.totalGeneratedSlots}</strong> · Daily Cap:{' '}
                    <strong>{slotPreview.dailyCapacity}</strong> · Tiffin:{' '}
                    <strong>{slotPreview.tiffinEnabled ? `${slotPreview.tiffinStartDisplay}-${slotPreview.tiffinEndDisplay}` : 'Off'}</strong>
                  </div>
                </div>

                {slotPreview.capacityMismatchWarning && (
                  <div className="p-2.5 rounded bg-amber-50 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-200 flex items-start gap-2">
                    <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                    <span>{slotPreview.capacityMismatchWarning}</span>
                  </div>
                )}

                {slotPreview.slots && slotPreview.slots.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 max-h-32 overflow-y-auto pt-1">
                    {slotPreview.slots.map((sl) => (
                      <span
                        key={sl.slotStartTime}
                        className={`px-2 py-1 rounded border font-mono text-[11px] ${
                          sl.status === 'AVAILABLE'
                            ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300'
                            : sl.status === 'BOOKED'
                              ? 'bg-blue-50 dark:bg-blue-950/30 border-blue-200 dark:border-blue-800 text-blue-800 dark:text-blue-300'
                              : 'bg-neutral-100 dark:bg-neutral-800 border-neutral-200 dark:border-neutral-700 text-neutral-500'
                        }`}
                      >
                        {sl.label} ({sl.bookedCount}/{sl.maxCustomersPerSlot})
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Weekly Off & Friday Half-day Rules (Admin Editable) */}
        <form
          onSubmit={handleSaveRules}
          className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4 space-y-3"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-semibold text-sm text-neutral-950 dark:text-white flex items-center gap-2">
              <Calendar className="h-4 w-4 text-blue-700" />
              <span>Weekly Off &amp; Friday Half-Day Rules</span>
            </h3>
            {!isAdmin && <span className="text-[11px] text-neutral-500">Admin Only</span>}
          </div>

          <div>
            <label className="block font-medium mb-1.5">Weekly Off Days (Default: Sunday Off)</label>
            <div className="flex flex-wrap gap-2">
              {WEEKDAY_NAMES.map((name, idx) => (
                <label
                  key={name}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-950 cursor-pointer"
                >
                  <input
                    type="checkbox"
                    disabled={!isAdmin}
                    checked={weeklyOffDays.includes(idx)}
                    onChange={() => toggleWeeklyOff(idx)}
                    className="h-3.5 w-3.5 accent-blue-700"
                  />
                  <span>{name.slice(0, 3)}</span>
                </label>
              ))}
            </div>
          </div>

          <div className="pt-2 border-t border-neutral-100 dark:border-neutral-800 space-y-2.5">
            <div className="flex items-center justify-between">
              <label className="inline-flex items-center gap-2 font-medium cursor-pointer">
                <input
                  type="checkbox"
                  disabled={!isAdmin}
                  checked={fridayRule.enabled}
                  onChange={(e) => setFridayRule((prev) => ({ ...prev, enabled: e.target.checked }))}
                  className="h-4 w-4 accent-blue-700"
                />
                <span>Friday Half-Day Rule (Default: 09:00 AM – 01:00 PM)</span>
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  disabled={!isAdmin || !fridayRule.enabled}
                  checked={fridayRule.tiffinEnabled}
                  onChange={(e) =>
                    setFridayRule((prev) => ({ ...prev, tiffinEnabled: e.target.checked }))
                  }
                  className="h-3.5 w-3.5 accent-blue-700"
                />
                <span>Tiffin Break on Friday</span>
              </label>
            </div>

            <div className="flex flex-wrap gap-4">
              <AmPmTimePicker
                label="Friday Start Time"
                value24={fridayRule.startTime}
                disabled={!isAdmin || !fridayRule.enabled}
                onChange24={(next) => setFridayRule((prev) => ({ ...prev, startTime: next }))}
              />
              <AmPmTimePicker
                label="Friday End Time"
                value24={fridayRule.endTime}
                disabled={!isAdmin || !fridayRule.enabled}
                onChange24={(next) => setFridayRule((prev) => ({ ...prev, endTime: next }))}
              />
            </div>
          </div>

          {isAdmin && (
            <div className="flex justify-end pt-1">
              <Button type="submit" variant="primary" size="sm" loading={savingRules}>
                Save Weekly &amp; Half-Day Rules
              </Button>
            </div>
          )}
        </form>
      </div>

      {/* Affected Bookings & Follow-ups Panel */}
      {(affectedBookings.length > 0 || affectedFollowUps.length > 0) && (
        <div className="bg-amber-50 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-800 rounded-lg p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h4 className="font-semibold text-sm text-amber-950 dark:text-amber-100 flex items-center gap-1.5">
                <AlertTriangle className="h-4 w-4" />
                <span>Affected Bookings ও Follow-ups — {affectedTitle}</span>
              </h4>
              <p className="text-[11px] text-amber-800 dark:text-amber-300">
                কোনো Booking বা Follow-up স্বয়ংক্রিয়ভাবে Cancel করা হয়নি। এখান থেকে নির্বাচিত আইটেমগুলো পরবর্তী Working Day-তে Reschedule করুন।
              </p>
            </div>
            {canEditCases && (
              <Button
                variant="primary"
                size="sm"
                loading={rescheduling}
                onClick={handleRescheduleAffected}
              >
                Reschedule Selected
              </Button>
            )}
          </div>

          {affectedFollowUps.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold">Affected Follow-ups ({affectedFollowUps.length})</span>
                <div className="flex items-center gap-2">
                  <span className="text-[11px]">Optional Target Date (empty = next working day):</span>
                  <input
                    type="date"
                    value={rescheduleTargetDate}
                    onChange={(e) => setRescheduleTargetDate(e.target.value)}
                    className="h-8 px-2 font-mono bg-white dark:bg-neutral-950 border border-amber-300 dark:border-amber-700 rounded"
                  />
                </div>
              </div>
              <div className="divide-y divide-amber-200 dark:divide-amber-900 bg-white/80 dark:bg-neutral-900/70 rounded border border-amber-200 dark:border-amber-800">
                {affectedFollowUps.map((f) => (
                  <label key={f.followUpId} className="px-3 py-2 flex items-center justify-between gap-2 cursor-pointer">
                    <span className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={selectedFollowUpIds.includes(f.followUpId)}
                        onChange={() =>
                          setSelectedFollowUpIds((prev) =>
                            prev.includes(f.followUpId)
                              ? prev.filter((id) => id !== f.followUpId)
                              : [...prev, f.followUpId]
                          )
                        }
                        className="h-3.5 w-3.5"
                      />
                      <span className="font-mono font-semibold">{f.caseId}</span>
                      <span>{f.beneficiaryName}</span>
                      <span className="text-neutral-500">({f.notes})</span>
                    </span>
                    <span className="font-mono">{formatDateIST(f.scheduledDate)}</span>
                  </label>
                ))}
              </div>
            </div>
          )}

          {affectedBookings.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold">Affected Appointments ({affectedBookings.length})</span>
                <div className="flex items-center gap-2">
                  <span className="text-[11px]">New Appointment Date:</span>
                  <input
                    type="date"
                    value={rescheduleSlotDate}
                    onChange={(e) => setRescheduleSlotDate(e.target.value)}
                    className="h-8 px-2 font-mono bg-white dark:bg-neutral-950 border border-amber-300 dark:border-amber-700 rounded"
                  />
                </div>
              </div>
              <div className="divide-y divide-amber-200 dark:divide-amber-900 bg-white/80 dark:bg-neutral-900/70 rounded border border-amber-200 dark:border-amber-800">
                {affectedBookings.map((b) => (
                  <div key={b.appointmentId} className="px-3 py-2 flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <span className="font-mono font-semibold">{b.appointmentId}</span> · {b.customerName} ({b.mobile}) ·{' '}
                      <span className="font-mono">{b.slotLabelDisplay || formatTime12h(b.slotStartTime)}</span>
                    </div>
                    <select
                      value={bookingMoveTargets[b.appointmentId] || ''}
                      onChange={(e) =>
                        setBookingMoveTargets((prev) => ({ ...prev, [b.appointmentId]: e.target.value }))
                      }
                      className="h-8 px-2 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded font-mono"
                    >
                      <option value="">Select new slot on {formatDateIST(rescheduleSlotDate)}...</option>
                      {(rescheduleSlots?.slots || [])
                        .filter((s) => s.status === 'AVAILABLE')
                        .map((s) => (
                          <option key={s.slotStartTime} value={s.slotStartTime}>
                            {s.label}
                          </option>
                        ))}
                    </select>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Add Holiday / Shop Closure / Special Working Day */}
      {isAdmin && (
        <form
          onSubmit={handleAddHoliday}
          className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4 space-y-3"
        >
          <h3 className="font-semibold text-sm text-neutral-950 dark:text-white flex items-center gap-2">
            <Plus className="h-4 w-4 text-blue-700" />
            <span>Add Holiday / Special Shop Closure / Special Working Day</span>
          </h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <div>
              <label className="block font-medium mb-1">Date *</label>
              <input
                type="date"
                required
                value={holidayDate}
                onChange={(e) => setHolidayDate(e.target.value)}
                className="w-full h-9 px-2 font-mono bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">Title / Reason *</label>
              <input
                required
                value={holidayName}
                onChange={(e) => setHolidayName(e.target.value)}
                placeholder="e.g. Durga Puja / Local Bandh / Sunday Camp"
                className="w-full h-9 px-3 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
              />
            </div>
            <div>
              <label className="block font-medium mb-1">Category</label>
              <select
                value={holidayCategory}
                onChange={(e) => setHolidayCategory(e.target.value as AnnapurnaHolidayCategory)}
                className="w-full h-9 px-3 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
              >
                <option value="GOVERNMENT_HOLIDAY">Government Holiday</option>
                <option value="LOCAL_HOLIDAY">Local Holiday</option>
                <option value="SPECIAL_SHOP_CLOSURE">Special Shop Closure</option>
                <option value="SPECIAL_WORKING_DAY">Special Working Day (Override Off)</option>
              </select>
            </div>
            <div>
              <label className="block font-medium mb-1">Day Type</label>
              <select
                value={closureType}
                onChange={(e) => setClosureType(e.target.value as 'FULL_DAY' | 'HALF_DAY')}
                className="w-full h-9 px-3 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
              >
                <option value="FULL_DAY">Full Day</option>
                <option value="HALF_DAY">Half Day (Custom AM/PM Hours)</option>
              </select>
            </div>
          </div>

          {(holidayCategory === 'SPECIAL_WORKING_DAY' || closureType === 'HALF_DAY') && (
            <div className="flex flex-wrap items-center gap-4 pt-1">
              <AmPmTimePicker
                label="Open Start Time"
                value24={holidayStartTime}
                onChange24={setHolidayStartTime}
              />
              <AmPmTimePicker
                label="Open End Time"
                value24={holidayEndTime}
                onChange24={setHolidayEndTime}
              />
              <label className="inline-flex items-center gap-1.5 cursor-pointer mt-4">
                <input
                  type="checkbox"
                  checked={holidayTiffin}
                  onChange={(e) => setHolidayTiffin(e.target.checked)}
                  className="h-3.5 w-3.5 accent-blue-700"
                />
                <span>Include Tiffin Break</span>
              </label>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <input
              value={holidayNotes}
              onChange={(e) => setHolidayNotes(e.target.value)}
              placeholder="Optional notes..."
              className="flex-1 min-w-[200px] h-9 px-3 bg-white dark:bg-neutral-950 border border-neutral-200 dark:border-neutral-700 rounded-md"
            />
            <Button type="submit" variant="primary" size="sm" loading={savingHoliday}>
              Save Holiday / Schedule Override
            </Button>
          </div>
        </form>
      )}

      {/* Holiday & Closure History Table */}
      <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-neutral-200 dark:border-neutral-800 flex items-center justify-between gap-2">
          <h3 className="font-semibold text-sm text-neutral-950 dark:text-white flex items-center gap-2">
            <History className="h-4 w-4 text-neutral-500" />
            <span>Holiday, Shop Closure &amp; Special Working Day Log ({visibleHolidays.length})</span>
          </h3>
          <label className="inline-flex items-center gap-1.5 cursor-pointer">
            <input
              type="checkbox"
              checked={showArchivedHolidays}
              onChange={(e) => setShowArchivedHolidays(e.target.checked)}
              className="h-3.5 w-3.5"
            />
            <span>Show Archived</span>
          </label>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead className="bg-neutral-50 dark:bg-neutral-950 border-b border-neutral-200 dark:border-neutral-800 text-neutral-500">
              <tr>
                <th className="px-4 py-2.5">Date</th>
                <th className="px-4 py-2.5">Title</th>
                <th className="px-4 py-2.5">Category &amp; Mode</th>
                <th className="px-4 py-2.5">History</th>
                {isAdmin && <th className="px-4 py-2.5 text-right">Action</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800">
              {visibleHolidays.length === 0 ? (
                <tr>
                  <td colSpan={isAdmin ? 5 : 4} className="px-4 py-6 text-center text-neutral-500">
                    No holidays or special closures recorded yet.
                  </td>
                </tr>
              ) : (
                visibleHolidays.map((h) => (
                  <tr key={h.holidayId} className={!h.active ? 'opacity-60' : ''}>
                    <td className="px-4 py-2.5 font-mono font-semibold">{formatDateIST(h.date)}</td>
                    <td className="px-4 py-2.5">
                      <div className="font-semibold">{h.name}</div>
                      {h.notes && <div className="text-[11px] text-neutral-500">{h.notes}</div>}
                    </td>
                    <td className="px-4 py-2.5">
                      <span className="font-mono">{h.category}</span> · {h.closureType}
                      {h.startTime && h.endTime && (
                        <div className="text-[11px] font-mono text-neutral-500">
                          {formatTime12h(h.startTime)} – {formatTime12h(h.endTime)}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-[11px] text-neutral-500">
                      {(h.history || []).map((ev, i) => (
                        <div key={i}>
                          {ev.action} by {ev.actorUserId} ({formatDateIST(ev.timestamp)})
                        </div>
                      ))}
                    </td>
                    {isAdmin && (
                      <td className="px-4 py-2.5 text-right">
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => void handleToggleHolidayArchive(h)}
                          icon={h.active ? undefined : <RotateCcw className="h-3 w-3" />}
                        >
                          {h.active ? 'Archive' : 'Restore'}
                        </Button>
                      </td>
                    )}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
