import { auth } from './firebase';
import { clearSecurityReadCache, getAuthToken } from './securityApi';

export const API_SYNC_TOPICS = {
  customers: 'mun:customers-changed',
  applications: 'mun:applications-changed',
  payments: 'mun:payments-changed',
  expenses: 'mun:expenses-changed',
  refunds: 'mun:refunds-changed',
  dailyCash: 'mun:daily-cash-changed',
  invoices: 'mun:invoices-changed',
  receipts: 'mun:receipts-changed',
  deliveries: 'mun:deliveries-changed',
  income: 'mun:income-changed',
  attendance: 'mun:attendance-changed',
  products: 'mun:products-changed',
  employees: 'mun:employees-changed',
  payroll: 'mun:payroll-changed',
  feedbacks: 'mun:feedbacks-changed',
  notifications: 'mun:notifications-changed',
  services: 'mun:services-changed',
  masterSettings: 'mun:master-settings-changed',
  serviceRates: 'mun:service-rates-changed',
  branches: 'mun:branches-changed',
  counters: 'mun:counters-changed',
  settingsProposals: 'mun:settings-proposals-changed',
  uploadedDocuments: 'mun:uploaded-documents-changed',
  integrations: 'mun:integrations-changed',
  finance: 'mun:finance-changed',
  reports: 'mun:reports-changed',
  appointments: 'mun:appointments-changed',
  csc: 'mun:csc-changed',
  annapurna: 'mun:annapurna-changed',
  rewards: 'mun:rewards-changed',
  users: 'mun:users-changed',
} as const;

interface ServerApiSessionState {
  authenticated: boolean;
  userId: string | null;
  role: string | null;
}

let activeServerApiSession: ServerApiSessionState = {
  authenticated: false,
  userId: null,
  role: null,
};

export function setActiveServerApiSession(next: {
  authenticated: boolean;
  userId?: string | null;
  role?: string | null;
}): void {
  const wasAuthenticated = activeServerApiSession.authenticated;
  const prevUserId = activeServerApiSession.userId;
  activeServerApiSession = {
    authenticated: Boolean(next.authenticated),
    userId: next.authenticated ? next.userId ?? null : null,
    role: next.authenticated ? next.role ?? null : null,
  };
  if (!activeServerApiSession.authenticated) {
    clearSecurityReadCache();
    sseConsecutiveErrors = 0;
    sseReconnectAttempts = 0;
    sseHasConnectedOnce = false;
    sseDisabledForSession = false;
    closeSharedEventSource();
  } else if (!wasAuthenticated || prevUserId !== activeServerApiSession.userId) {
    clearSecurityReadCache();
    sseConsecutiveErrors = 0;
    sseReconnectAttempts = 0;
    sseHasConnectedOnce = false;
    sseDisabledForSession = false;
    if (sseSubscribers.size > 0) {
      ensureSharedEventSource();
    }
  }
}

export function getActiveServerApiSession(): ServerApiSessionState {
  return { ...activeServerApiSession };
}

export function hasActiveApiSession(): boolean {
  if (getAuthToken()) return true;
  if (activeServerApiSession.authenticated) return true;
  const fbUser = auth?.currentUser ?? null;
  return Boolean(fbUser && !fbUser.isAnonymous);
}

export function assertAuthenticatedApiSession(actionLabel = 'perform this operation'): void {
  if (!hasActiveApiSession()) {
    throw new Error(
      `[unauthenticated] Authentication session is required to ${actionLabel}. Please sign in.`
    );
  }
}

export function emitApiSyncTopic(topicOrTopics: string | string[], detail?: unknown): void {
  clearSecurityReadCache();
  if (typeof window === 'undefined') return;
  const list = Array.isArray(topicOrTopics) ? topicOrTopics : [topicOrTopics];
  for (const topic of list) {
    if (!topic) continue;
    window.dispatchEvent(new CustomEvent(topic, { detail }));
  }
}

interface SseSubscriber {
  topics: string[];
  handler: () => void;
}

