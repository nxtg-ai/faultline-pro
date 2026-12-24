
export type ClaimType = 'fact' | 'opinion' | 'interpretation';

export type ClaimStatus = 'supported' | 'contradicted' | 'mixed' | 'unverified' | 'loading' | 'skipped';

export interface Claim {
  id: string;
  text: string;
  type: ClaimType;
  importance: number; // 1 to 5
  /**
   * Set when the claim is a bibliography entry or an inline citation (N-237).
   * The claim is then a `fact` whose text says the cited work exists as cited,
   * one claim per reference, never one per field. See lib/citation.ts.
   */
  citation?: CitationRef;
  /**
   * Set on every claim guaranteeClaimPerSentence adds: no claim held the whole
   * input sentence (a claim may have reworded it, changed a detail, been typed
   * opinion, or not been extracted at all), single- or multi-sentence input.
   * The sentence is checked again as written; the check is never billed and is
   * ranked after every extracted claim under the verify cap.
   */
  coverageRecheck?: boolean;
  /**
   * What the claim depends on from elsewhere in the text: who or what it is
   * about, the group or place it is limited to, its time frame, and the baseline
   * of a comparison. It comes from a second, separate context call and is kept only
   * after a code check that each field is an exact substring of the text. When set, the search query and the judge prompt carry
   * it; when absent, both are exactly as before. The claim text itself is never
   * rewritten. A first-person claim is reported unverified unless a source names
   * its `subject` (verdict-guard.ts firstPersonVerdict).
   */
  context?: ClaimContext;
  /**
   * Set by the scan, never by a model: the input sentence this claim was taken
   * from holds its own markdown link or bare URL. The judge prompt then says a
   * different number in that source contradicts the claim. Absent otherwise,
   * and the judge request is exactly as before.
   */
  ownLink?: boolean;
  /**
   * Set by code (scan.ts markFirstPersonSources), never by a model: the input
   * sentence this claim was extracted from speaks in the first person. The
   * first-person gate reads it as well as the claim text, so a claim the model
   * rewrote into the third person ("our fleet" -> "the fleet", "I work" -> "The
   * author works") is still gated. The sentence is found by
   * sentenceIndexesOfClaimWithFallback (content-word fallback included).
   */
  firstPersonSource?: boolean;
  /**
   * Set by code (scan.ts markSourceSentences), never by a model: the input
   * sentence(s) this claim was extracted from, each with the sentences next to
   * it. The self-copy guard (lib/self-copy.ts) uses them to tell a copy of the
   * text under check from independent evidence.
   */
  sourceSentences?: Array<{ sentence: string; neighbours: string[] }>;
  // P-08b NOTE (TQ-003): Add `dependencies?: string[]` — array of claim IDs that this
  // claim logically depends on being true. Required for true weakest-chain traversal and
  // full claim-graph visualization. Deferred from Kaggle branch to avoid complicating
  // the stash/merge decision. Extraction prompts for all three providers will need updating
  // to identify logical dependencies when this is added.
}

/** A claim's context fields (Claim.context). Each is text copied from the customer's text. */
export interface ClaimContext {
  /** Who or what the claim is about, when its own text does not name it. */
  subject?: string;
  /** The group, place or condition the claim is limited to. */
  scope?: string;
  /** The claim's time frame. */
  time?: string;
  /** What a comparison or change in the claim is measured against. */
  baseline?: string;
}

/**
 * The parsed fields of one cited work (N-237). Every field is optional except
 * that a citation names at least a title, or authors and a year.
 */
export interface CitationRef {
  /** The cited title, as the text gives it. */
  title?: string;
  /** The authors as the text gives them, e.g. "LeCun, Y., Bengio, Y. & Hinton, G." or "Smith et al.". */
  authors?: string;
  /** The publication year as cited. */
  year?: string;
  /** Journal, conference, publisher or other venue. */
  venue?: string;
  /** The cited DOI, normalized (lowercase, no resolver prefix), when the citation carries one. */
  doi?: string;
  /** The reference as it appears in the scanned text, verbatim, so the per-sentence guarantee sees it as covered. */
  raw?: string;
}

