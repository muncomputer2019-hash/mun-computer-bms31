# TEST CONTRADICTION & VERIFICATION AUDIT (Section E)

**Audit Mode:** STRICT READ-ONLY FORENSIC AUDIT  
**Repository:** `/app/applet`  
**Verification Policy:** Zero blind `npm test`; zero live database writes; zero emulator tests executed without an emulator. Every command below was executed locally in isolation or explicitly marked `NOT RUN`.

---

## 1. Curated Test Execution Ledger (Section E)

| # | Command / Test File | Result | Observed Counts | Reproducibility | Exact Reason / Notes |
|---|---|---|---|---|---|
| 1 | `npm run lint` (`tsc --noEmit`) | **PASS** | `0` errors (`exit 0`) | Deterministic | Full TypeScript compilation across frontend, server, shared, and tests. Note: `eslint.config.mjs` ignores `frontend/`, `server/`, `src/`, `tests/`. |
| 2 | `npx tsx --test tests/login_ui_lock.test.ts` | **PASS** | `3/3` pass | Deterministic | Verifies locked LoginPage layout/tokens/copy/endpoints & `docs/LOGIN-DESIGN-LOCK.md` compliance. *(Does not verify `App.tsx` SHA-256 checksum.)* |
| 3 | `npx tsx --test tests/auth_admin_repair.test.ts` | **PASS** | `3/3` pass | Deterministic | Isolated local HTTP + `SecurityStore` verification of `MC2627110001` 4-layer auth, lockout, & Master Admin `ACTIVE` unlock. |
| 4 | `npx tsx --test tests/auth_manager_repair.test.ts` | **PASS** | `4/4` pass | Deterministic | Isolated HTTP + in-memory MockFirestore for `MC2627110002` 4-layer auth & wrong-ID `MC2627120001` rejection. |
| 5 | `npx tsx --test tests/auth_first_login_persistence_repair.test.ts` | **PASS** | `3/3` pass | Deterministic | Isolated HTTP + MockFirestore verification of Admin/Manager first-login password persistence across restarts. |
| 6 | `npx tsx --test tests/totp_persistence_multi_instance.test.ts` | **PASS** | `6/6` pass | Deterministic | Isolated multi-instance TOTP persistence, key rotation, replay & outage fail-closed tests. |
| 7 | `npx tsx --test tests/persistence_password.test.ts` | **FAIL** | `2 pass / 2 fail` | Deterministic | **FAIL** at `:217` (`:471` & `:758`): `AssertionError: Expected TOTP secret for MC2627120001` caused by `STAFF` Layer-4 TOTP bypass (`authRoutes.ts:1447`). |
| 8 | `npx tsx --test tests/sl01_20_hardening.test.ts` | **PASS** | `4/4` pass | Deterministic | **Contradictory:** Passes (`:275–360`) because it asserts disabled 3-device quota (`Trusted-without-limit` auto-trust). |
| 9 | `npx tsx --test tests/phase2_auth_and_sync.test.ts` | **PASS** | `8/8` pass | Deterministic | Passes with isolated helper assumptions (`testAuthHelper.ts` masking `STAFF` SMS-only login & device trust assumptions). |
| 10 | `npx tsx --test tests/sl01_05_wave1_remediation.test.ts` | **FAIL** | `5 pass / 1 fail` | Deterministic | **FAIL** subtest 2 (`SL-02 & SL-03` `:157`): asserts `package-lock.json` exists and `bun.lock` is removed; workspace has `bun.lock` only. |
| 11 | `npx tsx --test tests/client_auth.test.ts` | **PASS** | `4/4` pass | Deterministic | Verifies deprecated client auth helpers stay fail-closed (`410`). |
| 12 | `npx tsx --test tests/save_perf_01.test.ts` | **PASS** | `6/6` pass | Deterministic | MockFirestore HTTP verification of Base64 photo preservation, idempotency, timeout `COMMIT_STATUS_UNCERTAIN`, & recovery. |
| 13 | `npx tsx --test tests/perf02_app_performance.test.ts` | **PASS** | `3/3` pass | Deterministic | Verifies compact customer pagination & Customer 360 full-profile retrieval locally. |
| 14 | `npx tsx --test tests/perf03_optimization_regression.test.ts` | **PASS** | `3/3` pass | Deterministic | Verifies pre-indexed report/finance/appointment math parity & `SharedResourceHub` coalescing. |
| 15 | `npx tsx --test tests/sl05_2_commit_result_safety.test.ts` | **PASS** | `8/8` pass | Deterministic | Verifies staged commit result classification & non-rollback over uncertain/committed writes. |
| 16 | `npx tsx --test tests/sl05_3_coordinator_recovery.test.ts` | **PASS** | `8/8` pass | Deterministic | Verifies cross-domain coordinator state machine & cold-start crash recovery. |
| 17 | `npx tsx --test tests/sl05_4_idempotency_hardening.test.ts` | **PASS** | `6/6` pass | Deterministic | Verifies idempotency key claim, conflict 409, payload mismatch 409, & replay headers. |
| 18 | `npx tsx --test tests/sl05_6_cross_domain_and_direct_write_regression.test.ts` | **PASS** | `8/8` pass | Deterministic | Verifies causal domain ordering & coordinator-fenced direct writes. |
| 19 | `npx tsx --test tests/sl06_journal_and_lease_hardening.test.ts` | **PASS** | `4/4` pass | Deterministic | Verifies multi-batch journal lease fencing & chunk verification. |
| 20 | `npx tsx --test tests/sl02b_journal_recovery.test.ts` | **PASS** | `8/8` pass | Deterministic | Verifies interrupted batch journal rollback & conflict handling. |
| 21 | `npx tsx --test tests/firebase_backup.test.ts` | **PASS** | `5/5` pass | Deterministic | Verifies backup orchestrator, SSRF allowlist, OIDC checks, & Master Admin config RBAC. |
| 22 | `npx tsx --test tests/phase12_backup_restore.test.ts` | **PASS** | `5/5` pass | Deterministic | Verifies encrypted backup, pre-restore safety snapshot, & atomic restore rollback. |
| 23 | `npx tsx --test tests/phase12_data_integrity.test.ts` | **PASS** | `7/7` pass | Deterministic | Verifies sequence, referral, consent, & financial integrity invariants in mock store. |
| 24 | `npx tsx --test tests/firebase_storage_permanent_repair.test.ts` | **PASS** | `1/1` pass | Deterministic | Verifies private Admin Storage proxy/upload & `503 STORAGE_NOT_ENABLED` fail-closed behavior. |
| 25 | `npx tsx --test tests/sl007_da_p0_02_session_fail_closed.test.ts` | **PASS** | `1/1` pass | Deterministic | Verifies `verifyActiveSessionInFirebase` fails closed (`401`/`503`) on missing doc or Firestore error. |
| 26 | `npx tsx --test tests/security.test.ts` | **PASS** | `20/20` pass | Deterministic | Core security store & RBAC unit/HTTP suite. |
| 27 | `npx tsx --test tests/finance.test.ts` | **PASS** | `1/1` pass | Deterministic | Finance GL double-entry, period locks, & financial statements verification. |
| 28 | `npx tsx --test tests/erp.test.ts` | **PASS** | `16/16` pass | Deterministic | Core ERP customer, application, workflow, payment, & notification tests. |
| 29 | `npx tsx --test tests/reports.test.ts` | **PASS** | `1/1` pass | Deterministic | BI reporting engine, export, & schedule verification. |
| 30 | `npx tsx --test tests/csc.test.ts` | **PASS** | `7/7` pass | Deterministic | CSC orders, PVC slabs, & grievances (does not assert unauthenticated `/workspace` block). |
| 31 | `npx tsx --test tests/sl04_hydration_snapshot_perf.test.ts` | **PASS** | `6/6` pass | Deterministic | Snapshot clone, hydration, & cache key consistency tests. |
| 32 | `tests/real_firestore_emulator_integration.test.ts` | **NOT RUN** | *(Prior batch `# SKIP`)* | N/A in sandbox | Requires live `FIRESTORE_EMULATOR_HOST` (Firestore Emulator unavailable in sandbox); enforces conflicting 3-device quota & `STAFF` Layer-4 TOTP contract. |
| 33 | `tests/firestore.rules.emulator.test.ts` | **NOT RUN** | — | N/A in sandbox | Requires `firebase emulators:exec --only firestore`. |
| 34 | `tests/storage.rules.emulator.test.ts` | **NOT RUN** | — | N/A in sandbox | Requires Firebase Storage + Firestore Emulators. |
| 35 | `tests/firestore.rules.test.ts` | **NOT RUN** | — | N/A in sandbox | Requires Firestore Emulator **and** evaluates archived `docs/MUN_FINAL_ROLE_BASED_FIRESTORE_RULES.rules` rather than root `firestore.rules`. |
| 36 | `tests/playwright_chromium_sl24_sl29.mjs` | **NOT RUN** | — | N/A in sandbox | Requires running full browser + Chromium target (`NOT_TESTED` headless). |
| 37 | Other secondary tests (`fast2sms`, `firebase_admin_connection`, `phase03`, `phase08`, `phase09`, `appointments`, `customer_crm_sync`, `sl002`–`sl008`, `step5_*`, etc.) | **NOT RUN** | — | Deferred in curated read-only run | Not re-run in this audit pass; any prior report passes are unverified in this session until re-run cleanly. |

