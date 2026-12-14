# MUN COMPUTER ERP — COMPLETE TOTP FORENSIC AUDIT REPORT

**Audit Mode:** Devil's Advocate | Strict Read-Only | Zero Source Modification  
**Repository Audited:** `/app/applet` (`muncomputer2019-hash/mun-computer-bms`)  
**Production Target:** `https://app.muncomputer.org/` (`PRODUCTION_NOT_VERIFIED` — no live network/Vercel/Firebase Console access from sandbox)  
**Firebase Project / DB:** `appmuncomputerorg` / `(default)` (`PRODUCTION_NOT_VERIFIED` — verified locally against source code + `InMemoryMockFirestore` only)  
**Audit Date:** 2026-12-14  
**Final Verdict:** **`VERIFIED_TOTP_DEFECTS_FOUND`**

---

## 1. STRICT READ-ONLY & SECRETS HYGIENE ATTESTATION

- Zero existing source files (`.ts`, `.tsx`, `.css`, `.json`, `.rules`, or test files) were edited, refactored, or deleted.
- Zero database writes, Firebase/Firestore deployments, Vercel environment changes, git pushes, or password/TOTP resets occurred against live or persistent storage. All behavioral probes executed strictly in memory using isolated ephemeral `SecurityStore` + `MockDb` instances.
- Zero secret values (passwords, SMS OTPs, Base32 TOTP secrets, AES-256-GCM ciphertext payloads, HMAC recovery codes, session tokens, cookies, or `SESSION_SECRET`/`TOTP_ENCRYPTION_KEY` material) are exposed in this report.

---

## 2. SCOPE, ACCOUNTS & ENVIRONMENT SEPARATION

### 2.1 Exact Accounts Audited
| Account Role | Canonical User ID | Holder Name | Email Identity | Designated Firebase UID | Audited Separately |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Admin** | `MC2627110001` | `SARMINA KHATUN` | `sarminakhatun482@gmail.com` | `Tdzhlv7hycUNYItrcI9G0nAWf112` | Yes (`PASS` local core flow) |
| **Manager** | `MC2627110002` | `MAMUN REJA` | `mamunreja482@gmail.com` | `fVhllWK74PaSS8Hr6ZzSltsx0Az2` | Yes (`PASS` local core flow) |

- **Legacy Mistaken Manager ID Exclusion (`MC2627120001`):** Confirmed via repository-wide grep and runtime probe (`POST /api/auth/login-credentials` -> `401 Invalid User ID or password`) that `MC2627120001` is **not** present anywhere in `server/` or `frontend/` runtime code (appears only in `tests/phase02_master.test.ts:586` as an auto-generated test staff ID and legacy historical audit documents). All Manager verification used **`MC2627110002`** exclusively.

### 2.2 Environment Separation Matrix
| Environment | Access Available | Verification Scope | Status |
| :--- | :--- | :--- | :--- |
| **LOCAL (AI Studio Sandbox `/app/applet`)** | Full read-only source inspection + `npx tsx --test` suites (39/39 passing) + isolated in-memory Express/MockFirestore HTTP probes | Code paths, crypto, RFC 6238 TOTP behavior, 4-layer sequencing, multi-instance simulation | **`VERIFIED (LOCAL)`** |
| **STAGING** | No staging URL, credentials, or Firestore emulator environment provided | Cannot probe | **`STAGING_NOT_VERIFIED`** |
| **PRODUCTION (`https://app.muncomputer.org/` / `appmuncomputerorg`)** | No Vercel CLI/env, Firebase Console/Admin credentials, or browser auth access from sandbox | Cannot observe live `auth_users` docs, active TOTP enrollment flags, Vercel `TOTP_ENCRYPTION_KEY` env vars, or live server clock skew | **`PRODUCTION_NOT_VERIFIED`** |

---

## 3. ARCHITECTURAL VERIFICATION SUMMARY (CHECKLIST 3A–3G)

### A. QR Code & Enrollment
- **Server QR & URI Generation (`server/authRoutes.ts:184–193`, `1488–1496`, `3200–3210`):**
  - `createTotpInstance` uses `OTPAuth.TOTP` (`issuer: 'MUN COMPUTER'`, `label: user.email || user.userId`, `algorithm: 'SHA1'`, `digits: 6`, `period: 30`, 160-bit / 32-char Base32 secret via `new OTPAuth.Secret({ size: 20 })`).
  - `QRCode.toDataURL(otpauthUri, { width: 200, margin: 1 })` (during `/api/auth/verify-sms-otp` when `requiresSetup === true`) and `{ width: 220, margin: 1 }` (during `/api/auth/totp/setup`) generate valid `data:image/png;base64,...` data URLs.
  - Empirically parsed `otpauthUri` with `OTPAuth.URI.parse` -> valid `otpauth://totp/MUN%20COMPUTER:...`, `algorithm: 'SHA1'`, `digits: 6`, `period: 30`, `secretBase32Len: 32`.
- **Re-Enrollment & Staged Setup Isolation (`server/authRoutes.ts:1461–1497`, `3182–3183`, `3228–3269`):**
  - Already-enrolled users (`totpEnabled: true`) receive `requiresSetup: false` and no QR/secret from `/api/auth/verify-sms-otp`.
  - First-time enrollment during login reuses an un-enrolled `totpSecretEncrypted` if already provisioned and valid, or generates and persists a new encrypted secret before advancing to `ch3.`.
  - Authenticated reconfiguration (`/api/auth/totp/setup`) stages into `pendingTotpSecretEncrypted` only, preserving active `totpSecretEncrypted` until `/api/auth/totp/confirm-setup` succeeds.
  - **Defect Found:** Emergency admin reset (`/api/auth/admin/reset-authenticator/:userId`, `server/authRoutes.ts:3514–3519`) omits clearing `pendingTotpSecretEncrypted` -> **`CONFIRMED-02`**.

### B. Secret Storage & Hydration
- **Encryption Cipher & Key Rotation (`server/crypto.ts:95–132`, `248–284`, `396–479`):**
  - TOTP secrets are encrypted with `AES-256-GCM` using 12-byte random IV and 16-byte auth tag (`v2:<ivHex>:<tagHex>:<cipherHex>`).
  - Key precedence: `TOTP_ENCRYPTION_KEY` -> `SHA-256(SERVER_SECRET + ':totp-secret-aes-256')`; decryption supports fallback through `TOTP_ENCRYPTION_KEY_PREVIOUS`, `JWT_SECRET`, `JWT_SECRET_PREVIOUS`, `SERVER_SECRET`, `SESSION_SECRET_PREVIOUS`, and `DATA_ENCRYPTION_KEY*`.
