# The billing event

This is the one rule for when a Faultline claim is billed. The API's claim meter and the web app's Pro meter both follow it, and their design notes link here rather than restating it. Decided 2026-11-30; rule 3 revised the same day (no replay window before the first paying API-key customer).

## The rule

1. **A claim is billed once, when its verdict is durably recorded.** A claim is billable when it gets a supported, contradicted or mixed verdict with at least one source a reader can open (the existing billable rule, `docs/INTEGRATION.md`, "Which claims were billed, and why not"). Its usage row is written to the claim ledger before the verdict is served anywhere: a response, a stream event, a job result, a webhook, or the claim index.
2. **Billing does not depend on delivery.** A verdict that was recorded is billed whether or not the caller's connection received it. Plain HTTP cannot prove delivery, so delivery is never the trigger.
3. **A repeated request is a new verification and is billed again.** A retry, a dropped stream that is started again, or the same text sent again is verified again and its billable claims are billed again. One exception: the same key repeating the same `POST /scan` or `POST /scan/deep` request while its result is still in the 24-hour scan cache gets the cached result and is not billed again. A recorded verdict is never voided because it was not fetched, with one exception for deep scans (below). (A replay window was considered and is deferred until the first paying API-key customer.)
4. **If the usage row cannot be written, the verdict is not served and the request is not charged.** The API answers `503 {"error":"ledger_unavailable"}` and releases the request's reserved claims. An unbilled verdict is never served, because it would break the hard monthly claim cap.
5. **A new payer means a new key.** A key's payer is set once. Moving billing to another customer is done by issuing a new key and retiring the old one; an in-place change of a key's payer is refused. Work already accepted on a key is billed to that key's payer.

## What follows from it

- Usage is written before anything is shown, on every path that verifies a claim.
- A retry or a reconnect is billed again; a `POST /scan` or `POST /scan/deep` cache hit within 24 hours is not. A deep scan (`/scan/full`) keeps its result for one hour after you first fetched it whole, and for 24 hours after its end if you have not.
- Voids are for verdicts that were never recorded (a failed provider call), not for verdicts a caller did not read. **Deep scans are the one exception, in the caller's favour:** a claim of a deep scan whose verdict was never shown to its owner is voided when the result ends, after its 24 hours or by a restart. Nobody has to ask for it. A claim that was shown (in progress or in the result) stays billed. Queued scans and archives have no such exception: they are billed when they run.
- What is billable, the price and the monthly cap do not change.

## Where it is stated to customers

- `docs/INTEGRATION.md`, in the claim cap and billing sections.
- The pricing page at https://faultline.nxtg.ai/pricing, if it describes repeats.
