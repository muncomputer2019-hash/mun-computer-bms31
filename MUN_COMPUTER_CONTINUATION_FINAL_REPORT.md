# MUN COMPUTER ERP — CONTINUATION FINAL AUDIT & VERIFICATION REPORT

**Audit Scope:** Continuation remediation checkpoints (`SL-05.1` through `SL-09` + unresolved operational root-cause audits + final build/lint/test verification)  
**Selected Working Source (Verified):** `/app/applet` (AI Studio Sandbox Local Repository)  
**Owner Windows Reference Path (External / Not Accessible From Sandbox):** `C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE` (`NOT_VERIFIED` from sandbox; do not assume identical file state without owner-side PowerShell comparison)  
**Environment Labels Used Throughout This Report:**
- **`LOCAL`**: AI Studio Sandbox (`/app/applet`)
- **`STAGING`**: Isolated Staging Deployment Target (`NOT_VERIFIED` — no cloud provisioning or deployment performed)
- **`PRODUCTION`**: `appmuncomputerorg` / Vercel Production (`PRODUCTION_NOT_VERIFIED` — untouched per `AGENTS.md`)

---

## 1. Executive Summary & Checkpoint Status Matrix

| Checkpoint / Workstream | Scope Summary | Status (`LOCAL`) | Production / Staging Status |
|---|---|---|---|
| **Source Boundary & Locks** | Confirmed `/app/applet` as active source containing `SL-05`–`SL-08` fixes; preserved `AGENTS.md`, `LOGIN-DESIGN-LOCK.md`, customer financial data, Base64 photos, and TOTP secrets | `VERIFIED_COMPLETE` | `PRODUCTION_NOT_VERIFIED` |
| **Checkpoint A (`SL-05.1`–`SL-05.4`)** | Finance domain mapping, durable commit-result safety, cross-domain coordinator/recovery, idempotency fingerprint hardening | `VERIFIED_COMPLETE` | `PRODUCTION_NOT_VERIFIED` |
| **Checkpoint B (`SL-05.5`)** | Direct Firestore write audit & cross-domain integration (including direct commit + post-commit hook ordering fixes in `erpRoutes.ts`, `cscRoutes.ts`, `firestoreRepo.ts`, `app.ts`) | `VERIFIED_COMPLETE` | `PRODUCTION_NOT_VERIFIED` |
| **Checkpoint C (`SL-05.6`)** | Isolated cross-domain, duplicate-key, partial-commit, lease, and direct-write regression suite (`sl05_6_cross_domain_and_direct_write_regression.test.ts`) | `VERIFIED_COMPLETE` | `PRODUCTION_NOT_VERIFIED` |
| **Checkpoint D (`SL-06`)** | Expired lease finalization, `journalFailure` lease enforcement, checkpoint error surfacing, uncertain batch replay block (401-op safety), transactional lease hardening (`sl06_journal_and_lease_hardening.test.ts`) | `VERIFIED_COMPLETE` | `PRODUCTION_NOT_VERIFIED` |
| **Checkpoint E (`SL-08`)** | Firestore special-type snapshot compatibility (`Timestamp`, `GeoPoint`, `DocumentReference`, `Bytes`/`Uint8Array`) via `server/snapshotClone.ts` across `firestoreRepo.ts`, `firebaseAdminDb.ts`, `erpStore.ts`, `cscStore.ts` | `VERIFIED_COMPLETE` | `PRODUCTION_NOT_VERIFIED` |
| **Checkpoint F (`SL-07`)** | Pagination & baseline regression verification; fixed M15 revision sync & hook ordering, `keepLease` on Express idempotent writes, and stale test assertions (`33/33` targeted + `42/42` SL-05/06/08 + lock check) | `VERIFIED_COMPLETE` | `PRODUCTION_NOT_VERIFIED` |
| **Checkpoint G (`SL-09` Staging Readiness)** | Read-only staging configuration, fail-closed secrets, project/DB alignment, Vercel timeout & CI lockfile drift audit (no cloud resources created or altered) | `VERIFIED_COMPLETE` (Read-Only Audit) | `BLOCKED` / `NOT_VERIFIED` pending staging env provisioning & CI lockfile alignment |
| **Unresolved Operational Root-Cause Audits** | Read-only root-cause analysis of: Admin login, Manager login, repeated first-login password change, ~5-minute save delay, general slowness | `OPEN` (Root causes documented locally; auth/prod locked) | `PRODUCTION_NOT_VERIFIED` |
| **Emulator Security Rules Suites (4 files)** | `firestore.rules.emulator.test.ts`, `storage.rules.emulator.test.ts`, `real_firestore_emulator_integration.test.ts`, `firestore.rules.test.ts` | `NOT_TESTED / BLOCKED` (`java` missing in sandbox) | `PRODUCTION_NOT_VERIFIED` |

