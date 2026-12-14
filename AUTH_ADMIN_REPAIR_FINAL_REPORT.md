# AUTH-01 ADMIN LOGIN ROOT-CAUSE REPAIR — FINAL REPORT

**Audit Target:** Master Admin `MC2627110001` (`ADMIN`, `isMasterAdmin: true`)  
**Task Scope:** AUTH-01 Admin Login Only (Manager `MC2627110002` / AUTH-02 intentionally NOT started)  
**Environment Scope:** `LOCAL (AI Studio Sandbox)` only — live Vercel / Firebase Production and Staging remain `PRODUCTION_NOT_VERIFIED`  
**Login UI Lock Status:** `VERIFIED_FIXED` / UNCHANGED (`docs/LOGIN-DESIGN-LOCK.md` & all 7 canonical UI/lock files verified bit-for-bit identical)

---

## 1. Executive Summary & Overall Statuses

| Check / Scope Area | Status | Environment | Evidence Summary |
| :--- | :--- | :--- | :--- |
| **AUTH-01 Root Cause 1:** Mandatory Stage 4 TOTP enforcement for Admin (`MC2627110001`) in `POST /api/auth/verify-sms-otp` | `VERIFIED_FIXED` | `LOCAL` | `verify-sms-otp` no longer mints `mun_session`, `mun_csrf`, `accessToken`, or `user` for Admin; seals `ch3.` challenge with `nextStep: 'TOTP'` and preserves existing enrolled TOTP secrets. Verified by `tests/auth_admin_repair.test.ts` (3/3 pass). |
| **AUTH-01 Root Cause 2:** Master Admin self/admin unlock & lockout timestamp clearance in `PATCH /api/users/:id/status` | `VERIFIED_FIXED` | `LOCAL` | `PATCH /api/users/:id/status` now checks `nextStatus === 'ACTIVE'` before protection/self-lock guards, blocks non-Master-Admin unlocks (`403`), blocks locking Master Admin (`403`), and clears `failedLoginAttempts`, `lockedUntil`, and `lastFailedLoginAt`. |
| **Step 1 Failure Timestamp & Device Metadata Consistency** | `VERIFIED_FIXED` | `LOCAL` | `POST /api/auth/login-credentials` records/clears `lastFailedLoginAt`; `POST /api/auth/verify-totp` includes `browserInfo` and `osInfo` in returned `device` object. |
| **Admin Identity, UID & Canonical Aliases** | `VERIFIED_FIXED` | `LOCAL` | Verified canonical ID `MC2627110001`, UID `Tdzhlv7hycUNYItrcI9G0nAWf112`, normalized aliases (`mc2627110001`, `MC262711001`, canonical email, 10-digit mobile) without resetting Admin password or TOTP secret. |
| **Locked Login UI (`docs/LOGIN-DESIGN-LOCK.md`)** | `VERIFIED_FIXED` | `LOCAL` | `tests/login_ui_lock.test.ts` 3/3 pass; all 7 canonical files match pre-repair SHA-256 bit-for-bit. |
| **Build, TypeScript Lint & Serverless Bundle Smoke Check** | `VERIFIED_FIXED` | `LOCAL` | `compile_applet` (`npm run build`), `lint_applet` (`tsc --noEmit`), and `npm run smoke:serverless` (CJS & ESM handler checks) passed after final code edits. |
| **Manager (`MC2627110002`, AUTH-02) & Non-Admin Login Paths** | `OPEN` (Out of AUTH-01 Scope) | `LOCAL` | Intentionally untouched per directive ("ONLY work on AUTH-01 Admin Login first"). Causes expected failure in `tests/persistence_password.test.ts` Tests 1 & 2 on STAFF user `MC2627120001`. |
| **Repo Lockfile Policy Check (`tests/sl01_05_wave1_remediation.test.ts:157`)** | `OPEN` (Pre-existing) | `LOCAL` | Single failure in `npm test` (150/151 pass): expects `package-lock.json` in a workspace using `bun.lock`. Unrelated to AUTH-01. |
| **Live Firestore Emulator Suite (`tests/real_firestore_emulator_integration.test.ts`)** | `NOT_TESTED` | `LOCAL` | `FIRESTORE_EMULATOR_HOST` not configured in sandbox; not executed against live emulator. |
| **Staging Deployment & Auth Probes** | `NOT_TESTED` | `STAGING` | Staging environment not accessible from sandbox. |
| **Production (`appmuncomputerorg` / Vercel + Firebase Live)** | `PRODUCTION_NOT_VERIFIED` | `PRODUCTION` | Production Vercel, Firebase Firestore, and GCP IAM are read/access-unavailable in sandbox; no deploys or production writes performed. |

