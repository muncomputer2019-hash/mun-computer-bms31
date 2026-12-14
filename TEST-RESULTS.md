# Verification & Automated Test Results

**Execution Environment:** LOCAL AI Studio Sandbox (`/app/applet`) · Node `22.x`  
**Important:** All tests below ran against local Express/MockFirestore/temp-disk harnesses in `/app/applet`. Live Production (`https://app.muncomputer.org/`) and Java-backed Firebase Emulator tests remain **NOT VERIFIED**.

---

## 1. Summary Ledger (Post-Fix Verification)

| Check / Suite | Result | Pass / Total | Notes |
| :--- | :--- | :---: | :--- |
| `npm run lint` (`tsc --noEmit`) | **FIXED AND TESTED** / **VERIFIED SAFE** | 0 errors | Clean TypeScript check across frontend + server. |
| `npm run build` (`vite build` + `build-api.mjs` + `smoke:serverless`) | **VERIFIED SAFE** | Pass | Built `dist/`, `dist/server.cjs` (2.4 MB), `api/_serverHandler.cjs` (3.9 MB); CJS & ESM smoke checks passed. |
| `npx eslint firestore.rules DRAFT_firestore.rules` | **VERIFIED SAFE** | 0 errors | Rules security linter clean. |
| `npm test` (24 suites in `package.json`) | **FIXED AND TESTED** | **151 / 151** | Previously 150/151 due to `/bun.lock`; deletion restored 100% pass. |
| `tests/login_ui_lock.test.ts` | **VERIFIED SAFE** | **3 / 3** | Canonical login UI & `docs/LOGIN-DESIGN-LOCK.md` intact (also included in `npm test`). |
| `tests/sl008_remediation_regression.test.ts` (New) | **FIXED AND TESTED** | **4 / 4** | Proves `SL008-01..04` (`verify-sms-otp` session cap, `/appointments/my/*` IDOR 403, `phase03` whitelist, finance period/idempotency/enum hardening). |
| `tests/phase02_master.test.ts` | **FIXED AND TESTED** | **7 / 7** | Previously 6/7 (`INT-01` failed); fixed by `verify-sms-otp` session metadata repair. |
| `tests/phase12_part3_blockers.test.ts` | **FIXED AND TESTED** | **5 / 5** | Previously 3/5 (M16 cold restore mismatch & PDF chunks failed); fixed by `firestoreRepo.ts` & lazy middleware repair. |
| 8 Standalone `phase12_*` Suites (`backup_restore`, `cold_start`, `data_integrity`, `document_storage`, `final_reconciliation`, `firestore_rules_and_rbac`, `multi_instance`, `multi_user`) | **VERIFIED SAFE** | **24 / 24** | All scenarios passed (run sequentially). |
| 13 Standalone Verification Suites (`annapurna_and_notifications`, `customer_id_card_design`, `fast2sms`, `final_master_repair_audit`, `firebase_admin_connection`, `firebase_password_flow`, `india_purge_bills`, `mun_workflow_updates`, `pvc_card_and_service_persistence`, `runtime_persistence_sync`, `sl007_audit_remediation`, `sl007_da_p0_02_session_fail_closed`, `totp_persistence_multi_instance`) | **VERIFIED SAFE** | **67 / 67** | All passed sequentially. |
| Live Local Dev `curl` Smoke Probes (`http://127.0.0.1:3000`) | **VERIFIED SAFE** | Pass | `/api/health` -> `200 OK`; `/api/erp/customers` -> `401`; `/api/finance/overview` -> `401`; unauth `POST /api/auth/logout` -> `401`. |

---

## 2. Blocked / Policy-Gated / Unrun Checks

| Check / Suite | Status | Reason / Evidence |
| :--- | :--- | :--- |
| `tests/persistence_password.test.ts` | **BLOCKED — OWNER APPROVAL REQUIRED** (`0 / 2`) | Asserts `Expected TOTP secret for MC2627120001` immediately after SMS OTP login, conflicting with Gate B (no forced TOTP auto-enrollment on SMS login). Tests were intentionally NOT weakened. |
| `tests/phase8_1_security_hardening.test.ts` | **BLOCKED — OWNER APPROVAL REQUIRED** (`3 / 6` pass; Tasks 2, 4, 6 PASS; Task 3 FAIL) | Legacy `Task 3` calls `decryptTotpSecret()` directly on SMS login without TOTP setup, conflicting with Gate B. Other 3 security checks (RBAC self-edit/admin protections, notification isolation, draft rules validation) PASS. |
| `tests/firestore.rules.test.ts`, `tests/firestore.rules.emulator.test.ts`, `tests/storage.rules.emulator.test.ts`, `tests/real_firestore_emulator_integration.test.ts` | **NOT VERIFIED** | Require Java Runtime / Firebase Local Emulator (`java` not installed in sandbox). |
| `npm audit --omit=dev` | **BLOCKED — OWNER APPROVAL REQUIRED** | Reports **8 vulnerabilities** (6 moderate, 2 high: `glob`, `unzipper` GHSA-2756-j7rr-9464, `uuid`) via `exceljs@4.4.0`. `npm audit fix --force` downgrades `exceljs` to `1.7.0` (breaking). |
| Live Production (`https://app.muncomputer.org/`, Vercel Env, Firebase Console, GCP IAM) | **NOT VERIFIED** | External production systems inaccessible / frozen by `AGENTS.md`. |