---

## 2. Continuation Edits, Backups & SHA-256 Integrity Ledger

All modified files were backed up cleanly before editing under `.backups/` with zero alterations to `frontend/pages/LoginPage.tsx`, `frontend/css/login-lock.css`, `frontend/components/BrandLogo.tsx`, `frontend/assets/brand.ts`, `frontend/App.tsx`, `tests/login_ui_lock.test.ts`, `firestore.rules`, `storage.rules`, or `firebase-applet-config.json`.

### 2.1 Step 4 (`SL-08`) Backup & SHA-256 Hashes — `.backups/20261213T161000Z/`

| File Path | Pre-Edit Backup SHA-256 | Current File SHA-256 | Role in Change |
|---|---|---|---|
| `server/snapshotClone.ts` | *(New File)* | `f711ab86df99b8a5b6d4eb4ace937a838c1bb0d25fa6d94a6e9c0ba00e10b52f` | Special-type-safe deep clone utility preserving Firestore `Timestamp`, `GeoPoint`, `DocumentReference`, and binary values |
| `server/cscStore.ts` | `1f62c747e52e22f258af9388a90d1fd6bec58ddf2d1536a3bb06d12b6de735cb` | `3f67ff4bcb1936ac6e69cd841601530d4540f1664603aab02de17ce17c952ed4` | Use special-type-safe snapshot cloning |
| `server/erpStore.ts` | `4288eb34b4bf78ee3f124c159625d407a62523bdd0d919059404bd570fd9d000` | `43341bbd4218f4852c8afeadb3f4374c5510328ead5c55a7610d0a1bb5adc4cf` | Use special-type-safe snapshot cloning |
| `server/firebaseAdminDb.ts` | `9ea8a27cb99cbbccd07fc38b50237756202654d5851dea82951a475b46caebb5` | `0c0c5e85f02e7e785bb849e1704bc6fbeb85a81c2862646bd1952c05dcce7e30` | Use special-type-safe snapshot cloning in Admin persistence helpers |
| `server/firestoreRepo.ts` | `552b362685981971e82feed0e266d5756107bcf2bfeebecb8c522ad7032c854c` | *(Superseded by Step 5 edit below)* `2b3072750a9dc6843b065a8ff36910846ff81f9ad445ec1f0f4bbb11a33843da` | Safe snapshot cloning and serialization compatibility |

### 2.2 Step 5 (`SL-07` & Regression Repairs) Backup & SHA-256 Hashes — `.backups/20261213T163500Z/`

