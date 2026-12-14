export type DiscountType = 'FLAT' | 'PERCENT';

export interface DiscountInput {
  subtotal: number;
  discountType?: DiscountType;
  discountValue?: number;
  /** Optional legacy flat amount when discountType/discountValue are omitted */
  flatDiscountAmount?: number;
  /** Admin guardrail percentage cap (0–100, default 100) */
  maxDiscountPercent?: number;
}

export interface DiscountCalculation {
  subtotal: number;
  discountType: DiscountType;
  discountValue: number;
  discountAmount: number;
  effectiveDiscountPercent: number;
  netPayable: number;
  exceedsMaxCap: boolean;
  maxAllowedPercent: number;
  maxAllowedDiscountAmount: number;
}

export function roundCurrency2(amount: number): number {
  return Math.round((Number.isFinite(amount) ? amount : 0) * 100) / 100;
}

export function calculateDiscountedBilling(input: DiscountInput): DiscountCalculation {
  const subtotal = roundCurrency2(Math.max(0, Number(input.subtotal || 0)));
  const maxAllowedPercent =
    input.maxDiscountPercent !== undefined && Number.isFinite(Number(input.maxDiscountPercent))
      ? Math.max(0, Math.min(100, Number(input.maxDiscountPercent)))
      : 100;
  const maxAllowedDiscountAmount = roundCurrency2((subtotal * maxAllowedPercent) / 100);

  let discountType: DiscountType = input.discountType === 'PERCENT' ? 'PERCENT' : 'FLAT';
  let rawValue =
    input.discountValue !== undefined && Number.isFinite(Number(input.discountValue))
      ? Math.max(0, Number(input.discountValue))
      : undefined;

  if (rawValue === undefined && input.flatDiscountAmount !== undefined) {
    discountType = 'FLAT';
    rawValue = Math.max(0, Number(input.flatDiscountAmount) || 0);
  }

  rawValue = rawValue ?? 0;

  let discountValue = 0;
  let computedDiscountAmount = 0;

  if (discountType === 'PERCENT') {
    discountValue = roundCurrency2(Math.min(100, rawValue));
    computedDiscountAmount = roundCurrency2((subtotal * discountValue) / 100);
  } else {
    discountValue = roundCurrency2(Math.min(subtotal, rawValue));
    computedDiscountAmount = roundCurrency2(Math.min(subtotal, discountValue));
  }

  const exceedsMaxCap =
    subtotal > 0 &&
    maxAllowedPercent < 100 &&
    computedDiscountAmount > maxAllowedDiscountAmount + 0.009;

  const discountAmount = roundCurrency2(Math.max(0, Math.min(subtotal, computedDiscountAmount)));
  const netPayable = roundCurrency2(Math.max(0, subtotal - discountAmount));
  const effectiveDiscountPercent =
    subtotal > 0 ? roundCurrency2((discountAmount / subtotal) * 100) : 0;

  return {
    subtotal,
    discountType,
    discountValue,
    discountAmount,
    effectiveDiscountPercent,
    netPayable,
    exceedsMaxCap,
    maxAllowedPercent,
    maxAllowedDiscountAmount,
  };
}
