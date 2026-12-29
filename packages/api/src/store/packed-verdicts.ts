import { createHash } from 'node:crypto';
import { abstainScanWithoutSource, abstainWithoutSource, billingSummary, claimOrderOf, isBillableVerdict, type BillingSummary } from '@nxtg/faultline/lib/verdict-guard.js';
import type { FullScanResult } from '@nxtg/faultline/cli/scan.js';
import type { ApiErrorReason, VerificationResult } from '@nxtg/faultline/types.js';
import { DOI_RETRIEVER } from '@nxtg/faultline/evidence/doi.js';
import { PackedJson } from '../lib/packed-json.js';

/**
 * A deep scan's verdicts and result as the job store keeps them. A verdict carries the
 * passages of its sources, about 26 KB of text, and a job can have hundreds: each is kept
 * as compressed JSON of its own, so that an answer can be written verdict by verdict, and
 * beside it what the counts need.
 */
export interface VerdictFacts {
  status: VerificationResult['status'];
  apiError: boolean;
  apiErrorReason?: ApiErrorReason;
  recheckNotChecked?: VerificationResult['recheckNotChecked'];
  billable: boolean;
  /** False for a verdict the DOI registry settled, without a model or a search. */
  searched: boolean;
}

/** `verdict` under the rule for definite verdicts without an openable source, and what the counts need of it. */
export function factsOf(given: VerificationResult): { verdict: VerificationResult; facts: VerdictFacts } {
  const verdict = abstainWithoutSource(given);
  return {
    verdict,
    facts: {
      status: verdict.status,
      apiError: verdict.apiError === true,
      apiErrorReason: verdict.apiErrorReason,
      recheckNotChecked: verdict.recheckNotChecked,
      billable: isBillableVerdict(verdict),
      searched: verdict.provenance?.retriever !== DOI_RETRIEVER,
    },
  };
}

/** `verdict` without the passages of its sources: what the counts and the report of a job still need when it is stored packed. */
export function withoutPassages(verdict: VerificationResult): VerificationResult {
  return {
    ...verdict,
    sources: verdict.sources?.map(({ title, uri }) => ({ title, uri })),
    ...(verdict.independentEvidence === undefined ? {} : { independentEvidence: { ...verdict.independentEvidence, sources: verdict.independentEvidence.sources?.map(({ title, uri }) => ({ title, uri })) } }),
    ...(verdict.providerVotes === undefined ? {} : { providerVotes: undefined }),
  } as VerificationResult;
}

const digestOf = (json: string): string => createHash('sha1').update(json).digest('base64');

export class PackedVerdict {
  private constructor(readonly facts: VerdictFacts, readonly json: PackedJson<VerificationResult>, private readonly digest: string) {}

  static of(given: VerificationResult): PackedVerdict {
    const { verdict, facts } = factsOf(given);
    const json = JSON.stringify(verdict);
    return new PackedVerdict(facts, PackedJson.ofJson(json), digestOf(json));
  }

  /** The bytes of `json` when this verdict is written the same, so the two are kept once. */
  sameAs(json: string): PackedJson<VerificationResult> | undefined {
    return digestOf(json) === this.digest ? this.json : undefined;
  }
}

/** A finished job's result: its members packed, its verdicts one by one. */
export class PackedResult {
  private constructor(
    /** As FullScanResult, each member of some size packed. */
    readonly members: Record<string, unknown>,
    readonly billing: BillingSummary | undefined,
    /** What it takes beside the verdicts of the job itself. */
    readonly bytes: number,
  ) {}

  /** `fromLanded`: the result's own verdicts were cut short (withoutPassages); those the job recorded stand for them. */
  static of(given: FullScanResult, landed: ReadonlyArray<PackedVerdict | VerificationResult | undefined>, ids: readonly string[], fromLanded = false): PackedResult {
    const result = abstainScanWithoutSource(given);
    const placeOf = new Map(ids.map((id, i) => [id, i]));
    let bytes = 0;
    const packed = <T>(json: string): PackedJson<T> => {
      const made = PackedJson.ofJson<T>(json);
      bytes += made.bytes + 100;
      return made;
    };
    const members: Record<string, unknown> = {};
    for (const [name, member] of Object.entries(result)) {
      if (name === 'verifications' && member !== null && typeof member === 'object') {
        members[name] = Object.fromEntries(Object.entries(member as Record<string, VerificationResult>).map(([id, verdict]) => {
          const same = landed[placeOf.get(id) ?? -1];
          if (fromLanded && same instanceof PackedVerdict) return [id, same.json];
          const json = JSON.stringify(verdict);
          return [id, (same instanceof PackedVerdict ? same.sameAs(json) : undefined) ?? packed(json)];
        }));
      } else {
        const json = JSON.stringify(member);
        members[name] = json !== undefined && json.length > 200 ? packed(json) : member;
      }
    }
    const { verifications } = result as { verifications?: unknown };
    const billing = verifications && typeof verifications === 'object' ? billingSummary(verifications, claimOrderOf(result)) : undefined;
    return new PackedResult(members, billing, bytes);
  }
}

/** `value` with every PackedJson in it as the value it holds. */
export function unpacked<T>(value: T): T {
  if (value instanceof PackedJson) return value.value() as T;
  if (Array.isArray(value)) return value.map(unpacked) as T;
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, member]) => [key, unpacked(member)])) as T;
  return value;
}
