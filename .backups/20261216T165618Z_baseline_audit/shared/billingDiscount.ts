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

export interface StrictBillingResult extends DiscountCalculation {
  ok: true;
  subtotalPaise: number;
  discountPaise: number;
  netPayablePaise: number;
}

export interface StrictBillingError {
  ok: false;
  code:
    | 'INVALID_SUBTOTAL'
    | 'INVALID_DISCOUNT_TYPE'
    | 'INVALID_DISCOUNT_VALUE'
    | 'NEGATIVE_DISCOUNT'
    | 'PERCENT_EXCEEDS_100'
    | 'DISCOUNT_EXCEEDS_SUBTOTAL'
    | 'NEGATIVE_NET_PAYABLE'
    | 'EXCEEDS_MAX_CAP';
  error: string;
}

export function toPaise(amount: number): number {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return 0;
  return Math.round((amount + Number.EPSILON) * 100);
}

export function fromPaise(paise: number): number {
  if (typeof paise !== 'number' || !Number.isFinite(paise)) return 0;
  return Math.round(paise) / 100;
}

export function roundCurrency2(amount: number): number {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return 0;
  return fromPaise(toPaise(amount));
}

export function calculateLineTotalPaise(unitCharge: number, quantity: number): number {
  const unitPaise = toPaise(Number(unitCharge || 0));
  const qty = Math.max(0, Math.round(Number(quantity || 0)));
  return Math.max(0, unitPaise * qty);
}

export function computeBalanceDuePaise(netPayable: number, paid: number): number {
  const netPaise = Math.max(0, toPaise(Number(netPayable || 0)));
  const paidPaise = Math.max(0, toPaise(Number(paid || 0)));
  return Math.max(0, netPaise - paidPaise);
}

/**
 * Legacy-compatible billing discount helper (clamps out-of-range values).
 * Uses integer paise internally to eliminate floating-point drift.
 */
