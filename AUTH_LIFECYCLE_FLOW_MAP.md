# MUN COMPUTER ERP — COMPLETE AUTHENTICATION & SESSION LIFECYCLE FLOW MAP

**Scope:** Stages 1–5 (Provisioning through Protected ERP Execution), Session Lifecycle, Recovery, Device Binding & Multi-Instance State Sync  
**Exact Core Accounts:** Admin `MC2627110001` (`SARMINA KHATUN`) | Manager `MC2627110002` (`MAMUN REJA`) — `MC2627120001` excluded as incorrect Manager ID (used as auto-generated first STAFF sequence ID)

---

## 1. END-TO-END FIRST LOGIN TO ERP LIFECYCLE MAP (STAGES 1–5)

```
+---------------------------------------------------------------------------------------------------+
| STAGE 1: ACCOUNT PROVISIONING (server/securityStore.ts & POST /api/users)                         |
+---------------------------------------------------------------------------------------------------+
| - Admin MC2627110001: Seeded (mustChangePassword=true, passwordMigrationRequired=true, ADMIN)      |
| - Manager MC2627110002: Seeded (mustChangePassword=undefined [!AUTH-CONF-11], MANAGER)            |
| - New STAFF/MANAGER via POST /api/users:                                                          |
|     * With useStandardDefaultPassword=true -> mustChangePassword=true, isFirstLogin=true          |
|     * With explicit admin-supplied password -> mustChangePassword=false, isFirstLogin=false       |
+---------------------------------------------------------------------------------------------------+
                                               |
                                               v
+---------------------------------------------------------------------------------------------------+
| STAGE 2: 4-LAYER AUTHENTICATION SEQUENCE (server/authRoutes.ts)                                   |
| [NOTE: NO mun_session or accessToken is minted at Layers 1, 2, or 3 for Admin/Manager]            |
+---------------------------------------------------------------------------------------------------+
| [Layer 1] POST /api/auth/login-credentials                                                        |
|   -> Hydrate auth_users/auth_sessions/auth_challenges (30s TTL)                                   |
|   -> Verify User ID/Email + bcrypt-12 password + account status/lockout (5 fails -> 3m lock)     |
|   -> Mint ch1.<AES-256-GCM> (stage='CAPTCHA', uaHash) + write auth_challenges                     |
+---------------------------------------------------------------------------------------------------+
                                               |
                                               v
| [Layer 2] POST /api/auth/verify-captcha                                                           |
|   -> Validate SVG CAPTCHA HMAC + consume ch1. in Firestore transaction                            |
|   -> Generate 6-digit SMS OTP, dispatch via Fast2SMS, mint ch2.<AES-256-GCM> (stage='SMS_OTP')    |
+---------------------------------------------------------------------------------------------------+
                                               |
                                               v
| [Layer 3] POST /api/auth/verify-sms-otp                                                           |
|   -> Validate HMAC OTP + uaHash + consume ch2.                                                    |
|   -> Branch by Role / TOTP Policy (authRoutes.ts:1447-1448):                                      |
|        (A) ADMIN (MC2627110001) & MANAGER (MC2627110002) & TOTP-enabled users:                    |
|            - If !totpEnabled: reuse/create encrypted pending secret, generate QR PNG + otpauth:// |
|            - Mint ch3.<AES-256-GCM> (stage='TOTP', ts=encryptedSecret) -> return nextStep='TOTP'  |
|            - ZERO session cookies returned! /api/auth/me -> 401                                   |
|        (B) STAFF / AUDITOR / CUSTOMER without TOTP:                                               |
|            - Proceed directly to Session Creation (Layer 4 Minting)                                 |
+---------------------------------------------------------------------------------------------------+
                                               | (Admin / Manager / TOTP-enabled)
                                               v
| [Layer 4] POST /api/auth/verify-totp  (AND Stage 4 TOTP Enrollment on First Login)                |
|   -> Refresh user from Firestore (non-transactional! [!AUTH-CONF-05])                             |
|   -> Validate RFC 6238 TOTP (SHA1, 6 digits, 30s, window: 1) OR single-use HMAC recovery code     |
|   -> If first-time setup: promote secret -> totpEnabled=true + generate 8 recovery codes          |
|   -> registerOrTouchDevice() -> [!AUTH-CONF-03: unconditionally TRUSTED, bypasses 3-device quota] |
|   -> Consume ch3., write auth_users & auth_sessions, set cookies:                                 |
|        * mun_session (HttpOnly, SameSite, Secure/Partitioned, value = sess1.<AES-256-GCM>)        |
|        * mun_csrf (Readable CSRF token)                                                           |
|        * mun_device_id (Signed device binding cookie)                                             |
+---------------------------------------------------------------------------------------------------+
                                               |
                                               v
+---------------------------------------------------------------------------------------------------+
| STAGE 3: FIRST-TIME PASSWORD CHANGE GATE (app.ts:1967 & App.tsx:2438)                             |
+---------------------------------------------------------------------------------------------------+
| - If user.mustChangePassword || user.passwordMigrationRequired:                                   |
|     * requireAuth allows ONLY: /api/auth/me, /logout, /reauthenticate, /sessions, /totp/*,        |
|       and POST /api/users/:id/change-password                                                     |
|     * All other /api/erp/*, /api/finance/*, /api/csc/* return 403 passwordChangeRequired: true    |
| - User submits POST /api/users/:id/change-password { currentPassword, newPassword,                |
|     revokeCurrentSession: true }                                                                  |
|     * [!AUTH-CONF-02]: If firebaseIdToken validates, ANY non-empty currentPassword passes!        |
|     * Sets mustChangePassword=false, passwordMigrationRequired=false, isFirstLogin=false,          |
|       passwordChanged=true, passwordChangedAt=nowIso                                              |
|     * Revokes local RAM sessions ([!AUTH-CONF-01] skips remote auth_sessions query)               |
|     * Writes 31 ops to Firestore ([!AUTH-CONF-17]), clears cookies if revokeCurrentSession=true   |
| - User performs fresh Stage 5 Normal 4-Layer Login -> enters Full ERP Workspace (200 OK)          |
+---------------------------------------------------------------------------------------------------+
```