---

## 2. Detailed Test Contradiction Findings

### `FINDING-TEST-01` — Three-Way Contradiction on Global 3-Device Quota (`sl01_20_hardening` vs `phase2_auth_and_sync` vs `real_firestore_emulator_integration`)
- **Finding ID:** `FINDING-TEST-01`
- **Severity:** `CRITICAL`
- **Exact File Path & Line Numbers:** `tests/sl01_20_hardening.test.ts:275–360`; `tests/phase2_auth_and_sync.test.ts:850–980`; `tests/real_firestore_emulator_integration.test.ts:500–655`; `server/phase08/phase08Store.ts:606–652`
- **Actual Code Behavior:**
  - `sl01_20_hardening.test.ts` **passes** (`4/4`) because its assertions explicitly validate the disabled quota (`status === 'TRUSTED'` and `quotaExceeded === false` even beyond 3 devices).
  - `real_firestore_emulator_integration.test.ts` expects the **opposite contract** (4th global device across Admin + Manager + Staff blocked as `PENDING_VERIFICATION` / `403` until Master Admin approves), and silently `# SKIP`s in CI/sandbox whenever `FIRESTORE_EMULATOR_HOST` is unset!
  - `phase2_auth_and_sync.test.ts` passes by testing narrower scenarios via `testAuthHelper.ts`.
