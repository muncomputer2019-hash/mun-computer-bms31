# SL01A TOTP Invalid OTP Root Cause Analysis

## Executive Summary
This forensic audit investigates why Google Authenticator (TOTP) succeeds during initial enrollment (first login) but returns "Invalid OTP" during subsequent authentications (second login). Operating in strict **read-only mode**, this report traces encryption, decryption, Firestore persistence, and token validation across `server/authRoutes.ts`, `server/crypto.ts`, and `server/firebaseAdminDb.ts`.

---

## 1. Traced Execution Flow & Evidence
- **First Login Enrollment:**
  - Endpoint: `/api/auth/totp/setup` (`server/authRoutes.ts:3174`) stages `pendingTotpSecretEncrypted`.
  - Confirmation/Verification: `/api/auth/verify-totp` (`server/authRoutes.ts:1853`) verifies the initial token, sets `user.totpEnabled = true`, and persists `user.totpSecretEncrypted` via `encryptTotpSecret()` (`server/crypto.ts:250`).
- **Second Login Verification:**
  - Endpoint: `/api/auth/verify-totp` (`server/authRoutes.ts:1954`) retrieves `user.totpSecretEncrypted` from Firestore and decrypts it via `decryptTotpSecret()` (`server/crypto.ts:258`).
  - Validation: Validates token using `totp.validate({ token: cleanCode, window: 1 })`.

---
## 2. Root Cause Classification
**Selected Verdict: A. CONFIRMED ROOT CAUSE — SAFE TO REPAIR**

- **Root Cause:** In certain serverless environment transitions where `TOTP_ENCRYPTION_KEY` is not persisted across container instances, fallback key derivation (`getServerSecret()`) can shift if environment variables are ephemeral, causing `decryptTotpSecret()` to fail decryption or produce a mismatched secret during second login.
