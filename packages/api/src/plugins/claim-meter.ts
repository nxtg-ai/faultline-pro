import type { FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import { getClaimMeter, type ClaimReservation, type ScanCommit } from '../store/claim-meter.js';
import { billableClaims, committedClaim, ENGINE_VERIFY_CAP, isMeteredKey, recordScanId, reserveClaimsFor, type MeterRefusal } from '../lib/claim-meter.js';
import type { Claim, VerificationResult } from '@nxtg/faultline/types.js';
import { resolveVerifyPolicy } from './verify-cap.js';
import { getReplayStore, replayKey, routeRequestKey, textSha256, type ReplayEntry, type ReplayRequest } from '../store/replay.js';
import { cacheCaller } from '../lib/cache-caller.js';

/**
 * Claim-meter prehandlers, the per-key monthly CLAIM cap.
 *
 *   rateLimitScan        per-MINUTE burst throttle        → 429
 *   enforceMonthlyCap    per-KEY monthly scan quota       → 402 (dormant)
 *   enforceProviderSpend FLEET monthly USD at providers   → 503
 *   reserveClaims        per-KEY monthly claim cap        → 402 claim_cap_reached / claim_cap_unset
 *
 * `reserveClaims(max)` holds the most claims the route may verify BEFORE the
 * handler runs, so a refused request calls no provider. The handler commits the
 * claims with a billable verdict (`commitClaims`; the engine's isBillableVerdict
 * decides, so `unverified` never bills) BEFORE the caller has them: a commit
 * whose rows cannot be written throws ClaimLedgerUnavailableError, the route
 * serves nothing and the server answers 503 ledger_unavailable; the
 * server's onResponse hook releases whatever is still held, so every error path
 * frees its reservation. Streaming routes, which hijack the reply, release in
 * their own `finally` as well. With the meter off, or for an unmetered key,
 * nothing is reserved and nothing is committed.
 *
 * Must run AFTER requireApiKey (needs request.keyId) and after the other gates
 * (consensus entitlement, burst limit, monthly scan quota, fleet spend cap), so
 * a request they refuse never holds claims.
 */

declare module 'fastify' {
  interface FastifyRequest {
    /** Claims this request holds against its key's cap. Unset for an unmetered key. */
    claimReservation?: ClaimReservation;
    /** The record of this request, when it is replayable (openReplay). */
    replay?: ReplayEntry;
    /**
     * Claim ids this request serves that were billed under the record's scan id
     * before it, not by it: taken when the request arrives (what a repeat re-sends
     * from the record) and again at each of its commits (what another request in
     * flight billed meanwhile). Its billing metadata lists them `already_billed`.
     */
    replayBilled?: Set<string>;
  }
}

/** How many claims a request may verify, read from the validated request. */
export type MaxClaims = (request: FastifyRequest) => number;

/** One scan at the request's plan cap (routes that pass `verifyCap` to the engine). */
export const planVerifyCap: MaxClaims = (request) =>
  resolveVerifyPolicy(request.keyId ?? 'unknown', request.headers['x-user-tier']).cap;

/** `scans` scans at the engine's own cap (routes that call scan() with no cap). */
export const engineVerifyCap = (scans = 1): MaxClaims => () => scans * ENGINE_VERIFY_CAP;

/**
 * Prehandler, before reserveClaims: find this request's record (docs/billing-event.md
 * rule 3, store/replay.ts), so the reservation is sized after it is read (H6 a).
 * Only a metered key's request has one, and only when its caller is known (the
 * server key without a user ref could be any of faultline-web's users).
 */
export function openReplay(describe: (request: FastifyRequest, caller: string) => ReplayRequest): preHandlerAsyncHookHandler {
  return async function openReplayHook(request: FastifyRequest): Promise<void> {
    const keyId = request.keyId;
    if (!isMeteredKey(keyId)) return;
    const caller = cacheCaller(request);
    if (caller === null) return;
    const entry = getReplayStore().open(keyId, replayKey(describe(request, caller)));
    request.replay = entry;
    // A complete record was billed in full when it was recorded: every claim it re-sends was
    // billed before, whatever scan id its row is under (a re-extracted fact may have its own, N3).
    request.replayBilled = entry.result
      ? new Set(Object.keys(entry.verifications))
      : new Set(getClaimMeter().committedClaimIds(keyId, entry.scanId));
  };
}

/**
 * The claims a replayable request may still verify: none when its record is
 * complete, else `max` less the verdicts already recorded (they are not verified
 * again). Without a record, `max`.
 */
export function replayAware(max: MaxClaims): MaxClaims {
  return (request) => {
    const entry = request.replay;
    if (!entry) return max(request);
    if (entry.result) return 0;
    return Math.max(0, max(request) - Object.keys(entry.verifications).length);
  };
}

/** ScanOptions for a request whose record holds claims: verify only what is not recorded. */
export function replayResume(request: FastifyRequest): { resume?: { claims: Claim[]; verifications: Record<string, VerificationResult> } } {
  const entry = request.replay;
  return entry?.claims ? { resume: { claims: entry.claims, verifications: { ...entry.verifications } } } : {};
}

/** The scan id to issue: the record's, so a repeat answers under the scan id it was billed under. */
export function replayScanId(request: FastifyRequest, fresh: string): string {
  return request.replay ? `scan-${request.replay.scanId}` : fresh;
}

/** Keep what this request recorded, once its rows are written (never before). */
export function recordReplayResult(request: FastifyRequest, result: { claims?: unknown; verifications?: unknown }): void {
  if (request.replay) getReplayStore().recordResult(request.replay, result);
}

/**
 * The verifications this response bills now: a claim billed earlier under the
 * record's scan id is left out, so a repeat counts no scan of the monthly quota.
 */
export function newlyBilled(request: FastifyRequest, verifications: unknown): unknown {
  const billed = request.replayBilled;
  if (!billed || billed.size === 0 || !verifications || typeof verifications !== 'object' || Array.isArray(verifications)) return verifications;
  return Object.fromEntries(Object.entries(verifications as Record<string, unknown>).filter(([claimId]) => !billed.has(claimId)));
}

/** The replay key for rows written under `scanId` (a bare UUID), when it is this request's record. */
function replayFor(request: FastifyRequest, scanId: string): string | undefined {
  return request.replay && request.replay.scanId === scanId ? request.replay.key : undefined;
}

/**
 * After a commit: the claims it wrote no row for because the same claim was
 * already billed for this request (by an earlier repeat, an identical request in
 * flight, a stream still running) are reported `already_billed`; a claim it did
 * bill is not, even when another fact once had its extraction id (N3).
 */
function noteCommitted(request: FastifyRequest, commits: ScanCommit[]): void {
  let billed = request.replayBilled;
  for (const commit of commits) {
    const before = new Set(commit.billedBefore ?? []);
    for (const claim of commit.claims) {
      if (before.has(claim.claimId)) (billed ??= new Set<string>()).add(claim.claimId);
      else billed?.delete(claim.claimId);
    }
  }
  request.replayBilled = billed;
}

function refuse(reply: FastifyReply, refusal: MeterRefusal): void {
  reply.status(refusal.statusCode).send(refusal.body);
}

/** Prehandler: reserve `max(request)` claims for the request's key, or refuse. */
/** The texts a request scans and the provider each runs on, read from the validated request (for the record lookup). */
export type RequestInputs = (request: FastifyRequest) => Array<{ text: string; provider: string }> | null;

/** The request body's `text` and `provider` (gemini by default, as every hosted scan route). */
export const bodyTextInput: RequestInputs = (request) => {
  const body = request.body as { text?: unknown; provider?: unknown } | undefined;
  return typeof body?.text === 'string' ? [{ text: body.text, provider: typeof body.provider === 'string' ? body.provider : 'gemini' }] : null;
};

/** The route a request's repeats are matched on: its method and route pattern. */
export const requestFamily = (request: FastifyRequest): string => `${request.method} ${request.routeOptions.url}`;

/**
 * True when every text the request scans was billed by this key, on this route,
 * within the replay window (docs/billing-event.md rule 3): the request is a repeat.
 * `family` names the route its runs are billed under (default: this route).
 */
export function isRecordedRepeat(request: FastifyRequest, inputs: RequestInputs | undefined, family: string = requestFamily(request)): boolean {
  const keyId = request.keyId;
  if (request.replay) return request.replay.result !== undefined || (request.replayBilled?.size ?? 0) > 0;
  if (!inputs || !isMeteredKey(keyId)) return false;
  const caller = cacheCaller(request);
  const list = caller === null ? null : inputs(request);
  if (caller === null || !list || list.length === 0) return false;
  const meter = getClaimMeter();
  return list.every((i) => meter.replayRecord(keyId, routeRequestKey(caller, family, textSha256(i.text), i.provider)) !== null);
}

/**
 * Prehandler: reserve `max(request)` claims for the request's key, or refuse. A
 * repeat of a recorded request (`inputs` names its texts) is sized after the record
 * lookup: admitted on the room left, so a key at its cap may fetch it again.
 */
export function reserveClaims(max: MaxClaims, inputs?: RequestInputs): preHandlerAsyncHookHandler {
  return async function reserveClaimsHook(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    // A complete record is served without a new verdict or row: no reservation, so neither the
    // ledger fence nor the claim cap refuses it (N5). Anything that needs a new verify reserves.
    if (request.replay?.result) return;
    const outcome = reserveClaimsFor(request.keyId, max(request), new Date(), { repeat: isRecordedRepeat(request, inputs) });
    if (outcome.ok === false) {
      refuse(reply, outcome);
      return;
    }
    request.claimReservation = outcome.reservation;
  };
}

/**
 * Prehandler for routes that queue work to run later (jobs, schedules, the scan
 * queue, bulk uploads): refuse now when the key could not reserve one run,
 * holding nothing. The runner reserves for real when it runs.
 */
export function requireClaimHeadroom(max: MaxClaims, inputs?: RequestInputs, family?: string): preHandlerAsyncHookHandler {
  return async function requireClaimHeadroomHook(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    // A repeat of recorded work needs no headroom: its run bills only claims with no row yet.
    if (inputs && isRecordedRepeat(request, inputs, family)) return;
    const outcome = reserveClaimsFor(request.keyId, max(request));
    if (outcome.ok === false) {
      refuse(reply, outcome);
      return;
    }
    outcome.reservation?.release();
  };
}

/**
 * Commit the billable claims of a scan result under the scan id the API issued,
 * before the result is served. Throws ClaimLedgerUnavailableError when the rows
 * cannot be written: the route must then not serve the result.
 */
export function commitClaims(request: FastifyRequest, issuedScanId: string, result: unknown, provider: string): number {
  return commitClaimsAll(request, [{ scanId: issuedScanId, result, provider }]);
}

/** Several scan results of one response, in one write: every row or none (batch, diff). */
export function commitClaimsAll(request: FastifyRequest, scans: Array<{ scanId: string; result: unknown; provider: string }>): number {
  const reservation = request.claimReservation;
  if (!reservation) return 0;
  const caller = cacheCaller(request);
  const commits: ScanCommit[] = scans.map((s) => {
    const scanId = recordScanId(s.scanId);
    // POST /scan and the streams carry their record; every other route keys its repeats here.
    const sha = (s.result as { inputSha256?: unknown } | null)?.inputSha256;
    const record = replayFor(request, scanId);
    const replay = record
      ?? (caller !== null && typeof sha === 'string' ? routeRequestKey(caller, requestFamily(request), sha, s.provider) : undefined);
    // A route that serves its record keeps every repeat free; any other re-verifies a repeat free once per claim (N2).
    const reuse = record !== undefined ? 'record' as const : 'once' as const;
    return { scanId, claims: billableClaims(s.result, s.provider), ...(replay !== undefined ? { replay, reuse } : {}) };
  });
  const added = reservation.commitScans(commits);
  // A repeat on any route: claims billed earlier for the same request are reported already billed.
  noteCommitted(request, commits);
  return added;
}

/** Commit one streamed claim verdict before it is sent. True when it was a billable verdict whose row is now written (or was already). Throws ClaimLedgerUnavailableError. */
export function commitStreamedClaim(
  request: FastifyRequest,
  scanId: string,
  claimId: string,
  verdict: Partial<VerificationResult> | undefined,
  provider: string,
  claimText?: string,
): boolean {
  const reservation = request.claimReservation;
  const claim = committedClaim(claimId, verdict, provider, claimText);
  const replay = replayFor(request, scanId);
  if (!reservation || !claim) return false;
  const commits: ScanCommit[] = [{ scanId, claims: [claim], ...(replay !== undefined ? { replay } : {}) }];
  reservation.commitScans(commits);
  noteCommitted(request, commits);
  return true;
}

/** Free whatever the request still holds. Safe to call more than once. */
export function releaseClaims(request: FastifyRequest): void {
  request.claimReservation?.release();
}
