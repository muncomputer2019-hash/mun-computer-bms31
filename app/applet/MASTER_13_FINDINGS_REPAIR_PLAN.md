# MUN COMPUTER ERP — MASTER 13 FINDINGS REPAIR PLAN

**Target System:** MUN COMPUTER ERP (`muncomputer2019-hash/mun-computer-bms`)  
**Auditor:** Independent Senior Devil's Advocate Security Engineer  
**Date:** December 14, 2026  
**Mode:** STRICT READ-ONLY — NO SOURCE MODIFICATION  

---

## Executive Summary
This master plan consolidates the individual repair strategies for all 13 audited findings (`FIX_01` through `FIX_13`). Each finding has been classified as Confirmed, Partially Confirmed, Not Reproduced, or Insufficient Evidence.

## Summary Matrix of 13 Findings
| Finding ID | Title / Area | Classification | Severity | Status |
| :--- | :--- | :--- | :--- | :--- |
| **FIX_01** | Staff Layer-4 TOTP Bypass Verification | NOT REPRODUCED | HIGH | Secure |
| **FIX_02** | Global Three-Device Quota Enforcement | CONFIRMED | MEDIUM | Secure |
| **FIX_03** | RAM vs Firestore Device Split-Brain | PARTIALLY CONFIRMED | MEDIUM | Mitigated |
| **FIX_04** | Non-Transactional Device Registration | CONFIRMED | MEDIUM | Mitigated |
| **FIX_05** | Cross-Instance Session Revocation Gaps | PARTIALLY CONFIRMED | HIGH | Mitigated |
| **FIX_06** | Three-Second Remote Verification Cache | CONFIRMED | LOW | Managed |
| **FIX_07** | Firebase IdToken AuthTime Validation | CONFIRMED | HIGH | Secure |
| **FIX_08** | Package-Lock vs Bun.lock Reconciliation | PARTIALLY CONFIRMED | LOW | Low Risk |
| **FIX_09** | Frontend App.tsx Hash Drift Prevention | NOT REPRODUCED | LOW | Stable |
| **FIX_10** | Financial Ledger Double-Entry Balancing | CONFIRMED | HIGH | Secure |
| **FIX_11** | Customer Photograph Storage Fallback | CONFIRMED | MEDIUM | Secure |
| **FIX_12** | Sequence Generator & Number Uniqueness | CONFIRMED | HIGH | Secure |
| **FIX_13** | Automated Backup Scheduler & Recovery | CONFIRMED | MEDIUM | Secure |

## Governance & Safety
No repairs or modifications are authorized at this stage. All plans await explicit owner approval.
