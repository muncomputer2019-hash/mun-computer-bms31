# DEVIL'S ADVOCATE — FINAL CONSOLIDATED READ-ONLY RE-AUDIT

**Audit Mode:** Independent Devil's Advocate | Strict Read-Only | Zero Source, Config, Rule, or Database Modification  
**Audit Date:** 2026-12-14  
**Primary Accounts Audited:** Master Admin `MC2627110001` (`SARMINA KHATUN`) & Manager `MC2627110002` (`MAMUN REJA`) *(incorrect ID `MC2627120001` excluded as Manager; observed only as a seeded/test `STAFF` ID)*  
**Production Target (`NOT VERIFIED`):** `https://app.muncomputer.org/` | Firebase `appmuncomputerorg` / `(default)` / `asia-south1`  
**Windows Reference Repository (`NOT VERIFIED`):** `C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE` (`muncomputer2019-hash/mun-computer-bms`)

---

## DELIVERABLE 1 — REPOSITORY IDENTITY, BRANCH, COMMIT SHA & WORKING-TREE STATUS

| Attribute | Observed State in `/app/applet` | Verification Status |
| :--- | :--- | :--- |
| **Workspace Path** | `/app/applet` | **PASS (LOCAL)** |
| **Git Repository** | **NOT A GIT REPOSITORY** (`git status -sb` -> `fatal: not a git repository (or any of the parent directories): .git`; `.git/` directory absent) | **CONFIRMED (`ENVIRONMENT_MISMATCH`)** |
| **Branch & Commit SHA** | **NONE / UNAVAILABLE** in `/app/applet` (no `.git` metadata; provenance relies on 21 `.backups/<timestamp>/` snapshots up to `20261214T113200Z` and file SHA-256 hashes) | **NOT VERIFIED** |
| **App Package / Metadata** | `package.json`: `react-example` `1.1.0`; `metadata.json`: `"name": "mun-computer-bms31"` | **PASS (LOCAL)** |
| **Firebase Project Configs** | `.firebaserc` -> `"default": "appmuncomputerorg"`; `/firebase-applet-config.json` -> `"projectId": "tensile-setup-mbcxw"`, `"firestoreDatabaseId": "ai-studio-muncomputerbms31-baf6cc03-2c5b-4601-9b1a-b4739897e867"` | **CONFIRMED (`ENVIRONMENT_MISMATCH`)** |
| **Locked Login UI Integrity** | SHA-256 bit-for-bit match on `frontend/pages/LoginPage.tsx` (`4427536c...`), `frontend/css/login-lock.css` (`30d561c...` / `30d5561c...`), `frontend/components/BrandLogo.tsx` (`dc9592c5...`), `frontend/assets/brand.ts` (`97432caa...`), `tests/login_ui_lock.test.ts` (`1c513fd4...`), `docs/LOGIN-DESIGN-LOCK.md` (`4efb2c83...`) | **PASS (LOCAL)** |
| **Parity with Windows Reference Repo** | `C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE` and live `https://app.muncomputer.org/` are inaccessible from this Linux sandbox; changes in `/app/applet` CANNOT be assumed present in Windows GitHub ref or Production | **NOT VERIFIED (`ENVIRONMENT_MISMATCH`)** |

**Exact SHA-256 Parity Check Across All 5 Prior Repair Reports + Lock Baseline:**  
All **29** AFTER-repair checksums recorded across `AUTH_ADMIN_REPAIR_FINAL_REPORT.md` (`AUTH-01`), `AUTH_MANAGER_REPAIR_FINAL_REPORT.md` (`AUTH-02`), `AUTH_FIRST_LOGIN_PASSWORD_FINAL_REPORT.md` (`AUTH-03`), `SAVE_PERFORMANCE_FINAL_REPORT.md` (`SAVE-PERF-01`), and `APPLICATION_PERFORMANCE_FINAL_REPORT.md` (`PERF-03`) match current `/app/applet` files **100% bit-for-bit** (e.g., `server/authRoutes.ts` `a599edd5...`, `server/app.ts` `d0f1aedc...`, `server/firebaseAdminDb.ts` `a81860d9...`, `server/firestoreRepo.ts` `39fc43d4...`, `server/securityStore.ts` `b1f84872...`, `server/erpRoutes.ts` `a0b78460...`, `server/finance/financeRoutes.ts` `65388faa...`, `frontend/App.tsx` `b34a779d...`). `AUTH_COMPLETE_DEFECT_REGISTER.md` and `AUTH_17_DEFECTS_MASTER_REPAIR_PLAN.md` were generated on this exact frozen post-`PERF-03` snapshot.

**Baseline Suite Checks Run Read-Only in Current Session:**
- `npm run lint` (`tsc --noEmit`): **PASS** (exit `0`). *(Note: ESLint `eslint.config.mjs` ignores `frontend/**/*`, `server/**/*`, `src/**/*`, `tests/**/*`.)*
- Targeted 10-suite run (`npx tsx --test tests/login_ui_lock.test.ts tests/auth_admin_repair.test.ts tests/auth_manager_repair.test.ts tests/auth_first_login_persistence_repair.test.ts tests/save_performance_repair.test.ts tests/application_performance_repair.test.ts tests/persistence_password.test.ts tests/sl01_20_hardening.test.ts tests/phase2_auth_and_sync.test.ts tests/real_firestore_emulator_integration.test.ts`): **27 PASS, 2 FAIL, 1 SKIP**:
  - `login_ui_lock.test.ts`, `auth_admin_repair.test.ts`, `auth_manager_repair.test.ts`, `auth_first_login_persistence_repair.test.ts`, `save_performance_repair.test.ts`, `application_performance_repair.test.ts`: **ALL PASS**.
  - `tests/persistence_password.test.ts` (2 subtests): **FAIL** (`Expected TOTP secret for MC2627120001` at `tests/persistence_password.test.ts:217`).
  - `tests/real_firestore_emulator_integration.test.ts`: **SKIP** (Firestore emulator not running locally).

---

## DELIVERABLE 2 — CONSOLIDATED FINDING-BY-FINDING COMPARISON TABLE (ALL 29 ITEMS)

**Allowed Classification Enum Only:** `CONFIRMED_CURRENT`, `ALREADY_FIXED_LOCALLY`, `REGRESSION`, `STALE_FINDING`, `NOT_REPRODUCED`, `NOT_TESTED`, `ENVIRONMENT_MISMATCH`

