import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { root, create, load, setModel, setFallback, save, answer, retry, summary, brief } from '../src/workflow.js';
import { assignment, attemptAssignment, fallbackAssignment, readConfig, validateAssignments } from '../src/config.js';
import { step, run, runAgent, inputFor, resumeSession, codexArgs, claudeArgs } from '../src/executor.js';
import { preflight, checkGrantAccess } from '../src/preflight.js';
import { fakeCodex } from './fixtures/codex.js';

const codex = { model: 'gpt-6-luna', effort: 'high' };
const claude = { model: 'claude-opus-5-5', effort: 'medium' };
const enough = { primary: { usedPercent: 80 }, secondary: { usedPercent: 90 } };
const low = { primary: { usedPercent: 99 } };
const passed = async () => ({ ok: true });
const report = { scope: '代替選択', decisions: [], verification: '試験済み', remaining: 'なし' };
const ok = { report, returnTo: 'none', outcome: 'ok', cause: '', summary: '検証済み', question: '', decisions: { requirements: '要求', granularity: '粒度', architecture: '設計' }, tasks: [{ title: '実装', acceptance: '動作する' }] };

function fixture(t) {
  const dir = mkdtempSync(join(root, 'agent-docs', 'fallback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, 'target');
  mkdirSync(target);
  const base = join(dir, 'data');
  return { dir, target, base };
}

for (const mode of ['回復', '時刻不明', '実行途中', '中断', '通算24時間超']) {
  test('利用枠の回復待ち: ' + mode, async t => {
    const { target, base } = fixture(t);
    const state = create(target, '回復待ちの確認', base);
    const initial = Date.parse('2026-11-29T12:00:00Z');
    let current = initial;
    let waits = 0;
    let executions = 0;
    const blocked = {
      primary: { usedPercent: 100, resetsAt: initial / 1000 + 30 },
      secondary: { usedPercent: 100, resetsAt: mode === '時刻不明' ? null : initial / 1000 + (mode === '通算24時間超' ? 12 * 3600 : 90) },
    };
    const limit = async () => ({ limits: mode === '実行途中' || (waits && mode !== '通算24時間超') ? enough
      : waits ? { primary: { usedPercent: 100, resetsAt: blocked.secondary.resetsAt + 12 * 3600 } } : blocked });
    const runner = async () => {
      executions++;
      if (mode === '実行途中') throw new Error('rate_limit_reached');
      return { ...ok, outcome: 'question', question: '確認' };
    };
    const perform = () => run(state, runner, base, undefined, passed, limit, undefined, {
      waitLimits: true, now: () => current, wait: async delay => {
        waits++;
        const saved = load(state.id, base);
        assert.equal(saved.status, 'limited');
        assert.equal(delay, mode === '通算24時間超' ? 12 * 3600_000 + 60_000 : 150_000);
        assert.equal(saved.limitWait.until, new Date(initial + delay).toISOString());
        assert.match(summary(saved, base).nextAction, /回復待ち/);
        if (mode === '中断') throw new Error('待機を中断');
        current += delay;
      },
    });
    if (mode === '中断') {
      await assert.rejects(perform(), /待機を中断/);
      const saved = load(state.id, base);
      assert.equal(saved.status, 'limited');
      retry(saved, base);
      assert.equal(load(state.id, base).status, 'ready');
      assert.equal(saved.limitWait, undefined);
    } else {
      await perform();
      assert.equal(state.status, mode === '回復' ? 'waiting' : 'limited');
      assert.equal(state.limitWait, undefined);
    }
    assert.equal(executions, ['回復', '実行途中'].includes(mode) ? 1 : 0);
    assert.equal(waits, ['回復', '中断', '通算24時間超'].includes(mode) ? 1 : 0);
  });
}

test('利用枠の回復待ちは不足している枠だけを見て、最も早く使える候補を待つ', async t => {
  const { target, base } = fixture(t);
  const state = create(target, '回復待ちの確認', base);
  const initial = Date.parse('2026-11-29T12:00:00Z');
  let current = initial;
  const delays = [];
  // 通常側はリセット時刻不明、代替は短期枠だけ不足し長期枠は7日後リセットだが余裕あり
  const limit = async (_, value) => ({ limits: delays.length ? enough : value.cli === 'claude'
    ? { primary: { usedPercent: 100, resetsAt: null } }
    : { primary: { usedPercent: 100, resetsAt: initial / 1000 + 30 }, secondary: { usedPercent: 50, resetsAt: initial / 1000 + 7 * 86400 } } });
  await run(state, async () => ({ ...ok, outcome: 'question', question: '確認' }), base, undefined, passed, limit, undefined, {
    waitLimits: true, now: () => current, wait: async delay => { delays.push(delay); current += delay; } });
  assert.deepEqual(delays, [90_000]);
  assert.equal(state.status, 'waiting');
});

test('設定の既定値・上書き・明示無効化を検証し、不正値と同一CLIを拒否する', t => {
  const { dir } = fixture(t);
  const config = readConfig();
  const file = join(dir, 'config.json');
  const read = () => { writeFileSync(file, JSON.stringify(config)); return readConfig(file); };
  const state = { kind: 'request', stage: 'plan' };
  assert.equal(fallbackAssignment(state, config), null);
  config.fallbacks = { request: { plan: claude } };
  assert.equal(fallbackAssignment(state, read()).cli, 'claude');
  assert.equal(fallbackAssignment({ ...state, fallbacks: { plan: null } }, config), null);
  assert.equal(fallbackAssignment({ ...state, fallbacks: { plan: { ...claude, effort: 'low' } } }, config).effort, 'low');
  for (const value of [{}, { model: null }, { model: '' }, { ...claude, effort: 'ultra' }, codex, [], 'claude']) {
    config.fallbacks.request.plan = value;
    assert.throws(read);
  }
  config.fallbacks.request.plan = codex;
  assert.throws(read, /requestのplan: 代替には別CLI/);
  config.fallbacks.request = { unknown: claude };
  assert.throws(read, /工程/);
  config.fallbacks = [];
  assert.throws(read);
  assert.throws(() => validateAssignments({ ...state, fallbacks: { plan: {} } }));
  config.fallbacks = { request: { execute: claude } };
  assert.throws(read, /executeに代替モデル/);
  delete config.fallbacks;
  config.models.request.execute = claude;
  assert.throws(read, /executeにはCodex/);
});

test('Codexの無効スキルは共通と工程別を重複なく渡し、不正な設定を拒否する', t => {
  const { dir, target, base } = fixture(t);
  const state = create(target, '試験', base);
  state.stage = 'execute';
  const config = readConfig();
  const file = join(dir, 'config.json');
  const read = () => { writeFileSync(file, JSON.stringify(config)); return readConfig(file); };
  const args = () => codexArgs(state, read(), base);
  assert.ok(!args().some(arg => arg.startsWith('skills.config=')));
  config.codexDisabledSkills = { '*': ['shared'], execute: ['shared', 'openspec:kkm-openspec'], review: ['review-only'] };
  const setting = "skills.config=[{name='shared',enabled=false},{name='openspec:kkm-openspec',enabled=false}]";
  const actual = args();
  assert.ok(actual.includes(setting));
  assert.equal(actual[actual.indexOf(setting) - 1], '-c');
  for (const value of [null, [], { unknown: [] }, { execute: 'name' }, { '*': ["bad'name"] }, { execute: [3] }]) {
    config.codexDisabledSkills = value;
    assert.throws(read, /codexDisabledSkills/);
  }
});

test('停止中の変更は保存・再読込でき、不正操作はメモリと保存状態と履歴を変えない', t => {
  const { target, base } = fixture(t);
  const state = create(target, '要求', base, undefined, { models: { plan: codex }, fallbacks: { plan: claude } });
  assert.equal(fallbackAssignment({ ...load(state.id, base), stage: 'plan' }).cli, 'claude');
  for (const status of ['waiting', 'limited']) {
    Object.assign(state, { status, question: '確認', waitingFor: 'question' });
    save(state, base);
    setFallback(state, 'plan', null, undefined, base);
    assert.equal(state.status, status);
    assert.equal(state.question, '確認');
    assert.equal(load(state.id, base).fallbacks.plan, null);
    setFallback(state, 'plan', claude.model, claude.effort, base);
    const before = JSON.stringify(state);
    const saved = readFileSync(join(base, state.id, 'state.json'), 'utf8');
    const events = readFileSync(join(base, state.id, 'events.jsonl'), 'utf8');
    for (const action of [
      () => setFallback(state, 'plan', codex.model, codex.effort, base),
      () => setModel(state, 'plan', claude.model, claude.effort, base),
      () => setFallback(state, 'missing', claude.model, undefined, base),
    ]) {
      assert.throws(action);
      assert.equal(JSON.stringify(state), before);
      assert.equal(readFileSync(join(base, state.id, 'state.json'), 'utf8'), saved);
      assert.equal(readFileSync(join(base, state.id, 'events.jsonl'), 'utf8'), events);
    }
  }
});

test('CLIのstart・start-change・fallback・disableは引数を保存し、不正操作を拒否する', t => {
  const { dir, target } = fixture(t);
  const app = join(dir, 'app');
  mkdirSync(app);
  for (const name of ['src', 'package.json', 'workflow.config.json']) cpSync(join(root, name), join(app, name), { recursive: true });
  const specBin = join(app, 'node_modules', '@fission-ai', 'openspec', 'bin');
  mkdirSync(specBin, { recursive: true });
  writeFileSync(join(specBin, 'openspec.js'), `console.log(${JSON.stringify(JSON.stringify({ root: { path: target, source: 'nearest' }, changes: [{ name: 'sample', totalTasks: 1, completedTasks: 0 }] }))});`);
  const request = join(dir, 'request.md');
  writeFileSync(request, '試験要求');
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [join(app, 'src/cli.js'), ...args], { cwd: app, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  for (const args of [['--model', 'execute', claude.model], ['--fallback', 'execute', claude.model]]) {
    assert.throws(() => cli('start', target, request, ...args));
  }
  const view = cli('start', target, request, '--fallback', 'plan', claude.model, claude.effort, '--model', 'execute', codex.model);
  const path = join(app, 'data', view.id, 'state.json');
  let state = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(state.fallbacks.plan.model, claude.model);
  state.status = 'waiting'; state.question = '確認'; writeFileSync(path, JSON.stringify(state));
  cli('fallback', view.id, 'plan', '--disable');
  state = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(state.fallbacks.plan, null);
  assert.equal(state.status, 'waiting'); assert.equal(state.question, '確認');
  cli('fallback', view.id, 'plan', claude.model, 'low');
  const before = readFileSync(path, 'utf8');
  const events = join(app, 'data', view.id, 'events.jsonl');
  const beforeEvents = readFileSync(events, 'utf8');
  assert.throws(() => cli('fallback', view.id, 'execute', claude.model));
  assert.throws(() => cli('model', view.id, 'execute', claude.model));
  assert.throws(() => cli('fallback', view.id, 'plan', '--disable', 'extra'));
  assert.equal(readFileSync(path, 'utf8'), before);
  assert.equal(readFileSync(events, 'utf8'), beforeEvents);
  const change = join(target, 'openspec', 'changes', 'sample');
  mkdirSync(change, { recursive: true });
  writeFileSync(join(change, 'tasks.md'), '- [ ] 実装\n');
  const changeView = cli('start-change', target, 'sample', '--fallback', 'prereview', codex.model, 'high');
  assert.equal(JSON.parse(readFileSync(join(app, 'data', changeView.id, 'state.json'), 'utf8')).fallbacks.prereview.model, codex.model);
  const help = execFileSync(process.execPath, [join(app, 'src/cli.js'), '--help'], { encoding: 'utf8' });
  assert.match(help, /--fallback/); assert.match(help, /--disable/);
});

test('双方向の選択は閾値一致・片窓・通常未取得を扱い、不要な代替照会をしない', async t => {
  const { target, base } = fixture(t);
  for (const [normal, fallback] of [[codex, claude], [claude, codex]]) {
    for (const normalLimits of [low, enough, null]) {
      for (const alternative of [enough, { secondary: { usedPercent: 90 } }]) {
        const state = create(target, '要求', base, undefined, { models: { plan: normal }, fallbacks: { plan: fallback } });
        const calls = [];
        await step(state, async current => {
          const selected = attemptAssignment(current);
          assert.equal(selected.model, normalLimits === low ? fallback.model : normal.model);
          assert.equal(assignment(current).model, normal.model);
          return ok;
        }, base, passed, async (_, value) => { calls.push(value.model); return { limits: value.model === normal.model ? normalLimits : alternative, failure: null }; });
        assert.equal(state.attempts, 1);
        assert.deepEqual(calls, normalLimits === low ? [normal.model, fallback.model, fallback.model] : [normal.model, normal.model]);
        assert.equal(state.metrics[0].model, normalLimits === low ? fallback.model : normal.model);
      }
    }
  }
});

test('代替未指定・不足・全窓不明ではモデル0回・試行数不変で候補別の理由を保存する', async t => {
  const { target, base } = fixture(t);
  for (const alternative of [undefined, low, null, { primary: null, secondary: null }]) {
    const state = create(target, '要求', base, undefined, { fallbacks: alternative === undefined ? {} : { plan: claude } });
    await step(state, () => assert.fail('モデルを起動しない'), base, passed,
      async (_, value) => ({ limits: value.cli === 'codex' ? low : alternative, failure: null }));
    assert.equal(state.status, 'limited'); assert.equal(state.attempts, 0);
    assert.equal(state.selection.selected, null);
    assert.deepEqual(state.selection.normal.rateLimits, low);
    assert.match(state.error, /代替/);
    assert.match(readFileSync(join(base, state.id, 'events.jsonl'), 'utf8'), /assignment_selected/);
    assert.match(readFileSync(join(base, 'dashboard.md'), 'utf8'), /担当選択/);
  }
});

test('保存後に通常側が変わって同一CLIになった設定は実行前にfailedになる', async t => {
  const { target, base } = fixture(t);
  const state = create(target, '要求', base, undefined, { fallbacks: { plan: claude } });
  state.models.plan = claude;
  await step(state, () => assert.fail('起動しない'), base, passed, () => assert.fail('枠も照会しない'));
  assert.equal(state.status, 'failed'); assert.equal(state.attempts, 0);
  assert.match(state.error, /別CLI/);
});

test('模擬CLIの代替起動は引数・入力・invocation・metrics・statusの担当を一致させる', async t => {
  const { dir, target, base } = fixture(t);
  for (const [normal, fallback] of [[codex, claude], [claude, codex]]) {
    const state = create(target, '入力を渡す', base, undefined, { models: { plan: normal }, fallbacks: { plan: fallback } });
    const fake = join(dir, `fake-${fallback.model}.cjs`);
    const cli = fallback === claude ? 'claude' : 'codex';
    if (cli === 'codex') fakeCodex(fake, `
      if (!process.argv.includes(${JSON.stringify(`model=${JSON.stringify(fallback.model)}`)})) process.exit(2);
      if (!input.includes('入力を渡す') || message.params.threadId !== 'fake') process.exit(3);
      finish(${JSON.stringify(ok)});`);
    else writeFileSync(fake, `
      const args = process.argv.slice(2);
      if (!args.includes(${JSON.stringify(fallback.model)})) process.exit(2);
      let input = '';
      process.stdin.on('data', chunk => input += chunk);
      process.stdin.on('end', () => {
        if (!input.includes('入力を渡す')) process.exit(3);
        const result = ${JSON.stringify(ok)};
        console.log(JSON.stringify({ type: 'result', session_id: 'fake', structured_output: result }));
      });
    `);
    await step(state, (current, attemptDir) => runAgent(current, attemptDir, process.execPath, [fake]), base, passed,
      async (_, value) => ({ limits: value.model === normal.model ? low : enough, failure: null }));
    assert.equal(state.status, 'ready');
    const view = summary(state, base);
    assert.equal(view.work.cli, cli); assert.equal(view.work.effort, fallback.effort);
    assert.equal(view.history[0].cli, cli); assert.equal(view.history[0].model, fallback.model);
    const invocation = JSON.parse(readFileSync(view.history[0].invocation, 'utf8'));
    const metric = JSON.parse(readFileSync(view.history[0].metrics, 'utf8'));
    for (const record of [invocation, metric]) {
      assert.equal(record.cli, cli); assert.equal(record.model, fallback.model); assert.equal(record.effort, fallback.effort);
    }
    assert.match(readFileSync(join(base, 'dashboard.md'), 'utf8'), /通常側の利用枠不足により代替を選択/);
  }
});

test('承認判断者を受け付けないapp-serverではモデルを呼ばずfailedとする', async t => {
  const { target, base } = fixture(t);
  const state = create(target, '要求', base);
  state.stage = 'execute';
  await step(state, () => assert.fail('モデルを呼ばない'), base, current => preflight(current, async (_, args, cwd, timeout, thread) => {
    if (args[0] === 'app-server') {
      assert.equal(cwd, target);
      assert.equal(thread.approvalsReviewer, 'auto_review');
      assert.equal(thread.ephemeral, true);
      throw new Error('app-serverの承認判断者が一致しません');
    }
    return '{"loggedIn":true}';
  }, () => 'codex', () => 'claude'), async () => ({ limits: enough }));
  assert.equal(state.attempts, 0);
  assert.equal(state.status, 'failed');
  assert.match(state.error, /Codexの承認判断者.*一致しません/);
});

test('代替確認の失敗はfailed・0試行、未選択CLIは未確認、同じrunの確認は再利用する', async t => {
  const { target, base } = fixture(t);
  const make = () => create(target, '要求', base, undefined, { fallbacks: { plan: claude } });
  const failed = make();
  await step(failed, () => assert.fail('起動しない'), base,
    async current => ({ ok: !current.attemptAssignment, error: '代替が未認証' }),
    async (_, value) => ({ limits: value.cli === 'codex' ? low : enough, failure: null }));
  assert.equal(failed.status, 'failed'); assert.equal(failed.attempts, 0);
  assert.deepEqual(failed.failureStreak.entries.map(entry => entry.kind), ['preflight']);
  const normal = make();
  let checks = 0;
  await step(normal, async () => ok, base, async current => { checks++; assert.equal(current.attemptAssignment, undefined); return { ok: true }; }, async () => ({ limits: enough, failure: null }));
  assert.equal(checks, 1);
  const state = make();
  state.stage = 'execute'; state.tasks = [{ ...ok.tasks[0], status: 'pending' }];
  let executions = 0; checks = 0;
  await run(state, async () => { executions++; return executions === 1 ? { ...ok, outcome: 'partial' } : { ...ok, outcome: 'question', returnTo: 'execute', question: '確認' }; }, base, undefined,
    async () => { checks++; return { ok: true }; }, async () => ({ limits: enough, failure: null }));
  assert.equal(checks, 1); assert.equal(executions, 2);
  answer(state, '回答', base);
  await step(state, async () => ({ ...ok, outcome: 'question', returnTo: 'execute', question: '確認' }), base, async () => { checks++; return { ok: true }; }, async () => ({ limits: enough, failure: null }));
  assert.equal(checks, 2);
});

test('選択CLIの権限確認と双方向の引数は承認・許可・工程制限を保持する', async t => {
  const { target, base } = fixture(t);
  const state = create(target, '要求', base);
  state.grants = { paths: [base], network: true };
  state.approval = { status: 'approved', items: [{ tasks: '実装', action: '検証', limits: '対象内', stopWhen: '失敗' }], conditions: '条件を保持' };
  for (const [normal, fallback] of [[codex, claude], [claude, codex]]) {
    for (const stage of ['prereview', 'execute', 'review']) {
      if (stage === 'execute' && fallback !== codex) continue;
      Object.assign(state, { kind: 'change', change: 'sample', stage, models: { [stage]: stage === 'execute' ? codex : normal },
        attemptAssignment: { ...fallback, cli: fallback === codex ? 'codex' : 'claude' } });
      const value = attemptAssignment(state);
      const args = value.cli === 'codex' ? codexArgs(state) : claudeArgs(state, 'new');
      assert.ok(args.includes(fallback.model) || args.includes(`model=${JSON.stringify(fallback.model)}`));
      assert.match(inputFor(state), /条件を保持/);
      if (value.cli === 'codex') {
        assert.ok(args.includes(`sandbox_mode="${stage === 'review' ? 'read-only' : 'workspace-write'}"`));
        assert.ok(args.includes(`approval_policy="${stage === 'execute' ? 'on-request' : 'never'}"`));
      } else {
        assert.ok(args.includes('dontAsk'));
        assert.ok(!args.includes('Bash'));
        assert.ok(!args.includes('Write'));
        if (stage === 'prereview') assert.ok(args.some(arg => arg.startsWith('Write(')));
      }
      let sandbox = 0;
      await checkGrantAccess(state, [base], async () => { sandbox++; });
      assert.equal(sandbox, 1);
      if (stage === 'execute') {
        let accessChecks = 0;
        const report = await preflight(state, async (_, args) => {
          if (args[0] === 'sandbox' && args.includes('workflow-grant') && !args.includes('exit 0')) accessChecks++;
          return '{"loggedIn":true}';
        }, () => 'codex', () => 'claude', async () => JSON.stringify({ root: { path: target } }));
        assert.equal(report.ok, true);
        if (process.platform === 'win32') assert.equal(accessChecks, value.cli === 'codex' ? 1 : 0);
      }
    }
  }
});

test('回答後の同担当はresumeし、担当変更は回答・承認・証拠を含む完全入力で通常へ戻る', async t => {
  const { target, base } = fixture(t);
  const state = create(target, '完全な要求', base, undefined, { models: { plan: codex }, fallbacks: { plan: claude } });
  state.approval = { status: 'approved', items: [], conditions: '承認条件' };
  state.evidence = [{ changedFiles: ['実装.js'] }];
  const limits = async (_, value) => ({ limits: value.cli === 'codex' ? low : enough, failure: null });
  const ask = async (current, dir) => {
    writeFileSync(join(dir, 'invocation.json'), JSON.stringify({ ...attemptAssignment(current), sessionId: '代替セッション' }));
    return { ...ok, outcome: 'question', question: '形式は？' };
  };
  await step(state, ask, base, passed, limits);
  assert.equal(state.session.cli, 'claude');
  answer(state, '文字列で', base);
  await step(state, async (current, dir) => {
    assert.equal(resumeSession(current).sessionId, '代替セッション');
    assert.equal(inputFor(current), '文字列で');
    return ask(current, dir);
  }, base, passed, limits);
  answer(state, '必須', base);
  await step(state, async current => {
    assert.equal(resumeSession(current), null);
    for (const text of ['完全な要求', '文字列で', '必須', '承認条件', '実装.js']) assert.ok(inputFor(current).includes(text));
    assert.equal(attemptAssignment(current).cli, 'codex');
    return ok;
  }, base, passed, async () => ({ limits: enough, failure: null }));
  assert.equal(state.models.plan.model, codex.model);
  assert.deepEqual(state.metrics.map(entry => entry.cli), ['claude', 'claude', 'codex']);
  assert.equal(state.attemptAssignment, undefined);
  assert.equal(summary(state, base).history[0].effort, claude.effort);
});

test('代替実行途中の上限は自動再試行せず、retry後は通常から判定する', async t => {
  const { target, base } = fixture(t);
  const state = create(target, '要求', base, undefined, { fallbacks: { plan: claude } });
  let calls = 0;
  await run(state, async () => { calls++; throw new Error('rate_limit_reached'); }, base, undefined, passed,
    async (_, value) => ({ limits: value.cli === 'codex' ? low : enough, failure: null }));
  assert.equal(calls, 1); assert.equal(state.status, 'limited');
  assert.equal(state.metrics[0].cli, 'claude');
  retry(state, base);
  await step(state, async current => { assert.equal(attemptAssignment(current).cli, 'codex'); return ok; }, base, passed, async () => ({ limits: enough, failure: null }));
  assert.equal(state.metrics[1].cli, 'codex');
});

test('旧executeモデルは実行前確認で拒否し、保存済みの代替は残したまま無視する', async t => {
  const { target, base } = fixture(t);
  const state = create(target, '要求', base);
  state.stage = 'execute';
  state.models = { execute: claude };
  state.fallbacks = { execute: claude };
  save(state, base);

  const loaded = load(state.id, base);
  await step(loaded, () => assert.fail('モデルを起動しない'), base,
    current => preflight(current, () => assert.fail('CLIを起動しない')), () => assert.fail('枠は照会しない'));
  assert.equal(loaded.status, 'failed');
  assert.equal(loaded.attempts, 0);
  assert.ok(loaded.error.includes(`model ${state.id} execute <Codexのモデル>`));
  assert.deepEqual(load(state.id, base).models, state.models);
  assert.deepEqual(load(state.id, base).fallbacks, state.fallbacks);

  setModel(loaded, 'execute', codex.model, codex.effort, base);
  retry(loaded, base);
  await step(loaded, () => assert.fail('代替を起動しない'), base, passed, async (_, value) => {
    assert.equal(value.cli, 'codex');
    return { limits: low };
  });
  assert.equal(loaded.status, 'limited');
  assert.equal(loaded.attempts, 0);
  assert.equal(loaded.selection.fallback, null);
  assert.deepEqual(load(state.id, base).fallbacks, state.fallbacks);
});

test('進捗なしpartialは2回で止まり、回答後は同じタスクを新規入力で続ける', async t => {
  const { target, base } = fixture(t);
  const state = create(target, '要求', base);
  Object.assign(state, { stage: 'execute', tasks: [{ ...ok.tasks[0], status: 'pending' }] });
  const partial = async (current, dir) => {
    current.evidence ??= [];
    current.evidence.push({ attempt: current.attempts, changedFiles: [], openspec: { changedFiles: [] } });
    writeFileSync(join(dir, 'invocation.json'), JSON.stringify({ sessionId: 'partial-session' }));
    return { ...ok, outcome: 'partial', summary: '調査のみ' };
  };
  await step(state, partial, base, passed, async () => ({ limits: enough, failure: null }));
  assert.equal(state.status, 'ready');
  await step(state, partial, base, passed, async () => ({ limits: enough, failure: null }));
  assert.equal(state.status, 'waiting');
  assert.equal(state.session, undefined);
  for (const text of ['調査のみ', '続行', '計画見直し', 'close']) assert.ok(state.question.includes(text));
  answer(state, '別の手順で続行', base);
  assert.equal(state.idlePartials, 0);
  await step(state, async current => {
    assert.equal(resumeSession(current), null);
    assert.match(inputFor(current), /別の手順で続行/);
    assert.equal(current.stage, 'execute');
    return { ...ok, outcome: 'question', returnTo: 'execute', question: '確認' };
  }, base, passed, async () => ({ limits: enough, failure: null }));
  assert.equal(state.idlePartials, undefined);
});

test('対象またはOpenSpecの変更が進捗なしをリセットし、通算上限は維持する', async t => {
  const { target, base } = fixture(t);
  for (const spec of [false, true]) {
    const state = create(target, '要求', base);
    Object.assign(state, { stage: 'execute', tasks: [{ ...ok.tasks[0], status: 'pending' }] });
    for (let i = 0; i < 11; i++) {
      await step(state, async current => {
        const changed = i % 2 === 1;
        current.evidence ??= [];
        current.evidence.push({ attempt: current.attempts, changedFiles: changed && !spec ? ['code.js'] : [], openspec: { changedFiles: changed && spec ? ['tasks.md'] : [] } });
        return { ...ok, outcome: 'partial' };
      }, base, passed, async () => ({ limits: enough, failure: null }));
      assert.equal(state.status, i === 10 ? 'blocked' : 'ready');
    }
  }
});

test('一時的な失敗後は通常枠で担当を選び直し、変更と承認の確認を新規入力に含める', async t => {
  const { target, base } = fixture(t);
  const state = create(target, '要求', base);
  Object.assign(state, { stage: 'execute', tasks: [{ ...ok.tasks[0], status: 'pending' }, { title: '次', acceptance: '確認', status: 'pending' }] });
  const observed = [];
  await run(state, async current => {
    observed.push([current.stage, attemptAssignment(current).cli]);
    if (observed.length === 1) {
      current.evidence = [{ attempt: current.attempts, changedFiles: ['src/feature.js'], openspec: { changedFiles: ['openspec/changes/sample/tasks.md'] } }];
      return { ...ok, outcome: 'error', cause: 'transient', summary: '一時ディレクトリの削除が競合' };
    }
    if (observed.length === 2) {
      const prompt = inputFor(current);
      const { failures } = JSON.parse(prompt.split('\n').at(-1));
      assert.equal(failures[0].error, '一時ディレクトリの削除が競合');
      assert.equal(failures[0].kind, 'reported-transient');
      assert.deepEqual(failures[0].changedFiles, ['src/feature.js', 'openspec/changes/sample/tasks.md']);
      assert.match(prompt, /承認されていない前提でchangedFilesと実際の差分を照合/);
      assert.match(prompt, /回数を制限された承認を使い切っていれば、その操作を再実行せず停止/);
      assert.equal(resumeSession(current), null);
      assert.equal(current.selection.reason, '通常側の利用枠が十分');
      return { ...ok, outcome: 'partial' };
    }
    return ok;
  }, base, undefined, passed, async (_, value) => {
    assert.equal(value.cli, 'codex');
    return { limits: enough, failure: null };
  });
  assert.deepEqual(observed, ['execute', 'execute', 'execute', 'review', 'execute', 'review', 'acceptance'].map(stage => [stage, 'codex']));
  assert.equal(state.failureStreak, undefined);
  assert.equal(state.envFallback, undefined);
});

test('再試行も失敗すると2回で止まり、retryの入力と状態表示に最初からの履歴が残る', async t => {
  const { target, base } = fixture(t);
  const state = create(target, '要求', base, undefined, { fallbacks: { plan: claude } });
  let calls = 0;
  const fail = async () => { calls++; throw new Error(`${calls}${'E'.repeat(600)}`); };
  await step(state, fail, base, passed, async () => ({ limits: enough, failure: null }));
  assert.equal(calls, 2);
  assert.equal(state.status, 'failed');
  assert.equal(state.failureStreak.count, 2);
  const detailed = summary(state, base, true);
  assert.match(detailed.nextAction, /2回連続.*人/);
  assert.deepEqual(detailed.failureStreak.entries.map(entry => [entry.kind, entry.error[0]]), [['process', '1'], ['process', '2']]);
  assert.deepEqual(brief(summary(state, base)).failureStreak, detailed.failureStreak);
  retry(state, base);
  assert.equal(state.failureStreak.count, 2);
  assert.equal(JSON.parse(inputFor(state).split('\n').at(-1)).failures[0].error.length, 500);
  await step(state, fail, base, passed, async () => ({ limits: enough, failure: null }));
  retry(state, base);
  await step(state, fail, base, passed, async () => ({ limits: enough, failure: null }));
  assert.equal(state.failureStreak.count, 4);
  assert.deepEqual(state.failureStreak.entries.map(entry => entry.attempt), [1, 2, 3, 4]);
  retry(state, base);
  await step(state, async () => ok, base, passed, async () => ({ limits: enough, failure: null }));
  assert.equal(state.failureStreak, undefined);
});

test('所有者の対応が必要な報告では再試行も代替照会もせずに停止する', async t => {
  const { target, base } = fixture(t);
  const state = create(target, '要求', base, undefined, { fallbacks: { plan: claude } });
  await step(state, async () => ({ ...ok, outcome: 'error', cause: 'environment', summary: 'OSの権限で拒否' }), base, passed,
    async (_, value) => { assert.equal(value.cli, 'codex'); return { limits: enough, failure: null }; });
  assert.equal(state.attempts, 1);
  assert.equal(state.status, 'failed');
  assert.deepEqual(summary(state, base).failureStreak.entries.map(entry => [entry.kind, entry.error]), [['reported-environment', 'OSの権限で拒否']]);
});

test('旧envFallbackを無視して通常側を選び、kindのない失敗を表示する', async t => {
  const { target, base } = fixture(t);
  const state = create(target, '要求', base, undefined, { fallbacks: { plan: claude } });
  state.envFallback = { stage: 'plan', task: null };
  state.failureStreak = { stage: 'plan', task: null, count: 1, entries: [{ attempt: 1, cli: 'codex', error: '旧記録のエラー' }] };
  save(state, base);
  const loaded = load(state.id, base);
  for (const view of [brief(summary(loaded, base)), summary(loaded, base, true)]) {
    assert.deepEqual(view.failureStreak.entries.map(entry => [entry.kind, entry.error]), [['種類不明', '旧記録のエラー']]);
  }
  await step(loaded, async current => { assert.equal(attemptAssignment(current).cli, 'codex'); return ok; }, base, passed,
    async (_, value) => { assert.equal(value.cli, 'codex'); return { limits: enough, failure: null }; });
  assert.equal(loaded.stage, 'execute');
  assert.equal(loaded.failureStreak, undefined);
});

test('再試行の利用枠不足で最初の失敗と停止理由が表示に残る', async t => {
  const { target, base } = fixture(t);
  const state = create(target, '要求', base);
  let checks = 0;
  await step(state, async () => { throw new Error('最初のCLI失敗'); }, base, passed,
    async () => ({ limits: ++checks === 1 ? enough : low, failure: null }));
  const saved = load(state.id, base);
  const view = brief(summary(saved, base));
  assert.equal(saved.attempts, 1);
  assert.equal(view.status, 'limited');
  assert.match(view.error, /通常側の利用枠不足/);
  assert.deepEqual(view.failureStreak.entries.map(entry => [entry.kind, entry.error]), [['process', '最初のCLI失敗']]);
});

test('代替タイムアウトは記録・停止理由・利用枠表示へ残り、旧状態では補わない', async t => {
  const { target, base } = fixture(t);
  const state = create(target, '要求', base, undefined, { fallbacks: { plan: claude } });
  const failure = { reason: 'timeout', elapsedMs: 30010, detail: '' };
  await step(state, () => assert.fail('モデルを起動しない'), base, passed,
    async (_, value) => value.cli === 'codex' ? { limits: low, failure: null } : { limits: null, failure });
  assert.equal(state.status, 'limited');
  assert.deepEqual(load(state.id, base).selection.fallback.rateLimitsFailure, failure);
  assert.equal(state.selection.normal.rateLimitsFailure, undefined);
  assert.match(state.error, /代替Claude: タイムアウト 30.0秒/);
  assert.match(readFileSync(join(base, state.id, 'events.jsonl'), 'utf8'), /"reason":"timeout"/);
  assert.match(readFileSync(join(base, 'dashboard.md'), 'utf8'), /利用枠: .*代替Claude: タイムアウト 30.0秒/);
  delete state.selection.fallback.rateLimitsFailure;
  save(state, base);
  assert.doesNotMatch(readFileSync(join(base, 'dashboard.md'), 'utf8'), /利用枠: .*タイムアウト/);
});
