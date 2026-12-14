# AUTH-02 MANAGER LOGIN ROOT-CAUSE REPAIR — FINAL REPORT

**Audit Target:** Designated Manager `MC2627110002` (`MANAGER`, `isMasterAdmin: false`)  
**Task Scope:** AUTH-02 Manager Login Repair (following verified completion of AUTH-01 Admin Login)  
**Environment Scope:** `LOCAL (AI Studio Sandbox)` only — live Vercel / Firebase Production and Staging remain `PRODUCTION_NOT_VERIFIED`  
**Login UI Lock Status:** `VERIFIED_FIXED` / UNCHANGED (`docs/LOGIN-DESIGN-LOCK.md` & all 7 canonical UI/lock files verified bit-for-bit identical)

---

## 1. Executive Summary & Overall Statuses

| Check / Scope Area | Status | Environment | Evidence Summary |
| :--- | :--- | :--- | :--- |
| **AUTH-02 Root Cause:** Mandatory Stage 4 TOTP enforcement for Manager (`MC2627110002`) in `POST /api/auth/verify-sms-otp` | `VERIFIED_FIXED` | `LOCAL` | `server/authRoutes.ts` line 1413 now includes `user.role === 'MANAGER'` in `requiresMandatoryTotp`. `verify-sms-otp` burns `ch2.`, issues zero cookies/`accessToken`/`user`, seals `ch3.` with `nextStep: 'TOTP'`, and advances to `verify-totp`. |
| **AUTH-02 Dedicated Suite (`tests/auth_manager_repair.test.ts`)** | `VERIFIED_FIXED` | `LOCAL` | **4 / 4 PASS** covering Manager identity & aliases, password failures & 423 lockout without password/TOTP reset, CAPTCHA failure, SMS OTP failure, zero session before TOTP, TOTP failure/success/replay/secret preservation, RBAC boundaries, Master Admin unlock regression, session refresh/logout, and first-login password persistence across restart/Firestore hydration. |
| **Admin AUTH-01 Regression (`tests/auth_admin_repair.test.ts`)** | `VERIFIED_FIXED` | `LOCAL` | **3 / 3 PASS** — all Admin `MC2627110001` 4-layer protections and Master Admin unlock remain intact. |
| **Cross-Suite Auth & Multi-Instance TOTP Suites** | `VERIFIED_FIXED` | `LOCAL` | Updated Manager Stage 3->4 assertions in `tests/security.test.ts`, `tests/sl01_20_hardening.test.ts`, `tests/step5_rate_limit_and_ip.test.ts`, and `tests/totp_persistence_multi_instance.test.ts`. Verified **24 / 24 PASS** (`master_audit` + `phase2_phase3_sl15_30` + `sl003`) and **6 / 6 PASS** in `totp_persistence_multi_instance`. |
| **Locked Login UI (`docs/LOGIN-DESIGN-LOCK.md`)** | `VERIFIED_FIXED` | `LOCAL` | `tests/login_ui_lock.test.ts` **3 / 3 PASS**; all 7 canonical UI/lock files match baseline SHA-256 bit-for-bit. |
| **Build, TypeScript Lint & Serverless Bundle Smoke Check** | `VERIFIED_FIXED` | `LOCAL` | `compile_applet` (`npm run build`), `lint_applet` (`tsc --noEmit`), and `npm run smoke:serverless` (CJS & ESM handler checks) passed cleanly. |
| **Full `npm test` Suite (`NODE_ENV=test npm test`)** | `OPEN` (150 / 151 Pass) | `LOCAL` | **150 PASS / 1 FAIL**: only failure is pre-existing `tests/sl01_05_wave1_remediation.test.ts:157` (`package-lock.json must exist` in a workspace using `bun.lock`) — unrelated to AUTH-01/AUTH-02. |
| **Non-Admin/Non-Manager (`STAFF`) Role Path (`MC2627120001`)** | `OPEN` (Out of AUTH-02 Scope) | `LOCAL` | `STAFF` role was intentionally left unchanged; `tests/persistence_password.test.ts` passes Tests 3 & 4 (Admin/lockout) and fails Tests 1 & 2 on STAFF user `MC2627120001` (`Expected TOTP secret for MC2627120001`). |
| **Live Firestore Emulator Suite (`tests/real_firestore_emulator_integration.test.ts`)** | `NOT_TESTED` | `LOCAL` | `FIRESTORE_EMULATOR_HOST` not configured in sandbox; not executed against live emulator. |
| **Staging Deployment & Auth Probes** | `NOT_TESTED` | `STAGING` | Staging environment not accessible from sandbox. |
| **Production (`appmuncomputerorg` / Vercel + Firebase Live)** | `PRODUCTION_NOT_VERIFIED` | `PRODUCTION` | Production Vercel, Firebase Firestore, and GCP IAM are inaccessible from sandbox; no deploys or production writes performed. |

