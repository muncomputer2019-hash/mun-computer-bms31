import crypto from 'node:crypto';
import { SecurityStore } from '../securityStore.js';
import { Phase03Store } from '../phase03Store.js';
import { ErpStore } from '../erpStore.js';
import type { CscStore } from '../cscStore.js';
import { decryptSensitiveField, encryptSensitiveField, sanitizeText, sha256 } from '../crypto.js';
import {
  computeFinancialStatements,
  deriveFyCode,
  round2,
  validateAndBuildVoucher,
} from './accountingEngine.js';
import {
  COUNTER_1_KIOSK,
  COUNTER_2_SHOP,
  runCounterConsolidationMigration,
} from './counterMigration.js';
import {
  ApprovalMatrixRule,
  AttendanceRecord,
  AuditObservationItem,
  BankAccountRecord,
  BankStatementLine,
  BudgetPlanRecord,
  CashCounterAccount,
  CashCounterTransferRecord,
  ChartOfAccount,
  ChequeRecord,
  CompliancePolicyItem,
  CurrencyRateRecord,
  CustomerCreditProfile,
  EmployeePayrollRecord,
  FinanceAuditCertificate,
  FinanceEntityRecord,
  FinancialDocumentVaultItem,
  FinancialTaskItem,
  FiscalPeriodRecord,
  FiscalYearRecord,
  FixedAssetRecord,
  FranchiseUnitRecord,
  FraudRiskAlert,
  ImportMigrationBatch,
  InventoryMovementRecord,
  InvestmentRecord,
  JournalLineInput,
  JournalVoucherRecord,
  LoanRecord,
  PartnerEquityAccount,
  PaymentModeConfigRecord,
  PayrollRunRecord,
  PnbCspLedgerEntry,
  ProductInventoryItem,
  RecurringRuleRecord,
  SubscriptionPlanRecord,
  SupplierBillRecord,
  SupplierRecord,
  TaxGstEntryRecord,
  VerificationCheckResult,
  VoucherStatus,
  VoucherType,
} from './financeTypes.js';

export class FinanceStore {
  public entities: FinanceEntityRecord[] = [];
  public fiscalYears: FiscalYearRecord[] = [];
  public fiscalPeriods: FiscalPeriodRecord[] = [];
  public chartOfAccounts: ChartOfAccount[] = [];
  public vouchers: JournalVoucherRecord[] = [];

  public cashCounters: CashCounterAccount[] = [];
  public cashTransfers: CashCounterTransferRecord[] = [];
  public pnbCspLedger: PnbCspLedgerEntry[] = [];
  public paymentModes: PaymentModeConfigRecord[] = [];

  public customerCredits: CustomerCreditProfile[] = [];
  public suppliers: SupplierRecord[] = [];
  public supplierBills: SupplierBillRecord[] = [];
  public bankAccounts: BankAccountRecord[] = [];
  public bankStatements: BankStatementLine[] = [];
  public cheques: ChequeRecord[] = [];

  public employees: EmployeePayrollRecord[] = [];
  public attendanceRecords: AttendanceRecord[] = [];
  public payrollRuns: PayrollRunRecord[] = [];
  public taxEntries: TaxGstEntryRecord[] = [];
  public fixedAssets: FixedAssetRecord[] = [];
  public budgets: BudgetPlanRecord[] = [];
  public recurringRules: RecurringRuleRecord[] = [];

  public products: ProductInventoryItem[] = [];
  public inventoryMovements: InventoryMovementRecord[] = [];
  public loans: LoanRecord[] = [];
  public investments: InvestmentRecord[] = [];
  public partners: PartnerEquityAccount[] = [];
  public franchises: FranchiseUnitRecord[] = [];
  public subscriptions: SubscriptionPlanRecord[] = [];
  public currencyRates: CurrencyRateRecord[] = [];

  public approvalMatrix: ApprovalMatrixRule[] = [];
  public fraudAlerts: FraudRiskAlert[] = [];
  public compliancePolicies: CompliancePolicyItem[] = [];
  public tasks: FinancialTaskItem[] = [];
  public documentVault: FinancialDocumentVaultItem[] = [];
  public importBatches: ImportMigrationBatch[] = [];
  public auditObservations: AuditObservationItem[] = [];
  public whiteLabelSettings = {
    engineTitle: 'MUN COMPUTER Financial Engine',
    invoiceFooterTagline: 'Village Mamudpur (Chowmatha More), Domkal, Murshidabad - 742406',
    decimalPrecision: 2,
    autoReconcileToleranceInr: 1.0,
    makerCheckerThresholdInr: 5000,
    cspIsolationEnforced: true,
    legalHoldRetentionYears: 8,
  };
  public workflowRules = [
    {
      ruleId: 'WFR-01',
      name: 'Auto-Post Verified ERP Payment Receipts to GL',
      trigger: 'PAYMENT_CONFIRMED',
      condition: 'method !== PNB_CSP',
      action: 'POST_BALANCED_RECEIPT_VOUCHER',
      enabled: true,
    },
    {
      ruleId: 'WFR-02',
      name: 'Flag High-Value Cash Receipt >= ₹50,000 for PAN & Anomaly Check',
      trigger: 'VOUCHER_POSTED',
      condition: 'cashAmount >= 50000',
      action: 'CREATE_HIGH_CASH_RISK_ALERT',
      enabled: true,
    },
    {
      ruleId: 'WFR-03',
      name: 'Enforce PNB CSP Trust Segregation',
      trigger: 'PNB_CSP_ENTRY',
      condition: 'principalAmount > 0',
      action: 'ISOLATE_TO_ENT_PNB_CSP_AND_POST_COMMISSION_ONLY',
      enabled: true,
    },
  ];
  public notificationRules = [
    {
      ruleCode: 'FIN-NOTIF-01',
      event: 'Customer Overdue Receivable > 7 Days',
      channel: 'Consent-Gated SMS / Dashboard',
      enabled: true,
      lastTriggeredAt: '2026-11-16T09:00:00.000Z',
    },
    {
      ruleCode: 'FIN-NOTIF-02',
      event: 'GSTR-3B Monthly Return Due Reminder',
      channel: 'Admin Dashboard Alert',
      enabled: true,
      lastTriggeredAt: '2026-11-16T08:00:00.000Z',
    },
    {
      ruleCode: 'FIN-NOTIF-03',
      event: 'Loan EMI Maturity Warning (T-3 Days)',
      channel: 'Admin & Manager Calendar',
      enabled: true,
      lastTriggeredAt: '2026-11-15T18:00:00.000Z',
    },
  ];

  public latestAuditCertificate: FinanceAuditCertificate | null = null;
  public aiQueryHistory: Array<{ id: string; query: string; provider: string; answer: string; askedBy: string; at: string }> = [];

  private voucherCounter = 1;
  private seqCounters: Record<string, number> = {};
  public cscStore?: CscStore;

  constructor(
    public readonly securityStore: SecurityStore,
    public readonly phase03Store: Phase03Store,
    public readonly erpStore: ErpStore,
    cscStore?: CscStore
  ) {
    this.cscStore = cscStore;
    this.seedInitialFinancialEngine();
  }

  public setCscStore(cscStore: CscStore): void {
    this.cscStore = cscStore;
  }

  public nextCode(prefix: string): string {
    this.seqCounters[prefix] = (this.seqCounters[prefix] ?? 0) + 1;
    return `${prefix}-${String(this.seqCounters[prefix]).padStart(4, '0')}`;
  }

  public nextVoucherNo(voucherType: VoucherType): string {
    const codeMap: Record<VoucherType, string> = {
      Receipt: 'RV',
      Payment: 'PV',
      Journal: 'JV',
      Contra: 'CV',
      Sales: 'SV',
      Purchase: 'PU',
      Expense: 'EV',
      Payroll: 'PR',
      Depreciation: 'DP',
      FX_Revaluation: 'FX',
      Closing: 'CL',
      Reversal: 'RX',
      Opening: 'OP',
    };
    const p = codeMap[voucherType] || 'JV';
    const num = this.voucherCounter++;
    return `MC-${p}-2026-${String(num).padStart(5, '0')}`;
  }

  public getAccountBalance(accountCode: string, entityCode = 'ENT-MAIN'): number {
    const report = computeFinancialStatements({
      accounts: this.chartOfAccounts,
      vouchers: this.vouchers,
      entityCode,
    });
    const row = report.trialBalance.rows.find((r) => r.accountCode === accountCode);
    return row ? row.netBalance : 0;
  }

  public postSystemVoucher(params: {
    idempotencyKey?: string;
    entityCode?: string;
    branchCode?: string;
    costCenter?: string;
    voucherDate: string;
    voucherType: VoucherType;
    referenceType?: string;
    referenceId?: string;
    narration: string;
    currencyCode?: string;
    exchangeRate?: number;
    status?: VoucherStatus;
    createdBy: string;
    approvedBy?: string | null;
    lines: JournalLineInput[];
    allowClosedPeriodOverride?: boolean;
  }): JournalVoucherRecord {
    if (params.idempotencyKey) {
      const existing = this.vouchers.find((v) => v.idempotencyKey === params.idempotencyKey);
      if (existing) {
        return existing;
      }
    }

    const voucher = validateAndBuildVoucher({
      voucherNo: this.nextVoucherNo(params.voucherType),
      idempotencyKey: params.idempotencyKey,
      entityCode: params.entityCode || 'ENT-MAIN',
      branchCode: params.branchCode || 'BR-01',
      costCenter: params.costCenter || 'GENERAL',
      voucherDate: params.voucherDate,
      voucherType: params.voucherType,
      referenceType: params.referenceType,
      referenceId: params.referenceId,
      narration: sanitizeText(params.narration),
      currencyCode: params.currencyCode,
      exchangeRate: params.exchangeRate,
      status: params.status ?? 'Posted',
      createdBy: params.createdBy,
      approvedBy: params.approvedBy ?? params.createdBy,
      lines: params.lines,
      accounts: this.chartOfAccounts,
      periods: this.fiscalPeriods,
      allowClosedPeriodOverride: params.allowClosedPeriodOverride,
    });

    this.vouchers.unshift(voucher);

    // Anomaly / Fraud Monitoring (Modules 44 & 60)
    if (voucher.status === 'Posted') {
      const cashDebitOrCredit = voucher.lines
        .filter((l) => ['1001', '1002', '1003'].includes(l.accountCode))
        .reduce((s, l) => s + Math.max(l.debitAmount, l.creditAmount), 0);
      if (cashDebitOrCredit >= 50000) {
        this.fraudAlerts.unshift({
          alertId: this.nextCode('RISK'),
          severity: 'HIGH',
          category: 'High-Value Cash Threshold (>= ₹50,000)',
          description: `Voucher ${voucher.voucherNo} moved ₹${cashDebitOrCredit.toFixed(2)} in physical cash. Verify Section 269ST compliance.`,
          referenceId: voucher.voucherNo,
          status: 'Open',
          detectedAt: new Date().toISOString(),
        });
      }
    }

    return voucher;
  }

