import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { replayCase } from './scenarios/replay.mjs';
import cases from './fixtures/replay/cases.json' with { type: 'json' };

const root = fileURLToPath(new URL('../', import.meta.url));
const date = Date.parse('2026-11-30T00:00:00Z');
const margins = { primary: { usedPercent: 20 }, secondary: { usedPercent: 10 } };
const json = (path, object) => writeFileSync(path, JSON.stringify(object) + '\n');
const task = { title: '実装する', acceptance: '動作が確認できる' };
const stages = ['plan', 'prereview', 'execute', 'review', 'acceptance'];
const approval = { gate: 'plan', tasks: '実装', action: '確認を行う', limits: '1回', stopWhen: '失敗時',
  scripts: [], files: [], effect: 'read', costCheck: '', grants: { network: false, paths: [] } };

function fixture(t) {
  const parent = join(root, 'agent-docs');
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, 'replay-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 2 }));
  const executor = join(dir, 'executor');
  mkdirSync(executor);
  for (const name of ['src', 'package.json']) cpSync(join(root, name), join(executor, name), { recursive: true });
  cpSync(new URL('./scenarios/executor.config.json', import.meta.url), join(executor, 'workflow.config.json'));
  return { dir, executor };
}

function materialize(folder, fixture, { wrongStage = false, noBefore = false } = {}) {
  const { id, kind = 'request', final, steps } = fixture;
  const events = [];
  let now = date;
  const event = (type, detail) => events.push({ time: new Date(now).toISOString(), type, detail });
  mkdirSync(folder);
  let attempts = 0;
  event('created', '検証用');
  event('preflight', { ok: true });
  for (const [stage, outcome, status] of steps) {
    if (stage === 'limited') {
      const rateLimits = { primary: { usedPercent: 93, resetsAt: date / 1000 + 60 },
        secondary: { usedPercent: 10, resetsAt: date / 1000 + 3600 } };
      event('assignment_selected', { stage: 'plan', normal: { cli: 'codex', model: 'gpt-6.2-sol', effort: 'medium', rateLimits },
        fallback: null, selected: null });
      event('limited', { rateLimits });
      now += 120_000;
      continue;
    }
    if (!stages.includes(stage)) {
      event(stage, outcome);
      continue;
    }
    attempts++;
    const dir = join(folder, 'attempt-' + String(attempts).padStart(4, '0'));
    mkdirSync(dir);
    event('started', { attempt: attempts, stage: wrongStage && attempts === 2 ? 'review' : stage });
    const result = { outcome, cause: '', returnTo: outcome === 'revise' ? 'execute' : 'none',
      summary: '工程の記録', question: outcome === 'question' ? '挨拶の文言は？' : '', tasks: [],
      report: { scope: '検証対象', verification: '確認した', remaining: 'なし', decisions: [] } };
    if (stage === 'plan' && outcome === 'ok') {
      result.tasks = [task];
      result.decisions = { requirements: '要件', granularity: '1件', architecture: '標準機能' };
    }
    if (stage === 'prereview') {
      Object.assign(result, { change: 'demo', tasks: [task], retainedApprovals: [], retainedDeferredApprovals: [],
        decisions: { selection: '指定あり', applicability: '確認', updates: 'なし', granularity: '1件' },
        readiness: [{ task: task.title, check: '要件', source: '仕様', evidence: '確認', result: 'ok' }],
        approvals: [approval, { ...approval, action: '追加の確認' }] });
      event('approval_proposed', { items: [{ id: 'A1' }, { id: 'A2' }] });
    }
    json(join(dir, 'result.json'), result);
    json(join(dir, 'metrics.json'), { attempt: attempts, stage, outcome, status,
      ...(noBefore && attempts === 1 ? {} : { beforeLimits: margins }), afterLimits: margins, sessionId: 'sample-session' });
    event(status === 'completed' ? 'completed' : 'finished', result);
    now += 100;
  }
  writeFileSync(join(folder, 'events.jsonl'), events.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  json(join(folder, 'state.json'), { id, kind, requirement: kind === 'change' ? 'OpenSpec change: demo' : '挨拶を作る',
    attempts, ...final, ...(kind === 'change' ? { change: 'demo', candidates: [{ name: 'demo' }] } : {}) });
}

function digest(folder) {
  const hash = createHash('sha256');
  for (const name of readdirSync(folder, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name)).sort()) {
    hash.update(name);
    hash.update(readFileSync(name));
  }
  return hash.digest('hex');
}

test('合成した質問・回復待ち・承認と保留・手戻り上限を再生する', async t => {
  const { dir, executor } = fixture(t);
  for (const [name, source] of Object.entries(cases)) {
    const recorded = join(dir, name);
    const work = join(dir, name + '-work');
    materialize(recorded, source);
    const before = digest(recorded);
    const result = await replayCase(recorded, work, executor);
    assert.equal(result.outcome, 'matched', name + ' ' + JSON.stringify(result));
    if (name === 'wait') assert.deepEqual(result.waits, [{ attempt: 1, recordedMs: 120000, replayedMs: 120000 }]);
    if (name === 'approval') {
      const saved = JSON.parse(readFileSync(join(work, 'data', source.id, 'state.json'), 'utf8'));
      assert.deepEqual(saved.approval.items.map(item => item.id), ['A1']);
      assert.deepEqual(saved.approval.returned.filter(item => item.deferredAt).map(item => item.id), ['A2']);
    }
    assert.equal(digest(recorded), before);
  }
});

test('工程の食い違いは最初の試行で止め、利用枠の欠落とは区別する', async t => {
  const { dir, executor } = fixture(t);
  const wrong = join(dir, 'wrong');
  const missing = join(dir, 'missing');
  materialize(wrong, cases.question, { wrongStage: true });
  materialize(missing, cases.question, { noBefore: true });
  assert.deepEqual(await replayCase(wrong, join(dir, 'w1'), executor),
    { outcome: 'different', field: '工程', expected: 'review', actual: 'plan', attempt: 2, waits: [] });
  assert.deepEqual(await replayCase(missing, join(dir, 'w2'), executor),
    { outcome: 'unreplayable', reason: '試行前の利用枠が記録されていない', attempt: 1, waits: [] });
});
