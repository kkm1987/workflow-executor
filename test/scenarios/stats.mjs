import { classify, reportText } from './classification.mjs';

const actions = ['answered', 'approved', 'granted', 'approval_deferred', 'retry_requested', 'closed'];
const tokenKeys = ['input_tokens', 'cached_input_tokens', 'output_tokens'];
const costs = [...tokenKeys, 'primary', 'secondary'];
const rate = (numerator, denominator) => denominator > 0 ? numerator / denominator : null;
const sum = values => values.reduce((total, value) => total + value, 0);
const increment = (object, key) => { object[key] = (object[key] ?? 0) + 1; };
const measurable = values => values.filter(Number.isFinite);

function versionFor(attempt, history) {
  const { sourceHash, commit } = attempt.metric.executor ?? {};
  if (sourceHash) return { key: 'src:' + sourceHash, sourceHash, commit: commit ?? null, estimated: false };
  if (commit) return { key: 'commit:' + commit, sourceHash: null, commit, estimated: false };
  const prior = history.find(entry => entry.time < attempt.started);
  return prior ? { key: 'commit:' + prior.commit, sourceHash: null, commit: prior.commit, estimated: true, time: prior.time }
    : { key: 'unknown', sourceHash: null, commit: null, estimated: false };
}

function completedTasks(attempt) {
  const { metric, result } = attempt;
  const before = metric.completedTasksBefore ?? result?.completedTasksBefore;
  const after = metric.completedTasksAfter ?? result?.completedTasksAfter;
  if (Number.isSafeInteger(before) && Number.isSafeInteger(after) && before >= 0 && after >= 0) return Math.max(0, after - before);
  if (attempt.stage === 'review' && metric.outcome === 'ok' && metric.status === 'ready') return 1;
  return null;
}

function noProgress(attempt, state) {
  if (attempt.stage !== 'execute' || !attempt.metric.outcome || attempt.metric.outcome === 'ok') return false;
  const evidence = (Array.isArray(state.evidence) ? state.evidence : []).find(entry => entry?.attempt === attempt.number);
  const operations = Object.values(state.approval?.usage ?? {}).flatMap(entry => entry.operations ?? []);
  return !(completedTasks(attempt) > 0) &&
    !evidence?.changedFiles?.length && !evidence?.openspec?.changedFiles?.length &&
    !operations.some(operation => operation.attempt === attempt.number || (operation.attempt + 1 === attempt.number &&
      operation.sessionId && operation.sessionId === attempt.metric.sessionId));
}

const eventTime = event => Date.parse(event.time);

