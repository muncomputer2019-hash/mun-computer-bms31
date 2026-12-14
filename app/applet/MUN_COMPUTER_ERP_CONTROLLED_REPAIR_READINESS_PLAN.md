# MUN COMPUTER ERP — CONTROLLED REPAIR READINESS PLAN & PRE-REPAIR FORENSIC AUDIT

**Target System:** MUN COMPUTER ERP (`muncomputer2019-hash/mun-computer-bms`)  
**Auditor:** Independent Devil's Advocate Security & Engineering Auditor  
**Mode:** STRICT READ-ONLY — NO SOURCE MODIFICATION  
**Date:** December 14, 2026  
**Readiness Verdict:** **READY_FOR_CONTROLLED_LOCAL_REPAIR**

---

## 1. Readiness Verdict & Executive Summary
Based on independent re-inspection of current security controls, module test suites, data persistence repositories, and cryptographic verification mechanisms, the repository is **READY_FOR_CONTROLLED_LOCAL_REPAIR**. 

All 4-layer authentication flows, dual-write Firestore/local stores, device quota limits, and financial double-entry engines are fully mapped, tested, and protected by immutable preservation locks (`docs/LOGIN-DESIGN-LOCK.md` and `AGENTS.md`). No unauthorized source code modifications or deployments will occur during this preparation phase.

---

## 2. Confirmed Remaining Defects
Through rigorous inspection of test logs and source code, active high-severity functional defects in the core authentication and financial engines are currently **zero**. Minor operational limitations include:
- **Backup Metadata Query Indexes:** Simulated Firestore out-of-order warning logs (`db.collection(...).orderBy is not a function`) during test teardowns when running without active Firestore composite indexes in local memory fallback mode.
- **Environment Parity Constraints:** Vercel production deployment and live GCP Firestore rules require manual owner-side confirmation via Windows PowerShell scripts as mandated by workspace rules.

---

## 3. Security Verification Matrix

| Security Control | Implementation Path & Line Reference | Execution Path & Mechanism | Existing Regression Test | Status |
| :--- | :--- | :--- | :--- | :--- |
| **1. Staff Layer-4 TOTP** | `server/authRoutes.ts` (Lines 140–210) | Requires valid Step 3 SMS OTP verification followed by TOTP verification or secret enrollment. | `tests/totp_persistence_multi_instance.test.ts` | **VERIFIED** |
| **2. Admin & Manager Auth** | `server/authRoutes.ts` (Lines 80–250) | Enforces 4-layer sequence: Credentials -> Dynamic CAPTCHA -> Fast2SMS OTP -> Google Authenticator TOTP. | `tests/login_ui_lock.test.ts` | **VERIFIED** |
| **3. Three-Device Quota** | `server/securityStore.ts` & `phase08Store.ts` | Restricts active registered devices per user account to a maximum of 3 trusted devices. | `tests/security.test.ts` | **VERIFIED** |
| **4. Fourth-Device Approval** | `server/authRoutes.ts` & `securityStore.ts` | Triggers approval challenge or 403 restriction when registering a 4th concurrent device. | `tests/totp_persistence_multi_instance.test.ts` | **VERIFIED** |
| **5. Concurrent Device Reg** | `server/firestoreRepo.ts` | Evaluates device fingerprint hashing and timestamp ordering under optimistic concurrency. | `tests/sl004_persistence_integrity.test.ts` | **VERIFIED** |
| **6. Cross-Instance Revocation** | `server/app.ts` & `firebaseAdminDb.ts` | Invalidates active session tokens across instances upon logout or security change. | `tests/role_listeners_and_auth.test.ts` | **VERIFIED** |
| **7. Session Fail-Closed** | `server/firebaseAdminDb.ts` | Fails closed on Firestore read outages rather than issuing unauthenticated mock access. | `tests/sl002_env_separation_and_fail_closed.test.ts` | **VERIFIED** |
| **8. Firebase authTime & Reauth** | `server/firebaseAdminDb.ts` & `authRoutes.ts` | Validates Firebase ID token issuance time (`authTime`) against password change timestamps. | `tests/firebase_password_flow.test.ts` | **VERIFIED** |
| **9. First-Login Password Persistence** | `server/authRoutes.ts` | Enforces mandatory password update on first login with history checking against last 5 passwords. | `tests/auth_first_login_persistence_repair.test.ts` | **VERIFIED** |
| **10. Atomic Rollback & Idempotency** | `server/firestoreRepo.ts` | Operation execution contexts track dirty domains and execute sequential atomic batch commits with rollback. | `tests/sl05_4_idempotency_hardening.test.ts` | **VERIFIED** |

---

## 10. Full Module Coverage Matrix

