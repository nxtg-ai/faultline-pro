import { abstainScanWithoutSource, assertValidScanResult } from '@nxtg/faultline/lib/verdict-guard.js';
import { createHash, randomUUID } from 'node:crypto';
import { isGroundingRedirect } from '@nxtg/faultline/evidence/grounding.js';
import { DEFAULT_VERIFY_CAP, resolveVerifyCap } from '@nxtg/faultline/cli/verify-cap.js';

import { PackedJson } from '../lib/packed-json.js';

type ScanResult = Record<string, unknown>; // opaque — cache stores whatever scan() returns

interface CacheEntry {
  result: PackedJson<ScanResult>;
  cachedAt: number;
  expiresAt: number;
  /** The scan id this entry's verdicts are billed under (see CacheHit.billedScanId). */
  billedScanId: string;
}

/** The most results kept; a newer one takes the place of the oldest. */
const MAX_ENTRIES = 200;

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

/**
 * The caller is part of the key: a result is served back only to the caller
 * that paid for it, never to another key or another user behind faultline-web's
 * server key (EP4 Amendment 2 item 7, emma-soul al:193832a732e0b82e).
 * The verify cap is part of the key: a result verified under one plan's cap
 * must never be served to a plan with a different cap. The cap is normalised
 * the way the engine normalises it, so 8 and an invalid value share an entry.
 * The limit the request asked for (POST /scan `maxClaims` as sent, or its
 * absence) is part of the key too: two requests that differ only in it are
 * different requests, even when the plan's cap makes them verify the same
 * number of claims, so they never share an entry or the scan it is billed under.
 */
function cacheKey(caller: string, text: string, provider: string, verifyCap: number, requestedLimit?: number): string {
  const limit = requestedLimit === undefined ? '' : `\0max=${requestedLimit}`;
  return createHash('sha256')
    .update(`${caller}\0${text}\0${provider}\0cap=${resolveVerifyCap(verifyCap)}${limit}`)
    .digest('hex');
}

/**
 * True when a result holds Gemini Grounded Results: a verdict whose retriever
 * is gemini-grounding, or a source that is a Google grounding Link. Google's
 * terms say "will not ... cache ... Grounded Results" and show them only "to
 * the end user who submitted the prompt", so such a result is never cached,
 * not even for its own caller.
 */
export function holdsGroundedResults(result: ScanResult): boolean {
  const verifications = (result as { verifications?: Record<string, unknown> }).verifications;
  if (!verifications || typeof verifications !== 'object') return false;
  return Object.values(verifications).some(isGroundedVerification);
}

/**
 * True when one verdict is a Gemini Grounded Result: its provenance names
 * gemini or gemini-grounding, it carries Google Search Suggestions, or any
 * source is a Google grounding Link (a consensus verdict can be grounded
 * under another provider's name).
 */
export function isGroundedVerification(v: unknown): boolean {
  if (!v || typeof v !== 'object') return false;
  const prov = (v as { provenance?: { retriever?: unknown; provider?: unknown; model?: unknown } }).provenance;
  const names = (x: unknown) => typeof x === 'string' && /gemini/i.test(x);
  // Any spelling: provider, retriever or a (consensus) model string naming Gemini.
  if (names(prov?.retriever) || names(prov?.provider) || names(prov?.model)) return true;
  const g = v as { searchEntryPoint?: unknown; webSearchQueries?: unknown };
  if (g.searchEntryPoint !== undefined || g.webSearchQueries !== undefined) return true;
  const sources = (v as { sources?: Array<{ uri?: unknown }> }).sources;
  return Array.isArray(sources) && sources.some((s) => typeof s?.uri === 'string' && isGroundingRedirect(s.uri));
}

/**
 * True when a scan result is, or holds, Gemini Grounded Results: any verdict
 * grounded, or the result names a Gemini provider (the engine writes
 * "Google Gemini"; requests say "gemini").
 */
export function isGroundedScanResult(result: ScanResult): boolean {
  return (typeof result.provider === 'string' && /gemini/i.test(result.provider)) || holdsGroundedResults(result);
}

/**
 * A cache hit: the result as it was stored with abstainScanWithoutSource
 * applied (a definite verdict cached without an openable source is served as
 * unverified), and when it was checked.
 */
export interface CacheHit {
  result: ScanResult;
  /** When the cached scan ran (ISO). Shown in the response so a hit never reads as fresh. */
  checkedAt: string;
  /**
   * The scan id the entry's verdicts are billed under: the id the scan that
   * stored them was issued, or one minted when the entry was stored. A hit
   * commits its claims under this id, so the claim meter's `scanId:claimId`
   * identifier bills each claim of an entry at most once, however many times
   * the cache serves it.
   */
  billedScanId: string;
}