function caseFacts(record, history) {
  const { state, events } = record;
  const attempts = record.attempts.map(attempt => ({ ...attempt, version: versionFor(attempt, history),
    completed: completedTasks(attempt), noProgress: noProgress(attempt, state), caseId: record.id }));
  const byNumber = new Map(attempts.map(attempt => [attempt.number, attempt]));
  const owners = [];
  const stops = [];
  const interventions = [];
  let current;
  let granted = false;
  const stop = (type, text, time, trial = current) => {
    const { category, cause } = classify(text);
    stops.push({ type, category, cause, text: category === '未分類' ? reportText(text) : undefined, time,
      number: trial?.number, stage: trial?.stage, version: trial?.version.key, caseId: record.id });
  };
  const failures = new Set();
  const questions = new Set();
  for (const [index, event] of events.entries()) {
    const { type, detail } = event;
    const time = eventTime(event);
    if (type === 'started') {
      current = byNumber.get(detail?.attempt);
      granted = false;
    }
    const trial = current ?? attempts.findLast(attempt => attempt.started <= time);
    if (type === 'scenario_intervention' && typeof detail?.kind === 'string') {
      interventions.push({ kind: detail.kind, time, version: trial?.version.key });
    }
    if (type === 'failed') {
      stop('failure', typeof detail === 'string' ? detail : detail?.summary, time, trial);
      if (trial) failures.add(trial.number);
    }
    if (type === 'finished' && trial && (trial.metric.status === 'waiting' ||
        (!trial.metric.status && ['question', 'permission'].includes(detail?.outcome)))) {
      const next = events.slice(index + 1).find(entry => ['started', 'answered', 'approved', 'granted', 'closed'].includes(entry.type));
      const question = detail?.question || (next?.type === 'answered' ? next.detail?.question : null);
      stop('question', question, time, trial);
      questions.add(trial.number);
    }
    if (type === 'answered' && (detail?.operationApproval || (granted && detail?.answer?.startsWith('許可しました:')))) continue;
    granted = type === 'granted' || type === 'auto_grant';
    const kind = type === 'operations_granted' && detail?.owner ? 'granted' : type;
    if (actions.includes(kind) && !(type === 'closed' && detail?.reason === 'archived' && detail?.from === 'completed')) {
      owners.push({ kind, stage: trial?.stage ?? '不明', time, version: trial?.version.key, caseId: record.id });
    }
  }
  for (const attempt of attempts) {
    const time = Number.isFinite(attempt.finished) ? attempt.finished : attempt.started;
    if (attempt.metric.status === 'failed' && !failures.has(attempt.number)) {
      stop('failure', attempt.metric.error || attempt.result?.summary, time, attempt);
    }
    if (attempt.metric.status === 'waiting' && !questions.has(attempt.number)) {
      stop('question', attempt.result?.question || (attempts.at(-1) === attempt ? state.question : ''), time, attempt);
    }
  }
  const seen = new Set();
  for (const entry of stops.sort((a, b) => a.time - b.time)) {
    const key = entry.category + '\0' + entry.cause;
    entry.repeated = Boolean(entry.cause && seen.has(key));
    if (entry.cause) seen.add(key);
  }
  return { ...record, attempts, owners, stops, interventions };
}

function utilization(caseData) {
  const { state, events, attempts, owners } = caseData;
  const start = Date.parse(state.createdAt ?? events[0]?.time);
  const completion = events.find(event => event.type === 'completed' && event.detail?.outcome === 'ok');
  const end = Date.parse((state.status === 'completed' || state.closed?.from === 'completed') ? completion?.time ?? state.updatedAt
    : state.updatedAt ?? events.at(-1)?.time);
  if (!(end > start) || attempts.some(attempt => !Number.isFinite(attempt.metric.durationMs))) return null;
  const starts = attempts.map(attempt => attempt.started);
  const answers = owners.map(owner => owner.time);
  const assignment = events.filter(event => event.type === 'assignment_selected').map(eventTime);
  const intervals = [
    ...attempts.filter(attempt => attempt.metric.status === 'waiting').map(attempt => ({
      at: attempt.finished, candidates: [...starts, ...answers],
    })),
    ...events.filter(event => event.type === 'limited').map(event => ({ at: eventTime(event), candidates: [...starts, ...answers, ...assignment] })),
  ].filter(interval => interval.at >= start && interval.at < end)
    .map(({ at, candidates }) => [at, Math.min(end, ...candidates.filter(time => time > at))])
    .sort(([a], [b]) => a - b);
  let last = start;
  let waiting = 0;
  for (const [from, to] of intervals) {
    waiting += Math.max(0, to - Math.max(last, from));
    last = Math.max(last, to);
  }
  const eligibleMs = end - start - waiting;
  return eligibleMs > 0 ? { activeMs: sum(attempts.map(attempt => attempt.metric.durationMs)), eligibleMs, waitingMs: waiting } : null;
}

