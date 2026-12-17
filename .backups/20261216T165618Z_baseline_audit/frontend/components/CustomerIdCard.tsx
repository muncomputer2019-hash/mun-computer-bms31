import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import QRCode from 'qrcode';
import { jsPDF } from 'jspdf';
import {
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
  blockMunicipality?: string;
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
    | 'blockMunicipality'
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
  const blockMunicipality = String(card.blockMunicipality || '').trim();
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
  if (blockMunicipality && !hasToken(blockMunicipality)) {
    parts.push(blockMunicipality);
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
    blockMunicipality: customer.blockMunicipality ? String(customer.blockMunicipality).trim() : '',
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

function drawDigitalIndiaLogoVector(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  size: number
) {
  // Crisp transparent Digital India tricolor "i" swirl mark directly on the blue band
  const s = size / 48;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(s, s);

  // Outer Saffron/Orange arc
  ctx.fillStyle = '#F97316';
  ctx.beginPath();
  ctx.moveTo(15.5, 11.5);
  ctx.bezierCurveTo(22.5, 2.5, 38.5, 2.5, 43.2, 14.5);
  ctx.bezierCurveTo(47.2, 24.8, 41.0, 39.2, 27.5, 43.2);
  ctx.bezierCurveTo(22.2, 44.8, 17.5, 44.6, 14.0, 43.4);
  ctx.bezierCurveTo(24.5, 42.8, 35.5, 34.5, 35.8, 22.8);
  ctx.bezierCurveTo(36.0, 12.6, 26.8, 8.2, 15.5, 11.5);
  ctx.closePath();
  ctx.fill();

  // Inner Green arc
  ctx.fillStyle = '#16A34A';
  ctx.beginPath();
  ctx.moveTo(10.5, 19.2);
  ctx.bezierCurveTo(16.8, 11.2, 30.8, 11.6, 33.4, 21.8);
  ctx.bezierCurveTo(35.8, 31.2, 27.6, 42.4, 14.8, 43.6);
  ctx.bezierCurveTo(12.8, 43.8, 10.6, 43.4, 9.5, 42.6);
  ctx.bezierCurveTo(19.5, 41.2, 27.0, 32.8, 26.2, 24.2);
  ctx.bezierCurveTo(25.4, 16.5, 17.6, 15.0, 10.5, 19.2);
  ctx.closePath();
  ctx.fill();

  // Bright Cyan/Sky "i" curved stem (high contrast on #0B3A9E blue band)
  ctx.fillStyle = '#29C7FF';
  ctx.beginPath();
  ctx.moveTo(10.8, 23.0);
  ctx.lineTo(17.2, 23.0);
  ctx.bezierCurveTo(14.5, 30.2, 13.0, 36.2, 14.2, 42.8);
  ctx.bezierCurveTo(10.4, 43.4, 7.2, 41.2, 6.8, 36.8);
  ctx.bezierCurveTo(6.4, 32.0, 8.2, 27.0, 10.8, 23.0);
  ctx.closePath();
  ctx.fill();

  // 3 Wi-Fi signal arcs above the "i" stem
  ctx.strokeStyle = '#38BDF8';
  ctx.lineCap = 'round';
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  ctx.arc(13.8, 22.8, 4.4, Math.PI * 1.18, Math.PI * 1.82);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(13.8, 22.8, 7.6, Math.PI * 1.16, Math.PI * 1.84);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(13.8, 22.8, 10.8, Math.PI * 1.14, Math.PI * 1.86);
  ctx.stroke();

  ctx.restore();
}

function drawFittedSingleLineText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
  weight: string,
  startSizePx: number,
  minSizePx: number,
  family: string,
  align: CanvasTextAlign = 'left'
) {
  let size = startSizePx;
  ctx.font = `${weight} ${size}px ${family}`;
  while (size > minSizePx && ctx.measureText(text).width > maxWidth) {
    size -= 0.8;
    ctx.font = `${weight} ${size}px ${family}`;
  }
  ctx.textAlign = align;
  drawTruncatedText(ctx, text, x, y, maxWidth);
}

function drawCircularFieldIcon(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  kind: 'user' | 'father' | 'phone' | 'pin' | 'calendar'
) {
  ctx.save();
  ctx.fillStyle = '#1E88E5';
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
    ctx.moveTo(cx - r * 0.34, cy - r * 0.34);
    ctx.quadraticCurveTo(cx - r * 0.44, cy + r * 0.22, cx + r * 0.36, cy + r * 0.36);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx - r * 0.24, cy - r * 0.26, r * 0.12, 0, Math.PI * 2);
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

  const W = CR80_EXPORT_WIDTH_PX; // 1370 (85.60mm * 16)
  const H = CR80_EXPORT_HEIGHT_PX; // 864 (53.98mm * 16)
  const MM = 16;

  // Clip entire PVC card to 2.5mm rounded corners
  ctx.save();
  drawRoundedRect(ctx, 0, 0, W, H, 2.5 * MM);
  ctx.clip();

  // White fading smoothly into very pale blue (#E8F6FF)
  const bgGrad = ctx.createLinearGradient(0, 0, W, H);
  bgGrad.addColorStop(0, '#ffffff');
  bgGrad.addColorStop(0.55, '#f4faff');
  bgGrad.addColorStop(1, '#E8F6FF');
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, W, H);

  // Soft light-blue curved waves (top-right and bottom-left)
  ctx.save();
  ctx.fillStyle = 'rgba(186, 230, 253, 0.38)';
  ctx.beginPath();
  ctx.moveTo(W * 0.42, 166);
  ctx.bezierCurveTo(W * 0.62, 235, W * 0.80, 395, W, 370);
  ctx.lineTo(W, 166);
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = 'rgba(186, 230, 253, 0.42)';
  ctx.beginPath();
  ctx.moveTo(0, H - 110);
  ctx.lineTo(0, H - 190);
  ctx.bezierCurveTo(210, H - 225, 430, H - 155, 760, H - 110);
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

  // Load header logo, CSC logo, QR center orbit logo, customer photo, and royal-blue Level-H QR canvas
  const qrCanvas = document.createElement('canvas');
  const [headerLogoImg, cscLogoImg, qrCenterLogoImg, photoImg] = await Promise.all([
    loadImageCorsSafe(BRAND.logoPath),
    loadImageCorsSafe(BRAND.cscLogoPath),
    loadImageCorsSafe(QR_CENTER_LOGO_PATH),
    card.photoUrl || card.photoFallbackDataUrl
      ? loadImageCorsSafe(card.photoUrl || '', card.photoFallbackDataUrl)
      : Promise.resolve(null),
    QRCode.toCanvas(qrCanvas, buildCustomerQrPayload(card), {
      width: 312,
      margin: 1,
      errorCorrectionLevel: 'H',
      color: { dark: '#0B3A9E', light: '#ffffff' },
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
  // 1. FIXED HEADER (height 10.4mm / 166px)
  // ============================================================================
  const headerH = 166;
  const headerAccentH = 10;
  const headerBlueH = headerH - headerAccentH;
  const headerGrad = ctx.createLinearGradient(0, 0, W, headerBlueH);
  headerGrad.addColorStop(0, '#0B3A9E');
  headerGrad.addColorStop(0.55, '#123FA8');
  headerGrad.addColorStop(1, '#0B3A9E');
  ctx.fillStyle = headerGrad;
  ctx.fillRect(0, 0, W, headerBlueH);

  // Cyan #19C3F0 accent line along bottom edge of header
  ctx.fillStyle = '#19C3F0';
  ctx.fillRect(0, headerBlueH, W, headerAccentH);

  // Header Left: Bigger white rounded logo box (11.5 x 8.6 mm = 184 x 138 px) with cyan border
  const hLogoW = Math.round(11.5 * MM); // 184
  const hLogoH = Math.round(8.6 * MM); // 138
  const hLogoX = 32;
  const hLogoY = Math.round((headerBlueH - hLogoH) / 2) + 2;
  ctx.save();
  drawRoundedRect(ctx, hLogoX, hLogoY, hLogoW, hLogoH, 20);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.lineWidth = 4.5;
  ctx.strokeStyle = '#19C3F0';
  ctx.stroke();
  ctx.clip();
  if (headerLogoImg) {
    drawContainedLogo(headerLogoImg, hLogoX, hLogoY, hLogoW, hLogoH, 6);
  } else {
    ctx.fillStyle = '#0B3A9E';
    ctx.font = '800 52px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('MC', hLogoX + hLogoW / 2, hLogoY + hLogoH / 2);
  }
  ctx.restore();

  // Thin white vertical divider after left logo
  const headerDivX = hLogoX + hLogoW + 24;
  ctx.fillStyle = 'rgba(255, 255, 255, 0.9)';
  ctx.fillRect(headerDivX, 24, 4, headerBlueH - 42);

  // Header Right: Digital India vector logo directly on blue band (~4.8mm width) + white text (NO white box, NO second divider)
  const diLogoW = Math.round(4.9 * MM); // 78
  const diRightPad = 32;
  const diBlockW = 304;
  const diX = W - diRightPad - diBlockW;
  drawDigitalIndiaLogoVector(ctx, diX, 36, diLogoW);

  const diTextX = diX + diLogoW + 12;
  ctx.save();
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#ffffff';
  ctx.font = 'italic 800 36px "Plus Jakarta Sans", Arial, sans-serif'; // ~2.25mm
  const diLabel = 'Digital India';
  ctx.fillText(diLabel, diTextX, 74);
  const diTextW = ctx.measureText(diLabel).width;
  ctx.fillRect(diTextX, 81, diTextW, 2.2);

  ctx.fillStyle = 'rgba(255, 255, 255, 0.96)';
  ctx.font = 'italic 600 22px "Plus Jakarta Sans", Arial, sans-serif'; // ~1.38mm
  ctx.fillText('Power To Empower', diTextX, 109);
  ctx.restore();

  // Header Centre: MUN COMPUTER (~4.75mm) + CUSTOMER IDENTITY CARD (bold WHITE uppercase)
  const centerLeft = headerDivX + 20;
  const centerRight = diX - 20;
  const centerMidX = Math.round((centerLeft + centerRight) / 2);
  const centerMaxW = centerRight - centerLeft;

  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#ffffff';
  drawFittedSingleLineText(
    ctx,
    BRAND.name.toUpperCase(),
    centerMidX,
    74,
    centerMaxW,
    '800',
    76,
    54,
    '"Plus Jakarta Sans", Arial, sans-serif',
    'center'
  );

  ctx.fillStyle = '#ffffff';
  drawFittedSingleLineText(
    ctx,
    'CUSTOMER IDENTITY CARD',
    centerMidX,
    132,
    centerMaxW,
    '800',
    52,
    40,
    '"Plus Jakarta Sans", Arial, sans-serif',
    'center'
  );

  // ============================================================================
  // 2. FIXED FOOTER (height 6.9mm / 110px)
  // ============================================================================
  const footerH = 110;
  const bodyBottom = H - footerH;
  const footerAccentH = 9;
  const footerBlueY = bodyBottom + footerAccentH;
  const footerBlueH = footerH - footerAccentH;

  // Cyan #19C3F0 accent line on top of footer
  ctx.fillStyle = '#19C3F0';
  ctx.fillRect(0, bodyBottom, W, footerAccentH);

  const footerGrad = ctx.createLinearGradient(0, footerBlueY, W, H);
  footerGrad.addColorStop(0, '#0B3A9E');
  footerGrad.addColorStop(0.55, '#123FA8');
  footerGrad.addColorStop(1, '#0B3A9E');
  ctx.fillStyle = footerGrad;
  ctx.fillRect(0, footerBlueY, W, footerBlueH);

  const footerMidY = footerBlueY + footerBlueH / 2;

  // Footer Left: CSC logo in white rounded box (7.3 x 5.1 mm = 117 x 82 px) + COMMON SERVICE CENTER
  const cscBoxX = 32;
  const cscBoxW = Math.round(7.3 * MM); // 117
  const cscBoxH = Math.round(5.1 * MM); // 82
  const cscBoxY = Math.round(footerMidY - cscBoxH / 2);
  drawRoundedRect(ctx, cscBoxX, cscBoxY, cscBoxW, cscBoxH, 14);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.strokeStyle = '#19C3F0';
  ctx.lineWidth = 3.5;
  ctx.stroke();

  if (cscLogoImg) {
    ctx.save();
    drawRoundedRect(ctx, cscBoxX, cscBoxY, cscBoxW, cscBoxH, 14);
    ctx.clip();
    drawContainedLogo(cscLogoImg, cscBoxX, cscBoxY, cscBoxW, cscBoxH, 4);
    ctx.restore();
  } else {
    ctx.fillStyle = '#0B3A9E';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '900 32px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.fillText('CSC', cscBoxX + cscBoxW / 2, cscBoxY + cscBoxH / 2);
  }

  const cscTextX = cscBoxX + cscBoxW + 12;
  const footerDiv1X = 492;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#ffffff';
  if ('letterSpacing' in ctx) {
    (ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = '-0.4px';
  }
  drawFittedSingleLineText(
    ctx,
    'COMMON SERVICE CENTER',
    cscTextX,
    footerMidY + 1,
    footerDiv1X - cscTextX - 16,
    '800',
    28,
    18,
    '"Plus Jakarta Sans", Arial, sans-serif',
    'left'
  );
  if ('letterSpacing' in ctx) {
    (ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = '0px';
  }

  // White Vertical Divider 1
  ctx.fillStyle = 'rgba(255, 255, 255, 0.9)';
  ctx.fillRect(footerDiv1X, footerBlueY + 14, 4, footerBlueH - 28);

  // Footer Center: Cyan circular phone icon (3.1mm = 50px) + HELPLINE / CONTACT + Plus Jakarta Sans bold phone
  const webBoxW = Math.round(29.0 * MM); // 464
  const webBoxH = Math.round(4.3 * MM); // 69
  const webBoxX = W - 32 - webBoxW;
  const webBoxY = Math.round(footerMidY - webBoxH / 2);
  const footerDiv2X = webBoxX - 24;

  const phoneR = Math.round((3.1 * MM) / 2); // 25px
  const phoneIconX = footerDiv1X + 20 + phoneR;
  ctx.fillStyle = '#19C3F0';
  ctx.beginPath();
  ctx.arc(phoneIconX, footerMidY, phoneR, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 3.6;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(phoneIconX - 9, footerMidY - 8);
  ctx.quadraticCurveTo(phoneIconX - 11, footerMidY + 8, phoneIconX + 9, footerMidY + 11);
  ctx.stroke();

  const helplineX = phoneIconX + phoneR + 12;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#ffffff';
  ctx.font = '600 18px "Plus Jakarta Sans", Arial, sans-serif'; // ~1.15mm
  ctx.fillText('HELPLINE / CONTACT', helplineX, footerMidY - 8);
  drawFittedSingleLineText(
    ctx,
    FIXED_ID_CARD_PHONE,
    helplineX,
    footerMidY + 26,
    footerDiv2X - helplineX - 16,
    '800',
    35, // ~2.2mm (NOT monospace)
    24,
    '"Plus Jakarta Sans", Arial, sans-serif',
    'left'
  );

  // White Vertical Divider 2
  ctx.fillStyle = 'rgba(255, 255, 255, 0.9)';
  ctx.fillRect(footerDiv2X, footerBlueY + 14, 4, footerBlueH - 28);

  // Footer Right: Website pill (29 x 4.3 mm), dark-blue fill, 0.3mm cyan border, globe icon + monospace URL
  drawRoundedRect(ctx, webBoxX, webBoxY, webBoxW, webBoxH, webBoxH / 2);
  ctx.fillStyle = '#062D73';
  ctx.fill();
  ctx.strokeStyle = '#19C3F0';
  ctx.lineWidth = 4.8; // ~0.3mm
  ctx.stroke();

  const gCx = webBoxX + 36;
  const gCy = webBoxY + webBoxH / 2;
  ctx.strokeStyle = '#19C3F0';
  ctx.lineWidth = 2.8;
  ctx.beginPath();
  ctx.arc(gCx, gCy, 18, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.ellipse(gCx, gCy, 8, 18, 0, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(gCx - 18, gCy);
  ctx.lineTo(gCx + 18, gCy);
  ctx.stroke();

  ctx.fillStyle = '#ffffff';
  ctx.textBaseline = 'middle';
  drawFittedSingleLineText(
    ctx,
    FIXED_ID_CARD_WEBSITE_DISPLAY,
    webBoxX + 70,
    gCy + 1,
    webBoxW - 92,
    '700',
    31,
    22,
    '"JetBrains Mono", monospace',
    'left'
  );

  // ============================================================================
  // 3. MIDDLE SECTION — 3-COLUMN DYNAMIC CUSTOMER DETAILS
  // ============================================================================
  const bodyTop = headerH + 28; // ~194
  const badgeStatus = resolveCustomerVerificationStatus(
    card.verificationStatus,
    card.mobileOtpVerifiedAt
  );

  // --- LEFT COLUMN: Photo box (17.0 x 23.1 mm) + Customer ID box (17.0 x 4.7 mm) ---
  const photoX = 34; // ~2.1mm
  const photoY = bodyTop;
  const photoW = Math.round(17.0 * MM); // 272
  const photoH = Math.round(23.1 * MM); // 370

  // Outer cyan line + gap + inner cyan line + #E8F6FF fill
  ctx.save();
  drawRoundedRect(ctx, photoX, photoY, photoW, photoH, 32); // 2mm radius
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.lineWidth = 5;
  ctx.strokeStyle = '#19C3F0';
  ctx.stroke();
  ctx.restore();

  const innerPhotoPad = 8;
  const ipX = photoX + innerPhotoPad;
  const ipY = photoY + innerPhotoPad;
  const ipW = photoW - innerPhotoPad * 2;
  const ipH = photoH - innerPhotoPad * 2;

  ctx.save();
  drawRoundedRect(ctx, ipX, ipY, ipW, ipH, 24);
  ctx.fillStyle = '#E8F6FF';
  ctx.fill();
  ctx.clip();

  if (photoImg) {
    const scale = Math.max(ipW / photoImg.width, ipH / photoImg.height);
    const drawW = photoImg.width * scale;
    const drawH = photoImg.height * scale;
    const dx = ipX + (ipW - drawW) / 2;
    const dy = ipY + (ipH - drawH) / 2;
    ctx.drawImage(photoImg, dx, dy, drawW, drawH);
  } else {
    ctx.fillStyle = '#E8F6FF';
    ctx.fillRect(ipX, ipY, ipW, ipH);
    ctx.fillStyle = '#1E88E5';
    ctx.font = `800 ${Math.round(9.8 * MM)}px "Plus Jakarta Sans", Arial, sans-serif`; // ~157px
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(getInitials(card.fullName), ipX + ipW / 2, ipY + ipH / 2 + 4);
  }
  ctx.restore();

  ctx.save();
  drawRoundedRect(ctx, ipX, ipY, ipW, ipH, 24);
  ctx.strokeStyle = '#19C3F0';
  ctx.lineWidth = 3.5;
  ctx.stroke();
  ctx.restore();

  // Customer ID box below photo (17.0 x 4.7 mm = 272 x 75 px)
  const idTagY = photoY + photoH + 26;
  const idBoxH = Math.round(4.7 * MM); // 75
  drawRoundedRect(ctx, photoX, idTagY, photoW, idBoxH, 16);
  ctx.fillStyle = '#F0F9FF';
  ctx.fill();
  ctx.strokeStyle = '#19C3F0';
  ctx.lineWidth = 4;
  ctx.stroke();

  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#1E88E5';
  ctx.font = `700 ${Math.round(1.45 * MM)}px "Plus Jakarta Sans", Arial, sans-serif`; // ~23px
  ctx.fillText('CUSTOMER ID NO.', photoX + photoW / 2, idTagY + 28);

  ctx.fillStyle = '#0B3A9E';
  drawFittedSingleLineText(
    ctx,
    card.customerId || '—',
    photoX + photoW / 2,
    idTagY + 61,
    photoW - 18,
    '700',
    Math.round(1.9 * MM), // ~30px, auto-fits cleanly for long IDs
    20,
    '"JetBrains Mono", monospace',
    'center'
  );

  // --- RIGHT COLUMN: QR box (19.5 x 19.5 mm) + Status badge (19.5 x 3.8 mm) + Caption ---
  const qrBoxSize = Math.round(19.5 * MM); // 312
  const qrX = W - 34 - qrBoxSize; // ~64.0mm
  const qrY = bodyTop;

  ctx.save();
  drawRoundedRect(ctx, qrX, qrY, qrBoxSize, qrBoxSize, 48); // 3mm radius
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.lineWidth = 6.5;
  ctx.strokeStyle = '#19C3F0';
  ctx.stroke();
  ctx.drawImage(qrCanvas, qrX + 14, qrY + 14, qrBoxSize - 28, qrBoxSize - 28);

  // Centered MUN COMPUTER orbit emblem box (4.6mm = 74px) with cyan border
  const centerBadgeSize = Math.round(4.6 * MM); // 74
  const cbX = qrX + (qrBoxSize - centerBadgeSize) / 2;
  const cbY = qrY + (qrBoxSize - centerBadgeSize) / 2;
  drawRoundedRect(ctx, cbX - 3, cbY - 3, centerBadgeSize + 6, centerBadgeSize + 6, 14);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.lineWidth = 4;
  ctx.strokeStyle = '#19C3F0';
  ctx.stroke();
  if (qrCenterLogoImg) {
    ctx.save();
    drawRoundedRect(ctx, cbX, cbY, centerBadgeSize, centerBadgeSize, 10);
    ctx.clip();
    ctx.drawImage(qrCenterLogoImg, cbX, cbY, centerBadgeSize, centerBadgeSize);
    ctx.restore();
  }
  ctx.restore();

  // Status badge directly below QR (19.5 x 3.8 mm, radius 1.2 mm)
  const badgeY = qrY + qrBoxSize + 24;
  const badgeH = Math.round(3.8 * MM); // 61
  const badgeColors =
    badgeStatus === 'Verified'
      ? { bg: '#1DB954', border: '#169C46', text: '#ffffff' }
      : badgeStatus === 'Pending Verification'
        ? { bg: '#d97706', border: '#b45309', text: '#ffffff' }
        : { bg: '#dc2626', border: '#b91c1c', text: '#ffffff' };

  drawRoundedRect(ctx, qrX, badgeY, qrBoxSize, badgeH, 19); // 1.2mm radius
  ctx.fillStyle = badgeColors.bg;
  ctx.fill();
  ctx.lineWidth = 3.5;
  ctx.strokeStyle = badgeColors.border;
  ctx.stroke();

  ctx.textBaseline = 'middle';
  ctx.fillStyle = badgeColors.text;
  drawFittedSingleLineText(
    ctx,
    badgeStatus,
    qrX + qrBoxSize / 2,
    badgeY + badgeH / 2 + 1,
    qrBoxSize - 20,
    '800',
    Math.round(2.1 * MM), // 34px
    22,
    '"Plus Jakarta Sans", Arial, sans-serif',
    'center'
  );

  // Caption "SCAN QR TO VERIFY" in blue monospace ~1.3mm, letter-spaced
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#1E88E5';
  ctx.font = `700 ${Math.round(1.3 * MM)}px "JetBrains Mono", monospace`; // ~21px
  const captionText = 'SCAN QR TO VERIFY';
  if ('letterSpacing' in ctx) {
    (ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = '1.2px';
  }
  ctx.fillText(captionText, qrX + qrBoxSize / 2, badgeY + badgeH + 34);
  if ('letterSpacing' in ctx) {
    (ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = '0px';
  }

  // --- CENTER COLUMN: x = 20.9mm to 62.1mm (334px to 994px), 5 rows, pitch ~6.8mm (109px) ---
  const infoX = Math.round(20.9 * MM); // 334
  const infoRight = Math.round(62.1 * MM); // 994
  const iconDiameter = Math.round(3.0 * MM); // 48
  const iconR = iconDiameter / 2; // 24
  const iconCx = infoX + iconR; // 358
  const textX = Math.round(25.0 * MM); // 400
  const textMaxW = infoRight - textX; // 594

  const formattedMobile = card.mobile ? formatIndianMobile(card.mobile) : '—';
  const addressText = buildCustomerAddressDisplay(card);
  const issuedDate = formatIssuedDateLabel(card.createdAt);

  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';

  interface FieldRowSpec {
    label: string;
    value: string;
    icon: 'user' | 'father' | 'phone' | 'pin' | 'calendar';
    autoShrinkName?: boolean;
    maxLines: number;
    tabularNums?: boolean;
  }

  const rows: FieldRowSpec[] = [
    {
      label: 'CUSTOMER NAME',
      value: card.fullName || '—',
      icon: 'user',
      autoShrinkName: true,
      maxLines: 2,
    },
    {
      label: 'FATHER NAME',
      value: card.fatherOrHusbandName || '—',
      icon: 'father',
      maxLines: 1,
    },
    {
      label: 'MOBILE NUMBER',
      value: formattedMobile,
      icon: 'phone',
      maxLines: 1,
      tabularNums: true,
    },
    {
      label: 'VILLAGE AND ADDRESS',
      value: addressText,
      icon: 'pin',
      maxLines: 2,
    },
    {
      label: 'ISSUED DATE',
      value: issuedDate,
      icon: 'calendar',
      maxLines: 1,
      tabularNums: true,
    },
  ];

  const baseValuePx = Math.round(2.1 * MM); // 34px
  const minValuePx = Math.round(1.7 * MM); // 27px
  const labelFont = `700 ${Math.round(1.35 * MM)}px "Plus Jakarta Sans", Arial, sans-serif`; // ~22px
  const sansFamily = '"Plus Jakarta Sans", Arial, sans-serif';
  const rowPitch = Math.round(6.8 * MM); // 109px

  let rowTopY = bodyTop + 4;
  rows.forEach((row, index) => {
    const iconCy = rowTopY + 34;
    drawCircularFieldIcon(ctx, iconCx, iconCy, iconR, row.icon);

    // Blue label
    ctx.fillStyle = '#1E88E5';
    ctx.font = labelFont;
    ctx.fillText(row.label, textX, rowTopY + 19);

    // Value font sizing: same 2.1mm size, auto-shrink down to 1.7mm before wrapping to 2 lines
    let chosenFontPx = baseValuePx;
    ctx.font = `700 ${chosenFontPx}px ${sansFamily}`;
    while (chosenFontPx > minValuePx && ctx.measureText(row.value).width > textMaxW) {
      chosenFontPx -= 0.8;
      ctx.font = `700 ${chosenFontPx}px ${sansFamily}`;
    }

    let lines: string[];
    if (ctx.measureText(row.value).width <= textMaxW || row.maxLines === 1) {
      lines = [row.value];
    } else {
      lines = splitWrappedLines(ctx, row.value, textMaxW, row.maxLines);
    }

    ctx.fillStyle = '#111827';
    ctx.font = `700 ${chosenFontPx}px ${sansFamily}`;
    const lineStep = Math.round(chosenFontPx * 1.15);
    const firstLineY = lines.length > 1 ? rowTopY + 50 : rowTopY + 57;
    lines.forEach((line, lineIdx) => {
      drawTruncatedText(ctx, line, textX, firstLineY + lineIdx * lineStep, textMaxW);
    });

    if (index < rows.length - 1) {
      const divY = rowTopY + rowPitch - 14;
      ctx.strokeStyle = '#BFE6F8';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(infoX, divY);
      ctx.lineTo(infoRight, divY);
      ctx.stroke();
    }

    rowTopY += rowPitch;
  });

  // Outer dark-blue edge (0.35mm = 5.6px) + inner bright cyan line #19C3F0 (0.35mm = 5.6px)
  const frameStroke = 0.35 * MM; // 5.6px
  ctx.lineWidth = frameStroke;
  ctx.strokeStyle = '#0B3A9E';
  drawRoundedRect(
    ctx,
    frameStroke / 2,
    frameStroke / 2,
    W - frameStroke,
    H - frameStroke,
    2.5 * MM - frameStroke / 2
  );
  ctx.stroke();

  ctx.strokeStyle = '#19C3F0';
  drawRoundedRect(
    ctx,
    frameStroke * 1.5,
    frameStroke * 1.5,
    W - frameStroke * 3,
    H - frameStroke * 3,
    2.5 * MM - frameStroke * 1.5
  );
  ctx.stroke();

  ctx.restore(); // End card rounded clip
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

function measureFittedFontSizeMm(
  text: string,
  maxWidthMm: number,
  startMm: number,
  minMm: number,
  weight: string,
  family: string
): { fontSizeMm: number; fitsSingleLine: boolean } {
  const MM = 16;
  const maxWidthPx = maxWidthMm * MM;
  if (typeof document === 'undefined') {
    const approxRatio = family.includes('Mono') ? 0.6 : 0.56;
    let mm = startMm;
    while (mm > minMm && text.length * mm * MM * approxRatio > maxWidthPx) {
      mm = Math.max(minMm, Number((mm - 0.05).toFixed(2)));
    }
    return {
      fontSizeMm: mm,
      fitsSingleLine: text.length * mm * MM * approxRatio <= maxWidthPx,
    };
  }
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return { fontSizeMm: startMm, fitsSingleLine: true };
  }
  let mm = startMm;
  ctx.font = `${weight} ${mm * MM}px ${family}`;
  while (mm > minMm && ctx.measureText(text).width > maxWidthPx) {
    mm = Math.max(minMm, Number((mm - 0.05).toFixed(2)));
    ctx.font = `${weight} ${mm * MM}px ${family}`;
  }
  return {
    fontSizeMm: mm,
    fitsSingleLine: ctx.measureText(text).width <= maxWidthPx,
  };
}

const DigitalIndiaLogoSvg: React.FC<{ className?: string }> = ({ className }) => (
  <svg viewBox="0 0 48 48" className={className} aria-label="Digital India">
    <path
      d="M15.5 11.5 C22.5 2.5 38.5 2.5 43.2 14.5 C47.2 24.8 41.0 39.2 27.5 43.2 C22.2 44.8 17.5 44.6 14.0 43.4 C24.5 42.8 35.5 34.5 35.8 22.8 C36.0 12.6 26.8 8.2 15.5 11.5 Z"
      fill="#F97316"
    />
    <path
      d="M10.5 19.2 C16.8 11.2 30.8 11.6 33.4 21.8 C35.8 31.2 27.6 42.4 14.8 43.6 C12.8 43.8 10.6 43.4 9.5 42.6 C19.5 41.2 27.0 32.8 26.2 24.2 C25.4 16.5 17.6 15.0 10.5 19.2 Z"
      fill="#16A34A"
    />
    <path
      d="M10.8 23.0 L17.2 23.0 C14.5 30.2 13.0 36.2 14.2 42.8 C10.4 43.4 7.2 41.2 6.8 36.8 C6.4 32.0 8.2 27.0 10.8 23.0 Z"
      fill="#29C7FF"
    />
    <path
      d="M10.1 20.4 A4.4 4.4 0 0 1 17.5 20.4"
      fill="none"
      stroke="#38BDF8"
      strokeWidth="2.2"
      strokeLinecap="round"
    />
    <path
      d="M7.1 19.1 A7.6 7.6 0 0 1 20.5 19.1"
      fill="none"
      stroke="#38BDF8"
      strokeWidth="2.2"
      strokeLinecap="round"
    />
    <path
      d="M4.1 17.8 A10.8 10.8 0 0 1 23.5 17.8"
      fill="none"
      stroke="#38BDF8"
      strokeWidth="2.2"
      strokeLinecap="round"
    />
  </svg>
);

export const IdCardHeader: React.FC = () => {
  const brandFit = useMemo(
    () =>
      measureFittedFontSizeMm(
        BRAND.name.toUpperCase(),
        47.0,
        4.75,
        3.5,
        '800',
        '"Plus Jakarta Sans", Arial, sans-serif'
      ),
    []
  );
  const subtitleFit = useMemo(
    () =>
      measureFittedFontSizeMm(
        'CUSTOMER IDENTITY CARD',
        47.0,
        3.25,
        2.5,
        '800',
        '"Plus Jakarta Sans", Arial, sans-serif'
      ),
    []
  );

  return (
    <div
      className="w-full shrink-0 flex items-center justify-between px-[2.0mm] relative"
      style={{
        height: '10.4mm',
        background: 'linear-gradient(95deg, #0B3A9E 0%, #123FA8 55%, #0B3A9E 100%)',
        borderBottom: '0.62mm solid #19C3F0',
        boxSizing: 'border-box',
      }}
    >
      {/* Left: Approved MUN COMPUTER Logo in white rounded box + thin white vertical divider */}
      <div className="flex items-center gap-[1.5mm] shrink-0">
        <div
          className="bg-white rounded-[1.2mm] overflow-hidden flex items-center justify-center shrink-0"
          style={{
            width: '11.5mm',
            height: '8.6mm',
            padding: '0.35mm',
            border: '0.28mm solid #19C3F0',
            boxSizing: 'border-box',
          }}
        >
          <img
            src={BRAND.logoPath}
            alt={BRAND.name}
            className="w-full h-full object-contain"
          />
        </div>

        <div
          className="shrink-0"
          style={{
            width: '0.25mm',
            height: '7.2mm',
            backgroundColor: 'rgba(255,255,255,0.9)',
          }}
        />
      </div>

      {/* Centre: Brand Name & Bold White Subtitle */}
      <div className="flex-1 min-w-0 flex flex-col items-center justify-center text-center leading-none px-[1.0mm]">
        <div
          className="font-extrabold uppercase tracking-tight text-white whitespace-nowrap"
          style={{ fontSize: `${brandFit.fontSizeMm}mm`, lineHeight: 1.0, wordSpacing: '0.45mm' }}
        >
          {BRAND.name}
        </div>
        <div
          className="font-extrabold uppercase text-white whitespace-nowrap"
          style={{
            fontSize: `${subtitleFit.fontSizeMm}mm`,
            marginTop: '0.45mm',
            lineHeight: 1.0,
            letterSpacing: '-0.01em',
            wordSpacing: '0.35mm',
          }}
        >
          CUSTOMER IDENTITY CARD
        </div>
      </div>

      {/* Right: Digital India mark directly on the blue band + white italic text */}
      <div className="flex items-center gap-[0.8mm] shrink-0" style={{ width: '19.0mm' }}>
        <DigitalIndiaLogoSvg className="w-[4.9mm] h-[4.9mm] shrink-0" />
        <div className="leading-none min-w-0">
          <div
            className="font-extrabold italic text-white whitespace-nowrap inline-block"
            style={{
              fontSize: '2.25mm',
              lineHeight: 1.05,
              borderBottom: '0.14mm solid #ffffff',
              paddingBottom: '0.18mm',
            }}
          >
            Digital India
          </div>
          <div
            className="font-semibold italic text-white whitespace-nowrap"
            style={{ fontSize: '1.35mm', marginTop: '0.32mm', lineHeight: 1.05 }}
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

  const idFit = useMemo(
    () =>
      measureFittedFontSizeMm(
        card.customerId || '—',
        15.6,
        1.9,
        1.25,
        '700',
        '"JetBrains Mono", monospace'
      ),
    [card.customerId]
  );

  return (
    <div
      className="flex flex-col items-center justify-start gap-[1.6mm] shrink-0"
      style={{ width: '17.0mm' }}
    >
      {/* Photo Box: 17.0 x 23.1 mm, radius 2mm, double-line cyan border, #E8F6FF fill */}
      <div
        className="w-full rounded-[2mm] flex items-center justify-center shrink-0"
        style={{
          width: '17.0mm',
          height: '23.1mm',
          backgroundColor: '#ffffff',
          border: '0.32mm solid #19C3F0',
          padding: '0.45mm',
          boxSizing: 'border-box',
        }}
      >
        <div
          className="w-full h-full rounded-[1.5mm] overflow-hidden flex items-center justify-center"
          style={{
            backgroundColor: '#E8F6FF',
            border: '0.24mm solid #19C3F0',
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
              className="w-full h-full flex items-center justify-center overflow-hidden select-none"
              style={{ backgroundColor: '#E8F6FF', color: '#1E88E5' }}
            >
              <span
                className="font-extrabold leading-none tracking-tight"
                style={{ fontSize: '9.8mm', color: '#1E88E5' }}
              >
                {getInitials(card.fullName)}
              </span>
            </div>
          )}
        </div>
      </div>

      {/* Customer ID Box: 17.0 x 4.7 mm */}
      <div
        className="w-full rounded-[1mm] px-[0.6mm] flex flex-col items-center justify-center text-center shrink-0"
        style={{
          width: '17.0mm',
          height: '4.7mm',
          backgroundColor: '#F0F9FF',
          border: '0.26mm solid #19C3F0',
          boxSizing: 'border-box',
        }}
      >
        <div
          className="font-bold uppercase leading-none whitespace-nowrap"
          style={{ fontSize: '1.42mm', color: '#1E88E5' }}
        >
          CUSTOMER ID NO.
        </div>
        <div
          className="font-mono font-bold tabular-nums leading-none whitespace-nowrap"
          style={{
            fontSize: `${idFit.fontSizeMm}mm`,
            color: '#0B3A9E',
            marginTop: '0.32mm',
          }}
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

  const nameFit = useMemo(
    () =>
      measureFittedFontSizeMm(
        card.fullName || '—',
        35.6,
        2.1,
        1.7,
        '700',
        '"Plus Jakarta Sans", Arial, sans-serif'
      ),
    [card.fullName]
  );

  const addressFit = useMemo(
    () =>
      measureFittedFontSizeMm(
        addressText || '—',
        35.6,
        2.1,
        1.7,
        '700',
        '"Plus Jakarta Sans", Arial, sans-serif'
      ),
    [addressText]
  );

  const fieldRows: Array<{
    label: string;
    value: string;
    icon: React.ReactNode;
    fontSizeMm: number;
    multiline?: boolean;
    tabular?: boolean;
  }> = [
    {
      label: 'CUSTOMER NAME',
      value: card.fullName || '—',
      icon: <User className="w-[1.65mm] h-[1.65mm] text-white" strokeWidth={2.4} />,
      fontSizeMm: nameFit.fontSizeMm,
      multiline: !nameFit.fitsSingleLine,
    },
    {
      label: 'FATHER NAME',
      value: card.fatherOrHusbandName || '—',
      icon: <Users className="w-[1.65mm] h-[1.65mm] text-white" strokeWidth={2.4} />,
      fontSizeMm: 2.1,
    },
    {
      label: 'MOBILE NUMBER',
      value: formattedMobile,
      icon: <Phone className="w-[1.55mm] h-[1.55mm] text-white" strokeWidth={2.4} />,
      fontSizeMm: 2.1,
      tabular: true,
    },
    {
      label: 'VILLAGE AND ADDRESS',
      value: addressText,
      icon: <MapPin className="w-[1.65mm] h-[1.65mm] text-white" strokeWidth={2.4} />,
      fontSizeMm: addressFit.fontSizeMm,
      multiline: !addressFit.fitsSingleLine,
    },
    {
      label: 'ISSUED DATE',
      value: issuedDate,
      icon: <Calendar className="w-[1.55mm] h-[1.55mm] text-white" strokeWidth={2.4} />,
      fontSizeMm: 2.1,
      tabular: true,
    },
  ];

  return (
    <div
      className="shrink-0 flex flex-col justify-between overflow-hidden"
      style={{ width: '41.2mm' }}
    >
      {fieldRows.map((row, idx) => (
        <div
          key={row.label}
          className="flex items-center gap-[1.1mm] min-w-0"
          style={{
            height: idx < fieldRows.length - 1 ? '6.7mm' : '6.1mm',
            paddingBottom: idx < fieldRows.length - 1 ? '0.45mm' : '0',
            borderBottom: idx < fieldRows.length - 1 ? '0.18mm solid #BFE6F8' : 'none',
            boxSizing: 'border-box',
          }}
        >
          <div
            className="rounded-full flex items-center justify-center shrink-0"
            style={{
              width: '3.0mm',
              height: '3.0mm',
              backgroundColor: '#1E88E5',
            }}
          >
            {row.icon}
          </div>
          <div className="flex-1 min-w-0 leading-none">
            <div
              className="font-bold uppercase tracking-wide truncate"
              style={{ fontSize: '1.35mm', color: '#1E88E5', lineHeight: 1.05, wordSpacing: '0.28mm' }}
            >
              {row.label}
            </div>
            <div
              className={`font-bold ${row.tabular ? 'tabular-nums' : ''} ${
                row.multiline ? 'line-clamp-2 break-words' : 'truncate'
              }`}
              style={{
                fontSize: `${row.fontSizeMm}mm`,
                color: '#111827',
                lineHeight: row.multiline ? 1.1 : 1.15,
                marginTop: '0.28mm',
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
      ? { bg: '#1DB954', border: '#169C46' }
      : status === 'Pending Verification'
        ? { bg: '#d97706', border: '#b45309' }
        : { bg: '#dc2626', border: '#b91c1c' };

  return (
    <div
      className="w-full rounded-[1.2mm] px-[0.8mm] flex items-center justify-center shrink-0"
      style={{
        width: '19.5mm',
        height: '3.8mm',
        backgroundColor: palette.bg,
        border: `0.24mm solid ${palette.border}`,
        boxSizing: 'border-box',
      }}
    >
      <span
        className="font-extrabold text-white truncate leading-none"
        style={{ fontSize: status === 'Pending Verification' ? '1.52mm' : '2.1mm' }}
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
    <div
      className="flex flex-col items-center justify-start gap-[1.5mm] shrink-0"
      style={{ width: '19.5mm' }}
    >
      {/* QR Box: 19.5 x 19.5 mm, radius 3mm, #19C3F0 border */}
      <div
        className="relative bg-white rounded-[3.0mm] p-[0.8mm] flex items-center justify-center shrink-0"
        style={{
          width: '19.5mm',
          height: '19.5mm',
          border: '0.42mm solid #19C3F0',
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

        {/* Centered MUN COMPUTER Orbit Emblem inside QR (~4.6mm box with cyan border) */}
        <div
          className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 bg-white rounded-[0.85mm] p-[0.25mm] flex items-center justify-center overflow-hidden"
          style={{
            width: '4.6mm',
            height: '4.6mm',
            border: '0.26mm solid #19C3F0',
            boxSizing: 'border-box',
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
        style={{ fontSize: '1.3mm', color: '#1E88E5', letterSpacing: '0.06em' }}
      >
        SCAN QR TO VERIFY
      </div>
    </div>
  );
};

export const IdCardFooter: React.FC = () => {
  const [cscLogoFailed, setCscLogoFailed] = useState(false);

  const cscLabelFit = useMemo(
    () =>
      measureFittedFontSizeMm(
        'COMMON SERVICE CENTER',
        18.6,
        1.68,
        1.25,
        '800',
        '"Plus Jakarta Sans", Arial, sans-serif'
      ),
    []
  );

  const helplineFit = useMemo(
    () =>
      measureFittedFontSizeMm(
        FIXED_ID_CARD_PHONE,
        16.4,
        2.08,
        1.6,
        '700',
        '"Plus Jakarta Sans", Arial, sans-serif'
      ),
    []
  );

  return (
    <div
      className="w-full shrink-0 flex items-center justify-between px-[1.5mm]"
      style={{
        height: '6.9mm',
        background: 'linear-gradient(95deg, #0B3A9E 0%, #123FA8 55%, #0B3A9E 100%)',
        borderTop: '0.55mm solid #19C3F0',
        boxSizing: 'border-box',
      }}
    >
      {/* Left: CSC logo in white rounded box (7.3 x 5.1 mm) + COMMON SERVICE CENTER (CSC DIGITAL SEVA label removed) */}
      <div className="flex items-center gap-[0.7mm] shrink-0 overflow-hidden" style={{ width: '27.8mm' }}>
        <div
          className="bg-white rounded-[0.9mm] overflow-hidden flex items-center justify-center shrink-0"
          style={{
            width: '7.3mm',
            height: '5.1mm',
            padding: '0.25mm',
            border: '0.24mm solid #19C3F0',
            boxSizing: 'border-box',
          }}
        >
          {!cscLogoFailed ? (
            <img
              src={BRAND.cscLogoPath}
              alt="CSC Common Service Centre"
              onError={() => setCscLogoFailed(true)}
              className="w-full h-full object-contain"
            />
          ) : (
            <span
              className="font-black leading-none"
              style={{ color: '#0B3A9E', fontSize: '1.9mm' }}
            >
              CSC
            </span>
          )}
        </div>
        <div
          className="font-extrabold uppercase text-white whitespace-nowrap min-w-0"
          style={{
            fontSize: `${cscLabelFit.fontSizeMm}mm`,
            lineHeight: 1.0,
            letterSpacing: '-0.02em',
          }}
        >
          COMMON SERVICE CENTER
        </div>
      </div>

      {/* White Vertical Divider 1 */}
      <div
        className="shrink-0"
        style={{
          width: '0.25mm',
          height: '4.3mm',
          backgroundColor: 'rgba(255,255,255,0.9)',
        }}
      />

      {/* Center: Cyan circular phone icon (3.1mm) + HELPLINE / CONTACT + Plus Jakarta Sans bold phone */}
      <div className="flex items-center gap-[0.75mm] shrink-0 overflow-hidden" style={{ width: '21.6mm' }}>
        <div
          className="rounded-full flex items-center justify-center shrink-0"
          style={{
            width: '3.1mm',
            height: '3.1mm',
            backgroundColor: '#19C3F0',
          }}
        >
          <Phone className="w-[1.8mm] h-[1.8mm] text-white" strokeWidth={2.4} />
        </div>
        <div className="leading-none min-w-0">
          <div
            className="font-semibold uppercase text-white whitespace-nowrap"
            style={{ fontSize: '1.12mm', lineHeight: 1.05 }}
          >
            HELPLINE / CONTACT
          </div>
          <div
            className="font-bold text-white whitespace-nowrap tabular-nums"
            style={{
              fontSize: `${helplineFit.fontSizeMm}mm`,
              lineHeight: 1.05,
              marginTop: '0.22mm',
            }}
          >
            {FIXED_ID_CARD_PHONE}
          </div>
        </div>
      </div>

      {/* White Vertical Divider 2 */}
      <div
        className="shrink-0"
        style={{
          width: '0.25mm',
          height: '4.3mm',
          backgroundColor: 'rgba(255,255,255,0.9)',
        }}
      />

      {/* Right: Website pill (29 x 4.3 mm), dark-blue fill, 0.3mm cyan border */}
      <div
        className="flex items-center justify-center gap-[0.85mm] rounded-full px-[1.2mm] shrink-0"
        style={{
          width: '29.0mm',
          height: '4.3mm',
          backgroundColor: '#062D73',
          border: '0.3mm solid #19C3F0',
          boxSizing: 'border-box',
        }}
      >
        <Globe className="w-[2.2mm] h-[2.2mm] shrink-0" style={{ color: '#19C3F0' }} strokeWidth={2.1} />
        <span
          className="font-mono font-bold text-white whitespace-nowrap leading-none"
          style={{ fontSize: '1.78mm', lineHeight: 1 }}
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
      className={`text-neutral-950 flex flex-col justify-between select-none relative ${
        forPrint ? 'mun-cr80-card-sheet' : 'shadow-md'
      }`}
      style={{
        width: '85.60mm',
        height: '53.98mm',
        boxSizing: 'border-box',
        overflow: 'hidden',
        border: '0.35mm solid #0B3A9E',
        borderRadius: forPrint ? 0 : '2.5mm',
        background: 'linear-gradient(155deg, #ffffff 22%, #f4faff 60%, #E8F6FF 100%)',
      }}
    >
      {/* Inner cyan border overlay (#19C3F0, 0.35mm) */}
      <div
        className="mun-cr80-inner-frame pointer-events-none absolute inset-0 z-20"
        style={{
          border: '0.35mm solid #19C3F0',
          borderRadius: forPrint ? 0 : '2.15mm',
          boxSizing: 'border-box',
        }}
      />

      {/* Soft light-blue decorative waves (top-right and bottom-left) */}
      <svg
        viewBox="0 0 856 540"
        className="absolute inset-0 w-full h-full pointer-events-none"
        aria-hidden="true"
      >
        <path
          d="M360,104 C530,148 685,248 856,232 L856,104 Z"
          fill="rgba(186, 230, 253, 0.38)"
        />
        <path
          d="M0,471 L0,421 C132,398 269,442 475,471 Z"
          fill="rgba(186, 230, 253, 0.42)"
        />
      </svg>

      {/* 1. Fixed Header */}
      <div className="relative z-10">
        <IdCardHeader />
      </div>

      {/* 2. Middle 3-Column Customer Data Section */}
      <div
        className="relative z-10 flex-1 flex items-start min-h-0"
        style={{
          paddingLeft: '2.1mm',
          paddingRight: '2.1mm',
          paddingTop: '1.7mm',
          paddingBottom: '1.4mm',
          gap: '1.8mm',
          boxSizing: 'border-box',
        }}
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
      width: 312,
      margin: 1,
      errorCorrectionLevel: 'H',
      color: { dark: '#0B3A9E', light: '#ffffff' },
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