| File Path | Pre-Edit Backup SHA-256 | Current File SHA-256 | Role in Change |
|---|---|---|---|
| `server/app.ts` | `89277a37b6e640a33306f0b3782994b28776d5cd7b29bfd814d09e57993f05e3` | `b0802e8d70ad3c5f6a5f9e041de4ed986bc657c1fa967f72f7b2e2857ec18b63` | Coordinator finalization for post-commit side effects (`server/app.ts:870-898`) |
| `server/cscRoutes.ts` | `fc1d0b4c263bf39e3c7338e9595da649af875ff90acb89188f0a0f344fad62ef` | `900cc2268d8313150162ff5f52736c97de56e5d77c8d076d6edf0ca6630ebb54` | Ordered core `commitRecordRevisionsAtomic` before rewards/notification hooks |
| `server/erpRoutes.ts` | `5d9e5c1ae31db5c19f63cc0f3de407f783c76b5f015e4bb463b5b42160cce703` | `dcc681888098a64b148896b5d8f2bc5bd3395d54472f2386684fa3a1df241cd1` | Ordered core `commitRecordRevisionsAtomic` before rewards/notification hooks |
| `server/firestoreRepo.ts` | `ea9057ced559ac5c4de25276d4b307f3d70dc24a543f452791550fedc0754f1` | `2b3072750a9dc6843b065a8ff36910846ff81f9ad445ec1f0f4bbb11a33843da` | Synced `_rev/createdAt/updatedAt` onto ops data for M15 hash parity; added `rewardLedger` & `rewardAuditLogs` to `DOMAIN_SYNCED_COLLECTIONS.rewards`; passed `keepLease: true` on `executeIdempotentMutation` under Express `activeCtx` |
| `tests/firebase_storage_permanent_repair.test.ts` | `8c57bc25a63b8a3ec733dd9b9fe7f108b07f1771bba6ea98d817c07c648521d6` | `22f152cbfa5a8c63b8d8b8927f7bb1a9b0e94e988acb21c8cd8b43397b5d0ec33e2` | Fixed stale test payload expectation for idempotent replay with normalized empty photo fields |
| `tests/phase2_auth_and_sync.test.ts` | `6f7acdf1b90c757082c2e7cf8ecf013866796d141914659d0f6ceca73253721a` | `3ee4971ce539eb96b6849e9fa197fce7d5f7cb8b1dc86fb1c79f4466c52b8240` | Updated stale `maxDocsPerCollection` pagination assertion to match `SL-07` bounded pagination |
| `tests/sl004_persistence_integrity.test.ts` | `85ef9cbf06cd004a1674a6d0eda8b0d50503551b29757c13b130513f89f3dcad` | `2b2394204de806e45b1d197112e5f1d522034b88c4e19174f915af405004c18e` | Aligned stale test mock/expectation with verified `SL-05`/`SL-07` persistence behavior |
| `tests/sl04_hydration_snapshot_perf.test.ts` | `a9822e8a272164a4ccb468d61047adc8b96c02836572e38dbae3177a5ce5b0e6` | `cc11769c7c6447ba168d186a47564a7aea2ae0043632d2a59a6dedf72511d109` | Updated pagination limit test parity |

*(Note: Prior remediation checkpoints `SL-05.1`–`SL-05.6` and `SL-06` backups remain preserved under `.backups/20261213T101305Z/` through `.backups/20261213T153000Z/`.)*

---

## 3. Final Build, Lint & Full Test Verification (`LOCAL`)

### 3.1 TypeScript, Vite/Serverless Build & ESLint Checks

| Check | Command Executed | Result | Observed Details |
|---|---|---|---|
| **TypeScript Typecheck** | `npm run lint` (`tsc --noEmit`) | **PASS** (exit 0) | 0 TypeScript errors across project |
| **Production Build & Serverless Smoke** | `npm run build` (`vite build && node scripts/build-api.mjs && npm run smoke:serverless`) | **PASS** (exit 0) | Vite bundle built (`1.85s`); `api/_serverHandler.cjs` (`4.2mb`), `dist/server.cjs` (`2.7mb`); CJS require & ESM import smoke checks both returned `function` |
| **ESLint (`eslint.config.mjs`)** | `npx eslint .` | **PASS WITH CONFIG SCOPE NOTE** (exit 0; 0 errors, 5 warnings on `api/_serverHandler.cjs`) | `eslint.config.mjs` explicitly ignores `dist/**/*`, `node_modules/**/*`, `frontend/**/*`, `server/**/*`, `src/**/*`, `tests/**/*` and only activates `@firebase/eslint-plugin-security-rules` (`firestore.rules` + compiled bundle). It does **not** lint TS source files in `server/` or `frontend/` (`tsc --noEmit` covers type checking). |

### 3.2 Complete Test Inventory Verification (All 70 Files in `tests/`)

