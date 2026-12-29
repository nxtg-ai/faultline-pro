/**
 * Scan Queue Store — async priority queue for scan operations.
 *
 * Priority tiers (lower = higher priority, processed first):
 *   0 — admin keys
 *   1 — pro keys
 *   2 — free keys
 *
 * Within the same priority level, items are processed FIFO (by createdAt).
 *
 * Waiting items are counted in places.queued. The last 500 finished ones are kept for
 * result retrieval: when a newer one needs the place, those already fetched go first, then
 * the oldest of whoever has the most.
 * Max concurrency: FAULTLINE_QUEUE_CONCURRENCY env var (default: 3).
 */

import { withEngineCommit } from '../lib/scan-access.js';
import { randomUUID } from 'node:crypto';
import { abstainScanWithoutSource } from '@nxtg/faultline/lib/verdict-guard.js';
import { scan } from '@nxtg/faultline/cli/scan.js';
import { scanInRequestMode } from '../lib/grounding.js';
import { ENGINE_VERIFY_CAP, meteredScan } from '../lib/claim-meter.js';
import { scanWithSpend } from '../lib/scan-spend.js';
import { PROVIDER_BUDGET_EXHAUSTED, providerBudgetRefuses } from '../plugins/provider-spend-cap.js';
import type { ManagedScanCostEvent } from './costs.js';
import { BusyError } from '../lib/extraction-failure.js';
import { personOfKey } from '../lib/person.js';
import { PackedJson } from '../lib/packed-json.js';
import { places, type Place } from './places.js';
import { registerAcceptedWork } from '../lib/payer-binding.js';

export type QueueItemStatus = 'pending' | 'processing' | 'completed' | 'failed' | 'cancelled';
export type QueuePriority = 0 | 1 | 2;

export interface ScanQueueItem {
  id:           string;
  keyId:        string;
  priority:     QueuePriority;
  text:         string;
  provider:     string;
  status:       QueueItemStatus;
  createdAt:    string;
  startedAt?:   string;
  completedAt?: string;
  result?:      unknown;
  error?:       string;
}

/** An item as it is kept: text and result packed, its place while it waits, and whether its owner has fetched the result. */
type KeptItem = Omit<ScanQueueItem, 'text' | 'result'> & { text: PackedJson<string>; result?: PackedJson; place?: Place; fetched?: boolean };

const isFinished = (item: KeptItem): boolean => item.status !== 'pending' && item.status !== 'processing';

export interface QueueStats {
  pending:    number;
  processing: number;
  completed:  number;
  failed:     number;
  cancelled:  number;
  total:      number;
}

/**
 * An item as read: abstainScanWithoutSource applied to its result, so a
 * definite verdict without an openable source reads as unverified. The stored
 * item is not rewritten.
 */
function guardedItem({ place: _place, fetched: _fetched, ...kept }: KeptItem): ScanQueueItem {
  const item: ScanQueueItem = { ...kept, text: kept.text.value(), ...(kept.result === undefined ? {} : { result: kept.result.value() }) } as ScanQueueItem;
  if (item.result === undefined) return item;
  const result = abstainScanWithoutSource(item.result);
  return result === item.result ? item : { ...item, result };
}

const MAX_FINISHED = 500;

export function tierToPriority(tier: 'admin' | 'pro' | 'free'): QueuePriority {
  if (tier === 'admin') return 0;
  if (tier === 'pro')   return 1;
  return 2;
}

class ScanQueue {
  /** All items — pending, processing, completed, failed, cancelled */
  private items: Map<string, KeptItem> = new Map();
  /** IDs of pending items in insertion order — sorted by priority on dequeue */
  private pendingIds: string[] = [];
  /**
   * The spend-gate tier each item was queued with, kept off the item so no
   * response shows it. An item with none counts as capped.
   */
  private tiers: Map<string, ManagedScanCostEvent['tier']> = new Map();

  private processingCount = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  get maxConcurrency(): number {
    return Math.max(1, Number(process.env.FAULTLINE_QUEUE_CONCURRENCY ?? 3));
  }

  enqueue(
    keyId: string,
    priority: QueuePriority,
    text: string,
    provider: string,
    spendCapTier?: ManagedScanCostEvent['tier'],
    person = personOfKey(keyId),
  ): ScanQueueItem {
    const place = places.queued.take(1, person);
    if (place === undefined) throw new BusyError();
    const item: KeptItem = {
      place,
      id:        randomUUID(),
      keyId,
      priority,
      text:      PackedJson.of(text),
      provider,
      status:    'pending',
      createdAt: new Date().toISOString(),
    };
    this.items.set(item.id, item);
    if (spendCapTier) this.tiers.set(item.id, spendCapTier);
    this.pendingIds.push(item.id);
    return guardedItem(item);
  }

  /** True when `keyId` has an item waiting or running (every item, not a capped listing). */
  hasOpenItemFor(keyId: string): boolean {
    for (const item of this.items.values()) {
      if (item.keyId === keyId && (item.status === 'pending' || item.status === 'processing')) return true;
    }
    return false;
  }

