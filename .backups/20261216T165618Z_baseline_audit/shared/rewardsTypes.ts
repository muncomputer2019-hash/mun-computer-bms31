export type RewardWalletType = 'SCRATCH' | 'REFERRAL';

export type RewardLedgerEntryType =
  | 'EARN'
  | 'REDEEM'
  | 'ADJUSTMENT'
  | 'REVERSAL'
  | 'EXPIRY';

export type RewardLedgerStatus =
  | 'ACTIVE'
  | 'PENDING'
  | 'POSTED'
  | 'REVERSED'
  | 'EXPIRED';

export type ReferralRateType = 'FIXED' | 'PERCENT';

export type ReferralRatePolicy = 'FUTURE_ONLY' | 'LIFETIME_RECALCULATION';

export type RewardApplyMode = 'AUTO' | 'CONSENT';

export interface ScratchPrizeTier {
  id: string;
  label: string;
  amount: number;
  count: number;
}

export interface RewardCampaignSettings {
  settingId?: string;
  feedbackEnabled: boolean;
  scratchEnabled: boolean;
  referralEnabled: boolean;
  paused: boolean;
  campaignStartDate?: string | null;
  campaignEndDate?: string | null;
  dailyPoolAmount: number;
  prizeTiers: ScratchPrizeTier[];
  consolationPoolSlots: number;
  consolationMessage: string;
  scratchExpiryDays: number;
  allowPartialRedemption: boolean;
  eligibleServiceIds: 'ALL' | string[];
  minInvoiceAmount: number;
  maxDiscountPerInvoice: number | null;
  allowStacking: boolean;
  applyMode: RewardApplyMode;
  referralRateType: ReferralRateType;
  referralRateValue: number;
  referralRateEffectiveDate: string;
  referralRatePolicy: ReferralRatePolicy;
  updatedAt: string;
  updatedBy: string;
}

export interface ScratchCardRecord {
  cardId: string;
  customerId: string;
  customerName: string;
  invoiceNo?: string;
  applicationNo?: string;
  cscOrderId?: string;
  sourceTxnId?: string;
  serviceName?: string;
  campaignDate: string; // YYYY-MM-DD IST
  status: 'UNSCRATCHED' | 'SCRATCHED' | 'EXPIRED' | 'REVERSED';
  outcome: 'WON' | 'CONSOLATION';
  prizeAmount: number;
  remainingAmount: number;
  redeemedAmount: number;
  redemptionStatus: 'AVAILABLE' | 'PARTIALLY_REDEEMED' | 'REDEEMED' | 'EXPIRED' | 'REVERSED' | 'NONE';
  message: string;
  issuedAt: string;
  issuedBy?: string;
  createdAt?: string;
  updatedAt?: string;
  scratchedAt?: string | null;
  expiresAt: string;
  idempotencyKey: string;
  customerUid?: string;
}

export interface RewardLedgerEntry {
  ledgerId: string;
  customerId: string;
  walletType: RewardWalletType;
  entryType: RewardLedgerEntryType;
  amount: number;
  signedAmount: number;
  balanceAfter: number;
  remainingAmount?: number;
  sourceRef?: string;
  invoiceNo?: string;
  applicationNo?: string;
  cardId?: string;
  relatedCustomerId?: string;
  status: RewardLedgerStatus;
  expiresAt?: string | null;
  reason: string;
  actorUserId: string;
  idempotencyKey: string;
  createdAt: string;
  customerUid?: string;
}

export interface ReferralEarningRecord {
  earningId: string;
  referrerCustomerId: string;
  referredCustomerId: string;
  referredCustomerName?: string;
  applicationNo?: string;
  cscOrderId?: string;
  invoiceNo?: string;
  paymentTxnId: string;
  serviceId?: string;
  serviceName?: string;
  invoiceNetAmount: number;
  rateType: ReferralRateType;
  rateValue: number;
  earnedAmount: number;
  status: 'CREDITED' | 'PENDING' | 'REVERSED';
  idempotencyKey: string;
  createdAt: string;
  createdBy?: string;
  updatedAt?: string;
  referrerUid?: string;
  customerUid?: string;
}

export interface CampaignRateAuditRecord {
  auditId: string;
  changeType: 'CAMPAIGN_SETTINGS' | 'REFERRAL_RATE' | 'WALLET_ADJUSTMENT';
  previousRate?: string;
  newRate?: string;
  effectiveDate?: string;
  policy?: ReferralRatePolicy;
  adjustmentTotal?: number;
  affectedCustomersCount?: number;
  targetCustomerId?: string;
  walletType?: RewardWalletType;
  reason: string;
  actorUserId: string;
  createdAt: string;
}

export interface CustomerWalletSummary {
  walletType: RewardWalletType;
  totalEarned: number;
  availableBalance: number;
  pendingBalance: number;
  totalRedeemed: number;
  expiredAmount: number;
  reversedAmount: number;
  nextExpiryAt: string | null;
}

export interface CustomerRewardsOverview {
  customerId: string;
  customerName: string;
  referralCode: string;
  referredByCustomerId: string | null;
  referralCodeUsed: string | null;
  referredAt: string | null;
  referralLocked: boolean;
  referredCustomersCount: number;
  scratchWallet: CustomerWalletSummary;
  referralWallet: CustomerWalletSummary;
  combinedAvailableBalance: number;
  scratchCards: ScratchCardRecord[];
  referralEarnings: ReferralEarningRecord[];
  ledgerEntries: RewardLedgerEntry[];
}

export interface InvoiceRewardsBreakdown {
  serviceChargeAmount: number;
  govtFeeAmount: number;
  otherChargesAmount: number;
  grossBillAmount: number;
  manualDiscountAmount: number;
  scratchDiscountAmount: number;
  referralDiscountAmount: number;
  totalRewardDiscountAmount: number;
  totalDiscountAmount: number;
  finalPayableAmount: number;
  availableScratchBalance: number;
  availableReferralBalance: number;
  applyMode: RewardApplyMode;
  eligibleForRewards: boolean;
  ineligibleReason?: string;
  allocations: Array<{
    walletType: RewardWalletType;
    sourceId: string;
    amount: number;
  }>;
}

export type CampaignAuditLogEntry = CampaignRateAuditRecord;

export interface DailyScratchPoolStats {
  campaignDate: string;
  dailyPoolAmount: number;
  totalDistributedAmount: number;
  remainingPoolAmount: number;
  totalCardsIssued: number;
  scratchedCardsCount: number;
  wonCardsCount: number;
  consolationCardsCount: number;
  poolExhausted: boolean;
}

export type InvoiceDiscountPreview = InvoiceRewardsBreakdown;