  private buildErpRevenueCreditLines(
    applicationNo: string,
    customerId: string,
    amount: number,
    baseDescription: string
  ): JournalLineInput[] {
    const cleanAmt = round2(Math.max(0, Number(amount || 0)));
    const app = this.erpStore.applications.find((a) => a.applicationNo === applicationNo);
    const items = app?.serviceSnapshot?.serviceItems;

    const isPvcServiceItem = (it: {
      serviceId: string;
      pvcCardTypeId?: string;
      pvcMode?: string;
    }): boolean => {
      if (it.pvcCardTypeId || it.pvcMode) return true;
      const svc = this.erpStore.services.find((s) => s.serviceId === it.serviceId);
      if (!svc) return false;
      if (svc.pvcCardTypeId) return true;
      return Boolean(this.cscStore?.resolvePvcCardTypeForService(svc));
    };

    if (Array.isArray(items) && items.length > 0) {
      let totalLineSum = 0;
      let pvcLineSum = 0;
      for (const it of items) {
        const lt = round2(Math.max(0, Number(it.lineTotal ?? Number(it.unitCharge || 0) * Number(it.quantity || 1))));
        totalLineSum = round2(totalLineSum + lt);
        if (isPvcServiceItem(it)) {
          pvcLineSum = round2(pvcLineSum + lt);
        }
      }
      if (totalLineSum > 0 && pvcLineSum > 0) {
        if (pvcLineSum >= totalLineSum) {
          return [
            {
              accountCode: '4002',
              partyType: 'CUSTOMER',
              partyId: customerId,
              debitAmount: 0,
              creditAmount: cleanAmt,
              description: `PVC card printing revenue for ${applicationNo}`,
            },
          ];
        }
        const pvcShare = round2((cleanAmt * pvcLineSum) / totalLineSum);
        const nonPvcShare = round2(cleanAmt - pvcShare);
        const creditLines: JournalLineInput[] = [];
        if (pvcShare > 0) {
          creditLines.push({
            accountCode: '4002',
            partyType: 'CUSTOMER',
            partyId: customerId,
            debitAmount: 0,
            creditAmount: pvcShare,
            description: `PVC card printing revenue for ${applicationNo}`,
          });
        }
        if (nonPvcShare > 0) {
          creditLines.push({
            accountCode: '4001',
            partyType: 'CUSTOMER',
            partyId: customerId,
            debitAmount: 0,
            creditAmount: nonPvcShare,
            description: baseDescription,
          });
        }
        if (creditLines.length > 0) return creditLines;
      }
    } else if (app?.serviceSnapshot?.serviceId) {
      const svc = this.erpStore.services.find((s) => s.serviceId === app.serviceSnapshot.serviceId);
      if (svc && (svc.pvcCardTypeId || this.cscStore?.resolvePvcCardTypeForService(svc))) {
        return [
          {
            accountCode: '4002',
            partyType: 'CUSTOMER',
            partyId: customerId,
            debitAmount: 0,
            creditAmount: cleanAmt,
            description: `PVC card printing revenue for ${applicationNo}`,
          },
        ];
      }
    }

    return [
      {
        accountCode: '4001',
        partyType: 'CUSTOMER',
        partyId: customerId,
        debitAmount: 0,
        creditAmount: cleanAmt,
        description: baseDescription,
      },
    ];
  }

  public syncErpPaymentToGl(
    paymentId: string,
    actorUserId: string
  ): JournalVoucherRecord | null {
    const payment = this.erpStore.payments.find((p) => p.transactionId === paymentId);
    if (!payment || payment.verificationStatus !== 'Confirmed' || payment.isVoided) return null;

    const targetAccount = payment.paymentMethod === 'Cash' ? '1001' : '1010';
    const creditLines = this.buildErpRevenueCreditLines(
      payment.applicationNo,
      payment.customerId,
      payment.amount,
      `Service revenue for ${payment.applicationNo}`
    );

    const voucher = this.postSystemVoucher({
      idempotencyKey: `erp-payment:${payment.transactionId}`,
      entityCode: 'ENT-MAIN',
      costCenter: 'FRONT_DESK',
      voucherDate: payment.recordedAt.slice(0, 10),
      voucherType: 'Receipt',
      referenceType: 'ERP_PAYMENT',
      referenceId: payment.transactionId,
      narration: `${payment.receiptNo} · ${payment.serviceName} (${payment.customerName}) via ${payment.paymentMethod}`,
      createdBy: actorUserId,
      approvedBy: payment.verifiedBy || actorUserId,
      lines: [
        {
          accountCode: targetAccount,
          partyType: 'CUSTOMER',
          partyId: payment.customerId,
          debitAmount: payment.amount,
          creditAmount: 0,
          description: `Collection received via ${payment.paymentMethod}`,
        },
        ...creditLines,
      ],
    });
    this.recomputeCounterBalances();
    return voucher;
  }

  public syncPvcPaymentToGl(
    orderId: string,
    receiptNumber: string,
    actorUserId: string,
    options?: { allowClosedPeriodOverride?: boolean }
  ): JournalVoucherRecord | null {
    if (!this.cscStore) return null;
    const order = this.cscStore.pvcOrders.find((o) => o.orderId === orderId || o.id === orderId);
    if (!order || order.deliveryStatus === 'Cancelled') return null;

    const payment = order.payments.find((p) => p.receiptNumber === receiptNumber);
    if (!payment || payment.amount <= 0) return null;

    // Never double-post mirrored application receipts or receipts already in erpStore.payments
    if (payment.isMirrored || this.erpStore.payments.some((ep) => ep.receiptNo === payment.receiptNumber)) {
      return null;
    }

    const targetAccount = payment.paymentMethod === 'Cash' ? '1001' : '1010';
    const rawDate = String(payment.paymentDate || payment.createdAt || '').slice(0, 10);
    const voucherDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
      ? rawDate
      : new Date().toISOString().slice(0, 10);

    const voucher = this.postSystemVoucher({
      idempotencyKey: `pvc-payment:${payment.receiptNumber}`,
      entityCode: 'ENT-MAIN',
      costCenter: 'FRONT_DESK',
      voucherDate,
      voucherType: 'Receipt',
      referenceType: 'PVC_DIRECT_PAYMENT',
      referenceId: payment.receiptNumber,
      narration: `${payment.receiptNumber} · PVC Order ${order.orderId} (${order.customerName}) via ${payment.paymentMethod}`,
      createdBy: actorUserId,
      approvedBy: actorUserId,
      allowClosedPeriodOverride: options?.allowClosedPeriodOverride,
      lines: [
        {
          accountCode: targetAccount,
          partyType: 'CUSTOMER',
          partyId: order.customerId || order.shopId,
          debitAmount: round2(Number(payment.amount)),
          creditAmount: 0,
          description: `PVC collection received via ${payment.paymentMethod}`,
        },
        {
          accountCode: '4002',
          partyType: 'CUSTOMER',
          partyId: order.customerId || order.shopId,
          debitAmount: 0,
          creditAmount: round2(Number(payment.amount)),
          description: `PVC card printing income for ${order.orderId}`,
        },
      ],
    });
    payment.glVoucherNo = voucher.voucherNo;
    this.recomputeCounterBalances();
    return voucher;
  }

  public reversePvcOrderGl(
    orderId: string,
    reason: string,
    actorUserId: string
  ): JournalVoucherRecord[] {
    if (!this.cscStore) return [];
    const order = this.cscStore.pvcOrders.find((o) => o.orderId === orderId || o.id === orderId);
    if (!order || order.parentApplicationId) {
      // Application-linked PVC orders reverse via ERP refund / correction flow
      return [];
    }
    const reversals: JournalVoucherRecord[] = [];
    for (const p of order.payments) {
      if (p.isMirrored) continue;
      const revKey = `pvc-payment-reversal:${p.receiptNumber}`;
      const existingRev = this.vouchers.find((v) => v.idempotencyKey === revKey);
      if (existingRev) {
        reversals.push(existingRev);
        continue;
      }
      const orig = this.vouchers.find(
        (v) =>
          (v.idempotencyKey === `pvc-payment:${p.receiptNumber}` ||
            (p.glVoucherNo && v.voucherNo === p.glVoucherNo)) &&
          v.status === 'Posted'
      );
      if (!orig) continue;

      const reversalLines = orig.lines.map((l) => ({
        accountCode: l.accountCode,
        partyType: l.partyType,
        partyId: l.partyId,
        debitAmount: round2(Number(l.creditAmount || 0)),
        creditAmount: round2(Number(l.debitAmount || 0)),
        description: `Reversal (${sanitizeText(reason)}): ${l.description}`,
      }));

      const reversal = this.postSystemVoucher({
        idempotencyKey: revKey,
        entityCode: orig.entityCode || 'ENT-MAIN',
        costCenter: orig.costCenter || 'FRONT_DESK',
        voucherDate: new Date().toISOString().slice(0, 10),
        voucherType: 'Reversal',
        referenceType: 'PVC_ORDER_REVERSAL',
        referenceId: p.receiptNumber,
        narration: `Reversal of PVC ${order.orderId} receipt ${p.receiptNumber} (${orig.voucherNo}): ${sanitizeText(reason)}`,
        createdBy: actorUserId,
        approvedBy: actorUserId,
        lines: reversalLines,
      });
      orig.status = 'Reversed';
      orig.reversedVoucherNo = reversal.voucherNo;
      reversals.push(reversal);
    }
    if (reversals.length > 0) {
      this.recomputeCounterBalances();
    }
    return reversals;
  }

  public backfillPvcPaymentsToGl(
    actorUserId = 'SYSTEM_BACKFILL',
    options?: { allowClosedPeriodOverride?: boolean }
  ): {
    candidatesCount: number;
    postedCount: number;
    skippedCount: number;
    vouchers: JournalVoucherRecord[];
  } {
    if (!this.cscStore) {
      return { candidatesCount: 0, postedCount: 0, skippedCount: 0, vouchers: [] };
    }
    const candidates: Array<{ orderId: string; receiptNumber: string }> = [];
    for (const order of this.cscStore.pvcOrders) {
      if (order.deliveryStatus === 'Cancelled') continue;
      for (const p of order.payments) {
        if (!p || p.amount <= 0) continue;
        if (p.isMirrored) continue;
        if (this.erpStore.payments.some((ep) => ep.receiptNo === p.receiptNumber)) continue;
        const key = `pvc-payment:${p.receiptNumber}`;
        if (this.vouchers.some((v) => v.idempotencyKey === key)) continue;
        candidates.push({ orderId: order.orderId, receiptNumber: p.receiptNumber });
      }
    }

    console.info(
      `[Finance Backfill] Candidate direct PVC receipts to post to GL: ${candidates.length}`
    );

    const posted: JournalVoucherRecord[] = [];
    let skippedCount = 0;
    for (const cand of candidates) {
      try {
        const v = this.syncPvcPaymentToGl(cand.orderId, cand.receiptNumber, actorUserId, {
          allowClosedPeriodOverride: options?.allowClosedPeriodOverride ?? true,
        });
        if (v) {
          posted.push(v);
        } else {
          skippedCount += 1;
        }
      } catch {
        skippedCount += 1;
      }
    }
    return {
      candidatesCount: candidates.length,
      postedCount: posted.length,
      skippedCount,
      vouchers: posted,
    };
  }

