import { randomUUID } from 'node:crypto';
import { scanInRequestMode } from '../lib/grounding.js';
import { scanWithSpend } from '../lib/scan-spend.js';
import { BusyError } from '../lib/extraction-failure.js';
import { PackedJson } from '../lib/packed-json.js';
import { personOfKey } from '../lib/person.js';
import { places, type Place } from './places.js';
import { fireWebhookEvent, webhookSafeData, keyIsLive, sanitizeErrorText } from './webhooks.js';
import type { WebhookEventOwner } from './webhooks.js';
import { getAuditLogger } from './audit.js';
import { fetchOutbound } from '../lib/outbound-url.js';
import { ENGINE_VERIFY_CAP, meteredScan } from '../lib/claim-meter.js';
import { PROVIDER_BUDGET_EXHAUSTED, providerBudgetRefuses } from '../plugins/provider-spend-cap.js';
import type { ManagedScanCostEvent } from './costs.js';
import { registerAcceptedWork } from '../lib/payer-binding.js';

// ─── Types ─────────────────────────────────────────────────────────────────

export type Provider = 'gemini' | 'openai' | 'claude' | 'perplexity' | 'mock';
export type JobStatus = 'active' | 'paused';

export interface Job {
  id: string;
  text: string;
  provider?: Provider;
  schedule: string;
  intervalMs: number;
  webhookUrl?: string;
  createdAt: string;
  lastRunAt: string | null;
  nextRunAt: string;
  status: JobStatus;
  runCount: number;
  /** Set when the last run was skipped or failed before it finished. */
  lastError?: string;
}

type SpendCapTier = ManagedScanCostEvent['tier'];

// ─── Schedule parsing ──────────────────────────────────────────────────────

export function parseIntervalMs(schedule: string): number {
  const m = /^\*\/(\d+)\s+\*\s+\*\s+\*\s+\*$/.exec(schedule.trim());
  if (m) return parseInt(m[1], 10) * 60_000;
  if (schedule.trim() === '* * * * *') return 60_000;
  return 60 * 60_000; // default: 1 hour for unrecognised
}

// ─── JobStore ──────────────────────────────────────────────────────────────

class JobStore {
  private jobs = new Map<string, Job>();
  private held = new Map<string, Place>();
  /** Who created each job, kept off the Job so listings never show it. */
  private owners = new Map<string, { keyId: string; caller: string | null }>();
  /**
   * The spend-gate tier each job was created with, kept off the Job like its
   * owner. A job with none (created before tiers were stored) counts as capped.
   */
  private tiers = new Map<string, SpendCapTier>();

  create(options: {
    text: string;
    provider?: Provider;
    schedule: string;
    webhookUrl?: string;
    owner?: { keyId: string; caller: string | null };
    spendCapTier?: SpendCapTier;
    person?: string;
  }): Job {
    const { text, provider, schedule, webhookUrl, owner, spendCapTier, person = owner === undefined ? undefined : personOfKey(owner.keyId) } = options;
    const place = places.standing.take(1, person);
    if (place === undefined) throw new BusyError(3_600, 'There is no place for another recurring job. Delete one first.');
    const packed = PackedJson.of(text);
    const intervalMs = parseIntervalMs(schedule);
    const now = new Date().toISOString();
    const job: Job = {
      id: randomUUID(),
      /** Kept packed, opened when it is read. */
      get text() { return packed.value(); },
      provider,
      schedule,
      intervalMs,
      webhookUrl,
      createdAt: now,
      lastRunAt: null,
      nextRunAt: new Date(Date.now() + intervalMs).toISOString(),
      status: 'active',
      runCount: 0,
    };
    this.jobs.set(job.id, job);
    this.held.set(job.id, place);
    if (owner) this.owners.set(job.id, owner);
    if (spendCapTier) this.tiers.set(job.id, spendCapTier);
    return job;
  }

  /** The spend-gate tier stored at creation, or undefined for a job created before tiers were stored. */
  spendCapTierOf(id: string): SpendCapTier | undefined {
    return this.tiers.get(id);
  }

  list(): Job[] {
    return Array.from(this.jobs.values());
  }

  /** The jobs created by `keyId`. */
  listOwnedBy(keyId: string): Job[] {
    return this.list().filter((j) => this.owners.get(j.id)?.keyId === keyId);
  }

  get(id: string): Job | null {
    return this.jobs.get(id) ?? null;
  }

  /** The job's owner for webhook delivery; null (delivered to no one) when unknown. */
  ownerOf(id: string): WebhookEventOwner {
    return this.owners.get(id) ?? null;
  }

  delete(id: string): boolean {
    this.owners.delete(id);
    this.tiers.delete(id);
    this.held.get(id)?.free();
    this.held.delete(id);
    return this.jobs.delete(id);
  }

  get size(): number {
    return this.jobs.size;
  }

  update(id: string, patch: Partial<Job>): void {
    const job = this.jobs.get(id);
    if (!job) return;
    Object.assign(job, patch);
  }

  reset(): void {
    for (const id of [...this.jobs.keys()]) this.delete(id);
  }
}

// ─── JobScheduler ──────────────────────────────────────────────────────────

class JobScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private _setIntervalFn: typeof setInterval = setInterval;
  private _clearIntervalFn: typeof clearInterval = clearInterval;

  setIntervalFn(fn: typeof setInterval): void {
    this._setIntervalFn = fn;
  }

  setClearIntervalFn(fn: typeof clearInterval): void {
    this._clearIntervalFn = fn;
  }

  start(tickMs = 60_000): void {
    if (this.timer) return; // already running
    this.timer = this._setIntervalFn(() => {
      void this.tick();
    }, tickMs);
  }

  stop(): void {
    if (this.timer) {
      this._clearIntervalFn(this.timer);
      this.timer = null;
    }
  }

  /** Start what is due. A job is put in line once, and its next time is set then. */
  async tick(): Promise<void> {
    const now = Date.now();
    const due = getJobStore().list().filter((job) => job.status === 'active' && new Date(job.nextRunAt).getTime() <= now);
    await Promise.all(due.map((job) => {
      getJobStore().update(job.id, { nextRunAt: new Date(now + job.intervalMs).toISOString() });
      return this.runJob(job);
    }));
  }

  async triggerJob(id: string): Promise<void> {
    const job = getJobStore().get(id);
    if (job) await this.runJob(job);
  }

  private readonly atWork = new Set<string>();

  private async runJob(job: Job): Promise<void> {
    if (this.atWork.has(job.id)) return;
    this.atWork.add(job.id);
    const place = await places.background.turn();
    try {
      // Deleted while it waited: nothing runs, nothing is billed.
      if (getJobStore().get(job.id) !== null) await this.runInPlace(job);
    } finally {
      place.free();
      this.atWork.delete(job.id);
    }
  }

  private async runInPlace(job: Job): Promise<void> {
    const now = new Date().toISOString();
    // No request at run time: the tier stored at creation decides. A refused
    // run is skipped and reported as failed, with no provider call.
    if (providerBudgetRefuses(getJobStore().spendCapTierOf(job.id))) {
      getJobStore().update(job.id, { lastRunAt: now, lastError: PROVIDER_BUDGET_EXHAUSTED });
      fireWebhookEvent('job.failed', { jobId: job.id, error: PROVIDER_BUDGET_EXHAUSTED }, getJobStore().ownerOf(job.id));
      return;
    }
    try {
      const owner = getJobStore().ownerOf(job.id);
      // The tier label comes from the creator's key; a job with no recorded owner is labelled as unknown.
      const ownerKeyId = owner !== null && owner !== 'public' ? owner.keyId : 'unknown';
      // Each run is metered against the creator's key; over its cap the run fails unscanned.
      const meterKeyId = owner !== null && owner !== 'public' ? owner.keyId : undefined;
      const result = await meteredScan(meterKeyId, ENGINE_VERIFY_CAP, randomUUID(), job.provider,
        () => scanWithSpend({ text: job.text, provider: job.provider, keyId: ownerKeyId, placed: true }, () => scanInRequestMode(job.text, job.provider)));
      getJobStore().update(job.id, {
        lastRunAt: now,
        runCount: job.runCount + 1,
        lastError: undefined,
      });
      if (job.webhookUrl) {
        // Sent only while the creator's key is live, checked after the scan ran
        // (codex seat, 84cf8c8). A job with no recorded owner sends nothing.
        const ownerLive = owner !== null && owner !== 'public' && keyIsLive(owner.keyId);
        // Guarded at send time too: the host's DNS may have changed since the job was created.
        if (ownerLive) void fetchOutbound(job.webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // A grounded result reaches no webhook, this one included (Google's terms).
          body: JSON.stringify({ event: 'job.complete', ...(webhookSafeData('job.complete', { jobId: job.id, result }) as object) }),
        }).catch(() => { /* non-fatal, including a blocked target */ });
      } else {
        fireWebhookEvent('job.complete', { jobId: job.id, result }, getJobStore().ownerOf(job.id));
      }
      getAuditLogger().log({
        timestamp: now,
        keyId: 'scheduler',
        endpoint: '/jobs/run',
        method: 'SCHEDULER',
        statusCode: 200,
        latencyMs: 0,
      });
    } catch (err) {
      // GET /jobs returns lastError, so a raw provider message (URLs, keys) never lands there.
      const lastError = sanitizeErrorText(err instanceof Error ? err.message : String(err));
      getJobStore().update(job.id, { lastRunAt: now, runCount: job.runCount + 1, lastError });
      fireWebhookEvent('job.failed', {
        jobId: job.id,
        error: err instanceof Error ? err.message : String(err),
      }, getJobStore().ownerOf(job.id));
    }
  }
}

// ─── Singletons ────────────────────────────────────────────────────────────

let storeInstance: JobStore | null = null;

export function getJobStore(): JobStore {
  if (!storeInstance) storeInstance = new JobStore();
  return storeInstance;
}

export function resetJobStore(): void {
  storeInstance?.reset();
  storeInstance = new JobStore();
}

let schedulerInstance: JobScheduler | null = null;

export function getJobScheduler(): JobScheduler {
  if (!schedulerInstance) schedulerInstance = new JobScheduler();
  return schedulerInstance;
}

export function resetJobScheduler(): void {
  schedulerInstance = new JobScheduler();
}

// A job runs again on its interval, so any job a key owns is accepted work (lib/payer-binding.ts).
registerAcceptedWork('jobs', (keyId) => getJobStore().listOwnedBy(keyId).length > 0);