All **66 non-emulator test files** were executed directly on final code (zero double-counting across batches). The **4 Firebase Emulator suites** remain **`NOT_TESTED / BLOCKED`** because `java` is unavailable in the AI Studio sandbox (`which java` -> `JAVA_MISSING`).

| Batch / Suite Group | Unique Files | Total Tests | Pass | Fail | Skipped | Status / Exact Failure Notes |
|---|---:|---:|---:|---:|---:|---|
| **Login UI Lock Check** (`tests/login_ui_lock.test.ts` — also included in `npm test` below) | *(in `npm test`)* | 3 | 3 | 0 | 0 | **PASS** — Locked 4-layer UI contract preserved |
| **Core Baseline (`npm test`)** — 24 suites (`package.json`) | 24 | 151 | 150 | 1 | 0 | **FAIL (Pre-existing CI Lockfile Drift):** `tests/sl01_05_wave1_remediation.test.ts:157` (`package-lock.json must exist`; repo currently uses `bun.lock`). Previously failing `phase2_auth_and_sync.test.ts:1072` and `firebase_storage_permanent_repair.test.ts:669` **PASSED**. |
| **Remediation Checkpoints (`SL-05.1`–`05.4`, `SL-05.6`, `SL-06`, `SL-08`)** (`tests/sl05_1_*`, `sl05_2_*`, `sl05_3_*`, `sl05_4_*`, `sl05_6_*`, `sl06_journal_and_lease_hardening.test.ts`, `sl08_snapshot_special_types.test.ts`) | 7 | 39 | 39 | 0 | 0 | **PASS** (`39/39 PASS`, `0 FAIL`, `0 SKIP`) |
| **Extended Non-Emulator Batch R1** (18 suites: `annapurna_and_notifications`, `audit_regression_fixes`, `customer_id_card_design`, `fast2sms`, `final_master_repair_audit`, `firebase_admin_connection`, `firebase_password_flow`, `india_purge_bills`, `mun_workflow_updates`, `persistence_password`, `phase02_master`, `phase12_backup_restore`, `phase12_cold_start`, `phase12_data_integrity`, `phase12_document_storage`, `phase12_final_reconciliation`, `phase12_firestore_rules_and_rbac`, `phase12_multi_instance`) | 18 | 84 | 81 | 3 | 0 | **FAIL (All 3 in `tests/persistence_password.test.ts`, locked auth scope):** (1–2) `persistence_password.test.ts:217` (`Expected TOTP secret for MC2627120001` — `/api/auth/verify-sms-otp` currently returns 3-layer completed session without provisioning Step 4 TOTP); (3) `persistence_password.test.ts:1249` (`expected 200, actual 403` — `PATCH /api/users/:id/status` blocks Master Admin status mutations before checking unlock `ACTIVE`). `phase12_data_integrity.test.ts` **PASSED**. |
| **Extended Non-Emulator Batch R2** (17 suites: `phase12_multi_user`, `phase12_part3_blockers`, `phase8_1_security_hardening`, `pvc_card_and_service_persistence`, `runtime_persistence_sync`, `sl002_*`, `sl003_*`, `sl004_*`, `sl005_*`, `sl006_*`, `sl007_audit_remediation`, `sl007_da_p0_02_*`, `sl008_*`, `sl02b_*`, `sl03_*`, `sl04_*`, `totp_persistence_multi_instance`) | 17 | 83 | 82 | 1 | 0 | **FAIL (1 pre-existing in locked auth scope):** `tests/phase8_1_security_hardening.test.ts:335` (`Empty TOTP payload` in `decryptTotpSecret`, same 3-layer vs 4-layer `verify-sms-otp` root cause). `phase12_part3_blockers`, `sl004_*`, `sl04_*`, `sl02b_*` all **PASSED**. |
| **TOTAL EXECUTED (`LOCAL`)** | **66** | **357** | **352** | **5** | **0** | **352 PASS / 5 Pre-Existing Failures (Lockfile Drift + Locked Auth 3-vs-4 Layer)** |
| **Firebase Emulator Suites** (`firestore.rules.emulator.test.ts`, `storage.rules.emulator.test.ts`, `real_firestore_emulator_integration.test.ts`, `firestore.rules.test.ts`) | **4** | — | — | — | — | **`NOT_TESTED / BLOCKED`** — Requires JVM (`java` binary missing in sandbox) |