- **Reproducible Evidence:** Inspected all 3 test files + `phase08Store.ts:606–652`; ran `sl01_20_hardening` (`4/4 PASS`) & `phase2_auth_and_sync` (`8/8 PASS`), while `real_firestore_emulator_integration` skipped.
- **Root Cause:** Test `sl01_20_hardening.test.ts` was modified to match a temporary security-weakening bypass instead of fixing the quota bug, leaving contradictory specifications across test suites and hiding the broken quota behind `# SKIP` in emulator-only tests.
- **Impact:** False-positive `PASS` in `npm test` (`sl01_20_hardening`) conceals complete loss of the 3-device security limit in Production.
- **Required Safe Repair:** Restore authoritative global 3-device quota (`ADMIN + MANAGER + STAFF = 3`) in `phase08Store.ts` + Firestore transaction, update `sl01_20_hardening.test.ts` (with owner approval) to assert strict 4th-device block, and add a non-emulator MockFirestore integration test so it runs in every CI/sandbox run.
- **Regression Test Required:** Combined 3-device quota test failing if `>3` devices receive `TRUSTED` without Admin approval.
- **Status:** `CONFIRMED_CURRENT`

---

### `FINDING-TEST-02` — `STAFF` Layer-4 TOTP Contradiction & Helper Masking (`persistence_password` vs `testAuthHelper`)
- **Finding ID:** `FINDING-TEST-02`
- **Severity:** `CRITICAL`
- **Exact File Path & Line Numbers:** `tests/persistence_password.test.ts:217, 471, 758`; `tests/testAuthHelper.ts:239–242`; `server/authRoutes.ts:1447–1448`
- **Actual Code Behavior:** `testAuthHelper.ts:239–242` (`performFourLayerLogin`) accepts immediate SMS-only completion when `/api/auth/verify-sms-otp` returns `session` instead of `nextStep: 'TOTP'`. Consequently, every test using `performFourLayerLogin` for `STAFF` (`sl01_05_wave1_remediation`, `phase2_auth_and_sync`, `sl01_20_hardening`, etc.) reports false-positive **PASS** on 4-layer auth! Only `persistence_password.test.ts:217` strictly checks for a real TOTP secret for `MC2627120001` (`STAFF`), failing `2/4` as a result.
- **Reproducible Evidence:** `npx tsx --test tests/persistence_password.test.ts` -> **2 PASS / 2 FAIL** (`exit 1`).
- **Root Cause:** Defensive fallback branch inside `testAuthHelper.ts:239–242` masks `STAFF` Layer-4 TOTP omission in `authRoutes.ts:1447`.
- **Impact:** False sense of 4-layer auth coverage across almost the entire test suite while `STAFF` TOTP is actually bypassed.
- **Required Safe Repair:** Enforce Layer-4 TOTP for `STAFF` in `server/authRoutes.ts:1447` and remove silent SMS-only fallback in `testAuthHelper.ts:239–242` so any role skipping Layer-4 fails loudly.
- **Regression Test Required:** `tests/persistence_password.test.ts` passing `4/4` plus `testAuthHelper.ts` failing if `verify-sms-otp` ever emits `mun_session` pre-TOTP.
- **Status:** `CONFIRMED_CURRENT`

