export type PaymentQrAmountSource = 'BALANCE_DUE' | 'TOTAL_FEE' | 'OPEN_AMOUNT';

export interface PaymentQrConfigLike {
  upiEnabled?: boolean;
  qrType?: 'Static QR' | 'Dynamic QR';
  qrOnReceipt?: boolean;
  qrOnInvoice?: boolean;
  qrOnAcknowledgement?: boolean;
  upiId?: string;
  payeeName?: string;
  staticQrPreviewUrl?: string;
  qrAmountSource?: PaymentQrAmountSource;
  hideQrWhenZeroDue?: boolean;
  dynamicQrProviderConfigured?: boolean;
}

export type PaymentQrRenderContext = 'acknowledgement' | 'receipt' | 'invoice';

export interface EvaluatePaymentQrInput {
  context: PaymentQrRenderContext;
  balanceDue?: number;
  totalFee?: number;
  receiptAmount?: number;
  referenceNo?: string;
  customerName?: string;
}

export interface PaymentQrEvaluation {
  shouldRender: boolean;
  reason?:
    | 'UPI_DISABLED'
    | 'PLACEMENT_DISABLED'
    | 'UNCONFIGURED'
    | 'ZERO_DUE_HIDDEN';
  mode: 'DYNAMIC_UPI' | 'STATIC_IMAGE' | 'NONE';
  upiId: string;
  payeeName: string;
  staticQrUrl: string;
  qrUri: string | null;
  amount: number | null;
  amountSource: PaymentQrAmountSource;
}

function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

const SAFE_RASTER_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;

export function sanitizePaymentQrImageUrl(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (/[\u0000-\u001F\u007F"'<>`\r\n]/.test(s)) {
    return '';
  }
  const lower = s.toLowerCase();
  if (
    lower.startsWith('javascript:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('data:text/') ||
    lower.startsWith('data:image/svg')
  ) {
    return '';
  }
  if (SAFE_RASTER_DATA_IMAGE_RE.test(s)) {
    return s;
  }
  // Allow single-slash internal paths (e.g. /assets/... or /api/...) while blocking protocol-relative //evil.com
  if (s.startsWith('/') && !s.startsWith('//') && !s.startsWith('/\\')) {
    return s;
  }
  try {
    const parsed = new URL(s);
    if (parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    // Reject invalid URLs
  }
  return '';
}

export function buildUpiPaymentUri(params: {
  upiId: string;
  payeeName: string;
  amount?: number | null;
  referenceNo?: string;
  note?: string;
}): string {
  const pa = params.upiId.trim();
  const pn = (params.payeeName || 'MUN COMPUTER').trim();
  const queryParts: string[] = [
    `pa=${encodeURIComponent(pa)}`,
    `pn=${encodeURIComponent(pn)}`,
    'cu=INR',
  ];
  if (typeof params.amount === 'number' && Number.isFinite(params.amount) && params.amount > 0) {
    queryParts.push(`am=${round2(params.amount).toFixed(2)}`);
  }
  const tn = (params.note || (params.referenceNo ? `MUN ${params.referenceNo}` : 'MUN COMPUTER Service Payment'))
    .trim()
    .slice(0, 50);
  if (tn) {
    queryParts.push(`tn=${encodeURIComponent(tn)}`);
  }
  if (params.referenceNo && params.referenceNo.trim()) {
    queryParts.push(`tr=${encodeURIComponent(params.referenceNo.trim().slice(0, 35))}`);
  }
  return `upi://pay?${queryParts.join('&')}`;
}

export function evaluatePaymentQrRenderState(
  settings: PaymentQrConfigLike | null | undefined,
  input: EvaluatePaymentQrInput
): PaymentQrEvaluation {
  const upiId = String(settings?.upiId ?? '').trim();
  const payeeName = String(settings?.payeeName ?? '').trim() || 'MUN COMPUTER';
  const staticQrUrl = sanitizePaymentQrImageUrl(settings?.staticQrPreviewUrl);
  const amountSource: PaymentQrAmountSource =
    settings?.qrAmountSource === 'TOTAL_FEE' || settings?.qrAmountSource === 'OPEN_AMOUNT'
      ? settings.qrAmountSource
      : 'BALANCE_DUE';

  const baseEmpty: PaymentQrEvaluation = {
    shouldRender: false,
    mode: 'NONE',
    upiId,
    payeeName,
    staticQrUrl,
    qrUri: null,
    amount: null,
    amountSource,
  };

  if (!settings || settings.upiEnabled === false) {
    return { ...baseEmpty, reason: 'UPI_DISABLED' };
  }

  const placementEnabled =
    input.context === 'acknowledgement'
      ? Boolean(settings.qrOnAcknowledgement)
      : input.context === 'receipt'
        ? settings.qrOnReceipt !== false
        : settings.qrOnInvoice !== false;

  if (!placementEnabled) {
    return { ...baseEmpty, reason: 'PLACEMENT_DISABLED' };
  }

  const hasValidUpiId = /^[a-zA-Z0-9._-]{2,}@[a-zA-Z0-9.-]{2,}$/.test(upiId);
  const hasStaticQr = staticQrUrl.length > 0;

  if (!hasValidUpiId && !hasStaticQr) {
    return { ...baseEmpty, reason: 'UNCONFIGURED' };
  }

  const balanceDue = Math.max(0, round2(Number(input.balanceDue ?? 0)));
  const totalFee = Math.max(0, round2(Number(input.totalFee ?? 0)));
  const receiptAmount = Math.max(0, round2(Number(input.receiptAmount ?? 0)));

  if (settings.hideQrWhenZeroDue && balanceDue <= 0) {
    return { ...baseEmpty, reason: 'ZERO_DUE_HIDDEN' };
  }

  let qrAmount: number | null = null;
  if (amountSource === 'BALANCE_DUE') {
    qrAmount = balanceDue > 0 ? balanceDue : null;
  } else if (amountSource === 'TOTAL_FEE') {
    qrAmount = totalFee > 0 ? totalFee : balanceDue > 0 ? balanceDue : null;
  } else {
    qrAmount = null; // OPEN_AMOUNT: let payer enter amount in UPI app
  }

  // Prefer dynamic UPI QR URI whenever a valid VPA is configured (and either Dynamic QR or no static image, OR Dynamic amount is requested)
  if (hasValidUpiId && (settings.qrType === 'Dynamic QR' || !hasStaticQr)) {
    return {
      shouldRender: true,
      mode: 'DYNAMIC_UPI',
      upiId,
      payeeName,
      staticQrUrl,
      qrUri: buildUpiPaymentUri({
        upiId,
        payeeName,
        amount: qrAmount,
        referenceNo: input.referenceNo,
        note: input.referenceNo ? `Bill ${input.referenceNo}` : undefined,
      }),
      amount: qrAmount,
      amountSource,
    };
  }

  // Otherwise render uploaded Static Merchant QR image (with optional UPI ID label if provided)
  if (hasStaticQr) {
    return {
      shouldRender: true,
      mode: 'STATIC_IMAGE',
      upiId,
      payeeName,
      staticQrUrl,
      qrUri: hasValidUpiId
        ? buildUpiPaymentUri({
            upiId,
            payeeName,
            amount: qrAmount,
            referenceNo: input.referenceNo,
          })
        : null,
      amount: qrAmount,
      amountSource,
    };
  }

  return { ...baseEmpty, reason: 'UNCONFIGURED' };
}
