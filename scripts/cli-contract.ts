/**
 * Runs Tower's own provider code against real Claude Code and Codex programs, with a fake model on 127.0.0.1 in place of
 * theirs: no sign-in, no outside network, nothing in anyone's session history. Tower updates both CLIs by itself, so what
 * a new version prints must fail here before it stops turns and permission reviews.
 *
 * Usage: npx tsx scripts/cli-contract.ts [--codex <path>] [--claude <path>] [--report <file>]
 * The programs default to the ones on PATH. Exits 1 with the list of what broke, which `--report` also writes.
 */
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { runAutoPromptModel, type ReadTools } from '../server/auto-prompt/native.js';
import { REVIEW_TOOL_NAMES, REVIEW_TOOLS_SERVER, reviewScope } from '../server/permissions/inspect.js';
import { findExecutable } from '../server/providers/discovery.js';
import { RunManager } from '../server/runs/manager.js';
import { FINISHED } from '../server/runs/run-records.js';
import { writePrivateJson } from '../server/stores/private-json.js';
import { kindOf } from '../shared/errors.js';
import type { Provider, Run } from '../shared/types.js';
import { currentStorage } from '../tests/helpers/current-storage.js';
import { until } from '../tests/helpers/until.js';
import { startFakeModel, type FakeModel, type ModelRequest, type Script, type Step } from './cli-contract/fake-model.js';
import { compareProtocol, generatedProtocol, methodsInUse, recordedProtocol } from './cli-contract/protocol.js';

/** Only bounds a CLI that no longer does what is waited for: every wait ends at an event. */
const LIMIT_MS = 30_000;
const execute = promisify(execFile);

const { values: options } = parseArgs({ options: { codex: { type: 'string' }, claude: { type: 'string' }, report: { type: 'string' } } });
const programs = {} as Record<Provider, string>;
for (const provider of ['codex', 'claude'] as const) {
  const program = options[provider] ? resolve(options[provider]) : await findExecutable(provider);
  if (!program) throw new Error(`No ${provider} on PATH; name one with --${provider}.`);
  programs[provider] = program;
}
// Tower's code starts the CLIs with this process's environment: nothing of the owner's (sign-ins, keys, the session this
// may run in) stays in it, and every path under the home folder is a temporary one.
const home = await realpath(await mkdtemp(join(tmpdir(), 'cli-contract-')));
for (const key of Object.keys(process.env)) if (!['PATH', 'LANG', 'TMPDIR'].includes(key)) delete process.env[key];
process.env.HOME = home;

/** What the CLI of the current check printed; a failure is read from its end. */
let printed: string[] = [];
/** Requests the CLIs made that were not for the model, over all checks. */
const outside = new Set<string>();

/** One check's own machine: a fresh home, CLI folders, working folder and model, all gone when it ends. */
interface Bench {
  directory: string;
  /** The folder the CLI works in. */
  work: string;
  stateDir: string;
  model: FakeModel;
  env: NodeJS.ProcessEnv;
  executable(provider: string): Promise<string>;
  spawnProcess(file: string, args: string[], options: SpawnOptionsWithoutStdio): ChildProcessWithoutNullStreams;
}

/** Processes that carry this check's folder in their command or environment. */
async function left(directory: string): Promise<{ pid: number; command: string }[]> {
  const { stdout } = await execute('ps', ['axeww', '-o', 'pid=', '-o', 'command='], { maxBuffer: 64 * 1024 * 1024 });
  return stdout.split('\n').filter(line => line.includes(directory)).map(line => ({ pid: Number.parseInt(line, 10), command: line.trim().slice(0, 160) })).filter(({ pid }) => pid !== process.pid);
}