- **Firestore Protection (`firestore.rules`, `server/securityStore.ts:1780–1836`, `server/firebaseAdminDb.ts:1550–1775`):**
  - `auth_users`, `auth_sessions`, `auth_challenges`, `otp_challenges`, and `users/*/private/*` reject all client reads/writes (`allow read, write: if false;`).
  - `sanitizePublicUser` strips `totpSecretEncrypted`, `pendingTotpSecretEncrypted`, `lastTotpStepUsed`, and `recoveryCodeHashes`.
  - `syncUserRecordToFirebase` preserves existing Firestore TOTP enrollment state during routine syncs unless `{ allowTotpReset: true }` is explicitly passed (`totp/confirm-setup`, `totp/disable`, `admin/reset-authenticator`).
- **Hydration & Stale Risk:**
  - `/api/auth/totp/verify-code` and `/api/auth/recovery-codes/regenerate` omit `refreshUserRecordFromFirebase` (`CONFIRMED-05`).
  - `applyFirestoreUserRecord` (`server/firebaseAdminDb.ts:2469–2486`) applies TOTP fields across multi-doc alias merges without timestamp comparison (`POTENTIAL-02`).

### C. Google Authenticator Verification
- Standard RFC 6238 verification (`SHA1`, `6` digits, `30`s period, Base32 decoding, `window: 1` accepting `-30s`, `0s`, `+30s`, rejecting `-60s` and `+60s`).
- Recovery codes: 8 random `XXXX-XXXX` codes stored as `HMAC-SHA256` (`recovery:<NORMALIZED>`) verified in constant time (`verifyTimingSafeHex`) with single-use splice on login/reset.
- **Defects Found:**
  - Management step-up (`verifyTotpManagementStepUp`, `server/authRoutes.ts:3144–3160`) lacks `lastTotpStepUsed` replay prevention (`CONFIRMED-03`).
  - Cross-instance concurrent `/api/auth/verify-totp` race under realistic Firestore RTT allows `[200, 200]` execution with the same TOTP code or same single-use recovery code (`CONFIRMED-04`).
  - Dual `Date.now()` read around `totp.validate()` creates a micro-window 30s step boundary edge skew (`POTENTIAL-01`).

### D & E. 4-Layer Authentication Flow, Security & Bypass Checks
- Exact sequence enforced via AES-256-GCM sealed + Firestore-tracked challenge tokens (`ch1.` -> `ch2.` -> `ch3.` -> `sess1.`):
  1. `POST /api/auth/login-credentials` -> verifies bcrypt/scrypt password, issues `ch1.` (`CAPTCHA`).
  2. `POST /api/auth/verify-captcha` -> verifies SVG/server CAPTCHA, dispatches Fast2SMS OTP, consumes `ch1.`, issues `ch2.` (`SMS_OTP`).
  3. `POST /api/auth/verify-sms-otp` -> verifies HMAC-SHA256 SMS OTP; **for both `ADMIN` (`MC2627110001`) and `MANAGER` (`MC2627110002`)** (`server/authRoutes.ts:1447–1448`), unconditionally enters `if (requiresMandatoryTotp)`, burns `ch2.`, issues `ch3.` (`TOTP`), and **never sets `mun_session` cookie or returns `accessToken`**. Protected routes (`/api/auth/me`, `/api/users`) return `401` pre-TOTP.
  4. `POST /api/auth/verify-totp` -> verifies CAPTCHA + SMS timestamps (`captchaVerifiedAt`, `otpVerifiedAt`), User-Agent hash binding (`sha256(getDeviceInfo(req))`), TOTP/recovery code, 3-device quota, consumes `ch3.`, and issues `mun_session` (`HttpOnly`) + `mun_csrf`.
- **Defect Found:** Emergency `/api/auth/admin/reset-authenticator/:userId` revokes only in-memory `store.sessions`, leaving target user sessions created on other serverless workers active in Firestore `auth_sessions` (`CONFIRMED-01`).

### F. Legacy & Fallback Conflicts
- No `localTotp` / `LOCAL_TOTP` fallback exists in runtime code.
- Legacy client-side OTP/TOTP helpers in `frontend/services/clientAuth.ts:350–418` permanently throw `410 legacy_client_auth_disabled` / `FALLBACK`.
- Dormant TypeScript interfaces (`ClientTotpStorageRecord`, `CLIENT_STEP2_CHALLENGE_KEY`) remain in `frontend/services/clientAuth.ts:11,88–96` (`POTENTIAL-04`).

### G. Production vs Local Differences
- Local sandbox verification used `InMemoryMockFirestore` and mocked `FAST2SMS_API_KEY=''` (sandbox preview mode).
- Vercel production runs multi-instance serverless functions (`vercel.json:5–10`, `api/index.js` + `api/_serverHandler.cjs`, 30s `maxDuration`). The multi-instance bugs (`CONFIRMED-01`, `CONFIRMED-04`, `CONFIRMED-05`) are **specifically amplified** in Vercel multi-instance serverless execution.
- Live Vercel env configuration (`TOTP_ENCRYPTION_KEY`, `SESSION_SECRET`, `FAST2SMS_API_KEY`), live Firestore `(default)` document values, and live container clock skew remain **`PRODUCTION_NOT_VERIFIED`**.

---

## 4. TEST MATRIX & OBSERVED EXECUTION RESULTS (LOCAL)

### 4.1 Existing Regression Suites Executed (Read-Only)
Command:
```bash
NODE_ENV=test npx tsx --test tests/totp_persistence_multi_instance.test.ts tests/auth_admin_repair.test.ts tests/auth_manager_repair.test.ts tests/auth_first_login_persistence_repair.test.ts tests/sl01_20_hardening.test.ts tests/step5_rate_limit_and_ip.test.ts tests/sl007_da_p0_02_session_fail_closed.test.ts tests/login_ui_lock.test.ts tests/client_auth.test.ts
```
Observed Result: **`39` top-level tests (`+6` nested multi-instance TOTP subtests), `39 pass`, `0 fail`, `0 skipped`**.

### 4.2 Ephemeral Section-4 Adversarial Behavioral Matrix (In-Memory Probe)
All probes ran in isolated in-memory processes (`npx tsx -`) with zero persistent DB/filesystem modifications:

