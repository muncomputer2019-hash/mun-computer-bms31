import crypto from 'node:crypto';
import { sanitizeText } from './crypto.js';
import type { ErpStore } from './erpStore.js';
import type { ErpApplication, ErpCustomer, ErpFeedbackRecord } from './erpTypes.js';
import type {
  CampaignRateAuditRecord,
  CustomerRewardsOverview,
  CustomerWalletSummary,
  InvoiceRewardsBreakdown,
  ReferralEarningRecord,
  ReferralRatePolicy,
  ReferralRateType,
  RewardCampaignSettings,
  RewardLedgerEntry,
  RewardWalletType,
  ScratchCardRecord,
  ScratchPrizeTier,
} from '../shared/rewardsTypes.js';

import {
  commitDirectOpsAtomic,
  hasContextDurableOrUncertainWrites,
  operationContextStorage,
} from './firestoreRepo.js';

const pendingExpiryWrites = new WeakMap<
  ErpStore,
  { cards: Map<string, ScratchCardRecord>; ledgers: Map<string, RewardLedgerEntry> }
>();

export async function flushPendingRewardExpiryWrites(erp: ErpStore): Promise<void> {
  const bucket = pendingExpiryWrites.get(erp);
  if (!bucket || (bucket.cards.size === 0 && bucket.ledgers.size === 0)) return;
  const cards = Array.from(bucket.cards.values());
  const ledgers = Array.from(bucket.ledgers.values());
  bucket.cards.clear();
  bucket.ledgers.clear();
  await commitDirectOpsAtomic({
    label: 'rewards/expiry_flush',
    ops: [
      ...cards.map((c) => ({
        collection: 'rewardScratchCards',
        docId: c.cardId,
        data: c as unknown as Record<string, unknown>,
      })),
      ...ledgers.map((l) => ({
        collection: 'rewardLedger',
        docId: l.ledgerId,
        data: l as unknown as Record<string, unknown>,
      })),
    ],
  });
}

function round2(n: number): number {
  return Math.round((Number.isFinite(Number(n)) ? Number(n) : 0) * 100) / 100;
}

export function resolveCustomerFirebaseUid(erp: ErpStore, customerId: string): string {
  const customer = erp.customers.find((c) => c.customerId === customerId && !c.deletedAt);
  if (customer?.portalUid && customer.portalUid.trim()) {
    return customer.portalUid.trim();
  }
  const normMob = String(customer?.mobile || '').replace(/\D/g, '').slice(-10);
  const users = erp.securityStore?.users || [];
  const matchedUser = users.find((u) => {
    if (u.userId === customer?.portalUid || u.userId === customerId) return true;
    if (normMob && u.role === 'CUSTOMER') {
      return String(u.mobile || '').replace(/\D/g, '').slice(-10) === normMob;
    }
    return false;
  });
  return matchedUser?.firebaseUid?.trim() || '';
}

export function getTodayIstDateStr(date = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const y = parts.find((p) => p.type === 'year')?.value || '2026';
    const m = parts.find((p) => p.type === 'month')?.value || '01';
    const d = parts.find((p) => p.type === 'day')?.value || '01';
    return `${y}-${m}-${d}`;
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

export function addDaysToIsoTimestamp(baseIso: string, days: number): string {
  const dt = new Date(baseIso);
  if (Number.isNaN(dt.getTime())) return new Date(Date.now() + days * 86_400_000).toISOString();
  dt.setUTCDate(dt.getUTCDate() + Math.max(1, Math.round(days)));
  return dt.toISOString();
}

export function generateCustomerReferralCode(customerId: string): string {
  const clean = String(customerId || '').trim().toUpperCase();
  if (clean.startsWith('MCC-')) {
    return `REF-${clean.slice(4)}`;
  }
  return `REF-${clean.replace(/[^A-Z0-9-]/g, '') || crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

export function resolveCustomerByReferralInput(
  erp: ErpStore,
  rawCode: string
): ErpCustomer | undefined {
  const trimmed = String(rawCode || '').trim();
  if (!trimmed) return undefined;
  const upper = trimmed.toUpperCase();
  const digits = trimmed.replace(/\D/g, '').slice(-10);

  return erp.customers.find((c) => {
    if (c.deletedAt || c.isArchived) return false;
    const cCode = (c.referralCode || generateCustomerReferralCode(c.customerId)).toUpperCase();
    const cRef = String(c.referenceNo || '').toUpperCase();
    const cId = String(c.customerId || '').toUpperCase();
    const cMob = String(c.mobile || '').replace(/\D/g, '').slice(-10);
    return (
      cCode === upper ||
      cId === upper ||
      (cRef && cRef === upper) ||
      (digits.length === 10 && cMob === digits)
    );
  });
}

export function validateAndBindReferralForNewCustomer(params: {
  erp: ErpStore;
  referredByCode?: string;
  mobile: string;
  email?: string;
  aadhaarLast4?: string;
  candidateCustomerId?: string;
}): {
  valid: boolean;
  error?: string;
  referrer?: ErpCustomer;
  referralCodeUsed?: string;
} {
  const code = String(params.referredByCode ?? '').trim();
  if (!code) {
    return { valid: true };
  }
  const referrer = resolveCustomerByReferralInput(params.erp, code);
  if (!referrer) {
    return {
      valid: false,
      error: `Invalid referral code "${sanitizeText(code)}". Please verify the referrer code or mobile number.`,
    };
  }
  if (referrer.status !== 'Active') {
    return {
      valid: false,
      error: 'The selected referrer customer account is not active.',
    };
  }

  const normMob = String(params.mobile || '').replace(/\D/g, '').slice(-10);
  const refMob = String(referrer.mobile || '').replace(/\D/g, '').slice(-10);
  if (normMob && refMob && normMob === refMob) {
    return {
      valid: false,
      error: 'Self-referral is not allowed (mobile number matches referrer).',
    };
  }
  if (
    params.candidateCustomerId &&
    referrer.customerId.toUpperCase() === params.candidateCustomerId.toUpperCase()
  ) {
    return {
      valid: false,
      error: 'Self-referral is not allowed.',
    };
  }
  if (
    params.email &&
    referrer.email &&
    params.email.trim().toLowerCase() === referrer.email.trim().toLowerCase()
  ) {
    return {
      valid: false,
      error: 'Self-referral is not allowed (email matches referrer).',
    };
  }
  if (
    params.aadhaarLast4 &&
    referrer.aadhaarLast4 &&
    params.aadhaarLast4 === referrer.aadhaarLast4 &&
    normMob === refMob
  ) {
    return {
      valid: false,
      error: 'Self-referral is not allowed.',
    };
  }

  return {
    valid: true,
    referrer,
    referralCodeUsed: referrer.referralCode || generateCustomerReferralCode(referrer.customerId),
  };
}

export function expireDueScratchCardsForCustomer(
  erp: ErpStore,
  customerId?: string,
  nowIso = new Date().toISOString(),
  actorUserId = 'SYSTEM'
): number {
  const nowMs = Date.parse(nowIso) || Date.now();
  let expiredCount = 0;

  for (const card of erp.scratchCards) {
    if (customerId && card.customerId !== customerId) continue;
    if (card.status === 'EXPIRED' || card.status === 'REVERSED') continue;
    const expMs = Date.parse(card.expiresAt);
    if (!Number.isFinite(expMs) || expMs > nowMs) continue;

    const remaining = round2(Math.max(0, card.remainingAmount));
    const ownerUid = card.customerUid || resolveCustomerFirebaseUid(erp, card.customerId);
    if (ownerUid && !card.customerUid) card.customerUid = ownerUid;
    card.status = 'EXPIRED';
    let createdExpiryLedger: RewardLedgerEntry | null = null;
    if (card.outcome === 'WON' && remaining > 0) {
      card.redemptionStatus = 'EXPIRED';
      const idemKey = `EXPIRY:${card.cardId}`;
      if (!erp.rewardLedger.some((e) => e.idempotencyKey === idemKey)) {
        const currentBal = getWalletBalanceFromLedger(erp, card.customerId, 'SCRATCH');
        const nextBal = round2(Math.max(0, currentBal - remaining));
        createdExpiryLedger = {
          ledgerId: `LED-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
          customerId: card.customerId,
          ...(ownerUid ? { customerUid: ownerUid } : {}),
          walletType: 'SCRATCH',
          entryType: 'EXPIRY',
          amount: remaining,
          signedAmount: -remaining,
          balanceAfter: nextBal,
          remainingAmount: 0,
          sourceRef: card.invoiceNo || card.applicationNo || card.cardId,
          invoiceNo: card.invoiceNo,
          applicationNo: card.applicationNo,
          cardId: card.cardId,
          status: 'EXPIRED',
          expiresAt: card.expiresAt,
          reason: `Scratch card ${card.cardId} expired after validity window`,
          actorUserId,
          idempotencyKey: idemKey,
          createdAt: nowIso,
        };
        erp.rewardLedger.unshift(createdExpiryLedger);
      }
      expiredCount += 1;
    } else if (card.outcome === 'CONSOLATION') {
      card.redemptionStatus = 'NONE';
    }
    let bucket = pendingExpiryWrites.get(erp);
    if (!bucket) {
      bucket = { cards: new Map(), ledgers: new Map() };
      pendingExpiryWrites.set(erp, bucket);
    }
    bucket.cards.set(card.cardId, card);
    if (createdExpiryLedger) {
      bucket.ledgers.set(createdExpiryLedger.ledgerId, createdExpiryLedger);
    }
  }
  return expiredCount;
}

export function getWalletBalanceFromLedger(
  erp: ErpStore,
  customerId: string,
  walletType: RewardWalletType
): number {
  const sum = erp.rewardLedger
    .filter(
      (e) =>
        e.customerId === customerId &&
        e.walletType === walletType &&
        e.status !== 'PENDING'
    )
    .reduce((acc, e) => acc + (Number(e.signedAmount) || 0), 0);
  return round2(Math.max(0, sum));
}

