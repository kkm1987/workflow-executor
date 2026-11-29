import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { capture } from './commands.js';
import { canonicalDirectory } from './locking.js';
import { root } from './workflow.js';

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
