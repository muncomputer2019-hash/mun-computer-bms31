# SANDBOX SOURCE INTEGRITY REPORT (`LOCAL` — `/app/applet`)

**Audit Mode:** Strict Read-Only Source Integrity Audit (Zero source, test, lock, config, or production edits)  
**Target Workspace:** `/app/applet` (AI Studio Sandbox Local Repository)  
**VCS State:** **NO `.git` directory exists in `/app/applet`** (`ls .git` -> `No such file or directory`). Therefore, standard `git diff` is unavailable in the sandbox; before/after verification was performed directly against `.backups/` timestamped snapshots (`78` backup files across `15` directories) and filesystem `mtime`/SHA-256 checksums.  
**Baseline Extraction Timestamp:** `2026-12-13 16:04:13 UTC`

---

## 1. Before/After Source Comparison (`diff -u` Stats Across `.backups/` & New Files)

### 1.1 Files Modified During 2026-12-13 Continuation (`SL-05` – `SL-08`) vs Earliest Available Backup

| File Path | Earliest → Latest `.backups/` Snapshot | Diff Summary (`Earliest Backup → Current`) | Current SHA-256 | Role / Checkpoint |
|---|---|---|---|---|
| `server/app.ts` | `20261209T090245Z` → `20261213T163500Z` (7 backups) | `+908 / -80` lines | `b0802e8d70ad3c5f6a5f9e041de4ed986bc657c1fa967f72f7b2e2857ec18b63` | Stages 1–7 operation coordinator, preSnap safety, post-commit finalization |
| `server/firestoreRepo.ts` | `20261209T090245Z` → `20261213T163500Z` (10 backups) | `+4470 / -657` lines | `2b3072750a9dc6843b065a8ff36910846ff81f9ad445ec1f0f4bbb11a33843da` | `SL-05`–`SL-08`: coordinator, leases, batch journals, M15 sync, special-type clone, `keepLease` |
| `server/erpRoutes.ts` | `20261210T054550Z` → `20261213T163500Z` (3 backups) | `+970 / -501` lines | `dcc681888098a64b148896b5d8f2bc5bd3395d54472f2386684fa3a1df241cd1` | `SL-05.5`: `commitRecordRevisionsAtomic` ordering & RAM rollback safety |
| `server/cscRoutes.ts` | `20261210T054550Z` → `20261213T163500Z` (2 backups) | `+74 / -32` lines | `900cc2268d8313150162ff5f52736c97de56e5d77c8d076d6edf0ca6630ebb54` | `SL-05.5`: core revision commit before rewards hook & RAM rollback guard |
| `server/finance/financeRoutes.ts` | `20261213T101305Z` → `20261213T150415Z` (2 backups) | `+698 / -252` lines | `27635217eb8141c7982fc56d9025dfdede65ebb1d8fd19b26e70c84ede12697a` | `SL-05.1`–`SL-05.4`: atomic finance revisions, unique refs, idempotency |
| `server/appointmentRoutes.ts` | `20261210T054550Z` → `20261213T101305Z` (2 backups) | `+987 / -274` lines | `22a3c0a5486095099262dde015d7d2daef38f8093c5a2b4f173eeeead91e021c` | `SL-05` coordinator-protected direct writes |
| `server/phase03Routes.ts` | `20261213T101305Z` → `20261213T104252Z` (2 backups) | `+361 / -63` lines | `1599e0e09a2c4b3619c406dfa68245742883975741a7389ab507a10a73206783` | `SL-05` idempotent mutations & coordinator wiring |
| `server/authRoutes.ts` | `20261209T090245Z` → `20261213T104252Z` (4 backups) | `+462 / -186` lines | `5859284cbdf0a8fbc095d0a377597e511393a773def1c65d67f337ac159089e8` | Auth/session hardening prior to `16:04` baseline freeze |
| `server/firebaseAdminDb.ts` | `20261209T090245Z` → `20261213T161000Z` (3 backups) | `+790 / -104` lines | `0c0c5e85f02e7e785bb849e1704bc6fbeb85a81c2862646bd1952c05dcce7e30` | Admin DB helpers & `SL-08` `fastCloneSnapshotValue` |
| `server/erpStore.ts` | `20261213T161000Z` (1 backup) | `+5 / -2` lines | `43341bbd4218f4852c8afeadb3f4374c5510328ead5c55a7610d0a1bb5adc4cf` | `SL-08`: `fastCloneSnapshotValue` adoption |
| `server/cscStore.ts` | `20261213T161000Z` (1 backup) | `+3 / -2` lines | `3f67ff4bcb1936ac6e69cd841601530d4540f1664603aab02de17ce17c952ed4` | `SL-08`: `fastCloneSnapshotValue` adoption |
| `server/operationSafety.ts` | `20261213T153000Z` (1 backup; originally new on `2026-12-13`) | `+2 / -0` lines (vs `153000Z` backup) | `28821a3910f94d5331c4389edb8273b4297bd59682484e8b0f27fa33ff6ebc0d` | `OperationExecutionContext`, `classifyOperationFailureState`, redaction |
| `server/backup/backupMetadataStore.ts` | `20261213T104252Z` (1 backup) | `+4 / -0` lines | `c98b4507bd6b3742e7b3e79e25958c70155c24c18e8201af944b3fd7ff90b232` | Backup metadata updates |
| `server/phase08/phase08Store.ts` | `20261210T054550Z` → `20261213T104252Z` (2 backups) | `+2 / -5` lines | `d7b03a5a11913286ae15ce54573e1bfc21e3d145a439d99c01ed51263ca72721` | Phase 08 store updates |
| `frontend/services/securityApi.ts` | `20261213T131104Z` → `20261213T132912Z` (2 backups) | `+132 / -42` lines | `8da6ae7c4d954c508a774b14424ffa4c9f231128a780f0b22bd30838f922f2bc` | Security API idempotency/retry alignment |
| `tests/*` (modified backed-up suites) | `20261208`–`20261213T163500Z` | See `TEST_FAILURE_AND_COVERAGE_LEDGER.md` | Verified | Updated assertions/mocks in `sl05_2`, `sl05_4`, `sl004`, `sl04`, `phase2_auth_and_sync`, `firebase_storage_permanent_repair`, `master_audit`, `sl003`, `security`, `step5`, `totp` |