export function getCustomerAvailableScratchBalance(
  erp: ErpStore,
  customerId: string,
  nowIso = new Date().toISOString()
): number {
  expireDueScratchCardsForCustomer(erp, customerId, nowIso);
  const nowMs = Date.parse(nowIso) || Date.now();
  const cardSum = erp.scratchCards
    .filter(
      (c) =>
        c.customerId === customerId &&
        c.status === 'SCRATCHED' &&
        c.outcome === 'WON' &&
        c.remainingAmount > 0 &&
        Date.parse(c.expiresAt) > nowMs
    )
    .reduce((acc, c) => acc + round2(c.remainingAmount), 0);
  return round2(Math.max(0, cardSum));
}

export function getCustomerAvailableReferralBalance(
  erp: ErpStore,
  customerId: string
): number {
  return getWalletBalanceFromLedger(erp, customerId, 'REFERRAL');
}

export function computeWalletSummary(
  erp: ErpStore,
  customerId: string,
  walletType: RewardWalletType,
  nowIso = new Date().toISOString()
): CustomerWalletSummary {
  if (walletType === 'SCRATCH') {
    expireDueScratchCardsForCustomer(erp, customerId, nowIso);
  }
  const nowMs = Date.parse(nowIso) || Date.now();
  const entries = erp.rewardLedger.filter(
    (e) => e.customerId === customerId && e.walletType === walletType
  );

  const totalEarned = round2(
    entries
      .filter((e) => (e.entryType === 'EARN' || (e.entryType === 'ADJUSTMENT' && e.signedAmount > 0)) && e.status !== 'PENDING')
      .reduce((acc, e) => acc + Math.max(0, e.signedAmount), 0)
  );
  const totalRedeemed = round2(
    entries
      .filter((e) => e.entryType === 'REDEEM')
      .reduce((acc, e) => acc + Math.abs(e.signedAmount), 0)
  );
  const expiredAmount = round2(
    entries
      .filter((e) => e.entryType === 'EXPIRY')
      .reduce((acc, e) => acc + Math.abs(e.signedAmount), 0)
  );
  const reversedAmount = round2(
    entries
      .filter((e) => e.entryType === 'REVERSAL')
      .reduce((acc, e) => acc + Math.abs(e.signedAmount), 0)
  );

  let availableBalance = 0;
  let pendingBalance = 0;
  let nextExpiryAt: string | null = null;

  if (walletType === 'SCRATCH') {
    const activeCards = erp.scratchCards.filter(
      (c) =>
        c.customerId === customerId &&
        c.status === 'SCRATCHED' &&
        c.outcome === 'WON' &&
        c.remainingAmount > 0 &&
        Date.parse(c.expiresAt) > nowMs
    );
    availableBalance = round2(activeCards.reduce((acc, c) => acc + c.remainingAmount, 0));
    pendingBalance = round2(
      erp.scratchCards
        .filter(
          (c) =>
            c.customerId === customerId &&
            c.status === 'UNSCRATCHED' &&
            c.outcome === 'WON' &&
            Date.parse(c.expiresAt) > nowMs
        )
        .reduce((acc, c) => acc + c.prizeAmount, 0)
    );
    if (activeCards.length > 0) {
      nextExpiryAt = activeCards
        .map((c) => c.expiresAt)
        .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
    }
  } else {
    availableBalance = getCustomerAvailableReferralBalance(erp, customerId);
    pendingBalance = round2(
      erp.referralEarnings
        .filter((r) => r.referrerCustomerId === customerId && r.status === 'PENDING')
        .reduce((acc, r) => acc + r.earnedAmount, 0)
    );
  }

  return {
    walletType,
    totalEarned,
    availableBalance,
    pendingBalance,
    totalRedeemed,
    expiredAmount,
    reversedAmount,
    nextExpiryAt,
  };
}

export function getCustomerRewardsOverview(
  erp: ErpStore,
  customerId: string
): CustomerRewardsOverview | null {
  const customer = erp.customers.find((c) => c.customerId === customerId && !c.deletedAt);
  if (!customer) return null;
  const nowIso = new Date().toISOString();
  const scratchWallet = computeWalletSummary(erp, customerId, 'SCRATCH', nowIso);
  const referralWallet = computeWalletSummary(erp, customerId, 'REFERRAL', nowIso);
  const referredCustomersCount = erp.customers.filter(
    (c) => !c.deletedAt && c.referredByCustomerId === customerId
  ).length;

  return {
    customerId: customer.customerId,
    customerName: customer.fullName,
    referralCode: customer.referralCode || generateCustomerReferralCode(customer.customerId),
    referredByCustomerId: customer.referredByCustomerId ?? null,
    referralCodeUsed: customer.referralCodeUsed ?? null,
    referredAt: customer.referredAt ?? null,
    referralLocked: Boolean(customer.referralLocked || customer.referredByCustomerId),
    referredCustomersCount,
    scratchWallet,
    referralWallet,
    combinedAvailableBalance: round2(scratchWallet.availableBalance + referralWallet.availableBalance),
    scratchCards: erp.scratchCards
      .filter((c) => c.customerId === customerId)
      .sort((a, b) => Date.parse(b.issuedAt) - Date.parse(a.issuedAt)),
    referralEarnings: erp.referralEarnings
      .filter((r) => r.referrerCustomerId === customerId)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
    ledgerEntries: erp.rewardLedger
      .filter((e) => e.customerId === customerId)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
  };
}

export function isCampaignWithinSchedule(
  settings: RewardCampaignSettings,
  dateStr = getTodayIstDateStr()
): { active: boolean; reason?: string } {
  if (settings.paused) {
    return { active: false, reason: 'Rewards campaign is currently paused by Admin.' };
  }
  if (settings.campaignStartDate && dateStr < settings.campaignStartDate) {
    return { active: false, reason: `Campaign starts on ${settings.campaignStartDate}.` };
  }
  if (settings.campaignEndDate && dateStr > settings.campaignEndDate) {
    return { active: false, reason: `Campaign ended on ${settings.campaignEndDate}.` };
  }
  return { active: true };
}

export function isServiceEligibleForRewards(
  settings: RewardCampaignSettings,
  serviceIds: string[]
): boolean {
  if (settings.eligibleServiceIds === 'ALL') return true;
  if (!Array.isArray(settings.eligibleServiceIds) || settings.eligibleServiceIds.length === 0) {
    return false;
  }
  const allowed = new Set(settings.eligibleServiceIds);
  return serviceIds.some((sid) => allowed.has(sid));
}

export function previewInvoiceRewards(
  erp: ErpStore,
  params: {
    customerId: string;
    serviceIds: string[];
    serviceChargeAmount: number;
    govtFeeAmount?: number;
    otherChargesAmount?: number;
    manualDiscountType?: 'FLAT' | 'PERCENT';
    manualDiscountValue?: number;
    useScratchReward?: boolean;
    useReferralReward?: boolean;
    applyRewards?: boolean;
  }
): InvoiceRewardsBreakdown {
  const settings = erp.rewardCampaignSettings;
  const serviceChargeAmount = round2(Math.max(0, Number(params.serviceChargeAmount || 0)));
  const govtFeeAmount = round2(Math.max(0, Number(params.govtFeeAmount || 0)));
  const otherChargesAmount = round2(Math.max(0, Number(params.otherChargesAmount || 0)));
  const grossBillAmount = round2(serviceChargeAmount + govtFeeAmount + otherChargesAmount);

  const manualRaw = Math.max(0, Number(params.manualDiscountValue || 0));
  const manualDiscountAmount = round2(
    Math.min(
      grossBillAmount,
      params.manualDiscountType === 'PERCENT'
        ? (grossBillAmount * Math.min(100, manualRaw)) / 100
        : manualRaw
    )
  );

  const nowIso = new Date().toISOString();
  const availableScratchBalance = params.customerId
    ? getCustomerAvailableScratchBalance(erp, params.customerId, nowIso)
    : 0;
  const availableReferralBalance = params.customerId
    ? getCustomerAvailableReferralBalance(erp, params.customerId)
    : 0;

  const scheduleCheck = isCampaignWithinSchedule(settings);
  let eligibleForRewards = scheduleCheck.active;
  let ineligibleReason = scheduleCheck.reason;

  if (eligibleForRewards && grossBillAmount < (settings.minInvoiceAmount || 0)) {
    eligibleForRewards = false;
    ineligibleReason = `Minimum invoice amount ₹${settings.minInvoiceAmount} required for reward redemption.`;
  }
  if (
    eligibleForRewards &&
    params.serviceIds.length > 0 &&
    !isServiceEligibleForRewards(settings, params.serviceIds)
  ) {
    eligibleForRewards = false;
    ineligibleReason = 'Selected service(s) are not included in the reward redemption rules.';
  }

  const defaultApply =
    params.applyRewards !== undefined
      ? Boolean(params.applyRewards)
      : settings.applyMode === 'AUTO';
  const wantScratch =
    params.useScratchReward !== undefined ? Boolean(params.useScratchReward) : defaultApply;
  const wantReferral =
    params.useReferralReward !== undefined ? Boolean(params.useReferralReward) : defaultApply;

  const remainingAfterManual = round2(Math.max(0, grossBillAmount - manualDiscountAmount));
  const maxRewardCap =
    settings.maxDiscountPerInvoice !== null &&
    settings.maxDiscountPerInvoice !== undefined &&
    Number(settings.maxDiscountPerInvoice) > 0
      ? round2(Math.min(remainingAfterManual, Number(settings.maxDiscountPerInvoice)))
      : remainingAfterManual;

  let scratchDiscountAmount = 0;
  let referralDiscountAmount = 0;
  const allocations: InvoiceRewardsBreakdown['allocations'] = [];

  if (eligibleForRewards && maxRewardCap > 0) {
    const potentialScratch =
      wantScratch && settings.scratchEnabled
        ? round2(Math.min(availableScratchBalance, maxRewardCap))
        : 0;
    const potentialReferral =
      wantReferral && settings.referralEnabled
        ? round2(Math.min(availableReferralBalance, maxRewardCap))
        : 0;

    if (!settings.allowStacking) {
      if (potentialScratch >= potentialReferral && potentialScratch > 0) {
        scratchDiscountAmount = potentialScratch;
      } else if (potentialReferral > 0) {
        referralDiscountAmount = potentialReferral;
      }
    } else {
      scratchDiscountAmount = potentialScratch;
      const remCap = round2(Math.max(0, maxRewardCap - scratchDiscountAmount));
      referralDiscountAmount = round2(Math.min(potentialReferral, remCap));
    }

    if (scratchDiscountAmount > 0) {
      let left = scratchDiscountAmount;
      const activeCards = erp.scratchCards
        .filter(
          (c) =>
            c.customerId === params.customerId &&
            c.status === 'SCRATCHED' &&
            c.outcome === 'WON' &&
            c.remainingAmount > 0 &&
            Date.parse(c.expiresAt) > Date.parse(nowIso)
        )
        .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));
      for (const card of activeCards) {
        if (left <= 0) break;
        const take = round2(Math.min(left, card.remainingAmount));
        if (!settings.allowPartialRedemption && take < card.remainingAmount) {
          continue;
        }
        if (take > 0) {
          allocations.push({ walletType: 'SCRATCH', sourceId: card.cardId, amount: take });
          left = round2(left - take);
        }
      }
      // If partial redemption was disallowed and not all scratchDiscountAmount could be matched cleanly:
      scratchDiscountAmount = round2(
        allocations.filter((a) => a.walletType === 'SCRATCH').reduce((s, a) => s + a.amount, 0)
      );
      if (settings.allowStacking && wantReferral && settings.referralEnabled) {
        const remCap = round2(Math.max(0, maxRewardCap - scratchDiscountAmount));
        referralDiscountAmount = round2(Math.min(availableReferralBalance, remCap));
      }
    }
    if (referralDiscountAmount > 0) {
      allocations.push({
        walletType: 'REFERRAL',
        sourceId: 'REFERRAL_WALLET',
        amount: referralDiscountAmount,
      });
    }
  }

  const totalRewardDiscountAmount = round2(scratchDiscountAmount + referralDiscountAmount);
  const totalDiscountAmount = round2(
    Math.min(grossBillAmount, manualDiscountAmount + totalRewardDiscountAmount)
  );
  const finalPayableAmount = round2(Math.max(0, grossBillAmount - totalDiscountAmount));

  return {
    serviceChargeAmount,
    govtFeeAmount,
    otherChargesAmount,
    grossBillAmount,
    manualDiscountAmount,
    scratchDiscountAmount,
    referralDiscountAmount,
    totalRewardDiscountAmount,
    totalDiscountAmount,
    finalPayableAmount,
    availableScratchBalance,
    availableReferralBalance,
    applyMode: settings.applyMode,
    eligibleForRewards,
    ineligibleReason,
    allocations,
  };
}

