import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { answer, create, directory, load, retry, root, save, summary, validateResult } from '../src/workflow.js';
import { inEnvelopeScope, matchesEnvelopePath } from '../src/envelopes.js';
import { effectiveGate, gitPolicyInput, operationPolicy, readGitDelegation, repositoryDelegation } from '../src/delegation.js';
import { activeOperationPermits, clearOperationPermits, issueOperationPermits, matchOperations } from '../src/operations.js';
import { commandDecision, readTargetScript, reviewCommand } from '../src/escalation.js';
import { inputFor, loadStanding, run, runAgent, settleOperationRequest, step } from '../src/executor.js';
import { fakeCodex } from './fixtures/codex.js';

const check = async () => ({ ok: true });
const limits = async () => ({ limits: null, failure: null });
const result = { outcome: 'ok', cause: '', returnTo: 'none', summary: '完了', question: '', tasks: [],
  report: { scope: '対象', verification: '確認済み', remaining: 'なし', decisions: [] } };

function executeFixture(t) {
  const dir = mkdtempSync(join(root, 'agent-docs', 'envelope-run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, 'target');
  const base = join(dir, 'data');
  mkdirSync(target);
  const state = create(target, '承認枠を使う', base);
  state.stage = 'execute';
  state.tasks = [{ title: '操作', acceptance: '完了', status: 'pending' }];
  return { dir, base, state, target };
}

function commandFixture(t, gate) {
  const fixture = executeFixture(t);
  const path = 'run.js';
  const command = 'node run.js';
  writeFileSync(join(fixture.target, path), 'process.exit(0);');
  const item = { id: 'A1', class: 'command', gate, quota: { count: 2 }, target: {}, scripts: [path],
    pinned: { [path]: readTargetScript(path, fixture.target) } };
  fixture.state.approval = { status: 'approved', items: [item], pending: [], returned: [] };
  const operation = { item: item.id, class: 'command', command };
  const request = { ...result, outcome: 'permission', question: 'スクリプトを実行しますか', permission: { operations: [operation] } };
  return { ...fixture, item, command, operation, request };
}

test('範囲のglobは相対パスの階層と実パスを照合する', t => {
  const dir = mkdtempSync(join(root, 'agent-docs', 'envelope-path-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, 'target');
  const outside = join(dir, 'outside');
  mkdirSync(join(target, 'ops'), { recursive: true });
  mkdirSync(outside);
  const item = { scope: { paths: ['ops/**'] } };
  assert.equal(inEnvelopeScope(target, item, 'ops/gone.txt'), true);
  assert.equal(inEnvelopeScope(target, item, 'ops/sub/gone.txt'), true);
  assert.equal(inEnvelopeScope(target, item, 'ops/../gone.txt'), false);
  assert.equal(matchesEnvelopePath('ops/**/*.p?1', 'ops/deep/foo.ps1'), true);
  assert.equal(matchesEnvelopePath('ops/**/*.p?1', 'ops/foo.ps1'), true);
  assert.equal(matchesEnvelopePath('ops/*.ps1', 'ops/deep/foo.ps1'), false);
  assert.equal(matchesEnvelopePath('OPS/*.ps1', 'ops/foo.ps1'), process.platform === 'win32');
  try { symlinkSync(outside, join(target, 'ops', 'link'), 'junction'); }
  catch (error) {
    if (error.code !== 'EPERM') throw error;
    t.diagnostic('この環境ではjunctionを作成できません');
    return;
  }
  assert.equal(inEnvelopeScope(target, item, 'ops/link/gone.txt'), false);
});

test('Gitの方針は層・push URL・ブランチで決まり、複数の送信先は拒否する', async t => {
  const dir = mkdtempSync(join(root, 'agent-docs', 'envelope-policy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const folder = join(dir, 'repos');
  mkdirSync(folder);
  const git = (...args) => execFileSync('git', args, { cwd: dir, windowsHide: true });
  git('init', '--quiet');
  git('remote', 'add', 'origin', 'https://example.invalid/one');
  const url = 'https://example.invalid/write';
  git('remote', 'set-url', '--push', 'origin', url);
  const item = { class: 'git-push', gate: 'plan', target: { remote: 'origin', branch: 'main' } };
  const location = await repositoryDelegation(dir, folder);
  let policy = await readGitDelegation(dir, folder);
  assert.equal(policy.commit, 'auto');
  assert.equal((await operationPolicy(dir, item, policy)).policy, 'each');
  assert.equal(effectiveGate(item, 'each'), 'each');
  writeFileSync(join(dir, 'defaults.json'), JSON.stringify({ git: { commit: 'deny', push: 'deny' } }));
  writeFileSync(location.path, JSON.stringify({ repository: location.repository,
    git: { commit: 'each', push: [{ url, branch: 'main', policy: 'auto' }] } }));
  policy = await readGitDelegation(dir, folder);
  assert.equal(policy.commit, 'each');
  assert.equal((await operationPolicy(dir, item, policy)).policy, 'auto');
  assert.deepEqual((await gitPolicyInput(dir, policy)).push, [{ remote: 'origin', default: 'deny', branches: [{ branch: 'main', policy: 'auto' }] }]);
  git('remote', 'set-url', '--push', 'origin', 'https://example.invalid/other');
  assert.equal((await operationPolicy(dir, item, policy)).policy, 'deny');
  git('remote', 'set-url', '--push', '--add', 'origin', url);
  assert.match((await operationPolicy(dir, item, policy)).reason, /1件/);
  writeFileSync(location.path, JSON.stringify({ repository: location.repository, git: { commit: 'always' } }));
  const events = [];
  assert.equal((await readGitDelegation(dir, folder, (...event) => events.push(event))).commit, 'deny');
  assert.match(events[0][1].reason, /方針が不正/);
});

test('操作の要求には既存の枠と種類ごとの具体値が必要', () => {
  const state = { approval: { items: [{ id: 'A1', class: 'git-push' }] } };
  const push = { item: 'A1', class: 'git-push', commit: 'a'.repeat(40) };
  const result = operation => ({
    outcome: 'permission', cause: '', returnTo: 'none', summary: '操作を要求', question: 'pushが必要',
    tasks: [], permission: { operations: [operation] },
    report: { scope: '対象', verification: '確認済み', remaining: 'push', decisions: [] },
  });
  assert.doesNotThrow(() => validateResult(result(push), 'execute', state));
  for (const invalid of [{ ...push, commit: 'HEAD' }, { ...push, item: 'A2' }, { ...push, class: 'git-commit' }, { ...push, commit: undefined }]) {
    assert.throws(() => validateResult(result(invalid), 'execute', state), /具体値が不正/);
  }
});

test('Codexの構造化出力のオブジェクトは全フィールドをrequiredに含める', () => {
  function checkSchema(schema) {
    if (schema.properties) {
      assert.deepEqual([...schema.required].sort(), Object.keys(schema.properties).sort());
      assert.equal(schema.additionalProperties, false);
      for (const value of Object.values(schema.properties)) checkSchema(value);
    }
    if (schema.items) checkSchema(schema.items);
    for (const value of schema.anyOf ?? []) checkSchema(value);
  }
  for (const name of ['prereview', 'result']) {
    checkSchema(JSON.parse(readFileSync(join(root, 'src', name + '.schema.json'), 'utf8')));
  }
});

test('ローカルの履歴・変更ファイル・スクリプトの固定・消費を照合する', async t => {
  const dir = mkdtempSync(join(root, 'agent-docs', 'envelope-match-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, 'repo');
  const remote = join(dir, 'remote.git');
  mkdirSync(join(target, 'ops'), { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: target, windowsHide: true }).toString().trim();
  git('init', '--quiet', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  writeFileSync(join(target, 'ops', 'run.js'), 'process.exit(0);');
  git('add', '.');
  git('commit', '--quiet', '-m', 'initial');
  git('clone', '--quiet', '--bare', '.', remote);
  git('remote', 'add', 'origin', remote);
  writeFileSync(join(target, 'ops', 'changed'), 'ok');
  git('add', '.');
  git('commit', '--quiet', '-m', 'allowed');
  const head = git('rev-parse', 'HEAD');
  writeFileSync(join(target, 'ops', 'pending'), 'ok');
  writeFileSync(join(target, 'outside'), 'outside');
  const scope = { paths: ['ops/**'] };
  const items = [
    { id: 'A1', class: 'git-push', gate: 'plan', scope, quota: { count: 1 }, target: { remote: 'origin', branch: 'main' } },
    { id: 'A2', class: 'git-commit', gate: 'each', scope, quota: { count: 1 } },
    { id: 'A3', class: 'command', gate: 'plan', quota: { count: 3, costEur: 1 }, scripts: ['ops/run.js'],
      pinned: { 'ops/run.js': readTargetScript('ops/run.js', target) } },
  ];
  const state = { target, approval: { items } };
  const push = { item: 'A1', class: 'git-push', commit: head };
  const commit = { item: 'A2', class: 'git-commit', files: ['ops/pending'], message: 'changed' };
  const command = { item: 'A3', class: 'command', command: 'node ops/run.js', costEur: 0.6 };
  const results = await matchOperations(state, [push, commit, command, push, command]);
  assert.deepEqual(results.map(result => result.result), ['ok', 'ok', 'ok', 'ng', 'ng']);
  assert.match(results[0].command, /^git push --no-follow-tags origin /);
  assert.equal(results[0].gate, 'each');
  const shell = command => process.platform === 'win32'
    ? execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { cwd: target, windowsHide: true })
    : execFileSync('sh', ['-c', command], { cwd: target });
  shell(results[1].prepareCommand);
  shell(results[1].command);
  assert.equal(git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'), 'ops/pending');
  assert.match((await matchOperations(state, [{ ...commit, files: ['outside'] }]))[0].reason, /範囲外/);
  assert.match((await matchOperations(state, [{ ...command, command: 'node ops/run.js | other' }]))[0].reason, /単一/);
  writeFileSync(join(target, 'ops', 'run.js'), 'process.exit(1);');
  assert.match((await matchOperations(state, [command]))[0].reason, /固定/);
  git('add', 'outside');
  git('commit', '--quiet', '-m', 'outside');
  assert.match((await matchOperations(state, [{ ...push, commit: git('rev-parse', 'HEAD') }]))[0].reason, /範囲外/);
  git('remote', 'set-url', 'origin', join(dir, 'missing'));
  assert.equal((await matchOperations(state, [push]))[0].result, 'unverifiable');
});

test('枠による許可は同じセッションに渡り、実行記録がない再要求で止まる', async t => {
  const { state, base, request, command } = commandFixture(t, 'plan');
  await run(state, async (current, dir) => {
    writeFileSync(join(dir, 'invocation.json'), JSON.stringify({ sessionId: 'same-session' }));
    if (current.attempts === 2) {
      const input = inputFor(current);
      assert.match(input, /所有者が承認した枠A1に実行器が照合し合格した/);
      assert.doesNotMatch(input, /所有者が明示的に許可しました/);
      assert.ok(current.grants.commands.includes(command));
    }
    return request;
  }, base, undefined, check, limits);
  assert.equal(state.status, 'waiting');
  assert.match(state.question, /実行を確認できません/);
  assert.equal(state.approval.usage.A1.count, 1);
  assert.equal(summary(state, base, true).approvalUsage[0].operations[0].permits[0].status, 'unknown');
  assert.ok(!state.grants.commands.includes(command));
  assert.equal(await settleOperationRequest(state, base, { owner: true }), true);
  assert.equal(state.approval.usage.A1.count, 2);
  assert.equal(state.approval.usage.A1.operations.length, 2);
  assert.equal(state.grants.operations[0].owner, true);
});

test('個別承認は再照合し、回答だけでは操作を許可しない', async t => {
  const { state, base, request, command, target } = commandFixture(t, 'each');
  await step(state, async () => request, base, check, limits);
  assert.equal(state.permission.match[0].gate, 'each');
  assert.equal(state.approval.usage, undefined);
  writeFileSync(join(target, 'run.js'), 'process.exit(1);');
  assert.equal(await settleOperationRequest(state, base, { owner: true }), false);
  assert.equal(state.status, 'waiting');
  writeFileSync(join(target, 'run.js'), 'process.exit(0);');
  answer(state, '調査を続ける', base);
  assert.equal(state.grants?.operations, undefined);
  await step(state, async () => request, base, check, limits);
  assert.equal(await settleOperationRequest(state, base, { owner: true }), true);
  assert.match(state.answers.at(-1).answer, /所有者が明示的に許可しました/);
  assert.ok(state.grants.commands.includes(command));
  assert.equal(state.approval.usage.A1.count, 1);
});

test('残量0の個別許可は未開始なら追加消費と再承認なしで引き継ぐ', async t => {
  const { state, base, request, item, operation } = commandFixture(t, 'each');
  item.quota = { count: 1, costEur: 1 };
  operation.costEur = 1;
  await step(state, async () => request, base, check, limits);
  assert.equal(await settleOperationRequest(state, base, { owner: true }), true);
  clearOperationPermits(state);
  state.status = 'waiting';
  state.permission = request.permission;
  const results = await Promise.all([settleOperationRequest(state, base), settleOperationRequest(state, base)]);
  assert.deepEqual(results.sort(), [false, true]);
  assert.equal(state.approval.usage.A1.count, 1);
  assert.equal(state.approval.usage.A1.costEur, 1);
  assert.equal(state.approval.usage.A1.operations.length, 1);
  assert.equal(state.approval.usage.A1.operations[0].permits.length, 2);
  await step(state, async current => {
    assert.equal(activeOperationPermits(current).length, 1);
    assert.match(inputFor(current), /追加発行の残量が0でも条件を守って使えます/);
    assert.match(inputFor(current), /"remainingCount":0/);
    assert.match(inputFor(current), /所有者が明示的に許可しました/);
    return result;
  }, base, check, limits);
  assert.equal(state.stage, 'review');
});

test('先行操作だけで試行を終えると後続操作は回答待ちになる', async t => {
  const { state, base, item, target, request, operation } = commandFixture(t, 'plan');
  const path = 'publish.js';
  writeFileSync(join(target, 'run.js'), "import('node:fs').then(fs => fs.writeFileSync('ran.txt', 'done'));");
  item.pinned['run.js'] = readTargetScript('run.js', target);
  writeFileSync(join(target, path), "import('node:fs').then(fs => fs.writeFileSync('published.txt', 'done'));");
  state.approval.items.push({ ...item, id: 'A2', quota: { count: 1 }, scripts: [path], pinned: { [path]: readTargetScript(path, target) } });
  const publish = { ...operation, item: 'A2', command: 'node publish.js' };
  await step(state, async () => ({ ...request, permission: { operations: [operation, publish] } }), base, check, limits);
  await step(state, async current => {
    assert.equal(activeOperationPermits(current).length, 2);
    execFileSync(process.execPath, ['run.js'], { cwd: target });
    return { ...request, permission: { operations: [publish] } };
  }, base, check, limits);
  assert.equal(state.status, 'waiting');
  assert.equal(state.stage, 'execute');
  assert.match(state.question, /実行を確認できません/);
  assert.equal(state.approval.usage.A2.count, 1);
  assert.equal(await settleOperationRequest(state, base, { owner: true }), false);
  assert.equal(readFileSync(join(target, 'ran.txt'), 'utf8'), 'done');
  assert.throws(() => readFileSync(join(target, 'published.txt')), { code: 'ENOENT' });
});

test('旧形式の消費・費用記録を維持して再発行を止める', async t => {
  const { state, base, operation, request } = commandFixture(t, 'plan');
  state.approval.usage = { A1: { count: 1, costEur: 1, operations: [{ ...operation, costEur: 1, result: '許可済み' }] } };
  const recorded = structuredClone(state.approval.usage);
  await step(state, async () => request, base, check, limits);
  assert.equal(state.status, 'waiting');
  assert.match(state.question, /実行を確認できません/);
  assert.deepEqual(load(state.id, base).approval.usage, recorded);
});

for (const changed of ['スクリプト', '対象', '承認条件', '失効']) {
  test(`未開始の許可を再照合する時に${changed}を確認する`, async t => {
    const { state, base, request, item, target, dir } = commandFixture(t, 'plan');
    await step(state, async () => request, base, check, limits);
    if (changed === 'スクリプト') writeFileSync(join(target, 'run.js'), 'process.exit(1);');
    if (changed === '対象') state.target = dir;
    if (changed === '承認条件') item.stopWhen = ['所有者に確認する'];
    if (changed === '失効') state.approval.returned.push(item);
    clearOperationPermits(state);
    state.status = 'waiting';
    state.permission = request.permission;
    assert.equal(await settleOperationRequest(state, base), false);
    assert.equal(state.stage, 'execute');
    assert.equal(state.status, 'waiting');
    assert.equal(state.permission.match[0].carry, true);
    assert.equal(state.permission.match[0].result, 'ng');
    assert.equal(state.approval.usage.A1.count, 1);
  });
}

for (const recovery of ['自動回復', '再起動', 'セッション不一致', '開始後の中断']) {
  test(`利用枠で待機した許可の${recovery}`, async t => {
    const { state, base, request, command, item } = commandFixture(t, 'plan');
    item.quota.count = 1;
    await step(state, async (_current, dir) => {
      writeFileSync(join(dir, 'invocation.json'), JSON.stringify({ sessionId: 'original' }));
      return request;
    }, base, check, limits);
    const now = 1_800_000_000_000;
    let recover = false;
    const readLimits = async () => recover ? limits() : { limits: { primary: { usedPercent: 100, resetsAt: now / 1000 + 1 } }, failure: null };
    let runs = 0;
    const runner = async current => {
      runs++;
      assert.equal(current.session?.sessionId, recovery === 'セッション不一致' ? undefined : 'original');
      assert.equal(activeOperationPermits(current)[0].command, command);
      assert.equal(load(current.id, base).approval.usage.A1.operations[0].permits.at(-1).status, 'unknown');
      return { ...result, outcome: 'question', question: '試験終了' };
    };
    if (recovery === '自動回復') {
      await run(state, runner, base, undefined, check, readLimits, undefined,
        { waitLimits: true, now: () => now, wait: async () => {
          const saved = load(state.id, base);
          assert.equal(saved.session.sessionId, 'original');
          assert.equal(saved.status, 'limited');
          assert.equal(summary(saved, base).operationPermits[0].status, 'unused');
          recover = true;
        } });
    } else {
      await step(state, runner, base, check, readLimits);
      assert.equal(state.status, 'limited');
      const saved = load(state.id, base);
      if (recovery === 'セッション不一致') saved.session.sessionId = 'different';
      recover = true;
      retry(saved, base);
      if (recovery === '開始後の中断') {
        let interrupted;
        await step(saved, async () => {
          runs++;
          interrupted = load(saved.id, base);
          assert.equal(interrupted.status, 'running');
          throw new Error('プロセスが中断しました');
        }, base, check, readLimits);
        assert.equal(saved.status, 'waiting');
        assert.match(saved.question, /実行を確認/);
        retry(interrupted, base);
        await step(interrupted, async () => { runs++; return result; }, base, check, readLimits);
        assert.equal(interrupted.status, 'waiting');
        assert.match(interrupted.question, /開始済み/);
      } else {
        await step(saved, runner, base, check, readLimits);
      }
    }
    const usage = load(state.id, base).approval.usage.A1;
    assert.equal(usage.count, 1);
    assert.equal(usage.operations.length, 1);
    assert.equal(usage.operations[0].permits.length, recovery === 'セッション不一致' ? 2 : 1);
    assert.equal(runs, 1);
  });
}

for (const [mode, expected] of [['着手後に終了イベントなし', 'executed'], ['着手後に失敗', 'executed'],
  ['サブエージェントの開始通知なし', 'unknown'], ['拒否', 'denied']]) {
  test(`試行を渡す前に開始を保存し、${mode}を記録する`, async t => {
    const { state, base, dir, request, command, target, item: envelope } = commandFixture(t, 'plan');
    if (mode === 'サブエージェントの開始通知なし') {
      writeFileSync(join(target, 'run.js'), "import('node:fs').then(fs => fs.writeFileSync('ran.txt', 'done'));");
      envelope.pinned['run.js'] = readTargetScript('run.js', target);
    }
    await step(state, async () => request, base, check, limits);
    const attempt = join(dir, 'attempt');
    const fake = join(dir, 'fake.cjs');
    mkdirSync(attempt);
    const item = { type: 'commandExecution', id: 'command', command, status: 'inProgress', processId: '42' };
    const notification = mode === '拒否'
      ? `notify('item/autoApprovalReview/completed', { threadId: 'fake', turnId: 'turn',
        action: { command: ${JSON.stringify(command)} }, review: { status: 'denied', rationale: '停止条件' } });`
      : mode === 'サブエージェントの開始通知なし' ? "require('node:child_process').execFileSync(process.execPath, ['run.js']);"
      : `notify('item/started', { threadId: 'child', item: ${JSON.stringify(item)} });` +
        (mode === '着手後に失敗' ? `notify('item/completed', { threadId: 'child', item: ${JSON.stringify({ ...item, status: 'failed', exitCode: 1 })} });` : '');
    fakeCodex(fake, `
      const saved = JSON.parse(fs.readFileSync(${JSON.stringify(join(directory(state.id, base), 'state.json'))}, 'utf8'));
      if (saved.approval.usage.A1.operations[0].permits.at(-1).status !== 'unknown') process.exit(2);
      ${notification}
      finish({});
    `);
    state.attempts++;
    await runAgent(state, attempt, process.execPath, [fake], undefined, base);
    const usage = load(state.id, base).approval.usage.A1;
    assert.equal(usage.count, 1);
    assert.equal(usage.operations[0].permits.at(-1).status, expected);
    if (mode === 'サブエージェントの開始通知なし') assert.equal(readFileSync(join(target, 'ran.txt'), 'utf8'), 'done');
    clearOperationPermits(state);
    state.status = 'waiting';
    state.permission = request.permission;
    assert.equal(await settleOperationRequest(state, base), expected === 'executed');
    assert.equal(state.approval.usage.A1.count, expected === 'executed' ? 2 : 1);
  });
}

test('実行器によるcommandの許可は照合だけでは第1層に入らない', async t => {
  const { state, target, operation, command } = commandFixture(t, 'plan');
  const matches = await matchOperations(state, [operation]);
  issueOperationPermits(state, matches, 'executor', false);
  state.attempts++;
  assert.equal(state.grants.commands, undefined);
  assert.equal(state.approval.usage.A1.count, 0);
  assert.equal(state.approval.usage.A1.operations[0].counted, false);
  const choice = commandDecision(state, command, target);
  assert.equal(choice.decision, 'decline');
  assert.equal(choice.reviewRequest.permit.operation.item, 'A1');
  const approved = await reviewCommand(state, choice, async input => {
    assert.match(input, /停止条件/);
    return { decision: 'allow', approvalId: 'A1', riskLevel: 'low' };
  });
  assert.equal(approved.layer, 2);
  assert.equal(commandDecision(state, 'node  run.js', target).reviewRequest, undefined);
});

test('実装の前後にHEADを記録し、範囲内commitを数えて範囲外で止める', async t => {
  const { state, target, base } = executeFixture(t);
  const git = (...args) => execFileSync('git', args, { cwd: target, windowsHide: true }).toString().trim();
  git('init', '--quiet');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  mkdirSync(join(target, 'ops'));
  const commit = (file, contents) => {
    writeFileSync(join(target, file), contents);
    git('add', '--', file);
    git('commit', '--quiet', '-m', file);
  };
  commit('initial', 'initial');
  const initial = git('rev-parse', 'HEAD');
  state.approval = { status: 'approved', pending: [], returned: [], items: [
    { id: 'A1', class: 'git-commit', gate: 'plan', scope: { paths: ['ops/**'] }, quota: { count: 2 }, target: {} },
  ] };
  await step(state, async () => {
    commit('ops/one', '1');
    commit('ops/two', '2');
    commit('outside', '3');
    return result;
  }, base, check, limits);
  assert.equal(state.status, 'waiting');
  assert.equal(state.stage, 'execute');
  assert.match(state.question, /outside/);
  assert.equal(state.approval.usage.A1.count, 2);
  const path = join(base, state.id, 'attempt-0001');
  assert.equal(JSON.parse(readFileSync(join(path, 'before.json'))).git.head, initial);
  assert.equal(JSON.parse(readFileSync(join(path, 'after.json'))).git.head, git('rev-parse', 'HEAD'));
});

test('常設の枠は対象の記録から読み込み、スクリプトを初回に固定する', async t => {
  const { dir, target, base, state, item, operation } = commandFixture(t, 'plan');
  const folder = join(dir, 'repos');
  mkdirSync(folder);
  execFileSync('git', ['init', '--quiet', target], { windowsHide: true });
  const location = await repositoryDelegation(target, folder);
  const { pinned, ...standing } = { ...item, id: 'R1' };
  const pending = { ...operation, item: 'R1' };
  writeFileSync(location.path, JSON.stringify({ repository: location.repository, envelopes: [standing] }));
  await loadStanding(state, base, folder);
  assert.equal((await matchOperations(state, [pending]))[0].result, 'ok');
  writeFileSync(join(target, 'run.js'), 'process.exit(1);');
  assert.match((await matchOperations(state, [pending]))[0].reason, /固定/);
  writeFileSync(location.path, JSON.stringify({ repository: location.repository, envelopes: [standing, standing] }));
  await loadStanding(state, base, folder);
  assert.match((await matchOperations(state, [pending]))[0].reason, /承認済み/);
});
