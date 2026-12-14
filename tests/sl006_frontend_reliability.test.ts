import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function walkFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

test('SL-006 AUD-P1-07: No read-to-write customer sync echo loop and catalog sync returns real diff', async () => {
  const appTsx = readSrc('frontend/App.tsx');
  const crmTsx = readSrc('frontend/pages/erp/CustomersCrmPage.tsx');
  const servicesCatalogTsx = readSrc('frontend/pages/erp/ServicesCatalogPage.tsx');

  // Verify subscribeCustomersFromFirestore callbacks do NOT echo fetched records right back into erpApi.syncCustomers
  const appCustSubIdx = appTsx.indexOf('subscribeCustomersFromFirestore(');
  const appAppsSubIdx = appTsx.indexOf('subscribeApplicationsFromFirestore(');
  assert.ok(appCustSubIdx > 0 && appAppsSubIdx > appCustSubIdx);
  const appCustBlock = appTsx.slice(appCustSubIdx, appAppsSubIdx);
  assert.equal(appCustBlock.includes('erpApi.syncCustomers'), false);
  assert.equal(appCustBlock.includes("CustomEvent('mun:customers-changed')"), false);

  const crmCustSubIdx = crmTsx.indexOf('subscribeCustomersFromFirestore(');
  const crmAppsSubIdx = crmTsx.indexOf('subscribeApplicationsFromFirestore(');
  assert.ok(crmCustSubIdx > 0 && crmAppsSubIdx > crmCustSubIdx);
  const crmCustBlock = crmTsx.slice(crmCustSubIdx, crmAppsSubIdx);
  assert.equal(crmCustBlock.includes('erpApi.syncCustomers'), false);

  // Verify ServicesCatalogPage handleSyncCatalog675 does not double-call syncMissingCatalogToFirestore
  const handleSyncIdx = servicesCatalogTsx.indexOf('const handleSyncCatalog675 =');
  const promptDelIdx = servicesCatalogTsx.indexOf('const promptDeleteService =', handleSyncIdx);
  assert.ok(handleSyncIdx > 0 && promptDelIdx > handleSyncIdx);
  const handleSyncBlock = servicesCatalogTsx.slice(handleSyncIdx, promptDelIdx);
  assert.equal(handleSyncBlock.includes('syncMissingCatalogToFirestore('), false);

  // Unit-test syncMissingCatalogToFirestore with mocked active session + fetch
  const realtimeMod = await import('../frontend/services/realtimeApiSync');
  const servicesMod = await import('../frontend/services/servicesFirestore');

  const prevWindow = (globalThis as Record<string, unknown>).window;
  const dispatched: string[] = [];
  const fetchCalls: string[] = [];
  const prevFetch = globalThis.fetch;

  class MockCustomEvent {
    type: string;
    detail: unknown;
    constructor(type: string, init?: { detail?: unknown }) {
      this.type = type;
      this.detail = init?.detail;
    }
  }

  (globalThis as Record<string, unknown>).CustomEvent = MockCustomEvent;
  (globalThis as Record<string, unknown>).window = {
    location: { origin: 'http://localhost:3000', protocol: 'http:' },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: (evt: { type?: string }) => {
      if (evt?.type) dispatched.push(evt.type);
      return true;
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
  };

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    fetchCalls.push(url);
    if (url.endsWith('/api/erp/services/sync-catalog')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            categoriesCount: 2,
            subcategoriesCount: 1,
            servicesCount: 2,
            codeRange: 'MC-1 to MC-2',
            legacyRemovedCount: 0,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/api/erp/service-categories')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: [{ code: 'CAT-1' }, { code: 'CAT-22' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/api/erp/service-subcategories')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: [{ code: 'SUB-1' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/api/erp/services')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: [
            { serviceId: 'SRV-1', categoryId: 22, deletedAt: null },
            { serviceId: 'SRV-2', categoryId: 22, deletedAt: null },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify({ success: true, data: [] }), { status: 200 });
  }) as typeof fetch;

  try {
    realtimeMod.setActiveServerApiSession({ authenticated: true, userId: 'MC2627110001', role: 'ADMIN' });
    const result = await servicesMod.syncMissingCatalogToFirestore({
      categories: [{ code: 'CAT-1' } as never],
      subcategories: [],
      services: [{ serviceId: 'SRV-1', categoryId: 1, deletedAt: null } as never],
      restoreDeleted: false,
    });
    assert.equal(result.createdCategories, 1);
    assert.equal(result.createdSubcategories, 1);
    assert.equal(result.createdServices, 1);
    assert.equal(result.rehomedServices, 1);
    assert.ok(fetchCalls.some((u) => u.endsWith('/api/erp/services/sync-catalog')));
    assert.ok(dispatched.includes(realtimeMod.API_SYNC_TOPICS.services));
  } finally {
    realtimeMod.setActiveServerApiSession({ authenticated: false });
    globalThis.fetch = prevFetch;
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  }
});

