import { randomUUID } from 'node:crypto';
import type { FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import type { ClaimReservation, CommittedClaim } from '../store/claim-meter.js';
import { billableClaims, committedClaim, ENGINE_VERIFY_CAP, recordScanId, reserveClaimsFor, type MeterRefusal } from '../lib/claim-meter.js';
import type { VerificationResult } from '@nxtg/faultline/types.js';
import { resolveVerifyPolicy } from './verify-cap.js';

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
 * decides, so `unverified` never bills) once the caller has them; the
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
  }
}

/** How many claims a request may verify, read from the validated request. */
export type MaxClaims = (request: FastifyRequest) => number;

/** One scan at the request's plan cap (routes that pass `verifyCap` to the engine). */
export const planVerifyCap: MaxClaims = (request) =>
  resolveVerifyPolicy(request.keyId ?? 'unknown', request.headers['x-user-tier']).cap;

/** `scans` scans at the engine's own cap (routes that call scan() with no cap). */
export const engineVerifyCap = (scans = 1): MaxClaims => () => scans * ENGINE_VERIFY_CAP;

function refuse(reply: FastifyReply, refusal: MeterRefusal): void {
  reply.status(refusal.statusCode).send(refusal.body);
}

/** Prehandler: reserve `max(request)` claims for the request's key, or refuse. */
export function reserveClaims(max: MaxClaims): preHandlerAsyncHookHandler {
  return async function reserveClaimsHook(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const outcome = reserveClaimsFor(request.keyId, max(request));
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
export function requireClaimHeadroom(max: MaxClaims): preHandlerAsyncHookHandler {
  return async function requireClaimHeadroomHook(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const outcome = reserveClaimsFor(request.keyId, max(request));
    if (outcome.ok === false) {
      refuse(reply, outcome);
      return;
    }
    outcome.reservation?.release();
  };
}

/** A scan's commit held for the caller that ran it in-process: its reservation and billable claims. */
interface HeldCommit {
  reservation: ClaimReservation;
  recordScanId: string;
  claims: CommittedClaim[];
}

/** The header that names a holder on an in-process POST /scan. Only a live holder's token is honoured. */
export const HELD_COMMIT_HEADER = 'x-faultline-held-commit';

/** Live holders by token. A token is a random UUID, removed when its holder is released. */
const holders = new Map<string, HeldScanCommits>();

/**
 * Scan commits held for an in-process caller that bills them itself (the
 * hosted MCP endpoint), keyed by the scan id each scan was issued. The caller
 * sends `token` in HELD_COMMIT_HEADER on its in-process POST /scan, commits
 * the claims it returns (`commitReturned`) and must call `releaseAll` on every
 * path, so nothing it held stays reserved and the token stops being honoured.
 * A token is 122 random bits and lives only for that one caller's request, so
 * a POST /scan from outside, which cannot know it, always commits on its own.
 */
export class HeldScanCommits {
  readonly token: string = randomUUID();
  private readonly held = new Map<string, HeldCommit>();

  constructor() {
    holders.set(this.token, this);
  }

  hold(issuedScanId: string, commit: HeldCommit): void {
    this.held.get(issuedScanId)?.reservation.release();
    this.held.set(issuedScanId, commit);
  }

  /**
   * Commit the held claims of scan `issuedScanId` whose claim id is in
   * `claimIds`, and release the rest of its reservation. Returns the rows
   * added; 0 when no commit is held under that id.
   */
  commitReturned(issuedScanId: string, claimIds: Iterable<string>): number {
    const commit = this.held.get(issuedScanId);
    if (!commit) return 0;
    this.held.delete(issuedScanId);
    const returned = new Set(claimIds);
    try {
      return commit.reservation.commit(commit.recordScanId, commit.claims.filter((c) => returned.has(c.claimId)));
    } finally {
      commit.reservation.release();
    }
  }

  /** Release every reservation still held, committing nothing, and retire the token. Safe to call more than once. */
  releaseAll(): void {
    holders.delete(this.token);
    for (const commit of this.held.values()) commit.reservation.release();
    this.held.clear();
  }
}

/** The live holder a POST /scan names in HELD_COMMIT_HEADER, if any. */
function holderOf(request: FastifyRequest): HeldScanCommits | undefined {
  if (request.method !== 'POST' || request.routeOptions?.url !== '/scan') return undefined;
  const token = request.headers[HELD_COMMIT_HEADER];
  return typeof token === 'string' ? holders.get(token) : undefined;
}

/**
 * Commit the billable claims of a delivered scan result under the scan id the
 * API issued. A POST /scan naming a live holder hands the claims and the
 * reservation to it instead, uncommitted, and no longer holds the reservation
 * itself (so its onResponse release leaves it alone).
 */
export function commitClaims(request: FastifyRequest, issuedScanId: string, result: unknown, provider: string): number {
  const reservation = request.claimReservation;
  if (!reservation) return 0;
  const claims = billableClaims(result, provider);
  const held = holderOf(request);
  if (held) {
    request.claimReservation = undefined;
    held.hold(issuedScanId, { reservation, recordScanId: recordScanId(issuedScanId), claims });
    return 0;
  }
  return reservation.commit(recordScanId(issuedScanId), claims);
}

/** Commit one streamed claim verdict as it is delivered. */
export function commitStreamedClaim(
  request: FastifyRequest,
  scanId: string,
  claimId: string,
  verdict: Partial<VerificationResult> | undefined,
  provider: string,
): void {
  const reservation = request.claimReservation;
  const claim = committedClaim(claimId, verdict, provider);
  if (reservation && claim) reservation.commit(scanId, [claim]);
}

/** Free whatever the request still holds. Safe to call more than once. */
export function releaseClaims(request: FastifyRequest): void {
  request.claimReservation?.release();
}
