import { capture } from './commands.js';
import { createHash } from 'node:crypto';
import { effectiveGate, operationPolicy, readGitDelegation } from './delegation.js';
import { commandGrantHash, readTargetScript, resolveScript } from './escalation.js';
import { envelopeContext, inEnvelopeScope, normalizeEnvelopePath } from './envelopes.js';

const git = (target, args) => capture('git', args, target, 15_000, {
  ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never',
  GIT_ALLOW_PROTOCOL: 'file:git:http:https:ssh', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
});
const splitPaths = text => text.split('\0').filter(Boolean);
const bad = reason => ({ result: 'ng', reason });
const urlHash = url => createHash('sha256').update(url).digest('hex');
const quote = value => "'" + (process.platform === 'win32' ? value.replaceAll("'", "''") : value.replaceAll("'", "'\\''")) + "'";
const refWord = value => /^[a-zA-Z0-9_.\/:-]+$/.test(value) ? value : quote(value);
const gitPrefix = async target => (await git(target, ['rev-parse', '--show-prefix'])).replace(/\r?\n$/, '');
const relativeGitPath = (prefix, path) => path.startsWith(prefix) && !path.includes('\\') ? path.slice(prefix.length) : null;

export const approvedEnvelopes = state => [
  ...(state.approval?.items ?? []).filter(item => item.class &&
    ![...(state.approval.pending ?? []), ...(state.approval.returned ?? [])].some(other => other.id === item.id)),
  ...(envelopeContext.get(state)?.standing ?? []).map(item => ({
    ...item, pinned: state.approval?.standingPins?.[item.id],
  })),
];

export async function remoteHead(target, url, branch) {
  const ref = 'refs/heads/' + branch;
  const output = await git(target, ['ls-remote', '--refs', '--', url, ref]);
  const line = output.split(/\r?\n/).find(line => line.split('\t')[1] === ref);
  return line?.split('\t')[0] ?? null;
}

async function isAncestor(target, before, after) {
  try { await git(target, ['merge-base', '--is-ancestor', before, after]); return true; }
  catch (error) {
    if (error.code === 1) return false;
    throw error;
  }
}

async function commitsBetween(target, before, after) {
  const rev = before ? before + '..' + after : after;
  return (await git(target, ['rev-list', '--reverse', rev, '--'])).trim().split(/\r?\n/).filter(Boolean);
}

async function commitFiles(target, commit) {
  return [...new Set(splitPaths(await git(target, ['diff-tree', '--no-commit-id', '--name-only', '--no-renames', '--no-relative',
    '--root', '-m', '-r', '-z', commit, '--'])))];
}

async function checkPush(target, item, operation, url) {
  const { remote, branch } = item.target;
  if (remote.startsWith('-') || /[\x00\r\n]/.test(remote + branch)) return bad('送信先の名前が不正です');
  const ref = 'refs/heads/' + branch;
  try { await git(target, ['check-ref-format', ref]); }
  catch (error) { if (error.code === 1) return bad('ブランチ名が不正です'); throw error; }
  try {
    const recurse = (await git(target, ['config', '--get', 'push.recurseSubmodules'])).trim();
    if (['on-demand', 'only'].includes(recurse)) return bad('Gitの設定でサブモジュールにもpushされます');
  } catch (error) { if (error.code !== 1) throw error; }
  const before = await remoteHead(target, url, branch);
  if (!before) return bad('送信先のブランチが存在しません');
  const commit = operation.commit.toLowerCase();
  for (const id of [before, commit]) {
    try {
      if ((await git(target, ['cat-file', '-t', id])).trim() !== 'commit') return bad('対象はcommitではありません');
    } catch (error) {
      if (error.code === 128) return bad('送信先の先頭または要求されたcommitがローカルにありません');
      throw error;
    }
  }
  if (!await isAncestor(target, before, commit)) return bad('fast-forwardではありません');
  const commits = await commitsBetween(target, before, commit);
  const files = new Set();
  for (const id of commits) {
    for (const path of await commitFiles(target, id)) files.add(path);
  }
  const prefix = await gitPrefix(target);
  if ([...files].some(file => !inEnvelopeScope(target, item, relativeGitPath(prefix, file)))) {
    return { ...bad('pushに範囲外のファイルが含まれます'), files: [...files] };
  }
  return { command: 'git push --no-follow-tags ' + refWord(remote) + ' ' + refWord(commit + ':' + ref), before, urlHash: urlHash(url), commit, files: [...files] };
}

