# SAVE & LOAD PERFORMANCE AUDIT (`PERF-09`)

**Audit Mode:** STRICT READ-ONLY FORENSIC AUDIT  
**Repository:** `/app/applet`  
**Scope:** Root cause of historical ~5-minute save delays, synthetic benchmarks (`SAVE-PERF-01` / `PERF-03`), proven residual bottlenecks, potential scaling risks, and unmeasured production/browser telemetry.

---

## 1. Evidence Separation Matrix (Truthful Baseline)

| Metric Category | Basis | Status |
|---|---|---|
| **Code-Path Root Causes (Auth, Hashing, Hydration, Payloads)** | Direct source inspection (`firestoreRepo.ts`, `firebaseAdminDb.ts`, `erpRoutes.ts`, `app.ts`, `securityStore.ts`) | **CONFIRMED_CURRENT** / **FIXED_LOCALLY** |
| **Synthetic Save & Endpoint Benchmarks** | Prior `SAVE-PERF-01` & `PERF-03` local Mock Firestore / Express benchmarks + verified passing regression suites (`save_perf_01.test.ts`, `perf02_app_performance.test.ts`, `perf03_optimization_regression.test.ts`, `sl04_hydration_snapshot_perf.test.ts`) | **VERIFIED_LOCALLY (SYNTHETIC ONLY)** |
| **Live Production Latency (`https://app.muncomputer.org/`)** | Vercel Serverless cold starts, live `asia-south1` Firestore WAN RTT, real customer/app volume | **NOT_TESTED** |
| **Live Browser Frame/FPS & Interactive Render Timing** | `playwright_chromium_sl24_sl29.mjs` not executed; headless sandbox | **NOT_TESTED** |

---

## 2. Historical ~5-Minute Save Delay Root Causes vs `SAVE-PERF-01` / `PERF-03`

Direct inspection of `server/firestoreRepo.ts` (`4506–4762`), `server/app.ts` (`624–1345`), `server/firebaseAdminDb.ts`, and `SAVE_PERFORMANCE_FINAL_REPORT.md` confirms why historical saves stalled for minutes under production-scale Base64 customer data and how far local optimizations went:
1. **Unindexed Full-Store Canonical Hashing on Every Save (`FIXED_LOCALLY` in `SAVE-PERF-01`):** `commitDomainToFirestore` (`firestoreRepo.ts:4506–4762`) previously ran ~200 OpenSSL C++ hashing updates per document across ~6,179 records (~500 customers with 50KB Base64 photos + 2,000 apps + payments), double `Object.keys()` normalization, and `stripUndefinedDeep` on unchanged records. Current code uses buffered single-SHA1 (`writeCanonicalParts`), `rawSigMap` fast plain-JSON caching (`4583–4594`) with O(1) `STRING_SHA1_CACHE` substitution for photo blobs, and runs `stripUndefinedDeep` only on `changedOps` (`4608`). Synthetic `micro_noop_commitDomains` dropped from `399.26 ms` to `117.78 ms` (`-70.5%`), and 500-customer/2,000-app saves at `RTT=25ms` dropped from `793–1,150 ms` to `533–633 ms`.
2. **Serialized Firestore `tx.get` & Redundant Fence/Snapshot Writes (`FIXED_LOCALLY`):** `commitDirectOpsAtomic` (`1643–1653`) and `commitRecordRevisionsAtomic` (`6836`) now batch transaction reads in parallel, and `flushOpsInBatches` coalesces single-batch fence reads within 5s (`3489–3515`).
3. **Why Production Latency Can Still Multiply Severely (`POTENTIAL_RISK`):** Each ERP/Finance mutation still requires **4–5 sequential Firestore network round-trips** (idempotency transaction, atomic revision/unique-ref transaction, multi-domain commit batch, Stage-3 coordinator finalization, plus `hydrateAuthStateFromFirebase` / cold hydration on cold Vercel Lambdas). At high WAN RTT, cold-start hydration of ~90 Firestore collections (`5101–5198`), or Firestore contention retries, end-to-end save time still climbs dramatically outside mock `0ms`/`25ms` benchmarks.

---

## 3. Detailed Residual Performance Findings

