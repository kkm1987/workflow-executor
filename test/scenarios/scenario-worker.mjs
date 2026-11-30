import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { scenarioBudget } from './budget.mjs';

process.once('message', async ({ prepared, id, definition, afterExecute, dependencyModule }) => {
  try {
    const load = name => import(pathToFileURL(join(prepared.executor, 'src', name + '.js')));
    const [workflow, executor, limits, config] = await Promise.all(['workflow', 'executor', 'limits', 'config'].map(load));
    const options = dependencyModule ? await (await import(dependencyModule)).dependencies(prepared) : {};
    const state = workflow.load(id, prepared.base);
    const budget = scenarioBudget(options.readLimits ?? limits.rateLimits, {
      budget: definition.budget, reserve: definition.reserve ?? config.readConfig().limits.execute,
      inject: definition.inject, now: options.now,
    });
    const boundary = new Error('保存済みの試行境界');
    let checkpoint;
    try {
      await executor.run(state, options.runner, prepared.base, current => {
        const executed = current.metrics?.filter(metric => metric.stage === 'execute').length ?? 0;
        if (afterExecute && current.status === 'ready' && executed === afterExecute &&
            current.metrics.at(-1)?.stage === 'execute') {
          checkpoint = { attempt: current.attempts, executeAttempts: executed,
            nextStage: current.stage, pid: process.pid };
          throw boundary;
        }
      }, options.check, budget.limits, undefined, {
        waitLimits: Boolean(definition.inject), now: options.now, wait: options.wait,
      });
    } catch (error) {
      if (error !== boundary) throw error;
    }
    if (checkpoint) process.channel.ref();
    process.send({ checkpoint, pid: process.pid, cutoff: budget.cutoff, injection: budget.injection }, () => {
      if (!checkpoint) process.disconnect();
    });
    // チェックポイントではIPC接続を残して親プロセスの停止を待つ。
  } catch (error) {
    process.send({ error: error.message }, () => process.disconnect());
  }
});