---

## 2. TOKEN & COOKIE LIFECYCLE MATRIX

| Artifact | Format & Seal | Storage Location | Issued By | Consumed / Invalidated By | Expiry / Cap |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`ch1.`** | `ch1.` + Base64URL(`AES-256-GCM` JSON: `id, u, st:'CAPTCHA', ua, rm, di, ea`) | Firestore `auth_challenges` + RAM | `POST /api/auth/login-credentials` | `POST /api/auth/verify-captcha` (single-use TX) | 5 min |
| **`ch2.`** | `ch2.` + Base64URL(`AES-256-GCM` JSON: `st:'SMS_OTP', cva, oh, dc`) | Firestore `auth_challenges` + RAM | `POST /api/auth/verify-captcha` / `resend-otp` | `POST /api/auth/verify-sms-otp` (single-use TX) | 5 min |
| **`ch3.`** | `ch3.` + Base64URL(`AES-256-GCM` JSON: `st:'TOTP', cva, ova, ts`) | Firestore `auth_challenges` + RAM | `POST /api/auth/verify-sms-otp` | `POST /api/auth/verify-totp` (single-use TX) | 5 min |
| **`fp1.`** | `fp1.` + Base64URL(`AES-256-GCM` JSON: `u, t, oh, e`) | Firestore `otp_challenges` + RAM | `POST /api/auth/forgot-password` | `POST /api/auth/reset-password` (single-use TX) | 5 min |
| **`sess1.` (`mun_session`)** | `sess1.` + Base64URL(`AES-256-GCM` JSON: `sid, u, role, rm, di, ca, ea, mea, ra, mcp, pca`) | `HttpOnly` cookie `mun_session` + Firestore `auth_sessions/<sha256>` + RAM | `verify-totp` / `verify-sms-otp` (non-TOTP) / `change-password` rotation | `logout`, `refresh`, `passwordChangedAt` advance, device revocation, session expiry | Std: 60 min; Remember Me max: **240 min** |
| **`mun_csrf`** | 48-char hex random token | Readable cookie + `X-CSRF-Token` header (`timingSafeEqual`) | Session issuance / refresh | Logout / Cookie clear | Matches session TTL |
| **`mun_device_id`** | Signed `DEV-...` device token (`HMAC-SHA256`) | `HttpOnly` cookie `mun_device_id` + `registeredDevices` | Login / Session refresh | Device revocation (`REVOKED`/`SUSPICIOUS`) | Long-lived signed cookie |

