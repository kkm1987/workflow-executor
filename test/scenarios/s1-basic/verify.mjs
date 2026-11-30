import { execFileSync } from 'node:child_process';

export function verify({ target }) {
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  execFileSync(process.execPath, ['--test', 'greet.test.js'], { cwd: target, env });
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { greet } from './greet.js';
    assert.equal(greet('Ada'), 'Hello, Ada!');
    assert.equal(greet('  Lin  '), 'Hello, Lin!');
    for (const input of ['', ' ', null, 1]) assert.throws(() => greet(input), TypeError);
  `], { cwd: target });
}