### `FINDING-PERF-01` — Unscoped Cold-Start Hydration of ~90 Firestore Collections (`app.ts` & `firestoreRepo.ts`)
- **Finding ID:** `FINDING-PERF-01`
- **Severity:** `HIGH`
- **Exact File Path & Line Numbers:** `server/app.ts:407–448, 949–954, 1354–1400`; `server/firestoreRepo.ts:4962–5220`
- **Actual Code Behavior:** On a cold serverless instance, any non-auth runtime mutation triggers `ensureColdHydratedFn()` -> `hydrateAllStoresFromFirestore(storeBundle, { includeDeferredArchives: false })`, which sequentially/concurrently reads nearly **90 Firestore collections** (`5101–5198`) plus runs interrupted journal & cross-domain coordinator recovery (`4985–5009`) before the first mutating request can commit.
- **Reproducible Evidence:** Direct inspection of `server/app.ts:407–448, 949–954` and `server/firestoreRepo.ts:4962–5198`.
- **Root Cause:** Stateful singleton `StoreBundle` architecture in a stateless Vercel Serverless deployment requires full snapshot hydration into RAM per cold worker before safe domain diffing (`hydratedAnchors` gate at `firestoreRepo.ts:4529`).
- **Impact:** First cold-start ERP request / save incurs dozens of paginated Firestore reads + full snapshot hashing across every collection (`NOT_TESTED` on live Vercel Production, expected multi-second cold start).
- **Required Safe Repair:** Migrate high-frequency CRUD routes to direct scoped Firestore queries/writes (`commitRecordRevision` / `upsertEntityWithRevision`) rather than gating on full 90-collection `hydrateAllStoresFromFirestore` snapshots, while preserving journal/coordinator recovery on startup or cron.
- **Regression Test Required:** Cold-start `POST /api/erp/payments` benchmark under emulated network RTT measuring total collection reads executed.
- **Status:** `CONFIRMED_CURRENT`

---

### `FINDING-PERF-02` — Unscoped Full-Collection Auth Scans Every 30 Seconds (`AUTH-POT-04`)
- **Finding ID:** `FINDING-PERF-02` (`AUTH-POT-04`)
- **Severity:** `MEDIUM`
- **Exact File Path & Line Numbers:** `server/firebaseAdminDb.ts:3124–3278` (`hydrateAuthStateFromFirebase`)
- **Actual Code Behavior:** Every `30,000 ms` (`AUTH_HYDRATION_TTL_MS`), `hydrateAuthStateFromFirebase` runs unscoped full `.get()` queries across `auth_users`, `auth_sessions`, `auth_challenges`, and `otp_challenges` without `.where('status', '==', 'ACTIVE')` or expiry filters (`3177–3182`).
- **Reproducible Evidence:** Direct inspection of `server/firebaseAdminDb.ts:3124–3278`.
- **Root Cause:** Unfiltered full-collection reads used to keep in-memory `SecurityStore` maps synchronized.
- **Impact:** Linear `O(N)` read cost & latency growth on `/api/auth/*` and protected requests as historical `auth_challenges`, `otp_challenges`, and expired `auth_sessions` accumulate.
- **Required Safe Repair:** Add selective indexed queries (`status == 'ACTIVE'`, `consumed == false`, `expiresAt > now`) and scheduled TTL cleanup for expired challenges/sessions >24h old.
- **Regression Test Required:** Seed 1,000 expired challenges + 10 active records; assert hydration queries skip expired records.
- **Status:** `CONFIRMED_CURRENT`

---

### `FINDING-PERF-03` — Auth Factor Flows Trigger 31–45 Non-Coalesced Firestore Writes & Sync `bcrypt-12` CPU Stalls
- **Finding ID:** `FINDING-PERF-03`
- **Severity:** `MEDIUM`
- **Exact File Path & Line Numbers:** `server/authRoutes.ts` (Layer-1->4 challenge/audit/device/session writes); `server/app.ts:3158, 3247–3311`; `server/crypto.ts` (`bcrypt.hashSync` / `compareSync` with cost 12)
- **Actual Code Behavior:** Multi-step authentication (L1->L2->L3->L4) and password-change flows write per-step challenges, security logs, Phase 08 audit entries, device records, and sessions via sequential/non-batched Firestore writes plus triple local persistence hooks (`saveSnapshot()`, `persistSecurityState()`, `persistRuntimeState()` at `app.ts:3273, 3310–3311`), while synchronous `bcrypt-12` blocks Node's single event loop (~250–400ms CPU per hash/verify on serverless).
- **Reproducible Evidence:** Direct inspection of `server/app.ts:3158, 3247–3311` and test run durations (`auth_admin_repair`: 14.4s, `auth_manager_repair`: 36.0s, `persistence_password`: 39.7s, `security`: 75.0s).
- **Root Cause:** Synchronous `bcrypt` operations and non-coalesced security/audit/challenge persistence writes.
- **Impact:** Slower login/password-change responsiveness and blocked concurrent requests during `bcrypt-12` verification on shared serverless workers.
- **Required Safe Repair:** Use async `bcrypt.hash` / `bcrypt.compare` (already in Node event pool via libuv) and coalesce single-step challenge + audit writes into atomic `WriteBatch` commits (paired with `FINDING-ATOM-01`).
- **Regression Test Required:** Verify async bcrypt + batched audit commit preserves hash compatibility and passes `auth_*` suites faster without blocking concurrent `/api/health` calls.
- **Status:** `CONFIRMED_CURRENT`

