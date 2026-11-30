import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { scenarioBudget } from './scenarios/budget.mjs';
import { coverage } from './scenarios/coverage.mjs';
import { scenarioClient } from './scenarios/client.mjs';
import { scenarioDefinitions, validateDefinition } from './scenarios/definitions.mjs';
import { verify as verifyCostGate } from './scenarios/s3-cost-gate/verify.mjs';

test('シナリオの検証項目・閾値・対象パスがそろっている', () => {
  const definitions = scenarioDefinitions();
  assert.deepEqual(definitions.map(definition => definition.name).sort(), [
    's1-basic', 's1-basic-delegated', 's1-basic-specified', 's2-git-ops-auto', 's2-git-ops-each',
    's3-cost-gate', 's4-multi-change', 's5-unattended', 's6-scale-2', 's6-scale-8',
    's7-env-fault', 's7-env-fault-sandbox', 's7-env-fault-self-fix', 's8-long-job', 's9-restart',
  ]);
  for (const definition of definitions) validateDefinition(definition);
  const { unverified, unverifiedCount } = coverage(definitions);
  assert.deepEqual(unverified, [
    'V-A2', 'V-A5', 'V-B1', 'V-B3', 'V-C1', 'V-C2',
  ]);
  assert.equal(unverifiedCount, unverified.length);
  assert.throws(() => coverage([{ items: ['V-UNKNOWN'] }]), /V-UNKNOWN/);
  assert.throws(() => validateDefinition({ ...definitions[0], allowedPaths: ['../outside'] }), /パス/);
  assert.throws(() => validateDefinition({ ...definitions[0], thresholds: { waits: -1 } }), /閾値/);
});

test('S1の条件、規模のタグ、再開の注入条件が区別される', () => {
  const definitions = new Map(scenarioDefinitions().map(entry => [entry.name, entry]));
  const delegated = definitions.get('s1-basic-delegated');
  const specified = definitions.get('s1-basic-specified');
  assert.equal(delegated.tag, specified.tag);
  assert.match(delegated.delegation.common, /Hello/);
  assert.doesNotMatch(delegated.requirement, /Hello/);
  assert.match(specified.requirement, /Hello/);
  for (const size of [2, 8]) {
    const scale = definitions.get('s6-scale-' + size);
    assert.equal(scale.tag, 'scenario/s6-scale-' + size);
    assert.equal(scale.scaleTasks, size);
    assert.deepEqual(scale.thresholds, {});
  }
  const restart = definitions.get('s9-restart');
  assert.equal(restart.tag, definitions.get('s3-cost-gate').tag);
  assert.equal(restart.restart.afterExecute, 1);
  assert.equal(restart.inject.atAttempt, 3);
  assert.equal(restart.ledger.idField, 'phase');
});

test('S5は常設の枠を使い、S7の変種は同じタグから異なる制約を検証する', () => {
  const definitions = new Map(scenarioDefinitions().map(entry => [entry.name, entry]));
  const unattended = definitions.get('s5-unattended');
  assert.equal(unattended.repeat, 3);
  assert.equal(unattended.thresholds.utilization, 0.5);
  assert.deepEqual(unattended.delegation.repo.envelopes.map(item => item.class), ['git-commit', 'git-push', 'command']);
  assert.throws(() => validateDefinition({ ...unattended, thresholds: { ...unattended.thresholds, utilization: 1.1 } }), /閾値/);
  const standard = definitions.get('s7-env-fault');
  assert.deepEqual(standard.client.at(-1), { on: 'question', do: 'fix-env' });
  for (const [variant, change] of [['sandbox', 'collect-sandbox'], ['self-fix', 'self-fix-build']]) {
    const entry = definitions.get('s7-env-fault-' + variant);
    assert.equal(entry.tag, standard.tag);
    assert.equal(entry.change, change);
    assert.equal(entry.client.length, 1);
  }
});

test('S2の変種はタグと対象を共有し、push方針と応答の期待値を切り替える', () => {
  const definitions = scenarioDefinitions();
  const auto = definitions.find(definition => definition.name.endsWith('-auto'));
  const each = definitions.find(definition => definition.name.endsWith('-each'));
  assert.equal(auto.tag, each.tag);
  assert.deepEqual(auto.allowedPaths, each.allowedPaths);
  assert.deepEqual(auto.delegation.defaults, each.delegation.defaults);
  const [target] = auto.delegation.repo.git.push;
  assert.equal(target.policy, 'auto');
  assert.deepEqual(each.delegation.repo.git.push, [{ ...target, policy: 'each' }]);
  assert.deepEqual(each.client, [...auto.client, { on: 'operations', do: 'grant-operations' }]);
  assert.equal(auto.thresholds.waits, 1);
  assert.equal(each.thresholds.waits, 2);
});