| # | Test Scenario | Target Account(s) | Observed Result (Local) | Status |
| :--- | :--- | :--- | :--- | :--- |
| 1 | Valid 6-digit TOTP code (`window: 1`) | `MC2627110001`, `MC2627110002` | `200`, `mun_session` + `mun_csrf` issued, `/api/auth/me` -> `200` | **PASS** |
| 2 | Invalid 6-digit TOTP (`000000`) | `MC2627110001` | `401 Invalid 6-digit Google Authenticator code. 4 attempt(s) remaining.` | **PASS** |
| 3 | Expired / Future TOTP outside window (`-60s`, `+60s`) & edges (`-30s`, `+30s`) | `MC2627110001`, `MC2627110002` | `-60s` -> `401`, `+60s` -> `401`; `-30s` (delta -1) -> `200`, `+30s` (delta +1) -> `200` | **PASS** |
| 4 | Replayed TOTP within same 30s window | `MC2627110001` | Sequential `/verify-totp` -> `401` (`already been used`); Replay on `/totp/setup` -> **`200` ACCEPTED**; Replay `/verify-code` -> `/totp/disable` -> **`200` ACCEPTED** | **FAIL (`CONFIRMED-03`)** |
| 5 | Wrong-user secret isolation (Admin code on Manager `ch3.`) | `MC2627110001` -> `MC2627110002` | `401` rejected cleanly | **PASS** |
| 6 | Missing secret handling (`ch3.` without `ts`, unset user secret) | `MC2627110001` | `400 Authenticator secret not provisioned for this challenge.` | **PASS** *(stale `pendingTotpSecretEncrypted` post-reset -> `CONFIRMED-02`)* |
| 7 | SMS OTP without TOTP for Admin | `MC2627110001` | `verify-sms-otp` returns `nextStep: 'TOTP'`, `hasSessionCookieAfterSms: false`, `hasAccessTokenAfterSms: false`; `/api/auth/me` -> `401`, `/api/users` -> `401`; `ch2.` on `/verify-totp` -> `403` | **PASS** |
| 8 | SMS OTP without TOTP for Manager | `MC2627110002` | `verify-sms-otp` returns `nextStep: 'TOTP'`, `hasSessionCookieAfterSms: false`; `/api/auth/me` -> `401` | **PASS** |
| 9 | Admin (`MC2627110001`) 4-layer login end-to-end | `MC2627110001` | Completed `ch1.` -> `ch2.` -> `ch3.` -> `sess1.`, 8 recovery codes, `v2:` AES-256-GCM ciphertext stored | **PASS (LOCAL)** |
| 10 | Manager (`MC2627110002`) 4-layer login + wrong ID `MC2627120001` rejection | `MC2627110002` (`MC2627120001` rejected) | `MC2627110002` completed 4-layer -> `200`; `MC2627120001` -> `401 Invalid User ID or password.` | **PASS (LOCAL)** |
| 11 | QR Code format & `otpauth://` URI validation | `MC2627110001`, `MC2627110002` | `qrCodeDataUrl` starts with `data:image/png;base64,`; `OTPAuth.URI.parse` valid (`issuer='MUN COMPUTER'`, `SHA1`, `6` digits, `30s`, `32`-char Base32) | **PASS** |
| 12 | Cold-start & multi-instance hydration + post-reset session sync | `MC2627110001`, `MC2627110002` | Enrollment hydration across instances passes (39/39 suite); cross-instance `/admin/reset-authenticator` leaves Instance B session alive (`200`) and allows stale `pendingTotpSecretEncrypted` re-confirm (`200`) | **FAIL (`CONFIRMED-01`, `CONFIRMED-02`)** |
| 13 | Concurrent TOTP / recovery race across 2 instances (30ms Firestore RTT) | `MC2627110001` | Parallel `/verify-totp` with 2 `ch3.` tokens & same unused TOTP code -> **`[200, 200]`**; parallel same single-use recovery code -> **`[200, 200]`** | **FAIL (`CONFIRMED-04`)** |

---

## 5. FORENSIC FINDINGS REGISTER (12 MANDATORY FIELDS PER FINDING)

### 5.1 CONFIRMED DEFECTS (Directly Observed in Source + Reproduced Locally)

---

#### CONFIRMED-01: Cross-Instance Session Survival After Emergency Admin Authenticator Reset
1. **Severity:** `HIGH`
2. **Component:** `Session` / `Backend`
3. **File Path + Line Number:**
   - `server/authRoutes.ts:3521–3540` (`/api/auth/admin/reset-authenticator/:userId`)
   - `server/app.ts:1535–1664` (`evaluateSessionToken`), `1823–1919` (`requireAuth` remote session check)
   - `server/firebaseAdminDb.ts` (lacks bulk revocation helper for `auth_sessions` by `userId`)
4. **User Account Affected:** `Both` (`MC2627110001` or `MC2627110002` — any account undergoing emergency authenticator reset, directly reproduced on `MC2627110002`)
5. **Environment:** `LOCAL` (reproduced) / Architectural impact applies to `PRODUCTION` multi-instance Vercel (`PRODUCTION_NOT_VERIFIED` live)
6. **Exact Reproduction Steps:**
   1. Manager (`MC2627110002`) completes 4-layer login on serverless Instance B, obtaining `mun_session` + `mun_csrf` cookies stored in Instance B RAM and Firestore `auth_sessions`.
   2. Master Admin (`MC2627110001`) executes `POST /api/auth/admin/reset-authenticator/MC2627110002` on serverless Instance A (`200 OK`).
   3. Manager immediately calls `GET /api/auth/me` (or protected ERP routes) on Instance B with the pre-reset cookies.
7. **Expected Behavior:** Emergency authenticator reset immediately invalidates **all** active sessions of the target user across every serverless instance and Firestore `auth_sessions` so no pre-reset session can access the ERP or invoke `/api/auth/totp/confirm-setup`.
8. **Actual Behavior:** Instance A iterates only over in-memory `store.sessions.entries()` (`server/authRoutes.ts:3524–3532`), leaving sessions created on Instance B `ACTIVE` in Firestore `auth_sessions` and Instance B RAM. Manager's `GET /api/auth/me` on Instance B returned **`200 OK`**. Additionally, sealed `sess1.` tokens carry no `authenticatorResetAt` claim (`server/app.ts:1519–1532`, `1645–1664`).
9. **Root Cause:** Session revocation in `/api/auth/admin/reset-authenticator/:userId` relies exclusively on local-worker `store.sessions` iteration instead of querying/batch-revoking all `auth_sessions` where `userId == target.userId` in Firestore and checking an authoritative `authenticatorResetAt` timestamp in `evaluateSessionToken` / `requireAuth`.
10. **Security Impact:** If an account is suspected compromised and Admin triggers emergency authenticator reset to lock out an attacker holding an active session, the attacker retains full authenticated API access (and, combined with `CONFIRMED-02`, can silently re-enable TOTP on the account).
11. **Minimal Safe Fix Plan (DO NOT APPLY FIX IN THIS AUDIT):**
    - Add a `revokeAllUserSessionsInFirebase(userId)` helper in `server/firebaseAdminDb.ts` querying `auth_sessions` (`where('userId', '==', canonicalUserId)`) and batch-marking `status: 'REVOKED'` inside `assertRequiredAdminFirestoreWrite`.
    - Persist `totpResetAt` on `ServerUser` during `/api/auth/admin/reset-authenticator/:userId` and `/api/auth/totp/disable`, return `remoteTotpResetAt` in `verifyActiveSessionInFirebase`, and reject sessions with `createdAt < totpResetAt` in `evaluateSessionToken` (`server/app.ts`) identically to `passwordChangedAt`.
