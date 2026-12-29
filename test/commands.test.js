import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { clearCodexLaunchEnvironment } from '../src/commands.js';
import { checkCommand } from '../src/preflight.js';
import { reserve } from '../src/locking.js';
import { create, load, root, runProgress, save } from '../src/workflow.js';

test('runの途中出力はID・状態・工程・タスク数だけを返す', () => {
  assert.deepEqual(runProgress({ id: 'case', status: 'ready', stage: 'execute', work: {},
    tasks: [{ status: 'completed' }, { status: 'pending' }] }),
  { id: 'case', status: 'ready', stage: 'execute', completed: 1, total: 2 });
});

test('CLIのrunは停止ごとの参照先と判断材料を全文で返す', t => {
  const dir = mkdtempSync(join(root, 'agent-docs', 'run-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(join(root, 'src'), join(dir, 'src'), { recursive: true });
  cpSync(join(root, 'package.json'), join(dir, 'package.json'));
  cpSync(join(root, 'test/fixtures/workflow.config.json'), join(dir, 'workflow.config.json'));
  const base = join(dir, 'data');
  const long = '判断材料'.repeat(600);
  for (const [status, extra, reference, expected] of [
    ['waiting', { approval: { status: 'pending', items: [], pending: [{ id: 'A1', action: long }] } },
      'approvals', { approval: { status: 'pending', items: [], pending: [{ id: 'A1', action: long }] } }],
    ['waiting', { permission: { network: true, paths: [] }, question: long }, 'permissions', { question: long, permission: { network: true, paths: [] } }],
    ...['partial-limit', 'replan-limit', 'rework-limit'].map(questionKind =>
      ['waiting', { question: long, questionKind }, 'failures', { question: long }]),
    ['waiting', { question: long }, '', { question: long }],
    ['failed', { error: long }, 'failures', { error: long }],
    ['limited', { error: long, rateLimits: { primary: { resetsAt: null } } }, 'limits', { error: long, rateLimits: { primary: { resetsAt: null } } }],
    ['completed', { lastResult: long, attempts: 1 }, '', { result: long, verificationReport: long }],
  ]) {
    const state = create(dir, '停止時の確認', base);
    Object.assign(state, extra, { status, work: { scope: '途中の作業' } });
    save(state, base);
    const caseDir = join(base, state.id);
    if (status === 'completed') {
      const attempt = join(caseDir, 'attempt-0001');
      mkdirSync(attempt);
      writeFileSync(join(attempt, 'result.json'), JSON.stringify({ report: { verification: long } }));
    }
    const result = spawnSync(process.execPath, [join(dir, 'src', 'cli.js'), 'run', state.id], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, ['failed', 'limited'].includes(status) ? 1 : 0, result.stderr);
    const views = JSON.parse(result.stdout);
    assert.equal(views.id, state.id);
    assert.equal(views.status, status);
    assert.equal(views.stage, state.stage);
    assert.ok(views.nextAction);
    assert.equal(views.reference, reference ? 'references/' + reference + '.md' : '');
    assert.equal(views.details, join(caseDir, 'state.json'));
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(views[key], value);
    for (const key of ['work', 'activity', 'latestReport', 'completed', 'total']) assert.ok(!Object.hasOwn(views, key));
  }
});

test('CLIで対話後に再計画を選択でき、確認の質問との併用は拒否する', t => {
  const dir = mkdtempSync(join(root, 'agent-docs', 'answer-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(join(root, 'src'), join(dir, 'src'), { recursive: true });
  cpSync(join(root, 'package.json'), join(dir, 'package.json'));
  cpSync(join(root, 'test/fixtures/workflow.config.json'), join(dir, 'workflow.config.json'));
  const base = join(dir, 'data');
  const state = create(dir, '対話', base);
  Object.assign(state, { status: 'waiting', stage: 'acceptance', question: '試作を採用するか' });
  save(state, base);
  writeFileSync(join(dir, 'answer.md'), '比較対象を追加する');
  const args = ['src/cli.js', 'answer', state.id, 'answer.md', '--replan'];
  assert.notEqual(spawnSync(process.execPath, [...args, '--inquiry'], { cwd: dir }).status, 0);
  assert.equal(load(state.id, base).status, 'waiting');
  execFileSync(process.execPath, args, { cwd: dir });
  const saved = load(state.id, base);
  assert.equal(saved.stage, 'plan');
  assert.equal(saved.answers.at(-1).answer, '比較対象を追加する');
});

test('WindowsだけでCodexアプリの起動環境2変数を除去する', () => {
  const original = { CODEX_WINDOWS_REGISTERED_CORE: '1', CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY: 'family', PATH: 'keep', OTHER: 'value' };
  for (const platform of ['win32', 'linux', 'darwin']) {
    const env = { ...original };
    clearCodexLaunchEnvironment(env, platform);
    assert.deepEqual(env, platform === 'win32' ? { PATH: 'keep', OTHER: 'value' } : original);
  }
});

test('モジュール読み込み後はspawnCommandとcaptureの子へ起動環境を継承しない', () => {
  const moduleUrl = new URL('../src/commands.js', import.meta.url).href;
  const script = `
    import { capture, spawnCommand } from ${JSON.stringify(moduleUrl)};
    const args = ['-e', 'console.log(JSON.stringify([process.env.CODEX_WINDOWS_REGISTERED_CORE ?? null, process.env.CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY ?? null, process.env.LAUNCH_TEST_KEEP]))'];
    console.log((await capture(process.execPath, args, process.cwd())).trim());
    const child = spawnCommand(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'] });
    child.stdout.pipe(process.stdout);
    await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', code => code === 0 ? resolve() : reject(new Error(String(code)))); });
  `;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8', windowsHide: true,
    env: { ...process.env, CODEX_WINDOWS_REGISTERED_CORE: '1', CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY: 'family', LAUNCH_TEST_KEEP: 'keep' },
  });
  const expected = process.platform === 'win32' ? [null, null, 'keep'] : ['1', 'family', 'keep'];
  assert.deepEqual(output.trim().split(/\r?\n/).map(line => JSON.parse(line)), [expected, expected]);
});

test('起動失敗は固定文と終了コードへ分類し、診断の原文を残さない', async () => {
  for (const [diagnostic, cause] of [
    ['registered Core launch requires an installed app', 'Codexアプリ専用のregistered Core起動に失敗（端末の初期セットアップでは解決しない可能性）'],
    ['registered Core setup has not completed', 'Codexアプリ専用のregistered Core起動に失敗（端末の初期セットアップでは解決しない可能性）'],
    ['orchestrator_helper_exit_nonzero', 'Windowsサンドボックスのセットアップ補助プロセスが失敗'],
    ['default_permissions requires', '権限プロファイルの設定が不整合'],
    ['Not logged in', 'Codexが未認証'],
    ['access is denied', 'アクセス拒否'],
    ['アクセスが拒否', 'アクセス拒否'],
    ['unknown failure', 'コマンドが失敗'],
  ]) {
    await assert.rejects(checkCommand(process.execPath, ['-e', `console.error(${JSON.stringify(diagnostic + ' secret-value')}); process.exit(7)`], process.cwd()),
      { message: `${cause} (終了コード 7)` });
  }
});

test('CLIのapprove --itemsは指定した項目だけを承認・予約し、省略時は残りを全件承認する', t => {
  const dir = mkdtempSync(join(root, 'agent-docs', 'approve-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(join(root, 'src'), join(dir, 'src'), { recursive: true });
  cpSync(join(root, 'package.json'), join(dir, 'package.json'));
  cpSync(join(root, 'test/fixtures/workflow.config.json'), join(dir, 'workflow.config.json'));
  const base = join(dir, 'data');
  const target = join(dir, 'target');
  const extra = join(dir, 'extra');
  mkdirSync(target);
  mkdirSync(extra);
  const state = create(target, '部分承認の確認', base);
  state.executables = { codex: process.execPath };
  const sandbox = join(target, 'sandbox');
  writeFileSync(sandbox, 'process.exit(0);\n');
  const pending = [
    { id: 'A1', gate: 'plan', action: '追加のパスを使う', effect: 'external', grants: { network: false, paths: [extra] } },
    { id: 'A2', gate: 'plan', action: 'ファイルを確認する' },
    { id: 'A3', gate: 'plan', action: 'ファイルを更新する' },
  ];
  Object.assign(state, { stage: 'execute', status: 'waiting', approval: { status: 'pending', items: [], pending, nextId: 4 } });
  save(state, base);
  const cli = (...args) => execFileSync(process.execPath, [join(dir, 'src', 'cli.js'), 'approve', state.id, ...args],
    { encoding: 'utf8', windowsHide: true });
  const conditionFile = join(dir, '条件.txt');
  writeFileSync(conditionFile, '確認は1回まで');
  const release = reserve(base, () => ({ id: '別の案件', paths: [extra] }));
  try {
    cli('--items', 'A2', conditionFile);
    const current = load(state.id, base);
    assert.equal(current.status, 'waiting');
    assert.deepEqual(current.approval.items.map(item => item.id), ['A2']);
    assert.equal(current.approval.items[0].conditions, '確認は1回まで');
    assert.deepEqual(current.approval.pending.map(item => item.id), ['A1', 'A3']);
    assert.deepEqual(current.grants?.paths ?? [], []);
  } finally { release(); }
  cli();
  const current = load(state.id, base);
  assert.equal(current.status, 'ready');
  assert.deepEqual(current.approval.pending, []);
  assert.deepEqual(current.approval.items.map(item => item.id), ['A2', 'A1', 'A3']);
  assert.deepEqual(current.grants.paths, [extra]);

  save(state, base);
  const tryApprove = (...args) => spawnSync(process.execPath, [join(dir, 'src', 'cli.js'), 'approve', state.id, ...args],
    { encoding: 'utf8', windowsHide: true });
  const invalid = tryApprove('--defer-rest');
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /approve <ID> .*--defer-rest/);
  assert.equal(load(state.id, base).status, 'waiting');
  const releaseDeferred = reserve(base, () => ({ id: '別の案件', paths: [extra] }));
  try {
    const approved = tryApprove('--items', 'A2', '--defer-rest', conditionFile);
    assert.equal(approved.status, 0, approved.stderr);
    assert.match(approved.stderr, /警告: A1: 外部への変更/);
    assert.equal(JSON.parse(approved.stdout).status, 'ready');
    const deferred = load(state.id, base);
    assert.deepEqual(deferred.approval.items.map(item => [item.id, item.conditions]), [['A2', '確認は1回まで']]);
    assert.deepEqual(deferred.approval.returned.map(item => item.id), ['A1', 'A3']);
    assert.deepEqual(deferred.grants?.paths ?? [], []);
  } finally { releaseDeferred(); }
});
