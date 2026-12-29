import type { AboutSpeakerAnswer, ClaimQuestion, SameSubjectAnswer, SecondOpinion } from '../lib/claim-context';
import type { Claim, VerificationResult, Source, RetrievalStatus } from '../types';

export interface ImageInput {
  /** Base64-encoded image data. */
  data: string;
  /** MIME type (e.g. 'image/png', 'image/jpeg'). */
  mimeType: string;
}

export interface CritiqueResult {
  critique: string;
  improvedPrompt: string;
}

/** Options for verifyClaimGrounded. A provider that does not read an option ignores it. */
export interface GroundedVerifyOptions {
  /**
   * Put each source's snippet (the retriever's excerpt text) in the prompt
   * beside its title and link. Set by the parallel grounding mode, whose judge
   * has no search tool and no other way to read the pages. Off by default, so
   * the consensus prompts are unchanged.
   */
  withExcerpts?: boolean;
  /**
   * Ask the judge whether the sources address the claim at all (the sources
   * rule, providers/verdict-reply.ts) and read its answer: a reply with
   * `sourcesAddressClaim: false` is not checkable (GoPMO 1.18.11.7.19). Set by
   * the parallel grounding mode. Off by default, so the consensus prompts are
   * unchanged.
   */
  sourcesRule?: boolean;
  /**
   * Allow the judge's rate-limit fallback: a Gemini judge call rate-limited on
   * its configured model is retried once on FAULTLINE_GEMINI_FALLBACK_MODEL,
   * and the verdict names that model (GoPMO 1.18.11.7.127). Set by the
   * parallel grounding mode. Off by default, so a consensus vote is unchanged.
   * Providers with no fallback ignore it.
   */
  rateLimitFallback?: boolean;
  /**
   * Put the claim's context fields (Claim.context) in the prompt: the claim is
   * judged as applying to that subject, scope, time and baseline. Set by the
   * parallel grounding mode. A claim with no context gets the prompt unchanged,
   * and so does every consensus vote, which leaves this off.
   */
  claimContext?: boolean;
  /**
   * Put the own-link line (lib/claim-context.ts OWN_LINK_RULE) in the prompt for
   * a claim with `ownLink`. Set by the parallel grounding mode; consensus votes
   * leave it off. A claim without `ownLink` gets the prompt unchanged.
   */
  ownLinkRule?: boolean;
}

/**
 * Common interface all LLM providers must implement.
 */
