# 05 — Integrated Permanent Repair Plan

## Executive Summary
This document outlines the coordinated, single integrated repair plan designed to eliminate recurring patch cycles and establish permanent stability.

---

## Core Repair Pillars

1. **Unified Authentication & Security Contract**
   - Preserve the exact 4-layer login sequence (`User ID/Email + Password` → `Dynamic CAPTCHA` → `Fast2SMS OTP` → `Google Authenticator TOTP`).
   - Maintain canonical login UI (`frontend/pages/LoginPage.tsx` and `frontend/css/login-lock.css`).
   - Enforce global maximum 3 approved devices across Admin, Manager, and Staff combined.

2. **Strict Transactional Persistence**
   - Enforce atomic Firestore transactions for customer records, authentication state, and financial ledgers.
   - Implement fail-closed 503 behavior on unrecoverable database outages.

3. **Dependency & Build Integrity**
   - Ensure complete parity between local development and Vercel serverless production.
   - Run full regression tests (`npm test`) on every validation cycle.

---
## Conclusion
This integrated plan replaces piecemeal fixes with a unified architectural standard.