export interface Source {
  title: string;
  uri: string;
  /**
   * The relevant span of evidence text for this source (additive, optional for
   * backward-compat). Populated by retrievers that can map a quoted/cited span
   * to each URL (e.g. OpenAIWebSearchRetriever via url_citation start/end index).
   * Consumed by the inc-2 NLI gate; safe to omit elsewhere.
   */
  snippet?: string;
  /**
   * The search service's own excerpts from the page, as it returned them
   * (the parallel grounding mode; `snippet` is these joined for the judge).
   */
  excerpts?: string[];
  /** The page's publication date as the search service reported it (Parallel `publish_date`), when it did. */
  publishDate?: string;
  /**
   * The passage of the fetched page that best matches the claim, with the fetch
   * time (evidence/passage.ts). Taken from the page's own bytes, never from the
   * model's reply; `snippet` above is model-derived and is not evidence.
   */
  evidence?: SourceEvidence;
  /**
   * Set by the self-copy guard (lib/self-copy.ts): this result is a copy of the
   * text under check (it holds the claim's source sentence and a neighbouring
   * sentence verbatim), so it was not shown to the judge and did not count as
   * evidence. Shown so the reader can see why.
   */
  copyOfInput?: boolean;
  /** "copy of the text under check" when copyOfInput is set. */
  note?: string;
}

/**
 * How a secondary search ended, so "it ran and found nothing" never reads like
 * "it failed". hits: at least one source came back. zero: the call succeeded
 * and returned no sources. timeout: the call was stopped by its deadline.
 * provider_error: an HTTP error, a network error, a missing API key, or any
 * other thrown error. parse_error: a 2xx reply that could not be read as
 * sources (bad JSON or an unexpected shape). policy_block: the provider, or our
 * own guard, refused the request on content or safety policy.
 */
export type RetrievalStatus = 'hits' | 'zero' | 'timeout' | 'provider_error' | 'parse_error' | 'policy_block';

/** Passages from a second retriever, kept apart from the verdict's own sources. */
export interface IndependentEvidence {
  /** How the search ended. An empty `sources` list means nothing was found only when this is `zero`. */
  status: RetrievalStatus;
  /** A short reason for a status other than hits, e.g. 'http 500'. Never a response body, a secret or claim text. */
  detail?: string;
  /** The retriever's name, e.g. 'openai-web-search'. */
  retriever: string;
  /** The model that ran the search, when the retriever reports one. */
  model?: string;
  /** When the search returned (ISO 8601). */
  retrievedAt: string;
  /** The retriever's result pages, each with what fetching it found. No model-written snippet. */
  sources: Source[];
}

/** What fetching one cited source found (Honor System #3, GoPMO 1.18.11.3 P1b). */
export interface SourceEvidence {
  /**
   * ok: a passage matched. no_match: the page was read and no sentence matched
   * the claim. http_error: the page answered non-2xx. unsupported_type: not
   * HTML or plain text (a PDF, an image). blocked: the URL or a redirect target
   * was refused (private address, not http/https). fetch_failed: network error
   * or timeout, or the site's robots.txt could not be read (RFC 9309: then
   * nothing there is fetched). not_fetched: deliberately not requested (see `reason`).
   */
  status: 'ok' | 'no_match' | 'http_error' | 'unsupported_type' | 'blocked' | 'fetch_failed' | 'not_fetched';
  /**
   * Why a source was not fetched. provider_terms: the link came from Gemini
   * Grounding with Google Search, whose terms forbid "using Links to identify
   * destination pages for crawling or scraping" (emma-soul ruling
   * al:07b45f0562efbbf0, 2026-10-14). robots: that site's robots.txt
   * disallows FaultlineEvidence for the page or a redirect hop (emma-soul
   * al:15b443bc1ccf7a4e). Present only with status not_fetched.
   */
  reason?: 'provider_terms' | 'robots';
  /** The matched passage, at most 300 Unicode code points, ellipsis included; null unless status is ok. */
  passage: string | null;
  /** When the fetch finished or failed (ISO 8601). Absent when nothing was fetched. */
  fetchedAt?: string;
  /** The URL the page was finally read from, when redirects changed it. */
  finalUri?: string;
  httpStatus?: number;
  /** SHA-256 (hex) of the bytes read, so the page can be re-checked later. */
  contentSha256?: string;
  /** True when the page was longer than the read cap and only its start was read. */
  truncated?: boolean;
}

