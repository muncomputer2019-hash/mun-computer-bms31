import { Express, Request, Response } from 'express';
import { ErpStore } from './erpStore.js';
import { Phase03Store } from './phase03Store.js';
import { SecurityStore } from './securityStore.js';
import type { CscStore } from './cscStore.js';
import { ServerUser } from './types.js';
import {
  expireDueScratchCardsForCustomer,
  filterFeedbacksForActor,
  flushPendingRewardExpiryWrites,
  getCustomerRewardsOverview,
  getDailyScratchPoolStats,
  getTodayIstDateStr,
  manualAdjustCustomerWallet,
  previewInvoiceRewards,
  resolveLinkedErpCustomerForActor,
  revealScratchCard,
  updateRewardCampaignSettings,
} from './rewardsService.js';
import type { RewardWalletType } from '../shared/rewardsTypes.js';
import { FirestorePersistenceError } from './firebaseAdminDb.js';
import { getClientIp as getIp } from './clientIp.js';

interface AuthedRequest extends Request {
  authUser?: ServerUser;
}

function ok(res: Response, data: unknown, message = 'OK', status = 200) {
  return res.status(status).json({
    success: true,
    message,
    data,
    meta: { timestamp: new Date().toISOString() },
  });
}

function fail(res: Response, message: string, status = 400) {
  return res.status(status).json({
    success: false,
    message,
    data: null,
    meta: { timestamp: new Date().toISOString() },
  });
}

function round2(n: number): number {
  return Math.round((Number.isFinite(Number(n)) ? Number(n) : 0) * 100) / 100;
}

