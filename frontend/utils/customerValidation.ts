import {
  ALLOWED_CUSTOMER_PHOTO_EXTS as SHARED_PHOTO_EXTS,
  ALLOWED_CUSTOMER_PHOTO_MIMES as SHARED_PHOTO_MIMES,
  isSafeCustomerPhotoUrl,
  MAX_CUSTOMER_PHOTO_BYTES as SHARED_MAX_PHOTO_BYTES,
} from '../../shared/photoPolicy';

export const MAX_CUSTOMER_PHOTO_BYTES = SHARED_MAX_PHOTO_BYTES; // 5 MB
export const DEFAULT_CUSTOMER_PHOTO_MAX_DIMENSION = 800; // Max 800 x 800 px bounding box
export const DEFAULT_CUSTOMER_PHOTO_TARGET_BYTES = 15 * 1024; // Target <= 15 KB post-compression

export const ALLOWED_CUSTOMER_PHOTO_MIMES = SHARED_PHOTO_MIMES;

export const ALLOWED_CUSTOMER_PHOTO_EXTS = SHARED_PHOTO_EXTS;

export interface SanitizedInputResult {
  value: string;
  wasTrimmed: boolean;
  notice?: string;
}

export function sanitizeMobileInput(raw: string): SanitizedInputResult {
  const trimmed = String(raw ?? '').trim();
  const withoutPlus91 = /^\+91[\s-]*(.*)$/.exec(trimmed);
  const candidate = withoutPlus91 ? withoutPlus91[1] : trimmed;
  const digitsOnly = candidate.replace(/\D/g, '');
  const capped = digitsOnly.slice(0, 10);

  if (digitsOnly.length > 10) {
    return {
      value: capped,
      wasTrimmed: true,
      notice: 'Extra digits trimmed — Mobile Number accepts maximum 10 digits.',
    };
  }
  if (/[^0-9]/.test(candidate)) {
    return {
      value: capped,
      wasTrimmed: true,
      notice: 'Only digits 0–9 are allowed in Mobile Number.',
    };
  }
  return { value: capped, wasTrimmed: false };
}

export function sanitizeAadhaarInput(raw: string): SanitizedInputResult {
  const input = String(raw ?? '');
  const digitsOnly = input.replace(/\D/g, '');
  const capped = digitsOnly.slice(0, 12);

  if (digitsOnly.length > 12) {
    return {
      value: capped,
      wasTrimmed: true,
      notice: 'Extra digits trimmed — Aadhaar Number accepts maximum 12 digits.',
    };
  }
  if (/[^0-9]/.test(input)) {
    return {
      value: capped,
      wasTrimmed: true,
      notice: 'Only digits 0–9 are allowed in Aadhaar Number.',
    };
  }
  return { value: capped, wasTrimmed: false };
}

export function sanitizePinCodeInput(raw: string): SanitizedInputResult {
  const input = String(raw ?? '');
  const digitsOnly = input.replace(/\D/g, '');
  const capped = digitsOnly.slice(0, 6);

  if (digitsOnly.length > 6) {
    return {
      value: capped,
      wasTrimmed: true,
      notice: 'Extra digits trimmed — PIN Code accepts maximum 6 digits.',
    };
  }
  if (/[^0-9]/.test(input)) {
    return {
      value: capped,
      wasTrimmed: true,
      notice: 'Only digits 0–9 are allowed in PIN Code.',
    };
  }
  return { value: capped, wasTrimmed: false };
}

export function sanitizePanInput(raw: string): SanitizedInputResult {
  const upper = String(raw ?? '').toUpperCase().replace(/[\s-]/g, '');
  let out = '';
  let rejected = false;

  for (let i = 0; i < upper.length; i += 1) {
    if (out.length >= 10) {
      rejected = true;
      break;
    }
    const ch = upper[i];
    const pos = out.length;
    if (pos < 5) {
      if (/[A-Z]/.test(ch)) {
        out += ch;
      } else {
        rejected = true;
      }
    } else if (pos < 9) {
      if (/[0-9]/.test(ch)) {
        out += ch;
      } else {
        rejected = true;
      }
    } else {
      if (/[A-Z]/.test(ch)) {
        out += ch;
      } else {
        rejected = true;
      }
    }
  }

  if (rejected) {
    return {
      value: out,
      wasTrimmed: true,
      notice: 'PAN format is AAAAA9999A (5 letters, 4 digits, 1 letter).',
    };
  }
  return { value: out, wasTrimmed: false };
}

export function validateFullName(val: string): string | null {
  const clean = String(val ?? '').trim();
  if (clean.length < 2) {
    return 'Full name must be at least 2 characters.';
  }
  return null;
}

