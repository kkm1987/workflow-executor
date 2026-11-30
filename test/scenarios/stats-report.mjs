function columns(report) {
  return [['all', '全試行', report.stats.all], ['latest', '最新の実行器', report.stats.latest],
    ...report.stats.byVersion.map(version => [version.key, version.key, version])];
}

function values(object, prefix = '') {
  return Object.entries(object).flatMap(([key, value]) => {
    const path = prefix ? prefix + '.' + key : key;
    return Number.isFinite(value) ? [[path, value]]
      : value && typeof value === 'object' ? values(value, path) : [];
  });
}

export function compareStats(current, previous) {
  if (!previous?.stats) return { status: 'no-previous', groups: [] };
  const old = new Map(columns(previous).map(([key, , data]) => [key, new Map(values(data))]));
  return { status: 'compared', groups: columns(current).flatMap(([key, , data]) => {
    const before = old.get(key);
    if (!before) return [];
    const changes = values(data).filter(([metric, value]) => before.has(metric) && before.get(metric) !== value)
      .map(([metric, value]) => ({ metric, before: before.get(metric), value, delta: value - before.get(metric) }));
    return [{ key, changes }];
  }) };
}

const percent = value => value === null ? '—' : (value * 100).toFixed(1) + '%';
const count = value => value === null ? '—' : new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 2 }).format(value);

export function renderStats(report) {
  const { all, latest, byVersion, baselines = [], unclassified, unreadable } = report.stats;
  const lines = ['# 実運用の自動化の指標', '',
    '## 現行版と最近の実行済みバージョン', '',
    '| 版 | 版の根拠 | 観測期間（UTC、試行開始） | 試行 / 案件 | 完了率 | 無人完走率 | 再停止 | 入力 / 出力トークン／試行 | 利用枠 5時間 / 週（pt／試行） |',
    '|---|---|---|---:|---:|---:|---:|---:|---:|'];
  const references = baselines.map(key => byVersion.find(version => version.key === key)).filter(Boolean);
  for (const [label, group] of [['現行版', latest], ...references.map(version => [version.key, version])]) {
    const basis = group === latest ? '現行のソースハッシュ' : group.sourceHash ? '記録されたソースハッシュ'
      : group.estimatedAttempts ? `Git commit（${group.estimatedAttempts}/${group.attempts}試行を推定）` : '記録された commit';
    const period = group.observedFrom ? `${group.observedFrom.slice(0, 16)} ～ ${group.observedTo.slice(0, 16)}` : '—';
    const name = label + (group.small ? '（少数）' : '');
    lines.push(`| ${name} | ${basis} | ${period.replaceAll('T', ' ')} | ${group.attempts} / ${group.cases} | ${percent(group.completionRate)} | ${percent(group.unattendedRate)} | ${group.repeatedStops} | ${count(group.cost.input_tokens.perAttempt)} / ${count(group.cost.output_tokens.perAttempt)} | ${count(group.cost.primary.perAttempt)} / ${count(group.cost.secondary.perAttempt)} |`);
  }
  if (!references.length) lines.push('', 'この集計条件では比較対象の過去版がありません。');
  lines.push('', '## 全試行と版ごとの内訳', '',
    '| 区分 | 試行 | 案件 | 推定試行 | 完了率 | 無人完走率 | 回答・承認など | 再停止 | 実装1ターンの完了数 | 稼働率 |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const [key, label, data] of columns(report)) {
    const name = label + (baselines.includes(key) ? '（比較基準）' : '') + (data.small ? '（少数）' : '');
    lines.push(`| ${name} | ${data.attempts} | ${data.cases} | ${data.estimatedAttempts} | ${percent(data.completionRate)} | ${percent(data.unattendedRate)} | ${data.owners.total} | ${data.repeatedStops} | ${count(data.implementation.tasksPerTurn)} | ${percent(data.utilization.rate)} |`);
  }
  lines.push('', `読み取った案件は ${report.stats.readCases} 件。全試行の案件単位指標の対象は ${report.stats.all.eligibleCases} 件。版をまたぐ案件は ${report.stats.all.mixedCases} 件。版・状態が不明、または期間をまたぐ案件は ${report.stats.all.partialCases} 件。`);
  lines.push('', '## 全試行の内訳', '');
  lines.push(`- 所有者の操作 ${Object.entries(all.owners.byKind).map(([key, n]) => key + ' ' + n).join('、')}`);
  lines.push(`- 失敗 ${Object.entries(all.failures).map(([key, n]) => key + ' ' + n).join('、') || '0件'}`);
  lines.push(`- 質問 ${Object.entries(all.questions).map(([key, n]) => key + ' ' + n).join('、') || '0件'}`);
  lines.push(`- キャッシュ入力の割合 ${percent(all.cachedInputRatio)}`);
  lines.push(`- 未分類 ${unclassified.length} 件。本文は JSON を参照。`);
  if (unreadable.length) lines.push(`- 読み取れない記録を含む案件 ${unreadable.length} 件。対象は JSON を参照。`);
  lines.push('', '## 前回との比較', '');
  if (report.comparison.status === 'no-previous') lines.push('同じ対象期間と案件の前回報告はありません。');
  else for (const { key, changes } of report.comparison.groups) {
    lines.push(`- ${key} ${changes.length} 指標が変化`);
    for (const change of changes.filter(entry => ['attempts', 'cases', 'owners.total', 'repeatedStops'].includes(entry.metric))) {
      lines.push(`  - ${change.metric} ${count(change.before)} → ${count(change.value)}`);
    }
  }
  return lines.join('\n') + '\n';
}
