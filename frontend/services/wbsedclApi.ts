import { apiRequest } from './apiClient';
import { ApiResponseEnvelope } from '../modules/types';

export interface WbsedclChargeSlabItem {
  slabId: string;
  fromAmount: number;
  toAmount: number;
  charge: number;
  status: 'active' | 'inactive';
  version: number;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
}

export interface WbsedclTransactionItem {
  transactionId: string;
  receiptNo: string;
  customerId: string;
  installmentId: string;
  billAmount: number;
  serviceCharge: number;
  receiptCharge: number;
  amount: number;
  slabId: string;
  slabVersion: number;
  paymentMethod: 'Cash' | 'UPI' | 'Card' | 'Bank Transfer' | string;
  verificationStatus: string;
  serviceId: string;
  serviceName: string;
  customerName: string;
  recordedBy: string;
  createdAt: string;
  idempotencyKey?: string;
}

export type WbsedclPaymentMethod = 'Cash' | 'UPI' | 'Card' | 'Bank Transfer';

export const WBSEDCL_RECEIPT_CHARGE = 5;

export function estimateWbsedclFeeBreakdown(
  slabs: WbsedclChargeSlabItem[],
  rawBillAmount: number
): {
  billAmount: number;
  serviceCharge: number;
  receiptCharge: number;
  totalAmount: number;
  slabId: string;
  slabVersion: number;
} {
  const billAmount = Number.isFinite(rawBillAmount) && rawBillAmount >= 0
    ? Math.round(rawBillAmount * 100) / 100
    : 0;
  const activeSlabs = slabs
    .filter((s) => s.status === 'active')
    .slice()
    .sort((a, b) => a.fromAmount - b.fromAmount);

  const matched = activeSlabs.find(
    (s) => billAmount >= s.fromAmount && billAmount <= s.toAmount
  );
  if (matched) {
    const serviceCharge = Math.round(matched.charge * 100) / 100;
    return {
      billAmount,
      serviceCharge,
      receiptCharge: WBSEDCL_RECEIPT_CHARGE,
      totalAmount: Math.round((billAmount + serviceCharge + WBSEDCL_RECEIPT_CHARGE) * 100) / 100,
      slabId: matched.slabId,
      slabVersion: matched.version,
    };
  }

  const lastSlab = activeSlabs[activeSlabs.length - 1];
  if (lastSlab && billAmount > lastSlab.toAmount) {
    const extra = billAmount - lastSlab.toAmount;
    const extraSteps = Math.ceil(extra / 1000);
    const serviceCharge = Math.round((lastSlab.charge + extraSteps * 10) * 100) / 100;
    return {
      billAmount,
      serviceCharge,
      receiptCharge: WBSEDCL_RECEIPT_CHARGE,
      totalAmount: Math.round((billAmount + serviceCharge + WBSEDCL_RECEIPT_CHARGE) * 100) / 100,
      slabId: lastSlab.slabId,
      slabVersion: lastSlab.version,
    };
  }

  const fallbackCharge = Math.max(10, Math.ceil(billAmount / 1000) * 10);
  return {
    billAmount,
    serviceCharge: fallbackCharge,
    receiptCharge: WBSEDCL_RECEIPT_CHARGE,
    totalAmount: Math.round((billAmount + fallbackCharge + WBSEDCL_RECEIPT_CHARGE) * 100) / 100,
    slabId: 'DEFAULT',
    slabVersion: 1,
  };
}

export const wbsedclApi = {
  getSlabs(): Promise<ApiResponseEnvelope<WbsedclChargeSlabItem[]>> {
    return apiRequest<WbsedclChargeSlabItem[]>('/api/wbsedcl/slabs');
  },

  createSlab(payload: {
    fromAmount: number;
    toAmount: number;
    charge: number;
  }): Promise<ApiResponseEnvelope<WbsedclChargeSlabItem>> {
    return apiRequest<WbsedclChargeSlabItem>('/api/wbsedcl/slabs', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  updateSlab(
    slabId: string,
    payload: {
      fromAmount?: number;
      toAmount?: number;
      charge?: number;
      status?: 'active' | 'inactive';
    }
  ): Promise<ApiResponseEnvelope<WbsedclChargeSlabItem>> {
    return apiRequest<WbsedclChargeSlabItem>(
      `/api/wbsedcl/slabs/${encodeURIComponent(slabId)}`,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      }
    );
  },

  disableSlab(slabId: string): Promise<ApiResponseEnvelope<WbsedclChargeSlabItem>> {
    return apiRequest<WbsedclChargeSlabItem>(
      `/api/wbsedcl/slabs/${encodeURIComponent(slabId)}/disable`,
      {
        method: 'PATCH',
      }
    );
  },

  payBill(payload: {
    customerId: string;
    installmentId: string;
    billAmount: number;
    paymentMethod: WbsedclPaymentMethod;
    idempotencyKey?: string;
  }): Promise<ApiResponseEnvelope<WbsedclTransactionItem>> {
    return apiRequest<WbsedclTransactionItem>('/api/wbsedcl/pay', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
};
