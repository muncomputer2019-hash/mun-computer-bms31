import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronRight,
  Clock,
  Coins,
  CreditCard,
  FileText,
  Lock,
  Pencil,
  Printer,
  RefreshCw,
  Save,
  ShieldCheck,
  Store,
  Wallet,
} from 'lucide-react';
import {
  CashDenominationBreakdown,
  DailyCashClosingRecord,
  PageKey,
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

export type SectionKey =
  | 'COUNTER-2_OPENING'
  | 'COUNTER-2_CLOSING'
  | 'COUNTER-1_OPENING'
  | 'COUNTER-1_CLOSING';

export interface CounterStatusPayload {
  counterCode: 'COUNTER-1' | 'COUNTER-2';
  date: string;
  previousApprovedClosing: number | null;
  previousApprovedAccountBalance?: number | null;
  previousApprovedCashInHand?: number | null;
  previousApprovedDenomination?: CashDenominationBreakdown | null;
  openingRecord: DailyCashClosingRecord | null;
  closingRecord: DailyCashClosingRecord | null;
  openingSaved: boolean;
  closingSaved: boolean;
  openingCash: number;
  openingAccountBalance?: number;
  openingCashInHand?: number;
  kioskCommissionRef?: number;
  expectedClosing: number;
  breakdown: Record<string, number>;
}

export interface DailyCashStatusPayload {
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
    kioskOpeningAccountBalance?: number;
    kioskOpeningCashInHand?: number;
    kioskClosingAccountBalance?: number;
    kioskClosingCashInHand?: number;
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
    (Number(d.n500) || 0) * 500 +
      (Number(d.n200) || 0) * 200 +
      (Number(d.n100) || 0) * 100 +
      (Number(d.n50) || 0) * 50 +
      (Number(d.n20) || 0) * 20 +
      (Number(d.n10) || 0) * 10 +
      (Number(d.coins) || 0)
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

export interface SectionMeta {
  key: SectionKey;
  counterCode: 'COUNTER-2' | 'COUNTER-1';
  entryType: 'OPENING' | 'CLOSING';
  title: string;
  subtitle: string;
}

const SECTIONS_META_MAP: Record<SectionKey, SectionMeta> = {
  'COUNTER-2_OPENING': {
    key: 'COUNTER-2_OPENING',
    counterCode: 'COUNTER-2',
    entryType: 'OPENING',
    title: 'COUNTER-2 (Shop Cash) — Opening Cash (দিন শুরু)',
    subtitle: 'Shop Cash Drawer (GL 1001) · Prefilled from yesterday’s approved closing',
  },
  'COUNTER-2_CLOSING': {
    key: 'COUNTER-2_CLOSING',
    counterCode: 'COUNTER-2',
    entryType: 'CLOSING',
    title: 'COUNTER-2 (Shop Cash) — Closing Cash (দিন শেষ)',
    subtitle: 'Expected = Opening + Cash Payments + Cash Income − Approved Cash Expenses (incl. Employee Salary) − Cash Refunds ± Bank Transfers',
  },
  'COUNTER-1_OPENING': {
    key: 'COUNTER-1_OPENING',
    counterCode: 'COUNTER-1',
    entryType: 'OPENING',
    title: 'COUNTER-1 (PNB CSP Kiosk) — Opening Cash (দিন শুরু)',
    subtitle: 'Kiosk Account Balance + Physical Cash in Hand · Prefilled separately from yesterday’s approved closing',
  },
  'COUNTER-1_CLOSING': {
    key: 'COUNTER-1_CLOSING',
    counterCode: 'COUNTER-1',
    entryType: 'CLOSING',
    title: 'COUNTER-1 (PNB CSP Kiosk) — Closing Cash (দিন শেষ)',
    subtitle: 'Kiosk Account Balance + Physical Cash in Hand · Daily Check compares Closing Total vs Opening Total',
  },
};

export const CashbookDailyCounting: React.FC<{
  currentUser: UserProfile;
  dailyCashClosings: DailyCashClosingRecord[];
  onRefreshFinance?: () => void;
  onShowToast: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
  onNavigate?: (page: PageKey) => void;
}> = ({ currentUser, dailyCashClosings, onRefreshFinance, onShowToast, onNavigate }) => {
  const todayIst = getTodayIsoIST();
  const [summaryDate, setSummaryDate] = useState<string>(todayIst);

  // Segmented control state: Active Counter & Active Entry Type (Default: Counter-2 + Opening)
  const [activeCounter, setActiveCounter] = useState<'COUNTER-2' | 'COUNTER-1'>('COUNTER-2');
  const [activeEntryType, setActiveEntryType] = useState<'OPENING' | 'CLOSING'>('OPENING');

  const activeKey: SectionKey = `${activeCounter}_${activeEntryType}`;
  const activeMeta = SECTIONS_META_MAP[activeKey];

  // Keep sectionDates map bound to summaryDate so background logic and prefill contracts remain intact
  const [sectionDates, setSectionDates] = useState<Record<SectionKey, string>>({
    'COUNTER-2_OPENING': todayIst,
    'COUNTER-2_CLOSING': todayIst,
    'COUNTER-1_OPENING': todayIst,
    'COUNTER-1_CLOSING': todayIst,
  });

  const [statusByDate, setStatusByDate] = useState<Record<string, DailyCashStatusPayload>>({});
  const [loadingStatus, setLoadingStatus] = useState<boolean>(true);

  // Separate, isolated state for all 4 register forms so switching tabs never wipes input
  const [denomForms, setDenomForms] = useState<Record<SectionKey, CashDenominationBreakdown>>({
    'COUNTER-2_OPENING': { ...EMPTY_DENOM },
    'COUNTER-2_CLOSING': { ...EMPTY_DENOM },
    'COUNTER-1_OPENING': { ...EMPTY_DENOM },
    'COUNTER-1_CLOSING': { ...EMPTY_DENOM },
  });

  const [kioskAccountBalances, setKioskAccountBalances] = useState<{
    'COUNTER-1_OPENING': number;
    'COUNTER-1_CLOSING': number;
  }>({
    'COUNTER-1_OPENING': 0,
    'COUNTER-1_CLOSING': 0,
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

  // Admin/Manager edit locked modal state
  const [editingRecord, setEditingRecord] = useState<DailyCashClosingRecord | null>(null);
  const [editAccountBalance, setEditAccountBalance] = useState<number>(0);
  const [editDenom, setEditDenom] = useState<CashDenominationBreakdown>({ ...EMPTY_DENOM });
  const [editReason, setEditReason] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  // Print Slip Modal State
  const [printSlipData, setPrintSlipData] = useState<{
    meta: SectionMeta;
    date: string;
    record: DailyCashClosingRecord | null;
    accountBalance?: number;
    cashInHand?: number;
    denom: CashDenominationBreakdown;
    countedTotal: number;
    expectedCash: number | null;
    difference: number | null;
    kioskCommissionRef?: number;
    statusLabel: string;
    reasonText: string;
  } | null>(null);

  const { companyProfile, printSettings } = useCompanyBranding();

  // Strict UI Permissions: Only ADMIN can approve variances or edit locked records
  const isAuditor = currentUser.role === 'AUDITOR';
  const isAdmin = currentUser.role === 'ADMIN';
  const canApproveVariance = isAdmin;
  const canEditLocked = isAdmin;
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

  // Prefill Opening denominations & Kiosk Account Balance separately from yesterday's Approved Closing
  useEffect(() => {
    for (const counterCode of ['COUNTER-2', 'COUNTER-1'] as const) {
      const sKey: SectionKey = `${counterCode}_OPENING`;
      const d = sectionDates[sKey];
      const info = statusByDate[d]?.counters?.[counterCode];
      if (!info) continue;
      if (info.openingRecord) continue;
      const cacheToken = `${sKey}:${d}`;
      if (prefilledKeys[cacheToken]) continue;

      if (counterCode === 'COUNTER-1') {
        if (info.previousApprovedAccountBalance !== null && info.previousApprovedAccountBalance !== undefined) {
          setKioskAccountBalances((prev) => ({
            ...prev,
            'COUNTER-1_OPENING': round2(info.previousApprovedAccountBalance || 0),
          }));
        }
        const priorCashInHand =
          info.previousApprovedCashInHand !== null && info.previousApprovedCashInHand !== undefined
            ? round2(info.previousApprovedCashInHand)
            : info.previousApprovedClosing !== null
              ? round2(info.previousApprovedClosing)
              : 0;
        if (info.previousApprovedDenomination) {
          setDenomForms((prev) => ({
            ...prev,
            [sKey]: { ...info.previousApprovedDenomination! },
          }));
        } else if (priorCashInHand > 0) {
          setDenomForms((prev) => ({
            ...prev,
            [sKey]: decomposeAmountToDenominations(priorCashInHand),
          }));
        }
      } else if (info.previousApprovedClosing !== null && info.previousApprovedClosing > 0) {
        if (info.previousApprovedDenomination) {
          setDenomForms((prev) => ({
            ...prev,
            [sKey]: { ...info.previousApprovedDenomination! },
          }));
        } else {
          setDenomForms((prev) => ({
            ...prev,
            [sKey]: decomposeAmountToDenominations(info.previousApprovedClosing!),
          }));
        }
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

  const handleSaveSection = async (meta: SectionMeta) => {
    const sDate = sectionDates[meta.key];
    const counterStatus = statusByDate[sDate]?.counters?.[meta.counterCode];
    const denom = denomForms[meta.key];
    const rawReason = reasons[meta.key]?.trim() || '';

    if (meta.entryType === 'CLOSING' && !counterStatus?.openingSaved) {
      onShowToast(
        'error',
        'Opening Required First',
        `Save ${meta.counterCode} Opening Cash for ${formatDateIST(sDate)} before Saving Closing Cash.`
      );
      return;
    }

    const cashInHand = computeDenomTotal(denom);
    const isKiosk = meta.counterCode === 'COUNTER-1';
    const accountBalance = isKiosk
      ? round2(Math.max(0, Number(kioskAccountBalances[meta.key as 'COUNTER-1_OPENING' | 'COUNTER-1_CLOSING'] || 0)))
      : 0;
    const totalCounted = isKiosk ? round2(accountBalance + cashInHand) : cashInHand;

    const expectedRef =
      meta.entryType === 'OPENING'
        ? counterStatus?.previousApprovedClosing ?? null
        : counterStatus?.expectedClosing ?? 0;
    const diff = expectedRef !== null ? round2(totalCounted - expectedRef) : 0;

    // Zero-difference enforcement on Counter-2 Closing
    if (meta.key === 'COUNTER-2_CLOSING' && diff !== 0) {
      onShowToast(
        'error',
        'Cash Difference Must Be Zero',
        'Cash difference must be ₹0.00. Recount physical drawer or review today’s transactions. No override permitted.'
      );
      return;
    }

    // Default note to "Balanced" or "Matched" if balanced
    const effectiveReason =
      diff === 0
        ? isKiosk && meta.entryType === 'CLOSING'
          ? 'Matched'
          : 'Balanced'
        : rawReason || 'Variance reported';

    setSavingKey(meta.key);
    try {
      const res = await erpApi.saveDailyCashCount({
        entryType: meta.entryType,
        counterCode: meta.counterCode,
        closingDate: sDate,
        ...(isKiosk ? { accountBalance, cashInHand } : {}),
        denominationBreakdown: denom,
        differenceReason: effectiveReason,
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
    const isKiosk = record.counterCode === 'COUNTER-1';
    const acctBal = isKiosk ? round2(Number(record.accountBalance ?? 0)) : 0;
    const cashVal = isKiosk
      ? round2(Number(record.cashInHand ?? Math.max(0, record.actualCashCount - acctBal)))
      : round2(record.actualCashCount);
    setEditAccountBalance(acctBal);
    setEditDenom(
      record.denominationBreakdown
        ? { ...record.denominationBreakdown }
        : decomposeAmountToDenominations(cashVal)
    );
    setEditReason('');
  };

  // Reusable Single-Register Denomination Table
  const renderDenominationTable = (
    metaKey: SectionKey,
    denom: CashDenominationBreakdown,
    disabled: boolean
  ) => {
    const tableCashTotal = computeDenomTotal(denom);
    return (
      <div className="border border-neutral-200 dark:border-neutral-800 rounded-xl overflow-hidden bg-white dark:bg-neutral-900 shadow-xs">
        <div className="px-3.5 py-2.5 bg-neutral-50 dark:bg-neutral-950/80 border-b border-neutral-200 dark:border-neutral-800 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Coins className="h-4 w-4 text-neutral-500" />
            <span className="text-xs font-semibold text-neutral-800 dark:text-neutral-200">
              Cash Denomination Counting Table (নোট ও কয়েন গণনা)
            </span>
          </div>
          <span className="text-[11px] font-mono text-neutral-500">
            {disabled ? '🔒 Locked / Read-Only' : '✏️ Editable'}
          </span>
        </div>
        <table className="w-full text-xs">
          <thead className="bg-neutral-100/70 dark:bg-neutral-950 text-neutral-600 dark:text-neutral-400 border-b border-neutral-200 dark:border-neutral-800 text-[11px] uppercase tracking-wider font-semibold">
            <tr>
              <th className="py-2 px-3 text-left">Denomination</th>
              <th className="py-2 px-3 text-left w-36">Quantity</th>
              <th className="py-2 px-3 text-right">Amount (₹)</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800 font-mono tabular-nums">
            {NOTE_FIELDS.map((nf) => {
              const qty = Number(denom[nf.key] || 0);
              const lineTotal = round2(qty * nf.value);
              return (
                <tr key={nf.key} className="hover:bg-neutral-50/50 dark:hover:bg-neutral-800/20 transition-colors">
                  <td className="py-1.5 px-3 font-semibold text-neutral-900 dark:text-neutral-100">{nf.label} Note</td>
                  <td className="py-1.5 px-3">
                    <input
                      type="number"
                      min={0}
                      step={1}
                      disabled={disabled}
                      value={qty === 0 ? '' : qty}
                      placeholder="0"
                      onChange={(e) => {
                        const nextQty = Math.max(0, Math.floor(Number(e.target.value) || 0));
                        setDenomForms((prev) => ({
                          ...prev,
                          [metaKey]: { ...prev[metaKey], [nf.key]: nextQty },
                        }));
                      }}
                      className="w-28 h-7 px-2 border border-neutral-300 dark:border-neutral-700 rounded-md bg-white dark:bg-neutral-950 text-neutral-900 dark:text-neutral-100 font-mono text-right focus:outline-hidden focus:ring-1 focus:ring-neutral-900 dark:focus:ring-neutral-200 disabled:opacity-60"
                    />
                  </td>
                  <td className="py-1.5 px-3 text-right font-bold text-neutral-900 dark:text-neutral-100">
                    {formatCurrency(lineTotal)}
                  </td>
                </tr>
              );
            })}
            <tr className="hover:bg-neutral-50/50 dark:hover:bg-neutral-800/20 transition-colors">
              <td className="py-1.5 px-3 font-semibold text-neutral-900 dark:text-neutral-100">
                Coins (₹10 / ₹5 / ₹2 / ₹1)
              </td>
              <td className="py-1.5 px-3">
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  disabled={disabled}
                  value={denom.coins === 0 ? '' : denom.coins}
                  placeholder="0.00"
                  onChange={(e) => {
                    const nextCoins = Math.max(0, round2(Number(e.target.value) || 0));
                    setDenomForms((prev) => ({
                      ...prev,
                      [metaKey]: { ...prev[metaKey], coins: nextCoins },
                    }));
                  }}
                  className="w-28 h-7 px-2 border border-neutral-300 dark:border-neutral-700 rounded-md bg-white dark:bg-neutral-950 text-neutral-900 dark:text-neutral-100 font-mono text-right focus:outline-hidden focus:ring-1 focus:ring-neutral-900 dark:focus:ring-neutral-200 disabled:opacity-60"
                />
              </td>
              <td className="py-1.5 px-3 text-right font-bold text-neutral-900 dark:text-neutral-100">
                {formatCurrency(denom.coins || 0)}
              </td>
            </tr>
          </tbody>
          <tfoot className="bg-neutral-50 dark:bg-neutral-950 border-t border-neutral-200 dark:border-neutral-800 font-mono font-bold text-xs">
            <tr>
              <td colSpan={2} className="py-2.5 px-3 text-neutral-700 dark:text-neutral-300">
                Total Denomination Cash in Hand
              </td>
              <td className="py-2.5 px-3 text-right text-sm text-neutral-950 dark:text-white">
                {formatCurrency(tableCashTotal)}
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
    );
  };

  // Active register context computation
  const activeDate = sectionDates[activeKey];
  const activeCounterStatus = statusByDate[activeDate]?.counters?.[activeMeta.counterCode];
  const activeExistingRecord =
    activeMeta.entryType === 'OPENING'
      ? activeCounterStatus?.openingRecord ?? null
      : activeCounterStatus?.closingRecord ?? null;
  const isActiveSaved = Boolean(activeExistingRecord);

  const activeDenom = activeExistingRecord?.denominationBreakdown
    ? activeExistingRecord.denominationBreakdown
    : denomForms[activeKey];

  const activeCashInHand = activeExistingRecord
    ? activeMeta.counterCode === 'COUNTER-1'
      ? round2(Number(activeExistingRecord.cashInHand ?? computeDenomTotal(activeDenom)))
      : round2(activeExistingRecord.actualCashCount)
    : computeDenomTotal(activeDenom);

  const isKioskActive = activeMeta.counterCode === 'COUNTER-1';
  const activeAccountBal = isKioskActive
    ? activeExistingRecord
      ? round2(Number(activeExistingRecord.accountBalance ?? 0))
      : round2(Math.max(0, Number(kioskAccountBalances[activeKey as 'COUNTER-1_OPENING' | 'COUNTER-1_CLOSING'] || 0)))
    : 0;

  const activeTotalCounted = isKioskActive
    ? activeExistingRecord
      ? round2(activeExistingRecord.actualCashCount)
      : round2(activeAccountBal + activeCashInHand)
    : activeCashInHand;

  const activeOpeningSavedForClosing =
    activeMeta.entryType === 'CLOSING' ? Boolean(activeCounterStatus?.openingSaved) : true;

  const activeExpectedValue =
    activeMeta.entryType === 'OPENING'
      ? activeCounterStatus?.previousApprovedClosing ?? null
      : activeCounterStatus?.expectedClosing ?? 0;

  const activeDifference = activeExistingRecord
    ? round2(activeExistingRecord.cashDifference)
    : activeExpectedValue !== null
      ? round2(activeTotalCounted - activeExpectedValue)
      : 0;

  const activeDisplayStatus = activeExistingRecord ? activeExistingRecord.approvalStatus : 'Pending';
  const activeInputDisabled =
    isActiveSaved || !canSubmitCash || (activeMeta.entryType === 'CLOSING' && !activeOpeningSavedForClosing);

  // Kiosk Daily Check calculation
  const kioskClosingDate = sectionDates['COUNTER-1_CLOSING'];
  const kioskClosingStatus = statusByDate[kioskClosingDate]?.counters?.['COUNTER-1'];
  const kioskOpenRec = kioskClosingStatus?.openingRecord ?? null;
  const kioskCloseRec = kioskClosingStatus?.closingRecord ?? null;
  const kioskOpeningTotalForCheck = kioskOpenRec
    ? round2(kioskOpenRec.actualCashCount)
    : kioskClosingStatus?.openingCash ?? 0;
  const kioskClosingAccountLive = kioskCloseRec
    ? round2(Number(kioskCloseRec.accountBalance ?? 0))
    : round2(Math.max(0, Number(kioskAccountBalances['COUNTER-1_CLOSING'] || 0)));
  const kioskClosingDenomLive = kioskCloseRec?.denominationBreakdown
    ? kioskCloseRec.denominationBreakdown
    : denomForms['COUNTER-1_CLOSING'];
  const kioskClosingCashLive = kioskCloseRec
    ? round2(Number(kioskCloseRec.cashInHand ?? computeDenomTotal(kioskClosingDenomLive)))
    : computeDenomTotal(kioskClosingDenomLive);
  const kioskClosingTotalForCheck = kioskCloseRec
    ? round2(kioskCloseRec.actualCashCount)
    : round2(kioskClosingAccountLive + kioskClosingCashLive);
  const kioskDailyCheckDiff = kioskCloseRec
    ? round2(kioskCloseRec.cashDifference)
    : round2(kioskClosingTotalForCheck - kioskOpeningTotalForCheck);
  const kioskCommissionRef = round2(
    kioskClosingStatus?.kioskCommissionRef ??
      kioskClosingStatus?.breakdown?.kioskCommission ??
      0
  );

  // Zero-difference enforcement flags
  const isZeroDiffEnforced = activeKey === 'COUNTER-2_CLOSING';
  const hasZeroDiffViolation = isZeroDiffEnforced && !isActiveSaved && activeDifference !== 0;

  return (
    <div className="space-y-6">
      {/* 1. TOP SUMMARY BAR: Unified IST Date & Daily Counting Grand Summary */}
      <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl p-4.5 space-y-4 shadow-xs">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-neutral-200 dark:border-neutral-800 pb-3.5">
          <div>
            <h3 className="text-base font-bold text-neutral-950 dark:text-white flex items-center gap-2">
              <Store className="h-4 w-4 text-neutral-700 dark:text-neutral-300" />
              <span>Daily Cash Counting (Shop Cash &amp; Kiosk Banking)</span>
            </h3>
            <p className="text-xs text-neutral-500 mt-0.5">
              Dual-Register Reconciliation · Group A: Shop Cash (Counter-2) &amp; Group B: Kiosk Banking (Counter-1).
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5 text-xs">
            <span className="font-semibold text-neutral-600 dark:text-neutral-300">Unified IST Date:</span>
            <input
              type="date"
              value={summaryDate}
              onChange={(e) => handleSummaryDateChange(e.target.value)}
              className="h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded-lg font-mono bg-white dark:bg-neutral-950 text-neutral-900 dark:text-white focus:outline-hidden focus:ring-1 focus:ring-neutral-900"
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

        {/* 3 Summary Cards */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5 text-xs">
          {/* Card 1: Counter-2 (Shop Cash) */}
          <div className="p-3.5 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950/60 space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-neutral-900 dark:text-neutral-100 flex items-center gap-1.5">
                <Store className="h-3.5 w-3.5 text-neutral-600" />
                <span>Counter-2 · Shop Cash (GL 1001)</span>
              </span>
              <StatusText
                status={
                  summaryStatus?.counters['COUNTER-2'].closingRecord?.approvalStatus ??
                  summaryStatus?.counters['COUNTER-2'].openingRecord?.approvalStatus ??
                  'Pending'
                }
              />
            </div>
            <div className="flex justify-between font-mono tabular-nums text-xs pt-1 border-t border-neutral-200 dark:border-neutral-800">
              <span className="text-neutral-500">Opening (দিন শুরু):</span>
              <span className="font-bold text-neutral-800 dark:text-neutral-200">
                {formatCurrency(summaryStatus?.grandSummary.shopOpening ?? 0)}
              </span>
            </div>
            <div className="flex justify-between font-mono tabular-nums text-xs">
              <span className="text-neutral-500">Closing (দিন শেষ):</span>
              <span className="font-bold text-neutral-950 dark:text-white">
                {formatCurrency(summaryStatus?.grandSummary.shopClosing ?? 0)}
              </span>
            </div>
            <div className="text-[11px] text-neutral-500 truncate pt-0.5">
              {formatAmountInWordsINR(
                summaryStatus?.counters['COUNTER-2'].closingRecord
                  ? summaryStatus.grandSummary.shopClosing
                  : summaryStatus?.grandSummary.shopOpening ?? 0
              )}
            </div>
          </div>

          {/* Card 2: Counter-1 (Kiosk Banking) */}
          <div className="p-3.5 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950/60 space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-neutral-900 dark:text-neutral-100 flex items-center gap-1.5">
                <CreditCard className="h-3.5 w-3.5 text-neutral-600" />
                <span>Counter-1 · Kiosk Banking (PNB CSP)</span>
              </span>
              <StatusText
                status={
                  summaryStatus?.counters['COUNTER-1'].closingRecord?.approvalStatus ??
                  summaryStatus?.counters['COUNTER-1'].openingRecord?.approvalStatus ??
                  'Pending'
                }
              />
            </div>
            <div className="flex justify-between font-mono tabular-nums text-xs pt-1 border-t border-neutral-200 dark:border-neutral-800">
              <span className="text-neutral-500">Opening Total (A/c + Cash):</span>
              <span className="font-bold text-neutral-800 dark:text-neutral-200">
                {formatCurrency(summaryStatus?.grandSummary.kioskOpening ?? 0)}
              </span>
            </div>
            <div className="flex justify-between font-mono tabular-nums text-xs">
              <span className="text-neutral-500">Closing Total (A/c + Cash):</span>
              <span className="font-bold text-neutral-950 dark:text-white">
                {formatCurrency(summaryStatus?.grandSummary.kioskClosing ?? 0)}
              </span>
            </div>
            <div className="text-[11px] text-neutral-500 truncate pt-0.5">
              {formatAmountInWordsINR(
                summaryStatus?.counters['COUNTER-1'].closingRecord
                  ? summaryStatus.grandSummary.kioskClosing
                  : summaryStatus?.grandSummary.kioskOpening ?? 0
              )}
            </div>
          </div>

          {/* Card 3: Display-Only Grand Total in Premium Dark Card */}
          <div className="p-3.5 rounded-xl border border-neutral-900 dark:border-neutral-800 bg-neutral-950 text-white dark:bg-black space-y-1.5 shadow-sm">
            <div className="text-[11px] uppercase tracking-wider text-neutral-400 font-semibold flex items-center justify-between">
              <span>Grand Total · {formatDateIST(summaryDate)}</span>
              <span className="text-[10px] text-neutral-300 font-mono">Display Only</span>
            </div>
            <div className="text-2xl font-bold font-mono tracking-tight tabular-nums text-white">
              {formatCurrency(summaryStatus?.grandSummary.grandTotal ?? 0)}
            </div>
            <div className="text-[11px] text-neutral-300 truncate">
              {formatAmountInWordsINR(summaryStatus?.grandSummary.grandTotal ?? 0)}
            </div>
            <div className="text-[11px] text-neutral-400 font-mono tabular-nums pt-1 border-t border-neutral-800 flex justify-between">
              <span>Open: {formatCurrency(summaryStatus?.grandSummary.grandOpeningTotal ?? 0)}</span>
              <span>Close: {formatCurrency(summaryStatus?.grandSummary.grandClosingTotal ?? 0)}</span>
            </div>
          </div>
        </div>
      </div>

      {/* 2. SINGLE-REGISTER SWITCHER: Two Segmented Controls (Counter & Phase) */}
      <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl p-3.5 shadow-xs flex flex-col md:flex-row md:items-center justify-between gap-3">
        {/* Switch 1: Counter Selector */}
        <div className="flex items-center gap-1.5 bg-neutral-100 dark:bg-neutral-950 p-1 rounded-xl">
          <button
            type="button"
            onClick={() => setActiveCounter('COUNTER-2')}
            className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-all ${
              activeCounter === 'COUNTER-2'
                ? 'bg-white dark:bg-neutral-800 text-neutral-950 dark:text-white shadow-xs'
                : 'text-neutral-600 dark:text-neutral-400 hover:text-neutral-950 dark:hover:text-white'
            }`}
          >
            <Store className="h-3.5 w-3.5" />
            <span>Counter-2 (Shop Cash · GL 1001)</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveCounter('COUNTER-1')}
            className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-all ${
              activeCounter === 'COUNTER-1'
                ? 'bg-white dark:bg-neutral-800 text-neutral-950 dark:text-white shadow-xs'
                : 'text-neutral-600 dark:text-neutral-400 hover:text-neutral-950 dark:hover:text-white'
            }`}
          >
            <CreditCard className="h-3.5 w-3.5" />
            <span>Counter-1 (PNB CSP Kiosk)</span>
          </button>
        </div>

        {/* Switch 2: Opening vs Closing Phase */}
        <div className="flex items-center gap-1.5 bg-neutral-100 dark:bg-neutral-950 p-1 rounded-xl">
          <button
            type="button"
            onClick={() => setActiveEntryType('OPENING')}
            className={`flex items-center gap-2 px-4 py-1.5 rounded-lg text-xs font-semibold transition-all ${
              activeEntryType === 'OPENING'
                ? 'bg-neutral-950 text-white dark:bg-neutral-100 dark:text-neutral-950 shadow-xs'
                : 'text-neutral-600 dark:text-neutral-400 hover:text-neutral-950 dark:hover:text-white'
            }`}
          >
            <Clock className="h-3.5 w-3.5" />
            <span>Opening Cash (দিন শুরু)</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveEntryType('CLOSING')}
            className={`flex items-center gap-2 px-4 py-1.5 rounded-lg text-xs font-semibold transition-all ${
              activeEntryType === 'CLOSING'
                ? 'bg-neutral-950 text-white dark:bg-neutral-100 dark:text-neutral-950 shadow-xs'
                : 'text-neutral-600 dark:text-neutral-400 hover:text-neutral-950 dark:hover:text-white'
            }`}
          >
            <CheckCircle2 className="h-3.5 w-3.5" />
            <span>Closing Cash (দিন শেষ)</span>
          </button>
        </div>
      </div>

      {/* 3. ACTIVE REGISTER PANEL (Showing exactly ONE register at a time) */}
      <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl p-5 space-y-4 shadow-xs">
        {/* Active Register Header & Status Bar */}
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 border-b border-neutral-200 dark:border-neutral-800 pb-4">
          <div>
            <div className="flex items-center gap-2">
              {activeExistingRecord?.isLocked && <Lock className="h-4 w-4 text-neutral-500" />}
              <h4 className="text-base font-bold text-neutral-950 dark:text-white">{activeMeta.title}</h4>
            </div>
            <p className="text-xs text-neutral-500 mt-0.5">{activeMeta.subtitle}</p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {/* Small Approval Flow Breadcrumb */}
            <div className="hidden sm:flex items-center gap-1.5 text-[11px] font-mono px-2.5 py-1 bg-neutral-100 dark:bg-neutral-950 rounded-lg text-neutral-500">
              <span className={!isActiveSaved ? 'text-neutral-950 dark:text-white font-bold' : ''}>Draft</span>
              <ChevronRight className="h-3 w-3" />
              <span className={isActiveSaved && activeDisplayStatus !== 'Approved' ? 'text-amber-600 font-bold' : ''}>
                {activeDisplayStatus === 'Pending Admin Approval' ? 'Pending Admin' : 'Submitted'}
              </span>
              <ChevronRight className="h-3 w-3" />
              <span className={activeDisplayStatus === 'Approved' ? 'text-emerald-600 font-bold' : ''}>
                Approved &amp; Locked
              </span>
            </div>

            <StatusText status={activeDisplayStatus} />

            <Button
              type="button"
              size="sm"
              variant="outline"
              icon={<Printer className="h-3.5 w-3.5" />}
              onClick={() =>
                setPrintSlipData({
                  meta: activeMeta,
                  date: activeDate,
                  record: activeExistingRecord,
                  accountBalance: isKioskActive ? activeAccountBal : undefined,
                  cashInHand: activeCashInHand,
                  denom: activeDenom,
                  countedTotal: activeTotalCounted,
                  expectedCash: activeExpectedValue,
                  difference: activeExpectedValue !== null ? activeDifference : null,
                  kioskCommissionRef: isKioskActive
                    ? activeCounterStatus?.kioskCommissionRef ?? activeCounterStatus?.breakdown?.kioskCommission ?? 0
                    : undefined,
                  statusLabel: activeDisplayStatus,
                  reasonText:
                    activeExistingRecord?.differenceReason ||
                    (activeDifference === 0 ? 'Balanced' : 'Variance reported'),
                })
              }
            >
              Print Slip
            </Button>
          </div>
        </div>

        {/* Existing Record Metadata Banner if Saved */}
        {activeExistingRecord && (
          <div className="p-3 bg-neutral-50 dark:bg-neutral-950/70 border border-neutral-200 dark:border-neutral-800 rounded-lg flex flex-wrap items-center justify-between text-xs font-mono">
            <div>
              Record: <strong className="text-neutral-900 dark:text-white">{activeExistingRecord.closingCode}</strong> · Submitted by{' '}
              <strong className="text-neutral-900 dark:text-white">{activeExistingRecord.submittedBy}</strong> on{' '}
              {formatDateIST(activeExistingRecord.closingDate)}
            </div>
            {activeExistingRecord.differenceReason && (
              <div className="text-neutral-600 dark:text-neutral-400">
                Note: <em>{activeExistingRecord.differenceReason}</em>
              </div>
            )}
          </div>
        )}

        {/* Prerequisite Check: Opening must be saved before Closing */}
        {activeMeta.entryType === 'CLOSING' && !activeOpeningSavedForClosing && (
          <div className="p-3.5 rounded-xl border border-amber-300 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/30 text-amber-900 dark:text-amber-200 text-xs flex items-center gap-2.5">
            <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0" />
            <div>
              <strong>Opening Cash Required First:</strong> Opening Cash must be counted and locked for{' '}
              {activeMeta.counterCode} on {formatDateIST(activeDate)} before Entering or Saving Closing Cash.
            </div>
          </div>
        )}

        {/* Opening Prefill Line */}
        {activeMeta.entryType === 'OPENING' && (
          <div className="p-3 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950 flex flex-wrap items-center justify-between text-xs">
            <span className="text-neutral-600 dark:text-neutral-300 flex items-center gap-1.5">
              <ShieldCheck className="h-4 w-4 text-neutral-500" />
              <span>Yesterday’s Approved Closing ({activeMeta.counterCode} Prefill Line):</span>
            </span>
            <span className="font-mono font-bold text-neutral-950 dark:text-white tabular-nums">
              {activeCounterStatus?.previousApprovedClosing !== null && activeCounterStatus?.previousApprovedClosing !== undefined
                ? formatCurrency(activeCounterStatus.previousApprovedClosing)
                : 'No prior approved closing (₹0.00)'}
            </span>
          </div>
        )}

        {/* =========================================================================
            COUNTER-2 (Shop Cash) CLOSING VIEW: Side-by-side Layout with Expected Breakdown
           ========================================================================= */}
        {activeKey === 'COUNTER-2_CLOSING' ? (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            {/* Left 7 Columns: Denomination Table */}
            <div className="lg:col-span-7 space-y-3">
              {renderDenominationTable(activeKey, activeDenom, activeInputDisabled)}
            </div>

            {/* Right 5 Columns: Expected Breakdown & Zero-Difference Card */}
            <div className="lg:col-span-5 space-y-3 text-xs">
              {/* Expected Breakdown Table */}
              <div className="p-3.5 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950 space-y-2">
                <div className="font-semibold text-neutral-900 dark:text-neutral-100 flex items-center justify-between border-b border-neutral-200 dark:border-neutral-800 pb-2">
                  <span>Expected Cash Breakdown (GL 1001)</span>
                  <span className="text-[11px] font-mono text-neutral-500">Realtime</span>
                </div>
                <div className="space-y-1.5 font-mono text-xs tabular-nums">
                  <div className="flex justify-between">
                    <span className="text-neutral-600 dark:text-neutral-400">Opening Cash (দিন শুরু):</span>
                    <span>{formatCurrency(activeCounterStatus?.openingCash ?? 0)}</span>
                  </div>
                  <div className="flex justify-between text-emerald-700 dark:text-emerald-400 font-medium">
                    <span>+ Cash Payments (Customer):</span>
                    <span>+{formatCurrency(activeCounterStatus?.breakdown?.cashPayments ?? 0)}</span>
                  </div>
                  <div className="flex justify-between text-emerald-700 dark:text-emerald-400 font-medium">
                    <span>+ Cash Income (Direct Vouchers):</span>
                    <span>+{formatCurrency(activeCounterStatus?.breakdown?.cashIncome ?? 0)}</span>
                  </div>
                  <div className="flex justify-between text-red-600 dark:text-red-400 font-medium">
                    <span>− Approved Cash Expenses:</span>
                    <span>−{formatCurrency(activeCounterStatus?.breakdown?.cashExpenses ?? 0)}</span>
                  </div>
                  {(activeCounterStatus?.breakdown?.salaryExpenses ?? 0) > 0 && (
                    <div className="flex justify-between text-[11px] text-neutral-500 pl-3">
                      <span>(incl. Employee Salary):</span>
                      <span>({formatCurrency(activeCounterStatus?.breakdown?.salaryExpenses ?? 0)})</span>
                    </div>
                  )}
                  <div className="flex justify-between text-red-600 dark:text-red-400 font-medium">
                    <span>− Cash Refunds (Processed):</span>
                    <span>−{formatCurrency(activeCounterStatus?.breakdown?.cashRefunds ?? 0)}</span>
                  </div>
                  <div className="flex justify-between text-neutral-600 dark:text-neutral-400">
                    <span>± Net Bank Transfers:</span>
                    <span>{formatCurrency(activeCounterStatus?.breakdown?.cashTransfersNet ?? 0)}</span>
                  </div>
                  <div className="pt-2 border-t border-neutral-200 dark:border-neutral-800 flex justify-between font-bold text-neutral-950 dark:text-white">
                    <span>Expected Cash Total:</span>
                    <span className="text-sm">{formatCurrency(activeExpectedValue ?? 0)}</span>
                  </div>
                </div>
              </div>

              {/* Counted Cash Summary */}
              <div className="p-3.5 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 space-y-1">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-neutral-900 dark:text-white">Counted Physical Cash</span>
                  <span className="text-base font-bold font-mono tabular-nums text-neutral-950 dark:text-white">
                    {formatCurrency(activeTotalCounted)}
                  </span>
                </div>
                <div className="text-[11px] text-neutral-500 truncate">
                  {formatAmountInWordsINR(activeTotalCounted)}
                </div>
              </div>

              {/* Difference Card: Strict Zero-Difference Indicator */}
              <div
                className={`p-3.5 rounded-xl border space-y-1 transition-all ${
                  activeDifference === 0
                    ? 'border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-900 dark:text-emerald-200'
                    : 'border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-red-900 dark:text-red-200'
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="font-bold flex items-center gap-1.5">
                    {activeDifference === 0 ? (
                      <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                    ) : (
                      <AlertTriangle className="h-4 w-4 text-red-600 dark:text-red-400" />
                    )}
                    <span>Difference (Counted − Expected)</span>
                  </span>
                  <span className="text-base font-bold font-mono tabular-nums">
                    {activeDifference === 0
                      ? '₹0.00 (Balanced)'
                      : activeDifference < 0
                        ? `-${formatCurrency(Math.abs(activeDifference))}`
                        : `+${formatCurrency(activeDifference)}`}
                  </span>
                </div>
                <div className="text-[11px]">
                  {activeDifference === 0
                    ? 'Balanced (Zero Rupees Only) · Ready for Final Closing Lock'
                    : `${activeDifference < 0 ? 'Shortage: ' : 'Excess: '}${formatAmountInWordsINR(Math.abs(activeDifference))}`}
                </div>
              </div>

              {/* Zero-Difference Enforcement Warning Banner */}
              {hasZeroDiffViolation && (
                <div className="p-3 rounded-xl border border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-red-900 dark:text-red-200 text-xs flex items-start gap-2">
                  <AlertTriangle className="h-4 w-4 text-red-600 shrink-0 mt-0.5" />
                  <div>
                    <strong>Closing Submission Blocked:</strong> Cash difference must be ₹0.00. Recount physical drawer
                    or review today’s transactions. No override permitted.
                  </div>
                </div>
              )}
            </div>
          </div>
        ) : isKioskActive ? (
          /* =========================================================================
             COUNTER-1 (PNB CSP Kiosk) VIEW: Account Balance + Cash in Hand
             ========================================================================= */
          <div className="space-y-4">
            {/* Kiosk Account Balance Input */}
            <div className="p-3.5 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950 space-y-1.5">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <label className="font-semibold text-neutral-900 dark:text-neutral-100 flex items-center gap-1.5">
                  <Wallet className="h-4 w-4 text-neutral-600" />
                  <span>Kiosk Account Balance (₹)</span>
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    disabled={activeInputDisabled}
                    value={activeAccountBal === 0 && !isActiveSaved ? '' : activeAccountBal}
                    placeholder="0.00"
                    onChange={(e) => {
                      const val = Math.max(0, round2(Number(e.target.value) || 0));
                      setKioskAccountBalances((prev) => ({
                        ...prev,
                        [activeKey as 'COUNTER-1_OPENING' | 'COUNTER-1_CLOSING']: val,
                      }));
                    }}
                    className="w-36 h-8 px-2.5 border border-neutral-300 dark:border-neutral-700 rounded-md font-mono text-right bg-white dark:bg-neutral-950 text-neutral-900 dark:text-white disabled:opacity-60 focus:outline-hidden focus:ring-1 focus:ring-neutral-900"
                  />
                  <span className="font-mono font-bold tabular-nums min-w-[90px] text-right text-neutral-950 dark:text-white">
                    {formatCurrency(activeAccountBal)}
                  </span>
                </div>
              </div>
              <div className="text-[11px] text-neutral-500 font-mono">
                {formatAmountInWordsINR(activeAccountBal)}
              </div>
            </div>

            {/* Denomination Table for Physical Cash */}
            {renderDenominationTable(activeKey, activeDenom, activeInputDisabled)}

            {/* Cash in Hand & Grand Counter Total */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="p-3 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950 space-y-1">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-neutral-700 dark:text-neutral-300">Physical Cash in Hand</span>
                  <span className="font-bold font-mono tabular-nums text-neutral-950 dark:text-white">
                    {formatCurrency(activeCashInHand)}
                  </span>
                </div>
                <div className="text-[11px] text-neutral-500 truncate">
                  {formatAmountInWordsINR(activeCashInHand)}
                </div>
              </div>

              <div className="p-3 rounded-xl border border-neutral-900 dark:border-neutral-800 bg-neutral-950 text-white dark:bg-black space-y-1">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-neutral-300">
                    {activeMeta.entryType === 'OPENING'
                      ? 'Opening Total (A/c + Cash)'
                      : 'Closing Total (A/c + Cash)'}
                  </span>
                  <span className="text-base font-bold font-mono tabular-nums text-white">
                    {formatCurrency(activeTotalCounted)}
                  </span>
                </div>
                <div className="text-[11px] text-neutral-400 truncate">
                  {formatAmountInWordsINR(activeTotalCounted)}
                </div>
              </div>
            </div>

            {/* Kiosk Daily Check Card (For Counter-1 Closing) */}
            {activeMeta.entryType === 'CLOSING' && (
              <div className="p-4 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-neutral-200 dark:border-neutral-800 pb-2">
                  <div>
                    <h5 className="text-xs font-bold text-neutral-950 dark:text-white">
                      Kiosk Daily Check (Closing Total − Opening Total · {formatDateIST(kioskClosingDate)})
                    </h5>
                    <p className="text-[11px] text-neutral-500">
                      Total Comparison Base: Closing Total must match Opening Total.
                    </p>
                  </div>
                  <div>
                    {kioskDailyCheckDiff === 0 ? (
                      <span className="inline-flex items-center px-2.5 py-1 rounded-md border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-300 font-semibold text-xs">
                        Matched
                      </span>
                    ) : (
                      <StatusText
                        status={
                          kioskCloseRec ? kioskCloseRec.approvalStatus : 'Pending Admin Approval'
                        }
                      />
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3 text-xs">
                  <div className="p-2.5 rounded-lg border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 space-y-1">
                    <div className="text-neutral-500 font-medium">Opening Total</div>
                    <div className="text-sm font-bold font-mono tabular-nums">{formatCurrency(kioskOpeningTotalForCheck)}</div>
                    <div className="text-[10px] text-neutral-500 truncate">{formatAmountInWordsINR(kioskOpeningTotalForCheck)}</div>
                  </div>

                  <div className="p-2.5 rounded-lg border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 space-y-1">
                    <div className="text-neutral-500 font-medium">Closing Total</div>
                    <div className="text-sm font-bold font-mono tabular-nums">{formatCurrency(kioskClosingTotalForCheck)}</div>
                    <div className="text-[10px] text-neutral-500 truncate">{formatAmountInWordsINR(kioskClosingTotalForCheck)}</div>
                  </div>

                  <div
                    className={`p-2.5 rounded-lg border space-y-1 ${
                      kioskDailyCheckDiff === 0
                        ? 'border-emerald-200 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-900 dark:text-emerald-200'
                        : 'border-amber-300 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/30 text-amber-900 dark:text-amber-200'
                    }`}
                  >
                    <div className="font-medium">Difference</div>
                    <div className="text-sm font-bold font-mono tabular-nums">
                      {kioskDailyCheckDiff === 0
                        ? `${formatCurrency(0)} · Matched`
                        : kioskDailyCheckDiff < 0
                          ? `-${formatCurrency(Math.abs(kioskDailyCheckDiff))}`
                          : `+${formatCurrency(kioskDailyCheckDiff)}`}
                    </div>
                    <div className="text-[10px] truncate">
                      {kioskDailyCheckDiff === 0
                        ? 'Zero Rupees Only'
                        : formatAmountInWordsINR(Math.abs(kioskDailyCheckDiff))}
                    </div>
                  </div>

                  <div className="p-2.5 rounded-lg border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 space-y-1">
                    <div className="text-neutral-500 font-medium">Kiosk Commission</div>
                    <div className="text-sm font-bold font-mono tabular-nums text-neutral-900 dark:text-white">
                      {formatCurrency(kioskCommissionRef)}
                    </div>
                    <div className="text-[10px] text-neutral-500 truncate">Reference Only · Excluded</div>
                  </div>
                </div>
              </div>
            )}
          </div>
        ) : (
          /* =========================================================================
             COUNTER-2 (Shop Cash) OPENING VIEW
             ========================================================================= */
          <div className="space-y-4">
            {renderDenominationTable(activeKey, activeDenom, activeInputDisabled)}

            <div className="p-3 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950 flex flex-wrap items-center justify-between text-xs">
              <span className="font-semibold text-neutral-900 dark:text-white">Counted Opening Cash</span>
              <span className="text-base font-bold font-mono tabular-nums">{formatCurrency(activeTotalCounted)}</span>
            </div>
          </div>
        )}

        {/* 4. ACTION BAR (Submit, Approve, Edit) */}
        <div className="flex flex-wrap items-center justify-end gap-2.5 pt-4 border-t border-neutral-200 dark:border-neutral-800">
          {!isActiveSaved && canSubmitCash && (
            <Button
              type="button"
              size="md"
              variant="primary"
              loading={savingKey === activeKey}
              disabled={
                Boolean(savingKey) ||
                (activeMeta.entryType === 'CLOSING' && !activeOpeningSavedForClosing) ||
                hasZeroDiffViolation
              }
              icon={<Save className="h-4 w-4" />}
              onClick={() => void handleSaveSection(activeMeta)}
            >
              {activeMeta.entryType === 'OPENING' ? 'Save & Lock Opening Cash' : 'Save Closing Cash'}
            </Button>
          )}

          {/* Admin-Only Approve Variance Action */}
          {activeExistingRecord &&
            canApproveVariance &&
            activeExistingRecord.approvalStatus === 'Pending Admin Approval' && (
              <Button
                type="button"
                size="md"
                variant="primary"
                loading={approvingCode === activeExistingRecord.closingCode}
                disabled={Boolean(approvingCode)}
                icon={<CheckCircle2 className="h-4 w-4" />}
                onClick={async () => {
                  setApprovingCode(activeExistingRecord.closingCode);
                  try {
                    const res = await erpApi.approveDailyCashCount(activeExistingRecord.closingCode);
                    await saveDailyCashToFirestore(res.data);
                    await fetchDateStatus(activeDate);
                    onRefreshFinance?.();
                    onShowToast('success', 'Cash Variance Approved', activeExistingRecord.closingCode);
                  } catch (err) {
                    onShowToast('error', 'Approval Failed', extractFriendlyErrorMessage(err));
                  } finally {
                    setApprovingCode(null);
                  }
                }}
              >
                Approve Variance (Admin)
              </Button>
            )}

          {/* Admin-Only Edit Locked Record Action */}
          {activeExistingRecord && canEditLocked && (
            <Button
              type="button"
              size="md"
              variant="outline"
              icon={<Pencil className="h-4 w-4" />}
              onClick={() => openEditModal(activeExistingRecord)}
            >
              Admin Edit Locked Record
            </Button>
          )}
        </div>
      </div>

      {/* 5. OTHER SECTIONS QUICK NAVIGATION LINKS */}
      {onNavigate && (
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl p-3.5 shadow-xs">
          <div className="text-[11px] uppercase tracking-wider font-semibold text-neutral-500 mb-2">
            Related Ledger Modules &amp; Accounts:
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onNavigate('transactions')}
              icon={<FileText className="h-3.5 w-3.5" />}
            >
              Transactions, Receipts &amp; Refunds
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onNavigate('expenses')}
              icon={<Wallet className="h-3.5 w-3.5" />}
            >
              Operating Expenses &amp; Disbursements
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onNavigate('banking-csp')}
              icon={<CreditCard className="h-3.5 w-3.5" />}
            >
              PNB CSP Isolated Desk
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onNavigate('income')}
              icon={<ArrowRight className="h-3.5 w-3.5" />}
            >
              Direct Service Income
            </Button>
          </div>
        </div>
      )}

      {/* 6. AUDIT HISTORY & PAST CLOSINGS TRAIL */}
      {dailyCashClosings.length > 0 && (
        <div className="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl overflow-hidden text-xs shadow-xs">
          <div className="px-4.5 py-3 border-b border-neutral-200 dark:border-neutral-800 font-semibold flex items-center justify-between">
            <span>Daily Cash Counting History &amp; Audit Trail ({dailyCashClosings.length})</span>
            <span className="text-[11px] font-mono text-neutral-500">Immutable Records</span>
          </div>
          <div className="divide-y divide-neutral-100 dark:divide-neutral-800">
            {dailyCashClosings.slice(0, 20).map((c) => {
              const isKiosk = c.counterCode === 'COUNTER-1';
              return (
                <div key={c.closingCode} className="p-3.5 sm:p-4 flex flex-wrap items-center justify-between gap-3 hover:bg-neutral-50/50 dark:hover:bg-neutral-800/20 transition-colors">
                  <div>
                    <div className="font-mono font-bold flex flex-wrap items-center gap-2 text-xs">
                      <span>{c.closingCode}</span>
                      <span>· {c.counterCode}</span>
                      {c.entryType && <span>· {c.entryType}</span>}
                      <span>· {formatDateIST(c.closingDate)}</span>
                      <StatusText status={c.approvalStatus} />
                    </div>
                    <div className="text-[11px] text-neutral-500 mt-1 font-mono tabular-nums">
                      {isKiosk && (c.accountBalance !== undefined || c.cashInHand !== undefined)
                        ? `A/c ${formatCurrency(c.accountBalance ?? 0)} + Cash ${formatCurrency(c.cashInHand ?? c.actualCashCount)} = Total ${formatCurrency(c.actualCashCount)}`
                        : `Expected ${formatCurrency(c.expectedCash)} · Counted ${formatCurrency(c.actualCashCount)}`}{' '}
                      · Diff {formatCurrency(c.cashDifference)} · By {c.submittedBy}
                      {c.editReason ? ` · Edit reason: ${c.editReason}` : ''}
                    </div>
                  </div>
                  <div className="font-mono font-bold text-sm tabular-nums text-neutral-950 dark:text-white">
                    {formatCurrency(c.actualCashCount)}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 7. ADMIN / MANAGER EDIT LOCKED CASH RECORD MODAL */}
      <Modal
        isOpen={Boolean(editingRecord)}
        onClose={() => setEditingRecord(null)}
        title={
          editingRecord
            ? `Edit Locked Cash Record · ${editingRecord.closingCode} (${editingRecord.counterCode})`
            : 'Edit Locked Cash Record'
        }
        description="Only Admin can edit locked Daily Cash Counting entries. All modifications require a mandatory reason and are written to the security audit trail."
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
                const isKiosk = editingRecord.counterCode === 'COUNTER-1';
                const res = await erpApi.editDailyCashCount(editingRecord.closingCode, {
                  ...(isKiosk
                    ? {
                        accountBalance: round2(Math.max(0, editAccountBalance)),
                        cashInHand: computeDenomTotal(editDenom),
                      }
                    : {}),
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
            className="space-y-3.5 text-xs"
          >
            {editingRecord.counterCode === 'COUNTER-1' && (
              <div>
                <label className="block text-[11px] font-medium text-neutral-600 dark:text-neutral-300 mb-1">
                  Kiosk Account Balance (₹)
                </label>
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  value={editAccountBalance}
                  onChange={(e) => setEditAccountBalance(Math.max(0, round2(Number(e.target.value) || 0)))}
                  className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded-md font-mono bg-white dark:bg-neutral-950 text-neutral-900 dark:text-white"
                />
                <div className="text-[11px] text-neutral-500 mt-1">
                  {formatAmountInWordsINR(editAccountBalance)}
                </div>
              </div>
            )}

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
                    className="w-full h-8 px-2 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950 font-mono text-right"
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
                  className="w-full h-8 px-2 border border-neutral-300 dark:border-neutral-700 rounded bg-white dark:bg-neutral-950 font-mono text-right"
                />
              </div>
            </div>

            {(() => {
              const cashTot = computeDenomTotal(editDenom);
              const grandEditTotal =
                editingRecord.counterCode === 'COUNTER-1'
                  ? round2(editAccountBalance + cashTot)
                  : cashTot;
              return (
                <div className="p-2.5 rounded-lg border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950 font-mono">
                  {editingRecord.counterCode === 'COUNTER-1' && (
                    <div className="text-[11px] text-neutral-500 mb-1">
                      Account Balance {formatCurrency(editAccountBalance)} + Cash in Hand {formatCurrency(cashTot)}
                    </div>
                  )}
                  Updated Total: <strong>{formatCurrency(grandEditTotal)}</strong>
                  <div className="text-[11px] font-sans text-neutral-500 mt-0.5">
                    {formatAmountInWordsINR(grandEditTotal)}
                  </div>
                </div>
              );
            })()}

            <div>
              <label className="block font-medium mb-1 text-neutral-700 dark:text-neutral-300">
                Mandatory Audit Edit Reason *
              </label>
              <input
                required
                minLength={3}
                value={editReason}
                onChange={(e) => setEditReason(e.target.value)}
                placeholder="Reason for modifying locked cash record..."
                className="w-full h-9 px-3 border border-neutral-300 dark:border-neutral-700 rounded-md bg-white dark:bg-neutral-950"
              />
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-neutral-200 dark:border-neutral-800">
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

      {/* 8. PER-SECTION CASH COUNTING SLIP PRINT MODAL */}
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

              {printSlipData.meta.counterCode === 'COUNTER-1' && (
                <div className="border border-neutral-300 rounded p-2.5 bg-neutral-50 space-y-1">
                  <div className="flex justify-between font-mono">
                    <span>Kiosk Account Balance:</span>
                    <strong>{formatCurrency(printSlipData.accountBalance ?? 0)}</strong>
                  </div>
                  <div className="text-[11px] text-neutral-600">
                    {formatAmountInWordsINR(printSlipData.accountBalance ?? 0)}
                  </div>
                </div>
              )}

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
                {printSlipData.meta.counterCode === 'COUNTER-1' && (
                  <div className="flex justify-between font-mono">
                    <span>Physical Cash in Hand:</span>
                    <span>
                      {formatCurrency(printSlipData.cashInHand ?? 0)} ({formatAmountInWordsINR(printSlipData.cashInHand ?? 0)})
                    </span>
                  </div>
                )}
                <div className="flex justify-between font-bold text-sm font-mono">
                  <span>{printSlipData.meta.counterCode === 'COUNTER-1' ? 'Grand Counter Total:' : 'Counted Total:'}</span>
                  <span>{formatCurrency(printSlipData.countedTotal)}</span>
                </div>
                <div>In Words: <strong>{formatAmountInWordsINR(printSlipData.countedTotal)}</strong></div>
                {printSlipData.expectedCash !== null && (
                  <>
                    <div className="flex justify-between font-mono pt-1 border-t border-neutral-200">
                      <span>
                        {printSlipData.meta.counterCode === 'COUNTER-1'
                          ? 'Comparison Base (Opening Total):'
                          : 'Expected Cash:'}
                      </span>
                      <span>{formatCurrency(printSlipData.expectedCash)}</span>
                    </div>
                    <div className="flex justify-between font-mono">
                      <span>Difference:</span>
                      <span>
                        {printSlipData.meta.counterCode === 'COUNTER-1' && (printSlipData.difference ?? 0) === 0
                          ? 'Matched (₹0.00)'
                          : formatCurrency(printSlipData.difference ?? 0)}
                      </span>
                    </div>
                    {printSlipData.meta.counterCode === 'COUNTER-1' &&
                      printSlipData.kioskCommissionRef !== undefined && (
                        <div className="flex justify-between font-mono text-[11px] text-neutral-600">
                          <span>Kiosk Commission (Reference Only):</span>
                          <span>{formatCurrency(printSlipData.kioskCommissionRef)}</span>
                        </div>
                      )}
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
