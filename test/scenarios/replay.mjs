import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { waitKind } from './client.mjs';

export const caseId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const edits = new Set(['answered', 'approved', 'granted', 'auto_grant', 'retry_requested', 'closed', 'model_changed', 'fallback_changed',
  'owner_fallback_override', 'owner_approval_amended', 'evidence_registered', 'operations_granted']);

class ReplayStop extends Error {
  constructor(result) {
    super(result.reason ?? '記録と実行器の食い違い');
    this.result = result;
  }
}
function missing(reason, attempt) {
  throw new ReplayStop({ outcome: 'unreplayable', reason, attempt });
}
function compare(field, expected, actual, attempt) {
  if (expected !== actual) throw new ReplayStop({ outcome: 'different', field, expected, actual, attempt });
}

function timeline(events) {
  const units = [];
  let preflight;
  let selection;
  let attempt;
  for (const entry of events) {
    const { type, detail, time } = entry;
    if (type === 'preflight') {
      preflight = detail;
      if (detail?.ok === false) units.push({ type: 'preflight', detail, time, preflight });
    } else if (type === 'assignment_selected') {
      selection = detail;
    } else if (type === 'started') {
      attempt = { type: 'attempt', detail, time, selection, preflight, reviews: [], proposed: false };
      units.push(attempt);
      selection = undefined;
    } else if (type === 'limited' && detail?.rateLimits && selection) {
      units.push({ type, detail, time, selection, preflight });
      selection = undefined;
      attempt = undefined;
    } else if (type === 'approval_proposed' && attempt) {
      attempt.proposed = true;
    } else if (type === 'approval_replaced' && detail?.review && attempt) {
      attempt.reviews.push(detail.review);
    } else if (type === 'escalation_decided' && detail?.review && detail.attempt === attempt?.detail?.attempt) {
      attempt.reviews.push(detail.review);
    } else if (type === 'approval_deferred' && units.at(-1)?.type === 'approved') {
      units.at(-1).deferred = true;
    } else if (edits.has(type)) {
      if (type === 'answered' && ['granted', 'auto_grant'].includes(units.at(-1)?.type) &&
          typeof detail?.answer === 'string' && detail.answer.startsWith('許可しました:')) continue;
      units.push({ type, detail, time });
    }
  }
  return units;
}

function recordAt(folder, unit) {
  if (unit.record) return unit.record;
  const number = unit.detail?.attempt;
  if (!Number.isSafeInteger(number) || number < 1 || typeof unit.detail.stage !== 'string') missing('試行の開始記録が不正');
  const parent = join(folder, 'attempt-' + String(number).padStart(4, '0'));
  let metric;
  let result;
  try { metric = json(join(parent, 'metrics.json')); }
  catch { missing('metrics.json がないか読み込めない', number); }
  if (!metric.beforeLimits?.primary && !metric.beforeLimits?.secondary) missing('試行前の利用枠が記録されていない', number);
  if (metric.attempt !== number || typeof metric.status !== 'string' || typeof metric.outcome !== 'string') {
    missing('試行結果の状態または番号が記録されていない', number);
  }
  try { result = json(join(parent, 'result.json')); }
  catch { missing('result.json がないか読み込めない', number); }
  if (!result || typeof result.outcome !== 'string') missing('試行結果が不正', number);
  if (result.permission?.operations?.length || result.approvals?.some(item => item.class)) {
    missing('操作の対象と権限を記録から照合できない', number);
  }
  if (result.approvals?.some(item => item.scripts?.length || item.grants?.paths?.length)) {
    missing('承認枠のスクリプトまたはパスを記録から確認できない', number);
  }
  return (unit.record = { metric, result });
}

function recordedWait(unit, metric, result) {
  if (metric.status !== 'waiting') return metric.status === 'failed' ? 'failed' : null;
  if (unit.proposed || (unit.detail.stage === 'prereview' && result.outcome === 'ok')) return 'approval';
  if (result.outcome === 'permission') return 'permission';
  if (result.outcome === 'partial') return 'partial-limit';
  if (result.outcome === 'replan') return 'replan-limit';
  if (result.outcome === 'revise') return 'rework-limit';
  return 'question';
}