interface PollCoordinatorEntry {
  pollMs: number;
  nextDueAt: number;
  trigger: () => void;
}

const sseSubscribers = new Set<SseSubscriber>();
const pollSubscribers = new Set<PollCoordinatorEntry>();
let sharedPollTimer: number | null = null;
let sharedEventSource: EventSource | null = null;
let sharedEventSourceToken: string | null = null;
let sseReconnectTimer: number | null = null;
let sseConsecutiveErrors = 0;
let sseReconnectAttempts = 0;
let sseHasConnectedOnce = false;
let sseDisabledForSession = false;
let authExpiredListenerBound = false;

const SSE_MAX_RECONNECT_ATTEMPTS = 2;
const SHARED_POLL_COORDINATOR_TICK_MS = 2_000;

export function getRealtimeSyncStats(): {
  sseActive: boolean;
  sseDisabledForSession: boolean;
  sseSubscriberCount: number;
  pollSubscriberCount: number;
  sharedPollTimerActive: boolean;
} {
  return {
    sseActive: Boolean(sharedEventSource),
    sseDisabledForSession,
    sseSubscriberCount: sseSubscribers.size,
    pollSubscriberCount: pollSubscribers.size,
    sharedPollTimerActive: sharedPollTimer !== null,
  };
}

function ensureSharedPollCoordinator(): void {
  if (typeof window === 'undefined') return;
  if (pollSubscribers.size === 0) {
    if (sharedPollTimer !== null) {
      window.clearInterval(sharedPollTimer);
      sharedPollTimer = null;
    }
    return;
  }
  if (sharedPollTimer !== null) return;
  sharedPollTimer = window.setInterval(() => {
    if (pollSubscribers.size === 0) {
      if (sharedPollTimer !== null) {
        window.clearInterval(sharedPollTimer);
        sharedPollTimer = null;
      }
      return;
    }
    if (typeof document !== 'undefined' && document.hidden) return;
    if (!hasActiveApiSession()) return;
    const now = Date.now();
    for (const entry of pollSubscribers) {
      if (now >= entry.nextDueAt) {
        entry.nextDueAt = now + entry.pollMs;
        entry.trigger();
      }
    }
  }, SHARED_POLL_COORDINATOR_TICK_MS);
}

function closeSharedEventSource(): void {
  if (sseReconnectTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(sseReconnectTimer);
    sseReconnectTimer = null;
  }
  if (sharedEventSource) {
    try {
      sharedEventSource.close();
    } catch {
      // Ignore close error
    }
    sharedEventSource = null;
  }
  sharedEventSourceToken = null;
}

function bindSubscriberToSource(source: EventSource, sub: SseSubscriber): void {
  for (const topic of sub.topics) {
    source.addEventListener(topic, sub.handler);
  }
  source.addEventListener('runtime_updated', sub.handler);
}

function unbindSubscriberFromSource(source: EventSource, sub: SseSubscriber): void {
  for (const topic of sub.topics) {
    source.removeEventListener(topic, sub.handler);
  }
  source.removeEventListener('runtime_updated', sub.handler);
}

if (typeof window !== 'undefined' && !authExpiredListenerBound) {
  authExpiredListenerBound = true;
  window.addEventListener('mun:auth-expired', () => {
    clearSecurityReadCache();
    activeServerApiSession = { authenticated: false, userId: null, role: null };
    sseConsecutiveErrors = 0;
    sseReconnectAttempts = 0;
    sseHasConnectedOnce = false;
    sseDisabledForSession = false;
    closeSharedEventSource();
  });
}

