import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { sourceHash } from '../src/executor-version.js';
import fixtures from './fixtures/stats/cases.json' with { type: 'json' };
import { classify, normalizeCause, reportText } from './scenarios/classification.mjs';
import { readStatsCases } from './scenarios/stats-records.mjs';
import { aggregateStats } from './scenarios/stats.mjs';
import { collectMetrics } from './scenarios/judge.mjs';
import { compareStats, renderStats } from './scenarios/stats-report.mjs';
import { saveReport } from './scenarios/report.mjs';

function temporary(t) {
  const parent = fileURLToPath(new URL('../agent-docs/', import.meta.url));
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(join(parent, 'stats-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 2 }));
  return directory;
}

test('実行器の版は内容で変わり、Gitのない複製でも1起動内で同じ値を使う', async t => {
  const dir = temporary(t);
  const src = join(dir, 'src');
  mkdirSync(src);
  cpSync(new URL('../src/executor-version.js', import.meta.url), join(src, 'executor-version.js'));
  writeFileSync(join(src, 'probe.js'), 'export const value = 1;');
  const before = sourceHash(src);
  assert.equal(sourceHash(src), before);
  const { executorVersion } = await import(pathToFileURL(join(src, 'executor-version.js')));
  assert.deepEqual(executorVersion(), { commit: null, dirty: null, sourceHash: before });
  writeFileSync(join(src, 'probe.js'), 'export const value = 2;');
  assert.notEqual(sourceHash(src), before);
  assert.equal(executorVersion().sourceHash, before);
});

test('原因の分類・未分類と、時刻・パス・数値を除いた同一性を確認する', () => {
  assert.equal(classify('Access is denied: C:\\tmp\\42').category, '環境とサンドボックスの制約');
  assert.deepEqual(classify('Access is denied: C:\\tmp\\42'), classify('Access is denied: /tmp/77'));
  assert.equal(classify('承認が必要です').category, '許可の確認');
  assert.equal(classify('何を選びますか').category, '未分類');
  assert.equal(classify(null).category, '未分類');
  assert.equal(normalizeCause('build 12 at "C:\\tmp\\out" 2026-11-30T09:30:00Z'),
    normalizeCause('build 23 at /tmp/build 2026-12-01T05:05:00Z'));
  assert.equal(reportText('api_key=abcdefgh12345'), '[認証情報]');
});

const epoch = Date.parse('2026-11-30T00:00:00Z');
const iso = time => new Date(epoch + time * 1000).toISOString();
const json = (path, content) => writeFileSync(path, JSON.stringify(content));
function materialize(data) {
  for (const [id, source] of Object.entries(fixtures)) {
    const directory = join(data, id);
    mkdirSync(directory, { recursive: true });
    const events = [];
    const event = (type, time, detail) => events.push({ type, time: iso(time), detail });
    event('created', 0, '固定の案件');
    source.attempts.forEach((step, index) => {
      const number = index + 1;
      const attempt = join(directory, 'attempt-' + String(number).padStart(4, '0'));
      mkdirSync(attempt);
      const metric = { attempt: number, stage: step.stage, startedAt: iso(step.at), finishedAt: iso(step.at + 2),
        outcome: step.outcome, status: step.status, durationMs: 2000, completedTasksBefore: 0,
        completedTasksAfter: step.completed, usage: { input_tokens: 100, cached_input_tokens: 30, output_tokens: 10 },
        beforeLimits: { primary: { usedPercent: 10 } }, afterLimits: { primary: { usedPercent: 12 } },
        ...(step.hash ? { executor: { commit: 'new-commit', dirty: true, sourceHash: step.hash } } : {}) };
      const result = { outcome: step.outcome, summary: step.error ?? '結果', question: step.question ?? '' };
      json(join(attempt, 'metrics.json'), metric);
      json(join(attempt, 'result.json'), result);
      event('started', step.at, { attempt: number, stage: step.stage });
      event(step.status === 'failed' ? 'failed' : step.status === 'completed' ? 'completed' : 'finished', step.at + 2, result);
      if (step.action) {
        event(step.action, step.at + 3, {});
        if (step.action === 'granted') event('answered', step.at + 3, { answer: '許可しました: 固定の操作' });
        if (step.action === 'answered') event('scenario_intervention', step.at + 3, { kind: 'question' });
      }
    });
    json(join(directory, 'state.json'), { status: source.status, createdAt: iso(0), updatedAt: iso(source.attempts.at(-1).at + 2) });
    writeFileSync(join(directory, 'events.jsonl'), events.map(entry => JSON.stringify(entry)).join('\n'));
  }
}

const checksum = folder => createHash('sha256').update(readdirSync(folder, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort()
  .map(path => readFileSync(path, 'utf8')).join('\0')).digest('hex');

test('集計を版ごとに分け、版をまたぐ案件は案件指標から除外する', t => {
  const data = temporary(t);
  materialize(data);
  const before = checksum(data);
  const records = readStatsCases(data);
  const history = [{ time: epoch + 30_000, commit: 'later' }, { time: epoch, commit: 'old' }];
  const result = aggregateStats(records, { currentHash: 'new', history });
  assert.equal(result.all.attempts, 8);
  assert.equal(result.all.cases, 3);
  assert.equal(result.all.estimatedAttempts, 3);
  assert.equal(result.all.mixedCases, 1);
  assert.equal(result.all.eligibleCases, 2);
  assert.equal(result.all.unattendedRate, 0.5);
  assert.equal(result.all.owners.byKind.granted, 1);
  assert.equal(result.latest.owners.answersByStage.execute, 1);
  assert.equal(result.latest.attempts, 5);
  assert.deepEqual(result.byVersion.map(version => version.key), ['commit:old', 'src:new']);
  assert.equal(result.all.repeatedStops, 1);
  assert.equal(result.all.questions['未分類'], 2);
  assert.ok(result.unclassified.some(entry => entry.text === '何を選びますか'));
  assert.equal(result.all.implementation.noProgressStops, 3);
  assert.equal(result.all.cost.primary.perAttempt, 2);
  assert.equal(result.all.cost.input_tokens.perCompletedTask, 800 / 3);
  assert.equal(result.all.cachedInputRatio, 0.3);
  assert.equal(result.all.utilization.measuredCases, 2);
  assert.equal(result.latest.small, true);
  const comparable = records.filter(record => record.id.startsWith('2222'));
  const expected = aggregateStats(comparable, { currentHash: 'new', history }).all;
  const scenario = collectMetrics(comparable.map(record => ({ ...record, state: { ...record.state, id: record.id,
    attempts: record.attempts.length, metrics: record.attempts.map(attempt => attempt.metric) } })), [], 0).automation;
  for (const key of ['interventions', 'repeatedStops', 'implementation', 'cachedInputRatio', 'utilization']) {
    assert.deepEqual(scenario[key], expected[key], key);
  }
  const noLatest = aggregateStats(records, { currentHash: 'newer', history });
  assert.equal(noLatest.latest.attempts, 0);
  assert.equal(noLatest.reference, 'src:new');
  assert.deepEqual(noLatest.baselines, ['src:new', 'commit:old']);
  assert.deepEqual(result.baselines, ['commit:old']);
  assert.equal(aggregateStats(records, { currentHash: 'new', history, since: epoch + 45_000 }).all.eligibleCases, 0);
  assert.equal(checksum(data), before);
});

test('R-statsは現行版を除き、最後の試行が新しい過去版を最大3件選ぶ', () => {
  const trials = [['historical', 10], ['previous', 60], ['middle', 70], ['recent', 80],
    ['historical', 90], [null, 95], ['current', 100], ['undated', NaN]];
  const attempts = trials.map(([id, time], index) => ({
    number: index + 1, started: epoch + time * 1000, stage: 'execute',
    metric: id ? { executor: { sourceHash: id } } : {},
  }));
  const records = [{ id: 'case', state: { status: 'completed' }, attempts, events: [], unreadable: [] }];
  const stats = aggregateStats(records, { currentHash: 'current' });
  assert.equal(stats.latest.attempts, 1);
  assert.deepEqual(stats.baselines, ['src:historical', 'src:recent', 'src:middle']);
  const oldest = stats.byVersion.find(version => version.key === 'src:historical');
  assert.equal(oldest.observedFrom, iso(10));
  assert.equal(oldest.observedTo, iso(90));
  assert.equal(oldest.small, true);
  assert.deepEqual(aggregateStats(records, { currentHash: 'current', since: epoch + 85_000 }).baselines, ['src:historical']);
});

test('R-stats は同一条件の前回との差を保存する', t => {
  const directory = temporary(t);
  materialize(directory);
  const records = readStatsCases(directory);
  const history = [{ time: epoch, commit: 'old' }];
  const report = (currentHash, since) => ({ name: 'stats', runs: [], definition: { since },
    stats: aggregateStats(records, { currentHash, history, since }) });
  const options = { sameScope: previous => previous.definition.since === epoch, compare: compareStats, render: renderStats };
  saveReport(directory, report('new', epoch), options);
  saveReport(directory, report('new', epoch + 45_000), options);
  const { report: next, path } = saveReport(directory, report('newer', epoch), options);
  assert.equal(next.comparison.status, 'compared');
  assert.ok(next.comparison.groups.find(group => group.key === 'latest').changes.some(change => change.metric === 'attempts' && change.delta === -5));
  const markdown = readFileSync(path.replace(/\.json$/, '.md'), 'utf8');
  assert.match(markdown, /現行版（少数）.*0 \/ 0/);
  assert.match(markdown, /src:new（少数）.*記録されたソースハッシュ/);
  assert.match(markdown, /commit:old（少数）.*3\/3試行を推定/);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).stats.baselines, ['src:new', 'commit:old']);
});