---

### `FINDING-PERF-04` — Unpaginated Full-Dataset Payloads on `/api/erp/applications` & `/api/erp/reports/summary`
- **Finding ID:** `FINDING-PERF-04`
- **Severity:** `MEDIUM`
- **Exact File Path & Line Numbers:** `server/erpRoutes.ts:4823–4910, 8800–8890`; `APPLICATION_PERFORMANCE_FINAL_REPORT.md:159–161, 222–223`
- **Actual Code Behavior:** `GET /api/erp/applications` supports optional `?page=&limit=` (`4834–4838`), where paginated requests measured `~7.16 ms` in `PERF-03` synthetic tests. **However**, unpaginated `GET /api/erp/applications` calls return every matching enriched application (`4890–4896`), measuring **7.76 MB (~316.83 ms)** for 2,000 rows, and `GET /api/erp/reports/summary` (`8800–8890`) still returns full arrays of `pendingDocumentsApps`, `overdueSlaApps`, `followUps`, `deliveries`, `cancellations`, and `refunds` measuring **4.08 MB (~175.42 ms)** even after `PERF-03` hash-map indexing.
- **Reproducible Evidence:** Direct inspection of `server/erpRoutes.ts:4823–4910, 8800–8890` and `tests/perf02_app_performance.test.ts` (**3/3 PASS**) + `tests/perf03_optimization_regression.test.ts` (**3/3 PASS**).
- **Root Cause:** Backwards-compatible default unpaginated list responses and full nested summary arrays.
- **Impact:** Large JSON transfer & parse pauses on mobile browsers / slow connections whenever UI views request unpaginated `/applications` or `/reports/summary` (Vercel serverless response payload limit is also 4.5 MB — **a `7.76 MB` `/api/erp/applications` response exceeds Vercel's 4.5 MB serverless payload ceiling and will fail with HTTP 500/FUNCTION_PAYLOAD_TOO_LARGE in Production once application volume nears ~1,200+ rows!**).
- **Required Safe Repair:** Enforce default server pagination (`page=1&limit=50`) or compact field projection on `/api/erp/applications` & `/api/erp/reports/summary` across all frontend consumers, keeping aggregate counts server-side.
- **Regression Test Required:** Assert `GET /api/erp/applications` response byte size remains safely under Vercel's 4.5 MB limit (`<1 MB` default page) at 2,000+ rows.
- **Status:** `CONFIRMED_CURRENT`

---

### `FINDING-PERF-05` — Unmeasured Live Production & Browser FPS Metrics
- **Finding ID:** `FINDING-PERF-05`
- **Severity:** `MEDIUM` *(Audit visibility boundary)*
- **Exact File Path & Line Numbers:** `tests/playwright_chromium_sl24_sl29.mjs` (`NOT RUN`); `https://app.muncomputer.org/`
- **Actual Code Behavior:** Local synthetic benchmarks use `NODE_ENV=test` with in-memory adapters (`RTT=0ms` or simulated `25ms`). Real interactive browser paint timings, Core Web Vitals, Vercel cold starts, and `asia-south1` Firestore read/write latency under real production documents were not executed.
- **Reproducible Evidence:** Sandbox headless environment and read-only network isolation.
- **Root Cause:** Missing live Production access and Chromium test execution.
- **Impact:** Real user save latency ("5-minute save" UX check in Production) cannot be confirmed resolved solely from local `MockFirestore` runs.
- **Required Safe Repair:** Owner measures live P50/P95 save & load latencies in browser DevTools Network tab against `https://app.muncomputer.org/` (only after authorized repairs/deploy).
- **Regression Test Required:** Record real Chrome DevTools HAR timings for Login L1–L4, Dashboard load, Customer Save, Application Save, and Payment Save.
- **Status:** `NOT_TESTED`
