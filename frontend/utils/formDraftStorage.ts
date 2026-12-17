const DRAFT_STORAGE_PREFIX = 'mun_form_draft_v1:';

export interface StoredDraftEnvelope<T> {
  savedAt: number;
  data: T;
}

export function loadFormDraft<T>(key: string, maxAgeMs = 12 * 60 * 60 * 1000): T | null {
  if (typeof window === 'undefined' || !window.sessionStorage || !key) return null;
  try {
    const raw = window.sessionStorage.getItem(`${DRAFT_STORAGE_PREFIX}${key}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredDraftEnvelope<T>;
    if (!parsed || typeof parsed !== 'object' || parsed.data === undefined) {
      return null;
    }
    if (typeof parsed.savedAt === 'number' && Date.now() - parsed.savedAt > maxAgeMs) {
      window.sessionStorage.removeItem(`${DRAFT_STORAGE_PREFIX}${key}`);
      return null;
    }
    return parsed.data;
  } catch {
    return null;
  }
}

export function saveFormDraft<T>(key: string, data: T): void {
  if (typeof window === 'undefined' || !window.sessionStorage || !key) return;
  try {
    const payload: StoredDraftEnvelope<T> = {
      savedAt: Date.now(),
      data,
    };
    window.sessionStorage.setItem(`${DRAFT_STORAGE_PREFIX}${key}`, JSON.stringify(payload));
  } catch {
    // Ignore sessionStorage quota or private mode failures
  }
}

export function clearFormDraft(key: string): void {
  if (typeof window === 'undefined' || !window.sessionStorage || !key) return;
  try {
    window.sessionStorage.removeItem(`${DRAFT_STORAGE_PREFIX}${key}`);
  } catch {
    // Ignore storage removal failures
  }
}

export function clearAllFormDrafts(): void {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    const keysToDelete: string[] = [];
    for (let i = 0; i < window.sessionStorage.length; i += 1) {
      const k = window.sessionStorage.key(i);
      if (k && k.startsWith(DRAFT_STORAGE_PREFIX)) {
        keysToDelete.push(k);
      }
    }
    for (const k of keysToDelete) {
      window.sessionStorage.removeItem(k);
    }
  } catch {
    // Ignore storage cleanup errors
  }
}
