# All Menu Save Endpoint Dependency Map

| Menu / Module | Frontend Handler | Backend API Endpoint | Persistence Layer / Service | Firestore Collection | Timeout / Lock Mechanism |
|---|---|---|---|---|---|
| **Customer Registration** | `CustomersCrmPage.tsx` | `/api/erp/customers/reserve-id`, `/sync` | `server/erpRoutes.ts`, `sequenceService.ts` | `erp_customers`, `sequences` | `withOperationLock`, 15s timeout |
| **Applications & CSC** | `QuickCreateModal.tsx` | `/api/erp/applications`, `/api/csc/orders` | `server/erpRoutes.ts`, `cscRoutes.ts` | `erp_applications`, `csc_orders` | `withOperationLock`, transactional batch |
| **Payments & Receipts** | `BillsReceiptsPage.tsx` | `/api/erp/payments` | `server/finance/`, `erpRoutes.ts` | `erp_payments` | `assertRequiredAdminFirestoreWrite` |
| **Financial Journal / Ledger** | `FinancialLedgerPage.tsx` | `/api/finance/journal`, `/commit` | `server/firestoreRepo.ts` (`persistJournalChunksAndManifest`) | `multi_batch_journals`, `chunks` | `assertRequiredAdminFirestoreWrite` (20s) |

---
## Dependency Analysis
All menu save operations funnel through authenticated REST endpoints into centralized domain persistence functions (`commitDomainToFirestore`, `writeOpsSliceBatch`, `persistJournalChunksAndManifest`), sharing identical Firestore write transport and timeout handlers.
