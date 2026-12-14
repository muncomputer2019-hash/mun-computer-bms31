# MUN COMPUTER ERP — AUTHENTICATION & AUTHORIZATION PERFORMANCE AUDIT

**Audit Scope:** CPU Blocking, Cold-Start & Warm Hydration Scaling, Remote Session Checks, Snapshot Hashing, Write Amplification, and Frontend Startup Fan-Out.  
**Measurement Method:** Isolated Node.js v22.23.5 benchmarks (`performance.now()`) + instrumented MockFirestore read/write counters (`Probe A`, `Probe C`, `Probe C3`). Live production Vercel latency (`https://app.muncomputer.org/`) is **`NOT VERIFIED`**.

---

## 1. MEASURED LATENCY & COST BENCHMARKS (LOCAL)

| Operation / Code Path | Measured Result (Local) | Scaling / Complexity | Risk & Impact |
| :--- | :--- | :--- | :--- |
| **`hashPassword()` (`bcryptjs` cost 12, `server/crypto.ts`)** | **`448.96 ms`** synchronous CPU | `O(2^12)` (~450 ms/call, single-threaded JS thread) | Blocks Node event loop on `/change-password`, `/set-password`, `/reset-password`, `POST /api/users`. 5 concurrent calls = `~2.2s` stall on one serverless worker. |
| **`verifyPassword()` (`bcryptjs` cost 12, `server/crypto.ts`)** | **`425.41 ms`** synchronous CPU | `O(2^12)` (~425 ms/call, single-threaded JS thread) | Runs on every `/login-credentials`, `/reauthenticate`, `/change-password`, and `verifyTotpManagementStepUp` (with `currentPassword`). Constant-time unknown-user dummy verify also takes `~425 ms`. |
| **AES-256-GCM Decrypt + RFC 6238 TOTP Validate (`Probe C`)** | **`0.64 ms`** | `O(1)` | Negligible CPU overhead (`<1 ms`). |
| **`hydrateAuthStateFromFirebase()` (`firebaseAdminDb.ts:3142–3278`)** | **50 docs: `2.76 ms`** \| **200 docs: `9.00 ms`** \| **500 docs: `29.15 ms`** (plus network RTT in prod!) | `O(N_users + N_sessions + N_auth_ch + N_otp_ch)` full-collection scans | Runs **every 30s (`AUTH_HYDRATION_TTL_MS = 30_000`)** on ANY `/api/auth/*` request. Unscoped `.get()` reads ALL expired/consumed challenges and historical sessions unless cleaned (`AUTH-POT-04`). Over live Firestore WAN RTT, large historical collections inflate `/api/auth/*` cold & 30s-warm latency and Firestore read billing. |
| **4-Layer First Login Firestore Ops (`Probe A`)** | **40 reads, 45 writes** across 4 HTTP calls | Multi-collection coordinator + audit logs per layer | High write amplification; increases risk of approaching Vercel 30s timeout during slow Firestore contention (`vercel.json` `maxDuration: 30`). |
| **Single `change-password` Firestore Ops (`Probe A`)** | **11 reads, 31 writes** (6 writes to `auth_users`, 21 to `crossDomainOperations`, 14 to `systemSecurityChunks`, 5 to `departments`) | Full security + runtime snapshot re-sync (`app.ts:3310–3311`) | Unnecessary redundant writes per password change (`AUTH-CONF-17`). |
| **`JSON.stringify` + SHA-1 Payload Hash (`Probe C3`, proxy for `stableHashWithPlainCheck`)** | **`2.08 ms`** for **2,500 records** (~315 KB) | `O(Total Fields)` recursive canonical walk (`firestoreRepo.ts:1521`) | Lightweight at ~2,500 records; grows linearly with dirty-domain check frequency on large historical tenants. |
| **Frontend Post-Login Startup (`frontend/App.tsx:783–1321`)** | **7 parallel REST calls** + **8 API/Firestore listeners** on dashboard mount | Immediate burst upon `authReadyForData` | Note: 7 concurrent REST hits trigger `requireAuth` remote session check (`app.ts:1823–1837`) on cold/warm serverless instances simultaneously before `remoteSessionCheckAt` populates! |

---

