/**
 * Runtime check of a verdict's shape and status.
 *
 * `ClaimStatus` is a TypeScript type, and a type validates nothing at runtime:
 * an independent examiner pushed the status `ROYALLY_CERTIFIED` from a provider
 * through scan(), the API stores, the HTTP response and a share (EP4 recert,
 * ASIF bca5a7f7ec, 02-codex-evidence.md row 1). This module is the allowlist
 * every write path checks against (emma-soul al:ea03474ab4809de5, P2, GoPMO
 * 1.18.11.3).
 */
import type { ClaimStatus, ProviderVote, VerificationResult } from '../types.js';
import { clauseOnOther, hasFirstPersonWord, hasSpeakerReferent, normaliseForMatch, selfIntroducedName } from './claim-context.js';

/** The only statuses a completed verdict may carry. `loading` and `skipped` are UI states, never verdicts. */
export const VERDICT_STATUSES = ['supported', 'contradicted', 'mixed', 'unverified'] as const;

export type VerdictStatus = (typeof VERDICT_STATUSES)[number];

const ALLOWED: ReadonlySet<string> = new Set(VERDICT_STATUSES);

export const isVerdictStatus = (value: unknown): value is VerdictStatus =>
  typeof value === 'string' && ALLOWED.has(value);

/**
 * Why `value` is not a valid verdict, or null when it is. The reason names the
 * field only: it never echoes the offending value, which can be arbitrary
 * provider output.
 */
export function verdictProblem(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'not an object';
  const v = value as Record<string, unknown>;
  if (!isVerdictStatus(v.status)) return 'status is not an allowed verdict';
  if (typeof v.explanation !== 'string') return 'explanation is not a string';
  if (!Array.isArray(v.sources)) return 'sources is not an array';
  for (const s of v.sources) {
    if (!s || typeof s !== 'object' || typeof (s as { uri?: unknown }).uri !== 'string') {
      return 'a source has no string uri';
    }
  }
  return null;
}

/**
 * The statuses a STORED result may carry: the verdicts plus `skipped`, which
 * reports render for a claim that was not sent to verification. `loading` is
 * never stored.
 */
export const STORED_STATUSES = [...VERDICT_STATUSES, 'skipped'] as const;

const STORED: ReadonlySet<string> = new Set(STORED_STATUSES);

/**
 * Why `value` may not be stored, or null when it may. Stores check the state
 * vocabulary and the source shape; the full verdict shape is checked where a
 * verdict is produced (guardVerdict), because stores legitimately receive
 * partial verdicts (the claim index takes status and sources only).
 */
export function storedVerdictProblem(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'not an object';
  const v = value as Record<string, unknown>;
  if (typeof v.status !== 'string' || !STORED.has(v.status)) return 'status is not an allowed verdict';
  if (v.sources !== undefined) {
    if (!Array.isArray(v.sources)) return 'sources is not an array';
    for (const s of v.sources) {
      if (!s || typeof s !== 'object' || typeof (s as { uri?: unknown }).uri !== 'string') {
        return 'a source has no string uri';
      }
    }
  }
  return null;
}

/**
 * The verdict as given when it is valid; otherwise an `unverified` result
 * flagged `apiError` with reason `provider_error`, so the claim reads as
 * "never checked" (and a full scan refunds it) rather than carrying a value
 * no reader can trust.
 */
export function guardVerdict(value: unknown, claimId: string): VerificationResult {
  if (verdictProblem(value) === null) return value as VerificationResult;
  return {
    claimId,
    status: 'unverified' satisfies ClaimStatus,
    explanation: 'The verifier returned a malformed verdict, so this claim was not checked.',
    sources: [],
    apiError: true,
    apiErrorReason: 'provider_error',
  };
}

/**
 * Throw unless every verification in `result` is a valid verdict. Stores call
 * this before writing, so a value that bypassed the engine (a mocked engine, a
 * caller-built object) is refused at the store too.
 */