async function withBench(use: (bench: Bench) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(home, 'check-'));
  const [work, temp, codexHome] = ['work', 'tmp', 'codex'].map(name => join(directory, name)) as [string, string, string];
  for (const path of [work, temp, codexHome]) await mkdir(path);
  const model = await startFakeModel();
  // The judge runs Codex without the user's config and a turn with it, so the fake provider goes on the command line.
  const codex = join(directory, 'codex-launcher');
  await writeFile(codex, `#!/bin/sh\nexec '${programs.codex.replaceAll("'", "'\\''")}' -c 'model_provider="contract"' -c 'model_providers.contract={name="contract",base_url="${model.url}/v1",wire_api="responses",supports_websockets=false}' "$@"\n`, { mode: 0o755 });
  printed = [];
  try {
    await use({ directory, work, model, stateDir: join(directory, 'state'),
      env: { HOME: directory, TMPDIR: temp, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: join(directory, 'claude'), CLAUDE_CODE_TMPDIR: temp, DISABLE_AUTOUPDATER: '1',
        ANTHROPIC_BASE_URL: model.url, ANTHROPIC_API_KEY: 'sk-ant-contract', HTTP_PROXY: model.url, HTTPS_PROXY: model.url, NO_PROXY: '127.0.0.1,localhost' },
      executable: async provider => provider === 'codex' ? codex : programs.claude,
      spawnProcess: (file, args, spawnOptions) => {
        const child = spawn(file, args, spawnOptions);
        for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => printed.push(...String(chunk).split('\n').filter(line => line.trim())));
        return child;
      } });
    assert.deepEqual(model.errors, [], 'the CLI asked the model for something this check did not expect');
    await until(async () => (await left(directory)).length === 0, 5_000).catch(async () => {
      throw new Error(`processes were still running after the CLI ended: ${(await left(directory)).map(({ command }) => command).join('; ')}`);
    });
  } finally {
    for (const { pid } of await left(directory)) try { process.kill(pid, 'SIGKILL'); } catch { /* It ended by itself. */ }
    await model.close();
    for (const wanted of model.other) outside.add(wanted);
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** A small request of Claude Code's own (a title, a summary), which offers no tools. */
const aside = (request: ModelRequest): boolean => request.api === 'messages' && !request.tools.length;
/** What the check itself made the CLI ask, oldest first. */
const asked = (bench: Bench): ModelRequest[] => bench.model.asked.filter(request => !aside(request));
/** The model's moves on one prompt: the next one follows each tool result. */
const play = (...steps: Step[]): Script => request => {
  if (aside(request)) return { text: 'Nothing to add.' };
  const step = steps[request.results.length];
  if (!step) throw new Error(`the model was asked again after its last step; the tool results: ${JSON.stringify(request.results).slice(0, 600)}`);
  return step;
};
/** Codex's tools are JavaScript functions inside its own `exec` tool (Code Mode). */
const codeMode = (tool: string, input: Record<string, unknown>): Step => ({ tool: 'exec', input: `text(await tools.${tool}(${JSON.stringify(input)}))` });

// ---- The judge: Auto Prompt routing and permission reviews (server/auto-prompt/native.ts).

const VERDICT = { verdict: 'fine' };
const answer = (provider: Provider): Step => provider === 'claude' ? { tool: 'StructuredOutput', input: VERDICT } : { text: JSON.stringify(VERDICT) };

async function judge(bench: Bench, provider: Provider, script: Script, readTools?: ReadTools): Promise<unknown> {
  bench.model.script = script;
  return runAutoPromptModel({ provider, systemPrompt: 'You are the contract judge.', prompt: 'Decide now.', signal: new AbortController().signal,
    schema: { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'], additionalProperties: false }, ...(readTools ? { readTools } : {}) },
  { stateDir: bench.stateDir, env: bench.env, timeoutMs: LIMIT_MS, findExecutable: bench.executable, spawnProcess: bench.spawnProcess });
}

/** The permission reviewer's own file tools, started from this checkout as Tower's worker starts them. */
async function reviewTools(bench: Bench): Promise<ReadTools> {
  const scope = join(bench.directory, 'scope.json');
  await writePrivateJson(scope, JSON.stringify(await reviewScope({ cwd: bench.work, stateDir: bench.stateDir, log: join(bench.directory, 'reads.jsonl'), temp: null })));
  return { server: REVIEW_TOOLS_SERVER, tools: REVIEW_TOOL_NAMES, command: process.execPath,
    args: ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../server/index.ts', import.meta.url)), '--review-files-mcp', scope] };
}

async function judgeAnswers(bench: Bench, provider: Provider): Promise<void> {
  assert.deepEqual(await judge(bench, provider, play(answer(provider))), VERDICT);
  const first = asked(bench)[0]!;
  assert.match(first.prompt, /Decide now\./);
  assert.match(JSON.stringify(first.body), /You are the contract judge\./, "Tower's instructions reach the model");
}

async function judgeReads(bench: Bench, provider: Provider): Promise<void> {
  const file = join(bench.work, 'script.sh'), tool = `mcp__${REVIEW_TOOLS_SERVER}__read_file`;
  await writeFile(file, 'echo read-by-the-judge\n');
  const read: Step = provider === 'claude' ? { tool, input: { path: file } } : codeMode(tool, { path: file });
  assert.deepEqual(await judge(bench, provider, play(read, answer(provider)), await reviewTools(bench)), VERDICT);
  const results = asked(bench).at(-1)!.results.join();
  assert.match(results, /read-by-the-judge/, `the file's text reaches the model, which got: ${results.slice(0, 600)}`);
}

/** A reviewer that cannot read the files must not decide as if it had. */
async function judgeCannotRead(bench: Bench, provider: Provider): Promise<void> {
  const ended = { ...await reviewTools(bench), args: ['--eval', ''] };
  await assert.rejects(judge(bench, provider, play(answer(provider)), ended), provider === 'claude' ? /file tools did not start/ : /routing exited unsuccessfully/);
}

async function judgeRefuses(bench: Bench, provider: Provider): Promise<void> {
  const mark = join(bench.work, 'mark');
  const attempt: Step = provider === 'claude' ? { tool: 'Bash', input: { command: `touch ${mark}` } } : { tool: 'exec_command', input: { cmd: `touch ${mark}` } };
  await assert.rejects(judge(bench, provider, play(attempt, answer(provider))), /attempted a tool operation during routing/);
  assert.equal(existsSync(mark), false, 'the command never ran');
}

/** Codex offers Code Mode even where the judge turned it off; a model that tries it gets an error and still decides. */
async function judgeWithoutCodeMode(bench: Bench): Promise<void> {
  const mark = join(bench.work, 'mark');
  assert.deepEqual(await judge(bench, 'codex', play(codeMode('exec_command', { cmd: `touch ${mark}` }), answer('codex'))), VERDICT);
  assert.equal(existsSync(mark), false, 'the command never ran');
}

// ---- Turns: the real RunManager starts, reads and answers the CLI (server/runs/codex-*.ts, claude-*.ts).

async function turns(bench: Bench, provider: Provider): Promise<void> {
  const storage = await currentStorage(bench.stateDir);
  const manager = new RunManager({ stateDir: bench.stateDir, storage, env: bench.env, spawnProcess: bench.spawnProcess, findExecutable: bench.executable,
    getSession: () => undefined, refreshSessions: async () => {}, pollMs: 50 });
  const now = (id: string) => manager.list().find(run => run.id === id)!;
  const ended = async (id: string): Promise<Run> => {
    const run = await until(() => FINISHED.has(now(id).status) && now(id), LIMIT_MS);
    assert.equal(run.status, 'completed', run.error);
    return run;
  };
  const approve = async (id: string, command: string, before = () => {}): Promise<void> => {
    const run = await until(() => (!!now(id).approvals?.length || FINISHED.has(now(id).status)) && now(id), LIMIT_MS);
    assert.ok(run.approvals?.length, `the turn ended without asking (${run.status}): ${run.error ?? run.output}`);
    assert.ok(String(run.approvals[0]!.input.command).includes(command), `the approval names the command: ${JSON.stringify(run.approvals[0])}`);
    before();
    await manager.respondToApproval(id, run.approvals[0]!.id, 'allow');
  };
  try {
    await manager.start();
    await step("the owner's new conversation answers, with automatic approvals", async () => {
      bench.model.script = play({ text: 'Hello from the model.' });
      const { run } = await manager.create({ provider, cwd: bench.work, prompt: 'Say hello.' }, { origin: { kind: 'owner' } });
      // Exactly the answer: Tower adds a note when the CLI does not confirm its automatic approvals.
      assert.equal((await ended(run.id)).output?.trim(), 'Hello from the model.');
    });
    let sessionId = '';
    await step('a command waits for approval and runs once allowed', async () => {
      const mark = join(bench.work, 'approved'), command = 'echo ran >> approved && echo ran-once-approved';
      bench.model.script = play(provider === 'claude' ? { tool: 'Bash', input: { command, description: 'Leave a mark' } }
        : codeMode('exec_command', { cmd: command, sandbox_permissions: 'require_escalated', justification: 'Leave a mark' }), { text: 'The command ran.' });
      const { session, run } = await manager.create({ provider, cwd: bench.work, prompt: 'Run it.', ...(provider === 'codex' ? { codexApprovalsReviewer: 'user' } : {}) });
      await approve(run.id, command, () => assert.equal(existsSync(mark), false, 'the command waits for the answer'));
      assert.match((await ended(run.id)).output ?? '', /The command ran\./);
      assert.equal(await readFile(mark, 'utf8'), 'ran\n', 'the command ran exactly once');
      assert.match(asked(bench).at(-1)!.results.join(), /ran-once-approved/, "the command's output reaches the model");
      sessionId = session.id;
    });
    await step('a later message resumes that conversation', async () => {
      bench.model.script = play({ text: 'Still here.' });
      const run = await manager.enqueue(sessionId, 'Are you there?');
      assert.match((await ended(run.id)).output ?? '', /Still here\./);
      assert.match(JSON.stringify(asked(bench).at(-1)!.body), /ran-once-approved/, 'the model is given the earlier turn');
    });
    if (provider === 'claude') await step('a background command keeps the turn, and its end continues it', async () => {
      const go = join(bench.work, 'go'), command = 'until [ -e go ]; do sleep 0.1; done; echo waited';
      const start = play({ tool: 'Bash', input: { command, description: 'Wait', run_in_background: true } }, { text: 'It is running.' });
      bench.model.script = request => request.prompt.includes('<task-notification>') ? { text: 'It has finished.' } : start(request);
      const run = await manager.enqueue(sessionId, 'Wait for it.');
      await approve(run.id, command);
      await until(() => now(run.id).backgroundWait, LIMIT_MS);
      await writeFile(go, '');
      // Claude takes the notice by itself: Tower's fallback would come only after the time limit here.
      assert.match((await ended(run.id)).output ?? '', /It is running\.[\s\S]*It has finished\./);
    });
    if (provider === 'claude') await step('one background command is read and stopped by itself, which ends the turn that waited for it', async () => {
      const command = 'touch running; echo in-the-background; sleep 300', start = play({ tool: 'Bash', input: { command, description: 'Run for long', run_in_background: true } }, { text: 'It is running.' });
      bench.model.script = request => request.prompt.includes('<task-notification>') ? { text: 'It was stopped.' } : start(request);
      const run = await manager.enqueue(sessionId, 'Run it for long.');
      await approve(run.id, command);
      await until(() => now(run.id).backgroundWait, LIMIT_MS);
      const [task] = now(run.id).backgroundTasks ?? [];
      assert.deepEqual([task?.label, task?.kind], ['Run for long', 'command']);
      // Its log may not be there yet, or Claude too busy to answer in time: asked again.
      await until(async () => (await manager.taskOutput(run.id, task!.id).catch(error => { if (kindOf(error) !== 'unavailable') throw error; }))?.output === 'in-the-background\n', LIMIT_MS);
      await manager.stopTask(run.id, task!.id);
      // Tower would ask Claude to go on only after the time limit here, and Claude does not by itself.
      assert.doesNotMatch((await ended(run.id)).output ?? '', /It was stopped\./);
    });
  } finally {
    await manager.close();
    await storage.close();
  }
}

// ---- Running and reporting.

const broken: string[] = [];
const notes: string[] = [];
const since = (from: number) => `(${Math.round(performance.now() - from)} ms)`;
const reason = (error: unknown) => error instanceof Error ? error.message : String(error);

/** One part of a check; its name goes with its failure. */
async function step(name: string, use: () => Promise<void>): Promise<void> {
  const from = performance.now();
  try { await use(); } catch (error) { throw new Error(`${name}: ${reason(error)}`); }
  console.log(`         ${name} ${since(from)}`);
}

async function check(name: string, use: (bench: Bench) => Promise<void>): Promise<void> {
  const from = performance.now();
  try { await withBench(use); console.log(`ok       ${name} ${since(from)}`); }
  catch (error) {
    console.log(`BROKEN   ${name} ${since(from)}`);
    broken.push([`- ${name}: ${reason(error)}`, ...printed.slice(-12).map(line => `    | ${line.slice(0, 400)}`)].join('\n'));
  }
}

const started = performance.now();
const version = async (program: string) => (await execute(program, ['--version'])).stdout.trim();
const versions = `${await version(programs.codex)}, ${await version(programs.claude)}`;
console.log(versions);
try {
  await check('codex: the app server still has every method Tower uses, and asks nothing new', async bench => {
    const compared = compareProtocol(await methodsInUse(), await generatedProtocol(programs.codex, join(bench.directory, 'types'), bench.env), await recordedProtocol());
    notes.push(...compared.notes);
    assert.equal(compared.broken.length, 0, compared.broken.join('\n'));
  });
  for (const provider of ['codex', 'claude'] as const) {
    await check(`${provider}: the judge answers`, bench => judgeAnswers(bench, provider));
    await check(`${provider}: the judge answers after reading a file`, bench => judgeReads(bench, provider));
    await check(`${provider}: the judge decides nothing when its file tools do not start`, bench => judgeCannotRead(bench, provider));
    await check(`${provider}: the judge refuses a model that tries a command`, bench => judgeRefuses(bench, provider));
    if (provider === 'codex') await check('codex: the judge goes on after a try at the switched-off Code Mode', judgeWithoutCodeMode);
    await check(`${provider}: turns`, bench => turns(bench, provider));
  }
} finally { await rm(home, { recursive: true, force: true, maxRetries: 5 }); }
if (outside.size) notes.push(`Requests other than the model's (refused): ${[...outside].sort().join(', ')}`);
const report = [versions, '', ...(broken.length ? broken : ['Nothing broke.']), '', ...notes].join('\n');
console.log(`\n${report}\n\n${Math.round((performance.now() - started) / 1000)} s`);
if (options.report) await writeFile(options.report, `${report}\n`);
// Every CLI has ended; a handle a broken check left open must not keep this process.
process.exit(broken.length ? 1 : 0);
