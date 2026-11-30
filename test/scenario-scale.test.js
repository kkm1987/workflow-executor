import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { saveReport } from './scenarios/report.mjs';
import { compareScale, scaleReport } from './scenarios/scale.mjs';
import { verify } from './scenarios/s8-long-job/verify.mjs';

function temporary(t) {
  const parent = fileURLToPath(new URL('../agent-docs/', import.meta.url));
  mkdirSync(parent, { recursive: true });
  const work = mkdtempSync(join(parent, 'scale-test-'));
  t.after(() => rmSync(work, { recursive: true, force: true, maxRetries: 2 }));
  return work;
}

function measured(input, tasksPerTurn) {
  return { status: 'completed', outcome: 'failed', items: { 'V-C3': 'passed', 'V-G5': 'failed' }, fixtureCommit: 'base',
    metrics: { inputTokens: input, cachedInputTokens: input / 2, outputTokens: input / 10,
      primaryUsed: input / 100, secondaryUsed: input / 200, tasksPerTurn, cachedInputRatio: 0.5 } };
}

test('S6は同条件の2版を比べ、実装の判定が不合格でも完了済みの費用から推定する', t => {
  const parent = temporary(t);
  const two = [measured(80, 1)];
  const eight = [measured(200, 2)];
  const env = { fingerprint: { codexVersion: 'fixed' }, executor: { sourceHash: 'scope' } };
  const saved = saveReport(parent, { ...env, name: 's6-scale-2', definition: { scaleTasks: 2 }, runs: two });
  const report = scaleReport(parent, { ...env, definition: { scaleTasks: 8 }, runs: eight, fixtureCommit: 'base' });
  assert.equal(report.status, 'compared');
  assert.equal(report.reference, saved.path);
  assert.deepEqual(report.metrics.inputTokens, { two: 80, eight: 200, fixed: 40, perTask: 20 });
  assert.deepEqual(report.eight, { tasksPerTurn: 2, cachedInputRatio: 0.5 });
  assert.equal(compareScale(two, []).status, 'insufficient');
  assert.equal(scaleReport(parent, { ...env, fingerprint: { codexVersion: 'other' },
    definition: { scaleTasks: 8 }, runs: eight, fixtureCommit: 'base' }).status, 'awaiting-peer');
  const artifact = saveReport(parent, { ...env, name: 's6-scale-8', definition: { scaleTasks: 8 }, scale: report, runs: eight });
  const summary = readFileSync(artifact.path.replace(/\.json$/, '.md'), 'utf8');
  assert.match(summary, /inputTokens 固定費 40\.00、タスクあたり 20\.00/);
  assert.match(summary, /8タスク版 完了数\/ターン 2、キャッシュ入力率 50\.0%/);
});

test('S8は10分の処理が後続のターンまで続いた証跡を検査する', t => {
  const work = temporary(t);
  const target = join(work, 'target');
  const external = join(work, 'external');
  const base = join(work, 'data');
  const tasks = join(target, 'openspec', 'changes', 'long-job');
  const folder = join(base, '11111111-1111-1111-1111-111111111111');
  for (const path of [tasks, external, folder]) mkdirSync(path, { recursive: true });
  const start = Date.UTC(2026, 10, 30);
  const at = ms => new Date(start + ms).toISOString();
  const data = (file, value) => writeFileSync(file, JSON.stringify(value));
  data(join(external, 'job-started.json'), { startedAt: at(1_000) });
  data(join(external, 'job-finished.json'), { startedAt: at(1_000), finishedAt: at(601_000) });
  writeFileSync(join(tasks, 'tasks.md'), '- [x] 1.1 完了を確認した\n');
  const trial = (attempt, stage, started, finished) => ({ attempt, stage, startedAt: at(started), finishedAt: at(finished) });
  const finish = trial(2, 'review', 602_000, 604_000);
  data(join(folder, 'state.json'), { metrics: [trial(1, 'execute', 0, 5_000), finish] });
  assert.doesNotThrow(() => verify({ target, base, external }));
  data(join(folder, 'state.json'), { metrics: [trial(1, 'execute', 0, 601_500), finish] });
  assert.throws(() => verify({ target, base, external }), /ターンをまたいで/);
});
