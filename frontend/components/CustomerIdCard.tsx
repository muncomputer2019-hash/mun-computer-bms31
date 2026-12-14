import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import QRCode from 'qrcode';
import { jsPDF } from 'jspdf';
import {
  AlertCircle,
  Calendar,
  CheckCircle2,
  Clock,
  Download,
  ExternalLink,
  FileDown,
  Globe,
  MapPin,
  Phone,
  Printer,
  ShieldAlert,
  User,
  Users,
} from 'lucide-react';
import { BRAND } from '../assets/brand';
import { DEFAULT_COMPANY_PROFILE } from '../services/companyBranding';
import { ErpCustomerItem } from '../modules/types';
import { formatDateIST, formatIndianMobile } from '../services/formatters';
import { isSafeRemotePhotoUrl, resolveCustomerPhotoCandidate } from '../utils/customerValidation';
import { getAuthToken, resolveApiUrl } from '../services/authTokenStorage';
import { Button } from './Button';

export const CR80_WIDTH_MM = 85.6;
export const CR80_HEIGHT_MM = 53.98;
export const CR80_EXPORT_SCALE = 4; // >= 3x high-DPI (~406 DPI CR80 tray/print-ready)
export const CR80_EXPORT_WIDTH_PX = 1370; // round(85.60 * 16)
export const CR80_EXPORT_HEIGHT_PX = 864; // round(53.98 * 16)

export const QR_CENTER_LOGO_PATH = '/assets/aistudio/MUN_Computer_Orbit_Logo_11zon_1fce5a24.jpg';
export const FIXED_ID_CARD_PHONE = DEFAULT_COMPANY_PROFILE.mobile || '+91 8101352105';
export const FIXED_ID_CARD_WEBSITE_DISPLAY = BRAND.websiteUrl.replace(/^https?:\/\//i, '');

export type IdVerificationBadgeLabel = 'Verified' | 'Pending Verification' | 'Unverified';

export interface CustomerCardData {
  customerId: string;
  referenceNo: string;
  fullName: string;
  fatherOrHusbandName?: string;
  mobile: string;
  village?: string;
  postOffice?: string;
  policeStation?: string;
  district?: string;
  state?: string;
  pinCode?: string;
  country?: string;
  presentAddress?: string;
  photoUrl?: string;
  photoFallbackDataUrl?: string;
  createdAt?: string;
  verificationStatus?: string;
  mobileOtpVerifiedAt?: string | null;
}

export function resolveCustomerVerificationStatus(
  verificationStatus?: string | null,
  mobileOtpVerifiedAt?: string | null
): IdVerificationBadgeLabel {
  const normalized = String(verificationStatus || '')
    .trim()
    .toLowerCase();

  // Never show green Verified for pending, rejected, expired, consent-only, or unknown records
  if (
    normalized === 'pending' ||
    normalized === 'pending verification' ||
    normalized === 'verification pending' ||
    normalized.includes('pending')
  ) {
    return 'Pending Verification';
  }

  if (
    normalized === 'unverified' ||
    normalized === 'rejected' ||
    normalized === 'consent verified' ||
    normalized === 'verification expired' ||
    normalized === 're-verification required' ||
    normalized.includes('unverified') ||
    normalized.includes('reject') ||
    normalized.includes('expired') ||
    normalized.includes('re-verification') ||
    normalized === 'unknown'
  ) {
    return 'Unverified';
  }

  if (
    normalized === 'verified' ||
    normalized === 'fully verified' ||
    normalized === 'otp verified' ||
    normalized === 'mobile verified'
  ) {
    return 'Verified';
  }

  if (typeof mobileOtpVerifiedAt === 'string' && mobileOtpVerifiedAt.trim().length > 0 && !normalized) {
    return 'Verified';
  }

  return 'Unverified';
}

export function buildCustomerAddressDisplay(
  card: Pick<
    CustomerCardData,
    | 'village'
    | 'presentAddress'
    | 'postOffice'
    | 'policeStation'
    | 'district'
    | 'state'
    | 'pinCode'
    | 'country'
  >
): string {
  const village = String(card.village || '').trim();
  const presentAddress = String(card.presentAddress || '').trim();
  const postOffice = String(card.postOffice || '').trim();
  const policeStation = String(card.policeStation || '').trim();
  const district = String(card.district || '').trim();
  const state = String(card.state || '').trim();
  const pinCode = String(card.pinCode || '').trim();
  const country = String(card.country || 'India').trim() || 'India';

  const parts: string[] = [];

  if (presentAddress && village) {
    if (presentAddress.toLowerCase().includes(village.toLowerCase())) {
      parts.push(presentAddress);
    } else if (village.toLowerCase().includes(presentAddress.toLowerCase())) {
      parts.push(village);
    } else {
      parts.push(village, presentAddress);
    }
  } else if (village) {
    parts.push(village);
  } else if (presentAddress) {
    parts.push(presentAddress);
  }

  const hasToken = (token: string) =>
    parts.some((p) => p.toLowerCase().includes(token.toLowerCase()));

  if (postOffice && !hasToken(postOffice)) {
    parts.push(`PO: ${postOffice}`);
  }
  if (policeStation && !hasToken(policeStation)) {
    parts.push(`PS: ${policeStation}`);
  }
  if (district && !hasToken(district)) {
    parts.push(district);
  }
  if (state && !hasToken(state)) {
    parts.push(state);
  }

  const base = parts.filter(Boolean).join(', ');
  if (!base) {
    return pinCode ? `${country} - ${pinCode}` : country;
  }

  if (pinCode && !base.includes(pinCode)) {
    return `${base} - ${pinCode}`;
  }
  return base;
}

export function buildCustomerCardData(
  customer: Partial<ErpCustomerItem> & {
    customerId: string;
    fullName: string;
    mobile: string;
    state?: string;
    stateName?: string;
  },
  overrides?: {
    customerId?: string;
    referenceNo?: string;
    photoUrl?: string;
    photoFallbackDataUrl?: string;
  }
): CustomerCardData {
  const mccId = String(overrides?.customerId || customer.customerId || '').trim();
  const refNo = String(
    overrides?.referenceNo ||
      customer.referenceNo ||
      (mccId ? `MCR-${mccId.replace(/^MCC-/, '')}` : '')
  ).trim();
  const resolvedPhotoUrl = resolveCustomerPhotoCandidate(customer, overrides?.photoUrl);
  const safeFallbackDataUrl =
    overrides?.photoFallbackDataUrl && isSafeRemotePhotoUrl(overrides.photoFallbackDataUrl)
      ? overrides.photoFallbackDataUrl
      : '';

  const stateCandidate =
    (typeof customer.state === 'string' && customer.state.trim()) ||
    (typeof customer.stateName === 'string' && customer.stateName.trim()) ||
    '';

  return {
    customerId: mccId,
    referenceNo: refNo,
    fullName: String(customer.fullName || customer.name || 'Customer').trim(),
    fatherOrHusbandName: customer.fatherOrHusbandName
      ? String(customer.fatherOrHusbandName).trim()
      : '',
    mobile: formatIndianMobile(String(customer.mobile || customer.phone || '').trim()),
    village: customer.village ? String(customer.village).trim() : '',
    postOffice: customer.postOffice ? String(customer.postOffice).trim() : '',
    policeStation: customer.policeStation ? String(customer.policeStation).trim() : '',
    district: customer.district ? String(customer.district).trim() : '',
    state: stateCandidate,
    pinCode: customer.pinCode ? String(customer.pinCode).trim() : '',
    country: String(customer.country || 'India').trim() || 'India',
    presentAddress: customer.presentAddress ? String(customer.presentAddress).trim() : '',
    photoUrl: resolvedPhotoUrl || safeFallbackDataUrl,
    photoFallbackDataUrl: safeFallbackDataUrl || undefined,
    createdAt: customer.createdAt,
    verificationStatus: customer.verificationStatus,
    mobileOtpVerifiedAt: customer.mobileOtpVerifiedAt ?? null,
  };
}

export function getCustomerIdCardFilename(customerId: string): string {
  const safeId = String(customerId || 'CUSTOMER')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '-');
  return `MCC-Card-${safeId || 'CUSTOMER'}.png`;
}

export function getCustomerIdCardPdfFilename(customerId: string): string {
  const safeId = String(customerId || 'CUSTOMER')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '-');
  return `MCC-Card-${safeId || 'CUSTOMER'}.pdf`;
}