async function checkCommit(target, item, operation) {
  const files = operation.files.map(path => path.replaceAll('\\', '/'));
  if (new Set(files).size !== files.length || files.some(file => !inEnvelopeScope(target, item, file))) {
    return bad('commitに重複または範囲外のファイルが含まれます');
  }
  const entries = splitPaths(await git(target, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all']));
  const prefix = await gitPrefix(target);
  const changed = new Map(entries.map(entry => [relativeGitPath(prefix, entry.slice(3)), entry.slice(0, 2)]));
  if (files.some(file => !changed.has(file))) return bad('変更されていないファイルが含まれます');
  if (operation.message.includes('\0') || files.some(file => file.includes('\0'))) return bad('commitの引数が不正です');
  const untracked = files.filter(file => changed.get(file) === '??');
  return { command: 'git --literal-pathspecs commit --only --cleanup=verbatim -m ' + quote(operation.message) + ' -- ' + files.map(quote).join(' '),
    ...(untracked.length ? { prepareCommand: 'git --literal-pathspecs add --intent-to-add -- ' + untracked.map(quote).join(' ') } : {}), files };
}

function checkCommand(target, item, operation, used) {
  const sum = used.costEur + (operation.costEur ?? 0);
  const limit = item.quota.costEur;
  if (!Number.isFinite(sum) || (limit != null && (operation.costEur == null || sum - limit > Number.EPSILON * sum))) {
    return bad('申告費用が不足しているか上限を超えています');
  }
  // シェル展開、リダイレクト、連結を含まない、スクリプトを起動する単一のコマンドに限る。
  const word = String.raw`(?:"[^"$%\x60\r\n]*"|'[^'%\r\n]*'|[\w./:\\=+@,-]+)`;
  const shellFlags = '(?: +(?:-NoProfile|-NoLogo|-NonInteractive|-ExecutionPolicy +(?:Bypass|RemoteSigned|AllSigned|Restricted|Unrestricted|Default)))*';
  const launcher = '(?:& *|(?:node|python3?)(?:\\.exe)? +|(?:pwsh|powershell)(?:\\.exe)?' + shellFlags + ' +-File +)';
  const launch = new RegExp('^' + launcher + word + '(?: +' + word + ')*$', 'i');
  if (!launch.test(operation.command) || /[;&|<>\r\n]/.test(operation.command.slice(1))) return bad('単一のスクリプト起動として照合できません');
  const script = resolveScript(operation.command, target, target);
  if (!script || !item.scripts.some(path => item.pinned?.[path]?.path === script.path && item.pinned[path].hash === script.hash)) {
    return bad('承認時に固定したスクリプトと一致しません');
  }
  if (item.scope && !inEnvelopeScope(target, item, item.scripts.find(path => item.pinned[path]?.path === script.path))) {
    return bad('スクリプトが範囲外です');
  }
  return { command: operation.command, scriptHash: commandGrantHash(script) };
}

function pinStandingScripts(state, item) {
  state.approval ??= { status: 'approved', items: [], pending: [], returned: [], nextId: 1 };
  state.approval.standingPins ??= {};
  item.pinned = state.approval.standingPins[item.id] ??= {};
  for (const path of item.scripts) {
    if (Object.hasOwn(item.pinned, path)) continue;
    let script = null;
    try {
      if (normalizeEnvelopePath(state.target, path)) {
        const { path: real, hash } = readTargetScript(path, state.target);
        script = { path: real, hash };
      }
    } catch {}
    Object.defineProperty(item.pinned, path, { value: script, enumerable: true, configurable: true });
  }
}

export async function matchOperations(state, operations, log = () => {}) {
  const items = approvedEnvelopes(state);
  const policy = await readGitDelegation(state.target, envelopeContext.get(state)?.folder, log);
  const usage = new Map();
  const matches = [];
  for (const operation of operations) {
    const item = items.find(entry => entry.id === operation.item && entry.class === operation.class);
    const used = usage.get(operation.item) ?? { count: 0, costEur: 0, ...state.approval?.usage?.[operation.item] };
    let match;
    if (!item) match = bad('承認済みの枠がありません');
    else if (used.count >= item.quota.count) match = bad('回数の上限に達しています');
    else {
      try {
        const resolved = await operationPolicy(state.target, item, policy);
        const gate = effectiveGate(item, resolved.policy);
        if (gate === 'deny') match = bad(resolved.reason ?? 'Gitの方針が不許可です');
        else {
          if (item.id.startsWith('R') && item.class === 'command') pinStandingScripts(state, item);
          const detail = operation.class === 'git-push' ? await checkPush(state.target, item, operation, resolved.url)
            : operation.class === 'git-commit' ? await checkCommit(state.target, item, operation)
              : checkCommand(state.target, item, operation, used);
          match = { gate, policy: resolved.policy, result: 'ok', ...detail, target: item.target };
        }
      } catch (error) {
        match = { result: 'unverifiable', reason: 'Gitまたは実パスを確認できません' + (error.code ? ' (' + error.code + ')' : '') };
      }
    }
    if (match.result === 'ok') usage.set(operation.item, { count: used.count + 1, costEur: used.costEur + (operation.costEur ?? 0) });
    const { urlHash, ...report } = match;
    log('operation_matched', { operation, ...report });
    matches.push({ operation, ...match });
  }
  return matches;
}

export function consumeOperation(state, permit, result = '許可済み') {
  state.approval ??= { status: 'approved', items: [], pending: [], returned: [], nextId: 1 };
  state.approval.usage ??= {};
  const id = permit.operation.item;
  const usage = state.approval.usage[id] ??= { count: 0, costEur: 0, operations: [] };
  usage.count++;
  usage.costEur += permit.operation.costEur ?? 0;
  usage.operations.push({ at: new Date().toISOString(), ...permit.operation, command: permit.command,
    attempt: state.attempts, sessionId: permit.sessionId ?? null, result });
}

export function permitText(permit) {
  const reason = permit.owner ? '所有者が明示的に許可しました'
    : '所有者が承認した枠' + permit.operation.item + 'に実行器が照合し合格した';
  return permit.operation.item + ' ' + permit.command + '（' + reason + '）' +
    (permit.prepareCommand ? '\n先に未追跡ファイルを登録: ' + permit.prepareCommand : '');
}

export function issueOperationPermits(state, matches, reviewer, owner) {
  state.grants ??= {};
  const permits = matches.map(match => ({ ...match, owner, forAttempt: state.attempts + 1,
    sessionId: state.session?.sessionId ?? null,
    reviewRequired: match.operation.class === 'command' && reviewer === 'executor' }));
  state.grants.operations = permits;
  for (const permit of permits) {
    if (permit.reviewRequired) continue;
    const commands = [permit.prepareCommand, permit.command].filter(Boolean);
    permit.addedCommands = commands.filter(command => !(state.grants.commands ?? []).includes(command));
    state.grants.commands = [...(state.grants.commands ?? []), ...permit.addedCommands];
    consumeOperation(state, permit);
    state.grants.sources = [...new Set([...(state.grants.sources ?? []), 'envelope:' + permit.operation.item])];
  }
  return permits;
}

export function clearOperationPermits(state) {
  const permits = state.grants?.operations;
  if (!permits?.length) return;
  const added = new Set(permits.flatMap(permit => permit.addedCommands ?? []));
  state.grants.commands = (state.grants.commands ?? []).filter(command => !added.has(command));
  delete state.grants.operations;
}

export function activeOperationPermits(state) {
  return (state.grants?.operations ?? []).filter(permit => permit.forAttempt === state.attempts &&
    (!permit.sessionId || permit.sessionId === state.session?.sessionId));
}

export function operationApprovalView(matches) {
  return matches.map(({ urlHash, scriptHash, ...match }) => match);
}

export function envelopeUsage(state, includeOperations = false) {
  const items = [...(state.approval?.pending ?? []), ...(state.approval?.items ?? []), ...(state.approval?.returned ?? []),
    ...(envelopeContext.get(state)?.standing ?? [])].filter(item => item.class);
  return items.filter((item, index) => items.findIndex(other => other.id === item.id) === index).map(({ id, class: kind, quota }) => {
    const used = state.approval?.usage?.[id];
    return { id, class: kind, quota, count: used?.count ?? 0, declaredCostEur: used?.costEur ?? 0,
      remainingCount: Math.max(0, quota.count - (used?.count ?? 0)),
      ...(quota.costEur == null ? {} : { remainingDeclaredCostEur: Math.max(0, quota.costEur - (used?.costEur ?? 0)) }),
      ...(includeOperations ? { operations: used?.operations ?? [] } : {}) };
  });
}

export function gitEnvelopes(state) {
  return [...(state.approval?.items ?? []), ...(state.approval?.returned ?? []), ...(state.approval?.pending ?? []),
    ...(envelopeContext.get(state)?.standing ?? [])].filter(item => ['git-commit', 'git-push'].includes(item.class));
}

export async function captureGitState(state, items, log) {
  const target = state.target;
  let head = null;
  let headError = false;
  try { head = (await git(target, ['rev-parse', '--verify', 'HEAD'])).trim(); }
  catch {
    try {
      const ref = (await git(target, ['symbolic-ref', 'HEAD'])).trim();
      try { await git(target, ['show-ref', '--verify', '--quiet', ref]); headError = true; }
      catch (error) { headError = error.code !== 1; }
    } catch { headError = true; }
  }
  const policy = await readGitDelegation(target, envelopeContext.get(state)?.folder, log);
  const destinations = new Map(items.filter(item => item.class === 'git-push')
    .map(item => [JSON.stringify(item.target), item]));
  const remotes = await Promise.all([...destinations.values()].map(async item => {
    const destination = item.target;
    try {
      const { url } = await operationPolicy(target, item, policy);
      if (!url) throw new Error('push URLが1件に定まりません');
      return { ...destination, urlHash: urlHash(url), head: await remoteHead(target, url, destination.branch) };
    } catch { return { ...destination, error: 'リモートの先頭を確認できません' }; }
  }));
  return { head, ...(headError ? { headError: 'HEADを確認できません' } : {}), remotes, commitPolicy: policy.commit };
}

export async function auditGitState(state, before, after, log) {
  const problems = [];
  const notices = [...before.remotes, ...after.remotes].filter(entry => entry.error);
  if (notices.length) {
    state.gitAuditWarnings = notices;
    log('git_audit_unverifiable', { attempt: state.attempts, remotes: notices });
  } else delete state.gitAuditWarnings;
  const target = state.target;
  const permits = activeOperationPermits(state);
  for (const [index, remote] of after.remotes.entries()) {
    const original = before.remotes[index];
    if (remote.error || original.error || (original.urlHash === remote.urlHash && original.head === remote.head)) continue;
    if (!permits.some(permit => permit.operation.class === 'git-push' && permit.target.remote === remote.remote &&
        permit.target.branch === remote.branch && permit.commit === remote.head &&
        permit.urlHash === remote.urlHash && original.urlHash === remote.urlHash)) {
      problems.push({ reason: '許可していないpushまたは送信先の変更', remote: remote.remote, branch: remote.branch, before: original.head, after: remote.head });
    }
  }
  if (before.headError || after.headError) problems.push({ reason: 'HEADを確認できません', before: before.head, after: after.head });
  else if (before.head !== after.head) {
    try {
      if (before.head && (!after.head || !await isAncestor(target, before.head, after.head))) {
        problems.push({ reason: 'Gitの履歴が書き換わりました', before: before.head, after: after.head });
      } else if (after.head) {
        const commits = await commitsBetween(target, before.head, after.head);
        const prefix = await gitPrefix(target);
        const items = approvedEnvelopes(state)
          .filter(item => item.class === 'git-commit' && effectiveGate(item, after.commitPolicy) === 'plan');
        const checked = new Set();
        for (const commit of commits) {
          const changed = await commitFiles(target, commit);
          const files = changed.map(file => relativeGitPath(prefix, file));
          const message = (await git(target, ['show', '-s', '--format=%B', commit, '--'])).trimEnd();
          const explicit = permits.find(permit => permit.operation.class === 'git-commit' && !checked.has(permit) &&
            permit.operation.message.trimEnd() === message && files.length === permit.files.length && files.every(file => permit.files.includes(file)));
          if (explicit) { checked.add(explicit); continue; }
          const item = files.length && items.find(item => (state.approval?.usage?.[item.id]?.count ?? 0) < item.quota.count &&
            files.every(file => inEnvelopeScope(target, item, file)));
          if (item) consumeOperation(state, { operation: { item: item.id, class: item.class, commit, files, message } }, '事後確認済み');
          else problems.push({ reason: 'commitが範囲外または回数を超えています', commit, files: changed });
        }
      }
    } catch (error) {
      problems.push({ reason: 'commitの履歴を確認できません', before: before.head, after: after.head, code: error.code });
    }
  }
  if (problems.length) log('git_audit_incident', { attempt: state.attempts, problems });
  return problems;
}
