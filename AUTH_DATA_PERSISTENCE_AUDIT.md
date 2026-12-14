# MUN COMPUTER ERP — AUTHENTICATION DATA PERSISTENCE & INTEGRITY AUDIT

**Audit Scope:** Firestore Collections, Cryptography & Secret Protection, Alias Merge Semantics, Cold-Start Recovery, Duplicate Write Amplification, Security Rules, and Environment Separation (`LOCAL` Verified vs `PRODUCTION` `NOT VERIFIED`).  
**Target Firebase Project:** `appmuncomputerorg` / `(default)` (`asia-south1`) — *live state `NOT VERIFIED` from sandbox; local repo `firebase-applet-config.json` points to `tensile-setup-mbcxw`.*

---

## 1. AUTHORITATIVE COLLECTION ARCHITECTURE

| Firestore Collection | Document Key Pattern | Purpose | Client Access (`firestore.rules`) | Persistence Integrity & Findings |
| :--- | :--- | :--- | :--- | :--- |
| **`auth_users`** | `<UPPER_USER_ID>` (plus potential legacy alias `MC262711001` or Firebase UID docs) | Credentials (`passwordHash`, `passwordAlgo`), first-login flags (`mustChangePassword`, `passwordMigrationRequired`, `isFirstLogin`, `passwordChanged`), TOTP state (`totpEnabled`, `totpSecretEncrypted`, `pendingTotpSecretEncrypted`, `lastTotpStepUsed`, `recoveryCodeHashes`), lockout counters, `passwordHistory` | `allow read, write: if false;` (`firestore.rules`) | Preserves TOTP during routine sync (`allowTotpReset` flag required for clear). **Gaps:** `AUTH-CONF-04` (`pendingTotpSecretEncrypted` omitted on admin reset), `AUTH-CONF-05` (non-transactional `lastTotpStepUsed` / `recoveryCodeHashes`), `AUTH-POT-02` (alias merge TOTP overwrite lacks timestamp check). |
| **`auth_sessions`** | `<sha256(rawToken)>` | Active/revoked/expired sessions (`id`, `userId`, `role`, `deviceId`, `status`, `createdAt`, `expiresAt`, `maxAllowedExpiresAt`, `lastActiveAt`) | `allow read, write: if false;` | Fail-closed `503` on read/write outage. **Gaps:** `AUTH-CONF-01` (revocation paths never query/batch-revoke `auth_sessions` by `userId`), `AUTH-CONF-10` (`lastActiveAt` updated in RAM only, not synced during ERP requests; omitted in `verifyActiveSessionInFirebase`). |
| **`auth_challenges`** | `<challengeId>` (`ac_...`) | Sealed 4-layer step state (`CAPTCHA`, `SMS_OTP`, `TOTP`), single-use `consumed` TX flag | `allow read, write: if false;` | Atomic `consumeAuthChallengeInFirebase` transaction (`firebaseAdminDb.ts`). No TTL auto-purge in Firestore hydration (`AUTH-POT-04`). |
| **`otp_challenges`** | `<challengeId>` | Password reset (`fp1.`) & registration OTP challenges | `allow read, write: if false;` | Atomic consumption in `/reset-password`. **Gap:** `AUTH-CONF-14` (`POST /api/v1/security/otp/sensitive-challenge` writes to RAM `securityStore.otpChallenges` only, never `otp_challenges`). |
| **`registeredDevices`** | `<USER_ID>_<DEVICE_ID>` | Device binding, trust status (`TRUSTED`/`PENDING_VERIFICATION`/`REVOKED`/`SUSPICIOUS`), audit history | Server-mediated | Revocation (`REVOKED`/`SUSPICIOUS`) immediately blocks `verifyActiveSessionInFirebase`. **Gap:** `AUTH-CONF-03` (`registerOrTouchDevice` bypasses global 3-device quota). |
| **`systemSecurity`** | `global_device_quota` | Cross-instance global approved-device counter | Server-mediated | Updated inside `verify-totp` TX, but bypassed by `registerOrTouchDevice` (`AUTH-CONF-03`). |
| **`auth_audit_logs` / `securityLogs` / `auditLogs`** | Sequenced IDs / UUIDs | Auth events, password changes, before/after mutation audits | Read/Write governed by strict rules (`if false` / Admin checks) | Redaction applied on logs (`redactSensitiveErrorText`). |
| **`systemSecurityConfig` & `systemSecurityChunks`** | `phase08CoreConfig`, chunked keys | Phase 08 security settings, password history chunks, OTP logs, alerts | Server-mediated | Rewritten redundantly on `change-password` (`AUTH-CONF-17`). |
| **`crossDomainOperations` & `crossDomainOperationIntents`** | `OP-<ts>-<hex>` | Multi-collection commit journal & recovery tracking | Server-mediated | Strong rollback/journal atomicity, but invoked multiple times inside single auth requests (`AUTH-CONF-17`). |
| **`system_runtime_snapshots`** | Versioned domain snapshots | ERP / Phase03 / Finance / CSC / Reports state persistence | Server-mediated | `sanitizeRuntimeStateForBrowser` (`server/persistence.ts:127–174`) strips blocked secret keys (`passwordHash`, `totpSecretEncrypted`, `recoveryCodeHashes`, etc.). |

---

## 2. FIRST-LOGIN & TOTP PERSISTENCE INTEGRITY VERIFICATION

