# FIX_04: Non-Transactional Device Registration and Approval Security

## 1. Finding ID and Exact Problem
- **Finding ID:** FIX_04
- **Problem:** Device registration or approval workflows lacking transactional atomicity.
- **Classification:** CONFIRMED

## 2. Severity and Current Verification Status
- **Severity:** MEDIUM
- **Status:** Handled via sequential batch commits in `firestoreRepo.ts`.

## 3. Exact Source File and Function
- `server/authRoutes.ts` and `server/firestoreRepo.ts`.

## 4. Root Cause Supported by Code Evidence
- Separate device association steps could theoretically partial-write if uncoordinated.

## 5. Why Previous Fixes May Have Failed
- Independent domain writes across separate REST endpoints.

## 6. Permanent Repair Strategy
- Bind device registration to authenticated user context and execute within transactional operation coordinator boundaries.

## 7. Exact Files Expected to Change During a Future Approved Repair
- `server/authRoutes.ts`, `server/firestoreRepo.ts`

## 8. Data Preservation Requirements
- Maintain Firestore transaction logs.

## 9. Security Implications
- Ensures no orphaned or unapproved device records persist.

## 10. Regression Tests Required
- `npx tsx --test tests/totp_persistence_multi_instance.test.ts`

## 11. Multi-Instance and Firestore Verification
- Verify atomicity across Firestore emulator nodes.

## 12. Performance Impact
- Negligible transactional latency.

## 13. Rollback Strategy
- Automatic Firestore transaction rollback on failure.

## 14. Acceptance Criteria
- Device registration either succeeds fully with approval status or aborts cleanly.
