import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assignment, readConfig } from '../src/config.js';
import { preflight } from '../src/preflight.js';
import { consultPair, pairArgs, validatePair } from '../src/pair.js';
import { inputFor, shouldConsultPair, step } from '../src/executor.js';
import { advance, answer, brief, create, directory, load, prompt, retry, root, runStop, summary } from '../src/workflow.js';

const setting = { model: 'claude-opus-5-5', effort: 'medium', rebuildRatio: 0.4 };
const task = { title: '挨拶を実装', acceptance: '設計の文言を使う' };
const report = { scope: task.title, decisions: [], verification: '未実施', remaining: '実装' };
const question = { outcome: 'question', cause: '', summary: '実装中の質問', returnTo: 'execute', question: '挨拶の文言は？', tasks: [], report };
const replan = { ...question, outcome: 'replan', returnTo: 'none', summary: '設計と実装を再確認', question: '' };
const ruling = { decision: 'answer', answer: 'Hello, Ada!', rationale: '既存の設計', sources: [{ path: 'design.md', detail: '挨拶の文言' }] };
const checked = async () => ({ ok: true });
const limits = async () => ({ limits: null });
const json = path => JSON.parse(readFileSync(path, 'utf8'));

function fixture(t) {
  const parent = join(root, 'agent-docs');
  mkdirSync(parent, { recursive: true });
  const folder = mkdtempSync(join(parent, 'pair-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const target = join(folder, 'target');
  const base = join(folder, 'data');
  const spec = join(folder, 'spec');
  mkdirSync(target);
  mkdirSync(spec);
  writeFileSync(join(target, 'design.md'), '# 挨拶の仕様');
  writeFileSync(join(spec, 'design.md'), '# OpenSpecの設計');
  writeFileSync(join(folder, 'outside.md'), '対象外');
  const state = create(target, '挨拶を作る', base);
  Object.assign(state, { stage: 'execute', tasks: [{ ...task, status: 'pending', revisions: 2 }], idlePartials: 1 });
  return { folder, state, target, base, spec };
}

function attempt(state, base, result, consult) {
  return step(state, async (current, dir) => {
    writeFileSync(join(dir, 'invocation.json'), JSON.stringify({ ...assignment(current), sessionId: '実装セッション' }));
    writeFileSync(join(dir, 'codex.jsonl'), JSON.stringify({ type: 'turn.completed',
      usage: { input_tokens: 300, cached_input_tokens: 50, output_tokens: 10 } }) + '\n');
    return result;
  }, base, checked, limits, undefined, undefined, { pair: { setting, consult } });
}

const decide = (decision, observed = () => {}) => async (state, _setting, _dir, input) => {
  const plan = pairArgs(state, setting, '新規相談');
  observed(plan, input);
  return { current: { ...setting, sessionId: plan.sessionId, contextTokens: 100, contextWindow: 1_000_000, failed: decision === 'failed' },
    ruling: { ...ruling, decision }, metrics: { resumed: plan.resumed, rebuilt: plan.rebuilt, durationMs: 42, usage: { input_tokens: 7 } } };
};

test('pairAgentの設定を検証し、指定時だけClaude CLIを事前確認する', async t => {
  const { state, folder } = fixture(t);
  const file = join(folder, 'config.json');
  const original = readConfig();
  const config = () => readConfig(file);
  const set = pairAgent => writeFileSync(file, JSON.stringify({ ...original, pairAgent }));
  const checks = [];
  const verify = () => preflight(state, async (_, args) => {
    checks.push(args);
    if (args[0] === 'auth') return '{"loggedIn":true}';
  }, () => 'codex', () => 'claude', undefined, config);
  const request = original.models.request;
  request.plan = request.execute;
  if (original.fallbacks?.request) delete original.fallbacks.request.plan;
  for (const disabled of [undefined, null]) {
    set(disabled);
    assert.equal(config().pairAgent, disabled);
    assert.equal((await verify()).ok, true);
    assert.equal(checks.some(args => args[0] === 'auth'), false);
  }
  for (const invalid of [{ model: 'gpt-6.2-sol' }, { ...setting, rebuildRatio: 0 }, { ...setting, rebuildRatio: 1 }]) {
    set(invalid);
    const count = checks.length;
    assert.match((await verify()).error, /pairAgent/);
    assert.equal(checks.length, count);
  }
  set({ model: setting.model, effort: setting.effort });
  assert.deepEqual(config().pairAgent, { ...setting, cli: 'claude' });
  assert.equal((await verify()).ok, true);
  assert.ok(checks.some(args => args[0] === 'auth'));
});

test('出典は対象かOpenSpec内の実在ファイルと有効な記録番号に限る', t => {
  const { state, folder, spec } = fixture(t);
  state.openspec = { root: spec };
  state.answers.push({ answer: '回答' });
  state.pairRulings = [ruling];
  for (const path of ['design.md', join(spec, 'design.md'), 'record:evidence', 'record:events', 'record:answers#1', 'record:rulings#1']) {
    assert.doesNotThrow(() => validatePair({ ...ruling, sources: [{ path, detail: '参照箇所' }] }, state));
  }
  for (const path of [join(folder, 'outside.md'), '../outside.md', 'record:missing', 'record:rulings#0', 'record:answers#2', '.']) {
    assert.throws(() => validatePair({ ...ruling, sources: [{ path, detail: '参照箇所' }] }, state), /出典を確認/);
  }
  for (const value of [null, { ...ruling, sources: [] }, { ...ruling, answer: ' ' }, { ...ruling, decision: 'unknown' }]) {
    assert.throws(() => validatePair(value, state), /判断形式または出典/);
  }
});

test('再開の閾値、再開時の圧縮指定、読み取り専用引数、別OpenSpecを確認する', t => {
  const { state, spec } = fixture(t);
  Object.assign(state, { kind: 'change', openspec: { root: spec },
    pair: { ...setting, sessionId: '既存', contextWindow: 1_000_000, contextTokens: 399_999 } });
  const args = pairArgs(state, setting, '新規').args;
  assert.deepEqual(args.slice(-4), ['--resume', '既存', '--autocompact', '1000000']);
  assert.equal(args[args.indexOf('--add-dir') + 1], spec);
  assert.equal(args.some(arg => /Edit|Write|Bash\(git (status|diff|log|show):/.test(arg)), false);
  assert.ok(args.includes('--json-schema'));
  for (const changed of [{ contextTokens: 400_000 }, { contextWindow: null }, { model: 'claude-sonnet-5-5' }, { effort: 'high' }, { failed: true }]) {
    const selection = pairArgs({ ...state, pair: { ...state.pair, ...changed } }, setting, '新規');
    assert.equal(selection.rebuilt, true);
    assert.deepEqual(selection.args.slice(-2), ['--session-id', '新規']);
    assert.equal(selection.args.includes('--autocompact'), false);
  }
});

test('Claudeの最後のassistant使用量でコンテキストを計測し、中断で子プロセスを終了する', async t => {
  const { state, base } = fixture(t);
  const usage = { input_tokens: 3, cache_read_input_tokens: 5, cache_creation_input_tokens: 7 };
  const output = [{ type: 'assistant', message: { usage: { input_tokens: 99 } } }, { type: 'assistant', message: { usage } },
    { type: 'result', structured_output: ruling, usage, modelUsage: { [setting.model]: { contextWindow: 1_000_000 } } }];
  const script = join(base, 'claude.cjs');
  writeFileSync(script, `process.stdout.write(${JSON.stringify(output.map(x => JSON.stringify(x)).join('\n') + '\n')});`);
  const { current, ruling: result, metrics } = await consultPair(state, setting, base, '相談', new AbortController().signal, process.execPath, [script]);
  assert.equal(current.contextTokens, 15);
  assert.equal(current.contextWindow, 1_000_000);
  assert.deepEqual(result, ruling);
  assert.deepEqual(metrics.usage, usage);
  writeFileSync(script, 'setInterval(() => {}, 1_000);');
  const controller = new AbortController();
  const consultation = consultPair(state, setting, base, '相談', controller.signal, process.execPath, [script]);
  controller.abort(new Error('中断試験'));
  await assert.rejects(consultation, /中断試験/);
});

test('相談対象と除外条件を判定し、変更を伴う試行で連続回数を戻す', t => {
  const { state } = fixture(t);
  assert.equal(shouldConsultPair(state, question, false), true);
  for (const result of [{ ...question, returnTo: 'prereview' }, ...['error', 'permission', 'approval', 'partial', 'ok'].map(outcome => ({ outcome }))]) {
    assert.equal(shouldConsultPair(state, result, false), false);
  }
  state.answers.push({ inquiry: true });
  assert.equal(shouldConsultPair(state, question, false), false);
  state.answers.pop();
  state.replans = 1;
  assert.equal(shouldConsultPair(state, replan, false), false);
  state.replans = 0;
  state.replanTotal = 4;
  assert.equal(shouldConsultPair(state, replan, false), false);
  state.replanTotal = 0;
  assert.equal(shouldConsultPair(state, replan, false), true);
  assert.equal(shouldConsultPair(state, question, true), true);
  assert.equal(shouldConsultPair(state, question, true), false);
  state.evidence = [{ attempt: state.attempts, openspec: { changedFiles: ['tasks.md'] } }];
  assert.equal(shouldConsultPair(state, question, true), true);
  assert.equal(state.tasks[0].idlePairAnswers, 0);
  state.tasks[0].pairAnswers = 10;
  assert.equal(shouldConsultPair(state, question, true), false);
});

test('出典付きの回答を再開入力と新規入力へ渡し、レビューで確かめる', async t => {
  const { state, base } = fixture(t);
  await attempt(state, base, replan, decide('answer'));
  assert.equal(state.status, 'ready');
  assert.equal(state.stage, 'execute');
  assert.equal(state.replans, 1);
  assert.equal(state.replanTotal, 1);
  assert.equal(state.idlePartials, 1);
  assert.equal(state.tasks[0].revisions, 2);
  assert.equal(state.tasks[0].pairAnswers, 1);
  assert.deepEqual(state.answers, []);
  assert.equal(state.session.sessionId, '実装セッション');
  for (const current of [state, { ...state, session: null }]) {
    const input = inputFor(current);
    assert.match(input, /所有者の回答ではない/);
    assert.match(input, /Hello, Ada!/);
    assert.match(input, /design\.md/);
  }
  const review = prompt({ ...state, stage: 'review' });
  assert.match(review, /判断が範囲を超えて計画を変えていた場合はrevise、returnTo=prereview/);
  assert.equal(JSON.parse(review.split('\n').at(-1)).pairRulings.length, 1);
  const final = prompt({ ...state, stage: 'acceptance' });
  assert.equal(JSON.parse(final.split('\n').at(-1)).pairRulings.length, 1);
  await attempt(state, base, replan, () => assert.fail('上限の再計画は相談しない'));
  assert.equal(state.questionKind, 'replan-limit');
  assert.equal(state.pairAnswer, undefined);
});

test('回送の遷移と表示、所有者回答によるリセット、使用量の分離を確認する', async t => {
  for (const result of [question, replan]) {
    for (const decision of ['root', 'prereview', 'failed']) {
      const { state, base } = fixture(t);
      state.tasks[0].pairAnswers = 4;
      state.tasks[0].idlePairAnswers = 1;
      await attempt(state, base, result, decide(decision));
      const detail = summary(state, base, true);
      assert.equal(detail.pairConsultations, 1);
      assert.equal(detail.pairRulings[0].decision, decision);
      assert.equal(state.pair.failed, decision === 'failed');
      const metric = json(join(directory(state.id, base), 'attempt-0001', 'metrics.json'));
      assert.equal(metric.usage.input_tokens, 300);
      assert.deepEqual(metric.pair[0].usage, { input_tokens: 7 });
      if (result === question || decision === 'root') {
        assert.equal(state.status, 'waiting');
        assert.equal(state.question, result.question || result.summary);
        assert.equal(state.answerStage, decision === 'prereview' || result === replan ? 'plan' : undefined);
        if (decision === 'root') {
          assert.equal(brief(detail).pairNote.answer, ruling.answer);
          assert.equal(runStop(state, base).pairNote.answer, ruling.answer);
        }
        answer(state, '所有者の判断', base);
        assert.equal(state.pairNote, undefined);
        assert.equal(state.tasks[0].pairAnswers, undefined);
        assert.equal(state.tasks[0].idlePairAnswers, undefined);
      } else {
        assert.equal(state.stage, 'plan');
        assert.equal(state.status, 'ready');
      }
    }
  }
});

test('計画を見直しても案件内の相談を再開し、別案件では新規にする', async t => {
  const { state, base } = fixture(t);
  await attempt(state, base, replan, decide('prereview'));
  advance(state, { ...question, outcome: 'ok', returnTo: 'none', question: '', tasks: [task],
    decisions: { requirements: '要求', granularity: '粒度', architecture: '構成' } });
  await attempt(state, base, question, decide('answer', (plan, input) => {
    assert.equal(plan.resumed, true);
    assert.match(input, /pairRulings/);
    assert.match(input, /prereview/);
  }));
  const next = create(state.target, '別のchange', base, undefined, { kind: 'change', change: 'next' });
  assert.equal(pairArgs(next, setting, '別案件').resumed, false);
  assert.deepEqual(pairArgs(next, setting, '別案件').args.slice(-2), ['--session-id', '別案件']);
});

test('相談中断後のretryは実装の試行を増やさず元の遷移と記録を確定する', async t => {
  for (const result of [question, replan]) {
    const { state, base } = fixture(t);
    await attempt(state, base, result, async (_state, _setting, _dir, _input, signal) => {
      process.emit('SIGTERM');
      signal.throwIfAborted();
    });
    const persisted = load(state.id, base);
    assert.equal(persisted.status, 'failed');
    assert.deepEqual(persisted.pairPending.result, result);
    retry(persisted, base);
    const recovered = load(state.id, base);
    assert.equal(recovered.attempts, 1);
    assert.equal(recovered.pairPending, undefined);
    assert.equal(recovered.pair.failed, true);
    assert.equal(recovered.status, result === question ? 'waiting' : 'ready');
    assert.equal(recovered.stage, result === question ? 'execute' : 'plan');
    assert.equal(recovered.metrics[0].pair[0].interrupted, true);
    assert.match(readFileSync(join(directory(state.id, base), 'events.jsonl'), 'utf8'), /pair_consulted.*相談が中断/);
  }
});