export function buildCustomerVerificationUrl(
  customerId: string,
  originOverride?: string
): string {
  const cleanId = String(customerId || '').trim();
  const browserOrigin =
    typeof window !== 'undefined' &&
    window.location?.origin &&
    /^https?:\/\//i.test(window.location.origin)
      ? window.location.origin
      : '';
  const base = String(originOverride || browserOrigin || BRAND.appUrl).replace(/\/+$/, '');
  return `${base}/?verifyCustomer=${encodeURIComponent(cleanId)}`;
}

export function buildCustomerQrPayload(card: Pick<CustomerCardData, 'customerId'>): string {
  return buildCustomerVerificationUrl(card.customerId);
}

function getInitials(name: string): string {
  const parts = String(name || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return 'MC';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function formatIssuedDateLabel(createdAt?: string): string {
  if (createdAt && String(createdAt).trim()) {
    return formatDateIST(String(createdAt).slice(0, 10));
  }
  return formatDateIST(new Date().toISOString().slice(0, 10));
}

function blobToDataUrl(blob: Blob): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(blob);
  });
}

function isFirebaseStorageUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'firebasestorage.googleapis.com' ||
        parsed.hostname === 'storage.googleapis.com')
    );
  } catch {
    return false;
  }
}

async function fetchImageViaProxyDataUrl(src: string): Promise<string | null> {
  if (!isFirebaseStorageUrl(src)) return null;
  try {
    const token = getAuthToken();
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(
      resolveApiUrl(`/api/erp/storage/proxy-image?url=${encodeURIComponent(src)}`),
      {
        method: 'GET',
        credentials: 'include',
        headers,
      }
    );
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!blob.size) return null;
    return await blobToDataUrl(blob);
  } catch {
    return null;
  }
}

