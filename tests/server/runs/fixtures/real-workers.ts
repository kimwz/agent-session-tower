import { spawn } from 'node:child_process';
import { copyFileSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer as createWebServer } from 'node:http';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { acquireStateLock } from '../../../../server/instance/state-lock.js';
import { DurableRunManager } from '../../../../server/runs/durable-runner.js';
import { runnerPaths } from '../../../../server/runs/runner-protocol.js';
import type { HttpMcpServer } from '../../../../server/runs/session-mcp.js';
import { todoToolsKey } from '../../../../server/todo/agent-mcp.js';
import type { Run } from '../../../../shared/types.js';
import { endTurnHost } from '../../../helpers/turn-host.js';
import { until } from '../../../helpers/until.js';
import { completes, says as completed, START, TURN } from './hosted-codex.js';
import { init, OWNER, taken, World, type FakeClaude, type Frame } from './hosted-worker.js';

/** Only bounds a broken test: real processes start slowly on a computer that runs many of these at once. */
const PATIENCE_MS = 90_000;
/** The web starts its worker with this process's own options, without those of the test runner. */
process.execArgv.splice(0, Infinity, '--import', 'tsx');

/** One worker process (worker-process.mjs), which waits for the test before it starts. */
export class RealWorker {
  pid = 0;
  gone = false;
  /** What it reported. */
  said = '';
  constructor(private readonly socket: Socket) {
    socket.on('error', () => {}).on('close', () => { this.gone = true; });
    createInterface({ input: socket }).on('error', () => {}).on('line', text => {
      const { pid, said } = JSON.parse(text);
      if (pid) this.pid = pid; else this.said += said;
    });
  }
  start(): void { this.socket.write('start\n'); }
  /** It ends without having started anything. */
  refuse(): void { this.socket.write('no\n'); }
  async kill(): Promise<void> { if (!this.gone) process.kill(this.pid, 'SIGKILL'); await until(() => this.gone); }
}

/**
 * Real execution workers and a real turn host with made-up providers, and the web's end of them in this process. The
 * Claude conversations named are there from before.
 */
export class RealWorkers {
  readonly workers: RealWorker[] = [];
  /** What the web showed of each run once it had started, one after the other: its status, what it asks the owner, and whether text that was there is missing. */
  readonly shown = new Map<string, string[]>();
  /** What the turns asked of the todos, which the web answers. */
  readonly todos: unknown[] = [];
  readonly web: DurableRunManager;
  private constructor(readonly world: World, spawnWorker: (command: { execPath: string; args: string[] }) => void) {
    this.web = new DurableRunManager({ stateDir: world.stateDir, workerEntry: fileURLToPath(new URL('./worker-process.mjs', import.meta.url)), spawn: spawnWorker, pollMs: 10, successorTimeoutMs: PATIENCE_MS, startupTimeoutMs: PATIENCE_MS, resendMs: PATIENCE_MS });
    const written = new Map<string, number>();
    this.web.on('change', () => {
      for (const { id, status, approvals = [], output } of this.web.list()) {
        // Until then its text says what it waits for.
        if (status === 'queued' && !this.shown.has(id)) continue;
        const missing = output.length < (written.get(id) ?? 0), now = [status, ...approvals.map(approval => approval.id), ...(missing ? ['text is missing'] : [])].join(' '), before = this.shown.get(id) ?? [];
        if (!missing) written.set(id, output.length);
        if (before.at(-1) !== now) this.shown.set(id, [...before, now]);
      }
    });
  }

