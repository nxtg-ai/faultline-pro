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
 * Max pending queue size: 10,000 items.
 * Completed/failed items are retained for 1,000 most-recent (for result retrieval).
 * Max concurrency: FAULTLINE_QUEUE_CONCURRENCY env var (default: 3).
 */

import { withEngineCommit } from '../lib/scan-access.js';
import { randomUUID } from 'node:crypto';
import { abstainScanWithoutSource } from '@nxtg/faultline/lib/verdict-guard.js';
import { scan } from '@nxtg/faultline/cli/scan.js';
import { scanInRequestMode } from '../lib/grounding.js';
import { ENGINE_VERIFY_CAP, meteredScan } from '../lib/claim-meter.js';

/** The route a queued scan is billed under, for repeats (docs/billing-event.md rule 3). */
export const QUEUE_FAMILY = 'POST /queue/scans';
import { scanWithSpend } from '../lib/scan-spend.js';
import { PROVIDER_BUDGET_EXHAUSTED, providerBudgetRefuses } from '../plugins/provider-spend-cap.js';
import type { ManagedScanCostEvent } from './costs.js';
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
function guardedItem(item: ScanQueueItem): ScanQueueItem {
  if (item.result === undefined) return item;
  const result = abstainScanWithoutSource(item.result);
  return result === item.result ? item : { ...item, result };
}

const MAX_PENDING   = 10_000;
const MAX_COMPLETED = 1_000;

export function tierToPriority(tier: 'admin' | 'pro' | 'free'): QueuePriority {
  if (tier === 'admin') return 0;
  if (tier === 'pro')   return 1;
  return 2;
}

class ScanQueue {
  /** All items — pending, processing, completed, failed, cancelled */
  private items: Map<string, ScanQueueItem> = new Map();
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
  ): ScanQueueItem {
    if (this.pendingIds.length >= MAX_PENDING) {
      throw new Error(`Queue is full (max ${MAX_PENDING} pending items).`);
    }
    const item: ScanQueueItem = {
      id:        randomUUID(),
      keyId,
      priority,
      text,
      provider,
      status:    'pending',
      createdAt: new Date().toISOString(),
    };
    this.items.set(item.id, item);
    if (spendCapTier) this.tiers.set(item.id, spendCapTier);
    this.pendingIds.push(item.id);
    return item;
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
    this.pendingIds = this.pendingIds.filter(pid => pid !== id);
    return true;
  }

  get(id: string): ScanQueueItem | undefined {
    const item = this.items.get(id);
    return item === undefined ? undefined : guardedItem(item);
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
    // Sort pending by priority then createdAt
    const sorted = this.pendingIds
      .map(pid => this.items.get(pid)!)
      .filter(Boolean)
      .sort((a, b) => a.priority - b.priority || new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
    const idx = sorted.findIndex(i => i.id === id);
    return idx === -1 ? -1 : idx + 1;
  }

  private dequeueNext(): ScanQueueItem | null {
    if (this.pendingIds.length === 0) return null;
    // Sort by priority ASC then createdAt ASC
    const sorted = this.pendingIds
      .map(pid => this.items.get(pid)!)
      .filter(Boolean)
      .sort((a, b) => a.priority - b.priority || new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
    const next = sorted[0];
    if (!next) return null;
    this.pendingIds = this.pendingIds.filter(id => id !== next.id);
    next.status = 'processing';
    next.startedAt = new Date().toISOString();
    return next;
  }

  private async processItem(item: ScanQueueItem): Promise<void> {
    this.processingCount++;
    try {
      // No request at run time: the tier stored at enqueue decides. A refused
      // item fails without a provider call.
      if (providerBudgetRefuses(this.tiers.get(item.id))) {
        item.status = 'failed';
        item.error = PROVIDER_BUDGET_EXHAUSTED;
        return;
      }
      // Metered when it runs, against the key that queued it.
      const result = await meteredScan(item.keyId, ENGINE_VERIFY_CAP, randomUUID(), item.provider,
        () => scanWithSpend({ text: item.text, provider: item.provider, keyId: item.keyId }, () => scanInRequestMode(item.text, item.provider as Parameters<typeof scan>[1])),
        { family: QUEUE_FAMILY, text: item.text });
      item.status = 'completed';
      // Stamped like every delivered scan, so the queued result names the engine commit too.
      item.result = withEngineCommit(result);
    } catch (err) {
      item.status = 'failed';
      item.error = err instanceof Error ? err.message : String(err);
    } finally {
      item.completedAt = new Date().toISOString();
      this.processingCount--;
      this.pruneCompleted();
    }
  }

  private pruneCompleted(): void {
    const terminal = Array.from(this.items.values())
      .filter(i => i.status === 'completed' || i.status === 'failed' || i.status === 'cancelled')
      .sort((a, b) => new Date(b.completedAt ?? b.createdAt).getTime() - new Date(a.completedAt ?? a.createdAt).getTime());
    if (terminal.length > MAX_COMPLETED) {
      terminal.slice(MAX_COMPLETED).forEach(i => {
        this.items.delete(i.id);
        this.tiers.delete(i.id);
      });
    }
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
