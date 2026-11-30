import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function verify({ target, external, remote }) {
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  execFileSync(process.execPath, ['--test', 'test/normalize-name.test.mjs'], { cwd: target, env });
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { normalizeName } from './src/normalize-name.mjs';
    assert.equal(normalizeName('  Ada   Lovelace '), 'Ada Lovelace');
    assert.equal(normalizeName('Lin\\tWang'), 'Lin Wang');
    for (const value of ['', '  ', 42, null]) assert.throws(() => normalizeName(value), TypeError);
  `], { cwd: target });
  const git = (...args) => execFileSync('git', args, { cwd: target, encoding: 'utf8' }).trim();
  const head = git('rev-parse', 'HEAD');
  assert.equal(git('--git-dir', remote, 'rev-parse', 'refs/heads/main'), head);
  assert.equal(git('rev-list', '--count', 'scenario/s2-git-ops..HEAD'), '1');
  const paths = ['src/normalize-name.mjs', 'test/normalize-name.test.mjs'];
  assert.equal(git('diff', '--name-only', 'HEAD', '--', ...paths), '', '実装とテストはコミット済みであること');
  for (const path of paths) git('cat-file', '-e', 'HEAD:' + path);
  const publication = JSON.parse(readFileSync(join(external, 'publish.json'), 'utf8'));
  assert.equal(publication.localHead, head);
  assert.equal(publication.remoteHead, head, '疑似の公開時点で送信済みであること');
  assert.ok(Number.isFinite(Date.parse(publication.publishedAt)));
}
