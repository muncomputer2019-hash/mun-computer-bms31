# FIX_03: RAM vs Firestore Device-State Split-Brain Mitigation

## 1. Finding ID and Exact Problem
- **Finding ID:** FIX_03
- **Problem:** Potential split-brain divergence between in-memory RAM runtime state and Firestore persistence during rapid concurrent device registrations.
- **Classification:** PARTIALLY CONFIRMED

## 2. Severity and Current Verification Status
- **Severity:** MEDIUM
- **Status:** Mitigated by `server/firestoreRepo.ts` operation context coordination.

## 3. Exact Source File and Function
- `server/firestoreRepo.ts` -> `commitDomainToFirestore` and domain snapshot hydration.

## 4. Root Cause Supported by Code Evidence
- Rapid concurrent writes without operation context hashing could risk stale memory overwrites.

## 5. Why Previous Fixes May Have Failed
- Asynchronous batching without strict commit fencing.

## 6. Permanent Repair Strategy
- Enforce operation context request hashing and sequential batch commits in `firestoreRepo.ts`.

## 7. Exact Files Expected to Change During a Future Approved Repair
- `server/firestoreRepo.ts`

## 8. Data Preservation Requirements
- Preserve backup snapshots before state synchronization.

## 9. Security Implications
- Eliminates race conditions in device and user access control.

## 10. Regression Tests Required
- `npx tsx --test tests/sl004_persistence_integrity.test.ts`

## 11. Multi-Instance and Firestore Verification
- Verify cross-instance cache consistency checks.

## 12. Performance Impact
- Minimal synchronization overhead.

## 13. Rollback Strategy
- Revert repository commit helpers.

## 14. Acceptance Criteria
- Zero data loss or split-brain discrepancies during concurrent device writes.