---

## 2. Verified Canonical Manager Identity (`MC2627110002`)

Verified read-only in `server/seededAuthConstants.ts`, `server/securityStore.ts`, and `tests/auth_manager_repair.test.ts` (all secrets redacted):

- **Canonical `userId`:** `MC2627110002`
- **Role / Privilege:** `MANAGER`, `isMasterAdmin: false`
- **Canonical `firebaseUid`:** `fVhllWK74PaSS8Hr6ZzSltsx0Az2`
- **Accepted Identifier Aliases:** `MC2627110002`, lowercase `mc2627110002`, canonical Manager email (`mamunreja482@gmail.com` / case-insensitive `mamunreja482@GMAIL.COM`), and mobile (`+918101352105` / `8101352105`)
- **Credentials & Data Preservation:** Manager password hash, enrolled `totpSecretEncrypted`, recovery codes, customer records, financial ledgers/journals, and legacy Base64 customer photographs were **never reset or mutated**.

---

## 3. Exact Root Cause & Repair Summary

### Root Cause — Manager Skipped Stage 4 TOTP in `POST /api/auth/verify-sms-otp`
- **File & Location:** `server/authRoutes.ts` (`POST /api/auth/verify-sms-otp`, line 1412–1413)
- **What Failed:** During AUTH-01, `requiresMandatoryTotp` was scoped exclusively to `user.role === 'ADMIN' || store.isMasterAdminUser(user)`. Consequently, Manager (`MC2627110002`, `role === 'MANAGER'`) still fell through to the legacy Step 3 branch that registered/touched devices and minted `mun_session`, `mun_csrf`, `accessToken`, and `{ user }` directly from `/api/auth/verify-sms-otp`, bypassing Step 4 Google Authenticator TOTP.
- **Confirmed Repair:** Updated line 1413 to:
  ```ts
  const requiresMandatoryTotp =
    user.role === 'ADMIN' || user.role === 'MANAGER' || store.isMasterAdminUser(user);
  ```
  - When Manager verifies Layer 3 Fast2SMS OTP, `verify-sms-otp` now burns `ch2.`, never issues session cookies/`accessToken`/`user`, seals Stage 4 `ch3.`, reuses/provisions pending setup QR/manual key ONLY when `!user.totpEnabled` (preserving any enrolled `totpEnabled: true` secret), syncs via `assertRequiredAdminFirestoreWrite`, and requires Layer 4 `POST /api/auth/verify-totp` (or single-use recovery code) before session issuance.
  - Confirmed Manager RBAC restrictions remain enforced (`403` when attempting to create `ADMIN`/`MANAGER` accounts, reset Admin authenticator, or unlock Master Admin).

---

## 4. Changed Files, Pre-Edit Backups & SHA-256 Checksums

All modified pre-existing files were backed up prior to editing under `/.backups/20261214T072614Z/`.

### Modified & Created Files (AUTH-02 Phase)