  cancel(id: string): boolean {
    const item = this.items.get(id);
    if (!item || item.status !== 'pending') return false;
    item.status = 'cancelled';
    item.place?.free();
    this.pendingIds = this.pendingIds.filter(pid => pid !== id);
    this.pruneFinished();
    return true;
  }

  get(id: string): ScanQueueItem | undefined {
    const item = this.items.get(id);
    return item === undefined ? undefined : guardedItem(item);
  }

  /** Its owner has the result of this item now. */
  markFetched(id: string): void {
    const item = this.items.get(id);
    if (item !== undefined && isFinished(item)) item.fetched = true;
  }

  list(keyId?: string, limit = 50): ScanQueueItem[] {
    let all = Array.from(this.items.values());
    if (keyId) all = all.filter(i => i.keyId === keyId);
    return all
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .slice(0, limit)
      .map(guardedItem);
  }

  getStats(): QueueStats {
    const counts: QueueStats = { pending: 0, processing: 0, completed: 0, failed: 0, cancelled: 0, total: 0 };
    for (const item of this.items.values()) {
      counts[item.status]++;
      counts.total++;
    }
    return counts;
  }

  /** Return position in queue (1-based) for a pending item. -1 if not pending. */
  getPosition(id: string): number {
    const at = this.pendingIds.indexOf(id);
    if (at === -1) return -1;
    // Pending items stand in the order they came; one of a higher priority goes first.
    const { priority } = this.items.get(id)!;
    return 1 + this.pendingIds.filter((other, i) => {
      const its = this.items.get(other)!.priority;
      return its < priority || (its === priority && i < at);
    }).length;
  }

  private dequeueNext(): KeptItem | null {
    let next: KeptItem | undefined;
    for (const pid of this.pendingIds) {
      const item = this.items.get(pid)!;
      if (next === undefined || item.priority < next.priority) next = item;
    }
    if (!next) return null;
    this.pendingIds = this.pendingIds.filter(id => id !== next.id);
    next.place?.free();
    next.status = 'processing';
    next.startedAt = new Date().toISOString();
    return next;
  }

  private async processItem(item: KeptItem): Promise<void> {
    this.processingCount++;
    const place = await places.background.turn();
    try {
      // No request at run time: the tier stored at enqueue decides. A refused
      // item fails without a provider call.
      if (providerBudgetRefuses(this.tiers.get(item.id))) {
        item.status = 'failed';
        item.error = PROVIDER_BUDGET_EXHAUSTED;
        return;
      }
      // Metered when it runs, against the key that queued it.
      const text = item.text.value();
      const result = await meteredScan(item.keyId, ENGINE_VERIFY_CAP, randomUUID(), item.provider,
        () => scanWithSpend({ text, provider: item.provider, keyId: item.keyId, placed: true }, () => scanInRequestMode(text, item.provider as Parameters<typeof scan>[1])));
      item.status = 'completed';
      // Stamped like every delivered scan, so the queued result names the engine commit too.
      item.result = PackedJson.of(withEngineCommit(result));
    } catch (err) {
      item.status = 'failed';
      item.error = err instanceof Error ? err.message : String(err);
    } finally {
      item.completedAt = new Date().toISOString();
      this.processingCount--;
      place.free();
      this.pruneFinished();
    }
  }

  private pruneFinished(): void {
    const finished = [...this.items.values()].filter(isFinished);
    if (finished.length <= MAX_FINISHED) return;
    const perKey = new Map<string, number>();
    for (const { keyId } of finished) perKey.set(keyId, (perKey.get(keyId) ?? 0) + 1);
    const most = Math.max(...perKey.values());
    const age = (item: KeptItem): number => Date.parse(item.completedAt ?? item.createdAt);
    const oldestOf = (some: KeptItem[]): KeptItem | undefined =>
      some.reduce<KeptItem | undefined>((oldest, item) => (oldest === undefined || age(item) < age(oldest) ? item : oldest), undefined);
    this.drop((oldestOf(finished.filter((item) => item.fetched === true)) ?? oldestOf(finished.filter((item) => perKey.get(item.keyId) === most)))!);
  }

  private drop(item: KeptItem): void {
    this.items.delete(item.id);
    this.tiers.delete(item.id);
  }

  /** The spend-gate tier stored at enqueue, or undefined when none was stored. */
  spendCapTierOf(id: string): ManagedScanCostEvent['tier'] | undefined {
    return this.tiers.get(id);
  }

  tick(): void {
    while (this.processingCount < this.maxConcurrency) {
      const item = this.dequeueNext();
      if (!item) break;
      void this.processItem(item);
    }
  }

  start(intervalMs = 1_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  reset(): void {
    this.stop();
    for (const item of this.items.values()) item.place?.free();
    this.items = new Map();
    this.pendingIds = [];
    this.processingCount = 0;
  }
}

let instance: ScanQueue | null = null;

export function getScanQueue(): ScanQueue {
  if (!instance) instance = new ScanQueue();
  return instance;
}

export function resetScanQueue(): void {
  if (instance) instance.reset();
  instance = new ScanQueue();
}

// A key with an item waiting or running has accepted work (lib/payer-binding.ts).
registerAcceptedWork('scan-queue', (keyId) => getScanQueue().hasOpenItemFor(keyId));
