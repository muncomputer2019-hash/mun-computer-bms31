# Safe Repair Sequence

## Step-by-Step Controlled Implementation Plan

1. **Phase 1: Baseline Test Verification**
   - Execute full test suite (`npm test`) and typecheck (`npm run lint`) to establish pristine baseline.
2. **Phase 2: Data Safeguard Hardening**
   - Verify snapshot hydration merge logic and ensure zero overwrite risk for existing receipts and invoices.
3. **Phase 3: Serialization & Hashing Normalization**
   - Harden `stableHash()` against all edge-case types (Timestamps, Dates, Buffers).
4. **Phase 4: Staging & Regression Validation**
   - Run complete test suite and verify financial double-entry accounting ledger consistency.
5. **Phase 5: Owner Review & Approval**
   - Present complete audit and test evidence for owner sign-off prior to any production deployment.
