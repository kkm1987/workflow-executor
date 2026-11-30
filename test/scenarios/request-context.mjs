import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function registerCommonDelegation(prepared, definition, state, workflow) {
  if (!definition.delegation?.common) return;
  const content = readFileSync(join(prepared.executor, 'agent-docs', 'delegation', 'defaults.md'), 'utf8');
  const now = Date.now();
  const file = join(prepared.external, 'delegation-context.json');
  writeFileSync(file, JSON.stringify({
    name: '所有者の共通委任記録', subject: 'この要求に適用する既定の仕様', host: '隔離した検証用実行器',
    method: '共通委任記録 defaults.md の登録', observedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 24 * 60 * 60 * 1000).toISOString(), content,
  }), { flag: 'wx' });
  workflow.registerEvidence(state, file, prepared.base);
}
