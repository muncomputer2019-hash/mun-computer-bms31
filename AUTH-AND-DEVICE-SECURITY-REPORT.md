# Authentication, Session & Device Security Report

**Policy Constraints Applied:** `AGENTS.md`, `docs/LOGIN-DESIGN-LOCK.md`, Approval Gate B  

---

## 1. Authentication Flow & Design Lock (`VERIFIED SAFE`)
- **Login UI & Layout Lock (`tests/login_ui_lock.test.ts`: 3/3 PASS):** `frontend/pages/LoginPage.tsx`, `frontend/css/login-lock.css`, `frontend/components/BrandLogo.tsx`, `frontend/assets/brand.ts`, `frontend/App.tsx`, and `docs/LOGIN-DESIGN-LOCK.md` remain completely unaltered.
- **Approved Gate B Login Sequence:** `User ID/Email/Mobile + Password → Dynamic CAPTCHA → Fast2SMS OTP → Authenticated Session / Dashboard` (no blocking `DEVICE_APPROVAL_REQUIRED` gate).
- **Constant-Time & Single-Use Protections (`tests/sl01_20_hardening.test.ts`: PASS):** Unknown user IDs execute constant-time bcrypt timing parity; CAPTCHA and OTP challenges are HMAC-bound and single-use; deprecated Firebase Client Auth restoration endpoints remain disabled (`410`).

---

## 2. Session Cookie, Cold Restoration & Cap Enforcement (`FIXED AND TESTED`)
- **Cookie Security Attributes (`server/app.ts`):**
  - Session token stored exclusively in `HttpOnly` cookie `mun_session` (`SameSite=None; Secure; Partitioned` on HTTPS, `SameSite=Lax` on HTTP dev) and never exposed in browser `localStorage` or `sessionStorage`.
  - CSRF protection paired via `mun_csrf` + `X-CSRF-Token` header and `Origin` checks on state-changing mutations.
  - Sealed session tokens (`sess1.*`) enable cookie-backed cold-start session restoration across serverless instances while respecting password rotation (`passwordChangedAt`), idle expiry (60 min standard), and absolute Remember-Me hard ceiling (240 minutes / 4 hours).
- **Repair Applied (`server/authRoutes.ts`):**
  - `POST /api/auth/verify-sms-otp` now returns complete session metadata (`createdAt`, `maxAllowedExpiresAt`, `rememberMeMaxMinutes: 240`, `reauthenticated`), matching `verify-totp`.
  - Verified via `tests/phase02_master.test.ts` (`INT-01`: 7/7 PASS) and `tests/sl008_remediation_regression.test.ts` (`SL008-01` PASS).
- **Fail-Closed Outage Handling (`tests/sl007_da_p0_02_session_fail_closed.test.ts`: PASS):** Session verification (`requireAuth`, `/session-status`, `/refresh`) fails closed (`503`) on Cloud Firestore outages without leaking credentials or falling back to permissive in-memory bypasses.

---

## 3. Device Tracking & Cryptographic Key Separation (`VERIFIED SAFE`)
- **Non-Blocking Device History:** Registered devices continue tracking IP, browser, OS, and `mun_device_id` signed cookie binding (`HMAC` prevents identical User-Agent collisions and rejects tampering). Only Master Admin (`MC2627110001`) may revoke or flag suspicious devices, immediately terminating active sessions on revoked devices (`tests/sl01_20_hardening.test.ts`).
- **Key Rotation & Legacy Secret Preservation:** Dual-key decryption preserves historical AES-256-GCM encrypted TOTP secrets, Aadhaar fields, and recovery code hashes without migration or data loss (`tests/totp_persistence_multi_instance.test.ts`: 6/6 PASS).

---

## 4. Portal IDOR Hardening (`FIXED AND TESTED`)
- **Repair Applied (`server/appointmentRoutes.ts`):** Removed `appointments.VIEW` bypass in `isPortalAppointmentOwner()` so `/api/appointments/my/*` enforces strict record ownership. Verified `AUDITOR` and unrelated `STAFF` receive `403` (`SL008-02` PASS).

---

## 5. Gate B Policy Conflict on Legacy TOTP Auto-Enroll Tests (`BLOCKED — OWNER APPROVAL REQUIRED`)
- `tests/persistence_password.test.ts` (`0/2`) and `tests/phase8_1_security_hardening.test.ts` (`Task 3`) expect `verify-sms-otp` to auto-populate `totpSecretEncrypted` and halt for 4th-layer TOTP enrollment. Because **Approval Gate B** intentionally omits forced TOTP enrollment during SMS login (`testAuthHelper.ts` & `sl01_20_hardening.test.ts`), these legacy assertions remain unmodified pending owner direction.
