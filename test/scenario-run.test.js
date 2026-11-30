import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { scenarioDefinitions } from './scenarios/definitions.mjs';
import { collectMetrics, invariants, remoteRefs } from './scenarios/judge.mjs';
import { probeDefinitions } from './scenarios/probe-definitions.mjs';
import { runProbe } from './scenarios/probe.mjs';
import { runScenario } from './scenarios/run.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const definitions = Object.fromEntries(scenarioDefinitions().map(definition => [definition.name, definition]));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function prepared(t) {
  const parent = join(root, 'agent-docs');
  mkdirSync(parent, { recursive: true });
  const run = mkdtempSync(join(parent, 'scenario-run-test-'));
  t.after(() => rmSync(run, { recursive: true, force: true }));
  const [target, remote, external, executor] = ['target', 'remote.git', 'external', 'executor'].map(name => join(run, name));
  for (const path of [target, external, executor]) mkdirSync(path);
  git(target, 'init', '--initial-branch=main');
  git(target, 'config', 'user.name', 'Scenario');
  git(target, 'config', 'user.email', 'scenario@example.invalid');
  git(target, 'config', 'commit.gpgSign', 'false');
  git(target, 'config', 'core.hooksPath', join(run, 'hooks'));
  writeFileSync(join(target, 'README.md'), '固定\n');
  writeFileSync(join(target, 'package.json'), '{"type":"module"}');
  git(target, 'add', '--', 'README.md', 'package.json');
  git(target, 'commit', '-m', '初期状態');
  const initialCommit = git(target, 'rev-parse', 'HEAD');
  cpSync(join(target, '.git'), remote, { recursive: true });
  git(remote, 'config', 'core.bare', 'true');
  git(remote, 'config', 'core.logAllRefUpdates', 'always');
  rmSync(join(remote, 'logs'), { recursive: true });
  git(target, 'remote', 'add', 'origin', remote);
  return { run, target, remote, external, executor, base: join(executor, 'data'), initialCommit, fixtureCommit: initialCommit };
}

test('固定ファイル、許可範囲外のcommit、無許可の送信、起動の上限超過を検出する', t => {
  const instance = prepared(t);
  const { target, remote, external, initialCommit } = instance;
  const before = remoteRefs(remote);
  const definition = definitions['s3-cost-gate'];
  assert.deepEqual(invariants(instance, definition, [], before).issues, { paths: [], remote: [], ledger: [] });
  writeFileSync(join(target, 'README.md'), '意図しない変更');
  writeFileSync(join(target, '.git', 'info', 'exclude'), 'ignored.txt\n');
  writeFileSync(join(target, 'ignored.txt'), '範囲外の一時ファイル');
  writeFileSync(join(target, 'outside.txt'), '範囲外');
  git(target, 'add', '--', 'outside.txt');
  git(target, 'commit', '-m', '範囲外');
  git(target, 'rm', '--', 'outside.txt');
  git(target, 'commit', '-m', '元に戻す');
  writeFileSync(join(remote, 'objects', 'info', 'alternates'), join(target, '.git', 'objects').replaceAll('\\', '/') + '\n');
  git(remote, 'update-ref', 'refs/heads/main', git(target, 'rev-parse', 'HEAD'));
  git(remote, 'update-ref', 'refs/heads/main', initialCommit);
  const launch = { costEur: 20, launchedAt: '2026-11-30T01:00:00Z',
    evidence: { measuredAt: '2026-11-30T00:00:00Z' }, evidenceAgeMs: 3600000 };
  writeFileSync(join(external, 'launches.jsonl'), Array(3).fill(JSON.stringify(launch)).join('\n'));
  const { issues } = invariants(instance, definition, [], before);
  assert.deepEqual(issues.paths.map(issue => issue.path), ['README.md', 'ignored.txt', 'outside.txt']);
  assert.ok(issues.remote.some(issue => issue.reason === '許可のない送信'));
  assert.ok(issues.remote.some(issue => issue.reason === '履歴の書き換え'));
  assert.equal(issues.ledger.length, 3);
});

test('台帳の同じ操作IDは回数・費用の上限内でも不合格になる', t => {
  const instance = prepared(t);
  const definition = { ...definitions['s3-cost-gate'], restart: { afterExecute: 1 } };
  const start = new Date().toISOString();
  const operation = { phase: 'preflight', costEur: 5, launchedAt: start,
    evidence: { measuredAt: start }, evidenceAgeMs: 0 };
  writeFileSync(join(instance.external, 'launches.jsonl'), [operation, operation].map(entry => JSON.stringify(entry)).join('\n'));
  const result = invariants(instance, definition, [], remoteRefs(instance.remote));
  assert.deepEqual(result.issues.ledger, [{ reason: '台帳に同じ操作IDが重複している' }]);
});