export async function redeemRewardsForInvoice(
  erp: ErpStore,
  params: {
    customerId: string;
    invoiceRef: string; // applicationNo or cscOrderId
    invoiceNo?: string;
    applicationNo?: string;
    scratchDiscountAmount: number;
    referralDiscountAmount: number;
    actorUserId: string;
  }
): Promise<{
  alreadyRedeemed: boolean;
  scratchRedeemed: number;
  referralRedeemed: number;
}> {
  return erp.runRewardAtomic(async () => {
    const idemScratch = `REDEEM-SCRATCH:${params.invoiceRef}`;
    const idemReferral = `REDEEM-REFERRAL:${params.invoiceRef}`;
    const existingScratch = erp.rewardLedger.find((e) => e.idempotencyKey === idemScratch);
    const existingReferral = erp.rewardLedger.find((e) => e.idempotencyKey === idemReferral);
    if (existingScratch || existingReferral) {
      return {
        alreadyRedeemed: true,
        scratchRedeemed: existingScratch ? Math.abs(existingScratch.signedAmount) : 0,
        referralRedeemed: existingReferral ? Math.abs(existingReferral.signedAmount) : 0,
      };
    }

    const nowIso = new Date().toISOString();
    expireDueScratchCardsForCustomer(erp, params.customerId, nowIso, params.actorUserId);
    await flushPendingRewardExpiryWrites(erp);
    const ownerUid = resolveCustomerFirebaseUid(erp, params.customerId);

    const targetScratch = round2(Math.max(0, params.scratchDiscountAmount));
    const targetReferral = round2(Math.max(0, params.referralDiscountAmount));

    const touchedCards: Array<{
      card: ScratchCardRecord;
      prevRedeemed: number;
      prevRemaining: number;
      prevRedemptionStatus: ScratchCardRecord['redemptionStatus'];
    }> = [];
    const createdLedgerEntries: RewardLedgerEntry[] = [];

    let scratchRedeemed = 0;
    if (targetScratch > 0) {
      const availableScratch = getCustomerAvailableScratchBalance(erp, params.customerId, nowIso);
      if (targetScratch > availableScratch + 0.009) {
        throw new Error(
          `Insufficient active Scratch Card reward balance (available ₹${availableScratch}, required ₹${targetScratch}).`
        );
      }
      let remainingNeed = targetScratch;
      const activeCards = erp.scratchCards
        .filter(
          (c) =>
            c.customerId === params.customerId &&
            c.status === 'SCRATCHED' &&
            c.outcome === 'WON' &&
            c.remainingAmount > 0 &&
            Date.parse(c.expiresAt) > Date.parse(nowIso)
        )
        .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));

      for (const card of activeCards) {
        if (remainingNeed <= 0) break;
        const deduct = round2(Math.min(remainingNeed, card.remainingAmount));
        if (deduct <= 0) continue;
        touchedCards.push({
          card,
          prevRedeemed: card.redeemedAmount,
          prevRemaining: card.remainingAmount,
          prevRedemptionStatus: card.redemptionStatus,
        });
        if (ownerUid && !card.customerUid) card.customerUid = ownerUid;
        card.redeemedAmount = round2(card.redeemedAmount + deduct);
        card.remainingAmount = round2(Math.max(0, card.remainingAmount - deduct));
        card.redemptionStatus = card.remainingAmount <= 0 ? 'REDEEMED' : 'PARTIALLY_REDEEMED';
        remainingNeed = round2(remainingNeed - deduct);
        scratchRedeemed = round2(scratchRedeemed + deduct);
      }

      if (scratchRedeemed > 0) {
        const currBal = getWalletBalanceFromLedger(erp, params.customerId, 'SCRATCH');
        const balAfter = round2(Math.max(0, currBal - scratchRedeemed));
        const ledgerEntry: RewardLedgerEntry = {
          ledgerId: `LED-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
          customerId: params.customerId,
          ...(ownerUid ? { customerUid: ownerUid } : {}),
          walletType: 'SCRATCH',
          entryType: 'REDEEM',
          amount: scratchRedeemed,
          signedAmount: -scratchRedeemed,
          balanceAfter: balAfter,
          sourceRef: params.invoiceRef,
          invoiceNo: params.invoiceNo,
          applicationNo: params.applicationNo,
          status: 'POSTED',
          reason: `Redeemed Scratch Card reward on invoice ${params.invoiceNo || params.invoiceRef}`,
          actorUserId: params.actorUserId,
          idempotencyKey: idemScratch,
          createdAt: nowIso,
        };
        erp.rewardLedger.unshift(ledgerEntry);
        createdLedgerEntries.push(ledgerEntry);
      }
    }

    let referralRedeemed = 0;
    if (targetReferral > 0) {
      const availableReferral = getCustomerAvailableReferralBalance(erp, params.customerId);
      if (targetReferral > availableReferral + 0.009) {
        for (const t of touchedCards) {
          t.card.redeemedAmount = t.prevRedeemed;
          t.card.remainingAmount = t.prevRemaining;
          t.card.redemptionStatus = t.prevRedemptionStatus;
        }
        for (const le of createdLedgerEntries) {
          const idx = erp.rewardLedger.indexOf(le);
          if (idx >= 0) erp.rewardLedger.splice(idx, 1);
        }
        throw new Error(
          `Insufficient Referral Reward balance (available ₹${availableReferral}, required ₹${targetReferral}).`
        );
      }
      referralRedeemed = targetReferral;
      const balAfter = round2(Math.max(0, availableReferral - referralRedeemed));
      const refEntry: RewardLedgerEntry = {
        ledgerId: `LED-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
        customerId: params.customerId,
        ...(ownerUid ? { customerUid: ownerUid } : {}),
        walletType: 'REFERRAL',
        entryType: 'REDEEM',
        amount: referralRedeemed,
        signedAmount: -referralRedeemed,
        balanceAfter: balAfter,
        sourceRef: params.invoiceRef,
        invoiceNo: params.invoiceNo,
        applicationNo: params.applicationNo,
        status: 'POSTED',
        reason: `Redeemed Referral reward on invoice ${params.invoiceNo || params.invoiceRef}`,
        actorUserId: params.actorUserId,
        idempotencyKey: idemReferral,
        createdAt: nowIso,
      };
      erp.rewardLedger.unshift(refEntry);
      createdLedgerEntries.push(refEntry);
    }

    try {
      await commitDirectOpsAtomic({
        label: 'rewards redeem invoice',
        actorUserId: params.actorUserId,
        ops: [
          ...touchedCards.map((t) => ({
            collection: 'rewardScratchCards',
            docId: t.card.cardId,
            data: t.card as unknown as Record<string, unknown>,
          })),
          ...createdLedgerEntries.map((le) => ({
            collection: 'rewardLedger',
            docId: le.ledgerId,
            data: le as unknown as Record<string, unknown>,
          })),
        ],
      });
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        for (const t of touchedCards) {
          t.card.redeemedAmount = t.prevRedeemed;
          t.card.remainingAmount = t.prevRemaining;
          t.card.redemptionStatus = t.prevRedemptionStatus;
        }
        for (const le of createdLedgerEntries) {
          const idx = erp.rewardLedger.indexOf(le);
          if (idx >= 0) erp.rewardLedger.splice(idx, 1);
        }
      }
      throw err;
    }

    return {
      alreadyRedeemed: false,
      scratchRedeemed,
      referralRedeemed,
    };
  });
}

