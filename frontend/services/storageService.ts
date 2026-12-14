import { getAuthToken, getCsrfToken, resolveApiUrl } from './authTokenStorage';
import { assertAllowedStorageFolder } from './firestoreAccess';
import {
  buildPrivateStorageFileUrl,
  extractStoragePathFromPrivateUrl,
  isSafeStorageRelativePath,
} from '../../shared/photoPolicy';

export interface UploadedCloudAttachment {
  storagePath: string;
  downloadUrl: string;
  fileSizeBytes: number;
  mimeType: string;
}

export const STORAGE_NOT_ENABLED_CODE = 'STORAGE_NOT_ENABLED';
export const STORAGE_NOT_ENABLED_MESSAGE =
  '[STORAGE_NOT_ENABLED] Firebase Storage is disabled or not yet activated on the server. File uploads and cloud binary downloads are unavailable until Admin Storage is configured.';

const ALLOWED_DOCUMENT_MIME_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'text/csv',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);

const ALLOWED_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
]);

const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

function sanitizeSegment(raw: string, fallback = 'item'): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
  return cleaned || fallback;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error('Unable to read selected file for upload.'));
    reader.readAsDataURL(file);
  });
}

export function createStorageNotEnabledError(detail?: string): Error {
  const err = new Error(detail ? `${STORAGE_NOT_ENABLED_MESSAGE} (${detail})` : STORAGE_NOT_ENABLED_MESSAGE);
  (err as Error & { code?: string }).code = STORAGE_NOT_ENABLED_CODE;
  return err;
}

export async function uploadAttachmentToFirebaseStorage(params: {
  file?: File | null;
  base64?: string;
  folder: string;
  fileName: string;
  contentType?: string;
  imageOnly?: boolean;
}): Promise<UploadedCloudAttachment> {
  const maxBytes = params.imageOnly ? MAX_IMAGE_BYTES : MAX_DOCUMENT_BYTES;
  const allowedMimes = params.imageOnly ? ALLOWED_IMAGE_MIME_TYPES : ALLOWED_DOCUMENT_MIME_TYPES;
  const resolvedMime = (params.contentType || params.file?.type || 'application/pdf').toLowerCase();

  let cleanBase64 = '';
  let resolvedSize = 0;
  if (params.file) {
    resolvedSize = params.file.size;
    if (resolvedSize <= 0 || resolvedSize > maxBytes) {
      throw new Error('[invalid-argument] File size exceeds upload limit.');
    }
    if (!allowedMimes.has(resolvedMime)) {
      throw new Error(`[invalid-argument] Unsupported file type (${resolvedMime}).`);
    }
    cleanBase64 = await readFileAsBase64(params.file);
  } else if (typeof params.base64 === 'string' && params.base64.trim()) {
    cleanBase64 = params.base64.replace(/^data:[^;]+;base64,/, '').trim();
    resolvedSize = Math.floor((cleanBase64.length * 3) / 4);
    if (resolvedSize <= 0 || resolvedSize > maxBytes) {
      throw new Error('[invalid-argument] File size exceeds upload limit.');
    }
    if (!allowedMimes.has(resolvedMime)) {
      throw new Error(`[invalid-argument] Unsupported file type (${resolvedMime}).`);
    }
  } else {
    throw new Error('[invalid-argument] Select a valid file attachment to upload.');
  }

  const safeFolder = params.folder
    .split('/')
    .filter(Boolean)
    .map((seg) => sanitizeSegment(seg))
    .join('/');
  assertAllowedStorageFolder(safeFolder || 'documents');

  const token = getAuthToken();
  const csrf = getCsrfToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (csrf) headers['X-CSRF-Token'] = csrf;

  const res = await fetch(resolveApiUrl('/api/erp/storage/upload'), {
    method: 'POST',
    credentials: 'include',
    headers,
    body: JSON.stringify({
      folder: safeFolder || 'documents',
      fileName: sanitizeSegment(params.fileName, 'attachment'),
      contentType: resolvedMime,
      imageOnly: Boolean(params.imageOnly),
      base64: cleanBase64,
    }),
  });

  const body = (await res.json().catch(() => null)) as {
    success?: boolean;
    message?: string;
    data?: {
      storagePath?: string;
      downloadUrl?: string;
      fileSizeBytes?: number;
      mimeType?: string;
      code?: string;
    } | null;
  } | null;

  if (res.status === 503 && body?.data?.code === STORAGE_NOT_ENABLED_CODE) {
    throw createStorageNotEnabledError('upload');
  }
  if (!res.ok || !body?.success || !body.data?.storagePath || !body.data?.downloadUrl) {
    throw new Error(body?.message || `Storage upload failed with HTTP ${res.status}.`);
  }

  return {
    storagePath: body.data.storagePath,
    downloadUrl: body.data.downloadUrl,
    fileSizeBytes: Number(body.data.fileSizeBytes || resolvedSize),
    mimeType: String(body.data.mimeType || resolvedMime),
  };
}

export async function uploadImageAssetToFirebaseStorage(params: {
  file: File;
  folder: string;
  assetKey: string;
}): Promise<UploadedCloudAttachment> {
  return uploadAttachmentToFirebaseStorage({
    file: params.file,
    folder: params.folder,
    fileName: `${sanitizeSegment(params.assetKey)}_${params.file.name}`,
    contentType: params.file.type || 'image/png',
    imageOnly: true,
  });
}

export async function resolveStorageDownloadUrl(
  storagePath?: string | null,
  fallbackUrl?: string | null
): Promise<string | null> {
  const cleanPath = String(storagePath || '').trim();
  if (cleanPath && isSafeStorageRelativePath(cleanPath)) {
    return buildPrivateStorageFileUrl(cleanPath);
  }
  const cleanFallback = String(fallbackUrl || '').trim();
  if (cleanFallback.startsWith('/api/erp/storage/files/')) {
    return cleanFallback;
  }
  return null;
}

export async function downloadCloudAttachment(params: {
  storageUrl?: string | null;
  storagePath?: string | null;
  fileName: string;
  fallbackBase64?: string | null;
  fallbackMimeType?: string;
}): Promise<boolean> {
  let targetUrl: string | null = null;
  const cleanPath = String(params.storagePath || '').trim();
  if (cleanPath && isSafeStorageRelativePath(cleanPath)) {
    targetUrl = buildPrivateStorageFileUrl(cleanPath);
  } else if (params.storageUrl && extractStoragePathFromPrivateUrl(params.storageUrl)) {
    targetUrl = params.storageUrl;
  } else if (params.storageUrl && /^https:\/\//i.test(params.storageUrl)) {
    targetUrl = `/api/erp/storage/proxy-image?url=${encodeURIComponent(params.storageUrl)}`;
  }

  if (!targetUrl) {
    throw createStorageNotEnabledError('download');
  }

  const token = getAuthToken();
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(resolveApiUrl(targetUrl), {
    method: 'GET',
    credentials: 'include',
    headers,
  });
  if (res.status === 503) {
    const body = (await res.json().catch(() => null)) as { data?: { code?: string } } | null;
    if (body?.data?.code === STORAGE_NOT_ENABLED_CODE) {
      throw createStorageNotEnabledError('download');
    }
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { message?: string } | null;
    throw new Error(body?.message || `Download failed with HTTP ${res.status}.`);
  }

  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    const blob = await res.blob();
    const objUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objUrl;
    link.download = params.fileName || 'download';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(objUrl), 5000);
  }
  return true;
}