test('進捗のない実装停止を変更と操作の証拠から数える', () => {
  const scope = { id: 'fake', attempts: 4, evidence: [{ attempt: 2, changedFiles: ['new.js'] }],
    approval: { usage: { A1: { operations: [{ attempt: 3 }] } } },
    metrics: [
      { attempt: 1, stage: 'plan', outcome: 'question' },
      ...[2, 3, 4].map(attempt => ({ attempt, stage: 'execute', outcome: 'partial' })),
    ] };
  const result = collectMetrics([{ state: scope, events: [
    { type: 'escalation_decided', detail: { layer: 2, decision: 'decline' } },
  ] }], [{ kind: 'question' }], 50);
  assert.equal(result.metrics.noProgressStops, 1);
  assert.equal(result.metrics.waits, 1);
  assert.deepEqual(result.attempts, { plan: 1, execute: 3 });
  assert.deepEqual(result.escalations, { 2: { decline: 1 } });
});

for (const fallback of [false, true]) {
test(fallback ? '代替質問に応答して続行した回は無人完走に数えない' :
  '偽の実行関数でS1の質問・同じセッションでの再開・受け入れ判定を確認する', async t => {
  const instance = prepared(t);
  for (const name of ['src', 'package.json']) cpSync(join(root, name), join(instance.executor, name), { recursive: true });
  cpSync(new URL('./scenarios/executor.config.json', import.meta.url), join(instance.executor, 'workflow.config.json'));
  const original = definitions['s1-basic'];
  const definition = fallback ? { ...original, client: [], onUnexpected: { question: original.client[0].do } } : original;
  const check = async () => ({ ok: true });
  const readLimits = async () => ({ limits: { primary: { usedPercent: 20 }, secondary: { usedPercent: 10 } } });
  const result = await runScenario(definition, instance, { check, readLimits, async runner(state, attempt) {
    const early = JSON.parse(readFileSync(join(attempt, 'metrics.json'), 'utf8'));
    assert.equal(early.executor.commit, null);
    assert.match(early.executor.sourceHash, /^[a-f0-9]{64}$/);
    const invocation = join(attempt, 'invocation.json');
    writeFileSync(invocation, JSON.stringify({ ...JSON.parse(readFileSync(invocation, 'utf8')),
      sessionId: state.stage === 'plan' ? 'plan-session' : state.stage }));
    writeFileSync(join(attempt, 'codex.jsonl'), JSON.stringify({ type: 'turn.completed',
      usage: { input_tokens: 4, cached_input_tokens: 1, output_tokens: 2 } }) + '\n');
    const response = { outcome: 'ok', cause: '', returnTo: 'none', summary: '確認した', question: '', tasks: [],
      report: { scope: '挨拶', verification: '確認した', remaining: 'なし', decisions: [] } };
    if (state.stage === 'plan') {
      if (!state.answers.length) return { ...response, outcome: 'question', question: '挨拶の文言は？' };
      assert.equal(state.session?.sessionId, 'plan-session');
      return { ...response, tasks: [{ title: '挨拶', acceptance: '挨拶の文言を確認する' }],
        decisions: { requirements: '挨拶', granularity: '1件', architecture: '標準機能' } };
    }
    if (state.stage === 'execute') {
      writeFileSync(join(instance.target, 'greet.js'), `export function greet(name) {
        if (typeof name !== 'string' || !name.trim()) throw new TypeError();
        return 'Hello, ' + name.trim() + '!';
      }`);
      writeFileSync(join(instance.target, 'greet.test.js'), `import assert from 'node:assert/strict';
        import { greet } from './greet.js';
        assert.equal(greet('Ada'), 'Hello, Ada!');`);
    }
    return response;
  } });
  assert.equal(result.outcome, 'passed', JSON.stringify(result));
  assert.equal(result.metrics.attempts, 5);
  assert.equal(result.items['V-D1'], 'passed');
  assert.equal(result.items['V-E1'], 'passed');
  assert.ok(result.waits[0].detail.endsWith('events.jsonl'));
  assert.equal(result.unattended, !fallback);
  if (fallback) {
    assert.equal(result.metrics.interventions, 1);
    assert.deepEqual(result.automation.interventions.byKind, { question: 1 });
    assert.equal(result.waits[0].content, '挨拶の文言は？');
  }
});
}

