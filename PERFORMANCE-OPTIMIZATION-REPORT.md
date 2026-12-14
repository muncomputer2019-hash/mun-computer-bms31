# PERFORMANCE OPTIMIZATION REPORT (`SL-006`)

**Target Environment Verified:** `LOCAL (AI Studio Sandbox / Vite Production Build)`  
**Live Browser / Production Network Telemetry:** `NOT VERIFIED`

---

## Finding 1 — `AUD-P1-07`: Removal of Customer Read-to-Write Echo Loops & Double Catalog Sync
- **Original Finding ID:** `AUD-P1-07`
- **Original Severity:** `P1`
- **Root Cause:** `CONFIRMED BUG` — `subscribeCustomersFromFirestore` callbacks in `frontend/App.tsx` and `frontend/pages/erp/CustomersCrmPage.tsx` echoed every fetched customer record back into `erpApi.syncCustomers`, creating redundant write storms on load, and `ServicesCatalogPage` double-called `syncMissingCatalogToFirestore` (which returned a no-op diff).
- **Status:** `FIXED AND TESTED`
- **Files Changed:** `frontend/App.tsx`, `frontend/pages/erp/CustomersCrmPage.tsx`, `frontend/pages/erp/ServicesCatalogPage.tsx`, `frontend/services/servicesFirestore.ts`
- **Exact Fix:**
  - Removed `erpApi.syncCustomers` and echo `CustomEvent('mun:customers-changed')` calls from `subscribeCustomersFromFirestore` callbacks in `App.tsx` and `CustomersCrmPage.tsx`.
  - Removed duplicate `syncMissingCatalogToFirestore` call from `handleSyncCatalog675` in `ServicesCatalogPage.tsx` and implemented real diff counting (`createdCategories`, `createdSubcategories`, `createdServices`, `rehomedServices`) in `servicesFirestore.ts`.
- **Before / After Behavior:**
  - *Before:* Loading customer subscriptions triggered redundant backend `syncCustomers` POST traffic on every read snapshot.
  - *After:* Subscriptions update UI state without write-back echo; catalog sync reports exact diffs.
- **Test Name & Result:** `SL-006 AUD-P1-07` in `tests/sl006_frontend_reliability.test.ts` — **PASS**.
- **Remaining Risk:** None locally.
- **Rollback Method:** Restore `frontend/App.tsx`, `frontend/pages/erp/CustomersCrmPage.tsx`, `frontend/pages/erp/ServicesCatalogPage.tsx`, and `frontend/services/servicesFirestore.ts`.

---

## Finding 2 — `AUD-P2-01`: Route-Level Code Splitting (`React.lazy` + `Suspense`) While Keeping `LoginPage` Eager
- **Original Finding ID:** `AUD-P2-01`
- **Original Severity:** `P2`
- **Root Cause:** `CONFIRMED BUG` — Eager static imports of all ERP, CSC, Finance, Reports, QA, and Master Settings pages inflated the initial JS entry bundle (~3 MB).
- **Status:** `FIXED AND TESTED`
- **Files Changed:** `frontend/App.tsx`, `vite.config.ts`
- **Exact Fix:** Converted workspace layouts, modals, and module pages in `frontend/App.tsx` to `React.lazy` wrapped in `<Suspense fallback={<PageLoadingFallback />}>`, configured vendor manualChunks in `vite.config.ts`, and kept `LoginPage` eagerly imported to preserve instant first-paint login and design lock compliance.
- **Before / After Behavior:**
  - *Before:* Initial JS bundle ~3 MB before login screen rendered.
  - *After:* Initial entry chunk `dist/assets/index-Cme6vM6r.js` reduced to **`160.16 kB` (`40.57 kB` gzip)** (`npm run build`, exit 0).