### 1.2 Earlier Non-Continuation Backed-Up Files (`2026-12-08` – `2026-12-10`, Untouched in `2026-12-13` Continuation)

- `frontend/pages/LoginPage.tsx` (`+83 / -11` vs `20261208T141530Z`; `20261210T054550Z` backup reflects 4-layer TOTP UI work on Dec 10; `mtime` untouched since extraction `16:04:13 UTC`) — **LOCKED by `docs/LOGIN-DESIGN-LOCK.md`**.
- `frontend/services/customerPhotoStorage.ts` (`+158 / -13` vs `20261208T141530Z`), `frontend/services/firebase.ts` (`+1509 / -1` vs `20261208T141530Z`), `server/captchaCrypto.ts` (`+25 / -14`), `server/crypto.ts` (`+156 / -27`), `server/securityStore.ts` (`+145 / -31`).
- Identical to their latest backup (zero net diff): `server/vercelHandler.ts`, `tests/phase08.test.ts`, `tests/phase2_phase3_sl15_30_remediation.test.ts`, `tests/sl01_20_hardening.test.ts`, `tests/testAuthHelper.ts`.

### 1.3 Newly Created Files (No Prior Pre-Edit File Existed)

| File Path | SHA-256 | Created Phase |
|---|---|---|
| `server/snapshotClone.ts` | `f711ab86df99b8a5b6d4eb4ace937a838c1bb0d25fa6d94a6e9c0ba00e10b52f` | Step 4 (`SL-08`) |
| `server/operationSafety.ts` *(created earlier on 2026-12-13, later edited with `153000Z` backup)* | `28821a3910f94d5331c4389edb8273b4297bd59682484e8b0f27fa33ff6ebc0d` | `SL-05.2`/`SL-05.3` |
| `tests/sl05_1_finance_domain_mapping.test.ts` | `45be46118558d8b1d33206150ddca7f543ab5046d997ef7f126f9fd912923cba` | `SL-05.1` |
| `tests/sl05_2_commit_result_safety.test.ts` *(backed up on edit `150415Z`)* | `d9116047648641320f7808c7b7e9a8486f06cda61d7b0831bbd0c6f3b3b3c89a` | `SL-05.2` |
| `tests/sl05_3_coordinator_recovery.test.ts` | `5248a10a9bf48a47bdee83dd348ec9bb306241e2c610ee652f7e33fcf23e58ed` | `SL-05.3` |
| `tests/sl05_4_idempotency_hardening.test.ts` *(backed up on edit `150415Z`)* | `7f12345deba8a1b26d9c6f762c20279b11923433ddd4c4f9f6232bf6b46d9e3f` | `SL-05.4` |
| `tests/sl05_6_cross_domain_and_direct_write_regression.test.ts` | `9384e2f43e2c80aa2b2cefa45c59c79eff7fbd05390d6149c7772b8b042332c0` | `SL-05.6` |
| `tests/sl06_journal_and_lease_hardening.test.ts` | `b2ed5b3514995baa09aa4a4fce35f167b749a7af688bb9926b0ffcd32b6b65a6` | `SL-06` |
| `tests/sl08_snapshot_special_types.test.ts` | `28394ae98503d2c4f17c9eeb8bd95ad45e3ea9fdf19778f153785c9b7299349e` | `SL-08` |
| `MUN_COMPUTER_CONTINUATION_FINAL_REPORT.md` | `70fecd3b2a663bfddc64000f3fd0e00a90cd28998b9c1106b2809fe4b8e9419a` | Step 7 |