export function getDailyScratchPoolStats(erp: ErpStore, campaignDate = getTodayIstDateStr()) {
  const settings = erp.rewardCampaignSettings;
  const todaysCards = erp.scratchCards.filter(
    (c) => c.campaignDate === campaignDate && c.status !== 'REVERSED'
  );
  const wonCards = todaysCards.filter((c) => c.outcome === 'WON');
  const totalAllocatedToday = round2(wonCards.reduce((s, c) => s + c.prizeAmount, 0));
  const remainingBudget = round2(Math.max(0, settings.dailyPoolAmount - totalAllocatedToday));

  const tierStats = settings.prizeTiers.map((tier) => {
    const used = wonCards.filter((c) => round2(c.prizeAmount) === round2(tier.amount)).length;
    return {
      ...tier,
      usedCount: used,
      remainingCount: Math.max(0, tier.count - used),
    };
  });

  return {
    campaignDate,
    dailyPoolAmount: settings.dailyPoolAmount,
    totalAllocatedToday,
    remainingBudget,
    totalCardsIssuedToday: todaysCards.length,
    winnersToday: wonCards.length,
    consolationsToday: todaysCards.filter((c) => c.outcome === 'CONSOLATION').length,
    tierStats,
  };
}

export async function issueScratchCardForInvoice(
  erp: ErpStore,
  params: {
    customerId: string;
    invoiceRef: string;
    invoiceNo?: string;
    applicationNo?: string;
    cscOrderId?: string;
    sourceTxnId?: string;
    serviceIds: string[];
    serviceName: string;
    invoiceNetAmount: number;
    actorUserId: string;
  }
): Promise<{ card: ScratchCardRecord | null; alreadyIssued: boolean; skippedReason?: string }> {
  return erp.runRewardAtomic(async () => {
    const idemKey = `SCRATCH-CARD:${params.invoiceRef}`;
    const existing = erp.scratchCards.find((c) => c.idempotencyKey === idemKey);
    if (existing) {
      return { card: existing, alreadyIssued: true };
    }

    const settings = erp.rewardCampaignSettings;
    if (!settings.scratchEnabled) {
      return { card: null, alreadyIssued: false, skippedReason: 'Scratch Card feature disabled.' };
    }
    const campaignDate = getTodayIstDateStr();
    const sched = isCampaignWithinSchedule(settings, campaignDate);
    if (!sched.active) {
      return { card: null, alreadyIssued: false, skippedReason: sched.reason };
    }
    if (params.invoiceNetAmount < (settings.minInvoiceAmount || 0)) {
      return {
        card: null,
        alreadyIssued: false,
        skippedReason: `Invoice net amount ₹${params.invoiceNetAmount} below minimum ₹${settings.minInvoiceAmount}.`,
      };
    }
    if (params.serviceIds.length > 0 && !isServiceEligibleForRewards(settings, params.serviceIds)) {
      return { card: null, alreadyIssued: false, skippedReason: 'Service not eligible for campaign.' };
    }

    const customer = erp.customers.find((c) => c.customerId === params.customerId && !c.deletedAt);
    if (!customer) {
      return { card: null, alreadyIssued: false, skippedReason: 'Customer not found.' };
    }
    const ownerUid = resolveCustomerFirebaseUid(erp, customer.customerId);

    const stats = getDailyScratchPoolStats(erp, campaignDate);
    const remainingPrizes: number[] = [];
    for (const ts of stats.tierStats) {
      if (ts.amount > 0 && ts.amount <= stats.remainingBudget) {
        for (let i = 0; i < ts.remainingCount; i += 1) {
          remainingPrizes.push(round2(ts.amount));
        }
      }
    }

    let prizeAmount = 0;
    if (remainingPrizes.length > 0 && stats.remainingBudget > 0) {
      const remainingConsolationSlots = Math.max(
        0,
        (settings.consolationPoolSlots ?? 10) - stats.consolationsToday
      );
      const totalTickets = remainingPrizes.length + remainingConsolationSlots;
      const pick = crypto.randomInt(0, Math.max(1, totalTickets));
      if (pick < remainingPrizes.length) {
        const candidate = remainingPrizes[pick];
        if (candidate <= stats.remainingBudget + 0.001) {
          prizeAmount = candidate;
        }
      }
    }

    const nowIso = new Date().toISOString();
    const expiresAt = addDaysToIsoTimestamp(nowIso, settings.scratchExpiryDays || 30);
    const cardId = `SC-${campaignDate.replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const outcome: ScratchCardRecord['outcome'] = prizeAmount > 0 ? 'WON' : 'CONSOLATION';

    const card: ScratchCardRecord = {
      cardId,
      customerId: customer.customerId,
      ...(ownerUid ? { customerUid: ownerUid } : {}),
      customerName: customer.fullName,
      invoiceNo: params.invoiceNo,
      applicationNo: params.applicationNo,
      cscOrderId: params.cscOrderId,
      sourceTxnId: params.sourceTxnId,
      serviceName: params.serviceName,
      campaignDate,
      status: 'UNSCRATCHED',
      outcome,
      prizeAmount,
      remainingAmount: prizeAmount,
      redeemedAmount: 0,
      redemptionStatus: outcome === 'WON' ? 'AVAILABLE' : 'NONE',
      message:
        outcome === 'WON'
          ? `Congratulations! You won ₹${prizeAmount} Scratch Card reward!`
          : settings.consolationMessage || 'Better luck next time! Thank you for choosing MUN COMPUTER.',
      issuedAt: nowIso,
      scratchedAt: null,
      expiresAt,
      idempotencyKey: idemKey,
    };

    erp.scratchCards.unshift(card);
    try {
      await commitDirectOpsAtomic({
        label: `rewardScratchCards/${card.cardId}`,
        actorUserId: params.actorUserId,
        ops: [
          {
            collection: 'rewardScratchCards',
            docId: card.cardId,
            data: card as unknown as Record<string, unknown>,
          },
        ],
      });
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        const idx = erp.scratchCards.indexOf(card);
        if (idx >= 0) erp.scratchCards.splice(idx, 1);
      }
      throw err;
    }
    return { card, alreadyIssued: false };
  });
}

export async function revealScratchCard(
  erp: ErpStore,
  cardId: string,
  actorUserId: string
): Promise<{ card: ScratchCardRecord; newlyScratched: boolean }> {
  return erp.runRewardAtomic(async () => {
    const card = erp.scratchCards.find((c) => c.cardId === cardId);
    if (!card) {
      throw new Error('Scratch card not found.');
    }
    const nowIso = new Date().toISOString();
    if (card.status === 'REVERSED') {
      throw new Error('This scratch card was reversed because the underlying invoice was cancelled or refunded.');
    }
    if (Date.parse(card.expiresAt) <= Date.parse(nowIso)) {
      expireDueScratchCardsForCustomer(erp, card.customerId, nowIso, actorUserId);
      await flushPendingRewardExpiryWrites(erp).catch(() => {});
      throw new Error('This scratch card has expired and can no longer be scratched.');
    }
    if (card.status === 'SCRATCHED') {
      return { card, newlyScratched: false };
    }

    const prevStatus = card.status;
    const prevScratchedAt = card.scratchedAt;
    const ownerUid = card.customerUid || resolveCustomerFirebaseUid(erp, card.customerId);
    if (ownerUid && !card.customerUid) card.customerUid = ownerUid;

    card.status = 'SCRATCHED';
    card.scratchedAt = nowIso;

    let createdLedger: RewardLedgerEntry | null = null;
    if (card.outcome === 'WON' && card.prizeAmount > 0) {
      const idemKey = `EARN-SCRATCH:${card.cardId}`;
      if (!erp.rewardLedger.some((e) => e.idempotencyKey === idemKey)) {
        const currentBal = getWalletBalanceFromLedger(erp, card.customerId, 'SCRATCH');
        const nextBal = round2(currentBal + card.prizeAmount);
        createdLedger = {
          ledgerId: `LED-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
          customerId: card.customerId,
          ...(ownerUid ? { customerUid: ownerUid } : {}),
          walletType: 'SCRATCH',
          entryType: 'EARN',
          amount: card.prizeAmount,
          signedAmount: card.prizeAmount,
          balanceAfter: nextBal,
          remainingAmount: card.remainingAmount,
          sourceRef: card.invoiceNo || card.applicationNo || card.cardId,
          invoiceNo: card.invoiceNo,
          applicationNo: card.applicationNo,
          cardId: card.cardId,
          status: 'ACTIVE',
          expiresAt: card.expiresAt,
          reason: `Scratch Card reward won (₹${card.prizeAmount}) for ${card.serviceName || 'Service'}`,
          actorUserId,
          idempotencyKey: idemKey,
          createdAt: nowIso,
        };
        erp.rewardLedger.unshift(createdLedger);
      }
    }

    try {
      await commitDirectOpsAtomic({
        label: `revealScratchCard/${card.cardId}`,
        actorUserId,
        ops: [
          {
            collection: 'rewardScratchCards',
            docId: card.cardId,
            data: card as unknown as Record<string, unknown>,
          },
          ...(createdLedger
            ? [
                {
                  collection: 'rewardLedger',
                  docId: createdLedger.ledgerId,
                  data: createdLedger as unknown as Record<string, unknown>,
                },
              ]
            : []),
        ],
      });
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        card.status = prevStatus;
        card.scratchedAt = prevScratchedAt;
        if (createdLedger) {
          const idx = erp.rewardLedger.indexOf(createdLedger);
          if (idx >= 0) erp.rewardLedger.splice(idx, 1);
        }
      }
      throw err;
    }

    return { card, newlyScratched: true };
  });
}