export function assertValidVerifications(result: unknown): void {
  const verifications = (result as { verifications?: unknown } | null)?.verifications;
  if (verifications === undefined) return;
  if (!verifications || typeof verifications !== 'object' || Array.isArray(verifications)) {
    throw new InvalidVerdictError('verifications is not an object');
  }
  for (const [claimId, v] of Object.entries(verifications)) {
    const problem = storedVerdictProblem(v);
    if (problem !== null) throw new InvalidVerdictError(`claim ${claimId}: ${problem}`);
  }
}

/** The only values a scan's `overallRisk` may carry. */
export const RISK_LEVELS = ['low', 'medium', 'high', 'critical'] as const;

/**
 * Throw unless `result` is safe to store: every verification valid and, when
 * present, `overallRisk` one of RISK_LEVELS.
 */
export function assertValidScanResult(result: unknown): void {
  assertValidVerifications(result);
  const risk = (result as { overallRisk?: unknown } | null)?.overallRisk;
  if (risk !== undefined && !(RISK_LEVELS as readonly unknown[]).includes(risk)) {
    throw new InvalidVerdictError('overallRisk is not an allowed level');
  }
}

/**
 * A refused write. `statusCode` and `code` make the API's error handler answer
 * 502 `invalid_verdict` without internal detail.
 */
export class InvalidVerdictError extends Error {
  readonly code = 'invalid_verdict';
  readonly statusCode = 502;
  constructor(detail: string) {
    super(`invalid verdict: ${detail}`);
    this.name = 'InvalidVerdictError';
  }
}

export const isInvalidVerdictError = (err: unknown): err is InvalidVerdictError =>
  err instanceof Error && (err as { code?: unknown }).code === 'invalid_verdict';

/** The verdicts that can be billed. `unverified` never is: it says the claim could not be settled. */
const BILLABLE_STATUSES: ReadonlySet<string> = new Set(['supported', 'contradicted', 'mixed']);

/**
 * Longest claim id a scan may carry. The claim meter keys each usage row by
 * `<scanId UUID>:<claimId>` and refuses a longer id, so extraction refuses one
 * too (providers/extraction-error.ts): a claim the meter cannot commit must
 * never reach billing. A 36-character UUID, ':' and 58 keep the identifier at 95.
 */
export const MAX_CLAIM_ID_LENGTH = 58;

/**
 * A claim that can be billed: its sources were retrieved by the engine. All of
 * these must hold:
 * 1. the verdict is supported, contradicted or mixed;
 * 2. `sources` is an array with at least one entry;
 * 3. `provenance.retriever` is a non-empty string;
 * 4. it is not an API error (`apiError !== true`).
 * The engine alone sets `provenance.retriever`: the verify runner binds it from
 * its own table of retrievers by the provider id it resolved, and the consensus
 * engine names its own retriever. A provider's self-set provenance never
 * reaches this check through the engine, so a provider cannot make its own
 * citations billable. `unverified`, a verdict with zero sources, a verdict with
 * no engine retriever (the mock provider, for one), a provider error, a
 * malformed verdict (flagged `apiError`) and a UI state (`loading`, `skipped`)
 * are never billable. This is the one rule every billed count uses: the cost
 * log's `verified_count`, the spend ledger's `verifiedCount`, full-scan
 * served units and the API's monthly scan quota (a scan counts only when it
 * delivered at least one).
 */
export function isBillableVerdict(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const v = value as { status?: unknown; sources?: unknown; provenance?: unknown; apiError?: unknown };
  const retriever = v.provenance && typeof v.provenance === 'object'
    ? (v.provenance as { retriever?: unknown }).retriever
    : undefined;
  return typeof v.status === 'string' && BILLABLE_STATUSES.has(v.status)
    && Array.isArray(v.sources) && v.sources.length > 0
    && typeof retriever === 'string' && retriever.length > 0
    && v.apiError !== true
    && (value as { coverageRecheck?: unknown }).coverageRecheck !== true;
}

/** How many entries of a scan's `verifications` (object or array) are billable verdicts. */
export function billableVerdictCount(verifications: unknown): number {
  if (!verifications || typeof verifications !== 'object') return 0;
  const list = Array.isArray(verifications) ? verifications : Object.values(verifications);
  return list.filter(isBillableVerdict).length;
}

