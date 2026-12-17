const FIRESTORE_FIELD_VALUE_CLASS_NAMES = new Set([
  'FieldValue',
  'FieldTransform',
  'NumericFieldTransform',
  'ServerTimestampTransform',
  'DeleteTransform',
  'NumericIncrementTransform',
  'ArrayUnionTransform',
  'ArrayRemoveTransform',
  'ServerTimestampFieldValueImpl',
  'DeleteFieldValueImpl',
  'NumericIncrementFieldValueImpl',
  'ArrayUnionFieldValueImpl',
  'ArrayRemoveFieldValueImpl',
]);

function hasPrototypeConstructorName(obj: object, targetNames: ReadonlySet<string>): boolean {
  let proto = Object.getPrototypeOf(obj);
  let depth = 0;
  while (proto && proto !== Object.prototype && depth < 8) {
    const ctorName = (proto as { constructor?: { name?: unknown } }).constructor?.name;
    if (typeof ctorName === 'string' && targetNames.has(ctorName)) {
      return true;
    }
    proto = Object.getPrototypeOf(proto);
    depth += 1;
  }
  return false;
}

export function isFirestoreFieldValueLike(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  if (!proto || proto === Object.prototype) return false;
  if (hasPrototypeConstructorName(value, FIRESTORE_FIELD_VALUE_CLASS_NAMES)) {
    return true;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.isEqual === 'function' &&
    (typeof obj._methodName === 'string' || typeof obj.methodName === 'string')
  );
}

export function isFirestoreReferenceLike(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  if (!proto || proto === Object.prototype) return false;
  const ctorName = (value as { constructor?: { name?: unknown } }).constructor?.name;
  const obj = value as Record<string, unknown>;
  if (
    (ctorName === 'DocumentReference' || ctorName === 'CollectionReference') &&
    typeof obj.path === 'string'
  ) {
    return true;
  }
  return (
    typeof obj.path === 'string' &&
    typeof obj.id === 'string' &&
    (Boolean(obj.firestore) || typeof obj.get === 'function' || typeof obj.onSnapshot === 'function')
  );
}

export function isFirestoreFieldPathLike(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  if (!proto || proto === Object.prototype) return false;
  const ctorName = (value as { constructor?: { name?: unknown } }).constructor?.name;
  const obj = value as Record<string, unknown>;
  return (
    (ctorName === 'FieldPath' || hasPrototypeConstructorName(value, new Set(['FieldPath', 'Path']))) &&
    typeof obj.isEqual === 'function' &&
    typeof obj.toString === 'function'
  );
}

/**
 * Clones mutable containers deeply (arrays, plain objects, Date, Map, Set, RegExp, ArrayBuffer/TypedArrays)
 * and Firestore special types (Timestamp, GeoPoint, Bytes/Blob, VectorValue, DocumentReference,
 * CollectionReference, FieldValue, FieldPath) while sharing immutable JS primitives
 * (including Base64 photo strings and large service text fields).
 * Falls back to structuredClone for other cloneable exotic class instances.
 */
