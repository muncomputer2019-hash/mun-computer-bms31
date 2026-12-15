# Firestore Atomic Sequence Design
**MUN COMPUTER ERP — Architecture Design**

## 1. Sequence Collection Structure
- Collection: `system_sequences`
- Document ID: `customer_MCC_{FY}`
- Fields:
  - `prefix`: `'MCC'`
  - `financialYear`: `'2025-26'`
  - `lastSerial`: `number`
  - `updatedAt`: `Timestamp`

## 2. Transactional Allocation Pattern
```ts
async function allocateCustomerSequenceAtomic(firestore: Firestore, fy: string): Promise<{ customerId: string; serial: number }> {
  const seqRef = firestore.collection('system_sequences').doc(`customer_MCC_${fy}`);
  return await firestore.runTransaction(async (transaction) => {
    const snap = await transaction.get(seqRef);
    let nextSerial = 1;
    if (snap.exists) {
      nextSerial = (Number(snap.data()?.lastSerial) || 0) + 1;
    }
    transaction.set(seqRef, { prefix: 'MCC', financialYear: fy, lastSerial: nextSerial, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    const customerId = `MCC-${fy}-${String(nextSerial).padStart(6, '0')}`;
    return { customerId, serial: nextSerial };
  });
}
```

## 3. Concurrency & Collision Safety
Firestore transactions guarantee strict optimistic concurrency control; if two serverless instances attempt to allocate simultaneously, one transaction retries automatically, ensuring zero ID collisions.
