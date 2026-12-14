# DEVICE SECURITY AUDIT (`AUTH-04` — Global 3-Device Quota & Device Lifecycle)

**Audit Mode:** STRICT READ-ONLY FORENSIC AUDIT  
**Repository:** `/app/applet`  
**Scope:** Global 3-device quota (`ADMIN + MANAGER + STAFF = 3`), device trust lifecycle (`TRUSTED` / `PENDING_VERIFICATION` / `REVOKED` / `SUSPICIOUS`), approval/rejection/revocation RBAC, Firestore persistence/concurrency, and session termination.

---

## 1. Executive Summary

- **Authoritative Policy vs Current Runtime Reality:** The intended system rule requires `ADMIN + MANAGER + STAFF` to share **one global maximum of 3 approved (`TRUSTED`) devices**, blocking any 4th distinct device unless explicitly approved by Master Admin.
- **Actual Code Reality (`CRITICAL` Security Regression):** The global 3-device quota in `server/phase08/phase08Store.ts` is **completely disabled in current runtime code**: `registerOrTouchLoginDevice` hardcodes `status = 'TRUSTED'`, auto-promotes `PENDING_VERIFICATION` back to `TRUSTED` on re-touch, and hardcodes `quotaExceeded = false`. Simultaneously, `verifyActiveSessionInFirebase` blocks any device with `verificationStatus !== 'TRUSTED'`, creating a direct split between RAM middleware (`app.ts` only blocks `REVOKED`/`SUSPICIOUS`) and Firestore remote checks.

---

## 2. Detailed Findings Register

### `FINDING-DEV-01` — Global 3-Device Quota Disabled & `PENDING_VERIFICATION` Auto-Trusted (`AUTH-04`)
- **Finding ID:** `FINDING-DEV-01` (`AUTH-04`)
- **Severity:** `CRITICAL`
- **Exact File Path & Line Numbers:** `server/phase08/phase08Store.ts:606–608, 622, 652`
- **Actual Code Behavior:**
  - `phase08Store.ts:606–608`: Sets `status = 'TRUSTED'` unconditionally when registering a new login device instead of counting global `TRUSTED` devices across `ADMIN + MANAGER + STAFF` (`MAX_GLOBAL_APPROVED_DEVICES = 3`).
  - `phase08Store.ts:622`: Even if an existing device record is `PENDING_VERIFICATION`, touching it during login overwrites `existing.verificationStatus = 'TRUSTED'`.
  - `phase08Store.ts:652`: Returns `quotaExceeded: false` unconditionally instead of enforcing the 3-device ceiling (`403` / `PENDING_VERIFICATION` block until Admin approves or revokes an existing slot).
