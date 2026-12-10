import { StringDecoder } from 'node:string_decoder';
import { commandDecision } from './escalation.js';

// 活動表示と旧試行の読み手に合わせ、既知のitemだけをexec形式へ写す。
export function execItem(item) {
  const common = { id: item.id };
  const status = item.status === 'inProgress' ? 'in_progress' : item.status;
  switch (item.type) {
    case 'agentMessage': return { ...common, type: 'agent_message', text: item.text };
    case 'reasoning': return { ...common, type: 'reasoning', text: [...(item.summary ?? []), ...(item.content ?? [])].join('\n') };
    case 'commandExecution': return { ...common, type: 'command_execution', command: item.command,
      ...(item.processId == null ? {} : { process_id: item.processId }),
      ...(item.cwd == null ? {} : { cwd: item.cwd }),
      ...(item.commandActions?.length === 1 ? { action_command: item.commandActions[0].command } : {}),
      ...(item.commandActions?.length === 1 && item.commandActions[0].type === 'read' ? { action_type: 'read' } : {}),
      aggregated_output: item.aggregatedOutput ?? '', exit_code: item.exitCode ?? null, status };
    case 'mcpToolCall': return { ...common, type: 'mcp_tool_call', server: item.server, tool: item.tool,
      arguments: item.arguments, result: item.result, error: item.error, status };
    case 'webSearch': return { ...common, type: 'web_search', query: item.query, action: item.action };
    case 'fileChange': return { ...common, type: 'file_change', status,
      changes: item.changes.map(change => ({ path: change.path, kind: { add: 'add', delete: 'delete', update: 'update' }[change.kind.type] })) };
    default: return null;
  }
}

export function rejectApproval(method) {
  if (method === 'mcpServer/elicitation/request') return { decision: 'cancel', basis: '対話入力は取り消し', layer: 1, result: { action: 'cancel' } };
  if (method === 'item/tool/requestUserInput') return { decision: 'cancel', basis: '対話入力は取り消し', layer: 1, result: { answers: {} } };
  if (method === 'item/permissions/requestApproval') return { decision: 'decline', basis: '追加権限は既存のgrantで管理', layer: 1, result: { permissions: {}, scope: 'turn' } };
  if (method === 'item/fileChange/requestApproval') return { decision: 'decline', basis: 'ファイル変更は既存の書き込みパスで管理', layer: 1, result: { decision: 'decline' } };
  if (method === 'item/commandExecution/requestApproval') {
    return { decision: 'decline', layer: 1, result: { decision: 'decline' } };
  }
  if (['applyPatchApproval', 'execCommandApproval'].includes(method)) {
    const basis = '旧プロトコルの承認要求を拒否しました';
    return { decision: 'decline', basis, layer: 1, result: { decision: { denied: { rejection: basis } } } };
  }
  return null;
}

export function escalationDecision(state, method, params) {
  if (method !== 'item/commandExecution/requestApproval') return rejectApproval(method);
  if (state.stage === 'execute' && !state.answers?.at(-1)?.inquiry && params.networkApprovalContext != null) {
    const decision = state.grants?.network ? 'accept' : 'decline';
    return { decision, basis: state.grants?.network ? 'grants.network' : 'ネットワークの許可なし', layer: 1, result: { decision } };
  }
  const actions = params.commandActions;
  const choice = commandDecision(state, actions?.length === 1 ? actions[0]?.command : null, params.cwd);
  return { ...choice, result: { decision: choice.decision } };
}