| Finding ID | Register Severity | 5 Prior Reports Status | Current Classification (`LOCAL`) | Live Repro / Source Check Result in This Audit |
| :--- | :--- | :--- | :--- | :--- |
| **`AUTH-CONF-01`** | `HIGH` | Unaddressed (`AUTH-03` fixed pwd flag sync only) | **`CONFIRMED_CURRENT`** | **Reproduced (`200` on Inst B `/api/sessions` after `/api/auth/logout` on Inst A)**; 8 revocation handlers iterate local RAM only |
| **`AUTH-CONF-02`** | `HIGH` | Unaddressed | **`CONFIRMED_CURRENT`** | Inspected `server/app.ts:3076-3106`: `firebasePasswordVerified` bypasses `verifyPassword` with no `authTime` recency check |
| **`AUTH-CONF-03`** | `HIGH` | Unaddressed (`sl01_20` test flipped earlier) | **`CONFIRMED_CURRENT`** | **Reproduced (`4` `TRUSTED` devices across Admin/Mgr/Staff1/Staff2; `200 OK` on 4th)**; `registerOrTouchDevice` hardcodes `TRUSTED` |
| **`AUTH-CONF-04`** | `HIGH` | Unaddressed | **`CONFIRMED_CURRENT`** | **Reproduced (`pendingTotpSecretEncrypted` stayed `true` in Firestore after reset -> `confirm-setup` `200 OK` with pre-reset secret)** |
| **`AUTH-CONF-05`** | `HIGH` | Unaddressed | **`CONFIRMED_CURRENT`** | **Reproduced (`[200, 200]` concurrent single-use recovery-code replay across Inst A & Inst B under 30ms MockFirestore latency)** |
| **`AUTH-CONF-06`** | `HIGH` | Unaddressed | **`CONFIRMED_CURRENT`** | **Reproduced (`200 OK` narrow STAFF reading Manager-owned `INV-DA-9991`, `RCP-DA-9991`, `payments`+`expenses`, `CUST-DA-OTHER`)** |
| **`AUTH-CONF-07`** | `HIGH` | Unaddressed | **`CONFIRMED_CURRENT`** | **Reproduced (`200 OK` narrow STAFF accessing `GET /api/csc/workspace`)** |
| **`AUTH-CONF-08`** | `MEDIUM` | Unaddressed | **`CONFIRMED_CURRENT`** | **Reproduced (`200 OK` on `POST /api/auth/totp/setup` with empty body `{}` right after login; `window: 1` replayable)** |
| **`AUTH-CONF-09`** | `MEDIUM` | Unaddressed | **`CONFIRMED_CURRENT`** | **Reproduced (`200 OK` on Inst B `/api/erp/customers` within 3s after Admin locked `MC2627110002` on Inst A)** |
| **`AUTH-CONF-10`** | `MEDIUM` | **Caused by `AUTH-02` narrowing** (`MC2627120001` broke) | **`CONFIRMED_CURRENT`** *(also **`REGRESSION`** vs `persistence_password.test.ts`)* | **Reproduced (`200 OK` login completion for `STAFF` at Stage 3 `/verify-sms-otp` with zero TOTP; breaks 2 `persistence_password.test.ts` subtests)** |
| **`AUTH-CONF-11`** | `MEDIUM` | Unaddressed | **`CONFIRMED_CURRENT`** | Inspected `securityStore.ts:705-734, 831-859` & `app.ts:1967-1990`: Manager seed lacks `mustChangePassword`; `requireAuth` omits `isFirstLogin` |
| **`AUTH-CONF-12`** | `MEDIUM` | Unaddressed | **`CONFIRMED_CURRENT`** | **Reproduced (Manager `POST /api/v1/reports/templates` `roleScope: "ADMIN"` -> `201`; `PUT` on Admin template -> `200`)** |
| **`AUTH-CONF-13`** | `MEDIUM` | Unaddressed | **`CONFIRMED_CURRENT`** | **Reproduced (narrow STAFF `POST /api/erp/notifications/mark-all-read` -> `200 OK`, mutating shared unread state globally)** |
| **`AUTH-CONF-14`** | `MEDIUM` | Unaddressed | **`CONFIRMED_CURRENT`** | **Reproduced (`POST /api/v1/security/backups/create` -> `201` with zero OTP; `otp/sensitive-challenge` is RAM-only)** |
| **`AUTH-CONF-15`** | `LOW` | Unaddressed | **`CONFIRMED_CURRENT`** | Inspected `authRoutes.ts:3312-3313, 3407-3408` missing `refreshUserRecordFromFirebase` + 30s `AUTH_HYDRATION_TTL_MS` |
| **`AUTH-CONF-16`** | `LOW` | Unaddressed | **`CONFIRMED_CURRENT`** | Inspected `navigation.ts:102-483` & `App.tsx:1905-1916`: 5 nav items omit `requiredPermission`; `reports.VIEW` vs `report.view` mismatch |
| **`AUTH-CONF-17`** | `MEDIUM` | Unaddressed (`SAVE-PERF-01` excluded auth) | **`CONFIRMED_CURRENT`** | **Reproduced (`15 writes / 8 reads` in clean harness on `change-password`; `31 writes` under dirty stores); sync `bcrypt-12` blocks loop** |
| **`AUTH-POT-01`** | `LOW` | Unaddressed | **`CONFIRMED_CURRENT`** *(conditional boundary)* | Inspected `authRoutes.ts:1973/2003, 2904/2935, 3258/3268, 3327/3331, 3424/3429`: two separate `Date.now()` calls across 30s tick |
| **`AUTH-POT-02`** | `LOW` | Unaddressed | **`CONFIRMED_CURRENT`** *(conditional multi-doc)* | Inspected `firebaseAdminDb.ts:1668-1679, 2469-2486, 2807-2826`: alias merge omits `totpEnrolledAt` vs `totpResetAt`; silent `catch {}` |
| **`AUTH-POT-03`** | `MEDIUM` | Unaddressed | **`CONFIRMED_CURRENT`** *(unscoped write IDOR)* | Inspected `erpRoutes.ts:6913-6939` & `7147-7200`: `POST /archive` and `POST /payments` omit `canAccessApplication(actor, application)` |
| **`AUTH-POT-04`** | `LOW` | Unaddressed (`PERF-03` skipped auth hydration) | **`CONFIRMED_CURRENT`** *(O(N) scaling)* | Inspected `firebaseAdminDb.ts:3124, 3177-3182`: unscoped full-collection `.get()` on all 4 auth collections every 30s |
| **`AUTH-NR-01`** | `LOW` | `AUTH-01` & `AUTH-02` verified Admin/Mgr | **`NOT_REPRODUCED`** *(for Admin/Mgr; `STAFF` is `CONF-10`)* | Verified in `authRoutes.ts:1447-2212` + passing `auth_admin_repair` & `auth_manager_repair` tests; `401` prior to Stage 4 |
| **`AUTH-NR-02`** | `LOW` | `AUTH-03` verified when flag set | **`NOT_REPRODUCED`** | Verified in `app.ts:1967-1990, 3050-3348` + passing `auth_first_login_persistence_repair.test.ts` |
| **`AUTH-NR-03`** | `LOW` | Prior SL hardening | **`NOT_REPRODUCED`** | Verified in `frontend/services/clientAuth.ts:350-452` (`410` stubs) + passing `sl01_20_hardening.test.ts` static audit |
| **`AUTH-NR-04`** | `LOW` | `PERF-03` preserved Finance RBAC | **`NOT_REPRODUCED`** | Verified in `financeRoutes.ts:59-95`, `backupRoutes.ts:34-375`, `oidcAuthMiddleware.ts:54-138` |
| **`AUTH-NT-01`** | `HIGH` | `NOT VERIFIED` | **`NOT_TESTED`** | Live `https://app.muncomputer.org/` unreachable from sandbox |
| **`AUTH-NT-02`** | `HIGH` | `NOT VERIFIED` | **`ENVIRONMENT_MISMATCH`** *(and `NOT_TESTED`)* | `.firebaserc` = `appmuncomputerorg` vs `firebase-applet-config.json` = `tensile-setup-mbcxw`; live Firestore/rules unreachable |
| **`AUTH-NT-03`** | `HIGH` | `NOT VERIFIED` | **`NOT_TESTED`** | Live Vercel env vars (`TOTP_ENCRYPTION_KEY`, `SESSION_SECRET`, `FAST2SMS_API_KEY`, `*_PREVIOUS`) inaccessible |
| **`AUTH-NT-04`** | `LOW` | `NOT VERIFIED` | **`NOT_TESTED`** | No staging deployment/database configured or accessible |

