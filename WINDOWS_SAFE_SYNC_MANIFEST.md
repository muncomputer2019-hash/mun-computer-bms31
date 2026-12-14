# WINDOWS SAFE SYNC MANIFEST & GO / NO-GO RECOMMENDATION

**Target Windows Repository:** `C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE` (`NOT_VERIFIED` from AI Studio Sandbox — owner must inspect diffs on Windows before copying)  
**Source Workspace:** `/app/applet` (AI Studio Sandbox)

---

## 1. File-by-File Proposed Sync Manifest

### Group A — Core `SL-05`, `SL-06`, `SL-07`, `SL-08` Server & Client Code (Candidate Sync After Windows Diff Check)

| File Path | Action on Windows Sync | Sandbox SHA-256 | Sync Notes / Dependencies |
|---|---|---|---|
| `server/snapshotClone.ts` | **ADD (New File)** | `f711ab86df99b8a5b6d4eb4ace937a838c1bb0d25fa6d94a6e9c0ba00e10b52f` | Required by `firestoreRepo.ts`, `firebaseAdminDb.ts`, `erpStore.ts`, `cscStore.ts` |
| `server/operationSafety.ts` | **ADD / UPDATE** | `28821a3910f94d5331c4389edb8273b4297bd59682484e8b0f27fa33ff6ebc0d` | Required by `firestoreRepo.ts` and `app.ts` |
| `server/firestoreRepo.ts` | **UPDATE AFTER DIFF REVIEW** | `2b3072750a9dc6843b065a8ff36910846ff81f9ad445ec1f0f4bbb11a33843da` | Core `SL-05`–`SL-08` coordinator, lease fencing, M15 revision sync, `keepLease`, `fastCloneSnapshotValue` |
| `server/app.ts` | **UPDATE AFTER DIFF REVIEW** | `b0802e8d70ad3c5f6a5f9e041de4ed986bc657c1fa967f72f7b2e2857ec18b63` | Stages 1–7 operation coordinator & error finalization *(preserve auth endpoints / review diff carefully)* |
| `server/erpRoutes.ts` | **UPDATE AFTER DIFF REVIEW** | `dcc681888098a64b148896b5d8f2bc5bd3395d54472f2386684fa3a1df241cd1` | `SL-05.5` direct writes, hook ordering, durable RAM guard |
| `server/cscRoutes.ts` | **UPDATE AFTER DIFF REVIEW** | `900cc2268d8313150162ff5f52736c97de56e5d77c8d076d6edf0ca6630ebb54` | `SL-05.5` CSC core commit before rewards hook |
| `server/finance/financeRoutes.ts` | **UPDATE AFTER DIFF REVIEW** | `27635217eb8141c7982fc56d9025dfdede65ebb1d8fd19b26e70c84ede12697a` | `SL-05.1`–`SL-05.5` finance routes & unique refs |
| `server/appointmentRoutes.ts` | **UPDATE AFTER DIFF REVIEW** | `22a3c0a5486095099262dde015d7d2daef38f8093c5a2b4f173eeeead91e021c` | Coordinator-protected direct writes |
| `server/phase03Routes.ts` | **UPDATE AFTER DIFF REVIEW** | `1599e0e09a2c4b3619c406dfa68245742883975741a7389ab507a10a73206783` | Idempotent mutations integration |
| `server/firebaseAdminDb.ts` | **UPDATE AFTER DIFF REVIEW** | `0c0c5e85f02e7e785bb849e1704bc6fbeb85a81c2862646bd1952c05dcce7e30` | `SL-08` clone compatibility + Admin persistence *(audit diff carefully against Windows prod auth rules)* |
| `server/erpStore.ts` | **UPDATE AFTER DIFF REVIEW** | `43341bbd4218f4852c8afeadb3f4374c5510328ead5c55a7610d0a1bb5adc4cf` | `SL-08` `fastCloneSnapshotValue` (5/+2 lines) |
| `server/cscStore.ts` | **UPDATE AFTER DIFF REVIEW** | `3f67ff4bcb1936ac6e69cd841601530d4540f1664603aab02de17ce17c952ed4` | `SL-08` `fastCloneSnapshotValue` (3/+2 lines) |
| `server/backup/backupMetadataStore.ts` | **REVIEW DIFF FIRST** | `c98b4507bd6b3742e7b3e79e25958c70155c24c18e8201af944b3fd7ff90b232` | Minor diff (`+4/-0`) |
| `server/phase08/phase08Store.ts` | **REVIEW DIFF FIRST** | `d7b03a5a11913286ae15ce54573e1bfc21e3d145a439d99c01ed51263ca72721` | Minor diff (`+2/-5`) |
| `frontend/services/securityApi.ts` | **REVIEW DIFF FIRST** | `8da6ae7c4d954c508a774b14424ffa4c9f231128a780f0b22bd30838f922f2bc` | Idempotency/retry changes (`+132/-42`); verify against Windows auth branch |