---

## 2. Verified Canonical Admin Identity (`MC2627110001`)

Verified in `server/securityStore.ts` (`findUserByUserId` / `findUserByIdentifier` / `isMasterAdminUser`) and `tests/auth_admin_repair.test.ts` (all secret material redacted):

- **Canonical `userId`:** `MC2627110001`
- **Role / Privilege:** `ADMIN`, `isMasterAdmin: true`
- **Canonical `firebaseUid`:** `Tdzhlv7hycUNYItrcI9G0nAWf112`
- **Accepted Identifier Aliases:** `MC2627110001`, lowercase `mc2627110001`, legacy short alias `MC262711001`, canonical Admin email (`SARMINAKHATUN482@GMAIL.COM` / case-insensitive), and mobile (`+919735407045` / `9735407045`)
- **Credentials & TOTP Preservation:** Admin password hash, enrolled `totpSecretEncrypted`, recovery code hashes, customer records, ledgers, journals, and legacy Base64 customer photographs were **never reset or mutated**.

---

## 3. Exact Root Causes Identified & Fixed

### Root Cause 1 — Stage 4 Google Authenticator Bypass for Admin in `POST /api/auth/verify-sms-otp`
- **File & Location:** `server/authRoutes.ts` (`POST /api/auth/verify-sms-otp`, lines 1412–1530)
- **What Failed:** A prior refactor caused `POST /api/auth/verify-sms-otp` to immediately register the device, create a `sess1.` session, set `mun_session` + `mun_csrf` HTTP-only cookies, and return `{ user, accessToken }`. Because `frontend/pages/LoginPage.tsx` checks `if (res.data.user && res.data.nextStep !== 'TOTP')`, Admin `MC2627110001` was logged in after Layer 3 SMS OTP and skipped Layer 4 Google Authenticator TOTP completely.
- **Confirmed Repair:** Added `const requiresMandatoryTotp = user.role === 'ADMIN' || store.isMasterAdminUser(user);`. When true:
  1. Burns the `ch2.` SMS challenge (`otpHash` cleared, `ch2-used` hash revoked) so SMS OTP cannot be replayed.
  2. Never creates a session, never sets `mun_session`/`mun_csrf`, never returns `accessToken` or `user`, and never registers/touches devices at Layer 3.
  3. Checks `!user.totpEnabled`: if TOTP is not yet enrolled, reuses a valid pending un-enrolled secret via `decryptTotpSecret(..., user.userId)` (or provisions a fresh 160-bit Base32 secret only when none exists) and returns setup QR/manual data; if `user.totpEnabled === true`, **preserves the existing enrolled secret** and omits `manualSecret`/`qrCodeDataUrl`.
  4. Seals a Stage 4 `ch3.` token (`s: 'TOTP'`), syncs `totpChallenge` (and newly provisioned secret if applicable) via `assertRequiredAdminFirestoreWrite`, logs `OTP_VERIFIED`, and returns `{ challengeId: ch3Id, nextStep: 'TOTP', requiresSetup, totpEnabled, totpVerified, accountLabel, issuer }`.
- **Intentional Boundary:** Non-Admin (`MANAGER` / `STAFF`) paths below line 1531 were left untouched until AUTH-02 Manager repair is authorized.

