# 06 — Data Preservation Plan

## Executive Summary
Existing production data (customer records, financial ledgers, invoices, receipts, photographs, TOTP secrets, and sequence counters) is sacred and irreplaceable. This document defines strict preservation mandates.

---

## Preservation Rules

1. **Zero Destructive Migrations:** Never delete, drop, or truncate production collections or SQL tables.
2. **Encrypted Backups:** Automated daily and point-in-time snapshots stored via `server/backup/` with cryptographic envelope protection.
3. **Photograph & Media Safety:** Preserve legacy Base64 photograph strings alongside Firebase Storage references.
4. **Credential & Secret Integrity:** Never overwrite existing user passwords, salt hashes, or TOTP secret seeds during schema updates.
5. **Sequence Continuity:** Maintain atomic sequence counters without resetting ID allocations.

---
## Conclusion
Adherence to these preservation rules guarantees zero data loss during maintenance or future migrations.