function automation(attempts, stops, cases, interventions) {
  const implementation = attempts.filter(attempt => attempt.stage === 'execute');
  const knownImplementation = measurable(implementation.map(attempt => attempt.completed));
  const timing = cases.map(utilization).filter(Boolean);
  const measuredCache = attempts.filter(attempt => Number.isFinite(attempt.metric.usage?.input_tokens) &&
    Number.isFinite(attempt.metric.usage?.cached_input_tokens));
  const byKind = {};
  for (const entry of interventions) increment(byKind, entry.kind);
  return {
    interventions: { total: interventions.length, byKind },
    repeatedStops: stops.filter(stop => stop.repeated).length,
    implementation: { turns: implementation.length, measuredTurns: knownImplementation.length,
      completedTasks: sum(knownImplementation), tasksPerTurn: rate(sum(knownImplementation), knownImplementation.length),
      noProgressStops: implementation.filter(attempt => attempt.noProgress).length },
    cachedInputRatio: rate(sum(measuredCache.map(attempt => attempt.metric.usage.cached_input_tokens)),
      sum(measuredCache.map(attempt => attempt.metric.usage.input_tokens))),
    utilization: { measuredCases: timing.length, rate: rate(sum(timing.map(row => row.activeMs)), sum(timing.map(row => row.eligibleMs))) },
  };
}

export function scenarioAutomation(records) {
  const cases = records.map(({ state, events, attempts }) => caseFacts({
    id: state.id, state, events, attempts: attempts ?? (state.metrics ?? []).map(metric => ({
      metric, number: metric.attempt, stage: metric.stage, started: Date.parse(metric.startedAt), finished: Date.parse(metric.finishedAt),
    })),
  }, []));
  return automation(cases.flatMap(record => record.attempts), cases.flatMap(record => record.stops), cases,
    cases.flatMap(record => record.interventions));
}

function group(attempts, owners, stops, cases, mixedCases, partialCases, interventions) {
  const ids = new Set(attempts.map(attempt => attempt.caseId));
  let first = Infinity;
  let last = -Infinity;
  for (const { started } of attempts) {
    if (!Number.isFinite(started)) continue;
    first = Math.min(first, started);
    last = Math.max(last, started);
  }
  const completed = cases.filter(({ state }) => state.status === 'completed' || state.closed?.from === 'completed');
  const unattended = completed.filter(({ owners, interventions }) => !interventions.length && (owners.length === 0 ||
    (owners.length === 1 && owners[0].kind === 'approved' && owners[0].stage === 'prereview')));
  const byKind = Object.fromEntries(actions.map(kind => [kind, 0]));
  const answersByStage = {};
  for (const owner of owners) {
    increment(byKind, owner.kind);
    if (owner.kind === 'answered') increment(answersByStage, owner.stage);
  }
  const knownCompletions = measurable(attempts.map(attempt => attempt.completed));
  const persisted = new Map(cases.filter(record => Array.isArray(record.state.tasks))
    .map(record => [record.id, record.state.tasks.filter(task => task.status === 'completed').length]));
  const completionCounts = new Map();
  const missingCompletions = new Set();
  for (const attempt of attempts) {
    if (attempt.completed === null) missingCompletions.add(attempt.caseId);
    completionCounts.set(attempt.caseId, (completionCounts.get(attempt.caseId) ?? 0) + (attempt.completed ?? 0));
  }
  for (const id of missingCompletions) {
    if (!persisted.has(id)) continue;
    completionCounts.set(id, Math.max(completionCounts.get(id), persisted.get(id)));
    missingCompletions.delete(id);
  }
  const completions = sum([...completionCounts.values()]);
  const failures = {};
  const questions = {};
  for (const stop of stops) increment(stop.type === 'failure' ? failures : questions, stop.category);
  const cost = {};
  for (const key of costs) {
    const rows = attempts.flatMap(attempt => {
      const m = attempt.metric;
      const before = m.beforeLimits?.[key]?.usedPercent;
      const after = m.afterLimits?.[key]?.usedPercent;
      const value = tokenKeys.includes(key) ? m.usage?.[key] : Math.max(0, after - before);
      return Number.isFinite(value) ? [value] : [];
    });
    const total = sum(rows);
    cost[key] = { total: rows.length ? total : null, measuredAttempts: rows.length,
      perAttempt: rate(total, rows.length), perCompletedTask: rows.length === attempts.length && !missingCompletions.size ? rate(total, completions) : null };
  }
  return {
    attempts: attempts.length, cases: ids.size, estimatedAttempts: attempts.filter(attempt => attempt.version.estimated).length,
    observedFrom: Number.isFinite(first) ? new Date(first).toISOString() : null,
    observedTo: Number.isFinite(last) ? new Date(last).toISOString() : null,
    small: attempts.length < 20 || ids.size < 3, mixedCases, partialCases,
    eligibleCases: cases.length, completedCases: completed.length,
    completionRate: rate(completed.length, cases.length), unattendedRate: rate(unattended.length, cases.length),
    owners: { total: owners.length, byKind, answersByStage, unattributed: owners.filter(owner => !owner.version).length,
      perAttempt: rate(owners.length, attempts.length),
      perCompletedTask: !missingCompletions.size ? rate(owners.length, completions) : null },
    failures, questions,
    completedTasks: completions, completionMeasuredAttempts: knownCompletions.length,
    cost, ...automation(attempts, stops, cases, interventions),
  };
}