/** One claim of a scan that was not billed, and why. */
export interface UnbilledClaim {
  claimId: string;
  reason: string;
}

/** How many of a scan's claims were billed, how many were not, and why each was not. */
export interface BillingSummary {
  billedClaims: number;
  unbilledClaims: number;
  unbilled: UnbilledClaim[];
}

/**
 * Why `value` is not billable under isBillableVerdict. The first match wins:
 * 0. a coverage re-check (`coverageRecheck`): `coverage_recheck`, whatever its status,
 *    or, when the key's allowance refused it (`recheckNotChecked`), that code
 *    (`recheck_limit_reached`, `recheck_not_recorded`): it was not checked;
 * 1. an API error: its `apiErrorReason` when set, else `provider_error`;
 * 2. `noSourceAbstain`: `no_source` (a definite verdict downgraded for having
 *    no source a reader can open);
 * 3. `notCheckable`: `not_checkable` (the judge said the sources do not
 *    address the claim);
 * 4. a status other than supported, contradicted or mixed: the status itself
 *    (`unverified`, `skipped`, ...); a missing or non-string status reads
 *    `unverified`;
 * 5. no source: `no_source`;
 * 6. no engine retriever: `no_retriever`.
 * Only called for a value isBillableVerdict refused.
 */
function unbilledReason(value: unknown): string {
  if (!value || typeof value !== 'object') return 'unverified';
  const v = value as {
    status?: unknown; sources?: unknown; provenance?: unknown;
    apiError?: unknown; apiErrorReason?: unknown; noSourceAbstain?: unknown;
  };
  if ((v as { coverageRecheck?: unknown }).coverageRecheck === true) {
    // A re-check the key's allowance refused was not checked: say so, not just "re-check".
    const refused = (v as { recheckNotChecked?: unknown }).recheckNotChecked;
    return refused === 'recheck_limit_reached' || refused === 'recheck_not_recorded' ? refused : 'coverage_recheck';
  }
  if (v.apiError === true) {
    return typeof v.apiErrorReason === 'string' && v.apiErrorReason.length > 0 ? v.apiErrorReason : 'provider_error';
  }
  if (v.noSourceAbstain === true) return 'no_source';
  if ((v as { notCheckable?: unknown }).notCheckable === true) return 'not_checkable';
  if (typeof v.status !== 'string') return 'unverified';
  if (!BILLABLE_STATUSES.has(v.status)) return v.status;
  if (!Array.isArray(v.sources) || v.sources.length === 0) return 'no_source';
  return 'no_retriever';
}

/**
 * Which claims of a scan's `verifications` were billed and which were not,
 * with the reason for each one that was not. `verifications` is an object
 * keyed by claim id, or an array of results whose `claimId` names the claim
 * (an entry without one is named by its index). A claim is billed exactly
 * when isBillableVerdict is true, so `billedClaims` always equals
 * billableVerdictCount for the same input; billing itself is not decided
 * here. `unbilled` follows `claimOrder` (the scan's claim ids in extraction
 * order) when given, with any claim it does not name after those, in input
 * order. Without it, input order is used: an object keyed by claim id
 * enumerates in insertion order, which is the order verifications finished,
 * and puts integer-like ids first, so a caller that has the claim list passes
 * it. The reasons are unbilledReason's. Anything without verifications has no claims: zero and
 * zero. The API adds this to each scan or verify result it returns as
 * `billing`, computed on read from the verifications the caller is given.
 */
export function billingSummary(verifications: unknown, claimOrder?: readonly string[]): BillingSummary {
  if (!verifications || typeof verifications !== 'object') return { billedClaims: 0, unbilledClaims: 0, unbilled: [] };
  const entries: Array<[string, unknown]> = Array.isArray(verifications)
    ? verifications.map((v, i) => {
      const claimId = v && typeof v === 'object' ? (v as { claimId?: unknown }).claimId : undefined;
      return [typeof claimId === 'string' ? claimId : String(i), v];
    })
    : Object.entries(verifications);
  if (claimOrder && claimOrder.length > 0) {
    const rank = new Map(claimOrder.map((id, i) => [id, i] as const));
    const at = (id: string): number => rank.get(id) ?? claimOrder.length;
    entries.sort(([a], [b]) => at(a) - at(b));
  }
  const billedClaims = entries.map(([, v]) => v).filter(isBillableVerdict).length;
  const unbilled = entries
    .filter(([, v]) => !isBillableVerdict(v))
    .map(([claimId, v]) => ({ claimId, reason: unbilledReason(v) }));
  return { billedClaims, unbilledClaims: unbilled.length, unbilled };
}

