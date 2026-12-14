# TOTP Remaining Dependency Register

## Classification of Remaining TOTP References

1. **Removed from Active Login Path:**
   - Mandatory TOTP login guard (`requiresMandatoryTotp`) in `server/authRoutes.ts`.
   - Step 4 TOTP challenge state transition (`nextStep: 'TOTP'`) during normal sign-in.

2. **Retained for Historical Data:**
   - Existing user schema fields (`totpEnabled`, `totpSecretEncrypted`, `recoveryCodeHashes`) stored in Firestore (untouched to preserve data integrity).

3. **Retained for Unrelated Functionality / Cryptographic Library Support:**
   - `otpauth` package and AES-256-GCM encryption helpers in `server/crypto.ts` (retained for general encryption utility compatibility and historical record decoding).

---
## Verdict
No active user is forced through TOTP authentication during sign-in.
