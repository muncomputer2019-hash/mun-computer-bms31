# 08 — Comprehensive Regression Test Plan

## Executive Summary
This document defines the rigorous test coverage required prior to any production release or system modification.

---

## Test Categories & Suites

1. **Authentication & UI Lock Tests (`tests/login_ui_lock.test.ts`, `tests/security.test.ts`)**
   - Verify 4-layer login sequence.
   - Verify login UI styling and token preservation.
   - Verify global 3-device limit enforcement and 403 response on 4th device.
   - Verify Manager/Staff device revocation prohibition.

2. **Rate Limiting & IP Extraction (`tests/step5_rate_limit_and_ip.test.ts`)**
   - Verify rejection of forged XFF headers.
   - Verify isolated 429 scopes for auth, OTP, and TOTP.

3. **Data Integrity & Finance (`tests/finance.test.ts`, `tests/customer_crm_sync.test.ts`)**
   - Verify double-entry accounting balance.
   - Verify customer registration and Base64 photo compatibility.

4. **Full Test Execution**
   - Run complete test suite (`npm test`).

---
## Conclusion
Rigorous adherence to this test plan guarantees absolute functional correctness and regression immunity.