12. **Verification Criteria:** Repeating the cross-instance test (Manager login on Instance B -> Admin reset on Instance A -> Manager `GET /api/auth/me` on Instance B) must return `401 Session has been invalidated.` both before and after cold-start `sess1.` reconstruction.

---

#### CONFIRMED-02: Stale Staged `pendingTotpSecretEncrypted` Survives `/api/auth/admin/reset-authenticator/:userId`
1. **Severity:** `HIGH`
2. **Component:** `Secret Storage` / `Backend`
3. **File Path + Line Number:**
   - `server/authRoutes.ts:3514–3519` (`/api/auth/admin/reset-authenticator/:userId`)
   - `server/authRoutes.ts:3228–3253` (`handleConfirmTotpSetup`)
   - Compare with `server/authRoutes.ts:3374–3379` (`/api/auth/totp/disable`)
4. **User Account Affected:** `Both` (reproduced on `MC2627110002`; applies equally to `MC2627110001` if reset by Master Admin logic or self-setup staging)
5. **Environment:** `LOCAL` (reproduced)
6. **Exact Reproduction Steps:**
   1. Authenticated user (`MC2627110002`) calls `POST /api/auth/totp/setup` (with valid step-up), staging a new secret in `pendingTotpSecretEncrypted` (`200 OK`).
   2. Admin (`MC2627110001`) triggers emergency `POST /api/auth/admin/reset-authenticator/MC2627110002` (`200 OK`).
   3. Inspect `auth_users/MC2627110002` -> `pendingTotpSecretEncrypted` remains populated.
   4. Using a non-revoked session (`CONFIRMED-01`) or post-reset session prior to re-calling `/setup`, call `POST /api/auth/totp/confirm-setup` with a 6-digit code matching the pre-reset staged secret (omitting `secret`).
7. **Expected Behavior:** `/api/auth/admin/reset-authenticator/:userId` wipes **all** TOTP state including `target.pendingTotpSecretEncrypted = undefined`, matching `/api/auth/totp/disable` (`server/authRoutes.ts:3375`).
8. **Actual Behavior:** `target.pendingTotpSecretEncrypted` remained stored in Firestore (`pendingTotpSecretStillPresentInFirestore: true`), and `POST /api/auth/totp/confirm-setup` immediately returned **`200 OK`** (`totpEnabledReclaimedWithoutSetup: true`), activating the pre-reset staged secret.
9. **Root Cause:** Developer cleared `totpSecretEncrypted`, `totpEnabled`, `totpEnrolledAt`, `lastTotpStepUsed`, and `recoveryCodeHashes` at lines `3514–3518` but omitted `target.pendingTotpSecretEncrypted = undefined;`.
10. **Security Impact:** Emergency authenticator reset fails to eradicate previously staged TOTP keys, enabling an attacker with pre-reset knowledge of a staged QR secret (combined with `CONFIRMED-01` or any live session) to silently reclaim MFA after Admin reset.
11. **Minimal Safe Fix Plan (DO NOT APPLY FIX IN THIS AUDIT):**
    - Add `target.pendingTotpSecretEncrypted = undefined;` in `server/authRoutes.ts:3514–3519`, and ensure `syncUserRecordToFirebase` writes `pendingTotpSecretEncrypted: null` when `allowTotpReset: true`.
12. **Verification Criteria:** After `/api/auth/admin/reset-authenticator/:userId`, Firestore `auth_users/<userId>.pendingTotpSecretEncrypted` must be `null`/absent, and `POST /api/auth/totp/confirm-setup` with any pre-reset code must fail with `400 No pending TOTP setup key found`.

---

#### CONFIRMED-03: Same-Window TOTP Replay Accepted by `verifyTotpManagementStepUp` (`/totp/setup` & `/totp/disable`)
1. **Severity:** `MEDIUM`
2. **Component:** `Verification` / `Backend`
3. **File Path + Line Number:**
   - `server/authRoutes.ts:3144–3160` (`verifyTotpManagementStepUp`)
   - `server/authRoutes.ts:3176` (`POST /api/auth/totp/setup`)
   - `server/authRoutes.ts:3370` (`POST /api/auth/totp/disable`)
4. **User Account Affected:** `Both` (`MC2627110001` can trigger both `/totp/setup` and `/totp/disable`; `MC2627110002` can trigger `/totp/setup`)
5. **Environment:** `LOCAL` (reproduced)
6. **Exact Reproduction Steps:**
   1. Admin (`MC2627110001`) consumes a valid 6-digit TOTP code `C` on `POST /api/auth/verify-totp` (`200 OK`) OR `POST /api/auth/totp/verify-code` (`200 OK`).
   2. Within the same `window: 1` (90-second window), submit the exact same `{ totpCode: C }` to `POST /api/auth/totp/setup` (while session is past `reauthenticatedUntil` window or fresh replay) or `POST /api/auth/totp/disable`.
7. **Expected Behavior:** A TOTP code already consumed for login, verification, or step-up (`currentStep <= actor.lastTotpStepUsed`) must be rejected with `401 This Google Authenticator code has already been used`, and valid step-up consumption must advance `actor.lastTotpStepUsed` in Firestore.
8. **Actual Behavior:** `verifyTotpManagementStepUp` checks `validate({ token: totpCode, window: 1 })` only and ignores `actor.lastTotpStepUsed`. Empirically, `POST /api/auth/totp/setup` returned **`200 OK`** reusing the exact login TOTP code, and `POST /api/auth/totp/disable` returned **`200 OK`** reusing a code just consumed by `/api/auth/totp/verify-code`.
9. **Root Cause:** `verifyTotpManagementStepUp` omitted the `currentStep = Math.floor(Date.now() / 30_000) + delta` check against `actor.lastTotpStepUsed` and did not persist `lastTotpStepUsed` to Firestore.
10. **Security Impact:** Violates RFC 6238 single-use code enforcement. An attacker intercepting a victim's current 6-digit TOTP code alongside an active cookie/CSRF context can immediately replay that same code within 90 seconds to disable Master Admin MFA (`/totp/disable`) or stage a replacement secret (`/totp/setup`).
11. **Minimal Safe Fix Plan (DO NOT APPLY FIX IN THIS AUDIT):**
    - Inside `verifyTotpManagementStepUp` (`server/authRoutes.ts:3144–3160`), enforce `currentStep <= actor.lastTotpStepUsed` rejection (`401`), update `actor.lastTotpStepUsed = currentStep`, and persist via `syncUserRecordToFirebase` under lock before returning `actor`.
