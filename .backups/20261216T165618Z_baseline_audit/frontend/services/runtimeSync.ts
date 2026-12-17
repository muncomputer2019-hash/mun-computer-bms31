export interface StoredRuntimeMeta {
  revision: number;
  savedAt: string;
  purgedAt?: string | null;
  bootId?: string | null;
}

export interface StoredRuntimeBundle {
  revision: number;
  savedAt: string;
  purgedAt?: string | null;
  bootId?: string | null;
  snapshot: Record<string, unknown>;
}

// Cloud Firestore is the sole persistent database. Local IndexedDB/localStorage snapshots are disabled.
export function setRuntimeSyncSession(
  _session: { authenticated: boolean; userId?: string | null; role?: string | null } | null
): void {
  // No-op: Cloud Firestore handles permanent session-independent persistence
}

export function observeRuntimeHeaders(_headers: Headers): void {
  // No-op
}

export function observeRuntimeStatus(_meta?: {
  runtimeBootId?: string | null;
  runtimeCold?: boolean;
}): void {
  // No-op
}

export function needsPreMutationColdCheck(): boolean {
  return false;
}

export function getLocalRuntimeMeta(): StoredRuntimeMeta | null {
  return null;
}

export function hasLocalRuntimeSnapshot(): boolean {
  return false;
}

export async function clearBrowserRuntimeSnapshot(_purgedAt?: string | null): Promise<void> {
  // Clean up any legacy browser keys/IDB from older builds
  if (typeof window === 'undefined') return;
  try {
    window.localStorage?.removeItem('mun_runtime_meta_v1');
    window.localStorage?.removeItem('mun_runtime_snapshot_fallback_v1');
    window.localStorage?.removeItem('mun_runtime_owner_v1');
  } catch {
    // Ignore restricted storage contexts
  }
}

export async function saveRuntimeSnapshotNow(): Promise<boolean> {
  return false;
}

export function scheduleRuntimeSnapshotSync(): void {
  // No-op
}

export async function flushRuntimeSnapshotSync(): Promise<void> {
  // No-op
}

export async function syncSnapshotIfBehind(
  _serverRevision?: number,
  _serverPurgedAt?: string | null
): Promise<void> {
  // No-op
}

export async function awaitPendingRestore(): Promise<void> {
  // No-op
}

export async function restoreRuntimeSnapshotIfCold(_opts?: {
  forceStatusCheck?: boolean;
}): Promise<{ restored: boolean; reason?: string }> {
  return { restored: false, reason: 'firestore_only' };
}
