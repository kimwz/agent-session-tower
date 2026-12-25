import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process';
import { afterUpdating } from '../updates/tools.js';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import type { Provider } from '../../shared/types.js';
import { MAX_ATTACHMENTS, MAX_IMAGE_ATTACHMENT_BYTES, MAX_INLINE_IMAGE_TOTAL_BYTES } from '../../shared/attachments.js';
import { rasterMime } from '../stores/attachments.js';
import { findExecutable, providerDirectories } from '../providers/discovery.js';
import { CLAUDE_EFFORT_LEVELS, validEffort, validModelId } from '../providers/models.js';
import { EFFORT_OFF } from '../../shared/models.js';
import { defaultStateDir } from '../state-dir.js';

export interface AutoPromptModelRequest {
  provider: Provider;
  /** From the role's resolved model (server/models/settings.ts); absent uses the CLI's own default. */
  model?: string;
  effort?: string;
  systemPrompt: string;
  prompt: string;
  schema: Record<string, unknown>;
  imagePaths?: readonly string[];
  /**
   * Read-only tools Tower itself serves over MCP (only the permission reviewer sets this, to read the scripts it judges).
   * They are the only tools the model gets: Claude keeps no built-in tool, Codex no shell.
   */
  readTools?: ReadTools;
  signal: AbortSignal;
}

export interface ReadTools { server: string; command: string; args: string[]; tools: readonly string[] }

export interface AutoPromptNativeDependencies {
  beforeSpawn?: () => Promise<void>;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  findExecutable?: typeof findExecutable;
  spawnProcess?: (file: string, args: string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams;
  timeoutMs?: number;
  killGraceMs?: number;
}

const MAX_OUTPUT = 1_000_000;
/**
 * File contents read through `readTools` flow through the event stream, escaped and (Claude) echoed twice: room for the
 * reviewer's whole reading budget (3 MB, server/permissions/inspect.ts) several times over.
 */
const MAX_TOOLS_OUTPUT = 32_000_000;
const MAX_ERROR_OUTPUT = 64_000;
const MAX_PROMPT = 512_000;
/** How Codex starts the notice that its Code Mode is off, as routing sets it: every call a model makes there fails. */
const CODE_MODE_OFF_NOTICE = 'Code Mode is unavailable because ';
/**
 * Code Mode's own two tools, through which a model reaches every other one. Codex (0.178) reports a call of them as a
 * `tool_call` item before the tools it reaches; what those run is an item of its own (`mcp_tool_call`,
 * `command_execution`, `file_change`), which is judged by itself, while a patch the read-only sandbox refused leaves
 * none. Models try them also where routing turned it off.
 */
const CODE_MODE_TOOLS = ['exec', 'wait'];
const record = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value);
const failure = (message: string) => new Error(`Auto Prompt: ${message}`);
const cancelled = () => Object.assign(failure('routing was cancelled.'), { name: 'AbortError' });
const eventName = (value: unknown): string => typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,64}$/.test(value) ? value : 'unknown';
/** How Codex (0.162) starts the error event it sends before each automatic retry of a model request. */
const CODEX_RETRY_NOTICE = 'Reconnecting... ';
/** Codex's own error text, on one line and short: it names the cause (an HTTP status, a usage limit) for the owner. */
const codexError = (value: unknown): string => {
  const text = typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim() : '';
  return !text ? 'no reason given' : text.length > 200 ? `${text.slice(0, 199)}…` : text;
};
/**
 * Claude Code adds system events with nearly every release, and a list of the known ones stopped routing each time. An
 * event decides nothing: the tools are checked when the run starts and at every call, and the final result is still
 * required. So only these stop routing: a change of what the model reads (a compaction replaces the prompt with a
 * summary, recalled memory adds to it), something that ran (hooks and background tasks never do here), and another
 * model taking over, whose decision would pass for the chosen model's.
 */
const stopsRouting = (frame: Record<string, any>): boolean => frame.subtype === 'memory_recall'
  || frame.subtype === 'status' && (frame.status === 'compacting' || frame.compact_result !== undefined || frame.compact_error !== undefined)
  || typeof frame.subtype !== 'string' || /^(?:hook|task|model)_|compact/.test(frame.subtype);