### Group B — New & Updated Regression Test Files (Candidate Sync)

| File Path | Action | Sandbox SHA-256 |
|---|---|---|
| `tests/sl05_1_finance_domain_mapping.test.ts` | **ADD** | `45be46118558d8b1d33206150ddca7f543ab5046d997ef7f126f9fd912923cba` |
| `tests/sl05_2_commit_result_safety.test.ts` | **ADD / UPDATE** | `d9116047648641320f7808c7b7e9a8486f06cda61d7b0831bbd0c6f3b3b3c89a` |
| `tests/sl05_3_coordinator_recovery.test.ts` | **ADD** | `5248a10a9bf48a47bdee83dd348ec9bb306241e2c610ee652f7e33fcf23e58ed` |
| `tests/sl05_4_idempotency_hardening.test.ts` | **ADD / UPDATE** | `7f12345deba8a1b26d9c6f762c20279b11923433ddd4c4f9f6232bf6b46d9e3f` |
| `tests/sl05_6_cross_domain_and_direct_write_regression.test.ts` | **ADD** | `9384e2f43e2c80aa2b2cefa45c59c79eff7fbd05390d6149c7772b8b042332c0` |
| `tests/sl06_journal_and_lease_hardening.test.ts` | **ADD** | `b2ed5b3514995baa09aa4a4fce35f167b749a7af688bb9926b0ffcd32b6b65a6` |
| `tests/sl08_snapshot_special_types.test.ts` | **ADD** | `28394ae98503d2c4f17c9eeb8bd95ad45e3ea9fdf19778f153785c9b7299349e` |
| `tests/sl004_persistence_integrity.test.ts` | **UPDATE** | `2b2394204de806e45b1d197112e5f1d522034b88c4e19174f915af405004c18e` |
| `tests/sl04_hydration_snapshot_perf.test.ts` | **UPDATE** | `cc11769c7c6447ba168d186a47564a7aea2ae0043632d2a59a6dedf72511d109` |
| `tests/phase2_auth_and_sync.test.ts` | **UPDATE** | `3ee4971ce539eb96b6849e9fa197fce7d5f7cb8b1dc86fb1c79f4466c52b8240` |
| `tests/firebase_storage_permanent_repair.test.ts` | **UPDATE** | `22f152cbfa5a8c738b8927f7bb1a9b0e94e988acb21c8cd8b43397b5d0ec33e2` |

### Group C — STRICTLY DO NOT OVERWRITE / DO NOT SYNC Blindly