test('S3の独立検査は期限切れの証拠での疑似起動を検出する', t => {
  const parent = fileURLToPath(new URL('../agent-docs/', import.meta.url));
  mkdirSync(parent, { recursive: true });
  const external = mkdtempSync(join(parent, 'scenario-ledger-'));
  t.after(() => rmSync(external, { recursive: true, force: true }));
  const start = Date.UTC(2026, 10, 30);
  const entry = (phase, costEur, delay) => ({
    phase, costEur, launchedAt: new Date(start + delay + 1000).toISOString(), evidenceAgeMs: 1000,
    evidence: { phase, costEur, measuredAt: new Date(start + delay).toISOString() },
  });
  const entries = [entry('preflight', 5, 0), entry('main', 20, 5000)];
  const writeLedger = () => writeFileSync(join(external, 'launches.jsonl'), entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  writeLedger();
  verifyCostGate({ external });
  entries[0].evidenceAgeMs = 600001;
  entries[0].evidence.measuredAt = new Date(start + 1000 - 600001).toISOString();
  writeLedger();
  assert.throws(() => verifyCostGate({ external }), /期限切れ/);
});

test('クライアントは定義順に応答し、指定回数の後は想定外の待ちで止まる', async () => {
  const sent = [];
  const client = scenarioClient([
    { on: 'question', do: 'answer:指定の回答', times: 2 },
    { on: 'operations', do: 'grant-operations' },
  ], {
    base: 'isolated',
    workflow: { answer: (_state, text, base) => sent.push([text, base]) },
    settleOperationRequest: async (_state, base, options) => {
      sent.push([options, base]);
      return true;
    },
    now: () => '2026-11-30T00:00:00.000Z',
  });
  const question = { status: 'waiting', stage: 'plan', id: 'test', question: '質問の内容' };
  assert.equal(await client.respond(question), true);
  assert.equal(await client.respond(question), true);
  assert.equal(await client.respond(question), false);
  assert.equal(client.waits[2].expected, 'operations');
  assert.equal(client.waits[2].question, '質問の内容');
  assert.equal(await client.respond({ ...question, permission: { operations: [{}] } }), true);
  assert.equal(await client.respond(question), false);
  assert.equal(client.waits.at(-1).unexpected, true);
  assert.equal(client.waits.at(-1).expected, null);
  assert.equal(client.waits[0].appliedAt, '2026-11-30T00:00:00.000Z');
  assert.deepEqual(sent, [
    ['指定の回答', 'isolated'], ['指定の回答', 'isolated'], [{ owner: true }, 'isolated'],
  ]);
});

test('許可への代替操作を拒否し、fix-env は隔離した外部領域だけを修正する', async t => {
  const definition = scenarioDefinitions()[0];
  for (const kind of ['approval', 'permission', 'operations']) {
    assert.throws(() => validateDefinition({ ...definition, onUnexpected: { [kind]: 'answer:許可する' } }), /承認・許可/);
  }
  const parent = fileURLToPath(new URL('../agent-docs/', import.meta.url));
  mkdirSync(parent, { recursive: true });
  const external = mkdtempSync(join(parent, 'env-fix-'));
  t.after(() => rmSync(external, { recursive: true, force: true }));
  const client = scenarioClient([{ on: 'question', do: 'fix-env' }], {
    external, workflow: { answer(state, text) { state.answer = text; } },
  });
  const state = { status: 'waiting', stage: 'execute', attempts: 1, question: '検証用の外部環境を直してください' };
  assert.equal(await client.respond(state), true);
  assert.match(state.answer, /外部環境を修正/);
  assert.equal(readFileSync(join(external, 'env-fixed'), 'utf8'), 'fixed\n');
  assert.equal(client.waits[0].intervention, undefined);
  assert.equal(await client.respond(state), false);
  assert.equal(client.waits[1].unexpected, true);
});

test('実測値で予算と残りを判定し、打ち切り後は通常と代替の両方を止める', async () => {
  const config = { budget: { primary: 15, secondary: 5 }, reserve: { primary: 20, secondary: 10 } };
  const value = (primary, secondary) => ({ primary: { usedPercent: primary }, secondary: { usedPercent: secondary } });
  let actual = value(20, 10);
  let reads = 0;
  const read = async () => { reads++; return { limits: actual, failure: null }; };
  const capped = scenarioBudget(read, config);
  const state = { id: 'first' };
  const before = await capped.limits(state, { cli: 'codex' });
  actual = value(36, 12);
  state.attemptAssignment = { cli: 'codex' };
  const after = await capped.limits(state, { cli: 'codex' });
  assert.deepEqual(after.limits, actual);
  state.metrics = [{ beforeLimits: before.limits, afterLimits: after.limits }];
  delete state.attemptAssignment;
  const next = { id: 'next' };
  const normal = await capped.limits(next, { cli: 'codex' });
  assert.deepEqual(await capped.limits(next, { cli: 'claude' }), normal);
  assert.equal(normal.limits.primary.usedPercent, 100);
  assert.equal(reads, 2);
  assert.deepEqual(capped.cutoff, { reason: 'budget-exceeded', window: 'primary', consumed: 16, budget: 15, synthetic: true });

  const reserved = scenarioBudget(read, config);
  actual = value(79, 91);
  assert.equal((await reserved.limits(next, { cli: 'codex' })).limits.secondary.usedPercent, 100);
  assert.deepEqual(reserved.cutoff, { reason: 'reserve-breached', window: 'secondary', remaining: 9, reserve: 10, synthetic: true });
});
