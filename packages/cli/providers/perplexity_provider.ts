import { CITATION_EXTRACTION_RULE } from '../lib/citation';
import type { Claim, VerificationResult } from '../types';
import type { LLMProvider, ImageInput, CritiqueResult, ProviderFactory } from './base_provider';
import { sanitizeVerifyError } from '../services/verify-error';
import { ExtractionError, classifyApiError, parseExtractedClaims } from './extraction-error';
import { CONTEXT_EXTRACTION_RULE } from '../lib/claim-context';
import { outOfCreditsTag, readErrorBody } from './out-of-credits';
import { readVerdictReply, truncatedVerdict, unparseableVerdict } from './verdict-reply';
import { CALL_CEILINGS, type PerplexityPurpose } from './call-ceilings';
import { isChatCompletionTruncated, isOutputTruncatedError, OutputTruncatedError } from './output-truncation';
import { recordUsage } from '../lib/usage-sink';

/**
 * Perplexity provider — implements the LLMProvider interface using Perplexity's API.
 *
 * Uses the Chat Completions API (sonar-pro model) with response_format: { type: "json_object" }
 * for reliable structured output. Also extracts `citations` from the top-level API response
 * and surfaces them as `sources` in verifyClaim results.
 */
const DEFAULT_MODEL = 'sonar-pro';

class PerplexityProvider implements LLMProvider {
  readonly name = 'Perplexity';
  readonly modelId: string;
  private apiKey: string;

  constructor(apiKey: string) {
    this.apiKey = apiKey;
    this.modelId = (typeof process !== 'undefined' ? process.env?.FAULTLINE_PERPLEXITY_MODEL : undefined) || DEFAULT_MODEL;
  }

  async extractClaims(text: string, image?: ImageInput): Promise<Claim[]> {
    if (!text && !image) return [];

    // Perplexity sonar-pro is text-only — image input is ignored
    const content: any[] = [];
    content.push({
      type: 'text',
      text: `Analyze the following text and decompose it into atomic claims.
Focus on extracting assertions that bear the weight of the argument.

CRITICAL RULE: Each sentence that contains an independently verifiable assertion must be extracted as its own separate claim. Do not merge claims from different sentences. If the text contains N distinct factual sentences, return at least N claims.

${CITATION_EXTRACTION_RULE}

${text ? `Text: "${text}"` : ''}

Return a JSON object with a "claims" key containing an array where each object has:
- id: a unique string ID (e.g., "c1")
- text: the specific claim as a standalone sentence
- type: one of "fact" (verifiable), "opinion" (subjective), "interpretation" (inference)
- importance: integer 1-5 (5 being critical to the argument's integrity)
- citation: only for a cited work, the citation object described in the CITATIONS RULE
${CONTEXT_EXTRACTION_RULE}`,
    });

    let response: string;
    try {
      response = await this.callAPI(content, 'user', 'extract');
    } catch (error) {
      throw ExtractionError.fromProviderError(error);
    }
    return parseExtractedClaims(response, true);
  }

