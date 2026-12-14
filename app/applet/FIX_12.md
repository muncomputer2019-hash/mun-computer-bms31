# FIX_12: Sequence Generator & Document Number Uniqueness

## 1. Finding ID and Exact Problem
- **Finding ID:** FIX_12
- **Problem:** Risk of duplicate document numbers or invoice sequence collisions under concurrent writes.
- **Classification:** SECURE & VERIFIED

## 2. Severity and Current Verification Status
- **Severity:** HIGH
- **Status:** Protected by atomic sequence Firestore transactions in `server/sequenceService.ts`.

## 3. Exact Source File and Function
- `server/sequenceService.ts` -> atomic sequence incrementing.

## 4. Root Cause Supported by Code Evidence
- Uses Firestore atomic transactions (`runTransaction`) to increment sequence counters without race conditions.

## 5. Why Previous Fixes May Have Failed
- Client-side timestamp-based ID generation prone to collisions.

## 6. Permanent Repair Strategy
- Maintain server-side atomic sequence generators.

## 7. Exact Files Expected to Change During a Future Approved Repair
- None.

## 8. Data Preservation Requirements
- Preserve sequence state documents in Firestore.

## 9. Security Implications
- Prevents invoice numbering gaps and tampering.

## 10. Regression Tests Required
- `npx tsx --test tests/erp.test.ts`

## 11. Multi-Instance and Firestore Verification
- Verify atomic increments under concurrent invoice creation.

## 12. Performance Impact
- Minimal transactional overhead.

## 13. Rollback Strategy
- Retry transaction on concurrent contention.

## 14. Acceptance Criteria
- 100% unique document and invoice numbers generated under load.
