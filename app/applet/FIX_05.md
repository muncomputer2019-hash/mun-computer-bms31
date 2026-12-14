# FIX_05: Cross-Instance Session Revocation Gaps

## 1. Finding ID and Exact Problem
- **Finding ID:** FIX_05
- **Problem:** Potential propagation delay when revoking active sessions across multi-instance clustered servers.
- **Classification:** PARTIALLY CONFIRMED

## 2. Severity and Current Verification Status
- **Severity:** HIGH
- **Status:** Mitigated by authoritative server-side session checks in `server/app.ts`.

## 3. Exact Source File and Function
- `server/app.ts` -> session verification middleware and `firebaseAdminDb.ts`.

## 4. Root Cause Supported by Code Evidence
- Local memory session caching without immediate invalidation triggers on remote logout.

## 5. Why Previous Fixes May Have Failed
- Relying solely on JWT expiration without revocation check lists.

## 6. Permanent Repair Strategy
- Enforce authoritative session validation against Firestore/security store on sensitive requests.

## 7. Exact Files Expected to Change During a Future Approved Repair
- `server/app.ts`, `server/firebaseAdminDb.ts`

## 8. Data Preservation Requirements
- Retain session blacklist and revocation timestamps.

## 9. Security Implications
- Prevents replayed session usage after user logout.

## 10. Regression Tests Required
- `npx tsx --test tests/role_listeners_and_auth.test.ts`

## 11. Multi-Instance and Firestore Verification
- Test logout on Instance A and immediate access rejection on Instance B.

## 12. Performance Impact
- Slight database query check per authenticated request.

## 13. Rollback Strategy
- Revert session middleware checks if latency exceeds tolerance.

## 14. Acceptance Criteria
- Revoked sessions are rejected instantly across all server instances.
