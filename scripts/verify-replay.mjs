import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { executorVersion } from '../src/executor-version.js';
import { coverage } from '../test/scenarios/coverage.mjs';
import { scenarioDefinitions } from '../test/scenarios/definitions.mjs';
import { probeDefinitions } from '../test/scenarios/probe-definitions.mjs';
import { caseId, replayCase } from '../test/scenarios/replay.mjs';
import { saveReport } from '../test/scenarios/report.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
try {
  const { values } = parseArgs({ options: { case: { type: 'string' }, help: { type: 'boolean' } } });
  if (values.help) {
    console.log('npm run verify:replay -- [--case <ID>]');
  } else {
    if (values.case !== undefined && !caseId.test(values.case)) throw new Error('案件IDが不正です');
    const data = join(root, 'data');
    const all = readdirSync(data, { withFileTypes: true }).filter(entry => entry.isDirectory() && caseId.test(entry.name))
      .map(entry => entry.name).sort();
    const ids = values.case ? all.filter(id => id === values.case) : all;
    if (!ids.length) throw new Error('再生する案件がありません');

    const parent = join(root, 'agent-docs');
    mkdirSync(parent, { recursive: true });
    const work = mkdtempSync(join(parent, 'replay-'));
    const localConfig = readFileSync(join(root, 'workflow.config.json'));
    const runs = [];
    try {
      const executor = join(work, 'executor');
      mkdirSync(executor);
      for (const name of ['src', 'package.json', 'workflow.config.json']) {
        cpSync(join(root, name), join(executor, name), { recursive: true });
      }
      for (const id of ids) runs.push({ id, ...await replayCase(join(data, id), join(work, id), executor) });
    } finally {
      const within = relative(realpathSync(parent), realpathSync(work));
      if (!within || within === '..' || within.startsWith('..' + sep) || isAbsolute(within)) {
        throw new Error('再生用ディレクトリの場所が不正です');
      }
      rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
    const counts = { matched: 0, different: 0, unreplayable: 0 };
    const reasons = {};
    for (const run of runs) {
      counts[run.outcome]++;
      if (run.reason) reasons[run.reason] = (reasons[run.reason] ?? 0) + 1;
    }
    const fingerprint = { codexVersion: null, models: null,
      hashes: { 'workflow.config.json': createHash('sha256').update(localConfig).digest('hex') } };
    const executor = executorVersion();
    const definition = { name: 'replay', items: ['V-B1', 'V-B3'], ...(values.case ? { case: values.case } : {}) };
    const { path } = saveReport(join(parent, 'scenario-reports'), {
      name: values.case ? 'replay-' + values.case : 'replay', definition, executor, executorCommit: executor.commit,
      executorDirty: executor.dirty, fingerprint,
      coverage: coverage([...scenarioDefinitions(), ...probeDefinitions(), definition]), counts, reasons, runs,
    });
    console.log(JSON.stringify({ counts, reasons, report: path }, null, 2));
    if (counts.different) process.exitCode = 1;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