export function codexSession(child, { thread, turn, emit, raw, output, complete, fail, approval = () => null, autoReview = () => {},
  beforeTurn = () => {}, probe = false, requireResume = false }) {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let threadId;
  let turnId;
  let turnStarted = false;
  let startUsage;
  let tokenUsage;
  const context = { contextTokens: null, contextCompacted: false, autoCompactTokenLimit: null };
  let finalMessage;
  let finished = false;
  let interrupted = false;
  const held = new Set();
  const send = message => {
    const line = JSON.stringify(message) + '\n';
    raw('send', line);
    child.stdin.write(line);
  };
  const interrupt = () => {
    interrupted = true;
    // 中断時は審査の結果を待たず、保留中の要求を拒否する。
    for (const id of held) send({ id, result: { decision: 'decline' } });
    held.clear();
    if (threadId && turnId && !finished) send({ id: 4, method: 'turn/interrupt', params: { threadId, turnId } });
  };
  const receive = chunk => {
    pending += decoder.write(chunk);
    let end;
    while ((end = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      let message;
      try { message = JSON.parse(line); } catch { raw('receive', line + '\n'); continue; }
      if (message?.id === 6 && !message.method) {
        const limit = message.result?.config?.model_auto_compact_token_limit;
        if (Number.isSafeInteger(limit) && limit >= 0) context.autoCompactTokenLimit = limit;
        // 実効設定全体には認証情報が含まれ得るため、取得対象の値だけをログに残す。
        raw('receive', JSON.stringify({ id: 6, model_auto_compact_token_limit: context.autoCompactTokenLimit }) + '\n');
        continue;
      }
      raw('receive', line + '\n');
      if (!message || typeof message !== 'object' || finished) continue;
      const { id, method, params = {} } = message;
      // サブエージェントの通知も同じ接続に届くため、親turnの状態には使わない。
      const subagent = params.threadId !== undefined && params.threadId !== threadId;
      if (id !== undefined && method) {
        const respond = result => {
          if (result) send({ id, result });
          else if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method)) send({ id, result: { decision: 'decline' } });
          else send({ id, error: { code: -32601, message: 'Unsupported server request' } });
        };
        const result = approval(method, params);
        if (typeof result?.then !== 'function') respond(result);
        else {
          held.add(id);
          // 審査の間もストリームの処理を続ける。
          result.then(value => { if (held.delete(id) && !finished) respond(value); }, error => { if (held.delete(id)) fail(error); });
        }
      } else if (id !== undefined) {
        if (message.error) {
          if (id === 2 && requireResume) {
            fail(Object.assign(new Error('許可した操作のセッションを再開できません'), { operationSession: true }));
            return;
          }
          if (id === 2 && thread.threadId && !probe && !interrupted && message.error.message?.includes('active writer')) {
            send({ id: 5, method: 'thread/fork', params: thread });
            continue;
          }
          fail(new Error(probe ? `app-serverが承認判断者 ${thread.approvalsReviewer} の確認に失敗しました` : JSON.stringify(message.error)));
          return;
        }
        if (id === 1 && !interrupted) {
          send({ method: 'initialized', params: {} });
          if (!probe && thread.cwd) send({ id: 6, method: 'config/read', params: { cwd: thread.cwd } });
          send({ id: 2, method: thread.threadId ? 'thread/resume' : 'thread/start', params: thread });
        } else if (id === 2 || id === 5) {
          if (probe) {
            finished = true;
            if (message.result?.approvalsReviewer === thread.approvalsReviewer) complete();
            else fail(new Error(`app-serverの承認判断者が ${thread.approvalsReviewer} と一致しません`));
            return;
          }
          threadId = message.result.thread.id;
          if (requireResume && threadId !== thread.threadId) {
            fail(Object.assign(new Error('許可した操作のセッションが一致しません'), { operationSession: true }));
            return;
          }
          if (id === 5) emit({ type: 'thread.forked', from: thread.threadId, thread_id: threadId });
          emit({ type: 'thread.started', thread_id: threadId });
          if (!interrupted) {
            beforeTurn(threadId);
            send({ id: 3, method: 'turn/start', params: { ...turn, threadId } });
          }
        } else if (id === 3) {
          turnId = message.result.turn.id;
          if (interrupted) interrupt();
        }
      } else if (method === 'item/started' || method === 'item/completed') {
        if (!subagent && turnStarted && params.item.type === 'contextCompaction') context.contextCompacted = true;
        const item = execItem(params.item);
        if (item) emit({ type: method === 'item/started' ? 'item.started' : 'item.completed', item,
          ...(subagent ? { subagent: true } : {}) });
        if (method === 'item/completed' && params.item.type === 'agentMessage' && !subagent) finalMessage = params.item.text;
      } else if (subagent) {
        continue;
      } else if (method === 'item/autoApprovalReview/completed') {
        if (turnStarted && params.turnId === turnId) autoReview(params);
      } else if (method === 'turn/started') {
        turnId = params.turn.id;
        turnStarted = true;
        emit({ type: 'turn.started' });
        if (interrupted) interrupt();
      } else if (method === 'thread/tokenUsage/updated') {
        const { total, last } = params.tokenUsage;
        if (turnStarted) {
          tokenUsage = total;
          context.contextTokens = [last?.inputTokens, last?.outputTokens].every(value => Number.isSafeInteger(value) && value >= 0)
            ? last.inputTokens + last.outputTokens : null;
        } else startUsage = total;
      } else if (method === 'error') {
        // 自動再試行される途中のエラーはexecでも最終失敗として扱わない。
        if (!params.willRetry) emit({ type: 'error', ...params });
      } else if (method === 'turn/completed') {
        finished = true;
        const threadUsage = tokenUsage ? {
          input_tokens: tokenUsage.inputTokens, cached_input_tokens: tokenUsage.cachedInputTokens, output_tokens: tokenUsage.outputTokens,
        } : undefined;
        if (params.turn.status === 'completed') {
          const difference = key => {
            const baseline = startUsage ? startUsage[key] : thread.threadId ? undefined : 0;
            const total = tokenUsage?.[key];
            return Number.isSafeInteger(baseline) && Number.isSafeInteger(total) && total >= baseline ? total - baseline : null;
          };
          const usage = {
            input_tokens: difference('inputTokens'),
            cached_input_tokens: difference('cachedInputTokens'),
            output_tokens: difference('outputTokens'),
          };
          emit({ type: 'turn.completed', usage, thread_usage: threadUsage });
          if (finalMessage === undefined) fail(new Error('Codexの構造化出力がありません'));
          else { output(finalMessage); complete(); }
        } else {
          emit({ type: 'turn.failed', error: params.turn.error ?? { message: params.turn.status }, thread_usage: threadUsage });
          complete();
        }
      }
    }
  };
  return {
    start: () => send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'workflow-executor', version: '1.0' } } }),
    receive, interrupt, context,
    end: () => { if (pending) { raw('receive', pending); pending = ''; } },
    get finished() { return finished; },
  };
}