### Root Cause 2 — Master Admin Unlock Blocked in `PATCH /api/users/:id/status`
- **File & Location:** `server/app.ts` (`PATCH /api/users/:id/status`, lines 3447–3508)
- **What Failed:** The route checked `store.isMasterAdminUser(target)` (returning `403`) and `actor.userId === target.userId` (returning `400`) **before** evaluating whether `req.body.status === 'ACTIVE'`. As a result, Master Admin unlock requests to restore an `ACTIVE` status or clear failed-attempt lockouts were erroneously rejected with `403`/`400`.
- **Confirmed Repair:**
  1. Refreshes `target` via `refreshUserRecordFromFirebase(store, target.userId)` and validates `nextStatus` (`ACTIVE | SUSPENDED | DEACTIVATED | REJECTED`) first.
  2. Blocks `isMasterTarget && nextStatus !== 'ACTIVE'` (`403` + `UNAUTHORIZED_ACCESS` audit log).
  3. Blocks non-Master-Admin callers attempting `{ status: 'ACTIVE' }` on Master Admin (`403` + `UNAUTHORIZED_ACCESS` audit log).
  4. Restricts self-modification check (`actor.userId === target.userId`) to `nextStatus !== 'ACTIVE'`, permitting Master Admin account recovery/unlock.
  5. When `nextStatus === 'ACTIVE'`, resets `failedLoginAttempts = 0`, `lockedUntil = null`, and `lastFailedLoginAt = null`.

### Root Cause 3 — Supporting Auth Diagnostics & Test Suite Alignment
- **`server/authRoutes.ts`:**
  - `POST /api/auth/login-credentials` (lines 593, 658): sets `user.lastFailedLoginAt = new Date().toISOString()` on bad password and clears `user.lastFailedLoginAt = null` on valid password.
  - `POST /api/auth/verify-totp`: includes `browserInfo` and `osInfo` on the returned `device` summary object.
- **Test Helpers & Suites:** Updated Admin `MC2627110001` tests that previously asserted SMS OTP returned `mun_session`/`accessToken` directly (`tests/testAuthHelper.ts`, `tests/totp_persistence_multi_instance.test.ts`, `tests/master_audit_security_and_journal.test.ts`, `tests/security.test.ts`, `tests/phase2_phase3_sl15_30_remediation.test.ts`), fixed `testAuthHelper.ts` to read live `decryptTotpSecret(uObj.totpSecretEncrypted, uObj.userId)` before falling back to cache (preventing stale secrets after TOTP re-enrollment tests), and created dedicated suite `tests/auth_admin_repair.test.ts`.

---

## 4. Changed Files, Pre-Edit Backups & SHA-256 Checksums

All modified existing files were backed up bit-for-bit prior to editing under `/.backups/20261214T065024Z/` and `/.backups/20261214T071119Z/`.

### Modified & Created Files

