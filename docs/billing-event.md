# The billing event

This is the one rule for when a Faultline claim is billed. The API's claim meter and the web app's Pro meter both follow it, and their design notes link here rather than restating it. Decided 2026-11-30.

## The rule

1. **A claim is billed once, when its verdict is durably recorded.** A claim is billable when it gets a supported, contradicted or mixed verdict with at least one source a reader can open (the existing billable rule, `docs/INTEGRATION.md`, "Which claims were billed, and why not"). Its usage row is written to the claim ledger before the verdict is served anywhere: a response, a stream event, a job result, a webhook, or the claim index.
2. **Billing does not depend on delivery.** A verdict that was recorded is billed whether or not the caller's connection received it. Plain HTTP cannot prove delivery, so delivery is never the trigger.
3. **The same key may fetch a recorded result again, unbilled, for 7 days.** A repeat of the same request (same key, same input) within 7 days returns the recorded verdicts and writes no new usage row. This covers a dropped stream, a retried request and a full-scan job polled late. After 7 days the result may be discarded; a recorded verdict is never voided because it was not fetched.
4. **If the usage row cannot be written, the verdict is not served and the request is not charged.** The API answers `503 {"error":"ledger_unavailable"}` and releases the request's reserved claims. An unbilled verdict is never served, because it would break the hard monthly claim cap.
5. **A new payer means a new key.** A key's payer is set once. Moving billing to another customer is done by issuing a new key and retiring the old one; an in-place change of a key's payer is refused. Work already accepted on a key is billed to that key's payer.

## What follows from it

- Usage is written before anything is shown, on every path that verifies a claim.
- A retry, a reconnect or a late poll inside the replay window costs nothing more.
- Voids are for verdicts that were never recorded (a failed provider call, a lost job), not for verdicts a caller did not read.
- What is billable, the price and the monthly cap do not change.

## Where it is stated to customers

- `docs/INTEGRATION.md`, in the claim cap and billing sections.
- The pricing page at https://faultline.nxtg.ai/pricing, one line on the replay window.
