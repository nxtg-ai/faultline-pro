# @nxtg/faultline-mcp

**Your AI says "done." Faultline checks what it told you.**

An [MCP](https://modelcontextprotocol.io) server that verifies the factual claims in agent output against live sources — inside Claude Code, Cursor, Windsurf, or any MCP client.

Agents assert things that aren't true, confidently, in the exact register that reads as competence. This puts a check at the point the assertion is made.

---

## Install

> **Not on npm yet.** As of 2026-10-01 `npm view @nxtg/faultline-mcp` returns 404, so `npx -y @nxtg/faultline-mcp` fails. Until it is published, run it from a checkout of this repo: after `npm install` at the repo root, use `node /absolute/path/to/packages/mcp/bin/faultline-mcp.js` where the commands below say `npx -y @nxtg/faultline-mcp`. Package version in the repo: 0.12.3.

**Claude Code**

```bash
claude mcp add faultline -- npx -y @nxtg/faultline-mcp
```

**Cursor / Windsurf** — add to your MCP config:

```json
{
  "mcpServers": {
    "faultline": {
      "command": "npx",
      "args": ["-y", "@nxtg/faultline-mcp"],
      "env": { "GEMINI_API_KEY": "your-key" }
    }
  }
}
```

## Provider key

There are two ways to run a check, chosen by credential:

- **Local engine (default).** Verification runs in-process against a model provider using **your own key**. Nothing is proxied.
- **Hosted API.** Set `FAULTLINE_API_KEY` and the scan runs on `https://faultline-api.fly.dev` (override with `FAULTLINE_API_URL`) using Faultline's server-side provider keys.

```bash
export GEMINI_API_KEY="..."   # https://aistudio.google.com/apikey; web search needs billing turned on
```

**On your own key, use Gemini**, with billing turned on at Google: claims are checked against web pages found with Google Search. Perplexity searches the web too. With only an OpenAI or Claude key, claims read unverified, because neither brings a page to check against. A cited DOI is still looked up. The server tells you which mode you are in — `grounded: false` on the response, and a warning on startup:

```
faultline-mcp ready — provider: openai (NOT GROUNDED). This provider judges claims
from model knowledge without retrieving sources, so verdicts carry no evidence.
```

Provider precedence: `FAULTLINE_PROVIDER` → `GEMINI_API_KEY` → `OPENAI_API_KEY` → `ANTHROPIC_API_KEY` → `PERPLEXITY_API_KEY`.

With no provider key and no `FAULTLINE_API_KEY`, and no provider named, `verify_claims` **refuses**: it returns an MCP tool error, "no key: nothing was verified", naming `FAULTLINE_API_KEY` first, and checks nothing. The startup message on stderr says the same. The `mock` provider runs only when asked for by name (`provider: "mock"` or `FAULTLINE_PROVIDER=mock`); it returns **synthetic results and verifies nothing**, and its summary starts with `SYNTHETIC`. It exists for CI wiring, not for use.

## Tool: `verify_claims`

A very long text (from about 10 pages) can take longer than some assistants wait, often 60 seconds. Send a shorter text, or use `POST /scan`.

**Input**

| field | type | notes |
|---|---|---|
| `text` | string | required — the text whose claims should be checked |
| `max_claims` | int | optional — verify at most N claims, most-important first: only those are checked and billed (hosted, it is sent as `POST /scan` `maxClaims`; locally, it is the engine's verify cap), and each gets a verdict in the reply, so you pay for what you are shown. A retry of the same call is a new verification and is billed again, unless its result is in the hosted 24-hour scan cache for your key, which never holds a Gemini-grounded result ([billing event](../../docs/billing-event.md)). Claims past the limit come back `UNCHECKED`. A claim that could not be checked (`UNCHECKED`) and a coverage re-check (`coverage_recheck: true`, checked and never billed) are always returned on top, so a capped reply never hides what went unchecked |
| `provider` | enum | optional — `gemini` \| `openai` \| `claude` \| `perplexity` \| `mock` |

**Verdicts**

| verdict | meaning |
|---|---|
| `SUPPORTED` | supported by sources |
| `CONTRADICTED` | contradicted by sources |
| `MIXED` | evidence both supports and contradicts |
| `UNVERIFIED` | checked, no supporting evidence found |
| `UNCHECKED` | **not a verdict** — verification did not run |

The four verdict words are the hosted API's status words, upper-cased (`supported`, `contradicted`, `mixed`, `unverified`), so the tool and the API name a claim the same way. Before this change they were `VERIFIED`, `REFUTED` and `UNSUPPORTED`. A claim the judge said the sources do not address (the API's `unverified` with `notCheckable`) reads `UNVERIFIED` with `unchecked_reason: "not_verifiable"` and its note: it has no verdict, so it is not counted for `risk_score`, `unsourced_count` or `max_claims`, and is always returned.

Each checked claim also has `disposition`, a list of what the verdict rests on (`first_person`, `speaker_own_account`, `copy_set_aside`, `no_source_found`, `subject_not_named_in_sources`, `independent_source`), the same field as the API's.

`UNCHECKED` is deliberately not folded into `UNVERIFIED`. "We never checked" and "we checked and found nothing" are opposite statements, and collapsing them makes a rate-limit or an expired key look like a caught hallucination. `unchecked_reason` says which it was: `provider_error` (the provider call failed), `provider_out_of_credits` (the provider account has no credits left, so a re-run will not help until it has credits again), `provider_unparseable` (the provider's reply could not be read), `output_truncated` (the reply was cut off at its output-token ceiling, see `docs/cost-ceilings.md`), or `not_verifiable` (opinions and non-factual statements are not checkable; on an `UNVERIFIED` claim, the sources found do not address it).

**Response fields that matter**

- `degraded` — one or more claims could not be checked. **Not a clean bill of health.**
- `risk_score` — 0-100, or **`null`** when not a single claim got a real verdict. A scan that checked nothing has no risk reading.
- `grounded` — whether a web search came back for at least one checked claim (a page, or its queries).
- `unsourced_count` — real verdicts carrying no source URL.
- `audit_ref` / `audit_path` — pointer to the persisted evidence record. Omitted rather than faked when nothing was written.

**Example**

```json
{
  "risk_score": 75,
  "overall_risk": "high",
  "provider": "Google Gemini",
  "grounded": true,
  "claims": [
    {
      "claim": "The Great Wall of China is visible from the Moon with the naked eye.",
      "verdict": "CONTRADICTED",
      "evidence_url": "https://...",
      "evidence_urls": ["https://..."],
      "note": "Not visible from the Moon; too narrow against the surrounding terrain."
    }
  ],
  "claims_total": 3,
  "degraded": false,
  "unchecked_count": 0,
  "audit_ref": "fl_fb611b5d3870c93a",
  "summary": "3 claims — 2 SUPPORTED, 1 CONTRADICTED · risk HIGH"
}
```

## Scope in v1

Verifies **informational** claims — statements about the world that sources can settle.

It does **not** verify **operational** claims like "the tests pass," "it's deployed," or "the migration ran." Those need deterministic probes against your own systems, not source retrieval. Asking a language model whether your tests passed reproduces the problem this tool exists to catch.

`verify_url` is not implemented: the underlying engine has no URL-ingestion path today, and this package is a wrapper — it does not add engine capabilities.

## Audit records

Each verification writes a JSON record to `.faultline/history/` (override with `FAULTLINE_HISTORY_DIR`, disable with `FAULTLINE_MCP_NO_HISTORY=1`). `audit_ref` is the record's id and `audit_path` its location — if the write fails, both are omitted and `audit_skipped` explains why, rather than handing back a reference that resolves to nothing.

## Related

- [`@nxtg/faultline`](https://www.npmjs.com/package/@nxtg/faultline) — the CLI, including `faultline guard` for piping agent output through the same check
- [faultline.nxtg.ai](https://faultline.nxtg.ai): hosted scanning (plans: Free 5, Personal 100, Pro 500 scans per month; Personal set to 100 on 2026-10-01)

## Not affiliated with fltln.io

The unscoped `faultline-mcp` package on npm belongs to fltln.io, an unrelated incident-monitoring company. This package is `@nxtg/faultline-mcp` (scoped), from NXTG.AI. No affiliation, no relationship.

## License

Apache-2.0