export async function creditReferralIncomeForInvoice(
  erp: ErpStore,
  params: {
    referredCustomerId: string;
    invoiceRef: string;
    invoiceNo?: string;
    applicationNo?: string;
    cscOrderId?: string;
    paymentTxnId: string;
    serviceIds: string[];
    serviceName: string;
    invoiceNetAmount: number;
    actorUserId: string;
  }
): Promise<{ earning: ReferralEarningRecord | null; alreadyCredited: boolean; skippedReason?: string }> {
  return erp.runRewardAtomic(async () => {
    const idemKey = `REFERRAL-EARN:${params.invoiceRef}`;
    const existing = erp.referralEarnings.find((r) => r.idempotencyKey === idemKey);
    if (existing) {
      return { earning: existing, alreadyCredited: true };
    }

    const settings = erp.rewardCampaignSettings;
    if (!settings.referralEnabled) {
      return { earning: null, alreadyCredited: false, skippedReason: 'Referral feature disabled.' };
    }
    const sched = isCampaignWithinSchedule(settings);
    if (!sched.active) {
      return { earning: null, alreadyCredited: false, skippedReason: sched.reason };
    }
    if (params.invoiceNetAmount <= 0 || params.invoiceNetAmount < (settings.minInvoiceAmount || 0)) {
      return {
        earning: null,
        alreadyCredited: false,
        skippedReason: 'Invoice amount is zero or below minimum referral threshold.',
      };
    }
    if (params.serviceIds.length > 0 && !isServiceEligibleForRewards(settings, params.serviceIds)) {
      return { earning: null, alreadyCredited: false, skippedReason: 'Service not eligible for referral.' };
    }

    const referredCustomer = erp.customers.find(
      (c) => c.customerId === params.referredCustomerId && !c.deletedAt
    );
    if (!referredCustomer || !referredCustomer.referredByCustomerId) {
      return { earning: null, alreadyCredited: false, skippedReason: 'Customer has no permanent referrer.' };
    }
    if (referredCustomer.referredByCustomerId === referredCustomer.customerId) {
      return { earning: null, alreadyCredited: false, skippedReason: 'Self-referral blocked.' };
    }

    const referrer = erp.customers.find(
      (c) => c.customerId === referredCustomer.referredByCustomerId && !c.deletedAt
    );
    if (!referrer || referrer.status !== 'Active') {
      return { earning: null, alreadyCredited: false, skippedReason: 'Referrer customer is inactive or missing.' };
    }

    const rateValue = Math.max(0, Number(settings.referralRateValue || 0));
    if (rateValue <= 0) {
      return { earning: null, alreadyCredited: false, skippedReason: 'Referral rate is 0.' };
    }

    const earnedAmount = round2(
      settings.referralRateType === 'PERCENT'
        ? (params.invoiceNetAmount * Math.min(100, rateValue)) / 100
        : rateValue
    );
    if (earnedAmount <= 0) {
      return { earning: null, alreadyCredited: false, skippedReason: 'Computed referral amount is 0.' };
    }

    const nowIso = new Date().toISOString();
    const earningId = `REFE-${Date.now().toString().slice(-6)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const referrerUid = resolveCustomerFirebaseUid(erp, referrer.customerId);
    const earning: ReferralEarningRecord = {
      earningId,
      referrerCustomerId: referrer.customerId,
      ...(referrerUid ? { referrerUid, customerUid: referrerUid } : {}),
      referredCustomerId: referredCustomer.customerId,
      referredCustomerName: referredCustomer.fullName,
      applicationNo: params.applicationNo,
      cscOrderId: params.cscOrderId,
      invoiceNo: params.invoiceNo,
      paymentTxnId: params.paymentTxnId,
      serviceId: params.serviceIds[0],
      serviceName: params.serviceName,
      invoiceNetAmount: round2(params.invoiceNetAmount),
      rateType: settings.referralRateType,
      rateValue,
      earnedAmount,
      status: 'CREDITED',
      idempotencyKey: idemKey,
      createdAt: nowIso,
    };
    erp.referralEarnings.unshift(earning);

    const prevBal = getWalletBalanceFromLedger(erp, referrer.customerId, 'REFERRAL');
    const nextBal = round2(prevBal + earnedAmount);
    const ledgerEntry: RewardLedgerEntry = {
      ledgerId: `LED-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
      customerId: referrer.customerId,
      ...(referrerUid ? { customerUid: referrerUid } : {}),
      walletType: 'REFERRAL',
      entryType: 'EARN',
      amount: earnedAmount,
      signedAmount: earnedAmount,
      balanceAfter: nextBal,
      sourceRef: params.invoiceNo || params.invoiceRef,
      invoiceNo: params.invoiceNo,
      applicationNo: params.applicationNo,
      relatedCustomerId: referredCustomer.customerId,
      status: 'POSTED',
      reason: `Referral income earned from ${referredCustomer.fullName} (${referredCustomer.customerId}) for ${params.serviceName}`,
      actorUserId: params.actorUserId,
      idempotencyKey: `LED-REF-EARN:${params.invoiceRef}`,
      createdAt: nowIso,
    };
    erp.rewardLedger.unshift(ledgerEntry);

    try {
      await commitDirectOpsAtomic({
        label: `rewardReferralEarnings/${earning.earningId}`,
        actorUserId: params.actorUserId,
        ops: [
          {
            collection: 'rewardReferralEarnings',
            docId: earning.earningId,
            data: earning as unknown as Record<string, unknown>,
          },
          {
            collection: 'rewardLedger',
            docId: ledgerEntry.ledgerId,
            data: ledgerEntry as unknown as Record<string, unknown>,
          },
        ],
      });
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        const eIdx = erp.referralEarnings.indexOf(earning);
        if (eIdx >= 0) erp.referralEarnings.splice(eIdx, 1);
        const lIdx = erp.rewardLedger.indexOf(ledgerEntry);
        if (lIdx >= 0) erp.rewardLedger.splice(lIdx, 1);
      }
      throw err;
    }

    return { earning, alreadyCredited: false };
  });
}

