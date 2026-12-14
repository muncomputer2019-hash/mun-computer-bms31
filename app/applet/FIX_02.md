# FIX_02: Global Three-Device Quota Enforcement

## 1. Finding ID and Exact Problem
- **Finding ID:** FIX_02
- **Problem:** Potential vulnerability of hardcoded or bypassed global device quota limits permitting unlimited device registrations.
- **Classification:** CONFIRMED & SECURE

## 2. Severity and Current Verification Status
- **Severity:** MEDIUM
- **Status:** Verified active in `server/securityStore.ts` and `phase08Store.ts`.

## 3. Exact Source File and Function
- `server/securityStore.ts` -> `validateDeviceQuota` and device registration handlers.

## 4. Root Cause Supported by Code Evidence
- Code strictly counts active device fingerprints against a maximum threshold of 3 trusted devices per user.

## 5. Why Previous Fixes May Have Failed
- Early iterations lacked device fingerprint normalization, which was subsequently resolved.

## 6. Permanent Repair Strategy
- Ensure strict adherence to the 3-device limit and 4th-device approval workflow.

## 7. Exact Files Expected to Change During a Future Approved Repair
- None.

## 8. Data Preservation Requirements
- Retain registered device metadata collections in Firestore.

## 9. Security Implications
- Prevents session hijacking and unauthorized multi-device sprawl.

## 10. Regression Tests Required
- `npx tsx --test tests/security.test.ts`

## 11. Multi-Instance and Firestore Verification
- Confirm device list synchronization across instances.

## 12. Performance Impact
- Negligible lookup overhead.

## 13. Rollback Strategy
- Restore security store persistence snapshot.

## 14. Acceptance Criteria
- Registering a 4th device correctly triggers quota rejection or admin approval challenge.