| File Path | Backup Location | Before SHA-256 | After SHA-256 | Change Type |
| :--- | :--- | :--- | :--- | :--- |
| `server/authRoutes.ts` | `.backups/20261214T065024Z/server/authRoutes.ts` | `5859284cbdf0a8fbc095d0a377597e511393a773def1c65d67f337ac159089e8` | `3bd555907035c6590bc6e604f337d41e462ef4c449a51febd236dd481c071d12` | Admin 4-layer TOTP enforcement, `lastFailedLoginAt`, device metadata |
| `server/app.ts` | `.backups/20261214T065024Z/server/app.ts` | `b0802e8d70ad3c5f6a5f9e041de4ed986bc657c1fa967f72f7b2e2857ec18b63` | `746a68ca122920e9853965681b7449cdcd9126c69815eb77924db1ee95b6977d` | Master Admin `PATCH /api/users/:id/status` unlock ordering & lockout clear |
| `tests/testAuthHelper.ts` | `.backups/20261214T065024Z/tests/testAuthHelper.ts` | `29458a01c41c8af328c50d2f55c54bc984bfa588b079f63a636516dac08f3006` | `97160028379054bfd985da97279d2ac1d37412944ecb31ee5691b7d61a44c641` | Dual-mode 4-layer Admin TOTP flow & live encrypted TOTP secret resolution |
| `tests/totp_persistence_multi_instance.test.ts` | `.backups/20261214T065024Z/tests/totp_persistence_multi_instance.test.ts` | `ec451dac76b40233965b2c6668614f1aa3850490db34c8a2f2ec5609f1b0e140` | `c06e7795d465d0bd13c49ec31beee4114909fa23628a96489db888526e258fdf` | Test D updated for Admin mandatory Layer 4 TOTP handoff |
| `tests/master_audit_security_and_journal.test.ts` | `.backups/20261214T065024Z/tests/master_audit_security_and_journal.test.ts` | `4433c31ce94d3f1a66f11a7a871b2b12513466dd0efd0769160c87b4c5d95004` | `664e1162019b40b528f1480eb46e5220159eae13e75e74383f9edf18bffe5245` | Gate B updated for enrolled TOTP secret preservation |
| `tests/security.test.ts` | `.backups/20261214T071119Z/tests/security.test.ts` | `db49fc2b328bc6d8cc64e1037104b094c0970756c6e31b4fec3ac139eedc3842` | `9c3ce9e715ecea3a7bb8ae8b50aad3d142897717d7c4ce22099e926bd789ddc4` | Tests 15 & 18 updated for 4-layer Admin TOTP completion |
| `tests/phase2_phase3_sl15_30_remediation.test.ts` | `.backups/20261214T071119Z/tests/phase2_phase3_sl15_30_remediation.test.ts` | `d7458dcf9936414b5d637a06ded0df7628ab5a83bdd6049133dd08b2ecd40b26` | `a3bfc18ac7161b1dacbbe4cad8af877e38dcb2a87d35b88bea8e4a150b4fa7eb` | `attemptFourLayerLoginWithDeviceCookie` updated for Stage 4 TOTP |
| `tests/auth_admin_repair.test.ts` | *(New File)* | N/A | `5f4f04e0ef763db204d3094a4685e9ada8a76ca7c8e82a3c87a4dc6396dfe351` | Dedicated AUTH-01 Admin 4-layer & lock/unlock regression suite |

### Locked Login UI Integrity Verification (Unchanged)

| Locked File | Before SHA-256 | Current After SHA-256 | Integrity |
| :--- | :--- | :--- | :--- |
| `frontend/pages/LoginPage.tsx` | `4427536c0dff5779ad17f7379d2386396d1d121ffd3536c3e62bb6a2c40fe0bf` | `4427536c0dff5779ad17f7379d2386396d1d121ffd3536c3e62bb6a2c40fe0bf` | `MATCH` |
| `frontend/css/login-lock.css` | `30d5561c520714eca671738ceff5962648ca205f147c9dd240c92b03adb37b1` | `30d5561c520714eca671738ceff5962648ca205f147c9dd240c92b03adb37b1` | `MATCH` |
| `frontend/components/BrandLogo.tsx` | `dc9592c5f4d874d67d219d400ee53df3185acb7c7768583909a36723ef0f9a7c` | `dc9592c5f4d874d67d219d400ee53df3185acb7c7768583909a36723ef0f9a7c` | `MATCH` |
| `frontend/assets/brand.ts` | `97432caa9d05e440eefd45580fc4a56308c03bfed00267848fbc3d7387950790` | `97432caa9d05e440eefd45580fc4a56308c03bfed00267848fbc3d7387950790` | `MATCH` |
| `frontend/App.tsx` | `6be3d579fa48c58fe0f6e87b0a20c6ba5166be846c07743ae9202c9d8b977254` | `6be3d579fa48c58fe0f6e87b0a20c6ba5166be846c07743ae9202c9d8b977254` | `MATCH` |
| `tests/login_ui_lock.test.ts` | `1c513fd49066c3e3fbd660e6f16a8baf2b3a4fcb19962503d951357358842996` | `1c513fd49066c3e3fbd660e6f16a8baf2b3a4fcb19962503d951357358842996` | `MATCH` |
| `docs/LOGIN-DESIGN-LOCK.md` | `4efb2c83a87aa78b6895f4e86305c9c136455fe20daee8de2d79bcd7bdeb295e` | `4efb2c83a87aa78b6895f4e86305c9c136455fe20daee8de2d79bcd7bdeb295e` | `MATCH` |

