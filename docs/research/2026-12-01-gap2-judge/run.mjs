// Gap-2 study runner (AMENDMENT-A1.md): judge-only, POST /admin/verify-claims, one run per claim.
// Usage: node run.mjs <gold.jsonl> <api base> <arm label> <out.jsonl>
// Key: FAULTLINE_MEASUREMENT_KEY env (never printed). Paced: batches of 10 claims, 30 s apart (20 judge calls a minute).
import { readFileSync, appendFileSync, existsSync } from 'node:fs';
const [gold, api, arm, out] = process.argv.slice(2);
const key = process.env.FAULTLINE_MEASUREMENT_KEY;
if (!gold || !api || !arm || !out || !key) { console.error('usage: node run.mjs <gold> <api> <arm> <out> (FAULTLINE_MEASUREMENT_KEY set)'); process.exit(2); }
const items = readFileSync(gold, 'utf8').trim().split('\n').map((l, i) => ({ id: String(i), ...JSON.parse(l) }));
const done = new Set(existsSync(out) ? readFileSync(out, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l).id) : []);
const todo = items.filter((it) => !done.has(it.id));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let b = 0; b < todo.length; b += 10) {
  const batch = todo.slice(b, b + 10);
  const res = await fetch(`${api.replace(/\/+$/, '')}/admin/verify-claims`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key },
    body: JSON.stringify({ provider: 'gemini', grounding: 'parallel', claims: batch.map((it) => ({ id: it.id, text: it.claim })) }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) { console.error(`batch ${b}: HTTP ${res.status} ${JSON.stringify(body).slice(0, 200)}`); process.exit(1); }
  const byId = new Map((body.results ?? []).map((r) => [String(r.id), r]));
  for (const it of batch) {
    const r = byId.get(it.id) ?? {};
    appendFileSync(out, JSON.stringify({ id: it.id, srcIndex: it.srcIndex, arm, gold: it.label, status: r.status ?? null,
      apiError: r.apiError === true, apiErrorReason: r.apiErrorReason ?? null, judgeModel: r.judgeModel ?? null,
      sources: Array.isArray(r.sources) ? r.sources.length : null, ts: new Date().toISOString() }) + '\n');
  }
  console.log(`${arm}: ${Math.min(b + 10, todo.length)}/${todo.length}`);
  if (b + 10 < todo.length) await sleep(30000);
}
