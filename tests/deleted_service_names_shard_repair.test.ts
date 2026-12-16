import test from 'node:test';
import assert from 'node:assert/strict';
import { FirestorePersistenceError } from '../server/firebaseAdminDb.js';
import {
  pushShardedBundleOps,
  reconstructShardedBundle,
  type ReconstructShardedBundleArrayRepair,
} from '../server/firestoreRepo.js';

test('Self-heals deletedServiceNames manifest count mismatch (expected 3, reconstructed 10) without losing items', () => {
  const tenNames = [
    'pan card find',
    'aadhaar update',
    'voter card reprint',
    'ration card apply',
    'income certificate',
    'caste certificate',
    'domicile certificate',
    'birth certificate',
    'death certificate',
    'trade license',
  ];

  const ops: Array<{ collection: string; id: string; data?: Record<string, unknown>; delete?: boolean }> = [];
  pushShardedBundleOps(ops, {
    manifestCollection: 'masterSettings',
    manifestId: 'erpWorkflowAux',
    shardCollection: 'masterSettingsShards',
    bundle: {
      deletedServiceNames: tenNames,
      activities: [{ id: 1 }],
    },
  });

  const manifestOp = ops.find((o) => o.collection === 'masterSettings' && o.id === 'erpWorkflowAux')!;
  const shardDocs = ops
    .filter((o) => o.collection === 'masterSettingsShards')
    .map((o) => ({ id: o.id, data: structuredClone(o.data || {}) }));

  // Simulate the exact production skew: manifest says expected count = 3 while shard has 10 items
  const skewedManifest = structuredClone(manifestOp.data!);
  (skewedManifest.shardRefs as Record<string, { count: number }>).deletedServiceNames.count = 3;

  // Without opt-in self-healing, strict mode still throws FIRESTORE_CHUNK_CORRUPT
  assert.throws(
    () => reconstructShardedBundle(undefined, skewedManifest, shardDocs),
    (err: unknown) =>
      err instanceof FirestorePersistenceError &&
      err.code === 'FIRESTORE_CHUNK_CORRUPT' &&
      err.message.includes('expected 3, reconstructed 10')
  );

  // With tombstone self-healing enabled, all 10 deleted service names are preserved
  const repairs: ReconstructShardedBundleArrayRepair[] = [];
  const rebuilt = reconstructShardedBundle(undefined, skewedManifest, shardDocs, {
    selfHealArraySections: new Set([
      'deletedServiceNames',
      'deletedCategoryCodes',
      'deletedSubcategoryCodes',
      'deletedApplicationNos',
    ]),
    onArrayCountRepaired: (info) => repairs.push(info),
  });

  assert.deepEqual(rebuilt.deletedServiceNames, tenNames);
  assert.equal(repairs.length, 1);
  assert.equal(repairs[0].sectionKey, 'deletedServiceNames');
  assert.equal(repairs[0].expectedCount, 3);
  assert.equal(repairs[0].actualCount, 10);
  assert.equal(repairs[0].rawReconstructedCount, 10);
});

test('Self-healing normalizes/deduplicates string tombstones while keeping non-tombstone sections strictly guarded', () => {
  const ops: Array<{ collection: string; id: string; data?: Record<string, unknown>; delete?: boolean }> = [];
  pushShardedBundleOps(ops, {
    manifestCollection: 'masterSettings',
    manifestId: 'erpWorkflowAux',
    shardCollection: 'masterSettingsShards',
    bundle: {
      deletedServiceNames: ['  PAN Card   Find ', 'pan card find', 'Voter Card'],
      activities: [{ id: 1 }, { id: 2 }],
    },
  });

  const manifestOp = ops.find((o) => o.collection === 'masterSettings' && o.id === 'erpWorkflowAux')!;
  const shardDocs = ops
    .filter((o) => o.collection === 'masterSettingsShards')
    .map((o) => ({ id: o.id, data: structuredClone(o.data || {}) }));

  // Skew deletedServiceNames count -> heals and deduplicates to 2 unique normalized names
  const skewedTombstone = structuredClone(manifestOp.data!);
  (skewedTombstone.shardRefs as Record<string, { count: number }>).deletedServiceNames.count = 1;
  const repairs: ReconstructShardedBundleArrayRepair[] = [];
  const rebuilt = reconstructShardedBundle(undefined, skewedTombstone, shardDocs, {
    selfHealArraySections: new Set(['deletedServiceNames']),
    onArrayCountRepaired: (info) => repairs.push(info),
  });
  assert.deepEqual(rebuilt.deletedServiceNames, ['pan card find', 'voter card']);
  assert.equal(repairs[0].actualCount, 2);
  assert.equal(repairs[0].rawReconstructedCount, 3);

  // Skew non-tombstone section (activities) -> MUST STILL throw FIRESTORE_CHUNK_CORRUPT
  const skewedActivities = structuredClone(manifestOp.data!);
  (skewedActivities.shardRefs as Record<string, { count: number }>).activities.count = 1;
  assert.throws(
    () =>
      reconstructShardedBundle(undefined, skewedActivities, shardDocs, {
        selfHealArraySections: new Set(['deletedServiceNames']),
      }),
    (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'FIRESTORE_CHUNK_CORRUPT'
  );

  // Missing tombstone shard -> MUST STILL throw FIRESTORE_CHUNK_MISSING
  const withoutDeletedShard = shardDocs.filter((d) => !d.id.includes('deletedServiceNames'));
  assert.throws(
    () =>
      reconstructShardedBundle(undefined, skewedTombstone, withoutDeletedShard, {
        selfHealArraySections: new Set(['deletedServiceNames']),
      }),
    (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'FIRESTORE_CHUNK_MISSING'
  );
});