/**
 * Consensus metadata attached to a fused multi-provider verdict.
 * Present only on verdicts produced by the consensus engine (consensusVerify).
 *
 * - `agreement`: 'unanimous' when every real verdict agrees; 'majority' when a
 *   plurality agrees but at least one dissents; 'split' on a tie / no clear
 *   plurality.
 * - `providerCount` (LOCK B): the number of providers that returned a REAL
 *   verdict (status ∈ supported|contradicted|mixed). Dead/errored providers
 *   (claude-on-400, missing key, network) are EXCLUDED from this count.
 * - `dissenting`: number of real verdicts whose status differs from the fused
 *   majority status.
 */
export interface ConsensusMeta {
  agreement: 'unanimous' | 'majority' | 'split';
  providerCount: number;
  dissenting?: number;
}

/**
 * One provider's individual vote inside a consensus verdict.
 * Failed providers ARE listed here (so the UI can render "unavailable"), with
 * their failure status — but they do not count toward consensus.providerCount.
 *
 * `sources` (LOCK A): the SHARED retrieved set every provider judged against,
 * NOT the provider's own returned sources.
 */
export interface ProviderVote {
  provider: string;
  status: ClaimStatus;
  sources: Source[];
  explanation?: string;
  /** The model that voted, only when it is not the provider's configured one. */
  model?: string;
  /** True when this provider's grounded verify never ran (quota/auth/5xx) or its reply was unreadable. */
  apiError?: boolean;
  /** The provider's own reason, when it reported one (e.g. 'provider_unparseable'). */
  apiErrorReason?: ApiErrorReason;
  /** True when this vote said supported, contradicted or mixed with no source a reader can open, so it is reported as unverified (abstainWithoutSource). */
  noSourceAbstain?: boolean;
}

/**
 * What a provider failure was, after the engine's retries: 429, 503, a timeout, or anything else.
 * 'provider_out_of_credits' is a provider account with no credits left (often also a 429), which a
 * retry cannot fix, unlike 'rate_limited' (providers/out-of-credits.ts).
 * Two are about the reply rather than the call: 'provider_unparseable' (no readable verdict) and
 * 'output_truncated' (the reply stopped at its output-token ceiling, providers/call-ceilings.ts).
 */
export type ApiErrorReason =
  | 'rate_limited' | 'provider_out_of_credits' | 'provider_unavailable' | 'timeout' | 'provider_error' | 'provider_unparseable' | 'output_truncated';

/**
 * Who produced a verdict and when, bound at the provider call itself (Honor
 * System point #2, GoPMO 1.18.11.3 P1a). Absent on a verdict whose check never
 * ran (`apiError`).
 */