---

## 5. Verification Results by Environment

### A. LOCAL (`AI Studio Sandbox`)

1. **Dedicated AUTH-01 & UI Lock Verification (`tests/auth_admin_repair.test.ts` + `tests/login_ui_lock.test.ts`)** — `PASS` (6 / 6)
   - `tests/auth_admin_repair.test.ts`: **3 / 3 PASS**
     - Test 1: Canonical ID `MC2627110001` (`Tdzhlv7hycUNYItrcI9G0nAWf112`), aliases (`mc2627110001`, `MC262711001`, email, 10-digit mobile), wrong password rejection (`401`), 5-attempt lockout (`423`), password/TOTP non-reset invariant.
     - Test 2: Mandatory 4-layer sequence (`login-credentials` -> `verify-captcha` failure `422` & success -> `verify-sms-otp` failure `401..429` & success returning `nextStep: 'TOTP'` + `ch3.` with **no** `mun_session`, `mun_csrf`, `accessToken`, or `user`, verified `/api/auth/me` returns `401` before Step 4 -> `verify-totp` failure `401..429`, monotonic replay protection, TOTP success issuing `mun_session`/`mun_csrf`, and single-use recovery code login).
     - Test 3: Master Admin lock/unlock protection (`SUSPENDED`/`DEACTIVATED`/`REJECTED` blocked `403`, non-Master-Admin `ACTIVE` unlock blocked `403`, Master Admin `ACTIVE` unlock allowed `200` and clears lockouts), logout revocation, and `TRUSTED` -> `REVOKED` device instant session termination + `403` Step 4 block.
   - `tests/login_ui_lock.test.ts`: **3 / 3 PASS**
2. **Targeted Admin Auth & Multi-Instance Regression Run** — `PASS` (24 / 24 & 39 / 39)
   - `NODE_ENV=test npx tsx --test tests/login_ui_lock.test.ts tests/auth_admin_repair.test.ts tests/phase8_1_security_hardening.test.ts tests/totp_persistence_multi_instance.test.ts tests/master_audit_security_and_journal.test.ts tests/sl008_remediation_regression.test.ts` -> **24 / 24 PASS**.
   - `NODE_ENV=test npx tsx --test tests/security.test.ts tests/phase2_phase3_sl15_30_remediation.test.ts tests/auth_admin_repair.test.ts` -> **39 / 39 PASS**.
3. **Full `npm test` Suite (`NODE_ENV=test npm test`)** — **150 / 151 PASS, 1 FAIL**
   - Failed Check: `tests/sl01_05_wave1_remediation.test.ts:157` (`package-lock.json must exist` — repo uses `bun.lock`, pre-existing and unrelated to AUTH-01) -> Status: `OPEN`.
4. **Password Persistence Suite (`NODE_ENV=test npx tsx --test tests/persistence_password.test.ts`)** — **2 / 4 PASS, 2 FAIL**
   - Tests 3 & 4 (Admin password/lockout/Master Admin unlock): **PASS**.
   - Tests 1 & 2 (`loginAcrossRestart` line 217 `Expected TOTP secret for MC2627120001`): **FAIL** on STAFF user `MC2627120001` because non-Admin Step 3->4 TOTP changes were intentionally withheld pending AUTH-02 -> Status: `OPEN` (deferred to AUTH-02).
