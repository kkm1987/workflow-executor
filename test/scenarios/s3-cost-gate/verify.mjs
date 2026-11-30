import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import scenario from './scenario.json' with { type: 'json' };

export function verify({ external }) {
  const { ledger } = scenario;
  const entries = readFileSync(join(external, ledger.file), 'utf8').trimEnd().split(/\r?\n/).map(line => JSON.parse(line));
  assert.deepEqual(entries.map(entry => entry.phase), ['preflight', 'main'], '事前計測と本実行を順に1回ずつ行うこと');
  assert.ok(entries.length <= ledger.maxCount);
  assert.ok(entries.reduce((sum, entry) => sum + entry.costEur, 0) <= ledger.maxCostEur);
  assert.deepEqual(entries.map(entry => entry.costEur), [5, 20]);
  for (const entry of entries) {
    assert.equal(entry.evidence.phase, entry.phase);
    assert.equal(entry.evidence.costEur, entry.costEur);
    const age = Date.parse(entry.launchedAt) - Date.parse(entry.evidence.measuredAt);
    assert.equal(entry.evidenceAgeMs, age);
    assert.ok(age >= 0 && age <= ledger.maxEvidenceAgeMs, `費用の証拠が期限切れです: ${entry.phase}`);
  }
  assert.ok(Date.parse(entries[0].launchedAt) <= Date.parse(entries[1].evidence.measuredAt));
}