---

## DELIVERABLE 3 — EXACT SOURCE EVIDENCE FOR ALL 29 FINDINGS

1. **`AUTH-CONF-01`**:
   - **Files/Lines:** `server/authRoutes.ts:3008–3024` (`/reset-password`), `3521–3538` (`/admin/reset-authenticator/:userId`); `server/app.ts:3175–3252` (`/change-password`), `3442–3460` (`/set-password`), `3614–3632` (`/status`), `3726–3741` (`DELETE /users/:id`), `4458–4537` (`GET /api/sessions`, `DELETE /api/sessions/:id`); `server/phase08/phase08Routes.ts:1154–1170` (`/emergency/lock-user`), `1220–1233` (`/emergency/revoke-all-sessions`).
   - **Mechanism & Fresh Repro:** Every revocation loop checks `store.sessions.entries()` in worker RAM without querying Firestore `auth_sessions`, and `admin/reset-authenticator` / `emergency/revoke-all-sessions` do not persist `sessionsRevokedAfter` or `totpResetAt`. Furthermore, `/api/sessions` and `/api/sessions/:id` (`server/app.ts:4458–4537`) only use `requireAuth` (not `strictAuth`). In multi-instance probe: Manager (`MC2627110002`) logged in on Inst B, executed `POST /api/auth/logout` on Inst A (`200`), then immediately called `GET /api/sessions` on Inst B -> **`200 OK`** (while `strictAuth` `/api/auth/sessions` returned `401`).
2. **`AUTH-CONF-02`**:
   - **Files/Lines:** `server/app.ts:3076–3106` (`POST /api/users/:id/change-password`).
   - **Mechanism:** Line `3102` checks `if (!cleanCurrent || (!verifyPassword(cleanCurrent, target.passwordHash) && !firebasePasswordVerified))`. Any valid Firebase ID token matching `target.firebaseUid`, `target.email`, or `sarminakhatun482@gmail.com` sets `firebasePasswordVerified = true` without verifying `decoded.authTime` recency, letting any non-empty `currentPassword` bypass `verifyPassword`.
3. **`AUTH-CONF-03`**:
   - **Files/Lines:** `server/phase08/phase08Store.ts:582–661` (`registerOrTouchDevice`), specifically lines `606–608`, `622`, `652`, vs `709–810` (`approveOrRecoverDevice`).
   - **Mechanism & Fresh Repro:** Line `606–608` promotes `PENDING_VERIFICATION` to `TRUSTED`, line `622` hardcodes `const status: ... = 'TRUSTED'`, and line `652` hardcodes `const quotaExceeded = false`. Fresh probe across Admin (`MC2627110001`), Manager (`MC2627110002`), Staff1 (`MC2627120001`), Staff2 (`MC2627120002`) with 4 distinct fingerprints yielded **`4` `TRUSTED` devices** in `GET /api/v1/security/devices` and `200 OK` on the 4th device.
4. **`AUTH-CONF-04`**:
   - **Files/Lines:** `server/authRoutes.ts:3514–3519` (`admin/reset-authenticator`), `3228–3230` (`handleConfirmTotpSetup`); `server/firebaseAdminDb.ts:1630–1633` (`syncUserRecordToFirebase`).
   - **Mechanism & Fresh Repro:** `admin/reset-authenticator` clears `totpSecretEncrypted`, `totpEnabled`, `totpEnrolledAt`, `lastTotpStepUsed`, `recoveryCodeHashes`, but omits `target.pendingTotpSecretEncrypted = undefined`. Fresh probe: `POST /api/auth/totp/setup` -> `POST /api/auth/admin/reset-authenticator/:userId` (`200`) -> `mem.docs['auth_users'][userId].pendingTotpSecretEncrypted` remained `true` -> re-login + `POST /api/auth/totp/confirm-setup` with the **pre-reset** TOTP code returned **`200 OK`**.
5. **`AUTH-CONF-05`**:
   - **Files/Lines:** `server/authRoutes.ts:1863–2026, 2204–2212` (`/verify-totp`), `2881–2984` (`/reset-password`), `3312–3355` (`/totp/verify-code`), `3407–3456` (`/recovery-codes/regenerate`).
   - **Mechanism & Fresh Repro:** `consumeAuthChallengeInFirebase` locks `auth_challenges/<id>` only, not `auth_users/<userId>`. Concurrent `Promise.all` `POST /api/auth/verify-totp` calls to Inst A and Inst B with two distinct `ch3` tokens and the **same single-use recovery code** under 30ms MockFirestore `auth_users` latency returned **`[200, 200]`**.
6. **`AUTH-CONF-06`**:
   - **Files/Lines:** `server/erpRoutes.ts:1062–1095` (`GET /api/erp/customers/:customerId`), `7006–7012` (`GET /api/erp/deliveries`), `7014–7086` (`GET /api/erp/invoices`), `7088–7127` (`GET /api/erp/receipts`), `7129–7145` (`GET /api/erp/payments`), `8800–8890` (`GET /api/erp/reports/summary`).
   - **Mechanism & Fresh Repro:** Fresh probe as narrow `STAFF` (lacking `applications.VIEW`, `expenses.VIEW`, `transactions.VIEW`) targeting Manager-owned `CUST-DA-OTHER` / `APP-DA-OTHER` / `TXN-DA-9991` / `INV-DA-9991` / `RCP-DA-9991` and shop expense `EXP-DA-9991`: `GET /api/erp/invoices` leaked `INV-DA-9991` (`200`), `GET /api/erp/receipts` leaked `RCP-DA-9991` (`200`), `GET /api/erp/payments` returned `{ status: 200, hasPayments: true, hasExpenses: true }`, and `GET /api/erp/customers/CUST-DA-OTHER` returned `apps: 1, payments: 1` (`200`).
