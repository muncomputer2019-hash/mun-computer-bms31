# DEVIL'S ADVOCATE — MASTER FORENSIC AUDIT REPORT (`MUN COMPUTER ERP`)

**Audit Mode:** STRICT READ-ONLY FORENSIC AUDIT (Zero code, test, config, rule, env, or database modifications)  
**Workspace Audited:** `/app/applet` (Linux sandbox; distinct from Windows reference repo `C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE` and Live Production `https://app.muncomputer.org/`)  
**Firebase / Firestore Target:** `appmuncomputerorg` / `(default)` / `asia-south1` (`NOT_TESTED` / `BLOCKED` from sandbox)  
**Domain Audit Deliverables Indexed:**
1. [`AUTHENTICATION_SECURITY_AUDIT.md`](./AUTHENTICATION_SECURITY_AUDIT.md)
2. [`DEVICE_SECURITY_AUDIT.md`](./DEVICE_SECURITY_AUDIT.md)
3. [`PASSWORD_SESSION_ATOMICITY_AUDIT.md`](./PASSWORD_SESSION_ATOMICITY_AUDIT.md)
4. [`DATA_INTEGRITY_AUDIT.md`](./DATA_INTEGRITY_AUDIT.md)
5. [`SAVE_LOAD_PERFORMANCE_AUDIT.md`](./SAVE_LOAD_PERFORMANCE_AUDIT.md)
6. [`TEST_CONTRADICTION_AUDIT.md`](./TEST_CONTRADICTION_AUDIT.md)
7. [`ENVIRONMENT_PARITY_AUDIT.md`](./ENVIRONMENT_PARITY_AUDIT.md)

---

## SECTION G — AUTHORITATIVE FINAL VERDICT

> ## **`VERDICT: REPAIR_HOLD`**

**Why `REPAIR_HOLD` is Mandatory:**
While local Admin (`MC2627110001`) and Manager (`MC2627110002`) 4-layer sequencing, ERP/Finance double-entry math, multi-batch coordinator atomicity, and Base64 photo preservation pass local isolated tests, **multiple `CRITICAL` and `HIGH` security regressions, test contradictions, failing tests, and cross-environment blind spots remain active in `/app/applet`**. No repair or deployment should proceed without an owner-approved, sequenced remediation plan resolving these blockers and verifying parity with the Windows reference repository and live `appmuncomputerorg` Production state.

---

## 12-Point Mandatory Executive Summary (Section G)

### 1. Admin Auth (`MC2627110001` / `AUTH-01`)
- **Status:** `NOT_REPRODUCED` *(4-layer gate locally)* | `CONFIRMED_CURRENT` *(post-login & cross-instance hardening gaps)* | `NOT_TESTED` *(Production)*
- **Findings:** 4-layer auth (`User ID + Password` -> `CAPTCHA` -> `Fast2SMS OTP` -> `TOTP`) enforces zero Stage 1–3 session tokens and passes `tests/auth_admin_repair.test.ts` (**3/3 PASS**). Master Admin `ACTIVE` unlock works. **However**, residual gaps persist on Admin credentials: `firebaseIdToken` current-password bypass without `auth_time` (`FINDING-PWD-01`), non-transactional TOTP/recovery consumption (`FINDING-AUTH-03`), stale `pendingTotpSecretEncrypted` on authenticator reset (`FINDING-AUTH-02`), step-up reuse window (`FINDING-AUTH-04`), and cross-instance session revocation omissions (`FINDING-SESS-01`, `FINDING-SESS-02`).

### 2. Manager Auth (`MC2627110002` / `AUTH-02`)
- **Status:** `NOT_REPRODUCED` *(4-layer gate locally)* | `CONFIRMED_CURRENT` *(seed first-login flag asymmetry & cross-instance gaps)* | `NOT_TESTED` *(Production)*
- **Findings:** Canonical ID `MC2627110002` is enforced everywhere while invalid ID `MC2627120001` fails closed (`401`), verified by `tests/auth_manager_repair.test.ts` (**4/4 PASS**). Residual issues: `MC2627110002` omits `mustChangePassword`/`passwordMigrationRequired` defaults in `securityStore.ts:684–734, 831–860` (`FINDING-PWD-02`), plus shares `FINDING-PWD-01`, `FINDING-AUTH-03`, and `FINDING-SESS-01/02`.

