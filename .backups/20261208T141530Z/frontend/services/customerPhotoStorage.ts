import {
  ENABLE_FIREBASE_STORAGE,
  isFirebaseStorageConfigured,
} from './firebase';
import { createStorageNotEnabledError } from './storageService';
import {
  compressCustomerPhoto,
  validateCustomerPhotoFile,
} from '../utils/customerValidation';

export interface CustomerPhotoUploadResult {
  photoStoragePath: string;
  photoDownloadURL: string;
  fileSizeBytes: number;
  mimeType: string;
}

export async function uploadCustomerPhotoToStorage(params: {
  customerId: string;
  file: File | Blob;
  fileName?: string;
  onProgress?: (percent: number) => void;
}): Promise<CustomerPhotoUploadResult> {
  const cleanCustomerId = String(params.customerId || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleanCustomerId) {
    throw new Error('[invalid-argument] Valid Customer ID is required before uploading customer photograph.');
  }

  const resolvedName =
    params.fileName ||
    (params.file instanceof File ? params.file.name : `profile_${Date.now()}.jpg`);

  const uploadFile = await compressCustomerPhoto(params.file, {
    maxWidth: 800,
    quality: 0.75,
    preferredFileName: resolvedName,
  });

  const validationErr = validateCustomerPhotoFile({
    name: uploadFile.name,
    type: uploadFile.type || 'image/jpeg',
    size: uploadFile.size,
  });
  if (validationErr) {
    throw new Error(validationErr);
  }

  if (!ENABLE_FIREBASE_STORAGE || !isFirebaseStorageConfigured()) {
    throw createStorageNotEnabledError('customer-photo-upload');
  }

  throw createStorageNotEnabledError('customer-photo-upload');
}

export async function deleteCustomerPhotoFromStorage(photoStoragePath?: string | null): Promise<void> {
  if (!photoStoragePath) return;
  if (!ENABLE_FIREBASE_STORAGE || !isFirebaseStorageConfigured()) {
    throw createStorageNotEnabledError('customer-photo-delete');
  }
}
