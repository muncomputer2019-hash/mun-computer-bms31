# Required Test Matrix

| Test Suite / Scope | Target Component / Module | Verification Method | Pass Criteria |
|---|---|---|---|
| **Authentication & Auth Flow** | Credentials, CAPTCHA, Fast2SMS OTP | `tests/security.test.ts`, `tests/login_ui_lock.test.ts` | 100% Pass |
| **Double-Entry Accounting** | Financial Ledger & Journal | `tests/finance.test.ts` | Debits === Credits |
| **Data Persistence & Sync** | Firestore Repository & Snapshot Hydration | `tests/customer_crm_sync.test.ts`, `tests/erp.test.ts` | Zero Data Loss |
| **Journal Chunking & Timeouts** | Multi-Batch Journal & Retry Logic | `tests/firebase_backup.test.ts` | Verified Chunks |
| **Static Security & Linting** | TypeScript Typecheck & Build | `npm run lint`, `npm run build` | Zero Errors |