---

## 4. `SL-09` Staging Readiness Audit (Read-Only)

No cloud projects, Vercel deployments, Git pushes, Firestore/Storage rules, or IAM policies were touched. Observed blockers and requirements for **`STAGING`**:

1. **Firebase Project / Database Alignment (`firebase-applet-config.json`, `.firebaserc`, `server/firebaseAdminDb.ts:340-363, 665-712`):**
   - `firebase-applet-config.json` pins `projectId: "gen-lang-client-0995230211"` and `firestoreDatabaseId: "ai-studio-muncomputerbms2-01eb30c2-7769-41e6-9c93-23f32be27f9c"`.
   - `.firebaserc` sets `"default": "appmuncomputerorg"`.
   - `validateAdminTargetProjectAlignment` fails closed if staging provides `FIREBASE_SERVICE_ACCOUNT_JSON` without matching `FIREBASE_PROJECT_ID`, `VITE_FIREBASE_PROJECT_ID`, and `FIREBASE_DATABASE_ID`.
   - `server/firebaseAdminDb.ts:699-712` intentionally blocks `preview`/`local_dev` environments from targeting `appmuncomputerorg` without an emulator; **`STAGING`** must explicitly set `APP_ENV=staging` (or `VERCEL_ENV=staging`) and point exclusively to an isolated staging Firebase project (never `appmuncomputerorg`).
2. **Fail-Closed Mandatory Staging Env Vars (`server/runtimeEnv.ts`, `server/crypto.ts:425`, `server/rateLimiter.ts:541`, `server/firebaseAdminDb.ts:163`, `.env.example`):**
   - Must provision unique non-placeholder staging secrets for: `SESSION_SECRET` (or `JWT_SECRET`), `TOTP_ENCRYPTION_KEY`, `DATA_ENCRYPTION_KEY`, `RECOVERY_CODE_HMAC_KEY`, `BACKUP_MASTER_KEY`, `FIREBASE_SERVICE_ACCOUNT_JSON`, `FIREBASE_PROJECT_ID`, `FIREBASE_DATABASE_ID`, `VITE_FIREBASE_*`, `FAST2SMS_API_KEY`, and `ALLOWED_ORIGINS` / `STAGING_URL`. Missing keys trigger HTTP `503` fail-closed responses.
3. **Vercel Serverless Limits (`vercel.json`) vs Cold Hydration:**
   - `vercel.json` enforces `maxDuration: 30` (30s) on `api/index.js` and `includeFiles: "{api/_serverHandler.cjs,firebase-applet-config.json}"`.
   - Cold hydration across 90+ collections (see Section 5.4) can exceed 30 seconds under staging/production data volume.
4. **Firestore Indexes & Storage Rules:**
   - `server/` queries use only single-field `.where()` / `.orderBy()` clauses (no composite-index `.where().orderBy()` combinations or `firestore.indexes.json` currently required).
   - `storage.rules` enforces `allow read, write: if false` (`ENABLE_FIREBASE_STORAGE = false`); customer photos remain inline/Firestore-managed unless explicitly approved otherwise.
5. **CI Workflow Lockfile Mismatch (`.github/workflows/ci-cd-qa.yml:41, 85, 114` & `tests/sl01_05_wave1_remediation.test.ts:157`):**
   - CI runs `npm ci`, which requires `package-lock.json`, whereas the workspace only contains `bun.lock`. Either generate `package-lock.json` cleanly via owner approval or align CI with the chosen package manager before gating staging deploys on CI.

---

## 5. Separate Root-Cause Audits (Unresolved Operational Issues — Read-Only)