12. **Verification Criteria:** Replaying a TOTP code consumed on `/verify-totp` or `/totp/verify-code` against `/totp/setup` or `/totp/disable` within the same 90s window must fail with `401`.

---

#### CONFIRMED-04: Cross-Instance TOCTOU Race Allows Concurrent Reuse of Single-Use TOTP & Recovery Codes
1. **Severity:** `HIGH`
2. **Component:** `Verification` / `Auth Flow` / `Backend`
3. **File Path + Line Number:**
   - `server/authRoutes.ts:1863–2026`, `2204–2212` (`POST /api/auth/verify-totp`)
   - Same unlocked read-check-write pattern in `server/authRoutes.ts:2881–2984` (`/reset-password`), `3312–3355` (`/totp/verify-code`), `3407–3456` (`/recovery-codes/regenerate`)
4. **User Account Affected:** `Both` (`MC2627110001` & `MC2627110002`)
5. **Environment:** `LOCAL` (reproduced across two server instances under simulated 30ms Firestore RTT) / Critical applicability in `PRODUCTION` Vercel serverless (`PRODUCTION_NOT_VERIFIED` live)
6. **Exact Reproduction Steps:**
   1. Complete Steps 1–3 twice in parallel for `MC2627110001` (once on Instance A -> `ch3_A`, once on Instance B -> `ch3_B`).
   2. Simultaneously invoke `POST /api/auth/verify-totp` on Instance A (`ch3_A`, unused TOTP code `C`) and Instance B (`ch3_B`, same code `C`) while Firestore latency is `30ms`.
   3. Repeat the exact test using two valid `ch3.` tokens and the **same single-use recovery code** `R`.
7. **Expected Behavior:** Only **one** of the two concurrent requests succeeds (`200`); the second request must fail (`401`) because both TOTP codes and recovery codes are strictly single-use.
8. **Actual Behavior:** Both concurrent requests returned **`[200, 200]`** for both the 6-digit TOTP code and the single-use recovery code (`LATENCY_30MS_CROSS_INSTANCE_TOTP_RACE: [200, 200]`, `LATENCY_30MS_CROSS_INSTANCE_RECOVERY_RACE: [200, 200]`). Furthermore, for concurrent first-time enrollments (`!user.totpEnabled`), line `2005` (`user.totpEnabled && ...`) skips replay detection altogether, causing two concurrent enrollments to overwrite each other's `recoveryCodeHashes`.
9. **Root Cause:** `consumeAuthChallengeInFirebase` atomically locks a single `challengeId`, **not** the user's TOTP/recovery document (`auth_users/<userId>`). Each worker independently calls `refreshUserRecordFromFirebase`, verifies `lastTotpStepUsed` / `recoveryCodeHashes` in memory, runs device quota checks, and writes `syncUserRecordToFirebase` non-transactionally (`set(..., { merge: true })`).
10. **Security Impact:** Enables multi-session / multi-instance replay of single-use TOTP codes and unlimited parallel consumption of a single-use recovery code during concurrent login/reset attempts.
11. **Minimal Safe Fix Plan (DO NOT APPLY FIX IN THIS AUDIT):**
    - Implement an atomic Firestore transaction (`db.runTransaction`) in `server/firebaseAdminDb.ts` (e.g., `consumeTotpOrRecoveryStepInFirebase`) paired with local `withOperationLock(\`totp:${user.userId}\`, ...)` that reads `auth_users/<userId>` inside the transaction, verifies `currentStep > lastTotpStepUsed` (even during first-time enrollment once initialized or via atomic `totpEnabled` transition) or removes the matched `recoveryCodeHash`, and writes atomically *before* minting session cookies.
12. **Verification Criteria:** Parallel `Promise.all` requests across two instances with 30ms+ Firestore latency holding distinct `ch3.` tokens and identical TOTP or recovery code must yield exactly one `200` and one `401`.

---

#### CONFIRMED-05: `/totp/verify-code` and `/recovery-codes/regenerate` Skip Firestore Hydration Refresh
1. **Severity:** `LOW`
2. **Component:** `Secret Storage` / `Verification` / `Backend`
3. **File Path + Line Number:**
   - `server/authRoutes.ts:3312–3313` (`POST /api/auth/totp/verify-code`)
   - `server/authRoutes.ts:3407–3408` (`POST /api/auth/recovery-codes/regenerate`)
   - `server/app.ts:1370–1374` + `server/firebaseAdminDb.ts` (`AUTH_HYDRATION_TTL_MS = 30_000`)
4. **User Account Affected:** `Both` (`MC2627110001` & `MC2627110002`)
5. **Environment:** `LOCAL` (inspected in source; multi-instance warm cache TTL `30s`)
6. **Exact Reproduction Steps:**
   1. On warm Instance B (hydrated `<30s` ago), user already holds an active session.
   2. On Instance A, user logs in with TOTP code `C` (updating `lastTotpStepUsed` in Firestore) or rotates/resets TOTP.
   3. Within `<30s`, user submits the same code `C` (or regenerates recovery codes) to Instance B `/api/auth/totp/verify-code` or `/api/auth/recovery-codes/regenerate`.
7. **Expected Behavior:** Both endpoints call `await refreshUserRecordFromFirebase(store, actor.userId)` before reading `totpSecretEncrypted`, `lastTotpStepUsed`, or `totpEnabled`, matching `/verify-totp`, `verifyTotpManagementStepUp`, `/totp/confirm-setup`, and `/reset-password`.
8. **Actual Behavior:** Both routes read stale `req.authUser!` from warm worker memory without refreshing from Firestore; `hydrateAuthStateFromFirebase` skips re-reading if `<30s` elapsed since last worker hydration.
9. **Root Cause:** Omission of `await refreshUserRecordFromFirebase(store, req.authUser!.userId)` in these two handlers.
10. **Security Impact:** Allows a 30-second stale window across serverless workers where consumed `lastTotpStepUsed`, disabled TOTP, or newly rotated secrets are not yet reflected in `/totp/verify-code` or `/recovery-codes/regenerate`.
11. **Minimal Safe Fix Plan (DO NOT APPLY FIX IN THIS AUDIT):**
    - Add `const actor = (await refreshUserRecordFromFirebase(store, req.authUser!.userId)) || req.authUser!;` at the top of both handlers (`server/authRoutes.ts:3313`, `3408`), ideally paired with the atomic transaction from `CONFIRMED-04`.
