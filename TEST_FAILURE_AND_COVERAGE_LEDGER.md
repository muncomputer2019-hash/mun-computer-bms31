# TEST FAILURE AND COVERAGE LEDGER (`LOCAL` — `/app/applet`)

**Verification Timestamp:** `2026-12-13` (post-Step 5 final code; `npm run lint` and `npm run build` executed on exact final workspace state)  
**Total Test Files in `/tests/`:** `70`

---

## 1. Summary Ledger (Reconciled Exact Numbers)

| Category | Test Files | Executed Tests | Pass | Fail | Skipped | Status / Notes |
|---|---:|---:|---:|---:|---:|---|
| **`npm test` Core Baseline** | 24 | 151 | 150 | 1 | 0 | 23 files 100% pass; 1 failure (`sl01_05_wave1_remediation.test.ts:157`) |
| **`SL-05`, `SL-06`, `SL-08` Direct Suites** | 7 | 39 | 39 | 0 | 0 | All 7 suites 100% pass *(also verified `42/42` with `login_ui_lock.test.ts`)* |
| **Extended Non-Emulator Batch R1** | 18 | 84 | 81 | 3 | 0 | 17 files 100% pass; 3 failures inside `persistence_password.test.ts` |
| **Extended Non-Emulator Batch R2** | 17 | 83 | 82 | 1 | 0 | 16 files 100% pass; 1 failure inside `phase8_1_security_hardening.test.ts` |
| **TOTAL EXECUTED (`LOCAL`)** | **66** | **357** | **352** | **5** | **0** | **Exact match: `352 PASS`, `5 FAIL`, `0 SKIP`** |
| **Firebase Emulator Suites (`java` required)** | **4** | *(27 top-level declarations)* | **0** | **0** | **0** | **`NOT_TESTED / BLOCKED`** — `which java` -> `JAVA_MISSING` |

*(No single-file overlap in the 66-file table above: `24 + 7 + 18 + 17 = 66`, plus `4` blocked = `70` total test files.)*

---

## 2. Exact Failure Breakdown (All 5 Observed Failures)

| # | Test File & Location | Test Title | Observed Error | Root Cause & Locked Scope Note |
|---|---|---|---|---|
| **1** | `tests/sl01_05_wave1_remediation.test.ts:157` | `SL-02 & SL-03: Node 22 serverless target, npm lockfile migration, strict CI audit gate, and dependency hygiene` | `AssertionError: package-lock.json must exist` (`expected: true, actual: false`) | Repo uses `bun.lock`; `.github/workflows/ci-cd-qa.yml` expects `package-lock.json` for `npm ci`. Pre-existing lockfile drift. |
| **2** | `tests/persistence_password.test.ts:217` (called from `:471`) | `Permanent persistence across restarts: Admin set-password, restart-safe forgot-password, and all missed module stores` | `AssertionError: Expected TOTP secret for MC2627120001` | `server/authRoutes.ts:1336-1681` `/api/auth/verify-sms-otp` currently seals a 3-layer session instead of returning Step 4 TOTP challenge/setup (`LOGIN-DESIGN-LOCK.md` auth files kept untouched). |
| **3** | `tests/persistence_password.test.ts:217` (called from `:758`) | `Consecutive password changes (P1 -> P2 -> P3), whitespace trimming, and forgot-password clearing first-login flags persist across restarts` | `AssertionError: Expected TOTP secret for MC2627120001` | Same 3-layer vs 4-layer TOTP root cause in locked `server/authRoutes.ts`. |
| **4** | `tests/persistence_password.test.ts:1249` | `10. Lockout expiry handles Firestore Timestamp/ISO strings, stale failure decay, multi-doc precedence, and Master Admin unlock` | `AssertionError: Expected values to be strictly equal: 403 !== 200` | `PATCH /api/users/:id/status` (`server/app.ts:3448-3459`) returns HTTP `403` unconditionally for Master Admin before checking `nextStatus === 'ACTIVE'`. |
| **5** | `tests/phase8_1_security_hardening.test.ts:335` (`server/crypto.ts:260`) | `Task 3: TOTP recovery hashes and replay state are stripped from responses/snapshots and enforce monotonic replay protection` | `Error: Empty TOTP payload` (`decryptTotpSecret`) | Same `/api/auth/verify-sms-otp` 3-layer session root cause omitting TOTP enrollment payload. |