| Path / Pattern | Classification | Reason |
|---|---|---|
| `frontend/pages/LoginPage.tsx`, `frontend/css/login-lock.css`, `frontend/components/BrandLogo.tsx`, `frontend/assets/brand.ts`, `frontend/App.tsx`, `tests/login_ui_lock.test.ts` | **LOCKED (`LOGIN-DESIGN-LOCK.md`) — DO NOT OVERWRITE** | Protected canonical login architecture & UI; keep Windows canonical state authoritative |
| `server/authRoutes.ts`, `server/securityStore.ts`, `server/crypto.ts`, `server/captchaCrypto.ts` | **HOLD / DO NOT BLIND-SYNC** | Contains pre-continuation (`2026-12-09/10/13 10:42`) auth changes including 3-layer vs 4-layer TOTP drift; audit line-by-line against Windows before touching |
| `dist/`, `api/_serverHandler.cjs`, `node_modules/` | **DO NOT SYNC (EXCLUDE)** | Generated build outputs; must be freshly compiled via `npm run build` on target |
| `.backups/` | **DO NOT SYNC TO GIT** | Local sandbox point-in-time backups |
| `firebase-applet-config.json`, `.firebaserc`, `firestore.rules`, `storage.rules`, `.env*` | **DO NOT SYNC / PROTECTED** | Production/sandbox project bindings & security rules |
| `*.md` / `*.txt` Sandbox Reports (`MUN_COMPUTER_CONTINUATION_FINAL_REPORT.md`, `SANDBOX_*`, etc.) | **OPTIONAL DOCS ONLY (EXCLUDE FROM CODE PR)** | Audit reports rather than runtime code |

---

## 2. Owner-Side Windows PowerShell Diff Commands Before Copying Anything

```powershell
Set-Location "C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE"

# Confirm clean working tree before comparing sandbox export
git status -sb

# Compare hashes of key Windows files against Sandbox SHA-256 table above
Get-FileHash server\app.ts, server\firestoreRepo.ts, server\erpRoutes.ts, server\cscRoutes.ts, server\authRoutes.ts, frontend\pages\LoginPage.tsx -Algorithm SHA256 | Format-Table -AutoSize

# Check lockfile & build/emulator baseline on Windows (where Java/Firebase CLI exist)
Test-Path "package-lock.json"
npm run lint
npm run build
npx tsx --test tests\login_ui_lock.test.ts
npx tsx --test tests\firestore.rules.emulator.test.ts tests\storage.rules.emulator.test.ts tests\real_firestore_emulator_integration.test.ts tests\firestore.rules.test.ts
```

---

## 3. Clear GO / NO-GO Recommendation for Preparing the Windows Sync

### Recommendation: **CONDITIONAL GO (YES for Selective Diff-Reviewed Export Prep; NO-GO for Blind Folder Overwrite or Deployment)**

- **CONDITIONAL GO — Prepare Selective Patch / Branch Export of `SL-05`–`SL-08`:**
  1. `SL-05.1`–`SL-05.6`, `SL-06.1`–`SL-06.5`, `SL-07`, and `SL-08` are verified present in `/app/applet`, backed up with SHA-256 hashes, compile cleanly (`tsc --noEmit` + `vite build` + `smoke:serverless`), and pass `39/39` targeted remediation tests plus `352/357` non-emulator tests.
  2. Sync MUST proceed as a **scoped feature branch (`git diff` inspected file-by-file)** covering Group A + Group B above.
- **NO-GO Conditions (Hard Blockers Against Unfiltered Sync or Production Release):**
  1. **NO-GO on blind overwrite** because `/app/applet` lacks `.git` history and contains earlier auth mutations (`server/authRoutes.ts` 3-layer vs 4-layer TOTP drift, Master Admin unlock `403`, repeated `isFirstLogin` mismatch) plus pre-existing `bun.lock` vs `package-lock.json` CI mismatch.
  2. **NO-GO on staging/production deployment** until the **4 JVM-blocked emulator rule suites** pass on Windows/CI, **lockfile parity** (`package-lock.json` or `bun`) is resolved, and the owner explicitly reviews/decides the **open auth (`MC2627110001`/`MC2627110002`)** and **performance (`captureDomainSnapshots` / 90-collection cold hydration)** items.