- **Reproducible Evidence:**
  - Direct inspection of `server/phase08/phase08Store.ts:575–680`.
  - `tests/sl01_20_hardening.test.ts:275–360` passes (`4/4` total in file) **only** because it asserts the disabled behavior (`Trusted-without-limit` auto-trust on 4+ devices), directly contradicting `tests/real_firestore_emulator_integration.test.ts:500–655` (which expects device #4 to be blocked with `PENDING_VERIFICATION` / `403` until Master Admin approves or revokes a slot) and `tests/phase2_auth_and_sync.test.ts:850–980`.
- **Root Cause:** A prior bypass/workaround removed global device quota counting from `registerOrTouchLoginDevice` and never restored the Master Admin 3-device enforcement contract.
- **Impact:** Unlimited devices (4th, 5th, Nth) for Admin (`MC2627110001`), Manager (`MC2627110002`), and Staff receive immediate `TRUSTED` status and live authenticated ERP sessions without Admin approval.
- **Required Safe Repair:** Restore global 3-device counting across all active `TRUSTED` devices belonging to `ADMIN`, `MANAGER`, and `STAFF` roles inside an atomic Firestore `runTransaction` (counting active `TRUSTED` docs, marking the 4th+ device `PENDING_VERIFICATION`, setting `quotaExceeded = true`, refusing `ACTIVE` session creation until Master Admin explicitly revokes an old device or grants capacity approval). Never auto-promote `PENDING_VERIFICATION` on login retry.
- **Regression Test Required:** Unify `sl01_20_hardening.test.ts`, `phase2_auth_and_sync.test.ts`, and `real_firestore_emulator_integration.test.ts` on the authoritative 3-device global quota; race 2 parallel logins on Device #3 and Device #4 and verify total `TRUSTED` never exceeds 3.
- **Status:** `CONFIRMED_CURRENT`

---

### `FINDING-DEV-02` — Split-Brain Between RAM Middleware and Firestore Remote Device Verification
- **Finding ID:** `FINDING-DEV-02`
- **Severity:** `HIGH`
- **Exact File Path & Line Numbers:** `server/app.ts:1667–1683, 1922–1938`; `server/firebaseAdminDb.ts:3331–3339`
- **Actual Code Behavior:**
  - `app.ts:1922–1938` (and session check `1667–1683`) only rejects requests in RAM when `regDevice.verificationStatus === 'REVOKED' || regDevice.verificationStatus === 'SUSPICIOUS'`, permitting `PENDING_VERIFICATION`.
  - In contrast, `verifyActiveSessionInFirebase` (`firebaseAdminDb.ts:3331–3339`) rejects **any** device where `dev.verificationStatus !== 'TRUSTED'` (`PENDING_VERIFICATION`, `REVOKED`, `SUSPICIOUS`).
- **Reproducible Evidence:** Direct source inspection of `app.ts:1922–1938` vs `firebaseAdminDb.ts:3331–3339`.
- **Root Cause:** Inconsistent status predicate between local store enforcement and Firebase remote session verification, compounded by the disabled quota setting everything to `TRUSTED`.
- **Impact:** Local mock/non-Firestore test paths fail to block `PENDING_VERIFICATION` sessions while Firestore-enabled paths block them after the 3-second remote cache expires (or immediately on auth routes).
- **Required Safe Repair:** Enforce `verificationStatus !== 'TRUSTED'` identically in both `app.ts` (`evaluateSessionToken` + `requireAuth`) and `verifyActiveSessionInFirebase`, and never issue an `ACTIVE` session for a non-`TRUSTED` device.
- **Regression Test Required:** Issue or mutate a device record to `PENDING_VERIFICATION` and assert both local-only and Firestore-backed `requireAuth` checks return `401`.
- **Status:** `CONFIRMED_CURRENT`

---

### `FINDING-DEV-03` — Non-Transactional Device Quota Check + Premature Device Registration Before Session Commit
- **Finding ID:** `FINDING-DEV-03` (`AUTH-CONF-17` / Device Concurrency)
- **Severity:** `HIGH`
- **Exact File Path & Line Numbers:** `server/authRoutes.ts:1594–1757, 2045–2212`; `server/firebaseAdminDb.ts:2125–2205` (`devicesCol.get()`)
- **Actual Code Behavior:**
  - `registerOrTouchLoginDevice` runs and persists to Firestore **before** challenge consumption and **before** `auth_sessions` write in `/verify-sms-otp` (`1594–1757`) and `/verify-totp` (`2045–2212`), with no Firestore rollback on `registeredDevices` if challenge consumption or session write throws.
  - Device registry checks/hydration in `firebaseAdminDb.ts:2140` perform a non-transactional `devicesCol.get()` followed by separate writes.
- **Reproducible Evidence:** Direct inspection of `server/authRoutes.ts:1594–1757, 2045–2212` and `server/firebaseAdminDb.ts:2125–2205`.
- **Root Cause:** Missing distributed lock / Firestore `runTransaction` spanning global `TRUSTED` device count verification, device write, challenge consumption, and session creation.
- **Impact:** Two concurrent logins on distinct 3rd and 4th devices across separate Vercel serverless instances suffer TOCTOU race conditions (both read `< 3` trusted devices and both become `TRUSTED`), and failed logins leave orphaned device mutations in Firestore.
- **Required Safe Repair:** Claim challenge -> reserve/verify global 3-device quota atomically inside a single Firestore `runTransaction` on a dedicated `systemCounters/global_device_quota` (or locked device set) -> create session in the same atomic boundary or execute compensating device rollback on failure.
- **Regression Test Required:** Concurrent `Promise.all` logins from Device 3 and Device 4; simulated session-write failure after device registration asserting zero orphan `TRUSTED` device persisted.
- **Status:** `CONFIRMED_CURRENT`

---

### `FINDING-DEV-04` — Device Revocation & Suspicious-Flag RBAC Separation (`SL-04`)
- **Finding ID:** `FINDING-DEV-04`
- **Severity:** `LOW` (Verified Control)
- **Exact File Path & Line Numbers:** `server/phase08/phase08Routes.ts:415–620`; `tests/sl01_05_wave1_remediation.test.ts:172–250`
- **Actual Code Behavior:** Device approval, rejection, revocation, and suspicious-flag endpoints require Master Admin (`requireMasterAdmin`), returning `403` for `STAFF` self-revoke and `MANAGER` revoke/suspicious attempts.
- **Reproducible Evidence:** `npx tsx --test tests/sl01_05_wave1_remediation.test.ts` subtest 3 (`SL-04`) **PASS**; `tests/totp_persistence_multi_instance.test.ts` subtest 6 **PASS**. Note: when Master Admin revokes a device in `phase08Routes.ts`, cross-instance `auth_sessions` batch revocation still suffers from `AUTH-CONF-01` / `AUTH-CONF-09` (see `PASSWORD_SESSION_ATOMICITY_AUDIT.md`).
- **Root Cause:** N/A (RBAC control works locally).
- **Impact:** RBAC is protected on the endpoints; session termination latency across serverless workers remains affected by `FINDING-SESS-02` & `FINDING-SESS-03`.
- **Required Safe Repair:** Pair with immediate Firestore `auth_sessions` batch revocation and `registeredDevices` live checks without 3s stale cache.
- **Regression Test Required:** Retain `SL-04` + add multi-instance device-revoke -> immediate next-request `401` on ERP route without waiting 3 seconds.
- **Status:** `NOT_REPRODUCED` *(for endpoint RBAC)* / `CONFIRMED_CURRENT` *(cross-instance session propagation gap covered in `PASSWORD_SESSION_ATOMICITY_AUDIT.md`)*

---

### `FINDING-DEV-05` — Emulator & Production Device Registry Verification
- **Finding ID:** `FINDING-DEV-05`
- **Severity:** `HIGH` *(Audit visibility boundary)*
- **Exact File Path & Line Numbers:** `tests/real_firestore_emulator_integration.test.ts:500–655`; Production Firestore collection `registeredDevices` (`appmuncomputerorg`)
- **Actual Code Behavior:** `tests/real_firestore_emulator_integration.test.ts` was skipped (`# SKIP` due to missing Firestore Emulator) and marked `NOT RUN` under standalone read-only policy; live Production `registeredDevices` count for Admin + Manager + Staff could not be inspected.
- **Reproducible Evidence:** Observed `# SKIP` on emulator test execution and absence of Production Firebase Admin credentials.
- **Root Cause:** Local sandbox lacks Firestore Emulator runtime and Production credentials.
- **Impact:** Live `registeredDevices` documents in `appmuncomputerorg` may currently contain >3 `TRUSTED` devices or stale `PENDING_VERIFICATION` entries due to `FINDING-DEV-01`.
- **Required Safe Repair:** Owner inspects live `registeredDevices` collection in Firebase Console / read-only PowerShell script before enabling strict quota repair so legitimate active devices are not unexpectedly locked out.
- **Regression Test Required:** Run `tests/real_firestore_emulator_integration.test.ts` against Firestore Emulator once code & test contracts are aligned.
- **Status:** `NOT_TESTED`