---

### `FINDING-TEST-03` — Lockfile Assertion Mismatch (`sl01_05_wave1_remediation.test.ts` Test 129)
- **Finding ID:** `FINDING-TEST-03`
- **Severity:** `MEDIUM`
- **Exact File Path & Line Numbers:** `tests/sl01_05_wave1_remediation.test.ts:157–158`; `/bun.lock` (present); `/package-lock.json` (absent)
- **Actual Code Behavior:** `SL-02 & SL-03` subtest fails (`5 PASS / 1 FAIL`) because lines `157–158` assert `package-lock.json` must exist and `bun.lock` must be deleted, whereas `/app/applet` contains `bun.lock` and no `package-lock.json`.
- **Reproducible Evidence:** `npx tsx --test tests/sl01_05_wave1_remediation.test.ts` -> **not ok 2 (`exit 1`)**; `ls -la package-lock.json bun.lock` confirmed `bun.lock` present (`178,147` bytes) and `package-lock.json` absent.
- **Root Cause:** CI/deploy lockfile standardization (`package-lock.json` + `.github/workflows/ci-cd-qa.yml` `npm ci`) diverges from sandbox container packaging (`bun.lock`).
- **Impact:** `npm test` fails unconditionally in current workspace regardless of application health; risk of dependency drift between local/CI/Vercel builds.
- **Required Safe Repair:** Owner decides authoritative package manager (`npm` with `package-lock.json` per CI/Vercel Node 22 pipeline vs `bun`), generates matching lockfile after approval, and keeps test & repo aligned.
- **Regression Test Required:** Re-run `tests/sl01_05_wave1_remediation.test.ts` once lockfile parity is resolved.
- **Status:** `ENVIRONMENT_MISMATCH`

---

### `FINDING-TEST-04` — False-Positive Security/Lint Confidence (`eslint.config.mjs` & `login_ui_lock.test.ts` vs `App.tsx`)
- **Finding ID:** `FINDING-TEST-04`
- **Severity:** `MEDIUM`
- **Exact File Path & Line Numbers:** `eslint.config.mjs:4–8`; `tests/login_ui_lock.test.ts:21–134`; `frontend/App.tsx`
- **Actual Code Behavior:**
  - `eslint.config.mjs` ignores `dist/`, `node_modules/`, **`frontend/`, `server/`, `src/`, `tests/`**, so running ESLint checks none of the TypeScript application code (while `npm run lint` runs `tsc --noEmit` only).
  - `tests/login_ui_lock.test.ts` passes (`3/3`) by checking UI strings/imports/CSS tokens, **but** does not detect SHA-256 changes to canonical mount point `frontend/App.tsx` (which changed during `PERF-03` from `6be3d579...` to `b34a779d...`).
  - `tests/csc.test.ts` passes (`7/7`) without testing unauthorized `EMPLOYEE`/`AUDITOR` calls to `GET /api/csc/workspace` (`FINDING-AUTH-05`).
- **Reproducible Evidence:** Inspected `eslint.config.mjs:1–9`, `tests/login_ui_lock.test.ts`, and `sha256sum frontend/App.tsx`.
- **Root Cause:** Narrow test & linter configurations create blind spots in security static analysis and file-hash lock validation.
- **Impact:** Critical authorization and hash-drift issues pass automated gates cleanly.
- **Required Safe Repair:** Add dedicated negative RBAC tests for CSC/ERP/Reports/Notifications, document `App.tsx` mount-point hashes alongside `LoginPage.tsx` in manifests, and configure TypeScript ESLint on `frontend/` + `server/`.
- **Regression Test Required:** Negative RBAC tests (`403`) + explicit mount-point SHA-256 verification.
- **Status:** `CONFIRMED_CURRENT`