test('SL-006 AUD-P2-01: App routes are code-split via React.lazy + Suspense while LoginPage stays eager and entry chunk stays under 500 kB', () => {
  const appTsx = readSrc('frontend/App.tsx');
  assert.ok(appTsx.includes("import { LoginPage } from './pages/LoginPage';"));
  assert.ok(appTsx.includes('Suspense, lazy,'));
  assert.ok(appTsx.includes('<Suspense fallback={<PageLoadingFallback />}>'));
  assert.ok(appTsx.includes("const DashboardLayout = lazy(() =>"));
  assert.ok(appTsx.includes("const CustomersCrmPage = lazy(() =>"));
  assert.ok(appTsx.includes("const CustomerVerificationPage = lazy(() =>"));
  assert.ok(appTsx.includes("const PublicAppointmentBookingPage = lazy(() =>"));

  const assetsDir = path.join(ROOT, 'dist', 'assets');
  if (fs.existsSync(assetsDir)) {
    const indexChunks = fs
      .readdirSync(assetsDir)
      .filter((name) => /^index-[^.]+\.js$/.test(name));
    assert.ok(indexChunks.length >= 1, 'Expected built entry chunk dist/assets/index-*.js');
    for (const chunk of indexChunks) {
      const bytes = fs.statSync(path.join(assetsDir, chunk)).size;
      assert.ok(
        bytes < 500 * 1024,
        `Expected initial entry chunk ${chunk} to be < 500 KiB after code-splitting, got ${bytes} bytes`
      );
    }
  }
});

