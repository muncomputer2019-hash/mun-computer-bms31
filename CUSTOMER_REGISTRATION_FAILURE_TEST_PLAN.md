# Customer Registration Failure Test Plan
**MUN COMPUTER ERP — Testing & Validation**

## 1. Test Scenarios
1. **Concurrent Multi-Instance Allocation**: Simulate 10 concurrent requests across separate server threads; verify unique customer IDs and sequential ordering.
2. **Idempotent Retry**: Submit identical `idempotencyKey` twice; verify identical `customerId` returned and counter incremented exactly once.
3. **Timeout Recovery**: Simulate network cut-off after server persistence; verify recovery endpoint returns correct reservation.
4. **Duplicate Mobile/Aadhaar & Override**: Test 409 Conflict trigger on duplicate mobile, and authorized override submission by Manager/Admin.
5. **Data Preservation**: Verify zero customer records are overwritten or lost.
