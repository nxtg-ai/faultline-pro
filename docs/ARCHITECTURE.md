# Architecture

Faultline is a 5-stage pipeline that transforms AI-generated text into a compliance-assessed trust report.

## Pipeline Stages

### 1. Extraction

The LLM provider decomposes input text into atomic `Claim` objects:

```typescript
interface Claim {
  id: string;          // "c1", "c2", ...
  text: string;        // Standalone assertion
  type: ClaimType;     // "fact" | "opinion" | "interpretation"
  importance: number;  // 1-5 (5 = critical to argument)
  context?: { subject?: string; scope?: string; time?: string; baseline?: string };
  ownLink?: boolean;   // set by the scan: the claim's sentence holds its own link
}
```

The extraction prompt enforces JSON schema output. Claims are classified by type and scored by structural importance to the argument. `context` holds what a claim depends on from elsewhere in the text. It comes from a second, separate context call with the whole text and its claims (`addClaimContext` in `cli/scan.ts`); each field is kept only when code finds it in that text (`lib/claim-context.ts`, `checkExtractedContext`), and it is passed to the search and the judge (docs/INTEGRATION.md "Context fields"). After the judge, a first-person claim reads unverified unless a source names its speaker (`firstPersonVerdict` in `lib/verdict-guard.ts`); a claim whose sentence links its own source (`ownLink`) gets one more judge line.

### 2. Filtering & Verification

Only **facts with importance >= 3** are verified (max 8 per analysis). This avoids wasting API calls on opinions or low-stakes trivia.

Each selected claim is verified against live web data. The Gemini provider uses Google Search grounding; the Claude provider relies on the model's knowledge. Verification produces:

```typescript
interface VerificationResult {
  claimId: string;
  status: "supported" | "contradicted" | "mixed" | "unverified";
  explanation: string;
  sources: Array<{ title: string; uri: string }>;
}
```

### 3. Risk Scoring

Aggregate verdicts determine the overall risk level (`calculateRisk` in `packages/cli/lib/overall-risk.ts`, the one function every scan path uses). Contradicted and mixed verdicts set the band first:

| Condition | Risk Level |
|-----------|-----------|
| 3+ contradicted | Critical |
| 1+ contradicted OR 3+ mixed | High |
| 1+ mixed | Medium |
| Otherwise | Low |

An unverified claim (no source found, a provider error, or never checked) means its risk was not checked, so it is never read as low risk. It can only raise the band, never lower it:

| Condition | Risk Level |
|-----------|-----------|
| Unverified claims are at least half of the verdicts | at least High |
| 1+ unverified claim | at least Medium |

A scan with no verdicts reads Low. Low therefore means every verdict is supported.

### 4. EU AI Act Mapping

Each verified claim is mapped to an EU AI Act risk category:

| Tier | Trigger | Reference |
|------|---------|-----------|
| **Unacceptable** | Social scoring, mass surveillance, subliminal manipulation, exploitation of vulnerabilities, workplace emotion recognition | Article 5 |
| **High** | Biometrics, critical infrastructure, education, employment, credit scoring, law enforcement, migration, justice, elections | Article 6, Annex III |
| **Limited** | Contradicted or mixed claims (transparency obligation for AI-generated content) | Article 50 |
| **Minimal** | Supported or unverified generic claims | Recital 32 |

Pattern matching uses domain-specific regexes against claim text. Each mapping carries `confidenceScore`, a fixed value of the legal category and the verdict; it measures nothing and goes in the version after 0.13.1.

### 5. EU AI Act word check

`buildEuComplianceReport()` in `packages/cli/cli/compliance-report.ts` sorts what a scan found in one text by article. What a person reads comes from one table, `packages/cli/cli/compliance-words.ts`: `not assessed`, `partial evidence`, `gap` (`evidence found` is not given by any rule yet), with the counts behind it. It assesses no AI system. Details: `docs/eu-ai-act-coverage.md`.

**Old machine fields.** `status` (`compliant`, `partial`, `gap`, `non-compliant`, `not-applicable`), `findings`, `remediations`, `strengthScore`, `complianceScore`, `annexIIIChecklist` and `summary` are still in the JSON for one version, and the gate still counts with them, so no exit code changed.

**Output formats** (5): JSON, PDF, Markdown, SARIF 2.1.0, HTML.

**CI gate** (`--ci`): exits 1 when a stop rule is met and names it.

## Provider Abstraction

All LLM interaction goes through the `LLMProvider` interface:

```typescript
interface LLMProvider {
  readonly name: string;
  readonly modelId: string;
  extractClaims(text: string, image?: ImageInput): Promise<Claim[]>;
  verifyClaim(claim: Claim): Promise<VerificationResult>;
  generateCritiqueAndPrompt(text: string, claims: Claim[]): Promise<CritiqueResult>;
}
```

### Implementations

- **GeminiProvider** — Thin adapter over `services/geminiService.ts`. Uses `@google/genai` SDK with JSON schema enforcement and Google Search grounding.
- **ClaudeProvider** — Direct `fetch` calls to the Anthropic Messages API (`/v1/messages`). No SDK dependency. Parses JSON from model responses with markdown-aware extraction. Default model: `claude-sonnet-4-20250514` (configurable via `FAULTLINE_CLAUDE_MODEL`).
- **OpenAIProvider** — Direct `fetch` calls to the OpenAI Chat Completions API with `response_format: { type: "json_object" }`. Default model: `gpt-4o` (configurable via `FAULTLINE_OPENAI_MODEL`).

### Registry

