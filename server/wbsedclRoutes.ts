import { Request, Response, Express } from 'express';
import { ErpStore, WbsedclChargeSlab } from './erpStore.js';
import { sanitizeText } from './crypto.js';
import { round2 } from './finance/accountingEngine.js';

export function registerWbsedclRoutes(
  app: Express,
  erpStore: ErpStore,
  requireAuth: any
): void {
  const requireAdmin = (req: any, res: Response, next: Function) => {
    const user = req.authUser;
    if (!user || (user.role !== 'ADMIN' && user.role !== 'Master Admin' && user.role !== 'Admin')) {
      return res.status(403).json({
        success: false,
        message: 'Access denied: Admin role required for WBSEDCL slab management.',
        data: null,
      });
    }
    next();
  };

  app.get('/api/wbsedcl/slabs', requireAuth, (_req: Request, res: Response) => {
    erpStore.ensureWbsedclSlabsSeeded();
    return res.json({
      success: true,
      message: 'OK',
      data: erpStore.wbsedclChargeSlabs,
    });
  });

  app.post('/api/wbsedcl/slabs', requireAuth, requireAdmin, (req: any, res: Response) => {
    erpStore.ensureWbsedclSlabsSeeded();
    const { fromAmount, toAmount, charge } = req.body || {};
    const from = Number(fromAmount);
    const to = Number(toAmount);
    const chg = Number(charge);

    if (!Number.isFinite(from) || !Number.isFinite(to) || !Number.isFinite(chg) || from < 0 || to < from || chg < 0) {
      return res.status(422).json({
        success: false,
        message: 'Invalid slab amounts or charge values.',
        data: null,
      });
    }

    const now = new Date().toISOString();
    const nextNum = erpStore.wbsedclChargeSlabs.length + 1;
    const newSlab: WbsedclChargeSlab = {
      slabId: `SLAB-${nextNum}-${Date.now().toString().slice(-4)}`,
      fromAmount: from,
      toAmount: to,
      charge: chg,
      status: 'active',
      version: 1,
      createdAt: now,
      updatedAt: now,
      updatedBy: req.authUser?.userId || 'ADMIN',
    };

    erpStore.wbsedclChargeSlabs.push(newSlab);
    erpStore.activities.unshift({
      id: erpStore.nextNumericId('activity'),
      actorUserId: req.authUser?.userId || 'ADMIN',
      actorRole: req.authUser?.role || 'ADMIN',
      action: 'WBSEDCL_SLAB_ADD',
      newValue: `Added WBSEDCL slab ${newSlab.slabId} (${from}-${to} -> ₹${chg})`,
      ipAddress: req.ip || '127.0.0.1',
      createdAt: now,
    });

    return res.status(201).json({
      success: true,
      message: 'WBSEDCL slab created successfully.',
      data: newSlab,
    });
  });

  app.put('/api/wbsedcl/slabs/:slabId', requireAuth, requireAdmin, (req: any, res: Response) => {
    erpStore.ensureWbsedclSlabsSeeded();
    const { slabId } = req.params;
    const slab = erpStore.wbsedclChargeSlabs.find((s) => s.slabId === slabId);
    if (!slab) {
      return res.status(404).json({ success: false, message: 'Slab not found.', data: null });
    }

    const { fromAmount, toAmount, charge, status } = req.body || {};
    const now = new Date().toISOString();

    const nextFrom = fromAmount !== undefined ? Number(fromAmount) : slab.fromAmount;
    const nextTo = toAmount !== undefined ? Number(toAmount) : slab.toAmount;
    const nextCharge = charge !== undefined ? Number(charge) : slab.charge;
    if (
      !Number.isFinite(nextFrom) ||
      !Number.isFinite(nextTo) ||
      !Number.isFinite(nextCharge) ||
      nextFrom < 0 ||
      nextTo < nextFrom ||
      nextCharge < 0
    ) {
      return res.status(422).json({
        success: false,
        message: 'Invalid slab amounts or charge values.',
        data: null,
      });
    }
    if (status !== undefined && status !== 'active' && status !== 'inactive') {
      return res.status(422).json({
        success: false,
        message: 'Slab status must be active or inactive.',
        data: null,
      });
    }

    slab.fromAmount = nextFrom;
    slab.toAmount = nextTo;
    slab.charge = nextCharge;
    if (status === 'active' || status === 'inactive') slab.status = status;

    slab.version += 1;
    slab.updatedAt = now;
    slab.updatedBy = req.authUser?.userId || 'ADMIN';

    erpStore.activities.unshift({
      id: erpStore.nextNumericId('activity'),
      actorUserId: req.authUser?.userId || 'ADMIN',
      actorRole: req.authUser?.role || 'ADMIN',
      action: 'WBSEDCL_SLAB_EDIT',
      newValue: `Edited WBSEDCL slab ${slab.slabId} (v${slab.version})`,
      ipAddress: req.ip || '127.0.0.1',
      createdAt: now,
    });

    return res.json({
      success: true,
      message: 'WBSEDCL slab updated successfully.',
      data: slab,
    });
  });

  app.patch('/api/wbsedcl/slabs/:slabId/disable', requireAuth, requireAdmin, (req: any, res: Response) => {
    erpStore.ensureWbsedclSlabsSeeded();
    const { slabId } = req.params;
    const slab = erpStore.wbsedclChargeSlabs.find((s) => s.slabId === slabId);
    if (!slab) {
      return res.status(404).json({ success: false, message: 'Slab not found.', data: null });
    }

    const now = new Date().toISOString();
    slab.status = 'inactive';
    slab.version += 1;
    slab.updatedAt = now;
    slab.updatedBy = req.authUser?.userId || 'ADMIN';

    erpStore.activities.unshift({
      id: erpStore.nextNumericId('activity'),
      actorUserId: req.authUser?.userId || 'ADMIN',
      actorRole: req.authUser?.role || 'ADMIN',
      action: 'WBSEDCL_SLAB_DISABLE',
      newValue: `Disabled WBSEDCL slab ${slab.slabId}`,
      ipAddress: req.ip || '127.0.0.1',
      createdAt: now,
    });

    return res.json({
      success: true,
      message: 'WBSEDCL slab disabled successfully.',
      data: slab,
    });
  });

  app.post('/api/wbsedcl/pay', requireAuth, (req: any, res: Response) => {
    erpStore.ensureWbsedclSlabsSeeded();
    const { customerId, installmentId, billAmount, paymentMethod, idempotencyKey } = req.body || {};

    const cleanCustId = sanitizeText(String(customerId ?? ''));
    const cleanInstId = sanitizeText(String(installmentId ?? ''));
    const bill = Number(billAmount);
    const roundedBill = Number.isFinite(bill) ? round2(bill) : NaN;

    if (!cleanCustId) {
      return res.status(422).json({ success: false, message: 'Customer ID is required and cannot be empty.', data: null });
    }
    if (!cleanInstId) {
      return res.status(422).json({ success: false, message: 'Installment ID is required and cannot be empty.', data: null });
    }
    if (!Number.isFinite(roundedBill) || roundedBill < 0) {
      return res.status(422).json({ success: false, message: 'Valid bill amount >= 0 is required.', data: null });
    }

    const cleanKey = sanitizeText(String(idempotencyKey ?? ''));
    if (cleanKey) {
      const existing = erpStore.wbsedclTransactions.find((t) => t.idempotencyKey === cleanKey);
      if (existing) {
        return res.json({
          success: true,
          message: 'Idempotent replay: transaction already processed.',
          data: existing,
        });
      }
    }

    const nowMs = Date.now();
    const recentDup = erpStore.wbsedclTransactions.find(
      (t) =>
        t.customerId === cleanCustId &&
        t.installmentId === cleanInstId &&
        t.billAmount === roundedBill &&
        nowMs - new Date(t.createdAt).getTime() < 10000
    );
    if (recentDup) {
      return res.json({
        success: true,
        message: 'Duplicate submit prevented.',
        data: recentDup,
      });
    }

    const { serviceCharge, slabId, slabVersion } = erpStore.computeWbsedclCharge(roundedBill);
    const receiptCharge = 5;
    const totalAmount = round2(roundedBill + serviceCharge + receiptCharge);

    const now = new Date().toISOString();
    const existingReceiptNos = new Set(erpStore.payments.map((p) => p.receiptNo));
    let seqNum = erpStore.payments.reduce((max, p) => Math.max(max, Number(p.id) || 0), 0) + 1;
    let receiptNo = `MCR-2026-27-${String(seqNum).padStart(6, '0')}`;
    while (existingReceiptNos.has(receiptNo)) {
      seqNum += 1;
      receiptNo = `MCR-2026-27-${String(seqNum).padStart(6, '0')}`;
    }
    const transactionId = `TXN-WBSEDCL-${Date.now()}-${seqNum}`;
    const matchedCustomer = erpStore.customers.find((c) => c.customerId === cleanCustId);
    const resolvedCustomerName = matchedCustomer?.fullName || `Customer ${cleanCustId}`;

    const txRecord = {
      transactionId,
      receiptNo,
      customerId: cleanCustId,
      installmentId: cleanInstId,
      billAmount: roundedBill,
      serviceCharge: round2(serviceCharge),
      receiptCharge: round2(receiptCharge),
      amount: totalAmount,
      slabId,
      slabVersion,
      paymentMethod: paymentMethod === 'UPI' || paymentMethod === 'Card' || paymentMethod === 'Bank Transfer' ? paymentMethod : 'Cash',
      verificationStatus: 'Confirmed',
      serviceId: 'WBSEDCL-BILL',
      serviceName: 'WBSEDCL Bill Payment',
      customerName: resolvedCustomerName,
      recordedBy: req.authUser?.userId || 'SYSTEM',
      createdAt: now,
      idempotencyKey: cleanKey || undefined,
    };

    erpStore.wbsedclTransactions.unshift(txRecord);

    const paymentRecord = {
      id: seqNum,
      transactionId,
      receiptNo,
      applicationNo: `WBSEDCL-${cleanInstId}`,
      customerId: cleanCustId,
      customerName: resolvedCustomerName,
      serviceId: 'WBSEDCL-BILL',
      serviceName: 'WBSEDCL Bill Payment',
      counterCode: 'COUNTER-1',
      collectedBy: req.authUser?.userId || 'SYSTEM',
      paymentType: 'Full' as const,
      paymentMethod: txRecord.paymentMethod as any,
      amount: totalAmount,
      verificationStatus: 'Confirmed' as const,
      verifiedBy: req.authUser?.userId || 'SYSTEM',
      verifiedAt: now,
      recordedAt: now,
      notes: `WBSEDCL Bill Payment · Customer ID: ${cleanCustId} · Installment ID: ${cleanInstId} · Bill: ₹${roundedBill} + Svc: ₹${serviceCharge} + Rcpt: ₹${receiptCharge}`,
    };
    erpStore.payments.unshift(paymentRecord);

    return res.status(201).json({
      success: true,
      message: 'WBSEDCL bill payment processed successfully.',
      data: txRecord,
    });
  });
}
