# First vs Second Login Comparison

| Step / Attribute | First Login (Enrollment) | Second Login (Verification) |
|---|---|---|
| **Secret Source** | Newly generated via `OTPAuth.Secret` | Decrypted from Firestore `totpSecretEncrypted` |
| **totpEnabled Flag** | False initially, set to `True` upon success | Must be `True` |
| **Decryption Requirement** | Encrypted prior to persistence | Decrypted via `decryptTotpSecret()` |
| **Time Window** | Validated via `totp.validate()` | Validated via `totp.validate({ window: 1 })` |

---
## Conclusion
Both login phases rely on identical cryptographic and validation helpers, ensuring behavioral parity when encryption keys remain consistent.