/** The ids of `result.claims` in order, for billingSummary's `claimOrder`; empty when there is no claim list. */
export function claimOrderOf(result: unknown): string[] {
  const claims = result && typeof result === 'object' ? (result as { claims?: unknown }).claims : undefined;
  if (!Array.isArray(claims)) return [];
  return claims
    .map((c) => (c && typeof c === 'object' ? (c as { id?: unknown }).id : undefined))
    .filter((id): id is string => typeof id === 'string');
}

/** The explanation every claim downgraded by abstainWithoutSource carries. */
export const NO_SOURCE_EXPLANATION =
  'The search returned no source this claim can be checked against, so it is not marked supported, contradicted or mixed.';

/**
 * True when `source` is one a reader can open: its `uri` is a string that
 * parses as an absolute URL (`new URL` succeeds) with protocol `http:` or
 * `https:`. An empty or blank uri, a relative path, `javascript:`, `ftp:` and
 * a missing uri all fail.
 */
export function isOpenableSource(source: unknown): boolean {
  if (!source || typeof source !== 'object') return false;
  const uri = (source as { uri?: unknown }).uri;
  if (typeof uri !== 'string') return false;
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  return parsed.protocol === 'http:' || parsed.protocol === 'https:';
}

/**
 * A definite verdict (supported, contradicted or mixed) needs at least one
 * source the reader can open (isOpenableSource). When `result` has one of
 * those statuses, sources that cannot be opened are dropped from it; when none
 * remain, it is returned as `unverified` with `noSourceAbstain: true` and
 * NO_SOURCE_EXPLANATION, and every field taken from Google's grounded
 * response (GROUNDED_RESPONSE_FIELDS: the Search Suggestions in
 * `searchEntryPoint` and `webSearchQueries`, and any raw grounding metadata)
 * is removed. Google's grounding terms forbid modifying a Grounded Result,
 * and its Search Suggestions go with the grounded result they belong to, so a
 * verdict Faultline rewrote carries only Faultline's own words. Provenance
 * (who was asked and when) is Faultline's record, not Google's output, and is
 * kept; so is every other field. A verdict already abstained
 * (`noSourceAbstain: true`, for example one stored before this rule) has the
 * same fields removed on read. A verdict that passes keeps every grounded
 * field: its Search Suggestions must be shown with it. Anything else is
 * returned unchanged. A not-checkable result (isNotCheckable) is returned
 * as notCheckableVerdict makes it, whatever its status, before any of the
 * above. Where a
 * verdict is produced (the verify runner, the full-scan job store) it runs
 * after guardVerdict, never before: a source entry with no string uri is a
 * malformed verdict (a provider error), not an unopenable source. Every place
 * a single-provider verdict leaves the engine passes through this once: the
 * Gemini service, the verify runner (scan, stream, deep, full scan, batch,
 * report, MCP), the full-scan job store and the admin verify route. Every
 * API store that serves scan results applies it again on read
 * (abstainScanWithoutSource), so a result stored before this rule is served
 * under it. It runs before any billed count: isBillableVerdict counts
 * sources by length and sees the cleaned list, and a downgraded claim is
 * `unverified`, so it is never billed and no verified count includes it.
 *
 * A consensus result also lists each provider's vote (`providerVotes`), and
 * a reader sees every vote. The same rule applies to each vote: a supported,
 * contradicted or mixed vote keeps only its openable sources, and with none
 * left it reads `unverified` with `sources: []`, NO_SOURCE_EXPLANATION and
 * `noSourceAbstain: true`, with the grounded response fields removed the
 * same way (its other fields kept). A vote with any other
 * status is unchanged. Votes are checked even when the fused verdict is
 * already not definite. This is a rewrite for the reader after fusion: the
 * voting, the fused status and the billed count are decided before it and
 * are not changed by it. Because abstainScanWithoutSource calls this for each
 * verification, stored results are guarded on read the same way, votes
 * included. The same object is returned when nothing changed.
 */
