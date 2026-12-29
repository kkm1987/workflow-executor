import { spawn } from 'node:child_process';
import { openSync, closeSync, readFileSync, writeFileSync, writeSync, mkdirSync, appendFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { root, dataRoot, directory, save, saveActivity, event, advance, answer, grant, validateGrantPaths, validateResult, resolveInquiry, prompt,
  approvalIds, targetTask, attemptScope, sameScope, executePermissions, ownerPermissions, envelopeInstructions, prereviewEnvelopes,
  prereviewChecks, executeChecks, escalationCounts, temporaryDirectory, pairPrompt, pairAnswerInstruction, nextReplan,
  advancePair, recordPair } from './workflow.js';
import { snapshot, changedFiles, staleFileSummary } from './evidence.js';
import { executorVersion } from './executor-version.js';
import { preflight } from './preflight.js';
import { tokenMetrics, performanceReport } from './metrics.js';
import { assignment, attemptAssignment, fallbackAssignment, validateAssignments, readConfig, codexApproval, AUTO_APPROVAL_REVIEWER } from './config.js';
import { resolveCodex, spawnCommand, windowsSandboxArgs } from './commands.js';
import { validatePrereview, openSpecRoot, separateOpenSpec, changeDirectories, writablePaths, taskGate, goBuildCache, archive, startChange } from './changes.js';
import { rateLimits, insufficient, limitError, rateLimitsFailures, usableAt } from './limits.js';
import { evidenceSelection } from './external-evidence.js';
import { activity, eventStream } from './activity.js';
import { codexSession, escalationDecision, rejectApproval } from './codex-app-server.js';
import { reviewCommand, codexReview, answerReviewPrompt, planItems } from './escalation.js';
import { gitPolicyInput, operationPolicy, readGitDelegation, readPathDelegation, standingEnvelopes } from './delegation.js';
import { envelopeContext } from './envelopes.js';
import { activeOperationPermits, auditGitState, captureGitState, clearOperationPermits, consumeOperation, gitEnvelopes,
  issueOperationPermits, matchOperations, operationApprovalView, operationIssuance, permitText } from './operations.js';
import { canonicalDirectory, containsDirectory } from './locking.js';
import { consultPair, pairArgs } from './pair.js';

export const schemaPath = state => join(root, 'src', state.stage === 'prereview' ? 'prereview.schema.json' : 'result.schema.json');
const CONTEXT_LIMIT_RATIO = 0.6;
const DEFAULT_CONTEXT_LIMIT = 240_000;

function completedForMetrics(state) {
  if (state.kind !== 'change') return state.tasks.filter(task => task.status === 'completed').length;
  if (!state.change) return null;
  try {
    const text = readFileSync(join(openSpecRoot(state).root, 'openspec', 'changes', state.change, 'tasks.md'), 'utf8');
    return [...text.matchAll(/^\s*-\s+\[[xX]\]/gm)].length;
  } catch { return null; }
}

function writeAll(handle, value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  let offset = 0;
  while (offset < bytes.length) offset += writeSync(handle, bytes, offset);
}

function matchingSession(state, session) {
  const value = attemptAssignment(state);
  const selected = evidenceSelection(state, state.status === 'running' ? Date.parse(state.inputAt) : Date.now());
  return session?.sessionId && JSON.stringify(session.externalEvidence ?? []) === JSON.stringify(selected) && session.stage === state.stage &&
    ['cli', 'model', 'effort'].every(key => session[key] === value[key]) ? session : null;
}

export const resumeSession = state => matchingSession(state, state.session);

export function inputFor(state, config, staleFiles, base = dataRoot) {
  const session = resumeSession(state);
  if (!session || session.continuation) {
    return prompt(state, state.status === 'running' ? Date.parse(state.inputAt) : Date.now(), config,
      session?.continuation ? staleFiles : undefined, base);
  }
  if (state.stage === 'execute' && state.pairAnswer) {
    const { answer, rationale, sources } = state.pairAnswer;
    return [pairAnswerInstruction, JSON.stringify({ answer, rationale, sources }), executePermissions(state, config),
      envelopeInstructions, executeChecks, ownerPermissions(state)].join('\n');
  }
  const last = state.answers.at(-1);
  if (last.inquiry) return '回答ではなく確認の質問である。作業を進めず、判断の理由をquestionに書いてoutcome=questionで返す。\n' +
    (state.stage === 'execute' ? 'returnTo=executeとする。\n' + ownerPermissions(state) + '\n' : '') + last.answer;
  const answer = last.operationApproval ? '操作要求への回答です。「所有者の許可」を参照してください。' :
    (last.approval ? '承認計画への所有者の回答です。反映し、継続する項目はIDで示して追加・変更分だけを返してください。\n' : '') + last.answer;
  if (state.stage === 'execute') return answer + '\n' + executePermissions(state, config) +
    '\n' + envelopeInstructions + '\n' + executeChecks + '\n' + ownerPermissions(state);
  return state.stage === 'prereview'
    ? answer + '\n' + prereviewChecks + '\n' + JSON.stringify({ approval: {
        items: (state.approval?.items ?? []).filter(item => item.class), ...prereviewEnvelopes(state),
      } }) + '\n承認項目に使えるID（継続: retain、変更元: replace、保留の持ち越し: deferred）\n' + JSON.stringify(approvalIds(state))
    : answer;
}

export function codexSandbox(state) {
  return !state.answers.at(-1)?.inquiry && ['execute', 'prereview'].includes(state.stage) ? 'workspace-write' : 'read-only';
}

export function codexThread(state, config) {
  const value = attemptAssignment(state);
  const session = resumeSession(state);
  return { cwd: state.target, sandbox: codexSandbox(state), ...codexApproval(state, config),
    ...(value.model ? { model: value.model } : {}), ...(session ? { threadId: session.sessionId } : {}) };
}

export { writablePaths };

export function codexArgs(state, config = readConfig(), base = dataRoot) {
  const value = attemptAssignment(state);
  const mode = codexSandbox(state);
  const paths = mode === 'workspace-write' ? writablePaths(state, base) : [];
  const disabled = config.codexDisabledSkills;
  const skills = [...new Set([...(disabled?.['*'] ?? []), ...(disabled?.[state.stage] ?? [])])];
  const { approvalPolicy, approvalsReviewer } = codexApproval(state, config);
  return ['app-server',
    ...(value.model ? ['-c', `model=${JSON.stringify(value.model)}`] : []),
    ...(value.effort ? ['-c', `model_reasoning_effort="${value.effort}"`] : []),
    ...windowsSandboxArgs(),
    ...(skills.length ? ['-c', `skills.config=[${skills.map(name => `{name='${name}',enabled=false}`).join(',')}]`] : []),
    ...(mode === 'workspace-write' && state.grants?.network ? ['-c', 'sandbox_workspace_write.network_access=true'] : []),
    ...(paths.length ? ['-c', `sandbox_workspace_write.writable_roots=${JSON.stringify(paths)}`] : []),
    '-c', `sandbox_mode="${mode}"`, '-c', `approval_policy="${approvalPolicy}"`, '-c', `approvals_reviewer="${approvalsReviewer}"`];
}

export function claudeArgs(state, sessionId) {
  const value = attemptAssignment(state);
  const session = resumeSession(state);
  const tools = ['Read', 'Glob', 'Grep'];
  const inquiry = state.answers.at(-1)?.inquiry;
  if (!inquiry && state.stage === 'prereview') {
    tools.push('Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(ls:*)');
    tools.push('Bash(openspec list:*)', 'Bash(openspec show:*)', 'Bash(openspec status:*)', 'Bash(openspec validate:*)');
    for (const directory of changeDirectories(state)) {
      const path = directory.replaceAll('\\', '/');
      tools.push(`Edit(${path}/**)`, `Write(${path}/**)`);
    }
  }
  const paths = !inquiry && separateOpenSpec(state) ? changeDirectories(state) : [];
  return ['-p', '--setting-sources', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--tools', inquiry ? 'Read,Glob,Grep' : 'Read,Glob,Grep,Edit,Write,Bash',
    ...(paths.length ? ['--add-dir', ...paths] : []),
    ...(value.model ? ['--model', value.model] : []), ...(value.effort ? ['--effort', value.effort] : []),
    '--output-format', 'stream-json', '--verbose', '--json-schema', readFileSync(schemaPath(state), 'utf8'),
    ...(session ? ['--resume', session.sessionId] : ['--session-id', sessionId]),
    '--permission-mode', 'dontAsk', '--allowedTools', ...tools];
}

// 審査は工程の担当によらず常にCodexで行う。無効または起動できない場合はnullで所有者の判断へ戻す。
function reviewer(state, dir, command, prefix, signal, { escalationReview: setting }) {
  if (!setting) return null;
  let count = 0;
  return input => {
    const path = join(dir, `review-${++count}.jsonl`);
    return codexReview({ command, prefix, cwd: state.target, setting, input, signal, log: line => appendFileSync(path, line) });
  };
}

function startPermittedAttempt(state, sessionId, base) {
  const permits = activeOperationPermits(state);
  for (const permit of permits) {
    const issuance = operationIssuance(state, permit);
    if (issuance?.status === 'unused') {
      issuance.status = 'unknown';
      issuance.startedAt = new Date().toISOString();
      issuance.sessionId = sessionId ?? issuance.sessionId;
    }
  }
  if (permits.length) save(state, base);
}

async function invokeAgent(state, dir, command, prefix, config, base, continuation, staleFiles) {
  const value = attemptAssignment(state);
  command ??= value.cli === 'codex' ? state.executables?.codex ?? resolveCodex() : state.executables?.claude ?? 'claude';
  const resumed = resumeSession(state);
  const sessionId = resumed?.sessionId ?? (value.cli === 'claude' ? randomUUID() : null);
  const input = inputFor(state, config, staleFiles, base);
  const isAutoReview = codexApproval(state, config).approvalsReviewer === AUTO_APPROVAL_REVIEWER;
  writeFileSync(join(dir, 'prompt.txt'), input);
  let stdout;
  let stderr;
  let rpc;
  let failure;
  let finalOutput;
  const tools = new Map();
  const metadata = { ...value, sessionId, resumed: Boolean(resumed), work: state.work ?? null,
    ...(continuation ? { continuation } : {}) };
  const escalations = [];
  const recordEscalation = (type, detail) => {
    appendFileSync(join(dir, '..', 'events.jsonl'), JSON.stringify({ time: new Date().toISOString(), type, detail }) + '\n');
  };
  const addEscalation = entry => {
    escalations.push(entry);
    state.evidence ??= [];
    let evidence = state.evidence.findLast(item => item.attempt === state.attempts);
    if (!evidence) { evidence = { attempt: state.attempts, stage: state.stage }; state.evidence.push(evidence); }
    evidence.escalations = escalations;
  };
  const recordPermit = (commands, cwd, status, evidence) => {
    if (cwd && relative(state.target, cwd) !== '') return;
    const permits = activeOperationPermits(state).filter(permit => commands.some(command => observedCommand(command, permit.command)));
    let updated = false;
    for (const permit of permits) {
      const issuance = operationIssuance(state, permit);
      if (!issuance?.startedAt || (status === 'unknown' && issuance.status !== 'denied')) continue;
      if (status === 'executed' && permits.length !== 1) continue;
      if (status === 'executed' && issuance.status === 'denied') {
        issuance.execution = evidence.execution;
        updated = true;
        continue;
      }
      delete issuance.reason;
      Object.assign(issuance, { status, ...evidence });
      updated = true;
    }
    if (updated) save(state, base);
  };
  const receive = eventStream(entry => {
    const latest = activity(entry, value.cli, new Date().toISOString(), tools);
    if (latest) state.activity = latest;
    if (entry.type === 'thread.started') metadata.sessionId = entry.thread_id;
    if (entry.type === 'thread.forked') metadata.forkedFrom = entry.from;
    if (entry.item?.type === 'command_execution' &&
        ((entry.type === 'item.started' && entry.item.process_id != null) ||
          (entry.type === 'item.completed' && entry.item.exit_code != null && entry.item.status !== 'declined'))) {
      recordPermit([entry.item.command, entry.item.action_command], entry.item.cwd, 'executed',
        { execution: { type: entry.type, itemId: entry.item.id, subagent: Boolean(entry.subagent) } });
      const permit = activeOperationPermits(state).find(permit => observedCommand(entry.item.command, permit.command));
      if (permit && entry.type === 'item.completed' && !entry.subagent) (metadata.operationRuns ??= []).push(permit.command);
    }
    if (entry.type === 'turn.failed' || entry.type === 'error') failure ??= new Error(JSON.stringify(entry));
    if (value.cli === 'claude' && entry.type === 'result') finalOutput = entry;
  });
  try {
    let env;
    if (value.cli === 'codex') {
      const tmp = temporaryDirectory(state, base);
      const cache = goBuildCache(base);
      for (const path of [tmp, cache]) mkdirSync(path, { recursive: true });
      env = { ...process.env, TMP: tmp, TEMP: tmp, GOTMPDIR: tmp, GOCACHE: cache };
    }
    stdout = openSync(join(dir, value.cli === 'codex' ? 'codex.jsonl' : 'claude.jsonl'), 'w');
    stderr = openSync(join(dir, 'stderr.log'), 'w');
    if (value.cli === 'codex') rpc = openSync(join(dir, 'codex-rpc.jsonl'), 'w');
    await new Promise((resolve, reject) => {
      const args = value.cli === 'codex' ? codexArgs(state, config, base) : claudeArgs(state, sessionId);
      if (value.cli === 'claude') startPermittedAttempt(state, sessionId, base);
      const child = spawnCommand(command, [...prefix, ...args], {
        cwd: state.target, stdio: ['pipe', 'pipe', stderr], windowsHide: true, env,
      });
      let interrupted = false;
      let killed = false;
      let shutdownTimer;
      let session;
      const reviews = new AbortController();
      const kill = () => {
        if (!child.pid) return;
        killed = true;
        if (process.platform === 'win32') {
          // Stop the process tree so a tool cannot keep editing after interruption.
          const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          killer.on('error', () => child.kill());
          killer.once('exit', code => { if (code !== 0) child.kill(); });
        } else child.kill('SIGTERM');
      };
      const stop = () => {
        interrupted = true;
        failure ??= new Error('実行が中断されました。対象の変更を確認してからretryしてください');
        reviews.abort();
        if (session) {
          try { session.interrupt(); } catch (error) { failure ??= error; }
          shutdownTimer ??= setTimeout(kill, 1000);
        } else kill();
      };
      const fail = error => { failure ??= error; kill(); };
      if (value.cli === 'codex') session = codexSession(child, {
        thread: codexThread(state, config),
        requireResume: activeOperationPermits(state).some(permit => permit.sessionId),
        beforeTurn: threadId => startPermittedAttempt(state, threadId, base),
        approval: (method, params) => {
          const choice = isAutoReview ? rejectApproval(method) : escalationDecision(state, method, params);
          if (!choice) return null;
          if (isAutoReview) choice.basis = '自動レビューの設定中に実行器へ届いた要求';
          const entry = { time: new Date().toISOString(), attempt: state.attempts, ...attemptScope(state), cli: 'codex', kind: method,
            command: params.command ?? null, commandActions: params.commandActions ?? [], reason: params.reason ?? null, cwd: params.cwd ?? null };
          recordEscalation('escalation_requested', entry);
          const decided = final => {
            const permit = choice.reviewRequest?.permit;
            if (permit?.reviewConsumed && final.decision === 'accept') {
              final = { ...final, decision: 'decline', basis: '照合済みの許可は消費済みです' };
            }
            if (permit && final.decision === 'accept') {
              permit.reviewConsumed = true;
              consumeOperation(state, permit, '計画審査で許可済み');
              state.grants.sources = [...new Set([...(state.grants.sources ?? []), 'envelope:' + permit.operation.item])];
              save(state, base);
            }
            Object.assign(entry, { decidedAt: new Date().toISOString(), decision: final.decision, basis: final.basis, layer: final.layer, ...(final.review ? { review: final.review } : {}) });
            addEscalation(entry);
            recordEscalation('escalation_decided', entry);
            if (final.decision === 'decline') {
              recordPermit([entry.command, entry.commandActions.length === 1 ? entry.commandActions[0].command : null], entry.cwd,
                'denied', { reason: entry.basis, decisionAt: entry.decidedAt });
            }
            return final === choice ? choice.result : { decision: final.decision };
          };
          if (!choice.reviewRequest) return decided(choice);
          return reviewCommand(state, choice, reviewer(state, dir, command, prefix, reviews.signal, config), params.reason).then(decided);
        },
        autoReview: ({ reviewId, review, action, startedAtMs, completedAtMs, decisionSource }) => {
          if (!isAutoReview || !['approved', 'denied', 'timedOut', 'aborted'].includes(review?.status)) return;
          const now = new Date().toISOString();
          const entry = { time: Number.isFinite(startedAtMs) ? new Date(startedAtMs).toISOString() : now,
            decidedAt: Number.isFinite(completedAtMs) ? new Date(completedAtMs).toISOString() : now,
            attempt: state.attempts, ...attemptScope(state), cli: 'codex', kind: action?.type ?? 'autoApprovalReview',
            command: action?.command ?? (action?.type === 'execve' ? JSON.stringify(action.argv) : null),
            reason: action?.reason ?? null, cwd: action?.cwd ?? null,
            decision: review.status === 'approved' ? 'accept' : 'decline', basis: review.rationale ?? null,
            layer: 'autoReview', reviewId: reviewId ?? null, review, decisionSource: decisionSource ?? null };
          addEscalation(entry);
          recordEscalation('escalation_decided', entry);
          recordPermit([entry.command], entry.cwd, entry.decision === 'accept' ? 'unknown' : 'denied',
            { reason: entry.basis, decisionAt: entry.decidedAt, reviewId: entry.reviewId });
        },
        turn: { input: [{ type: 'text', text: input }], outputSchema: JSON.parse(readFileSync(schemaPath(state), 'utf8')),
          ...(value.effort ? { effort: value.effort } : {}) },
        emit: entry => { const line = Buffer.from(JSON.stringify(entry) + '\n'); writeAll(stdout, line); receive(line); },
        raw: (direction, line) => writeAll(rpc, JSON.stringify({ direction, line }) + '\n'),
        output: text => writeFileSync(join(dir, 'response.json'), text),
        complete: () => { child.stdin.end(); shutdownTimer ??= setTimeout(kill, 1000); }, fail,
      });
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      child.stdout.on('data', chunk => {
        try {
          if (session) { session.receive(chunk); return; }
          // 同期保存で次のチャンクを待たせ、未保存データを蓄積しない。
          writeAll(stdout, chunk);
          receive(chunk);
        } catch (error) { fail(error); }
      });
      child.stdout.on('error', error => { failure ??= error; stop(); });
      child.once('error', reject);
      child.stdin.on('error', error => { if (error.code !== 'EPIPE') fail(error); });
      child.once('close', code => {
        reviews.abort();
        clearTimeout(shutdownTimer);
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
        try { session?.end(); } catch (error) { failure ??= error; }
        if (session) Object.assign(metadata, session.context);
        if (interrupted) reject(new Error('実行が中断されました。対象の変更を確認してからretryしてください'));
        else if ((session && !session.finished) || (code !== 0 && !killed)) reject(new Error(`${value.cli} CLIが終了コード${code}で失敗しました。stderr.logを確認してください`));
        else resolve();
      });
      if (session) { try { session.start(); } catch (error) { fail(error); } }
      else child.stdin.end(input);
    });
  } catch (error) {
    failure ??= error;
  } finally {
    for (const handle of [stdout, stderr, rpc]) {
      if (handle !== undefined) { try { closeSync(handle); } catch (error) { failure ??= error; } }
    }
  }
  let result;
  try {
    if (value.cli === 'claude') {
      const output = finalOutput;
      if (!output) throw new Error('Claudeの最終構造化出力がありません');
      writeFileSync(join(dir, 'claude.json'), JSON.stringify(output, null, 2));
      metadata.sessionId = output.session_id ?? sessionId;
      metadata.modelUsage = output.modelUsage ?? null;
      if (output.is_error || output.subtype?.startsWith('error')) throw new Error(JSON.stringify(output));
      result = output.structured_output;
      if (!result || typeof result !== 'object') throw new Error('Claudeの構造化出力がありません');
      writeFileSync(join(dir, 'response.json'), JSON.stringify(result, null, 2));
    } else {
      result = JSON.parse(readFileSync(join(dir, 'response.json'), 'utf8'));
    }
  } catch (error) { failure ??= error; }
  writeFileSync(join(dir, 'invocation.json'), JSON.stringify({ ...metadata, activity: state.activity ?? null, escalations }, null, 2));
  if (failure) {
    const logs = [...(value.cli === 'claude' ? ['claude.jsonl'] : ['codex.jsonl', 'codex-rpc.jsonl']), 'stderr.log'].map(file => {
      try { return readFileSync(join(dir, file), 'utf8'); } catch { return ''; }
    }).join('\n');
    if (limitError(logs)) failure.limited = true;
    throw Object.assign(failure, { kind: 'process' });
  }
  return result;
}

function sameSnapshot(path, before) {
  if (!path || !before?.files) return false;
  try {
    const after = JSON.parse(readFileSync(path, 'utf8'));
    return after?.files && !changedFiles(after, before).length;
  } catch { return false; }
}

function chooseExecuteContinuation(state, config, before, specBefore) {
  if (state.session?.continuation || !resumeSession(state)) delete state.session;
  let reason;
  const previous = state.executeThread;
  if (state.session) reason = 'answer-resume';
  else if (config.executeContinuation === false) reason = 'disabled';
  else if (!previous || state.answers.at(-1)?.inquiry) reason = state.executeThreadReset ?? 'no-thread';
  else if (!sameSnapshot(previous.after, before) ||
      previous.openspecRoot !== (specBefore ? openSpecRoot(state).root : undefined) ||
      (specBefore && !sameSnapshot(previous.openspecAfter, specBefore))) reason = 'files-changed';
  else if (previous.contextCompacted) reason = 'compacted';
  else if (!matchingSession(state, previous)) reason = 'assignment-changed';
  else if (!Number.isSafeInteger(previous.contextTokens)) reason = 'context-unknown';
  else if (previous.contextTokens > (previous.autoCompactTokenLimit == null
    ? DEFAULT_CONTEXT_LIMIT : previous.autoCompactTokenLimit * CONTEXT_LIMIT_RATIO)) reason = 'context-limit';
  if (reason) return { continued: false, reason };
  const { sessionId, stage, cli, model, effort, externalEvidence } = previous;
  state.session = { sessionId, stage, cli, model, effort, externalEvidence, continuation: true };
  return { continued: true, from: previous.attempts.at(-1), contextTokens: previous.contextTokens };
}

export async function runAgent(state, dir, command, prefix = [], config = readConfig(), base = dataRoot) {
  let evidence;
  let before;
  let specBefore;
  if (['execute', 'prereview'].includes(state.stage)) {
    evidence = { attempt: state.attempts, stage: state.stage, before: join(dir, 'before.json'), after: join(dir, 'after.json'),
      log: join(dir, attemptAssignment(state).cli === 'claude' ? 'claude.jsonl' : 'codex.jsonl') };
    before = await snapshot(state.target, evidence.before, [], envelopeContext.get(state)?.gitBefore);
    if (separateOpenSpec(state)) {
      evidence.openspec = { ...openSpecRoot(state), before: join(dir, 'openspec-before.json'), after: join(dir, 'openspec-after.json') };
      delete evidence.openspec.source;
      specBefore = await snapshot(evidence.openspec.root, evidence.openspec.before, ['openspec']);
    }
    state.evidence ??= [];
    state.evidence.push(evidence);
  }
  const continuation = state.stage === 'execute' ? chooseExecuteContinuation(state, config, before, specBefore) : undefined;
  let result;
  let failure;
  try {
    let staleFiles;
    if (continuation?.continued) {
      const attempts = new Set(state.executeThread.attempts);
      const stale = staleFileSummary(state.evidence.filter(entry => attempts.has(entry.attempt)));
      staleFiles = stale.lines;
      continuation.staleFiles = stale.count;
    }
    result = await invokeAgent(state, dir, command, prefix, config, base, continuation, staleFiles);
  }
  catch (error) { failure = error; }
  finally {
    if (evidence) {
      try { evidence.changedFiles = changedFiles(before, await snapshot(state.target, evidence.after)); }
      catch (error) { failure ??= error; }
      if (evidence.openspec) {
        try { evidence.openspec.changedFiles = changedFiles(specBefore, await snapshot(evidence.openspec.root, evidence.openspec.after, ['openspec'])); }
        catch (error) { failure ??= error; }
      }
    }
  }
  if (failure) throw failure;
  return result;
}

// 既存の呼び出し元とテスト向けの公開名を維持する。
export const runCodex = runAgent;

function updateExecuteThread(state, metric, inquiry) {
  const previous = state.executeThread;
  if (['completed', 'blocked'].includes(state.status) || state.status === 'waiting' && !state.session) {
    delete state.executeThread;
    delete state.executeThreadReset;
  } else if (metric.stage === 'execute') {
    if (inquiry) {
      if (previous && metric.outcome !== 'error' && previous.sessionId === metric.sessionId) {
        previous.contextTokens = metric.contextTokens ?? null;
      }
    } else if (metric.outcome === 'error') {
      delete state.executeThread;
      state.executeThreadReset = 'failed';
    } else {
      const evidence = state.evidence?.findLast(entry => entry.attempt === metric.attempt);
      if (!metric.sessionId || !evidence?.after) {
        delete state.executeThread;
        delete state.executeThreadReset;
        return;
      }
      const sameThread = metric.resumed && previous &&
        previous.sessionId === (metric.forkedFrom ?? metric.sessionId);
      state.executeThread = {
        stage: metric.stage, cli: metric.cli, model: metric.model, effort: metric.effort,
        sessionId: metric.sessionId, externalEvidence: metric.externalEvidence,
        attempts: [...(sameThread ? previous.attempts : []), metric.attempt],
        after: evidence.after, openspecAfter: evidence.openspec?.after, openspecRoot: evidence.openspec?.root,
        contextTokens: metric.contextTokens ?? null, contextCompacted: metric.contextCompacted ?? false,
        autoCompactTokenLimit: metric.autoCompactTokenLimit ?? null,
      };
      delete state.executeThreadReset;
    }
  }
}

function recordFailure(state, scope, error, value, attempt) {
  const previous = sameScope(state.failureStreak, scope) ? state.failureStreak : null;
  const evidence = attempt === null ? null : state.evidence?.findLast(entry => entry.attempt === attempt);
  const entry = { attempt, cli: value?.cli ?? null, model: value?.model ?? null,
    error: String(error.message).slice(0, 500), kind: error.kind,
    changedFiles: [...new Set([...(evidence?.changedFiles ?? []), ...(evidence?.openspec?.changedFiles ?? [])])] };
  state.failureStreak = { ...scope, count: (previous?.count ?? 0) + 1, entries: [...(previous?.entries ?? []), entry] };
  delete state.session;
  if (scope.stage === 'execute') {
    delete state.executeThread;
    state.executeThreadReset = 'failed';
  }
}

async function prepare(state, base, check) {
  let report;
  try { report = await check(state); }
  catch (error) { report = { ok: false, error: error?.message ?? String(error) }; }
  if (report.execpolicyRules) state.execpolicyRules = report.execpolicyRules;
  if (report.executables) state.executables = { ...state.executables, ...report.executables };
  const dir = directory(state.id, base);
  const path = join(dir, `preflight-${Date.now()}-${process.hrtime.bigint()}.json`);
  writeFileSync(path, JSON.stringify(report, null, 2));
  event(state, 'preflight', { path, ...report }, base);
  if (!report.ok) {
    const error = Object.assign(new Error(report.error || '実行前確認に失敗しました'), { kind: 'preflight' });
    if (state.answers.at(-1)?.inquiry) {
      resolveInquiry(state, { outcome: 'error', summary: error.message });
    } else {
      state.status = 'failed';
      state.error = error.message;
      state.question = '';
      recordFailure(state, attemptScope(state), error, state.attemptAssignment, null);
    }
    event(state, state.status, error.message, base);
    save(state, base);
  }
  return report.ok;
}

export async function step(state, runner = runCodex, base = dataRoot, check = preflight, limits = rateLimits, validate = validatePrereview, review,
  { retryFailures = true, settleOperations = true, pair } = {}) {
  if (state.status !== 'ready') throw new Error(`実行できない状態です: ${state.status}`);
  delete state.attemptAssignment;
  if (!await prepare(state, base, check)) return state;
  if (['prereview', 'execute'].includes(state.stage)) await loadStanding(state, base);
  await executeStep(state, runner, base, limits, validate, check, new Set(state.stage === 'execute' ? ['execute:codex'] : []), { review, retryFailures, pair });
  if (settleOperations && state.status === 'waiting' && state.permission?.operations?.length && !state.answers.at(-1)?.inquiry) {
    await settleOperationRequest(state, base);
  }
  return state;
}

// 回答を根拠とする変更だけを審査する。それ以外と審査の不調は承認待ちになる。
async function reviewAnswers(state, result, dir, review) {
  if (state.stage !== 'prereview' || result?.outcome !== 'ok' || !Array.isArray(result.approvals)) return {};
  const reviews = {};
  for (const [index, item] of result.approvals.entries()) {
    // 差し戻し済みの項目と、deferredAt付きの保留中の項目はどちらも再承認が必要。
    if (state.approval?.returned?.some(entry => entry.id === item?.replaces)) continue;
    const before = planItems(state).find(entry => entry.id === item?.replaces);
    const basis = state.answers[(item?.basisAnswer ?? 0) - 1];
    if (!before || !basis || basis.inquiry || item.gate !== 'plan') continue;
    try {
      const output = await review(answerReviewPrompt(state, before, item, basis.answer), dir, reviews);
      if (output?.decision === 'allow' && output.approvalId === before.id && ['low', 'medium', 'high'].includes(output.riskLevel)) reviews[index] = output;
    } catch {}
  }
  return reviews;
}

function defaultReview(state) {
  return (input, dir, reviews) => {
    const setting = readConfig().escalationReview;
    if (!setting) return null;
    return codexReview({ command: state.executables?.codex ?? resolveCodex(), cwd: state.target, setting, input,
      log: line => appendFileSync(join(dir, `review-${Object.keys(reviews).length + 1}.jsonl`), line) });
  };
}

function stopOperationResume(state, matches, reason) {
  clearOperationPermits(state);
  delete state.session;
  delete state.executeThread;
  delete state.executeThreadReset;
  state.status = 'waiting';
  state.questionKind = 'operation-session';
  state.question = reason;
  state.permission = { match: operationApprovalView(matches) };
}

export function shouldConsultPair(state, result, pairAnswered) {
  if (state.stage !== 'execute' || state.answers.at(-1)?.inquiry) return false;
  const task = state.tasks[targetTask(state)?.index];
  if (!task) return false;
  const evidence = state.evidence?.findLast(entry => entry.attempt === state.attempts);
  if (result.outcome !== 'question' || evidence?.changedFiles?.length || evidence?.openspec?.changedFiles?.length) {
    if (task.idlePairAnswers) task.idlePairAnswers = 0;
  }
  else if (pairAnswered) task.idlePairAnswers = (task.idlePairAnswers ?? 0) + 1;
  if (task.idlePairAnswers >= 2 || task.pairAnswers >= 10) return false;
  return result.outcome === 'question' && result.returnTo === 'execute' ||
    result.outcome === 'replan' && !nextReplan(state).limited;
}

async function finishPair(state, result, session, metric, dir, base, { setting, consult = consultPair }) {
  const { resumed, rebuilt } = pairArgs(state, setting);
  const pending = { attempt: state.attempts, task: targetTask(state), result, session, startedAt: new Date().toISOString(),
    metrics: { resumed, rebuilt, model: setting.model, effort: setting.effort }, metric: { ...metric } };
  state.pairPending = pending;
  save(state, base);
  const controller = new AbortController();
  const stop = () => controller.abort(Object.assign(new Error('ペアエージェントへの相談が中断されました。retryで保存した結果から続行してください'),
    { kind: 'pair-interrupted' }));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    const { current, ruling, metrics } = await consult(state, setting, dir, pairPrompt(state, result), controller.signal);
    controller.signal.throwIfAborted();
    state.pair = current;
    const entry = recordPair(state, pending, ruling, metrics, base);
    metric.pair = [{ ...metrics, decision: entry.decision }];
    advancePair(state, result, entry, session, base);
    delete state.pairPending;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    if (controller.signal.aborted) pending.stoppedAt = new Date().toISOString();
  }
}

