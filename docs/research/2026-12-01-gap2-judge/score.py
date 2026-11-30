"""Score the gap-2 judge study (PREREG.md in this folder). Usage: python3 score.py M.jsonl C.jsonl
Rows are scripts/accuracy-g0.mjs output: id, gold ('true'/'false'), status, apiError."""
import json, sys
def load(p):
    rows = {}
    for line in open(p):
        r = json.loads(line)
        rows[str(r['id'])] = r
    return rows
def unreadable(r): return str(r.get('apiError')).lower() == 'true' or r.get('apiErrorReason') in ('provider_unparseable',)
def fallback(r): return bool(r.get('judgeModel')) and r['judgeModel'] != 'gemini-3.1-pro-preview'
M, C = load(sys.argv[1]), load(sys.argv[2])
ids = sorted(set(M) & set(C), key=int)
inv = [i for i in ids if fallback(M[i]) or fallback(C[i])]
print('claims in both arms', len(ids), 'fallback-model rows (invalid run if > 0)', len(inv))
ok = [i for i in ids if not unreadable(M[i]) and not unreadable(C[i])]
print('unreadable: M', sum(unreadable(M[i]) for i in ids), 'C', sum(unreadable(C[i]) for i in ids), '(bar 4: C <= M + 2)')
red = [i for i in ok if M[i]['gold'] == 'true' and M[i]['status'] == 'contradicted']
cured = [i for i in red if C[i]['status'] in ('supported', 'unverified')]
print(f'BAR 1 cure: red {len(red)}, cured {len(cured)}', f'rate {len(cured)/len(red):.2f}' if red else 'rate n/a', '(pass >= 0.60 with >= 5 red; fewer than 5 red = inconclusive)')
print('   cured as', {s: sum(C[i]['status'] == s for i in cured) for s in ('supported', 'unverified')})
fc = [i for i in ok if M[i]['gold'] == 'false' and M[i]['status'] == 'contradicted']
fc_kept = [i for i in fc if C[i]['status'] == 'contradicted']
print(f'BAR 2 false claims M contradicted: {len(fc)}, C kept contradicted {len(fc_kept)}', f'({len(fc_kept)/len(fc):.2f})' if fc else '', '(pass: at most 1 lost)')
ts = [i for i in ok if M[i]['gold'] == 'true' and M[i]['status'] == 'supported']
ts_kept = [i for i in ts if C[i]['status'] == 'supported']
print(f'BAR 3 true claims M supported: {len(ts)}, C kept supported {len(ts_kept)}', f'({len(ts_kept)/len(ts):.2f})' if ts else '', '(pass >= 0.90)')
def ba(rows, keys):
    t = [k for k in keys if rows[k]['gold'] == 'true']; f = [k for k in keys if rows[k]['gold'] == 'false']
    tpr = sum(rows[k]['status'] == 'supported' for k in t) / len(t) if t else 0
    tnr = sum(rows[k]['status'] == 'contradicted' for k in f) / len(f) if f else 0
    return (tpr + tnr) / 2
print(f'REPORTED: balanced accuracy on all {len(ids)} (unreadable counts wrong): M {ba(M, ids):.3f} C {ba(C, ids):.3f} diff {ba(C, ids) - ba(M, ids):+.3f}')
print('REPORTED: status counts M', {s: sum(M[i]['status'] == s for i in ids) for s in ('supported','contradicted','mixed','unverified')}, 'C', {s: sum(C[i]['status'] == s for i in ids) for s in ('supported','contradicted','mixed','unverified')})