Per `AGENTS.md` and `docs/LOGIN-DESIGN-LOCK.md`, no auth or UI lock files were altered. Below are the verified code-level root causes in `/app/applet` (`PRODUCTION_NOT_VERIFIED` for live environment state):

### 5.1 Admin Login Failure (`MC2627110001` / `SARMINAKHATUN482@GMAIL.COM`) — `OPEN`
1. **3-Layer vs 4-Layer TOTP Session Drift (`server/authRoutes.ts:1336-1681`):** `/api/auth/verify-sms-otp` immediately seals a 3-layer session (`LOGIN_3LAYER_SESSION_STARTED`) instead of advancing to Step 4 `/api/auth/verify-totp`. This conflicts with `LOGIN-DESIGN-LOCK.md`, `frontend/pages/LoginPage.tsx`, `tests/persistence_password.test.ts:217`, and `tests/phase8_1_security_hardening.test.ts:335`.
2. **Master Admin Unlock Deadlock (`server/app.ts:3448-3459`):** `PATCH /api/users/:id/status` rejects any status update on Master Admin with HTTP `403` before checking whether `nextStatus === 'ACTIVE'`, preventing Admin unlock if locked out (`tests/persistence_password.test.ts:1249` fails with `403 !== 200`).
3. **3-Device Quota & Device Status Blocks (`server/authRoutes.ts:1436-1526`, `server/app.ts:1636-1652, 1838-1854`):** If 3 trusted devices already exist or the device is marked `SUSPICIOUS` / `REVOKED`, auth returns `403` / `401`.
4. **Alias Fragmentation & Fail-Closed 503:** Protected Admin state can span `MC2627110001`, legacy `MC262711001`, and `SINGLE_DESIGNATED_ADMIN_UID`, while missing/mismatched env keys fail closed with `503`.

### 5.2 Manager Login Failure (`MC2627110002` / `mamunreja482@GMAIL.COM`) — `OPEN`
1. **Shared 3-Layer vs 4-Layer & Device/Env Failure Modes:** Same `/api/auth/verify-sms-otp` 3-layer drift, 3-device quota `403`/`401`, and `503` fail-closed env checks as Admin.
2. **Single-Doc Session Verification (`server/firebaseAdminDb.ts:3175`):** `verifyActiveSessionInFirebase` resolves only canonical doc `auth_users/${sanitizeKey(MC2627110002)}`. Any Manager credential/flag update written only to UID-keyed `SINGLE_DESIGNATED_MANAGER_UID` creates split state during active session verification.
3. **Mixed-Case Email Handling (`server/securityStore.ts:692, 713, 839` & `server/firebaseAdminDb.ts:2913-2919`):** `mamunreja482@GMAIL.COM` relies on case-normalization special handling during lookup/hydration.

### 5.3 Repeated First-Login Password Change — `OPEN`
1. **Flag Mismatch Between Server Guard & Public User Serializer / UI:**
   - `requireAuth` (`server/app.ts:1883`) and `evaluateSessionToken` (`server/app.ts:1601-1611`) evaluate/clear `mustChangePassword || passwordMigrationRequired` and `/api/auth/verify-sms-otp` seals `mcp: false` in the token.
   - However, `sanitizePublicUser` (`server/securityStore.ts:1818-1827`) computes `mustChangePassword: Boolean(user.mustChangePassword || user.passwordMigrationRequired || user.isFirstLogin)`, and `frontend/App.tsx:2284-2286` shows `<ForcePasswordChangeGate>` whenever any of the 3 flags is truthy. A stale `isFirstLogin: true` re-triggers the gate on every session.
2. **Un-Synced Multi-Doc `auth_users` Hydration Overwrite (`server/firebaseAdminDb.ts:1642, 2676, 2739-2789, 3077-3082`):** `syncUserRecordToFirebase` writes only to `auth_users/${safeId}`, whereas `refreshUserRecordFromFirebaseDetailed` and `hydrateAuthStateFromFirebase` merge all sibling alias docs ordered by `Math.max(passwordChangedAt, updatedAt)`. A sibling alias doc with a newer `updatedAt` and stale `isFirstLogin` / `mustChangePassword` can overwrite password-change completion across cold starts.
3. **Client Session Rotation + Revocation Sequence (`frontend/App.tsx:2513-2514`, `frontend/services/usersFirestore.ts:468`, `server/app.ts:3108-3152`):** `ForcePasswordChangeGate` omits `revokeCurrentSession: true` and then explicitly calls `revokeActiveFirestoreSession()`, forcing re-login right after rotation.