export function aggregateStats(records, { history = [], currentHash = null, since = -Infinity } = {}) {
  const chronology = [...history].sort((a, b) => b.time - a.time);
  const cases = records.map(record => caseFacts(record, chronology));
  const selected = cases.flatMap(record => record.attempts).filter(attempt => since === -Infinity || attempt.started >= since);
  const owners = cases.flatMap(record => record.owners).filter(owner => since === -Infinity || owner.time >= since);
  const stops = cases.flatMap(record => record.stops).filter(stop => since === -Infinity || stop.time >= since);
  const interventions = cases.flatMap(record => record.interventions).filter(entry => since === -Infinity || entry.time >= since);
  const versions = new Map();
  for (const attempt of selected) {
    const info = attempt.version;
    const time = info.time ?? (Number.isFinite(attempt.started) ? attempt.started : Infinity);
    if (!versions.has(info.key)) versions.set(info.key, { ...info, time });
    else versions.get(info.key).time = Math.min(versions.get(info.key).time, time);
  }
  const summarize = key => {
    const attempts = key === null ? selected : selected.filter(attempt => attempt.version.key === key);
    const touched = new Set(attempts.map(attempt => attempt.caseId));
    let mixed = 0;
    let partial = 0;
    const eligible = cases.filter(record => {
      if (!touched.has(record.id)) return false;
      const distinct = new Set(record.attempts.map(attempt => attempt.version.key));
      if (distinct.size > 1) { mixed++; return false; }
      if ((since !== -Infinity && record.attempts.some(attempt => !(attempt.started >= since))) || distinct.has('unknown') || !record.state.status) {
        partial++;
        return false;
      }
      return true;
    });
    return group(attempts, key === null ? owners : owners.filter(owner => owner.version === key),
      key === null ? stops : stops.filter(stop => stop.version === key), eligible, mixed, partial,
      key === null ? interventions : interventions.filter(entry => entry.version === key));
  };
  const byVersion = [...versions.values()].sort((a, b) => a.time - b.time || a.key.localeCompare(b.key))
    .map(({ estimated, ...version }) => ({ ...version, ...summarize(version.key) }));
  const current = currentHash ? 'src:' + currentHash : '';
  const latest = summarize(current);
  const baselines = byVersion.filter(version => version.key !== current && version.key !== 'unknown' && version.observedTo)
    .sort((a, b) => b.observedTo.localeCompare(a.observedTo) || a.key.localeCompare(b.key))
    .slice(0, 3).map(version => version.key);
  return { readCases: records.length, all: summarize(null), latest, byVersion,
    baselines, reference: latest.attempts ? null : baselines[0] ?? null,
    unclassified: stops.filter(stop => stop.category === '未分類').map(({ caseId, number, type, stage, text }) =>
      ({ caseId, attempt: number, type, stage, text: text || null })),
    unreadable: records.filter(record => record.unreadable.length).map(record => ({ id: record.id, files: record.unreadable })) };
}