  static async open(t: TestContext, conversations: readonly string[] = []): Promise<RealWorkers> {
    // Registered before the world's own end, which removes the folders all this uses.
    const ends: (() => unknown)[] = [];
    t.after(async () => { for (const end of ends.reverse()) await end(); });
    const world = await World.open(t, { host: false }), { stateDir, session: { cwd: directory } } = world;
    const home = join(directory, 'home'), transcripts = join(home, '.claude', 'projects', 'fixture'), door = join(directory, 'workers.sock');
    await mkdir(transcripts, { recursive: true });
    await mkdir(join(directory, 'tmp'));
    for (const native of conversations) {
      const said = { sessionId: native, cwd: directory, timestamp: new Date().toISOString(), isSidechain: false, version: '2.1.322' };
      await writeFile(join(transcripts, `${native}.jsonl`), [{ ...said, type: 'user', uuid: `${native}-1`, parentUuid: null, message: { role: 'user', content: 'Hello' } },
        { ...said, type: 'assistant', uuid: `${native}-2`, parentUuid: `${native}-1`, message: { role: 'assistant', model: 'claude-fixture-1', content: [{ type: 'text', text: 'Hi.' }], stop_reason: 'end_turn' } }].map(line => `${JSON.stringify(line)}\n`).join(''));
    }
    copyFileSync(world.executable, join(directory, 'codex'));
    // Nothing of this computer's own programs, homes or updates.
    const env = { ...world.env, FIXTURE_WORKERS: door, PATH: `${directory}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, '.codex'), TMPDIR: join(directory, 'tmp'), TOWER_AUTO_UPDATE: 'off' };
    const all = new RealWorkers(world, ({ execPath, args }) => { spawn(execPath, args, { detached: true, stdio: 'ignore', env }).unref(); });
    ends.push(async () => {
      await Promise.all(all.workers.map(worker => worker.kill()));
      await endTurnHost(stateDir);
    });

    const workers = createServer(connection => { all.workers.push(new RealWorker(connection)); });
    ends.push(() => workers.close());
    await new Promise<void>(resolve => workers.listen(door, resolve));
    let key = '';
    const todos = createWebServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      if (req.headers.authorization === key) all.todos.push(JSON.parse(body));
      res.writeHead(req.headers.authorization === key ? 200 : 403, { 'content-type': 'application/json' }).end(JSON.stringify({ result: { added: all.todos.length } }));
    });
    ends.push(() => todos.close());
    await new Promise<void>(resolve => todos.listen(0, '127.0.0.1', resolve));
    ends.push(await acquireStateLock(stateDir, (todos.address() as AddressInfo).port));
    key = `TodoKey ${await todoToolsKey(stateDir)}`;

    ends.push(() => all.web.close());
    const started = all.web.start();
    (await all.worker(1)).start();
    await started;
    await all.sees(web => conversations.every(native => web.getSession(`claude:${native}`)));
    return all;
  }

  /** The `n`th worker process there was; it starts nothing yet. */
  worker(n: number): Promise<RealWorker> { return until(() => this.workers[n - 1]?.pid ? this.workers[n - 1] : undefined, PATIENCE_MS); }
  /** Waits for what the web shows, or for anything else, as long as it takes here. */
  sees<T>(read: (web: DurableRunManager) => T | undefined | false | Promise<T | undefined | false>): Promise<T> { return until(() => read(this.web), PATIENCE_MS); }
  run(id: string): Run { return this.web.list().find(run => run.id === id)!; }
  /** Asked again while the worker there is still starting, which it says. */
  once<T>(ask: () => Promise<T>): Promise<T> { return this.sees(() => ask().catch((error: { disposition?: string }) => { if (error.disposition !== 'not-admitted') throw error; return undefined; })) as Promise<T>; }
  ended(id: string): Promise<Run> { return this.sees(() => ['completed', 'error', 'cancelled'].includes(this.run(id)?.status) && this.run(id)); }
  get runtime(): Promise<string> { return runnerPaths(this.world.stateDir).then(({ runtime }) => runtime); }

  /** The Claude processes of a conversation. */
  claudes(native: string): FakeClaude[] { return this.world.claudes.filter(({ args }) => args.includes(native)); }
  /** A run's turn in the `n`th process of its conversation: the request is there, and Claude works on it. */
  async working(native: string, prompt = 'Do the work', n = 1): Promise<{ run: Run; claude: FakeClaude }> {
    const run = await this.web.enqueue(`claude:${native}`, prompt, {}, OWNER), claude = await this.takes(native, n, prompt);
    await this.sees(() => this.run(run.id).status === 'running');
    return { run, claude };
  }
  async takes(native: string, n: number, prompt: string): Promise<FakeClaude> {
    const claude = await until(() => this.claudes(native)[n - 1], PATIENCE_MS);
    await claude.open();
    claude.say(init, taken(`${native}-prompt-${n}`, prompt));
    return claude;
  }
  /** The first turn of a new Codex conversation. */
  async codex(thread: string, folder = '.'): Promise<{ run: Run; codex: CodexTurn }> {
    const cwd = join(this.world.session.cwd, folder), n = this.world.claudes.filter(isTurn).length + 1;
    await mkdir(cwd, { recursive: true });
    const { run } = await this.web.create({ provider: 'codex', cwd, prompt: 'Do the work' }, OWNER);
    return { run, codex: await CodexTurn.take(this, n, thread) };
  }
  /** A message put into the run's turn. */
  async insert(native: string, target: Run, prompt: string): Promise<Run> {
    const { id } = await this.web.enqueue(`claude:${native}`, prompt, {}, OWNER);
    return this.web.steer(id, { targetRunId: target.id });
  }
}

const opens = (line: Record<string, any>) => /^thread\/(start|resume)$/.test(line.method);
/** Codex is also started for other questions, which nobody answers here. */
const isTurn = ({ lines }: FakeClaude) => lines.some(opens);
/** The turn host takes nothing that is started in a folder of this name (see worker-process.mjs): that runs in its worker, and ends with it. */
export const NO_HOST = 'no-host';
/** One Codex turn, as its process has it. */
export class CodexTurn {
  private constructor(readonly process: FakeClaude, private readonly thread: string, readonly tools: Record<string, HttpMcpServer>) {}
  /** The `n`th turn there was, up to where Codex works on it. */
  static async take(all: RealWorkers, n: number, thread: string): Promise<CodexTurn> {
    const codex = await until(() => all.world.claudes.filter(isTurn)[n - 1], PATIENCE_MS), { id, params } = await codex.got(opens);
    answer(codex, id, { thread: { id: thread, status: { type: 'idle' } }, approvalsReviewer: params.approvalsReviewer });
    answer(codex, (await codex.got(line => line.method === 'turn/start')).id, { turn: { id: TURN, status: 'inProgress', startedAt: START, items: [] } });
    return new CodexTurn(codex, thread, Object.fromEntries(Object.entries<{ url: string; http_headers: Record<string, string> }>(params.config.mcp_servers).map(([name, { url, http_headers: headers }]) => [name, { url, headers }])));
  }
  /** What hosted-codex.ts has Codex say, in this conversation. */
  say(...frames: Frame[]): void { this.process.do({ out: frames.map(({ params, ...frame }) => `${JSON.stringify({ ...frame, params: { ...params as Frame, threadId: this.thread } })}\n`).join('') }); }
  /** It is told something while it works. */
  async told(): Promise<string> {
    const { id, params } = await this.process.got(line => line.method === 'turn/steer');
    answer(this.process, id, { turnId: TURN });
    return params.input[0].text;
  }
  async finish(text: string): Promise<void> {
    this.say(completed('last', text), completes());
    // Tower ends the process then.
    await until(() => this.process.gone, PATIENCE_MS);
  }
}
const answer = (codex: FakeClaude, id: unknown, result: object) => codex.do({ out: `${JSON.stringify({ id, result })}\n` });

/** Tower's tools as the turn's process reaches them. */
export function toolsOf(claude: FakeClaude): Record<string, HttpMcpServer> {
  return (JSON.parse(readFileSync(claude.args[claude.args.indexOf('--mcp-config') + 1]!, 'utf8')) as { mcpServers: Record<string, HttpMcpServer> }).mcpServers;
}
