# Global Repair Source Change Map
**MUN COMPUTER ERP — Precise File & Function Modification Target Matrix**

## 1. Targeted Source Files
1. **`server/firebaseAdminDb.ts`**:
   - Target: `assertRequiredAdminFirestoreWrite` and `FIRESTORE_REQUIRED_WRITE_TIMEOUT_MS`.
   - Modification: Extend timeout from `8000` to `20000` ms.
2. **`server/firestoreRepo.ts`**:
   - Target: Journal chunk persistence (`commitDomain`, `journalChunk`, manifest verification).
   - Modification: Add strict cryptographic chunk verification prior to manifest commit.
3. **`frontend/pages/LoginPage.tsx` & Auth modules**:
   - Target: 4-layer login flow and TOTP second login verification.
   - Modification: Preserve exact canonical logic; verify encryption key parity.

## 2. Forbidden Modifications (Zero-Touch Lock)
- Customer base64 photo parsers.
- Login design lock files (`docs/LOGIN-DESIGN-LOCK.md`, `frontend/css/login-lock.css`, `frontend/components/BrandLogo.tsx`).
- Existing Firestore collections and schema definitions.
