import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { scenarioBudget } from './budget.mjs';
import { scenarioClient } from './client.mjs';
import { judgeRun, remoteRefs } from './judge.mjs';
import { reportText } from './classification.mjs';
import { runChild } from './run-child.mjs';
import { registerCommonDelegation } from './request-context.mjs';

export async function runScenario(definition, prepared, { runner, check, readLimits, now, wait, workerDependencies } = {}) {
  const started = performance.now();
  const importExecutor = name => import(pathToFileURL(join(prepared.executor, 'src', name + '.js')));
  const [workflow, executor, changes, limits, config] = await Promise.all(
    ['workflow', 'executor', 'changes', 'limits', 'config'].map(importExecutor));
  const { base, run } = prepared;
  const initialRefs = remoteRefs(prepared.remote);
  const { limits: minimum } = config.readConfig();
  const budget = scenarioBudget(readLimits ?? limits.rateLimits,
    { budget: definition.budget, reserve: definition.reserve ?? minimum.execute, inject: definition.inject, now });
  const client = scenarioClient(definition.client,
    { base, external: prepared.external, onUnexpected: definition.onUnexpected, workflow,
      settleOperationRequest: executor.settleOperationRequest });
  const ids = new Set();
  let state;
  let completedTogether = 0;
  let runnerFailed = false;
  let checkpoint;
  let restarted;
  let childCutoff;
  let injection;
  try {
    state = definition.change
      ? await changes.startChange(prepared.target, definition.change, {}, base)
      : workflow.create(prepared.target, definition.requirement, base);
    ids.add(state.id);
    registerCommonDelegation(prepared, definition, state, workflow);
    do {
      completedTogether = 0;
      const result = await executor.runCases(state, {
        base, continueChanges: definition.continueChanges, waitLimits: false,
        async runCase(current) {
          ids.add(current.id);
          state = current;
          if (definition.restart) {
            if (runner || check || readLimits || now || wait) throw new Error('再起動の差し替えには子プロセス用のモジュールを指定してください');
            let result;
            do {
              result = await runChild({ prepared, id: state.id, definition, afterExecute: checkpoint ? null : definition.restart.afterExecute,
                dependencyModule: workerDependencies?.toString() });
              const saved = workflow.load(state.id, base);
              for (const key of Object.keys(state)) if (!Object.hasOwn(saved, key)) delete state[key];
              Object.assign(state, saved);
              childCutoff = result.cutoff;
              injection = result.injection ?? injection;
              if (result.checkpoint) checkpoint = result.checkpoint;
              else if (checkpoint && !restarted) restarted = { ...checkpoint, resumedPid: result.pid, caseId: state.id };
            } while (result.checkpoint);
          } else {
            await executor.run(state, runner, base, undefined, check, budget.limits, undefined,
              { waitLimits: Boolean(definition.inject), now, wait });
          }
          if (state.kind === 'change' && state.status === 'completed') completedTogether++;
        },
      });
      state = result.state;
      if (result.continuation?.error) throw new Error(result.continuation.error);
    } while (await client.respond(state));
  } catch (error) {
    runnerFailed = true;
    writeFileSync(join(run, 'execution-error.log'), String(error.stack ?? error) + '\n');
  }
  let quality;
  if (!runnerFailed && (state?.status === 'completed' ||
      (definition.continueChanges && state?.status === 'closed' && state.closed?.reason === 'archived'))) {
    try {
      const { verify } = await import(new URL('./' + (definition.verify ?? definition.tag.split('/')[1]) + '/verify.mjs', import.meta.url));
      await verify(prepared, definition);
      quality = true;
    } catch (error) {
      quality = false;
      writeFileSync(join(run, 'verification-error.log'), String(error.stack ?? error) + '\n');
    }
  }
  const assessment = judgeRun({
    definition, prepared, initialRefs, ids: [...ids], load: workflow.load,
    waits: client.waits, state, completedTogether, cutoff: childCutoff ?? budget.cutoff,
    restarted, injection: injection ?? budget.injection,
    quality, elapsedMs: performance.now() - started,
  });
  return {
    ...assessment,
    outcome: runnerFailed ? 'failed' : assessment.outcome,
    unattended: !runnerFailed && assessment.unattended,
    run, initialCommit: prepared.initialCommit, fixtureCommit: prepared.fixtureCommit,
    ...(restarted ? { restarted } : {}),
    ...((injection ?? budget.injection) ? { injection: injection ?? budget.injection } : {}),
    waits: client.waits.map(({ question, error, ...entry }) => {
      const casePath = join(base, entry.id);
      return { ...entry, ...(entry.intervention ? { content: reportText(question ?? error) } : {}), ...(question || error ? {
        detail: join(casePath, 'events.jsonl'),
      } : {}) };
    }),
    ...(runnerFailed ? { executionError: join(run, 'execution-error.log') } : {}),
    ...(quality === false ? { verificationError: join(run, 'verification-error.log') } : {}),
  };
}