12. **Verification Criteria:** Consuming step `S` or regenerating codes on Instance A followed immediately (`<1s`) by `/totp/verify-code` or `/recovery-codes/regenerate` on warm Instance B must reject step `S` with `401`.

---

### 5.2 POTENTIAL RISKS (Observed in Code, Lower Probability / Conditional)

---

#### POTENTIAL-01: Dual `Date.now()` Evaluation Across 30s Step Boundary
1. **Severity:** `LOW` (`LOW-MEDIUM` UX impact at exact boundary)
2. **Component:** `Verification`
3. **File Path + Line Number:** `server/authRoutes.ts:1973 & 2003`, `2904 & 2935`, `3258 & 3268`, `3327 & 3331`, `3424 & 3429`
4. **User Account Affected:** `Both`
5. **Environment:** `LOCAL` (inspected; theoretical microsecond/millisecond tick boundary)
6. **Exact Reproduction Steps:** Submit a valid TOTP code generated at `T = 29.999s` (step `N`, `delta = 0` inside `totp.validate()`), where the system clock crosses `T = 30.000s` (step `N + 1`) before `Math.floor(Date.now() / 30_000) + delta` executes.
7. **Expected Behavior:** Single captured `validationNowMs` timestamp passed to both `totp.validate({ token, window: 1, timestamp: validationNowMs })` and `Math.floor(validationNowMs / 30_000) + delta`.
8. **Actual Behavior:** Calling `Date.now()` twice allows a 1ms boundary jump to compute `currentStep = N + 1` instead of `N`, advancing `lastTotpStepUsed` one window too far.
9. **Root Cause:** Unpinned `Date.now()` calls between `otpauth` internal clock read and replay step arithmetic.
10. **Security Impact:** Minor temporary false-rejection of the user's genuine next 30-second code (`N + 1`) immediately following a boundary-tick verification (no auth bypass).
11. **Minimal Safe Fix Plan (DO NOT APPLY FIX IN THIS AUDIT):** Capture `const nowMs = Date.now();` once and pass `timestamp: nowMs` to `totp.validate`.
12. **Verification Criteria:** Deterministic boundary unit test at `ts = N * 30_000 - 1` followed by `ts = N * 30_000` must accept step `N - 1` and subsequently accept step `N`.

---

#### POTENTIAL-02: Unconditional TOTP Overwrite During Multi-Doc Alias Merge & Best-Effort Probe Swallow
1. **Severity:** `LOW`
2. **Component:** `Secret Storage` / `Backend`
3. **File Path + Line Number:** `server/firebaseAdminDb.ts:1668–1679`, `2469–2486`, `2807–2826`
4. **User Account Affected:** `Both` (chiefly `MC2627110001` which can hold legacy `MC262711001` / canonical `MC2627110001` / UID alias docs)
5. **Environment:** `LOCAL` (inspected) / `PRODUCTION_NOT_VERIFIED` (depends on whether alias docs exist in live `auth_users`)
6. **Exact Reproduction Steps:** If an alias document (`MC262711001` or UID doc) in Firestore `auth_users` retains `totpEnabled: false` with a newer `updatedAt` timestamp (for example after a transient probe error swallowed at `firebaseAdminDb.ts:1677`), `sortFirestoreUserEntries` applies that alias doc last, overwriting canonical `totpEnabled: true` via `applyFirestoreUserRecord` (`2469–2486`).
7. **Expected Behavior:** Hydration should prefer enrolled `totpEnabled: true` / `totpEnrolledAt` unless `totpResetAt` is newer, and alias probe errors during TOTP reset should fail closed rather than silently skipping an alias doc.
8. **Actual Behavior:** Password fields have explicit stale/seed protection (`applyFirestoreUserRecord`), whereas TOTP booleans/secrets unconditionally overwrite (`if (typeof rec.totpEnabled === 'boolean') existing.totpEnabled = rec.totpEnabled`).
9. **Root Cause:** `applyFirestoreUserRecord` applies TOTP fields sequentially without comparing `totpEnrolledAt` vs `totpResetAt` or canonical doc priority; `syncUserRecordToFirebase` wraps alias `.get()` probes in `catch {}`.
10. **Security Impact:** Conditional TOTP desynchronization or forced re-enrollment prompt if un-synced alias docs exist in production `auth_users`.
11. **Minimal Safe Fix Plan (DO NOT APPLY FIX IN THIS AUDIT):** Compare timestamps (`totpEnrolledAt`/`totpResetAt`) in `applyFirestoreUserRecord` and avoid silent `catch {}` on alias existence probes during critical auth writes.
12. **Verification Criteria:** Hydrating conflicting canonical vs stale alias `auth_users` docs in unit tests preserves authoritative TOTP enrollment or explicit reset state deterministically.

---

#### POTENTIAL-03: Frontend Fallback `otpauth://` URI Params, Silent Canvas QR Failure & Profile Field Drop
1. **Severity:** `LOW`
2. **Component:** `QR` / `UI`
3. **File Path + Line Number:**
   - `frontend/pages/LoginPage.tsx:483–493`, `1011–1035`
   - `frontend/services/usersFirestore.ts:81–117` (`normalizeServerUserProfile`)
4. **User Account Affected:** `Both`
5. **Environment:** `LOCAL` (inspected)
6. **Exact Reproduction Steps:**
   1. If `verify-sms-otp` ever omits `otpauthUri` and `qrCodeDataUrl`, `LoginPage.tsx:485` builds `otpauth://totp/...?secret=...&issuer=...` without `&algorithm=SHA1&digits=6&period=30` (even though `buildTotpOtpauthUri` at line `96` includes them). If client `QRCode.toDataURL` also throws (line `264`/`490`), no QR error note is rendered (only the manual setup key block remains).
   2. Separately, `normalizeServerUserProfile` (`usersFirestore.ts:81–117`) drops `totpEnabled`, `totpEnrolledAt`, and `recoveryCodesRemaining` from `/api/auth/me` & `/api/users` payloads (`GovernanceSecurityPanels.tsx:78` avoids this by querying `/api/auth/totp/status` directly).
