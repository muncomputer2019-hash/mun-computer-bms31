# ENVIRONMENT PARITY AUDIT (`LOCAL` vs `WINDOWS REFERENCE` vs `STAGING` vs `PRODUCTION`)

**Audit Mode:** STRICT READ-ONLY FORENSIC AUDIT  
**Local Sandbox:** `/app/applet`  
**Windows Reference Repo (Inaccessible Here):** `C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE` (`github.com/muncomputer2019-hash/mun-computer-bms`)  
**Production Target (Inaccessible Here):** `https://app.muncomputer.org/` | Firebase Project: `appmuncomputerorg` / `(default)` / `asia-south1`

---

## 1. Environment Separation Summary

| Environment | Access Level | Overall Audit Status | Key Directly Verified / Blocked Facts |
|---|---|---|---|
| **LOCAL (`/app/applet`)** | Full Read-Only Inspection | **INSPECTED (HAS DRIFT & BLOCKERS)** | No `.git` metadata; uses `bun.lock` instead of `package-lock.json`; `firebase-applet-config.json` points to `tensile-setup-mbcxw` while `.firebaserc` points to `appmuncomputerorg`; source SHA-256 hashes drifted past `WINDOWS_SAFE_SYNC_MANIFEST.md` & `SANDBOX_SOURCE_INTEGRITY_REPORT.md`; `AUTH-03`, `AUTH-04`, & `AUTH-CONF-*` defects confirmed. |
| **WINDOWS REFERENCE (`MUN-COMPUTER-ERP-GITHUB-REFERENCE`)** | Inaccessible from Linux Sandbox | **BLOCKED / NOT_VERIFIED** | Local `/app/applet` changes cannot be assumed present on Windows or GitHub commit history without owner-side `git` & `Get-FileHash` checks. |
| **STAGING** | None Configured / Unreachable | **NOT_TESTED** | No staging URL, staging database, or staging Vercel deployment accessible. |
| **PRODUCTION (`appmuncomputerorg` / Vercel)** | No Credentials / Strictly Gated | **NOT_TESTED / BLOCKED** | Zero access to Vercel Env, Vercel deployments, Firebase Console (`auth_users`, `registeredDevices`, `erp_customers`), live `firestore.rules`/`storage.rules`, or GCP IAM. |

---

## 2. Detailed Parity & Integrity Findings

### `FINDING-ENV-01` — Locked UI & Modified Server SHA-256 Drift Registry
- **Finding ID:** `FINDING-ENV-01`
- **Severity:** `HIGH` *(Change-Control & Parity Drift)*
- **Exact File Path & Line Numbers:** `docs/LOGIN-DESIGN-LOCK.md`; `WINDOWS_SAFE_SYNC_MANIFEST.md`; `SAVE_PERFORMANCE_FINAL_REPORT.md`; `APPLICATION_PERFORMANCE_FINAL_REPORT.md`
- **Actual Code Behavior & Observed SHA-256 Checksums (`/app/applet`):**
  - **Immutable Login UI Files — Match Baseline Bit-for-Bit:**
    - `frontend/pages/LoginPage.tsx`: `4427536c0dff5779ad17f7379d2386396d1d121ffd3536c3e62bb6a2c40fe0bf`
    - `frontend/css/login-lock.css`: `30d53561c520714eca671738ceff5962648ca205f147c9dd240c92b03adb37b1`
    - `frontend/components/BrandLogo.tsx`: `dc9592c5f4d874d67d219d400ee53df3185acb7c7768583909a36723ef0f9a7c`
    - `frontend/assets/brand.ts`: `97432caa9d05e440eefd45580fc4a56308c03bfed00267848fbc3d7387950790`
    - `docs/LOGIN-DESIGN-LOCK.md`: `4efb2c83a87aa78b6895f4e86305c9c136455fe20daee8de2d79bcd7bdeb295e`
    - `tests/login_ui_lock.test.ts`: `1c513fd49066c3e3fbd660e6f16a8baf2b3a4fcb19962503d951357358842996`
  - **Canonical Mount Point `frontend/App.tsx` — Changed During `PERF-03`:**
    - Prior baseline (`SAVE_PERFORMANCE_FINAL_REPORT.md:26`): `6be3d579fa48c58fe0f6e87b0a20c6ba5166be846c07743ae9202c9d8b977254`
    - Current `/app/applet` (`APPLICATION_PERFORMANCE_FINAL_REPORT.md:117` & `sha256sum`): `b34a779d6e23e0cf3b7e0eed47c0e705125160fea06f165d7e206955463ed06f` (KPI/polling hooks edited; Login UI mount intact, `login_ui_lock.test.ts` passes `3/3`).
  - **Core Backend & Audit Files Updated Past Dec 13 Manifest (`WINDOWS_SAFE_SYNC_MANIFEST.md`):**
    - `server/authRoutes.ts`: `a599edd5539c44bbeef198bb03d5bfd2f125aab9d6b3845b5399ec8c1cd32c73`
    - `server/app.ts`: `d0f1aedc275f66b02a9d76928542406adf7123b254d6ca32a927ad7bf193d727`
    - `server/firebaseAdminDb.ts`: `a81860d9741415ea3a5f5e8c3c126e8c93f468b04d8d01878c1739552080b3f8`
    - `server/phase08/phase08Store.ts`: `d7b03a5a11913286ae15ce54573e1bfc21e3d145a439d99c01ed51263ca72721`
    - `server/phase08/phase08Routes.ts`: `8f828ce214cac4a48dc450e7a510ee02dd88ceb276c9425414d398fd197cbbc1`
    - `server/firestoreRepo.ts`: `39fc43d4677f2f2a70357b9d7dbf383e63be82a7a1a84cf50faeaced01fa0037`
    - `server/securityStore.ts`: `b1f848729e01dde5f2afe84f258240b04b189cff4814d6f68fbb1203a570874f`
    - `server/erpRoutes.ts`: `a0b78460568f812161f313038d7a3be8bb40554338fcadd9fddf10f36a2e6388`
    - `server/erpStore.ts`: `7e90e37a381a566113922bbbaa148c081710cfc8020c1fae3751bb2e8e22d01a`