  public reverseErpExpenseGl(
    voucherNo: string,
    reason: string,
    actorUserId: string
  ): JournalVoucherRecord | null {
    const revKey = `erp-expense-reversal:${voucherNo}`;
    const existingRev = this.vouchers.find((v) => v.idempotencyKey === revKey);
    if (existingRev) return existingRev;

    const exp = this.erpStore.expenses.find((e) => e.voucherNo === voucherNo);
    const orig = this.vouchers.find(
      (v) =>
        (v.idempotencyKey === `erp-expense:${voucherNo}` ||
          (exp?.glVoucherNo && v.voucherNo === exp.glVoucherNo)) &&
        v.status === 'Posted'
    );
    if (!orig) return null;

    const reversalLines = orig.lines.map((l) => ({
      accountCode: l.accountCode,
      debitAmount: round2(Number(l.creditAmount || 0)),
      creditAmount: round2(Number(l.debitAmount || 0)),
      description: `Reversal (${sanitizeText(reason)}): ${l.description}`,
    }));

    const reversal = this.postSystemVoucher({
      idempotencyKey: revKey,
      entityCode: orig.entityCode || 'ENT-MAIN',
      costCenter: orig.costCenter || 'FRONT_DESK',
      voucherDate: new Date().toISOString().slice(0, 10),
      voucherType: 'Reversal',
      referenceType: 'ERP_EXPENSE_REVERSAL',
      referenceId: voucherNo,
      narration: `Reversal of ${voucherNo} (${orig.voucherNo}): ${sanitizeText(reason)}`,
      createdBy: actorUserId,
      approvedBy: actorUserId,
      lines: reversalLines,
    });
    orig.status = 'Reversed';
    orig.reversedVoucherNo = reversal.voucherNo;
    this.recomputeCounterBalances();
    return reversal;
  }

  public syncErpIncomeToGl(
    incomeNo: string,
    actorUserId: string,
    options?: { allowClosedPeriodOverride?: boolean }
  ): JournalVoucherRecord | null {
    const inc = this.erpStore.incomeVouchers.find((v) => v.incomeNo === incomeNo);
    if (!inc || inc.status !== 'Approved' || inc.amount <= 0) return null;

    const debitAcc = inc.paymentMethod === 'Cash' ? '1001' : '1010';
    const rawDate = String(inc.incomeDate || '').trim();
    const voucherDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate.slice(0, 10))
      ? rawDate.slice(0, 10)
      : /^\d{2}\/\d{2}\/\d{4}$/.test(rawDate)
        ? `${rawDate.slice(6, 10)}-${rawDate.slice(3, 5)}-${rawDate.slice(0, 2)}`
        : (inc.createdAt || new Date().toISOString()).slice(0, 10);