async function executeStep(state, runner, base, limits, validate, check, checked,
  { review = defaultReview(state), validateTasks = taskGate, describeGit = gitPolicyInput, retryFailures = true, pair } = {}) {
  const inquiry = Boolean(state.answers.at(-1)?.inquiry);
  if (['granularity', 'architecture'].includes(state.stage)) {
    event(state, 'stage_migrated', { from: state.stage, to: 'plan' }, base);
    state.stage = 'plan';
  }
  let config;
  delete state.attemptAssignment;
  try { config = readConfig(); validateAssignments(state, config, { stored: true }); }
  catch (error) {
    state.status = 'failed'; state.error = error.message;
    event(state, 'failed', error.message, base); save(state, base); return state;
  }
  pair ??= { setting: config.pairAgent };
  const permits = state.grants?.operations ?? [];
  const pending = permits.length > 0 && permits.every(permit => operationIssuance(state, permit)?.status === 'unused');
  if (permits.length && (!pending || state.stage !== 'execute' || inquiry)) {
    stopOperationResume(state, permits.map(({ operation }) => ({ operation })), '開始済みの試行または旧形式の操作許可です。実行結果を確認してください。');
    save(state, base);
    return state;
  }
  const normal = assignment(state, config);
  const fallback = fallbackAssignment(state, config);
  const scope = attemptScope(state);
  let value = normal;
  const normalResult = await limits(state, normal);
  let beforeLimits = normalResult.limits;
  const selection = { stage: state.stage, normal: { ...normal, rateLimits: beforeLimits }, fallback: fallback ? { ...fallback, rateLimits: null } : null,
    reason: beforeLimits ? '通常側の利用枠が十分' : '通常側の利用枠が未取得', selected: normal };
  if (normalResult.failure) selection.normal.rateLimitsFailure = normalResult.failure;
  if (insufficient(beforeLimits, config.limits[state.stage])) {
    const alternativeResult = fallback ? await limits(state, fallback) : null;
    const alternative = alternativeResult?.limits;
    if (alternativeResult?.failure) selection.fallback.rateLimitsFailure = alternativeResult.failure;
    if (fallback) selection.fallback.rateLimits = alternative;
    if (fallback && (alternative?.primary || alternative?.secondary) && !insufficient(alternative, config.limits[state.stage])) {
      value = fallback; beforeLimits = alternative;
      selection.reason = '通常側の利用枠不足により代替を選択'; selection.selected = fallback;
    } else {
      selection.reason = !fallback ? '通常側の利用枠不足・代替未指定' : !alternative?.primary && !alternative?.secondary ? '通常側の利用枠不足・代替の利用枠が未取得' : '通常側・代替とも利用枠不足';
      selection.selected = null;
    }
  }
  state.selection = selection;
  event(state, 'assignment_selected', selection, base);
  state.rateLimits = beforeLimits;
  if (!selection.selected) {
    state.status = 'limited';
    state.error = `${selection.reason}${rateLimitsFailures(selection) ? `（${rateLimitsFailures(selection)}）` : ''}。別モデルへの変更、またはリセット待ち後にretryしてください`;
    if (!pending) delete state.session;
    event(state, 'limited', { ...value, rateLimits: beforeLimits }, base);
    save(state, base);
    return state;
  }
  state.attemptAssignment = value;
  const checkKey = `${state.stage}:${value.cli}`;
  if ((value === fallback || state.stage === 'execute') && !checked.has(checkKey)) {
    if (!await prepare(state, base, check)) { delete state.attemptAssignment; save(state, base); return state; }
    checked.add(checkKey);
  }
  state.inputAt = new Date().toISOString();
  if (pending) {
    const matches = await matchOperations(state, permits.map(permit => permit.operation),
      (type, detail) => event(state, type, detail, base), permits);
    if (matches.some(match => match.result !== 'ok' || !match.carry || match.stop) ||
        permits.some(permit => permit.reviewer !== config.executeApprovalReviewer)) {
      stopOperationResume(state, matches, '未開始の操作を再照合できません。照合結果と昇格の判断者を確認してください。');
      delete state.attemptAssignment;
      save(state, base);
      return state;
    }
    const sessionId = resumeSession(state)?.sessionId ?? null;
    if (permits.some(permit => permit.sessionId !== sessionId)) {
      delete state.session;
      delete state.executeThread;
      clearOperationPermits(state);
      issueOperationPermits(state, matches, config.executeApprovalReviewer, false);
    } else {
      for (const permit of permits) {
        permit.forAttempt = state.attempts + 1;
        operationIssuance(state, permit).forAttempt = permit.forAttempt;
      }
    }
  }
  if (state.session?.continuation || !resumeSession(state)) delete state.session;
  if (['plan', 'prereview'].includes(state.stage) && state.executeThread) {
    delete state.executeThread;
    state.executeThreadReset = 'replanned';
  }
  const resumed = Boolean(resumeSession(state));
  const metric = { attempt: state.attempts + 1, stage: state.stage, ...value, resumed, executor: executorVersion(),
    executeApprovalReviewer: state.stage === 'execute' && !inquiry ? config.executeApprovalReviewer : null,
    sessionId: state.session?.sessionId ?? null, beforeLimits, startedAt: state.inputAt, completedTasksBefore: completedForMetrics(state),
    selection, externalEvidence: evidenceSelection(state, Date.parse(state.inputAt)) };
  const started = performance.now();
  state.attempts += 1;
  const dir = join(directory(state.id, base), `attempt-${String(state.attempts).padStart(4, '0')}`);
  mkdirSync(dir);
  writeFileSync(join(dir, 'metrics.json'), JSON.stringify(metric, null, 2));
  state.status = 'running';
  state.work = { attempt: state.attempts, stage: state.stage, ...value,
    scope: (['execute', 'review'].includes(state.stage) ? targetTask(state)?.title : state.change)
      ?? state.requirement.split(/\r?\n/).find(line => line.trim())?.slice(0, 500) ?? '対象未記録',
    startedAt: state.inputAt };
  state.activity = null;
  writeFileSync(join(dir, 'invocation.json'), JSON.stringify({ ...value, work: state.work, activity: null }, null, 2));
  const log = (type, detail) => event(state, type, detail, base);
  if (state.stage === 'prereview' || (state.stage === 'execute' && gitEnvelopes(state).length)) {
    const policy = await readGitDelegation(state.target, envelopeContext.get(state)?.folder, log);
    envelopeContext.set(state, { ...envelopeContext.get(state), gitPolicy: await describeGit(state.target, policy) });
  }
  writeFileSync(join(dir, 'prompt.txt'), inputFor(state, config, undefined, base));
  save(state, base);
  event(state, 'started', { stage: state.stage, attempt: state.attempts }, base);
  let heartbeatError;
  let failure;
  const gitItems = state.stage === 'execute' ? gitEnvelopes(state) : [];
  const heartbeat = setInterval(() => {
    try { saveActivity(state, base); } catch (error) {
      heartbeatError = Object.assign(error, { kind: 'process' });
      clearInterval(heartbeat);
    }
  }, 10_000);
  try {
    let result;
    let gitBefore;
    let incident;
    if (gitItems.length) {
      gitBefore = await captureGitState(state, gitItems, log);
      envelopeContext.set(state, { ...envelopeContext.get(state), gitBefore });
      writeFileSync(join(dir, 'before.json'), JSON.stringify({ git: gitBefore }, null, 2));
    }
    let runnerError;
    try {
      if (runner === runCodex) result = await runner(state, dir, undefined, [], config, base);
      else {
        startPermittedAttempt(state, state.session?.sessionId, base);
        result = await runner(state, dir);
      }
    }
    catch (error) { runnerError = error; }
    if (gitBefore) {
      const gitAfter = await captureGitState(state, gitItems, log);
      const path = join(dir, 'after.json');
      let fileEvidence = {};
      try { fileEvidence = JSON.parse(readFileSync(path, 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      writeFileSync(path, JSON.stringify({ ...fileEvidence, git: gitAfter }, null, 2));
      incident = await auditGitState(state, gitBefore, gitAfter, log);
      if (state.gitAuditWarnings?.length) metric.gitAuditWarnings = state.gitAuditWarnings;
      delete envelopeContext.get(state).gitBefore;
    }
    if (incident?.length) {
      state.status = 'waiting';
      state.questionKind = 'git-audit';
      state.question = 'Gitの事後確認で事故を検出しました。\n' + JSON.stringify(incident);
      delete state.session;
      metric.outcome = 'git-audit';
      return state;
    }
    if (runnerError) throw runnerError;
    if (heartbeatError) throw heartbeatError;
    const pairAnswered = state.stage === 'execute' && Boolean(state.pairAnswer);
    writeFileSync(join(dir, 'result.json'), JSON.stringify(result, null, 2));
    try { Object.assign(metric, JSON.parse(readFileSync(join(dir, 'invocation.json'), 'utf8'))); } catch {}
    let consult = false;
    if (!inquiry && state.stage === 'execute') {
      validateResult(result, state.stage, state);
      if (pairAnswered) delete state.pairAnswer;
      consult = shouldConsultPair(state, result, pairAnswered) && Boolean(pair.setting);
    }
    if (!inquiry && state.stage === 'prereview') {
      validateResult(result, state.stage, state);
      const retained = (state.approval?.items ?? []).filter(item => result?.retainedApprovals?.includes(item.id));
      const gitItems = [...(result?.approvals ?? []), ...retained].filter(item => ['git-commit', 'git-push'].includes(item.class));
      if (gitItems.length) {
        const policy = await readGitDelegation(state.target, envelopeContext.get(state)?.folder, log);
        for (const item of gitItems) {
          let resolved;
          try { resolved = await operationPolicy(state.target, item, policy); }
          catch { throw Object.assign(new Error('承認枠のpush URLを確認できません'), { kind: 'invalid' }); }
          if (resolved.policy === 'deny') throw Object.assign(new Error('承認枠がGitの方針で不許可です: ' +
            (resolved.reason ?? item.class)), { kind: 'invalid' });
        }
      }
      const evidence = state.evidence?.findLast(entry => entry.attempt === state.attempts);
      let files;
      try { files = await validate(state, result, evidence?.changedFiles ?? [], undefined, evidence); }
      catch (error) { throw Object.assign(error, { kind: 'invalid' }); }
      if (files?.length) event(state, 'external_change', { attempt: state.attempts, files }, base);
    }
    if (result?.outcome === 'error' && limitError(result.summary)) {
      if (!inquiry && state.stage !== 'execute') validateResult(result, state.stage, state);
      const error = new Error(result.summary);
      error.limited = true;
      throw error;
    }
    if (!inquiry && state.kind === 'change' && state.stage === 'acceptance' && result?.outcome === 'ok') {
      const problems = validateTasks(state);
      if (problems.length) result = { ...result, outcome: 'revise', summary: `tasks.mdの確認に失敗しました:\n${problems.join('\n')}` };
    }
    const session = metric.sessionId ? { stage: metric.stage, ...value, sessionId: metric.sessionId, externalEvidence: metric.externalEvidence } : null;
    if (inquiry) {
      if (state.stage === 'execute' && result?.outcome === 'question') validateResult(result, state.stage, state);
      resolveInquiry(state, result);
    } else if (consult) {
      Object.assign(metric, tokenMetrics(dir, value.cli));
      await finishPair(state, result, session, metric, dir, base, pair);
    } else advance(state, result, { reviews: await reviewAnswers(state, result, dir, review), log, base });
    if (state.status === 'failed') {
      failure = Object.assign(new Error(result.summary), { kind: `reported-${result.cause}` });
    }
    if (state.status !== 'waiting' && !state.pairAnswer) delete state.session;
    if (state.status === 'waiting' && (inquiry || !['partial', 'replan'].includes(result.outcome)) && session) state.session = session;
    metric.outcome = result.outcome;
    event(state, state.status === 'completed' ? 'completed' : state.status === 'failed' ? 'failed' : 'finished', result, base);
  } catch (error) {
    const message = error?.message ?? String(error);
    state.status = !state.pairPending && (error?.limited || limitError(message)) ? 'limited' : 'failed';
    const currentPermits = state.grants?.operations ?? [];
    if (error?.operationSession && currentPermits.length &&
        currentPermits.every(permit => operationIssuance(state, permit)?.status === 'unused')) {
      state.status = 'ready';
      delete state.session;
    } else if (currentPermits.some(permit => ['unknown', 'denied'].includes(operationIssuance(state, permit)?.status))) {
      stopOperationResume(state, currentPermits.map(({ operation }) => ({ operation })), message + '。許可した操作の実行を確認してください。');
    } else if (inquiry && state.status !== 'limited') {
      resolveInquiry(state, { outcome: 'error', summary: message });
      try { Object.assign(metric, JSON.parse(readFileSync(join(dir, 'invocation.json'), 'utf8'))); } catch {}
      if (metric.sessionId) state.session = { stage: metric.stage, ...value, sessionId: metric.sessionId, externalEvidence: metric.externalEvidence };
    } else {
      state.error = message;
      if (!currentPermits.length || !currentPermits.every(permit => operationIssuance(state, permit)?.status === 'unused')) delete state.session;
      failure = { message, kind: state.pairPending ? 'pair-interrupted' : error?.kind ?? 'process' };
    }
    metric.outcome = 'error';
    event(state, state.status, message, base);
  } finally {
    clearInterval(heartbeat);
    if (!inquiry) {
      if (state.status === 'failed') recordFailure(state, scope, failure, value, state.attempts);
      else if (state.status !== 'limited') delete state.failureStreak;
    }
    const invocationPath = join(dir, 'invocation.json');
    const invocation = JSON.parse(readFileSync(invocationPath, 'utf8'));
    writeFileSync(invocationPath, JSON.stringify({ ...invocation, activity: state.activity }, null, 2));
    metric.finishedAt = new Date().toISOString();
    metric.completedTasksAfter = completedForMetrics(state);
    metric.durationMs = performance.now() - started;
    try { Object.assign(metric, JSON.parse(readFileSync(join(dir, 'invocation.json'), 'utf8'))); } catch {}
    if (metric.stage === 'execute') metric.continuation ??= {
      continued: false, reason: metric.resumed ? 'answer-resume' : metric.outcome === 'error' ? 'failed' : 'no-thread',
    };
    updateExecuteThread(state, metric, inquiry);
    metric.afterLimits = (await limits(state, value)).limits;
    if (state.status === 'limited') state.rateLimits = metric.afterLimits ?? beforeLimits;
    metric.status = state.status;
    metric.error = ['failed', 'limited'].includes(state.status) ? state.error : null;
    Object.assign(metric, tokenMetrics(dir, value.cli));
    metric.escalationCounts = escalationCounts(metric.escalations);
    state.metrics ??= [];
    state.metrics.push(metric);
    writeFileSync(join(dir, 'metrics.json'), JSON.stringify(metric, null, 2));
    writeFileSync(join(directory(state.id, base), 'performance.json'), JSON.stringify(performanceReport(state), null, 2));
    delete state.attemptAssignment;
    if (state.grants?.operations?.some(permit => permit.forAttempt <= state.attempts &&
      operationIssuance(state, permit)?.status !== 'unused')) clearOperationPermits(state);
    save(state, base);
  }
  const kind = state.failureStreak?.entries.at(-1)?.kind;
  if (retryFailures && metric.status === 'failed' && state.failureStreak.count === 1 && ['process', 'invalid', 'reported-transient'].includes(kind)) {
    event(state, 'failure_retry', { attempt: state.attempts, error: state.error, kind }, base);
    state.status = 'ready';
    delete state.error;
    save(state, base);
    return executeStep(state, runner, base, limits, validate, check, checked, { review, validateTasks, describeGit, pair });
  }
  return state;
}

export function observedCommand(value, command) {
  if (typeof value !== 'string') return false;
  if (value === command) return true;
  if (!value.startsWith('[')) return false;
  try {
    const argv = JSON.parse(value);
    return argv.join(' ') === command || (['-c', '-command'].includes(argv.at(-2)?.toLowerCase()) && argv.at(-1) === command);
  } catch { return false; }
}

export async function settleOperationRequest(state, base = dataRoot, { owner = false } = {}) {
  if (state.status !== 'waiting' || !state.permission?.operations?.length) throw new Error('操作の回答待ちではありません');
  const permission = state.permission;
  if (owner) await loadStanding(state, base, envelopeContext.get(state)?.folder);
  const log = (type, detail) => event(state, type, detail, base);
  const reviewer = readConfig().executeApprovalReviewer;
  const matches = await matchOperations(state, permission.operations, log);
  if (state.status !== 'waiting' || state.permission !== permission || state.grants?.operations?.length) return false;
  for (const match of matches) {
    if (match.carry && match.reviewer !== reviewer) {
      match.result = 'ng';
      match.reason = '昇格の判断者が元の許可と一致しません';
    }
  }
  state.permission.match = operationApprovalView(matches);
  const previousStop = !owner && matches.find(match => match.stop)?.stop;
  const invalid = matches.some(match => match.result !== 'ok');
  const unverifiable = matches.some(match => match.result === 'unverifiable');
  if (!owner && !previousStop && matches.some(match => match.result !== 'ok' && !match.carry) && !unverifiable) {
    const summary = '操作が承認枠に収まりません: ' + JSON.stringify(state.permission.match);
    delete state.permission;
    advance(state, { outcome: 'approval', returnTo: 'none', cause: '', question: '', summary, tasks: [],
      report: { scope: '承認枠', decisions: [], verification: '不合格', remaining: '承認計画の見直し' } }, { log, base });
    state.question = '';
    save(state, base);
    return false;
  }
  if (invalid || previousStop || (!owner && matches.some(match => match.gate === 'each' && !match.carry))) {
    state.question = (previousStop ? '許可後に再要求されました。' + previousStop
      : invalid ? '操作を許可できません。照合結果を確認してください。' : '操作の具体値の個別承認が必要です。') +
      '\n' + JSON.stringify(state.permission.match);
    save(state, base);
    return false;
  }
  const permits = issueOperationPermits(state, matches, reviewer, owner);
  log('operations_granted', { owner, operations: operationApprovalView(matches) });
  answer(state, '所有者の許可\n' + permits.map(permitText).join('\n') + '\n同じ文字列で実行し、昇格の判断に従ってください。', base, false, { operationApproval: true });
  return true;
}

export async function loadStanding(state, base, folder, log = (type, detail) => event(state, type, detail, base)) {
  const policy = await readGitDelegation(state.target, folder, log);
  envelopeContext.set(state, { ...envelopeContext.get(state), folder, standing: standingEnvelopes(policy, log) });
  if (gitEnvelopes(state).length) envelopeContext.get(state).gitPolicy = await gitPolicyInput(state.target, policy);
}

export async function run(state, runner = runCodex, base = dataRoot, onProgress = () => {}, check = preflight, limits = rateLimits, validate = validatePrereview,
  { extendReservation, grantCheck, delegationFolder, waitLimits = false, now = Date.now, wait = sleep, waitBudget = { used: 0 },
    review, validateTasks, describeGit, pair } = {}) {
  if (state.status === 'closed') throw new Error('終了した案件は実行できません');
  if (state.status !== 'ready') return state;
  await loadStanding(state, base, delegationFolder);
  const policy = extendReservation ? await readPathDelegation(state.target, delegationFolder) : null;
  const delegated = policy && {
    path: policy.path,
    reserve(paths) {
      const canonical = paths.map(canonicalDirectory);
      const scopes = canonical.map(path => policy.scopes.find(scope => containsDirectory(scope, path)));
      if (scopes.some(scope => !scope)) return null;
      validateGrantPaths(scopes);
      const existing = (state.grants?.paths ?? []).map(canonicalDirectory);
      if (canonical.every(path => existing.some(granted => containsDirectory(granted, path)))) return null;
      extendReservation(canonical);
      return [...new Set(scopes)];
    },
  };
  delete state.attemptAssignment;
  if (!await prepare(state, base, check)) { onProgress(state); return state; }
  const checked = new Set(state.stage === 'execute' ? ['execute:codex'] : []);
  while (state.status === 'ready') {
    await executeStep(state, runner, base, limits, validate, check, checked, { review, validateTasks, describeGit, pair });
    const permission = state.status === 'waiting' && state.permission;
    if (permission?.operations?.length && !state.answers.at(-1)?.inquiry) {
      await settleOperationRequest(state, base);
    } else if (delegated && permission?.paths?.length && !permission.network && !permission.commands?.length) {
      await grant(state, { paths: permission.paths, delegated }, base, grantCheck);
    }
    onProgress(state);
    if (waitLimits && state.status === 'limited' && state.selection?.selected === null) {
      const minimum = readConfig().limits[state.selection.stage];
      const resets = [state.selection.normal, state.selection.fallback].map(candidate => candidate && usableAt(candidate.rateLimits, minimum)).filter(Boolean);
      if (!resets.length) break;
      const current = now();
      const delay = Math.max(1000, Math.min(...resets) * 1000 + 60_000 - current);
      if (waitBudget.used + delay > 24 * 60 * 60 * 1000) break;
      state.limitWait = { until: new Date(current + delay).toISOString() };
      save(state, base);
      waitBudget.used += delay;
      await wait(delay);
      delete state.limitWait;
      delete state.error;
      state.status = 'ready';
    }
  }
  return state;
}

export async function runCases(state, { base = dataRoot, onProgress, reservation, continueChanges = false,
  waitLimits = false, runCase = run, executeOpenSpec } = {}) {
  const options = { waitLimits, waitBudget: { used: 0 }, extendReservation: reservation?.extend };
  const createdCases = [];
  while (true) {
    await runCase(state, undefined, base, onProgress, undefined, undefined, undefined, options);
    if (!continueChanges || state.kind !== 'change' || state.status !== 'completed') return { state, createdCases };
    let next;
    try {
      await archive(state, base, executeOpenSpec);
      next = await startChange(state.target, undefined, state.models, base, executeOpenSpec,
        openSpecRoot(state).store, state.fallbacks, { transfer: reservation?.transfer, allowEmpty: true });
    } catch (error) {
      return { state, createdCases, continuation: { error: error.message, nextAction: state.status === 'completed'
        ? 'アーカイブできませんでした。エラーを確認してください' : '次のchangeを開始できませんでした。エラーを確認してください' } };
    }
    if (!next) return { state, createdCases, continuation: { nextAction: '続行の終了。実行候補のchangeはありません' } };
    state = next;
    createdCases.push(state.id);
  }
}