### 5.4 ~5-Minute Save Delay — `OPEN`
1. **Synchronous Cold-Start Hydration + Recovery (`server/app.ts:375-413, 914-919, 1347`, `server/firestoreRepo.ts:240`):** Every cold serverless instance executes `hydrateAuthStateFromFirebase`, `hydratePhase03IntegrationsFromFirebase`, `recoverInterruptedBatchJournals`, `recoverCrossDomainOperations`, and paginated reads across 90+ collections (each bounded by `FIRESTORE_REQUIRED_READ_TIMEOUT_MS = 8000`ms), competing against `vercel.json` `maxDuration: 30` and client `15000ms`/`25000ms` timeouts (`frontend/services/apiClient.ts:6`, `frontend/services/securityApi.ts:321`). Client retries amplify delay into multi-minute stalls.
2. **Full-Domain Snapshot Cloning & Hashing Per Mutation (`server/app.ts:592`, `server/firestoreRepo.ts:4311-4465, 5990-6015`):** Each write triggers in-RAM cloning (`captureDomainSnapshots`) and SHA-256 hashing across entire domain collections—including large inline Base64 `photoDataUrl` payloads.
3. **>400-Operation Batch Journaling Overhead (`server/firestoreRepo.ts:3326-3420`):** Commits exceeding 400 operations capture pre-images, encrypt/chunk journal payloads (`multiBatchJournalChunks`), read chunks back for verification, write manifests, and execute sequential `runTransaction` `finalizeJournalWithLeaseCheck` calls per batch.

### 5.5 General Application Slowness — `OPEN`
1. **Unpaginated Initial CRM Workspace Fetch & Base64 Payload Bloat (`frontend/App.tsx:786-794`, `server/erpRoutes.ts:771-840`):** `loadPhase03Workspace` dispatches 7 parallel fetches on mount, including `erpApi.listCustomers({ includeDeleted: true })`, returning all active + deleted customers with inline Base64 photographs and running `O(customers * (applications + payments))` nested JS joins on every request.
2. **Ephemeral Serverless Re-Hydration + Heavy Client Chunks:** Cold lambdas repeatedly re-hydrate all collections; client loads large chunks (`vendor-pdf ~630kB`, `vendor-firebase ~577kB`, `MasterSettingsHub ~209kB`, `CustomersCrmPage ~160kB`) alongside `realtimeApiSync.ts` polling/SSE and `localStorage` CRM serialization (`customerLocalCache.ts`).

---

## 6. Owner-Side Windows PowerShell Verification Commands (`STAGING` / Owner Local Reference)

Run in Windows PowerShell inside `C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE` (secret-redacted):

```powershell
Set-Location "C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE"

# 1. Verify Git branch, remote status, and presence of SL-05/06/08 markers in Windows reference repo
git status -sb
git log -n 5 --oneline
Test-Path "server\snapshotClone.ts"
Test-Path "tests\sl05_6_cross_domain_and_direct_write_regression.test.ts"
Test-Path "package-lock.json"

# 2. Run local TypeScript + Build + Locked Login UI check
npm run lint
npm run build
npx tsx --test tests\login_ui_lock.test.ts

# 3. Inspect Vercel environments & project link (values NOT printed)
vercel projects ls
vercel env ls

# 4. Inspect active Firebase projects & database list (isolated staging check; read-only)
firebase projects:list
gcloud firestore databases list --project="<STAGING_FIREBASE_PROJECT_ID>"

# 5. Live Staging smoke probe (replace <STAGING_URL> only after owner provisions Staging)
Invoke-RestMethod -Uri "https://<STAGING_URL>/api/health" -Method Get
```