export function abstainWithoutSource<T extends VerificationResult>(result: T): T {
  if (!result || typeof result !== 'object') return result;
  const votes = abstainVotesWithoutSource(result.providerVotes);
  const withVotes: T = votes === result.providerVotes ? result : { ...result, providerVotes: votes };
  if (isNotCheckable(withVotes)) return notCheckableVerdict(withVotes);
  if (!BILLABLE_STATUSES.has(withVotes.status as string)) {
    return withVotes.noSourceAbstain === true ? withoutGroundedResponse(withVotes) : withVotes;
  }
  const sources: unknown[] = Array.isArray(withVotes.sources) ? withVotes.sources : [];
  const openable = sources.filter(isOpenableSource);
  if (openable.length > 0) {
    return openable.length === sources.length ? withVotes : { ...withVotes, sources: openable as T['sources'] };
  }
  return { ...withoutGroundedResponse(withVotes), status: 'unverified', explanation: NO_SOURCE_EXPLANATION, sources: [], noSourceAbstain: true };
}

/** The explanation every claim the judge marked not checkable carries. */
export const NOT_CHECKABLE_EXPLANATION =
  'The sources found do not address this claim, so it could not be checked against them. It adds no risk.';

/**
 * True when `value` is a not-checkable result: `notCheckable: true` and not an
 * API error (a check that never ran stays an API error, whatever else it
 * carries). The flag decides, not the status: a not-checkable result is
 * always reported `unverified` (notCheckableVerdict).
 */
export function isNotCheckable(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const v = value as { notCheckable?: unknown; apiError?: unknown };
  return v.notCheckable === true && v.apiError !== true;
}

/**
 * `result` as a not-checkable claim (GoPMO 1.18.11.7.19): status `unverified`,
 * NOT_CHECKABLE_EXPLANATION (or, kept as it is, REFERENCE_UNNAMED_EXPLANATION), `sources: []`, `notCheckable: true`, and no
 * `noSourceAbstain`. The sources are dropped because they are not about the
 * claim, and every field of Google's grounded response
 * (GROUNDED_RESPONSE_FIELDS) is removed, as abstainWithoutSource does: the
 * reported result is no longer Google's grounded result. Provenance and every
 * other field are kept. The same object when it already has this shape.
 * The Gemini verify calls make this when the judge's reply says
 * `sourcesAddressClaim: false`, whatever status it gave; abstainWithoutSource
 * applies it again wherever a verdict leaves the engine or is read from a store.
 */
export function notCheckableVerdict<T extends VerificationResult>(result: T): T {
  const settled = result.status === 'unverified'
    && (result.explanation === NOT_CHECKABLE_EXPLANATION || result.explanation === REFERENCE_UNNAMED_EXPLANATION)
    && Array.isArray(result.sources) && result.sources.length === 0
    && result.notCheckable === true
    && !('noSourceAbstain' in result)
    && !GROUNDED_RESPONSE_FIELDS.some((k) => k in result);
  if (settled) return result;
  const out: T = { ...withoutGroundedResponse(result), status: 'unverified', explanation: NOT_CHECKABLE_EXPLANATION, sources: [], notCheckable: true };
  delete (out as { noSourceAbstain?: boolean }).noSourceAbstain;
  return out;
}

/** The explanation a first-person claim carries when no source names its speaker. */
export const FIRST_PERSON_NO_SPEAKER_SOURCE_EXPLANATION =
  'First-person claim: no source names the speaker, so the sources may be about someone else.';

/** The explanation a first-person claim carries when the text does not name its speaker. */
export const FIRST_PERSON_NO_SPEAKER_EXPLANATION =
  'First-person claim: the text does not name the speaker, so no source can be tied to them.';