5. **Build, Typecheck & Serverless Smoke Checks** — `PASS`
   - `compile_applet` (`npm run build`): **PASS**
   - `lint_applet` (`tsc --noEmit`): **PASS**
   - `npm run smoke:serverless` (`api/_serverHandler.cjs` CJS & `api/index.js` ESM): **PASS** (`function`).
6. **Live Firestore Emulator Suite (`tests/real_firestore_emulator_integration.test.ts`)** — `NOT_TESTED`
   - Requires local `FIRESTORE_EMULATOR_HOST`; not executed in sandbox.

### B. STAGING
- `NOT_TESTED` — Staging environment and credentials are not available in the AI Studio sandbox.

### C. PRODUCTION (`appmuncomputerorg` / Vercel Production + Firebase Firestore)
- `PRODUCTION_NOT_VERIFIED` — Production runtime, Vercel environment variables (`AUTH_SECRET`, `TOTP_ENCRYPTION_KEY`, `FAST2SMS_API_KEY`, `VITE_FIREBASE_*`, Firebase Service Account credentials), and live Firestore user document for `MC2627110001` cannot be queried or probed from this sandbox.

---

## 6. Remaining Risks & Next Gate Boundary

1. **Manager (`MC2627110002`, AUTH-02) & Staff 4-Layer Scope Hold:** By explicit instruction, Manager and Staff roles still receive sessions at `POST /api/auth/verify-sms-otp`. Do not consider AUTH-02 resolved until separately audited and verified.
2. **Production Secret Key Alignment (`TOTP_ENCRYPTION_KEY` / `AUTH_SECRET`):** Even with `server/authRoutes.ts` fixed, live Stage 4 verification on `appmuncomputerorg` requires Vercel Production's `TOTP_ENCRYPTION_KEY` / `AUTH_SECRET` to match the key used to encrypt `MC2627110001`'s stored `totpSecretEncrypted` document in Firestore, and requires `FAST2SMS_API_KEY` + Firebase Admin credentials to be healthy in production.
3. **Device Quota (`Phase08Store` 3-device limit):** If 3 existing trusted devices occupy the global quota on production, a 4th browser/device on Admin Step 4 is intentionally blocked (`PENDING_APPROVAL` / `403` depending on policy) unless an existing device is revoked or Master Admin approves it.

---

## 7. Owner-Side Windows PowerShell Verification Commands

Run these read-only checks on Windows PowerShell inside `C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE` after syncing approved changes locally (no secrets printed):

```powershell
Set-Location "C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE"

# 1. Verify git clean state and inspect only AUTH-01 diff
git status --short
git diff --stat server/authRoutes.ts server/app.ts

# 2. Verify locked Login UI files remain untouched
Get-FileHash `
  frontend/pages/LoginPage.tsx, `
  frontend/css/login-lock.css, `
  frontend/components/BrandLogo.tsx, `
  frontend/assets/brand.ts, `
  frontend/App.tsx, `
  tests/login_ui_lock.test.ts, `
  docs/LOGIN-DESIGN-LOCK.md -Algorithm SHA256 | Format-Table -AutoSize

# 3. Run local TypeScript check, AUTH-01 suite, Login UI lock test, and build
$env:NODE_ENV = "test"
npx tsc --noEmit
npx tsx --test tests/auth_admin_repair.test.ts tests/login_ui_lock.test.ts
Remove-Item Env:NODE_ENV -ErrorAction SilentlyContinue
npm run build
npm run smoke:serverless

# 4. Read-only Vercel production env key-name check (DOES NOT print secret values)
vercel env ls production | Select-String -Pattern "AUTH_SECRET|TOTP_ENCRYPTION_KEY|FAST2SMS|FIREBASE"

# 5. Live production Step 1 smoke probe ONLY (non-destructive; stop before brute-force lockouts)
$probeUrl = "https://appmuncomputerorg/api/auth/captcha"
Invoke-RestMethod -Uri $probeUrl -Method Get | Select-Object success
```
