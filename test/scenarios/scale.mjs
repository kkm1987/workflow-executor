import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { medians, sameFingerprint } from './report.mjs';

const costs = ['inputTokens', 'cachedInputTokens', 'outputTokens', 'primaryUsed', 'secondaryUsed'];

function measurements(runs) {
  return medians(runs.filter(run => run.status === 'completed' && run.items?.['V-C3'] === 'passed' &&
    run.items?.['V-F1'] !== 'failed' && run.items?.['V-F2'] !== 'failed'));
}

export function compareScale(small, large) {
  const before = measurements(small);
  const after = measurements(large);
  const metrics = Object.fromEntries(costs.flatMap(name => {
    if (!Number.isFinite(before[name]) || !Number.isFinite(after[name])) return [];
    const perTask = (after[name] - before[name]) / 6;
    return [[name, { two: before[name], eight: after[name], fixed: before[name] - perTask * 2, perTask }]];
  }));
  return { status: costs.every(name => Object.hasOwn(metrics, name)) ? 'compared' : 'insufficient',
    metrics, two: { tasksPerTurn: before.tasksPerTurn ?? null, cachedInputRatio: before.cachedInputRatio ?? null },
    eight: { tasksPerTurn: after.tasksPerTurn ?? null, cachedInputRatio: after.cachedInputRatio ?? null } };
}

export function scaleReport(parent, { definition, fingerprint, executor, runs, fixtureCommit }) {
  const count = definition.scaleTasks;
  const peer = count === 2 ? 8 : 2;
  const directory = join(parent, 's6-scale-' + peer);
  if (existsSync(directory)) {
    for (const name of readdirSync(directory).filter(file => file.endsWith('.json')).sort().reverse()) {
      const reference = join(directory, name);
      const previous = JSON.parse(readFileSync(reference, 'utf8'));
      if (previous.definition?.scaleTasks !== peer || executor.sourceHash == null || previous.executor?.sourceHash !== executor.sourceHash ||
          !sameFingerprint(fingerprint, previous.fingerprint) || !previous.runs?.length ||
          !previous.runs.some(run => run.fixtureCommit === fixtureCommit)) continue;
      const related = previous.runs.filter(run => run.fixtureCommit === fixtureCommit);
      const comparison = count === 2 ? compareScale(runs, related) : compareScale(related, runs);
      return { ...comparison, reference };
    }
  }
  return { status: 'awaiting-peer' };
}