### 3. Staff Layer-4 TOTP (`AUTH-03`)
- **Status:** `CONFIRMED_CURRENT` (**`CRITICAL`**)
- **Findings:** `server/authRoutes.ts:1447–1448` limits `requiresMandatoryTotp` strictly to `ADMIN` and `MANAGER`, allowing `STAFF` accounts to obtain live `mun_session`, `mun_csrf`, and `accessToken` directly from `POST /api/auth/verify-sms-otp` (`1567–1838`) without Layer-4 TOTP—even though `frontend/pages/LoginPage.tsx:470–508` already handles Step `'TOTP'`. Masked across most tests by `tests/testAuthHelper.ts:239–242` and confirmed by `tests/persistence_password.test.ts` (**2 FAIL** at `:217`).

### 4. Global 3-Device Quota (`AUTH-04`)
- **Status:** `CONFIRMED_CURRENT` (**`CRITICAL`**)
- **Findings:** Global `ADMIN + MANAGER + STAFF = 3` quota is **completely disabled** in `server/phase08/phase08Store.ts:606–608, 622, 652` (hardcodes `TRUSTED`, auto-trusts `PENDING_VERIFICATION` on re-login, hardcodes `quotaExceeded = false`). Device verification splits RAM (`app.ts` allows `PENDING_VERIFICATION`) vs Firestore (`firebaseAdminDb.ts:3333` blocks `!== 'TRUSTED'`), and device registration lacks an atomic transaction (`FINDING-DEV-02`, `FINDING-DEV-03`). Only `SL-04` admin-only revocation RBAC holds locally.

### 5. First-Login Password Persistence (`AUTH-05`)
- **Status:** `NOT_REPRODUCED` *(Admin/Manager when flags set)* | `CONFIRMED_CURRENT` *(`isFirstLogin` API bypass, `firebaseIdToken` bypass, `persistence_password.test.ts` 2/4 fail)*
- **Findings:** `tests/auth_first_login_persistence_repair.test.ts` passes (**3/3 PASS**). Gaps: `app.ts:1967` omits `user.isFirstLogin` (`FINDING-PWD-02`); `app.ts:3076–3106` skips `verifyPassword` when an untimed `firebaseIdToken` + dummy `currentPassword` are supplied (`FINDING-PWD-01`); `tests/persistence_password.test.ts` fails 2/4 due to `STAFF` Layer-4 TOTP omission (`FINDING-PWD-03`).

### 6. Session Revocation (`AUTH-06`)
- **Status:** `CONFIRMED_CURRENT` (**`CRITICAL`**)
- **Findings:** While missing `auth_sessions` docs fail closed (`401`) when verified against active Firestore (`tests/sl007_da_p0_02_session_fail_closed.test.ts`: **1/1 PASS**), 8 revocation endpoints and `GET/DELETE /api/sessions` (`app.ts:4458–4537`) only revoke worker RAM without batch-revoking Firestore `auth_sessions` or stamping `sessionsRevokedAfter` (`FINDING-SESS-01`), and all non-auth/ERP routes allow a `3,000 ms` remote cache window (`app.ts:1823–1837` — `FINDING-SESS-02`).

### 7. Atomicity & Rollback (`AUTH-07`)
- **Status:** `NOT_REPRODUCED` *(ERP/Finance local suites)* | `CONFIRMED_CURRENT` *(Auth/password-change paths)* | `NOT_TESTED` *(Live Firestore)*
- **Findings:** ERP/Finance transactions pass `sl05_*`, `sl06_*`, `sl02b_*`, and `save_perf_01` locally (`48/48 PASS`). **However**, `/api/users/:id/change-password` commits user + sessions via non-atomic `Promise.all` (`app.ts:3247–3311` — `FINDING-ATOM-01`), and auth device/challenge/session writes lack transactional atomicity & compensating rollback (`FINDING-DEV-03`).

