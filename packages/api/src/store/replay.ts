import { createHash, randomUUID } from 'node:crypto';
import type { Claim, VerificationResult } from '@nxtg/faultline/types.js';
import { abstainScanWithoutSource, abstainWithoutSource } from '@nxtg/faultline/lib/verdict-guard.js';
import { getClaimMeter, REPLAY_WINDOW_MS } from './claim-meter.js';

/**
 * replay.ts — a recorded request, served again unbilled (docs/billing-event.md rule 3).
 *
 * A claim is billed once, when its verdict is recorded. The same key (and, behind
 * faultline-web's server key, the same user) repeating the same request within 7
 * days gets the recorded verdicts and writes no new usage row: a dropped stream, a
 * retried request, a reconnect.
 *
 * THE SAME REQUEST is one replay key: a SHA-256 over the caller (cacheCaller), the
 * SHA-256 of the whole input text, the provider, the verify cap the request ran
 * under, its pipelineConfig and its grounding mode. Only the hash is ever written.
 *
 * TWO HALVES.
 * - The billing half is durable: every usage row a replayable request writes
 *   carries `replay` (the key), so after a restart the claim meter still knows
 *   which scan id the request was billed under (ClaimMeter.replayRecord). A repeat
 *   then runs again under that scan id, and a claim already billed there gets no
 *   second row (the usage identifier is scanId:claimId).
 * - The verdicts are held in memory only, for the window, at most
 *   MAX_REPLAY_ENTRIES (the oldest is dropped first). Nothing grounded is written
 *   to disk: Google's grounding terms forbid caching Grounded Results, and this
 *   repo has never stored them (store/cache.ts, the full-scan ledger). A recorded
 *   result is shown only to the caller that submitted it. After a restart the
 *   verdicts are gone and a repeat is verified again, billed only for a claim
 *   that has no row under the recorded scan id yet.
 *
 * A PARTLY RECORDED request (a stream cut off, a claim whose provider call failed)
 * keeps its extracted claims and the verdicts recorded so far; a repeat re-sends
 * those and verifies only the rest (ScanOptions.resume). A provider error is never
 * recorded, so it is checked again.
 */

/** How long a recorded request may be fetched again, unbilled (one constant with the usage record's index). */
export { REPLAY_WINDOW_MS };
/** Recorded requests held in memory at most; the oldest is dropped first. */
export const MAX_REPLAY_ENTRIES = 2_000;

/** What makes two requests the same request. */
export interface ReplayRequest {
  /** cacheCaller: the API key and, behind the server key, the user. */
  caller: string;
  text: string;
  provider: string;
  verifyCap: number;
  pipelineConfig?: unknown;
  grounding: string;
}

/** JSON with object keys sorted, so equal configs hash equal whatever their key order. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as object).sort().map((k) => [k, canonical((value as Record<string, unknown>)[k])]));
  }
  return value;
}

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

/** The replay key: a hash, never the text. */
export function replayKey(request: ReplayRequest): string {
  return sha256(JSON.stringify(['scan-v1', request.caller, sha256(request.text), request.provider, request.verifyCap,
    canonical(request.pipelineConfig ?? null), request.grounding]));
}

/** One request's record. */
export interface ReplayEntry {
  readonly key: string;
  readonly keyId: string;
  /** The usage record's scan id (a bare UUID) every row of this request is written under. */
  readonly scanId: string;
  /** When the window opened: the first row's time, or when this entry was opened. */
  readonly since: number;
  /** The claims the request's extraction returned, once known. */
  claims?: Claim[];
  /** Recorded verdicts by claim id. Never a provider error. */
  verifications: Record<string, VerificationResult>;
  /** The whole engine result, once every verdict it holds is recorded and none is a provider error. */
  result?: Record<string, unknown>;
}

const isProviderError = (v: unknown): boolean => (v as { apiError?: unknown } | undefined)?.apiError === true;

export class ReplayStore {
  private entries = new Map<string, ReplayEntry>();

  /**
   * The record for `key`: the one held in memory, or a new one under the scan id
   * the usage record holds for it, or a new one under a new scan id. Synchronous,
   * so two identical requests in flight share one scan id (and one bill per claim).
   */
  open(keyId: string, key: string, now: number = Date.now()): ReplayEntry {
    this.prune(now);
    const held = this.entries.get(key);
    if (held && held.keyId === keyId) {
      // Most recently used last, so eviction drops the oldest use first.
      this.entries.delete(key);
      this.entries.set(key, held);
      return held;
    }
    const recorded = getClaimMeter().replayRecord(keyId, key, new Date(now));
    const entry: ReplayEntry = { key, keyId, scanId: recorded?.scanId ?? randomUUID(), since: recorded?.since ?? now, verifications: {} };
    this.entries.set(key, entry);
    while (this.entries.size > MAX_REPLAY_ENTRIES) {
      const oldest = this.entries.keys().next().value as string;
      this.entries.delete(oldest);
    }
    return entry;
  }

  /** Keep the extracted claims, so a repeat can verify only what is missing. */
  recordClaims(entry: ReplayEntry, claims: Claim[]): void {
    entry.claims = claims;
  }

  /** Keep one recorded verdict (after its usage row, if billable, was written). A provider error is not kept. */
  recordVerdict(entry: ReplayEntry, claimId: string, verdict: VerificationResult): void {
    if (isProviderError(verdict)) return;
    // Held through the read guard, so a record never serves a definite verdict without an openable source.
    entry.verifications[claimId] = abstainWithoutSource(verdict);
  }

  /** Keep a served result (after its usage rows were written). Complete only when no verdict is a provider error. */
  recordResult(entry: ReplayEntry, result: { claims?: unknown; verifications?: unknown }): void {
    if (Array.isArray(result.claims)) entry.claims = result.claims as Claim[];
    const verifications = (result.verifications && typeof result.verifications === 'object' ? result.verifications : {}) as Record<string, VerificationResult>;
    for (const [claimId, verdict] of Object.entries(verifications)) this.recordVerdict(entry, claimId, verdict);
    if (!Object.values(verifications).some(isProviderError)) entry.result = abstainScanWithoutSource(result) as Record<string, unknown>;
  }

  /** Drop records whose window has closed. */
  private prune(now: number): void {
    for (const [key, entry] of this.entries) if (now - entry.since >= REPLAY_WINDOW_MS) this.entries.delete(key);
  }

  reset(): void {
    this.entries.clear();
  }
}

let store: ReplayStore | null = null;

export function getReplayStore(): ReplayStore {
  if (!store) store = new ReplayStore();
  return store;
}

/** Drop every record held in memory (tests; a restart). The usage record keeps its half. */
export function resetReplayStore(): void {
  store?.reset();
  store = null;
}