function ensureSharedEventSource(): void {
  if (typeof window === 'undefined' || typeof EventSource === 'undefined') return;
  if (sseDisabledForSession) return;
  if (typeof document !== 'undefined' && document.hidden) return;
  if (!authExpiredListenerBound) {
    authExpiredListenerBound = true;
    window.addEventListener('mun:auth-expired', () => {
      activeServerApiSession = { authenticated: false, userId: null, role: null };
      sseConsecutiveErrors = 0;
      sseReconnectAttempts = 0;
      sseHasConnectedOnce = false;
      sseDisabledForSession = false;
      closeSharedEventSource();
    });
  }
  if (sseSubscribers.size === 0) {
    closeSharedEventSource();
    return;
  }
  const sessionActive = hasActiveApiSession();
  if (!sessionActive) {
    closeSharedEventSource();
    return;
  }
  const sessionKey =
    getAuthToken() ||
    (activeServerApiSession.authenticated
      ? `cookie-session:${activeServerApiSession.userId || 'active'}`
      : 'cookie-session');
  if (
    sharedEventSource &&
    sharedEventSource.readyState !== EventSource.CLOSED &&
    sharedEventSourceToken === sessionKey
  ) {
    return;
  }

  closeSharedEventSource();
  try {
    const url = '/api/events/stream';
    const source = new EventSource(url, { withCredentials: true });
    sharedEventSource = source;
    sharedEventSourceToken = sessionKey;

    source.addEventListener('open', () => {
      sseHasConnectedOnce = true;
      sseConsecutiveErrors = 0;
      sseReconnectAttempts = 0;
    });

    source.addEventListener('error', () => {
      sseConsecutiveErrors += 1;
      if (sharedEventSource !== source) return;
      // On serverless runtimes EventSource closes cleanly or fails before first open;
      // disable SSE retries for the rest of the session so it falls back to shared polling cleanly.
      if (!sseHasConnectedOnce && source.readyState === EventSource.CLOSED) {
        sseDisabledForSession = true;
        closeSharedEventSource();
        return;
      }
      if (source.readyState === EventSource.CLOSED || sseConsecutiveErrors >= 2) {
        closeSharedEventSource();
        if (
          sseSubscribers.size > 0 &&
          hasActiveApiSession() &&
          sseReconnectAttempts < SSE_MAX_RECONNECT_ATTEMPTS
        ) {
          const delayMs = Math.min(30_000, 5_000 * 2 ** sseReconnectAttempts);
          sseReconnectAttempts += 1;
          sseReconnectTimer = window.setTimeout(() => {
            sseReconnectTimer = null;
            sseConsecutiveErrors = 0;
            ensureSharedEventSource();
          }, delayMs);
        } else {
          sseDisabledForSession = true;
        }
      }
    });

    for (const sub of sseSubscribers) {
      bindSubscriberToSource(source, sub);
    }
  } catch {
    sseDisabledForSession = true;
    sharedEventSource = null;
    sharedEventSourceToken = null;
  }
}

function retainSseConnection(
  topics: string[],
  onSignal: () => void
): () => void {
  if (typeof window === 'undefined' || typeof EventSource === 'undefined' || !hasActiveApiSession()) {
    return () => {};
  }
  const sub: SseSubscriber = {
    topics: [...topics],
    handler: () => onSignal(),
  };
  sseSubscribers.add(sub);
  const sessionKey =
    getAuthToken() ||
    (activeServerApiSession.authenticated
      ? `cookie-session:${activeServerApiSession.userId || 'active'}`
      : 'cookie-session');
  if (
    sharedEventSource &&
    sharedEventSource.readyState !== EventSource.CLOSED &&
    sharedEventSourceToken === sessionKey
  ) {
    bindSubscriberToSource(sharedEventSource, sub);
  } else {
    ensureSharedEventSource();
  }

  return () => {
    sseSubscribers.delete(sub);
    if (sharedEventSource) {
      unbindSubscriberFromSource(sharedEventSource, sub);
    }
    if (sseSubscribers.size === 0) {
      sseConsecutiveErrors = 0;
      sseReconnectAttempts = 0;
      closeSharedEventSource();
    }
  };
}

export interface SubscribeApiResourceOptions {
  pollIntervalMs?: number;
  immediate?: boolean;
  fetchTimeoutMs?: number;
}