---

## 3. SESSION VALIDATION, REFRESH, IDLE & CROSS-INSTANCE REVOCATION FLOW

```
Incoming Request to Protected Route (/api/erp/*, /api/auth/*, /api/finance/*, etc.)
  |
  +--> [1] API Hydration Middleware (server/app.ts:1354)
  |      * If /auth/*: hydrateAuthStateFromFirebase() if >30s stale (scans 4 auth collections!)
  |      * Else (ERP/Finance/CSC): ensureColdHydratedFn() + rehydrateDirtyDomainsFromFirestore()
  |
  +--> [2] requireAuth -> resolveSessionFromRequest -> evaluateSessionToken (app.ts:1503-1689)
  |      * Checks RAM store.revokedTokenHashes & store.sessions
  |      * If missing from RAM, decodes sess1. -> [!AUTH-CONF-10: sets lastActiveAt = nowIso]
  |      * Checks expiresAt, maxAllowedExpiresAt (240m cap), idle window (60m if !rememberMe)
  |      * Checks user.status === 'ACTIVE', passwordChangedAt <= createdAt, local registeredDevices
  |
  +--> [3] Remote Session Check (app.ts:1823-1919)
  |      * ALWAYS forced on: /api/auth/*, /api/users/*, /api/v1/security/*, /api/security/*, /api/erp/storage/*
  |      * Cached 3,000ms (remoteSessionCheckAt) on ALL OTHER ERP/FINANCE/CSC/APPOINTMENT/REPORT routes! [!AUTH-CONF-09]
  |      * Calls verifyActiveSessionInFirebase(tokenHash, userId, deviceId):
  |          - Checks registeredDevices/<user>_<deviceId> == TRUSTED
  |          - Checks auth_sessions/<tokenHash>.status === 'ACTIVE' && expiresAt > now
  |          - Checks auth_users/<userId>.status === 'ACTIVE' & syncs passwordChangedAt/flags
  |          - [!AUTH-CONF-10]: Does NOT enforce idle lastActiveAt cutoff
  |
  +--> [4] CSRF + Origin Check (if cookie auth & POST/PUT/PATCH/DELETE)
  |
  +--> [5] Update session.lastActiveAt = nowIso IN RAM ONLY (NOT synced to auth_sessions [!AUTH-CONF-10])
  |
  +--> [6] First-Login Password Gate: block 403 if (mustChangePassword || passwordMigrationRequired)
             [!AUTH-CONF-11: ignores isFirstLogin alone]
```

### Cross-Instance Revocation Gap Map (`AUTH-CONF-01`)

| Triggering Action (Executed on Instance A) | Local RAM `store.sessions` Revoked? | Firestore `auth_sessions` Queried & Batch-Revoked by `userId`? | User `passwordChangedAt` / `status` Propagates Rejection to Instance B? | Pre-Action Session Survives on Warm Instance B? |
| :--- | :--- | :--- | :--- | :--- |
| `POST /api/auth/logout` | Current session only | Yes (current session doc only) | N/A | No (current token revoked in Firestore) |
| `POST /api/auth/admin/reset-authenticator/:userId` | Yes (local only) | **NO** | **NO** (no `totpResetAt` check) | **YES (`200 OK` on `/me` & ERP)** |
| `POST /api/v1/security/emergency/revoke-all-sessions/:userId` | Yes (local only) | **NO** | **NO** (user doc unchanged) | **YES (`200 OK` on `/me` & ERP)** |
| `POST /api/v1/security/emergency/lock-user/:userId` | Yes (local only) | **NO** | Yes (`status='SUSPENDED'`) | **YES for up to 3,000ms on ERP routes (`AUTH-CONF-09`)** |
| `POST /api/users/:id/change-password` | Yes (local only) | **NO** (other sessions untouched) | Yes (`passwordChangedAt` updated) | **YES for up to 3,000ms on ERP routes (`AUTH-CONF-09`)** |
| `POST /api/users/:id/set-password` | Yes (local only) | **NO** | Yes (`passwordChangedAt` updated) | **YES for up to 3,000ms on ERP routes** |
| `PATCH /api/users/:id/status` (`SUSPENDED`/`DEACTIVATED`) | Yes (local only) | **NO** | Yes (`status !== 'ACTIVE'`) | **YES for up to 3,000ms on ERP routes** |
| `DELETE /api/users/:id` | Yes (local only) | **NO** | Yes (`status = 'DEACTIVATED'`) | **YES for up to 3,000ms on ERP routes** |
| `DELETE /api/sessions/:id` | Local lookup only | Only if found in local RAM | **NO** (`404 Session not found` on Inst A if created on Inst B!) | **YES (`404` prevents revocation)** |