| File Path | Backup Location | Before SHA-256 | After SHA-256 | Change Type |
| :--- | :--- | :--- | :--- | :--- |
| `server/authRoutes.ts` | `.backups/20261214T072614Z/server/authRoutes.ts` | `3bd555907035c6590bc6e604f337d41e462ef4c449a51febd236dd481c071d12` | `70227710dfc11113e7b1753379874bc662733c7e523682ff02ced28a5752c0a2` | Enforce `user.role === 'MANAGER'` in `requiresMandatoryTotp` |
| `tests/security.test.ts` | `.backups/20261214T072614Z/tests/security.test.ts` | `9c3ce9e715ecea3a7bb8ae8b50aad3d142897717d7c4ce22099e926bd789ddc4` | `dd9de5e2f862b910137015aa9857455f788e6ddc9a2946283a14f54e8da429af` | Manager test flow updated for Stage 4 `verify-totp` handoff |
| `tests/sl01_20_hardening.test.ts` | `.backups/20261214T072614Z/tests/sl01_20_hardening.test.ts` | `3faf60dc5bbd7055b7262d4d3b2b1a1dfb54cbf353b2b68d6fb339c0787fcad5` | `df23acc5ee374de8a26a70d956799e888c7179d1e94e1d1784cda2fcfd97264a` | Assert no `mun_session` before TOTP & complete Step 4 TOTP + replay check |
| `tests/step5_rate_limit_and_ip.test.ts` | `.backups/20261214T072614Z/tests/step5_rate_limit_and_ip.test.ts` | `ada23f3bdbee0d5dbbff3353f00c2f35221186f0943bb819a1560165aa38f87e` | `ea15d51b2c3beb7a0196c047d76cce663c6fa4caa7a66218f523948d63dc7c28` | Rate-limit e2e Manager test updated for Stage 4 `verify-totp` session |
| `tests/totp_persistence_multi_instance.test.ts` | `.backups/20261214T072614Z/tests/totp_persistence_multi_instance.test.ts` | `c06e7795d465d0bd13c49ec31beee4114909fa23628a96489db888526e258fdf` | `666c860b18c041563440f4422ab59d775058744c2a12f26c4a8d958fe1c83c54` | Manager rotation & multi-instance tests updated for `verify-sms-otp` -> `verify-totp` |
| `tests/auth_manager_repair.test.ts` | *(New File)* | N/A | `f07b4c6811b76c1a438237d6735d1930e839d278a6700905e17e0658bdf7b546` | Dedicated AUTH-02 Manager 4-layer, RBAC, session & restart persistence suite |

### Locked Login UI Integrity Verification (Unchanged)

| Locked File | Baseline SHA-256 | Current SHA-256 | Integrity |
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

1. **AUTH-01 + AUTH-02 + Login UI Lock (`tests/auth_admin_repair.test.ts`, `tests/auth_manager_repair.test.ts`, `tests/login_ui_lock.test.ts`)** — `PASS` (**10 / 10 PASS**)
   - `tests/auth_admin_repair.test.ts`: **3 / 3 PASS**
   - `tests/auth_manager_repair.test.ts`: **4 / 4 PASS**
   - `tests/login_ui_lock.test.ts`: **3 / 3 PASS**
2. **Additional Security, Multi-Instance TOTP & Audit Suites**
   - `NODE_ENV=test npx tsx --test tests/master_audit_security_and_journal.test.ts tests/phase2_phase3_sl15_30_remediation.test.ts tests/sl003_security_remediation.test.ts`: **24 / 24 PASS**
   - `tests/phase8_1_security_hardening.test.ts`: **4 / 4 PASS**
   - `tests/sl008_remediation_regression.test.ts`: **4 / 4 PASS**
   - `tests/totp_persistence_multi_instance.test.ts`: **6 / 6 PASS**
3. **Full `npm test` Run (`NODE_ENV=test npm test`)** — **150 / 151 PASS, 1 FAIL**
   - Sole failure: `tests/sl01_05_wave1_remediation.test.ts:157` (`package-lock.json must exist` — workspace uses `bun.lock`, unrelated to AUTH-01/AUTH-02) -> `OPEN`.