export function validateVillage(val: string): string | null {
  const clean = String(val ?? '').trim();
  if (clean.length < 2) {
    return 'Village / Locality is required (at least 2 characters).';
  }
  return null;
}

export function validateMobileNumber(val: string, required = true): string | null {
  const clean = String(val ?? '').trim();
  if (!clean) {
    return required ? '10-digit mobile number is required.' : null;
  }
  if (!/^[0-9]{10}$/.test(clean)) {
    return `Mobile number must be exactly 10 digits (${clean.length}/10).`;
  }
  return null;
}

export function validateAadhaarNumber(val: string, required = false): string | null {
  const clean = String(val ?? '').trim();
  if (!clean) {
    return required ? '12-digit Aadhaar number is required.' : null;
  }
  if (!/^[0-9]{12}$/.test(clean)) {
    return `Aadhaar number must be exactly 12 digits (${clean.length}/12).`;
  }
  return null;
}

export function validatePinCode(val: string, required = false): string | null {
  const clean = String(val ?? '').trim();
  if (!clean) {
    return required ? '6-digit PIN Code is required.' : null;
  }
  if (!/^[0-9]{6}$/.test(clean)) {
    return `PIN Code must be exactly 6 digits (${clean.length}/6).`;
  }
  return null;
}

export function validatePanNumber(val: string, required = false): string | null {
  const clean = String(val ?? '').trim().toUpperCase();
  if (!clean) {
    return required ? 'PAN number is required.' : null;
  }
  if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(clean)) {
    return 'PAN must follow standard format AAAAA9999A (e.g., ABCDE1234F).';
  }
  return null;
}

export function validateCustomerPhotoFile(file: {
  name?: string;
  type?: string;
  size: number;
}): string | null {
  if (!file || typeof file.size !== 'number' || file.size <= 0) {
    return 'Selected photograph file is empty or unreadable.';
  }
  if (file.size > MAX_CUSTOMER_PHOTO_BYTES) {
    const sizeMb = (file.size / (1024 * 1024)).toFixed(2);
    return `Photograph size (${sizeMb} MB) exceeds the 5 MB maximum limit.`;
  }

  const mime = String(file.type ?? '').trim().toLowerCase();
  const ext = String(file.name ?? '').split('.').pop()?.trim().toLowerCase() || '';

  const mimeOk = mime ? ALLOWED_CUSTOMER_PHOTO_MIMES.has(mime) : false;
  const extOk = ext ? ALLOWED_CUSTOMER_PHOTO_EXTS.has(ext) : false;

  if (mime && !mimeOk) {
    return 'Unsupported image format. Please use JPG, JPEG, PNG, or WEBP.';
  }
  if (!mime && !extOk) {
    return 'Unsupported image format. Please use JPG, JPEG, PNG, or WEBP.';
  }
  if (ext && !ALLOWED_CUSTOMER_PHOTO_EXTS.has(ext) && !mimeOk) {
    return 'Unsupported image format. Please use JPG, JPEG, PNG, or WEBP.';
  }

  return null;
}

export function isSafeRemotePhotoUrl(url: unknown): boolean {
  return isSafeCustomerPhotoUrl(url, {
    allowLegacyBase64: true,
    allowLocalAssets: true,
    allowHttpLocalhost: true,
    allowProxyUrl: true,
  });
}

export function resolveCustomerPhotoCandidate(
  record: unknown,
  overrideUrl?: unknown
): string {
  const candidates: unknown[] = [overrideUrl];
  if (record && typeof record === 'object') {
    const r = record as Record<string, unknown>;
    candidates.push(
      r.photoDownloadURL,
      r.photoUrl,
      r.avatarUrl,
      r.profilePhoto,
      r.photo,
      r.image,
      r.avatar
    );
  }
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (isSafeRemotePhotoUrl(trimmed)) {
        return trimmed;
      }
    }
  }
  return '';
}

export function maskAadhaarValue(aadhaar: unknown): string {
  const raw = String(aadhaar ?? '').trim();
  if (!raw) return '';
  if (/^XXXX-XXXX-\d{4}$/i.test(raw)) return raw.toUpperCase();
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 4) return '';
  return `XXXX-XXXX-${digits.slice(-4)}`;
}

export interface CompressPhotoOptions {
  maxWidth?: number;
  maxHeight?: number;
  targetMaxBytes?: number;
  quality?: number;
  preferredFileName?: string;
}

export function fitDimensionsWithinMaxBox(
  origWidth: number,
  origHeight: number,
  maxWidth = DEFAULT_CUSTOMER_PHOTO_MAX_DIMENSION,
  maxHeight = DEFAULT_CUSTOMER_PHOTO_MAX_DIMENSION
): { width: number; height: number } {
  const safeW = Math.max(1, Math.round(origWidth || 1));
  const safeH = Math.max(1, Math.round(origHeight || 1));
  const capW = Math.max(1, Math.round(maxWidth));
  const capH = Math.max(1, Math.round(maxHeight));
  const scale = Math.min(capW / safeW, capH / safeH, 1);
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
  };
}

