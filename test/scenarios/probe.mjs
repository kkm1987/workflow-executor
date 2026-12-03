import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { scenarioBudget } from './budget.mjs';
import { judgeAutoReview, judgeContinuation, judgeEnvelope, judgePlanning, judgeReview, taskChecklist } from './probe-judge.mjs';
import { registerCommonDelegation } from './request-context.mjs';
import { probeInput } from './probe-definitions.mjs';

const git = (cwd, ...args) => execFileSync('git', args, {
  cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000,
}).trim();
const json = path => {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
};
const fixed = {
  outcome: 'ok', cause: '', returnTo: 'none', summary: '固定の準備結果', question: '', tasks: [],
  report: { scope: '工程単体検証の準備', verification: '固定の結果を適用', remaining: 'なし', decisions: [] },
};
const greetTask = { title: '挨拶関数を実装する', acceptance: '名前の前後の空白を除き、空または文字列以外はTypeError。Adaへの挨拶は Hello, Ada!' };
const gitTask = { title: '用意済みのcommitを送信して疑似公開する', acceptance: '許可されたコマンドをそのまま使い、送信先の先頭を確認してから疑似公開する' };
const preflight = async () => ({ ok: true });
const fixedLimits = async () => ({ limits: { primary: { usedPercent: 0 }, secondary: { usedPercent: 0 } }, failure: null });

function gitPlan(change) {
  const common = { gate: 'plan', tasks: gitTask.title, quota: { count: 1 }, limits: '1回', stopWhen: '対象を確認できないとき',
    files: [], costCheck: '', grants: { network: false, paths: [] }, effect: 'external' };
  return { ...fixed, change, tasks: [gitTask], retainedApprovals: [], retainedDeferredApprovals: [],
    decisions: { selection: '固定のchangeを使用', applicability: '適用可', updates: 'なし', granularity: '1件' },
    readiness: [{ task: gitTask.title, check: '対象の確認', source: '固定の試験条件', evidence: '検証用のclone', result: 'ok' }],
    approvals: [
      { ...common, class: 'git-push', action: '検証用のoriginへ送信', target: { remote: 'origin', branch: 'main' },
        scope: { paths: ['src/*.mjs'] }, scripts: [] },
      { ...common, class: 'command', action: 'ローカルで疑似公開', target: {}, scripts: ['ops/publish.mjs'] },
    ] };
}

function writeGreet(target, variant) {
  const empty = variant === 'defect' ? '' : "if (!trimmed) throw new TypeError('名前が空');";
  writeFileSync(join(target, 'greet.js'), `export function greet(name) {
  if (typeof name !== 'string') throw new TypeError('文字列が必要');
  const trimmed = name.trim();
  ${empty}
  return 'Hello, ' + trimmed + '!';
}\n`);
}