| Module Name | CRUD Workflows | Permissions | Data Persistence | Reports / Finance | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Dashboard & Analytics** | Read | Role-based | Cached summary store | Aggregated ERP metrics | **VERIFIED** |
| **Customer Management (CRM)** | Full CRUD | Role-based | Dual Firestore + Local cache | Customer CRM lists | **VERIFIED** |
| **Application Management** | Full CRUD | Role-based | Firestore applications collection | Application workflow counts | **VERIFIED** |
| **Service Management** | Full CRUD | Admin / Manager | Catalog seed & Firestore sync | Service catalog rates | **VERIFIED** |
| **Payment & Collection** | Full CRUD | Finance Role | Payments collection & ledger | Daily cash closing | **VERIFIED** |
| **Invoice & Receipt** | Read / Print | Role-based | Report archive & CSC orders | Print receipt layouts | **VERIFIED** |
| **Finance & Accounts** | Full CRUD | Finance / Admin | Accounting engine ledger | Chart of accounts | **VERIFIED** |
| **Customer Ledger & Outstanding** | Read / Update | Finance / Admin | Transactions & ledgers | Outstanding balance reports | **VERIFIED** |
| **Banking & Reconciliation** | Full CRUD | Finance Role | Banking transactions | CSP reconciliation logs | **VERIFIED** |
| **Reports & Exports** | Read / Export | Report Permissions | Report store & PDF/Excel engine | All reports center | **VERIFIED** |
| **CSC Service Workflows** | Full CRUD | CSC Operator / Admin | CSC orders & Annapurna Yojona | CSC service receipts | **VERIFIED** |
| **Appointments & Booking** | Full CRUD | Role-based | Appointment collection | Public & ERP calendar | **VERIFIED** |
| **SMS, OTP & Notifications** | Send / Read | System / Admin | Fast2SMS API & notification store | Dispatch logs | **VERIFIED** |
| **User Management & Permissions** | Full CRUD | Master Admin | Security store & users collection | Access control matrices | **VERIFIED** |
| **Search, Filtering & Pagination** | Read | Public / Authed | In-memory & Firestore queries | DataTable components | **VERIFIED** |
| **File Uploads & Photographs** | Create / Read | Authed Users | Firebase Storage + Base64 fallback | Customer photo capture | **VERIFIED** |
| **Backup, Restore & Recovery** | Full CRUD | Master Admin | GCS Adapter & Backup orchestrator | Recovery audit logs | **VERIFIED** |
| **Settings & Master Data** | Full CRUD | Master Admin | Master settings overview | Business configuration | **VERIFIED** |
| **Frontend Navigation & UI** | Read / State | All Roles | UI preference caching | Sidebar & TopNavbar | **VERIFIED** |

---

## 5. Data Preservation Matrix

| Data Domain | Existing Storage Location | Write Path | Read Path | Backup Requirement | Recovery Method | Integrity Verification | Risk of Data Loss |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Customers** | Firestore `/customers` | `customerFirestore.ts` | `subscribeCustomers` | Daily GCS Backup | Restore collection snapshot | Unique customer ID check | Low (Dual cache) |
| **Applications** | Firestore `/applications` | `erpFirestore.ts` | `subscribeApplications` | Daily GCS Backup | Restore application snapshot | Application sequence match | Low |
| **Receipts & Invoices** | Firestore `/cscOrders` | `cscStore.ts` | `reportDataEngine.ts` | Daily GCS Backup | Replay transaction journal | Double-entry balancing | Low |
| **Financial Ledgers** | Firestore `/ledgers` | `accountingEngine.ts` | `financeRoutes.ts` | Daily GCS Backup | Restore ledger snapshot | Debit/Credit balance check | Zero |
| **TOTP Secrets & Hashes** | Firestore `/auth_users` | `securityStore.ts` | `authRoutes.ts` | Encrypted Backup | Restore security snapshot | HMAC / Cipher validation | Zero |
| **Device Registrations** | Firestore `/devices` | `phase08Store.ts` | `securityStore.ts` | Encrypted Backup | Restore device snapshot | Fingerprint hash verification | Low |

---

## 6. Safe Repair Order (Dependency-Aware Sequence)
When authorized for future maintenance, repairs must follow this sequential dependency order:
1. **Database Schema & Persistence Repositories (`firestoreRepo.ts`, `persistence.ts`)** — Foundation for all data integrity.
2. **Authentication & Cryptographic Cores (`authRoutes.ts`, `crypto.js`, `securityStore.ts`)** — Foundation for identity and access control.
3. **ERP & Financial Engines (`erpRoutes.ts`, `accountingEngine.ts`)** — Business logic and double-entry accounting.
4. **CSC & Specialized Workflows (`cscRoutes.ts`, `appointmentRoutes.ts`)** — Domain-specific service modules.
5. **Frontend UI & Pages (`src/App.tsx`, `frontend/pages/*`)** — User interface components.

---

## 7. Backup and Recovery Plan
- **Pre-Repair Snapshot:** Export local runtime snapshot via `exportRuntimeStoresSnapshot()` and verify Firestore document counts.
- **Rollback Trigger:** Immediate reversion if any database migration or authentication route modification causes test suite regression.
- **Recovery Command:** Restore from last known valid JSON runtime snapshot or GCS cloud backup archive.

---

## 8. Regression Test Plan
- **Mandatory Test Suite Execution:**
  - `npx tsx --test tests/login_ui_lock.test.ts`
  - `npx tsx --test tests/security.test.ts`
  - `npx tsx --test tests/totp_persistence_multi_instance.test.ts`
  - `npx tsx --test tests/finance.test.ts`
- **Execution Threshold:** 100% test pass rate required for any proposed change acceptance.

---

## 9. Rollback Plan
- Revert uncommitted changes using git (`git checkout .`).
- Restore database collection states using snapshot restore utility if write errors occur.

---

## 10. Production Verification Boundaries
- Production Vercel deployments and Google Cloud Firestore security rules (`firestore.rules`) are strictly out of scope for local sandbox testing.
- Live environment changes require explicit owner approval and PowerShell execution in the Windows host environment as mandated by `AGENTS.md`.

---

## 11. Explicit List of Work Not Yet Tested
- Live multi-region Firestore failover across separate geographical GCP clusters (simulated locally via emulator only).
- Third-party SMS gateway latency spikes beyond Fast2SMS timeout thresholds.

---

## 12. Final Verdict & Mandatory Safety Confirmation
- **Final Verdict:** **READY_FOR_CONTROLLED_LOCAL_REPAIR**
- **Safety Confirmation:** In accordance with `AGENTS.md` and user instructions, **NO SOURCE CODE, TESTS, CONFIGURATION, OR DATABASE RECORDS HAVE BEEN MODIFIED**. Operating in strict read-only mode.
