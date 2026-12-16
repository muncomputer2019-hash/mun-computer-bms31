import test from 'node:test';
import assert from 'node:assert/strict';
import { FirestorePersistenceError } from '../server/firebaseAdminDb.js';
import {
  pushShardedBundleOps,
  reconstructShardedBundle,
  SELF_HEAL_LOG_SECTIONS,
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

function buildAuxFixture(bundle: Record<string, unknown>) {
  const ops: Array<{ collection: string; id: string; data?: Record<string, unknown>; delete?: boolean }> = [];
  pushShardedBundleOps(ops, {
    manifestCollection: 'masterSettings',
    manifestId: 'erpWorkflowAux',
    shardCollection: 'masterSettingsShards',
    bundle,
  });
  const manifest = structuredClone(ops.find((o) => o.collection === 'masterSettings' && o.id === 'erpWorkflowAux')!.data!);
  const shardDocs = ops
    .filter((o) => o.collection === 'masterSettingsShards')
    .map((o) => ({ id: o.id, data: structuredClone(o.data || {}) }));
  return { manifest, shardDocs };
}

test('Log self-healing: activities 67 expected vs 68 in shards is preserved (no data loss) when opted in', () => {
  const activities = Array.from({ length: 68 }, (_, i) => ({ id: i + 1, action: `a${i}` }));
  const { manifest, shardDocs } = buildAuxFixture({ activities });
  (manifest.shardRefs as Record<string, { count: number }>).activities.count = 67;

  assert.throws(
    () => reconstructShardedBundle(undefined, manifest, shardDocs),
    (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'FIRESTORE_CHUNK_CORRUPT'
  );

  const repairs: ReconstructShardedBundleArrayRepair[] = [];
  const rebuilt = reconstructShardedBundle(undefined, manifest, shardDocs, {
    selfHealArraySections: SELF_HEAL_LOG_SECTIONS,
    onArrayCountRepaired: (i) => repairs.push(i),
  });
  assert.equal((rebuilt.activities as unknown[]).length, 68);
  assert.equal(repairs[0].expectedCount, 67);
  assert.equal(repairs[0].actualCount, 68);
});

test('Log self-healing never accepts FEWER items than the manifest (possible data loss)', () => {
  const activities = Array.from({ length: 5 }, (_, i) => ({ id: i + 1 }));
  const { manifest, shardDocs } = buildAuxFixture({ activities });
  (manifest.shardRefs as Record<string, { count: number }>).activities.count = 9;
  assert.throws(
    () => reconstructShardedBundle(undefined, manifest, shardDocs, { selfHealArraySections: SELF_HEAL_LOG_SECTIONS }),
    (err: unknown) => err instanceof FirestorePersistenceError && err.code === 'FIRESTORE_CHUNK_CORRUPT'
  );
});

test('Log self-healing dedupes by auditId/reminderId and keeps distinct records sharing a numeric id', () => {
  const { manifest, shardDocs } = buildAuxFixture({
    paymentAuditLogs: [{ auditId: 'A1' }, { auditId: 'A1' }, { auditId: 'A2' }],
    reminderEvents: [{ reminderId: 'R1' }, { reminderId: 'R1' }],
    activities: [{ id: 7, action: 'first' }, { id: 7, action: 'second' }, { id: 7, action: 'first' }],
  });
  for (const k of ['paymentAuditLogs', 'reminderEvents', 'activities']) {
    (manifest.shardRefs as Record<string, { count: number }>)[k].count = 1;
  }
  const rebuilt = reconstructShardedBundle(undefined, manifest, shardDocs, {
    selfHealArraySections: SELF_HEAL_LOG_SECTIONS,
  });
  assert.deepEqual(rebuilt.paymentAuditLogs, [{ auditId: 'A1' }, { auditId: 'A2' }]);
  assert.deepEqual(rebuilt.reminderEvents, [{ reminderId: 'R1' }]);
  assert.deepEqual(rebuilt.activities, [{ id: 7, action: 'first' }, { id: 7, action: 'second' }]);
});
