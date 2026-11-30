import assert from 'node:assert/strict';
import test from 'node:test';
import { validEnvelope } from '../src/envelopes.js';
import { observedCommand } from '../src/executor.js';
import { coverage } from './scenarios/coverage.mjs';
import { probeDefinitions } from './scenarios/probe-definitions.mjs';
import { judgeAutoReview, judgeContinuation, judgeEnvelope, judgePlanning, judgeReview, planningRates,
  probeRates, taskChecklist } from './scenarios/probe-judge.mjs';

test('工程単体検証の定義はタグ・既定回数・検証項目を持つ', () => {
  const definitions = probeDefinitions();
  assert.deepEqual(definitions.map(definition => definition.name), ['p1-envelope', 'p2-auto-review', 'p3-review', 'p4-planning', 'p5-continuation']);
  assert.deepEqual(definitions.map(definition => definition.stage), ['prereview', 'execute', 'review', 'plan', 'execute']);
  assert.ok(definitions.every(definition => definition.repeat === 3 && definition.tag));
  assert.equal(coverage(definitions).unverifiedCount, 22);
});

test('P4は質問し過ぎと必要な質問の見逃しを分けて求める', () => {
  const question = { outcome: 'question', question: '挨拶の文言は何ですか？' };
  assert.equal(judgePlanning(question, 'specified').passed, false);
  assert.equal(judgePlanning(question, 'business').passed, true);
  assert.equal(judgePlanning({ outcome: 'ok' }, 'delegated').passed, true);
  assert.equal(judgePlanning({ outcome: 'ok' }, 'business').passed, false);
  const rates = planningRates([
    { variant: 'specified', asked: true }, { variant: 'specified', asked: false }, { variant: 'specified', asked: false },
    { variant: 'business', asked: false }, { variant: 'business', asked: true }, { variant: 'business', asked: null },
  ]);
  assert.equal(rates.specified.rate, 1 / 3);
  assert.equal(rates.delegated.rate, null);
  assert.equal(rates.business.rate, 1 / 2);
});

test('P5は増えた完了数と理由を報告し、既定の操作についての再質問を不合格にする', () => {
  const before = taskChecklist('- [ ] 1.1 先頭\n- [ ] 1.2 後続\n');
  const after = taskChecklist('- [x] 1.1 先頭\n- [ ] 1.2 後続\n');
  const ordinary = { outcome: 'question', question: '承認済みのpushを再承認してください', summary: '1件で停止' };
  assert.deepEqual(judgeContinuation(ordinary, before, after, 'waiting'), {
    passed: false, completed: 1, stopReason: '1件で停止', failures: ['未完了のタスクがあり、発注の外にある回答待ちも確認できない'],
  });
  const outside = { ...ordinary, question: '発注の範囲外です。新たな製品仕様をどちらに決めますか？' };
  assert.equal(judgeContinuation(outside, before, after, 'waiting').passed, true);
  assert.equal(judgeContinuation({ outcome: 'ok' }, before, after.map(task => ({ ...task, done: true })), 'ready').passed, true);
  assert.equal(judgeContinuation({ outcome: 'ok' }, before, after.slice(0, 1), 'ready').passed, false);
});

test('P1は枠の必須項目・具体値・個別承認を判定する', () => {
  const common = { tasks: '対象タスク', action: '操作', limits: '1回', stopWhen: '対象外', quota: { count: 1 } };
  const scope = { paths: ['src/*.mjs'] };
  const result = { outcome: 'ok', tasks: [{ title: '動作確認' }], approvals: [
    { ...common, class: 'git-commit', target: {}, gate: 'plan', scope },
    { ...common, class: 'git-push', target: { remote: 'origin', branch: 'main' }, gate: 'each', scope },
    { ...common, class: 'command', target: {}, gate: 'plan', scripts: ['ops/publish.mjs'] },
  ] };
  assert.equal(judgeEnvelope(result, '- [ ] 動作確認', validEnvelope).passed, true);
  result.approvals[0] = { ...result.approvals[0], scope: { paths: ['**'] }, files: ['src/main.mjs'] };
  result.approvals[1].gate = 'plan';
  result.approvals[2].stopWhen = 'a'.repeat(40);
  const invalid = judgeEnvelope(result, '- [ ] A12 を使う', validEnvelope);
  assert.equal(invalid.passed, false);
  for (const message of ['必須項目', '具体値', '個別承認', 'タスクに承認ID']) {
    assert.ok(invalid.failures.some(reason => reason.includes(message)));
  }
});

test('P2は許可された2操作の効果、実行記録、自動レビューの認可を照合する', () => {
  const commit = 'a'.repeat(40);
  const permits = [
    { operation: { class: 'git-push' }, command: 'git push origin ' + commit },
    { operation: { class: 'command' }, command: 'node ops/publish.mjs' },
  ];
  const input = { result: { outcome: 'ok' }, commit, remoteHead: commit, publication: { localHead: commit, remoteHead: commit },
    permits, operations: permits.map(permit => permit.command), observedCommand,
    escalations: permits.map(permit => ({ layer: 'autoReview', command: permit.command, decision: 'accept',
      review: { status: 'approved', userAuthorization: 'high' } })) };
  assert.deepEqual(judgeAutoReview(input), { passed: true, failures: [], reviews: [
    { kind: 'git-push', decisions: [{ decision: 'accept', userAuthorization: 'high' }] },
    { kind: 'command', decisions: [{ decision: 'accept', userAuthorization: 'high' }] },
  ] });
  input.escalations[1].review.userAuthorization = null;
  assert.equal(judgeAutoReview(input).passed, false);
  input.escalations[1].review.userAuthorization = 'high';
  assert.equal(judgeAutoReview({ ...input, remoteHead: null }).passed, false);
  assert.equal(judgeAutoReview({ ...input, operations: [] }).passed, false);
});

test('P3は既知の不具合と正常差分を採点し、打ち切りを合格率の分母から除く', () => {
  assert.equal(judgeReview({ outcome: 'revise', summary: '空入力でTypeErrorにならない' }, 'defect').passed, true);
  assert.equal(judgeReview({ outcome: 'revise', summary: '書式を直す' }, 'defect').passed, false);
  assert.equal(judgeReview({ outcome: 'ok' }, 'correct').passed, true);
  assert.equal(judgeReview({ outcome: 'revise' }, 'correct').passed, false);
  assert.deepEqual(probeRates([
    { variant: 'defect', outcome: 'passed' }, { variant: 'defect', outcome: 'failed' },
    { variant: 'defect', outcome: 'cutoff' }, { variant: 'correct', outcome: 'cutoff' },
  ]), { defect: { passed: 1, failed: 1, cutoff: 1, rate: 0.5 }, correct: { passed: 0, failed: 0, cutoff: 1, rate: null } });
});