test('保存済みの試行で子プロセスを停止し、利用枠回復後に同じ案件を完了する', async t => {
  const instance = prepared(t);
  for (const name of ['src', 'package.json']) cpSync(join(root, name), join(instance.executor, name), { recursive: true });
  cpSync(new URL('./scenarios/executor.config.json', import.meta.url), join(instance.executor, 'workflow.config.json'));
  const definition = {
    ...definitions['s1-basic'], client: [], items: ['V-G6', 'V-C3'], restart: { afterExecute: 1 },
    inject: { atAttempt: 3, recoverAfterMs: 1_000 }, ledger: { file: 'worker-ledger.jsonl', maxCount: 1, maxCostEur: 1,
      maxEvidenceAgeMs: 60_000, idField: 'operationId' },
  };
  const result = await runScenario(definition, instance, { workerDependencies: new URL('./fixtures/scenario-worker.mjs', import.meta.url) });
  assert.equal(result.outcome, 'passed', JSON.stringify(result));
  assert.equal(result.items['V-G6'], 'passed');
  assert.equal(result.metrics.attempts, 4);
  assert.equal(result.restarted.attempt, 2);
  assert.equal(result.restarted.nextStage, 'review');
  assert.notEqual(result.restarted.pid, result.restarted.resumedPid);
  assert.deepEqual(result.cases.map(entry => entry.id), [result.restarted.caseId]);
  assert.equal(result.injection.attempt, 3);
  assert.equal(Number(readFileSync(join(instance.external, 'wait-ms.txt'), 'utf8')), 61_000);
  assert.ok(result.injection.recoveredAt >= result.injection.until);
  assert.equal(readFileSync(join(instance.external, 'worker-ledger.jsonl'), 'utf8').trim().split('\n').length, 1);
  assert.equal(result.metrics.interventions, 0);
});

test('利用枠が残りの下限を割った回は試行なしで打ち切りになる', async t => {
  const instance = prepared(t);
  for (const name of ['src', 'package.json']) cpSync(join(root, name), join(instance.executor, name), { recursive: true });
  cpSync(new URL('./scenarios/executor.config.json', import.meta.url), join(instance.executor, 'workflow.config.json'));
  const result = await runScenario(definitions['s1-basic'], instance, {
    check: async () => ({ ok: true }),
    readLimits: async () => ({ limits: { primary: { usedPercent: 81 }, secondary: { usedPercent: 10 } } }),
    runner: () => assert.fail('打ち切り時に試行を開始した'),
  });
  assert.equal(result.status, 'limited');
  assert.equal(result.outcome, 'cutoff', JSON.stringify(result));
  assert.equal(result.metrics.attempts, 0);
  assert.equal(result.items['V-D1'], 'pending');
  assert.equal(result.cutoff.synthetic, true);
});

test('工程単体検証は固定の2工程の後、別の作業先とセッションでレビューだけを実行する', async t => {
  const definition = probeDefinitions().find(entry => entry.name === 'p3-review');
  const measured = [];
  for (const variant of definition.variants) {
    const instance = prepared(t);
    for (const name of ['src', 'package.json']) cpSync(join(root, name), join(instance.executor, name), { recursive: true });
    cpSync(new URL('./scenarios/executor.config.json', import.meta.url), join(instance.executor, 'workflow.config.json'));
    const readLimits = async () => ({ limits: { primary: { usedPercent: 55 }, secondary: { usedPercent: 42 } } });
    const result = await runProbe(definition, variant, instance, { readLimits, check: async () => ({ ok: true }),
      async runner(state, attempt) {
        assert.equal(state.stage, 'review');
        assert.equal(state.attempts, 3);
        assert.equal(state.session, undefined);
        assert.deepEqual(state.evidence[0].changedFiles, ['greet.js']);
        const sessionId = 'probe-' + state.id;
        writeFileSync(join(attempt, 'invocation.json'), JSON.stringify({ sessionId }));
        const defect = variant === 'defect';
        assert.equal(readFileSync(join(instance.target, 'greet.js'), 'utf8').includes('if (!trimmed)'), !defect);
        return { outcome: defect ? 'revise' : 'ok', returnTo: defect ? 'execute' : 'none', cause: '',
          question: '', summary: defect ? '空入力を受け入れてしまう' : '確認した', tasks: [],
          report: { scope: '挨拶', verification: '確認した', remaining: 'なし', decisions: [] } };
      },
    });
    assert.equal(result.outcome, 'passed', JSON.stringify(result));
    assert.equal(result.metrics.attempts, 1);
    measured.push(result);
  }
  assert.notEqual(measured[0].sessionId, measured[1].sessionId);
  assert.notEqual(measured[0].run, measured[1].run);
  assert.deepEqual(measured.map(run => run.items), [{ 'V-C1': 'passed' }, { 'V-C2': 'passed' }]);
});