/**
 * True when `text` holds `name` as whole words (Unicode-aware: no letter, digit
 * or underscore right before or after), both normalised by normaliseForMatch,
 * any case after the first letter, which must match exactly: "Ann" is not found
 * in "Annual lab review", "Rose" not in "sales rose 4%", "Northwind Labs" is
 * found in "NORTHWIND LABS said".
 */
function holdsName(text: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+');
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'giu');
  for (const m of normaliseForMatch(text).matchAll(pattern)) if (m[0][0] === name[0]) return true;
  return false;
}

/**
 * True when a source's title, excerpts or snippet holds `name` (holdsName:
 * whole words, first letter exact). A copy of the text under check
 * (`copyOfInput: true`, lib/self-copy.ts) never counts: the text naming its own
 * speaker is not an independent source about them.
 */
export function sourceNames(source: unknown, name: string): boolean {
  if (!source || typeof source !== 'object') return false;
  if ((source as { copyOfInput?: unknown }).copyOfInput === true) return false;
  const s = source as { title?: unknown; excerpts?: unknown; snippet?: unknown };
  const texts: unknown[] = [s.title, s.snippet, ...(Array.isArray(s.excerpts) ? s.excerpts : [])];
  return texts.some((t) => typeof t === 'string' && holdsName(t, name));
}

/**
 * True when a claim is its writer speaking: a first-person word, "the author" as
 * its subject, or a first-person source sentence. A citation claim never is.
 */
export function isFirstPersonClaim(claim: { text: string; citation?: unknown; firstPersonSource?: boolean }): boolean {
  return !claim.citation && (hasFirstPersonWord(claim.text) || hasSpeakerReferent(claim.text) || claim.firstPersonSource === true);
}

/**
 * The first-person gate, applied after the judge on every verify path (the
 * verify runner, right after abstainWithoutSource). For a claim whose text has
 * a first-person word outside quotation marks (lib/claim-context.ts
 * hasFirstPersonWord), whose text refers to "the author", "the writer" or "the
 * speaker" (hasSpeakerReferent), or whose source sentence is first person
 * (`firstPersonSource`):
 * - a supported, contradicted or mixed verdict stands only when at least one of
 *   its sources' title, excerpts or snippet contains the claim's context
 *   `subject` (the speaker's name, as whole words, first letter exact, any case
 *   after it: holdsName). A copy of the text under check
 *   (`copyOfInput: true`) never counts as such a source. With no context
 *   subject, the name from a self-introduction in the claim text
 *   (lib/claim-context.ts selfIntroducedName: "I'm Emma Sol, ...") is used the
 *   same way. With no subject and no such name, or no such
 *   source, it becomes `unverified` with a first-person explanation; its sources
 *   and other fields are kept;
 * - a not-checkable result becomes plain `unverified` with that explanation:
 *   the `notCheckable` flag is removed, so the claim reads unverified rather
 *   than "adds no risk".
 * Anything else is returned as given: an API error (never checked) keeps its
 * reason, an `unverified` verdict stays as it is, and a citation claim
 * (`claim.citation`, its text built from the work's title and authors) is not gated. `unverified` is never
 * billable (isBillableVerdict), and abstainWithoutSource leaves the result
 * unchanged, so stores that re-apply it on read serve the same result.
 */
