# Faultline Provider Reference

Faultline supports 5 LLM providers via a clean `LLMProvider` interface. Switch providers with `--provider <name>`.

## Provider Comparison

| Provider | Key Source | Env Var | Default Model | Search Capability | Best For |
|----------|-----------|---------|---------------|-------------------|----------|
| `gemini` | [Google AI Studio](https://aistudio.google.com/apikey) | `GEMINI_API_KEY` | `gemini-3.5-flash-lite` | Google Search grounding (needs billing turned on) | EU compliance, production |
| `claude` | [Anthropic Console](https://console.anthropic.com/) | `ANTHROPIC_API_KEY` | `claude-sonnet-4-6` | ❌ Training data only | Nuanced reasoning, long documents |
| `openai` | [OpenAI Platform](https://platform.openai.com/api-keys) | `OPENAI_API_KEY` | `gpt-5-mini` | ❌ Training data only | General use, low cost |
| `perplexity` | [Perplexity API](https://www.perplexity.ai/settings/api) | `PERPLEXITY_API_KEY` | `sonar-pro` | ✅ Real-time web search | High-accuracy fact verification |
| `mock` | None | None | N/A | N/A | CI/CD, testing, local dev |

> **Search Gap**: Claude and OpenAI verify claims from training data only — they cannot search the live web. Gemini uses Google Search grounding. Perplexity is search-native with 93.9% SimpleQA accuracy. For highest verification accuracy on current facts, use `--provider perplexity` or `--provider gemini`.

## Provider Details

### Gemini (`--provider gemini`)

- **API Key**: [aistudio.google.com/apikey](https://aistudio.google.com/apikey) — Google's web search is not part of the free tier (price page read 2026-12-24), so turn on billing for the key
- **Env Var**: `GEMINI_API_KEY`
- **Default Model**: `gemini-3.5-flash-lite`
- **Model Override**: `FAULTLINE_GEMINI_MODEL` env var (the verdict judge, grounded retrieval and the critique; default `gemini-3.5-flash-lite`; when Google refuses that default as gone, `gemini-flash-lite-latest` is used and stderr says so)
- **Extraction Model**: `FAULTLINE_GEMINI_EXTRACTION_MODEL` env var, claim extraction only; unset or blank, it follows `FAULTLINE_GEMINI_MODEL`. The hosted API's `GET /health` reports both as `models.judge` and `models.extraction`. Judge and extraction measurements per model: `docs/research/2026-11-14-judge-model-ab-results.md`
- **Extraction rate-limit handling**: when Google rejects a claim extraction with a rate limit (429, `RESOURCE_EXHAUSTED`, quota, too many requests), the extraction is retried once on the extraction model after about 2 seconds (`FAULTLINE_EXTRACTION_RETRY_MS`), then run once on `FAULTLINE_GEMINI_EXTRACTION_FALLBACK_MODEL`, which defaults to `FAULTLINE_GEMINI_MODEL` (the judge model, measured for extraction on 2026-11-14) and is skipped when it equals the extraction model. An out-of-credits error or any other error is not retried. If every attempt is rate-limited, the scan fails as `extraction_failed` with reason `rate_limited`, and nothing is verified. Each rate-limited attempt logs one line naming the model and the quota Google names (`quotaId`, `quotaValue`), never the key or the text. Before this (GoPMO 1.18.11.1.68), a single 429 on extraction failed the whole scan.
- **Judge Fallback Model**: `FAULTLINE_GEMINI_FALLBACK_MODEL` env var, the verdict judge and, with Google's own search, the search before it. When Google rejects such a call on `FAULTLINE_GEMINI_MODEL` with a rate limit (429, `RESOURCE_EXHAUSTED`, quota, too many requests), that call is retried once on this model. It applies to the Google mode's search and judge and to the parallel mode's judge; a consensus vote, extraction (see above), the consensus source search and the critique never use it, and an out-of-credits error or any other error does not either. A failed fallback call leaves the claim not checked (`unverified`, `apiError: true`), never a verdict. A fallback verdict names its model in `provenance.model` and carries `provenance.judgeFallback: true`, and its usage is priced at that model's rates (the rate-limit fallback is `gemini-4-carbon` from the fly-ops switch after the argon deprecation, `gemini-4-argon` before; both at 4.00 / 20.00 USD per million tokens); the rejected 429 returns no usage and records none. Two model ids can differ: the usage leg (and so the spend ledger) records the configured id, for example `gemini-4-carbon`, which is the key the rate table prices (a leg carrying a served version such as `gemini-4-carbon-001` would miss that row and be priced at its call type's default model); the Google-grounded judge's `provenance.model` records the served `modelVersion` Google returns, for example `gemini-4-carbon-001` (the configured id when Google returns none). In the parallel mode a fallback verdict's `provenance.model` is the configured id. Unset, blank or equal to `FAULTLINE_GEMINI_MODEL`, there is no fallback and no second call. `GET /health` reports it as `models.fallback` (`null` when there is none), and `POST /admin/verify-claims` reports the model that judged each claim in `judgeModel`, with `judgeFallback` (GoPMO 1.18.11.7.127)
- **Search**: Google Search grounding built-in — verifies claims against live web data. With `FAULTLINE_GROUNDING=parallel` (and `PARALLEL_API_KEY`), the verify instead retrieves sources from Parallel's Search API (`providers/parallel_search_retriever.ts`, mode `FAULTLINE_PARALLEL_MODE`, default `advanced`) and Gemini judges them with no search tool. See `docs/grounding-providers.md`.
- **Special Behavior**: Thin adapter over `geminiService.ts`; all extraction, verification, and critique logic lives in that service module. The Gemini provider is the default when no `--provider` flag or `FAULTLINE_PROVIDER` env var is set.

```bash
export GEMINI_API_KEY="your-key"
npx @nxtg/faultline scan --input doc.txt --provider gemini
```

### Claude (`--provider claude`)

- **API Key**: [console.anthropic.com](https://console.anthropic.com/)
- **Env Var**: `ANTHROPIC_API_KEY`
- **Default Model**: `claude-sonnet-4-6`
- **Model Override**: `FAULTLINE_CLAUDE_MODEL` env var
- **Search**: None — verification is based on training data only
- **Special Behavior**: Uses the Anthropic Messages API (`/v1/messages`) with `anthropic-version: 2023-06-01`. Supports image inputs (base64). JSON extraction handles markdown code blocks and raw JSON in responses. Max tokens: 4096 per call.

```bash
export ANTHROPIC_API_KEY="your-key"
npx @nxtg/faultline scan --input doc.txt --provider claude
```

### OpenAI (`--provider openai`)

- **API Key**: [platform.openai.com/api-keys](https://platform.openai.com/api-keys)
- **Env Var**: `OPENAI_API_KEY`
- **Default Model**: `gpt-5-mini`
- **Model Override**: `FAULTLINE_OPENAI_MODEL` env var
- **Search**: None — verification is based on training data only
- **Special Behavior**: Uses the Chat Completions API (`/v1/chat/completions`) with `response_format: { type: "json_object" }` for reliable structured output. Supports image inputs via `image_url` content blocks.

```bash
export OPENAI_API_KEY="your-key"
npx @nxtg/faultline scan --input doc.txt --provider openai
```

### Perplexity (`--provider perplexity`)

- **API Key**: [perplexity.ai/settings/api](https://www.perplexity.ai/settings/api)
- **Env Var**: `PERPLEXITY_API_KEY`
- **Default Model**: `sonar-pro`
- **Model Override**: `FAULTLINE_PERPLEXITY_MODEL` env var
- **Search**: Real-time web search native — Perplexity retrieves live evidence for every claim
- **Special Behavior**: Citations are automatically extracted from Perplexity's response and surfaced as `sources` in each `VerificationResult`. This is the only provider (besides Gemini) that can verify claims about recent events beyond model training cutoffs. Achieves 93.9% SimpleQA accuracy.

```bash
export PERPLEXITY_API_KEY="your-key"
npx @nxtg/faultline scan --input doc.txt --provider perplexity
```

### Mock (`--provider mock`)

- **API Key**: None required
- **Env Var**: None
- **Default Model**: `mock-v1` (internal identifier, no real model)
- **Model Override**: Not applicable
- **Search**: None — fully offline, no network calls
- **Special Behavior**: Deterministic, offline provider for CI/CD and local development. Splits input text into sentence-based claims and returns `"supported"` for all verdicts with flat 0.30 confidence. All verdicts are predictable and reproducible — use it to validate pipeline shape, not to evaluate real claims.

```bash
# No API key needed
npx @nxtg/faultline scan --input doc.txt --provider mock
```
