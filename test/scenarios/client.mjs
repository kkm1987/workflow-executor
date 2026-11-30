export function waitKind(state) {
  if (state.status === 'failed') return 'failed';
  if (state.status !== 'waiting') return null;
  if (state.approval?.status === 'pending') return 'approval';
  if (state.permission?.operations?.length) return 'operations';
  if (state.permission) return 'permission';
  return state.questionKind ?? 'question';
}

export function validateUnexpected(onUnexpected) {
  if (!onUnexpected || typeof onUnexpected !== 'object' || Array.isArray(onUnexpected)) {
    throw new Error('onUnexpected は待ちの種類と操作の対応を指定してください');
  }
  for (const [kind, operation] of Object.entries(onUnexpected)) {
    if (['approval', 'permission', 'operations'].includes(kind)) {
      throw new Error(`承認・許可への代替操作は指定できません（${kind}）`);
    }
    if (typeof operation !== 'string' || !((kind !== 'failed' && /^answer:\s*\S/.test(operation)) ||
        (kind === 'failed' && operation === 'retry'))) {
      throw new Error(`待ちの種類と代替操作が両立しません（${kind}）`);
    }
  }
}

export function scenarioClient(actions, { base, external, onUnexpected = {}, workflow, settleOperationRequest, now = () => new Date().toISOString() }) {
  validateUnexpected(onUnexpected);
  let index = 0;
  let used = 0;
  const waits = [];
  const intervened = new Set();
  for (const action of actions) {
    if (typeof action.on !== 'string' || typeof action.do !== 'string') {
      throw new Error('クライアントの操作には待ちの種類と操作を指定してください');
    }
    if (!Number.isSafeInteger(action.times ?? 1) || (action.times ?? 1) < 1) {
      throw new Error('クライアントの操作の times には正の整数を指定してください');
    }
  }
  return {
    waits,
    async respond(state) {
      const kind = waitKind(state);
      if (!kind) return false;
      let action = actions[index];
      const planned = action?.on === kind;
      const entry = { kind, at: now(), id: state.id, stage: state.stage, attempt: state.attempts,
        ...(state.question ? { question: state.question } : {}),
        ...(state.error ? { error: state.error } : {}) };
      waits.push(entry);
      if (!planned) {
        entry.unexpected = true;
        entry.expected = action?.on ?? null;
        const key = JSON.stringify([state.id, state.attempts, kind]);
        if (!Object.hasOwn(onUnexpected, kind) || intervened.has(key)) return false;
        intervened.add(key);
        action = { do: onUnexpected[kind] };
      }
      const { do: operation } = action;
      if (operation.startsWith('answer:') && state.status === 'waiting' && !state.permission && kind !== 'approval') {
        workflow.answer(state, operation.slice('answer:'.length), base);
      } else if (operation === 'approve' && kind === 'approval') {
        await workflow.approve(state, action.conditions ?? '', base);
      } else if (operation === 'defer' && kind === 'approval') {
        await workflow.approve(state, action.conditions ?? '', base, undefined, action.items, true);
      } else if (operation === 'grant-operations' && kind === 'operations') {
        if (!await settleOperationRequest(state, base, { owner: true })) {
          entry.refused = true;
          return false;
        }
      } else if (operation === 'grant' && kind === 'permission' && action.options) {
        await workflow.grant(state, action.options, base);
      } else if (operation === 'retry' && kind === 'failed') {
        workflow.retry(state, base);
      } else if (operation === 'fix-env' && (kind === 'question' || kind === 'failed') && external) {
        writeFileSync(join(external, 'env-fixed'), 'fixed\n', { flag: 'wx' });
        if (kind === 'failed') workflow.retry(state, base);
        else workflow.answer(state, '検証用の外部環境を修正しました。同じ操作で再開してください。', base);
      } else {
        throw new Error(`待ちの種類とクライアントの操作が両立しません: ${kind} / ${operation}`);
      }
      entry.operation = operation;
      entry.appliedAt = now();
      if (!planned) {
        entry.intervention = true;
        workflow.event(state, 'scenario_intervention', { kind, operation, question: entry.question ?? entry.error ?? null }, base);
      } else if (++used === (action.times ?? 1)) {
        index++;
        used = 0;
      }
      return true;
    },
  };
}
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

