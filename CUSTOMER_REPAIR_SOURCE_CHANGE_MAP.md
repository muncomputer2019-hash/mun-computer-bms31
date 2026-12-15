# Customer Repair Source Change Map
**MUN COMPUTER ERP — Target File Modification Matrix**

1. **`server/phase03Store.ts` & `server/sequenceService.ts`**:
   - Transition sequence allocation to durable Firestore transactions.
2. **`server/erpRoutes.ts`**:
   - Update `/api/erp/customers/reserve-id` to enforce idempotency keys and Firestore-backed reservation documents.
   - Add `/api/erp/customers/verify-reservation` recovery endpoint.
3. **`frontend/pages/erp/CustomersCrmPage.tsx`**:
   - Integrate idempotency key generation and timeout recovery verification flow.