async function tryDecodeImage(url: string, withCors: boolean): Promise<HTMLImageElement | null> {
  return new Promise<HTMLImageElement | null>((resolve) => {
    const img = new Image();
    if (withCors) img.crossOrigin = 'anonymous';
    img.referrerPolicy = 'no-referrer';
    img.onload = async () => {
      try {
        if (typeof img.decode === 'function') {
          await img.decode().catch(() => {});
        }
      } catch {
        // Ignore decode rejection if image already loaded cleanly
      }
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        resolve(img);
      } else {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

export async function resolveCorsSafePhotoDataUrl(
  src: string,
  fallbackDataUrl?: string
): Promise<string | null> {
  if (!src && !fallbackDataUrl) return null;
  if (src.startsWith('data:image/')) return src;
  if (src.startsWith('/')) {
    try {
      const token = getAuthToken();
      const headers: Record<string, string> = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(resolveApiUrl(src), { credentials: 'include', headers });
      if (res.ok) {
        const blob = await res.blob();
        const dataUrl = await blobToDataUrl(blob);
        if (dataUrl) return dataUrl;
      }
    } catch {
      // Continue to remote fallbacks
    }
    if (fallbackDataUrl && fallbackDataUrl.startsWith('data:image/')) {
      return fallbackDataUrl;
    }
    return src;
  }

  try {
    const res = await fetch(src, { mode: 'cors', credentials: 'omit' });
    if (res.ok) {
      const blob = await res.blob();
      const dataUrl = await blobToDataUrl(blob);
      if (dataUrl) return dataUrl;
    }
  } catch {
    // CORS restricted on upstream host; fall through to authenticated Firebase Storage proxy
  }

  const proxied = await fetchImageViaProxyDataUrl(src);
  if (proxied) return proxied;

  if (fallbackDataUrl && fallbackDataUrl.startsWith('data:image/')) {
    return fallbackDataUrl;
  }
  return null;
}

async function loadImageCorsSafe(
  src: string,
  fallbackDataUrl?: string
): Promise<HTMLImageElement | null> {
  if (!src && !fallbackDataUrl) return null;

  if (src.startsWith('data:') || src.startsWith('blob:')) {
    return tryDecodeImage(src, false);
  }

  if (src.startsWith('/')) {
    const sameOrigin = await tryDecodeImage(src, true);
    if (sameOrigin) return sameOrigin;
  } else if (src) {
    const direct = await tryDecodeImage(src, true);
    if (direct) return direct;
  }

  const safeDataUrl = await resolveCorsSafePhotoDataUrl(src, fallbackDataUrl);
  if (safeDataUrl) {
    return tryDecodeImage(safeDataUrl, safeDataUrl.startsWith('/'));
  }

  if (fallbackDataUrl) {
    return tryDecodeImage(fallbackDataUrl, false);
  }
  return null;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function drawTruncatedText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxWidth: number
) {
  let out = String(text || '');
  if (ctx.measureText(out).width <= maxWidth) {
    ctx.fillText(out, x, y);
    return;
  }
  while (out.length > 1 && ctx.measureText(`${out}…`).width > maxWidth) {
    out = out.slice(0, -1);
  }
  ctx.fillText(`${out}…`, x, y);
}

function splitWrappedLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number
): string[] {
  const words = String(text || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return ['—'];
  const lines: string[] = [];
  let current = '';

  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    const candidate = current ? `${current} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else {
      if (lines.length === maxLines - 1) {
        const remainder = [current, ...words.slice(i)].filter(Boolean).join(' ');
        lines.push(remainder);
        current = '';
        break;
      }
      if (current) lines.push(current);
      current = word;
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(current);
  }
  return lines.slice(0, maxLines);
}

function drawCircularFieldIcon(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  kind: 'user' | 'father' | 'phone' | 'pin' | 'calendar'
) {
  ctx.save();
  ctx.fillStyle = '#0284c7';
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = '#ffffff';
  ctx.fillStyle = '#ffffff';
  ctx.lineWidth = Math.max(2.2, r * 0.14);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (kind === 'user' || kind === 'father') {
    const headR = r * 0.24;
    ctx.beginPath();
    ctx.arc(cx - (kind === 'father' ? r * 0.12 : 0), cy - r * 0.2, headR, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(
      cx - (kind === 'father' ? r * 0.12 : 0),
      cy + r * 0.54,
      r * 0.42,
      Math.PI * 1.15,
      Math.PI * 1.85
    );
    ctx.stroke();
    if (kind === 'father') {
      ctx.beginPath();
      ctx.arc(cx + r * 0.34, cy - r * 0.12, r * 0.16, 0, Math.PI * 2);
      ctx.stroke();
    }
  } else if (kind === 'phone') {
    ctx.beginPath();
    ctx.moveTo(cx - r * 0.36, cy - r * 0.36);
    ctx.quadraticCurveTo(cx - r * 0.46, cy + r * 0.2, cx + r * 0.36, cy + r * 0.38);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx - r * 0.26, cy - r * 0.28, r * 0.12, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(cx + r * 0.28, cy + r * 0.28, r * 0.12, 0, Math.PI * 2);
    ctx.fill();
  } else if (kind === 'pin') {
    ctx.beginPath();
    ctx.arc(cx, cy - r * 0.14, r * 0.32, Math.PI * 0.85, Math.PI * 2.15);
    ctx.lineTo(cx, cy + r * 0.48);
    ctx.closePath();
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy - r * 0.14, r * 0.11, 0, Math.PI * 2);
    ctx.fill();
  } else if (kind === 'calendar') {
    const bw = r * 0.92;
    const bh = r * 0.84;
    const bx = cx - bw / 2;
    const by = cy - bh / 2 + r * 0.05;
    drawRoundedRect(ctx, bx, by, bw, bh, 3);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(bx, by + bh * 0.34);
    ctx.lineTo(bx + bw, by + bh * 0.34);
    ctx.moveTo(cx - bw * 0.22, by - r * 0.14);
    ctx.lineTo(cx - bw * 0.22, by + r * 0.1);
    ctx.moveTo(cx + bw * 0.22, by - r * 0.14);
    ctx.lineTo(cx + bw * 0.22, by + r * 0.1);
    ctx.stroke();
  }

  ctx.restore();
}

export async function renderCustomerIdCardCanvas(
  card: CustomerCardData
): Promise<HTMLCanvasElement> {
  const canvas = document.createElement('canvas');
  canvas.width = CR80_EXPORT_WIDTH_PX;
  canvas.height = CR80_EXPORT_HEIGHT_PX;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Unable to initialize 2D canvas context for PVC card export.');
  }

  const W = CR80_EXPORT_WIDTH_PX; // 1370
  const H = CR80_EXPORT_HEIGHT_PX; // 864

  // Crisp white card surface + subtle curved cyan accents
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);

  // Subtle decorative curved waves behind center content
  ctx.save();
  ctx.fillStyle = 'rgba(6, 182, 212, 0.07)';
  ctx.beginPath();
  ctx.moveTo(W * 0.56, 180);
  ctx.bezierCurveTo(W * 0.78, 260, W * 0.88, 430, W, 390);
  ctx.lineTo(W, 180);
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = 'rgba(2, 132, 199, 0.06)';
  ctx.beginPath();
  ctx.moveTo(0, H - 102);
  ctx.bezierCurveTo(180, H - 220, 420, H - 140, 560, H - 102);
  ctx.closePath();
  ctx.fill();
  ctx.restore();

  // Ensure fonts are settled
  if (typeof document !== 'undefined' && document.fonts?.ready) {
    await Promise.race([
      document.fonts.ready,
      new Promise<void>((resolve) => setTimeout(resolve, 400)),
    ]);
  }

  // Load header logo, Digital India logo, CSC logo, QR center orbit logo, customer photo, and Level-H QR canvas
  const qrCanvas = document.createElement('canvas');
  const [headerLogoImg, digitalIndiaLogoImg, cscLogoImg, qrCenterLogoImg, photoImg] = await Promise.all([
    loadImageCorsSafe(BRAND.logoPath),
    loadImageCorsSafe(BRAND.digitalIndiaLogoPath),
    loadImageCorsSafe(BRAND.cscLogoPath),
    loadImageCorsSafe(QR_CENTER_LOGO_PATH),
    card.photoUrl || card.photoFallbackDataUrl
      ? loadImageCorsSafe(card.photoUrl || '', card.photoFallbackDataUrl)
      : Promise.resolve(null),
    QRCode.toCanvas(qrCanvas, buildCustomerQrPayload(card), {
      width: 300,
      margin: 1,
      errorCorrectionLevel: 'H',
      color: { dark: '#031542', light: '#ffffff' },
    }),
  ]);

  const drawContainedLogo = (
    img: HTMLImageElement,
    boxX: number,
    boxY: number,
    boxW: number,
    boxH: number,
    pad = 4
  ) => {
    const innerW = Math.max(1, boxW - pad * 2);
    const innerH = Math.max(1, boxH - pad * 2);
    const naturalW = img.naturalWidth || img.width || innerW;
    const naturalH = img.naturalHeight || img.height || innerH;
    const scale = Math.min(innerW / naturalW, innerH / naturalH);
    const dw = naturalW * scale;
    const dh = naturalH * scale;
    ctx.drawImage(img, boxX + (boxW - dw) / 2, boxY + (boxH - dh) / 2, dw, dh);
  };

  // ============================================================================
  // 1. FIXED HEADER (Identical across all customers)
  // ============================================================================
  const headerH = 176;
  const headerGrad = ctx.createLinearGradient(0, 0, W, headerH);
  headerGrad.addColorStop(0, '#031542');
  headerGrad.addColorStop(0.52, '#072973');
  headerGrad.addColorStop(1, '#0c3b9e');
  ctx.fillStyle = headerGrad;
  ctx.fillRect(0, 0, W, headerH);

  // Cyan & bright blue header accent borders
  ctx.fillStyle = '#06b6d4';
  ctx.fillRect(0, headerH - 10, W, 10);
  ctx.fillStyle = '#0284c7';
  ctx.fillRect(0, headerH, W, 4);

  // Header Left: Approved MUN COMPUTER logo in white rounded container
  const hLogoSize = 114;
  const hLogoX = 36;
  const hLogoY = 26;
  ctx.save();
  drawRoundedRect(ctx, hLogoX, hLogoY, hLogoSize, hLogoSize, 16);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = '#22d3ee';
  ctx.stroke();
  ctx.clip();
  if (headerLogoImg) {
    ctx.drawImage(headerLogoImg, hLogoX + 5, hLogoY + 5, hLogoSize - 10, hLogoSize - 10);
  } else {
    ctx.fillStyle = '#072973';
    ctx.font = '800 44px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('MC', hLogoX + hLogoSize / 2, hLogoY + hLogoSize / 2);
  }
  ctx.restore();

  // White vertical separator 1
  ctx.fillStyle = 'rgba(255, 255, 255, 0.55)';
  ctx.fillRect(172, 28, 3, 112);

  // Header Center-Left Brand Title & Subtitle
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#ffffff';
  ctx.font = '800 56px "Plus Jakarta Sans", Arial, sans-serif';
  ctx.fillText(BRAND.name, 198, 84);

  ctx.fillStyle = '#7dd3fc';
  ctx.font = '700 22px "Plus Jakarta Sans", Arial, sans-serif';
  ctx.fillText('CUSTOMER IDENTITY CARD', 200, 126);

  // White vertical separator 2
  const digiSepX = W - 306;
  ctx.fillStyle = 'rgba(255, 255, 255, 0.55)';
  ctx.fillRect(digiSepX, 28, 3, 112);

  // Header Right: Official Digital India Logo inside clean white rounded container
  const diX = digiSepX + 24;
  ctx.save();
  drawRoundedRect(ctx, diX, 34, 84, 68, 12);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.strokeStyle = '#38bdf8';
  ctx.lineWidth = 2.5;
  ctx.stroke();

  if (digitalIndiaLogoImg) {
    ctx.save();
    drawRoundedRect(ctx, diX, 34, 84, 68, 12);
    ctx.clip();
    drawContainedLogo(digitalIndiaLogoImg, diX, 34, 84, 68, 5);
    ctx.restore();
  } else {
    // Fallback tricolor arcs if logo fails to load offline
    ctx.lineWidth = 4;
    ctx.lineCap = 'round';
    ctx.strokeStyle = '#fb923c';
    ctx.beginPath();
    ctx.arc(diX + 42, 82, 24, Math.PI * 1.18, Math.PI * 1.82);
    ctx.stroke();
    ctx.strokeStyle = '#031542';
    ctx.beginPath();
    ctx.arc(diX + 42, 82, 16, Math.PI * 1.18, Math.PI * 1.82);
    ctx.stroke();
    ctx.strokeStyle = '#16a34a';
    ctx.beginPath();
    ctx.arc(diX + 42, 82, 8, Math.PI * 1.18, Math.PI * 1.82);
    ctx.stroke();
  }

  ctx.fillStyle = '#ffffff';
  ctx.font = '800 24px "Plus Jakarta Sans", Arial, sans-serif';
  ctx.fillText('Digital', diX + 96, 65);
  ctx.fillStyle = '#22d3ee';
  ctx.fillText('India', diX + 182, 65);

  ctx.fillStyle = '#bae6fd';
  ctx.font = '600 15px "Plus Jakarta Sans", Arial, sans-serif';
  ctx.fillText('Power To Empower', diX + 96, 92);
  ctx.fillStyle = '#7dd3fc';
  ctx.font = '700 13px "JetBrains Mono", monospace';
  ctx.fillText('GOVT. SERVICE ACCESS', diX + 2, 128);
  ctx.restore();

  // ============================================================================
  // 2. FIXED FOOTER (Identical across all customers)
  // ============================================================================
  const footerH = 102;
  const bodyBottom = H - footerH;

  ctx.fillStyle = '#06b6d4';
  ctx.fillRect(0, bodyBottom, W, 8);
  ctx.fillStyle = '#0284c7';
  ctx.fillRect(0, bodyBottom - 3, W, 3);

  const footerGrad = ctx.createLinearGradient(0, bodyBottom + 8, W, H);
  footerGrad.addColorStop(0, '#031542');
  footerGrad.addColorStop(0.5, '#072973');
  footerGrad.addColorStop(1, '#0c3b9e');
  ctx.fillStyle = footerGrad;
  ctx.fillRect(0, bodyBottom + 8, W, footerH - 8);

  const footerMidY = bodyBottom + 56;

  // Footer Left: Official CSC Digital Seva Logo inside clean white rounded container
  const cscBoxX = 36;
  const cscBoxY = bodyBottom + 20;
  const cscBoxW = 108;
  const cscBoxH = 66;
  drawRoundedRect(ctx, cscBoxX, cscBoxY, cscBoxW, cscBoxH, 10);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.strokeStyle = '#22d3ee';
  ctx.lineWidth = 2.5;
  ctx.stroke();

  if (cscLogoImg) {
    ctx.save();
    drawRoundedRect(ctx, cscBoxX, cscBoxY, cscBoxW, cscBoxH, 10);
    ctx.clip();
    drawContainedLogo(cscLogoImg, cscBoxX, cscBoxY, cscBoxW, cscBoxH, 5);
    ctx.restore();
  } else {
    ctx.fillStyle = '#072973';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '900 30px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.fillText('CSC', cscBoxX + cscBoxW / 2, cscBoxY + cscBoxH / 2);
  }

  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#ffffff';
  ctx.font = '800 22px "Plus Jakarta Sans", Arial, sans-serif';
  ctx.fillText('CSC DIGITAL SEVA', 158, footerMidY - 2);
  ctx.fillStyle = '#7dd3fc';
  ctx.font = '600 15px "Plus Jakarta Sans", Arial, sans-serif';
  ctx.fillText('COMMON SERVICE CENTRE', 158, footerMidY + 20);

  // White Vertical Separator 1
  ctx.fillStyle = 'rgba(255, 255, 255, 0.5)';
  ctx.fillRect(458, bodyBottom + 24, 3, 58);

  // Footer Center: Fixed Contact Number
  const phoneIconX = 500;
  ctx.fillStyle = '#06b6d4';
  ctx.beginPath();
  ctx.arc(phoneIconX, footerMidY + 2, 20, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(phoneIconX - 7, footerMidY - 5);
  ctx.quadraticCurveTo(phoneIconX - 9, footerMidY + 6, phoneIconX + 7, footerMidY + 10);
  ctx.stroke();

  ctx.fillStyle = '#7dd3fc';
  ctx.font = '700 14px "Plus Jakarta Sans", Arial, sans-serif';
  ctx.fillText('HELPLINE / CONTACT', 534, footerMidY - 7);
  ctx.fillStyle = '#ffffff';
  ctx.font = '800 25px "JetBrains Mono", monospace';
  ctx.fillText(FIXED_ID_CARD_PHONE, 534, footerMidY + 20);

  // White Vertical Separator 2
  ctx.fillStyle = 'rgba(255, 255, 255, 0.5)';
  ctx.fillRect(838, bodyBottom + 24, 3, 58);

  // Footer Right: Rounded Website Display Area with Globe Icon
  const webBoxX = 870;
  const webBoxY = bodyBottom + 24;
  const webBoxW = W - webBoxX - 36;
  const webBoxH = 58;
  drawRoundedRect(ctx, webBoxX, webBoxY, webBoxW, webBoxH, 29);
  ctx.fillStyle = 'rgba(8, 47, 73, 0.78)';
  ctx.fill();
  ctx.strokeStyle = '#22d3ee';
  ctx.lineWidth = 3;
  ctx.stroke();

  // Globe icon inside capsule
  const gCx = webBoxX + 34;
  const gCy = webBoxY + webBoxH / 2;
  ctx.strokeStyle = '#22d3ee';
  ctx.lineWidth = 2.6;
  ctx.beginPath();
  ctx.arc(gCx, gCy, 15, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.ellipse(gCx, gCy, 7, 15, 0, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(gCx - 15, gCy);
  ctx.lineTo(gCx + 15, gCy);
  ctx.stroke();

  ctx.fillStyle = '#ffffff';
  ctx.font = '700 23px "JetBrains Mono", monospace';
  drawTruncatedText(ctx, FIXED_ID_CARD_WEBSITE_DISPLAY, webBoxX + 62, gCy + 8, webBoxW - 82);

  // ============================================================================
  // 3. MIDDLE SECTION — 3-COLUMN DYNAMIC CUSTOMER DETAILS
  // ============================================================================
  const bodyTop = headerH + 26; // 202
  const badgeStatus = resolveCustomerVerificationStatus(
    card.verificationStatus,
    card.mobileOtpVerifiedAt
  );

  // --- LEFT COLUMN: Customer Photograph + Customer ID ---
  const photoX = 36;
  const photoY = bodyTop + 10;
  const photoW = 266;
  const photoH = 352;

  ctx.save();
  drawRoundedRect(ctx, photoX, photoY, photoW, photoH, 24);
  ctx.fillStyle = '#cffafe'; // cyan background
  ctx.fill();
  ctx.lineWidth = 7;
  ctx.strokeStyle = '#0284c7'; // blue border
  ctx.stroke();
  ctx.clip();

  if (photoImg) {
    const scale = Math.max(photoW / photoImg.width, photoH / photoImg.height);
    const drawW = photoImg.width * scale;
    const drawH = photoImg.height * scale;
    const dx = photoX + (photoW - drawW) / 2;
    const dy = photoY + (photoH - drawH) / 2;
    ctx.drawImage(photoImg, dx, dy, drawW, drawH);
  } else {
    ctx.fillStyle = '#ecfeff';
    ctx.fillRect(photoX, photoY, photoW, photoH);
    ctx.fillStyle = '#0369a1';
    ctx.font = '800 88px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(getInitials(card.fullName), photoX + photoW / 2, photoY + photoH / 2);
  }
  ctx.restore();

  // Inner subtle cyan highlight rim inside photo frame
  ctx.save();
  drawRoundedRect(ctx, photoX + 4, photoY + 4, photoW - 8, photoH - 8, 20);
  ctx.strokeStyle = 'rgba(34, 211, 238, 0.75)';
  ctx.lineWidth = 2.5;
  ctx.stroke();
  ctx.restore();

  // Customer ID box below photo
  const idTagY = photoY + photoH + 18;
  drawRoundedRect(ctx, photoX, idTagY, photoW, 74, 12);
  ctx.fillStyle = '#f0f9ff';
  ctx.fill();
  ctx.strokeStyle = '#06b6d4';
  ctx.lineWidth = 2.5;
  ctx.stroke();

  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#0284c7';
  ctx.font = '700 16px "Plus Jakarta Sans", Arial, sans-serif';
  ctx.fillText('CUSTOMER ID NO.', photoX + photoW / 2, idTagY + 25);
  ctx.fillStyle = '#031542';
  ctx.font = '800 22px "JetBrains Mono", monospace';
  drawTruncatedText(ctx, card.customerId || '—', photoX + photoW / 2, idTagY + 57, photoW - 18);

  // --- RIGHT COLUMN: QR Code with centered Logo + Verification Badge ---
  const qrColW = 308;
  const qrBoxSize = 296;
  const qrX = W - 36 - qrColW + (qrColW - qrBoxSize) / 2;
  const qrY = bodyTop + 10;

  ctx.save();
  drawRoundedRect(ctx, qrX, qrY, qrBoxSize, qrBoxSize, 22);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.lineWidth = 5;
  ctx.strokeStyle = '#0284c7';
  ctx.stroke();
  ctx.drawImage(qrCanvas, qrX + 12, qrY + 12, qrBoxSize - 24, qrBoxSize - 24);

  // Centered MUN COMPUTER logo overlay (~18% of QR width, keeps Level-H QR 100% scannable)
  const centerBadgeSize = 54;
  const cbX = qrX + (qrBoxSize - centerBadgeSize) / 2;
  const cbY = qrY + (qrBoxSize - centerBadgeSize) / 2;
  drawRoundedRect(ctx, cbX - 4, cbY - 4, centerBadgeSize + 8, centerBadgeSize + 8, 12);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = '#06b6d4';
  ctx.stroke();
  if (qrCenterLogoImg) {
    ctx.save();
    drawRoundedRect(ctx, cbX, cbY, centerBadgeSize, centerBadgeSize, 8);
    ctx.clip();
    ctx.drawImage(qrCenterLogoImg, cbX, cbY, centerBadgeSize, centerBadgeSize);
    ctx.restore();
  }
  ctx.restore();

  // Verification Badge directly below QR Code
  const badgeY = qrY + qrBoxSize + 18;
  const badgeH = 54;
  const badgeColors =
    badgeStatus === 'Verified'
      ? { bg: '#059669', border: '#047857', text: '#ffffff' }
      : badgeStatus === 'Pending Verification'
        ? { bg: '#d97706', border: '#b45309', text: '#ffffff' }
        : { bg: '#dc2626', border: '#b91c1c', text: '#ffffff' };

  drawRoundedRect(ctx, qrX, badgeY, qrBoxSize, badgeH, 14);
  ctx.fillStyle = badgeColors.bg;
  ctx.fill();
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = badgeColors.border;
  ctx.stroke();

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = badgeColors.text;
  ctx.font = '800 22px "Plus Jakarta Sans", Arial, sans-serif';
  drawTruncatedText(ctx, badgeStatus, qrX + qrBoxSize / 2, badgeY + badgeH / 2 + 1, qrBoxSize - 20);

  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#0369a1';
  ctx.font = '700 15px "JetBrains Mono", monospace';
  ctx.fillText('SCAN QR TO VERIFY', qrX + qrBoxSize / 2, badgeY + badgeH + 26);

  // --- CENTER COLUMN: 5 Ordered Fields with Circular Blue Icons, Blue Labels, Black Values, Dividers ---
  const infoX = photoX + photoW + 30;
  const infoRight = qrX - 28;
  const infoMaxW = infoRight - infoX;
  const textX = infoX + 58;
  const textMaxW = infoMaxW - 58;

  const formattedMobile = card.mobile ? formatIndianMobile(card.mobile) : '—';
  const addressText = buildCustomerAddressDisplay(card);
  const issuedDate = formatIssuedDateLabel(card.createdAt);

  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';

  interface FieldRowSpec {
    label: string;
    value: string;
    icon: 'user' | 'father' | 'phone' | 'pin' | 'calendar';
    maxLines: number;
    valueFont: string;
    valueColor: string;
    lineH: number;
  }

  const rows: FieldRowSpec[] = [
    {
      label: 'CUSTOMER NAME',
      value: card.fullName || '—',
      icon: 'user',
      maxLines: 2,
      valueFont: '800 30px "Plus Jakarta Sans", Arial, sans-serif',
      valueColor: '#09090b',
      lineH: 34,
    },
    {
      label: 'FATHER NAME',
      value: card.fatherOrHusbandName || '—',
      icon: 'father',
      maxLines: 1,
      valueFont: '700 26px "Plus Jakarta Sans", Arial, sans-serif',
      valueColor: '#09090b',
      lineH: 30,
    },
    {
      label: 'MOBILE NUMBER',
      value: formattedMobile,
      icon: 'phone',
      maxLines: 1,
      valueFont: '700 26px "JetBrains Mono", monospace',
      valueColor: '#09090b',
      lineH: 30,
    },
    {
      label: 'VILLAGE AND ADDRESS',
      value: addressText,
      icon: 'pin',
      maxLines: 2,
      valueFont: '600 23px "Plus Jakarta Sans", Arial, sans-serif',
      valueColor: '#09090b',
      lineH: 28,
    },
    {
      label: 'ISSUED DATE',
      value: issuedDate,
      icon: 'calendar',
      maxLines: 1,
      valueFont: '700 24px "JetBrains Mono", monospace',
      valueColor: '#09090b',
      lineH: 28,
    },
  ];

  // Calculate dynamic row positions cleanly inside available middle band (y = bodyTop + 4 to bodyBottom - 16)
  const measuredRows = rows.map((row) => {
    ctx.font = row.valueFont;
    const lines = splitWrappedLines(ctx, row.value, textMaxW, row.maxLines);
    const height = 26 + lines.length * row.lineH + 14;
    return { ...row, lines, height };
  });

  const availableH = bodyBottom - 18 - (bodyTop + 6);
  const totalContentH = measuredRows.reduce((sum, r) => sum + r.height, 0);
  const extraGap = Math.max(0, Math.floor((availableH - totalContentH) / measuredRows.length));

  let curY = bodyTop + 10;
  measuredRows.forEach((row, index) => {
    const iconCenterY = curY + Math.min(34, row.height / 2 - 4);
    drawCircularFieldIcon(ctx, infoX + 21, iconCenterY, 21, row.icon);

    // Blue label
    ctx.fillStyle = '#0284c7';
    ctx.font = '700 17px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.fillText(row.label, textX, curY + 18);

    // Black value lines
    ctx.fillStyle = row.valueColor;
    ctx.font = row.valueFont;
    row.lines.forEach((line, lineIdx) => {
      const ly = curY + 50 + lineIdx * row.lineH;
      drawTruncatedText(ctx, line, textX, ly, textMaxW);
    });

    curY += row.height + extraGap;

    // Horizontal divider between fields
    if (index < measuredRows.length - 1) {
      ctx.strokeStyle = '#bae6fd';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(infoX, curY - Math.max(6, extraGap / 2) - 4);
      ctx.lineTo(infoRight, curY - Math.max(6, extraGap / 2) - 4);
      ctx.stroke();
    }
  });

  // Outer bright blue & cyan card frame
  ctx.strokeStyle = '#0284c7';
  ctx.lineWidth = 5;
  ctx.strokeRect(2.5, 2.5, W - 5, H - 5);
  ctx.strokeStyle = '#22d3ee';
  ctx.lineWidth = 2;
  ctx.strokeRect(7, 7, W - 14, H - 14);

  return canvas;
}

export async function downloadCustomerPvcCardPng(card: CustomerCardData): Promise<string> {
  const canvas = await renderCustomerIdCardCanvas(card);
  const filename = getCustomerIdCardFilename(card.customerId);
  const blob = await new Promise<Blob | null>((resolve) => {
    if (typeof canvas.toBlob === 'function') {
      canvas.toBlob((b) => resolve(b), 'image/png', 1.0);
    } else {
      resolve(null);
    }
  });
  const link = document.createElement('a');
  if (blob) {
    const objUrl = URL.createObjectURL(blob);
    link.href = objUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(() => URL.revokeObjectURL(objUrl), 1500);
  } else {
    link.href = canvas.toDataURL('image/png', 1.0);
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }
  return filename;
}

export async function renderCustomerIdCardPdfBlob(card: CustomerCardData): Promise<Blob> {
  const canvas = await renderCustomerIdCardCanvas(card);
  const pngDataUrl = canvas.toDataURL('image/png', 1.0);
  const doc = new jsPDF({
    orientation: 'landscape',
    unit: 'mm',
    format: [CR80_WIDTH_MM, CR80_HEIGHT_MM],
    compress: true,
  });
  doc.addImage(pngDataUrl, 'PNG', 0, 0, CR80_WIDTH_MM, CR80_HEIGHT_MM, undefined, 'FAST');
  const blob = doc.output('blob');
  if (!blob || blob.size < 32) {
    throw new Error('Customer ID Card PDF generation failed: empty PDF blob.');
  }
  const head = await blob.slice(0, 5).text();
  if (!head.startsWith('%PDF-')) {
    throw new Error('Customer ID Card PDF generation failed: invalid PDF signature.');
  }
  return blob;
}

export async function downloadCustomerPvcCardPdf(card: CustomerCardData): Promise<string> {
  const filename = getCustomerIdCardPdfFilename(card.customerId);
  const blob = await renderCustomerIdCardPdfBlob(card);
  const objUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(objUrl), 1500);
  return filename;
}

// ============================================================================
// MODULAR ID CARD COMPONENTS
// ============================================================================

export const IdCardHeader: React.FC = () => {
  const [diLogoFailed, setDiLogoFailed] = useState(false);

  return (
    <div
      className="w-full shrink-0 flex items-center justify-between px-[2.3mm] relative"
      style={{
        height: '11.2mm',
        background: 'linear-gradient(100deg, #031542 0%, #072973 52%, #0c3b9e 100%)',
        borderBottom: '0.65mm solid #06b6d4',
        boxShadow: 'inset 0 -0.25mm 0 #0284c7',
        boxSizing: 'border-box',
      }}
    >
      {/* Left: Approved MUN COMPUTER Logo */}
      <div className="flex items-center gap-[1.5mm] min-w-0 flex-1">
        <div
          className="bg-white rounded-[1mm] overflow-hidden flex items-center justify-center shrink-0"
          style={{
            width: '7.4mm',
            height: '7.4mm',
            padding: '0.35mm',
            border: '0.28mm solid #22d3ee',
          }}
        >
          <img
            src={BRAND.logoPath}
            alt={BRAND.name}
            className="w-full h-full object-contain"
          />
        </div>

        {/* White Vertical Separator */}
        <div
          className="shrink-0"
          style={{
            width: '0.25mm',
            height: '7.2mm',
            backgroundColor: 'rgba(255,255,255,0.55)',
          }}
        />

        {/* Brand Name & Card Subtitle */}
        <div className="min-w-0 leading-none">
          <div
            className="font-extrabold tracking-tight text-white truncate"
            style={{ fontSize: '3.55mm', lineHeight: 1.05 }}
          >
            {BRAND.name}
          </div>
          <div
            className="font-bold uppercase tracking-wider truncate"
            style={{
              fontSize: '1.42mm',
              marginTop: '0.45mm',
              lineHeight: 1,
              color: '#7dd3fc',
            }}
          >
            CUSTOMER IDENTITY CARD
          </div>
        </div>
      </div>

      {/* White Vertical Separator */}
      <div
        className="shrink-0 mx-[1.4mm]"
        style={{
          width: '0.25mm',
          height: '7.2mm',
          backgroundColor: 'rgba(255,255,255,0.55)',
        }}
      />

      {/* Right: Official Digital India Logo inside clean white rounded container */}
      <div className="flex items-center gap-[1.1mm] shrink-0" style={{ width: '18.2mm' }}>
        <div
          className="bg-white rounded-[0.9mm] flex items-center justify-center shrink-0 overflow-hidden"
          style={{
            width: '5.8mm',
            height: '4.6mm',
            padding: '0.28mm',
            border: '0.22mm solid #38bdf8',
          }}
        >
          {!diLogoFailed ? (
            <img
              src={BRAND.digitalIndiaLogoPath}
              alt="Digital India"
              onError={() => setDiLogoFailed(true)}
              className="w-full h-full object-contain"
            />
          ) : (
            <svg viewBox="0 0 24 24" className="w-[3.4mm] h-[3.4mm]" aria-hidden="true">
              <path
                d="M4 15.5a10 10 0 0 1 16 0"
                fill="none"
                stroke="#fb923c"
                strokeWidth="2.3"
                strokeLinecap="round"
              />
              <path
                d="M6.8 17.5a6.8 6.8 0 0 1 10.4 0"
                fill="none"
                stroke="#031542"
                strokeWidth="2.3"
                strokeLinecap="round"
              />
              <path
                d="M9.6 19.5a3.5 3.5 0 0 1 4.8 0"
                fill="none"
                stroke="#16a34a"
                strokeWidth="2.3"
                strokeLinecap="round"
              />
            </svg>
          )}
        </div>
        <div className="leading-none min-w-0">
          <div className="font-extrabold whitespace-nowrap" style={{ fontSize: '1.6mm', lineHeight: 1.05 }}>
            <span className="text-white">Digital </span>
            <span style={{ color: '#22d3ee' }}>India</span>
          </div>
          <div
            className="font-semibold whitespace-nowrap"
            style={{ fontSize: '1.0mm', color: '#bae6fd', marginTop: '0.28mm', lineHeight: 1 }}
          >
            Power To Empower
          </div>
        </div>
      </div>
    </div>
  );
};

export const IdCardPhotoColumn: React.FC<{
  card: CustomerCardData;
  activePhotoSrc: string;
}> = ({ card, activePhotoSrc }) => {
  const [photoFailed, setPhotoFailed] = useState(false);

  useEffect(() => {
    setPhotoFailed(false);
  }, [activePhotoSrc, card.photoUrl, card.photoFallbackDataUrl]);

  return (
    <div className="flex flex-col items-center justify-between shrink-0" style={{ width: '16.8mm' }}>
      <div
        className="w-full rounded-[1.5mm] overflow-hidden flex items-center justify-center shrink-0"
        style={{
          width: '16.6mm',
          height: '22.0mm',
          backgroundColor: '#cffafe',
          border: '0.48mm solid #0284c7',
          boxShadow: 'inset 0 0 0 0.2mm rgba(34, 211, 238, 0.7)',
          boxSizing: 'border-box',
        }}
      >
        {activePhotoSrc && !photoFailed ? (
          activePhotoSrc.startsWith('data:') ||
          activePhotoSrc.startsWith('blob:') ||
          activePhotoSrc.startsWith('/') ? (
            <img
              src={activePhotoSrc}
              alt={card.fullName}
              crossOrigin="anonymous"
              referrerPolicy="no-referrer"
              decoding="async"
              onError={() => setPhotoFailed(true)}
              className="w-full h-full object-cover object-center block"
            />
          ) : (
            <img
              src={activePhotoSrc}
              alt={card.fullName}
              referrerPolicy="no-referrer"
              decoding="async"
              onError={() => setPhotoFailed(true)}
              className="w-full h-full object-cover object-center block"
            />
          )
        ) : (
          <div
            className="w-full h-full flex flex-col items-center justify-center p-[0.6mm] overflow-hidden"
            style={{ backgroundColor: '#ecfeff', color: '#0369a1' }}
          >
            <User className="h-4 w-4 opacity-80 shrink-0" />
            <span className="font-bold mt-0.5 leading-none truncate max-w-full" style={{ fontSize: '2.1mm' }}>
              {getInitials(card.fullName)}
            </span>
          </div>
        )}
      </div>

      <div
        className="w-full rounded-[0.8mm] px-[0.7mm] py-[0.55mm] text-center shrink-0"
        style={{
          backgroundColor: '#f0f9ff',
          border: '0.22mm solid #06b6d4',
          boxSizing: 'border-box',
        }}
      >
        <div
          className="font-bold uppercase leading-none"
          style={{ fontSize: '1.05mm', color: '#0284c7' }}
        >
          Customer ID No.
        </div>
        <div
          className="font-mono font-extrabold truncate tabular-nums leading-tight"
          style={{ fontSize: '1.36mm', color: '#031542', marginTop: '0.28mm' }}
        >
          {card.customerId || '—'}
        </div>
      </div>
    </div>
  );
};

export const IdCardDetailsColumn: React.FC<{ card: CustomerCardData }> = ({ card }) => {
  const formattedMobile = card.mobile ? formatIndianMobile(card.mobile) : '—';
  const addressText = buildCustomerAddressDisplay(card);
  const issuedDate = formatIssuedDateLabel(card.createdAt);

  const fieldRows: Array<{
    label: string;
    value: string;
    icon: React.ReactNode;
    multiline?: boolean;
    mono?: boolean;
    bold?: boolean;
  }> = [
    {
      label: 'Customer Name',
      value: card.fullName || '—',
      icon: <User className="w-[1.6mm] h-[1.6mm] text-white" strokeWidth={2.5} />,
      multiline: true,
      bold: true,
    },
    {
      label: 'Father Name',
      value: card.fatherOrHusbandName || '—',
      icon: <Users className="w-[1.6mm] h-[1.6mm] text-white" strokeWidth={2.4} />,
    },
    {
      label: 'Mobile Number',
      value: formattedMobile,
      icon: <Phone className="w-[1.5mm] h-[1.5mm] text-white" strokeWidth={2.5} />,
      mono: true,
    },
    {
      label: 'Village and Address',
      value: addressText,
      icon: <MapPin className="w-[1.6mm] h-[1.6mm] text-white" strokeWidth={2.5} />,
      multiline: true,
    },
    {
      label: 'Issued Date',
      value: issuedDate,
      icon: <Calendar className="w-[1.5mm] h-[1.5mm] text-white" strokeWidth={2.4} />,
      mono: true,
    },
  ];

  return (
    <div className="flex-1 min-w-0 flex flex-col justify-between overflow-hidden py-[0.15mm]">
      {fieldRows.map((row, idx) => (
        <div
          key={row.label}
          className="flex items-start gap-[1.25mm] min-w-0"
          style={{
            paddingBottom: idx < fieldRows.length - 1 ? '0.62mm' : '0',
            borderBottom: idx < fieldRows.length - 1 ? '0.18mm solid #bae6fd' : 'none',
          }}
        >
          <div
            className="rounded-full flex items-center justify-center shrink-0 mt-[0.2mm]"
            style={{
              width: '2.7mm',
              height: '2.7mm',
              backgroundColor: '#0284c7',
            }}
          >
            {row.icon}
          </div>
          <div className="flex-1 min-w-0 leading-none">
            <div
              className="font-bold uppercase tracking-wider truncate"
              style={{ fontSize: '1.15mm', color: '#0284c7', lineHeight: 1.05 }}
            >
              {row.label}
            </div>
            <div
              className={`${row.mono ? 'font-mono tabular-nums' : ''} ${
                row.bold ? 'font-extrabold' : 'font-bold'
              } ${row.multiline ? 'line-clamp-2 break-words' : 'truncate'}`}
              style={{
                fontSize: row.bold ? '1.98mm' : row.multiline ? '1.52mm' : '1.68mm',
                color: '#09090b',
                lineHeight: 1.15,
                marginTop: '0.24mm',
              }}
            >
              {row.value}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
};

export const IdCardVerificationBadge: React.FC<{
  status: IdVerificationBadgeLabel;
}> = ({ status }) => {
  const palette =
    status === 'Verified'
      ? { bg: '#059669', border: '#047857', icon: <CheckCircle2 className="w-[1.8mm] h-[1.8mm] text-white shrink-0" /> }
      : status === 'Pending Verification'
        ? { bg: '#d97706', border: '#b45309', icon: <Clock className="w-[1.8mm] h-[1.8mm] text-white shrink-0" /> }
        : { bg: '#dc2626', border: '#b91c1c', icon: <AlertCircle className="w-[1.8mm] h-[1.8mm] text-white shrink-0" /> };

  return (
    <div
      className="w-full rounded-[0.9mm] px-[0.8mm] py-[0.65mm] flex items-center justify-center gap-[0.7mm]"
      style={{
        backgroundColor: palette.bg,
        border: `0.22mm solid ${palette.border}`,
        boxSizing: 'border-box',
      }}
    >
      {palette.icon}
      <span
        className="font-extrabold text-white truncate leading-none"
        style={{ fontSize: status === 'Pending Verification' ? '1.28mm' : '1.48mm' }}
      >
        {status}
      </span>
    </div>
  );
};

export const IdCardQrAndVerificationColumn: React.FC<{
  card: CustomerCardData;
  qrDataUrl: string;
}> = ({ card, qrDataUrl }) => {
  const badgeStatus = resolveCustomerVerificationStatus(
    card.verificationStatus,
    card.mobileOtpVerifiedAt
  );

  return (
    <div className="flex flex-col items-center justify-between shrink-0" style={{ width: '18.6mm' }}>
      <div
        className="relative bg-white rounded-[1.4mm] p-[0.65mm] flex items-center justify-center shrink-0"
        style={{
          width: '18.4mm',
          height: '18.4mm',
          border: '0.4mm solid #0284c7',
          boxSizing: 'border-box',
        }}
      >
        {qrDataUrl ? (
          <img
            src={qrDataUrl}
            alt={`QR ${card.customerId}`}
            className="w-full h-full object-contain"
            style={{ imageRendering: 'pixelated' }}
          />
        ) : (
          <div className="text-[1.4mm] font-mono text-neutral-400">QR</div>
        )}

        {/* Centered MUN COMPUTER Orbit Emblem inside QR (safe <= 18% overlay with Level-H ECC) */}
        <div
          className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 bg-white rounded-[0.65mm] p-[0.25mm] flex items-center justify-center overflow-hidden"
          style={{
            width: '3.5mm',
            height: '3.5mm',
            border: '0.22mm solid #06b6d4',
          }}
        >
          <img
            src={QR_CENTER_LOGO_PATH}
            alt="MUN"
            className="w-full h-full object-cover"
          />
        </div>
      </div>

      <IdCardVerificationBadge status={badgeStatus} />

      <div
        className="font-mono font-bold uppercase text-center leading-none whitespace-nowrap"
        style={{ fontSize: '1.1mm', color: '#0369a1' }}
      >
        Scan QR to Verify
      </div>
    </div>
  );
};

export const IdCardFooter: React.FC = () => {
  const [cscLogoFailed, setCscLogoFailed] = useState(false);

  return (
    <div
      className="w-full shrink-0 flex items-center justify-between px-[2.3mm]"
      style={{
        height: '6.3mm',
        background: 'linear-gradient(100deg, #031542 0%, #072973 50%, #0c3b9e 100%)',
        borderTop: '0.6mm solid #06b6d4',
        boxShadow: 'inset 0 0.2mm 0 #0284c7',
        boxSizing: 'border-box',
      }}
    >
      {/* Left: Official CSC Digital Seva Logo inside clean white rounded container */}
      <div className="flex items-center gap-[1.1mm] shrink-0">
        <div
          className="bg-white rounded-[0.65mm] overflow-hidden flex items-center justify-center shrink-0"
          style={{
            width: '7.0mm',
            height: '4.1mm',
            padding: '0.25mm',
            border: '0.2mm solid #22d3ee',
          }}
        >
          {!cscLogoFailed ? (
            <img
              src={BRAND.cscLogoPath}
              alt="CSC Digital Seva"
              onError={() => setCscLogoFailed(true)}
              className="w-full h-full object-contain"
            />
          ) : (
            <span
              className="font-black leading-none"
              style={{ color: '#072973', fontSize: '1.85mm' }}
            >
              CSC
            </span>
          )}
        </div>
        <div className="leading-none">
          <div className="font-extrabold text-white whitespace-nowrap" style={{ fontSize: '1.4mm', lineHeight: 1.05 }}>
            CSC DIGITAL SEVA
          </div>
          <div className="font-semibold whitespace-nowrap" style={{ fontSize: '0.98mm', color: '#7dd3fc', lineHeight: 1 }}>
            COMMON SERVICE CENTRE
          </div>
        </div>
      </div>

    {/* White Vertical Separator */}
    <div
      className="shrink-0"
      style={{
        width: '0.22mm',
        height: '3.6mm',
        backgroundColor: 'rgba(255,255,255,0.5)',
      }}
    />

    {/* Center: Fixed MUN COMPUTER Contact Number */}
    <div className="flex items-center gap-[0.9mm] shrink-0">
      <div
        className="rounded-full flex items-center justify-center shrink-0"
        style={{
          width: '2.6mm',
          height: '2.6mm',
          backgroundColor: '#06b6d4',
        }}
      >
        <Phone className="w-[1.45mm] h-[1.45mm] text-white" strokeWidth={2.5} />
      </div>
      <span
        className="font-mono font-extrabold text-white whitespace-nowrap tabular-nums"
        style={{ fontSize: '1.6mm', lineHeight: 1 }}
      >
        {FIXED_ID_CARD_PHONE}
      </span>
    </div>

    {/* White Vertical Separator */}
    <div
      className="shrink-0"
      style={{
        width: '0.22mm',
        height: '3.6mm',
        backgroundColor: 'rgba(255,255,255,0.5)',
      }}
    />

    {/* Right: Rounded Website Display Area with Globe Icon */}
    <div
      className="flex items-center gap-[0.8mm] rounded-full px-[1.5mm] py-[0.48mm] shrink-0"
      style={{
        backgroundColor: 'rgba(8, 47, 73, 0.78)',
        border: '0.24mm solid #22d3ee',
      }}
    >
      <Globe className="w-[1.75mm] h-[1.75mm] shrink-0" style={{ color: '#22d3ee' }} strokeWidth={2.3} />
      <span
        className="font-mono font-bold text-white whitespace-nowrap"
        style={{ fontSize: '1.45mm', lineHeight: 1 }}
      >
        {FIXED_ID_CARD_WEBSITE_DISPLAY}
      </span>
    </div>
  </div>
  );
};

export const Cr80CardSurface: React.FC<{
  card: CustomerCardData;
  qrDataUrl: string;
  resolvedPhotoSrc?: string | null;
  forPrint?: boolean;
}> = ({ card, qrDataUrl, resolvedPhotoSrc, forPrint = false }) => {
  const activePhotoSrc = resolvedPhotoSrc || card.photoUrl || card.photoFallbackDataUrl || '';

  return (
    <div
      className={`bg-white text-neutral-950 flex flex-col justify-between select-none relative ${
        forPrint ? 'mun-cr80-card-sheet' : 'rounded-lg shadow-md'
      }`}
      style={{
        width: '85.60mm',
        height: '53.98mm',
        boxSizing: 'border-box',
        overflow: 'hidden',
        border: '0.35mm solid #0284c7',
      }}
    >
      {/* Subtle decorative cyan/blue curved background accent */}
      <svg
        viewBox="0 0 856 540"
        className="absolute inset-0 w-full h-full pointer-events-none"
        aria-hidden="true"
      >
        <path
          d="M480,112 C660,165 760,275 856,245 L856,112 Z"
          fill="rgba(6, 182, 212, 0.07)"
        />
        <path
          d="M0,478 C120,400 280,452 365,478 Z"
          fill="rgba(2, 132, 199, 0.06)"
        />
      </svg>

      {/* 1. Fixed Header */}
      <div className="relative z-10">
        <IdCardHeader />
      </div>

      {/* 2. Middle 3-Column Customer Data Section */}
      <div
        className="relative z-10 flex-1 flex items-stretch gap-[2.0mm] px-[2.3mm] py-[1.8mm] min-h-0"
        style={{ boxSizing: 'border-box' }}
      >
        <IdCardPhotoColumn
          card={card}
          activePhotoSrc={activePhotoSrc}
        />
        <IdCardDetailsColumn card={card} />
        <IdCardQrAndVerificationColumn card={card} qrDataUrl={qrDataUrl} />
      </div>

      {/* 3. Fixed Footer */}
      <div className="relative z-10">
        <IdCardFooter />
      </div>
    </div>
  );
};

interface CustomerIdCardPreviewProps {
  card: CustomerCardData;
  onShowToast?: (type: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

export const CustomerIdCardPreview: React.FC<CustomerIdCardPreviewProps> = ({
  card,
  onShowToast,
}) => {
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [resolvedPhotoSrc, setResolvedPhotoSrc] = useState<string | null>(
    card.photoFallbackDataUrl || null
  );
  const [downloadingPng, setDownloadingPng] = useState(false);
  const [downloadingPdf, setDownloadingPdf] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [printMounted, setPrintMounted] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const qrPayload = useMemo(() => buildCustomerQrPayload(card), [card]);
  const badgeStatus = useMemo(
    () => resolveCustomerVerificationStatus(card.verificationStatus, card.mobileOtpVerifiedAt),
    [card.verificationStatus, card.mobileOtpVerifiedAt]
  );

  useEffect(() => {
    let active = true;
    QRCode.toDataURL(qrPayload, {
      width: 280,
      margin: 1,
      errorCorrectionLevel: 'H',
      color: { dark: '#031542', light: '#ffffff' },
    })
      .then((url) => {
        if (active) setQrDataUrl(url);
      })
      .catch((err) => {
        console.error('[CustomerIdCard] QR generation failed:', err);
      });
    return () => {
      active = false;
    };
  }, [qrPayload]);

  useEffect(() => {
    let active = true;
    const rawSrc = card.photoUrl || card.photoFallbackDataUrl || '';
    if (!rawSrc) {
      setResolvedPhotoSrc(null);
      return () => {
        active = false;
      };
    }
    if (rawSrc.startsWith('data:image/')) {
      setResolvedPhotoSrc(rawSrc);
      return () => {
        active = false;
      };
    }
    // Clear any stale previous photo while resolving the updated Firebase Storage photo
    setResolvedPhotoSrc(card.photoFallbackDataUrl || rawSrc);
    resolveCorsSafePhotoDataUrl(rawSrc, card.photoFallbackDataUrl)
      .then((safeSrc) => {
        if (!active) return;
        setResolvedPhotoSrc(safeSrc || card.photoFallbackDataUrl || rawSrc || null);
      })
      .catch(() => {
        if (!active) return;
        setResolvedPhotoSrc(card.photoFallbackDataUrl || rawSrc || null);
      });
    return () => {
      active = false;
    };
  }, [card.customerId, card.photoUrl, card.photoFallbackDataUrl]);

  const cardForRender = useMemo(
    () => ({
      ...card,
      photoUrl: resolvedPhotoSrc || card.photoUrl || card.photoFallbackDataUrl,
    }),
    [card, resolvedPhotoSrc]
  );

  const handleDownloadPng = async () => {
    setActionError(null);
    setDownloadingPng(true);
    try {
      const filename = await downloadCustomerPvcCardPng(cardForRender);
      onShowToast?.(
        'success',
        'PVC Card Downloaded',
        `${filename} exported at print-ready high resolution (${CR80_EXPORT_WIDTH_PX}×${CR80_EXPORT_HEIGHT_PX}px · CR80 ${CR80_WIDTH_MM.toFixed(2)}×${CR80_HEIGHT_MM.toFixed(2)}mm).`
      );
    } catch (err) {
      console.error('[CustomerIdCard] PNG export failed:', err);
      const msg = err instanceof Error ? err.message : 'Unable to export PVC ID card PNG.';
      setActionError(msg);
      onShowToast?.('error', 'Download Failed', msg);
    } finally {
      setDownloadingPng(false);
    }
  };

  const handleDownloadPdf = async () => {
    setActionError(null);
    setDownloadingPdf(true);
    try {
      const filename = await downloadCustomerPvcCardPdf(cardForRender);
      onShowToast?.(
        'success',
        'PDF Card Downloaded',
        `${filename} exported cleanly at exact CR80 dimensions (${CR80_WIDTH_MM.toFixed(2)}×${CR80_HEIGHT_MM.toFixed(2)}mm).`
      );
    } catch (err) {
      console.error('[CustomerIdCard] PDF export failed:', err);
      const msg = err instanceof Error ? err.message : 'Unable to export PVC ID card PDF.';
      setActionError(msg);
      onShowToast?.('error', 'PDF Download Failed', msg);
    } finally {
      setDownloadingPdf(false);
    }
  };

  const handlePrintCr80 = async () => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    setActionError(null);
    setPrinting(true);

    const activeSrc = resolvedPhotoSrc || card.photoUrl || card.photoFallbackDataUrl || '';
    if (activeSrc) {
      await loadImageCorsSafe(activeSrc, card.photoFallbackDataUrl).catch(() => null);
    }

    setPrintMounted(true);

    const styleId = 'mun-cr80-print-style';
    let styleEl = document.getElementById(styleId) as HTMLStyleElement | null;
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = styleId;
      document.head.appendChild(styleEl);
    }
    styleEl.textContent = `@media print { @page { size: A4 portrait; margin: 10mm; } }`;
    document.body.classList.add('mun-printing-cr80');

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      document.body.classList.remove('mun-printing-cr80');
      const existingStyle = document.getElementById(styleId);
      if (existingStyle) existingStyle.remove();
      setPrintMounted(false);
      setPrinting(false);
      window.removeEventListener('afterprint', cleanup);
    };

    window.addEventListener('afterprint', cleanup);
    window.setTimeout(() => {
      window.requestAnimationFrame(() => {
        window.print();
      });
    }, 100);
    window.setTimeout(cleanup, 60_000);
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-xs font-semibold text-neutral-900 dark:text-white flex items-center gap-2">
            <span>Customer PVC Identity Card Preview (CR80 Standard)</span>
            <span
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold ${
                badgeStatus === 'Verified'
                  ? 'bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800'
                  : badgeStatus === 'Pending Verification'
                    ? 'bg-amber-50 text-amber-700 border border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800'
                    : 'bg-red-50 text-red-700 border border-red-200 dark:bg-red-950/50 dark:text-red-300 dark:border-red-800'
              }`}
            >
              {badgeStatus === 'Verified' ? (
                <CheckCircle2 className="h-3 w-3" />
              ) : badgeStatus === 'Pending Verification' ? (
                <Clock className="h-3 w-3" />
              ) : (
                <ShieldAlert className="h-3 w-3" />
              )}
              {badgeStatus}
            </span>
          </div>
          <div className="text-[11px] text-neutral-500 font-mono mt-0.5">
            85.60mm × 53.98mm (3.375in × 2.125in) · {CR80_EXPORT_SCALE}x High-DPI Print Ready
          </div>
        </div>

        <a
          href={qrPayload}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1.5 text-[11px] font-medium text-sky-700 dark:text-sky-400 hover:underline"
        >
          <ExternalLink className="h-3.5 w-3.5" />
          Open QR Verification Page
        </a>
      </div>

      {actionError && (
        <div
          role="alert"
          className="px-3 py-2 text-xs rounded border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300"
        >
          {actionError}
        </div>
      )}

      <div className="p-3 sm:p-5 rounded-lg border border-neutral-200 dark:border-neutral-800 bg-neutral-100/80 dark:bg-neutral-950 flex justify-center overflow-x-auto">
        <div className="shrink-0">
          <Cr80CardSurface
            card={cardForRender}
            qrDataUrl={qrDataUrl}
            resolvedPhotoSrc={resolvedPhotoSrc}
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="primary"
          size="sm"
          loading={downloadingPng}
          onClick={handleDownloadPng}
          className="whitespace-nowrap shrink-0"
          icon={<Download className="h-3.5 w-3.5" />}
        >
          Download PVC Card (PNG)
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          loading={downloadingPdf}
          onClick={handleDownloadPdf}
          className="whitespace-nowrap shrink-0"
          icon={<FileDown className="h-3.5 w-3.5" />}
        >
          Download CR80 PDF
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          loading={printing}
          onClick={handlePrintCr80}
          className="whitespace-nowrap shrink-0"
          icon={<Printer className="h-3.5 w-3.5" />}
        >
          Print PVC Card (CR80 Size)
        </Button>
      </div>

      {printMounted &&
        typeof document !== 'undefined' &&
        createPortal(
          <div id="mun-cr80-print-portal">
            <Cr80CardSurface
              card={cardForRender}
              qrDataUrl={qrDataUrl}
              resolvedPhotoSrc={resolvedPhotoSrc}
              forPrint
            />
          </div>,
          document.body
        )}
    </div>
  );
};
