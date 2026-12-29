/**
 * Prints "<findings> <critical> <high> <one|many>" for the JSON of a scan, a folder or templates.
 * Findings: what the rules found and every checked claim that is not supported. High: rule findings
 * of high severity and contradicted claims, as `--fail-on high` counts them.
 * Exit 1 for a file that is no scan: a result nobody can read is not "0 findings".
 */
import { readFileSync } from 'node:fs';

const data = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const scans = data.verifications ? [data] : (data.results ?? []).map((r) => r.result ?? r.scan ?? r).filter((r) => r?.verifications);
if (scans.length === 0) {
  console.error('no scan in the file');
  process.exit(1);
}
const count = { all: 0, critical: 0, high: 0 };
for (const scan of scans) {
  const rules = scan.ruleFindings ?? [];
  const claims = Object.values(scan.verifications);
  count.all += rules.length + claims.filter((v) => v.status !== 'supported').length;
  count.critical += rules.filter((f) => f.severity === 'critical').length;
  count.high += rules.filter((f) => f.severity === 'high').length + claims.filter((v) => v.status === 'contradicted').length;
}
console.log(count.all, count.critical, count.high, data.verifications ? 'one' : 'many');