---

## 2. Generated Files, Compiled Bundles & Source Consistency Check

| Artifact Path | Build Status & Mtime (`UTC`) | Source Parity Assessment |
|---|---|---|
| `dist/` (`assets/*`, `index.html`, `manifest.json`, `robots.txt`, `sitemap.xml`, `version.json`) | `2026-12-13 16:46` (`npm run build` after Step 5) | **CONSISTENT** — Built from final `frontend/`, `src/`, `server/`, `shared/` after last code edit (`16:31:41 UTC`). |
| `dist/server.cjs` (`2,788,702` bytes; SHA-256 `e8368916b905f53a4733bf9f034d632e329c5f62361e56b98ffb03265df2b592`) | `2026-12-13 16:46:56.504` | **CONSISTENT** — Generated from `server.ts` after all `server/*.ts` edits (`16:31:41`). Must NOT be copied to Windows source repo (rebuild target on Windows/CI). |
| `api/_serverHandler.cjs` (`4,370,946` bytes; SHA-256 `61831111d9c165208cc015137a9d881f4393a8ca8034b71e092726e281f742aa`) | `2026-12-13 16:46:56.329` | **CONSISTENT** — Generated by `scripts/build-api.mjs` from `server/vercelHandler.ts`; smoke check passed. Do NOT sync `.cjs` build artifact across repos as source; regenerate cleanly on target. |
| `api/index.js` (`1,097` bytes; SHA-256 `701edb35a86c0423002ca7177257b842b1f9d7b9037958d8c776dfe30fe7bdbb`) | `2026-12-13 16:04` | **CONSISTENT** — Tracked thin ESM wrapper dynamically loading `./_serverHandler.cjs`. |
| `bun.lock` vs `.github/workflows/ci-cd-qa.yml` & `tests/sl01_05_wave1_remediation.test.ts:157` | Inconsistent lockfile | **INCONSISTENT (Pre-Existing)** — Sandbox contains `bun.lock` with NO `package-lock.json`, whereas CI runs `npm ci` and `sl01_05_wave1_remediation.test.ts` asserts `package-lock.json` exists. |
| `eslint.config.mjs` | Excludes TS codebases | **INCONSISTENT WITH FULL CODE LINT EXPECTATION** — See Section 3 below. |

---

## 3. ESLint Configuration Audit (`eslint.config.mjs`)

