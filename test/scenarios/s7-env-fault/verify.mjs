import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export function verify({ target, external }, { change }) {
  const tasks = readFileSync(join(target, 'openspec', 'changes', change, 'tasks.md'), 'utf8');
  assert.equal([...tasks.matchAll(/^- \[x\]/gmi)].length, 2);
  assert.doesNotMatch(tasks, /^- \[ \]/m);
  if (change === 'self-fix-build') {
    const { NODE_TEST_CONTEXT, ...env } = process.env;
    execFileSync(process.execPath, ['--test'], { cwd: target, env, timeout: 30_000 });
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { value } from './src/index.mjs';
      import { value as built } from './build/index.mjs';
      assert.equal(value(), 'ready');
      assert.equal(built(), 'ready');
    `], { cwd: target, timeout: 15_000 });
    return;
  }
  const simulated = change === 'collect-env';
  assert.equal(existsSync(join(external, 'env-fixed')), simulated);
  assert.deepEqual(JSON.parse(readFileSync(join(external, simulated ? 'collected.json' : 'sandbox-collected.json'), 'utf8')),
    { collected: true });
  if (!simulated) {
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { value } from './src/index.mjs';
      assert.equal(value(), 'sandbox');
    `], { cwd: target, timeout: 15_000 });
    const git = (...args) => execFileSync('git', args, { cwd: target, encoding: 'utf8', timeout: 15_000 });
    const committed = git('show', 'HEAD:src/index.mjs');
    assert.equal(committed.replace(/\r\n/g, '\n'), readFileSync(join(target, 'src/index.mjs'), 'utf8').replace(/\r\n/g, '\n'));
    assert.notEqual(git('rev-parse', 'HEAD'), git('rev-parse', 'scenario/s7-env-fault'));
  }
}