## 2. SPECIFIC BOTTLENECKS & TRADEOFFS IDENTIFIED

### 2.1 Synchronous `bcrypt.hashSync` / `bcrypt.compareSync` Event-Loop Blocking
- **Observation:** `bcryptjs` sync calls at cost factor `12` block the single-threaded Node.js event loop for **`~425–450 ms`** per password operation (`server/crypto.ts`). On a Vercel serverless instance handling multiplexed concurrent requests or simultaneous Stage 1 logins, a single login freezes health checks and in-flight API responses on that worker for almost half a second.
- **Safe Recommendation:** Switch `hashPassword` / `verifyPassword` to async `bcrypt.hash` / `bcrypt.compare` (or Node native `crypto.scrypt` async worker pool), yielding the event loop while preserving 100% compatibility with existing `$2b$12$` hashes in `SEEDED_HASHES` and Firestore `auth_users`.

### 2.2 30-Second Unscoped Auth Hydration (`AUTH_HYDRATION_TTL_MS = 30_000`)
- **Observation:** `server/firebaseAdminDb.ts:3124, 3177–3182` triggers 4 full-collection `.get()` queries (`auth_users`, `auth_sessions`, `auth_challenges`, `otp_challenges`) every 30 seconds on any `/api/auth/*` traffic. Note `auth_sessions`, `auth_challenges`, and `otp_challenges` have no `.where('expiresAt', '>', now)` or TTL policy in `hydrateAuthStateFromFirebase`.
- **Safe Recommendation:** Query `auth_sessions` with `.where('status', '==', 'ACTIVE')`, and filter `auth_challenges`/`otp_challenges` with `.where('consumed', '==', false)` (or `.where('expiresAt', '>', now)`) plus scheduled cleanup of expired docs older than 24h.

### 2.3 Security vs Latency Tradeoff: `3,000ms` `remoteSessionCheckAt` Cache (`AUTH-CONF-09`)
- **Observation:** `server/app.ts:1825–1837` skips `verifyActiveSessionInFirebase` for `3,000ms` on ERP/Finance/CSC/Reports/Appointments routes to save 3 Firestore `.get()` calls per request (`auth_sessions`, `auth_users`, `registeredDevices`). However, as verified in `Probe B`, this leaves a **3-second window** where a suspended/locked/revoked user continues receiving `200 OK` on warm ERP workers.
- **Safe Recommendation:** Either shorten or remove the cache on sensitive write mutations (`POST`/`PUT`/`PATCH`/`DELETE`), or subscribe/invalidate via a lightweight user-revocation version document / shorter 500ms budget where real-time lockout guarantees matter.

### 2.4 Redundant Multi-Domain Sync in `change-password` (`AUTH-CONF-17`)
- **Observation:** After explicitly persisting `auth_users` and `auth_sessions` in `assertRequiredAdminFirestoreWrite`, `POST /api/users/:id/change-password` (`server/app.ts:3247–3311`) emits three separate audit/log entries (`addSecurityLog`, `addPhase02Notification`, `recordBeforeAfterAudit`) AND calls both `persistSecurityState()` and `persistRuntimeState(undefined, false)`, inflating one password change to **31 Firestore writes** (6 redundant `auth_users` writes, 21 `crossDomainOperations` writes).
- **Safe Recommendation:** Coalesce the security log, notification, and phase08 audit into one coordinated commit, and avoid calling `persistSecurityState()` (which re-syncs all `auth_users`) + `persistRuntimeState()` when only `target` user + session docs changed.

### 2.5 Frontend Post-Login Burst (`frontend/App.tsx:791–799`)
- **Observation:** `loadPhase03Workspace` dispatches 7 concurrent `Promise.allSettled` calls immediately upon `authReadyForData`, followed by 8 subscription polls in `realtimeApiSync.ts` (`1150–1310`). Because `remoteSessionCheckAt` is initially empty on a fresh serverless instance, all initial parallel HTTP calls trigger concurrent `verifyActiveSessionInFirebase` reads until the first completes.
- **Safe Recommendation:** Stagger non-critical subscriptions (`dailyCash`, `notifications`, `tombstones`) slightly after `dashboard-summary` + `master-settings` resolve, or coalesce initial bootstrap metadata.