export function registerRewardsRoutes(
  app: Express,
  securityStore: SecurityStore,
  p3: Phase03Store,
  erp: ErpStore,
  requireAuth: (req: AuthedRequest, res: Response, next: () => void) => void,
  onPersistRuntime?: () => void,
  cscStore?: CscStore
) {
  // 1. Role-Aware Rewards & Referral Summary
  app.get('/api/erp/rewards/summary', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const nowIso = new Date().toISOString();

    if (actor.role === 'CUSTOMER') {
      const linked = resolveLinkedErpCustomerForActor(erp, actor);
      if (linked) {
        expireDueScratchCardsForCustomer(erp, linked.customerId, nowIso, 'SYSTEM');
        await flushPendingRewardExpiryWrites(erp).catch(() => {});
      }
      const customerOverview = linked ? getCustomerRewardsOverview(erp, linked.customerId) : null;
      const s = erp.rewardCampaignSettings;
      return ok(res, {
        roleMode: 'CUSTOMER',
        customerOverview,
        campaignConfig: {
          feedbackEnabled: s.feedbackEnabled,
          scratchEnabled: s.scratchEnabled,
          referralEnabled: s.referralEnabled,
          referralRateType: s.referralRateType,
          referralRateValue: s.referralRateValue,
          applyMode: s.applyMode,
          allowStacking: s.allowStacking,
          allowPartialRedemption: s.allowPartialRedemption,
          minInvoiceAmount: s.minInvoiceAmount,
          maxDiscountPerInvoice: s.maxDiscountPerInvoice,
          scratchExpiryDays: s.scratchExpiryDays,
          paused: s.paused,
        },
      });
    }

    if (
      !securityStore.hasPermission(actor, 'customers', 'VIEW') &&
      !securityStore.hasPermission(actor, 'applications', 'VIEW') &&
      !securityStore.hasPermission(actor, 'receipts', 'VIEW') &&
      !securityStore.hasPermission(actor, 'reports', 'VIEW')
    ) {
      return fail(res, 'Forbidden: insufficient permissions to view rewards summary.', 403);
    }

    expireDueScratchCardsForCustomer(erp, undefined, nowIso, 'SYSTEM');
    await flushPendingRewardExpiryWrites(erp).catch(() => {});
    const today = typeof req.query.date === 'string' && req.query.date.trim()
      ? req.query.date.trim()
      : getTodayIstDateStr();
    const dailyPoolStats = getDailyScratchPoolStats(erp, today);

    const wonCards = erp.scratchCards.filter((c) => c.outcome === 'WON' && c.status !== 'REVERSED');
    const totalScratchWonAmount = round2(wonCards.reduce((s, c) => s + c.prizeAmount, 0));
    const totalScratchRedeemedAmount = round2(
      erp.rewardLedger
        .filter((e) => e.walletType === 'SCRATCH' && e.entryType === 'REDEEM')
        .reduce((s, e) => s + Math.abs(e.signedAmount), 0)
    );
    const totalScratchExpiredAmount = round2(
      erp.rewardLedger
        .filter((e) => e.walletType === 'SCRATCH' && e.entryType === 'EXPIRY')
        .reduce((s, e) => s + Math.abs(e.signedAmount), 0)
    );
    const totalReferralEarnedAmount = round2(
      erp.referralEarnings
        .filter((r) => r.status === 'CREDITED')
        .reduce((s, r) => s + r.earnedAmount, 0)
    );
    const totalReferralRedeemedAmount = round2(
      erp.rewardLedger
        .filter((e) => e.walletType === 'REFERRAL' && e.entryType === 'REDEEM')
        .reduce((s, e) => s + Math.abs(e.signedAmount), 0)
    );
    const totalReferredCustomers = erp.customers.filter(
      (c) => !c.deletedAt && !c.isArchived && Boolean(c.referredByCustomerId)
    ).length;

    const fbSummary = filterFeedbacksForActor(erp, actor, {});

    return ok(res, {
      roleMode: 'STAFF',
      settings: erp.rewardCampaignSettings,
      dailyPoolStats,
      campaignAuditLogs: erp.campaignAuditLogs.slice(0, 100),
      recentScratchCards: erp.scratchCards.slice(0, 120),
      recentReferralEarnings: erp.referralEarnings.slice(0, 120),
      recentLedger: erp.rewardLedger.slice(0, 150),
      kpis: {
        totalScratchPoolToday: dailyPoolStats.dailyPoolAmount,
        totalScratchAllocatedToday: dailyPoolStats.totalAllocatedToday,
        remainingScratchBudgetToday: dailyPoolStats.remainingBudget,
        totalScratchIssuedCount: erp.scratchCards.length,
        totalScratchWonAmount,
        totalScratchRedeemedAmount,
        totalScratchExpiredAmount,
        totalReferralEarnedAmount,
        totalReferralRedeemedAmount,
        totalReferredCustomers,
        totalFeedbacks: fbSummary.analytics.totalCount,
        avgRating: fbSummary.analytics.averageRating,
      },
    });
  });

  // 2. Customer Reward Wallet & Referral Profile (isolated per customer)
  app.get('/api/erp/rewards/customer/:customerId', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const targetCustomerId = String(req.params.customerId || '').trim();

    if (actor.role === 'CUSTOMER') {
      const linked = resolveLinkedErpCustomerForActor(erp, actor);
      if (!linked || linked.customerId !== targetCustomerId) {
        return fail(res, 'Forbidden: customers can only inspect their own reward wallets.', 403);
      }
    } else if (
      !securityStore.hasPermission(actor, 'customers', 'VIEW') &&
      !securityStore.hasPermission(actor, 'applications', 'VIEW')
    ) {
      return fail(res, 'Forbidden: missing customers.VIEW or applications.VIEW permission.', 403);
    }

    const overview = getCustomerRewardsOverview(erp, targetCustomerId);
    if (!overview) return fail(res, 'Customer not found.', 404);
    return ok(res, overview);
  });

  // 3. Server-Side Invoice Discount Preview
  app.post('/api/erp/rewards/preview-invoice', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const b = req.body ?? {};
    const customerId = String(b.customerId || '').trim();

    if (actor.role === 'CUSTOMER') {
      const linked = resolveLinkedErpCustomerForActor(erp, actor);
      if (!linked || (customerId && linked.customerId !== customerId)) {
        return fail(res, 'Forbidden: customers can only preview discounts for their own wallet.', 403);
      }
    } else if (
      !securityStore.hasPermission(actor, 'customers', 'VIEW') &&
      !securityStore.hasPermission(actor, 'applications', 'VIEW') &&
      !securityStore.hasPermission(actor, 'receipts', 'VIEW') &&
      !securityStore.hasPermission(actor, 'invoices', 'VIEW')
    ) {
      return fail(res, 'Forbidden: missing customers.VIEW or applications.VIEW permission.', 403);
    }

    const breakdown = previewInvoiceRewards(erp, {
      customerId,
      serviceIds: Array.isArray(b.serviceIds) ? b.serviceIds.map(String) : [],
      serviceChargeAmount: Number(b.serviceChargeAmount ?? b.subtotalAmount ?? 0),
      govtFeeAmount: Number(b.govtFeeAmount ?? 0),
      otherChargesAmount: Number(b.otherChargesAmount ?? 0),
      manualDiscountType: b.manualDiscountType === 'PERCENT' ? 'PERCENT' : 'FLAT',
      manualDiscountValue: Number(b.manualDiscountValue ?? 0),
      useScratchReward: b.useScratchReward,
      useReferralReward: b.useReferralReward,
      applyRewards: b.applyRewards,
    });
    return ok(res, breakdown);
  });

  // 4. Server-Side Scratch Card Reveal (Idempotent, Ownership Verified)
  app.post('/api/erp/rewards/scratch/:cardId/reveal', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    const cardId = String(req.params.cardId || '').trim();
    const card = erp.scratchCards.find((c) => c.cardId === cardId);
    if (!card) return fail(res, 'Scratch card not found.', 404);

    if (actor.role === 'CUSTOMER') {
      const linked = resolveLinkedErpCustomerForActor(erp, actor);
      if (!linked || linked.customerId !== card.customerId) {
        return fail(res, 'Forbidden: you can only scratch cards issued to your account.', 403);
      }
    } else if (
      !securityStore.hasPermission(actor, 'applications', 'VIEW') &&
      !securityStore.hasPermission(actor, 'customers', 'VIEW')
    ) {
      return fail(res, 'Forbidden: missing applications.VIEW permission.', 403);
    }

    try {
      const result = await revealScratchCard(erp, cardId, actor.userId);
      const overview = getCustomerRewardsOverview(erp, card.customerId);
      onPersistRuntime?.();
      return ok(
        res,
        {
          ...result,
          overview,
        },
        result.card.outcome === 'WON'
          ? `Congratulations! ₹${result.card.prizeAmount} credited to Scratch Reward wallet.`
          : result.card.message
      );
    } catch (err) {
      const status = err instanceof FirestorePersistenceError ? err.statusCode : 422;
      return fail(res, err instanceof Error ? err.message : 'Unable to scratch card.', status);
    }
  });

  // 5. Admin-Only Campaign & Referral Rate Settings (Future Only vs Lifetime Recalculation)
  app.put('/api/erp/rewards/settings', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!securityStore.isMasterAdminUser(actor)) {
      return fail(res, 'Forbidden: Only Master Admin can modify Scratch Card & Referral campaign settings.', 403);
    }

    try {
      const result = await updateRewardCampaignSettings(erp, req.body ?? {}, actor.userId);
      p3.addHistory({
        settingModule: 'Global Configuration',
        settingName: 'Scratch Card & Referral Campaign',
        oldValue: result.auditRecord.previousRate || '',
        newValue: `${result.auditRecord.newRate || ''} (${result.auditRecord.policy || ''})`,
        changeReason: result.auditRecord.reason,
        changedBy: actor.userId,
        approvedBy: actor.userId,
      });
      securityStore.addAuditLog({
        actorUserId: actor.userId,
        action: 'UPDATE_REWARD_CAMPAIGN_SETTINGS',
        targetType: 'reward_campaign',
        targetId: result.auditRecord.auditId,
        details: `${result.auditRecord.changeType}: ${result.auditRecord.previousRate} -> ${result.auditRecord.newRate} (${result.auditRecord.policy}), delta ₹${result.auditRecord.adjustmentTotal ?? 0}. Reason: ${result.auditRecord.reason}`,
        ipAddress: getIp(req),
      });
      onPersistRuntime?.();
      return ok(res, result, 'Reward campaign & referral settings saved.');
    } catch (err) {
      const status = err instanceof FirestorePersistenceError ? err.statusCode : 422;
      return fail(res, err instanceof Error ? err.message : 'Invalid reward campaign configuration.', status);
    }
  });

  // 6. Admin-Only Manual Reward Wallet Adjustment (Staff/Manager Strictly Blocked)
  app.post('/api/erp/rewards/adjust', requireAuth, async (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (!securityStore.isMasterAdminUser(actor)) {
      securityStore.addSecurityLog({
        actorUserId: actor.userId,
        eventType: 'UNAUTHORIZED_ACCESS',
        result: 'BLOCKED',
        ipAddress: getIp(req),
        deviceInfo: String(req.headers['user-agent'] || 'Client').slice(0, 120),
        summary: `Blocked non-Master-Admin (${actor.role}) attempt to manually modify customer reward wallet.`,
      });
      return fail(res, 'Forbidden: Only Master Admin can perform manual reward wallet adjustments.', 403);
    }

    const b = req.body ?? {};
    const walletType: RewardWalletType = b.walletType === 'REFERRAL' ? 'REFERRAL' : 'SCRATCH';
    const direction = b.direction === 'DEBIT' ? 'DEBIT' : 'CREDIT';

    try {
      const entry = await manualAdjustCustomerWallet(erp, {
        customerId: String(b.customerId || '').trim(),
        walletType,
        direction,
        amount: Number(b.amount),
        reason: String(b.reason || ''),
        actorUserId: actor.userId,
      });
      securityStore.addAuditLog({
        actorUserId: actor.userId,
        action: 'MANUAL_REWARD_WALLET_ADJUSTMENT',
        targetType: 'customer_wallet',
        targetId: entry.customerId,
        details: `${walletType} ${direction} ₹${entry.amount} -> balance ₹${entry.balanceAfter}. Reason: ${entry.reason}`,
        ipAddress: getIp(req),
      });
      erp.addActivity({
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'MANUAL_REWARD_WALLET_ADJUSTMENT',
        newValue: `${entry.customerId} ${walletType} ${direction} ₹${entry.amount}`,
        reason: entry.reason,
        ipAddress: getIp(req),
      });
      onPersistRuntime?.();
      const overview = getCustomerRewardsOverview(erp, entry.customerId);
      return ok(res, { entry, overview }, `Wallet adjustment posted (${entry.ledgerId}).`, 201);
    } catch (err) {
      const status = err instanceof FirestorePersistenceError ? err.statusCode : 422;
      return fail(res, err instanceof Error ? err.message : 'Unable to adjust reward wallet.', status);
    }
  });

  // 7. Admin/Manager/Auditor Rewards, Scratch, Referral & Feedback Analytics Report
  app.get('/api/erp/rewards/reports', requireAuth, (req: AuthedRequest, res) => {
    const actor = req.authUser!;
    if (actor.role === 'CUSTOMER' || !securityStore.hasPermission(actor, 'reports', 'VIEW')) {
      return fail(res, 'Forbidden: Rewards analytics reports require reports.VIEW permission.', 403);
    }

    const dateFrom = typeof req.query.dateFrom === 'string' ? req.query.dateFrom.trim() : '';
    const dateTo = typeof req.query.dateTo === 'string' ? req.query.dateTo.trim() : '';
    const serviceName = typeof req.query.serviceName === 'string' ? req.query.serviceName.trim() : '';

    const inDateRange = (iso?: string | null) => {
      const d = String(iso || '').slice(0, 10);
      if (!d) return true;
      if (dateFrom && d < dateFrom) return false;
      if (dateTo && d > dateTo) return false;
      return true;
    };

    const cards = erp.scratchCards.filter((c) => {
      if (!inDateRange(c.campaignDate || c.issuedAt)) return false;
      if (serviceName && serviceName !== 'ALL' && !(c.serviceName || '').toLowerCase().includes(serviceName.toLowerCase())) {
        return false;
      }
      return true;
    });

    const referrals = erp.referralEarnings.filter((r) => {
      if (!inDateRange(r.createdAt)) return false;
      if (serviceName && serviceName !== 'ALL' && !(r.serviceName || '').toLowerCase().includes(serviceName.toLowerCase())) {
        return false;
      }
      return true;
    });

    const ledgerFiltered = erp.rewardLedger.filter((e) => inDateRange(e.createdAt));

    const discountedApps = erp.applications.filter((a) => {
      if (!inDateRange(a.createdAt)) return false;
      const rewardDisc = Number(a.totalRewardDiscountAmount ?? 0);
      return rewardDisc > 0;
    });
    const discountedCscOrders = (cscStore?.orders || []).filter((o) => {
      if (!inDateRange(o.orderDate || o.createdAt)) return false;
      return Number(o.totalRewardDiscountAmount ?? 0) > 0;
    });

    const feedbackRes = filterFeedbacksForActor(erp, actor, {
      dateFrom: dateFrom || undefined,
      dateTo: dateTo || undefined,
      serviceName: serviceName || undefined,
    });

    // Referrer Leaderboard
    const referrerMap = new Map<
      string,
      {
        referrerCustomerId: string;
        referrerName: string;
        referredCount: number;
        totalCredited: number;
        totalReversed: number;
        earningEvents: number;
      }
    >();
    for (const c of erp.customers) {
      if (c.deletedAt || !c.referredByCustomerId) continue;
      const refCust = erp.customers.find((x) => x.customerId === c.referredByCustomerId);
      const cur = referrerMap.get(c.referredByCustomerId) || {
        referrerCustomerId: c.referredByCustomerId,
        referrerName: refCust?.fullName || c.referredByCustomerId,
        referredCount: 0,
        totalCredited: 0,
        totalReversed: 0,
        earningEvents: 0,
      };
      cur.referredCount += 1;
      referrerMap.set(c.referredByCustomerId, cur);
    }
    for (const r of referrals) {
      const refCust = erp.customers.find((x) => x.customerId === r.referrerCustomerId);
      const cur = referrerMap.get(r.referrerCustomerId) || {
        referrerCustomerId: r.referrerCustomerId,
        referrerName: refCust?.fullName || r.referrerCustomerId,
        referredCount: 0,
        totalCredited: 0,
        totalReversed: 0,
        earningEvents: 0,
      };
      if (r.status === 'CREDITED') {
        cur.totalCredited = round2(cur.totalCredited + r.earnedAmount);
        cur.earningEvents += 1;
      } else if (r.status === 'REVERSED') {
        cur.totalReversed = round2(cur.totalReversed + r.earnedAmount);
      }
      referrerMap.set(r.referrerCustomerId, cur);
    }

    const totalRewardDiscountGranted = round2(
      discountedApps.reduce((s, a) => s + Number(a.totalRewardDiscountAmount ?? 0), 0) +
        discountedCscOrders.reduce((s, o) => s + Number(o.totalRewardDiscountAmount ?? 0), 0)
    );

    return ok(res, {
      filters: { dateFrom, dateTo, serviceName },
      dailyPoolToday: getDailyScratchPoolStats(erp),
      scratchSummary: {
        totalIssued: cards.length,
        winnersCount: cards.filter((c) => c.outcome === 'WON' && c.status !== 'REVERSED').length,
        consolationCount: cards.filter((c) => c.outcome === 'CONSOLATION').length,
        unscratchedCount: cards.filter((c) => c.status === 'UNSCRATCHED').length,
        expiredCount: cards.filter((c) => c.status === 'EXPIRED').length,
        reversedCount: cards.filter((c) => c.status === 'REVERSED').length,
        totalWonAmount: round2(cards.filter((c) => c.outcome === 'WON' && c.status !== 'REVERSED').reduce((s, c) => s + c.prizeAmount, 0)),
        totalRedeemedAmount: round2(cards.reduce((s, c) => s + c.redeemedAmount, 0)),
        totalRemainingAmount: round2(cards.filter((c) => c.status === 'SCRATCHED' && c.outcome === 'WON').reduce((s, c) => s + c.remainingAmount, 0)),
      },
      referralSummary: {
        totalEarningEvents: referrals.length,
        totalCreditedAmount: round2(referrals.filter((r) => r.status === 'CREDITED').reduce((s, r) => s + r.earnedAmount, 0)),
        totalReversedAmount: round2(referrals.filter((r) => r.status === 'REVERSED').reduce((s, r) => s + r.earnedAmount, 0)),
        referrers: Array.from(referrerMap.values()).sort((a, b) => b.totalCredited - a.totalCredited),
      },
      discountSummary: {
        discountedInvoicesCount: discountedApps.length + discountedCscOrders.length,
        totalRewardDiscountGranted,
        totalScratchDiscountGranted: round2(
          discountedApps.reduce((s, a) => s + Number(a.scratchDiscountAmount ?? 0), 0) +
            discountedCscOrders.reduce((s, o) => s + Number(o.scratchDiscountAmount ?? 0), 0)
        ),
        totalReferralDiscountGranted: round2(
          discountedApps.reduce((s, a) => s + Number(a.referralDiscountAmount ?? 0), 0) +
            discountedCscOrders.reduce((s, o) => s + Number(o.referralDiscountAmount ?? 0), 0)
        ),
      },
      feedbackAnalytics: feedbackRes.analytics,
      anomaliesAndReversals: ledgerFiltered
        .filter((e) => e.entryType === 'REVERSAL' || e.entryType === 'ADJUSTMENT' || e.entryType === 'EXPIRY')
        .slice(0, 100),
      campaignAuditLogs: erp.campaignAuditLogs.filter((l) => inDateRange(l.createdAt)).slice(0, 100),
      cards: cards.slice(0, 150),
      referrals: referrals.slice(0, 150),
    });
  });
}