---

## 3. Exact Blocked Suites (4 Emulator Files — `NOT_TESTED / BLOCKED`)

1. `tests/firestore.rules.emulator.test.ts` (5 declared tests) — requires Firestore Emulator (`java`).
2. `tests/firestore.rules.test.ts` (10 declared tests) — requires Firestore Emulator (`java`).
3. `tests/real_firestore_emulator_integration.test.ts` (1 declared test) — requires Firestore Emulator (`java`).
4. `tests/storage.rules.emulator.test.ts` (11 declared tests) — requires Storage Emulator (`java`).

---

## 4. Complete 70-File Inventory & Batch Attribution

### 4.1 `npm test` Baseline Group (24 Files — `150 PASS / 1 FAIL`)
1. `tests/login_ui_lock.test.ts` — **PASS** (3/3)
2. `tests/security.test.ts` — **PASS**
3. `tests/sl01_20_hardening.test.ts` — **PASS**
4. `tests/step5_rate_limit_and_ip.test.ts` — **PASS**
5. `tests/serverless_deploy_hardening.test.ts` — **PASS**
6. `tests/phase03.test.ts` — **PASS**
7. `tests/erp.test.ts` — **PASS**
8. `tests/customer_crm_sync.test.ts` — **PASS**
9. `tests/finance.test.ts` — **PASS**
10. `tests/reports.test.ts` — **PASS**
11. `tests/phase08.test.ts` — **PASS**
12. `tests/phase09.test.ts` — **PASS**
13. `tests/csc.test.ts` — **PASS**
14. `tests/firebase_backup.test.ts` — **PASS**
15. `tests/appointments.test.ts` — **PASS**
16. `tests/client_auth.test.ts` — **PASS**
17. `tests/phase2_auth_and_sync.test.ts` — **PASS** *(stale hydration limit assertion at `:1072` fixed in Step 5)*
18. `tests/role_listeners_and_auth.test.ts` — **PASS**
19. `tests/phase2_data_integrity_fixes.test.ts` — **PASS**
20. `tests/master_audit_security_and_journal.test.ts` — **PASS**
21. `tests/devils_advocate_remediation.test.ts` — **PASS**
22. `tests/sl01_05_wave1_remediation.test.ts` — **FAIL (1 assertion at `:157`, `package-lock.json` missing)**
23. `tests/phase2_phase3_sl15_30_remediation.test.ts` — **PASS**
24. `tests/firebase_storage_permanent_repair.test.ts` — **PASS** *(stale empty photo replay mismatch at `:669` fixed in Step 5)*

### 4.2 Direct `SL-05`, `SL-06`, `SL-08` Suites (7 Files — `39 PASS / 0 FAIL`)
25. `tests/sl05_1_finance_domain_mapping.test.ts` — **PASS** (2/2)
26. `tests/sl05_2_commit_result_safety.test.ts` — **PASS** (8/8)
27. `tests/sl05_3_coordinator_recovery.test.ts` — **PASS** (8/8)
28. `tests/sl05_4_idempotency_hardening.test.ts` — **PASS** (6/6)
29. `tests/sl05_6_cross_domain_and_direct_write_regression.test.ts` — **PASS** (8/8)
30. `tests/sl06_journal_and_lease_hardening.test.ts` — **PASS** (4/4)
31. `tests/sl08_snapshot_special_types.test.ts` — **PASS** (3/3)