export interface VerdictProvenance {
  /** Provider id: 'gemini', 'openai', 'claude', 'perplexity', 'mock', a registered name, or 'consensus'. */
  provider: string;
  /** Model id. Gemini reports the model that served the request (`modelVersion`); otherwise the configured model. Consensus lists `name:model` per voter, joined by '+'. */
  model: string;
  /** When the provider call that produced this verdict returned (ISO 8601). */
  verifiedAt: string;
  /**
   * What retrieved the evidence: 'gemini-grounding' for a Gemini search with
   * the googleSearch tool, 'parallel-search' for the
   * parallel grounding mode (retrieve, then judge), or the consensus rig's
   * retriever name. Absent when no retrieval ran.
   */
  retriever?: string;
  /**
   * When the evidence was retrieved (ISO 8601). On a scan with Gemini's own search it
   * is the time the whole check returned, as `verifiedAt`; consensus records when
   * its shared retrieval returned. Absent when no retrieval ran.
   */
  retrievedAt?: string;
  /**
   * The retriever's own model or mode label, when the retriever is a separate
   * search service (the parallel grounding mode records 'parallel-search-default').
   * Absent for a Gemini grounded call and for consensus.
   */
  retrieverModel?: string;
  /**
   * True when the judge's configured Gemini model was rate-limited and the
   * verdict came from FAULTLINE_GEMINI_FALLBACK_MODEL instead; `model` then
   * names the fallback model. Absent on every other verdict (GoPMO 1.18.11.7.127).
   */
  judgeFallback?: true;
}

