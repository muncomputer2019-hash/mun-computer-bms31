# AUTH-03 FIRST-LOGIN PASSWORD PERSISTENCE PERMANENT REPAIR — FINAL REPORT

**Date:** 2026-12-14  
**Scope:** AUTH-03 First-Login Password Persistence Permanent Repair (`MC2627110001` Admin & `MC2627110002` Manager)  
**Environment Boundary:**
- **LOCAL (AI Studio Sandbox):** `VERIFIED_FIXED` (all targeted auth, persistence, warm multi-instance, cold-restart, and UI lock suites verified locally)
- **STAGING:** `NOT_TESTED`
- **PRODUCTION (`appmuncomputerorg` / Vercel Production):** `PRODUCTION_NOT_VERIFIED` (no production writes, environment modifications, rules changes, git pushes, or deployments performed)

---

## 1. Authoritative Schema & Confirmed Root Causes

### Authoritative First-Login State Schema
In `server/securityStore.ts` (`sanitizePublicUser` & `SecurityStore` seed) and `frontend/services/usersFirestore.ts` (`normalizeServerUserProfile`):
- Public first-login gate (`mustChangePassword`) is computed as:
  `Boolean(user.mustChangePassword || user.passwordMigrationRequired || user.isFirstLogin)`
- Authoritative cleared state after password change requires ALL FOUR flags to be consistent:
  - `mustChangePassword: false`
  - `passwordMigrationRequired: false`
  - `isFirstLogin: false`
  - `passwordChanged: true`

### Confirmed Root Causes
1. **Partial Flag Reset During Firestore User Hydration (`server/firebaseAdminDb.ts` & `server/securityStore.ts`):**
   - `SecurityStore` initializes `MC2627110001` with `mustChangePassword: true` and `passwordMigrationRequired: true`.
   - In `applyFirestoreUserRecord`, when a Firestore `auth_users` document had `mustChangePassword: false` and `passwordChanged: true` but omitted `passwordMigrationRequired` or `isFirstLogin` (legacy/partial doc shape), `passwordMigrationRequired` was NOT normalized to `false`, leaving `MC2627110001.passwordMigrationRequired === true` from the local constructor seed and re-triggering the first-login password change gate on subsequent logins.
2. **Pre-existing Alias / UID `auth_users` Document Drift (`server/firebaseAdminDb.ts`):**
   - `syncUserRecordToFirebase` wrote only `auth_users/{userId}` while `refreshUserRecordFromFirebase` / `findAndRefreshUserByIdentifierFromFirebase` / `verifyActiveSessionInFirebase` also checked legacy alias and UID documents (`MC262711001`, `Tdzhlv7hycUNYItrcI9G0nAWf112`, `fVhllWK74PaSS8Hr6ZzSltsx0Az2`). Pre-existing alias/UID docs could retain stale `mustChangePassword: true` / `passwordMigrationRequired: true` or newer timestamps and overwrite cleared canonical state on subsequent lookups.
3. **Warm Multi-Instance Cleared-Flag Propagation & Rotated Session `createdAt` Bug (`server/firebaseAdminDb.ts`, `server/app.ts`, `server/authRoutes.ts`):**
   - `verifyActiveSessionInFirebase` did not return `remoteMustChangePassword`, `remotePasswordMigrationRequired`, `remoteIsFirstLogin`, `remotePasswordChanged`, `remotePasswordHash`, `remotePasswordAlgo`, `remoteUpdatedAt`, or `remotePasswordHistory`, and `requireAuth` / `/api/auth/session-status` / `/api/auth/refresh` did not propagate cleared first-login flags to warm sibling instances.
   - In `POST /api/users/:id/change-password` when `revokeCurrentSession: false`, `rotatedSession` inherited `createdAt: currentSess.createdAt` (prior to `target.passwordChangedAt`), causing warm instances running `remotePwdMs > sessCreatedMs + 1000` in `/api/auth/session-status` and `/api/auth/refresh` to falsely invalidate freshly rotated post-change sessions.
   - In `evaluateSessionToken` (`server/app.ts`), `sealedPwdMs > localPwdMs` strictly rejected equal timestamps instead of `>=`, preventing same-millisecond sealed tokens from clearing local `isFirstLogin`.
4. **Volatile `passwordHistory` Across Cold Restarts (`server/types.ts`, `server/firestoreRepo.ts`, `server/app.ts`, `server/authRoutes.ts`, `server/persistence.ts`):**
   - `phase08Store.passwordHistory` existed only in memory and was omitted from `auth_users` records and `systemSecurityConfig/phase08CoreConfig` Firestore bundles, losing password reuse history on cold start. `BROWSER_BLOCKED_EXACT_KEYS` in `server/persistence.ts` also needed `'passwordHistory'` explicitly blocked so browser snapshots never leak password hashes.
