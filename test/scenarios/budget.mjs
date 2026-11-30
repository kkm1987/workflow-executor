const windows = ['primary', 'secondary'];

export function scenarioBudget(readLimits, { budget, reserve, inject, now = Date.now }) {
  const cases = new Map();
  let cutoff;
  let injection;
  const shortage = resetsAt => ({
    limits: { primary: { usedPercent: 100, resetsAt }, secondary: { usedPercent: 100, resetsAt } },
    failure: null,
  });
  const stop = (reason, detail = {}) => {
    cutoff = { reason, ...detail, synthetic: true };
  };
  return {
    get cutoff() { return cutoff; },
    get injection() { return injection; },
    async limits(state, candidate) {
      cases.set(state.id, state);
      // 実行器は試行の終了時にも同じ関数を呼ぶ。実測値をその試行の記録に残す。
      if (state.attemptAssignment) return readLimits(state, candidate);
      if (!cutoff) {
        const attempts = [...cases.values()].flatMap(entry => entry.metrics ?? []);
        for (const window of windows) {
          const complete = attempts.every(attempt => Number.isFinite(attempt.beforeLimits?.[window]?.usedPercent) &&
            Number.isFinite(attempt.afterLimits?.[window]?.usedPercent));
          if (!complete) {
            stop('measurement-unavailable', { window });
            break;
          }
          const consumed = attempts.reduce((sum, attempt) => sum +
            Math.max(0, attempt.afterLimits[window].usedPercent - attempt.beforeLimits[window].usedPercent), 0);
          if (consumed > budget[window]) {
            stop('budget-exceeded', { window, consumed, budget: budget[window] });
            break;
          }
        }
      }
      if (!cutoff) {
        const result = await readLimits(state, candidate);
        for (const window of windows) {
          const used = result.limits?.[window]?.usedPercent;
          if (!Number.isFinite(used)) {
            stop('measurement-unavailable', { window });
            break;
          }
          const remaining = 100 - used;
          if (remaining < reserve[window]) {
            stop('reserve-breached', { window, remaining, reserve: reserve[window] });
            break;
          }
        }
        if (!cutoff) {
          if (inject?.atAttempt === state.attempts + 1) {
            const time = now();
            injection ??= { attempt: inject.atAttempt, startedAt: time, until: time + (inject.recoverAfterMs ?? 60_000), synthetic: true };
            if (time < injection.until) return shortage(Math.ceil(injection.until / 1000));
            injection.recoveredAt ??= time;
          }
          return result;
        }
      }
      return shortage(null);
    },
  };
}
