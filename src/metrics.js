import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export function usage(dir, cli = 'codex') {
  return tokenMetrics(dir, cli).usage;
}

export function tokenMetrics(dir, cli) {
  const path = join(dir, 'codex.jsonl');
  const totals = { input_tokens: null, cached_input_tokens: null, output_tokens: null };
  const metrics = { usage: totals };
  const missing = new Set();
  if (cli === 'claude') {
    try {
      const output = JSON.parse(readFileSync(join(dir, 'claude.json'), 'utf8'));
      const value = output.usage;
      const integer = number => Number.isSafeInteger(number) && number >= 0;
      if (integer(value?.input_tokens) && integer(value?.cache_read_input_tokens) && integer(value?.cache_creation_input_tokens)) {
        totals.input_tokens = value.input_tokens + value.cache_read_input_tokens + value.cache_creation_input_tokens;
      }
      if (integer(value?.cache_read_input_tokens)) totals.cached_input_tokens = value.cache_read_input_tokens;
      if (integer(value?.output_tokens)) totals.output_tokens = value.output_tokens;
    } catch {}
    return metrics;
  }
  if (!existsSync(path)) return metrics;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    let event;
    try { event = JSON.parse(line); } catch { continue; } // 中断時の末尾を許容する。
    if (event?.type === 'turn.completed' || event?.type === 'turn.failed') {
      if (event.thread_usage) metrics.threadUsage = event.thread_usage;
    }
    if (event?.type !== 'turn.completed') continue;
    for (const key of Object.keys(totals)) {
      const value = event.usage?.[key];
      if (Number.isSafeInteger(value) && value >= 0) totals[key] = (totals[key] ?? 0) + value;
      else missing.add(key);
    }
  }
  for (const key of missing) totals[key] = null;
  return metrics;
}

function tokenTotals(attempts, total) {
  const tokens = {};
  for (const key of ['input_tokens', 'cached_input_tokens', 'output_tokens']) {
    const acquired = attempts.filter(attempt => Number.isSafeInteger(attempt.usage?.[key]));
    tokens[key] = { value: acquired.reduce((sum, attempt) => sum + attempt.usage[key], 0),
      complete: total > 0 && acquired.length === total, acquired: acquired.length, total };
  }
  return tokens;
}

export function performanceReport(state) {
  const attempts = state.metrics ?? [];
  const execute = attempts.filter(attempt => attempt.stage === 'execute');
  const continued = execute.filter(attempt => attempt.continuation?.continued);
  const fresh = execute.filter(attempt => !attempt.continuation?.continued && !attempt.resumed);
  const end = attempts.at(-1)?.finishedAt ?? state.updatedAt;
  return { id: state.id, target: state.target, status: state.status, attempts,
    attemptCount: state.attempts, activeComplete: attempts.length === state.attempts,
    activeMs: attempts.reduce((sum, attempt) => sum + attempt.durationMs, 0),
    elapsedMs: Math.max(0, Date.parse(end) - Date.parse(state.createdAt)), tokens: tokenTotals(attempts, state.attempts),
    executeContinuation: {
      continued: { attemptCount: continued.length, tokens: tokenTotals(continued, continued.length) },
      fresh: { attemptCount: fresh.length, tokens: tokenTotals(fresh, fresh.length) },
    } };
}
