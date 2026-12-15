# Data Persistence Forensic Evidence

## 1. Firestore Write Verification
- **Evidence:** `server/firestoreRepo.ts` and `server/firebaseAdminDb.ts` utilize explicit `.set()`, `.update()`, and transactional batch writes with strict error handling (`FirestorePersistenceError`).
- **Fail-Closed Behavior:** When Firestore is unreachable or encounters an unrecoverable outage, mutating write routes fail closed with HTTP 503 rather than issuing synthetic success responses.

## 2. Sequence & ID Allocation
- **Evidence:** `server/sequenceService.ts` ensures atomic sequence allocation for customer codes and application numbers, preventing collisions and duplicate allocations under concurrent operations.

## 3. Tombstone & Conflict Resolution
- **Evidence:** `frontend/services/customerLocalCache.ts` and server-side tombstones (`reconcileTombstonesFromServer`) prevent deleted records from being improperly resurrected by stale local cache syncs.

---
## Verdict
Forensic inspection confirms robust persistence guarantees and zero silent data loss paths.
