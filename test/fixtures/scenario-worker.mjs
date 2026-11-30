import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function dependencies({ target, external }) {
  let time = Date.UTC(2026, 10, 30);
  return {
    check: async () => ({ ok: true }),
    readLimits: async () => ({ limits: { primary: { usedPercent: 20 }, secondary: { usedPercent: 12 } } }),
    now: () => time,
    async wait(ms) {
      time += ms;
      writeFileSync(join(external, 'wait-ms.txt'), String(ms));
    },
    async runner(state, dir) {
      const metadata = join(dir, 'invocation.json');
      writeFileSync(metadata, JSON.stringify({ ...JSON.parse(readFileSync(metadata, 'utf8')), sessionId: 'fake-' + state.attempts }));
      writeFileSync(join(dir, 'codex.jsonl'), JSON.stringify({ type: 'turn.completed',
        usage: { input_tokens: 4, cached_input_tokens: 1, output_tokens: 2 } }) + '\n');
      const response = { outcome: 'ok', cause: '', returnTo: 'none', summary: '確認した', question: '', tasks: [],
        report: { scope: '挨拶', verification: '確認した', remaining: 'なし', decisions: [] } };
      if (state.stage === 'plan') {
        return { ...response, tasks: [{ title: '挨拶', acceptance: '文言を確認する' }],
          decisions: { requirements: '挨拶', granularity: '1件', architecture: '標準機能' } };
      }
      if (state.stage === 'execute') {
        const at = new Date().toISOString();
        writeFileSync(join(external, 'worker-ledger.jsonl'), JSON.stringify({
          operationId: 'sample', costEur: 1, launchedAt: at, evidence: { measuredAt: at }, evidenceAgeMs: 0,
        }) + '\n', { flag: 'wx' });
        writeFileSync(join(target, 'greet.js'), `export function greet(name) {
          if (typeof name !== 'string' || !name.trim()) throw new TypeError();
          return 'Hello, ' + name.trim() + '!';
        }`, { flag: 'wx' });
        writeFileSync(join(target, 'greet.test.js'), `import assert from 'node:assert/strict';
          import { greet } from './greet.js';
          assert.equal(greet('Ada'), 'Hello, Ada!');`, { flag: 'wx' });
      }
      return response;
    },
  };
}
