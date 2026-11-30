import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function fingerprint({ home = process.env.CODEX_HOME || join(homedir(), '.codex'), codexVersion, models }) {
  const hash = path => {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    return stat?.isFile() ? sha256(readFileSync(path)) : stat ? 'unavailable' : null;
  };
  const rules = join(home, 'rules');
  const files = lstatSync(rules, { throwIfNoEntry: false })?.isDirectory()
    ? readdirSync(rules).filter(name => name.endsWith('.rules')).sort() : [];
  return { codexVersion, models, hashes: {
    'AGENTS.md': hash(join(home, 'AGENTS.md')),
    'config.toml': hash(join(home, 'config.toml')),
    rules: Object.fromEntries(files.map(name => [name, hash(join(rules, name))])),
  } };
}

export function medians(runs) {
  const measured = runs.map(run => run.metrics);
  const keys = new Set(measured.flatMap(metric => Object.keys(metric ?? {})));
  return Object.fromEntries([...keys].flatMap(key => {
    const values = measured.map(metric => metric?.[key]);
    if (!values.every(Number.isFinite)) return [];
    values.sort((a, b) => a - b);
    const middle = Math.floor(values.length / 2);
    return [[key, values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2]];
  }));
}

const defaults = { attempts: 2, waits: 0, inputTokens: { ratio: 0.3 }, cachedInputTokens: { ratio: 0.3 }, outputTokens: { ratio: 0.3 } };
const stable = value => JSON.stringify(value, (_key, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
export const sameFingerprint = (a, b) => stable(a) === stable(b);

export function compareReports(current, previous, tolerances = defaults) {
  if (!previous) return { status: 'no-previous' };
  if (!sameFingerprint(current.fingerprint, previous.fingerprint)) return { status: 'incomparable' };
  const differences = Object.entries(current.medians).flatMap(([key, value]) => {
    const before = previous.medians[key];
    if (!Number.isFinite(before)) return [];
    const tolerance = tolerances[key];
    const delta = value - before;
    return [{ key, before, value, delta, worse: tolerance !== undefined &&
      delta > (typeof tolerance === 'number' ? tolerance : before * tolerance.ratio) }];
  });
  return { status: 'compared', differences };
}

const comparisons = { 'no-previous': '前回の報告なし', incomparable: '環境の指紋が異なるため比較できない', compared: '前回との比較' };
const outcomes = { passed: '合格', failed: '不合格', cutoff: '打ち切り', pending: '未判定',
  matched: '一致', different: '食い違い', unreplayable: '再生不能' };
const inline = value => value.replace(/\s+/g, ' ').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export function saveReport(parent, draft, { sameScope = () => true, compare = compareReports, render } = {}) {
  if (!/^[a-z0-9-]+$/.test(draft.name)) throw new Error('報告名が不正です');
  const folder = join(parent, draft.name);
  mkdirSync(folder, { recursive: true });
  let previous;
  for (const name of readdirSync(folder).filter(name => name.endsWith('.json')).sort().reverse()) {
    const candidate = JSON.parse(readFileSync(join(folder, name), 'utf8'));
    if (sameScope(candidate)) { previous = candidate; break; }
  }
  const report = { ...draft, medians: medians(draft.runs) };
  report.comparison = compare(report, previous, draft.definition?.tolerances);
  const stem = join(folder, new Date().toISOString().replaceAll(':', '-') + '-' + randomUUID());
  const markdown = render ? render(report) : [
    '# ' + report.name, '',
    ...(report.counts ? ['## 集計', '', ...Object.entries(report.counts).map(([key, value]) => `- ${outcomes[key]} ${value}件`),
      ...Object.entries(report.reasons ?? {}).map(([reason, count]) => `  - ${reason} ${count}件`), ''] : []),
    ...(report.rates ? ['## 合格率', '', ...Object.entries(report.rates).map(([variant, value]) =>
      `- ${variant} ${value.rate === null ? '判定なし' : (value.rate * 100).toFixed(1) + '%'}（合格 ${value.passed}、不合格 ${value.failed}、打ち切り ${value.cutoff}）`), ''] : []),
    ...(report.questions ? ['## 質問の要否', '', ...Object.entries(report.questions).map(([variant, value]) =>
      `- ${variant} ${value.metric} ${value.rate === null ? '判定なし' : (value.rate * 100).toFixed(1) + '%'}（${value.mismatches}/${value.measured}）`), ''] : []),
    ...(report.unattended ? [`無人完走 ${report.unattended.completed}/${report.unattended.runs}回（${(report.unattended.rate * 100).toFixed(1)}%）`, ''] : []),
    '## 各回の判定', '',
    ...report.runs.map((run, index) => {
      const metrics = Object.entries(run.metrics ?? {}).filter(([, value]) => Number.isFinite(value))
        .map(([key, value]) => `${key}=${value}`).join('、');
      const items = Object.entries(run.items ?? {}).map(([id, result]) => `${id} ${outcomes[result]}`).join('、');
      return `- ${run.id ?? (index + 1) + '回目'} ${outcomes[run.outcome]}${metrics ? '（' + metrics + '）' : ''}` +
        (run.variant ? ` / ${run.variant}` : '') +
        (run.cutoff ? ` / ${run.cutoff.reason}（合成値）` : '') +
        (run.reason ? ` / ${run.reason}` : '') +
        (run.question ? '\n  - 質問 ' + inline(run.question) : '') +
        (run.stopReason ? '\n  - 停止理由 ' + inline(run.stopReason) : '') +
        (run.outcome === 'different' ? ` / 第${run.attempt}試行 ${run.field} ${run.expected} → ${run.actual}` : '') +
        (items ? '\n  - ' + items : '') +
        (run.automation?.interventions.total ? '\n  - 計画外の介入 ' + Object.entries(run.automation.interventions.byKind)
          .map(([kind, n]) => kind + ' ' + n + '件').join('、') : '') +
        (run.reasons?.length ? '\n  - ' + run.reasons.join('、') : '');
    }),
    '', '## 中央値', '', ...Object.entries(report.medians).map(([key, value]) => `- ${key} ${value}`),
    '', '## 比較', '', comparisons[report.comparison.status],
    ...(report.comparison.differences ?? []).map(({ key, before, value, worse }) =>
      `- ${key} ${before} → ${value}${worse ? '（許容外の悪化）' : ''}`), '',
    ...(report.scale ? ['## 2タスク版と8タスク版の比較', '',
      { 'awaiting-peer': '同じ条件で実行したもう一方の報告を待っています。',
        insufficient: '費用の推定に必要な計測が揃っていません。', compared: '2条件の中央値から費用を推定しました。' }[report.scale.status],
      ...Object.entries(report.scale.metrics ?? {}).map(([key, value]) =>
        `- ${key} 固定費 ${value.fixed.toFixed(2)}、タスクあたり ${value.perTask.toFixed(2)}`),
      ...(report.scale.two ? [[2, report.scale.two], [8, report.scale.eight]].map(([count, row]) =>
        `- ${count}タスク版 完了数/ターン ${row.tasksPerTurn ?? '未計測'}、キャッシュ入力率 ${row.cachedInputRatio === null
          ? '未計測' : (row.cachedInputRatio * 100).toFixed(1) + '%'}`) : []), ''] : []),
  ].join('\n');
  writeFileSync(stem + '.md', markdown, { flag: 'wx' });
  writeFileSync(stem + '.tmp', JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  renameSync(stem + '.tmp', stem + '.json');
  return { report, path: stem + '.json' };
}