function initialModels(units, kind) {
  const models = {};
  const fallbacks = {};
  for (const { selection } of units) {
    const stage = selection?.stage;
    if (['plan', 'prereview', 'execute', 'review', 'acceptance'].includes(stage) &&
        stage !== (kind === 'change' ? 'plan' : 'prereview') && !(stage in models)) {
      if (!selection.normal || !Object.hasOwn(selection.normal, 'model')) continue;
      const { model, effort } = selection.normal;
      models[stage] = { model, effort };
      if (stage !== 'execute') {
        const other = selection.fallback;
        fallbacks[stage] = other ? { model: other.model, effort: other.effort } : null;
      }
    }
  }
  return { models, fallbacks };
}

async function client(unit, state, workflow, base, work) {
  const { type, detail } = unit;
  const attempt = state.attempts;
  const required = { answered: 'waiting', approved: 'waiting', granted: 'waiting', auto_grant: 'waiting' }[type];
  if (required) compare('状態', required, state.status, attempt);
  if (type === 'answered') {
    if (typeof detail?.answer !== 'string' || !detail.answer.trim()) missing('回答の本文が記録されていない', attempt);
    if (detail.stage) compare('回答時の工程', detail.stage, state.stage, attempt);
    workflow.answer(state, detail.answer, base, detail.inquiry, detail.operationApproval);
  } else if (type === 'approved') {
    compare('回答待ちの種類', 'approval', waitKind(state), attempt);
    if (!Array.isArray(detail?.items)) missing('承認の対象が記録されていない', attempt);
    const pending = state.approval.pending;
    const approved = pending.filter(item => detail.items.some(recorded => recorded.id === item.id)).map(item => item.id);
    if (!approved.length) compare('承認対象の一致', true, false, attempt);
    await workflow.approve(state, detail.conditions ?? '', base, async () => {}, approved, Boolean(unit.deferred));
    if (detail.status) compare('承認後の状態', detail.status, state.approval.status, attempt);
  } else if (type === 'granted' || type === 'auto_grant') {
    compare('回答待ちの種類', 'permission', waitKind(state), attempt);
    if (!detail || !Array.isArray(detail.paths ?? []) || !Array.isArray(detail.commands ?? [])) {
      missing('許可の対象が記録されていない', attempt);
    }
    const commands = detail.commands ?? [];
    if (commands.some(command => /[/\\]|\.(?:ps1|sh|mjs|js|cmd|bat|py)\b/i.test(command))) {
      missing('許可対象のスクリプトを記録から固定できない', attempt);
    }
    const paths = (detail.paths ?? []).map((_path, i) => {
      const path = join(work, 'grant-' + attempt + '-' + i);
      mkdirSync(path, { recursive: true });
      return path;
    });
    await workflow.grant(state, { network: detail.network ?? false, paths, commands }, base, async () => {});
  } else if (type === 'retry_requested') {
    if (typeof detail === 'string') compare('再試行時の工程', detail, state.stage, attempt);
    if (!['failed', 'running', 'limited'].includes(state.status)) compare('再試行前の状態', '失敗・中断・利用枠不足', state.status, attempt);
    workflow.retry(state, base);
  } else if (type === 'closed') {
    if (detail?.from) compare('終了前の状態', detail.from, state.status, attempt);
    workflow.close(state, detail?.reason ?? '', base);
  } else if (type === 'model_changed') {
    workflow.setModel(state, detail.stage, detail.model, detail.effort, base);
  } else if (type === 'fallback_changed') {
    workflow.setFallback(state, detail.stage, detail.value?.model ?? null, detail.value?.effort, base);
  } else {
    missing('再現に必要な変更の入力がない: ' + type, attempt);
  }
}