// Installed Codex 0.153.4 exposes these config controls. Its own temporary
// structured-thread path disables the same execution and utility features.
// Unknown/unsupported settings must fail; never retry with weaker isolation.
const CODEX_DISABLED_FEATURES = [
  'shell_tool', 'unified_exec', 'shell_snapshot', 'hooks', 'plugins', 'apps',
  'browser_use', 'browser_use_external', 'browser_use_full_cdp_access', 'computer_use',
  'in_app_browser', 'image_generation', 'view_image', 'sleep_tool', 'multi_agent',
  'multi_agent_v2', 'memories', 'goals', 'code_mode', 'code_mode_host', 'code_mode_only',
  'context_management', 'current_time_reminder', 'deferred_executor',
  'request_permissions_tool', 'standalone_web_search', 'token_budget', 'tool_suggest',
  'skill_search', 'skill_mcp_dependency_install', 'workspace_dependencies', 'remote_plugin',
] as const;

function codexArgs(options: AutoPromptModelRequest, directory: string, images: string[]): string[] {
  const settings: Record<string, unknown> = {
    approval_policy: 'never', web_search: 'disabled', project_doc_max_bytes: 0,
    suppress_unstable_features_warning: true,
    model_instructions_file: join(directory, 'instructions.txt'),
    developer_instructions: '', notify: [], allow_login_shell: false,
    'shell_environment_policy.inherit': 'none',
    'orchestrator.mcp.enabled': false, 'orchestrator.skills.enabled': false,
    'skills.include_instructions': false,
    'tools.update_plan.enabled': false, 'tools.experimental_request_user_input.enabled': false,
    'include_environment_context': false, 'include_apps_instructions': false,
    'include_collaboration_mode_instructions': false,
    ...Object.fromEntries(CODEX_DISABLED_FEATURES.map(feature => [`features.${feature}`, false])),
    'features.skip_host_skill_discovery': true,
    // Codex (0.160) makes every tool call, MCP included, through its code-mode host: without it the tools are offered
    // but fail. The shell stays off, so the host can reach only these tools. Codex waits only briefly for a server that
    // is not `required`, and then lets the model decide without its tools.
    ...(options.readTools ? { 'features.code_mode': true, 'features.code_mode_host': true,
      [`mcp_servers.${options.readTools.server}.command`]: options.readTools.command, [`mcp_servers.${options.readTools.server}.args`]: options.readTools.args,
      [`mcp_servers.${options.readTools.server}.required`]: true } : {}),
  };
  return ['exec', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--strict-config',
    '--skip-git-repo-check', '-C', directory, '--sandbox', 'read-only', ...(options.model ? ['--model', options.model] : []),
    ...(options.effort ? ['-c', `model_reasoning_effort=${JSON.stringify(options.effort)}`] : []),
    '--output-schema', join(directory, 'schema.json'), '--json', '--color', 'never',
    ...Object.entries(settings).flatMap(([key, value]) => ['-c', `${key}=${JSON.stringify(value)}`]),
    ...images.flatMap(path => ['--image', path]), '-'];
}

async function imagesForRequest(paths: readonly string[], directory: string): Promise<{ paths: string[]; blocks: object[] }> {
  if (paths.length > MAX_ATTACHMENTS) throw failure('too many routing images.');
  const result: { paths: string[]; blocks: object[] } = { paths: [], blocks: [] };
  let total = 0;
  for (const path of paths) {
    if (!isAbsolute(path)) throw failure('routing image is invalid.');
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => { throw failure('routing image could not be read.'); });
    let content: Buffer;
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > MAX_IMAGE_ATTACHMENT_BYTES) throw failure('routing image is invalid or too large.');
      content = await file.readFile();
      total += content.length;
      if (content.length > MAX_IMAGE_ATTACHMENT_BYTES || total > MAX_INLINE_IMAGE_TOTAL_BYTES) throw failure('routing images are too large.');
    } finally { await file.close(); }
    const mime = rasterMime(content);
    if (!mime) throw failure('routing image format is unsupported.');
    const copied = join(directory, `image-${result.paths.length}.${mime.split('/')[1]}`);
    await writeFile(copied, content, { mode: 0o600, flag: 'wx' });
    result.paths.push(copied);
    result.blocks.push({ type: 'image', source: { type: 'base64', media_type: mime, data: content.toString('base64') } });
  }
  return result;
}