- **Test Name & Result:** `SL-006 AUD-P2-01` in `tests/sl006_frontend_reliability.test.ts` + `npm run build` — **PASS**.
- **Remaining Risk:** `vendor-pdf` (`629.87 kB` / `185.60 kB` gzip) and `vendor-firebase` (`575.69 kB` / `172.26 kB` gzip) remain separate lazy/vendor chunks >500 kB raw; both are loaded only as needed.
- **Rollback Method:** Restore `frontend/App.tsx` and `vite.config.ts`.

---

## Finding 3 — `AUD-P2-02`: Shared Visibility-Aware Polling Coordinator & Serverless SSE Circuit Breaker
- **Original Finding ID:** `AUD-P2-02`
- **Original Severity:** `P2`
- **Root Cause:** `CONFIRMED BUG` — Multiple subscribers created independent `setInterval` timers without `document.hidden` guards, and failed serverless SSE handshakes caused endless reconnect loops.
- **Status:** `FIXED AND TESTED`
- **Files Changed:** `frontend/services/realtimeApiSync.ts`, `frontend/App.tsx`, `frontend/pages/CustomerVerificationPage.tsx`
- **Exact Fix:** Consolidated polling in `realtimeApiSync.ts` into a single shared coordinator timer (`sharedPollTimerActive`, 1 interval regardless of subscriber count), added `document.hidden` guards in `App.tsx`, `CustomerVerificationPage.tsx`, and `realtimeApiSync.ts`, and added an SSE session circuit breaker (`sseDisabledForSession = true` on failed handshake).
- **Before / After Behavior:**
  - *Before:* N subscribers spawned N timers and repeatedly opened failing `EventSource` connections on serverless.
  - *After:* 1 shared timer serves all subscribers, hidden tabs skip polling ticks, and failed SSE closes once without retry storms.
- **Test Name & Result:** `SL-006 AUD-P2-02` in `tests/sl006_frontend_reliability.test.ts` — **PASS**.
- **Remaining Risk:** None locally.
- **Rollback Method:** Restore `frontend/services/realtimeApiSync.ts`, `frontend/App.tsx`, and `frontend/pages/CustomerVerificationPage.tsx`.

---

## Finding 4 — `AUD-P2-09`, `AUD-P3-03`, `AUD-P3-04`: Iframe-Safe Navigation, Surfaced Errors & Declaration Ordering
- **Original Finding IDs:** `AUD-P2-09`, `AUD-P3-03`, `AUD-P3-04`
- **Original Severities:** `P2`, `P3`, `P3`
- **Root Cause:** `CONFIRMED BUG` — `window.open` conflicted with iframe constraints; `CustomersCrmPage.tsx` / `erpFirestore.ts` swallowed async sync errors with `.catch(() => {})`; `PublicAppointmentBookingPage.tsx` declared `minDate` after `handleBookAppointment`.
- **Status:** `FIXED AND TESTED`
- **Files Changed:** `frontend/pages/erp/AppointmentsWorkspacePage.tsx`, `frontend/pages/erp/CustomersCrmPage.tsx`, `frontend/services/erpFirestore.ts`, `frontend/pages/PublicAppointmentBookingPage.tsx`
- **Exact Fix:** Replaced `window.open` with `<a href={publicBookingUrl} target="_blank" rel="noopener noreferrer">`, removed swallowed `.catch(() => {})` on customer sync calls to surface non-blocking error feedback, and moved `minDate` declaration before `handleBookAppointment`.
- **Before / After Behavior:**
  - *Before:* Popup blocked in iframe, silent sync failures, TDZ/ordering risk on `minDate`.
  - *After:* Zero `window.open`/`window.alert`/`window.confirm` across `frontend/`, errors surfaced cleanly, `minDate` initialized before handler.
- **Test Name & Result:** `SL-006 AUD-P2-09 / AUD-P3-03 / AUD-P3-04` in `tests/sl006_frontend_reliability.test.ts` — **PASS**.
- **Remaining Risk:** None locally.
- **Rollback Method:** Restore the 4 affected frontend files.
