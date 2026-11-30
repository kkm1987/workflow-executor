import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compareReports, fingerprint, medians, saveReport } from './scenarios/report.mjs';

test('報告を保存し、同じ指紋の前回と中央値を比較する', t => {
  const parent = fileURLToPath(new URL('../agent-docs/', import.meta.url));
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, 'scenario-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'home', 'rules'), { recursive: true });
  mkdirSync(join(dir, 'home', 'auth.json'));
  writeFileSync(join(dir, 'home', 'config.toml'), 'シナリオ用の設定');
  writeFileSync(join(dir, 'home', 'rules', 'policy.rules'), 'シナリオ用の規則');
  const input = { home: join(dir, 'home'), codexVersion: 'test', models: { execute: { model: 'test', effort: 'low' } } };
  const environment = fingerprint(input);
  assert.match(environment.hashes['config.toml'], /^[a-f0-9]{64}$/);
  assert.deepEqual(Object.keys(environment.hashes.rules), ['policy.rules']);
  assert.ok(!JSON.stringify(environment).includes('シナリオ用の設定'));
  const draft = { name: 's1-basic', fingerprint: environment, runs: [
    { outcome: 'passed', metrics: { attempts: 4, waits: 1, inputTokens: 80 } },
    { outcome: 'passed', metrics: { attempts: 6, waits: 1, inputTokens: 120 } },
  ] };
  const first = saveReport(dir, draft);
  assert.equal(first.report.comparison.status, 'no-previous');
  assert.deepEqual(medians(draft.runs), { attempts: 5, waits: 1, inputTokens: 100 });
  const next = saveReport(dir, { ...draft, runs: [
    { outcome: 'cutoff', cutoff: { reason: 'budget-exceeded', synthetic: true }, metrics: { attempts: 7, waits: 2, inputTokens: 131 } },
  ] });
  assert.deepEqual(next.report.comparison.differences.map(({ key, worse }) => [key, worse]),
    [['attempts', false], ['waits', true], ['inputTokens', true]]);
  assert.match(readFileSync(next.path.replace(/\.json$/, '.md'), 'utf8'), /打ち切り.*合成値/);
  writeFileSync(join(dir, 'home', 'rules', 'policy.rules'), '規則を変更');
  assert.equal(compareReports({ ...next.report, fingerprint: fingerprint(input) }, first.report).status, 'incomparable');
});