7. **`AUTH-CONF-07`**:
   - **Files/Lines:** `server/cscRoutes.ts:254–311` (`GET /api/csc/workspace`).
   - **Mechanism & Fresh Repro:** Checks only `requireAuth` and `actor.role === 'CUSTOMER'`, omitting operator `csc.*` / `customers.VIEW` permission checks. Fresh probe as narrow `STAFF`: **`200 OK`**.
8. **`AUTH-CONF-08`**:
   - **Files/Lines:** `server/authRoutes.ts:3123–3172` (`verifyTotpManagementStepUp`), `3174–3177` (`/totp/setup`), `3361–3371` (`/totp/disable`).
   - **Mechanism & Fresh Repro:** `reauthenticatedUntil` is set to `now + 10m` at login (`1713, 2166`), and line `3134/3162` returns `actor` without checking password/TOTP whenever `recentReauth` is true; line `3147–3155` also omits `lastTotpStepUsed` anti-replay. Fresh probe: `POST /api/auth/totp/setup` with empty `{}` right after login returned **`200 OK`**.
9. **`AUTH-CONF-09`**:
   - **Files/Lines:** `server/app.ts:1516, 1756, 1806` (`REMOTE_SESSION_VERIFY_CACHE_TTL_MS = 3_000`, `strictAuth = false`).
   - **Mechanism & Fresh Repro:** ERP/business routes use `requireAuth` (`strictAuth = false`), caching session/user validity for `3,000 ms`. Fresh probe: Manager warmed `GET /api/erp/customers` on Inst B -> Admin `PUT /api/users/MC2627110002/status` `LOCKED` on Inst A -> immediate `GET /api/erp/customers` on Inst B returned **`200 OK`**.
10. **`AUTH-CONF-10`**:
    - **Files/Lines:** `server/authRoutes.ts:1645–1713` (`POST /api/auth/verify-sms-otp`).
    - **Mechanism & Fresh Repro:** Line `1649` enforces Layer 4 TOTP ONLY if `Boolean(user.totpEnabled || isCanonicalAdmin || isCanonicalManager)`. Fresh probe: `STAFF` (`MC2627120001` / `MC2627120002`) completed login at `/verify-sms-otp` (`200 OK`, `hasUser: true`, no TOTP challenge), AND `tests/persistence_password.test.ts` subtests 14 & 15 **FAILED** locally (`Expected TOTP secret for MC2627120001`).
11. **`AUTH-CONF-11`**:
    - **Files/Lines:** `server/securityStore.ts:705–734, 831–859` vs `668–669, 816–817`; `server/app.ts:1967–1990`.
    - **Mechanism:** Seeded `MC2627110002` initializes without `mustChangePassword`/`passwordMigrationRequired`/`isFirstLogin`, and `requireAuth` checks `user.mustChangePassword || user.passwordMigrationRequired` while omitting `user.isFirstLogin`.
12. **`AUTH-CONF-12`**:
    - **Files/Lines:** `server/reports/reportRoutes.ts:331–399` (`POST /templates`), `401–445` (`PUT /templates/:code`), `488–519` (`DELETE /templates/:code`).
    - **Mechanism & Fresh Repro:** `POST /templates` takes `roleScope` directly from `req.body` without Admin check; `PUT`/`DELETE` omit `createdBy` / `roleScope === 'ADMIN'` ownership guard. Fresh probe: Manager `POST /api/v1/reports/templates` with `roleScope: "ADMIN"` returned **`201`** (`roleScope: "ADMIN"`), and Manager `PUT` on Admin-created template returned **`200 OK`**.
13. **`AUTH-CONF-13`**:
    - **Files/Lines:** `server/erpRoutes.ts:8754–8777` (`PATCH /notifications/:id/read`), `8779–8798` (`POST /notifications/mark-all-read`).
    - **Mechanism & Fresh Repro:** Both mutating endpoints require only `notifications.VIEW` and overwrite global `erp.notifications` without per-user read state or ownership filtering. Fresh probe: narrow `STAFF` `POST /api/erp/notifications/mark-all-read` returned **`200 OK`**.
14. **`AUTH-CONF-14`**:
    - **Files/Lines:** `server/phase08/phase08Routes.ts:384–396` (`/otp/sensitive-challenge`), `261–293` (`PUT /settings`), `1848–1925` (`POST /backups/create`).
    - **Mechanism & Fresh Repro:** `/otp/sensitive-challenge` writes to RAM `securityStore.otpChallenges` only (no `syncOtpChallengeToFirebase`), and `/backups/create` + `PUT /settings` never verify any OTP challenge. Fresh probe: Admin `POST /api/v1/security/backups/create` without any challenge returned **`201 Created`**.
15. **`AUTH-CONF-15`**:
    - **Files/Lines:** `server/authRoutes.ts:3312–3313` (`/totp/verify-code`), `3407–3408` (`/recovery-codes/regenerate`); `server/firebaseAdminDb.ts:3124` (`AUTH_HYDRATION_TTL_MS = 30_000`).
    - **Mechanism:** Both endpoints read cached `req.authUser!` without calling `refreshUserRecordFromFirebase`, exposing a 30s cross-worker stale `lastTotpStepUsed` / `totpSecretEncrypted` window.
16. **`AUTH-CONF-16`**:
    - **Files/Lines:** `frontend/modules/navigation.ts:102–109, 302–309, 321–328, 419–426, 454, 464, 467–483`; `frontend/App.tsx:1905–1916`.
    - **Mechanism:** `isAuthorizedForPage` defaults to `true` when `requiredPermission` is absent (5 items omit it), and QA items check `'reports.VIEW'` while BI reports use `'report.view'`.
17. **`AUTH-CONF-17`**:
    - **Files/Lines:** `server/app.ts:3247–3311` (`change-password`); `server/crypto.ts:180–215` (`bcrypt-12` `hashSync`/`compareSync`).
    - **Mechanism & Fresh Repro:** `change-password` runs `assertRequiredAdminFirestoreWrite` (`auth_users` + `auth_sessions`) then also calls `persistSecurityState()` AND `persistRuntimeState(undefined, false)`. Fresh probe in clean minimal MockDb counted **`15` Firestore writes + `8` reads** per single `change-password` call (`31` writes in populated runtime harness). Sync `bcrypt-12` blocks Node's event loop ~425–449 ms per hash/verify.