5. **Direct-Write In-Memory Rollback Desync (`server/firestoreRepo.ts`, `server/app.ts`, `server/authRoutes.ts`):**
   - `flushAndRespond` rolled back `store.users` via `restoreDomainSnapshots(storeBundle, preSnap)` if a secondary domain write failed after `syncUserRecordToFirebase` / `syncSessionRecordToFirebase` had already durably committed to Firestore, leaving in-memory auth state out of sync with Firestore.

---

## 2. Changed Files, Backups & SHA-256 Checksums

**Backup Directory Created (Untouched Pre-Edit Copies):** `.backups/20261214T080731Z/`

| File | Before SHA-256 | After SHA-256 | Status |
|---|---|---|---|
| `server/types.ts` | `40faea3fd55dacf1a7fe3f2cc2ae3f1a6da3f920157a0b6eaccf8e594e103150` | `96845b51532b0d5f0a3d87fbf1b46f3f684b8ee8cc5ba127d5962873a1e7a5f2` | `MODIFIED` |
| `server/persistence.ts` | `258f310bc4e94e4e817858de29a305a80091fa7a7f8856bd1fb47de16ed61957` | `5df4d3cb1559f38cb9ea2085c23ac4daf148bdc8b61f488f98c13f15398e3529` | `MODIFIED` |
| `server/securityStore.ts` | `cbcbe11d9613f0cb3ec5b2d92f3ca411bc7ff8d38e75953647a828dd23527693` | `b1f848729e01dde5f2afe84f258240b04b189cff4814d6f68fbb1203a570874f` | `MODIFIED` |
| `server/firebaseAdminDb.ts` | `0c0c5e85f02e7e785bb849e1704bc6fbeb85a81c2862646bd1952c05dcce7e30` | `a81860d9741415ea3a5f5e8c3c126e8c93f468b04d8d01878c1739552080b3f8` | `MODIFIED` |
| `server/firestoreRepo.ts` | `2b3072750a9dc6843b065a8ff36910846ff81f9ad445ec1f0f4bbb11a33843da` | `114caf34e765f1681928e562e269f8d4c0b0d0e84b4745dff37320ffe702e5ec` | `MODIFIED` |
| `server/app.ts` | `746a68ca122920e9853965681b7449cdcd9126c69815eb77924db1ee95b6977d` | `0b1e3b3cdb466231e41af240415374e032589c95a8b85cc2afcb7e2ecabda56b` | `MODIFIED` |
| `server/authRoutes.ts` | `70227710dfc11113e7b1753379874bc662733c7e523682ff02ced28a5752c0a2` | `a599edd5539c44bbeef198bb03d5bfd2f125aab9d6b3845b5399ec8c1cd32c73` | `MODIFIED` |
| `frontend/services/usersFirestore.ts` | `f96eae61d412eb064e7ac5e6e85dbbcafac2c123424a2679f2be7c5867b3bb2d` | `351ef8bcbce736626715da5a4370fda5f0ec8bb27e9b7be2e0d6442bc3a30761` | `MODIFIED` |
| `tests/auth_first_login_persistence_repair.test.ts` | *(New file)* | `b02cb8cf89753168bcbd3bcc37d58574d829300f9228d0634ee63e16467ef0c6` | `CREATED` |

### Locked Login UI Integrity Verification (Bit-for-Bit Unchanged)

| Locked File | Baseline & Post-Edit SHA-256 | Status |
|---|---|---|
| `docs/LOGIN-DESIGN-LOCK.md` | `4efb2c83a87aa78b6895f4e86305c9c136455fe20daee8de2d79bcd7bdeb295e` | `UNCHANGED` |
| `frontend/pages/LoginPage.tsx` | `4427536c0dff5779ad17f7379d2386396d1d121ffd3536c3e62bb6a2c40fe0bf` | `UNCHANGED` |
| `frontend/css/login-lock.css` | `30d53561c520714eca671738ceff5962648ca205f147c9dd240c92b03adb37b1` | `UNCHANGED` |
| `frontend/components/BrandLogo.tsx` | `dc9592c5f4d874d67d219d400ee53df3185acb7c7768583909a36723ef0f9a7c` | `UNCHANGED` |
| `frontend/assets/brand.ts` | `97432caa9d05e440eefd45580fc4a56308c03bfed00267848fbc3d7387950790` | `UNCHANGED` |
| `frontend/App.tsx` | `6be3d579fa48c58fe0f6e87b0a20c6ba5166be846c07743ae9202c9d8b977254` | `UNCHANGED` |
| `tests/login_ui_lock.test.ts` | `1c513fd49066c3e3fbd660e6f16a8baf2b3a4fcb19962503d951357358842996` | `UNCHANGED` |

---

## 3. Local Verification Results (`LOCAL`)