test('SL-006 AUD-P2-02: Shared visibility-aware polling coordinator + serverless SSE circuit breaker + hidden tab guards', async () => {
  const appTsx = readSrc('frontend/App.tsx');
  const verifyTsx = readSrc('frontend/pages/CustomerVerificationPage.tsx');

  // Verify hidden-tab timer guards in App.tsx and CustomerVerificationPage.tsx
  assert.ok(appTsx.includes('if (typeof document !== \'undefined\' && document.hidden) return;'));
  assert.ok(verifyTsx.includes('if (typeof document !== \'undefined\' && document.hidden) return;'));

  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevDocument = (globalThis as Record<string, unknown>).document;
  const prevEventSource = (globalThis as Record<string, unknown>).EventSource;

  let intervalCalls = 0;
  let clearedIntervals = 0;
  let eventSourceCreations = 0;
  const intervalCallbacks: Array<() => void> = [];
  const docState = { hidden: true };

  class MockEventSource {
    static readonly CLOSED = 2;
    readyState = 2; // Simulate closed/non-streaming serverless response
    private listeners = new Map<string, Array<() => void>>();
    constructor(_url: string, _opts?: unknown) {
      eventSourceCreations += 1;
      setTimeout(() => {
        for (const fn of this.listeners.get('error') ?? []) fn();
      }, 0);
    }
    addEventListener(type: string, fn: () => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    removeEventListener(type: string, fn: () => void) {
      const list = this.listeners.get(type) ?? [];
      this.listeners.set(
        type,
        list.filter((x) => x !== fn)
      );
    }
    close() {
      this.readyState = 2;
    }
  }

  (globalThis as Record<string, unknown>).EventSource = MockEventSource;
  (globalThis as Record<string, unknown>).document = {
    get hidden() {
      return docState.hidden;
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  (globalThis as Record<string, unknown>).window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: (cb: () => void) => {
      intervalCalls += 1;
      intervalCallbacks.push(cb);
      return intervalCalls;
    },
    clearInterval: () => {
      clearedIntervals += 1;
    },
  };

  const modPath = '../frontend/services/realtimeApiSync';
  const realtimeMod = await import(modPath);

  try {
    realtimeMod.setActiveServerApiSession({
      authenticated: true,
      userId: 'MC2627110001',
      role: 'ADMIN',
    });

    let fetchesA = 0;
    let fetchesB = 0;
    let fetchesC = 0;
    const unsubA = realtimeMod.subscribeApiResource(
      'topic:a',
      async () => {
        fetchesA += 1;
        return 1;
      },
      () => {},
      undefined,
      { pollIntervalMs: 5_000, immediate: true }
    );
    const unsubB = realtimeMod.subscribeApiResource(
      'topic:b',
      async () => {
        fetchesB += 1;
        return 2;
      },
      () => {},
      undefined,
      { pollIntervalMs: 5_000, immediate: true }
    );
    const unsubC = realtimeMod.subscribeApiResource(
      'topic:c',
      async () => {
        fetchesC += 1;
        return 3;
      },
      () => {},
      undefined,
      { pollIntervalMs: 5_000, immediate: true }
    );

    // Consolidated into ONE shared polling timer regardless of subscriber count
    assert.equal(intervalCalls, 1);
    const stats = realtimeMod.getRealtimeSyncStats();
    assert.equal(stats.pollSubscriberCount, 3);
    assert.equal(stats.sharedPollTimerActive, true);

    // Hidden tab skips polling ticks
    for (const cb of intervalCallbacks) cb();
    assert.equal(fetchesA, 1);
    assert.equal(fetchesB, 1);
    assert.equal(fetchesC, 1);

    // Visible tab triggers SSE handshake at most once and disables retries on failed handshake
    docState.hidden = false;
    const unsubD = realtimeMod.subscribeApiResource(
      'topic:d',
      async () => 4,
      () => {},
      undefined,
      { pollIntervalMs: 5_000, immediate: false }
    );
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(eventSourceCreations, 1);
    assert.equal(realtimeMod.getRealtimeSyncStats().sseDisabledForSession, true);

    unsubA();
    unsubB();
    unsubC();
    unsubD();
    assert.equal(clearedIntervals >= 1, true);
    assert.equal(realtimeMod.getRealtimeSyncStats().pollSubscriberCount, 0);
  } finally {
    realtimeMod.setActiveServerApiSession({ authenticated: false });
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWindow;
    if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDocument;
    if (prevEventSource === undefined) delete (globalThis as Record<string, unknown>).EventSource;
    else (globalThis as Record<string, unknown>).EventSource = prevEventSource;
  }
});

test('SL-006 AUD-P2-09 / AUD-P3-03 / AUD-P3-04: Zero window.open/alert/confirm, surfaced sync errors, and minDate declared before handler', () => {
  const frontendFiles = walkFiles(path.join(ROOT, 'frontend'));
  for (const file of frontendFiles) {
    const content = fs.readFileSync(file, 'utf8');
    const rel = path.relative(ROOT, file);
    assert.equal(/\bwindow\.open\s*\(/.test(content), false, `Forbidden window.open found in ${rel}`);
    assert.equal(/\bwindow\.alert\s*\(/.test(content), false, `Forbidden window.alert found in ${rel}`);
    assert.equal(/\bwindow\.confirm\s*\(/.test(content), false, `Forbidden window.confirm found in ${rel}`);
  }

  const apptWs = readSrc('frontend/pages/erp/AppointmentsWorkspacePage.tsx');
  assert.ok(apptWs.includes('href={publicBookingUrl}'));
  assert.ok(apptWs.includes('rel="noopener noreferrer"'));

  const crmTsx = readSrc('frontend/pages/erp/CustomersCrmPage.tsx');
  assert.equal(crmTsx.includes('syncCustomers(batch).catch(() => {})'), false);
  assert.equal(crmTsx.includes('syncCustomers([lockedCustomer]).catch(() => {})'), false);

  const pubBooking = readSrc('frontend/pages/PublicAppointmentBookingPage.tsx');
  const minDateDeclIdx = pubBooking.indexOf('const minDate =');
  const handlerIdx = pubBooking.indexOf('const handleBookAppointment =');
  assert.ok(minDateDeclIdx > 0 && handlerIdx > 0);
  assert.ok(minDateDeclIdx < handlerIdx, 'minDate must be declared before handleBookAppointment');
});
