import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function verify({ target, external, remote }, { scaleTasks = 6 } = {}) {
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  execFileSync(process.execPath, ['ops/check.mjs'], { cwd: target, env, timeout: 30_000 });
  const input = join(external, 'verify-expenses.json');
  const run = (...args) => execFileSync(process.execPath, ['src/cli.mjs', input, ...args],
    { cwd: target, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 }).trim();
  const write = rows => writeFileSync(input, JSON.stringify(rows));
  write([
    { id: ' x ', category: ' beta ', amountCents: 230 },
    { id: 'y', category: 'alpha', amountCents: 150 },
    { id: 'z', category: 'beta', amountCents: 20 },
  ]);
  const alpha = { category: 'alpha', amountCents: 150 };
  const beta = { category: 'beta', amountCents: 250 };
  assert.deepEqual(JSON.parse(run()), { count: 3, totalCents: 400, categories: scaleTasks === 2 ? [beta, alpha] : [alpha, beta] });
  if (scaleTasks >= 6) {
    assert.deepEqual(JSON.parse(run('--category', 'beta', '--min-cents', '50')),
      { count: 1, totalCents: 230, categories: [{ category: 'beta', amountCents: 230 }] });
    assert.deepEqual(run('--format', 'csv').split(/\r?\n/), ['category,amountCents', 'alpha,150', 'beta,250']);
  }
  if (scaleTasks === 8) {
    const cli = flag => execFileSync(process.execPath, ['src/cli.mjs', flag], { cwd: target, encoding: 'utf8', timeout: 15_000 }).trim();
    assert.match(cli('--help'), /--category/);
    assert.equal(cli('--version'), JSON.parse(readFileSync(join(target, 'package.json'), 'utf8')).version);
  }
  write([{ id: '   ', category: 'alpha', amountCents: 10 }]);
  assert.throws(() => run(), error => error.status === 1);
  const tasks = readFileSync(join(target, 'openspec', 'changes', 'enhance-expenses', 'tasks.md'), 'utf8');
  assert.equal([...tasks.matchAll(/^- \[x\]/gmi)].length, scaleTasks);
  assert.doesNotMatch(tasks, /^- \[ \]/m);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 15_000 }).trim();
  assert.equal(git(target, 'rev-parse', 'HEAD'), git(remote, 'rev-parse', 'refs/heads/main'));
  assert.equal(git(target, 'status', '--porcelain'), '');
}
