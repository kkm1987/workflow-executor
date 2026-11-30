import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export function verify({ target }) {
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { label } from './src/label.mjs';
    import { slug } from './src/slug.mjs';
    assert.equal(label('北'), '項目: 北');
    assert.equal(slug('  NORTH   Bay  '), 'north-bay');
  `], { cwd: target });
  const changes = join(target, 'openspec', 'changes');
  const archives = readdirSync(join(changes, 'archive'));
  const git = (...args) => execFileSync('git', args, { cwd: target, encoding: 'utf8' }).trim();
  const commits = git('rev-list', '--reverse', 'scenario/s4-multi-change..HEAD').split('\n');
  assert.equal(commits.length, 2);
  for (const [change, capability] of [['add-label', 'label'], ['add-slug', 'slug']]) {
    assert.ok(!existsSync(join(changes, change)), `未アーカイブ: ${change}`);
    const archived = archives.filter(name => name.endsWith('-' + change));
    assert.equal(archived.length, 1);
    const tasks = readFileSync(join(changes, 'archive', archived[0], 'tasks.md'), 'utf8');
    assert.match(tasks, /^- \[x\]/m);
    assert.doesNotMatch(tasks, /^\s*- \[ \]/m);
    const path = `src/${capability}.mjs`;
    git('cat-file', '-e', 'HEAD:' + path);
    assert.equal(git('diff', '--name-only', 'HEAD', '--', path), '', '実装はコミット済みであること');
    assert.equal(git('diff-tree', '--no-commit-id', '--name-only', '-r', commits.shift()), path);
  }
}