/**
 * Replaces direct Firestore onSnapshot listeners with authenticated REST API fetch +
 * browser custom-event bus + optional SSE (/api/events/stream) + single shared visibility-aware polling coordinator.
 * Node-safe: returns a no-op unsubscribe cleanly outside browser contexts unless window exists.
 */
export function subscribeApiResource<T>(
  topicOrTopics: string | string[],
  fetcher: () => Promise<T>,
  onData: (data: T) => void,
  onError?: (err: unknown) => void,
  options?: SubscribeApiResourceOptions
): () => void {
  if (typeof window === 'undefined' || !hasActiveApiSession()) {
    return () => {};
  }

  const topics = Array.isArray(topicOrTopics) ? topicOrTopics : [topicOrTopics];
  const pollMs = Math.max(5_000, options?.pollIntervalMs ?? 15_000);
  const fetchTimeoutMs = Math.max(3_000, options?.fetchTimeoutMs ?? 20_000);
  let active = true;
  let inFlight = false;
  let pendingRefetch = false;
  let consecutiveErrors = 0;
  let retryTimer: number | null = null;

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const runFetch = async () => {
    if (!active || !hasActiveApiSession()) return;
    if (inFlight) {
      pendingRefetch = true;
      return;
    }
    clearRetryTimer();
    inFlight = true;
    let succeeded = false;
    let timeoutId: number | null = null;
    try {
      const result = await Promise.race([
        fetcher(),
        new Promise<never>((_, reject) => {
          timeoutId = window.setTimeout(() => {
            reject(new Error(`Sync request timed out after ${fetchTimeoutMs}ms.`));
          }, fetchTimeoutMs);
        }),
      ]);
      succeeded = true;
      consecutiveErrors = 0;
      if (active) {
        onData(result);
      }
    } catch (err) {
      consecutiveErrors += 1;
      if (active && onError) {
        onError(err);
      }
    } finally {
      if (timeoutId !== null) {
        window.clearTimeout(timeoutId);
      }
      inFlight = false;
      if (active && pendingRefetch) {
        pendingRefetch = false;
        if (succeeded) {
          void runFetch();
        } else {
          const backoffMs = Math.min(pollMs, 2_000 * 2 ** Math.min(consecutiveErrors - 1, 3));
          retryTimer = window.setTimeout(() => {
            retryTimer = null;
            void runFetch();
          }, backoffMs);
        }
      }
    }
  };

  const pollEntry: PollCoordinatorEntry = {
    pollMs,
    nextDueAt: Date.now() + pollMs,
    trigger: () => {
      void runFetch();
    },
  };

  const handleEvent = () => {
    pollEntry.nextDueAt = Date.now() + pollMs;
    void runFetch();
  };

  const handleReconnect = () => {
    consecutiveErrors = 0;
    sseDisabledForSession = false;
    sseReconnectAttempts = 0;
    clearRetryTimer();
    ensureSharedEventSource();
    pollEntry.nextDueAt = Date.now() + pollMs;
    void runFetch();
  };

  const handleVisibilityChange = () => {
    if (typeof document !== 'undefined' && !document.hidden && active && hasActiveApiSession()) {
      ensureSharedEventSource();
      pollEntry.nextDueAt = Date.now() + pollMs;
      void runFetch();
    }
  };

  for (const topic of topics) {
    window.addEventListener(topic, handleEvent);
  }
  window.addEventListener('mun:cloud-reconnected', handleReconnect);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }

  const releaseSse = retainSseConnection(topics, handleEvent);
  pollSubscribers.add(pollEntry);
  ensureSharedPollCoordinator();

  if (options?.immediate !== false) {
    void runFetch();
  }

  return () => {
    active = false;
    clearRetryTimer();
    pollSubscribers.delete(pollEntry);
    ensureSharedPollCoordinator();
    releaseSse();
    for (const topic of topics) {
      window.removeEventListener(topic, handleEvent);
    }
    window.removeEventListener('mun:cloud-reconnected', handleReconnect);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    }
  };
}
