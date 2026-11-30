/**
 * Claim metering for a key: who is metered, what cap applies, which claims of
 * a scan bill, and a wrapper for work that runs outside a request (scheduled
 * jobs, schedules, the scan queue, bulk uploads).
 *
 * Nothing is metered unless FAULTLINE_CLAIM_METER is on. Then only keys with
 * `metered: true` are metered. The server's own key (keyId 'admin'), the
 * measurement key (FAULTLINE_MEASUREMENT_KEY, keyId 'measurement'), admin keys
 * and every key without `metered: true` run exactly as they do with the meter
 * off. A metered key with no `claimCap` is refused (402 claim_cap_unset): the
 * meter fails closed. A metered org key with no `stripeCustomerId` is refused
 * (402 org_key_requires_payer): its rows would be billed to no one. A metered key that was disabled, expired or deleted gets
 * no new reservation (403 key_revoked); rows it already committed stay.
 */
import { DEFAULT_VERIFY_CAP } from '@nxtg/faultline/cli/verify-cap.js';
import { isBillableVerdict } from '@nxtg/faultline/lib/verdict-guard.js';
import type { VerificationResult } from '@nxtg/faultline/types.js';
import { getKeyStore, type ApiKey } from '../store/keys.js';
import { getOrgStore } from '../store/orgs.js';
import { MEASUREMENT_KEY_ID } from '../plugins/auth.js';
import {
  claimKeyOf,
  getClaimMeter,
  isClaimMeterEnabled,
  type ClaimCapRefusal,
  type ClaimReservation,
  type CommittedClaim,
} from '../store/claim-meter.js';
import { ownerCaller, routeRequestKey, textSha256 } from '../store/replay.js';

/** The most claims one scan verifies when a route passes no cap to the engine. */
export const ENGINE_VERIFY_CAP = DEFAULT_VERIFY_CAP;

/** The 402 body when the cap cannot cover a request. */
export interface ClaimCapReachedBody {
  error: 'claim_cap_reached';
  cap: number;
  used: number;
  remaining: number;
  period: string;
  resetsAt: string;
}

/** Every refusal the meter answers, with its status code. */
export type MeterRefusal =
  | { ok: false; statusCode: 402; body: ClaimCapReachedBody }
  | { ok: false; statusCode: 402; body: { error: 'claim_cap_unset' } }
  | { ok: false; statusCode: 402; body: { error: 'org_key_requires_payer' } }
  | { ok: false; statusCode: 403; body: { error: 'key_revoked' } }
  | { ok: false; statusCode: 503; body: { error: 'ledger_unavailable' } };

export type MeterOutcome = { ok: true; reservation?: ClaimReservation } | MeterRefusal;

const CAP_UNSET: MeterRefusal = { ok: false, statusCode: 402, body: { error: 'claim_cap_unset' } };
const KEY_REVOKED: MeterRefusal = { ok: false, statusCode: 403, body: { error: 'key_revoked' } };
const LEDGER_UNAVAILABLE: MeterRefusal = { ok: false, statusCode: 503, body: { error: 'ledger_unavailable' } };

type MeterCheck =
  | { kind: 'unmetered' }
  | { kind: 'metered'; key: ApiKey & { claimCap: number } }
  | { kind: 'refused'; refusal: MeterRefusal };

const UNMETERED: MeterCheck = { kind: 'unmetered' };
const REVOKED_CHECK: MeterCheck = { kind: 'refused', refusal: KEY_REVOKED };
const CAP_UNSET_CHECK: MeterCheck = { kind: 'refused', refusal: CAP_UNSET };
const ORG_KEY_NO_PAYER_CHECK: MeterCheck = { kind: 'refused', refusal: { ok: false, statusCode: 402, body: { error: 'org_key_requires_payer' } } };

/**
 * An org key: issued for an org (it carries `orgId`, which survives a restart
 * and the org's deletion), or listed as one of an org's keys (a key issued
 * before keys recorded their org).
 */
const isOrgKey = (key: ApiKey): boolean => key.orgId !== undefined || getOrgStore().isOrgKey(key.id);

/**
 * Identities that are never metered, whatever the keystore holds: no owner
 * (work stored before owners were recorded), the server's own key and the
 * measurement key. None of them is a customer, so there is nobody to bill.
 */
