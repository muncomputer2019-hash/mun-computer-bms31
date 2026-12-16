import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Lock, Pencil, Printer, RefreshCw, Save } from 'lucide-react';
import {
  CashDenominationBreakdown,
  DailyCashClosingRecord,
  UserProfile,
} from '../../modules/types';
import { erpApi } from '../../services/erpApi';
import { saveDailyCashToFirestore } from '../../services/erpFirestore';
import { extractFriendlyErrorMessage } from '../../services/firebase';
import { useCompanyBranding } from '../../services/companyBranding';
import { PrintDocumentFooter, PrintDocumentHeader } from '../../components/PrintLayout';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { StatusText } from '../../components/StatusText';
import { formatCurrency } from '../../services/apiClient';
import { formatAmountInWordsINR, formatDateIST, getTodayIsoIST } from '../../services/formatters';

type SectionKey =
  | 'COUNTER-2_OPENING'
  | 'COUNTER-2_CLOSING'
  | 'COUNTER-1_OPENING'
  | 'COUNTER-1_CLOSING';

interface CounterStatusPayload {
  counterCode: 'COUNTER-1' | 'COUNTER-2';
  date: string;
  previousApprovedClosing: number | null;
  openingRecord: DailyCashClosingRecord | null;
  closingRecord: DailyCashClosingRecord | null;
  openingSaved: boolean;
  closingSaved: boolean;
  openingCash: number;
  expectedClosing: number;
  breakdown: Record<string, number>;
}

interface DailyCashStatusPayload {
  date: string;
  counters: {
    'COUNTER-2': CounterStatusPayload;
    'COUNTER-1': CounterStatusPayload;
  };
  grandSummary: {
    shopOpening: number;
    shopClosing: number;
    kioskOpening: number;
    kioskClosing: number;
    grandOpeningTotal: number;
    grandClosingTotal: number;
    grandTotal: number;
  };
}

const EMPTY_DENOM: CashDenominationBreakdown = {
  n500: 0,
  n200: 0,
  n100: 0,
  n50: 0,
  n20: 0,
  n10: 0,
  coins: 0,
};

const round2 = (n: number): number => Math.round((Number(n) || 0) * 100) / 100;

function computeDenomTotal(d: CashDenominationBreakdown): number {
  return round2(
    d.n500 * 500 +
      d.n200 * 200 +
      d.n100 * 100 +
      d.n50 * 50 +
      d.n20 * 20 +
      d.n10 * 10 +
      Number(d.coins || 0)
  );
}

function decomposeAmountToDenominations(amount: number): CashDenominationBreakdown {
  let rem = Math.max(0, round2(amount));
  const n500 = Math.floor(rem / 500);
  rem = round2(rem - n500 * 500);
  const n200 = Math.floor(rem / 200);
  rem = round2(rem - n200 * 200);
  const n100 = Math.floor(rem / 100);
  rem = round2(rem - n100 * 100);
  const n50 = Math.floor(rem / 50);
  rem = round2(rem - n50 * 50);
  const n20 = Math.floor(rem / 20);
  rem = round2(rem - n20 * 20);
  const n10 = Math.floor(rem / 10);
  rem = round2(rem - n10 * 10);
  return { n500, n200, n100, n50, n20, n10, coins: rem };
}

const NOTE_FIELDS: Array<{ key: keyof Omit<CashDenominationBreakdown, 'coins'>; label: string; value: number }> = [
  { key: 'n500', label: '₹500', value: 500 },
  { key: 'n200', label: '₹200', value: 200 },
  { key: 'n100', label: '₹100', value: 100 },
  { key: 'n50', label: '₹50', value: 50 },
  { key: 'n20', label: '₹20', value: 20 },
  { key: 'n10', label: '₹10', value: 10 },
];

const SECTIONS_META: Array<{
  key: SectionKey;
  counterCode: 'COUNTER-2' | 'COUNTER-1';
  entryType: 'OPENING' | 'CLOSING';
  title: string;
  subtitle: string;
}> = [
  {
    key: 'COUNTER-2_OPENING',
    counterCode: 'COUNTER-2',
    entryType: 'OPENING',
    title: 'COUNTER-2 (Shop) — Opening Cash (দিন শুরু)',
    subtitle: 'Shop Cash Drawer (GL 1001) · Prefilled from yesterday’s approved closing',
  },
  {
    key: 'COUNTER-2_CLOSING',
    counterCode: 'COUNTER-2',
    entryType: 'CLOSING',
    title: 'COUNTER-2 (Shop) — Closing Cash (দিন শেষ)',
    subtitle: 'Expected = Opening + Cash Payments + Cash Income − Approved Cash Expenses − Cash Refunds ± Cash Transfers',
  },
  {
    key: 'COUNTER-1_OPENING',
    counterCode: 'COUNTER-1',
    entryType: 'OPENING',
    title: 'COUNTER-1 (Kiosk Banking) — Opening Cash (দিন শুরু)',
    subtitle: 'PNB CSP Isolated Desk · Prefilled from yesterday’s approved Kiosk closing',
  },
  {
    key: 'COUNTER-1_CLOSING',
    counterCode: 'COUNTER-1',
    entryType: 'CLOSING',
    title: 'COUNTER-1 (Kiosk Banking) — Closing Cash (দিন শেষ)',
    subtitle: 'Expected = Opening + (Customer Deposit + Bank Settlement + DMT) − (Withdrawal + AEPS Cash Out)',
  },
];

