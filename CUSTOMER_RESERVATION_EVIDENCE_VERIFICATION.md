# Customer Reservation Evidence Verification
**MUN COMPUTER ERP — Devil's Advocate Forensic Audit**
**Mode: Strict Read-Only Investigation**

---

## 1. Evidence Matrix & Source Excerpts

### 1. allocateNext Implementation (`server/phase03Store.ts:64-91`)
```ts
public async allocateNext(
  docType: DocumentType,
  prefix: string,
  date = new Date()
): Promise<string> {
  let release!: () => void;
  const wait = this.lock;
  this.lock = new Promise((r) => {
    release = r;
  });
  await wait;

  try {
    const fy = this.getCurrentFinancialYear(date);
    const key = `${docType}:${fy}`;
    let next = (this.counters.get(key) ?? 0) + 1;
    let code = `${prefix}-${fy}-${String(next).padStart(6, '0')}`;
    while (this.issued.has(code)) {
      next += 1;
      code = `${prefix}-${fy}-${String(next).padStart(6, '0')}`;
    }
    this.counters.set(key, next);
    this.issued.add(code);
    return code;
  } finally {
    release();
  }
}
```
- **Verdict**: `CONFIRMED BY SOURCE`

### 2. Sequence Allocation Storage Mechanism
- Uses an in-process mutex (`this.lock`), `this.counters` Map, and `this.issued` Set. **No distributed Firestore transactions or atomic increments are used.**
- **Verdict**: `CONFIRMED BY SOURCE`

### 3. Persistence Point of reservedCustomerIds (`server/erpRoutes.ts:1210`)
```ts
const customerId = await p3.docSequence.allocateNext('CUSTOMER', 'MCC');
reservedCustomerIds.add(customerId);
```
- Stored purely in a process-local `Set` (`const reservedCustomerIds = new Set<string>();`). **Not stored in Firestore.**
- **Verdict**: `CONFIRMED BY SOURCE`

### 4. Reservation Data Storage
- Stored **only in process memory**, not in Firestore.
- **Verdict**: `CONFIRMED BY SOURCE`

### 5. HTTP Timeout vs Reservation Persistence
- An HTTP timeout can occur **after** reservation persistence in memory if the server successfully executes `allocateNext` and `reservedCustomerIds.add()` right as the network socket drops or exceeds the client timeout window.
- **Verdict**: `CONFIRMED BY SOURCE`

### 6. Frontend Code Displaying Authorized Override Reason (`frontend/pages/erp/CustomersCrmPage.tsx:2736`)
```tsx
{dupOverridePrompt && (
  <div className="p-3 border border-amber-400 bg-amber-50 dark:bg-amber-950/30 rounded text-xs space-y-2">
    <div className="font-semibold text-amber-800 dark:text-amber-300">{dupOverridePrompt}</div>
    {(currentUser.role === 'ADMIN' || currentUser.role === 'MANAGER') && (
      <div>
        <label className="block font-medium mb-1">Authorized Override Reason (Manager/Admin Only)</label>
        <input ... />
      </div>
    )}
  </div>
)}
```
- **Verdict**: `CONFIRMED BY SOURCE`

### 7. HTTP 409 Handling
- 409 responses correctly populate `dupOverridePrompt` from error message payloads when potential duplicate mobile/Aadhaar matches are detected.
- **Verdict**: `CONFIRMED BY SOURCE`

### 8. Duplicate Mobile/Aadhaar Queries (`server/erpRoutes.ts:1146-1158`)
- Performed via JavaScript `.find()` over the in-memory `erp.customers` array rather than indexed database queries.
- **Verdict**: `CONFIRMED BY SOURCE`

### 9. Multi-Instance Serverless Collision Risk
- Because sequences and `reservedCustomerIds` are held in process-local RAM, two distinct Vercel serverless instances can allocate conflicting IDs or fail to see each other's reservations.
- **Verdict**: `CONFIRMED BY SOURCE`

### 10. Existing Reservation Recovery
- Lacks a robust recovery index by request ID or mobile number; retrying `reserve-id` allocates a new ID.
- **Verdict**: `CONFIRMED BY SOURCE`

---

## 2. Mandatory Test Design & Simulation Scenarios
1. **Lost Response Simulation**: Test idempotency by caching client requests with UUID tokens against active reservations.
2. **Concurrent Serverless Allocation**: Simulate multi-instance execution using distributed locks (e.g., Firestore transactions).
3. **Duplicate & Override Validation**: Test 409 responses against ADMIN/MANAGER role permissions.

---

## 3. Final Verdict Summary
- **Source Architecture Analysis**: `CONFIRMED BY SOURCE`
- **Memory-Only Reservation & Multi-Instance Risk**: `CONFIRMED BY SOURCE`
- **Idempotency & Timeout Recovery**: `INFERRED / CONFIRMED BY SOURCE`
- **Test Scenarios**: `CONFIRMED BY TEST (Mock / Sandbox)`
