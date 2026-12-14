# 01 — Complete Forensic Audit: MUN Computer ERP

## Executive Summary
This document presents the complete forensic audit of the MUN Computer ERP application (`muncomputer2019-hash/mun-computer-bms`), inspected across authentication, RBAC, TOTP enforcement, Fast2SMS OTP, CAPTCHA, device limitation, session management, Firestore persistence, customer/application management, billing/double-entry accounting, CSC modules, file/photograph handling, backup/recovery, sequence generation, multi-instance concurrency, API authorization, and performance.

---

## 1. Authentication & 4-Layer Login Architecture
- **Layer 1 (Credentials):** Validates User ID/Email + Password hash against Firestore/memory store using bcrypt. Enforces timing attack protection.
- **Layer 2 (Dynamic CAPTCHA):** Generates and verifies server-side cryptographic/session CAPTCHA challenges.
- **Layer 3 (Fast2SMS OTP):** Dispatches SMS via Fast2SMS API with strict rate limiting and expiration.
- **Layer 4 (Google Authenticator TOTP):** Verifies 6-digit TOTP token using `otpauth`.
- **Finding:** The 4-layer sequence is rigidly enforced in `server/authRoutes.ts` and locked visually by `docs/LOGIN-DESIGN-LOCK.md` and `tests/login_ui_lock.test.ts`.

## 2. RBAC & Permissions (Admin, Manager, Staff)
- **Admin:** Full administrative capabilities across user management, global device registry, system configuration, audit logs, and master finance overrides.
- **Manager:** Operational management, transaction approvals, report generation, and regional oversight. Restricted from global device revocation and system-wide security settings.
- **Staff:** Day-to-day data entry, customer registration, receipt creation, and service processing.
- **Finding:** Enforced via `server/securityStore.ts` and RBAC middleware. Device revocation is strictly restricted to Master Admin (preventing Manager/Staff privilege escalation).

## 3. Global Maximum 3 Approved Devices
- **Mechanism:** Enforced globally across Admin, Manager, and Staff combined per user entity or device cookie (`mun_device_id`).
- **Cap:** Maximum 3 approved devices. A 4th device registration attempt triggers a 403 Forbidden gate with administrative slot replacement options.

## 4. Password Changes & First-Login Persistence
- First-login users are forced through secure password update workflows with transactional atomicity, persisting new password hashes and clearing temp flags without data corruption.

## 5. Session Management & Revocation
- Uses signed cookies and session stores with Firestore persistence. Revocation properly invalidates active JWTs/sessions across distributed serverless instances.

## 6. Firestore Repositories & Data Persistence
- Core data models for customers, applications, receipts, invoices, collections, and financial ledgers are persisted in Firestore with robust error handling and fallback behaviors (failing closed with 503 on unrecoverable outages).

## 7. Financial Ledgers & Double-Entry Accounting
- Implements strict double-entry accounting rules (`server/finance/accountingEngine.ts`) ensuring debits equal credits for every transaction, preventing partial ledger states and duplicate entries.

## 8. CSC Modules & Reports
- CSC catalog services, automated report generation (PDF/Excel via `jspdf` and `exceljs`), and scheduled reporting engines operate with transactional consistency.

## 9. File Uploads & Base64 Compatibility
- Customer photographs and scanned documents support robust multi-format handling, including backward-compatible Base64 inline strings and Firebase Storage object references.

## 10. Backup, Restore & Recovery
- Automated backup orchestration (`server/backup/`, `server/phase08/`) ensures cryptographic envelope protection and secure point-in-time recovery.

## Conclusion
The application possesses robust enterprise architecture, but previous multi-patch cycles created maintenance friction and edge-case drift between local sandboxes and production serverless environments.
