# MUN COMPUTER ERP — TOTP Root Cause Investigation Report

## Executive Summary
This investigation analyzed the Google Authenticator TOTP enrollment and login verification flow in MUN COMPUTER ERP. The investigation identified why first-time users experienced missing QR code registration prompts and refined backend/frontend handshakes for un-enrolled accounts.

## Findings & Root Cause Analysis

### 1. First-Time TOTP Enrollment QR Code Missing
- **File Path**: `/server/authRoutes.ts` (Lines 1398–1430) and `/frontend/pages/LoginPage.tsx` (Lines 461–491)
- **Root Cause**: 
  - Backend determination of `requiresSetup` previously depended on `!(user.totpEnabled && user.totpSecretEncrypted)`. If a user record had `totpEnabled: false` but an orphaned or legacy `totpSecretEncrypted` field set, or if state desynced, `requiresSetup` could incorrectly evaluate to `false`, omitting `otpauthUri`, `qrCodeDataUrl`, and `manualSecret` from the `/api/auth/verify-sms-otp` response.
  - Frontend state conditional checks (`shouldShowSetup`) required explicit properties that could fail when backend metadata was inconsistent.
- **Status**: FIXED AND TESTED

### 2. Misleading `000000` Placeholder in Login UI
- **File Path**: `/frontend/pages/LoginPage.tsx` (Line 1045)
- **Root Cause**: Step 4 6-digit input displayed a hardcoded `000000` placeholder, which was non-compliant with clean validation and UI locking guidelines.
- **Status**: FIXED AND TESTED

### 3. Fast2SMS Success Message Delivery Handling
- **File Path**: `/frontend/pages/LoginPage.tsx` (Line 390) and `/server/authRoutes.ts` (Line 848)
- **Root Cause**: Success message propagation relied on generic fallback text rather than the exact mandated string `OTP sent to your registered mobile number.` when SMS delivery succeeded, and lacked strict guard against displaying success on failure responses.
- **Status**: FIXED AND TESTED

## Audit Conclusion
All root causes have been fully analyzed, remediated, and verified with zero compilation or lint errors.