- **Reproducible Evidence:** Direct `sha256sum` execution across all listed files and inspection of `21` `.backups/*` snapshots (spanning Dec 08 – Dec 14).
- **Root Cause:** Iterative post-manifest patches (`AUTH-ADMIN/MANAGER/FIRST-LOGIN`, `SAVE-PERF-01`, `PERF-03`) accumulated in `/app/applet` without `.git` history or updating `WINDOWS_SAFE_SYNC_MANIFEST.md`.
- **Impact:** Windows reference repo (`C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE`) and Production Vercel deployment cannot be assumed to match `/app/applet`.
- **Required Safe Repair:** Owner compares Windows repo SHA-256 hashes against this table before any authorized sync; never overwrite Windows or Production without explicit line-by-line review.
- **Regression Test Required:** Owner runs PowerShell `Get-FileHash` parity comparison (Section 3).
- **Status:** `ENVIRONMENT_MISMATCH`

---

### `FINDING-ENV-02` — Firebase Project Config Mismatch & Absent `.git` / Lockfile Mismatch
- **Finding ID:** `FINDING-ENV-02`
- **Severity:** `HIGH`
- **Exact File Path & Line Numbers:** `/.firebaserc:1–6`; `/firebase-applet-config.json:1–12`; `/bun.lock`; `/package-lock.json` *(missing)*; `/.git` *(missing)*
- **Actual Code Behavior:**
  - `.firebaserc` targets `"default": "appmuncomputerorg"`, while `firebase-applet-config.json` contains AI Studio sandbox project `"projectId": "tensile-setup-mbcxw"` and `"firestoreDatabaseId": "ai-studio-muncomputerbms31-baf6cc03-2c5b-4601-9b1a-b4739897e867"`.
  - `.git` does not exist in `/app/applet`, making `git log` / `git diff` / commit SHA attribution impossible locally.
  - `bun.lock` exists (`178,147 B`) while `package-lock.json` is absent, causing `SL-02 & SL-03` CI parity failure (`tests/sl01_05_wave1_remediation.test.ts:157`).
- **Reproducible Evidence:** Direct file views and `ls -la .git package-lock.json bun.lock`.
- **Root Cause:** AI Studio sandbox container provisioning (`tensile-setup-mbcxw`, `bun.lock`, stripped `.git`) differs from production repo (`appmuncomputerorg`, `npm ci`).
- **Impact:** Local config cannot validate live `appmuncomputerorg` rules/projects, and CI dependency lockfiles diverge.
- **Required Safe Repair:** Keep `.firebaserc` and `VITE_FIREBASE_*` frozen in Production; resolve lockfile standard strictly on owner's Git/Windows repo after explicit approval.
- **Regression Test Required:** `firebase_admin_connection.test.ts` & `sl01_05_wave1_remediation.test.ts` on authoritative Windows repo.
- **Status:** `ENVIRONMENT_MISMATCH`

---

## 3. Ready-to-Run Owner-Side Read-Only Windows PowerShell Verification Commands

Scoped strictly to `C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE` (**Zero mutations, zero secret output, zero deployments**):

```powershell
Set-Location C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE

# 1. Check Git commit HEAD, branch, and working tree parity
git status -sb
git log -n 5 --oneline

# 2. Check SHA-256 hashes of locked Login UI + critical auth/persistence/route files against /app/applet
Get-FileHash `
  frontend/pages/LoginPage.tsx, `
  frontend/css/login-lock.css, `
  frontend/components/BrandLogo.tsx, `
  frontend/assets/brand.ts, `
  frontend/App.tsx, `
  docs/LOGIN-DESIGN-LOCK.md, `
  tests/login_ui_lock.test.ts, `
  server/authRoutes.ts, `
  server/app.ts, `
  server/firebaseAdminDb.ts, `
  server/phase08/phase08Store.ts, `
  server/firestoreRepo.ts, `
  server/securityStore.ts `
  -Algorithm SHA256 | Format-Table -AutoSize

# 3. Check lockfile and Firebase project pointer (read-only)
Test-Path package-lock.json; Test-Path bun.lock
Get-Content .firebaserc

# 4. Read-only Vercel production deployment & env key names ONLY (never prints values)
vercel ls
vercel env ls production | Select-String -Pattern "FIREBASE|TOTP|SESSION|FAST2SMS|BACKUP"

# 5. Safe production health probe (no credentials or mutations)
Invoke-RestMethod -Uri "https://app.muncomputer.org/api/health" -Method Get | ConvertTo-Json -Depth 4
```