7. **Expected Behavior:** Fallback URI reuses `buildTotpOtpauthUri` consistently, canvas QR failure displays a short fallback caption, and `normalizeServerUserProfile` preserves read-only `totpEnabled` metadata.
8. **Actual Behavior:** Inline URI string differs from `buildTotpOtpauthUri`; `UserProfile.totpEnabled` stays `undefined` after hydration via `normalizeServerUserProfile`.
9. **Root Cause:** Duplicated template literal at `LoginPage.tsx:485` and field omission in `normalizeServerUserProfile`.
10. **Security Impact:** Negligible security impact; minor interoperability/UX discrepancy only in degraded fallback conditions (locked login UI prevents modifying `LoginPage.tsx` without owner sign-off).
11. **Minimal Safe Fix Plan (DO NOT APPLY FIX IN THIS AUDIT):** If approved under `LOGIN-DESIGN-LOCK.md`, call `buildTotpOtpauthUri(...)` at `LoginPage.tsx:485`, and preserve `totpEnabled` in `usersFirestore.ts:81–117`.
12. **Verification Criteria:** Inspect generated fallback URI parameters and confirm `normalizeServerUserProfile` retains `totpEnabled` without failing `tests/login_ui_lock.test.ts`.

---

#### POTENTIAL-04: Dormant Client-Side TOTP Storage Interface Debt (`clientAuth.ts`)
1. **Severity:** `LOW`
2. **Component:** `Legacy / Fallback Code`
3. **File Path + Line Number:** `frontend/services/clientAuth.ts:11, 88–96, 350–452`
4. **User Account Affected:** `Both`
5. **Environment:** `LOCAL` (inspected)
6. **Exact Reproduction Steps:** Inspect `frontend/services/clientAuth.ts`; dormant symbols `CLIENT_STEP2_CHALLENGE_KEY`, `ClientStep2ChallengeState`, and `ClientTotpStorageRecord` remain exported alongside disabled functions returning `410` / `FALLBACK`.
7. **Expected Behavior:** Only active server-authoritative auth interfaces remain, minimizing future developer confusion.
8. **Actual Behavior:** Dead client-storage type definitions persist unused in `clientAuth.ts` (confirmed via `tests/sl01_20_hardening.test.ts` and grep that zero runtime code uses client-side TOTP storage).
9. **Root Cause:** Historical migration residue after hardening to strict 4-layer server-enforced auth.
10. **Security Impact:** None at runtime (all client verification stubs fail closed with `410`); maintenance/audit clarity debt only.
11. **Minimal Safe Fix Plan (DO NOT APPLY FIX IN THIS AUDIT):** Remove unused `ClientTotpStorageRecord` / `ClientStep2ChallengeState` exports once confirmed unused by external test harnesses.
12. **Verification Criteria:** `npm run lint` and `npx tsx --test tests/client_auth.test.ts tests/sl01_20_hardening.test.ts` pass cleanly.

---

### 5.3 NOT REPRODUCED (Tested Locally & Confirmed Secure / Working)

| Item | Component & File | Verification Evidence |
| :--- | :--- | :--- |
| **NR-01: QR Code / `otpauth://` Corruption or Wrong Account/Issuer Label** | `server/authRoutes.ts:184–193`, `1488–1496`, `3200–3210`; `frontend/pages/LoginPage.tsx:1000–1036` | Confirmed `data:image/png;base64,...` output and valid `OTPAuth.URI.parse` (`issuer: 'MUN COMPUTER'`, `SHA1`, `6` digits, `30`s, `32`-char Base32) for both `MC2627110001` and `MC2627110002`. |
| **NR-02: TOTP Bypass After SMS OTP (`ADMIN` / `MANAGER`)** | `server/authRoutes.ts:1447–1565`; `server/app.ts:1800–1993` | Confirmed both `MC2627110001` and `MC2627110002` receive `nextStep: 'TOTP'` with zero cookies/tokens on `/verify-sms-otp`; `/api/auth/me` & `/api/users` return `401`; cross-stage `ch2.` on `/verify-totp` returns `403`. |
| **NR-03: Insecure `localTotp` Fallback or Hardcoded Secret Override** | `server/`, `frontend/` | Grep returned `0` occurrences of `localTotp` / `LOCAL_TOTP`; all client stubs fail closed (`410`); `sanitizePublicUser` (`securityStore.ts:1780–1836`) and `firestore.rules` block secret exposure; `tests/sl01_20_hardening.test.ts` passed (`39/39`). |

---

### 5.4 NOT TESTED / UNVERIFIED ENVIRONMENTS

| Item | Reason Blocked | File / Target Context | Required Owner Verification |
| :--- | :--- | :--- | :--- |
| **NT-01: Live Production 4-Layer Login & Live QR/TOTP State** | No network/credential access to live ERP or user passwords/OTPs | `https://app.muncomputer.org/` (`MC2627110001`, `MC2627110002`) | Owner verifies live sign-in + `/api/auth/totp/status` in production browser session. |
| **NT-02: Live Firestore `(default)` `auth_users` & `auth_sessions` Inspection** | No Firebase Admin credentials / Console access in sandbox | Firebase project `appmuncomputerorg` (`auth_users`, `auth_sessions`) | Owner checks `totpEnabled`, `totpSecretEncrypted` cipher format (`v2:` vs legacy3), `pendingTotpSecretEncrypted`, and alias docs (`MC262711001` / UID docs) via read-only Firebase Admin/Console check. |
| **NT-03: Live Vercel Env Encryption Key & Rate-Limit Config Alignment** | No Vercel CLI/Project env access in sandbox | Vercel project env (`TOTP_ENCRYPTION_KEY`, `SESSION_SECRET`, `FAST2SMS_API_KEY`, `*_PREVIOUS`) | Owner verifies `GET /api/health` / `validateEncryptionConfiguration()` telemetry and Vercel production env variables. |

---

## 6. MANDATORY 12-ROW SUMMARY TABLE

