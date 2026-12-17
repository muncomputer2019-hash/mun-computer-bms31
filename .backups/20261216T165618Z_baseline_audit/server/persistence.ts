import type { AnnapurnaStore } from './annapurnaStore.js';
import type { CscStore } from './cscStore.js';
import type { ErpSnapshot, ErpStore } from './erpStore.js';
import type { FinanceStore } from './finance/financeStore.js';
import type { Phase03Store } from './phase03Store.js';
import type { Phase08Store } from './phase08/phase08Store.js';
import type { QaStore } from './phase09/qaStore.js';
import type { ReportStore } from './reports/reportStore.js';
import type { SecurityStore } from './securityStore.js';

export interface RuntimeExtraStores {
  filePath?: string;
  cscStore?: CscStore;
  annapurnaStore?: AnnapurnaStore;
  financeStore?: FinanceStore;
  reportStore?: ReportStore;
  phase08Store?: Phase08Store;
  qaStore?: QaStore;
  hydratePhase03?: boolean;
  revision?: number;
  purgedAt?: string | null;
}

export interface PersistedRuntimeState {
  version: 1;
  savedAt: string;
  revision?: number;
  purgedAt?: string | null;
  erp: ErpSnapshot;
  docSequence?: {
    counters: Record<string, number>;
    issued: string[];
  };
  phase03?: ReturnType<Phase03Store['exportSnapshot']>;
  csc?: ReturnType<CscStore['exportSnapshot']>;
  annapurna?: ReturnType<AnnapurnaStore['exportSnapshot']>;
  finance?: ReturnType<FinanceStore['exportSnapshot']>;
  reports?: ReturnType<ReportStore['exportSnapshot']>;
  phase08?: ReturnType<Phase08Store['exportSnapshot']>;
  qa?: ReturnType<QaStore['exportSnapshot']>;
}

export interface PersistedSecurityState {
  version: 1;
  savedAt: string;
  security: ReturnType<SecurityStore['exportAuthSnapshot']>;
  passwordHistory?: Record<string, string[]>;
  integrations?: ReturnType<Phase03Store['exportIntegrationsSnapshot']>;
}

// Local JSON/file database persistence is permanently disabled. Cloud Firestore is the sole persistent store.
export function isDiskPersistenceEnabled(): boolean {
  return false;
}

export function resolvePersistenceFilePath(): string {
  return 'firestore://dedicated_collections';
}

export function resolveSecurityPersistenceFilePath(): string {
  return 'firestore://auth_users';
}

export function hydrateSecurityStoreFromDisk(
  _securityStore: SecurityStore,
  _filePath?: string
): PersistedSecurityState | null {
  return null;
}

export function hydratePasswordHistoryIntoPhase08Store(
  phase08Store: Phase08Store,
  persisted: PersistedSecurityState | null
): void {
  if (!persisted?.passwordHistory || typeof persisted.passwordHistory !== 'object') return;
  for (const [userId, hashes] of Object.entries(persisted.passwordHistory)) {
    if (!Array.isArray(hashes)) continue;
    const validHashes = hashes.filter((h): h is string => typeof h === 'string' && h.length > 0);
    if (validHashes.length > 0) {
      phase08Store.passwordHistory.set(
        userId,
        validHashes.slice(0, phase08Store.settings.passwordHistoryCount)
      );
    }
  }
}

export function hydratePhase03IntegrationsFromDisk(
  phase03Store: Phase03Store,
  persisted: PersistedSecurityState | null
): void {
  if (!persisted?.integrations) return;
  phase03Store.hydrateIntegrationsSnapshot(persisted.integrations);
}

export function saveSecurityStoreToDisk(
  _securityStore: SecurityStore,
  _phase08Store?: Phase08Store,
  _phase03Store?: Phase03Store,
  _filePath?: string
): boolean {
  return false;
}