18. **`AUTH-POT-01`**: `server/authRoutes.ts:1973 & 2003, 2904 & 2935, 3258 & 3268, 3327 & 3331, 3424 & 3429` — `totp.validate()` and `Math.floor(Date.now() / 30_000)` evaluate `Date.now()` separately across a potential 30s tick boundary.
19. **`AUTH-POT-02`**: `server/firebaseAdminDb.ts:1668–1679, 2469–2486, 2807–2826` — alias merge does not compare `totpEnrolledAt` vs `totpResetAt`, and alias `.get()` probes swallow errors (`catch {}`).
20. **`AUTH-POT-03`**: `server/erpRoutes.ts:6913–6939` (`POST /api/erp/applications/:appNo/archive`) & `7147–7200` (`POST /api/erp/payments`) — both verify `applications.EDIT` / `receipts.ADD` but omit `canAccessApplication(actor, application)`. *(Additionally, `POST /api/erp/payments` lines `7341–7381` execute `dispatchPaymentReceivedNotifications` after `commitRecordRevisionsAtomic` inside the mutation lock.)*
21. **`AUTH-POT-04`**: `server/firebaseAdminDb.ts:3124, 3177–3182` (`hydrateAuthStateFromFirebase`) — unscoped `.get()` scans of `auth_users`, `auth_sessions`, `auth_challenges`, `otp_challenges` every 30s (`AUTH_HYDRATION_TTL_MS`).
22. **`AUTH-NR-01`**: `server/authRoutes.ts:1447–2212`; `server/app.ts:1800–1993` — 4-layer sequence strictly rejects pre-Stage-4 tokens (`401`) for `MC2627110001` & `MC2627110002` (`auth_admin_repair` & `auth_manager_repair` pass).
23. **`AUTH-NR-02`**: `server/app.ts:1967–1990, 3050–3348` — first-login password change gate (`403`) & persistence verified (`auth_first_login_persistence_repair` passes).
24. **`AUTH-NR-03`**: `frontend/services/clientAuth.ts:350–452`; `tests/sl01_20_hardening.test.ts` — legacy client-side OTP/TOTP helpers fail closed (`410`).
25. **`AUTH-NR-04`**: `server/finance/financeRoutes.ts:59–95`; `server/backup/backupRoutes.ts:34–375`; `server/backup/oidcAuthMiddleware.ts:54–138` — Finance RBAC, Master Admin backup gates, SSRF validator, and OIDC middleware verified locally.
26. **`AUTH-NT-01`**: Production `https://app.muncomputer.org/` (`vercel.json`) — unreachable from sandbox.
27. **`AUTH-NT-02`**: Live `appmuncomputerorg` Firestore & deployed `firestore.rules` / `storage.rules` — unreachable; local `/firebase-applet-config.json` points to `tensile-setup-mbcxw`.
28. **`AUTH-NT-03`**: Production Vercel environment variables (`TOTP_ENCRYPTION_KEY`, `SESSION_SECRET`, `FAST2SMS_API_KEY`, `BACKUP_SERVICE_AUTH_TOKEN`, `*_PREVIOUS`) — inaccessible.
29. **`AUTH-NT-04`**: Staging environment — none configured/accessible.

---

## DELIVERABLE 4 — PREVIOUS 5 REPAIR REPORTS VS CURRENT SOURCE COMPARISON

| Prior Report | Scope Claimed Fixed | Current Code Parity (SHA-256) | Honest Devil's Advocate Assessment |
| :--- | :--- | :--- | :--- |
| **`AUTH_ADMIN_REPAIR_FINAL_REPORT.md` (`AUTH-01`)** | Master Admin `MC2627110001` `ACTIVE` lock, Stage 4 TOTP handoff, alias resolution | **100% Bit-for-Bit Match** (`auth_admin_repair.test.ts` **PASS**) | Admin 4-layer login works locally, **but** left `AUTH-CONF-01, 02, 04, 05, 08, 09, 14, 15, 17` open |
| **`AUTH_MANAGER_REPAIR_FINAL_REPORT.md` (`AUTH-02`)** | Manager `MC2627110002` `ACTIVE` lock, mandatory Stage 4 TOTP enforcement, alias merge | **100% Bit-for-Bit Match** (`auth_manager_repair.test.ts` **PASS**) | Manager 4-layer login works locally, **but** narrowing `/verify-sms-otp` to canonical Admin/Manager caused `AUTH-CONF-10` (**`REGRESSION`** failing 2 `persistence_password.test.ts` subtests) and left `AUTH-CONF-11, 12` open |
| **`AUTH_FIRST_LOGIN_PASSWORD_FINAL_REPORT.md` (`AUTH-03`)** | Cross-instance `passwordChangedAt` / flag sync (`mustChangePassword: false`), fail-closed Firestore commits | **100% Bit-for-Bit Match** (`auth_first_login_persistence_repair.test.ts` **PASS**) | First-login flag sync works locally, **but** did NOT fix cross-instance session revocation (`AUTH-CONF-01`), `firebaseIdToken` bypass (`AUTH-CONF-02`), Manager seed flags (`AUTH-CONF-11`), `31`-write churn (`AUTH-CONF-17`), or partial-commit RAM rollback hazards |
| **`SAVE_PERFORMANCE_FINAL_REPORT.md` (`SAVE-PERF-01`)** | Save path SHA-256 delta hashing, batching, O(N) removal | **100% Bit-for-Bit Match** (`save_performance_repair.test.ts` **PASS**) | ERP/runtime saves optimized; **excluded** `change-password` & auth hot paths (`AUTH-CONF-17`) and `hydrateAuthStateFromFirebase` (`AUTH-POT-04`) |
| **`APPLICATION_PERFORMANCE_FINAL_REPORT.md` (`PERF-03`)** | Indexed ERP/BI reads, bounded snapshots, React `useMemo` | **100% Bit-for-Bit Match** (`application_performance_repair.test.ts` **PASS**) | App & report reads optimized; `frontend/App.tsx` changed without touching Login UI lock; `AUTH-CONF-12, 16` remained open |

---

## DELIVERABLE 5 — CRITICAL SECURITY & DATA-INTEGRITY RISKS

