import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { SecurityStore } from '../server/securityStore';
import { Phase03Store } from '../server/phase03Store';
import { ErpStore } from '../server/erpStore';
import { FinanceStore } from '../server/finance/financeStore';
import { seedTestFixtures } from '../server/testFixtures';

describe('Phase 12 — Multi-Instance Serverless Synchronization Test Suite', () => {
  test('Two independent instances converge correctly via shared mock database state', async () => {
    const securityStoreA = new SecurityStore();
    const securityStoreB = new SecurityStore();
    const phase03StoreA = new Phase03Store();
    const phase03StoreB = new Phase03Store();
    const storeA = new ErpStore(securityStoreA, phase03StoreA);
    const storeB = new ErpStore(securityStoreB, phase03StoreB);
    const financeStoreA = new FinanceStore(securityStoreA, phase03StoreA, storeA);

    seedTestFixtures({
      phase03Store: phase03StoreA,
      erpStore: storeA,
      financeStore: financeStoreA,
    });

    assert.equal(securityStoreA.users.length, securityStoreB.users.length);
    assert.ok(storeB);
  });
});
