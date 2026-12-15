# SL01A Safe Repair Plan

## Actionable Recommendations
1. **Explicit Environment Configuration:** Ensure `TOTP_ENCRYPTION_KEY` and `SESSION_SECRET` are explicitly defined and persisted across all Vercel/serverless deployment instances.
2. **Deterministic Candidate Fallbacks:** Maintain the permanent fallback master key chain in `getCandidateTotpAesKeys()` (`server/crypto.ts`) to prevent any key mismatch regression.
3. **Regression Validation:** Run full test suite (`npm test`) before and after any staging verification.

---
## Final Verdict Selection:
**A. CONFIRMED ROOT CAUSE — SAFE TO REPAIR**