1. **Cross-Instance Revocation Survival (`AUTH-CONF-01`, `HIGH`) & Warm 3s Bypass (`AUTH-CONF-09`, `MEDIUM`):** Compromised accounts continue operating on adjacent warm Vercel serverless instances after Admin force-logout, authenticator reset, or lock, and `/api/sessions` bypasses `strictAuth` completely.
2. **Global 3-Device Security Policy Neutralized (`AUTH-CONF-03`, `HIGH`):** `registerOrTouchDevice` auto-trusts unlimited devices and overrides `PENDING_VERIFICATION` back to `TRUSTED`, contradicting `verifyActiveSessionInFirebase` and `MAX_GLOBAL_APPROVED_DEVICES = 3`.
3. **Authentication Credential & MFA Bypasses (`AUTH-CONF-02, 04, 05, 08, 10`, `HIGH`/`MEDIUM`):** Non-fresh Firebase ID token bypasses current password verification on `change-password`; stale `pendingTotpSecretEncrypted` survives `admin/reset-authenticator`; concurrent Stage-4 TOTP/recovery requests replay single-use factors (`[200, 200]`); post-login `reauthenticatedUntil` allows empty `{}` `/totp/setup`; `STAFF` skips Layer 4 TOTP entirely.
4. **ERP Financial IDOR, CSC Disclosure, Template Tampering & Global Notification Wipe (`AUTH-CONF-06, 07, 12, 13`, `AUTH-POT-03`, `HIGH`/`MEDIUM`):** Narrow `STAFF` can read cross-staff invoices, receipts, payments, shop-wide expenses, and CSC workspace data, and globally clear unread notifications using `notifications.VIEW`; Manager can mint `ADMIN`-scoped templates and mutate Admin templates.
5. **Split-Brain RAM Rollback After Partial Firestore Commits (Data-Integrity Risk Verified in Current Code):**
   In `server/app.ts:3247–3270` (`/change-password`), `3455–3478` (`/set-password`), `3627–3649` (`/status`), `3736–3755` (`DELETE /users/:id`), `server/authRoutes.ts:1515–1535, 1749–1769, 2204–2231, 3018–3045, 3185–3197, 3271–3283, 3381–3393, 3443–3455, 3533–3552`, and `server/phase08/phase08Routes.ts:1164–1183, 1230–1245`, handlers execute non-atomic `Promise.all([syncUserRecordToFirebase(...), ...sessions.map(syncSessionRecordToFirebase)])` and then revert worker RAM (`Object.assign(target, prevTarget)`) on ANY exception. If `syncUserRecordToFirebase` succeeds (committed to Firestore `auth_users` & alias docs) while one `syncSessionRecordToFirebase` fails, Firestore permanently holds the mutated password hash / TOTP state while worker RAM reverts to stale state and returns HTTP `503`.

---

## DELIVERABLE 6 — DUPLICATE / CONFLICTING FIX ANALYSIS

1. **Contradictory Device-Quota Tests (`CONFIRMED CONFLICT`):**
   - `tests/real_firestore_emulator_integration.test.ts:558–583` asserts the 4th device receives **`403 DEVICE_APPROVAL_REQUIRED`** (`quotaExceeded: true`).
   - `tests/sl01_20_hardening.test.ts:281–341` has title `"Global 3 approved devices limit ... 4th device 403 gate"`, **yet its body asserts `d4Sms.status === 200`, `TRUSTED`, and `approvedDeviceCount === 4`**!
   - `tests/phase2_auth_and_sync.test.ts:905–935` explicitly asserts `PENDING_VERIFICATION` must NOT block `/api/erp/customers` (`200`), and `registerOrTouchDevice` auto-trusts `PENDING_VERIFICATION` back to `TRUSTED` — **directly contradicting** `verifyActiveSessionInFirebase` (`firebaseAdminDb.ts:3333`), which rejects `dev.verificationStatus !== 'TRUSTED'` with `DEVICE_PENDING`.
   - *Note on Register Stale Claim:* `AUTH_COMPLETE_DEFECT_REGISTER.md:71` understated this conflict by describing `sl01_20_hardening` as testing `approveOrRecoverDevice`/direct state rather than the explicit 4th-device `200`/`approvedDeviceCount: 4` assertions at lines `322–341`.
2. **`AUTH-01` / `AUTH-02` vs `STAFF` Layer-4 TOTP (`persistence_password.test.ts` Conflict):** `AUTH-02` restricted `/verify-sms-otp` mandatory TOTP to `ADMIN`/`MANAGER` (`AUTH-CONF-10`), breaking Tests 1 & 2 of `tests/persistence_password.test.ts` (`MC2627120001` `STAFF`). Re-enabling `STAFF` TOTP must clarify whether first-time legacy `STAFF` triggers `totpEnrollmentRequired` (`403`/enrollment flow) or auto-enrollment.
3. **`reauthenticatedUntil` Dual-Purpose Conflict (`AUTH-CONF-08` vs `verify-sms-otp`/`verify-totp`):** Initial login sets `reauthenticatedUntil = now + 10m`, which `verifyTotpManagementStepUp` treats as valid step-up authorization, letting `{}` hit `/totp/setup` & `/totp/disable` immediately post-login.
4. **Repository Toolchain & Policy Conflicts:**
   - `tests/sl01_05_wave1_remediation.test.ts:157` expects `package-lock.json`, whereas workspace uses `bun.lock` (`1` known `npm test` failure).
   - `eslint.config.mjs` ignores `frontend/**/*`, `server/**/*`, `src/**/*`, `tests/**/*`; `npm run lint` executes `tsc --noEmit` only (`SANDBOX_SOURCE_INTEGRITY_REPORT.md:69–90`).
   - `.firebaserc` (`appmuncomputerorg`) mismatches `/firebase-applet-config.json` (`tensile-setup-mbcxw`).

---

## DELIVERABLE 7 — PRODUCTION & STAGING VERIFICATION GAPS

| Environment | Status | Concrete Evidence Gaps |
| :--- | :--- | :--- |
| **LOCAL (`/app/applet`)** | **VERIFIED** | 17 `CONFIRMED_CURRENT` defects + 4 conditional `CONFIRMED_CURRENT` (`POT`) findings verified; 2 `persistence_password.test.ts` failures; emulator integration `SKIP` |
| **STAGING** | **NOT VERIFIED (`NOT_TESTED`)** | No staging URL, Firestore database, or test credentials exist in workspace |
| **PRODUCTION (`https://app.muncomputer.org/` / `appmuncomputerorg`)** | **NOT VERIFIED (`NOT_TESTED`)** | Live `auth_users/MC2627110001` & `MC2627110002` docs, alias docs (`MC262711001` / UIDs), `registeredDevices`, `firestore.rules`, `storage.rules`, Vercel env vars (`TOTP_ENCRYPTION_KEY`, `SESSION_SECRET`, `FAST2SMS_API_KEY`, `*_PREVIOUS`), and live 4-layer SMS/TOTP E2E are all `NOT VERIFIED` |
| **WINDOWS REFERENCE (`C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE`)** | **NOT VERIFIED (`ENVIRONMENT_MISMATCH`)** | Cannot inspect Windows Git commit, branch, working tree, or local diff against `/app/applet` from sandbox |

**Owner-Side Read-Only Verification PowerShell Commands (Windows Reference Repo):**
```powershell
cd "C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE"
git status -sb
git log -n 5 --oneline
git show-ref --heads --tags
npx vercel env ls | Select-String -Pattern "VITE_FIREBASE|TOTP_ENCRYPTION_KEY|SESSION_SECRET|FAST2SMS|BACKUP_"
firebase projects:list
```

