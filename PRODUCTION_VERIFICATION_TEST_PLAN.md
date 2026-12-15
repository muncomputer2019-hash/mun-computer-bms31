# Production Verification Test Plan

1. Verify `/api/health` returns `firebaseFrontendBackendAligned: true` and active Firestore/Storage connection statuses.
2. Execute login with Admin (`MC2627110001`) and Manager (`MC2627110002`) credentials.
3. Verify Fast2SMS OTP delivery and successful redirect to ERP Dashboard.
4. Verify customer registration, application creation, and invoice billing records persist correctly.