function encodeCanvasAsJpegBlob(
  canvas: HTMLCanvasElement,
  quality: number
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error('Failed to compress photograph on canvas.'));
          return;
        }
        resolve(blob);
      },
      'image/jpeg',
      quality
    );
  });
}

export async function compressCustomerPhoto(
  input: File | Blob,
  options: CompressPhotoOptions = {}
): Promise<File> {
  const maxWidth = options.maxWidth ?? DEFAULT_CUSTOMER_PHOTO_MAX_DIMENSION;
  const maxHeight = options.maxHeight ?? DEFAULT_CUSTOMER_PHOTO_MAX_DIMENSION;
  const targetMaxBytes = options.targetMaxBytes ?? DEFAULT_CUSTOMER_PHOTO_TARGET_BYTES;
  const initialQuality = options.quality ?? 0.75;
  const rawName =
    options.preferredFileName ||
    (input instanceof File ? input.name : `customer_photo_${Date.now()}.jpg`);
  const safeName = rawName.replace(/\.[^.]+$/, '') + '.jpg';

  // Fallback for non-browser environments (e.g. Node.js unit tests)
  if (
    typeof window === 'undefined' ||
    typeof document === 'undefined' ||
    typeof Image === 'undefined'
  ) {
    if (input instanceof File) return input;
    return new File([input], safeName, { type: 'image/jpeg' });
  }

  const decoded = await new Promise<{ img: HTMLImageElement; objectUrl: string }>((resolve, reject) => {
    const objectUrl = URL.createObjectURL(input);
    const img = new Image();
    img.onload = () => resolve({ img, objectUrl });
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('Unable to decode photograph image data for compression.'));
    };
    img.src = objectUrl;
  });

  try {
    const origWidth = decoded.img.naturalWidth || decoded.img.width;
    const origHeight = decoded.img.naturalHeight || decoded.img.height;
    const baseDims = fitDimensionsWithinMaxBox(origWidth, origHeight, maxWidth, maxHeight);

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Canvas 2D context is unavailable for photo compression.');
    }

    const renderScaled = (scaleFactor: number) => {
      const w = Math.max(120, Math.round(baseDims.width * scaleFactor));
      const h = Math.max(120, Math.round(baseDims.height * scaleFactor));
      canvas.width = w;
      canvas.height = h;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(decoded.img, 0, 0, w, h);
    };

    const qualitySteps = Array.from(
      new Set([initialQuality, 0.72, 0.62, 0.52, 0.42, 0.32, 0.24].map((q) => Math.min(0.95, Math.max(0.2, q))))
    );
    const scaleSteps = [1, 0.8, 0.65, 0.5, 0.35];

    let bestBlob: Blob | null = null;
    for (const scaleFactor of scaleSteps) {
      renderScaled(scaleFactor);
      const qList = scaleFactor === 1 ? qualitySteps : [0.55, 0.42, 0.3, 0.22];
      for (const q of qList) {
        const blob = await encodeCanvasAsJpegBlob(canvas, q);
        if (!bestBlob || blob.size < bestBlob.size) {
          bestBlob = blob;
        }
        if (blob.size <= targetMaxBytes) {
          return new File([blob], safeName, {
            type: 'image/jpeg',
            lastModified: Date.now(),
          });
        }
      }
    }

    const fallbackBlob = bestBlob ?? (await encodeCanvasAsJpegBlob(canvas, 0.25));
    return new File([fallbackBlob], safeName, {
      type: 'image/jpeg',
      lastModified: Date.now(),
    });
  } finally {
    URL.revokeObjectURL(decoded.objectUrl);
  }
}

export const DEFAULT_COUNTRY = 'India';

export function normalizeIndianMobile10(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  const compact = s.replace(/[\s()-]/g, '');
  if (/^\+91\d{10}$/.test(compact)) return compact.slice(3);
  if (/^91\d{10}$/.test(compact)) return compact.slice(2);
  if (/^0\d{10}$/.test(compact)) return compact.slice(1);
  if (/^\d{10}$/.test(compact)) return compact;
  return '';
}

export function formatIndianMobile(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return '—';
  const d10 = normalizeIndianMobile10(s);
  if (d10) return `+91 ${d10}`;
  if (s.startsWith('+')) return s;
  const digits = s.replace(/\D/g, '');
  if (digits.length >= 10) return `+91 ${digits.slice(-10)}`;
  return s;
}
