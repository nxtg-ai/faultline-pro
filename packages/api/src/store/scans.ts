import { abstainScanWithoutSource, assertValidScanResult } from '@nxtg/faultline/lib/verdict-guard.js';
import { randomUUID } from 'node:crypto';
import { PackedJson } from '../lib/packed-json.js';

export interface StoredScan {
  id: string;
  keyId: string;
  text: string;
  result: Record<string, unknown>;
  scannedAt: string;
}

/**
 * A stored scan as read: abstainScanWithoutSource applied to its result, so a
 * definite verdict stored without an openable source reads as unverified. The
 * stored entry is not rewritten.
 */
function guarded(entry: StoredScan): StoredScan {
  const result = abstainScanWithoutSource(entry.result);
  return result === entry.result ? entry : { ...entry, result };
}

/** A stored scan as it is kept: text and result packed. */
interface KeptScan { id: string; keyId: string; scannedAt: string; text: PackedJson<string>; result: PackedJson<Record<string, unknown>> }

const opened = ({ id, keyId, scannedAt, text, result }: KeptScan): StoredScan =>
  guarded({ id, keyId, text: text.value(), result: result.value(), scannedAt });

/** The last scans, for the routes that take a scan id: a newer one takes the place of the oldest. */
class ScanStore {
  private scans: KeptScan[] = [];
  private readonly MAX = 200;

  /** Store a scan. `id` lets a route bill the scan under its id before it is stored. */
  record(keyId: string, text: string, result: Record<string, unknown>, id: string = randomUUID()): StoredScan {
    assertValidScanResult(result);
    const entry: StoredScan = {
      id,
      keyId,
      text,
      result,
      scannedAt: new Date().toISOString(),
    };
    this.scans.push({ id, keyId, scannedAt: entry.scannedAt, text: PackedJson.of(text), result: PackedJson.of(result) });
    if (this.scans.length > this.MAX) this.scans.shift();
    return entry;
  }

  list(keyId?: string, limit = 50): StoredScan[] {
    const filtered = keyId ? this.scans.filter((s) => s.keyId === keyId) : this.scans;
    return filtered.slice(-limit).map(opened);
  }

  getById(id: string): StoredScan | undefined {
    const entry = this.scans.find((s) => s.id === id);
    return entry === undefined ? undefined : opened(entry);
  }

  reset(): void {
    this.scans = [];
  }

  get size(): number {
    return this.scans.length;
  }
}

let instance: ScanStore | null = null;

export function getScanStore(): ScanStore {
  if (!instance) instance = new ScanStore();
  return instance;
}

export function resetScanStore(): void {
  instance?.reset();
  instance = new ScanStore();
}