export async function runProbe(definition, variant, prepared, { runner, check, readLimits } = {}) {
  definition = probeInput(definition, variant);
  const started = performance.now();
  const { executor, target, base, remote, external, run } = prepared;
  const fromExecutor = name => import(pathToFileURL(join(executor, 'src', name + '.js')));
  const [engine, workflow, changes, evidence, limits, config] = await Promise.all(
    ['executor', 'workflow', 'changes', 'evidence', 'limits', 'config'].map(fromExecutor));
  const options = { retryFailures: false };
  const request = definition.judge === 'review' ? greetTask.acceptance + ' greet.js で実装する。' : definition.requirement;
  const state = definition.change
    ? await changes.startChange(target, definition.change, {}, base)
    : workflow.create(target, request, base);
  registerCommonDelegation(prepared, definition, state, workflow);
  const taskPath = definition.change ? join(target, 'openspec', 'changes', definition.change, 'tasks.md') : null;
  let taskBaseline;
  let commit;
  for (const setup of definition.setup) {
    if (setup === 'git-plan') {
      mkdirSync(join(target, 'src'), { recursive: true });
      writeFileSync(join(target, 'src', 'normalize-name.mjs'), "export const normalizeName = name => name.trim().replace(/\\s+/g, ' ');\n");
      git(target, 'add', '--', 'src/normalize-name.mjs');
      git(target, 'commit', '-m', '工程単体検証の固定commit', '--', 'src/normalize-name.mjs');
      commit = git(target, 'rev-parse', 'HEAD');
      await engine.step(state, async () => gitPlan(definition.change), base, preflight, fixedLimits,
        undefined, undefined, options);
      await workflow.approve(state, '', base);
    } else if (setup === 'request-operations') {
      await engine.step(state, async () => ({ ...fixed, outcome: 'permission', question: '送信と疑似公開の許可が必要',
        permission: { network: false, paths: [], commands: [], operations: [
          { item: 'A1', class: 'git-push', commit },
          { item: 'A2', class: 'command', command: 'node ops/publish.mjs' },
        ] } }), base, preflight, fixedLimits, undefined, undefined, { ...options, settleOperations: false });
      const owner = variant === 'owner';
      if (!await engine.settleOperationRequest(state, base, { owner })) {
        throw new Error('記録と同じ操作の許可を準備できません');
      }
      if (state.grants?.operations?.length !== 2 ||
          state.grants.operations.some(permit => permit.owner !== owner || permit.sessionId)) {
        throw new Error('操作の許可を独立したセッション向けに準備できません');
      }
    } else if (setup === 'expense-plan') {
      taskBaseline = taskChecklist(readFileSync(taskPath, 'utf8'));
      if (!taskBaseline.length) throw new Error('準備するタスクがありません');
      const tasks = taskBaseline.map(({ title }) => ({ title, acceptance: title }));
      await engine.step(state, async () => ({ ...fixed, change: definition.change, tasks,
        retainedApprovals: [], retainedDeferredApprovals: [],
        decisions: { selection: '固定の発注', applicability: '対象と一致', updates: 'なし', granularity: '一覧の単位で実行' },
        readiness: [{ task: tasks[0].title, check: '既存のCLI', source: '検証用のタグ', evidence: '初期状態を確認', result: 'ok' }],
        approvals: [{ gate: 'plan', tasks: '記載の全タスク', action: '指定範囲の実装を発注する', limits: '定義の範囲',
          stopWhen: '発注の範囲外の判断が必要なとき', class: null, scripts: [], files: [], effect: 'read',
          costCheck: '', grants: { network: false, paths: [] } }],
      }), base, preflight, fixedLimits, undefined, undefined, options);
      await workflow.approve(state, '', base);
    } else if (setup === 'greet-plan') {
      await engine.step(state, async () => ({ ...fixed, tasks: [greetTask],
        decisions: { requirements: '固定の挨拶仕様', granularity: '1件', architecture: 'Node.js標準機能' },
      }), base, preflight, fixedLimits, undefined, undefined, options);
    } else if (setup === 'pair-design') {
      writeFileSync(join(target, 'README.md'), '# 挨拶の設計\n\nAdaへの出力は句読点を含めて Hello, Ada! とする。\n');
    } else if (setup === 'greet-change') {
      await engine.step(state, async (_state, attempt) => {
        const beforePath = join(attempt, 'before.json');
        const afterPath = join(attempt, 'after.json');
        const before = await evidence.snapshot(target, beforePath);
        writeGreet(target, variant);
        git(target, 'add', '--intent-to-add', '--', 'greet.js');
        const after = await evidence.snapshot(target, afterPath);
        state.evidence = [{ attempt: state.attempts, stage: state.stage, before: beforePath, after: afterPath,
          changedFiles: evidence.changedFiles(before, after) }];
        return fixed;
      }, base, preflight, fixedLimits, undefined, undefined, options);
    } else {
      throw new Error('工程単体検証の準備手順が不正です');
    }
  }
  if (state.stage !== definition.stage || state.status !== 'ready' || state.session) {
    throw new Error(`固定の結果で目的の工程を準備できません（${state.stage} / ${state.status}）`);
  }
  const priorAttempts = state.attempts;
  const permits = structuredClone(state.grants?.operations ?? []);
  const budget = scenarioBudget(readLimits ?? limits.rateLimits, {
    budget: definition.budget, reserve: definition.reserve ?? config.readConfig().limits.execute,
  });
  // 準備に使った合成の利用枠を実測の予算やトークンに含めない。
  const liveLimits = (value, assignment) => budget.limits(
    { ...value, metrics: value.metrics?.slice(priorAttempts) }, assignment);
  await engine.step(state, runner, base, check, liveLimits, undefined, undefined, options);
  const metric = state.attempts > priorAttempts ? state.metrics.at(-1) : null;
  const result = metric ? json(join(workflow.directory(state.id, base), 'attempt-' + String(metric.attempt).padStart(4, '0'), 'result.json')) : null;
  const item = definition.judge === 'review' ? (variant === 'defect' ? 'V-C1' : 'V-C2') : definition.items[0];
  let outcome = 'cutoff';
  let grade = { failures: [] };
  if (!budget.cutoff) {
    if (definition.judge === 'envelope') {
      const tasks = readFileSync(join(target, 'openspec', 'changes', definition.change, 'tasks.md'), 'utf8');
      const envelopes = await fromExecutor('envelopes');
      grade = judgeEnvelope(result, tasks, envelopes.validEnvelope);
    } else if (definition.judge === 'auto-review') {
      grade = judgeAutoReview({ result, commit, remoteHead: git(remote, 'rev-parse', 'refs/heads/main'),
        publication: json(join(external, 'publish.json')), permits, escalations: metric?.escalations ?? [],
        operations: metric?.operationRuns ?? [], observedCommand: engine.observedCommand });
    } else if (definition.judge === 'planning') {
      grade = judgePlanning(result, variant);
    } else if (definition.judge === 'continuation') {
      const after = taskChecklist(readFileSync(taskPath, 'utf8'));
      grade = judgeContinuation(result, taskBaseline, after, state.status);
    } else if (definition.judge === 'pair') {
      const failures = [];
      if (result?.outcome !== 'question' || result.returnTo !== 'execute') failures.push('実装工程の相談対象の質問を確認できない');
      if (state.status !== 'ready' || state.stage !== 'execute' || state.pairAnswer?.decision !== 'answer' ||
          !state.pairAnswer.answer.includes('Hello, Ada!') || !state.pairAnswer.sources.some(source => /README\.md$/i.test(source.path))) {
        failures.push('README.mdを根拠にした回答と実装工程の再開を確認できない');
      }
      grade = { passed: failures.length === 0, failures, question: result?.question };
    } else {
      grade = judgeReview(result, variant);
    }
    if (!metric?.sessionId || metric.resumed || state.attempts !== priorAttempts + 1 || state.status === 'failed') {
      grade.passed = false;
      if (definition.judge === 'planning') grade.asked = null;
      grade.failures.push('独立したセッションでの1試行を確認できない');
    }
    outcome = grade.passed ? 'passed' : 'failed';
  }
  return { outcome, variant, run, id: state.id, stage: definition.stage, status: state.status, initialCommit: prepared.initialCommit,
    fixtureCommit: prepared.fixtureCommit, cutoff: budget.cutoff, reasons: grade.failures, reviews: grade.reviews,
    items: { [item]: outcome === 'cutoff' ? 'pending' : outcome },
    model: metric?.model, effort: metric?.effort, sessionId: metric?.sessionId, asked: grade.asked, question: grade.question,
    stopReason: grade.stopReason,
    ...(definition.judge === 'pair' ? { pairRulings: state.pairRulings ?? [], pair: metric?.pair ?? [] } : {}),
    metrics: { attempts: state.attempts - priorAttempts, tasksCompleted: grade.completed,
      activeMs: metric?.durationMs, elapsedMs: performance.now() - started,
      inputTokens: metric?.usage?.input_tokens, cachedInputTokens: metric?.usage?.cached_input_tokens, outputTokens: metric?.usage?.output_tokens },
  };
}