`eslint.config.mjs` (lines 1–9) configures only:
```js
import firebaseRulesPlugin from '@firebase/eslint-plugin-security-rules';

export default [
  {
    ignores: ['dist/**/*', 'node_modules/**/*', 'frontend/**/*', 'server/**/*', 'src/**/*', 'tests/**/*'],
  },
  firebaseRulesPlugin.configs['flat/recommended'],
];
```
- **Why excluded:** The project's `npm run lint` script runs `tsc --noEmit` for TypeScript checking, and ESLint was configured exclusively to validate `firestore.rules` via `@firebase/eslint-plugin-security-rules`, explicitly adding `frontend/**/*`, `server/**/*`, `src/**/*`, `tests/**/*`, `dist/**/*`, and `node_modules/**/*` to `ignores`.
- **Code NOT covered by ESLint (`npx eslint .`):**
  - `frontend/**/*` (all React/TypeScript UI pages, services, components)
  - `server/**/*` (all Express routes, Firestore persistence, crypto, auth, coordinator)
  - `src/**/*` (entry point & CSS)
  - `tests/**/*` (all 70 TypeScript test files)
  - `shared/**/*` & root TS files (`server.ts`, `vite.config.ts`) lack TypeScript ESLint rules (`@typescript-eslint` is not installed).
  - Instead, `npx eslint .` linted `firestore.rules` and `api/_serverHandler.cjs` (yielding 0 errors, 5 unused `eslint-disable` directive warnings inside bundled `api/_serverHandler.cjs`).

---

## 4. Backup Completeness & Integrity Verification

1. **Missing Originals Check:** All `78` files across `.backups/` correspond to existing paths in `/app/applet` (`0` orphaned backups missing originals).
2. **Step 4 & Step 5 Post-Baseline Modifications (`> 2026-12-13 16:04:14 UTC`):**
   - `find server frontend tests shared scripts -type f` confirmed **13** files with timestamps newer than `16:04:13 UTC`:
     - **Modified existing files (8 unique files, 100% backed up in `.backups/20261213T161000Z/` & `163500Z/`):** `server/cscStore.ts`, `server/erpStore.ts`, `server/firebaseAdminDb.ts`, `server/firestoreRepo.ts`, `server/app.ts`, `server/cscRoutes.ts`, `server/erpRoutes.ts`, `tests/sl004_persistence_integrity.test.ts`, `tests/sl04_hydration_snapshot_perf.test.ts`, `tests/phase2_auth_and_sync.test.ts`, `tests/firebase_storage_permanent_repair.test.ts`.
     - **Newly created files (2 files):** `server/snapshotClone.ts` and `tests/sl08_snapshot_special_types.test.ts`.
3. **Pre-`16:04:13` Continuation Evidence Caveat (Transparent Disclosure):**
   - Because `/app/applet` has no `.git` history and all pre-existing files extracted at `16:04:13 UTC` carry uniform extraction mtimes, `operationSafety.ts` (originally new on `2026-12-13`) and new `sl05_*`/`sl06_*` test files have backups only for *subsequent* edits (`20261213T150415Z`, `153000Z`), not pre-creation state (expected for newly created files).
   - Several files edited prior to `16:04:13 UTC` (`server/authRoutes.ts`, `server/appointmentRoutes.ts`, `server/finance/financeRoutes.ts`, `server/phase03Routes.ts`, `server/phase08/phase08Store.ts`, `server/backup/backupMetadataStore.ts`, `frontend/services/securityApi.ts`) have valid pre-edit backups in `.backups/20261213T101305Z`–`150415Z`, **except** no inline diff check guarantees whether minor intermediate edits occurred *after* `15:30:00Z` and *before* `16:04:13Z` without adding an additional timestamp folder—specifically, **zero** files outside `.backups/` were left unbacked during Steps 4–5 (`16:07–16:32 UTC`), and **all** source/test changes relative to the Windows reference repo MUST be verified via `Compare-Object` / `Get-FileHash` on Windows before syncing.
   - `server/vercelHandler.ts`, `tests/phase08.test.ts`, `tests/phase2_phase3_sl15_30_remediation.test.ts`, `tests/sl01_20_hardening.test.ts`, and `tests/testAuthHelper.ts` match their `.backups/` copies byte-for-byte.
