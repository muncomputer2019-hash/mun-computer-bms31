export const TARGET_FIREBASE_PROJECT_ID = 'appmuncomputerorg';
export const TARGET_FIREBASE_STORAGE_BUCKET = 'appmuncomputerorg.firebasestorage.app';

export const MAX_CUSTOMER_PHOTO_BYTES = 5 * 1024 * 1024; // 5 MB
export const MAX_DOCUMENT_STORAGE_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_LEGACY_BASE64_DATA_URL_LENGTH = 8 * 1024 * 1024; // Safe cap for legacy Base64 data URLs

export const ALLOWED_CUSTOMER_PHOTO_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
]);

export const ALLOWED_CUSTOMER_PHOTO_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp']);

export const ALLOWED_STORAGE_ROOTS = new Set([
  'customers',
  'employees',
  'companyAssets',
  'applications',
  'csc-documents',
  'cscDocuments',
  'documents',
  'financeAttachments',
]);

export function isSafeStorageRelativePath(raw: unknown, allowedRoots?: Set<string>): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 300) return false;
  if (trimmed.includes('\0') || trimmed.includes('\\') || /%2e|%2f|%5c/i.test(trimmed)) {
    return false;
  }
  if (trimmed.startsWith('/') || trimmed.endsWith('/')) return false;
  const segments = trimmed.split('/');
  if (segments.length < 2) return false;
  if (segments.some((s) => !s || s === '.' || s === '..' || s.includes('..'))) {
    return false;
  }
  if (segments.some((s) => s.length > 140 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s))) {
    return false;
  }
  if (allowedRoots && !allowedRoots.has(segments[0])) {
    return false;
  }
  return true;
}

export function isPrivateBackendStorageUrl(url: unknown): boolean {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed.startsWith('/api/erp/storage/files/')) return false;
  const relPath = trimmed.slice('/api/erp/storage/files/'.length).split('?')[0];
  let decoded = relPath;
  try {
    decoded = decodeURIComponent(relPath);
  } catch {
    return false;
  }
  return isSafeStorageRelativePath(decoded, ALLOWED_STORAGE_ROOTS);
}

export function extractStoragePathFromPrivateUrl(url: unknown): string | null {
  if (!isPrivateBackendStorageUrl(url)) return null;
  const trimmed = String(url).trim();
  const relPath = trimmed.slice('/api/erp/storage/files/'.length).split('?')[0];
  try {
    const decoded = decodeURIComponent(relPath).trim();
    return isSafeStorageRelativePath(decoded, ALLOWED_STORAGE_ROOTS) ? decoded : null;
  } catch {
    return null;
  }
}

export function buildPrivateStorageFileUrl(storagePath: string): string {
  const clean = String(storagePath || '').trim();
  if (!isSafeStorageRelativePath(clean, ALLOWED_STORAGE_ROOTS)) {
    throw new Error('Invalid storagePath for private file URL.');
  }
  const encoded = clean
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `/api/erp/storage/files/${encoded}`;
}

export function isValidLegacyBase64ImageDataUrl(url: unknown): boolean {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > MAX_LEGACY_BASE64_DATA_URL_LENGTH) return false;
  if (!/^data:image\/(jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return false;
  }
  const commaIdx = trimmed.indexOf(',');
  const b64Body = commaIdx >= 0 ? trimmed.slice(commaIdx + 1) : '';
  return b64Body.length >= 8;
}

export function isSafeExistingHttpsUrl(url: unknown): boolean {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 2000) return false;
  if (/^(blob:|javascript:|data:|vbscript:)/i.test(trimmed)) return false;
  return /^https:\/\/[^\s"'<>]+$/i.test(trimmed);
}

export function isInlineBase64DataUrl(url: unknown): boolean {
  return typeof url === 'string' && /^data:image\/(jpeg|jpg|png|webp|gif);base64,/i.test(url.trim());
}

export function isPrivateCustomerPhotoEndpointUrl(url: unknown): boolean {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 220) return false;
  if (trimmed.includes('\0') || trimmed.includes('\\') || /%2e|%2f|%5c|\.\./i.test(trimmed)) {
    return false;
  }
  return /^\/api\/erp\/customers\/[A-Za-z0-9][A-Za-z0-9._-]{1,80}\/photo$/i.test(trimmed);
}

export function extractCustomerIdFromPhotoEndpointUrl(url: unknown): string | null {
  if (!isPrivateCustomerPhotoEndpointUrl(url)) return null;
  const trimmed = String(url).trim();
  const match = /^\/api\/erp\/customers\/([^/]+)\/photo$/i.exec(trimmed);
  return match ? match[1] : null;
}

export function isSafeCustomerPhotoUrl(
  url: unknown,
  options?: {
    allowLegacyBase64?: boolean;
    allowLocalAssets?: boolean;
    allowHttpLocalhost?: boolean;
    allowProxyUrl?: boolean;
  }
): boolean {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (/^(blob:|javascript:|vbscript:)/i.test(trimmed)) return false;

  if (/^data:/i.test(trimmed)) {
    return options?.allowLegacyBase64 === true && isValidLegacyBase64ImageDataUrl(trimmed);
  }
  if (isPrivateBackendStorageUrl(trimmed)) return true;
  if (isPrivateCustomerPhotoEndpointUrl(trimmed)) return true;
  if (isSafeExistingHttpsUrl(trimmed)) return true;
  if (
    options?.allowProxyUrl !== false &&
    /^\/api\/erp\/storage\/proxy-image\?[^\s"'<>]+$/i.test(trimmed)
  ) {
    return true;
  }
  if (options?.allowLocalAssets !== false && /^\/assets\/[^\s"'<>]+$/i.test(trimmed)) {
    return true;
  }
  if (
    options?.allowHttpLocalhost === true &&
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/[^\s"'<>]+$/i.test(trimmed)
  ) {
    return true;
  }
  return false;
}

export function isStorageUrlWithPublicToken(url: unknown): boolean {
  if (typeof url !== 'string') return false;
  const s = url.trim();
  return (
    /^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/[^/]+\/o\/.*[?&]token=/i.test(s) ||
    /^https:\/\/storage\.googleapis\.com\/.*[?&](GoogleAccessId|X-Goog-Signature)=/i.test(s)
  );
}

export function detectImageMimeFromBytes(bytes: Uint8Array): string | null {
  if (!bytes || bytes.length < 4) return null;
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  // WEBP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  // GIF: GIF87a / GIF89a
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif';
  }
  return null;
}

export function detectDocumentOrImageMimeFromBytes(bytes: Uint8Array): string | null {
  const imgMime = detectImageMimeFromBytes(bytes);
  if (imgMime) return imgMime;
  // PDF: %PDF-
  if (
    bytes.length >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ) {
    return 'application/pdf';
  }
  return null;
}