export function exportRuntimeStoresSnapshot(
  erpStore: ErpStore,
  phase03Store: Phase03Store,
  opts: RuntimeExtraStores = {}
): PersistedRuntimeState {
  return {
    version: 1,
    savedAt: new Date().toISOString(),
    ...(typeof opts.revision === 'number' ? { revision: opts.revision } : {}),
    ...(opts.purgedAt !== undefined ? { purgedAt: opts.purgedAt } : {}),
    erp: erpStore.exportSnapshot(),
    docSequence: phase03Store.docSequence.exportState(),
    phase03: phase03Store.exportSnapshot(),
    ...(opts.cscStore ? { csc: opts.cscStore.exportSnapshot() } : {}),
    ...(opts.annapurnaStore ? { annapurna: opts.annapurnaStore.exportSnapshot() } : {}),
    ...(opts.financeStore ? { finance: opts.financeStore.exportSnapshot() } : {}),
    ...(opts.reportStore ? { reports: opts.reportStore.exportSnapshot() } : {}),
    ...(opts.phase08Store ? { phase08: opts.phase08Store.exportSnapshot() } : {}),
    ...(opts.qaStore ? { qa: opts.qaStore.exportSnapshot() } : {}),
  };
}

const BROWSER_BLOCKED_EXACT_KEYS = new Set([
  'aadhaarEncrypted',
  'passwordHash',
  'passwordHistory',
  'totpSecretEncrypted',
  'pendingTotpSecretEncrypted',
  'lastTotpStepUsed',
  'recoveryCodeHashes',
  'cloudCredentialSealed',
  'encryptedBackupPayloads',
  'encryptedArchiveBlobs',
  'encryptedPayload',
  'smtpPass',
  'apiKey',
  'apiSecret',
  'secretKey',
  'privateKey',
  'serviceAccountJson',
  'otpHash',
  'otpSalt',
  'salt',
  'bookingTokenHash',
  'trackingTokenHash',
]);

function stripBlockedBrowserKeys<T>(input: T): T {
  if (Array.isArray(input)) {
    return input.map((item) => stripBlockedBrowserKeys(item)) as unknown as T;
  }
  if (input && typeof input === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      if (BROWSER_BLOCKED_EXACT_KEYS.has(k)) continue;
      if (v !== undefined) {
        out[k] = stripBlockedBrowserKeys(v);
      }
    }
    return out as T;
  }
  return input;
}

export function sanitizeRuntimeStateForBrowser(
  state: PersistedRuntimeState
): PersistedRuntimeState {
  const cloned = JSON.parse(JSON.stringify(state)) as PersistedRuntimeState;
  return stripBlockedBrowserKeys(cloned);
}

export function applyRuntimeSnapshotToStores(
  parsed: PersistedRuntimeState | null | undefined,
  erpStore: ErpStore | null,
  phase03Store: Phase03Store,
  opts: RuntimeExtraStores = {}
): boolean {
  if (!parsed || typeof parsed !== 'object') return false;
  if (parsed.docSequence) {
    phase03Store.docSequence.hydrateState(parsed.docSequence);
  }
  if (opts.hydratePhase03 !== false && parsed.phase03) {
    phase03Store.hydrateSnapshot(parsed.phase03);
  }
  if (erpStore && parsed.erp) {
    erpStore.hydrateSnapshot(parsed.erp);
  }
  if (opts.cscStore && parsed.csc) {
    opts.cscStore.hydrateSnapshot(parsed.csc);
  }
  if (opts.annapurnaStore && parsed.annapurna) {
    opts.annapurnaStore.hydrateSnapshot(parsed.annapurna);
  }
  if (opts.financeStore && parsed.finance) {
    opts.financeStore.hydrateSnapshot(parsed.finance);
  }
  if (opts.reportStore && parsed.reports) {
    opts.reportStore.hydrateSnapshot(parsed.reports);
  }
  if (opts.phase08Store && parsed.phase08) {
    opts.phase08Store.hydrateSnapshot(parsed.phase08);
  }
  if (opts.qaStore && parsed.qa) {
    opts.qaStore.hydrateSnapshot(parsed.qa);
  }
  return true;
}

export function readRuntimeSnapshotFromDisk(_filePath?: string): PersistedRuntimeState | null {
  return null;
}

export function hydrateRuntimeStoresFromDisk(
  _erpStore: ErpStore | null,
  _phase03Store: Phase03Store,
  _filePathOrExtra?: string | RuntimeExtraStores
): boolean {
  return false;
}

export function saveRuntimeStoresToDisk(
  _erpStore: ErpStore,
  _phase03Store: Phase03Store,
  _filePathOrExtra?: string | RuntimeExtraStores
): boolean {
  return false;
}