/**
 * True if a scan result contains any verification that never ran (apiError).
 * Mirrors packages/cli/services/verify-error.ts#hasUncheckedClaim — kept local
 * so this store module has no cross-package dependency. Keep the two in sync.
 */
function hasUncheckedClaim(result: ScanResult): boolean {
  if (!result || typeof result !== 'object') return false;
  const verifications = (result as { verifications?: Record<string, unknown> }).verifications;
  if (verifications && typeof verifications === 'object') {
    for (const v of Object.values(verifications)) {
      if (v && typeof v === 'object' && (v as { apiError?: unknown }).apiError === true) return true;
    }
  }
  const claims = (result as { claims?: Array<Record<string, unknown>> }).claims;
  if (Array.isArray(claims)) {
    for (const c of claims) {
      if (c && (c as { apiError?: unknown }).apiError === true) return true;
    }
  }
  return false;
}

class ScanCache {
  private store = new Map<string, CacheEntry>();
  private _hits = 0;
  private _misses = 0;
  private ttlMs: number;

  constructor(ttlMs = DEFAULT_TTL_MS) {
    this.ttlMs = ttlMs;
  }

  /**
   * `verifyCap` defaults to the engine default, the cap a scan() without options runs at.
   * `requestedLimit` is the limit the request sent (POST /scan `maxClaims`), undefined when it sent none.
   */
  get(caller: string, text: string, provider: string, verifyCap: number = DEFAULT_VERIFY_CAP, requestedLimit?: number): CacheHit | null {
    const key = cacheKey(caller, text, provider, verifyCap, requestedLimit);
    const entry = this.store.get(key);
    if (!entry) { this._misses++; return null; }
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      this._misses++;
      return null;
    }
    this._hits++;
    // Guarded on read, for /scan and /scan/deep alike: the stored entry is not rewritten.
    return { result: abstainScanWithoutSource(entry.result.value()), checkedAt: new Date(entry.cachedAt).toISOString(), billedScanId: entry.billedScanId };
  }

  /**
   * Store a result for `caller`. Returns false when the result may not be cached.
   * `billedScanId` is the scan id the route bills the result under (minted when absent).
   * `requestedLimit` is the limit the request sent, as at `get`.
   */
  set(
    caller: string,
    text: string,
    provider: string,
    result: ScanResult,
    verifyCap: number = DEFAULT_VERIFY_CAP,
    billedScanId: string = `scan-${randomUUID()}`,
    requestedLimit?: number,
  ): boolean {
    // Never cache a scan whose verification did not run (provider quota/auth/5xx).
    // A cached error report is a served defect that survives the key/config fix —
    // it re-serves the raw failure for the full TTL. Origin: 2026-07-13 prod
    // free-tier-gemini 429 report cached + re-served. `apiError:true` is the
    // deterministic "not checked" flag every provider sets on verify failure.
    if (hasUncheckedClaim(result)) return false;
    assertValidScanResult(result);
    if (holdsGroundedResults(result)) return false;
    const key = cacheKey(caller, text, provider, verifyCap, requestedLimit);
    const now = Date.now();
    this.store.delete(key);
    this.store.set(key, { result: PackedJson.of(result), cachedAt: now, expiresAt: now + this.ttlMs, billedScanId });
    if (this.store.size > MAX_ENTRIES) this.store.delete(this.store.keys().next().value!);
    return true;
  }

  flush(): void {
    this.store.clear();
    // preserve counters — flush does NOT reset stats
  }

  stats(): { size: number; hits: number; misses: number; hitRate: number } {
    const total = this._hits + this._misses;
    return {
      size: this.store.size,
      hits: this._hits,
      misses: this._misses,
      hitRate: total === 0 ? 0 : this._hits / total,
    };
  }

  reset(): void {
    this.flush();
    this._hits = 0;
    this._misses = 0;
  }
}

let instance: ScanCache | null = null;

export function getScanCache(): ScanCache {
  if (!instance) {
    const ttlMs = process.env.FAULTLINE_CACHE_TTL_MS
      ? Number(process.env.FAULTLINE_CACHE_TTL_MS)
      : DEFAULT_TTL_MS;
    instance = new ScanCache(ttlMs);
  }
  return instance;
}

export function resetCache(): void {
  instance?.flush();
  instance = new ScanCache(
    process.env.FAULTLINE_CACHE_TTL_MS
      ? Number(process.env.FAULTLINE_CACHE_TTL_MS)
      : DEFAULT_TTL_MS
  );
}