export interface VerificationResult {
  claimId: string;
  status: ClaimStatus;
  explanation: string;
  sources: Source[];
  /**
   * True when verification could NOT be performed due to a provider/API error
   * (quota 429, model 503, network) rather than a real grounding verdict.
   * `status` will be 'unverified' in this case, but that 'unverified' means
   * "we never checked", NOT "we checked and found no support". Consumers MUST
   * distinguish the two — silently treating an API failure as an unsupported
   * claim is the failure mode this flag exists to prevent.
   */
  apiError?: boolean;
  /**
   * Why a claim got no verdict: set only together with `apiError: true`, by the
   * engine's retry ladder after its final attempt. A full scan reports it per
   * unserved claim so a refund can say what was lost (emma-soul refund ruling,
   * GoPMO 1.18.11.3.12). A provider also sets it on a reply it could not use
   * ('provider_unparseable', 'output_truncated'). Absent on a real verdict; on a
   * consensus result only when every failed vote carried the same reply reason.
   */
  apiErrorReason?: ApiErrorReason;
  /**
   * True when the provider's reply carried no readable verdict (not JSON, or no
   * status from the prompt's list). Since 2026-10-16 such a claim is unchecked:
   * status 'unverified', `apiError: true`, `apiErrorReason: 'provider_unparseable'`
   * (providers/verdict-reply.ts). Before that Gemini reported it as 'mixed' and
   * this flag was the only marker (verdict-accuracy prereg G0 §3). Absent otherwise.
   */
  parseFallback?: boolean;
  /**
   * True when a provider returned 'supported', 'contradicted' or 'mixed' with no
   * source and the engine reported 'unverified' instead (abstainWithoutSource in
   * lib/verdict-guard.ts): a definite verdict needs a source the reader can open.
   * Absent otherwise. It lets the accuracy run count how often this fires and
   * against which gold labels.
   */
  noSourceAbstain?: boolean;
  /**
   * The verdict of a coverage re-check claim (Claim.coverageRecheck): never
   * billed (unbilled reason `coverage_recheck`), never counted as served.
   */
  coverageRecheck?: boolean;
  /**
   * Set on a coverage re-check that was NOT checked (status `skipped`, no
   * provider call): `recheck_limit_reached` when the key's free re-checks for the
   * month are used up, `recheck_not_recorded` when the re-check could not be
   * recorded against the key (lib/recheck-allowance.ts). It is also the claim's
   * unbilled reason.
   */
  recheckNotChecked?: 'recheck_limit_reached' | 'recheck_not_recorded';
  /**
   * True when the judge said the sources do not address the claim at all
   * (`sourcesAddressClaim: false` in its reply, GoPMO 1.18.11.7.19): for
   * example a claim about the scanned text itself, whose sources are about
   * other things. Such a claim reads `unverified` with NOT_CHECKABLE_EXPLANATION
   * and no sources, whatever status the judge gave (lib/verdict-guard.ts). A
   * supported reference with no title and no DOI has it too, with
   * REFERENCE_UNNAMED_EXPLANATION. It
   * is not a failure and not a verdict: it adds no risk (calculateRisk leaves
   * it out), is never billed, and maps to UNCHECKED / not_verifiable on the
   * guard and MCP surfaces. Absent on every other result, so a claim the
   * sources do address is unchanged.
   */
  notCheckable?: boolean;
  /**
   * True on a citation claim (N-237) whose search found no record of the cited
   * work: the judge said the sources do not address it. It reads `unverified`
   * with REFERENCE_NOT_FOUND_EXPLANATION and no sources, and unlike
   * `notCheckable` it counts toward the scan's risk (lib/verdict-guard.ts,
   * referenceNotFoundVerdict). Never billed. Absent on every other result.
   */
  referenceNotFound?: boolean;
  /**
   * What the verdict rests on, as labels from a fixed list set by code
   * (lib/disposition.ts): `first_person`, `speaker_own_account`, `copy_set_aside`,
   * `no_source_found`, `subject_not_named_in_sources`, `independent_source`. It
   * never changes `status`. Absent on a claim that was not checked.
   */
  disposition?: Array<{ kind: 'first_person' | 'speaker_own_account' | 'copy_set_aside' | 'no_source_found' | 'subject_not_named_in_sources' | 'independent_source'; url?: string }>;
  /**
   * Google Search Suggestions for the grounded prompt behind this verdict,
   * passed through unaltered from `candidates[0].groundingMetadata`. Google's
   * grounding terms require them to be shown, unaltered, wherever this
   * verdict's explanation or sources are shown to the end user. Present only
   * on a Gemini Grounding with Google Search verdict that returned them;
   * absent on every other path, and removed when the engine abstains
   * (abstainWithoutSource: a verdict Faultline rewrote is not Google's
   * grounded result, so it does not carry Google's Search Suggestions).
   * The hosted API and the scan cache never write it to disk. The stdio MCP
   * server's local history (.faultline/history, on the user's own machine,
   * under the user's own key) stores the full scan result, including it.
   */
  searchEntryPoint?: { renderedContent: string };
  /** Who produced this verdict and when (see VerdictProvenance). */
  provenance?: VerdictProvenance;
  /**
   * Passages found by a second, independent retriever whose terms allow
   * fetching its result pages, run beside the verdict (GoPMO 1.18.11.3;
   * emma-soul authorization al:e615798a8e8109c0). Never merged into
   * `sources`: those are what the verdict was grounded on.
   */
  independentEvidence?: IndependentEvidence;
  /** True when a web search came back for this claim, also when nothing it found could count (an abstained, not-checkable or failed verdict loses its sources and queries). Set by the engine. */
  searched?: true;
  /** The Google Search queries the grounded prompt ran (same source, same rule, also removed on abstain). */
  webSearchQueries?: string[];
  /**
   * Consensus metadata — present only on fused multi-provider verdicts emitted
   * by the consensus engine. Absent on the single-provider path (additive,
   * backward-compatible).
   */
  consensus?: ConsensusMeta;
  /**
   * Per-provider votes — present only on consensus verdicts. Lists every
   * participating provider including failed ones (status carries the failure).
   */
  providerVotes?: ProviderVote[];
  /**
   * Adversarial probe layer — RESERVED for a later increment (probes + safety-
   * response classification). Intentionally left absent for now.
   * TODO(adversarial): populate when the adversarial layer is built.
   */
  adversarial?: Record<string, unknown>;
}

export interface AnalysisState {
  claims: Claim[];
  verifications: Record<string, VerificationResult>;
  isProcessing: boolean;
  progressMessage: string;
  step: 'idle' | 'extracting' | 'verifying' | 'complete';
  overallRisk: 'low' | 'medium' | 'high' | 'critical';
  critique?: string;
  improvedPrompt?: string;
}