export function calculateDiscountedBilling(input: DiscountInput): DiscountCalculation {
  const subtotalPaise = Math.max(0, toPaise(Number(input.subtotal || 0)));
  const subtotal = fromPaise(subtotalPaise);
  const maxAllowedPercent =
    input.maxDiscountPercent !== undefined && Number.isFinite(Number(input.maxDiscountPercent))
      ? Math.max(0, Math.min(100, Number(input.maxDiscountPercent)))
      : 100;
  const maxAllowedDiscountPaise = Math.round((subtotalPaise * maxAllowedPercent) / 100);
  const maxAllowedDiscountAmount = fromPaise(maxAllowedDiscountPaise);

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
  let computedDiscountPaise = 0;

  if (discountType === 'PERCENT') {
    discountValue = roundCurrency2(Math.min(100, rawValue));
    computedDiscountPaise = Math.round((subtotalPaise * discountValue) / 100);
  } else {
    const rawFlatPaise = toPaise(rawValue);
    const clampedFlatPaise = Math.min(subtotalPaise, rawFlatPaise);
    discountValue = fromPaise(clampedFlatPaise);
    computedDiscountPaise = clampedFlatPaise;
  }

  const exceedsMaxCap =
    subtotalPaise > 0 &&
    maxAllowedPercent < 100 &&
    computedDiscountPaise > maxAllowedDiscountPaise;

  const discountPaise = Math.max(0, Math.min(subtotalPaise, computedDiscountPaise));
  const netPayablePaise = Math.max(0, subtotalPaise - discountPaise);
  const discountAmount = fromPaise(discountPaise);
  const netPayable = fromPaise(netPayablePaise);
  const effectiveDiscountPercent =
    subtotalPaise > 0 ? roundCurrency2((discountPaise / subtotalPaise) * 100) : 0;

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

/**
 * Strict integer-paise discount validator and calculator (NEVER clamps invalid values).
 */
export function validateAndCalculateBillingPaise(input: {
  subtotal: number;
  discountType?: string;
  discountValue?: number;
  flatDiscountAmount?: number;
  maxDiscountPercent?: number;
}): StrictBillingResult | StrictBillingError {
  const rawSub = Number(input.subtotal);
  if (!Number.isFinite(rawSub) || rawSub < 0) {
    return {
      ok: false,
      code: 'INVALID_SUBTOTAL',
      error: 'Subtotal must be a valid non-negative number.',
    };
  }
  const subtotalPaise = toPaise(rawSub);
  const subtotal = fromPaise(subtotalPaise);

  const rawType = input.discountType;
  if (rawType !== undefined && rawType !== null && rawType !== '' && rawType !== 'FLAT' && rawType !== 'PERCENT') {
    return {
      ok: false,
      code: 'INVALID_DISCOUNT_TYPE',
      error: 'Discount mode must be FLAT or PERCENT.',
    };
  }

  const discountType: DiscountType = rawType === 'PERCENT' ? 'PERCENT' : 'FLAT';

  let rawVal: number;
  if (input.discountValue !== undefined && input.discountValue !== null && String(input.discountValue) !== '') {
    rawVal = Number(input.discountValue);
  } else if (input.flatDiscountAmount !== undefined && input.flatDiscountAmount !== null && String(input.flatDiscountAmount) !== '') {
    rawVal = Number(input.flatDiscountAmount);
  } else {
    rawVal = 0;
  }

  if (!Number.isFinite(rawVal)) {
    return {
      ok: false,
      code: 'INVALID_DISCOUNT_VALUE',
      error: 'Discount value must be a valid number.',
    };
  }

  if (rawVal < 0) {
    return {
      ok: false,
      code: 'NEGATIVE_DISCOUNT',
      error: 'Discount cannot be negative.',
    };
  }

  const maxAllowedPercent =
    input.maxDiscountPercent !== undefined && Number.isFinite(Number(input.maxDiscountPercent))
      ? Math.max(0, Math.min(100, Number(input.maxDiscountPercent)))
      : 100;
  const maxAllowedDiscountPaise = Math.round((subtotalPaise * maxAllowedPercent) / 100);
  const maxAllowedDiscountAmount = fromPaise(maxAllowedDiscountPaise);

  let discountValue: number;
  let discountPaise: number;

  if (discountType === 'PERCENT') {
    if (rawVal > 100) {
      return {
        ok: false,
        code: 'PERCENT_EXCEEDS_100',
        error: 'Percent discount cannot exceed 100%.',
      };
    }
    discountValue = roundCurrency2(rawVal);
    discountPaise = Math.round((subtotalPaise * discountValue) / 100);
  } else {
    discountPaise = toPaise(rawVal);
    discountValue = fromPaise(discountPaise);
    if (discountPaise > subtotalPaise) {
      return {
        ok: false,
        code: 'DISCOUNT_EXCEEDS_SUBTOTAL',
        error: `Flat discount (₹${discountValue.toFixed(2)}) cannot exceed Subtotal (₹${subtotal.toFixed(2)}).`,
      };
    }
  }

  if (discountPaise > subtotalPaise) {
    return {
      ok: false,
      code: 'NEGATIVE_NET_PAYABLE',
      error: 'Discount cannot make Net Payable negative.',
    };
  }

  const exceedsMaxCap =
    subtotalPaise > 0 &&
    maxAllowedPercent < 100 &&
    discountPaise > maxAllowedDiscountPaise;

  if (exceedsMaxCap) {
    return {
      ok: false,
      code: 'EXCEEDS_MAX_CAP',
      error: `Discount exceeds configured cap of ${maxAllowedPercent}% (max ₹${maxAllowedDiscountAmount.toFixed(2)}).`,
    };
  }

  const netPayablePaise = subtotalPaise - discountPaise;
  if (netPayablePaise < 0) {
    return {
      ok: false,
      code: 'NEGATIVE_NET_PAYABLE',
      error: 'Net Payable cannot be negative.',
    };
  }

  const discountAmount = fromPaise(discountPaise);
  const netPayable = fromPaise(netPayablePaise);
  const effectiveDiscountPercent =
    subtotalPaise > 0 ? roundCurrency2((discountPaise / subtotalPaise) * 100) : 0;

  return {
    ok: true,
    subtotal,
    discountType,
    discountValue,
    discountAmount,
    effectiveDiscountPercent,
    netPayable,
    exceedsMaxCap: false,
    maxAllowedPercent,
    maxAllowedDiscountAmount,
    subtotalPaise,
    discountPaise,
    netPayablePaise,
  };
}

