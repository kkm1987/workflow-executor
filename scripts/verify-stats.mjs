import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { executorVersion } from '../src/executor-version.js';
import { caseId } from '../test/scenarios/replay.mjs';
import { saveReport } from '../test/scenarios/report.mjs';
import { readStatsCases } from '../test/scenarios/stats-records.mjs';
import { compareStats, renderStats } from '../test/scenarios/stats-report.mjs';
import { aggregateStats } from '../test/scenarios/stats.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
try {
  const { values } = parseArgs({ options: { case: { type: 'string' }, since: { type: 'string' }, help: { type: 'boolean' } } });
  if (values.help) {
    console.log('npm run verify:stats -- [--case <ID>] [--since <ISO日付または日時>]');
  } else {
    if (values.case !== undefined && !caseId.test(values.case)) throw new Error('案件IDが不正です');
    const since = values.since === undefined ? -Infinity : Date.parse(values.since);
    if (values.since !== undefined && (!/^\d{4}-\d{2}-\d{2}(?:T|$)/.test(values.since) || !Number.isFinite(since))) {
      throw new Error('--since に ISO 日付または日時を指定してください');
    }
    const records = readStatsCases(join(root, 'data'), values.case);
    if (!records.length) throw new Error('集計する案件がありません');
    const executor = executorVersion();
    let history = [];
    if (executor.commit) {
      history = execFileSync('git', ['log', '--format=%H%x09%ct', '--', 'src'], {
        cwd: root, encoding: 'utf8', windowsHide: true, timeout: 15000,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      }).trim().split('\n').filter(Boolean).map(line => {
        const [commit, seconds] = line.trim().split('\t');
        return { commit, time: Number(seconds) * 1000 };
      });
    }
    const filters = { case: values.case ?? null, since: Number.isFinite(since) ? new Date(since).toISOString() : null };
    const stats = aggregateStats(records, { since, currentHash: executor.sourceHash, history });
    const { path } = saveReport(join(root, 'agent-docs', 'scenario-reports'), {
      name: 'stats', definition: { name: 'r-stats', filters }, executor, runs: [], stats,
    }, { sameScope: report => report.definition?.filters?.case === filters.case && report.definition?.filters?.since === filters.since,
      compare: compareStats, render: renderStats });
    console.log(JSON.stringify({ attempts: stats.all.attempts, cases: stats.all.cases, latest: stats.latest.attempts,
      baselines: stats.baselines, reference: stats.reference, unclassified: stats.unclassified.length, report: path }, null, 2));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
