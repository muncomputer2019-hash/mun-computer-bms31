import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import {
  FieldPath as AdminFieldPath,
  FieldValue as AdminFieldValue,
  GeoPoint as AdminGeoPoint,
  Timestamp as AdminTimestamp,
  initializeFirestore,
} from 'firebase-admin/firestore';
import {
  Bytes as ClientBytes,
  FieldPath as ClientFieldPath,
  GeoPoint as ClientGeoPoint,
  Timestamp as ClientTimestamp,
  arrayUnion as clientArrayUnion,
  deleteField as clientDeleteField,
  increment as clientIncrement,
  serverTimestamp as clientServerTimestamp,
  vector as clientVector,
} from 'firebase/firestore';
import { SecurityStore } from '../server/securityStore.js';
import { Phase03Store } from '../server/phase03Store.js';
import { ErpStore } from '../server/erpStore.js';
import { CscStore } from '../server/cscStore.js';
import { AnnapurnaStore } from '../server/annapurnaStore.js';
import { FinanceStore } from '../server/finance/financeStore.js';
import { ReportStore } from '../server/reports/reportStore.js';
import { Phase08Store } from '../server/phase08/phase08Store.js';
import { QaStore } from '../server/phase09/qaStore.js';
import { stripUndefinedDeep } from '../server/firebaseAdminDb.js';
import {
  captureDomainSnapshots,
  fastCloneSnapshotValue,
  markDocCommitted,
  restoreDomainSnapshots,
  type StoreBundle,
} from '../server/firestoreRepo.js';

function createBundle(): StoreBundle {
  const securityStore = new SecurityStore();
  const phase03Store = new Phase03Store();
  const erpStore = new ErpStore(securityStore, phase03Store);
  const cscStore = new CscStore();
  const annapurnaStore = new AnnapurnaStore();
  const financeStore = new FinanceStore(securityStore, phase03Store, erpStore);
  const reportStore = new ReportStore();
  const phase08Store = new Phase08Store(securityStore, phase03Store, erpStore, financeStore, reportStore, {
    cscStore,
    annapurnaStore,
  });
  const qaStore = new QaStore();
  return {
    securityStore,
    phase03Store,
    erpStore,
    cscStore,
    annapurnaStore,
    financeStore,
    reportStore,
    phase08Store,
    qaStore,
  };
}

