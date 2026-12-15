# Save Lifecycle Trace Table

| Workflow | UI Action / Handler | API Endpoint | Backend Service / Route | Firestore Collection | Authoritative? | Fail-Closed? |
|---|---|---|---|---|---|---|
| **Customer Save** | `CustomersCrmPage.tsx` | `/api/erp/customers/sync` | `server/erpRoutes.ts` | `erp_customers` | Yes | Yes (503) |
| **Application Submit** | `QuickCreateModal.tsx` | `/api/erp/applications` | `server/erpRoutes.ts` | `erp_applications` | Yes | Yes (503) |
| **CSC Order** | CSC Workspaces | `/api/csc/orders` | `server/cscRoutes.ts` | `csc_orders` | Yes | Yes (503) |
| **Payment / Receipt** | `BillsReceiptsPage.tsx` | `/api/erp/payments` | `server/finance/` | `erp_payments` | Yes | Yes (503) |
| **Financial Ledger** | `FinancialLedgerPage.tsx` | `/api/finance/journal` | `server/finance/accountingEngine.ts` | `financial_ledgers` | Yes | Yes (503) |

---
## Trace Summary
Every write operation flows through authenticated REST endpoints with strict permission checks, atomic locking, and Firestore write confirmation before returning success to the client.
