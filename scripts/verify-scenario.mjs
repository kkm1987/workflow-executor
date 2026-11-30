import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { capture, resolveCodex } from '../src/commands.js';
import { executorVersion } from '../src/executor-version.js';
import { coverage } from '../test/scenarios/coverage.mjs';
import { scenarioDefinitions } from '../test/scenarios/definitions.mjs';
import { prepareRun } from '../test/scenarios/prepare.mjs';
import { probeDefinitions, probeInput } from '../test/scenarios/probe-definitions.mjs';
import { planningRates, probeRates } from '../test/scenarios/probe-judge.mjs';
import { runProbe } from '../test/scenarios/probe.mjs';
import { fingerprint, saveReport } from '../test/scenarios/report.mjs';
import { scaleReport } from '../test/scenarios/scale.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
const probe = args[0] === '--probe';
if (probe) args.shift();
const scenarios = scenarioDefinitions();
const probes = probeDefinitions();
const definitions = probe ? probes : scenarios;
const names = definitions.map(definition => definition.name);
const help = `npm run verify:${probe ? 'probe' : 'scenario'} -- <名前> [--repeat n] [--source <ローカルリポジトリ>]\n` + names.join('、');

try {
  const { positionals, values } = parseArgs({
    args, allowPositionals: true,
    options: { repeat: { type: 'string' }, source: { type: 'string' }, help: { type: 'boolean' } },
  });
  if (values.help) {
    console.log(help);
  } else {
    const definition = definitions.find(entry => entry.name === positionals[0]);
    const requested = values.repeat ?? String(definition?.repeat ?? 1);
    const repeats = Number(requested);
    if (!definition || positionals.length !== 1 || !/^\d+$/.test(requested) || !Number.isSafeInteger(repeats) ||
        repeats < 1 || (probe && repeats > 5)) {
      throw new Error(help);
    }
    if (probe && ['envelope', 'auto-review', 'continuation'].includes(definition.judge) && !existsSync(join(root, 'src', 'envelopes.js'))) {
      throw new Error('P1・P2・P5 の実行には approval-envelopes の実装が必要です');
    }
    const runScenario = probe ? null : (await import('../test/scenarios/run.mjs')).runScenario;
    const submodule = join(root, 'scenarios', 'target');
    const fallback = join(root, 'agent-docs', 'scenario-target');
    const source = values.source ? resolve(values.source) : existsSync(join(submodule, '.git')) ? submodule : fallback;
    if (!existsSync(join(source, '.git'))) {
      throw new Error('検証用リポジトリを初期化するか、--source でローカルリポジトリを指定してください');
    }
    const parent = join(root, 'agent-docs');
    mkdirSync(parent, { recursive: true });
    const directory = mkdtempSync(join(parent, 'scenario-' + definition.name + '-'));
    const executor = executorVersion();
    const codexVersion = (await capture(resolveCodex(), ['--version'], root)).trim();
    const config = JSON.parse(readFileSync(new URL('../test/scenarios/executor.config.json', import.meta.url), 'utf8'));
    const environment = fingerprint({ codexVersion, models: config.models });
    const runs = [];
    for (const variant of definition.variants ?? ['default']) {
      for (let i = 1; i <= repeats; i++) {
        const name = probe ? variant + '-' + i : String(i);
        const run = join(directory, name);
        let result;
        try {
          const prepared = await prepareRun(probe ? probeInput(definition, variant) : definition, run, source);
          result = await (probe ? runProbe(definition, variant, prepared) : runScenario(definition, prepared));
        } catch (error) {
          const executionError = join(directory, name + '-error.log');
          writeFileSync(executionError, String(error.stack ?? error) + '\n');
          result = { outcome: 'failed', run, executionError, ...(probe ? { variant } : {}) };
        }
        runs.push(result);
        console.log(JSON.stringify({ name: definition.name, run: name, outcome: result.outcome, status: result.status }));
      }
    }
    const rates = probe ? probeRates(runs) : undefined;
    const questions = definition.judge === 'planning' ? planningRates(runs) : undefined;
    const unattended = probe ? undefined : {
      completed: runs.filter(run => run.unattended).length, runs: runs.length,
      rate: runs.filter(run => run.unattended).length / runs.length,
    };
    const reports = join(parent, 'scenario-reports');
    const fixtureCommit = runs.find(run => run.fixtureCommit)?.fixtureCommit;
    const scale = definition.scaleTasks && fixtureCommit
      ? scaleReport(reports, { definition, fingerprint: environment, executor, runs, fixtureCommit }) : undefined;
    if (scale?.status === 'compared') for (const run of runs) {
      if (run.status === 'completed' && run.items?.['V-C3'] === 'passed') run.items['V-H1'] = 'passed';
    }
    const { path } = saveReport(reports, {
      name: definition.name, definition, repeats, executor, executorCommit: executor.commit, executorDirty: executor.dirty,
      config, rates, unattended, questions, scale,
      coverage: coverage([...scenarios, ...probes, { items: ['V-B1', 'V-B3'] }]), fingerprint: environment, runs,
    });
    if (rates) console.log(JSON.stringify(rates));
    console.log(path);
    if (runs.some(run => run.outcome !== 'passed')) process.exitCode = 1;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