/** Reasoning only. The caller validates the returned decision before dispatch. */
export async function runAutoPromptModel(options: AutoPromptModelRequest, dependencies: AutoPromptNativeDependencies = {}): Promise<unknown> {
  if (options.signal.aborted) throw cancelled();
  if (!['claude', 'codex'].includes(options.provider) || (options.model !== undefined && !validModelId(options.model))
    || (options.effort !== undefined && !(options.provider === 'claude' ? [...CLAUDE_EFFORT_LEVELS, EFFORT_OFF].includes(options.effort) : validEffort(options.effort) && options.effort !== EFFORT_OFF))) throw failure('routing model is unsupported.');
  const schema = JSON.stringify(options.schema);
  if (!record(options.schema) || typeof options.prompt !== 'string' || typeof options.systemPrompt !== 'string'
    || Buffer.byteLength(options.prompt) > MAX_PROMPT || Buffer.byteLength(options.systemPrompt) > 64_000 || Buffer.byteLength(schema) > 64_000) throw failure('routing input is invalid or too large.');
  const tools = options.readTools;
  if (tools && (!/^[a-z][a-z_]{0,31}$/.test(tools.server) || !isAbsolute(tools.command) || !tools.tools.length
    || tools.tools.some(tool => !/^[a-z][a-z_]{0,63}$/.test(tool)) || tools.args.some(arg => typeof arg !== 'string'))) throw failure('routing tools are invalid.');
  const env = { ...process.env, ...dependencies.env };
  env.PATH = providerDirectories(env).join(delimiter);
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_SESSION_ID;
  if (options.provider === 'claude' && options.effort === EFFORT_OFF) env.MAX_THINKING_TOKENS = '0';
  // Never while the CLI is being updated, its lookup included: a half-replaced install would fail the routing for no
  // reason of its own.
  return afterUpdating(dependencies.stateDir ?? defaultStateDir(), options.provider, options.signal, () => routeWith(options, dependencies, env, schema));
}