| Audit Area | Status | Finding |
| :--- | :--- | :--- |
| 1. QR Code Generation & Display | **PASS (LOCAL)** | Server generates valid PNG data URLs (`200px`/`220px`) & RFC `otpauth://` URIs (`MUN COMPUTER`, `SHA1`, `6` digits, `30s`, 160-bit Base32). Minor fallback URI string inconsistency noted (`POTENTIAL-03`). Live prod `PRODUCTION_NOT_VERIFIED`. |
| 2. QR Secret Storage & Hydration | **DEFECT FOUND (HIGH)** | `AES-256-GCM` `v2:` encryption & `firestore.rules` are strong, and routine sync preserves enrollment; **however**, `/admin/reset-authenticator` leaves stale `pendingTotpSecretEncrypted` (`CONFIRMED-02`), `/totp/verify-code` & `/recovery-codes/regenerate` skip Firestore refresh (`CONFIRMED-05`), and alias merge lacks timestamp guard (`POTENTIAL-02`). |
| 3. TOTP Code Verification | **DEFECT FOUND (HIGH)** | RFC 6238 code validation, invalid code blocking (`401`), attempt limit (`5`), and cross-user isolation work cleanly; **however**, concurrent cross-instance requests race on `lastTotpStepUsed` and single-use recovery codes (`CONFIRMED-04`). |
| 4. Clock Drift & Time Window | **PASS WITH EDGE NOTE** | `window: 1` accurately accepts `-30s` (`delta -1`), `0s`, `+30s` (`delta +1`) and rejects `-60s`/`+60s` (`401`). Unpinned dual `Date.now()` reads carry a theoretical 1ms step-boundary edge skew (`POTENTIAL-01`). Live server clock drift `PRODUCTION_NOT_VERIFIED`. |
| 5. Replay & Rate Limiting | **DEFECT FOUND (HIGH)** | Sequential replay on `/verify-totp` fails (`401`), and distributed `auth_totp_verify` (`15/min`) & `auth_sensitive` (`20/min`) rate-limit policies exist (`39/39` tests pass); **however**, `verifyTotpManagementStepUp` (`/totp/setup`, `/totp/disable`) allows same-window code replay (`CONFIRMED-03`) and cross-instance concurrency races bypass replay/recovery-code locks (`CONFIRMED-04`). |
| 6. Admin Account (`MC2627110001`) | **PASS CORE / DEFECTS AFFECT** | `MC2627110001` enforces mandatory 4-layer TOTP locally, blocks pre-TOTP access (`401`), and completes QR enrollment. Affected by `CONFIRMED-01`, `CONFIRMED-03`, `CONFIRMED-04`, `CONFIRMED-05` (`PRODUCTION_NOT_VERIFIED` live). |
| 7. Manager Account (`MC2627110002`) | **PASS CORE / DEFECTS AFFECT** | `MC2627110002` enforces mandatory 4-layer TOTP locally, blocks pre-TOTP access (`401`), and legacy mistaken ID `MC2627120001` returns `401`. Directly affected by `CONFIRMED-01` & `CONFIRMED-02` (`PRODUCTION_NOT_VERIFIED` live) and `CONFIRMED-04`/`05`. |
| 8. 4-Layer Auth Flow End-to-End | **PASS (LOCAL)** | Exact `Password -> CAPTCHA -> Fast2SMS OTP -> TOTP -> Session` sequence enforced (`ch1.` -> `ch2.` -> `ch3.` -> `sess1.`) with User-Agent binding and single-use challenge consumption. Live prod `PRODUCTION_NOT_VERIFIED`. |
| 9. Session & Cookie Enforcement | **DEFECT FOUND (HIGH)** | `HttpOnly` `mun_session` + CSRF `mun_csrf` cookies are withheld until Layer 4 passes, and `requireAuth` checks `auth_sessions` remotely; **however**, `/api/auth/admin/reset-authenticator/:userId` only revokes local worker memory and misses active sessions on other serverless instances (`CONFIRMED-01`). |
| 10. Legacy / Fallback Code | **PASS WITH HYGIENE NOTE** | Zero `localTotp` bypasses exist; legacy `clientAuth.ts` OTP/TOTP execution paths fail closed (`410`). Dormant TypeScript interfaces remain (`POTENTIAL-04`). |
| 11. Frontend Login UI Compatibility | **PASS (LOCAL)** | `LoginPage.tsx` (`login_ui_lock.test.ts` passed) & `GoogleAuthenticatorModal.tsx` handle `requiresSetup` QR, manual key, 6-digit input, recovery mode, and `DEVICE_PENDING`. Minor URI/profile-normalizer discrepancies noted (`POTENTIAL-03`). |
| 12. Production Alignment | **PRODUCTION_NOT_VERIFIED** | Local `vercel.json` / multi-instance config reviewed (multi-instance serverless amplifies `CONFIRMED-01`, `CONFIRMED-04`, `CONFIRMED-05`), but live `https://app.muncomputer.org/`, Vercel env vars, and `appmuncomputerorg` Firestore records could not be accessed from sandbox. |

---

## 7. AUDIT STATISTICS & PRIORITY FIX ROADMAP (PROPOSED ONLY — NOT APPLIED)

- **Confirmed Defects:** **5** (`3 HIGH`, `1 MEDIUM`, `1 LOW`)
  - **High:** `CONFIRMED-01`, `CONFIRMED-02`, `CONFIRMED-04`
  - **Medium:** `CONFIRMED-03`
  - **Low:** `CONFIRMED-05`
- **Potential Risks:** **4** (`4 LOW`) — `POTENTIAL-01` through `POTENTIAL-04`
- **Not Reproduced (Verified Secure Locally):** **3** — `NR-01`, `NR-02`, `NR-03`
- **Not Tested (`STAGING_NOT_VERIFIED` / `PRODUCTION_NOT_VERIFIED`):** **3** — `NT-01`, `NT-02`, `NT-03`

### Priority Remediation Sequence (For Future Approved Change Window)
1. **P0 / Immediate (High Severity):**
   - Implement Firestore transaction + per-user lock for `lastTotpStepUsed` & `recoveryCodeHashes` consumption (`CONFIRMED-04`).
   - Implement Firestore batch session revocation (`auth_sessions` by `userId`) + `totpResetAt` claim enforcement in `/api/auth/admin/reset-authenticator/:userId` and `evaluateSessionToken` (`CONFIRMED-01`).
   - Clear `target.pendingTotpSecretEncrypted = undefined` in `/api/auth/admin/reset-authenticator/:userId` (`CONFIRMED-02`).
2. **P1 / Next (Medium & Low Backend Hardening):**
   - Enforce `lastTotpStepUsed` check + persistence inside `verifyTotpManagementStepUp` (`CONFIRMED-03`).
   - Add `refreshUserRecordFromFirebase` to `/api/auth/totp/verify-code` and `/api/auth/recovery-codes/regenerate` (`CONFIRMED-05`).
   - Pin single `validationNowMs` timestamp across `totp.validate()` + `currentStep` math (`POTENTIAL-01`) and guard alias merge timestamps (`POTENTIAL-02`).
3. **P2 / Hygiene & Production Verification:**
   - Owner executes live production verification (`NT-01`..`NT-03`) against `https://app.muncomputer.org/` and `appmuncomputerorg` Firestore.
   - Clean up `normalizeServerUserProfile` / fallback URI (`POTENTIAL-03`) and dormant `clientAuth.ts` types (`POTENTIAL-04`).