1. **`tests/auth_first_login_persistence_repair.test.ts`** — **PASS (3/3)**:
   - **A (`MC2627110001` Admin, 7 checks):** Verified first-login gate (`403 passwordChangeRequired`), successful self-service password change, durable persistence to canonical + alias/UID docs (`MC2627110001`, `MC262711001`, `Tdzhlv7hycUNYItrcI9G0nAWf112`) and sharded `systemSecurityConfig/phase08CoreConfig` + `systemSecurityChunks`, sanitized browser snapshot omission of `passwordHistory`/`passwordHash`, partial Firestore schema (`mustChangePassword: false` with omitted `passwordMigrationRequired`/`isFirstLogin`) cold hydration, logout invalidation surviving cold restart, 4-layer re-login with preserved TOTP secret, `mustChangePassword=false`/`passwordMigrationRequired=false`/`isFirstLogin=false` across `/verify-totp`, `/api/auth/me`, `/api/auth/session-status`, `/api/auth/refresh`, `200` on `/api/erp/customers`, and 422 rejection of reused initial password across 3 cold boots.
   - **B (`MC2627110002` Manager, 7 checks):** Independently verified all 7 checks plus `revokeCurrentSession: false` warm multi-instance sync to Instance B (`/api/auth/session-status` & `/api/erp/customers`), UID doc sync (`fVhllWK74PaSS8Hr6ZzSltsx0Az2`), logout propagation across warm instances and cold restart, TOTP secret preservation, and password reuse rejection across cold restart.
   - **C (Regression suite):** Verified wrong-password rejection, mandatory 4-layer flow (CAPTCHA, SMS OTP, TOTP, no session before TOTP), Master Admin lock/unlock, Manager RBAC boundaries, session revocation & logout, partial-commit direct-write rollback guard (`503` returned cleanly on `systemSecurityConfig` failure without rolling back committed `auth_users` state out of sync), and Login UI lock compliance.
2. **Core Auth & Security Verification Run** — **PASS (71/71 across 10 suites)**:
   - `tests/auth_first_login_persistence_repair.test.ts`, `tests/auth_admin_repair.test.ts`, `tests/auth_manager_repair.test.ts`, `tests/login_ui_lock.test.ts`, `tests/security.test.ts`, `tests/sl01_20_hardening.test.ts`, `tests/totp_persistence_multi_instance.test.ts`, `tests/phase2_auth_and_sync.test.ts`, `tests/phase2_phase3_sl15_30_remediation.test.ts`, `tests/client_auth.test.ts`.
3. **`npm test` (Existing Full Suite)** — **150/151 PASS (`FAIL`: 1 pre-existing check)**:
   - 150 checks passed.
   - Pre-existing unrelated failure: `SL-02 & SL-03` in `tests/sl01_05_wave1_remediation.test.ts` asserts `package-lock.json must exist` (absent in sandbox).
4. **`tests/persistence_password.test.ts`** — **2/4 PASS (`FAIL`: 2 pre-existing `STAFF` TOTP checks)**:
   - Tests 3 & 4 (`Regression: Admin set-password with requireChangeOnNextLogin syncs to warm instances...` and `10. Lockout expiry...`) passed.
   - Pre-existing failure on Tests 1 & 2 (`loginAcrossRestart` helper expects `STAFF` account `MC2627120001` to return a TOTP challenge, whereas `STAFF` 3-layer auth intentionally completes at SMS OTP).
5. **Production Build & Serverless Smoke Checks (`npm run build` / `compile_applet` / `lint_applet`)** — **PASS**:
   - `vite build`, `scripts/build-api.mjs` (`api/_serverHandler.cjs` & `dist/server.cjs`), `smoke:serverless`, and TypeScript check (`tsc --noEmit`) succeeded with 0 errors.

---

## 4. Remaining Risks & Truthful Status

- **Remaining Risks:**
  - Local verification ran against an in-memory Firestore test adapter; real Cloud Firestore latency, indexes, and Vercel cold-start warm-instance state in live production remain unexercised until owner-approved deployment and post-deploy verification.
  - Pre-existing legacy `tests/persistence_password.test.ts` (`loginAcrossRestart`) still expects `STAFF` TOTP enrollment, and `tests/sl01_05_wave1_remediation.test.ts` expects `package-lock.json`; neither file was altered outside AUTH-03 scope.
- **Final Status Summary:**
  - **AUTH-03 Admin `MC2627110001` First-Login Persistence Repair:** `VERIFIED_FIXED` (Local) / `PRODUCTION_NOT_VERIFIED`
  - **AUTH-03 Manager `MC2627110002` First-Login Persistence Repair:** `VERIFIED_FIXED` (Local) / `PRODUCTION_NOT_VERIFIED`
  - **AUTH-01 & AUTH-02 Preservation + Locked Login UI:** `VERIFIED_FIXED` (Local)
