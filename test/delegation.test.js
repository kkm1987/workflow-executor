import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readPathDelegation, repositoryDelegation } from '../src/delegation.js';
import { canonicalDirectory, reserve } from '../src/locking.js';
import { create, root } from '../src/workflow.js';
import { run } from '../src/executor.js';

test('Gitの共通ディレクトリを共有し、不正な委任記録は無視する', async t => {
  const dir = mkdtempSync(join(root, 'agent-docs', 'delegation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  const linked = join(dir, 'linked');
  const metadata = join(repo, '.git', 'worktrees', 'linked');
  execFileSync('git', ['init', '--quiet', repo]);
  // 本物のworktreeは作らず、Gitが共通ディレクトリを解決するための記録を再現する。
  mkdirSync(linked);
  mkdirSync(metadata, { recursive: true });
  writeFileSync(join(linked, '.git'), 'gitdir: ' + metadata.replaceAll('\\', '/') + '\n');
  writeFileSync(join(metadata, 'commondir'), '../..\n');
  writeFileSync(join(metadata, 'HEAD'), 'ref: refs/heads/main\n');
  const policy = await repositoryDelegation(repo, dir);
  assert.equal(policy.repository, canonicalDirectory(join(repo, '.git')));
  assert.match(policy.path, /repo-[a-f0-9]{8}\.json$/);
  assert.deepEqual(await repositoryDelegation(linked, dir), policy);
  assert.equal(await readPathDelegation(linked, dir), null);
  writeFileSync(policy.path, JSON.stringify({ repository: policy.repository, autoGrantPaths: [repo] }));
  assert.deepEqual(await readPathDelegation(linked, dir), { path: policy.path, scopes: [canonicalDirectory(repo)] });
  writeFileSync(policy.path, JSON.stringify({ repository: dir, autoGrantPaths: [repo] }));
  assert.equal(await readPathDelegation(linked, dir), null);
  writeFileSync(policy.path, '{');
  assert.equal(await readPathDelegation(linked, dir), null);
});

for (const mode of ['範囲内', '範囲外も含む', 'ネットワーク', 'コマンド', '別名で範囲外', '予約競合']) {
  test('自動許可: ' + mode, async t => {
    const dir = mkdtempSync(join(root, 'agent-docs', 'auto-grant-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const repo = join(dir, 'repo');
    const scope = join(dir, 'scope');
    const inside = join(scope, 'fixtures');
    const outside = join(dir, 'outside');
    const base = join(dir, 'data');
    execFileSync('git', ['init', '--quiet', repo]);
    mkdirSync(inside, { recursive: true });
    mkdirSync(outside);
    const policy = await repositoryDelegation(repo, dir);
    writeFileSync(policy.path, JSON.stringify({ repository: policy.repository, autoGrantPaths: [scope] }));
    const paths = [inside];
    if (mode === '範囲外も含む') paths.push(outside);
    if (mode === '別名で範囲外') {
      const alias = join(scope, 'alias');
      symlinkSync(outside, alias, process.platform === 'win32' ? 'junction' : 'dir');
      paths.push(alias);
    }
    const state = create(repo, '許可の動作確認', base);
    state.stage = 'execute';
    state.tasks = [{ title: '実装', acceptance: '確認する', status: 'pending' }];
    const release = reserve(base, () => ({ id: state.id, paths: [repo] }));
    const conflict = mode === '予約競合' ? reserve(base, () => ({ id: '別案件', paths: [inside] })) : null;
    const report = { scope: '権限', decisions: [], verification: '確認した', remaining: 'なし' };
    const result = { returnTo: 'none', outcome: 'permission', cause: '', summary: '保留中', question: '許可してください',
      tasks: [], report, permission: { paths, network: mode === 'ネットワーク', commands: mode === 'コマンド' ? ['node tool.js'] : [] } };
    let calls = 0;
    let checked = 0;
    try {
      await run(state, async current => {
        assert.equal(current.stage, 'execute');
        if (++calls === 1) return result;
        assert.throws(() => reserve(base, () => ({ id: '第三の案件', paths: [inside] })), /競合/);
        return { ...result, returnTo: 'execute', outcome: 'question', question: '続行を確認' };
      }, base, undefined, async () => ({ ok: true }), async () => ({ limits: null }), undefined,
      { extendReservation: release.extend, delegationFolder: dir, grantCheck: async (_state, resolved) => {
        checked++;
        assert.deepEqual(resolved.map(canonicalDirectory), [canonicalDirectory(inside)]);
      } });
      assert.equal(state.status, 'waiting', state.error);
      const granted = mode === '範囲内';
      assert.equal(calls, granted ? 2 : 1);
      assert.equal(checked, granted ? 1 : 0);
      assert.deepEqual((state.grants?.paths ?? []).map(canonicalDirectory), granted ? [canonicalDirectory(inside)] : []);
      const events = readFileSync(join(base, state.id, 'events.jsonl'), 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
      const event = events.find(item => item.type === 'auto_grant');
      if (granted) {
        assert.deepEqual(state.grants.sources, ['auto:' + canonicalDirectory(scope)]);
        assert.equal(event.detail.policy, policy.path);
        assert.deepEqual(event.detail.scopes, [canonicalDirectory(scope)]);
      } else assert.equal(event, undefined);
    } finally {
      conflict?.();
      release();
    }
  });
}