function isNeverMetered(keyId: string | undefined): boolean {
  return keyId === undefined || keyId === '' || keyId === 'admin' || keyId === MEASUREMENT_KEY_ID;
}

const isRevoked = (key: ApiKey, now: Date): boolean =>
  key.disabled === true || (key.expiresAt !== undefined && new Date(key.expiresAt) <= now);

/** Decide whether `keyId`'s work is metered, and refuse it when it may not run. */
export function meterCheck(keyId: string | undefined, now: Date = new Date()): MeterCheck {
  if (!isClaimMeterEnabled()) return UNMETERED;
  if (isNeverMetered(keyId)) return UNMETERED;
  const store = getKeyStore();
  const key = store.validateById(keyId);
  if (!key) return store.wasRevokedMetered(keyId) ? REVOKED_CHECK : UNMETERED;
  if (key.metered !== true || key.permissions.includes('admin')) return UNMETERED;
  if (isRevoked(key, now)) return REVOKED_CHECK;
  const cap = key.claimCap;
  if (typeof cap !== 'number' || !Number.isInteger(cap) || cap < 0) return CAP_UNSET_CHECK;
  // A metered org key with no payer would write rows billed to no one (H3): refused
  // until an admin gives it a stripeCustomerId.
  if (key.stripeCustomerId === undefined && isOrgKey(key)) return ORG_KEY_NO_PAYER_CHECK;
  return { kind: 'metered', key: key as ApiKey & { claimCap: number } };
}

/** True when `keyId`'s claims are counted right now. */
export function isMeteredKey(keyId: string | undefined): keyId is string {
  if (!isClaimMeterEnabled() || isNeverMetered(keyId)) return false;
  const key = getKeyStore().validateById(keyId);
  return key?.metered === true && !key.permissions.includes('admin');
}

export function claimCapReachedBody(refusal: ClaimCapRefusal): ClaimCapReachedBody {
  return {
    error: 'claim_cap_reached',
    cap: refusal.cap,
    used: refusal.used,
    remaining: refusal.remaining,
    period: refusal.period,
    resetsAt: refusal.resetsAt,
  };
}

/**
 * Hold `claims` for `keyId`. An unmetered key gets `{ ok: true }` with no
 * reservation; a metered key over its cap, without a cap, or revoked gets the
 * refusal and nothing is held, and so does every metered key while the usage
 * record cannot be written (503 ledger_unavailable).
 *
 * The payer is taken here, at admission: the reservation carries the key's
 * `stripeCustomerId` as it is now, and every row it commits is billed to that
 * customer. The API never changes a key's payer once set (lib/payer-binding.ts);
 * this keeps admitted work on its payer even if the key is deleted, or the
 * keystore written past the API, while it runs. Every verifying route,
 * background runner and full-scan job reserves through this function.
 */
export function reserveClaimsFor(keyId: string | undefined, claims: number, now: Date = new Date(), options: { repeat?: boolean } = {}): MeterOutcome {
  const check = meterCheck(keyId, now);
  if (check.kind === 'unmetered') return { ok: true };
  if (check.kind === 'refused') return check.refusal;
  // A repeat of a recorded request is sized after the record lookup: admitted on the room left.
  const outcome = getClaimMeter().reserve(check.key.id, claims, check.key.claimCap, check.key.stripeCustomerId ?? null, now, options);
  if (outcome.ok === false) {
    // The usage record cannot be written: refused before any provider call (store/claim-meter.ts, H9).
    if ('error' in outcome) return LEDGER_UNAVAILABLE;
    return { ok: false, statusCode: 402, body: claimCapReachedBody(outcome) };
  }
  return outcome;
}

/** Thrown by `meteredScan` when the owner key may not reserve; no provider was called. */
export class ClaimMeterRefusedError extends Error {
  readonly statusCode: number;
  readonly body: MeterRefusal['body'];

  constructor(refusal: MeterRefusal) {
    super(refusal.body.error);
    this.name = 'ClaimMeterRefusedError';
    this.statusCode = refusal.statusCode;
    this.body = refusal.body;
  }
}