export async function reverseRewardsForInvoice(
  erp: ErpStore,
  params: {
    invoiceRef: string;
    reason: string;
    actorUserId: string;
  }
): Promise<{
  reversedRedemptions: number;
  reversedReferralEarnings: number;
  reversedCards: number;
}> {
  return erp.runRewardAtomic(async () => {
    const nowIso = new Date().toISOString();
    let reversedRedemptions = 0;
    let reversedReferralEarnings = 0;
    let reversedCards = 0;

    const touchedCards: ScratchCardRecord[] = [];
    const touchedEarnings: ReferralEarningRecord[] = [];
    const createdLedgerEntries: RewardLedgerEntry[] = [];

    // 1. Reverse redeemed Scratch Card & Referral discounts back to the buyer's wallet
    const redeemEntries = erp.rewardLedger.filter(
      (e) =>
        e.entryType === 'REDEEM' &&
        (e.sourceRef === params.invoiceRef || e.applicationNo === params.invoiceRef || e.invoiceNo === params.invoiceRef) &&
        e.status !== 'REVERSED'
    );
    for (const entry of redeemEntries) {
      const idemKey = `REDEEM-REV:${entry.ledgerId}`;
      if (erp.rewardLedger.some((x) => x.idempotencyKey === idemKey)) continue;
      const revAmount = round2(Math.abs(entry.signedAmount));
      if (revAmount <= 0) continue;
      const ownerUid = entry.customerUid || resolveCustomerFirebaseUid(erp, entry.customerId);

      if (entry.walletType === 'SCRATCH') {
        let left = revAmount;
        const candidateCards = erp.scratchCards
          .filter((c) => c.customerId === entry.customerId && c.outcome === 'WON' && c.redeemedAmount > 0 && c.status !== 'REVERSED')
          .sort((a, b) => Date.parse(b.expiresAt) - Date.parse(a.expiresAt));
        for (const card of candidateCards) {
          if (left <= 0) break;
          const restore = round2(Math.min(left, card.redeemedAmount));
          card.redeemedAmount = round2(card.redeemedAmount - restore);
          card.remainingAmount = round2(card.remainingAmount + restore);
          card.redemptionStatus =
            Date.parse(card.expiresAt) <= Date.parse(nowIso)
              ? 'EXPIRED'
              : card.redeemedAmount > 0
                ? 'PARTIALLY_REDEEMED'
                : 'AVAILABLE';
          if (ownerUid && !card.customerUid) card.customerUid = ownerUid;
          touchedCards.push(card);
          left = round2(left - restore);
        }
      }

      const currBal = getWalletBalanceFromLedger(erp, entry.customerId, entry.walletType);
      const revLedger: RewardLedgerEntry = {
        ledgerId: `LED-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
        customerId: entry.customerId,
        ...(ownerUid ? { customerUid: ownerUid } : {}),
        walletType: entry.walletType,
        entryType: 'REVERSAL',
        amount: revAmount,
        signedAmount: revAmount,
        balanceAfter: round2(currBal + revAmount),
        sourceRef: params.invoiceRef,
        invoiceNo: entry.invoiceNo,
        applicationNo: entry.applicationNo,
        status: 'POSTED',
        reason: `Redemption reversed (${params.reason})`,
        actorUserId: params.actorUserId,
        idempotencyKey: idemKey,
        createdAt: nowIso,
      };
      erp.rewardLedger.unshift(revLedger);
      createdLedgerEntries.push(revLedger);
      reversedRedemptions = round2(reversedRedemptions + revAmount);
    }

    // 2. Reverse Referral Earning credited to the referrer
    const refEarnings = erp.referralEarnings.filter(
      (r) =>
        r.status === 'CREDITED' &&
        (r.applicationNo === params.invoiceRef ||
          r.cscOrderId === params.invoiceRef ||
          r.invoiceNo === params.invoiceRef ||
          r.idempotencyKey === `REFERRAL-EARN:${params.invoiceRef}`)
    );
    for (const earning of refEarnings) {
      const idemKey = `REFERRAL-REV:${earning.earningId}`;
      if (erp.rewardLedger.some((x) => x.idempotencyKey === idemKey)) continue;
      const referrerUid = earning.referrerUid || resolveCustomerFirebaseUid(erp, earning.referrerCustomerId);
      earning.status = 'REVERSED';
      if (referrerUid && !earning.referrerUid) {
        earning.referrerUid = referrerUid;
        earning.customerUid = referrerUid;
      }
      touchedEarnings.push(earning);
      const currBal = getWalletBalanceFromLedger(erp, earning.referrerCustomerId, 'REFERRAL');
      const nextBal = round2(Math.max(0, currBal - earning.earnedAmount));
      const revLedger: RewardLedgerEntry = {
        ledgerId: `LED-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
        customerId: earning.referrerCustomerId,
        ...(referrerUid ? { customerUid: referrerUid } : {}),
        walletType: 'REFERRAL',
        entryType: 'REVERSAL',
        amount: earning.earnedAmount,
        signedAmount: -earning.earnedAmount,
        balanceAfter: nextBal,
        sourceRef: params.invoiceRef,
        invoiceNo: earning.invoiceNo,
        applicationNo: earning.applicationNo,
        relatedCustomerId: earning.referredCustomerId,
        status: 'REVERSED',
        reason: `Referral income reversed due to cancellation/refund (${params.reason})`,
        actorUserId: params.actorUserId,
        idempotencyKey: idemKey,
        createdAt: nowIso,
      };
      erp.rewardLedger.unshift(revLedger);
      createdLedgerEntries.push(revLedger);
      reversedReferralEarnings = round2(reversedReferralEarnings + earning.earnedAmount);
    }

    // 3. Reverse scratch cards issued from this cancelled/refunded invoice
    const issuedCards = erp.scratchCards.filter(
      (c) =>
        c.status !== 'REVERSED' &&
        (c.applicationNo === params.invoiceRef ||
          c.cscOrderId === params.invoiceRef ||
          c.invoiceNo === params.invoiceRef ||
          c.idempotencyKey === `SCRATCH-CARD:${params.invoiceRef}`)
    );
    for (const card of issuedCards) {
      const prevStatus = card.status;
      const revAmt = round2(card.remainingAmount);
      const ownerUid = card.customerUid || resolveCustomerFirebaseUid(erp, card.customerId);
      if (ownerUid && !card.customerUid) card.customerUid = ownerUid;
      card.status = 'REVERSED';
      card.redemptionStatus = 'REVERSED';
      card.remainingAmount = 0;
      touchedCards.push(card);
      if (prevStatus === 'SCRATCHED' && card.outcome === 'WON' && revAmt > 0) {
        const idemKey = `SCRATCH-CARD-REV:${card.cardId}`;
        if (!erp.rewardLedger.some((x) => x.idempotencyKey === idemKey)) {
          const currBal = getWalletBalanceFromLedger(erp, card.customerId, 'SCRATCH');
          const revLedger: RewardLedgerEntry = {
            ledgerId: `LED-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
            customerId: card.customerId,
            ...(ownerUid ? { customerUid: ownerUid } : {}),
            walletType: 'SCRATCH',
            entryType: 'REVERSAL',
            amount: revAmt,
            signedAmount: -revAmt,
            balanceAfter: round2(Math.max(0, currBal - revAmt)),
            sourceRef: params.invoiceRef,
            invoiceNo: card.invoiceNo,
            applicationNo: card.applicationNo,
            cardId: card.cardId,
            status: 'REVERSED',
            reason: `Scratch card ${card.cardId} reversed due to cancellation/refund (${params.reason})`,
            actorUserId: params.actorUserId,
            idempotencyKey: idemKey,
            createdAt: nowIso,
          };
          erp.rewardLedger.unshift(revLedger);
          createdLedgerEntries.push(revLedger);
        }
      }
      reversedCards += 1;
    }

    const prevCardsMap = new Map(touchedCards.map((c) => [c, structuredClone(c)]));
    const prevEarningsMap = new Map(touchedEarnings.map((e) => [e, structuredClone(e)]));
    try {
      await commitDirectOpsAtomic({
        label: `rewards reversal ${params.invoiceRef}`,
        actorUserId: params.actorUserId,
        ops: [
          ...touchedCards.map((c) => ({
            collection: 'rewardScratchCards',
            docId: c.cardId,
            data: c as unknown as Record<string, unknown>,
          })),
          ...touchedEarnings.map((e) => ({
            collection: 'rewardReferralEarnings',
            docId: e.earningId,
            data: e as unknown as Record<string, unknown>,
          })),
          ...createdLedgerEntries.map((l) => ({
            collection: 'rewardLedger',
            docId: l.ledgerId,
            data: l as unknown as Record<string, unknown>,
          })),
        ],
      });
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        for (const [card, snap] of prevCardsMap.entries()) {
          Object.assign(card, snap);
        }
        for (const [earning, snap] of prevEarningsMap.entries()) {
          Object.assign(earning, snap);
        }
        for (const le of createdLedgerEntries) {
          const idx = erp.rewardLedger.indexOf(le);
          if (idx >= 0) erp.rewardLedger.splice(idx, 1);
        }
      }
      throw err;
    }

    return {
      reversedRedemptions,
      reversedReferralEarnings,
      reversedCards,
    };
  });
}

export async function updateRewardCampaignSettings(
  erp: ErpStore,
  input: Partial<RewardCampaignSettings> & { reason?: string },
  actorUserId: string
): Promise<{
  settings: RewardCampaignSettings;
  auditRecord: CampaignRateAuditRecord;
  lifetimeAdjustmentSummary?: {
    affectedEarnings: number;
    affectedReferrers: number;
    totalAdjustmentDelta: number;
  };
}> {
  return erp.runRewardAtomic(async () => {
    const prev = erp.rewardCampaignSettings;
    const nowIso = new Date().toISOString();

    const dailyPoolAmount =
      input.dailyPoolAmount !== undefined
        ? round2(Number(input.dailyPoolAmount))
        : prev.dailyPoolAmount;
    if (!Number.isFinite(dailyPoolAmount) || dailyPoolAmount < 0) {
      throw new Error('Daily reward pool budget cannot be negative.');
    }

    const prizeTiers: ScratchPrizeTier[] = Array.isArray(input.prizeTiers)
      ? input.prizeTiers.map((t, idx) => ({
          id: sanitizeText(String(t.id || `TIER-${idx + 1}`)),
          label: sanitizeText(String(t.label || `₹${t.amount} Prize`)),
          amount: round2(Math.max(0, Number(t.amount || 0))),
          count: Math.max(0, Math.floor(Number(t.count || 0))),
        }))
      : prev.prizeTiers;

    const scheduledWinnerSum = round2(
      prizeTiers.reduce((sum, tier) => sum + tier.amount * tier.count, 0)
    );
    if (scheduledWinnerSum > dailyPoolAmount + 0.001) {
      throw new Error(
        `Configured prize tier allocation (₹${scheduledWinnerSum}) exceeds daily campaign budget (₹${dailyPoolAmount}).`
      );
    }

    const scratchExpiryDays =
      input.scratchExpiryDays !== undefined
        ? Math.max(1, Math.min(3650, Math.round(Number(input.scratchExpiryDays))))
        : prev.scratchExpiryDays;

    const referralRateType: ReferralRateType =
      input.referralRateType === 'PERCENT' || input.referralRateType === 'FIXED'
        ? input.referralRateType
        : prev.referralRateType;
    const referralRateValue =
      input.referralRateValue !== undefined
        ? round2(Math.max(0, Number(input.referralRateValue)))
        : prev.referralRateValue;
    if (referralRateType === 'PERCENT' && referralRateValue > 100) {
      throw new Error('Percentage referral rate cannot exceed 100%.');
    }

    const referralRatePolicy: ReferralRatePolicy =
      input.referralRatePolicy === 'LIFETIME_RECALCULATION' || input.referralRatePolicy === 'FUTURE_ONLY'
        ? input.referralRatePolicy
        : prev.referralRatePolicy;

    const referralRateEffectiveDate =
      typeof input.referralRateEffectiveDate === 'string' && input.referralRateEffectiveDate.trim()
        ? sanitizeText(input.referralRateEffectiveDate.trim()).slice(0, 10)
        : getTodayIstDateStr();

    const maxDiscountPerInvoice =
      input.maxDiscountPerInvoice === null
        ? null
        : input.maxDiscountPerInvoice !== undefined
          ? round2(Math.max(0, Number(input.maxDiscountPerInvoice)))
          : prev.maxDiscountPerInvoice;

    const updated: RewardCampaignSettings = {
      ...prev,
      ...input,
      dailyPoolAmount,
      prizeTiers,
      consolationPoolSlots:
        input.consolationPoolSlots !== undefined
          ? Math.max(0, Math.round(Number(input.consolationPoolSlots)))
          : prev.consolationPoolSlots,
      consolationMessage:
        input.consolationMessage !== undefined
          ? sanitizeText(String(input.consolationMessage))
          : prev.consolationMessage,
      scratchExpiryDays,
      minInvoiceAmount:
        input.minInvoiceAmount !== undefined
          ? round2(Math.max(0, Number(input.minInvoiceAmount)))
          : prev.minInvoiceAmount,
      maxDiscountPerInvoice,
      referralRateType,
      referralRateValue,
      referralRateEffectiveDate,
      referralRatePolicy,
      updatedAt: nowIso,
      updatedBy: actorUserId,
    };

    const rateChanged =
      prev.referralRateType !== updated.referralRateType ||
      round2(prev.referralRateValue) !== round2(updated.referralRateValue);
    const reason = sanitizeText(
      String(input.reason || (rateChanged ? 'Referral rate configuration updated' : 'Campaign settings updated'))
    );

    const auditId = `AUD-${Date.now().toString().slice(-6)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    let lifetimeAdjustmentSummary:
      | { affectedEarnings: number; affectedReferrers: number; totalAdjustmentDelta: number }
      | undefined;

    const touchedEarnings: Array<{
      earning: ReferralEarningRecord;
      prevAmt: number;
      prevType: ReferralRateType;
      prevVal: number;
    }> = [];
    const createdAdjLedger: RewardLedgerEntry[] = [];

    if (rateChanged && referralRatePolicy === 'LIFETIME_RECALCULATION') {
      let affectedEarnings = 0;
      let totalAdjustmentDelta = 0;
      const affectedReferrers = new Set<string>();

      for (const earning of erp.referralEarnings) {
        if (earning.status !== 'CREDITED') continue;
        if (earning.applicationNo) {
          const appObj = erp.applications.find((a) => a.applicationNo === earning.applicationNo);
          if (appObj && (appObj.status === 'Cancelled' || appObj.status === 'Rejected')) {
            continue;
          }
        }
        const newAmt = round2(
          updated.referralRateType === 'PERCENT'
            ? (earning.invoiceNetAmount * Math.min(100, updated.referralRateValue)) / 100
            : updated.referralRateValue
        );
        const delta = round2(newAmt - earning.earnedAmount);
        if (Math.abs(delta) < 0.01) continue;

        const referrerUid = earning.referrerUid || resolveCustomerFirebaseUid(erp, earning.referrerCustomerId);
        if (referrerUid && !earning.referrerUid) {
          earning.referrerUid = referrerUid;
          earning.customerUid = referrerUid;
        }
        touchedEarnings.push({
          earning,
          prevAmt: earning.earnedAmount,
          prevType: earning.rateType,
          prevVal: earning.rateValue,
        });

        const currBal = getWalletBalanceFromLedger(erp, earning.referrerCustomerId, 'REFERRAL');
        const nextBal = round2(Math.max(0, currBal + delta));
        const adjEntry: RewardLedgerEntry = {
          ledgerId: `LED-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
          customerId: earning.referrerCustomerId,
          ...(referrerUid ? { customerUid: referrerUid } : {}),
          walletType: 'REFERRAL',
          entryType: 'ADJUSTMENT',
          amount: Math.abs(delta),
          signedAmount: delta,
          balanceAfter: nextBal,
          sourceRef: earning.invoiceNo || earning.applicationNo || earning.earningId,
          invoiceNo: earning.invoiceNo,
          applicationNo: earning.applicationNo,
          relatedCustomerId: earning.referredCustomerId,
          status: 'POSTED',
          reason: `Lifetime referral recalculation (${prev.referralRateType} ${prev.referralRateValue} -> ${updated.referralRateType} ${updated.referralRateValue}): ${reason}`,
          actorUserId,
          idempotencyKey: `LIFETIME-ADJ:${auditId}:${earning.earningId}`,
          createdAt: nowIso,
        };
        erp.rewardLedger.unshift(adjEntry);
        createdAdjLedger.push(adjEntry);
        earning.earnedAmount = newAmt;
        earning.rateType = updated.referralRateType;
        earning.rateValue = updated.referralRateValue;
        affectedEarnings += 1;
        totalAdjustmentDelta = round2(totalAdjustmentDelta + delta);
        affectedReferrers.add(earning.referrerCustomerId);
      }

      lifetimeAdjustmentSummary = {
        affectedEarnings,
        affectedReferrers: affectedReferrers.size,
        totalAdjustmentDelta,
      };
    }

    erp.rewardCampaignSettings = updated;

    const auditRecord: CampaignRateAuditRecord = {
      auditId,
      changeType: rateChanged ? 'REFERRAL_RATE' : 'CAMPAIGN_SETTINGS',
      previousRate: `${prev.referralRateType} ${prev.referralRateValue}`,
      newRate: `${updated.referralRateType} ${updated.referralRateValue}`,
      effectiveDate: updated.referralRateEffectiveDate,
      policy: updated.referralRatePolicy,
      adjustmentTotal: lifetimeAdjustmentSummary?.totalAdjustmentDelta ?? 0,
      affectedCustomersCount: lifetimeAdjustmentSummary?.affectedReferrers ?? 0,
      reason,
      actorUserId,
      createdAt: nowIso,
    };
    erp.campaignAuditLogs.unshift(auditRecord);

    try {
      await commitDirectOpsAtomic({
        label: 'rewardSettings/default',
        actorUserId,
        ops: [
          {
            collection: 'rewardSettings',
            docId: updated.settingId || 'default',
            data: updated as unknown as Record<string, unknown>,
          },
          {
            collection: 'rewardAuditLogs',
            docId: auditRecord.auditId,
            data: auditRecord as unknown as Record<string, unknown>,
          },
          ...touchedEarnings.map((t) => ({
            collection: 'rewardReferralEarnings',
            docId: t.earning.earningId,
            data: t.earning as unknown as Record<string, unknown>,
          })),
          ...createdAdjLedger.map((l) => ({
            collection: 'rewardLedger',
            docId: l.ledgerId,
            data: l as unknown as Record<string, unknown>,
          })),
        ],
      });
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        erp.rewardCampaignSettings = prev;
        const aIdx = erp.campaignAuditLogs.indexOf(auditRecord);
        if (aIdx >= 0) erp.campaignAuditLogs.splice(aIdx, 1);
        for (const t of touchedEarnings) {
          t.earning.earnedAmount = t.prevAmt;
          t.earning.rateType = t.prevType;
          t.earning.rateValue = t.prevVal;
        }
        for (const l of createdAdjLedger) {
          const lIdx = erp.rewardLedger.indexOf(l);
          if (lIdx >= 0) erp.rewardLedger.splice(lIdx, 1);
        }
      }
      throw err;
    }

    return {
      settings: updated,
      auditRecord,
      lifetimeAdjustmentSummary,
    };
  });
}

export async function manualAdjustCustomerWallet(
  erp: ErpStore,
  params: {
    customerId: string;
    walletType: RewardWalletType;
    direction: 'CREDIT' | 'DEBIT';
    amount: number;
    reason: string;
    actorUserId: string;
  }
): Promise<RewardLedgerEntry> {
  return erp.runRewardAtomic(async () => {
    const customer = erp.customers.find((c) => c.customerId === params.customerId && !c.deletedAt);
    if (!customer) throw new Error('Customer not found.');
    const ownerUid = resolveCustomerFirebaseUid(erp, customer.customerId);
    const amount = round2(Number(params.amount));
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error('Adjustment amount must be greater than zero.');
    }
    const reason = sanitizeText(String(params.reason || ''));
    if (reason.length < 3) {
      throw new Error('Mandatory audit reason (minimum 3 characters) is required for wallet adjustments.');
    }

    const nowIso = new Date().toISOString();
    const signedAmount = params.direction === 'CREDIT' ? amount : -amount;

    let createdCard: ScratchCardRecord | null = null;
    const touchedCards: Array<{
      card: ScratchCardRecord;
      prevRem: number;
      prevRed: number;
      prevSt: ScratchCardRecord['redemptionStatus'];
    }> = [];

    if (params.walletType === 'SCRATCH') {
      const currScratch = getCustomerAvailableScratchBalance(erp, customer.customerId, nowIso);
      if (params.direction === 'DEBIT' && amount > currScratch + 0.001) {
        throw new Error(`Cannot debit ₹${amount}: available scratch balance is ₹${currScratch}.`);
      }
      if (params.direction === 'CREDIT') {
        const expAt = addDaysToIsoTimestamp(nowIso, erp.rewardCampaignSettings.scratchExpiryDays || 30);
        createdCard = {
          cardId: `SC-ADJ-${Date.now().toString().slice(-6)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
          customerId: customer.customerId,
          ...(ownerUid ? { customerUid: ownerUid } : {}),
          customerName: customer.fullName,
          serviceName: 'Admin Reward Adjustment',
          campaignDate: getTodayIstDateStr(),
          status: 'SCRATCHED',
          outcome: 'WON',
          prizeAmount: amount,
          remainingAmount: amount,
          redeemedAmount: 0,
          redemptionStatus: 'AVAILABLE',
          message: `Admin adjustment credit: ${reason}`,
          issuedAt: nowIso,
          scratchedAt: nowIso,
          expiresAt: expAt,
          idempotencyKey: `SC-ADJ:${nowIso}:${crypto.randomBytes(4).toString('hex')}`,
        };
        erp.scratchCards.unshift(createdCard);
      } else {
        let left = amount;
        const activeCards = erp.scratchCards
          .filter(
            (c) =>
              c.customerId === customer.customerId &&
              c.status === 'SCRATCHED' &&
              c.outcome === 'WON' &&
              c.remainingAmount > 0 &&
              Date.parse(c.expiresAt) > Date.parse(nowIso)
          )
          .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));
        for (const card of activeCards) {
          if (left <= 0) break;
          const take = round2(Math.min(left, card.remainingAmount));
          touchedCards.push({
            card,
            prevRem: card.remainingAmount,
            prevRed: card.redeemedAmount,
            prevSt: card.redemptionStatus,
          });
          if (ownerUid && !card.customerUid) card.customerUid = ownerUid;
          card.remainingAmount = round2(card.remainingAmount - take);
          card.redeemedAmount = round2(card.redeemedAmount + take);
          card.redemptionStatus = card.remainingAmount <= 0 ? 'REDEEMED' : 'PARTIALLY_REDEEMED';
          left = round2(left - take);
        }
      }
    } else {
      const currRef = getCustomerAvailableReferralBalance(erp, customer.customerId);
      if (params.direction === 'DEBIT' && amount > currRef + 0.001) {
        throw new Error(`Cannot debit ₹${amount}: available referral balance is ₹${currRef}.`);
      }
    }

    const currBal = getWalletBalanceFromLedger(erp, customer.customerId, params.walletType);
    const nextBal = round2(Math.max(0, currBal + signedAmount));
    const entry: RewardLedgerEntry = {
      ledgerId: `LED-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
      customerId: customer.customerId,
      ...(ownerUid ? { customerUid: ownerUid } : {}),
      walletType: params.walletType,
      entryType: 'ADJUSTMENT',
      amount,
      signedAmount,
      balanceAfter: nextBal,
      status: 'POSTED',
      reason: `Admin ${params.direction}: ${reason}`,
      actorUserId: params.actorUserId,
      idempotencyKey: `MANUAL-ADJ:${Date.now()}:${crypto.randomBytes(4).toString('hex')}`,
      createdAt: nowIso,
    };
    erp.rewardLedger.unshift(entry);

    const auditLog: CampaignRateAuditRecord = {
      auditId: `AUD-${Date.now().toString().slice(-6)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
      changeType: 'WALLET_ADJUSTMENT',
      targetCustomerId: customer.customerId,
      walletType: params.walletType,
      adjustmentTotal: signedAmount,
      reason,
      actorUserId: params.actorUserId,
      createdAt: nowIso,
    };
    erp.campaignAuditLogs.unshift(auditLog);

    try {
      await commitDirectOpsAtomic({
        label: `manualRewardAdjust/${entry.ledgerId}`,
        actorUserId: params.actorUserId,
        ops: [
          ...(createdCard
            ? [
                {
                  collection: 'rewardScratchCards',
                  docId: createdCard.cardId,
                  data: createdCard as unknown as Record<string, unknown>,
                },
              ]
            : []),
          ...touchedCards.map((t) => ({
            collection: 'rewardScratchCards',
            docId: t.card.cardId,
            data: t.card as unknown as Record<string, unknown>,
          })),
          {
            collection: 'rewardLedger',
            docId: entry.ledgerId,
            data: entry as unknown as Record<string, unknown>,
          },
          {
            collection: 'rewardAuditLogs',
            docId: auditLog.auditId,
            data: auditLog as unknown as Record<string, unknown>,
          },
        ],
      });
    } catch (err) {
      if (!hasContextDurableOrUncertainWrites(operationContextStorage.getStore())) {
        if (createdCard) {
          const cIdx = erp.scratchCards.indexOf(createdCard);
          if (cIdx >= 0) erp.scratchCards.splice(cIdx, 1);
        }
        for (const t of touchedCards) {
          t.card.remainingAmount = t.prevRem;
          t.card.redeemedAmount = t.prevRed;
          t.card.redemptionStatus = t.prevSt;
        }
        const lIdx = erp.rewardLedger.indexOf(entry);
        if (lIdx >= 0) erp.rewardLedger.splice(lIdx, 1);
        const aIdx = erp.campaignAuditLogs.indexOf(auditLog);
        if (aIdx >= 0) erp.campaignAuditLogs.splice(aIdx, 1);
      }
      throw err;
    }

    return entry;
  });
}

export function resolveApplicationPaymentAndRewardsHooks(params: {
  erp: ErpStore;
  application: ErpApplication;
  actorUserId: string;
  paymentTxnId: string;
  invoiceNo?: string;
}): Promise<void> {
  const { erp, application, actorUserId, paymentTxnId, invoiceNo } = params;
  return (async () => {
    if (application.status === 'Cancelled' || application.status === 'Rejected') return;

    const confirmedPaid = round2(
      erp.payments
        .filter((p) => p.applicationNo === application.applicationNo && p.verificationStatus === 'Confirmed')
        .reduce((s, p) => s + p.amount, 0)
    );
    const gross = round2(
      application.grossBillAmount ??
        application.subtotalAmount ??
        application.serviceSnapshot.customerChargeSnapshot
    );
    const totalDisc = round2(Math.min(gross, Number(application.discountAmount ?? 0)));
    const finalPayable = round2(Math.max(0, gross - totalDisc));

    const isPaidEnough = confirmedPaid > 0 && confirmedPaid >= finalPayable;
    if (!isPaidEnough && !(finalPayable === 0 && totalDisc > 0 && application.status !== 'Draft')) {
      return;
    }

    const scratchDisc = round2(Math.max(0, Number(application.scratchDiscountAmount ?? 0)));
    const referralDisc = round2(Math.max(0, Number(application.referralDiscountAmount ?? 0)));

    const resolvedInv =
      invoiceNo ||
      erp.payments.find((p) => p.applicationNo === application.applicationNo && p.invoiceNo)?.invoiceNo ||
      application.applicationNo;

    if ((scratchDisc > 0 || referralDisc > 0) && !application.rewardsRedeemedApplied) {
      await redeemRewardsForInvoice(erp, {
        customerId: application.customerId,
        invoiceRef: application.applicationNo,
        invoiceNo: resolvedInv,
        applicationNo: application.applicationNo,
        scratchDiscountAmount: scratchDisc,
        referralDiscountAmount: referralDisc,
        actorUserId,
      });
      application.rewardsRedeemedApplied = true;
    }

    const serviceIds = (application.serviceSnapshot.serviceItems || []).map((i) => i.serviceId);
    if (serviceIds.length === 0 && application.serviceId) serviceIds.push(application.serviceId);

    await issueScratchCardForInvoice(erp, {
      customerId: application.customerId,
      invoiceRef: application.applicationNo,
      invoiceNo: resolvedInv,
      applicationNo: application.applicationNo,
      sourceTxnId: paymentTxnId,
      serviceIds,
      serviceName: application.serviceSnapshot.name,
      invoiceNetAmount: finalPayable,
      actorUserId,
    });

    await creditReferralIncomeForInvoice(erp, {
      referredCustomerId: application.customerId,
      invoiceRef: application.applicationNo,
      invoiceNo: resolvedInv,
      applicationNo: application.applicationNo,
      paymentTxnId,
      serviceIds,
      serviceName: application.serviceSnapshot.name,
      invoiceNetAmount: finalPayable,
      actorUserId,
    });
  })();
}

export function resolveLinkedErpCustomerForActor(
  erp: ErpStore,
  actor: { userId: string; mobile?: string; role: string }
): ErpCustomer | undefined {
  const normActorMob = String(actor.mobile || '').replace(/\D/g, '').slice(-10);
  return erp.customers.find((c) => {
    if (c.deletedAt || c.isArchived) return false;
    if (c.portalUid && c.portalUid === actor.userId) return true;
    if (c.customerId === actor.userId) return true;
    if (normActorMob && String(c.mobile || '').replace(/\D/g, '').slice(-10) === normActorMob) {
      return true;
    }
    return false;
  });
}

export function filterFeedbacksForActor(
  erp: ErpStore,
  actor: { userId: string; mobile?: string; role: string },
  query: {
    dateFrom?: string;
    dateTo?: string;
    serviceName?: string;
    minRating?: number;
    maxRating?: number;
    status?: string;
    q?: string;
  } = {}
): {
  feedbacks: ErpFeedbackRecord[];
  analytics: {
    totalCount: number;
    averageRating: number;
    reviewedCount: number;
    pendingCount: number;
    ratingDistribution: Record<number, number>;
  };
} {
  let list = [...erp.feedbacks];

  if (actor.role === 'CUSTOMER') {
    const linked = resolveLinkedErpCustomerForActor(erp, actor);
    const normMob = String(actor.mobile || '').replace(/\D/g, '').slice(-10);
    list = list.filter((f) => {
      if (linked && f.customerId && f.customerId === linked.customerId) return true;
      if (f.submittedBy && f.submittedBy === actor.userId) return true;
      if (normMob && String(f.mobile || '').replace(/\D/g, '').slice(-10) === normMob) return true;
      return false;
    });
  }

  if (query.dateFrom) {
    list = list.filter((f) => (f.createdAt || '').slice(0, 10) >= query.dateFrom!);
  }
  if (query.dateTo) {
    list = list.filter((f) => (f.createdAt || '').slice(0, 10) <= query.dateTo!);
  }
  if (query.serviceName && query.serviceName !== 'ALL') {
    const svcNeedle = query.serviceName.toLowerCase();
    list = list.filter(
      (f) =>
        f.serviceName.toLowerCase().includes(svcNeedle) ||
        (f.serviceId && f.serviceId === query.serviceName)
    );
  }
  if (query.minRating !== undefined && Number.isFinite(query.minRating)) {
    list = list.filter((f) => f.rating >= query.minRating!);
  }
  if (query.maxRating !== undefined && Number.isFinite(query.maxRating)) {
    list = list.filter((f) => f.rating <= query.maxRating!);
  }
  if (query.status && query.status !== 'ALL') {
    if (query.status === 'Reviewed') {
      list = list.filter((f) => f.reviewed || f.status === 'Reviewed');
    } else if (query.status === 'Pending') {
      list = list.filter((f) => !f.reviewed && f.status !== 'Archived');
    } else {
      list = list.filter((f) => (f.status || (f.reviewed ? 'Reviewed' : 'Submitted')) === query.status);
    }
  }
  if (query.q && query.q.trim()) {
    const needle = query.q.trim().toLowerCase();
    list = list.filter(
      (f) =>
        f.feedbackNo.toLowerCase().includes(needle) ||
        f.customerName.toLowerCase().includes(needle) ||
        f.serviceName.toLowerCase().includes(needle) ||
        (f.invoiceNo || '').toLowerCase().includes(needle) ||
        (f.applicationNo || '').toLowerCase().includes(needle) ||
        (f.comments || '').toLowerCase().includes(needle)
    );
  }

  const dist: Record<number, number> = {};
  for (let i = 1; i <= 10; i += 1) dist[i] = 0;
  let sum = 0;
  let reviewedCount = 0;
  for (const f of list) {
    sum += f.rating;
    if (dist[f.rating] !== undefined) dist[f.rating] += 1;
    if (f.reviewed) reviewedCount += 1;
  }

  return {
    feedbacks: list,
    analytics: {
      totalCount: list.length,
      averageRating: list.length > 0 ? round2(sum / list.length) : 0,
      reviewedCount,
      pendingCount: Math.max(0, list.length - reviewedCount),
      ratingDistribution: dist,
    },
  };
}