### 2.1 Seeded vs Rotated Password Persistence
- **Seed Protection (`server/seededAuthConstants.ts:10–12`, `server/securityStore.ts:1985–2025`):** `isSeededDefaultPasswordHash` prevents stale seeded default hashes from overwriting a user's rotated personal password during hydration or alias merges.
- **Cold-Start & Cross-Instance Propagation (`server/app.ts:1632–1642`, `1860–1912`):** `change-password` persists `passwordHash`, `passwordAlgo: 'bcrypt-12'`, `mustChangePassword: false`, `passwordMigrationRequired: false`, `isFirstLogin: false`, `passwordChanged: true`, `passwordChangedAt`, and updated `passwordHistory` atomically to `auth_users/<userId>`. Subsequent login on a completely cold serverless instance (`Probe A`, Instance B) retained `mustChangePassword: false` and `isFirstLogin: false`, never re-prompting password change.
- **Seed Parity Defect (`AUTH-CONF-11`):** In `server/securityStore.ts:668–669, 816–817`, `MC2627110001` initializes with `mustChangePassword: true, passwordMigrationRequired: true`, whereas `MC2627110002` (`705–733, 831–859`) initializes with `mustChangePassword: undefined, passwordMigrationRequired: undefined` despite holding `SEEDED_HASHES.manager`. Furthermore, `requireAuth` (`server/app.ts:1967`) gates only `user.mustChangePassword || user.passwordMigrationRequired`, omitting `user.isFirstLogin`.

### 2.2 TOTP Secret Encryption & Preservation
- **Encryption:** `AES-256-GCM` (`v2:<ivHex>:<tagHex>:<cipherHex>`) with 12-byte random IV and 16-byte authentication tag (`server/crypto.ts`). Key rotation chain (`TOTP_ENCRYPTION_KEY`, `TOTP_ENCRYPTION_KEY_PREVIOUS`, `JWT_SECRET*`, `SERVER_SECRET`, `SESSION_SECRET_PREVIOUS`) verified in extended suite (`24/24 pass`).
- **Overwrites & Hydration Gaps:**
  - `syncUserRecordToFirebase` preserves `totpEnabled`, `totpSecretEncrypted`, and `recoveryCodeHashes` unless `{ allowTotpReset: true }`.
  - **`AUTH-CONF-04`:** `admin/reset-authenticator` omits `target.pendingTotpSecretEncrypted = undefined`, leaving stale staged keys in `auth_users/<userId>`.
  - **`AUTH-CONF-05`:** `lastTotpStepUsed` and `recoveryCodeHashes` are read, checked in memory, and merged back via non-transactional `set(..., { merge: true })`.
  - **`AUTH-POT-02`:** Multi-doc alias merge (`applyFirestoreUserRecord` at `firebaseAdminDb.ts:2469–2486`) overwrites TOTP fields sequentially across sorted alias entries (`MC262711001`, UID, canonical `MC2627110001`) without comparing `totpEnrolledAt` vs `totpResetAt`, and alias probes (`1677`) swallow errors via `catch {}`.

---

## 3. WRITE AMPLIFICATION & DUPLICATE COMMIT ANALYSIS (`Probe A`)

Instrumented MockFirestore execution during `Probe A` recorded exact read/write counts:

1. **Full 4-Layer First Login (`MC2627110001`):** **40 reads, 45 writes** (`auth_challenges`: 6, `auth_users`: 3, `crossDomainOperations`: 12, `crossDomainOperationIntents`: 4, `securityLogs`: 8, `auth_audit_logs`: 6, `auditLogs`: 2, `registeredDevices`: 2, `systemSecurity`: 1, `auth_sessions`: 1).
2. **Single `POST /api/users/MC2627110001/change-password`:** **11 reads, 31 writes**:
   - Direct mandatory write (`app.ts:3247–3252`): `auth_users/MC2627110001` + `auth_sessions/*`.
   - Then `store.addSecurityLog` (`3274`), `store.addPhase02Notification` (`3287`), `phase08Store.recordBeforeAfterAudit` (`3296`), `persistSecurityState()` (`3310` — which re-syncs all `auth_users` + `systemSecurityChunks`!), AND `persistRuntimeState(undefined, false)` (`3311` — which re-syncs `departments`, etc.) each fire separate commits!
   - Result: `auth_users` written **6 times**, `crossDomainOperations` **21 times**, `systemSecurityChunks` **14 times**, `notifications` **5 times**, `departments` **5 times** in one HTTP request.

---

## 4. FIRESTORE SECURITY RULES & ENVIRONMENT BOUNDARIES

- **Local `/firestore.rules` (Lines 1–596):** Marked `PREPARATION ONLY — DO NOT PUBLISH`. Blocks all client access (`if false`) on `auth_users`, `auth_sessions`, `auth_challenges`, `otp_challenges`, `registeredDevices`, `systemSecurity`, `rateLimits`, and `users/*/private/*`. Separates `isMasterAdmin()` (`MC2627110001` / `Tdzhlv7hycUNYItrcI9G0nAWf112`) from pinned Manager (`MC2627110002` / `fVhllWK74PaSS8Hr6ZzSltsx0Az2`).
- **Live Production (`appmuncomputerorg`):** Actual deployed `firestore.rules`, `storage.rules`, live `auth_users` documents, and Vercel `TOTP_ENCRYPTION_KEY`/`SESSION_SECRET` alignment remain **`NOT VERIFIED`** from the sandbox.
