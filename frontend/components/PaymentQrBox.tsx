import React, { useEffect, useMemo, useState } from 'react';
import QRCode from 'qrcode';
import {
  evaluatePaymentQrRenderState,
  PaymentQrConfigLike,
  PaymentQrRenderContext,
  sanitizePaymentQrImageUrl,
} from '../../shared/paymentQr';
import { formatCurrency } from '../services/apiClient';

interface PaymentQrBoxProps {
  settings: PaymentQrConfigLike | null | undefined;
  context: PaymentQrRenderContext;
  balanceDue?: number;
  totalFee?: number;
  receiptAmount?: number;
  referenceNo?: string;
  customerName?: string;
  compact?: boolean;
}

export const PaymentQrBox: React.FC<PaymentQrBoxProps> = ({
  settings,
  context,
  balanceDue,
  totalFee,
  receiptAmount,
  referenceNo,
  customerName,
  compact = false,
}) => {
  const evaluation = useMemo(
    () =>
      evaluatePaymentQrRenderState(settings, {
        context,
        balanceDue,
        totalFee,
        receiptAmount,
        referenceNo,
        customerName,
      }),
    [settings, context, balanceDue, totalFee, receiptAmount, referenceNo, customerName]
  );

  const [generatedDataUrl, setGeneratedDataUrl] = useState<string>('');

  useEffect(() => {
    let active = true;
    setGeneratedDataUrl('');
    if (!evaluation.shouldRender || !evaluation.qrUri) {
      return () => {
        active = false;
      };
    }

    QRCode.toDataURL(evaluation.qrUri, {
      width: compact ? 120 : 148,
      margin: 1,
      errorCorrectionLevel: 'M',
      color: { dark: '#0a0a0a', light: '#ffffff' },
    })
      .then((url) => {
        if (active) setGeneratedDataUrl(url);
      })
      .catch(() => {
        if (active) setGeneratedDataUrl('');
      });

    return () => {
      active = false;
    };
  }, [evaluation.shouldRender, evaluation.qrUri, compact]);

  if (!evaluation.shouldRender) {
    return null;
  }

  const safeStaticQrUrl = sanitizePaymentQrImageUrl(evaluation.staticQrUrl);
  const qrImgSrc =
    evaluation.mode === 'STATIC_IMAGE' && safeStaticQrUrl
      ? safeStaticQrUrl
      : generatedDataUrl || (evaluation.mode === 'DYNAMIC_UPI' ? '' : safeStaticQrUrl);

  if (!qrImgSrc && evaluation.mode !== 'DYNAMIC_UPI') {
    return null;
  }

  return (
    <div
      className={`print-avoid-break border border-neutral-400 rounded bg-white text-neutral-950 flex items-center gap-2.5 ${
        compact ? 'p-2' : 'p-2.5'
      }`}
    >
      {qrImgSrc ? (
        <img
          src={qrImgSrc}
          alt={`UPI Payment QR for ${evaluation.payeeName}`}
          className={`${
            compact ? 'w-16 h-16' : 'w-20 h-20'
          } object-contain border border-neutral-300 rounded bg-white shrink-0`}
        />
      ) : (
        <div
          aria-label={`Generating UPI Payment QR for ${evaluation.payeeName}`}
          className={`${
            compact ? 'w-16 h-16' : 'w-20 h-20'
          } border border-neutral-300 rounded bg-neutral-100 shrink-0`}
        />
      )}
      <div className="min-w-0 space-y-0.5 text-[10px] leading-tight">
        <div className="font-bold uppercase tracking-wider text-neutral-950">
          Scan &amp; Pay via UPI
        </div>
        <div className="font-semibold text-neutral-900 truncate">{evaluation.payeeName}</div>
        {evaluation.upiId && (
          <div className="font-mono text-neutral-800 truncate">
            UPI ID: <strong className="text-neutral-950">{evaluation.upiId}</strong>
          </div>
        )}
        <div className="font-mono font-bold text-neutral-950">
          {evaluation.amount && evaluation.amount > 0
            ? `Payable: ${formatCurrency(evaluation.amount)}`
            : 'Open Amount UPI'}
        </div>
      </div>
    </div>
  );
};