export interface LLMProvider {
  /** Display name (e.g. 'Google Gemini'). */
  readonly name: string;
  /** Model identifier used for API calls. */
  readonly modelId: string;
  /** Extract atomic claims from text (and optional image). */
  extractClaims(text: string, image?: ImageInput): Promise<Claim[]>;
  /**
   * The context call (optional): one request for a text and the claims taken
   * from it (cli/scan.ts addClaimContext).
   * Resolves to the model's reply as parsed JSON, an array of
   * `{ id, subject?, scope?, time?, baseline? }`; nothing in it is trusted, the
   * scan checks every field against the text. A provider without it gives
   * no claim context.
   */
  extractContext?(text: string, claims: ReadonlyArray<{ id: string; text: string }>): Promise<unknown>;
  /** Verify a single claim and return its status + explanation. */
  verifyClaim(claim: Claim): Promise<VerificationResult>;
  /**
   * Verify a claim AGAINST a shared, pre-retrieved set of sources (consensus
   * mode). Optional — providers that do not implement this are still usable in
   * the single-provider path; the consensus engine treats their absence as an
   * unavailable vote. Implementations MUST judge using ONLY the supplied
   * `sources` (the shared retrieved set), so every provider in a consensus fan-
   * out reasons over identical evidence.
   *
   * This is an ADDITIVE entry point: it never replaces `verifyClaim`, leaving
   * the single-provider hot path byte-for-byte unchanged.
   */
  verifyClaimGrounded?(claim: Claim, sources: Source[], opts?: GroundedVerifyOptions): Promise<VerificationResult>;
  /**
   * Asked (optional) only about a claim this provider's grounded judge has just called
   * contradicted: is that evidence about the same subject and time as the claim
   * (lib/claim-context.ts sameSubjectPrompt)? Rejects when no answer came. A provider
   * without it keeps its verdict.
   */
  askSameSubject?(claim: Claim, explanation: string, sources: Source[]): Promise<SameSubjectAnswer>;
  /**
   * A second opinion (optional) on the same claims as askSameSubject, in two steps: the
   * question behind the claim with its searches (run by Retriever.lookUp), then an answer
   * from those findings and what the model knows. It sees neither the first evidence nor
   * the reason. When a step rejects, the first evidence alone decides.
   */
  askClaimQuestion?(claim: Claim): Promise<ClaimQuestion>;
  askSecondOpinion?(claim: Claim, sources: Source[]): Promise<SecondOpinion>;
  /**
   * Asked (optional) only about a contradicted first-person claim that no source ties to its
   * speaker: is the wrong part about the speaker, or a public fact? Only 'other' lets
   * "contradicted" stand; a rejection counts as no answer.
   */
  askAboutSpeaker?(claim: Claim, explanation: string): Promise<AboutSpeakerAnswer>;
  /**
   * Asked (optional) only about a supported claim whose open figure is far from one in the
   * judge's explanation (lib/open-figure.ts farOpenFigure): is it a fair way to state that
   * figure? Rejects when no answer came. A provider without it keeps its verdict.
   */
  askOpenFigure?(claim: Claim, explanation: string): Promise<'yes' | 'no'>;
  /** Generate a critique of failed claims and a reinforced prompt. */
  generateCritiqueAndPrompt(originalText: string, failedClaims: Claim[]): Promise<CritiqueResult>;
}

/**
 * Provider-agnostic source retrieval seam.
 *
 * A Retriever fetches grounding sources for a claim INDEPENDENTLY of any single
 * LLM provider. The default implementation (GeminiGroundingRetriever) reuses
 * gemini's native googleSearch grounding, but the whole point of this interface
 * is that a different backend — Tavily, Serper, Brave, Google Custom Search —
 * can be dropped in as a new Retriever impl selected by config, without
 * touching the consensus engine.
 */
export interface Retriever {
  /** Human-readable name (e.g. 'gemini-grounding', 'tavily'). */
  readonly name: string;
  /**
   * Fetch grounding sources for a claim's text. Resolves [] only when the
   * search ran and found nothing. When the search could not run, it rejects,
   * preferably with a RetrievalError (providers/retrieval-error.ts) naming the
   * reason; the consensus engine then reports the claim as not checked.
   * `contextTerms` (lib/claim-context.ts contextSearchTerms) is passed only when
   * the claim has context terms its text lacks; the Parallel retriever adds them
   * to its search. A retriever that does not read it searches the text alone.
   */
  retrieve(claimText: string, contextTerms?: string): Promise<Source[]>;
  /**
   * A search for the answer to a question, with the queries given (the second opinion's
   * own search). A retriever without it gives no second opinion.
   */
  lookUp?(question: string, queries: string[]): Promise<Source[]>;
  /**
   * The same search, with how it ended: a failed search is told apart from one
   * that found nothing. Never throws. Every built-in retriever has it; the
   * independent evidence leg takes only a StatusRetriever.
   */
  retrieveWithStatus?(claimText: string): Promise<RetrievalOutcome>;
}

/**
 * A retriever that reports how its search ended. Required wherever a search's
 * outcome is shown to a reader: retrieve() resolves sources or rejects, and a
 * rejection carries no typed status (timeout, parse_error, policy_block).
 */
export interface StatusRetriever extends Retriever {
  retrieveWithStatus(claimText: string): Promise<RetrievalOutcome>;
}

/** What retrieveWithStatus returns. `sources` is [] for every status but hits. */
export interface RetrievalOutcome {
  status: RetrievalStatus;
  sources: Source[];
  detail?: string;
}

/** Factory function type for creating provider instances. */
export type ProviderFactory = (apiKey: string) => LLMProvider;