async function routeWith(options: AutoPromptModelRequest, dependencies: AutoPromptNativeDependencies, env: NodeJS.ProcessEnv, schema: string): Promise<unknown> {
  const executable = await (dependencies.findExecutable ?? findExecutable)(options.provider, env);
  if (!executable) throw failure(`${options.provider === 'claude' ? 'Claude Code' : 'Codex'} CLI was not found. Install and sign in to the native CLI first.`);
  const tempRoot = join(dependencies.stateDir ?? defaultStateDir(), 'tmp');
  await mkdir(tempRoot, { recursive: true, mode: 0o700 });
  const root = await lstat(tempRoot);
  if (!root.isDirectory() || root.isSymbolicLink()) throw failure('private routing directory is invalid.');
  const directory = await mkdtemp(join(tempRoot, 'auto-prompt-'));
  try {
    await writeFile(join(directory, 'schema.json'), schema, { mode: 0o600, flag: 'wx' });
    await writeFile(join(directory, 'instructions.txt'), options.systemPrompt, { mode: 0o600, flag: 'wx' });
    const images = await imagesForRequest(options.imagePaths ?? [], directory);
    if (options.signal.aborted) throw cancelled();
    const tools = options.readTools;
    const args = options.provider === 'codex' ? codexArgs(options, directory, images.paths) : [
      // Safe mode also turns off --mcp-config servers; restricted mode keeps them and ignores every settings file.
      '-p', tools ? '--restricted' : '--safe-mode', '--tools', '', '--disable-slash-commands', '--strict-mcp-config',
      '--mcp-config', JSON.stringify({ mcpServers: tools ? { [tools.server]: { command: tools.command, args: tools.args } } : {} }),
      ...(tools ? ['--allowedTools', claudeToolNames(tools).join(',')] : []), '--no-session-persistence', '--no-chrome',
      '--permission-prompts', 'none', '--system-prompt', options.systemPrompt,
      ...(options.model ? ['--model', options.model] : []), ...(options.effort && options.effort !== EFFORT_OFF ? ['--effort', options.effort] : []),
      '--json-schema', schema, '--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json',
    ];
    const stdin = options.provider === 'codex' ? options.prompt : JSON.stringify({
      type: 'user', message: { role: 'user', content: [{ type: 'text', text: options.prompt }, ...images.blocks] },
    }) + '\n';
    await dependencies.beforeSpawn?.();
    if (options.signal.aborted) throw cancelled();
    return await collect(options, dependencies, executable, args, directory, env, stdin);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

/**
 * Claude Code (2.1.293) says the model's safeguards stopped a response: a notice, then a retry on another model or,
 * without one, the end. The routing stops there with that reason, rather than as an unknown event.
 */
const refused = (frame: Record<string, any>) => frame.type === 'system' && (/^model_refusal_/.test(String(frame.subtype))
  || frame.subtype === 'informational' && typeof frame.content === 'string' && /safeguards stopped/i.test(frame.content));

const claudeToolNames = (tools: ReadTools) => tools.tools.map(tool => `mcp__${tools.server}__${tool}`);

function collect(options: AutoPromptModelRequest, dependencies: AutoPromptNativeDependencies, executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, stdin: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams;
    try { child = (dependencies.spawnProcess ?? spawn)(executable, args, { cwd, env, shell: false, detached: true, stdio: 'pipe' }); }
    catch { reject(failure('native CLI could not be started.')); return; }
    let error: Error | undefined;
    let stdout = '';
    let bytes = 0;
    let stderrBytes = 0;
    let finalText: string | undefined;
    let structuredOutput: Record<string, unknown> | undefined;
    /** Claude: the run listed its tools, and they were checked. */
    let started = false;
    let completed = false;
    let closed = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const tools = options.readTools;
    const claudeTools = tools ? claudeToolNames(tools) : [];
    let exitTimer: ReturnType<typeof setTimeout> | undefined;
    const signalGroup = (signal: NodeJS.Signals) => {
      try { if (child.pid && process.platform !== 'win32') process.kill(-child.pid, signal); else child.kill(signal); } catch { /* Already exited. */ }
    };
    const stop = (reason: Error) => {
      if (error) return;
      error = reason;
      if (closed) return;
      signalGroup('SIGTERM');
      killTimer = setTimeout(() => signalGroup('SIGKILL'), dependencies.killGraceMs ?? 500);
    };
    const abort = () => stop(cancelled());
    const timeout = setTimeout(() => stop(failure('native routing timed out. No task was dispatched.')), dependencies.timeoutMs ?? 180_000);
    options.signal.addEventListener('abort', abort, { once: true });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrBytes += Buffer.byteLength(chunk);
      if (stderrBytes > MAX_ERROR_OUTPUT) stop(failure('native CLI emitted excessive diagnostic output.'));
    });
    const readLine = (line: string) => {
      if (!line.trim() || error) return;
      let frame: any;
      try { frame = JSON.parse(line); } catch { stop(failure('native CLI returned malformed protocol output.')); return; }
      if (!record(frame) || typeof frame.type !== 'string') { stop(failure('native CLI returned an invalid protocol event.')); return; }
      if (options.provider === 'claude') {
        if (frame.type === 'result') {
          if (!started || completed || frame.subtype !== 'success' || frame.is_error !== false
            || (Array.isArray(frame.permission_denials) && frame.permission_denials.length > 0) || !record(frame.structured_output)) {
            stop(failure('Claude Code did not return a successful structured decision. Check native sign-in and model access.')); return;
          }
          structuredOutput = frame.structured_output; completed = true;
        } else if (frame.type === 'system' && frame.subtype === 'init') {
          started = true;
          // StructuredOutput is the schema-response mechanism, not an execution tool.
          if (!Array.isArray(frame.tools) || frame.tools.some((tool: unknown) => tool !== 'StructuredOutput' && !claudeTools.includes(tool as string))
            || (Array.isArray(frame.mcp_servers) && frame.mcp_servers.some((server: unknown) => !tools || !record(server) || server.name !== tools.server))) stop(failure('Claude Code exposed tools during routing.'));
          // Without its file tools the reviewer could only guess at what a script does.
          else if (tools && !(Array.isArray(frame.mcp_servers) && frame.mcp_servers.some((server: unknown) => record(server) && server.name === tools.server && server.status === 'connected'))) stop(failure('the read-only file tools did not start.'));
        } else if (frame.type === 'assistant') {
          if (!record(frame.message) || !Array.isArray(frame.message.content)
            || frame.message.content.some((block: any) => !record(block) || !['text', 'thinking', 'redacted_thinking'].includes(block.type)
              && !(block.type === 'tool_use' && (block.name === 'StructuredOutput' || claudeTools.includes(block.name))))) stop(failure('Claude Code attempted a tool operation during routing.'));
        } else if (refused(frame)) {
          stop(failure('the model\'s safeguards stopped its answer (often because of what it was given to read), so nothing was decided.'));
        } else if (frame.type === 'system' ? stopsRouting(frame) : !['user', 'rate_limit_event', 'keep_alive'].includes(frame.type)) {
          const name = eventName(frame.type) + (frame.subtype === undefined ? '' : `/${eventName(frame.subtype)}`);
          stop(failure(`Claude Code returned an unsupported routing event (${name}).`));
        }
        return;
      }
      if (['item.started', 'item.updated', 'item.completed'].includes(frame.type)) {
        // Codex reports this expected notice as an error item. With the reviewer's tools it means they cannot be
        // reached, and all other native errors stop routing.
        if (frame.type === 'item.completed' && record(frame.item) && frame.item.type === 'error') {
          if (tools || typeof frame.item.message !== 'string' || !frame.item.message.startsWith(CODE_MODE_OFF_NOTICE)) stop(failure('Codex reported an unsupported routing configuration. Check CLI compatibility.'));
          return;
        }
        const allowed = record(frame.item) && (['reasoning', 'agent_message'].includes(frame.item.type)
          || frame.item.type === 'tool_call' && CODE_MODE_TOOLS.includes(frame.item.tool)
          || tools && frame.item.type === 'mcp_tool_call' && frame.item.server === tools.server && tools.tools.includes(frame.item.tool));
        if (!allowed) { stop(failure('Codex attempted a tool operation during routing.')); return; }
        if (frame.type === 'item.completed' && frame.item.type === 'agent_message' && typeof frame.item.text === 'string') finalText = frame.item.text;
      } else if (frame.type === 'turn.completed') completed = true;
      // Codex retries a dropped or refused model request itself (a 503, a lost stream) and says so with an error event
      // per attempt; the turn's own end still decides, and running out of retries fails it.
      else if (frame.type === 'error' && typeof frame.message === 'string' && frame.message.startsWith(CODEX_RETRY_NOTICE)) return;
      else if (frame.type === 'error' || frame.type === 'turn.failed') {
        const reason = frame.type === 'error' ? frame.message : frame.error?.message;
        stop(failure(`Codex could not finish (${codexError(reason)}). Check native sign-in and CLI compatibility.`));
      } else if (!['thread.started', 'turn.started'].includes(frame.type)) stop(failure(`Codex returned an unsupported routing event (${eventName(frame.type)}).`));
    };
    child.stdout.on('data', (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > (tools ? MAX_TOOLS_OUTPUT : MAX_OUTPUT)) { stop(failure('native routing output exceeded its limit.')); return; }
      stdout += chunk;
      let newline: number;
      while ((newline = stdout.indexOf('\n')) >= 0) { readLine(stdout.slice(0, newline)); stdout = stdout.slice(newline + 1); }
    });
    child.stdin.on('error', () => stop(failure('native CLI stopped accepting routing input.')));
    child.on('error', () => stop(failure('native CLI could not be started.')));
    child.on('exit', () => {
      // A descendant retaining stdout must not keep the router or its temp files alive.
      exitTimer = setTimeout(() => stop(failure('native CLI left an unfinished routing process.')), 100);
    });
    child.on('close', code => {
      closed = true;
      clearTimeout(timeout); clearTimeout(killTimer); clearTimeout(exitTimer);
      options.signal.removeEventListener('abort', abort);
      // Reap any surviving descendants of this dedicated process, even on success.
      signalGroup('SIGKILL');
      if (error) { reject(error); return; }
      if (code !== 0) { reject(failure(`native ${options.provider} routing exited unsuccessfully. Check native sign-in, model access, and CLI compatibility.`)); return; }
      readLine(stdout);
      if (error) { reject(error); return; }
      if (options.provider === 'claude') {
        if (!completed || !structuredOutput) reject(failure('Claude Code did not complete a structured decision.'));
        else resolve(structuredOutput);
        return;
      }
      if (!completed || !finalText) { reject(failure('Codex did not complete a structured decision.')); return; }
      try { const value: unknown = JSON.parse(finalText); if (!record(value)) throw new Error(); resolve(value); }
      catch { reject(failure('Codex returned malformed structured output.')); }
    });
    if (options.signal.aborted) abort();
    if (!error) child.stdin.end(stdin);
  });
}
