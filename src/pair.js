import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { eventStream } from './activity.js';
import { openSpecRoot, separateOpenSpec } from './changes.js';
import { spawnCommand } from './commands.js';
import { containsDirectory } from './locking.js';
import { limitError } from './limits.js';

const schema = readFileSync(new URL('./pair.schema.json', import.meta.url), 'utf8');
const gitReads = ['git --no-optional-locks -c core.fsmonitor=false status --short --ignore-submodules=all',
  'git --no-pager --no-optional-locks -c core.fsmonitor=false diff --no-ext-diff --no-textconv --ignore-submodules=all',
  'git --no-pager log --no-ext-diff --no-textconv -n 10',
  'git --no-pager show --no-ext-diff --no-textconv HEAD'];

export function pairArgs(state, { model, effort, rebuildRatio }, sessionId) {
  const previous = state.pair;
  const resumed = Boolean(previous?.sessionId && !previous.failed && previous.model === model && previous.effort === effort &&
    previous.contextWindow > 0 && previous.contextTokens != null && previous.contextTokens < previous.contextWindow * rebuildRatio);
  const tools = ['Read', 'Glob', 'Grep', ...gitReads.map(command => `Bash(${command})`)];
  const args = ['-p', '--setting-sources', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--tools', 'Read,Glob,Grep,Bash', '--permission-mode', 'dontAsk', '--allowedTools', ...tools,
    '--model', model, ...(effort ? ['--effort', effort] : []),
    '--output-format', 'stream-json', '--verbose', '--json-schema', schema,
    ...(separateOpenSpec(state) ? ['--add-dir', openSpecRoot(state).root] : []),
    ...(resumed ? ['--resume', previous.sessionId, '--autocompact', String(previous.contextWindow)] : ['--session-id', sessionId])];
  return { args, resumed, rebuilt: Boolean(previous) && !resumed, sessionId: resumed ? previous.sessionId : sessionId };
}

const hasKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const text = value => typeof value === 'string' && value.trim();

export function validatePair(result, state) {
  if (!hasKeys(result, ['decision', 'answer', 'rationale', 'sources']) ||
      !['answer', 'root', 'prereview'].includes(result.decision) || !text(result.answer) ||
      typeof result.rationale !== 'string' || !Array.isArray(result.sources) || !result.sources.length) {
    throw new Error('ペアエージェントの判断形式または出典が不正です');
  }
  const roots = [...new Set([state.target, openSpecRoot(state).root])].map(path => realpathSync(path));
  for (const source of result.sources) {
    if (!hasKeys(source, ['path', 'detail']) || !text(source.path) || !text(source.detail)) throw new Error('出典の形式が不正です');
    const { path } = source;
    if (path === 'record:evidence' || path === 'record:events') continue;
    const record = /^record:(answers|rulings)#([1-9]\d*)$/.exec(path);
    if (record && Number(record[2]) <= (record[1] === 'answers' ? state.answers?.length ?? 0 : state.pairRulings?.length ?? 0)) continue;
    if (!path.startsWith('record:') && roots.some(root => {
      try {
        const file = realpathSync(resolve(root, path));
        return roots.some(allowed => containsDirectory(allowed, file)) && statSync(file).isFile();
      } catch { return false; }
    })) continue;
    throw new Error(`出典を確認できません: ${path}`);
  }
  return result;
}

const inputTokens = usage => usage && ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']
  .reduce((sum, key) => sum + (usage[key] ?? 0), 0);

export async function consultPair(state, setting, dir, input, signal, command = state.executables?.claude ?? 'claude', prefix = []) {
  const { args, resumed, rebuilt, sessionId } = pairArgs(state, setting, randomUUID());
  const started = performance.now();
  const current = { sessionId, model: setting.model, effort: setting.effort, contextTokens: null, contextWindow: null, failed: false };
  const metrics = { resumed, rebuilt, model: setting.model, effort: setting.effort, usage: null };
  let output;
  let diagnostic = '';
  const receive = eventStream(entry => {
    if (entry.type === 'assistant' && entry.message?.usage) current.contextTokens = inputTokens(entry.message.usage);
    if (entry.type === 'result') output = entry;
  });
  let ruling;
  try {
    signal.throwIfAborted();
    writeFileSync(join(dir, 'pair-1.prompt.txt'), input);
    writeFileSync(join(dir, 'pair-1.jsonl'), '');
    await new Promise((ok, reject) => {
      const child = spawnCommand(command, [...prefix, ...args], { cwd: state.target, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      let failure;
      const stop = () => {
        if (process.platform !== 'win32' || !child.pid) { child.kill('SIGKILL'); return; }
        const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer.once('error', () => child.kill());
        killer.once('exit', code => { if (code !== 0) child.kill(); });
      };
      signal.addEventListener('abort', stop, { once: true });
      child.once('error', error => { failure ??= error; });
      child.stdin.on('error', error => { if (error.code !== 'EPIPE') { failure ??= error; stop(); } });
      child.stdout.on('data', chunk => {
        try {
          appendFileSync(join(dir, 'pair-1.jsonl'), chunk);
          receive(chunk);
        } catch (error) { failure ??= error; stop(); }
      });
      child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-8192); });
      child.once('close', code => {
        signal.removeEventListener('abort', stop);
        if (signal.aborted) reject(signal.reason);
        else if (failure) reject(failure);
        else if (code !== 0) reject(new Error(`Claude CLIが終了コード${code}で失敗しました`));
        else ok();
      });
      child.stdin.end(input);
    });
    if (!output || output.is_error || output.subtype?.startsWith('error')) throw new Error('Claudeの最終構造化出力を取得できません');
    ruling = validatePair(output.structured_output, state);
  } catch (error) {
    if (signal.aborted) throw error;
    current.failed = true;
    ruling = { decision: 'failed', answer: '', rationale: limitError(diagnostic + JSON.stringify(output ?? '')) ? 'Claudeの利用枠不足' : error.message, sources: [] };
  }
  current.contextWindow = output?.modelUsage?.[setting.model]?.contextWindow ?? null;
  current.sessionId = output?.session_id ?? sessionId;
  metrics.usage = output?.usage ?? null;
  return { current, ruling, metrics: { ...metrics, contextTokens: current.contextTokens, contextWindow: current.contextWindow, durationMs: performance.now() - started } };
}
