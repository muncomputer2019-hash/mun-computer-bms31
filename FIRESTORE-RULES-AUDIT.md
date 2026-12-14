# Firestore & Storage Security Rules Audit

**Target Firebase Project:** `appmuncomputerorg` (`(default)` database)  
**Files Audited:** `/firestore.rules` (596 lines), `/DRAFT_firestore.rules`, `/storage.rules` (18 lines), `/DRAFT_storage.rules`, `/firebase.json`  

---

## 1. Rule Parity & ESLint Verification (`VERIFIED SAFE` Locally)

- **Byte-for-Byte Rules Parity:** `tests/sl007_audit_remediation.test.ts` (`SL007-04`) confirms `/firestore.rules` is byte-identical to `/DRAFT_firestore.rules`, and `/storage.rules` is byte-identical to `/DRAFT_storage.rules`.
- **Static Rules Linter (`@firebase/eslint-plugin-security-rules`):** `npx eslint firestore.rules DRAFT_firestore.rules` exited cleanly with **0 errors / 0 warnings**.
- **Static Policy Assertions (`phase12_firestore_rules_and_rbac.test.ts`):** All rules-structure assertions passed.

---

## 2. Cloud Firestore (`firestore.rules`) Security Design Review

1. **Global Default-Deny:** Lines 33–35 enforce `match /{document=**} { allow read, write: if false; }`.
2. **No Broad Auth Wildcards:** Rejects `isSignedIn()`-only grants, legacy Gmail bootstrap grants, or stale UID `1ftA1pw2Q5b1wxciGoSsNUqQPmF2`.
3. **Strict Identity Pinning:**
   - **Master Admin:** Pinned strictly to UID `Tdzhlv7hycUNYItrcI9G0nAWf112`, verified email `sarminakhatun482@gmail.com` (`email_verified == true`), and `userId == 'MC2627110001'`.
   - **Core Manager Protection (`isPinnedManagerIdentity` / `isPinnedManagerTarget`):** UID `fVhllWK74PaSS8Hr6ZzSltsx0Az2` / `mamunreja482@gmail.com` / `MC2627110002` is permanently blocked from `/admins` and from escalating to `ADMIN` or `isMasterAdmin: true`.
4. **Secret Field Exclusions (`hasNoSecretFields` & `isValidUserPublic`):**
   - Explicitly forbids `passwordHash`, `totpSecretEncrypted`, `recoveryCodeHashes`, `lastTotpStepUsed`, `apiKey`, `privateKey`, `secret`, `credentialsSecret`, `serviceAccountJson`, `accessToken`, `password`, `plaintextPassword`, `passwordAlgo`, `totpSecret`, `otpHash`.
   - Explicitly forbids client-supplied `permissions`, `customPermissions`, and `customRoleCode` on `/users/{userId}`.
5. **Sensitive Subcollections Locked to Admin SDK:**
   - `/users/{userId}/private/{docId}` (`allow read, write: if false;`)
   - `/users/{userId}/otpChallenges/{challengeId}` (`allow read, write: if false;`)
   - `/settings/integrationsConfig` blocked from client reads/lists/writes/deletes.
6. **Backend-Only Sensitive Collections (`allow read, write: if false;`):**
   - Sections 6A–6G lock all operational ERP, CSC, PVC, Finance, Payroll, Auth sessions/challenges/rate-limits, Backups, Restores, Audit logs, Sequences, and Sharded state collections exclusively to authenticated `/api/*` backend routes via Firebase Admin SDK.

---

## 3. Cloud Storage (`storage.rules`) Security Review

- Lines 13–15 enforce `match /{allPaths=**} { allow read, write: if false; }`.
- Matches the active policy keeping Firebase Storage disabled while uploads/documents route through server-side validated metadata/encryption endpoints (`/api/erp/storage/upload` returns `503 STORAGE_NOT_ENABLED` on raw binary/base64 payloads).

---

## 4. Emulator & Production Verification Gaps (`NOT VERIFIED`)

- **Local Firebase Emulator Suites (`NOT VERIFIED`):** `tests/firestore.rules.test.ts`, `tests/firestore.rules.emulator.test.ts`, `tests/storage.rules.emulator.test.ts`, and `tests/real_firestore_emulator_integration.test.ts` require a Java runtime (`java`) which is not installed in `/app/applet`.
- **Live Firebase Project Deployment State (`NOT VERIFIED`):** Cannot query live deployed rules in `appmuncomputerorg` from this sandbox, and `AGENTS.md` prohibits modifying or deploying `firestore.rules` / `storage.rules` without explicit owner approval.