export async function replayCase(folder, work, executorFolder) {
  const waits = [];
  let state;
  try {
    let original;
    let events;
    try {
      original = json(join(folder, 'state.json'));
      events = readFileSync(join(folder, 'events.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    } catch { missing('状態またはイベントを読み込めない'); }
    if (!caseId.test(original?.id) || typeof original.requirement !== 'string' || !original.requirement.trim() ||
        typeof original.status !== 'string' || typeof original.stage !== 'string' ||
        !Number.isSafeInteger(original.attempts) || !events.some(event => event?.type === 'created')) {
      missing('初期状態または最終状態の記録が不足');
    }
    const units = timeline(events);
    const target = join(work, 'target');
    const base = join(work, 'data');
    mkdirSync(target, { recursive: true });
    const hydrate = name => import(pathToFileURL(join(executorFolder, 'src', name + '.js')));
    const [workflow, executor] = await Promise.all(['workflow', 'executor'].map(hydrate));
    const kind = original.kind ?? 'request';
    const models = initialModels(units, kind);
    const changeFields = kind === 'change' ? {
      change: original.requirement === 'OpenSpec change: ' + original.change ? original.change : null,
      candidates: original.candidates,
      openspec: { root: target, store: null, source: 'replay' },
    } : {};
    if (kind === 'change' && !Array.isArray(changeFields.candidates)) missing('change の候補が記録されていない');
    if (kind !== 'request' && kind !== 'change') missing('案件の種類を再現できない');
    state = workflow.create(target, original.requirement, base, original.id, { kind, ...models, ...changeFields });
    let cursor = 0;
    let active;
    let stop;
    let recovering;
    const current = () => units[cursor];
    const read = unit => recordAt(folder, unit);
    const check = async () => {
      const report = current()?.preflight;
      if (typeof report?.ok !== 'boolean') {
        stop = new ReplayStop({ outcome: 'unreplayable', reason: '事前確認の記録がない', attempt: state.attempts + 1 });
        return { ok: false };
      }
      return { ok: report.ok, ...(report.ok ? {} : { error: '記録では事前確認に失敗' }) };
    };
    const limits = async (value, candidate) => {
      if (stop) throw stop;
      if (value.attemptAssignment && active) {
        const { metric, result } = read(active);
        compare('試行後の状態', metric.status, value.status, value.attempts);
        compare('回答待ちの種類', recordedWait(active, metric, result), waitKind(value), value.attempts);
        active = undefined;
        cursor++;
        return { limits: metric.afterLimits ?? null, failure: null };
      }
      const unit = current();
      const number = value.attempts + 1;
      compare('次の記録', unit?.type ?? '終了', ['attempt', 'limited'].includes(unit?.type) ? unit.type : '実行', number);
      const stage = unit.type === 'attempt' ? unit.detail?.stage : unit.selection?.stage;
      compare('工程', stage, value.stage, number);
      if (unit.type === 'attempt') {
        compare('試行番号', unit.detail?.attempt, number, number);
        read(unit);
      }
      const selected = unit.selection;
      const match = [selected?.normal, selected?.fallback].find(entry => entry?.cli === candidate.cli &&
        (entry.model ?? null) === (candidate.model ?? null) && (entry.effort ?? null) === (candidate.effort ?? null));
      if (match) {
        const metric = unit.type === 'attempt' ? read(unit).metric : null;
        const rateLimits = metric && (!metric.cli || metric.cli === candidate.cli && metric.model === candidate.model &&
          metric.effort === candidate.effort) ? metric.beforeLimits : match.rateLimits;
        return { limits: rateLimits ?? null, failure: null };
      }
      if (selected) missing('候補モデルの利用枠を記録から特定できない', number);
      if (unit.type === 'attempt') return { limits: read(unit).metric.beforeLimits, failure: null };
      missing('回復待ちの利用枠が記録されていない', number);
    };
    const runner = async (value, directory) => {
      const unit = current();
      if (unit.type !== 'attempt') {
        stop = new ReplayStop({ outcome: 'different', field: '状態', expected: 'limited', actual: 'running', attempt: value.attempts });
        throw stop;
      }
      try {
        active = unit;
        const { metric, result } = read(unit);
        for (const key of ['cli', 'model', 'effort']) {
          if (Object.hasOwn(metric, key)) compare('選択した候補の ' + key, metric[key], value.attemptAssignment[key], value.attempts);
        }
        writeFileSync(join(directory, 'invocation.json'), JSON.stringify({
          cli: value.attemptAssignment.cli, sessionId: metric.sessionId ?? null,
        }));
        return structuredClone(result);
      } catch (error) {
        stop = error;
        throw error;
      }
    };
    const isAutomatic = () => current()?.type === 'limited' &&
      ['attempt', 'limited'].includes(units[cursor + 1]?.type);
    const progress = value => {
      if (stop) throw stop;
      const unit = current();
      if (unit?.type === 'preflight') {
        compare('事前確認後の状態', 'failed', value.status, value.attempts);
        cursor++;
      } else if (value.status === 'limited' && unit?.type === 'limited') {
        recovering = isAutomatic() ? unit : undefined;
        cursor++;
        if (!recovering) throw pause;
      } else if (value.status === 'limited' && unit?.type === 'attempt') {
        compare('試行前の状態', 'ready', value.status, value.attempts + 1);
      }
      if (value.status === 'ready' && !['attempt', 'limited'].includes(current()?.type)) {
        throw pause;
      }
    };
    const pause = new Error('次の記録へ');
    while (current()) {
      const unit = current();
      if (['attempt', 'limited', 'preflight'].includes(unit.type)) {
        compare('試行前の状態', 'ready', state.status, state.attempts + 1);
        const cursorBefore = cursor;
        recovering = undefined;
        try {
          await executor.run(state, runner, base, progress, check, limits, async () => [], {
            delegationFolder: join(work, 'no-delegations'), waitLimits: true,
            now: () => Date.parse(recovering?.time),
            async wait(ms) {
              if (!recovering) compare('回復待ち', false, true, state.attempts + 1);
              const recorded = Date.parse(current()?.time) - Date.parse(recovering.time);
              if (!Number.isFinite(recorded) || recorded < 0) missing('回復待ちの時刻が記録されていない', state.attempts + 1);
              waits.push({ attempt: state.attempts + 1, recordedMs: recorded, replayedMs: ms });
              compare('回復待ち時間', recorded, ms, state.attempts + 1);
              recovering = undefined;
            },
            describeGit: async () => ({}),
            validateTasks: () => read(active).metric.outcome === 'revise' ? ['記録ではタスクが未完了'] : [],
            review: async () => {
              const review = active?.reviews.shift();
              if (review) return review;
              stop = new ReplayStop({ outcome: 'unreplayable', reason: '計画審査の判断が記録されていない', attempt: state.attempts });
              throw stop;
            },
          });
        } catch (error) { if (error !== pause) throw error; }
        if (recovering) compare('回復待ち', true, false, state.attempts + 1);
        if (cursor === cursorBefore) compare('記録の進行', unit.type, state.status, state.attempts + 1);
      } else {
        await client(unit, state, workflow, base, work);
        cursor++;
      }
    }
    compare('最終試行番号', original.attempts, state.attempts, state.attempts + 1);
    compare('最終工程', original.stage, state.stage, state.attempts);
    compare('最終状態', original.status, state.status, state.attempts);
    if (original.status === 'waiting') compare('最終回答待ちの種類', waitKind(original), waitKind(state), state.attempts);
    return { outcome: 'matched', attempts: state.attempts, waits };
  } catch (error) {
    if (error instanceof ReplayStop) return { ...error.result, waits };
    return { outcome: 'unreplayable', reason: '実行器に記録を適用できない', attempt: state?.attempts, waits };
  }
}
