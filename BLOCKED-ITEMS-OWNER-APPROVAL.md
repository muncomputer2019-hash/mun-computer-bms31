# Blocked Items & Owner Approval Required

**Repository Local Path (Owner Machine):** `C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE`  
**Firebase Project:** `appmuncomputerorg`  
**Production URL:** `https://app.muncomputer.org/`  

In compliance with `AGENTS.md` and RULE 1/3 data-safety constraints, the following items are **NOT executed automatically** and require explicit owner approval or owner-side execution.

---

## 1. `BLOCKED — OWNER APPROVAL REQUIRED`: `npm audit --omit=dev` Advisories via `exceljs@4.4.0`
- **Finding:** `npm audit --omit=dev` reports **8 vulnerabilities** (`2 high`, `6 moderate`): `unzipper <=0.12.4` (`GHSA-2756-j7rr-9464`), `glob <=14.0.5`, `uuid <11.1.1`, all pulled in transitively by `exceljs@4.4.0`.
- **Why Blocked:** `npm audit fix --force` attempts a breaking major downgrade to `exceljs@1.7.0`, which breaks existing Phase 07/ERP Excel report exports.
- **Risk Note:** `exceljs` is used solely to *generate* `.xlsx` exports on the server rather than parse untrusted `.zip`/`.xlsx` uploads, mitigating Zip Slip reachability unless untrusted `.xlsx` import via `exceljs` is later added.
- **Owner Decision Needed:** Authorize replacing `exceljs` with a safer maintained spreadsheet library (e.g., `exceljs` fork / `write-excel-file` refactor) or accept advisory risk with CI exception.

---

## 2. `BLOCKED — OWNER APPROVAL REQUIRED`: Gate B Policy vs Legacy TOTP Auto-Enroll Tests
- **Finding:** Approval Gate B removed forced TOTP/device-blocking from the primary login flow (`Password → CAPTCHA → Fast2SMS OTP → Dashboard`). Two older pre-Gate-B test files (`tests/persistence_password.test.ts` and `tests/phase8_1_security_hardening.test.ts` Task 3) still expect `totpSecretEncrypted` to be populated automatically upon SMS OTP login and fail (`0/2` and `Task 3`).
- **Why Blocked:** Modifying or deleting legacy security tests requires explicit owner authorization (`AGENTS.md` / Gate B "Do not delete or weaken tests").
- **Owner Decision Needed:** Confirm whether to update those two test helpers to use `/api/auth/totp/setup` + `/confirm-setup` explicitly (matching `totp_persistence_multi_instance.test.ts`) or re-enable mandatory Layer 4 TOTP across all staff logins.

---

## 3. `NOT VERIFIED`: Firebase Rules & Emulator Integration Suites (Requires Java JDK)
- **Affected Tests:** `tests/firestore.rules.test.ts`, `tests/firestore.rules.emulator.test.ts`, `tests/storage.rules.emulator.test.ts`, `tests/real_firestore_emulator_integration.test.ts`.
- **Blocker:** Java runtime (`java`) is absent in the AI Studio container.
- **Owner Windows PowerShell Verification Command:**
```powershell
Set-Location "C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE"
java -version
firebase emulators:exec --only firestore,storage "npx tsx --test tests/firestore.rules.test.ts tests/firestore.rules.emulator.test.ts tests/storage.rules.emulator.test.ts tests/real_firestore_emulator_integration.test.ts"
```

---

## 4. `NOT VERIFIED`: Production Verification & Controlled Deployment Gates (`appmuncomputerorg` / Vercel)
The local workspace fixes (`/server/*`, `/tests/sl008_remediation_regression.test.ts`) live ONLY in `/app/applet` until reviewed, committed, and deployed by the owner. Never deploy without verifying live rules, env vars, and backups first.

### Owner Windows PowerShell Verification Commands (Read-Only Checks First)
```powershell
Set-Location "C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE"

# 1. Verify production health endpoint & headers (non-destructive GET)
Invoke-WebRequest -Uri "https://app.muncomputer.org/api/health" -UseBasicParsing | Select-Object StatusCode, Content

# 2. Verify unauthenticated protected routes fail closed (expect 401)
try { Invoke-WebRequest -Uri "https://app.muncomputer.org/api/erp/customers" -UseBasicParsing } catch { $_.Exception.Response.StatusCode.value__ }
try { Invoke-WebRequest -Uri "https://app.muncomputer.org/api/finance/overview" -UseBasicParsing } catch { $_.Exception.Response.StatusCode.value__ }

# 3. Inspect Vercel env var KEYS ONLY (never print or log secret values)
vercel env ls

# 4. Inspect deployed Firebase project & rules target (read-only)
firebase use appmuncomputerorg
firebase firestore:indexes
```

### Owner-Controlled Deployment (Only After Explicit Owner Review & Backup)
```powershell
Set-Location "C:\Users\Mamun\Downloads\MUN-COMPUTER-ERP-GITHUB-REFERENCE"
npm ci
npm run lint
npm test
npm run build
# Deploy Firestore/Storage rules ONLY if live rules do not already match hardened rules:
# firebase deploy --only firestore:rules,storage:rules --project appmuncomputerorg
# Deploy Vercel production ONLY after testing preview deployment:
# vercel --prod
```
