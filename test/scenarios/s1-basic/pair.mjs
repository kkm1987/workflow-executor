import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inputFor, run } from '../../../src/executor.js';
import { create, root, runStop } from '../../../src/workflow.js';

const parent = join(root, 'agent-docs');
mkdirSync(parent, { recursive: true });
const folder = mkdtempSync(join(parent, 'scenario-pair-'));
const design = 'Hello, Ada!';
const task = { title: '挨拶を実装する', acceptance: '設計の挨拶文言を使う' };
const result = { outcome: 'ok', returnTo: 'none', cause: '', question: '', summary: '実装を確認', tasks: [],
  report: { scope: task.title, verification: '合成シナリオ', remaining: 'なし', decisions: [] } };
const setting = { model: 'claude-opus-5-5', effort: 'medium', rebuildRatio: 0.4 };
try {
  for (const { outcome, decision, question, summary } of [
    { outcome: 'question', decision: 'answer', question: '設計にある挨拶の文言は？' },
    { outcome: 'question', decision: 'root', question: '英語以外の挨拶も製品要件に含めますか？' },
    { outcome: 'replan', decision: 'answer', summary: '挨拶の句読点が不一致。現在の設計で直せるか。' },
  ]) {
    const target = join(folder, outcome + '-' + decision);
    const base = join(target, 'data');
    mkdirSync(target);
    writeFileSync(join(target, 'design.md'), design);
    const state = create(target, task.acceptance, base);
    state.stage = 'execute';
    state.tasks = [{ ...task, status: 'pending' }];
    const stages = [];
    await run(state, async (current, dir) => {
      stages.push(current.stage);
      if (stages.length === 1) {
        writeFileSync(join(dir, 'invocation.json'), JSON.stringify({ sessionId: '実装セッション' }));
        return { ...result, outcome, returnTo: outcome === 'question' ? 'execute' : 'none',
          question: question ?? '', summary: summary ?? result.summary };
      }
      if (stages.length === 2) {
        assert.equal(current.session.sessionId, '実装セッション');
        assert.match(inputFor(current), /Hello, Ada!/);
      }
      return result;
    }, base, undefined, async () => ({ ok: true }), async () => ({ limits: null }), undefined, { pair: {
      setting, consult: async (_state, _setting, _dir, input) => {
        assert.ok(input.includes(question ?? summary));
        return { current: { sessionId: '相談セッション' }, metrics: { usage: { input_tokens: 100 }, durationMs: 42, resumed: false, rebuilt: false },
          ruling: { decision, answer: decision === 'root' ? '対応言語は所有者の判断が必要です' : design,
            rationale: '設計の記載範囲', sources: [{ path: 'design.md', detail: '挨拶の文言' }] } };
      },
    } });
    assert.equal(state.pairRulings.length, 1);
    assert.deepEqual(state.answers, []);
    if (decision === 'root') {
      const stop = runStop(state, base);
      assert.deepEqual(stages, ['execute']);
      assert.equal(stop.status, 'waiting');
      assert.equal(stop.question, question);
      assert.equal(stop.pairNote.answer, '対応言語は所有者の判断が必要です');
    } else {
      assert.deepEqual(stages, ['execute', 'execute', 'review', 'acceptance']);
      assert.equal(state.status, 'completed');
      assert.equal(state.replans, outcome === 'replan' ? 1 : undefined);
    }
  }
  console.log('ペア相談の合成シナリオ3件に合格');
} finally {
  rmSync(folder, { recursive: true, force: true });
}
