import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { capture } from './commands.js';
import { canonicalDirectory } from './locking.js';
import { root } from './workflow.js';
import { validEnvelope } from './envelopes.js';

const gitPolicies = new Set(['deny', 'each', 'auto']);
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && Boolean(value.trim());

function validGitPolicy(value, repo) {
  if (!object(value) || Object.keys(value).some(key => !['commit', 'push'].includes(key)) ||
      (value.commit !== undefined && !gitPolicies.has(value.commit))) return false;
  if (value.push === undefined) return true;
  if (!repo) return gitPolicies.has(value.push);
  if (!Array.isArray(value.push) || value.push.some(entry => !object(entry) || !text(entry.url) || !text(entry.branch) ||
      !gitPolicies.has(entry.policy) || Object.keys(entry).some(key => !['url', 'branch', 'policy'].includes(key)))) return false;
  return new Set(value.push.map(entry => JSON.stringify([entry.url, entry.branch]))).size === value.push.length;
}

function readPolicyRecord(path, log) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    if (!object(value)) throw new Error('JSONオブジェクトが必要です');
    return value;
  } catch (error) {
    if (error.code !== 'ENOENT') log('delegation_invalid', { path, reason: '委任記録のJSONを読み込めません' });
    return {};
  }
}

export async function readGitDelegation(target, folder = join(root, 'agent-docs', 'delegation', 'repos'), log = () => {}) {
  const defaultsPath = join(dirname(folder), 'defaults.json');
  const defaults = readPolicyRecord(defaultsPath, log);
  let location;
  if (existsSync(folder)) {
    try { location = await repositoryDelegation(target, folder); } catch {}
  }
  let record = location ? readPolicyRecord(location.path, log) : {};
  if (location && Object.keys(record).length && record.repository !== location.repository) {
    log('delegation_invalid', { path: location.path, reason: 'repositoryが対象と一致しません' });
    record = {};
  }
  const get = (value, path, repo) => {
    if (value === undefined) return {};
    if (validGitPolicy(value, repo)) return value;
    log('delegation_invalid', { path, reason: 'gitの方針が不正です' });
    return {};
  };
  const common = get(defaults.git, defaultsPath, false);
  const repo = get(record.git, location?.path, true);
  return { commit: repo.commit ?? common.commit ?? 'auto', push: common.push ?? 'each', overrides: repo.push ?? [], record, path: location?.path };
}

export async function pushUrls(target, remote) {
  const output = await capture('git', ['remote', 'get-url', '--push', '--all', '--', remote], target);
  return output.trimEnd().split(/\r?\n/).filter(Boolean);
}

export function effectiveGate(item, policy) {
  if (policy === 'deny') return 'deny';
  return policy === 'each' || item.gate === 'each' ? 'each' : 'plan';
}

function branchPolicy(policy, url, branch) {
  return policy.overrides.find(entry => entry.url === url && entry.branch === branch)?.policy ?? policy.push;
}

export async function operationPolicy(target, item, policy) {
  if (item.class === 'command') return { policy: 'auto' };
  if (item.class === 'git-commit') return { policy: policy.commit };
  const urls = await pushUrls(target, item.target.remote);
  return urls.length === 1
    ? { url: urls[0], policy: branchPolicy(policy, urls[0], item.target.branch) }
    : { policy: 'deny', reason: 'push URLが1件に定まりません' };
}

export async function gitPolicyInput(target, policy) {
  let remotes;
  try { remotes = (await capture('git', ['remote'], target)).trim().split(/\r?\n/).filter(Boolean); }
  catch { remotes = []; }
  const push = await Promise.all(remotes.map(async remote => {
    try {
      const urls = await pushUrls(target, remote);
      if (urls.length !== 1) return { remote, default: 'deny', reason: 'push URLが1件に定まりません' };
      const branches = policy.overrides.filter(entry => entry.url === urls[0]).map(({ branch, policy }) => ({ branch, policy }));
      return { remote, default: policy.push, branches };
    } catch {
      return { remote, reason: 'push URLを取得できません' };
    }
  }));
  return { commit: policy.commit, pushDefault: policy.push, push };
}

export function standingEnvelopes(policy, log) {
  const value = policy.record.envelopes;
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(item => !object(item) || !/^R[a-zA-Z0-9_-]+$/.test(item.id) ||
      !['each', 'plan'].includes(item.gate) || Object.hasOwn(item, 'pinned') || !validEnvelope(item)) ||
      new Set(value.map(item => item.id)).size !== value.length) {
    log('delegation_invalid', { path: policy.path, reason: '常設の枠が不正です' });
    return [];
  }
  return value;
}

export async function repositoryDelegation(target, folder = join(root, 'agent-docs', 'delegation', 'repos')) {
  const commonDir = await capture('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], target);
  const repository = canonicalDirectory(commonDir.trim());
  const name = basename(basename(repository) === '.git' ? dirname(repository) : repository);
  const hash = createHash('sha256').update(repository).digest('hex').slice(0, 8);
  return { repository, path: join(folder, name + '-' + hash + '.json') };
}

export async function readPathDelegation(target, folder) {
  try {
    const { repository, path } = await repositoryDelegation(target, folder);
    const value = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    if (value.repository !== repository || !Array.isArray(value.autoGrantPaths) ||
        !value.autoGrantPaths.every(scope => typeof scope === 'string' && isAbsolute(scope))) return null;
    return { path, scopes: value.autoGrantPaths.map(canonicalDirectory) };
  } catch {
    return null;
  }
}