describe('SL-08: Firestore Special-Type Snapshot Compatibility', () => {
  test('fastCloneSnapshotValue preserves Admin & Client SDK Timestamp, GeoPoint, Bytes, VectorValue, DocumentReference, FieldValue, and FieldPath', async () => {
    const app = initializeApp({ projectId: 'sl08-test-project' }, `sl08-${Date.now()}`);
    const db = initializeFirestore(app);
    try {
      const adminTs = AdminTimestamp.fromMillis(1734000000456);
      const adminGp = new AdminGeoPoint(24.1234, 88.5678);
      const docRef = db.collection('erp_customers').doc('MCC-2026-27-000001');
      const colRef = db.collection('erp_customers');
      const fvServer = AdminFieldValue.serverTimestamp();
      const fvDelete = AdminFieldValue.delete();
      const fvInc = AdminFieldValue.increment(7);
      const fvUnion = AdminFieldValue.arrayUnion('tag-1', 'tag-2');
      const fvRemove = AdminFieldValue.arrayRemove('old-tag');
      const adminVec = AdminFieldValue.vector([0.25, 0.5, 0.75]);
      const adminFp = new AdminFieldPath('profile', 'address');

      const clientTs = ClientTimestamp.fromMillis(1734000000789);
      const clientGp = new ClientGeoPoint(22.5726, 88.3639);
      const clientBytes = ClientBytes.fromUint8Array(new Uint8Array([10, 20, 30, 40]));
      const clientFvServer = clientServerTimestamp();
      const clientFvDelete = clientDeleteField();
      const clientFvInc = clientIncrement(3);
      const clientFvUnion = clientArrayUnion('x');
      const clientVec = clientVector([1.5, 2.5]);
      const clientFp = new ClientFieldPath('meta', 'updatedAt');

      const source: Record<string, unknown> = {
        adminTs,
        adminGp,
        docRef,
        colRef,
        fvServer,
        fvDelete,
        fvInc,
        fvUnion,
        fvRemove,
        adminVec,
        adminFp,
        clientTs,
        clientGp,
        clientBytes,
        clientFvServer,
        clientFvDelete,
        clientFvInc,
        clientFvUnion,
        clientVec,
        clientFp,
        nestedList: [adminTs, adminGp, docRef, clientBytes],
      };
      source.self = source;

      const cloned = fastCloneSnapshotValue(source);
      assert.equal(cloned.self, cloned);

      // Admin Timestamp
      const cAdminTs = cloned.adminTs as AdminTimestamp;
      assert.notEqual(cAdminTs, adminTs);
      assert.ok(cAdminTs instanceof AdminTimestamp);
      assert.equal(cAdminTs.toMillis(), adminTs.toMillis());
      assert.equal(cAdminTs.isEqual(adminTs), true);

      // Admin GeoPoint
      const cAdminGp = cloned.adminGp as AdminGeoPoint;
      assert.notEqual(cAdminGp, adminGp);
      assert.ok(cAdminGp instanceof AdminGeoPoint);
      assert.equal(cAdminGp.latitude, 24.1234);
      assert.equal(cAdminGp.longitude, 88.5678);
      assert.equal(cAdminGp.isEqual(adminGp), true);

      // DocumentReference & CollectionReference (no DataCloneError)
      assert.equal(cloned.docRef, docRef);
      assert.equal((cloned.docRef as typeof docRef).path, 'erp_customers/MCC-2026-27-000001');
      assert.equal(cloned.colRef, colRef);
      assert.equal((cloned.colRef as typeof colRef).path, 'erp_customers');

      // Admin FieldValue & VectorValue & FieldPath
      assert.ok(cloned.fvServer instanceof AdminFieldValue);
      assert.ok(cloned.fvDelete instanceof AdminFieldValue);
      assert.ok(cloned.fvInc instanceof AdminFieldValue);
      assert.ok(cloned.fvUnion instanceof AdminFieldValue);
      assert.ok(cloned.fvRemove instanceof AdminFieldValue);
      assert.equal((cloned.fvServer as AdminFieldValue).isEqual(fvServer), true);
      const cAdminVec = cloned.adminVec as typeof adminVec;
      assert.notEqual(cAdminVec, adminVec);
      assert.equal(cAdminVec.isEqual(adminVec), true);
      assert.deepEqual(cAdminVec.toArray(), [0.25, 0.5, 0.75]);
      assert.ok(cloned.adminFp instanceof AdminFieldPath);
      assert.equal((cloned.adminFp as AdminFieldPath).isEqual(adminFp), true);

      // Client SDK types
      const cClientTs = cloned.clientTs as ClientTimestamp;
      assert.notEqual(cClientTs, clientTs);
      assert.ok(cClientTs instanceof ClientTimestamp);
      assert.equal(cClientTs.toMillis(), clientTs.toMillis());

      const cClientGp = cloned.clientGp as ClientGeoPoint;
      assert.notEqual(cClientGp, clientGp);
      assert.ok(cClientGp instanceof ClientGeoPoint);
      assert.equal(cClientGp.latitude, 22.5726);
      assert.equal(cClientGp.longitude, 88.3639);

      const cClientBytes = cloned.clientBytes as ClientBytes;
      assert.notEqual(cClientBytes, clientBytes);
      assert.ok(cClientBytes instanceof ClientBytes);
      assert.deepEqual(Array.from(cClientBytes.toUint8Array()), [10, 20, 30, 40]);

      assert.equal((cloned.clientFvServer as typeof clientFvServer).isEqual(clientFvServer), true);
      assert.equal((cloned.clientFvDelete as typeof clientFvDelete).isEqual(clientFvDelete), true);
      assert.equal((cloned.clientFvInc as typeof clientFvInc).isEqual(clientFvInc), true);
      assert.equal((cloned.clientFvUnion as typeof clientFvUnion).isEqual(clientFvUnion), true);
      assert.notEqual(cloned.clientVec, clientVec);
      assert.equal((cloned.clientVec as typeof clientVec).isEqual(clientVec), true);
      assert.ok(cloned.clientFp instanceof ClientFieldPath);
    } finally {
      await deleteApp(app);
    }
  });

  test('stripUndefinedDeep strips undefined keys without corrupting Date, Buffer, Uint8Array, or Firestore special types', async () => {
    const app = initializeApp({ projectId: 'sl08-strip-test' }, `sl08-strip-${Date.now()}`);
    const db = initializeFirestore(app);
    try {
      const nowDate = new Date('2026-12-13T10:00:00.000Z');
      const buf = Buffer.from('mun-buffer');
      const u8 = new Uint8Array([1, 2, 3]);
      const ts = AdminTimestamp.fromMillis(1734000000123);
      const gp = new AdminGeoPoint(23.1, 87.2);
      const docRef = db.collection('applications').doc('APP-001');
      const fv = AdminFieldValue.serverTimestamp();
      const vec = AdminFieldValue.vector([0.1, 0.2]);
      const clientBytes = ClientBytes.fromUint8Array(new Uint8Array([7, 8, 9]));

      const input = {
        keep: 'yes',
        drop: undefined,
        nowDate,
        buf,
        u8,
        ts,
        gp,
        docRef,
        fv,
        vec,
        clientBytes,
        nested: { a: 1, b: undefined, ts },
        arr: [ts, { x: 1, y: undefined }],
      };

      const cleaned = stripUndefinedDeep(input);
      assert.equal('drop' in cleaned, false);
      assert.equal('b' in cleaned.nested, false);
      assert.equal('y' in (cleaned.arr[1] as Record<string, unknown>), false);
      assert.ok(cleaned.nowDate instanceof Date);
      assert.equal(cleaned.nowDate.toISOString(), '2026-12-13T10:00:00.000Z');
      assert.ok(Buffer.isBuffer(cleaned.buf));
      assert.equal(cleaned.buf.toString('utf8'), 'mun-buffer');
      assert.ok(cleaned.u8 instanceof Uint8Array);
      assert.ok(cleaned.ts instanceof AdminTimestamp);
      assert.ok(cleaned.gp instanceof AdminGeoPoint);
      assert.equal(cleaned.docRef, docRef);
      assert.ok(cleaned.fv instanceof AdminFieldValue);
      assert.equal(cleaned.vec, vec);
      assert.ok(cleaned.clientBytes instanceof ClientBytes);
    } finally {
      await deleteApp(app);
    }
  });

  test('captureDomainSnapshots, restoreDomainSnapshots, ErpStore/CscStore hydration, and markDocCommitted handle Firestore special types without errors', async () => {
    const app = initializeApp({ projectId: 'sl08-domain-test' }, `sl08-domain-${Date.now()}`);
    const db = initializeFirestore(app);
    try {
      const bundle = createBundle();
      const ts = AdminTimestamp.fromMillis(1734000000999);
      const gp = new AdminGeoPoint(24.09, 88.25);
      const docRef = db.collection('branches').doc('BR-01');
      const vec = AdminFieldValue.vector([0.5, 0.5]);

      const customer = {
        id: 1,
        customerId: 'MCC-2026-27-000001',
        fullName: 'SL08 Original Customer',
        mobile: '9876543210',
        createdAt: ts,
        updatedAt: '2026-12-13T00:00:00.000Z',
        geoLocation: gp,
        branchRef: docRef,
        embedding: vec,
      };

      bundle.erpStore.hydrateSnapshot(
        { customers: [customer as never] },
        { exactRestore: true }
      );
      bundle.cscStore.hydrateSnapshot(
        { customers: [{ ...customer, district: 'Murshidabad' } as never] },
        { exactRestore: false }
      );

      assert.ok((bundle.erpStore.customers[0] as unknown as { createdAt: unknown }).createdAt instanceof AdminTimestamp);
      assert.ok((bundle.cscStore.customers[0] as unknown as { geoLocation: unknown }).geoLocation instanceof AdminGeoPoint);

      // Hash tracking with Firestore special types must not crash or corrupt
      markDocCommitted(bundle, 'erp_customers', customer.customerId, customer as unknown as Record<string, unknown>);

      const preSnap = captureDomainSnapshots(['erp', 'csc'], bundle);
      bundle.erpStore.customers[0].fullName = 'Mutated Name';
      bundle.cscStore.customers[0].fullName = 'Mutated CSC Name';

      restoreDomainSnapshots(bundle, preSnap);
      assert.equal(bundle.erpStore.customers[0].fullName, 'SL08 Original Customer');
      assert.equal(bundle.cscStore.customers[0].fullName, 'SL08 Original Customer');
      assert.ok((bundle.erpStore.customers[0] as unknown as { createdAt: unknown }).createdAt instanceof AdminTimestamp);
      assert.ok((bundle.erpStore.customers[0] as unknown as { geoLocation: unknown }).geoLocation instanceof AdminGeoPoint);
      assert.equal((bundle.erpStore.customers[0] as unknown as { branchRef: unknown }).branchRef, docRef);
    } finally {
      await deleteApp(app);
    }
  });
});
