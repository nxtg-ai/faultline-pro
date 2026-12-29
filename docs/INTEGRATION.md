# Faultline Pro — API Integration Reference

> **Audience**: FPW consumer teams building UIs against the Faultline Pro API.
> **Version**: API v0.2.0
> **Base URL**: `https://faultline-api.fly.dev` (production) · `http://localhost:3010` (local)
> **Swagger UI**: `{base}/docs` — live, explorable, always current

---

## Table of Contents

1. [Authentication](#1-authentication)
2. [Quick Start](#2-quick-start)
3. [Core Scan Endpoints](#3-core-scan-endpoints)
4. [Streaming (SSE)](#4-streaming-sse)
5. [Response Schemas](#5-response-schemas)
6. [Error Handling](#6-error-handling)
7. [Rate Limits](#7-rate-limits)
8. [Providers](#8-providers)
9. [Webhooks](#9-webhooks)
10. [GraphQL API](#10-graphql-api)
11. [Other Endpoints Reference](#11-other-endpoints-reference)
12. [CORS & Security](#12-cors--security)
13. [Hosted MCP](#13-hosted-mcp)

---

## 1. Authentication

All API calls require an `x-api-key` header. There is **no Clerk, OAuth, or session-based auth** on the API — it is key-only.

```http
x-api-key: fl_your_key_here
```

**Key tiers** determine rate limits and which endpoints are accessible:

| Tier | Who has it | Rate limit |
|------|-----------|------------|
| `free` | Default for new keys | 10 req/min |
| `pro` | Keys with `pro` permission | 100 req/min |
| `admin` | Keys with `admin` permission | 10,000 req/min |

**Admin key**: The `FAULTLINE_API_KEY` environment variable on the server is the root admin key. It is not issued to consumers — use it only for key management operations.

**Customer keys.** An admin caller can issue non-admin keys (`POST /keys`, `POST /orgs/:id/keys`, GraphQL `createKey`). Each key reads and changes only its own stored data; another key gets `404`. An org role never mints an admin key, and an org role alone never mints an org key: `POST /orgs/:id/keys` needs a caller that is both an admin of the org and an API admin (the server key or an `admin` key). A customer key that created or joined an org gets `403 {"error":"org_key_requires_payer"}`, because an org key is a separate key with its own claim cap and no `stripeCustomerId`, so its claims would have no payer. An org key minted by an admin starts like every issued key (metered, `claimCap: 1000`) and carries `orgId`, the org it was issued for, which stays on the key after a restart or the org's deletion (an org key issued before `orgId` existed does not carry it, and is known as an org key only while the server's in-memory org list names it). It has no `stripeCustomerId`, and with the claim meter on its scans are refused with `402 {"error":"org_key_requires_payer"}` until an admin sets one with `PATCH /keys/:id`. (The mint refusal above is `403`; the scan refusal is `402`.) The server flag `FAULTLINE_CUSTOMER_KEYS` controls issuance: when it is off, every path refuses a non-admin key (`403 customer_keys_closed`) and `PATCH /keys/:id` refuses to change a key's permissions to a non-admin set. To check without minting, read admin `GET /usage`: `customerKeys` is `"open"` when a non-admin key would be issued now and `"closed"` when not. It runs the same check as the mint paths and writes nothing; only admin keys get the field, so a caller should read a missing field as closed.

**Grounding provider.** The server flag `FAULTLINE_GROUNDING` picks the search behind a `gemini` verify on every key and every scan path, the hosted `POST /mcp` included. Unset (the default), one Gemini call searches with Google Search and another judges what it found. `parallel` makes the verify retrieve, then judge: Parallel's Search API (`PARALLEL_API_KEY`, mode `FAULTLINE_PARALLEL_MODE`, default `advanced`) finds the sources, and Gemini judges against them with no search tool. A verdict then carries `provenance.retriever: "parallel-search"`, and each source carries `publishDate` and `excerpts` when Parallel returned them. A failed Parallel search leaves the claim not checked (`apiError: true`) and never falls back to Google. See `docs/grounding-providers.md`.

**Per-key isolation.** Everything the API stores belongs to the key that created it: stored scans, queued scans, scheduled jobs and schedules, bulk and full-scan jobs, templates, rules, compliance history, cost rows, approvals, notification preferences and history, and claim-index entries. A non-admin key reads, lists, changes and uses only its own; another key's object answers `404` exactly like one that does not exist, and lists leave it out. `GET /costs?keyId=` and `GET /notifications/history?keyId=&tenantId=` filters are admin-only (`403` for another key's id or any tenant filter). `GET /rate-limits.json` shows a key only its own row and alerts. Approving a scan (`POST /scans/:id/approve`) needs a stored scan of the calling key. An admin key (the server key or a key with the `admin` permission) sees everything, including records stored before owners were recorded, which no other key can reach. A request with no key gets `401` (or `403` on admin routes) before its body is validated.

**Getting a key for your team**: Make a `POST /keys` request with your admin key. The new key's secret is shown **once** in the response — store it immediately.

```http
POST /keys
x-api-key: {admin-key}
Content-Type: application/json

{
  "name": "fpw-team-1",
  "permissions": ["scan", "report", "upload"]
}
```

**Permission values**: `scan` `report` `upload` `admin` `pro`

**Claim cap and billing fields.** The claim meter is off unless the server runs with `FAULTLINE_CLAIM_METER=1`. With it on, only keys whose `metered` is `true` are metered; every other key, admin keys, the server key and the measurement key (`FAULTLINE_MEASUREMENT_KEY`) run exactly as with the meter off. **Every non-admin key issued from now on is metered by default** (a non-admin key is one whose `permissions` do not include `admin`): `POST /keys`, `POST /orgs/:id/keys` and GraphQL `createKey` give it `metered: true` and `claimCap: 1000` (1,000 claims, 100 USD a month at 0.10 USD per billable claim) when the request sets neither. `POST /keys` keeps an explicit `claimCap` or `metered`; `metered: false` is accepted only from an admin caller. A non-admin key's `claimCap` must be an integer from 100 to 10,000 (10 to 1,000 USD a month) on `POST /keys` and on `PATCH /keys/:id`; anything else is `400 {"error":"claim_cap_out_of_range","min":100,"max":10000}`. A numeric string cap is coerced like every other field (`"500"` is `500`, whatever shape `permissions` takes), and the rule is on the coerced value: `"50"`, `"100.5"`, `-1` and `100000001` are all `claim_cap_out_of_range` for a non-admin key. Admin keys are never metered by default and take any `claimCap`, `0` included. The server key and the measurement key are environment keys, not issued keys, and are never metered. A metered key carries `claimCap`, the number of claims it may have verified per calendar month (UTC), and may carry `stripeCustomerId` (`cus_...`), the key's payer: the customer billed for the key's claims, copied onto every usage row its scans commit. **A key's payer is set once; a new payer means a new key** (`docs/billing-event.md`, rule 5). To move billing to another customer, issue a new key with the new `stripeCustomerId` and retire the old one. `PATCH /keys/:id` refuses to change a key's `stripeCustomerId` to a different value, or to clear it, with `409 {"error":"payer_change_requires_new_key"}` and changes nothing. A key with no `stripeCustomerId` may be given one by `PATCH` only while nothing has been accepted on it: no usage row in any month, no claims reserved by a scan in flight, and no queued scan, scheduled job, schedule (whatever its status), bulk upload or open full-scan job; otherwise the same `409`. Sending the value a key already has, or `null` on a key with none, changes nothing. Each reservation also holds the payer it was made under, so a scan already admitted keeps its payer even if the key is deleted while it runs. A metered key with no `claimCap` is refused with `402 {"error":"claim_cap_unset"}`. A metered org key (one issued by `POST /orgs/:id/keys`: it carries `orgId`, or is listed by an org) with no `stripeCustomerId` is refused at scan admission, before any provider call, with `402 {"error":"org_key_requires_payer"}`, on every scan route and every background run; it scans once an admin gives it a `stripeCustomerId`, which the rule above allows only while nothing has been accepted on the key (otherwise issue a new org key with a payer). Any other metered key with no `stripeCustomerId` runs and its rows carry `null`. Keys may also hold `scopes`: `usage:read` (read the usage record) and `keys:write` (set `claimCap`, `stripeCustomerId`, `metered` or `scopes`). Admin keys pass every scope, and only an admin may grant scopes. `POST /keys` and `PATCH /keys/:id` are admin-only; `null` clears `claimCap`, except that a metered non-admin key cannot have its cap cleared (`400 {"error":"claim_cap_required"}`). `PATCH /keys/:id` checks the key as it will be after the patch: a key that ends up non-admin must hold any `claimCap` it has in 100 to 10,000, metered or not (`claim_cap_out_of_range`), and one that ends up metered must have one (`claim_cap_required`), and an admin key re-scoped to non-admin becomes `metered: true` with `claimCap: 1000` unless the same patch sets `metered` or `claimCap` (a cap it already holds is kept and checked). A refused patch changes nothing.

```http
POST /keys
x-api-key: {admin-key}
Idempotency-Key: acme-subscription-0001
Content-Type: application/json

{ "name": "acme-prod", "permissions": ["scan"], "metered": true, "claimCap": 5000, "stripeCustomerId": "cus_ABC123" }
```

`Idempotency-Key` (optional, 1 to 200 characters): the first call mints the key (`201`, with the plaintext `key` once). A later call with the same value returns `200` with the same `id` and `"key": null`, and mints nothing. The plaintext is never shown again; `POST /keys/:id/rotate` issues a fresh one. The server keeps a hash of each value and the key id it minted on the ledger volume, so a deploy does not forget them.

**How keys are stored.** Issued keys survive a deploy or restart: the keystore is written to a file on the server's persistent volume, with every field a key has (permissions, name, dates, `disabled`, `metered`, `claimCap`, `stripeCustomerId`, `scopes`, `orgId`, rotation state), so a key behaves the same after a restart, claim cap and meter included. The server keeps only a SHA-256 hash of each key, never the key itself. The plaintext `key` appears once, in the `201` response to `POST /keys` (also `POST /orgs/:id/keys`), and `newKey` appears once in the response to `POST /keys/:id/rotate`; nothing else ever returns them, and they cannot be recovered. Responses that describe a key carry `keyPrefix`, the first 8 characters of the current key, so you can tell keys apart. The rotate response's `previousKey` is the replaced key's `keyPrefix`, not the full key; the replaced key keeps working for 24 hours (`previousKeyExpiresAt`), across restarts too. `newKey` also appears once in the response to `POST /keys/:id/rotate-now` (below). If the keystore file cannot be read at startup the server starts with no issued keys (they answer `401`) rather than guessing; the admin key is unaffected.

**Rotate a key now, with no grace period (admin only).** `POST /keys/:id/rotate-now` (no body) replaces the key the way `POST /keys/:id/rotate` does, but the replaced key stops authenticating as soon as the call returns: the very next request with it answers `401`. Use it when a key may have leaked. It needs an admin key (the server's `FAULTLINE_API_KEY` or a keystore key with `admin`); any other key, or none, gets `403`, and an unknown id gets `404`. The `200` response is `{ "id", "newKey", "previousKey", "gracePeriodHours": 0, "message" }`: `newKey` is the new key in plaintext, shown this once; `previousKey` is the replaced key's `keyPrefix`; there is no `previousKeyExpiresAt`. The keystore keeps only the new key's SHA-256, written at once by the same atomic rewrite as every other change, and keeps no `previousKeyHash`: a grace key left by an earlier `POST /keys/:id/rotate` is revoked too. The key id does not change, so a second call with the same id rotates again: `200` with a fresh `newKey`, and the key from the first call answers `401` at once. The replaced key presented to `rotate-now` itself is just an unknown key (`403` from the admin gate). Subscribers on the key get a `subscription.changed` notification with `change: "key_rotated_now"`. The graced `POST /keys/:id/rotate` is unchanged.

### Claim metering

The billable unit is **one claim with a billable verdict**, decided by the engine's `isBillableVerdict` (`packages/cli/lib/verdict-guard.ts`): the verdict is `supported`, `contradicted` or `mixed`, it carries at least one source, the engine set its `provenance.retriever`, and it is not an API error. An `unverified` verdict, a verdict with no source, a verdict without an engine retriever (the mock provider, for one), a provider error (`apiError: true`), a timeout, a failed extraction, a retry the engine refunds, and a claim about the document itself do not count. A first-person claim no source ties to its speaker is reported `unverified` (see "First-person claims"), so it is not billed. A claim is billed once, when its verdict is recorded (**When a claim is billed**, below).

**Every sentence is checked, within a bound.** The engine makes sure each factual sentence of the input is accounted for by a claim. A sentence counts as covered only when an extracted claim holds the whole sentence, on whole words ("Ice rose." is not held by a claim that the price rose). Links are left out of that comparison, and several claims may cover one sentence together when, in its order, they hold every word of it except an "and" between them. Any sentence no claim holds in full is checked again as written, as its own claim marked `coverageRecheck: true`, whether the input has one sentence or many: a claim may hold only a part of the sentence, or not have been extracted at all. A claim that only rewords its sentence, names who a pronoun in it means, or changes a detail of it (such as "within 90 hours" extracted as "within 90 days"), is replaced by the sentence as written, so it is checked and billed once, in the writer's words. That claim and its verdict (`coverageRecheck: true`) are never billed (reason `coverage_recheck`) and are ranked after every extracted claim under the per-scan verify cap, so they never take an extracted claim's place; past the cap they are listed with the other unchecked claims. Every claim the engine adds is such a re-check, so a sentence is never billed twice. A decimal point or a percent sign inside a number counts ("1.5 mg" is not covered by "15 mg"), and a claim that holds the sentence but denies it ("It is not true that ...") does not cover it. A claim the model typed `opinion` or `interpretation` is never verified, so it covers only a sentence that gives the writer's view ("I think ...", "In my opinion ...") and holds no figure; a sentence that states a fact is re-checked. A sentence under 3 words is checked when it states something ("Sales doubled.", "Founded 1998."); one word, a reply or courtesy ("Yes.", "Thank you.") and a numbered label ("Table 2.", "Step 1.") are not sentences to check. A sentence inside a cited reference is covered by that citation's claim only when the whole sentence lies inside the reference, on whole words.

**Re-checks are free but bounded.** A full scan counts its re-checks as if billable at admission: they are in the estimate's `factClaims` and `units`, the job holds them against the claim cap (a key that cannot cover them is refused `402 claim_cap_reached`), and the job uses one scan of the monthly quota; when the job ends their hold is released unbilled and their units are refunded. A quick scan already holds its whole verify cap. A metered key gets at most its monthly claim cap of free re-checks in a UTC month, counted across all its scans (quick, streamed, full and background) and kept across restarts. Past that bound a re-check is not checked and makes no provider call: its result reads `status: "skipped"` and `recheckNotChecked: "recheck_limit_reached"`, its `billing.unbilled` reason is `recheck_limit_reached`, and in a full scan it is unserved with that reason. If the re-check cannot be recorded it is not run either (`recheck_not_recorded`). A re-check counts against the bound when its check starts, so a re-check whose provider call then fails has still used one. A key the meter does not meter is billed for no claim, and its re-checks are not bounded this way. A text that states no fact to check (a plain question, pure opinion), where extraction returns no fact claim although the text has a sentence, gets `422` `{"error":"extraction_failed","reason":"no_fact_claims"}` instead of an empty scan: nothing is verified or billed. It is a property of the input, not a provider failure (those stay `502`), so no other provider is tried and the provider is not marked down; `POST /scan/batch` reports the reason on the item, a stream sends it in its `error` event, and `POST /scan/full/estimate` answers the same `422`. A text with no sentence to check at all ("Thanks!") is still an empty scan.

**Which claims were billed, and why not.** A claim is billed only when it gets a supported, contradicted or mixed verdict with at least one source. Unverified claims, claims with no source and claims where the provider failed are not billed. Each result's `billing` field lists them with the reason. `billing` is on the result of `POST /scan` (also `POST /scan/template/:id`), `POST /scan/deep`, the `complete` event of `GET` and `POST /scan/stream`, `GET /scan/full/:jobId` (and its `/stop`) once the job has a result, and `POST /admin/verify-claims` (beside `results`). It reads `{ "billedClaims": 1, "unbilledClaims": 2, "unbilled": [{ "claimId": "c2", "reason": "unverified" }, { "claimId": "c3", "reason": "no_source" }] }`. The reason for each unbilled claim is the first that applies: `coverage_recheck` (a sentence checked again as written, see above), or `recheck_limit_reached` / `recheck_not_recorded` for one that was not checked because the key's free re-checks are used up or could not be recorded; the provider failed (its `apiErrorReason`, such as `rate_limited` or `timeout`, else `provider_error`); `no_source` (no source a reader can open, so the verdict was reported as unverified); `not_checkable` (the judge said the sources found do not address the claim); the verdict itself when it is not supported, contradicted or mixed (`unverified`, `skipped`); `no_source`; `no_retriever` (the sources were not retrieved by the engine, the mock provider for one). It is computed from the verifications you are given, so a cached result carries it too, and `billedClaims` is the number the claim meter commits for that result. On a cache hit it describes the cached result: those claims were billed once, under the scan named in `cache.billedScanId`, and the hit adds no row for them. It only reports billing: what is billed is unchanged.

Before any provider call a route reserves the most claims it may verify (a `/scan` reserves its verify cap, 8, or its `maxClaims` when lower, because the claim count is unknown before extraction; a `/scan` or `/scan/deep` cache hit verifies nothing and reserves only the claims it still has to bill, normally none; `/scan/batch` 8 per text; `/scan/diff` 16; a full-scan job its estimate's fact claims; the estimate itself verifies nothing and reserves nothing; `POST /critique` verifies no claim and reserves nothing; `POST /admin/verify-claims` and GraphQL scans are admin only, and admin keys are never metered). If `used + reserved + requested` would exceed your cap, the whole request is refused before any provider is called (never part-served):

```json
HTTP/1.1 402 Payment Required
{ "error": "claim_cap_reached", "cap": 5000, "used": 4996, "remaining": 4, "period": "2026-11", "resetsAt": "2026-12-01T00:00:00.000Z" }
```

`used` counts committed usage rows minus their void rows for the key and month. After the run the claims with a billable verdict are committed and the unused part of the reservation is released, so a 3-claim text costs at most 3, and an `unverified` claim costs nothing. Routes that queue work (`POST /jobs`, `POST /schedules`, `POST /schedules/:id/trigger`, `POST /queue/scans`, `POST /scan/bulk`) answer the same `402` when the key cannot cover one run, and each run reserves again when it executes; a run over the cap fails with `claim_cap_reached` and calls no provider. A metered key that is disabled, expired or deleted makes no new reservation: its requests are already refused at authentication (`401`), and work it queued earlier (jobs, schedules, queued and bulk scans) fails with `key_revoked` when it runs, calling no provider. Its committed rows stay. Read your position from `GET /usage` (`claims`, below).

### When a claim is billed

The rule is [`docs/billing-event.md`](billing-event.md), and every route follows it:

- **A claim is billed once, when its verdict is recorded.** Its usage row is written before the verdict is served anywhere: a response, a stream event, a full-scan poll, stop or result, a webhook, the claim index.
- **Billing does not depend on delivery.** A verdict recorded while your stream was disconnected is billed, and so is a full-scan verdict you never polled.
- **A repeated request is a new verification and is billed again.** A retry after a timeout, a stream that dropped and is started again, or the same text sent again is verified again, and its billable claims are billed again. There is no replay window. One exception: the same key repeating the same `POST /scan` or `POST /scan/deep` request while its result is in the 24-hour scan cache (see **Cache** under `POST /scan`) gets the cached result and is not billed twice. A cache hit commits under the scan its verdicts were billed under, named in `cache.billedScanId`, so a claim already billed adds no row. A cached result is never stored for a Gemini-grounded scan, so with the default provider every repeat runs and is billed.
- **If the usage row cannot be written, nothing is served and nothing is charged.** The API answers `503 {"error":"ledger_unavailable"}` and releases the request's reserved claims. A stream on a metered key that fails before it sent anything answers the same plain `503`; one that fails after it began sends no event for that verdict and ends with an `error` event carrying `"error":"ledger_unavailable"` and `"code":"ledger_unavailable"` (**Streaming**, §4). A full-scan job stops: the claims it could not record read unserved `ledger_unavailable`, the job keeps no `result` and reads `resultAvailable: false`, and the verdicts it recorded before the failure are still served in `progress`. When it recorded no verdict at all (its first usage row failed), `GET /scan/full/:jobId` and its `/stop` answer `503 {"error":"ledger_unavailable","job":{...}}`, the job view with `resultAvailable: false`, also after a restart. New metered requests get the same `503`, before any provider call, until the record can be written again.
- **A full scan's verdicts are billed as each one lands**, before any poll, stop or result shows it. **Its result stays for one hour after you first fetched it whole, and for 24 hours after its end if you have not.** Nothing else ends it but a restart of the service. So keep the result when you get it. After that the job reads `resultAvailable: false` with its counts, later `410 job_expired`. **A claim you were never shown is not charged:** when the result ends, after its 24 hours or by a restart, the usage rows of the claims no poll or stop returned to you are cancelled, without you asking. A claim whose verdict a `GET /scan/full/:jobId` or its `/stop` returned to you, in `progress` or in the result, is never voided: the API records it as served in the job ledger before that response is sent, so a restart keeps the mark. If that mark cannot be written, the poll or stop answers `503 {"error":"ledger_unavailable"}` and returns no verdict (a stop still stops the job). No other verdict is voided.
- What is billable, the price and the monthly cap do not change.

### The usage record

Each committed claim is one row of an append-only record on the ledger volume (`claim-meter.jsonl`). The billing side reads it with `GET /admin/usage-records?after=<seq>&limit=<1..1000>` (default `after=0`, `limit=500`), which needs scope `usage:read`:

```json
HTTP/1.1 200 OK
X-Usage-Record-Version: 1

{
  "ledgerId": "5b0c3d1e-2f4a-4c55-9a7e-0d1f2e3a4b5c",
  "records": [
    { "seq": 41, "ts": "2026-11-03T10:15:02.114Z", "period": "2026-11", "kind": "usage",
      "keyId": "3f9c...", "stripeCustomerId": "cus_ABC123",
      "scanId": "8d2f6a4e-1b3c-4d5e-8f90-a1b2c3d4e5f6", "claimId": "c1",
      "verdict": "supported", "provider": "gemini",
      "identifier": "8d2f6a4e-1b3c-4d5e-8f90-a1b2c3d4e5f6:c1" }
  ],
  "nextAfter": 41,
  "hasMore": false
}
```

- `seq` is an integer, rising by one per row from 1, never reused. Rows come back in `seq` order, and a row is returned only once every lower `seq` is returnable, so a reader paging with `after=nextAfter` never sees a gap.
- `kind` is `usage` (one committed claim) or `void` (cancels one usage row; it carries `voids`, the cancelled usage identifier, and `identifier` = `void:` + that identifier). A duplicate identifier is written and counted once.
- On disk a row also carries `frame`, the append it was written in, and each append ends with a commit marker; an append that failed part-way is never read back as rows. A marker counts only once its newline is on disk, and a restart cuts a partial last append back (or marks it aborted) before it serves this feed or writes a row; if it cannot, scans answer `503 ledger_unavailable` until it can. An append that reports an error but is on disk in full, commit marker and newline included, is a commit: its verdicts are served and a restart counts it once. One that landed only in part is cut back; if the cut-back fails, an abort line for it is written at once, so a restart never counts it. `frame` is not part of the row this endpoint serves.
- `identifier` is `scanId:claimId`, at most 95 characters (a void identifier, with its `void:` prefix, at most 100). `scanId` is a UUID: for a scan the API answered as `scan-<uuid>` it is the bare `<uuid>`; for a full-scan job `fsj_<time>_<32 hex>` it is those 32 hex characters as a UUID. A claimId longer than 58 characters is not recorded (and counted on admin `GET /usage`).
- `ledgerId` is written once, in the record's first line, and changes only if the record is re-created; `null` before the first row. When it changes, start again from `after=0`.
- `period` is the UTC month of `ts` (commit time). A void lowers `used` in the month of the row it cancels.
- `stripeCustomerId` is the key's payer. A key's payer is set once (above), so work accepted on a key, queued work included (`POST /queue/scans`, `POST /jobs`, schedules, `POST /scan/bulk`, `POST /scan/full`), is billed to that key's payer. The row carries the payer held by the reservation its claims were made under, so a key deleted while a scan runs still bills that scan to its payer. A void copies the customer of the row it cancels.
- No claim text, evidence or key material is ever in a row. The read changes nothing. This API makes no call to Stripe.

A void is written for a full-scan job whose verdicts can never reach you any more: its 24 hours are over, or the service restarted. It writes one void row, once, per committed claim of that job that no `GET /scan/full/:jobId` or `/stop` returned to you. A claim whose verdict was returned is never voided: each poll or stop records the claims it returns as served in the job ledger before it answers, and a restart keeps those marks.

### Weekly cost by key class

`GET /admin/cost-summary?from=<ISO>&to=<ISO>` (admin keys only: the server key or a keystore key with the `admin` permission; every other key gets 403, the measurement key included) reports what Faultline spent at its providers in a window, split by who it was spent for, beside the claims customers were billed for. It is a read: it writes nothing and changes no billing, verdict or spend-cap behavior.

- `from` and `to` are ISO-8601 timestamps; the window is `[from, to)`. With neither, the window is the last complete week, Monday 00:00Z to Monday 00:00Z. With only `from`, it is the week from `from`; with only `to`, the week before `to`. A value that is not ISO-8601, or `from` not before `to`, is `400`.
- `classes` has one entry per key class, each `{ costUsd, calls, claimsHandled, billableClaims }` summed from the provider-spend ledger rows whose `ts` is in the window: `costUsd` is the sum of the rows' cost, `calls` the number of rows, `claimsHandled` the sum of `claimCount` (null is 0), `billableClaims` the sum of `verifiedCount` (null is 0). The classes are `customer` (keystore keys without `admin`), `internal` (the server key, which faultline-web holds, and keystore keys with `admin`), `measurement` (the measurement key), `anonymous` (no key) and `unlabelled` (rows written before spend rows carried a key class).
- `customerBilledClaims` is the number of usage rows in the window in the usage record above (by `ts`), less those a void row cancels, wherever the void falls. `customerUnbilledClaims` is `classes.customer.claimsHandled` minus `customerBilledClaims`, floored at 0.
- `notes` is a fixed list of caveats: a full-scan estimate's extraction cost is in `costUsd` and `calls` but in no claim count; costs are list prices; older rows are `unlabelled`.

```json
{
  "from": "2026-10-19T00:00:00.000Z",
  "to": "2026-10-26T00:00:00.000Z",
  "generatedAt": "2026-10-28T09:00:00.000Z",
  "classes": {
    "customer":    { "costUsd": 0.8, "calls": 3, "claimsHandled": 14, "billableClaims": 6 },
    "internal":    { "costUsd": 1,   "calls": 1, "claimsHandled": 3,  "billableClaims": 2 },
    "measurement": { "costUsd": 2,   "calls": 1, "claimsHandled": 25, "billableClaims": 20 },
    "anonymous":   { "costUsd": 0,   "calls": 0, "claimsHandled": 0,  "billableClaims": 0 },
    "unlabelled":  { "costUsd": 0.5, "calls": 2, "claimsHandled": 3,  "billableClaims": 2 }
  },
  "customerBilledClaims": 2,
  "customerUnbilledClaims": 12,
  "notes": ["..."]
}
```

The figures above are the test fixture's, not production numbers. `scripts/cost-scoreboard.mjs --out week.json` calls this route with the admin key (`FAULTLINE_API_KEY`, else the `FAULTLINE_API_KEY=` line of `~/.config/faultline/hosted-api-key.env`; never printed), writes the JSON to `--out` and prints one line with the window and the cost per billed customer claim (`classes.customer.costUsd / customerBilledClaims`, or `n/a` when none was billed).

---

## 2. Quick Start

### Minimal scan (fetch)

```typescript
const response = await fetch('https://faultline-api.fly.dev/scan', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'x-api-key': 'fl_your_key_here',
  },
  body: JSON.stringify({
    text: 'The Eiffel Tower was built in 1901.',
    provider: 'gemini',
  }),
});

const result = await response.json();
// result.overallRisk → 'high'
// result.claims[0].text → 'The Eiffel Tower was built in 1901.'
// result.verifications['c1'].status → 'contradicted'
```

### Check API is up before calling

```typescript
const health = await fetch('https://faultline-api.fly.dev/health').then(r => r.json());
// health.status → 'ok'
// health.providers.gemini → true
```

---

## 3. Core Scan Endpoints

### POST `/scan` — Single text scan

Extracts claims from text and verifies each one.

**Request**

```json
{
  "text": "string, required, 1–50,000 chars",
  "provider": "gemini | openai | claude | perplexity | mock  (optional)",
  "maxClaims": "integer >= 1 (optional): verify at most this many claims; never more than the plan's cap"
}
```

Claims past the verify cap (or `maxClaims`) are listed in `claims` with no verification and are not billed.

**Response** `200`

```json
{
  "claims": [
    { "id": "c1", "text": "string", "type": "fact | opinion | interpretation", "importance": 5 }
  ],
  "verifications": {
    "c1": {
      "status": "supported | contradicted | mixed | unverified",
      "explanation": "string",
      "sources": [{ "title": "string", "uri": "string" }]
    }
  },
  "overallRisk": "low | medium | high | critical",
  "provider": "gemini"
}
```

**Response headers**

```
X-Cache: HIT | MISS       (whether the result came from cache)
```

**Cache.** A result is cached for up to 24 hours for **its own caller only**: the same API key and, behind faultline-web's server key, the same user (`x-faultline-user-ref`, trusted from that key alone; a server-key request without a valid user ref is not cached at all, since it could be any web user). A hit says so in the body, `"cache": {"hit": true, "checkedAt": "<when the scan ran>", "billedScanId": "scan-<uuid>"}`, so a cached verdict never reads as fresh; a fresh result has no `cache` field. A hit is not billed again: its claims were billed once, under `billedScanId` (the `scanId` of the scan that stored the entry), and the hit adds no usage row for them; it still counts toward the monthly scan quota as before, and has its own fresh `scanId`. The cache key is the caller, the text, the provider, the verify cap and the `maxClaims` the request sent (or its absence), so a different `maxClaims` is a different request even when the plan's cap makes both verify the same claims: `maxClaims` 9 and 10 on a plan capped at 8 are two entries, each billed under its own scan. **A Gemini-grounded result is never cached**, not even for its own caller: Google's terms say "will not ... cache ... Grounded Results". So with the default provider (`gemini`) every scan runs fresh. Results with an unchecked claim are never cached either. `POST /scan/deep` follows the same rules.

---

### POST `/scan/batch` — Multiple texts in one call

Submit 1–10 texts. Each text counts as one unit against your rate limit. When the monthly scan quota is on, the whole batch is refused with `402` (same body as `/scan`) if the texts would take the key past its cap; a batch is never part-served.

**Request**

```json
{
  "texts": ["string", "string"],
  "provider": "gemini | openai | claude | perplexity | mock  (optional)"
}
```

**Response** `200`

```json
{
  "total": 2,
  "succeeded": 2,
  "failed": 0,
  "results": [ /* ScanResult | null per text */ ],
  "errors": [{ "index": 1, "error": "string" }]
}
```

**Rate limit headers** are returned on this endpoint:

```
X-RateLimit-Limit: 10
X-RateLimit-Remaining: 8
X-RateLimit-Reset: 1711234567
```

---

### POST `/scan/upload` — File scan (PDF, image)

Accepts PDF, PNG, JPEG, or WebP. OCR extracts text, then runs the standard scan pipeline.

**Request**: `multipart/form-data`

| Field | Type | Notes |
|-------|------|-------|
| `file` | binary | required, max 10 MB |
| `provider` | string | optional |

**Response**: Same as `POST /scan`.

**Errors**: `400` if the file is missing, its type is not supported, it is larger than the limit, it cannot be opened (damaged, or locked with a password), or no text is found in it (`error` says which). `500` if it cannot be read for another reason. A file that is too much to read, a text without a fact and a busy server answer as in `extraction_failed` below.

---

### POST `/scan/deep` — Scan + URL evidence validation

Same as `/scan` but additionally validates source URLs found in the text and returns scored evidence links.

**Request / Response**: Same as `POST /scan`, with an extra `evidenceLinks` field in the response containing URL scores. Each source is HEAD-probed through the outbound guard as `FaultlineEvidence/1.0 (+https://faultline.nxtg.ai)`, at most 3 redirects, asking the site's robots.txt before each hop. A source that was deliberately not probed carries `notChecked`: `provider_terms` for a Google grounding Link (never requested; Google's terms forbid "using Links to identify destination pages for crawling or scraping"), `robots` when the site's robots.txt disallows it. Such a source reads `available: false` with `statusCode: 0`; that means not checked, not missing. With the default provider (`gemini`) every source is a grounding Link, so all read `provider_terms`.

---

### POST `/scan/diff` — Before/after comparison

Run two texts through the scan pipeline and get a structured diff of how claims and verdicts changed.

**Request**

```json
{
  "before": "string",
  "after": "string",
  "provider": "gemini | openai | claude | perplexity | mock  (optional)"
}
```

**Response** `200`

```json
{
  "before": { /* ScanResult */ },
  "after":  { /* ScanResult */ },
  "newClaims": [ /* Claim[] */ ],
  "removedClaims": [ /* Claim[] */ ],
  "changedVerdicts": [
    { "claim": { /* Claim */ }, "before": "supported", "after": "contradicted" }
  ],
  "trustScoreDelta": -0.4,
  "summary": "string",
  "inlineDiff": [
    { "type": "added | removed | changed | unchanged", "claim": "string", "before": "string", "after": "string" }
  ]
}
```

---

### POST `/scan/report` — Generate PDF report

Run a scan and receive a downloadable PDF report.

**Request**

```json
{
  "text": "string",
  "provider": "gemini | openai | claude | perplexity | mock  (optional)",
  "projectName": "string, optional, max 200 chars"
}
```

**Response**: PDF binary

```
Content-Type: application/pdf
Content-Disposition: attachment; filename="faultline-report-2026-03-24.pdf"
```

---

### POST `/scan/template/:id` — Scan with saved template

Run a scan applying a pre-configured template (provider selection, rule set, fail thresholds).

**Params**: `:id` — template ID
**Request/Response**: Same as `POST /scan`
**Error**: `404` if template not found

---

## 4. Streaming (SSE)

Use Server-Sent Events to receive claim verdicts as they are computed — ideal for showing a live progress UI.

### GET `/scan/stream`

**Auth**: `x-api-key` header
**Query params**:

| Param | Required | Notes |
|-------|----------|-------|
| `text` | yes | 1–50,000 chars |
| `provider` | no | defaults to first available |

**Response**: `Content-Type: text/event-stream`

**Event sequence**:

```
data: {"type":"start","claimCount":3,"provider":"gemini"}

data: {"type":"claim_verified","index":0,"claim":{"id":"c1","text":"...","type":"fact","importance":5},"verdict":{"status":"supported","explanation":"...","sources":[]}}

data: {"type":"claim_verified","index":1,"claim":{...},"verdict":{...}}

data: {"type":"claim_verified","index":2,"claim":{...},"verdict":{...}}

data: {"type":"complete","overallRisk":"medium","claimCount":3,"billing":{"billedClaims":2,"unbilledClaims":1,"unbilled":[{"claimId":"c3","reason":"unverified"}]}}
```

**On error**:

```
data: {"type":"error","message":"Provider unavailable"}
```

**Billing.** Each verdict's usage row is written before its `claim_verified` event is sent, and a verdict recorded after you disconnected is billed. A stream is never served from the cache: starting a dropped stream again is a new verification and is billed again (§1 When a claim is billed).

**When the response headers are sent.** On a key the claim meter does not meter, the server writes the `200` status and the `text/event-stream` headers before the scan starts; Node sends them with the first event, so they reach you when the first event is written. On a metered key the `200`, the headers and every event wait until the first billable verdict's usage row is written, or until the scan ends: events produced before that (a `start`, an `unverified` verdict) are held and sent right after the headers. If that first usage row cannot be written, nothing has been sent and the answer is a plain `503 {"error":"ledger_unavailable"}` (JSON, not a stream). If a later row fails, the stream ends with:

```
data: {"type":"error","error":"ledger_unavailable","code":"ledger_unavailable","message":"..."}
```

### POST `/scan/stream` and multi-model consensus

`POST /scan/stream` accepts `pipelineConfig.consensus: true` to run grounded multi-model consensus. **Consensus is Enterprise only, enforced by the server.** Any caller below Enterprise gets `403` with `{"error":"consensus_not_in_plan",...}` before the stream opens. The server refuses rather than downgrading, so you never receive a single-model result in place of the consensus you asked for.

The plan is read from the `x-user-tier` header only when the request carries the server's own `FAULTLINE_API_KEY` (this is how faultline-web forwards the signed-in user's plan). For any other API key the header is ignored, so setting it does nothing. Source: `packages/api/src/plugins/consensus-entitlement.ts`.

**TypeScript client example**:

```typescript
async function streamScan(text: string, apiKey: string) {
  const url = new URL('https://faultline-api.fly.dev/scan/stream');
  url.searchParams.set('text', text);
  url.searchParams.set('provider', 'gemini');

  const response = await fetch(url.toString(), {
    headers: { 'x-api-key': apiKey },
  });

  const reader = response.body!.getReader();
  const decoder = new TextDecoder();

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    const lines = decoder.decode(value).split('\n');
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const event = JSON.parse(line.slice(6));

      if (event.type === 'claim_verified') {
        console.log(`[${event.index}] ${event.claim.text} → ${event.verdict.status}`);
      }
      if (event.type === 'complete') {
        console.log(`Done — overall risk: ${event.overallRisk}`);
      }
      if (event.type === 'error') {
        throw new Error(event.message);
      }
    }
  }
}
```

---

## 5. Response Schemas

### Claim

```typescript
interface Claim {
  id: string;             // "c1", "c2", etc.
  text: string;           // the atomic claim as a standalone sentence
  type: 'fact' | 'opinion' | 'interpretation';
  importance: number;     // 1–5 (5 = critical to argument integrity)
  // Present when the claim is a reference-list entry or an inline citation (see "Citation claims")
  citation?: {
    title?: string;
    authors?: string;
    year?: string;
    venue?: string;
    doi?: string;         // normalized: lowercase, no https://doi.org/ or doi: prefix
    raw?: string;         // the reference as it appears in the scanned text
  };
  // Set by the scan when the claim's input sentence holds its own markdown link or bare URL (see "Own-link claims")
  ownLink?: boolean;
  // Present when the claim depends on words elsewhere in its paragraph (see "Context fields")
  context?: {
    subject?: string;     // who or what it is about, when the claim says "their", "it", "the firm"
    scope?: string;       // the group, place or condition it is limited to
    time?: string;        // its time frame
    baseline?: string;    // what a comparison or change is measured against
  };
}
```

**Context fields.** A claim may carry `context`: what it is about, when its sentence alone does not say so ("Their spend rose 7%", or "Twelve keepers lived there." under a heading that names the lighthouse). The claim extraction request does not ask for it and is unchanged. Context comes from a second, separate call with the whole text and every claim that is not a citation, up to 40 claims in one call and at most four calls at once; a text over 40,000 characters goes in parts, each with the opening of the text and what stands around its claims. A scan that checks only some claims asks about those, and the claims of the three sentences before each, when the whole list would need more than one call; the other claims of such a text come back without `context`. A full check asks about every claim. A call that fails is asked again once, as two halves. A sentence the text holds twice gets no context, since nobody can tell which one a claim means. The call is made by the Gemini extraction provider; with another extraction provider no claim gets context. A `context` a model puts on an extracted claim is removed. The claim text is never rewritten. Each field is kept only when it is an exact substring of the text the call was given, after whitespace, quote-mark and markdown normalisation; anything else is dropped, so a field the model invented never survives. A time whose year is not one the claim itself gives is dropped too. A claim whose call gave no answer has no context, and the scan goes on. When a claim has context, its Parallel search adds the terms the claim text lacks, and the Gemini judge is told to judge the claim as applying to that subject, scope, time and baseline, with evidence about a different one neither supporting nor contradicting it. A claim without context is searched and judged with exactly the same request as before. Context does not change coverage or the verify cap. Consensus votes do not use it. The context call is a provider call: its spend is recorded with extraction.

**What the judge may use.** In the Parallel mode the judge reads the sources with what the model knows. `contradicted` needs a source about the very same subject and time; where the sources and that knowledge disagree, the claim reads `mixed`. A verdict without a source is still never given.

**A second look at a verdict.** Two verdicts of the Parallel mode's Gemini judge are looked at again, and no other verdict is. A `contradicted` claim: is the evidence about the same subject and time as the claim? If not, or if the text does not say what the claim is about, it reads `unverified`, keeps its sources and is not billed. At the same time a second opinion looks the fact up with a search of its own, shown neither the first sources nor the reason. When the first evidence is about something else and the second search has a page that states the fact, that decides, either way. When both are about the same thing and the second opinion holds the claim to be right, it reads `mixed` with a note that says whether a page was found; when the first source only rounds the text's figure and the second search has a page, it reads `supported` on that page. A `supported` claim with an open figure ("over 11 million") far from one in the judge's explanation (1.4 billion): is that a fair way to state it? If not, it reads `contradicted`. When no answer comes, the claim was not checked (`apiError: true`). The cost is recorded as `same-subject:gemini`, `second-opinion:gemini`, one more `parallel-search`, and `open-figure:gemini`.

**Copies of the text under check.** A search result that is a copy of the text being checked (its own published version, a syndicated copy) is not independent evidence. A source counts as a copy only when its title, excerpts or snippet hold both the claim's source sentence and at least one neighbouring sentence of the submitted text (the sentence before or after it), each verbatim after normalisation (markdown links read as their text, URLs removed, quotes, dashes, case and whitespace folded; sentences shorter than 25 characters are not used). A page that quotes a single sentence word for word, such as the release a figure was copied from, is not a copy and still counts. A copy is not shown to the judge, neither supports nor contradicts, and is returned in `sources` with `copyOfInput: true` and `note: "copy of the text under check"`; the explanation says how many sources were set aside. When every source found is a copy, the claim is reported `unverified` ("The only sources found were copies of the text under check ...") and the judge is not called. A copy never counts as a source that names a first-person claim's speaker (see "First-person claims"). A claim's input sentence is found by the coverage step's matching or, failing that, by the content-word fallback described under "First-person claims"; a claim matched to no input sentence is never given a copy. The consensus path does not apply this check.

**First-person claims.** A claim whose text has a first-person word (I, we, our, ours, us, my, me, as whole words, outside quotation marks), or whose source sentence in the input has one, is checked against its speaker after the judge, on every verify path. A claim whose subject is "the author", "the writer" or "the speaker" (the claim's first words after optional whitespace or an opening quotation mark, any case, URLs ignored, not followed by "of") is checked the same way; "the author of the 2025 study found ...", "The publisher paid the author ..." and the phrase inside quoted speech do not count. The source sentence counts because extraction may rewrite a sentence into the third person ("agents in our fleet" becomes "agents in the fleet", "I work alongside ..." becomes "The author works alongside ..."). The sentence a claim came from is found by the coverage step's matching (the claim holds the sentence, or one begins like the other). When that finds none, a content-word fallback runs: content words are the lowercased runs of letters and digits, URLs removed, keeping every number, every word that starts with a capital letter and has 2 or more characters (a name), and each other word of 3 or more characters, outside a short stopword list, with a trailing "s" stripped from words longer than 3 characters; the claim maps to the one sentence holding the largest share of the claim's content words, only when that share is at least 0.6 and at least 3 words are shared, and to none when two sentences tie or when the claim holds a capitalised name that sentence lacks ("Bo shipped parcels ..." never maps to "I shipped parcels ..."). A claim matched to no sentence either way is judged by its own text only. Its verdict stands only when at least one of its sources has the speaker's name (the claim's context `subject`) in its title or excerpts, as whole words with the first letter as written and any case after it ("Ann" is not found in "Annual"); a source returned as a copy of the text under check (`copyOfInput: true`) never counts, since the text naming its own speaker is not an independent source. When extraction set no `subject`, a self-introduction at the start of the claim text (URLs removed, after optional whitespace or an opening quotation mark) gives the speaker's name instead: "I'm <Name>", "I am <Name>" or "my name is <Name>", where the name is 2 to 4 words each starting with a capital letter in any script, a possessive kept ("I am Northwind's CTO" gives "Northwind's CTO", "I'm José Silva" gives "José Silva"; "I'm convinced ...", "I'm Ann and ..." and a self-introduction inside quoted speech give none). A source naming it keeps the verdict exactly as a subject would; a copy still never counts. Otherwise it is reported `unverified` with the explanation "First-person claim: no source names the speaker, so the sources may be about someone else." (or, with no subject, "First-person claim: the text does not name the speaker, so no source can be tied to them."), and its sources are kept. A first-person claim the judge marked not checkable is reported plain `unverified` with that explanation, without `notCheckable`. `US` and `ME` written in capitals, a one-letter `i` beside a period (an initial or abbreviation: "Polosukhin, I.", "A.I.", "i.e."), and a capital `I` used as a numeral ("Phase I", "World War I", "I-95") are not first person. Straight single quotes are not read as quotation marks (they are also apostrophes). A citation claim is not checked this way. Words inside a URL are not read, for this check and for the reference-word check that decides the context call: a markdown link counts as its link text, and its target, a bare `http(s)://` URL and a `www.` host are taken out first. An `unverified` verdict is never billable, so such a claim is not billed (reason `unverified`). The admin verify route (`POST /admin/verify-claims`) calls the judge directly and does not apply this check. One question comes before a `contradicted` is taken away (Gemini, not in consensus scans): is the wrong part about the speaker or anything of theirs? Only when it is clearly a public fact does `contradicted` stand. `supported` and `mixed` never pass this way. The cost is recorded as `about-speaker:gemini`.

**Own-link claims.** When the input sentence a claim was taken from holds its own markdown link or bare URL, the scan marks the claim `ownLink: true`, and the Gemini judge prompt gets one more line: "This sentence cites its own source. If that source gives a different number for the same thing, the claim is contradicted, not mixed." It is added only when the claim holds a figure. Every other claim's judge request is unchanged. Consensus votes do not use it.

**Citation claims.** A bibliography entry or an inline citation is extracted as ONE `fact` claim with a `citation` object, never as one claim per field (title, year, pages, venue, DOI). Its text is built from the fields: `The work "<title>" by <authors> (<year>), DOI <doi> exists as cited.` The venue is kept in the `citation` object but left out of the text, because volume and conference numbering often differ for a correct citation (an inline citation with no reference entry reads `A work by Smith et al. (2021) exists as cited.`). Citation claims are verified first: they rank ahead of every other fact, are eligible at any importance, and count toward the verify cap like any other claim, so a reference list is checked one reference per claim before plain facts fill the cap.

A citation claim with a DOI is checked against the DOI registries before any search, with no model call:

0. The DOI is normalized first: resolver prefix removed, cut at the first character outside `-._;()/:` and ASCII letters and digits, lowercased, at most 200 characters, and refused when any `/` segment is empty, `.` or `..`. A refused DOI is not looked up; the claim goes to the normal verify.
1. `GET https://doi.org/api/handles/<doi>`. HTTP 404 with `responseCode: 100` (the DOI does not exist; this is the status doi.org answers it with) → `contradicted`, source `https://doi.org/api/handles/<doi>`. Any other status (429, 500, 503...) is not acted on, whatever the body says.
2. HTTP 200 with `responseCode: 1` → `GET https://api.crossref.org/works/<doi>` (acted on only with HTTP 200), and the registered title is compared with the cited title on our side. Both are lowercased, stripped of accents and markup, and have punctuation and hyphens deleted inside words (`COVID-19 SARS-CoV-2 co-infection` equals `COVID19 SARSCoV2 coinfection`). `supported` when the titles are then equal, or (both 4 words or more) one word apart with no negation word (not, no, never, without, non, lack, fail, fails) on one side only. `contradicted` ("This DOI belongs to a different work: <registered title>") when their word overlap is under 0.3 and the shorter title has at least 3 words. A title inside a longer one is not a match.
3. Anything else falls through to the normal search-based verify: a DOI Crossref does not hold (another registration agency, such as DataCite), a title pair in between, no cited title, any other registry answer or status, a redirect, a network error or a 5-second timeout. A failed lookup never produces a verdict.

The only scan data either request sends is the normalized DOI, in the URL path: no title, author, claim text, query parameter, user or key id, and the only header set is `User-Agent: Faultline (+https://faultline.nxtg.ai)`. Crossref is asked only after doi.org answered `responseCode: 1`. On the API both requests go through the same SSRF-guarded fetch as evidence passages. A DOI verdict carries `provenance: { provider: 'doi-resolver', model: 'doi.org+crossref', retriever: 'doi-resolver' }`; it is billable like any definite verdict with a source, and its registry links are not fetched again as evidence pages. `FAULTLINE_DOI_CHECK=off` turns the lookup off (CLI and API); every citation claim then goes to the normal verify. A citation claim with no DOI always goes to the normal verify, which judges whether the work exists as cited.

### VerificationResult

```typescript
interface VerificationResult {
  status: 'supported' | 'contradicted' | 'mixed' | 'unverified';
  explanation: string;    // concise assessment, max 2 sentences
  sources: Array<{
    title: string;
    uri: string;
  }>;
  // Google Search Suggestions, present only on a Gemini grounded verdict (see below)
  searchEntryPoint?: { renderedContent: string };
  webSearchQueries?: string[];
  // true when the provider said supported, contradicted or mixed with no source and the
  // verdict was returned as unverified instead (see "No definite verdict without a source")
  noSourceAbstain?: boolean;
  // true when the judge said the sources found do not address the claim at all; the claim
  // reads unverified, adds no risk and is not billed (see "Not checkable")
  notCheckable?: boolean;
  // true on a citation claim whose search found no record of the cited work; the claim
  // reads unverified, counts toward the risk and is not billed (see "Not checkable")
  referenceNotFound?: boolean;
  /** What the verdict rests on, set by code; never changes `status`. Absent on a claim that was not checked. */
  disposition?: Array<{ kind: 'first_person' | 'speaker_own_account' | 'copy_set_aside' | 'no_source_found' | 'subject_not_named_in_sources' | 'independent_source'; url?: string }>;
  // Who produced the verdict and when; absent when the check never ran (apiError)
  provenance?: {
    provider: string;     // 'gemini', 'openai', 'claude', 'perplexity', 'mock' or 'consensus'
    model: string;        // Gemini: the model Google reports it served; consensus: 'name:model+name:model'
    verifiedAt: string;   // ISO 8601, when the provider call returned
    retriever?: string;   // what retrieved the evidence: 'gemini-grounding', 'doi-resolver' (a citation settled by its DOI) or the consensus retriever's name
    retrievedAt?: string; // ISO 8601, when the evidence was retrieved (Gemini: same request as verifiedAt)
    judgeFallback?: true; // the Gemini judge was rate-limited and FAULTLINE_GEMINI_FALLBACK_MODEL (named in model) judged instead
  };
}
```

**Evidence passages.** On `POST /scan`, `GET`/`POST /scan/stream`, the full scan (`/scan/full`) and `POST /scan/template/:id`, each cited source carries `evidence` (GraphQL, batch, compliance-gate and deep scans do not yet). For a source from a retriever whose terms allow it, the API fetched the page (refusing private addresses at every redirect hop) and quotes the sentence that best matches the claim, taken from the page's own bytes, never from the model's reply. **A link from Gemini Grounding with Google Search is never fetched**: Google's grounding terms forbid "using Links to identify destination pages for crawling or scraping", so such a source reads `{"status":"not_fetched","reason":"provider_terms","passage":null}`. Show that as "passage not retrieved (provider terms)", never as an empty slot or "nothing found": `no_match` and `not_fetched` are different facts. **Every page fetch honours the site's robots.txt** (RFC 9309), on the cited page and on every redirect hop: the fetcher identifies itself as `FaultlineEvidence/1.0 (+https://faultline.nxtg.ai)`, the group naming `FaultlineEvidence` applies (else `*`), and a page it disallows is never requested and reads `{"status":"not_fetched","reason":"robots","passage":null}`; show that as "passage not retrieved (site's robots.txt)". A robots.txt that answers 4xx means no rules; one that cannot be read (5xx, network error, timeout) means nothing on that site is fetched, and the source reads `fetch_failed`. A robots.txt whose rules are too costly to evaluate disallows. Each site's answer is cached for 24 hours (1 hour when unreadable). One 6-second deadline covers each source, robots.txt included. Today every hosted scan verifies with Gemini, so its sources carry `not_fetched` until a second retriever whose terms allow fetching is added beside it.

```typescript
evidence?: {
  status: 'ok' | 'no_match' | 'http_error' | 'unsupported_type' | 'blocked' | 'fetch_failed' | 'not_fetched';
  reason?: 'provider_terms' | 'robots'; // with not_fetched: a Gemini grounding Link, or a page the site's robots.txt disallows; never requested
  passage: string | null;   // at most 300 Unicode code points (not UTF-16 units), ellipsis included; null unless status is 'ok'
  fetchedAt?: string;       // ISO 8601, when the fetch finished or failed; absent when nothing was fetched
  finalUri?: string;        // the publisher URL after redirects
  httpStatus?: number;
  contentSha256?: string;   // SHA-256 of the bytes read, to re-check the page later
  truncated?: boolean;      // the page was longer than 1.5 MB; only its start was read
}
```

`ok` means a prose sentence on the page (at least 40 characters and six words, not markup, JSON or template text) shares enough words with the claim (at least two, and at least half of the claim's content words, with a number from the claim counting double) to be the best quote; it is not a judgment that the page supports the claim. The verdict's `status` is that judgment. `no_match` means the page was read and no sentence shared enough words with the claim; Faultline never fills that gap with a model-written quote. A source's older `snippet` field, when present, is model-derived and is not evidence. Fetching adds up to 6 seconds per claim (sources are fetched in parallel). The API PDF quotes each passage with the time the page was read.

**Independent passages (behind `FAULTLINE_PASSAGE_LEG=on`, off by default).** Because Gemini grounding Links may not be fetched, the API can run a second retriever beside the verdict: OpenAI web_search on the same claim (model `gpt-4o-mini` unless `FAULTLINE_PASSAGE_SEARCH_MODEL` says otherwise). It fetches that retriever's own result pages and quotes them into a separate field. These pages are not what the verdict was grounded on, so they are never merged into `sources`:

```typescript
independentEvidence?: {
  retriever: string;      // 'openai-web-search'
  model?: string;         // e.g. 'gpt-4o-mini'
  retrievedAt: string;    // ISO 8601, when the search returned
  sources: Array<{ title: string; uri: string; evidence: SourceEvidence }>;  // at most 3; the search model's own snippet is not carried
}
```

An empty `sources` list means the second retriever found nothing. OpenAI's terms: the customer "owns all Output" (Services Agreement §4.1), and the web search guide requires citations to be "clearly visible and clickable" when web results are shown. Cost, measured 2026-10-14: about 1.1 to 1.3 cents per checked claim.

**Provenance.** Every verdict whose check ran names the provider and model that produced it and the time, bound at the provider call. The provider id is always the one the engine resolved, and so are `retriever`, `verifiedAt` and `retrievedAt`: the times are when the provider call returned, and the `gemini-grounding` retriever is carried only by the built-in `gemini` provider or by a consensus run whose shared retriever is Gemini grounding. A provider's own claims to any of these are discarded; only its reported model is kept. A cached result keeps its original `verifiedAt` and carries `cache.checkedAt`, so a cache hit shows how old the verdict is. The API PDF prints one "Checked by" line per claim and each source's URI.

**Search Suggestions (Gemini grounded verdicts).** When a verdict came from Gemini with Grounding with Google Search, it carries `searchEntryPoint.renderedContent` (HTML and CSS from Google) and `webSearchQueries`, passed through unaltered from that verdict's own grounded request. Google's grounding terms require the suggestion to be displayed, unaltered, wherever that verdict's explanation or sources are shown to the end user, and grounded results to be shown only to the end user who submitted the prompt. Render `renderedContent` as given (for example in a sandboxed iframe or a shadow root); do not restyle, trim or re-host it. The fields are on every surface that returns a verdict: `GET`/`POST /scan/stream` (`claim_verified.verdict`), `POST /scan` (`verifications[id]`) and `GET /scan/full/:jobId` (`progress[].verdict`). Faultline never writes them to disk.

**Status meanings**:

| Status | Meaning |
|--------|---------|
| `supported` | Claim is confirmed by sources |
| `contradicted` | Claim is directly refuted by sources |
| `mixed` | Sources conflict or evidence is ambiguous |
| `unverified` | Insufficient evidence to determine either way |

**No definite verdict without a source.** `supported`, `contradicted` and `mixed` always come with at least one source the reader can open. When a provider returns one of them with no source (on Gemini: the search ran but returned no grounding chunk with a web uri), the verdict is returned as `unverified` with `noSourceAbstain: true` and the explanation "The search returned no source this claim can be checked against, so it is not marked supported, contradicted or mixed." `provenance` is kept; `webSearchQueries`, `searchEntryPoint` and any raw grounding metadata are removed, because the result is no longer Google's grounded result. A source counts only when its `uri` is an absolute `http` or `https` URL; any other source (empty, relative, `javascript:`, `ftp:`, missing) is dropped from the verdict. This holds on every provider and every path, including scans served from the cache or read back from storage. OpenAI and Claude single-provider verify cite no source, so their verdicts always read `unverified`; consensus already gives no vote without a retrieved source. Such a claim is not billable and is not counted toward the scan quota or the claim meter.

**Disposition.** Beside its status, each checked claim lists what the verdict rests on, in this order:

| `kind` | Meaning |
|---|---|
| `first_person` | The sentence is the writer, or their organisation, speaking about themselves. |
| `speaker_own_account` | Nothing independent confirms that sentence: it stands on the speaker's word. `url` is set when a page carrying the same text was found. |
| `copy_set_aside` | A source was a copy of the text under check and did not count. `url` is that copy. |
| `no_source_found` | The search gave no source that could count. |
| `subject_not_named_in_sources` | Sources were read, but none names who or what the claim is about. Read such a verdict with care. Never given when a source came without page text. |
| `independent_source` | The verdict rests on at least one source that is not a copy of the text. |

The labels come from facts the engine already has. They never change `status`, and they are absent on a claim that was not checked. The MCP tool returns the same field.

**Only what the text says.** Before a claim is checked, every name and number in it must be in your text; a claim that adds one is dropped and the sentence it came from is checked as written, unbilled. A cited work is checked only with the title, authors and year your text gives, never with ones read from a link's address. Hidden citation codes left by AI tools are removed first.

**Not checkable.** Some claims are about the scanned text itself ("This report covers three models."), so the sources the search finds are about other things. The judge's reply says whether the sources address the claim at all (`sourcesAddressClaim`). When it says they do not, the claim is returned as `unverified` with `notCheckable: true`, `sources: []` and the explanation "The sources found do not address this claim, so it could not be checked against them. It adds no risk." whatever status the judge gave. `provenance` is kept; `webSearchQueries` and `searchEntryPoint` are removed. Such a claim:

- adds no risk: `overallRisk` is computed as if it were not in the scan;
- is not billed (`billing.unbilled` reason `not_checkable`) and is not counted toward the scan quota or the claim meter;
- reads `UNVERIFIED` (the API's status word) with `unchecked_reason: "not_verifiable"` and its explanation on `faultline guard` and the MCP `verify_claims` tool. It has no verdict there: it is not a degraded scan and does not trip `--fail-on`. It is not a verdict for the MCP tool's `risk_score`: a scan whose only claims are not checkable gets `risk_score: null` and "risk UNKNOWN";
- is left out of the critique's failed claims and the weakest-link ranking.

This applies to a Gemini verify in both grounding modes (`google` and `parallel`). It also applies to a world claim whose sources do not address it. It does not apply to a citation claim (one with a `citation` object): for a claim that a work exists, a search that finds nothing about the work is the finding. Such a claim is returned as `unverified` with `referenceNotFound: true`, `sources: []` and the explanation "No record of this reference was found in the sources searched, so it may not exist as cited. Check it before relying on it." It counts toward `overallRisk` like any unverified claim, reads `UNVERIFIED` on `faultline guard` and the MCP tool, and is not billed. It is not `contradicted`, because a real but little-indexed work can also go unfound. A claim the sources do address keeps its verdict. Consensus votes are unchanged. Only a JSON `true` or `false` is read; a reply without the key keeps its verdict.

**A reference with no title and no DOI.** "A work by World Health Organization (2024) exists as cited." is true whatever was cited, so when the judge supports such a claim it is returned as not checkable, with an explanation that asks for the title or DOI. A search that finds nothing by those authors still returns `referenceNotFound: true`.

### ScanResult

```typescript
interface ScanResult {
  input: string;                   // the first 200 characters of the scanned text: a preview
  inputSha256?: string;            // SHA-256 (hex) of the whole scanned text as UTF-8
  inputChars?: number;             // length of the whole scanned text in Unicode code points
  engineCommit?: string;           // hosted API: the commit the engine was built from (as GET /health reports)
  claims: Claim[];
  verifications: Record<string, VerificationResult>;  // keyed by claim id
  overallRisk: 'low' | 'medium' | 'high' | 'critical';
  provider: string;
  billing: {                       // which claims were billed, and why not (see Claim metering)
    billedClaims: number;
    unbilledClaims: number;
    unbilled: Array<{ claimId: string; reason: string }>;
  };
}
```

**How `overallRisk` is computed** (the same rule on every scan path: quick, full, stream, deep, batch, consensus):

| Risk | When |
|------|------|
| `critical` | More than 2 claims contradicted |
| `high` | At least 1 claim contradicted, or more than 2 mixed, or unverified claims are at least half of the verdicts |
| `medium` | At least 1 claim mixed, or at least 1 claim unverified |
| `low` | Every verdict supported, or no verdicts at all |

An unverified claim (no source found, a provider error, or never checked) means its risk was not checked. It is never read as low risk: it can raise the band, never lower it.

### RateLimitInfo (headers)

```
X-RateLimit-Limit: 10           // total quota for this window
X-RateLimit-Remaining: 7        // requests left
X-RateLimit-Reset: 1711234567   // Unix epoch, next window start
```

---

## 6. Error Handling

All errors return JSON with this shape:

```json
{
  "error": "Human-readable message",
  "code": "MACHINE_CODE"
}
```

**HTTP status codes**:

| Status | Code | When |
|--------|------|------|
| `400` | `VALIDATION_ERROR` | Invalid request body or query params |
| `401` | `UNAUTHORIZED` | Missing or invalid `x-api-key` |
| `403` | `FORBIDDEN` | Key lacks required permission |
| `404` | `NOT_FOUND` | Resource not found |
| `429` | `RATE_LIMIT_EXCEEDED` | Too many requests for this key |
| `500` | `INTERNAL_ERROR` | Unexpected server error |
| `402` | `claim_cap_reached` | Your metered key's monthly claim cap cannot cover this request. Body `{"error":"claim_cap_reached","cap":N,"used":N,"remaining":N,"period":"YYYY-MM","resetsAt":"<ISO>"}`. Nothing was verified. See §1 Claim metering. |
| `402` | `claim_cap_unset` | Your key is metered but has no `claimCap`. Body `{"error":"claim_cap_unset"}`. Nothing was verified. |
| `402` | `org_key_requires_payer` | Your key is a metered org key with no `stripeCustomerId`, so its claims would be billed to no one. Body `{"error":"org_key_requires_payer"}`. Nothing was verified; ask the operator to set the key's payer. |
| `502` | `extraction_failed` | Claim extraction failed at the provider (body `{"error":"extraction_failed","reason":"rate_limited"\|"provider_out_of_credits"\|"provider_unavailable"\|"timeout"\|"invalid_output"\|"provider_error"\|"output_truncated"}`). `output_truncated` means the provider stopped at the output-token ceiling (`docs/cost-ceilings.md`). `provider_out_of_credits` means the provider account has no credits left (for example OpenAI's 429 `insufficient_quota`); a retry cannot succeed until credits are restored. Nothing was checked; for the other reasons, retry. `/scan/stream` sends the same fields in its `{"type":"error"}` event. Before 2026-10-13 a failed extraction was hidden and the scan ran on one synthetic claim per sentence. |
| `422` | `extraction_failed` | `reason: "no_fact_claims"`: the text states no fact to check. `reason: "text_too_demanding"`: this text or file is too much for one check, or a deep scan of it has more than 5,000 sentences; `message` says what to do: send it in smaller parts, or a picture with fewer pixels. Nothing was checked and nothing is charged. |
| `503` | `extraction_failed` | `reason: "busy"`, with `Retry-After` (seconds) and a `message`: too much is being checked right now, or you already have as much here as one person can (**What you can have at the same time**, below). Nothing was checked and nothing is charged; try again after that time. |
| `502` | `invalid_verdict` | `POST /scan` only. The result carried a verdict status outside the stored allowlist (`supported`, `contradicted`, `mixed`, `unverified`, plus `skipped` for a claim not sent to verification), a source without a string `uri`, or an `overallRisk` outside `low`/`medium`/`high`/`critical`. Body `{"error":"An unexpected error occurred.","code":"invalid_verdict"}`. Nothing was stored or cached. Inside a scan the engine already replaces a malformed verdict with `unverified` plus `apiError: true`, `apiErrorReason: "provider_error"`, so this status means a value got past the engine. |
| `502` | `consensus_unavailable` | A consensus scan (`pipelineConfig.consensus: true`) where no voter returned a verdict, so nothing was checked and no scan was counted toward the monthly quota. When every failed vote shares one reason, the body carries it: `{"error":"consensus_unavailable","message":"...","reason":"provider_out_of_credits"\|"provider_unparseable"\|"output_truncated"}`. With `provider_out_of_credits` the voters' provider accounts have no credits left and a retry will not help until they do; the message says so. With mixed reasons there is no `reason` field. `/scan/stream` sends the same fields in its `{"type":"error"}` event and sends no `complete` event. A consensus request whose named voters have no API key at all gets `503 consensus_unavailable` before any provider call, with no `reason`. |
| `503` | `SERVICE_UNAVAILABLE` | No providers configured, or all circuit-broken |
| `503` | `ledger_unavailable` | Metered keys only. A verdict's usage row could not be written, or the usage record cannot be written yet: no verdict was served, nothing was charged, and the request's reserved claims were released. On a stream that already began it is an `error` event with `"code":"ledger_unavailable"` instead (§4). Retry later |

**Rate limit error body** (429):

```json
{
  "error": "Rate limit exceeded. Resets at 2026-03-24T10:01:00Z.",
  "code": "RATE_LIMIT_EXCEEDED",
  "limit": 10,
  "remaining": 0,
  "resetEpoch": 1711234567
}
```

**Recommended error handling pattern**:

```typescript
async function callFaultline(body: object, apiKey: string) {
  const res = await fetch('https://faultline-api.fly.dev/scan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
    body: JSON.stringify(body),
  });

  if (res.status === 429) {
    const reset = res.headers.get('X-RateLimit-Reset');
    const waitMs = reset ? (Number(reset) * 1000 - Date.now()) : 60000;
    throw new Error(`Rate limited. Try again in ${Math.ceil(waitMs / 1000)}s.`);
  }

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText, code: 'UNKNOWN' }));
    throw new Error(`${err.code}: ${err.error}`);
  }

  return res.json();
}
```

---

## 7. Rate Limits

Rate limits are applied per API key, per minute, on scan endpoints only.

**Scan endpoints that count against the limit**:
- `POST /scan`
- `POST /scan/upload`
- `POST /scan/batch` (counts as N, one per text)
- `POST /scan/diff`
- `POST /scan/deep`
- `POST /scan/template/:id`
- `POST /scan/compliance/:template`

**Endpoints with no rate limit**: Health, claims, scans history, keys management, webhooks, dashboard.

**Tiers**:

| Tier | Limit | How to get |
|------|-------|-----------|
| `free` | 10 req/min | Default |
| `pro` | 100 req/min | Key with `pro` permission |
| `admin` | 10,000 req/min | Key with `admin` permission |

**What you can have at the same time.** Each API key (behind the website, each person) can have 15 scans at work; a batch counts each of its texts, a comparison two, and making a price estimate or a critique counts as one. Beside that: 3 uploaded files waiting to be read (all that you are sending at one moment may be 20 MB together), 1 archive, 1 deep scan running, 20 unused estimates, results of deep scans with 6,000 fact claims together (a result ends one hour after you fetched it), 100 queued scans waiting, 20 schedules and recurring jobs. More is refused at once with `503` `reason: "busy"`, before anything is spent; `Retry-After` says when the next place is free, which for the results of deep scans can be an hour or more. `POST /schedules/:id/trigger` answers `409` while a run of that schedule is waiting or at work. A schedule paused while its run waits is not run. Work nobody waits for (queue, schedules, recurring jobs, archives) is never refused half way: it waits for its turn. The last 500 finished queued scans of all keys are kept, so fetch yours soon.

**Other gates in front of a scan.** Rate limiting above is per minute. Two more gates exist and ship **dormant** (they do nothing until an operator turns them on): a per-key monthly scan quota (`FAULTLINE_USAGE_CAP`, `402`, see `docs/usage-cap.md`) (a scan counts toward it only when its result holds at least one billable verdict: `supported`, `contradicted` or `mixed`, with at least one source, a retriever the engine bound, and not an API error; a 200 where every claim was an API error, `unverified`, unsourced or without an engine retriever counts nothing, and a query string on the URL changes nothing; every route that runs a scan in the request checks the quota before any provider call, `POST /scan/upload` before reading the file; `POST /scan/batch` counts one scan per text and is refused whole if it does not fit; a full scan is checked when a new job starts and counts one scan when the job is admitted, including if it later fails, while an idempotent replay is neither checked nor counted; `POST /scan/deep`, `POST /scan/diff`, `POST /scan/report`, `POST /scan/eu-report`, `POST /scan/compliance/:template` and `POST /scan/compliance-gate` count like `POST /scan`; `POST /scan/bulk`, `POST /queue/scans` and `POST /schedules/:id/trigger` are checked but not counted yet; the check does not reserve the allowance, so requests admitted at the same moment can together pass the cap; `POST /jobs`, `POST /schedules` and GraphQL are not checked yet, see `docs/usage-cap.md`) and a fleet-wide provider-spend cap (`FAULTLINE_PROVIDER_SPEND_CAP`, `503`, see `docs/provider-spend-cap.md`). The spend ledger records every managed scan and every `/critique` call whether or not the gate is on.

**Alert threshold**: The server emits an internal alert when a key reaches 80% of its limit. Rate limit headers are present on every scan response for proactive checking.

**Custom limits**: Admins can set per-key overrides via `setCustomLimit` (internal store API, not exposed over HTTP currently).

---

## 8. Providers

The `provider` field in scan requests is optional. If omitted, the server picks the first available provider in priority order.

**Available providers**:

| ID | Model | Notes |
|----|-------|-------|
| `gemini` | Gemini 2.5 Flash (default) | Primary. Best speed/accuracy balance. Supports Google Search grounding. |
| `openai` | GPT-4o | Requires `OPENAI_API_KEY` on server |
| `claude` | Claude Sonnet 4.6 | Requires `ANTHROPIC_API_KEY` on server |
| `perplexity` | Perplexity API | Search-native verification. Requires `PERPLEXITY_API_KEY` |
| `mock` | Deterministic stub | Returns predictable test data. Safe for CI/testing. Never makes real LLM calls. |

**Check which providers are live before calling**:

```http
GET /health
```

```json
{
  "providers": {
    "gemini": true,
    "openai": false,
    "claude": true,
    "perplexity": false
  }
}
```

**Provider choice is Enterprise only**: below Enterprise, a `provider` you name (on the body, the query string, a form field, a saved template, or `pipelineConfig.extractionProvider` / `verificationProvider`) is replaced by `gemini` before the scan runs. `mock` is always allowed. The hosted MCP route and a triggered schedule follow the same rule, and a `provider` that filters stored rows (`GET /costs`, `GET /scans/search`) is left as sent. This keeps a scan's text with the providers the privacy page names for your plan.

**No failover**: a scan runs on its provider, `gemini` unless an Enterprise caller names another, and is never retried on another provider. The same default applies on `POST /scan/bulk`, `POST /scan/diff`, `POST /scan/template/:id` (after the template's own provider) and `POST /critique`. A circuit breaker trips after 5 consecutive failures of a provider and holds it for 5 minutes. When the provider fails or is held:

- `POST /scan` (and the hosted MCP route, which calls it): `503` while held, `502 extraction_failed` with a reason when extraction fails (`422` or `503` when the text itself is not taken), otherwise `500`.
- `POST /scan/deep`: the same, with the error message on a `500`.
- `POST /scan/batch`: `200`, with the failure in that text's entry of the `errors` array.

A `pipelineConfig` scan names its providers and does not use the breaker.

**For testing/development**: Always pass `"provider": "mock"`. It returns a valid scan result instantly without consuming quota or making external calls.

---

## 9. Webhooks

Subscribe to events emitted by the scan pipeline.

### Supported events

| Event | Fires when |
|-------|-----------|
| `scan.complete` | A scan finishes successfully |
| `scan.failed` | A scan errors out |
| `claim.verdict_changed` | A recurring scan changes verdict on a known claim |
| `compliance.deadline_approaching` | A compliance deadline is near |

### Register a webhook

```http
POST /webhooks
x-api-key: {admin-key}
Content-Type: application/json

{
  "url": "https://your-app.com/webhooks/faultline",
  "events": ["scan.complete", "scan.failed"],
  "secret": "your_signing_secret",
  "maxAttempts": 3,
  "retryDelayMs": 1000
}
```

### Who receives an event

A webhook receives only its owner's events. The owner is the API key that registered it (and, behind faultline-web's server key, the `x-faultline-user-ref` user sent with the registration). At send time, an event goes to a webhook when the scan's key and the webhook's key are in the same tenant (tenancy is read when the event fires, not when the webhook was registered), or when they are the same key and user. Nothing else matches:

- a webhook registered by a key that has since been deleted, disabled or expired receives nothing, and a deleted, disabled or expired key's scans send nothing;
- ownership is checked again before every retry;
- two keys outside any tenant do not share webhooks;
- the server key without a user ref receives nothing;
- `claim.verdict_changed` comes from the claim index shared by every caller, so it has no single owner and is sent to no webhook;
- `compliance.deadline_approaching` carries only the fixed regulatory calendar and goes to every subscriber.

### Webhook payload shape

```json
{
  "event": "scan.complete",
  "timestamp": "2026-03-24T10:00:00.000Z",
  "data": { /* ScanResult */ }
}
```

**A Gemini-grounded result is never sent to a webhook, the owner's included.** Google's grounding terms let Grounded Results be shown only to the end user who submitted the prompt. For such a scan `data` is a minimal event; read the result itself from the scan response:

```json
{
  "scanId": null,
  "status": "complete",
  "grounded": true,
  "claimCount": 3,
  "checkedCount": 3,
  "note": "Gemini grounded results are shown only to the user who ran the scan; read them from the scan response."
}
```

`scanId` is null where the scan has no stored id (`POST /scan` returns none). A scheduled job's `webhookUrl` gets the same minimal shape, with `jobId`.

### Signature verification

If `secret` is configured, each delivery includes an HMAC-SHA256 signature:

```
X-Faultline-Signature: sha256=abc123...
```

Verify in your handler:

```typescript
import { createHmac } from 'crypto';

function verifySignature(body: string, signature: string, secret: string): boolean {
  const expected = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
  return expected === signature;
}
```

### Delivery guarantees

- Retries: up to `maxAttempts` (default 3), with `retryDelayMs` (default 500ms) between
- Circuit breaker: trips after 5 failures per webhook URL; 5-minute cooldown
- Rate limit: 60 events/min per webhook (server-side, configurable)

**Check delivery history**: `GET /webhooks/deliveries` (admin)

---

## 10. GraphQL API

> **Switched off since 2026-10-14.** Every request to `/graphql` answers `404` until a scoped authorization fix passes review (see CHANGELOG). Use the REST endpoints.

A GraphQL endpoint is available as an alternative to REST for clients that prefer it.

**Endpoint**: `POST /graphql`

Every request needs `x-api-key`, whatever its method or query string. A key reads only its own `scans` and `usage`; `keys`, `audit`, `createKey`, `deleteKey`, `scan` and `scanBatch` need an admin key (GraphQL scans skip the REST rate limit and provider spend cap, so they are not open to plan keys).
**Auth**: `x-api-key` header (same as REST)

**Schema overview**:

```graphql
type Query {
  scan(text: String!, provider: String): ScanResult
  scans(keyId: String, limit: Int): [ScanResult!]!
  keys: [Key!]!
  usage(keyId: String!): [UsageDay!]!
  audit(limit: Int): [AuditEntry!]!
}

type Mutation {
  createKey(name: String!, permissions: [String!]): Key!
  deleteKey(id: String!): Boolean!
  scanBatch(texts: [String!]!, provider: String): [ScanResult!]!
}

type ScanResult {
  id: String!
  input: String!
  provider: String!
  claims: [Claim!]!
  overallRisk: String!
  scannedAt: String!
}

type Claim {
  id: String!
  text: String!
  type: String!
  importance: Int!
}
```

**Example query**:

```graphql
query VerifyClaim($text: String!) {
  scan(text: $text, provider: "gemini") {
    id
    overallRisk
    claims {
      id
      text
      type
      importance
    }
  }
}
```

---

## 11. Other Endpoints Reference

These are available if your UI needs them.

| Endpoint | Auth | Returns |
|----------|------|---------|
| `GET /health` | None | Server + provider status |
| `GET /health/deep` | None | Full subsystem health |
| `GET /status.json` | None | Machine-readable uptime, incidents, stats |
| `GET /metrics` | Admin | Prometheus-format metrics (admin key only) |
| `GET /dashboard` | Admin | Scan counts, risk distribution, provider status |
| `GET /usage` | API key | Per-day scan counts for your key, and `quota` (monthly scan cap position). A metered key also gets `claims` `{period, cap, used, reserved, remaining, byVerdict: {supported, contradicted, mixed}}`, its claim-meter position this month (UTC; `cap` and `remaining` are `null` while no `claimCap` is set). Admin keys also get `providerBudget` (the fleet provider-spend position), `claimMeter` (`enabled`, fleet claim totals for the month, `ledgerWriteFailures`, `refusedIdentifiers`), `usageRecords` `{ledgerId, lastSeq, rowsThisPeriod}` and `customerKeys` (`"open"` or `"closed"`: whether a non-admin key would be issued now; no key is minted) |
| `GET /admin/usage-records` | Scope `usage:read` | The usage record after a `seq`, for billing sync. See §1 The usage record |
| `GET /admin/cost-summary` | Admin | Provider cost and claim counts by key class over a window. See §1 Weekly cost by key class |
| `POST /critique` | API key | Critique plus improved prompt for failed claims. Makes a paid LLM call, so it is rate limited and covered by the provider-spend cap and ledger. `provider` must be one of the `/scan` providers (unknown name: `400`). See `docs/provider-spend-cap.md` |
| `GET /claims` | API key | Your own claim database (searchable, filterable); Gemini-grounded verdicts are not stored |
| `GET /claims/trending` | API key | Trending + emerging claims, your own |
| `GET /claims/stats` | API key | Accuracy rate, verdict distribution, your own claims |
| `GET /claims/:id/attribution`, `GET /claims/:id/explain` | API key | One claim's sources, verdict history and reasoning |
| `GET /scans/timeline` | API key | Re-scan history for a given text, from your key's scans only (admin: all keys) |
| `GET /scans/search` | API key | Full-text search over your key's scan history (admin: all keys). `tenantId` narrows, never widens |
| `GET /scan/:id/graph` | API key | Mermaid claim graph for one of your key's scans (admin: any) |
| `GET /providers/health` | API key | Circuit breaker state + error rates per provider |
| `GET /templates` | API key | List saved scan templates |
| `POST /templates` | API key | Create a scan template |
| `GET /templates/compliance` | None | Built-in compliance templates (HIPAA, SOX, FERPA, Gov) |

**Fields that are fixed values and will be removed in 0.14.0.** They do not say how sure a verdict is, and nobody measured them:

- `complianceReport.claimMappings[].confidenceScore` and `confidence`: one value per legal category and verdict (0.95, 0.9, 0.85, 0.7, 0.6, 0.3). An ordinary supported claim has 0.3.
- `complianceReport.confidenceDistribution`: counts of those values.
- `confidence` in the SARIF of a scan.
- `POST /weakest`: `confidenceScore`, `fragilityScore`, `strengthScore`, `argumentStrength`, and the figures in `summary`. The order of `rankedClaims` stays.

**EU AI Act compliance endpoints** (N-159–N-175):

| Endpoint | Auth | Returns |
|----------|------|---------|
| `POST /scan/compliance-gate` | API key | Scan a text and sort what was found by EU AI Act article. `200` no stop rule met, `422` one is met. Read `reading` and `hints` of each article; `status`, `complianceScore` and `annexIIIChecklist` are the old fields and will be removed in 0.14.0 |
| `GET /scan/:id/compliance` | API key | The same for a stored scan (supports `?threshold=N&strict=true`) |
| `POST /scan/compliance-diff` | API key | Compare two scans by article; trend (improved/regressed/unchanged) |
| `GET /scan/:id/compliance/badge` | API key | A small image: `not assessed` or `see report`. No score since 0.13.1 |
| `GET /compliance/history` | API key | History of the word checks (filter by `?project=&since=&limit=`) |
| `GET /compliance/trend` | API key | Direction of the old score (`up`/`down`/`stable`) for a project |
| `GET /compliance/deadlines` | None | Upcoming EU AI Act, GDPR, NIST enforcement dates |

**GDPR endpoints** (N-178):

| Endpoint | Auth | Returns |
|----------|------|---------|
| `GET /tenants/:id/export` | Admin | GDPR Art. 15 data export (ZIP) |
| `DELETE /tenants/:id/data` | Admin | GDPR Art. 17 erasure confirmation |

**npm download metrics** (N-185):

| Endpoint | Auth | Returns |
|----------|------|---------|
| `GET /npm/downloads` | None | Download overview across all tracked packages |
| `GET /npm/downloads/:package` | None | Daily download counts for a specific package |
| `GET /npm/trend/:package` | None | Weekly download trend (up/down/stable) |
| `POST /npm/poll` | Admin | Trigger an immediate npm download poll |

---

## 12. CORS & Security

**Allowed origins**: `https://*.nxtg.ai` and `http://localhost:*`
**Allowed methods**: `GET POST PUT DELETE OPTIONS`
**Allowed headers**: `Content-Type` `x-api-key` `Authorization` `Accept-Language`
**Credentials**: `true`

Server-to-server calls (no `Origin` header) are always allowed.

**If your frontend is hosted outside `*.nxtg.ai`** during development, use `localhost`. For staging/production, the domain must be under `nxtg.ai` or request a CORS allowlist update.

**File uploads**: Max 10 MB per request.

**Key security**: API keys are never returned after creation. If lost, rotate the key (`POST /keys/:id/rotate`) — the old key remains valid for 24 hours (grace period) so you can migrate without downtime. If the key may have leaked, use `POST /keys/:id/rotate-now` instead: no grace period, the old key answers `401` from the next request.

`/mcp` has its own Origin rule, not the one above: see §13.

---

## 13. Hosted MCP

`POST /mcp` is a remote MCP server on the API. An MCP client connects to it with a Faultline API key and nothing to install. It exposes one tool, `verify_claims`, the same tool as the stdio server in `packages/mcp`: same name, input schema, descriptions and output. Each claim's `verdict` is the API's status word upper-cased: `SUPPORTED`, `CONTRADICTED`, `MIXED`, `UNVERIFIED` (until this change `VERIFIED`, `REFUTED`, `UNSUPPORTED`). A not-checkable claim (`unverified` with `notCheckable`) reads `UNVERIFIED` with `unchecked_reason: "not_verifiable"` and is no verdict. A provider failure, `skipped` or a claim never checked reads `UNCHECKED` with its `unchecked_reason`; `UNCHECKED` is not a verdict. `faultline guard` uses the same words; its `--fail-on` takes `contradicted` or `unverified`, with `refuted` and `unsupported` kept as aliases. Both are built from one definition (`buildServer` in `packages/mcp/src/server.ts`), and a test checks that the two `tools/list` answers are equal.

It is available on `https://faultline-api.fly.dev/mcp` once the API is deployed from a commit that has it (`GET /health` reports the deployed `commit`).

### Client configuration

Claude Code:

```bash
claude mcp add --transport http faultline https://faultline-api.fly.dev/mcp --header "x-api-key: YOUR_FAULTLINE_API_KEY"
```

Any client that takes a JSON server list (Cursor, Claude Code `.mcp.json`, and others; the exact key names vary by client):

```json
{
  "mcpServers": {
    "faultline": {
      "type": "http",
      "url": "https://faultline-api.fly.dev/mcp",
      "headers": { "x-api-key": "YOUR_FAULTLINE_API_KEY" }
    }
  }
}
```

The raw protocol, for a quick check:

```bash
curl -s https://faultline-api.fly.dev/mcp \
  -H "x-api-key: $FAULTLINE_API_KEY" \
  -H "content-type: application/json" \
  -H "accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"verify_claims","arguments":{"text":"The Eiffel Tower is in Paris."}}}'
```

### Transport

- Streamable HTTP, **stateless**: each POST is handled by a new server and transport. There is no session id (`Mcp-Session-Id` is never issued) and responses are JSON, not an SSE stream. A client may send `initialize` first, as clients do, but no call depends on it.
- `POST` needs `content-type: application/json` and `accept: application/json, text/event-stream` (406 without it).
- `GET /mcp` and `DELETE /mcp` answer `405` with `Allow: POST`: there is no stream to open and no session to end.
- The body limit is the same as `POST /scan`'s.

### What a tool call costs, and which gates apply

A `verify_claims` call runs the scan through this API's own `POST /scan`, in-process, with **your** `x-api-key` and nothing else (no `x-user-tier`, no forwarded headers). So it is a `POST /scan` in every respect: the per-key burst limit (429), the monthly scan quota (402), the fleet provider spend cap (503), the claim meter and claim cap (402 `claim_cap_reached`), the zero-source rule, the result's `overallRisk` and its `billing` field, the scan history and the usage record. A call is counted and billed exactly as the same `POST /scan` would be. `max_claims` is passed as `POST /scan` `maxClaims`, the scan's verify limit: only that many claims are verified and billed, and each of them is in the reply, so what is billed is what you are shown. A `max_claims` above 1000 (`POST /scan`'s maximum) is sent as 1000, so it runs as a normal plan-limited scan; the `faultline-mcp` bin on the hosted API does the same. A retry of the same call is a new `POST /scan`: it is billed again, unless its result is in the 24-hour cache for your key (never for the default Gemini-grounded provider; §1 When a claim is billed). `initialize` and `tools/list` run no scan and cost nothing.

`provider` is passed to `POST /scan` as given; leave it out to get the server default (`gemini`, grounded). Consensus is not reachable through the tool.

### Results and errors

- A successful call returns the tool's JSON output (the same object in `structuredContent` and as text): `risk_score`, `overall_risk` (the scan's `overallRisk`), `provider`, `grounded`, `mode: "hosted"`, `claims`, `claims_total`, `degraded`, `unchecked_count`, `billing` (the scan's `billing` field, unchanged) and `summary`. The hosted server writes no audit file; `audit_skipped` says so. The API's own scan history records the scan.
- When `POST /scan` refuses the scan (402, 403, 429, 503, a 400 for text over 50,000 characters, and so on), the call returns an MCP tool error (`isError: true`) whose text carries the status and `POST /scan`'s error body, and says that nothing was checked. A refusal is never a verdict.
- A missing or invalid key answers HTTP `401` before any MCP processing, with a JSON-RPC error body `{"jsonrpc":"2.0","error":{"code":-32001,"message":"Unauthorized. Provide a valid x-api-key header."},"id":null}` and no `WWW-Authenticate` header. Other refusals at the door (403 below, 413) also carry a JSON-RPC error body.
- What a key may scan is decided by `POST /scan` with that key. Today `POST /scan` admits any valid key; it does not check the key's `scan` permission.
- The measurement key is refused with `403`: its allowlist (`POST /admin/verify-claims`, `GET /usage`) does not include `/mcp`.

### Origin (DNS rebinding)

A request with no `Origin` header (a server-to-server or desktop client) is allowed. A request with an `Origin` header must name an origin listed in `FAULTLINE_MCP_ALLOWED_ORIGINS` (comma-separated, exact match; **empty by default**), or it gets `403` before the key check. The API's general CORS list (`*.nxtg.ai`, `localhost`) does not apply to `/mcp`. An allowlisted browser origin gets CORS headers for itself and a preflight answer (`OPTIONS /mcp`) that allows `Content-Type`, `Accept`, `x-api-key` and `mcp-protocol-version`.

---

## Appendix — TypeScript SDK Types

Copy-paste ready types for your frontend codebase:

```typescript
export type ClaimType = 'fact' | 'opinion' | 'interpretation';
export type VerdictStatus = 'supported' | 'contradicted' | 'mixed' | 'unverified';
export type RiskLevel = 'low' | 'medium' | 'high' | 'critical';
export type Provider = 'gemini' | 'openai' | 'claude' | 'perplexity' | 'mock';

export interface Claim {
  id: string;
  text: string;
  type: ClaimType;
  importance: number; // 1–5
}

export interface VerificationResult {
  status: VerdictStatus;
  explanation: string;
  sources: Array<{ title: string; uri: string }>;
  searchEntryPoint?: { renderedContent: string }; // Gemini grounded verdicts only; render unaltered
  webSearchQueries?: string[];
  provenance?: { provider: string; model: string; verifiedAt: string; retriever?: string; retrievedAt?: string };
}

export interface ScanResult {
  claims: Claim[];
  verifications: Record<string, VerificationResult>;
  overallRisk: RiskLevel;
  provider: string;
}

export interface ScanRequest {
  text: string;
  provider?: Provider;
}

export interface BatchScanRequest {
  texts: string[];
  provider?: Provider;
}

export interface BatchScanResult {
  total: number;
  succeeded: number;
  failed: number;
  results: Array<ScanResult | null>;
  errors: Array<{ index: number; error: string }>;
}

export interface ApiError {
  error: string;
  code: string;
}

// SSE stream event types
export type StreamEvent =
  | { type: 'start'; claimCount: number; provider: string }
  | { type: 'claim_verified'; index: number; claim: Claim; verdict: VerificationResult }
  | { type: 'complete'; overallRisk: RiskLevel; claimCount: number }
  | { type: 'error'; message: string };
```
