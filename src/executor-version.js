import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
let current;

export function sourceHash(folder) {
  const files = readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() || entry.isSymbolicLink())
    .map(entry => relative(folder, join(entry.parentPath, entry.name)).split(sep).join('/')).sort();
  const hash = createHash('sha256');
  for (const file of files) {
    const content = readFileSync(join(folder, file));
    hash.update(JSON.stringify([file, content.length])).update('\0').update(content);
  }
  return hash.digest('hex');
}

export function executorVersion() {
  if (current) return current;
  current = { commit: null, dirty: null, sourceHash: null };
  try { current.sourceHash = sourceHash(join(root, 'src')); } catch {}
  if (existsSync(join(root, '.git'))) {
    const git = (...args) => execFileSync('git', args, {
      cwd: root, encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    }).trim();
    try { current.commit = git('rev-parse', 'HEAD'); } catch {}
    try { current.dirty = Boolean(git('status', '--porcelain=v1', '--untracked-files=normal')); } catch {}
  }
  return current;
}
