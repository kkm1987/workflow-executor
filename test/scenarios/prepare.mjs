import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateDefinition } from './definitions.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const scenarioConfig = new URL('./executor.config.json', import.meta.url);
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 60_000 }).trim();
const json = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');

export async function prepareRun(definition, directory, source = join(root, 'scenarios', 'target')) {
  validateDefinition(definition);
  const agentDocs = realpathSync(join(root, 'agent-docs'));
  const parent = realpathSync(dirname(directory));
  const run = join(parent, basename(directory));
  const within = relative(agentDocs, run);
  if (!within || within === '..' || within.startsWith('..' + sep) || isAbsolute(within)) {
    throw new Error('作業先は agent-docs の下に指定してください');
  }

  source = realpathSync(source);
  if (realpathSync(git(source, 'rev-parse', '--show-toplevel')) !== source) {
    throw new Error('検証用リポジトリのルートを指定してください');
  }
  if (git(source, 'status', '--porcelain=v1', '--untracked-files=all')) {
    throw new Error('検証用リポジトリの作業ツリーに変更があります');
  }
  const fixtureCommit = git(source, 'rev-parse', 'HEAD');
  const initialCommit = git(source, 'rev-parse', '--verify', `refs/tags/${definition.tag}^{commit}`);
  mkdirSync(run);
  const target = join(run, 'target');
  const remote = join(run, 'remote.git');
  const executor = join(run, 'executor');
  const external = join(run, 'external');
  const hooks = join(run, 'hooks');
  mkdirSync(hooks);
  git(run, '-c', 'advice.detachedHead=false', 'clone', '--quiet', '--no-hardlinks', '--single-branch', '--branch', definition.tag,
    '--config', 'core.hooksPath=' + hooks, '--', source, target);
  if (git(target, 'rev-parse', 'HEAD') !== initialCommit) throw new Error('cloneしたタグが一致しません');
  git(target, 'switch', '--quiet', '-c', 'main');
  git(target, 'config', 'user.name', 'Workflow scenario');
  git(target, 'config', 'user.email', 'workflow-scenario@example.invalid');
  git(target, 'config', 'commit.gpgSign', 'false');
  git(run, 'clone', '--quiet', '--bare', '--no-hardlinks', '--', target, remote);
  git(run, '--git-dir', remote, 'config', 'core.logAllRefUpdates', 'always');
  git(target, 'remote', 'set-url', 'origin', remote);
  git(target, 'config', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main');
  const remoteUrl = git(target, 'remote', 'get-url', '--push', '--all', 'origin');
  if (!isAbsolute(remoteUrl) || remoteUrl.includes('\n') || realpathSync(remoteUrl) !== realpathSync(remote)) {
    throw new Error('origin の送信先が検証用 bare リポジトリと一致しません');
  }

  for (const name of ['src', 'package.json', 'node_modules/@fission-ai/openspec']) {
    const destination = join(executor, name);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(join(root, name), destination, { recursive: true });
  }
  cpSync(scenarioConfig, join(executor, 'workflow.config.json'));
  if (definition.judge === 'pair') {
    const config = JSON.parse(readFileSync(scenarioConfig, 'utf8'));
    const { pairAgent } = JSON.parse(readFileSync(join(root, 'workflow.config.json'), 'utf8'));
    json(join(executor, 'workflow.config.json'), { ...config, pairAgent });
  }
  mkdirSync(external);
  const base = join(executor, 'data');
  mkdirSync(base);
  const repos = join(executor, 'agent-docs', 'delegation', 'repos');
  mkdirSync(repos, { recursive: true });
  json(join(dirname(repos), 'defaults.json'), definition.delegation.defaults);
  if (definition.delegation.common) writeFileSync(join(dirname(repos), 'defaults.md'), definition.delegation.common + '\n');
  if (definition.delegation.repo) {
    const { repositoryDelegation } = await import(pathToFileURL(join(executor, 'src', 'delegation.js')));
    const { repository, path } = await repositoryDelegation(target, repos);
    const record = structuredClone(definition.delegation.repo);
    for (const item of record.git?.push ?? []) {
      if (item.remote !== 'origin') throw new Error('委任記録の送信先は origin に限定します');
      delete item.remote;
      item.url = remoteUrl;
    }
    json(path, { ...record, repository });
  }
  return { run, target, executor, base, remote, external, initialCommit, fixtureCommit };
}