### 8. Customer, Financial, Photo, & Backup Data Integrity (`DATA-08`)
- **Status:** `NOT_REPRODUCED` *(Base64 photos, GL math, storage 503 fail-closed, backup/restore rollback locally)* | `CONFIRMED_CURRENT` *(write IDOR & RAM `reservedCustomerIds`)* | `NOT_TESTED` *(Live `appmuncomputerorg`)*
- **Findings:** Legacy Base64 customer photos stay bit-for-bit untouched; storage fails closed (`503 STORAGE_NOT_ENABLED`) when disabled; Trial Balance & encrypted backup pre-restore safety/rollback pass locally. Residual gaps: `POST /applications/:appNo/archive`, `DELETE /applications/:appNo`, and `POST /payments` omit `canAccessApplication` (`FINDING-DATA-02`), and `reservedCustomerIds` lives in worker RAM only (`FINDING-DATA-01`).

### 9. Save & Load Performance (`PERF-09`)
- **Status:** `CONFIRMED_CURRENT` *(residual scaling bottlenecks)* | `VERIFIED_LOCALLY` *(synthetic `SAVE-PERF-01` & `PERF-03`)* | `NOT_TESTED` *(live Production & real Chromium FPS)*
- **Findings:** `SAVE-PERF-01` fixed full-store canonical hashing N-API overhead (`-70.5%` warm noop CPU) and `PERF-03` fixed quadratic table scans (`1.45x–31.73x`). Remaining risks: ~90-collection cold-start hydration (`FINDING-PERF-01`), 30s unscoped `hydrateAuthStateFromFirebase` scans (`FINDING-PERF-02`), sync `bcrypt-12` + auth write amplification (`FINDING-PERF-03`), and unpaginated `/applications` (`7.76 MB`, exceeding Vercel's `4.5 MB` response cap) & `/reports/summary` (`4.08 MB`) payloads (`FINDING-PERF-04`).

### 10. Locked Login UI Preservation
- **Status:** `NOT_REPRODUCED` *(Visual Login UI preserved)* | `ENVIRONMENT_MISMATCH` *(`frontend/App.tsx` SHA-256 drifted during `PERF-03`)*
- **Findings:** `LoginPage.tsx`, `login-lock.css`, `BrandLogo.tsx`, `brand.ts`, `LOGIN-DESIGN-LOCK.md`, and `tests/login_ui_lock.test.ts` match baseline SHA-256 checksums bit-for-bit and `login_ui_lock.test.ts` passes `3/3`. `frontend/App.tsx` changed from `6be3d579...` to `b34a779d...` for KPI polling optimization (Login UI structure untouched).

### 11. Test Suite Health & Contradictions
- **Status:** `CONFIRMED_CURRENT` & `ENVIRONMENT_MISMATCH`
- **Findings:** Of 31 local verification runs executed: **29 PASS** (including `npm run lint`), **2 FAIL** (`persistence_password.test.ts` `2/4` fail on `STAFF` Layer-4 TOTP; `sl01_05_wave1_remediation.test.ts` `5/6` fail on `package-lock.json` vs `bun.lock`), plus **6+ suites `NOT RUN`** (emulator & browser suites unavailable in sandbox). Contradictions across `sl01_20_hardening`, `real_firestore_emulator_integration`, `phase2_auth_and_sync`, `persistence_password`, and `eslint.config.mjs` (ignores all TS source dirs) actively conceal `CRITICAL` bugs behind green local runs.

### 12. Remaining Blockers Before Any Safe Repair Execution
1. Owner-side parity verification (`git`, `Get-FileHash`, `vercel env ls`, `appmuncomputerorg` Firestore inspection) comparing Windows repo (`MUN-COMPUTER-ERP-GITHUB-REFERENCE`) & live Production against `/app/applet`.
2. Explicit owner approval of a phased remediation batch addressing:
   - Phase A (`CRITICAL`): `STAFF` Layer-4 TOTP (`FINDING-AUTH-01` + `testAuthHelper`), global 3-device quota + atomic tx (`FINDING-DEV-01/02/03`), cross-instance session revocation + 3s cache fix (`FINDING-SESS-01/02`), `firebaseIdToken` password-change bypass (`FINDING-PWD-01`).
   - Phase B (`HIGH`): Atomic `change-password` batch (`FINDING-ATOM-01`), `pendingTotpSecretEncrypted` clear + atomic TOTP/recovery consumption (`FINDING-AUTH-02/03`), module RBAC/IDOR closures across CSC/ERP/Reports/Notifications (`FINDING-AUTH-05`, `FINDING-DATA-02`), and `isFirstLogin` server parity (`FINDING-PWD-02`).
   - Phase C (`PERF & PARITY`): `/applications` default payload cap (<4.5 MB Vercel limit), auth collection query scoping, lockfile (`package-lock.json` vs `bun.lock`) resolution, and unifying `sl01_20_hardening` / `persistence_password` / emulator tests.

---

## Top Consolidated Findings Index

| Report | Finding ID | Severity | Status | Exact File & Lines |
|---|---|---|---|---|
| Authentication | `FINDING-AUTH-01` | `CRITICAL` | `CONFIRMED_CURRENT` | `server/authRoutes.ts:1447–1838` |
| Device | `FINDING-DEV-01` | `CRITICAL` | `CONFIRMED_CURRENT` | `server/phase08/phase08Store.ts:606–652` |
| Password/Session | `FINDING-PWD-01` | `CRITICAL` | `CONFIRMED_CURRENT` | `server/app.ts:3076–3106` |
| Password/Session | `FINDING-SESS-01` | `CRITICAL` | `CONFIRMED_CURRENT` | `server/app.ts:4458–4537` |
| Test | `FINDING-TEST-01` | `CRITICAL` | `CONFIRMED_CURRENT` | `tests/sl01_20_hardening.test.ts:275–360` vs `real_firestore_emulator_integration.test.ts` |
| Test | `FINDING-TEST-02` | `CRITICAL` | `CONFIRMED_CURRENT` | `tests/persistence_password.test.ts:217` vs `tests/testAuthHelper.ts:239` |
| Authentication | `FINDING-AUTH-02` | `HIGH` | `CONFIRMED_CURRENT` | `server/authRoutes.ts:3514–3519` |
| Authentication | `FINDING-AUTH-03` | `HIGH` | `CONFIRMED_CURRENT` | `server/authRoutes.ts:1863–2212, 2881–3025` |
| Authentication | `FINDING-AUTH-05` | `HIGH` | `CONFIRMED_CURRENT` | `server/cscRoutes.ts:254–311`; `erpRoutes.ts:6913–7155, 8754–8798`; `reportRoutes.ts:401–519` |
| Device | `FINDING-DEV-02` | `HIGH` | `CONFIRMED_CURRENT` | `server/app.ts:1922–1938` vs `firebaseAdminDb.ts:3331–3339` |
| Device | `FINDING-DEV-03` | `HIGH` | `CONFIRMED_CURRENT` | `server/authRoutes.ts:1594–2212`; `firebaseAdminDb.ts:2140` |
| Password/Session | `FINDING-SESS-02` | `HIGH` | `CONFIRMED_CURRENT` | `server/app.ts:1799–1844` |
| Password/Session | `FINDING-ATOM-01` | `HIGH` | `CONFIRMED_CURRENT` | `server/app.ts:3247–3311` |
| Performance | `FINDING-PERF-01` | `HIGH` | `CONFIRMED_CURRENT` | `server/app.ts:407–448`; `server/firestoreRepo.ts:4962–5220` |
| Environment | `FINDING-ENV-01/02` | `HIGH` | `ENVIRONMENT_MISMATCH` | `.firebaserc` vs `firebase-applet-config.json`; `bun.lock`; `App.tsx` SHA-256 |
| Auth / Password / Perf | `AUTH-04/PWD-02/DATA-01/DATA-02/PERF-02/03/04/TEST-03/04` | `MEDIUM` | `CONFIRMED_CURRENT` / `ENV_MISMATCH` | See individual domain audit reports |
| Live Prod & Emulator | `AUTH-07/DEV-05/PERF-05` | `HIGH`/`MEDIUM` | `NOT_TESTED` | `app.muncomputer.org`, `appmuncomputerorg`, Firestore Emulator, Chromium FPS |

---

## FINAL SAFETY CONFIRMATION

- **Source files modified?** NO
- **Tests modified?** NO
- **Login UI / CSS modified?** NO
- **Firebase / Firestore written?** NO
- **Passwords or TOTP secrets changed?** NO
- **Sessions or devices modified?** NO
- **Customer records or Base64 photos touched?** NO
- **Financial ledgers or counters touched?** NO
- **Secrets exposed?** NO