export function fastCloneSnapshotValue<T>(value: T, seen = new WeakMap<object, unknown>()): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  const obj = value as unknown as object;
  if (seen.has(obj)) {
    return seen.get(obj) as T;
  }
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    seen.set(obj, out);
    for (let i = 0; i < value.length; i++) {
      if (i in value) {
        const item = value[i];
        out[i] = item === null || typeof item !== 'object' ? item : fastCloneSnapshotValue(item, seen);
      }
    }
    return out as unknown as T;
  }

  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    const out = (proto === null ? Object.create(null) : {}) as Record<string, unknown>;
    seen.set(obj, out);
    const src = value as Record<string, unknown>;
    const keys = Object.keys(src);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const v = src[k];
      out[k] = v === null || typeof v !== 'object' ? v : fastCloneSnapshotValue(v, seen);
    }
    return out as T;
  }

  if (value instanceof Date) {
    return new Date(value.getTime()) as unknown as T;
  }
  if (value instanceof RegExp) {
    const re = new RegExp(value.source, value.flags);
    re.lastIndex = value.lastIndex;
    return re as unknown as T;
  }
  if (value instanceof Map) {
    const out = new Map();
    seen.set(obj, out);
    value.forEach((v, k) => {
      out.set(fastCloneSnapshotValue(k, seen), fastCloneSnapshotValue(v, seen));
    });
    return out as unknown as T;
  }
  if (value instanceof Set) {
    const out = new Set();
    seen.set(obj, out);
    value.forEach((v) => {
      out.add(fastCloneSnapshotValue(v, seen));
    });
    return out as unknown as T;
  }
  if (value instanceof ArrayBuffer) {
    return value.slice(0) as unknown as T;
  }
  if (ArrayBuffer.isView(value)) {
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) {
      return Buffer.from(value) as unknown as T;
    }
    if (value instanceof DataView) {
      return new DataView(
        value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
      ) as unknown as T;
    }
    const view = value as unknown as Uint8Array;
    if (typeof view.slice === 'function') {
      return view.slice() as unknown as T;
    }
    return structuredClone(value);
  }

  const record = value as Record<string, unknown>;
  const ctor = (value as { constructor?: unknown }).constructor;
  const ctorName = typeof ctor === 'function' ? ctor.name : '';

  // Firestore Timestamp (firebase-admin/firestore & firebase/firestore)
  if (
    (ctorName === 'Timestamp' || typeof record.toDate === 'function') &&
    (typeof record.seconds === 'number' || typeof record._seconds === 'number') &&
    (typeof record.nanoseconds === 'number' || typeof record._nanoseconds === 'number')
  ) {
    const s = typeof record.seconds === 'number' ? record.seconds : (record._seconds as number);
    const ns =
      typeof record.nanoseconds === 'number'
        ? record.nanoseconds
        : (record._nanoseconds as number);
    if (typeof ctor === 'function' && ctor !== Object) {
      try {
        const cloned = new (ctor as new (sec: number, nsec: number) => unknown)(s, ns);
        if (cloned && typeof (cloned as { toDate?: unknown }).toDate === 'function') {
          seen.set(obj, cloned);
          return cloned as T;
        }
      } catch {
        // Fallback to prototype-preserving copy below
      }
    }
    const cloned = Object.create(proto) as Record<string, unknown>;
    seen.set(obj, cloned);
    for (const k of Object.keys(record)) {
      cloned[k] = fastCloneSnapshotValue(record[k], seen);
    }
    return cloned as unknown as T;
  }

  // Firestore GeoPoint (firebase-admin/firestore & firebase/firestore)
  if (
    (ctorName === 'GeoPoint' || typeof record.isEqual === 'function') &&
    typeof record.latitude === 'number' &&
    typeof record.longitude === 'number'
  ) {
    if (typeof ctor === 'function' && ctor !== Object) {
      try {
        const cloned = new (ctor as new (lat: number, lng: number) => unknown)(
          record.latitude,
          record.longitude
        );
        seen.set(obj, cloned);
        return cloned as T;
      } catch {
        // Fallback to prototype-preserving copy below
      }
    }
    const cloned = Object.create(proto) as Record<string, unknown>;
    seen.set(obj, cloned);
    for (const k of Object.keys(record)) {
      cloned[k] = fastCloneSnapshotValue(record[k], seen);
    }
    return cloned as unknown as T;
  }

  // Firestore Bytes / Blob (firebase/firestore)
  if (
    (ctorName === 'Bytes' || ctorName === 'Blob') &&
    (typeof record.toUint8Array === 'function' || typeof record.toBase64 === 'function')
  ) {
    const ctorWithStatics = ctor as {
      fromUint8Array?: (bytes: Uint8Array) => unknown;
      fromBase64String?: (b64: string) => unknown;
    };
    if (
      typeof record.toUint8Array === 'function' &&
      typeof ctorWithStatics?.fromUint8Array === 'function'
    ) {
      const cloned = ctorWithStatics.fromUint8Array(
        (record as { toUint8Array: () => Uint8Array }).toUint8Array().slice()
      );
      seen.set(obj, cloned);
      return cloned as T;
    }
    if (
      typeof record.toBase64 === 'function' &&
      typeof ctorWithStatics?.fromBase64String === 'function'
    ) {
      const cloned = ctorWithStatics.fromBase64String(
        String((record as { toBase64: () => string }).toBase64())
      );
      seen.set(obj, cloned);
      return cloned as T;
    }
  }

  // Firestore VectorValue
  if (ctorName === 'VectorValue' && typeof record.toArray === 'function') {
    if (typeof ctor === 'function' && ctor !== Object) {
      try {
        const cloned = new (ctor as new (values: number[]) => unknown)(
          (record as { toArray: () => number[] }).toArray().slice()
        );
        seen.set(obj, cloned);
        return cloned as T;
      } catch {
        // Fallback below
      }
    }
  }

  // Firestore immutable reference / sentinel / path objects
  if (
    isFirestoreReferenceLike(value) ||
    isFirestoreFieldValueLike(value) ||
    isFirestoreFieldPathLike(value)
  ) {
    seen.set(obj, value);
    return value;
  }

  return structuredClone(value);
}
