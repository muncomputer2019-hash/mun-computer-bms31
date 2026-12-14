# FULL REGRESSION TEST REPORT — MUN COMPUTER ERP

**Execution Environment:** `LOCAL (AI Studio Sandbox, Node.js v22, npm)`  
**Date:** `2026-12-10`

---

## 1. Build, TypeScript & Lint Checks

| Command | Scope | Exit Code | Result |
|---|---|---|---|
| `npm run lint` | `tsc --noEmit` across workspace | `0` | `PASS` |
| `npx eslint .` | ESLint + `@firebase/eslint-plugin-security-rules` | `0` | `PASS` (`0` errors, `5` warnings in generated `api/_serverHandler.cjs`) |
| `npm run build` | `vite build && node scripts/build-api.mjs && npm run smoke:serverless` | `0` | `PASS` (`index-Cme6vM6r.js` = `160.16 kB`, `api/_serverHandler.cjs` = `4.0mb`, `dist/server.cjs` = `2.5mb`, CJS + ESM smoke checks passed) |

---

## 2. Targeted Remediation Suites (`SL-002` through `SL-006`)

Command:
`npx tsx --test tests/sl002_env_separation_and_fail_closed.test.ts tests/sl003_security_remediation.test.ts tests/sl004_persistence_integrity.test.ts tests/sl005_workflow_validation.test.ts tests/sl006_frontend_reliability.test.ts`

- **Exit Code:** `0`
- **Total:** `26` | **Pass:** `26` | **Fail:** `0` | **Skipped:** `0`
- **Breakdown:**
  - `sl002_env_separation_and_fail_closed.test.ts`: `6/6 PASS`
  - `sl003_security_remediation.test.ts`: `4/4 PASS`
  - `sl004_persistence_integrity.test.ts`: `6/6 PASS`
  - `sl005_workflow_validation.test.ts`: `6/6 PASS`
  - `sl006_frontend_reliability.test.ts`: `4/4 PASS`

---

## 3. Official Repository Regression Suite (`npm test`)

Command: `npm test` (24 test files defined in `package.json`)

- **Exit Code:** `0`
- **Total:** `151` (`1` suite, `151` tests) | **Pass:** `151` | **Fail:** `0` | **Skipped:** `0`
- **Files Covered:** `login_ui_lock.test.ts`, `security.test.ts`, `sl01_20_hardening.test.ts`, `step5_rate_limit_and_ip.test.ts`, `serverless_deploy_hardening.test.ts`, `phase03.test.ts`, `erp.test.ts`, `customer_crm_sync.test.ts`, `finance.test.ts`, `reports.test.ts`, `phase08.test.ts`, `phase09.test.ts`, `csc.test.ts`, `firebase_backup.test.ts`, `appointments.test.ts`, `client_auth.test.ts`, `phase2_auth_and_sync.test.ts`, `role_listeners_and_auth.test.ts`, `phase2_data_integrity_fixes.test.ts`, `master_audit_security_and_journal.test.ts`, `devils_advocate_remediation.test.ts`, `sl01_05_wave1_remediation.test.ts`, `phase2_phase3_sl15_30_remediation.test.ts`, `firebase_storage_permanent_repair.test.ts`.
- **Standalone Lock Check (`npx tsx --test tests/login_ui_lock.test.ts`):** `3/3 PASS` (`exit 0`).

---

## 4. Additional Non-Emulator Repository Tests

| Command | Total / Pass / Fail | Exit Code | Notes |
|---|---|---|---|
| `npx tsx --test tests/phase12_*.test.ts` (9 files) | `29 / 29 / 0` | `0` | `PASS` |
| `npx tsx --test tests/pvc_card_and_service_persistence.test.ts tests/runtime_persistence_sync.test.ts tests/annapurna_and_notifications.test.ts tests/customer_id_card_design.test.ts tests/mun_workflow_updates.test.ts tests/india_purge_bills.test.ts tests/final_master_repair_audit.test.ts` | `27 / 27 / 0` | `0` | `PASS` |
| `npx tsx --test tests/sl007_da_p0_02_session_fail_closed.test.ts tests/totp_persistence_multi_instance.test.ts tests/persistence_password.test.ts tests/phase8_1_security_hardening.test.ts tests/audit_regression_fixes.test.ts tests/firebase_password_flow.test.ts` | `26 / 26 / 0` | `0` | `PASS` |
| `npx tsx --test tests/fast2sms.test.ts` | `15 / 15` pass, `1` fail (`FAST2SMS_TPL_*` subtest) | `1` (combined) | Subtest 15 sets `NODE_ENV='production'` without `SESSION_SECRET`, triggering SL-002's intentional fail-closed guard (`getServerSecret()`). |
| `npx tsx --test tests/sl007_audit_remediation.test.ts` | `3 / 4` pass, `1` fail (`SL007-03`) | `1` (combined) | `SL007-03` string-matches pre-SL-004 expression `dom === 'security' || dom === 'phase08' || coldHydrationStatus === 'ready'`; SL-004 preserves `phase08` commits while throwing `503` if non-security/phase08 domains lack cold hydration. |
| `npx tsx --test tests/firestore.rules.test.ts` | `0 / 10` (`hookFailed`) | `1` (combined) | Pre-existing `ENOENT` for missing legacy `/docs/MUN_FINAL_ROLE_BASED_FIRESTORE_RULES.rules` (superseded by `firestore.rules` + `firestore.rules.emulator.test.ts`). |

---

## 5. Skipped / Unverified Tests & Prerequisites

| Test File | Status | Reason / Exact Prerequisite |
|---|---|---|
| `tests/firestore.rules.emulator.test.ts` | `NOT VERIFIED` | `java: not found` (`exit 127`) — requires Java JDK + Firebase Firestore Emulator. |
| `tests/storage.rules.emulator.test.ts` | `NOT VERIFIED` | `java: not found` (`exit 127`) — requires Java JDK + Firebase Storage Emulator. |
| `tests/real_firestore_emulator_integration.test.ts` | `NOT VERIFIED` | `java: not found` (`exit 127`) — requires Java JDK + Firebase Firestore Emulator. |
| `tests/playwright_chromium_sl24_sl29.mjs` | `NOT VERIFIED` | Live browser E2E against running app/Chromium not executed in headless remediation pass. |
| Live Production / Staging probes (`appmuncomputerorg`) | `NOT VERIFIED` | Production Firebase/Vercel untouched per Section 1 & `AGENTS.md`. |