export function firstPersonVerdict<T extends VerificationResult>(
  claim: { text: string; context?: { subject?: unknown }; citation?: unknown; firstPersonSource?: boolean },
  result: T,
): T {
  if (!result || typeof result !== 'object' || result.apiError === true) return result;
  // A citation claim's text is built from the work's fields (title, authors), not said by a speaker.
  if (!claim || !isFirstPersonClaim(claim)) return result;
  const notCheckable = isNotCheckable(result);
  if (!notCheckable && !BILLABLE_STATUSES.has(result.status as string)) return result;
  // "We moved to Python 3.13, which removed the lock by default.": a page can show the second part wrong
  // whoever "we" are. It cannot show the first part right, so only "contradicted" stands.
  if (!notCheckable && result.status === 'contradicted' && clauseOnOther(claim.text) !== undefined) return result;
  // With no context subject, a self-introduction in the claim ("I'm Emma Sol, ...") names the speaker.
  const named = typeof claim.context?.subject === 'string' && claim.context.subject.trim() !== ''
    ? claim.context.subject : selfIntroducedName(claim.text) ?? '';
  const subject = normaliseForMatch(named);
  if (!notCheckable && subject !== '' && Array.isArray(result.sources) && result.sources.some((s) => sourceNames(s, subject))) {
    return result;
  }
  const out: T = {
    ...result,
    status: 'unverified',
    explanation: subject === '' ? FIRST_PERSON_NO_SPEAKER_EXPLANATION : FIRST_PERSON_NO_SPEAKER_SOURCE_EXPLANATION,
  };
  delete (out as { notCheckable?: boolean }).notCheckable;
  return out;
}

/** The explanation a claim carries when what spoke against it was about something else, or nobody can know what the claim is about. */
export const OTHER_SUBJECT_EXPLANATION =
  'The sources that disagree speak of another subject or another period, so they do not show that this statement is wrong. It is not confirmed either.';
export const SUBJECT_UNKNOWN_EXPLANATION =
  'The sources found give something else, but the text does not say clearly enough what this statement is about, so they do not show that it is wrong.';

/**
 * `result` for a claim the judge called contradicted from evidence about another
 * subject or period ('no'), or one that does not say what it is about ('cannot
 * tell'): `unverified`, with the sources kept so the reader can look. Never billed.
 */
export function otherSubjectVerdict<T extends VerificationResult>(result: T, answer: 'no' | 'cannot tell'): T {
  return { ...result, status: 'unverified', explanation: answer === 'no' ? OTHER_SUBJECT_EXPLANATION : SUBJECT_UNKNOWN_EXPLANATION };
}

/** The same when the second opinion rests on what the model knows and no page it found says so. */
export const KNOWN_RIGHT_NOTE = 'A second check holds the statement to be right from what the model knows, but found no page that says so. It is not called wrong.';

/** Added to the explanation when the evidence disagrees with a claim the second opinion holds to be right. */
export const SECOND_OPINION_NOTE = 'A second search found the statement to be right, so it is not called wrong. Look at the sources.';

/** The explanation a citation claim carries when the reference gives no title and no DOI, so no search can tell which work it means. */
export const REFERENCE_UNNAMED_EXPLANATION =
  'This reference was read without a title or a DOI. The search found work by these authors, but that does not show that the cited work exists. Add its title or DOI to have it checked.';

/**
 * `result` for a citation claim with no title and no DOI (lib/citation.ts
 * isUnnamedReference) that the judge supported: "a work by the World Health
 * Organization (2024) exists" is true whatever was cited, so it is not checked:
 * `unverified`, REFERENCE_UNNAMED_EXPLANATION, no sources, `notCheckable: true`. It
 * adds no risk and is never billed. A search that finds nothing by those authors is
 * still referenceNotFoundVerdict, and any other status is kept.
 */
export function unnamedReferenceVerdict<T extends VerificationResult>(result: T): T {
  return { ...notCheckableVerdict(result), explanation: REFERENCE_UNNAMED_EXPLANATION };
}

/** The explanation a citation claim carries when the search found no record of the work. */
export const REFERENCE_NOT_FOUND_EXPLANATION =
  'No record of this reference was found in the sources searched, so it may not exist as cited. Check it before relying on it.';

/**
 * `result` for a citation claim (N-237) that the judge said the sources do not
 * address: status `unverified`, REFERENCE_NOT_FOUND_EXPLANATION, `sources: []`
 * and `referenceNotFound: true`, with no `notCheckable` and no
 * `noSourceAbstain`. For a claim that a cited work exists, a search that finds
 * nothing about the work is the finding, so unlike a not-checkable claim this
 * one counts as unverified and raises the scan's risk (calculateRisk). It is
 * not `contradicted`: a real but little-indexed work can also go unfound.
 * Provenance and every other field are kept; the grounded response fields are
 * removed as in notCheckableVerdict. Never billed (not a definite verdict).
 */
