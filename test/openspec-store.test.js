import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { root, create, load, save, summary, prompt } from '../src/workflow.js';
import { startChange, archive, validatePrereview, runOpenSpec } from '../src/changes.js';
import { preflight } from '../src/preflight.js';
import { step, run, runCases, runAgent, codexArgs, claudeArgs } from '../src/executor.js';
import { reserve } from '../src/locking.js';
import { snapshot } from '../src/evidence.js';
import { fakeCodex } from './fixtures/codex.js';

function fixture(t) {
  const dir = mkdtempSync(join(root, 'agent-docs', 'store-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, 'target');
  const store = join(dir, 'store');
  mkdirSync(target); mkdirSync(store);
  const state = create(target, '試験', join(dir, 'data'));
  Object.assign(state, { kind: 'change', stage: 'prereview', change: 'sample', candidates: [{ name: 'sample' }],
    openspec: { root: store, store: 'test-store', source: 'store' } });
  return { dir, target, store, state, base: join(dir, 'data') };
}
const result = { returnTo: 'none', outcome: 'ok', change: 'sample' };

for (const mode of ['次へ進む', 'アーカイブ拒否', '候補なし', '自由記述']) {
  test('changeの続行: ' + mode, async t => {
    const { state, store, target, base } = fixture(t);
    state.status = 'completed';
    state.stage = 'acceptance';
    if (mode === '自由記述') state.kind = 'request';
    else {
      state.models = { prereview: { cli: 'codex', model: 'gpt-6-luna', effort: 'high' } };
      state.fallbacks = { review: null };
    }
    save(state, base);
    const changeDir = join(store, 'openspec', 'changes', state.change);
    mkdirSync(changeDir, { recursive: true });
    writeFileSync(join(changeDir, 'tasks.md'), mode === 'アーカイブ拒否' ? '- [ ] 残件' : '- [x] 完了');
    const calls = [];
    const reservation = reserve(base, () => ({ id: state.id, paths: [target, store] }));
    try {
      const final = await runCases(state, {
        base, reservation, continueChanges: true, waitLimits: true,
        runCase: async (current, _runner, _base, _progress, _check, _limits, _validate, options) => {
          assert.equal(options.waitLimits, true);
          if (current.id === state.id) return;
          assert.equal(current.stage, 'prereview');
          assert.equal(current.change, null);
          assert.deepEqual(current.openspec, state.openspec);
          assert.deepEqual(current.models, state.models);
          assert.deepEqual(current.fallbacks, state.fallbacks);
          assert.throws(() => reserve(base, () => ({ id: current.id, paths: [base] })), /競合/);
          current.status = 'waiting';
          save(current, base);
        },
        executeOpenSpec: async (cwd, args) => {
          calls.push([cwd, args]);
          if (args[0] === 'archive') return '完了';
          return JSON.stringify({ root: { path: store, source: 'store', store_id: 'test-store' }, changes:
            mode === '次へ進む' ? [{ name: 'next', totalTasks: 1, completedTasks: 0 }] : [] });
        },
      });
      if (mode === '次へ進む' || mode === '候補なし') {
        assert.deepEqual(calls, [
          [store, ['archive', 'sample', '-y', '--json', '--store', 'test-store']],
          [target, ['list', '--json', '--store', 'test-store']],
        ]);
        assert.equal(load(state.id, base).status, 'closed');
      } else assert.deepEqual(calls, []);
      if (mode === '次へ進む') {
        assert.deepEqual(final.createdCases, [final.state.id]);
        assert.equal(final.state.status, 'waiting');
      } else {
        assert.deepEqual(final.createdCases, []);
        assert.equal(final.state.status, mode === '候補なし' ? 'closed' : 'completed');
        if (mode === '候補なし') assert.match(final.continuation.nextAction, /続行の終了/);
        if (mode === 'アーカイブ拒否') assert.match(final.continuation.error, /tasks\.md/);
      }
    } finally { reservation(); }
  });
}

test('store指定・宣言・ローカルのルートをCLIから保存し、解決失敗は開始を拒否する', async t => {
  const { target, store, base } = fixture(t);
  for (const [id, path, source] of [['test-store', store, 'store'], [undefined, store, 'declared'], [undefined, target, 'nearest']]) {
    const state = await startChange(target, 'sample', {}, base, async (cwd, args) => {
      assert.equal(cwd, target);
      assert.deepEqual(args, ['list', '--json', ...(id ? ['--store', id] : [])]);
      return JSON.stringify({ root: { path, source, ...(path === store ? { store_id: 'test-store' } : {}) }, changes: [{ name: 'sample', totalTasks: 1, completedTasks: 0 }] });
    }, id);
    assert.deepEqual(state.openspec, { root: path, store: path === store ? 'test-store' : null, source });
  }
  await assert.rejects(startChange(target, 'sample', {}, base, async () => { throw new Error('store未登録: registerしてください'); }, 'missing'), /store未登録/);
  await assert.rejects(startChange(target, 'sample', {}, base, async () => '{}'), /ルート/);
});

test('検証とアーカイブは保存したルートとstoreを使い、イベントへ記録する', async t => {
  const { state, store, base } = fixture(t);
  state.attemptAssignment = { cli: 'codex' };
  const evidence = { openspec: { changedFiles: ['openspec/changes/sample/tasks.md'] } };
  await validatePrereview(state, result, [], async (cwd, args) => {
    assert.equal(cwd, store);
    assert.deepEqual(args, ['validate', 'sample', '--store', 'test-store']);
  }, evidence);
  await assert.rejects(validatePrereview(state, result, ['code.js'], async () => assert.fail(), evidence), /ディレクトリ外/);
  await assert.rejects(validatePrereview(state, result, [], async () => assert.fail(), { openspec: { changedFiles: ['openspec/config.yaml'] } }), /ディレクトリ外/);
  await assert.rejects(validatePrereview(state, result, [], async () => assert.fail()), /証拠/);
  state.status = 'completed';
  const change = join(store, 'openspec', 'changes', state.change);
  mkdirSync(change, { recursive: true });
  writeFileSync(join(change, 'tasks.md'), '- [x] 1. 完了');
  await archive(state, base, async (cwd, args) => {
    assert.equal(cwd, store);
    assert.deepEqual(args, ['archive', 'sample', '-y', '--json', '--store', 'test-store']);
    return '完了';
  });
  const events = readFileSync(join(base, state.id, 'events.jsonl'), 'utf8');
  assert.ok(events.includes(JSON.stringify(store)));
  assert.match(events, /test-store/);
  delete state.openspec;
  await validatePrereview(state, result, ['openspec/changes/sample/tasks.md'], async (cwd, args) => {
    assert.equal(cwd, state.target);
    assert.deepEqual(args, ['validate', 'sample']);
  });
});

test('登録解除・ルート変更・Git管理外はモデル呼び出し0回でfailedになる', async t => {
  const { state, base, target } = fixture(t);
  for (const failure of ['unregistered', 'moved', 'git']) {
    state.status = 'ready';
    await step(state, () => assert.fail('モデルを呼ばない'), base, current => preflight(current,
      async (command, args, cwd) => {
        if (failure === 'git' && command === 'git' && cwd === state.openspec.root) throw new Error('Git管理外');
        return '';
      }, () => 'codex', () => 'claude', async () => {
        if (failure === 'unregistered') throw new Error('store未登録');
        return JSON.stringify({ root: { path: failure === 'moved' ? target : state.openspec.root } });
      }));
    assert.equal(state.status, 'failed');
    assert.equal(state.attempts, 0);
    assert.match(state.error, /OpenSpec/);
  }
});

test('Claudeは許可外の差分を返し、未選定候補の差分と別ストアの証拠不足は拒否する', async t => {
  const { state, target } = fixture(t);
  state.attemptAssignment = { cli: 'claude' };
  const selected = 'openspec/changes/sample/tasks.md';
  const outside = ['src/outside.js', 'openspec/changes/unrelated/design.md'];
  const validate = async () => {};
  const evidence = { openspec: { changedFiles: [selected] } };
  assert.deepEqual(await validatePrereview(state, result, outside, validate, evidence), outside);
  await assert.rejects(validatePrereview(state, result, outside, validate), /証拠/);
  state.openspec.root = target;
  state.change = null;
  state.candidates.push({ name: 'other' });
  assert.deepEqual(await validatePrereview(state, result, [selected, ...outside], validate), outside);
  await assert.rejects(validatePrereview(state, result, ['openspec\\changes\\other\\tasks.md'], async () => assert.fail()), /ディレクトリ外/);
  state.attemptAssignment = { cli: 'codex' };
  await assert.rejects(validatePrereview(state, result, outside, async () => assert.fail()), /ディレクトリ外/);
});

test('実行前レビューとapplyは対象changeだけを追加許可し、指示と要約にルートを含める', t => {
  const { state, store, base } = fixture(t);
  const path = join(store, 'openspec', 'changes', 'sample');
  for (const stage of ['prereview', 'execute']) {
    state.stage = stage;
    state.grants = { paths: [join(store, 'extra')] };
    const codex = codexArgs(state, undefined, base);
    assert.ok(codex.includes(`sandbox_workspace_write.writable_roots=${JSON.stringify([...state.grants.paths, path, join(base, state.id, 'tmp'), join(base, 'cache', 'go-build')])}`));
    const claude = claudeArgs(state, 'session');
    assert.ok(claude.includes('--add-dir'));
    assert.ok(claude.includes(path));
    if (stage === 'prereview') assert.ok(claude.includes(`Write(${path.replaceAll('\\', '/')}/**)`));
  }
  assert.ok(prompt(state).includes(path));
  assert.doesNotMatch(prompt(state), /--store/);
  assert.deepEqual(summary(state, base).openspec, state.openspec);
  state.stage = 'prereview';
  assert.match(prompt(state), /--store "test-store"/);
  state.change = null; state.candidates.push({ name: 'second' });
  assert.ok(claudeArgs(state, 'session').includes(join(store, 'openspec', 'changes', 'second')));
  state.openspec.root = state.target;
  delete state.grants;
  assert.ok(codexArgs(state, undefined, base).includes(`sandbox_workspace_write.writable_roots=${JSON.stringify([join(base, state.id, 'tmp'), join(base, 'cache', 'go-build')])}`));
  assert.ok(!claudeArgs(state, 'session').includes('--add-dir'));
});

test('実storeの開始からレビュー・apply・アーカイブまで、両方のGit証拠を保持する', async t => {
  const { dir, target, store, base } = fixture(t);
  const old = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME };
  for (const name of Object.keys(old)) process.env[name] = join(dir, name);
  t.after(() => {
    for (const [name, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  for (const path of [target, store]) execFileSync('git', ['init', '--quiet', path]);
  mkdirSync(join(store, 'openspec', 'specs'), { recursive: true });
  mkdirSync(join(store, 'openspec', 'changes'), { recursive: true });
  writeFileSync(join(store, 'openspec', 'config.yaml'), 'schema: spec-driven\n');
  await runOpenSpec(target, ['store', 'register', store, '--id', 'test-store', '--yes', '--json']);
  const change = join(store, 'openspec', 'changes', 'sample');
  mkdirSync(join(change, 'specs', 'greeting'), { recursive: true });
  writeFileSync(join(change, 'proposal.md'), '## Why\n挨拶を提供する。\n## What Changes\n挨拶を追加する。\n## Capabilities\n### New Capabilities\n- `greeting`: 挨拶\n## Impact\ngreet.txt\n');
  writeFileSync(join(change, 'specs', 'greeting', 'spec.md'), '## ADDED Requirements\n### Requirement: 挨拶\n挨拶はHelloでなければならない（MUST）。\n#### Scenario: 挨拶する\n- **WHEN** 挨拶を求める\n- **THEN** Helloを返す\n');
  writeFileSync(join(change, 'tasks.md'), '- [ ] 1. 挨拶を実装する\n');
  writeFileSync(join(store, 'unrelated.txt'), '証拠の対象外');
  const scoped = await snapshot(store, join(dir, 'scoped.json'), ['openspec']);
  assert.ok(!Object.hasOwn(scoped.files, 'unrelated.txt'));
  assert.ok(Object.keys(scoped.files).every(name => name.startsWith('openspec/')));
  const state = await startChange(target, 'sample', { prereview: { model: 'gpt-6-luna' } }, base, undefined, 'test-store');
  assert.equal(state.openspec.root, store);
  mkdirSync(join(target, 'openspec'));
  writeFileSync(join(target, 'openspec', 'config.yaml'), 'store: test-store\n');
  const inferred = await startChange(target, 'sample', {}, base);
  assert.equal(inferred.openspec.store, 'test-store');
  // 開始後の宣言変更が保存したstoreへ影響しないことも確かめる。
  writeFileSync(join(target, 'openspec', 'config.yaml'), 'store: missing-store\n');
  const fake = join(dir, 'agent.cjs');
  const stages = [];
  const report = { scope: '挨拶', decisions: [], verification: '固定応答で実行器を検証', remaining: 'なし' };
  const runner = async (current, attempt) => {
    stages.push(current.stage);
    const result = { returnTo: 'none', outcome: 'ok', cause: '', summary: '検証済み', question: '', report,
      decisions: current.stage === 'prereview' ? { selection: '指定', applicability: '実行可能', updates: 'タスク確認', granularity: '同じ検証' } : { requirements: '', granularity: '', architecture: '' },
      tasks: current.stage === 'prereview' ? [{ title: '挨拶を実装', acceptance: 'Helloを保存' }] : [],
      ...(current.stage === 'prereview' ? { change: 'sample', approvals: [], retainedApprovals: [], retainedDeferredApprovals: [],
        readiness: [{ task: '挨拶を実装', check: '対象', source: 'tasks.md', result: 'ok', evidence: '一致' }] } : {}) };
    const edits = current.stage === 'prereview'
      ? `fs.appendFileSync(${JSON.stringify(join(change, 'tasks.md'))}, '\\n');`
      : current.stage === 'execute'
        ? `fs.writeFileSync(${JSON.stringify(join(target, 'greet.txt'))}, 'Hello'); fs.writeFileSync(${JSON.stringify(join(change, 'tasks.md'))}, '- [x] 1. 挨拶を実装する\\n');`
        : '';
    fakeCodex(fake, `${edits} finish(${JSON.stringify(result)});`);
    return runAgent(current, attempt, process.execPath, [fake]);
  };
  await run(state, runner, base, undefined, current => preflight(current, async (command, args, cwd) => {
    if (command === 'git') return execFileSync(command, args, { cwd, encoding: 'utf8' });
    return '';
  }, () => 'codex'), async () => ({ limits: null, failure: null }));
  assert.equal(state.status, 'completed', state.error);
  assert.deepEqual(stages, ['prereview', 'execute', 'review', 'acceptance']);
  assert.deepEqual(state.evidence.map(entry => entry.stage), ['prereview', 'execute']);
  assert.deepEqual(state.evidence[0].changedFiles, []);
  assert.deepEqual(state.evidence[0].openspec.changedFiles, ['openspec/changes/sample/tasks.md']);
  assert.deepEqual(state.evidence[1].changedFiles, ['greet.txt']);
  assert.deepEqual(state.evidence[1].openspec.changedFiles, ['openspec/changes/sample/tasks.md']);
  assert.equal(state.evidence[1].openspec.store, 'test-store');
  assert.equal(state.evidence[1].openspec.root, store);
  for (const stage of ['review', 'acceptance']) {
    state.stage = stage;
    const context = JSON.parse(prompt(state).split('\n').at(-1));
    const entries = stage === 'review' ? [state.evidence[1]] : state.evidence;
    assert.deepEqual(context.evidence, entries.map(({ attempt, before, after, log, openspec }) => ({
      attempt, before, after, log, openspec: { root: openspec.root, before: openspec.before, after: openspec.after },
    })));
    const specFile = 'openspec:openspec/changes/sample/tasks.md';
    assert.deepEqual(context.changedFiles, { files: stage === 'review' ? ['greet.txt', specFile] : [specFile, 'greet.txt'], total: 2 });
  }
  await archive(state, base);
  assert.ok(!existsSync(change));
  assert.ok(readdirSync(join(store, 'openspec', 'changes', 'archive')).some(name => name.endsWith('-sample')));
  assert.ok(readFileSync(join(store, 'openspec', 'specs', 'greeting', 'spec.md'), 'utf8').includes('Hello'));
  // 同一ルートは従来の証拠形式を保つ。
  state.openspec.root = target; state.openspec.store = null; state.stage = 'execute'; state.attempts++;
  const attempt = join(dir, 'same-root'); mkdirSync(attempt);
  fakeCodex(fake, 'finish({});');
  await runAgent(state, attempt, process.execPath, [fake]);
  assert.equal(state.evidence.at(-1).openspec, undefined);
});
