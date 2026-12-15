# Global Repair Source Change Map
**MUN COMPUTER ERP — Precise File & Function Modification Target Matrix**

1. **`server/firebaseAdminDb.ts`**:
   - `assertRequiredAdminFirestoreWrite`: Timeout extended to 45,000ms; added automatic retry backoff for transient timeouts (`MAX_WRITE_RETRIES = 2`).
2. **`server/firestoreRepo.ts`**:
   - Journal chunk persistence, manifest verification, and orphan chunk protection.
3. **Frontend Save Handlers**:
   - Standardized loading states, submission locks, and guaranteed finally cleanup.