### 4.3 Extended Non-Emulator Batch R1 (18 Files — `81 PASS / 3 FAIL`)
32. `tests/annapurna_and_notifications.test.ts` — **PASS**
33. `tests/audit_regression_fixes.test.ts` — **PASS**
34. `tests/customer_id_card_design.test.ts` — **PASS**
35. `tests/fast2sms.test.ts` — **PASS**
36. `tests/final_master_repair_audit.test.ts` — **PASS**
37. `tests/firebase_admin_connection.test.ts` — **PASS**
38. `tests/firebase_password_flow.test.ts` — **PASS**
39. `tests/india_purge_bills.test.ts` — **PASS**
40. `tests/mun_workflow_updates.test.ts` — **PASS**
41. `tests/persistence_password.test.ts` — **FAIL (3 assertions: `:217` x2, `:1249`)**
42. `tests/phase02_master.test.ts` — **PASS**
43. `tests/phase12_backup_restore.test.ts` — **PASS**
44. `tests/phase12_cold_start.test.ts` — **PASS**
45. `tests/phase12_data_integrity.test.ts` — **PASS** *(Scenario 5 payments mismatch fixed in Step 5)*
46. `tests/phase12_document_storage.test.ts` — **PASS**
47. `tests/phase12_final_reconciliation.test.ts` — **PASS**
48. `tests/phase12_firestore_rules_and_rbac.test.ts` — **PASS**
49. `tests/phase12_multi_instance.test.ts` — **PASS**

### 4.4 Extended Non-Emulator Batch R2 (17 Files — `82 PASS / 1 FAIL`)
50. `tests/phase12_multi_user.test.ts` — **PASS**
51. `tests/phase12_part3_blockers.test.ts` — **PASS** *(M15 SHA-256 mismatch fixed in Step 5)*
52. `tests/phase8_1_security_hardening.test.ts` — **FAIL (1 assertion at `:335`)**
53. `tests/pvc_card_and_service_persistence.test.ts` — **PASS**
54. `tests/runtime_persistence_sync.test.ts` — **PASS**
55. `tests/sl002_env_separation_and_fail_closed.test.ts` — **PASS**
56. `tests/sl003_security_remediation.test.ts` — **PASS**
57. `tests/sl004_persistence_integrity.test.ts` — **PASS**
58. `tests/sl005_workflow_validation.test.ts` — **PASS**
59. `tests/sl006_frontend_reliability.test.ts` — **PASS**
60. `tests/sl007_audit_remediation.test.ts` — **PASS**
61. `tests/sl007_da_p0_02_session_fail_closed.test.ts` — **PASS**
62. `tests/sl008_remediation_regression.test.ts` — **PASS**
63. `tests/sl02b_journal_recovery.test.ts` — **PASS**
64. `tests/sl03_security_api_retry.test.ts` — **PASS**
65. `tests/sl04_hydration_snapshot_perf.test.ts` — **PASS**
66. `tests/totp_persistence_multi_instance.test.ts` — **PASS**

### 4.5 Blocked Emulator Suites (4 Files — `NOT_TESTED / BLOCKED`)
67. `tests/firestore.rules.emulator.test.ts` — **BLOCKED (`JAVA_MISSING`)**
68. `tests/firestore.rules.test.ts` — **BLOCKED (`JAVA_MISSING`)**
69. `tests/real_firestore_emulator_integration.test.ts` — **BLOCKED (`JAVA_MISSING`)**
70. `tests/storage.rules.emulator.test.ts` — **BLOCKED (`JAVA_MISSING`)**

---

## 5. Build, Lint & Runtime Check Summary (`LOCAL`)

- `npm run lint` (`tsc --noEmit`): **PASS** (`0` errors)
- `npm run build` (`vite build && node scripts/build-api.mjs && npm run smoke:serverless`): **PASS**
- `npx eslint .`: **PASS** (`0` errors, `5` warnings on `api/_serverHandler.cjs`; TS source directories excluded by `eslint.config.mjs`)
