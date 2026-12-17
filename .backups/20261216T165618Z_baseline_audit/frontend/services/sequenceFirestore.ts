import { erpApi } from './erpApi';
import { hasActiveApiSession } from './realtimeApiSync';

export const SEQUENCES_COLLECTION = 'sequences';

export function getIndianFyDashed(date = new Date()): string {
  const istOffsetMs = 330 * 60_000;
  const ist = new Date(date.getTime() + istOffsetMs);
  const year = ist.getUTCFullYear();
  const month = ist.getUTCMonth() + 1;
  const startYear = month >= 4 ? year : year - 1;
  const endShort = String(startYear + 1).slice(-2);
  return `${startYear}-${endShort}`;
}

export function getIndianFyCompact(date = new Date()): string {
  const dashed = getIndianFyDashed(date);
  const [startYear, endShort] = dashed.split('-');
  return `${startYear.slice(-2)}${endShort}`;
}

function parseMaxSuffixFromCollectionIds(ids: string[], prefix: string): number {
  let maxSeq = 0;
  for (const id of ids) {
    if (!id.startsWith(prefix)) continue;
    const suffix = id.slice(prefix.length);
    if (/^\d+$/.test(suffix)) {
      maxSeq = Math.max(maxSeq, Number(suffix));
    }
  }
  return maxSeq;
}

/**
 * Allocates the next sequential ID via authenticated backend APIs rather than
 * direct client-side Firestore `sequences/*` transactions.
 */
export async function allocateNextSequentialIdInFirestore(params: {
  seqKey: string;
  targetCollection: string;
  formatId: (seqNum: number) => string;
  minFloor?: number;
  maxScanPrefix?: string;
}): Promise<{ id: string; seqNumber: number }> {
  const minFloor = Math.max(0, Math.floor(params.minFloor ?? 0));
  if (!hasActiveApiSession()) {
    const seqNumber = minFloor + 1;
    return { id: params.formatId(seqNumber), seqNumber };
  }

  if (params.targetCollection === 'customers') {
    const reserved = await erpApi.reserveCustomerId();
    const customerId = String(reserved.data?.customerId || '').trim();
    const suffixMatch = /(\d+)$/.exec(customerId);
    const seqNumber = suffixMatch?.[1] ? Math.max(minFloor + 1, Number(suffixMatch[1])) : minFloor + 1;
    return {
      id: customerId || params.formatId(seqNumber),
      seqNumber,
    };
  }

  let observedMax = minFloor;
  try {
    if (params.targetCollection === 'applications') {
      const res = await erpApi.listApplications();
      const ids = (res.data || []).map((a) => String(a.applicationNo || '').trim());
      if (params.maxScanPrefix) {
        observedMax = Math.max(observedMax, parseMaxSuffixFromCollectionIds(ids, params.maxScanPrefix));
      } else {
        observedMax = Math.max(observedMax, ids.length);
      }
    } else if (params.targetCollection === 'payments') {
      const res = await erpApi.getFinanceLedger();
      const ids = (res.data?.payments || []).map((p) => String(p.transactionId || '').trim());
      if (params.maxScanPrefix) {
        observedMax = Math.max(observedMax, parseMaxSuffixFromCollectionIds(ids, params.maxScanPrefix));
      } else {
        observedMax = Math.max(observedMax, ids.length);
      }
    }
  } catch {
    // Fall back cleanly to minFloor + 1 if collection list isn't readable by role
  }

  const nextSeq = observedMax + 1;
  return {
    id: params.formatId(nextSeq),
    seqNumber: nextSeq,
  };
}

/**
 * Backend routes enforce monotonic sequences via Admin SDK; client sequence bumps are no-ops.
 */
export async function bumpSequenceFloorInFirestore(
  _seqKey: string,
  _floorValue: number
): Promise<void> {
  // Intentionally a no-op: backend owns sequence floors authoritatively.
}