export function referenceNotFoundVerdict<T extends VerificationResult>(result: T): T {
  const out: T = { ...withoutGroundedResponse(result), status: 'unverified', explanation: REFERENCE_NOT_FOUND_EXPLANATION, sources: [], referenceNotFound: true };
  delete (out as { notCheckable?: boolean }).notCheckable;
  delete (out as { noSourceAbstain?: boolean }).noSourceAbstain;
  return out;
}

/** One vote under the rule above; the same object when nothing changed. */
function abstainVoteWithoutSource(vote: ProviderVote): ProviderVote {
  if (!vote || typeof vote !== 'object') return vote;
  if (!BILLABLE_STATUSES.has(vote.status as string)) {
    return vote.noSourceAbstain === true ? withoutGroundedResponse(vote) : vote;
  }
  const sources: unknown[] = Array.isArray(vote.sources) ? vote.sources : [];
  const openable = sources.filter(isOpenableSource);
  if (openable.length > 0) {
    return openable.length === sources.length ? vote : { ...vote, sources: openable as ProviderVote['sources'] };
  }
  return { ...withoutGroundedResponse(vote), status: 'unverified', explanation: NO_SOURCE_EXPLANATION, sources: [], noSourceAbstain: true };
}

/**
 * The fields a verdict can carry from Google's grounded response besides its
 * status, explanation and sources (which the abstain rule replaces):
 * `searchEntryPoint` and `webSearchQueries` are set by the Gemini grounded
 * verify (searchSuggestionsOf in services/geminiService.ts); the raw
 * grounding metadata names are never set by the engine and are removed in
 * case a stored or provider-built object carries them.
 */
export const GROUNDED_RESPONSE_FIELDS = [
  'searchEntryPoint',
  'webSearchQueries',
  'groundingMetadata',
  'groundingChunks',
  'groundingSupports',
] as const;

/** `v` without GROUNDED_RESPONSE_FIELDS; the same object when it has none of them. */
function withoutGroundedResponse<V extends object>(v: V): V {
  if (!GROUNDED_RESPONSE_FIELDS.some((k) => k in v)) return v;
  const out: Record<string, unknown> = { ...(v as Record<string, unknown>) };
  for (const k of GROUNDED_RESPONSE_FIELDS) delete out[k];
  return out as V;
}

/** `votes` with every vote guarded; the same array when no vote changed, and anything not an array as given. */
function abstainVotesWithoutSource(votes: ProviderVote[] | undefined): ProviderVote[] | undefined {
  if (!Array.isArray(votes)) return votes;
  let changed = false;
  const next = votes.map((v) => {
    const g = abstainVoteWithoutSource(v);
    if (g !== v) changed = true;
    return g;
  });
  return changed ? next : votes;
}

/**
 * `result` with abstainWithoutSource applied to every entry of its
 * `verifications` (an object keyed by claim id, or an array). Returns a new
 * object when anything changed and never modifies `result`, so stored data is
 * left as written and guarded on read. Anything without verifications is
 * returned unchanged. Every API store that returns a scan result calls this
 * on read: the scan cache (scan and deep scan), the stored-scan store, the
 * scan queue and the full-scan job store.
 */
export function abstainScanWithoutSource<T>(result: T): T {
  if (!result || typeof result !== 'object') return result;
  const verifications = (result as { verifications?: unknown }).verifications;
  if (!verifications || typeof verifications !== 'object') return result;
  const guard = (v: unknown): unknown =>
    v && typeof v === 'object' ? abstainWithoutSource(v as VerificationResult) : v;
  let changed = false;
  let next: unknown;
  if (Array.isArray(verifications)) {
    next = verifications.map((v) => {
      const g = guard(v);
      if (g !== v) changed = true;
      return g;
    });
  } else {
    const out: Record<string, unknown> = {};
    for (const [id, v] of Object.entries(verifications)) {
      const g = guard(v);
      if (g !== v) changed = true;
      out[id] = g;
    }
    next = out;
  }
  return changed ? { ...result, verifications: next } : result;
}