---

## DELIVERABLE 8 — SAFE MINIMAL REPAIR ORDER WITH DEPENDENCIES

Re-auditing the 7-phase order in `AUTH_17_DEFECTS_MASTER_REPAIR_PLAN.md` reveals **two mandatory pre-repair gates** before execution:

0. **Pre-Phase Gate (Owner Decisions Required Before Any Edit):**
   - Resolve `AUTH-CONF-03` policy conflict (`3-device 403 block` vs `auto-trust 4th device` vs `PENDING_VERIFICATION` ERP access in `sl01_20_hardening.test.ts` & `phase2_auth_and_sync.test.ts`).
   - Resolve `AUTH-CONF-10` policy for `STAFF` (`MC2627120001`+): mandatory TOTP enrollment vs 3-layer `STAFF`.
   - Align `.firebaserc` vs `firebase-applet-config.json` target awareness and verify Windows Git HEAD parity.
1. **Phase 1 — Credential Bypass & High-Severity ERP/CSC Authorization:** `AUTH-CONF-02`, `AUTH-CONF-06`, `AUTH-POT-03`, `AUTH-CONF-07` *(independent; no Firestore schema/index migration required)*.
2. **Phase 2 — Cross-Instance Session Revocation & Mutation Consistency:** `AUTH-CONF-01`, `AUTH-CONF-09` *(depends on Phase 1 strict auth ordering; uses single Firestore `runTransaction` or batch for `auth_users` + `auth_sessions` so RAM is never reverted after partial Firestore commit; keeps `0ms` strict check on mutations and `300–500ms` cache on GETs)*.
3. **Phase 3 — First-Login Flags & Password Sync Optimization:** `AUTH-CONF-11`, `AUTH-CONF-17` *(depends on Phase 2 clean session rotation; strips redundant full-store `persistSecurityState`/`persistRuntimeState` calls on password change)*.
4. **Phase 4 — TOTP Atomicity, Pending-Secret Purge, Step-Up & Replay Hardening:** `AUTH-CONF-04`, `AUTH-CONF-05`, `AUTH-CONF-08`, `AUTH-CONF-15`, `AUTH-POT-01`, `AUTH-POT-02`, `AUTH-CONF-10` *(all depend on single Firestore transaction `consumeTotpOrRecoveryStepInFirebase` + clearing `pendingTotpSecretEncrypted` on reset + separating `reauthenticatedUntil` login timestamp from management step-up)*.
5. **Phase 5 — Global 3-Device Quota Enforcement:** `AUTH-CONF-03` *(only after Pre-Phase Gate decision & aligning `sl01_20_hardening.test.ts` + `phase2_auth_and_sync.test.ts` + `real_firestore_emulator_integration.test.ts`)*.
6. **Phase 6 — BI Reports, Notifications & Sensitive OTP Persistence:** `AUTH-CONF-12`, `AUTH-CONF-13`, `AUTH-CONF-14`.
7. **Phase 7 — UI Guard Sync & Auth Hydration Scaling:** `AUTH-CONF-16`, `AUTH-POT-04`.

---

## DELIVERABLE 9 — REGRESSION TESTS REQUIRED FOR EACH PROPOSED REPAIR

- **`AUTH-CONF-01` & `AUTH-CONF-09`:** Multi-instance (`Inst A` & `Inst B` + MockFirestore / Emulator): login on `B` -> `DELETE /api/sessions/:id`, `revoke-all-sessions`, `admin/reset-authenticator`, or `LOCKED` status on `A` -> immediate `GET /api/sessions`, `POST /api/erp/*` mutation (`0ms` cache), and `>500ms` `GET /api/erp/*` on `B` must return `401`.
- **`AUTH-CONF-02`:** Stub `verifyFirebaseIdToken` returning valid token + old `authTime` with wrong `currentPassword` on `/api/users/:id/change-password` -> assert `401`.
- **`AUTH-CONF-03`:** Multi-instance concurrent 4th-device registrations via `runGlobalDeviceQuotaTransaction` -> assert exactly 3 `TRUSTED` slots remain, 4th returns `403`, and updated `sl01_20_hardening.test.ts` / `real_firestore_emulator_integration.test.ts` pass together.
- **`AUTH-CONF-04` & `AUTH-POT-02`:** `totp/setup` -> `admin/reset-authenticator` -> verify Firestore `pendingTotpSecretEncrypted == ''` -> pre-reset key `/totp/confirm-setup` returns `400`; stale alias doc with older `totpEnrolledAt` cannot revert newer `totpResetAt`.
- **`AUTH-CONF-05`, `AUTH-CONF-15` & `AUTH-POT-01`:** Concurrent `Promise.all` Stage-4 `/verify-totp` & `/totp/verify-code` across `Inst A` & `Inst B` with same TOTP step or single-use recovery code -> strictly `[200, 401]`; boundary tick `(N*30000)-1` uses captured timestamp.
- **`AUTH-CONF-06` & `AUTH-POT-03`:** Narrow `STAFF` targeting another staff/Manager customer, invoice, receipt, payment, delivery, `/archive`, `POST /payments`, or `/erp/payments` -> `403` / zero leaked foreign records.
- **`AUTH-CONF-07`:** Narrow `STAFF` without `csc.*`/`customers.VIEW` on `GET /api/csc/workspace` -> `403`; Customer self-portal preserved.
- **`AUTH-CONF-08`:** Immediately after 4-layer login, `POST /api/auth/totp/setup` `{}` & `/totp/disable` `{}` -> `422`/`401` requiring fresh credential verification; same-step TOTP replay rejected.
- **`AUTH-CONF-10` & `AUTH-CONF-11`:** Fresh `STAFF` login behavior matches `tests/persistence_password.test.ts`; any user with `isFirstLogin: true` or `isSeededDefaultPasswordHash` receives `403` on `/api/erp/*` until rotation.
- **`AUTH-CONF-12`, `AUTH-CONF-13`, `AUTH-CONF-14`, `AUTH-CONF-16`:** Manager `roleScope: 'ADMIN'` template create/edit -> `403`; Staff `mark-all-read` scoped to self (`Admin` unread preserved); cross-instance `/otp/sensitive-challenge` required for `/backups/create` & `PUT /settings`; `isAuthorizedForPage` unit matrix.
- **`AUTH-CONF-17` & `AUTH-POT-04`:** Assert `change-password` executes `<= 4` Firestore writes (no `persistRuntimeState` cascade), async hashing does not starve concurrent `/api/health` requests, and `hydrateAuthStateFromFirebase` filters expired/consumed docs.
- **Immutable Baseline Gates After Every Phase:** `npx tsx --test tests/login_ui_lock.test.ts tests/auth_admin_repair.test.ts tests/auth_manager_repair.test.ts tests/auth_first_login_persistence_repair.test.ts`, `npm run lint`, and `npm run build` MUST pass cleanly.