```typescript
import { getProvider } from './providers';

// Default: Gemini
const provider = getProvider('api-key');

// Explicit selection
const claude   = getProvider('api-key', 'claude');
const openai   = getProvider('api-key', 'openai');
const mock     = getProvider('',        'mock');   // no API key needed

// Environment variable: FAULTLINE_PROVIDER=claude|openai|gemini
const envProvider = getProvider('api-key');
```

New providers are added by:
1. Implementing `LLMProvider`
2. Exporting a `ProviderFactory` function
3. Registering in `providers/registry.ts`

## Data Flow

```
User Input (text/image)
       │
       ▼
  LLMProvider.extractClaims()
       │
       ▼
  Claim[] ──filter──▶ facts, importance ≥ 3, max 8
       │
       ▼
  LLMProvider.verifyClaim()  (per claim)
       │
       ▼
  VerificationResult[] ──aggregate──▶ Risk Level
       │
       ▼
  mapClaimToRiskCategory()  (per claim)
       │
       ▼
  generateComplianceReport()
       │
       ▼
  ComplianceReport { euRiskSummary, triggeredArticles, mitigations }
```

## Error Handling

Every stage fails gracefully:

| Stage | Failure Mode | Recovery |
|-------|-------------|----------|
| Extraction | API error, invalid JSON | Return `[]` (empty claims) |
| Verification | API error, parse failure | Return `status: "unverified"` |
| Critique | API error | Return fallback text |
| Risk Scoring | No verifications | Return `"low"` |
| Compliance | No claims | Report with "No verified claims" mitigation |

## CLI Layer

The `cli/` directory adds a full command-line interface on top of the core pipeline:

| Command | Description |
|---------|-------------|
| `faultline scan --input <file>` | Run full pipeline; output JSON/Markdown/HTML/SARIF |
| `faultline scan --dir <path>` | Batch scan all files in a directory |
| `faultline weakest --input <file>` | Show the claims in order, the weakest first, with their verdicts |
| `faultline graph --input <file> --format mermaid\|dot` | Export claim graph grouped by EU risk tier |
| `faultline watch --dir <path>` | Re-scan on file save with 500ms debounce |
| `faultline history` | List past scans from `.faultline/history/` |
| `faultline trend --file <path>` | Show finding count trajectory (improving/degrading) |
| `faultline aggregate --dir <path>` | Multi-file risk heatmap and summary |
| `faultline rules` | List all detection rules (built-in + YAML) |
| `faultline templates list` | List red-team prompt templates |

## Rules Engine

`rules/` provides a content-based detection layer that runs in parallel with LLM verification:

- **Built-in TypeScript rules**: PII detection, bias detection, security credential detection
- **YAML rule engine**: Custom rules from `.yaml` files; supports regex patterns with per-pattern severity overrides
- **Built-in YAML rules**: `pii.yaml` (email/phone/SSN), `bias.yaml` (gender/racial/age), `security.yaml` (API keys/credentials)
- Rules are additive — custom rules supplement built-in, never override

## Analysis Modules

`analysis/` contains pure-computation modules with no I/O:

- **`weakest-link.ts`**: Per-claim fragility = `(verdictScore × 0.6 + uncertaintyScore × 0.4) × (importance/5)`. `uncertaintyScore` comes from the fixed `confidenceScore`, so the figure is used for the order only and is not printed.
- **`claim-graph.ts`**: Maps claims to nodes grouped by EU risk tier; renders Mermaid `graph TD` and Graphviz DOT output.

## Scan History

`history/store.ts` saves every scan result to `.faultline/history/{timestamp}-{hash}.json`. `analyzeTrend()` compares first and last scan per file to report improving/degrading/stable direction.

## Test Architecture

**4,403 tests across 188 files** (CLI + API + Python SDK + integration + property-based + contract + mutation).

### Oracle Coverage (CRUCIBLE Critical tier — all 4 types required)

| Oracle Type | Count | Tool | Initiative |
|-------------|-------|------|-----------|
| Example-based | 4,403 tests | Vitest | ongoing |
| Property-based | 19 properties | fast-check | N-76 |
| Contract | 43 Zod schemas | Zod + Vitest | N-77/N-212 |
| Integration / E2E | 12 scenarios | Vitest | N-81 |

### Test Categories

- **Unit**: types, providers (Gemini/Claude/OpenAI/Perplexity/Mock), compliance mapping, rules engine, weakest-link, claim graph, scan history, GDPR stores
- **Property-based**: confidence bound invariants, dedup stability, cost aggregation, sort determinism (fast-check, `tests/properties.test.ts`)
- **Contract**: Zod schema validation of all pipeline output shapes — catches runtime type drift that TypeScript can't (`tests/contract.test.ts`, see `docs/contract-testing-patterns.md`)
- **Integration / E2E**: full pipeline (extract → verify → score → report), multi-provider shape parity, API flow (`tests/integration.test.ts`, `tests/integration/`)
- **Mutation hardening**: Stryker on critical paths — `cli/scan.ts` 81.97%, `compliance-report.ts` 80.81%, `eu_ai_act.ts` 100% fn-level, `shell_injection_rule.ts` 80.29%, GDPR stores 80.94%–96.81% (see `docs/mutation-testing.md`)

### Key Properties

- All providers mock-injectable — full suite runs offline in ~20s
- CRUCIBLE Gate 4: test count decreases > 5 require justification (`CRUCIBLE-G4:` in commit)
- CRUCIBLE Gate 6: mutation threshold 80% enforced via `break: 80` in all Stryker configs
- CRUCIBLE Gate 7: 7/7 integration/E2E files have `// Validates: N-NN` spec references
