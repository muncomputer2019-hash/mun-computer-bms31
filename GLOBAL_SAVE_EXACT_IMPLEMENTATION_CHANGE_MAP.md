# Global Save Exact Implementation Change Map

## Audited & Modified Source References
1. **Timeout Configuration:** `server/firebaseAdminDb.ts:843` (`FIRESTORE_REQUIRED_WRITE_TIMEOUT_MS = 20000`).
2. **Write Assertion Wrapper:** `server/firebaseAdminDb.ts:845–880` (`assertRequiredAdminFirestoreWrite`).
3. **Journal Chunk Persistence:** `server/firestoreRepo.ts:3045–3160` (`persistJournalChunksAndManifest`).
4. **Client Session Caching:** `frontend/App.tsx:383–410, 547–632` (`mun_cached_user_profile`).
5. **Login Authentication Fast-Path:** `server/firebaseAdminDb.ts:2948–2970` (`findAndRefreshUserByIdentifierFromFirebase`).