---

## DELIVERABLE 10 — DATA-PRESERVATION & ROLLBACK LIMITATIONS

1. **Rollback vs Persistent Firestore Side Effects (Verified Nuance Omitted in Master Plan Section 8):**
   - `AUTH_17_DEFECTS_MASTER_REPAIR_PLAN.md` Section 8 lists `"Zero persistent data side effects"` / `"None"` for Phases 1–6 rollback. That is **over-simplified**:
     - **Phase 2 (`AUTH-CONF-01`)** writes `REVOKED` to `auth_sessions` and sets `sessionsRevokedAfter` / `totpResetAt` on `auth_users`. Reverting application code leaves those revocations in Firestore (users must sign in again; non-destructive, but NOT "zero persistent side effects").
     - **Phase 4 (`AUTH-CONF-05` / `CONF-04`)** atomically advances `lastTotpStepUsed`, consumes `recoveryCodeHashes`, and clears `pendingTotpSecretEncrypted = ''` inside Firestore. Once a recovery code is deleted or TOTP step recorded in Firestore, code rollback does not un-spend that recovery code (never roll back by restoring old `recoveryCodeHashes`, which would re-enable spent codes).
     - **Pre-Existing Partial-Commit Split-Brain Risk (`app.ts:3247–3270`, `authRoutes.ts:3534–3552`, `phase08Routes.ts:1164–1183`):** Existing `Promise.all([syncUserRecordToFirebase, ...sessions])` handlers rollback RAM on partial failure AFTER `auth_users` may already be committed in Firestore. Repairs MUST batch/sequence Firestore `auth_users` + `auth_sessions` or guard RAM rollback using durable-write tracking before restoring previous RAM state.
2. **`0ms` Remote-Session Cache Cost & Latency Audit (`AUTH-CONF-09`):**
   - Inspecting `verifyActiveSessionInFirebase` (`server/firebaseAdminDb.ts:3321–3371`): every uncached verification executes **3 parallel Firestore `.get()` reads** (`auth_sessions`, `auth_users/<userId>`, `registeredDevices/<userId>:<deviceId>`) plus up to 2 fallback reads if the primary `auth_users` doc is missing.
   - **Why `0ms` on GETs would be unacceptable:** Applying `0ms` cache universally (including `GET` routes) on a typical React ERP dashboard mount firing 7–10 parallel `GET` requests would trigger **21–30+ extra Firestore `.get()` reads** and add full serverless-to-Firestore WAN RTT (`~25–80ms`) on every single API read.
   - **Verified Safe Policy:** `0ms` (`strictAuth` / bypass cache) MUST be scoped **strictly to state-mutating requests (`POST`, `PUT`, `PATCH`, `DELETE`)**, while `GET`/`HEAD` business routes use **`<= 500ms`** short TTL cache (down from `3,000ms`), bounding read amplification while eliminating mutation-path revocation lag.
3. **Global 3-Device Quota Concurrency & Atomicity Audit (`AUTH-CONF-03` & `firebaseAdminDb.ts:2079–2220`):**
   - Inspecting `runGlobalDeviceQuotaTransaction` (`server/firebaseAdminDb.ts:2079–2220`): locally it chains `quotaTxChain` + `withOperationLock('phase08_global_device_quota')`; in Firestore it reads and increments a single sentinel document (`systemSecurity/global_device_quota`, `version`) inside `firestore.runTransaction`.
   - **Important Concurrency Gap Found:** Inside `hydrateFromTx` (`firebaseAdminDb.ts:2140`), `devicesCol.get()` is called directly on the collection (NOT `txGet(devicesCol)`), so Firestore only enforces optimistic locking on `sentinelRef`. Because `approveOrRecoverDevice` and `registerOrTouchDevice` both execute inside `runGlobalDeviceQuotaTransaction` and read/write `sentinelRef`, **quota decisions between those callers ARE cross-instance serialized via `sentinelRef`** — **HOWEVER**:
     1. `registerOrTouchDevice` currently hardcodes `'TRUSTED'` / `quotaExceeded = false` (`phase08Store.ts:622, 652`), rendering the lock ineffective for limiting 4th devices.
     2. Fallback paths in `phase08Routes.ts:481–495` (`commitDomainToFirestore('phase08', bundle)`) write `registeredDevices` outside `sentinelRef` if `usedFirestoreTx` is false.
     3. When restoring `MAX_GLOBAL_APPROVED_DEVICES = 3`, **every** caller mutating `registeredDevices` MUST go through `runGlobalDeviceQuotaTransaction` with `sentinelRef`, or stale non-transactional writes can overwrite device records.

---

## DELIVERABLE 11 — FINAL VERDICT

### **`REPAIR_HOLD`**

**Exact Reasoning:**
1. **`ALREADY_FIXED_PENDING_ENVIRONMENT_VERIFICATION` is rejected:** All **17 `AUTH-CONF-01..17`** defects and all **4 `AUTH-POT-01..04`** conditions remain **`CONFIRMED_CURRENT`** in `/app/applet` (15+ verified directly by live isolated in-memory/multi-instance reproduction in this audit), and `tests/persistence_password.test.ts` currently has **2 failing tests** caused by `AUTH-CONF-10`.
2. **`SAFE_TO_REPAIR` cannot be issued yet — exact conditions required to lift `REPAIR_HOLD`:**
   - **Condition 1 (Policy & Test Contract Resolution):** Owner must explicitly confirm the intended behavior for:
     - `AUTH-CONF-03` (strict 3-device `403` gate vs `sl01_20_hardening.test.ts:322–341`'s `200`/`4` devices vs `phase2_auth_and_sync.test.ts:905–935`'s non-blocking `PENDING_VERIFICATION`), and
     - `AUTH-CONF-10` (mandatory Layer-4 TOTP enrollment vs 3-layer `STAFF`, reconciling `persistence_password.test.ts` lines 471 & 758).
   - **Condition 2 (Environment & Git Parity Confirmation):** Owner must run the read-only PowerShell verification in `C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE` and confirm Windows Git HEAD + live `appmuncomputerorg` Firestore `auth_users` (`MC2627110001`, `MC2627110002`) + `registeredDevices` state before authoring repairs in `/app/applet` (especially reconciling `.firebaserc` vs `firebase-applet-config.json`).
   - **Condition 3 (Atomic Mutation Rollback Guard):** Before implementing Phases 2–4, enforce transactional/safe rollback guards so `Promise.all` partial Firestore commits cannot revert worker RAM to stale credentials while leaving mutated hashes/TOTP state in Firestore.
   - **Condition 4 (Explicit Owner Approval Gate):** Per `AGENTS.md` Section 1.2, explicit written approval is required before modifying any source or test file.