/** One verification as it can be committed: billable ones only (the engine's rule). */
export function committedClaim(
  claimId: string,
  verification: Partial<VerificationResult> | undefined,
  fallbackProvider: string,
  /** The claim's text: its stable identity for repeats (claimKeyOf). Never written. */
  claimText?: string,
): CommittedClaim | null {
  if (!isBillableVerdict(verification)) return null;
  const provider = verification?.provenance?.provider ?? fallbackProvider;
  return { claimId, verdict: String(verification?.status), provider, ...(typeof claimText === 'string' ? { claimKey: claimKeyOf(claimText) } : {}) };
}

/** The billable claims of a scan result (`verifications` keyed by claim id; each claim's text from `claims`). */
export function billableClaims(result: unknown, fallbackProvider: string): CommittedClaim[] {
  const verifications = (result as { verifications?: unknown } | null)?.verifications;
  if (!verifications || typeof verifications !== 'object') return [];
  const texts = new Map<string, string>();
  const listed = (result as { claims?: unknown } | null)?.claims;
  if (Array.isArray(listed)) {
    for (const c of listed as Array<{ id?: unknown; text?: unknown }>) {
      if (typeof c?.id === 'string' && typeof c.text === 'string') texts.set(c.id, c.text);
    }
  }
  const claims: CommittedClaim[] = [];
  for (const [claimId, verification] of Object.entries(verifications as Record<string, Partial<VerificationResult>>)) {
    const claim = committedClaim(claimId, verification, fallbackProvider, texts.get(claimId));
    if (claim) claims.push(claim);
  }
  return claims;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The usage-record scanId for a scan id the API issued. Scans are issued as
 * `scan-<uuid>`; the record carries the bare UUID so `scanId:claimId` stays
 * within 95 characters. Anything else passes through unchanged (and a non-UUID
 * is refused at commit).
 */
export function recordScanId(issued: string): string {
  const bare = issued.startsWith('scan-') ? issued.slice(5) : issued;
  return UUID_PATTERN.test(bare) ? bare : issued;
}

/**
 * The usage-record scanId of a full-scan job. Job ids are
 * `fsj_<base36 time>_<32 hex>`, and the 32 hex are a UUID with its dashes
 * removed, so the UUID is rebuilt from the id: the void path can find a job's
 * rows from its id alone after a restart.
 */
export function jobRecordScanId(jobId: string): string {
  const hex = /_([0-9a-f]{32})$/.exec(jobId)?.[1];
  if (!hex) return jobId;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Run engine work for a key outside a request: reserve `maxClaims` first, run,
 * commit the verdicts of the result under `scanId`, release the rest. A key
 * that may not reserve throws ClaimMeterRefusedError before `run` is called.
 * When the result's rows cannot be written the commit throws
 * ClaimLedgerUnavailableError and the result is never returned, so no runner
 * stores or delivers a verdict that has no usage row.
 */
export async function meteredScan<T>(
  keyId: string | undefined,
  maxClaims: number,
  scanId: string,
  provider: string,
  run: () => Promise<T>,
  repeat?: { family: string; text?: string },
): Promise<T> {
  // A run of the same text by the same key within 7 days is a repeat (docs/billing-event.md
  // rule 3): sized after its record is looked up, and billed only for claims with no row yet.
  const keyOf = (sha: string) => (keyId && repeat ? routeRequestKey(ownerCaller(keyId), repeat.family, sha, provider ?? 'gemini') : undefined);
  const knownKey = repeat?.text !== undefined ? keyOf(textSha256(repeat.text)) : undefined;
  const recorded = knownKey !== undefined && keyId !== undefined && getClaimMeter().replayRecord(keyId, knownKey) !== null;
  const outcome = reserveClaimsFor(keyId, maxClaims, new Date(), { repeat: recorded });
  if (outcome.ok === false) throw new ClaimMeterRefusedError(outcome);
  try {
    const result = await run();
    const sha = (result as { inputSha256?: unknown } | null)?.inputSha256;
    const replay = typeof sha === 'string' ? keyOf(sha) : undefined;
    // Background runs re-verify a repeat: free once per claim per key within the window, then billed (N2).
    outcome.reservation?.commitScans([{ scanId, claims: billableClaims(result, provider), ...(replay !== undefined ? { replay, reuse: 'once' as const } : {}) }]);
    return result;
  } finally {
    outcome.reservation?.release();
  }
}