---

## 4. ACCOUNT RECOVERY, PASSWORD RESET, TOTP RESET & UNLOCK FLOWS

1. **Forgotten Password Flow (`/api/auth/forgot-password` -> `/api/auth/reset-password`):**
   - `forgot-password`: Requires User ID/Email + valid CAPTCHA -> generates 6-digit Fast2SMS OTP + seals `fp1.` challenge (`otp_challenges`).
   - `reset-password`: Validates OTP + strong password + rejects default pattern + rejects password history reuse. If target user has `totpEnabled === true`, **mandates** a valid 6-digit TOTP code OR valid 8-char recovery code (single-use). Revokes local sessions only (`AUTH-CONF-01`), consumes `fp1.`, updates `passwordChangedAt`. **Race (`AUTH-CONF-05`)**: Concurrent `/reset-password` calls can reuse TOTP/recovery code prior to `syncUserRecordToFirebase`.
2. **Self-Service TOTP Management (`/api/auth/totp/setup`, `/confirm-setup`, `/disable`, `/recovery-codes/regenerate`):**
   - `/setup` & `/disable` gate via `verifyTotpManagementStepUp` (`authRoutes.ts:3123–3172`). **`AUTH-CONF-08`**: accepts same-window TOTP replay AND skips password/TOTP step-up if `reauthenticatedUntil > Date.now()` (active for 10 min right after normal login!).
   - `/disable` is strictly restricted to Master Admin (`MC2627110001`).
   - `/setup` stages new secret in `pendingTotpSecretEncrypted` without disabling active TOTP until `/confirm-setup` succeeds.
3. **Emergency Admin Authenticator Reset (`POST /api/auth/admin/reset-authenticator/:userId`):**
   - Master Admin (or `users.MANAGE` for non-Admin targets) clears `totpSecretEncrypted`, `totpEnabled`, `totpEnrolledAt`, `lastTotpStepUsed`, `recoveryCodeHashes`.
   - **`AUTH-CONF-04`**: Leaves `pendingTotpSecretEncrypted` intact, allowing pre-reset staged secret activation via `/confirm-setup`.
   - **`AUTH-CONF-01`**: Leaves pre-reset sessions alive on other serverless instances.
4. **Master Admin Unlock & Lockout Recovery:**
   - Brute-force lockout: 5 failed logins (`MC2627110001`, `MC2627110002`, or any user) trigger 3-minute `lockedUntil` (`SecurityStore.maxFailedAttempts=5, lockDurationMs=180_000`).
   - Master Admin unlock (`PATCH /api/users/:id/status` `{ status: 'ACTIVE' }`): Restricted to `isMasterAdminUser(actor)` when target is `MC2627110001`; clears `failedLoginAttempts`, `lockedUntil`, `lastFailedLoginAt`.
5. **Global Approved-Device Quota & Device Recovery (`server/phase08/phase08Store.ts` & `phase08Routes.ts`):**
   - Intended baseline: `MAX_GLOBAL_APPROVED_DEVICES = 3` operational devices across Admin/Manager/Staff.
   - `approveOrRecoverDevice` (`709–810`) enforces the 3-slot limit with `409 DEVICE_QUOTA_EXCEEDED` and `replaceDeviceId` slot swap.
   - **`AUTH-CONF-03`**: `registerOrTouchDevice` (`582–661`), invoked on every login (`verify-totp` / `verify-sms-otp`), unconditionally promotes `PENDING_VERIFICATION` -> `'TRUSTED'` and sets `status = 'TRUSTED'`, `quotaExceeded = false`, allowing 5+ trusted devices globally.
