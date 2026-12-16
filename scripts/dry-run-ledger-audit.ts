import {
  auditLegacyPaymentLedgers,
  type LedgerApplicationLike,
  type LedgerPaymentLike,
  type LedgerRefundLike,
  type PaymentCorrectionRecord,
} from '../shared/paymentLedger';

/**
 * D1 Ledger Correctness — Read-Only Dry-Run Audit Script
 *
 * Compares legacy ad-hoc calculations against the unified D1 ledger formula
 * (`computeApplicationPaymentState` & `computeCustomerBalanceSummary`) across
 * synthetic multi-application, voided, refunded, adjusted, and cancelled fixtures.
 *
 * Strictly read-only: performs zero database, filesystem, or network writes.
 */
function runSyntheticDryRunAudit(): void {
  const customers = [
    { customerId: 'MCC-SYN-000001' },
    { customerId: 'MCC-SYN-000002' },
    { customerId: 'MCC-SYN-000003' },
  ];

  const applications: Array<LedgerApplicationLike & { archivedAt?: string | null; customerId: string }> = [
    // Customer 1: App A overpaid/settled, App B still partially unpaid (cross-app masking bug case)
    {
      applicationNo: 'MCA-SYN-000001',
      customerId: 'MCC-SYN-000001',
      status: 'Completed',
      subtotalAmount: 300,
      discountAmount: 0,
    },
    {
      applicationNo: 'MCA-SYN-000002',
      customerId: 'MCC-SYN-000001',
      status: 'Submitted',
      subtotalAmount: 500,
      discountAmount: 50,
    },
    // Customer 2: Voided receipt + partial refund
    {
      applicationNo: 'MCA-SYN-000003',
      customerId: 'MCC-SYN-000002',
      status: 'Under Review',
      subtotalAmount: 400,
      discountAmount: 0,
    },
    {
      applicationNo: 'MCA-SYN-000004',
      customerId: 'MCC-SYN-000002',
      status: 'Completed',
      subtotalAmount: 250,
      discountAmount: 0,
    },
    // Customer 3: Cancelled application should carry 0 balanceDue; active app has downward adjustment
    {
      applicationNo: 'MCA-SYN-000005',
      customerId: 'MCC-SYN-000003',
      status: 'Cancelled',
      subtotalAmount: 600,
      discountAmount: 0,
    },
    {
      applicationNo: 'MCA-SYN-000006',
      customerId: 'MCC-SYN-000003',
      status: 'Submitted',
      subtotalAmount: 350,
      discountAmount: 0,
    },
  ];

  const payments: LedgerPaymentLike[] = [
    // MCA-SYN-000001: ₹300 paid (with duplicate legacy/excess scenario simulated by a ₹100 extra on App 1)
    {
      transactionId: 'TXN-SYN-001',
      receiptNo: 'MCR-SYN-001',
      applicationNo: 'MCA-SYN-000001',
      customerId: 'MCC-SYN-000001',
      amount: 400,
      verificationStatus: 'Confirmed',
    },
    // MCA-SYN-000002: ₹150 paid out of ₹450 net payable (₹300 still due)
    {
      transactionId: 'TXN-SYN-002',
      receiptNo: 'MCR-SYN-002',
      applicationNo: 'MCA-SYN-000002',
      customerId: 'MCC-SYN-000001',
      amount: 150,
      verificationStatus: 'Confirmed',
    },
    // MCA-SYN-000003: ₹400 paid then voided
    {
      transactionId: 'TXN-SYN-003',
      receiptNo: 'MCR-SYN-003',
      applicationNo: 'MCA-SYN-000003',
      customerId: 'MCC-SYN-000002',
      amount: 400,
      verificationStatus: 'Confirmed',
      isVoided: true,
      voidCorrectionId: 'MCPC-SYN-000001',
    },
    // MCA-SYN-000004: ₹250 paid, ₹100 refunded via legacy refund
    {
      transactionId: 'TXN-SYN-004',
      receiptNo: 'MCR-SYN-004',
      applicationNo: 'MCA-SYN-000004',
      customerId: 'MCC-SYN-000002',
      amount: 250,
      verificationStatus: 'Confirmed',
    },
    // MCA-SYN-000006: ₹200 paid, ₹50 downward adjustment
    {
      transactionId: 'TXN-SYN-005',
      receiptNo: 'MCR-SYN-005',
      applicationNo: 'MCA-SYN-000006',
      customerId: 'MCC-SYN-000003',
      amount: 200,
      verificationStatus: 'Confirmed',
    },
  ];

  const refunds: LedgerRefundLike[] = [
    {
      refundId: 'MCRFD-SYN-001',
      applicationNo: 'MCA-SYN-000004',
      customerId: 'MCC-SYN-000002',
      originalTransactionId: 'TXN-SYN-004',
      refundAmount: 100,
      status: 'Processed',
    },
  ];

  const corrections: PaymentCorrectionRecord[] = [
    {
      id: 1,
      correctionId: 'MCPC-SYN-000001',
      applicationNo: 'MCA-SYN-000003',
      customerId: 'MCC-SYN-000002',
      customerName: 'Synthetic Customer Two',
      linkedTransactionId: 'TXN-SYN-003',
      linkedReceiptNo: 'MCR-SYN-003',
      correctionType: 'VOID',
      amount: 400,
      reason: 'Synthetic duplicate entry void',
      status: 'Approved',
      requestedBy: 'MC2627110001',
      requestedByRole: 'ADMIN',
      approvedBy: 'MC2627110001',
      approvedAt: '2026-12-15T10:00:00.000Z',
      createdAt: '2026-12-15T10:00:00.000Z',
      updatedAt: '2026-12-15T10:00:00.000Z',
    },
    {
      id: 2,
      correctionId: 'MCPC-SYN-000002',
      applicationNo: 'MCA-SYN-000006',
      customerId: 'MCC-SYN-000003',
      customerName: 'Synthetic Customer Three',
      linkedTransactionId: 'TXN-SYN-005',
      linkedReceiptNo: 'MCR-SYN-005',
      correctionType: 'ADJUSTMENT',
      adjustmentDirection: 'DECREASE',
      amount: 50,
      reason: 'Synthetic fee adjustment',
      status: 'Approved',
      requestedBy: 'MC2627110001',
      requestedByRole: 'ADMIN',
      approvedBy: 'MC2627110001',
      approvedAt: '2026-12-15T10:05:00.000Z',
      createdAt: '2026-12-15T10:05:00.000Z',
      updatedAt: '2026-12-15T10:05:00.000Z',
    },
  ];

  const report = auditLegacyPaymentLedgers({
    applications,
    customers,
    payments,
    refunds,
    corrections,
  });

  console.log('=== D1 LEDGER CORRECTNESS DRY-RUN AUDIT (SYNTHETIC FIXTURES, READ-ONLY) ===');
  console.log(
    `Scanned: ${report.scannedCustomers} customers | ${report.scannedApplications} applications | ${report.scannedPayments} payments | ${report.scannedRefunds} refunds`
  );
  console.log(`Discrepancies Detected: ${report.diffs.length}`);
  console.log('');
  console.table(
    report.diffs.map((d) => ({
      Scope: d.scope,
      RecordId: d.id,
      LegacyPaid: d.legacyPaid,
      UnifiedPaid: d.newPaid,
      LegacyDue: d.legacyDue,
      UnifiedDue: d.newDue,
      Reason: d.reason,
    }))
  );
}

runSyntheticDryRunAudit();
process.exit(0);
