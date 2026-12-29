# Faultline Pro — We check the receipts on AI output.

[![Release stage: alpha](https://img.shields.io/badge/stage-alpha-orange.svg)](https://github.com/nxtg-ai/faultline-pro/blob/main/CHANGELOG.md)
[![npm version](https://img.shields.io/npm/v/@nxtg/faultline.svg)](https://www.npmjs.com/package/@nxtg/faultline)
[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](https://www.apache.org/licenses/LICENSE-2.0)
[![CI](https://github.com/nxtg-ai/faultline-pro/actions/workflows/ci.yml/badge.svg)](https://github.com/nxtg-ai/faultline-pro/actions/workflows/ci.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6.svg?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

Forensic verification of AI-generated claims. Extract atomic facts, verify against live web data, risk-score your AI outputs.

> **Release stage: alpha.** Usable today, with sharp edges. Verdict accuracy was measured on the hosted engine, not pre-registered: on 2026-11-06, 0.755 balanced accuracy [0.678, 0.829] on 193 labelled Factcheck-Bench claims (commit `ba11345`, judge model `gemini-2.5-flash`); four runs on that sample read 0.755 to 0.802. The production judge model changed on 2026-11-14 to `gemini-3.1-pro-preview`, and the hosted engine has not been re-measured since. On the same 193 claims, a pre-registered comparison that day, on a local API and not the hosted engine, measured `gemini-3.1-pro-preview` at 0.782 [0.709, 0.851]; it was not shown better than `gemini-2.5-flash` (paired difference +0.031 [-0.011, +0.076]), and a second pre-registered run that day on the same model is invalid under its pre-registration. The 0.755 figure is for the hosted path (Parallel search, Gemini judge), not for a local run on your own provider key. Anything may change before 1.0.

Version in this repo: 0.13.1. The `faultline-mcp` bin first shipped in 0.12.0; 0.12.1 makes it refuse to answer without a key; 0.12.2 makes `scan --input` and `scan --file` run on the hosted API when `FAULTLINE_API_KEY` is set; 0.12.3 adds `faultline audit-report`, a client audit record of a saved scan; 0.12.4 makes your own Gemini key work again; 0.12.5 searches the web for each claim with it; 0.12.6 makes that search report what each page says; 0.13.0 reads each sentence with the text around it and uses the status words of the API; 0.13.1 stops at an option it does not know and says when a result is made up. Check what npm serves with `npm view @nxtg/faultline version`.

---

## Quick Start

A check of your own text needs a key: a Google Gemini key with billing turned on (you pay Google, about 0.22 USD for a text with 8 claims), or a Faultline API key.

```bash
npm install -g @nxtg/faultline
export GEMINI_API_KEY=your-key
faultline scan --input report.txt
```

No key yet? `npx @nxtg/faultline demo` prints a prepared example. Nothing is checked in it; its sources are real.

Two things to know with your own Gemini key:

- **Turn on billing for the key.** Without billing no claim is checked: Google refuses every request with web search (2026-12-24, 61 of 61). The scan still lists the claims and says why each was not checked.
- **What a check costs your key:** each claim takes one search request, a second one when the first finds no page, and one judge request. A text with 8 claims costs about 0.22 USD at Google's list prices (0.028 USD a claim in a run of 183 checks, 2026-12-24, `gemini-3.5-flash-lite`), nearly all of it web searches past the 5,000 free ones a month. Since 0.13.0 one more short request asks for the context of the claims, less than one cent for a text of that size. A claim no search finds a source for reads `unverified`.

With no provider key and no `FAULTLINE_API_KEY`, `scan` and `guard` say that nothing was checked and exit. They do not invent a verdict. `--provider mock` is the explicit, labelled-synthetic option for CI wiring.

Options are written `--name value` or `--name=value`. An option the command does not know stops it with exit code 2, so a mistyped `--fail-on` cannot switch a gate off. `faultline <command> --help` shows the options of one command. Messages go to the error stream, results to the output or into `--output <file>`.

**Go back to an earlier version:** `npm install -g @nxtg/faultline@0.13.0`. Saved scans open in both. 0.12.6 and older do not know the words `contradicted` and `unverified` for `guard --fail-on`; `refuted` and `unsupported` work in every version.

Check piped agent output and gate on the verdict:

```bash
claude -p "..." | faultline guard --fail-on contradicted
```

`--fail-on contradicted` fails on a `CONTRADICTED` claim; `--fail-on unverified` also fails on `UNVERIFIED` and `MIXED`. The old values `refuted` and `unsupported` still work as aliases of `contradicted` and `unverified`, so existing CI configs do not break. A claim reads with the API's status word, upper-cased (`SUPPORTED`, `CONTRADICTED`, `MIXED`, `UNVERIFIED`); a check that did not run reads `UNCHECKED`, which is not a verdict.

Set `FAULTLINE_API_KEY` to run `scan --input`, `scan --file` and `guard` on the hosted API (`https://faultline-api.fly.dev`) with server-side provider keys; no provider key is needed. The hosted API applies its own rules and threshold, so `--rules` and `--min-confidence` are refused there. The batch modes (`--dir`, `--templates`) run on your own provider key.

---

## What It Does

Faultline decomposes AI-generated text into atomic claims, then runs a four-phase forensic pipeline:

1. **Extract** — Break text into atomic claims classified by type (fact, interpretation, opinion) and importance (1--5).
2. **Verify** — Search the web for each claim and judge it on the sources found. Produce a verdict (supported, contradicted, mixed, unverified). A claim with no source found reads unverified.
3. **Synthesize** — Score overall risk (Low / Medium / High / Critical). Detect the weakest-link claim. Map claim dependencies into a graph.
4. **Refine** — Classify under EU AI Act risk tiers. Generate a critique of failed claims and an improved prompt that forces rigor.

---

## Features

### Core Forensics

- Atomic claim extraction with type classification (fact / interpretation / opinion)
- Checks up to 8 claims a scan against web sources
- Weakest-link detection — find the claim that most undermines the argument
- Claim dependency graph (Mermaid output)
- Cross-scan claim trending and frequency tracking
- Verdict-change alerts (verified to unverified flips)
- Claim attribution chain: the scans a claim was seen in and the sources found

### Evidence and Sources

- URL validation with availability, relevance, and recency scoring (0--100)
- Source deduplication across scans (stable claim UUIDs)

### Risk Scoring

- Overall risk level: Low / Medium / High / Critical
- Seismic barometer visualization (CLI)
- Rules engine: PII detection, bias detection, toxicity detection, custom YAML rules

### Compliance

- EU AI Act risk classification (Article 6/9/13/14/15, Annex III)
- PDF of what a scan found, sorted by EU AI Act article (`POST /scan/eu-report`); no assessment of an AI system
- SARIF output for GitHub Code Scanning

### Providers

- **Gemini** (Google AI Studio): searches the web with Google Search. Turn on billing for the key
- **OpenAI**: no web search. With only this key, claims read unverified. A cited DOI is still looked up
- **Claude** (Anthropic): no web search. With only this key, claims read unverified. A cited DOI is still looked up
- **Perplexity**: searches the web
- **Mock** — testing and CI, zero latency
- Provider circuit breaker on the hosted API (5-failure threshold, 5-min cooldown); a hosted scan never falls back to another provider
- Custom provider plugin interface

### CLI

- `scan` — scan a file, text, PDF, or image
- `guard`: verify piped text, gate on the verdict
- `audit-report` — AI output audit from a scan file (markdown, HTML or PDF), plus a reviewer CSV and an importer for agreement and error rate. See `docs/audit-report.md`
- `report` — a report of a saved scan (plain text, or `--output-format markdown`, `html`, `json` or `sarif`)
- `watch` — continuous monitoring
- `critique` — generate improved prompts
- `--template` — reusable scan configurations
- `--output-format` — sarif, json, markdown, html

### API

- REST API (Fastify v5): about 190 routes (188 method+path pairs in `packages/api/src`, counted 2026-10-01)
- Multi-model consensus (`POST /scan/stream`, `pipelineConfig.consensus`): Enterprise plan only; the server returns `403 consensus_not_in_plan` below Enterprise
- `POST /critique`: needs an API key, rate limited, covered by the provider-spend cap and ledger
- GraphQL API (`POST /graphql`)
- Batch scanning (`POST /scan/batch`)
- Webhooks with HMAC-SHA256 signing
- Caching with `X-Cache` HIT/MISS headers
- Scheduled scan jobs (cron expressions)
- Scan comparison (trust score delta)
- i18n (`Accept-Language` header, RFC 7231 quality-factor parsing)

### Enterprise

- API key management with tiers (free / pro / admin)
- Rate limiting (10/min free, 100/min pro, 10,000/min admin)
- Provider-spend cap ($100/month, ledgered; enforcement ships dormant) and per-key monthly scan quota (dormant)
- Audit trail (SHA-256 input hashing, append-only log)
- Usage metering with dashboard
- Prometheus metrics (`GET /metrics`)
- CORS allowlist

---

## Providers

| Provider | Best For | Requires |
|---|---|---|
| `gemini` | General verification, grounding | `GEMINI_API_KEY` |
| `openai` | Complex reasoning, GPT-4 | `OPENAI_API_KEY` |
| `claude` | Nuanced analysis | `ANTHROPIC_API_KEY` |
| `perplexity` | Real-time search grounding | `PERPLEXITY_API_KEY` |
| `mock` | Testing, CI/CD | None |

Switch providers with `--provider <name>`. No code changes required.

---

## EU AI Act word check

`faultline compliance-report` and `POST /scan/eu-report` sort what a scan found in one text by the articles of the EU AI Act: words of a prohibited practice, words of a high-risk area, contradicted claims, opinions, signs of personal data or bias.

**They do not assess an AI system.** Each article gets one of these words:

| Word | Meaning |
|---|---|
| not assessed | The text shows nothing about it, or a text cannot show it. Articles 9 to 14 and 53 always read this: a text cannot show whether you keep logs or have a person in charge. At 9, 10 and 14 what the scan found, such as personal data, stands beside it |
| partial evidence | Something in the text touches the article |
| gap | The text goes against it: words of a prohibited practice, or many contradicted claims |
| evidence found | Kept for later. No rule gives it today, because no rule finds proof that a duty is met |

**For scripts.** The JSON and SARIF forms carry the new word as `reading` and what was found as `hints`. The old fields `status`, `findings`, `remediations`, `strengthScore`, `complianceScore`, `annexIIIChecklist` and `summary` will be removed in 0.14.0, and so will `--threshold`, which compares the old score. Exit codes are the same as before; `--ci --strict` always exits 1 with a real provider (an old rule counts the provider itself). `status` still reads `compliant` when a text holds nothing about an article: read `reading`.

---

## GitHub Action

The action lives in its own repo (`nxtg-ai/faultline-action`, tag `v1` exists):

```yaml
- uses: nxtg-ai/faultline-action@v1
  with:
    input: docs/release-notes.md
    fail-on: high
  env:
    GEMINI_API_KEY: ${{ secrets.GEMINI_API_KEY }}
```

See [`examples/ci-integration.yml`](https://github.com/nxtg-ai/faultline-pro/blob/main/examples/ci-integration.yml) for a full workflow with SARIF upload to GitHub Code Scanning.

---

## MCP Server (`verify_claims`)

This package also ships the `faultline-mcp` bin: an MCP stdio server with one tool, `verify_claims`, for Claude Code, Cursor and any MCP client. It is the server from `packages/mcp`, with the same tool contract as the hosted MCP endpoint at `POST https://faultline-api.fly.dev/mcp` (Streamable HTTP, `x-api-key` header). On a hosted scan the result also carries `billing`. The bin ships from `@nxtg/faultline@0.12.0`; the current release is `@nxtg/faultline@0.13.1`, and 0.12.1 and later refuse a call made without a key. 0.11.1 and earlier do not have the bin.

**Run it with a key.** One command, nothing to install first. The MCP client starts the server over stdio and passes the key in its environment:

```bash
FAULTLINE_API_KEY=your-key npx -y -p @nxtg/faultline faultline-mcp
```

It lists one tool, `verify_claims`, with the same name, input schema and output as the hosted `/mcp`. Without a key the tool refuses every call with "no key: nothing was verified" (an MCP tool error, not a verdict). For a demo that checks nothing, name `provider: "mock"` or set `FAULTLINE_PROVIDER=mock`; the result then says `SYNTHETIC`. A client that can speak Streamable HTTP can skip the install and call `https://faultline-api.fly.dev/mcp` with the `x-api-key` header instead.

```bash
# Claude Code
claude mcp add faultline -e FAULTLINE_API_KEY=your-key -- npx -y -p @nxtg/faultline faultline-mcp
```

```json
{
  "mcpServers": {
    "faultline": {
      "command": "npx",
      "args": ["-y", "-p", "@nxtg/faultline", "faultline-mcp"],
      "env": { "FAULTLINE_API_KEY": "your-key" }
    }
  }
}
```

The key picks where the check runs:

- `FAULTLINE_API_KEY` set: the scan runs on the hosted API (`https://faultline-api.fly.dev`, override with `FAULTLINE_API_URL`) on Faultline's server-side provider keys, grounded by default.
- Otherwise it runs in-process on your own provider key. Precedence: `FAULTLINE_PROVIDER`, `GEMINI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `PERPLEXITY_API_KEY`. Gemini and Perplexity search the web. With only an OpenAI or Claude key, claims read unverified and the response says `grounded: false`.
- With neither, and no provider named, `verify_claims` refuses: it returns an MCP tool error, "no key: nothing was verified", and checks nothing. Name `provider: "mock"` or set `FAULTLINE_PROVIDER=mock` for a demo; the `mock` result says `SYNTHETIC` and verifies nothing.

A very long text (from about 10 pages) can take longer than some assistants wait, often 60 seconds. Send a shorter text, or use `POST /scan`.

Input: `text` (required), `max_claims` (a limit on claims with a verdict; `UNCHECKED` claims and coverage re-checks are always returned), `provider` (`gemini`, `openai`, `claude`, `perplexity`, `mock`). Each claim comes back `SUPPORTED`, `CONTRADICTED`, `MIXED`, `UNVERIFIED` (the API's status words, upper-cased; before 2026-12 these were `VERIFIED`, `REFUTED`, `UNSUPPORTED`) or `UNCHECKED`. `UNCHECKED` is not a verdict. A claim the sources do not address reads `UNVERIFIED` with `unchecked_reason: "not_verifiable"` and has no verdict. `degraded: true` means some claims could not be checked. Audit records go to `.faultline/history` (`FAULTLINE_HISTORY_DIR` to move them, `FAULTLINE_MCP_NO_HISTORY=1` to switch them off).

---

## CLI Usage

```bash
# Basic scan
faultline scan --input doc.txt --provider gemini

# Output formats
faultline scan --input doc.txt --output-format json
faultline scan --input doc.txt --sarif          # writes results.sarif

# CI gate — exit 1 on high/critical risk
faultline scan --input doc.txt --provider mock --fail-on high

# PDF / image scan (OCR)
faultline scan --file document.pdf --provider gemini

# Forensics
faultline weakest  --input doc.txt --provider gemini
faultline graph    --input doc.txt --format mermaid
faultline critique --input doc.txt --provider gemini

# Compare two texts
faultline compare --before old.txt --after new.txt --provider mock

# A named template from .faultlinerc.json (`faultline init` writes this one)
faultline scan --input doc.txt --template compliance-check

# Product stats
faultline stats --no-save
faultline stats --costs --api-url http://localhost:3010 --api-key <key>
```

---

## API Quick Start

The API server is not part of this package. Use the hosted API with a key, or start the server from a clone of the [repository](https://github.com/nxtg-ai/faultline-pro):

```bash
# In the repository, after npm install
npx tsx packages/api/src/index.ts

# Scan
curl -X POST http://localhost:3010/scan \
  -H "x-api-key: $FAULTLINE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"text": "Your AI-generated text here", "provider": "gemini"}'
```

See [`packages/api/README.md`](https://github.com/nxtg-ai/faultline-pro/blob/main/packages/api/README.md) for the route groups. The [OpenAPI spec](https://github.com/nxtg-ai/faultline-pro/blob/main/packages/api/docs/openapi.yaml) declares version 0.7.0 and covers only part of the current routes.

---

## Examples

The [`examples/`](https://github.com/nxtg-ai/faultline-pro/tree/main/examples) directory contains runnable scripts:

| File | Description |
|---|---|
| `basic-scan.js` | Scan a string of AI-generated text via the CLI |
| `batch-scan.js` | Batch scan multiple texts via the API |
| `webhook-handler.js` | Receive and verify webhook events |
| `ci-integration.yml` | GitHub Actions workflow with SARIF upload |

---

## Pricing

Read from https://faultline.nxtg.ai/pricing on 2026-12-23. That page is the source of truth, and the web app (a separate repo) enforces these limits.

| | Free | Personal | Pro | Enterprise |
|---|---|---|---|---|
| **Price** | $0 | **$19/mo** | **$49/mo** | Custom |
| Scans per month | 5 | 100 | 500 | Set in your contract |
| Claims checked per scan | Up to 8 | Up to 8 | Up to 8 | Up to 8 |
| Export | JSON and SARIF | Markdown and all export formats | PDF export | Everything in Pro |
| Checked by | Google Gemini | Google Gemini | Google Gemini | Google Gemini, or multi-model consensus with OpenAI and Anthropic (server-enforced) |
| Batch scan, scan analytics, team workspaces, notifications | -- | -- | Yes | Yes |
| Audit trails, dedicated support | -- | -- | -- | Yes |

A deep scan checks every factual claim and counts as 1 scan per 8 factual claims; you see the count before you confirm.

**API key** (not part of a plan): issued by hand during alpha, request one at https://nxtg.ai/contact?ref=faultline-api-key. $10 a month with 100 billed claims included, then $0.10 per billed claim, up to 1,000 a month.

The CLI is Apache-2.0. With no `FAULTLINE_API_KEY` set it runs in-process on your own provider key. The plan limits above apply to hosted scans, which run on Faultline's managed provider keys.

**→ Subscribe self-serve at [faultline.nxtg.ai/pricing](https://faultline.nxtg.ai/pricing)**

Enterprise sales: [hello@nxtg.ai](mailto:hello@nxtg.ai)

---

## Telemetry

Faultline Pro collects **optional, anonymized** usage telemetry to improve reliability and prioritize development. Telemetry is **opt-in only** — it is never sent unless you explicitly enable it.

**To enable:**
```bash
export FAULTLINE_TELEMETRY=1
```

**What is collected** (when enabled):

| Field | Value |
|---|---|
| `install_id` | Anonymous UUID created once per install (`~/.faultline/install-id`) |
| `run_id` | UUID per run |
| `version` | CLI version string |
| `provider` | Provider name (`gemini`, `openai`, `claude`, `perplexity`, `mock`) |
| `exit_status` | `0` (success) or `1` (error) |
| `eval_count` | Number of claims scanned |
| `error_code` | Enumerated error code only — never raw `error.message` |
| `os_platform` | `linux`, `darwin`, or `win32` |

**What is never collected**: API keys, eval content, file paths, hostnames, IP addresses, email, or any personally identifiable information.

Telemetry is processed by a Cloudflare Worker (operator: Cloudflare, Inc.) and stored in Cloudflare D1. The telemetry module source is Apache-2.0 licensed: `packages/cli/cli/telemetry.ts`.

---

## License

[Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0)

Built by [NextGen AI](https://nxtg.ai)