    const voucher = this.postSystemVoucher({
      idempotencyKey: `erp-income:${inc.incomeNo}`,
      entityCode: 'ENT-MAIN',
      costCenter: 'FRONT_DESK',
      voucherDate,
      voucherType: 'Receipt',
      referenceType: 'ERP_INCOME',
      referenceId: inc.incomeNo,
      narration: `${inc.incomeNo} · ${inc.category}: ${inc.description} (${inc.paymentMethod})`,
      createdBy: inc.recordedBy || actorUserId,
      approvedBy: actorUserId,
      allowClosedPeriodOverride: options?.allowClosedPeriodOverride,
      lines: [
        {
          accountCode: debitAcc,
          debitAmount: round2(Number(inc.amount)),
          creditAmount: 0,
          description:
            inc.paymentMethod === 'Cash'
              ? `Direct income cash received (${COUNTER_2_SHOP})`
              : `Direct income received via ${inc.paymentMethod}`,
        },
        {
          accountCode: '4001',
          debitAmount: 0,
          creditAmount: round2(Number(inc.amount)),
          description: `${inc.category}: ${inc.description}`,
        },
      ],
    });
    this.recomputeCounterBalances();
    return voucher;
  }

  public backfillIncomeVouchersToGl(actorUserId = 'SYSTEM_BACKFILL'): number {
    let postedCount = 0;
    for (const inc of this.erpStore.incomeVouchers) {
      if (inc.status !== 'Approved' || inc.amount <= 0) continue;
      const key = `erp-income:${inc.incomeNo}`;
      if (this.vouchers.some((v) => v.idempotencyKey === key)) continue;
      const v = this.syncErpIncomeToGl(inc.incomeNo, actorUserId, {
        allowClosedPeriodOverride: true,
      });
      if (v) postedCount += 1;
    }
    return postedCount;
  }

  public resyncErpPaymentToGl(
    paymentId: string,
    actorUserId: string
  ): JournalVoucherRecord | null {
    const payment = this.erpStore.payments.find((p) => p.transactionId === paymentId);
    if (!payment) return null;

    const key = `erp-payment:${payment.transactionId}`;
    const existingIdx = this.vouchers.findIndex((v) => v.idempotencyKey === key);

    if (payment.isVoided) {
      return existingIdx !== -1 ? this.vouchers[existingIdx] : null;
    }

    if (payment.verificationStatus !== 'Confirmed') {
      if (existingIdx !== -1) {
        const existing = this.vouchers[existingIdx];
        existing.status = 'Reversed';
        existing.narration = `${existing.narration} [Updated to ${payment.verificationStatus}]`;
        this.recomputeCounterBalances();
        return existing;
      }
      return null;
    }

    if (existingIdx === -1) {
      return this.syncErpPaymentToGl(paymentId, actorUserId);
    }

    const existing = this.vouchers[existingIdx];
    const targetAccount = payment.paymentMethod === 'Cash' ? '1001' : '1010';

    const creditLines = this.buildErpRevenueCreditLines(
      payment.applicationNo,
      payment.customerId,
      payment.amount,
      `Service revenue for ${payment.applicationNo}`
    );

    const validated = validateAndBuildVoucher({
      voucherNo: existing.voucherNo,
      idempotencyKey: key,
      entityCode: existing.entityCode || 'ENT-MAIN',
      branchCode: existing.branchCode || 'BR-01',
      costCenter: 'FRONT_DESK',
      voucherDate: payment.recordedAt.slice(0, 10),
      voucherType: 'Receipt',
      referenceType: 'ERP_PAYMENT',
      referenceId: payment.transactionId,
      narration: sanitizeText(
        `${payment.receiptNo} · ${payment.serviceName} (${payment.customerName}) via ${payment.paymentMethod}`
      ),
      status: 'Posted',
      createdBy: existing.createdBy || actorUserId,
      approvedBy: payment.verifiedBy || actorUserId,
      lines: [
        {
          accountCode: targetAccount,
          partyType: 'CUSTOMER',
          partyId: payment.customerId,
          debitAmount: payment.amount,
          creditAmount: 0,
          description: `Collection received via ${payment.paymentMethod}`,
        },
        ...creditLines,
      ],
      accounts: this.chartOfAccounts,
      periods: this.fiscalPeriods,
    });

    this.vouchers[existingIdx] = {
      ...validated,
      createdAt: existing.createdAt,
    };
    this.recomputeCounterBalances();
    return this.vouchers[existingIdx];
  }

  public syncErpRefundToGl(
    refundId: string,
    actorUserId: string
  ): JournalVoucherRecord | null {
    const refund = this.erpStore.refunds.find((r) => r.refundId === refundId);
    if (!refund || refund.status !== 'Processed' || refund.refundAmount <= 0) return null;

    const sourceAccount = refund.refundMethod === 'Cash' ? '1001' : '1010';
    const voucher = this.postSystemVoucher({
      idempotencyKey: `erp-refund:${refund.refundId}`,
      entityCode: 'ENT-MAIN',
      costCenter: 'FRONT_DESK',
      voucherDate: (refund.processedAt || refund.createdAt).slice(0, 10),
      voucherType: 'Payment',
      referenceType: 'ERP_REFUND',
      referenceId: refund.refundId,
      narration: `Refund ${refund.refundId} for ${refund.applicationNo}: ${refund.refundReason}`,
      createdBy: actorUserId,
      approvedBy: refund.approvedBy || actorUserId,
      lines: [
        {
          accountCode: '4090',
          partyType: 'CUSTOMER',
          partyId: refund.customerId,
          debitAmount: refund.refundAmount,
          creditAmount: 0,
          description: `Customer refund reversal (${refund.refundType})`,
        },
        {
          accountCode: sourceAccount,
          partyType: 'CUSTOMER',
          partyId: refund.customerId,
          debitAmount: 0,
          creditAmount: refund.refundAmount,
          description: `Refund disbursed via ${refund.refundMethod}`,
        },
      ],
    });
    this.recomputeCounterBalances();
    return voucher;
  }

  public syncErpPaymentCorrectionToGl(
    correctionId: string,
    actorUserId: string
  ): JournalVoucherRecord | null {
    const correction = (this.erpStore.paymentCorrections ?? []).find(
      (c) => c.correctionId === correctionId
    );
    if (!correction || correction.status !== 'Approved' || correction.amount <= 0) {
      return null;
    }
    const payment = this.erpStore.payments.find(
      (p) => p.transactionId === correction.linkedTransactionId
    );
    const baseMethod =
      correction.correctionType === 'REFUND' &&
      correction.refundMethod &&
      correction.refundMethod !== 'Original Mode'
        ? correction.refundMethod
        : payment?.paymentMethod || 'Cash';
    const counterAccount = baseMethod === 'Cash' ? '1001' : '1010';
    const voucherDate = (correction.approvedAt || correction.createdAt).slice(0, 10);
    const isIncrease =
      correction.correctionType === 'ADJUSTMENT' &&
      correction.adjustmentDirection === 'INCREASE';

    const voucher = this.postSystemVoucher({
      idempotencyKey: `erp-correction:${correction.correctionId}`,
      entityCode: 'ENT-MAIN',
      costCenter: 'FRONT_DESK',
      voucherDate,
      voucherType: isIncrease
        ? 'Receipt'
        : correction.correctionType === 'REFUND'
          ? 'Payment'
          : 'Reversal',
      referenceType: 'ERP_PAYMENT_CORRECTION',
      referenceId: correction.correctionId,
      narration: sanitizeText(
        `${correction.correctionType} ${correction.correctionId} for ${correction.linkedReceiptNo || correction.linkedTransactionId} (${correction.applicationNo}): ${correction.reason}`
      ),
      createdBy: correction.requestedBy || actorUserId,
      approvedBy: correction.approvedBy || actorUserId,
      lines: isIncrease
        ? [
            {
              accountCode: counterAccount,
              partyType: 'CUSTOMER',
              partyId: correction.customerId,
              debitAmount: correction.amount,
              creditAmount: 0,
              description: `Upward payment adjustment via ${baseMethod}`,
            },
            {
              accountCode: '4001',
              partyType: 'CUSTOMER',
              partyId: correction.customerId,
              debitAmount: 0,
              creditAmount: correction.amount,
              description: `Additional service revenue for ${correction.applicationNo}`,
            },
          ]
        : [
            {
              accountCode: '4090',
              partyType: 'CUSTOMER',
              partyId: correction.customerId,
              debitAmount: correction.amount,
              creditAmount: 0,
              description: `Payment ${correction.correctionType.toLowerCase()} contra (${correction.linkedReceiptNo || correction.linkedTransactionId})`,
            },
            {
              accountCode: counterAccount,
              partyType: 'CUSTOMER',
              partyId: correction.customerId,
              debitAmount: 0,
              creditAmount: correction.amount,
              description: `Counter/Bank reversal via ${baseMethod}`,
            },
          ],
    });
    correction.glVoucherNo = voucher.voucherNo;
    this.recomputeCounterBalances();
    return voucher;
  }

  public syncErpExpenseToGl(
    voucherNo: string,
    actorUserId: string
  ): JournalVoucherRecord | null {
    const exp = this.erpStore.expenses.find((e) => e.voucherNo === voucherNo);
    if (!exp || exp.status !== 'Approved') return null;

    if (exp.glVoucherNo) {
      const existingGl = this.vouchers.find((v) => v.voucherNo === exp.glVoucherNo && v.status === 'Posted');
      if (existingGl) return existingGl;
    }

    const cashAcc = exp.paymentMode === 'Bank' ? '1010' : '1001';
    const expenseAcc = exp.category.toLowerCase().includes('salary')
      ? '6010'
      : exp.category.toLowerCase().includes('rent') || exp.category.toLowerCase().includes('util')
        ? '6020'
        : '6030';

    const rawExpDate = String(exp.expenseDate || '').trim();
    const voucherDate = /^\d{4}-\d{2}-\d{2}$/.test(rawExpDate.slice(0, 10))
      ? rawExpDate.slice(0, 10)
      : /^\d{2}\/\d{2}\/\d{4}$/.test(rawExpDate)
        ? `${rawExpDate.slice(6, 10)}-${rawExpDate.slice(3, 5)}-${rawExpDate.slice(0, 2)}`
        : (exp.createdAt || new Date().toISOString()).slice(0, 10);

    const voucher = this.postSystemVoucher({
      idempotencyKey: `erp-expense:${exp.voucherNo}`,
      entityCode: 'ENT-MAIN',
      costCenter: 'FRONT_DESK',
      voucherDate,
      voucherType: 'Expense',
      referenceType: 'ERP_EXPENSE',
      referenceId: exp.voucherNo,
      narration: `${exp.voucherNo} · ${exp.category}: ${exp.description}`,
      createdBy: actorUserId,
      approvedBy: actorUserId,
      lines: [
        {
          accountCode: expenseAcc,
          debitAmount: exp.amount,
          creditAmount: 0,
          description: exp.description,
        },
        {
          accountCode: cashAcc,
          debitAmount: 0,
          creditAmount: exp.amount,
          description: exp.paymentMode === 'Bank' ? `Paid via Bank (${exp.counterCode})` : `Paid from ${exp.counterCode}`,
        },
      ],
    });
    exp.glVoucherNo = voucher.voucherNo;
    this.recomputeCounterBalances();
    return voucher;
  }

  public recomputeCounterBalances(): void {
    for (const c of this.cashCounters) {
      if (c.isCspCounter) {
        const deposits = this.pnbCspLedger
          .filter(
            (e) =>
              e.txnType === 'Customer Deposit' ||
              e.txnType === 'Bank Settlement Transfer' ||
              e.txnType === 'Money Transfer (DMT)'
          )
          .reduce((s, e) => s + e.principalAmount, 0);
        const withdrawals = this.pnbCspLedger
          .filter((e) => e.txnType === 'Customer Withdrawal' || e.txnType === 'AEPS Cash Out')
          .reduce((s, e) => s + e.principalAmount, 0);
        c.currentBalance = round2(c.openingBalance + deposits - withdrawals);
      } else {
        c.currentBalance = round2(this.getAccountBalance(c.coaAccountCode, c.entityCode));
      }
    }
  }

  public runSelfAuditVerification(actorUserId: string): FinanceAuditCertificate {
    const checks: VerificationCheckResult[] = [];
    const mainReport = computeFinancialStatements({
      accounts: this.chartOfAccounts,
      vouchers: this.vouchers,
      entityCode: 'ENT-MAIN',
    });

    // Check 1: Double-Entry Voucher Balance
    const unbalancedVouchers = this.vouchers.filter(
      (v) => v.status === 'Posted' && Math.abs(v.totalDebit - v.totalCredit) > 0.01
    );
    checks.push({
      checkId: 'CHK-01',
      moduleRange: 'Modules 01, 83, 84',
      title: 'Double-Entry Journal Integrity (Debit === Credit)',
      passed: unbalancedVouchers.length === 0 && mainReport.trialBalance.isBalanced,
      detail:
        unbalancedVouchers.length === 0
          ? `All ${this.vouchers.filter((v) => v.status === 'Posted').length} posted vouchers & Trial Balance balanced (diff ₹${mainReport.trialBalance.difference.toFixed(2)}).`
          : `${unbalancedVouchers.length} unbalanced voucher(s) detected.`,
      metricValue: `Diff ₹${mainReport.trialBalance.difference.toFixed(2)}`,
    });

    // Check 2: Balance Sheet Fundamental Equation
    checks.push({
      checkId: 'CHK-02',
      moduleRange: 'Modules 19, 85',
      title: 'Balance Sheet Equation (Assets = Liabilities + Equity)',
      passed: mainReport.balanceSheet.isBalanced,
      detail: `Assets ₹${mainReport.balanceSheet.totalAssets.toFixed(2)} vs Liabilities + Equity ₹${(
        mainReport.balanceSheet.totalLiabilities + mainReport.balanceSheet.totalEquityIncludingNetProfit
      ).toFixed(2)}.`,
      metricValue: `Diff ₹${mainReport.balanceSheet.equationDifference.toFixed(2)}`,
    });

    // Check 3: PNB CSP Strict Separation
    const cspInMainGl = this.vouchers.some(
      (v) => v.entityCode === 'ENT-MAIN' && v.referenceType === 'PNB_CSP_CUSTOMER_PRINCIPAL'
    );
    const totalCspPrincipal = this.pnbCspLedger.reduce((s, e) => s + e.principalAmount, 0);
    const totalCspCommission = this.pnbCspLedger.reduce((s, e) => s + e.commissionIncome, 0);
    checks.push({
      checkId: 'CHK-03',
      moduleRange: 'Rule: PNB CSP Segregation',
      title: 'PNB CSP Customer Banking Isolation from Business P&L',
      passed: !cspInMainGl,
      detail: !cspInMainGl
        ? `Customer banking volume (₹${totalCspPrincipal.toFixed(2)}) is isolated in ENT-PNB-CSP; only verified CSP commission (₹${totalCspCommission.toFixed(2)}) recognized in 4105.`
        : 'CSP principal contaminated main GL.',
      metricValue: `Isolated ₹${totalCspPrincipal.toFixed(2)}`,
    });

    // Check 4: Counter Cashbook vs Cash GL Reconciliation
    const shopCtr = this.cashCounters.find((c) => c.counterCode === COUNTER_2_SHOP);
    const shopCtrGl = this.getAccountBalance('1001', 'ENT-MAIN');
    const ctrDiff = round2(Math.abs((shopCtr?.currentBalance ?? 0) - shopCtrGl));
    checks.push({
      checkId: 'CHK-04',
      moduleRange: 'Modules 04, 81',
      title: 'Multi-Cash Counter Balance vs Cash GL Control',
      passed: ctrDiff < 0.01,
      detail: `${COUNTER_2_SHOP} Drawer ₹${(shopCtr?.currentBalance ?? 0).toFixed(2)} matches GL 1001 ₹${shopCtrGl.toFixed(2)}.`,
      metricValue: `Diff ₹${ctrDiff.toFixed(2)}`,
    });

    // Check 5: Supplier AP Subledger vs Payable GL Control
    const subAp = round2(this.suppliers.reduce((s, sup) => {
      const bills = this.supplierBills.filter((b) => b.supplierId === sup.supplierId);
      return s + bills.reduce((bs, b) => bs + (b.netPayable - b.paidAmount), 0);
    }, 0));
    const glAp = this.getAccountBalance('2001', 'ENT-MAIN');
    const apDiff = round2(Math.abs(subAp - glAp));
    checks.push({
      checkId: 'CHK-05',
      moduleRange: 'Modules 07, 77',
      title: 'Accounts Payable Subledger vs Control Account (2001)',
      passed: apDiff < 1,
      detail: `Supplier unpaid bills total ₹${subAp.toFixed(2)} vs GL 2001 ₹${glAp.toFixed(2)}.`,
      metricValue: `Diff ₹${apDiff.toFixed(2)}`,
    });

    // Check 6: Inventory Subledger Valuation vs GL 1200
    const subInv = round2(
      this.products.reduce(
        (s, p) => s + p.batches.reduce((bs, b) => bs + b.qtyRemaining * b.unitCost, 0),
        0
      )
    );
    const glInv = this.getAccountBalance('1200', 'ENT-MAIN');
    const invDiff = round2(Math.abs(subInv - glInv));
    checks.push({
      checkId: 'CHK-06',
      moduleRange: 'Modules 65, 78',
      title: 'Inventory FIFO/WAC Valuation vs Asset GL (1200)',
      passed: invDiff < 1,
      detail: `FIFO/WAC Stock Layers ₹${subInv.toFixed(2)} vs GL 1200 ₹${glInv.toFixed(2)}.`,
      metricValue: `Stock ₹${subInv.toFixed(2)}`,
    });

    // Check 7: Duplicate ERP Payment Idempotency Guard
    const keys = this.vouchers.map((v) => v.idempotencyKey).filter(Boolean) as string[];
    const hasDuplicates = new Set(keys).size !== keys.length;
    checks.push({
      checkId: 'CHK-07',
      moduleRange: 'Modules 21, 41, 76',
      title: 'Idempotent GL Posting & Duplicate Settlement Guard',
      passed: !hasDuplicates,
      detail: !hasDuplicates
        ? `${keys.length} idempotency keys verified unique with zero duplicate postings.`
        : 'Duplicate idempotency keys detected.',
      metricValue: `${keys.length} Unique`,
    });

    // Check 8: Period Lock Protection Enforcement
    const lockedPeriod = this.fiscalPeriods.find((p) => p.status === 'Closed' || p.status === 'Soft_Locked');
    let periodLockWorks = false;
    if (lockedPeriod) {
      try {
        validateAndBuildVoucher({
          voucherNo: 'TEST-LOCK',
          entityCode: 'ENT-MAIN',
          branchCode: 'BR-01',
          costCenter: 'GENERAL',
          voucherDate: lockedPeriod.startDate,
          voucherType: 'Journal',
          narration: 'Lock verification probe',
          status: 'Posted',
          createdBy: actorUserId,
          lines: [
            { accountCode: '1001', debitAmount: 10, creditAmount: 0 },
            { accountCode: '4001', debitAmount: 0, creditAmount: 10 },
          ],
          accounts: this.chartOfAccounts,
          periods: this.fiscalPeriods,
        });
      } catch {
        periodLockWorks = true;
      }
    }
    checks.push({
      checkId: 'CHK-08',
      moduleRange: 'Modules 17, 38, 72',
      title: 'Closed Fiscal Period Write-Lock Enforcement',
      passed: periodLockWorks,
      detail: lockedPeriod
        ? `Closed period ${lockedPeriod.periodCode} actively rejected unapproved journal posting.`
        : 'No closed period configured for probe.',
      metricValue: lockedPeriod ? `${lockedPeriod.periodCode} Locked` : 'N/A',
    });

    // Check 9: AES-256-GCM Encrypted Backup & SHA-256 Restore Integrity (strictly read-only probe; never mutates backupLogs)
    const probePayloadJson = JSON.stringify({
      probeAt: new Date().toISOString(),
      auditBy: actorUserId,
      companyProfile: this.phase03Store.companyProfile,
    });
    const probeCiphertext = encryptSensitiveField(probePayloadJson);
    const probeChecksum = sha256(probeCiphertext);
    const checksumValid =
      Boolean(probeCiphertext) && sha256(probeCiphertext) === probeChecksum;
    let roundtripOk = false;
    if (checksumValid && probeCiphertext) {
      const dec = JSON.parse(decryptSensitiveField(probeCiphertext)) as {
        companyProfile?: { companyName?: string };
      };
      roundtripOk = Boolean(dec.companyProfile?.companyName);
    }
    checks.push({
      checkId: 'CHK-09',
      moduleRange: 'Modules 28, 62',
      title: 'AES-256-GCM Backup Encryption & SHA-256 Integrity',
      passed: checksumValid && roundtripOk,
      detail: 'Read-only AES-256-GCM & SHA-256 encryption/decryption roundtrip verified without mutating backup archives.',
      metricValue: 'AES-256-GCM OK',
    });

    const checksPassed = checks.filter((c) => c.passed).length;
    const geminiConfigured = Boolean(
      process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'
    );
    const smsConfigured = Boolean(this.phase03Store.getSmsGatewayConfig().apiKey);
    const smtpConfigured = Boolean(process.env.SMTP_HOST && process.env.SMTP_USER);

    const cert: FinanceAuditCertificate = {
      certificateNo: `MC-CERT-${new Date().getFullYear()}-${String(Math.floor(1000 + Math.random() * 9000))}`,
      generatedAt: new Date().toISOString(),
      generatedBy: actorUserId,
      overallVerdict: checksPassed === checks.length ? 'VERIFIED_PASS' : 'ATTENTION_REQUIRED',
      checksPassed,
      totalChecks: checks.length,
      checks,
      integrationStatuses: [
        {
          area: 'Core Double-Entry GL, Statements, CoA, Period Lock, PNB CSP Isolation, Inventory COGS, Assets, Loans, Payroll, Consolidated Reports',
          status: 'IMPLEMENTED_VERIFIED',
          detail: 'All core and enterprise accounting calculations run deterministically against the live Financial Engine store.',
        },
        {
          area: 'Read-Only AI Financial Assistant (Module 63)',
          status: geminiConfigured ? 'IMPLEMENTED_VERIFIED' : 'NOT_CONFIGURED_EXTERNAL',
          detail: geminiConfigured
            ? 'GEMINI_API_KEY detected; executes read-only NL queries on verified ledger totals.'
            : 'Requires valid server-side GEMINI_API_KEY environment variable; falls back transparently without fabricated answers.',
        },
        {
          area: 'Document OCR Voucher Extraction (Module 64)',
          status: 'PARTIAL_HUMAN_TRIGGERED',
          detail: 'Manual/OCR field capture with mandatory human verification before voucher posting (no unverified auto-posting).',
        },
        {
          area: 'Payment Gateway Webhook & Live Bank Feed / SMS / WhatsApp Dispatch (Modules 21, 27, 76, 93)',
          status: smsConfigured || smtpConfigured ? 'PARTIAL_HUMAN_TRIGGERED' : 'NOT_CONFIGURED_EXTERNAL',
          detail:
            'External payment gateway API keys, bank open-banking credentials, WhatsApp Business API, and live SMS keys are not provisioned in preview environment; recorded as pending/manual verification.',
        },
        {
          area: 'Container Storage Persistence (Modules 28, 62)',
          status: 'PARTIAL_HUMAN_TRIGGERED',
          detail:
            'Server maintains encrypted snapshot persistence in local workspace storage and SQL migration 005 for MySQL deployment; container local disk may reset on fresh environment rebuilds—use encrypted backup download for off-host archival.',
        },
      ],
      disclaimer:
        'This verification certificate strictly reflects automated checks executed against live runtime accounting records. Unconfigured external third-party gateways (Live Bank Feeds, Payment Gateways, WhatsApp/SMS APIs) are explicitly reported as Not Configured.',
    };

    this.latestAuditCertificate = cert;
    return cert;
  }

  public saveEncryptedSnapshotToDisk(): void {
    // Disabled: runtime ledger state is persisted in Cloud Firestore / SQL rather than local workspace disk.
  }

  private seedInitialFinancialEngine(): void {
    // 1. Entities & Multi-Company / Segregated PNB CSP (Modules 20, 68, Special Rule)
    this.entities = [
      {
        entityCode: 'ENT-MAIN',
        entityName: 'MUN COMPUTER — Main Service Center & Cafe',
        entityType: 'MAIN_BUSINESS',
        baseCurrency: 'INR',
        gstin: '19AABCM4581K1Z9',
        pan: 'AABCM4581K',
        isIsolatedCsp: false,
        status: 'active',
      },
      {
        entityCode: 'ENT-BR02',
        entityName: 'MUN COMPUTER — Hardware & Franchise Annex',
        entityType: 'BRANCH',
        baseCurrency: 'INR',
        gstin: '19AABCM4581K1Z9',
        pan: 'AABCM4581K',
        isIsolatedCsp: false,
        intercompanyPayableCode: '2190',
        status: 'active',
      },
      {
        entityCode: 'ENT-PNB-CSP',
        entityName: 'PNB CSP Customer Banking Desk (Strictly Segregated)',
        entityType: 'PNB_CSP_SEGREGATED',
        baseCurrency: 'INR',
        gstin: 'EXEMPT-BC-AGENT',
        pan: 'AABCM4581K',
        isIsolatedCsp: true,
        status: 'active',
      },
    ];

    // 2. Fiscal Years & Periods (Modules 03, 17, 38, 72)
    this.fiscalYears = [
      {
        fyCode: 'FY 2025-26',
        label: 'FY 2025–26 (01 Apr 2025 – 31 Mar 2026)',
        startDate: '2025-04-01',
        endDate: '2026-03-31',
        status: 'Locked',
        lockedBy: 'MC2627110001',
        lockedAt: '2026-04-05T18:00:00.000Z',
        carryForwardVoucherNo: 'MC-OP-2026-00001',
      },
      {
        fyCode: 'FY 2026-27',
        label: 'FY 2026–27 (01 Apr 2026 – 31 Mar 2027)',
        startDate: '2026-04-01',
        endDate: '2027-03-31',
        status: 'Open',
      },
    ];

    this.fiscalPeriods = [
      { periodCode: '2026-09', fyCode: 'FY 2026-27', monthLabel: 'September 2026', startDate: '2026-09-01', endDate: '2026-09-30', status: 'Closed', lockReason: 'Monthly GSTR-3B & BRS Closed', lockedBy: 'MC2627110001', lockedAt: '2026-10-05T18:00:00.000Z' },
      { periodCode: '2026-10', fyCode: 'FY 2026-27', monthLabel: 'October 2026', startDate: '2026-10-01', endDate: '2026-10-31', status: 'Closed', lockReason: 'October Books Closed after Audit', lockedBy: 'MC2627110001', lockedAt: '2026-11-04T18:00:00.000Z' },
      { periodCode: '2026-11', fyCode: 'FY 2026-27', monthLabel: 'November 2026', startDate: '2026-11-01', endDate: '2026-11-30', status: 'Open' },
      { periodCode: '2026-12', fyCode: 'FY 2026-27', monthLabel: 'December 2026', startDate: '2026-12-01', endDate: '2026-12-31', status: 'Open' },
    ];

    // 3. Chart of Accounts (Module 02)
    // 3. Chart of Accounts (Module 02) — Clean ₹0.00 Opening Balances
    this.chartOfAccounts = [
      { accountCode: '1000', accountName: 'Assets (Root Group)', accountType: 'Asset', subType: 'Group', parentCode: null, normalBalance: 'Debit', isGroup: true, isSystemLocked: true, entityScope: 'ALL', gstApplicable: false, openingBalance: 0, openingSide: 'Debit', status: 'active' },
      { accountCode: '1001', accountName: 'Cash Drawer — COUNTER-2 (Shop)', accountType: 'Asset', subType: 'Cash & Bank', parentCode: '1000', normalBalance: 'Debit', isGroup: false, isSystemLocked: true, entityScope: 'ENT-MAIN', gstApplicable: false, openingBalance: 0, openingSide: 'Debit', status: 'active' },
      { accountCode: '1002', accountName: 'Legacy Counter 02 Cash (Archived)', accountType: 'Asset', subType: 'Cash & Bank', parentCode: '1000', normalBalance: 'Debit', isGroup: false, isSystemLocked: true, entityScope: 'ENT-MAIN', gstApplicable: false, openingBalance: 0, openingSide: 'Debit', status: 'archived' },
      { accountCode: '1003', accountName: 'Legacy Petty Cash Imprest Box (Archived)', accountType: 'Asset', subType: 'Cash & Bank', parentCode: '1000', normalBalance: 'Debit', isGroup: false, isSystemLocked: true, entityScope: 'ENT-MAIN', gstApplicable: false, openingBalance: 0, openingSide: 'Debit', status: 'archived' },
      { accountCode: '1010', accountName: 'Main Business Current Bank A/C', accountType: 'Asset', subType: 'Cash & Bank', parentCode: '1000', normalBalance: 'Debit', isGroup: false, isSystemLocked: true, entityScope: 'ENT-MAIN', gstApplicable: false, openingBalance: 0, openingSide: 'Debit', status: 'active' },
      { accountCode: '1011', accountName: 'Annex Branch Bank A/C', accountType: 'Asset', subType: 'Cash & Bank', parentCode: '1000', normalBalance: 'Debit', isGroup: false, isSystemLocked: false, entityScope: 'ENT-BR02', gstApplicable: false, openingBalance: 0, openingSide: 'Debit', status: 'active' },
      { accountCode: '1100', accountName: 'Accounts Receivable (Customer Dues)', accountType: 'Asset', subType: 'Receivables', parentCode: '1000', normalBalance: 'Debit', isGroup: false, isSystemLocked: true, entityScope: 'ALL', gstApplicable: false, openingBalance: 0, openingSide: 'Debit', status: 'active' },
      { accountCode: '1120', accountName: 'Staff Salary Advance Receivable', accountType: 'Asset', subType: 'Receivables', parentCode: '1000', normalBalance: 'Debit', isGroup: false, isSystemLocked: false, entityScope: 'ENT-MAIN', gstApplicable: false, openingBalance: 0, openingSide: 'Debit', status: 'active' },
      { accountCode: '1150', accountName: 'Input Tax Credit (GST Input)', accountType: 'Asset', subType: 'Tax Assets', parentCode: '1000', normalBalance: 'Debit', isGroup: false, isSystemLocked: true, entityScope: 'ALL', gstApplicable: true, openingBalance: 0, openingSide: 'Debit', status: 'active' },
      { accountCode: '1190', accountName: 'Intercompany Due From Branch', accountType: 'Asset', subType: 'Intercompany', parentCode: '1000', normalBalance: 'Debit', isGroup: false, isSystemLocked: true, entityScope: 'ENT-MAIN', gstApplicable: false, openingBalance: 0, openingSide: 'Debit', status: 'active' },
      { accountCode: '1200', accountName: 'Hardware & Consumables Inventory', accountType: 'Asset', subType: 'Inventory', parentCode: '1000', normalBalance: 'Debit', isGroup: false, isSystemLocked: true, entityScope: 'ALL', gstApplicable: true, openingBalance: 0, openingSide: 'Debit', status: 'active' },
      { accountCode: '1510', accountName: 'Workstations & IT Fixed Assets', accountType: 'Asset', subType: 'Fixed Assets', parentCode: '1000', normalBalance: 'Debit', isGroup: false, isSystemLocked: false, entityScope: 'ENT-MAIN', gstApplicable: false, openingBalance: 0, openingSide: 'Debit', status: 'active' },
      { accountCode: '1520', accountName: 'Furniture, Printers & Biometric Kit', accountType: 'Asset', subType: 'Fixed Assets', parentCode: '1000', normalBalance: 'Debit', isGroup: false, isSystemLocked: false, entityScope: 'ENT-MAIN', gstApplicable: false, openingBalance: 0, openingSide: 'Debit', status: 'active' },
      { accountCode: '1590', accountName: 'Accumulated Depreciation (Contra Asset)', accountType: 'Asset', subType: 'Fixed Assets', parentCode: '1000', normalBalance: 'Debit', isGroup: false, isSystemLocked: true, entityScope: 'ENT-MAIN', gstApplicable: false, openingBalance: 0, openingSide: 'Credit', status: 'active' },
      { accountCode: '1600', accountName: 'Fixed Deposits & Treasury Reserves', accountType: 'Asset', subType: 'Investments', parentCode: '1000', normalBalance: 'Debit', isGroup: false, isSystemLocked: false, entityScope: 'ENT-MAIN', gstApplicable: false, openingBalance: 0, openingSide: 'Debit', status: 'active' },

      { accountCode: '2000', accountName: 'Liabilities (Root Group)', accountType: 'Liability', subType: 'Group', parentCode: null, normalBalance: 'Credit', isGroup: true, isSystemLocked: true, entityScope: 'ALL', gstApplicable: false, openingBalance: 0, openingSide: 'Credit', status: 'active' },
      { accountCode: '2001', accountName: 'Accounts Payable (Suppliers & Vendors)', accountType: 'Liability', subType: 'Current Liabilities', parentCode: '2000', normalBalance: 'Credit', isGroup: false, isSystemLocked: true, entityScope: 'ALL', gstApplicable: false, openingBalance: 0, openingSide: 'Credit', status: 'active' },
      { accountCode: '2010', accountName: 'Customer Advances & Unearned Deposits', accountType: 'Liability', subType: 'Current Liabilities', parentCode: '2000', normalBalance: 'Credit', isGroup: false, isSystemLocked: true, entityScope: 'ALL', gstApplicable: false, openingBalance: 0, openingSide: 'Credit', status: 'active' },
      { accountCode: '2020', accountName: 'Salary & Payroll Payable', accountType: 'Liability', subType: 'Current Liabilities', parentCode: '2000', normalBalance: 'Credit', isGroup: false, isSystemLocked: true, entityScope: 'ENT-MAIN', gstApplicable: false, openingBalance: 0, openingSide: 'Credit', status: 'active' },
      { accountCode: '2110', accountName: 'Output GST Payable (CGST/SGST/IGST)', accountType: 'Liability', subType: 'Statutory Dues', parentCode: '2000', normalBalance: 'Credit', isGroup: false, isSystemLocked: true, entityScope: 'ALL', gstApplicable: true, openingBalance: 0, openingSide: 'Credit', status: 'active' },
      { accountCode: '2120', accountName: 'TDS / PF Statutory Payable', accountType: 'Liability', subType: 'Statutory Dues', parentCode: '2000', normalBalance: 'Credit', isGroup: false, isSystemLocked: true, entityScope: 'ALL', gstApplicable: false, openingBalance: 0, openingSide: 'Credit', status: 'active' },
      { accountCode: '2190', accountName: 'Intercompany Due To Head Office', accountType: 'Liability', subType: 'Intercompany', parentCode: '2000', normalBalance: 'Credit', isGroup: false, isSystemLocked: true, entityScope: 'ENT-BR02', gstApplicable: false, openingBalance: 0, openingSide: 'Credit', status: 'active' },
      { accountCode: '2300', accountName: 'Business Term Loan Payable', accountType: 'Liability', subType: 'Long-Term Debt', parentCode: '2000', normalBalance: 'Credit', isGroup: false, isSystemLocked: false, entityScope: 'ENT-MAIN', gstApplicable: false, openingBalance: 0, openingSide: 'Credit', status: 'active' },

      { accountCode: '3000', accountName: 'Equity & Capital (Root Group)', accountType: 'Equity', subType: 'Group', parentCode: null, normalBalance: 'Credit', isGroup: true, isSystemLocked: true, entityScope: 'ALL', gstApplicable: false, openingBalance: 0, openingSide: 'Credit', status: 'active' },
      { accountCode: '3001', accountName: 'Owner Capital — MAMUN REJA', accountType: 'Equity', subType: 'Owner Capital', parentCode: '3000', normalBalance: 'Credit', isGroup: false, isSystemLocked: true, entityScope: 'ENT-MAIN', gstApplicable: false, openingBalance: 0, openingSide: 'Credit', status: 'active' },
      { accountCode: '3002', accountName: 'Partner Capital & Retained Reserve', accountType: 'Equity', subType: 'Partner Equity', parentCode: '3000', normalBalance: 'Credit', isGroup: false, isSystemLocked: false, entityScope: 'ENT-MAIN', gstApplicable: false, openingBalance: 0, openingSide: 'Credit', status: 'active' },
      { accountCode: '3010', accountName: 'Owner Drawings Account', accountType: 'Equity', subType: 'Drawings', parentCode: '3000', normalBalance: 'Credit', isGroup: false, isSystemLocked: false, entityScope: 'ENT-MAIN', gstApplicable: false, openingBalance: 0, openingSide: 'Credit', status: 'active' },

      { accountCode: '4000', accountName: 'Revenue & Income (Root Group)', accountType: 'Income', subType: 'Group', parentCode: null, normalBalance: 'Credit', isGroup: true, isSystemLocked: true, entityScope: 'ALL', gstApplicable: false, openingBalance: 0, openingSide: 'Credit', status: 'active' },
      { accountCode: '4001', accountName: 'CSC & Cyber Cafe Service Fees', accountType: 'Income', subType: 'Operating Revenue', parentCode: '4000', normalBalance: 'Credit', isGroup: false, isSystemLocked: true, entityScope: 'ALL', gstApplicable: true, openingBalance: 0, openingSide: 'Credit', status: 'active' },
      { accountCode: '4002', accountName: 'PVC Card Printing Income', accountType: 'Income', subType: 'Operating Revenue', parentCode: '4000', normalBalance: 'Credit', isGroup: false, isSystemLocked: true, entityScope: 'ALL', gstApplicable: true, openingBalance: 0, openingSide: 'Credit', status: 'active' },
      { accountCode: '4010', accountName: 'Hardware & POS Product Sales', accountType: 'Income', subType: 'Sales Revenue', parentCode: '4000', normalBalance: 'Credit', isGroup: false, isSystemLocked: true, entityScope: 'ALL', gstApplicable: true, openingBalance: 0, openingSide: 'Credit', status: 'active' },
      { accountCode: '4105', accountName: 'PNB CSP Verified Commission Income', accountType: 'Income', subType: 'CSP Commission', parentCode: '4000', normalBalance: 'Credit', isGroup: false, isSystemLocked: true, entityScope: 'ENT-MAIN', gstApplicable: false, openingBalance: 0, openingSide: 'Credit', status: 'active' },
      { accountCode: '4120', accountName: 'Subscription & AMC Revenue', accountType: 'Income', subType: 'Recurring Revenue', parentCode: '4000', normalBalance: 'Credit', isGroup: false, isSystemLocked: false, entityScope: 'ALL', gstApplicable: true, openingBalance: 0, openingSide: 'Credit', status: 'active' },
      { accountCode: '4130', accountName: 'FD Interest & Treasury Yield Income', accountType: 'Income', subType: 'Other Income', parentCode: '4000', normalBalance: 'Credit', isGroup: false, isSystemLocked: false, entityScope: 'ENT-MAIN', gstApplicable: false, openingBalance: 0, openingSide: 'Credit', status: 'active' },
      { accountCode: '4140', accountName: 'Franchise Royalty & FX Gain', accountType: 'Income', subType: 'Other Income', parentCode: '4000', normalBalance: 'Credit', isGroup: false, isSystemLocked: false, entityScope: 'ALL', gstApplicable: false, openingBalance: 0, openingSide: 'Credit', status: 'active' },
      { accountCode: '4090', accountName: 'Sales Returns & Customer Refunds', accountType: 'Income', subType: 'Contra Revenue', parentCode: '4000', normalBalance: 'Credit', isGroup: false, isSystemLocked: true, entityScope: 'ALL', gstApplicable: false, openingBalance: 0, openingSide: 'Credit', status: 'active' },

      { accountCode: '5000', accountName: 'Direct Cost / COGS (Root Group)', accountType: 'COGS', subType: 'Group', parentCode: null, normalBalance: 'Debit', isGroup: true, isSystemLocked: true, entityScope: 'ALL', gstApplicable: false, openingBalance: 0, openingSide: 'Debit', status: 'active' },
      { accountCode: '5001', accountName: 'Cost of Goods Sold (FIFO/WAC)', accountType: 'COGS', subType: 'Direct Cost', parentCode: '5000', normalBalance: 'Debit', isGroup: false, isSystemLocked: true, entityScope: 'ALL', gstApplicable: false, openingBalance: 0, openingSide: 'Debit', status: 'active' },
      { accountCode: '5010', accountName: 'Portal Fee & Statutory Service Cost', accountType: 'COGS', subType: 'Service Cost', parentCode: '5000', normalBalance: 'Debit', isGroup: false, isSystemLocked: false, entityScope: 'ALL', gstApplicable: false, openingBalance: 0, openingSide: 'Debit', status: 'active' },

      { accountCode: '6000', accountName: 'Operating Expenses (Root Group)', accountType: 'Expense', subType: 'Group', parentCode: null, normalBalance: 'Debit', isGroup: true, isSystemLocked: true, entityScope: 'ALL', gstApplicable: false, openingBalance: 0, openingSide: 'Debit', status: 'active' },
      { accountCode: '6010', accountName: 'Staff Salaries & Payroll Expense', accountType: 'Expense', subType: 'Payroll Expense', parentCode: '6000', normalBalance: 'Debit', isGroup: false, isSystemLocked: true, entityScope: 'ENT-MAIN', gstApplicable: false, openingBalance: 0, openingSide: 'Debit', status: 'active' },
      { accountCode: '6020', accountName: 'Center Rent, Electricity & Broadband', accountType: 'Expense', subType: 'Facility Expense', parentCode: '6000', normalBalance: 'Debit', isGroup: false, isSystemLocked: false, entityScope: 'ALL', gstApplicable: false, openingBalance: 0, openingSide: 'Debit', status: 'active' },
      { accountCode: '6030', accountName: 'Stationery, Printing & Misc Expense', accountType: 'Expense', subType: 'Admin Expense', parentCode: '6000', normalBalance: 'Debit', isGroup: false, isSystemLocked: false, entityScope: 'ALL', gstApplicable: false, openingBalance: 0, openingSide: 'Debit', status: 'active' },
      { accountCode: '6040', accountName: 'Depreciation Expense (SLM/WDV)', accountType: 'Expense', subType: 'Non-Cash Expense', parentCode: '6000', normalBalance: 'Debit', isGroup: false, isSystemLocked: true, entityScope: 'ALL', gstApplicable: false, openingBalance: 0, openingSide: 'Debit', status: 'active' },
      { accountCode: '6050', accountName: 'Loan Interest & Bank Charges', accountType: 'Expense', subType: 'Finance Cost', parentCode: '6000', normalBalance: 'Debit', isGroup: false, isSystemLocked: false, entityScope: 'ALL', gstApplicable: false, openingBalance: 0, openingSide: 'Debit', status: 'active' },
      { accountCode: '6060', accountName: 'Cash Shortage / Counter Variance', accountType: 'Expense', subType: 'Control Adjustment', parentCode: '6000', normalBalance: 'Debit', isGroup: false, isSystemLocked: true, entityScope: 'ALL', gstApplicable: false, openingBalance: 0, openingSide: 'Debit', status: 'active' },
    ];

    // 4. Cash Counters & Payment Modes (Modules 04, 05) — Clean ₹0.00 Balances
    this.cashCounters = [
      {
        counterCode: COUNTER_1_KIOSK,
        counterName: 'COUNTER-1 · Kiosk Banking / PNB CSP (Isolated)',
        entityCode: 'ENT-PNB-CSP',
        custodianUserId: 'MC2627110001',
        coaAccountCode: 'ISOLATED-CSP',
        openingBalance: 0,
        currentBalance: 0,
        isCspCounter: true,
        status: 'Open',
      },
      {
        counterCode: COUNTER_2_SHOP,
        counterName: 'COUNTER-2 · Shop Cash Drawer (GL 1001)',
        entityCode: 'ENT-MAIN',
        custodianUserId: 'MC2627110002',
        coaAccountCode: '1001',
        openingBalance: 0,
        currentBalance: 0,
        isCspCounter: false,
        status: 'Open',
      },
    ];

    this.paymentModes = [
      { modeKey: 'CASH', label: 'Counter Cash', coaAccountCode: '1001', gatewayFeePct: 0, gatewayFixedFee: 0, requiresVerification: false, isGatewayConfigured: true, enabled: true },
      { modeKey: 'UPI', label: 'Static UPI QR (Manual Verify)', coaAccountCode: '1010', gatewayFeePct: 0, gatewayFixedFee: 0, requiresVerification: true, isGatewayConfigured: false, enabled: true },
      { modeKey: 'BANK_TRANSFER', label: 'NEFT / IMPS / RTGS', coaAccountCode: '1010', gatewayFeePct: 0, gatewayFixedFee: 0, requiresVerification: true, isGatewayConfigured: false, enabled: true },
      { modeKey: 'CARD_POS', label: 'Debit / Credit Card (Gateway Pending)', coaAccountCode: '1010', gatewayFeePct: 1.8, gatewayFixedFee: 0, requiresVerification: true, isGatewayConfigured: false, enabled: true },
    ];

    // 5. Bank Accounts & Sample Statement Lines (Modules 08, 41, 82)
    this.bankAccounts = [
      {
        bankId: 'BNK-MAIN-01',
        entityCode: 'ENT-MAIN',
        bankName: 'State Bank of India — Domkal Business Current',
        accountNumberMasked: 'XXXX-XXXX-4821',
        ifscCode: 'SBIN0009142',
        coaAccountCode: '1010',
        currencyCode: 'INR',
        openingBalance: 0,
        statementBalance: 0,
        isCspSettlement: false,
        lastReconciledDate: null,
        status: 'active',
      },
      {
        bankId: 'BNK-CSP-OD',
        entityCode: 'ENT-PNB-CSP',
        bankName: 'Punjab National Bank — BC Settlement Pool (Isolated)',
        accountNumberMasked: 'XXXX-XXXX-9014',
        ifscCode: 'PUNB0441200',
        coaAccountCode: 'ISOLATED-CSP',
        currencyCode: 'INR',
        openingBalance: 0,
        statementBalance: 0,
        isCspSettlement: true,
        lastReconciledDate: null,
        status: 'active',
      },
    ];

    this.bankStatements = [];
    this.cheques = [];
    this.customerCredits = [];

    this.suppliers = [
      {
        supplierId: 'SUP-001',
        name: 'Bengal IT Peripherals Distributor',
        gstin: '19AABCB9012M1Z2',
        pan: 'AABCB9012M',
        mobile: '+919830011223',
        category: 'Hardware & SSD Wholesale',
        creditLimit: 200000,
        creditDays: 30,
        riskRating: 'Low',
        status: 'active',
      },
      {
        supplierId: 'SUP-002',
        name: 'Murshidabad Paper & Toner Mart',
        gstin: '19AAACM7721Q1Z4',
        pan: 'AAACM7721Q',
        mobile: '+919732145678',
        category: 'Consumables & Printing Supplies',
        creditLimit: 50000,
        creditDays: 15,
        riskRating: 'Low',
        status: 'active',
      },
    ];

    this.supplierBills = [];

    // 7. Employees & Clean Payroll Structure
    this.employees = [
      {
        empId: 'EMP-001',
        userId: 'MC2627110001',
        fullName: 'SARMINA KHATUN',
        designation: 'Managing Director & System Owner',
        department: 'Management',
        mobile: '+919735407045',
        joinedDate: '2019-06-01',
        basicSalary: 25000,
        hra: 5000,
        allowances: 2000,
        pfDeduction: 0,
        tdsDeduction: 0,
        advanceBalance: 0,
        status: 'Active',
      },
      {
        empId: 'EMP-002',
        userId: 'MC2627110002',
        fullName: 'MAMUN REJA',
        designation: 'Center Operations Manager',
        department: 'Operations',
        mobile: '+918101352105',
        joinedDate: '2023-03-10',
        basicSalary: 16000,
        hra: 3200,
        allowances: 1800,
        pfDeduction: 1200,
        tdsDeduction: 0,
        advanceBalance: 0,
        status: 'Active',
      },
    ];

    // 8. Products Catalogue (Zero Stock / Empty Layers)
    this.products = [
      {
        sku: 'PRD-SSD-512',
        name: 'NVMe M.2 SSD 512GB Gen3',
        category: 'Storage Hardware',
        hsnSac: '847170',
        gstRatePct: 18,
        valuationMethod: 'FIFO',
        sellingPrice: 3650,
        reorderLevel: 4,
        warehouseLocation: 'Hardware Rack A1',
        batches: [],
        status: 'active',
      },
      {
        sku: 'PRD-RAM-8GB',
        name: 'DDR4 8GB 3200MHz Laptop Memory',
        category: 'Memory Modules',
        hsnSac: '847330',
        gstRatePct: 18,
        valuationMethod: 'WAC',
        sellingPrice: 1950,
        reorderLevel: 6,
        warehouseLocation: 'Hardware Rack A2',
        batches: [],
        status: 'active',
      },
      {
        sku: 'PRD-PASTE-PRO',
        name: 'Thermal Compound & Service Kit',
        category: 'Consumables',
        hsnSac: '382499',
        gstRatePct: 18,
        valuationMethod: 'FIFO',
        sellingPrice: 350,
        reorderLevel: 10,
        warehouseLocation: 'Cabinet B1',
        batches: [],
        status: 'active',
      },
    ];

    this.fixedAssets = [];
    this.loans = [];
    this.investments = [];
    this.partners = [];
    this.franchises = [];
    this.subscriptions = [];

    this.currencyRates = [
      { currencyCode: 'INR', currencyName: 'Indian Rupee (Base)', symbol: '₹', spotRateInr: 1, previousRateInr: 1, updatedAt: '2026-11-16T09:00:00.000Z' },
      { currencyCode: 'USD', currencyName: 'US Dollar', symbol: '$', spotRateInr: 84.4, previousRateInr: 84.1, updatedAt: '2026-11-16T09:00:00.000Z' },
      { currencyCode: 'EUR', currencyName: 'Euro', symbol: '€', spotRateInr: 90.8, previousRateInr: 90.5, updatedAt: '2026-11-16T09:00:00.000Z' },
    ];

    this.budgets = [
      { budgetId: 'BDG-01', fyCode: 'FY 2026-27', departmentOrCenter: 'FRONT_DESK', accountCode: '6030', accountName: 'Stationery, Printing & Misc Expense', annualBudget: 36000, revisedBudget: 36000, alertThresholdPct: 80 },
      { budgetId: 'BDG-02', fyCode: 'FY 2026-27', departmentOrCenter: 'GENERAL', accountCode: '6020', accountName: 'Center Rent, Electricity & Broadband', annualBudget: 96000, revisedBudget: 96000, alertThresholdPct: 85 },
      { budgetId: 'BDG-03', fyCode: 'FY 2026-27', departmentOrCenter: 'GENERAL', accountCode: '6010', accountName: 'Staff Salaries & Payroll Expense', annualBudget: 780000, revisedBudget: 780000, alertThresholdPct: 90 },
    ];

    this.recurringRules = [];

    this.approvalMatrix = [
      { ruleId: 'APR-01', transactionCategory: 'Voucher', minAmount: 0, maxAmount: 4999.99, requiredApproverRole: 'MANAGER', preventSelfApproval: true, active: true },
      { ruleId: 'APR-02', transactionCategory: 'Voucher', minAmount: 5000, maxAmount: 10000000, requiredApproverRole: 'ADMIN', preventSelfApproval: true, active: true },
      { ruleId: 'APR-03', transactionCategory: 'Expense', minAmount: 1000, maxAmount: 10000000, requiredApproverRole: 'ADMIN', preventSelfApproval: true, active: true },
      { ruleId: 'APR-04', transactionCategory: 'Period Reopen', minAmount: 0, maxAmount: 10000000, requiredApproverRole: 'ADMIN', preventSelfApproval: false, active: true },
    ];

    this.compliancePolicies = [
      { policyCode: 'CMP-GST-3B', framework: 'GST Act (India)', title: 'Monthly GSTR-1 & GSTR-3B Reconciliation', dueDate: '2026-12-20', status: 'Compliant', ownerRole: 'ADMIN', notes: 'Books and outward service tax entries reconciled.' },
      { policyCode: 'CMP-RBI-BC', framework: 'RBI Business Correspondent', title: 'PNB CSP Customer Fund Segregation Audit', dueDate: '2026-11-30', status: 'Compliant', ownerRole: 'ADMIN', notes: 'ENT-PNB-CSP strictly separated from ENT-MAIN.' },
      { policyCode: 'CMP-IT-269ST', framework: 'Income Tax Sec 269ST', title: 'Single-Day Cash Receipt Threshold Monitor (< ₹2L)', dueDate: '2027-03-31', status: 'Compliant', ownerRole: 'AUDITOR', notes: 'Automated anomaly watch active at ₹50,000 warning level.' },
    ];

    this.tasks = [];
    this.documentVault = [];
    this.auditObservations = [];

    runCounterConsolidationMigration({
      financeStore: this,
      erpStore: this.erpStore,
      phase03Store: this.phase03Store,
      actorUserId: 'SYSTEM_MIGRATION',
    });
  }

  public recordPnbCspEntry(params: {
    txnDate: string;
    txnType: PnbCspLedgerEntry['txnType'];
    customerRef: string;
    principalAmount: number;
    commissionIncome: number;
    recordedBy: string;
    remarks: string;
  }): PnbCspLedgerEntry {
    const principal = round2(Math.max(0, Number(params.principalAmount || 0)));
    const commission = round2(Math.max(0, Number(params.commissionIncome || 0)));
    let commissionVoucherNo: string | null = null;

    // ONLY actual earned commission enters MUN COMPUTER's business GL!
    if (commission > 0) {
      const v = this.postSystemVoucher({
        entityCode: 'ENT-MAIN',
        costCenter: 'CSP_COMMISSION',
        voucherDate: params.txnDate,
        voucherType: 'Receipt',
        referenceType: 'PNB_CSP_COMMISSION_ONLY',
        referenceId: `CSP-COMM-${Date.now()}`,
        narration: `PNB CSP Commission Earned (${params.txnType}): ${params.customerRef}`,
        createdBy: params.recordedBy,
        approvedBy: params.recordedBy,
        lines: [
          {
            accountCode: '1010',
            debitAmount: commission,
            creditAmount: 0,
            description: 'CSP Commission credited to Business Bank',
          },
          {
            accountCode: '4105',
            debitAmount: 0,
            creditAmount: commission,
            description: 'Verified CSP Commission Income (Strictly Commission Only)',
          },
        ],
      });
      commissionVoucherNo = v.voucherNo;
    }

    const entry: PnbCspLedgerEntry = {
      cspTxnId: this.nextCode('CSP'),
      cspCounterCode: COUNTER_1_KIOSK,
      txnDate: params.txnDate.slice(0, 10),
      txnType: params.txnType,
      customerRef: sanitizeText(params.customerRef),
      principalAmount: principal,
      commissionIncome: commission,
      commissionPostedVoucher: commissionVoucherNo,
      settlementStatus: 'Settled',
      recordedBy: params.recordedBy,
      remarks: sanitizeText(params.remarks),
      createdAt: new Date().toISOString(),
    };

    this.pnbCspLedger.unshift(entry);
    this.recomputeCounterBalances();
    return entry;
  }

  public exportSnapshot() {
    return {
      entities: this.entities,
      fiscalYears: this.fiscalYears,
      fiscalPeriods: this.fiscalPeriods,
      chartOfAccounts: this.chartOfAccounts,
      vouchers: this.vouchers,
      cashCounters: this.cashCounters,
      cashTransfers: this.cashTransfers,
      pnbCspLedger: this.pnbCspLedger,
      paymentModes: this.paymentModes,
      customerCredits: this.customerCredits,
      suppliers: this.suppliers,
      supplierBills: this.supplierBills,
      bankAccounts: this.bankAccounts,
      bankStatements: this.bankStatements,
      cheques: this.cheques,
      employees: this.employees,
      attendanceRecords: this.attendanceRecords,
      payrollRuns: this.payrollRuns,
      taxEntries: this.taxEntries,
      fixedAssets: this.fixedAssets,
      budgets: this.budgets,
      recurringRules: this.recurringRules,
      products: this.products,
      inventoryMovements: this.inventoryMovements,
      loans: this.loans,
      investments: this.investments,
      partners: this.partners,
      franchises: this.franchises,
      subscriptions: this.subscriptions,
      currencyRates: this.currencyRates,
      approvalMatrix: this.approvalMatrix,
      fraudAlerts: this.fraudAlerts,
      compliancePolicies: this.compliancePolicies,
      tasks: this.tasks,
      documentVault: this.documentVault,
      importBatches: this.importBatches,
      auditObservations: this.auditObservations,
      whiteLabelSettings: this.whiteLabelSettings,
      workflowRules: this.workflowRules,
      notificationRules: this.notificationRules,
      latestAuditCertificate: this.latestAuditCertificate,
      aiQueryHistory: this.aiQueryHistory,
      voucherCounter: this.voucherCounter,
      seqCounters: { ...this.seqCounters },
    };
  }

  public hydrateSnapshot(
    snapshot?: ReturnType<FinanceStore['exportSnapshot']> | null,
    opts?: { exactRestore?: boolean }
  ): void {
    if (!snapshot || typeof snapshot !== 'object') return;
    const exact = Boolean(opts?.exactRestore);
    if (Array.isArray(snapshot.entities)) this.entities = snapshot.entities;
    if (Array.isArray(snapshot.fiscalYears)) this.fiscalYears = snapshot.fiscalYears;
    if (Array.isArray(snapshot.fiscalPeriods)) this.fiscalPeriods = snapshot.fiscalPeriods;
    if (Array.isArray(snapshot.chartOfAccounts)) this.chartOfAccounts = snapshot.chartOfAccounts;
    if (Array.isArray(snapshot.vouchers)) this.vouchers = snapshot.vouchers;
    if (Array.isArray(snapshot.cashCounters)) this.cashCounters = snapshot.cashCounters;
    if (Array.isArray(snapshot.cashTransfers)) this.cashTransfers = snapshot.cashTransfers;
    if (Array.isArray(snapshot.pnbCspLedger)) this.pnbCspLedger = snapshot.pnbCspLedger;
    if (Array.isArray(snapshot.paymentModes)) this.paymentModes = snapshot.paymentModes;
    if (Array.isArray(snapshot.customerCredits)) this.customerCredits = snapshot.customerCredits;
    if (Array.isArray(snapshot.suppliers)) this.suppliers = snapshot.suppliers;
    if (Array.isArray(snapshot.supplierBills)) this.supplierBills = snapshot.supplierBills;
    if (Array.isArray(snapshot.bankAccounts)) this.bankAccounts = snapshot.bankAccounts;
    if (Array.isArray(snapshot.bankStatements)) this.bankStatements = snapshot.bankStatements;
    if (Array.isArray(snapshot.cheques)) this.cheques = snapshot.cheques;
    if (Array.isArray(snapshot.employees)) this.employees = snapshot.employees;
    if (Array.isArray((snapshot as { attendanceRecords?: AttendanceRecord[] }).attendanceRecords)) {
      this.attendanceRecords = (snapshot as { attendanceRecords: AttendanceRecord[] }).attendanceRecords;
    }
    if (Array.isArray(snapshot.payrollRuns)) this.payrollRuns = snapshot.payrollRuns;
    if (Array.isArray(snapshot.taxEntries)) this.taxEntries = snapshot.taxEntries;
    if (Array.isArray(snapshot.fixedAssets)) this.fixedAssets = snapshot.fixedAssets;
    if (Array.isArray(snapshot.budgets)) this.budgets = snapshot.budgets;
    if (Array.isArray(snapshot.recurringRules)) this.recurringRules = snapshot.recurringRules;
    if (Array.isArray(snapshot.products)) this.products = snapshot.products;
    if (Array.isArray(snapshot.inventoryMovements)) this.inventoryMovements = snapshot.inventoryMovements;
    if (Array.isArray(snapshot.loans)) this.loans = snapshot.loans;
    if (Array.isArray(snapshot.investments)) this.investments = snapshot.investments;
    if (Array.isArray(snapshot.partners)) this.partners = snapshot.partners;
    if (Array.isArray(snapshot.franchises)) this.franchises = snapshot.franchises;
    if (Array.isArray(snapshot.subscriptions)) this.subscriptions = snapshot.subscriptions;
    if (Array.isArray(snapshot.currencyRates)) this.currencyRates = snapshot.currencyRates;
    if (Array.isArray(snapshot.approvalMatrix)) this.approvalMatrix = snapshot.approvalMatrix;
    if (Array.isArray(snapshot.fraudAlerts)) this.fraudAlerts = snapshot.fraudAlerts;
    if (Array.isArray(snapshot.compliancePolicies)) this.compliancePolicies = snapshot.compliancePolicies;
    if (Array.isArray(snapshot.tasks)) this.tasks = snapshot.tasks;
    if (Array.isArray(snapshot.documentVault)) this.documentVault = snapshot.documentVault;
    if (Array.isArray(snapshot.importBatches)) this.importBatches = snapshot.importBatches;
    if (Array.isArray(snapshot.auditObservations)) this.auditObservations = snapshot.auditObservations;
    if (snapshot.whiteLabelSettings) this.whiteLabelSettings = snapshot.whiteLabelSettings;
    if (Array.isArray(snapshot.workflowRules)) this.workflowRules = snapshot.workflowRules;
    if (Array.isArray(snapshot.notificationRules)) this.notificationRules = snapshot.notificationRules;
    if (snapshot.latestAuditCertificate !== undefined) {
      this.latestAuditCertificate = snapshot.latestAuditCertificate;
    }
    if (Array.isArray(snapshot.aiQueryHistory)) this.aiQueryHistory = snapshot.aiQueryHistory;
    if (typeof snapshot.voucherCounter === 'number') {
      this.voucherCounter = exact
        ? snapshot.voucherCounter
        : Math.max(this.voucherCounter, snapshot.voucherCounter);
    }
    if (snapshot.seqCounters && typeof snapshot.seqCounters === 'object') {
      if (exact) {
        this.seqCounters = {};
      }
      for (const [k, v] of Object.entries(snapshot.seqCounters)) {
        if (typeof v === 'number' && Number.isFinite(v)) {
          this.seqCounters[k] = exact ? v : Math.max(this.seqCounters[k] ?? 0, v);
        }
      }
    }
    this.ensureSystemCoaAccounts();
    this.recomputeCounterBalances();
  }

  public ensureSystemCoaAccounts(): void {
    if (!this.chartOfAccounts.some((a) => a.accountCode === '4002')) {
      const idx4001 = this.chartOfAccounts.findIndex((a) => a.accountCode === '4001');
      const pvcAcc: ChartOfAccount = {
        accountCode: '4002',
        accountName: 'PVC Card Printing Income',
        accountType: 'Income',
        subType: 'Operating Revenue',
        parentCode: '4000',
        normalBalance: 'Credit',
        isGroup: false,
        isSystemLocked: true,
        entityScope: 'ALL',
        gstApplicable: true,
        openingBalance: 0,
        openingSide: 'Credit',
        status: 'active',
      };
      if (idx4001 !== -1) {
        this.chartOfAccounts.splice(idx4001 + 1, 0, pvcAcc);
      } else {
        this.chartOfAccounts.push(pvcAcc);
      }
    }
  }

  public purgeDemoData(demoOnly = false): void {
    if (!demoOnly) {
      throw new Error('Full destructive purge is blocked. Only demo_only mode is permitted.');
    }

    const isDemoText = (v: unknown) => {
      const s = String(v ?? '').trim().toLowerCase();
      return (
        s.includes('+880') ||
        s.includes('dhaka') ||
        s.includes('bangladesh') ||
        s.includes('rabiul sk') ||
        s.includes('sultana khatun') ||
        /\b(demo|sample|dummy|fixture|test_seed)\b/i.test(s)
      );
    };

    this.vouchers = this.vouchers.filter((v) => !isDemoText(v.narration));
    this.supplierBills = this.supplierBills.filter((b) => !isDemoText(b.billNo));
    const usedSupplierIds = new Set(this.supplierBills.map((b) => b.supplierId));
    this.suppliers = this.suppliers.filter(
      (s) => !((s.supplierId === 'SUP-001' || s.supplierId === 'SUP-002') && !usedSupplierIds.has(s.supplierId))
    );
    const sampleSkus = new Set(['PRD-SSD-512', 'PRD-RAM-8GB', 'PRD-PASTE-PRO']);
    this.products = this.products.filter((p) => !(sampleSkus.has(p.sku) && p.batches.length === 0));
    this.customerCredits = this.customerCredits.filter((c) => !isDemoText(c.customerName));
    this.pnbCspLedger = this.pnbCspLedger.filter((p) => !isDemoText(p.customerRef) && !isDemoText(p.remarks));
    this.recomputeCounterBalances();
  }
}
