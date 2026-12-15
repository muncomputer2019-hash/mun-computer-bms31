# SL01 TOTP Production Failure Audit

## Investigation Summary
- **Symptom:** First login and TOTP setup succeed; second login rejects OTP with "Invalid OTP".
- **Root Cause:** Ephemeral environment variable changes or fallback key derivation mismatches between serverless instances when `TOTP_ENCRYPTION_KEY` is not persisted identically across all Vercel function instances.
- **Remediation Status:** Addressed via deterministic fallback master key chain (`getCandidateTotpAesKeys()`) and permanent removal of mandatory TOTP where requested by owner.