  async verifyClaim(claim: Claim): Promise<VerificationResult> {
    const content = [{
      type: 'text' as const,
      text: `You are a structural engineer for information integrity.
Stress-test this claim:

Claim: "${claim.text}"

Determine if the claim holds up ("supported"), fails ("contradicted"), or is inconclusive ("mixed").

Return a JSON object:
{
  "status": "supported" | "contradicted" | "mixed" | "unverified",
  "explanation": "Concise assessment (max 2 sentences)."
}`,
    }];

    try {
      const result = await this.callAPIWithCitations(content, 'user', 'verify');
      const verdict = readVerdictReply(result.content);
      if (!verdict) return unparseableVerdict(claim.id);

      return {
        claimId: claim.id,
        status: verdict.status,
        explanation: verdict.explanation,
        sources: result.citations.map(url => ({ title: url, uri: url })),
      };
    } catch (error) {
      if (isOutputTruncatedError(error)) return truncatedVerdict(claim.id);
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('429')) throw error;
      console.error(`Error verifying claim ${claim.id} (Perplexity):`, error);
      return {
        claimId: claim.id, status: 'unverified', explanation: sanitizeVerifyError(error), sources: [], apiError: true,
        // An empty account keeps its reason, so the CLI does not ask for a re-run that cannot succeed.
        ...(classifyApiError(error) === 'provider_out_of_credits' ? { apiErrorReason: 'provider_out_of_credits' as const } : {}),
      };
    }
  }

  async generateCritiqueAndPrompt(
    originalText: string,
    failedClaims: Claim[],
  ): Promise<CritiqueResult> {
    const content = [{
      type: 'text' as const,
      text: `I have performed a structural integrity test on a text and found these fractures:
${failedClaims.map((c) => `- ${c.text}`).join('\n')}

Original Text context: "${originalText.substring(0, 500)}..."

1. Write a brief "Structural Integrity Assessment" (max 50 words).
2. Suggest a "Reinforcement Prompt" the user could use to rebuild this answer.

Return a JSON object: { "critique": string, "improvedPrompt": string }`,
    }];

    try {
      const response = await this.callAPI(content, 'user', 'critique');
      return JSON.parse(response);
    } catch (error) {
      return {
        critique: 'Analysis incomplete.',
        improvedPrompt: 'Verify facts before trusting AI outputs.',
      };
    }
  }

  /**
   * Call the Perplexity Chat Completions API with JSON mode, capped at the
   * purpose's output ceiling (providers/call-ceilings.ts). Throws
   * OutputTruncatedError when the reply stopped at that ceiling.
   * Returns message content only. Isolated for easy mocking in tests.
   */
  async callAPI(content: any[], role: string, purpose: PerplexityPurpose): Promise<string> {
    const response = await fetch('https://api.perplexity.ai/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.modelId,
        response_format: { type: 'json_object' },
        max_tokens: CALL_CEILINGS.perplexity[purpose].maxOutputTokens,
        messages: [{ role, content }],
      }),
    });

    if (!response.ok) {
      // Only a fixed tag from the body is kept, so an empty account is not read as a rate limit.
      const tag = outOfCreditsTag(response.status, await readErrorBody(response));
      throw new Error(`Perplexity API error: ${response.status} ${response.statusText}${tag}`);
    }

    const data = await response.json() as any;
    this.recordReplyUsage(data);
    if (isChatCompletionTruncated(data)) throw new OutputTruncatedError('perplexity', purpose);
    return data.choices?.[0]?.message?.content || '';
  }

  /**
   * Call the Perplexity Chat Completions API and return both message content
   * and citations from the top-level response. Used exclusively by verifyClaim().
   */
  async callAPIWithCitations(
    content: any[],
    role: string,
    purpose: PerplexityPurpose,
  ): Promise<{ content: string; citations: string[] }> {
    const response = await fetch('https://api.perplexity.ai/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.modelId,
        response_format: { type: 'json_object' },
        max_tokens: CALL_CEILINGS.perplexity[purpose].maxOutputTokens,
        messages: [{ role, content }],
      }),
    });

    if (!response.ok) {
      // Only a fixed tag from the body is kept, so an empty account is not read as a rate limit.
      const tag = outOfCreditsTag(response.status, await readErrorBody(response));
      throw new Error(`Perplexity API error: ${response.status} ${response.statusText}${tag}`);
    }

    const data = await response.json() as any;
    this.recordReplyUsage(data);
    if (isChatCompletionTruncated(data)) throw new OutputTruncatedError('perplexity', purpose);
    return {
      content: data.choices?.[0]?.message?.content || '',
      citations: Array.isArray(data.citations) ? data.citations : [],
    };
  }

  /**
   * Record the usage a reply reports, as soon as the reply is read: before the
   * truncation check and before any caller parses the content, so a billed call
   * is metered even when its output turns out to be unusable. Every Sonar request
   * runs a web search and bills a per-request fee on top of tokens, so each call
   * is a grounding call. No-op outside a usage capture scope.
   */
  private recordReplyUsage(data: any): void {
    recordUsage({
      provider: 'perplexity',
      model: this.modelId,
      inputTokens: data?.usage?.prompt_tokens ?? 0,
      outputTokens: data?.usage?.completion_tokens ?? 0,
      isGrounding: true,
    });
  }
}

export const createPerplexityProvider: ProviderFactory = (apiKey: string): LLMProvider => new PerplexityProvider(apiKey);