4. **Password Persistence Suite (`tests/persistence_password.test.ts`)** — **2 / 4 PASS, 2 FAIL**
   - Tests 3 & 4 (Admin password, expiry, Master Admin unlock): **PASS**.
   - Tests 1 & 2 (`loginAcrossRestart` line 217 `Expected TOTP secret for MC2627120001`): **FAIL** for `STAFF` role user `MC2627120001` (not modified because scope covered `ADMIN` and `MANAGER` only) -> `OPEN`.
5. **Build, Lint & Serverless Handler Smoke Checks** — `PASS`
   - `compile_applet` (`npm run build`): **PASS**
   - `lint_applet` (`tsc --noEmit`): **PASS**
   - `npm run smoke:serverless` (`api/_serverHandler.cjs` CJS & `api/index.js` ESM): **PASS** (`function`).
6. **Live Firestore Emulator Suite (`tests/real_firestore_emulator_integration.test.ts`)** — `NOT_TESTED` (`FIRESTORE_EMULATOR_HOST` unavailable in sandbox).

### B. STAGING
- `NOT_TESTED` — Staging deployment and credentials are unavailable from this sandbox.

### C. PRODUCTION (`appmuncomputerorg` / Vercel Production + Firebase Firestore)
- `PRODUCTION_NOT_VERIFIED` — Live Vercel environment variables, Firebase Admin/Firestore user records (`MC2627110002`), and live authentication endpoints cannot be accessed or verified from this sandbox.

---

## 6. Remaining Risks & Next Boundaries

1. **STAFF Role Path (`MC2627120001`):** `STAFF` accounts still follow the pre-existing `verify-sms-otp` branch (reflected in `tests/persistence_password.test.ts` Tests 1 & 2 failure). Evaluate separately only if explicitly requested.
2. **Production Secret Key Alignment:** Live Manager (`MC2627110002`) Step 4 verification requires production Vercel's `TOTP_ENCRYPTION_KEY` / `AUTH_SECRET` to match the key used to encrypt the stored `totpSecretEncrypted` field in Firestore `auth_users/MC2627110002`, along with healthy `FAST2SMS_API_KEY` and Firebase Admin credentials.
3. **Global 3-Device Quota:** If 3 trusted devices are already registered globally across Admin/Manager/Staff in production, a 4th device for Manager on Step 4 will hit the global 3-device policy gate unless a slot is freed/approved by Master Admin.

---

## 7. Owner-Side Windows PowerShell Verification Commands

Run these read-only checks on Windows PowerShell inside `C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE` after syncing approved changes (secrets redacted):

```powershell
Set-Location "C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE"

# 1. Inspect AUTH-02 diff & verify locked Login UI hashes
git status --short
git diff --stat server/authRoutes.ts server/app.ts
Get-FileHash `
  frontend/pages/LoginPage.tsx, `
  frontend/css/login-lock.css, `
  frontend/components/BrandLogo.tsx, `
  frontend/assets/brand.ts, `
  frontend/App.tsx, `
  tests/login_ui_lock.test.ts, `
  docs/LOGIN-DESIGN-LOCK.md -Algorithm SHA256 | Format-Table -AutoSize

# 2. Run local TypeScript check, AUTH-01/AUTH-02 tests, Login UI lock test & build
$env:NODE_ENV = "test"
npx tsc --noEmit
npx tsx --test tests/auth_admin_repair.test.ts tests/auth_manager_repair.test.ts tests/login_ui_lock.test.ts
Remove-Item Env:NODE_ENV -ErrorAction SilentlyContinue
npm run build
npm run smoke:serverless

# 3. Read-only Vercel production env key-name verification (does not print secret values)
vercel env ls production | Select-String -Pattern "AUTH_SECRET|TOTP_ENCRYPTION_KEY|FAST2SMS|FIREBASE"
```