export const CashbookDailyCounting: React.FC<{
  currentUser: UserProfile;
  dailyCashClosings: DailyCashClosingRecord[];
  onRefreshFinance?: () => void;
  onShowToast: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}> = ({ currentUser, dailyCashClosings, onRefreshFinance, onShowToast }) => {
  const todayIst = getTodayIsoIST();
  const [summaryDate, setSummaryDate] = useState<string>(todayIst);
  const [sectionDates, setSectionDates] = useState<Record<SectionKey, string>>({
    'COUNTER-2_OPENING': todayIst,
    'COUNTER-2_CLOSING': todayIst,
    'COUNTER-1_OPENING': todayIst,
    'COUNTER-1_CLOSING': todayIst,
  });
  const [statusByDate, setStatusByDate] = useState<Record<string, DailyCashStatusPayload>>({});
  const [loadingStatus, setLoadingStatus] = useState<boolean>(true);
  const [denomForms, setDenomForms] = useState<Record<SectionKey, CashDenominationBreakdown>>({
    'COUNTER-2_OPENING': { ...EMPTY_DENOM },
    'COUNTER-2_CLOSING': { ...EMPTY_DENOM },
    'COUNTER-1_OPENING': { ...EMPTY_DENOM },
    'COUNTER-1_CLOSING': { ...EMPTY_DENOM },
  });
  const [reasons, setReasons] = useState<Record<SectionKey, string>>({
    'COUNTER-2_OPENING': '',
    'COUNTER-2_CLOSING': '',
    'COUNTER-1_OPENING': '',
    'COUNTER-1_CLOSING': '',
  });
  const [prefilledKeys, setPrefilledKeys] = useState<Record<string, boolean>>({});
  const [savingKey, setSavingKey] = useState<SectionKey | null>(null);
  const [approvingCode, setApprovingCode] = useState<string | null>(null);

  const [editingRecord, setEditingRecord] = useState<DailyCashClosingRecord | null>(null);
  const [editDenom, setEditDenom] = useState<CashDenominationBreakdown>({ ...EMPTY_DENOM });
  const [editReason, setEditReason] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  const [printSlipData, setPrintSlipData] = useState<{
    meta: (typeof SECTIONS_META)[number];
    date: string;
    record: DailyCashClosingRecord | null;
    denom: CashDenominationBreakdown;
    countedTotal: number;
    expectedCash: number | null;
    difference: number | null;
    statusLabel: string;
    reasonText: string;
  } | null>(null);

  const { companyProfile, printSettings } = useCompanyBranding();

  const isAuditor = currentUser.role === 'AUDITOR';
  const canEditLocked =
    !isAuditor &&
    (currentUser.role === 'ADMIN' ||
      currentUser.role === 'MANAGER' ||
      Boolean(currentUser.permissions?.['daily_cash.APPROVE']));
  const canApproveVariance =
    !isAuditor &&
    (currentUser.role === 'ADMIN' || Boolean(currentUser.permissions?.['daily_cash.APPROVE']));
  const canSubmitCash = !isAuditor;

  const fetchDateStatus = useCallback(
    async (dateStr: string) => {
      try {
        const res = await erpApi.getDailyCashStatus(dateStr);
        setStatusByDate((prev) => ({ ...prev, [dateStr]: res.data }));
        return res.data;
      } catch (err) {
        onShowToast('error', 'Cashbook Status Load Failed', extractFriendlyErrorMessage(err));
        return null;
      }
    },
    [onShowToast]
  );

  const loadAllActiveStatuses = useCallback(async () => {
    setLoadingStatus(true);
    const uniqueDates = Array.from(
      new Set([summaryDate, ...Object.values(sectionDates)])
    ).filter(Boolean);
    await Promise.all(uniqueDates.map((d) => fetchDateStatus(d)));
    setLoadingStatus(false);
  }, [summaryDate, sectionDates, fetchDateStatus]);

  useEffect(() => {
    void loadAllActiveStatuses();
  }, [loadAllActiveStatuses]);

  // Prefill Opening denominations from previous day's Approved Closing (once per counter+date while unsaved)
  useEffect(() => {
    for (const counterCode of ['COUNTER-2', 'COUNTER-1'] as const) {
      const sKey: SectionKey = `${counterCode}_OPENING`;
      const d = sectionDates[sKey];
      const info = statusByDate[d]?.counters?.[counterCode];
      if (!info) continue;
      if (info.openingRecord) continue;
      const cacheToken = `${sKey}:${d}`;
      if (prefilledKeys[cacheToken]) continue;
      if (info.previousApprovedClosing !== null && info.previousApprovedClosing > 0) {
        setDenomForms((prev) => ({
          ...prev,
          [sKey]: decomposeAmountToDenominations(info.previousApprovedClosing!),
        }));
      }
      setPrefilledKeys((prev) => ({ ...prev, [cacheToken]: true }));
    }
  }, [statusByDate, sectionDates, prefilledKeys]);

  const summaryStatus = statusByDate[summaryDate];

  const handleSummaryDateChange = (nextDate: string) => {
    setSummaryDate(nextDate);
    setSectionDates({
      'COUNTER-2_OPENING': nextDate,
      'COUNTER-2_CLOSING': nextDate,
      'COUNTER-1_OPENING': nextDate,
      'COUNTER-1_CLOSING': nextDate,
    });
  };

  const handleSaveSection = async (meta: (typeof SECTIONS_META)[number]) => {
    const sDate = sectionDates[meta.key];
    const counterStatus = statusByDate[sDate]?.counters?.[meta.counterCode];
    const denom = denomForms[meta.key];
    const reason = reasons[meta.key].trim();

    if (meta.entryType === 'CLOSING' && !counterStatus?.openingSaved) {
      onShowToast(
        'error',
        'Opening Required First',
        `Save ${meta.counterCode} Opening Cash for ${formatDateIST(sDate)} before Saving Closing Cash.`
      );
      return;
    }

    const counted = computeDenomTotal(denom);
    const expectedRef =
      meta.entryType === 'OPENING'
        ? counterStatus?.previousApprovedClosing ?? null
        : counterStatus?.expectedClosing ?? 0;
    const diff = expectedRef !== null ? round2(counted - expectedRef) : 0;

    if (expectedRef !== null && diff !== 0 && reason.length < 3) {
      onShowToast(
        'error',
        'Difference Reason Required',
        `Difference of ${formatCurrency(diff)} requires a clear explanation.`
      );
      return;
    }

    setSavingKey(meta.key);
    try {
      const res = await erpApi.saveDailyCashCount({
        entryType: meta.entryType,
        counterCode: meta.counterCode,
        closingDate: sDate,
        denominationBreakdown: denom,
        differenceReason: reason || undefined,
      });
      await saveDailyCashToFirestore(res.data);
      setReasons((prev) => ({ ...prev, [meta.key]: '' }));
      await fetchDateStatus(sDate);
      onRefreshFinance?.();
      onShowToast(
        'success',
        `${meta.counterCode} ${meta.entryType === 'OPENING' ? 'Opening' : 'Closing'} Saved`,
        `${res.data.closingCode} · ${res.data.approvalStatus}`
      );
    } catch (err) {
      onShowToast('error', 'Save Failed', extractFriendlyErrorMessage(err));
    } finally {
      setSavingKey(null);
    }
  };

  const openEditModal = (record: DailyCashClosingRecord) => {
    setEditingRecord(record);
    setEditDenom(
      record.denominationBreakdown
        ? { ...record.denominationBreakdown }
        : decomposeAmountToDenominations(record.actualCashCount)
    );
    setEditReason('');
  };

  return (
    <div className="space-y-5">
      {/* Top Summary Bar */}
      <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-neutral-200 dark:border-neutral-800 pb-3">
          <div>
            <h3 className="text-sm font-bold text-neutral-950 dark:text-white">
              Daily Cash Counting (4-Section Denomination Register)
            </h3>
            <p className="text-xs text-neutral-500 mt-0.5">
              Separate Opening &amp; Closing Cash Counting for COUNTER-2 (Shop) and COUNTER-1 (Kiosk Banking).
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <label className="font-medium text-neutral-600 dark:text-neutral-300">Summary Date (IST):</label>
            <input
              type="date"
              value={summaryDate}
              onChange={(e) => handleSummaryDateChange(e.target.value)}
              className="h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded font-mono bg-white dark:bg-neutral-950"
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              loading={loadingStatus}
              icon={<RefreshCw className="h-3.5 w-3.5" />}
              onClick={() => void loadAllActiveStatuses()}
            >
              Refresh
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
          <div className="p-3 rounded border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950 space-y-1">
            <div className="font-semibold text-neutral-700 dark:text-neutral-200">
              COUNTER-2 (Shop · GL 1001)
            </div>
            <div className="flex justify-between font-mono">
              <span className="text-neutral-500">Opening:</span>
              <span className="font-bold">
                {formatCurrency(summaryStatus?.grandSummary.shopOpening ?? 0)}
              </span>
            </div>
            <div className="flex justify-between font-mono">
              <span className="text-neutral-500">Closing:</span>
              <span className="font-bold">
                {formatCurrency(summaryStatus?.grandSummary.shopClosing ?? 0)}
              </span>
            </div>
            <div className="text-[11px] text-neutral-500 flex items-center justify-between pt-1">
              <span>Status:</span>
              <StatusText
                status={
                  summaryStatus?.counters['COUNTER-2'].closingRecord?.approvalStatus ??
                  summaryStatus?.counters['COUNTER-2'].openingRecord?.approvalStatus ??
                  'Pending'
                }
              />
            </div>
          </div>

          <div className="p-3 rounded border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950 space-y-1">
            <div className="font-semibold text-neutral-700 dark:text-neutral-200">
              COUNTER-1 (Kiosk Banking · PNB CSP)
            </div>
            <div className="flex justify-between font-mono">
              <span className="text-neutral-500">Opening:</span>
              <span className="font-bold">
                {formatCurrency(summaryStatus?.grandSummary.kioskOpening ?? 0)}
              </span>
            </div>
            <div className="flex justify-between font-mono">
              <span className="text-neutral-500">Closing:</span>
              <span className="font-bold">
                {formatCurrency(summaryStatus?.grandSummary.kioskClosing ?? 0)}
              </span>
            </div>
            <div className="text-[11px] text-neutral-500 flex items-center justify-between pt-1">
              <span>Status:</span>
              <StatusText
                status={
                  summaryStatus?.counters['COUNTER-1'].closingRecord?.approvalStatus ??
                  summaryStatus?.counters['COUNTER-1'].openingRecord?.approvalStatus ??
                  'Pending'
                }
              />
            </div>
          </div>

          <div className="p-3 rounded border border-neutral-900 dark:border-neutral-700 bg-neutral-950 text-white space-y-1">
            <div className="text-[11px] uppercase tracking-wider text-neutral-300 font-semibold">
              Grand Total (Shop + Kiosk · {formatDateIST(summaryDate)})
            </div>
            <div className="text-xl font-bold font-mono tabular-nums">
              {formatCurrency(summaryStatus?.grandSummary.grandTotal ?? 0)}
            </div>
            <div className="text-[11px] text-neutral-300">
              {formatAmountInWordsINR(summaryStatus?.grandSummary.grandTotal ?? 0)}
            </div>
          </div>
        </div>
      </div>

      {/* 4 Separate Counting Sections */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
        {SECTIONS_META.map((meta) => {
          const sDate = sectionDates[meta.key];
          const cStatus = statusByDate[sDate]?.counters?.[meta.counterCode];
          const existingRecord =
            meta.entryType === 'OPENING'
              ? cStatus?.openingRecord ?? null
              : cStatus?.closingRecord ?? null;
          const isSaved = Boolean(existingRecord);
          const denom = existingRecord?.denominationBreakdown
            ? existingRecord.denominationBreakdown
            : denomForms[meta.key];
          const liveTotal = existingRecord
            ? round2(existingRecord.actualCashCount)
            : computeDenomTotal(denom);

          const openingSavedForClosing = meta.entryType === 'CLOSING' ? Boolean(cStatus?.openingSaved) : true;
          const expectedValue =
            meta.entryType === 'OPENING'
              ? cStatus?.previousApprovedClosing ?? null
              : cStatus?.expectedClosing ?? 0;

          const difference = existingRecord
            ? round2(existingRecord.cashDifference)
            : expectedValue !== null
              ? round2(liveTotal - expectedValue)
              : 0;

          const needsReason =
            !isSaved &&
            expectedValue !== null &&
            difference !== 0;

          const displayStatus = existingRecord ? existingRecord.approvalStatus : 'Pending';

          return (
            <div
              key={meta.key}
              className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg p-4 space-y-3 text-xs"
            >
              <div className="flex flex-wrap items-start justify-between gap-2 border-b border-neutral-200 dark:border-neutral-800 pb-3">
                <div>
                  <div className="font-bold text-sm text-neutral-950 dark:text-white flex items-center gap-1.5">
                    {existingRecord?.isLocked && <Lock className="h-3.5 w-3.5 text-neutral-500" />}
                    <span>{meta.title}</span>
                  </div>
                  <p className="text-[11px] text-neutral-500 mt-0.5">{meta.subtitle}</p>
                </div>
                <div className="flex items-center gap-2">
                  <StatusText status={displayStatus} />
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    icon={<Printer className="h-3 w-3" />}
                    onClick={() =>
                      setPrintSlipData({
                        meta,
                        date: sDate,
                        record: existingRecord,
                        denom,
                        countedTotal: liveTotal,
                        expectedCash: expectedValue,
                        difference: expectedValue !== null ? difference : null,
                        statusLabel: displayStatus,
                        reasonText: existingRecord?.differenceReason || reasons[meta.key] || 'Balanced',
                      })
                    }
                  >
                    Print Slip
                  </Button>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <label className="font-medium text-neutral-600 dark:text-neutral-300">Date (IST):</label>
                  <input
                    type="date"
                    value={sDate}
                    onChange={(e) => {
                      const nextD = e.target.value;
                      setSectionDates((prev) => ({ ...prev, [meta.key]: nextD }));
                    }}
                    className="h-8 px-2.5 border border-neutral-300 dark:border-neutral-700 rounded font-mono bg-white dark:bg-neutral-950"
                  />
                </div>
                {existingRecord && (
                  <div className="font-mono text-[11px] text-neutral-500">
                    Code: <strong className="text-neutral-900 dark:text-white">{existingRecord.closingCode}</strong> · By {existingRecord.submittedBy}
                  </div>
                )}
              </div>

              {meta.entryType === 'OPENING' && (
                <div className="p-2.5 rounded border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950 flex flex-wrap items-center justify-between gap-2">
                  <span className="text-neutral-600 dark:text-neutral-300">
                    Yesterday’s Approved Closing ({meta.counterCode}):
                  </span>
                  <span className="font-mono font-bold">
                    {cStatus?.previousApprovedClosing !== null && cStatus?.previousApprovedClosing !== undefined
                      ? formatCurrency(cStatus.previousApprovedClosing)
                      : 'No prior approved closing (₹0.00)'}
                  </span>
                </div>
              )}

              {meta.entryType === 'CLOSING' && (
                <div className="p-2.5 rounded border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950 space-y-1">
                  {meta.counterCode === 'COUNTER-2' ? (
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-3 gap-y-1 font-mono text-[11px]">
                      <span>Opening: {formatCurrency(cStatus?.openingCash ?? 0)}</span>
                      <span className="text-emerald-700 dark:text-emerald-400">
                        + Cash Pay: {formatCurrency(cStatus?.breakdown.cashPayments ?? 0)}
                      </span>
                      <span className="text-emerald-700 dark:text-emerald-400">
                        + Cash Inc: {formatCurrency(cStatus?.breakdown.cashIncome ?? 0)}
                      </span>
                      <span className="text-red-600 dark:text-red-400">
                        − Cash Exp: {formatCurrency(cStatus?.breakdown.cashExpenses ?? 0)}
                      </span>
                      <span className="text-red-600 dark:text-red-400">
                        − Cash Ref: {formatCurrency(cStatus?.breakdown.cashRefunds ?? 0)}
                      </span>
                      <span>
                        ± Transfers: {formatCurrency(cStatus?.breakdown.cashTransfersNet ?? 0)}
                      </span>
                    </div>
                  ) : (
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-3 gap-y-1 font-mono text-[11px]">
                      <span>Opening: {formatCurrency(cStatus?.openingCash ?? 0)}</span>
                      <span className="text-emerald-700 dark:text-emerald-400">
                        + Deposit: {formatCurrency(cStatus?.breakdown.deposits ?? 0)}
                      </span>
                      <span className="text-emerald-700 dark:text-emerald-400">
                        + Settlement: {formatCurrency(cStatus?.breakdown.settlements ?? 0)}
                      </span>
                      <span className="text-emerald-700 dark:text-emerald-400">
                        + DMT: {formatCurrency(cStatus?.breakdown.dmt ?? 0)}
                      </span>
                      <span className="text-red-600 dark:text-red-400">
                        − Withdraw: {formatCurrency(cStatus?.breakdown.withdrawals ?? 0)}
                      </span>
                      <span className="text-red-600 dark:text-red-400">
                        − AEPS: {formatCurrency(cStatus?.breakdown.aeps ?? 0)}
                      </span>
                    </div>
                  )}
                  {!openingSavedForClosing && (
                    <div className="pt-1 text-amber-700 dark:text-amber-400 font-medium">
                      Opening Cash must be saved first for {meta.counterCode} ({formatDateIST(sDate)}) before Saving Closing Cash.
                    </div>
                  )}
                </div>
              )}

              {/* Denomination Table */}
              <div className="border border-neutral-200 dark:border-neutral-800 rounded overflow-hidden">
                <table className="w-full text-xs">
                  <thead className="bg-neutral-50 dark:bg-neutral-950 border-b border-neutral-200 dark:border-neutral-800 text-[11px]">
                    <tr>
                      <th className="py-1.5 px-2.5 text-left">Denomination</th>
                      <th className="py-1.5 px-2.5 text-left">Qty / Value</th>
                      <th className="py-1.5 px-2.5 text-right">Amount (₹)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800 font-mono">
                    {NOTE_FIELDS.map((nf) => {
                      const qty = Number(denom[nf.key] || 0);
                      const lineTotal = round2(qty * nf.value);
                      return (
                        <tr key={nf.key}>
                          <td className="py-1 px-2.5 font-semibold">{nf.label}</td>
                          <td className="py-1 px-2.5">
                            <input
                              type="number"
                              min={0}
                              step={1}
                              disabled={isSaved || !canSubmitCash}
                              value={qty === 0 ? '' : qty}
                              placeholder="0"
                              onChange={(e) => {
                                const nextQty = Math.max(0, Math.floor(Number(e.target.value) || 0));
                                setDenomForms((prev) => ({
                                  ...prev,
                                  [meta.key]: { ...prev[meta.key], [nf.key]: nextQty },
                                }));
                              }}
                              className="w-24 h-7 px-2 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950 disabled:opacity-60"
                            />
                          </td>
                          <td className="py-1 px-2.5 text-right">{formatCurrency(lineTotal)}</td>
                        </tr>
                      );
                    })}
                    <tr>
                      <td className="py-1 px-2.5 font-semibold">Coins (₹)</td>
                      <td className="py-1 px-2.5">
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          disabled={isSaved || !canSubmitCash}
                          value={denom.coins === 0 ? '' : denom.coins}
                          placeholder="0"
                          onChange={(e) => {
                            const nextCoins = Math.max(0, round2(Number(e.target.value) || 0));
                            setDenomForms((prev) => ({
                              ...prev,
                              [meta.key]: { ...prev[meta.key], coins: nextCoins },
                            }));
                          }}
                          className="w-24 h-7 px-2 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950 disabled:opacity-60"
                        />
                      </td>
                      <td className="py-1 px-2.5 text-right">{formatCurrency(denom.coins || 0)}</td>
                    </tr>
                  </tbody>
                </table>
              </div>

              {/* Counted Total + Expected + Difference (Number & English Words) */}
              <div className="space-y-2">
                <div className="p-2.5 rounded border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold">Counted Cash Total</span>
                    <span className="text-base font-bold font-mono tabular-nums">{formatCurrency(liveTotal)}</span>
                  </div>
                  <div className="text-[11px] text-neutral-600 dark:text-neutral-300 mt-0.5">
                    {formatAmountInWordsINR(liveTotal)}
                  </div>
                </div>

                {meta.entryType === 'CLOSING' && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <div className="p-2.5 rounded border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950">
                      <div className="flex items-center justify-between">
                        <span className="font-semibold">Expected Cash (Auto)</span>
                        <span className="font-bold font-mono tabular-nums">
                          {formatCurrency(expectedValue ?? 0)}
                        </span>
                      </div>
                      <div className="text-[11px] text-neutral-500 mt-0.5">
                        {formatAmountInWordsINR(expectedValue ?? 0)}
                      </div>
                    </div>
                    <div
                      className={`p-2.5 rounded border ${
                        difference === 0
                          ? 'border-emerald-200 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-300'
                          : 'border-amber-300 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-300'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-semibold">Difference (Counted − Expected)</span>
                        <span className="font-bold font-mono tabular-nums">
                          {difference < 0 ? `-${formatCurrency(Math.abs(difference))}` : formatCurrency(difference)}
                        </span>
                      </div>
                      <div className="text-[11px] mt-0.5">
                        {difference === 0
                          ? 'Balanced (Zero Rupees Only)'
                          : `${difference < 0 ? 'Shortage: ' : 'Excess: '}${formatAmountInWordsINR(Math.abs(difference))}`}
                      </div>
                    </div>
                  </div>
                )}

                {meta.entryType === 'OPENING' && expectedValue !== null && difference !== 0 && (
                  <div className="p-2.5 rounded border border-amber-300 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-300">
                    <div className="flex items-center justify-between font-mono font-bold">
                      <span>Difference vs Yesterday’s Approved Closing</span>
                      <span>
                        {difference < 0 ? `-${formatCurrency(Math.abs(difference))}` : formatCurrency(difference)}
                      </span>
                    </div>
                    <div className="text-[11px] mt-0.5">
                      {formatAmountInWordsINR(Math.abs(difference))}
                    </div>
                  </div>
                )}
              </div>

              {needsReason && (
                <div>
                  <label className="block font-medium mb-1 text-amber-800 dark:text-amber-300">
                    Mandatory Difference Reason *
                  </label>
                  <input
                    required
                    value={reasons[meta.key]}
                    onChange={(e) => setReasons((prev) => ({ ...prev, [meta.key]: e.target.value }))}
                    placeholder="Explain cash shortage / excess before saving..."
                    className="w-full h-9 px-3 border border-amber-300 dark:border-amber-800 rounded bg-white dark:bg-neutral-950"
                  />
                </div>
              )}

              {existingRecord && existingRecord.differenceReason && existingRecord.cashDifference !== 0 && (
                <div className="text-[11px] text-neutral-600 dark:text-neutral-300">
                  Difference Reason: <strong>{existingRecord.differenceReason}</strong>
                </div>
              )}
              {existingRecord?.editedBy && (
                <div className="text-[11px] text-blue-700 dark:text-blue-400">
                  Edited by {existingRecord.editedBy} on {formatDateIST(String(existingRecord.editedAt || '').slice(0, 10))}
                  {existingRecord.editReason ? ` · Reason: ${existingRecord.editReason}` : ''}
                </div>
              )}

              {/* Actions Footer */}
              <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-neutral-100 dark:border-neutral-800">
                {!isSaved && canSubmitCash && (
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    loading={savingKey === meta.key}
                    disabled={
                      Boolean(savingKey) || (meta.entryType === 'CLOSING' && !openingSavedForClosing)
                    }
                    icon={<Save className="h-3.5 w-3.5" />}
                    onClick={() => void handleSaveSection(meta)}
                  >
                    {meta.entryType === 'OPENING' ? 'Save & Lock Opening Cash' : 'Save Closing Cash'}
                  </Button>
                )}

                {existingRecord &&
                  canApproveVariance &&
                  existingRecord.approvalStatus === 'Pending Admin Approval' && (
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      loading={approvingCode === existingRecord.closingCode}
                      disabled={Boolean(approvingCode)}
                      icon={<CheckCircle2 className="h-3.5 w-3.5" />}
                      onClick={async () => {
                        setApprovingCode(existingRecord.closingCode);
                        try {
                          const res = await erpApi.approveDailyCashCount(existingRecord.closingCode);
                          await saveDailyCashToFirestore(res.data);
                          await fetchDateStatus(sDate);
                          onRefreshFinance?.();
                          onShowToast('success', 'Cash Variance Approved', existingRecord.closingCode);
                        } catch (err) {
                          onShowToast('error', 'Approval Failed', extractFriendlyErrorMessage(err));
                        } finally {
                          setApprovingCode(null);
                        }
                      }}
                    >
                      Approve Variance
                    </Button>
                  )}

                {existingRecord && canEditLocked && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    icon={<Pencil className="h-3 w-3" />}
                    onClick={() => openEditModal(existingRecord)}
                  >
                    Admin/Manager Edit
                  </Button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Audit History */}
      {dailyCashClosings.length > 0 && (
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg overflow-hidden text-xs">
          <div className="px-4 py-3 border-b border-neutral-200 dark:border-neutral-800 font-semibold">
            Daily Cash Counting History &amp; Audit Trail ({dailyCashClosings.length})
          </div>
          <div className="divide-y divide-neutral-100 dark:divide-neutral-800">
            {dailyCashClosings.slice(0, 20).map((c) => (
              <div key={c.closingCode} className="p-3 sm:p-4 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="font-mono font-bold flex flex-wrap items-center gap-2">
                    <span>{c.closingCode}</span>
                    <span>· {c.counterCode}</span>
                    {c.entryType && <span>· {c.entryType}</span>}
                    <span>· {formatDateIST(c.closingDate)}</span>
                    <StatusText status={c.approvalStatus} />
                  </div>
                  <div className="text-[11px] text-neutral-500 mt-0.5">
                    Expected {formatCurrency(c.expectedCash)} · Counted {formatCurrency(c.actualCashCount)} · Diff {formatCurrency(c.cashDifference)} · By {c.submittedBy}
                    {c.editReason ? ` · Edit reason: ${c.editReason}` : ''}
                  </div>
                </div>
                <div className="font-mono font-bold text-sm">{formatCurrency(c.actualCashCount)}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Admin / Manager Edit Locked Cash Entry Modal */}
      <Modal
        isOpen={Boolean(editingRecord)}
        onClose={() => setEditingRecord(null)}
        title={
          editingRecord
            ? `Edit Locked Cash Record · ${editingRecord.closingCode} (${editingRecord.counterCode})`
            : 'Edit Locked Cash Record'
        }
        description="Only Admin or Manager can edit locked Daily Cash Counting entries. All changes require a mandatory reason and are written to the security audit log."
        maxWidthClass="max-w-xl"
      >
        {editingRecord && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (editReason.trim().length < 3) {
                onShowToast('error', 'Audit Reason Required', 'Enter at least 3 characters.');
                return;
              }
              setSavingEdit(true);
              try {
                const res = await erpApi.editDailyCashCount(editingRecord.closingCode, {
                  denominationBreakdown: editDenom,
                  editReason: editReason.trim(),
                  differenceReason: editReason.trim(),
                });
                await saveDailyCashToFirestore(res.data);
                await loadAllActiveStatuses();
                onRefreshFinance?.();
                setEditingRecord(null);
                onShowToast('success', 'Locked Record Updated & Audited', res.data.closingCode);
              } catch (err) {
                onShowToast('error', 'Edit Failed', extractFriendlyErrorMessage(err));
              } finally {
                setSavingEdit(false);
              }
            }}
            className="space-y-3 text-xs"
          >
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 font-mono">
              {NOTE_FIELDS.map((nf) => (
                <div key={nf.key}>
                  <label className="block text-[11px] text-neutral-500 mb-1">{nf.label}</label>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    value={editDenom[nf.key]}
                    onChange={(e) =>
                      setEditDenom((prev) => ({
                        ...prev,
                        [nf.key]: Math.max(0, Math.floor(Number(e.target.value) || 0)),
                      }))
                    }
                    className="w-full h-8 px-2 border rounded bg-white dark:bg-neutral-950"
                  />
                </div>
              ))}
              <div>
                <label className="block text-[11px] text-neutral-500 mb-1">Coins (₹)</label>
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  value={editDenom.coins}
                  onChange={(e) =>
                    setEditDenom((prev) => ({
                      ...prev,
                      coins: Math.max(0, round2(Number(e.target.value) || 0)),
                    }))
                  }
                  className="w-full h-8 px-2 border rounded bg-white dark:bg-neutral-950"
                />
              </div>
            </div>

            <div className="p-2.5 rounded border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950 font-mono">
              Updated Total: <strong>{formatCurrency(computeDenomTotal(editDenom))}</strong>
              <div className="text-[11px] font-sans text-neutral-500 mt-0.5">
                {formatAmountInWordsINR(computeDenomTotal(editDenom))}
              </div>
            </div>

            <div>
              <label className="block font-medium mb-1">Mandatory Audit Edit Reason *</label>
              <input
                required
                minLength={3}
                value={editReason}
                onChange={(e) => setEditReason(e.target.value)}
                placeholder="Reason for modifying locked cash record..."
                className="w-full h-9 px-3 border rounded bg-white dark:bg-neutral-950"
              />
            </div>

            <div className="flex justify-end gap-2">
              <Button type="button" size="sm" variant="outline" onClick={() => setEditingRecord(null)}>
                Cancel
              </Button>
              <Button type="submit" size="sm" variant="primary" loading={savingEdit}>
                Save Audited Edit
              </Button>
            </div>
          </form>
        )}
      </Modal>

      {/* Per-Section Cash Counting Slip Print Modal */}
      <Modal
        isOpen={Boolean(printSlipData)}
        onClose={() => setPrintSlipData(null)}
        title={printSlipData ? `Print Cash Counting Slip · ${printSlipData.meta.counterCode}` : 'Print Slip'}
        maxWidthClass="max-w-3xl"
      >
        {printSlipData && (
          <div className="space-y-4">
            <div className="flex justify-end no-print">
              <Button size="sm" variant="primary" icon={<Printer className="h-3.5 w-3.5" />} onClick={() => window.print()}>
                Print Cash Slip
              </Button>
            </div>
            <div className="mun-print-sheet p-6 border-2 border-neutral-950 rounded bg-white text-neutral-950 text-xs space-y-3">
              <PrintDocumentHeader
                company={companyProfile}
                documentTitle={`DAILY CASH COUNTING SLIP · ${printSlipData.meta.entryType}`}
                documentSubtitle={printSlipData.meta.title}
                referenceNo={printSlipData.record?.closingCode || 'DRAFT-COUNT'}
                secondaryRefLabel={`Counter: ${printSlipData.meta.counterCode}`}
                dateValue={printSlipData.date}
                includeLogo={printSettings.includeLogo}
              />

              <div className="grid grid-cols-2 gap-2 bg-neutral-50 border border-neutral-200 rounded p-2.5">
                <div>
                  <div>Counter: <strong className="font-mono">{printSlipData.meta.counterCode}</strong></div>
                  <div>Entry Type: <strong>{printSlipData.meta.entryType}</strong></div>
                </div>
                <div className="text-right">
                  <div>Date: <strong className="font-mono">{formatDateIST(printSlipData.date)}</strong></div>
                  <div>Status: <strong>{printSlipData.statusLabel}</strong></div>
                </div>
              </div>

              <table className="w-full border-collapse border border-neutral-300 text-xs font-mono">
                <thead>
                  <tr className="bg-neutral-100 border-b border-neutral-300">
                    <th className="py-1.5 px-3 text-left">Denomination</th>
                    <th className="py-1.5 px-3 text-right">Count</th>
                    <th className="py-1.5 px-3 text-right">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-200">
                  {NOTE_FIELDS.map((nf) => (
                    <tr key={nf.key}>
                      <td className="py-1 px-3">{nf.label}</td>
                      <td className="py-1 px-3 text-right">{printSlipData.denom[nf.key] || 0}</td>
                      <td className="py-1 px-3 text-right">
                        {formatCurrency((printSlipData.denom[nf.key] || 0) * nf.value)}
                      </td>
                    </tr>
                  ))}
                  <tr>
                    <td className="py-1 px-3">Coins</td>
                    <td className="py-1 px-3 text-right">-</td>
                    <td className="py-1 px-3 text-right">{formatCurrency(printSlipData.denom.coins || 0)}</td>
                  </tr>
                </tbody>
              </table>

              <div className="border border-neutral-300 rounded p-3 bg-neutral-50 space-y-1">
                <div className="flex justify-between font-bold text-sm font-mono">
                  <span>Counted Total:</span>
                  <span>{formatCurrency(printSlipData.countedTotal)}</span>
                </div>
                <div>In Words: <strong>{formatAmountInWordsINR(printSlipData.countedTotal)}</strong></div>
                {printSlipData.expectedCash !== null && (
                  <>
                    <div className="flex justify-between font-mono pt-1 border-t border-neutral-200">
                      <span>Expected Cash:</span>
                      <span>{formatCurrency(printSlipData.expectedCash)}</span>
                    </div>
                    <div className="flex justify-between font-mono">
                      <span>Difference:</span>
                      <span>{formatCurrency(printSlipData.difference ?? 0)}</span>
                    </div>
                    <div>Note / Reason: {printSlipData.reasonText}</div>
                  </>
                )}
              </div>

              <PrintDocumentFooter
                company={companyProfile}
                printSettings={printSettings}
                generatedBy={currentUser.userId}
              />
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
};
