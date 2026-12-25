import { execFileSync, spawn } from 'node:child_process';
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
import { until } from '../../../helpers/until.js';
import { init, OWNER, taken, World, type FakeClaude } from './hosted-worker.js';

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
      // The turn host outlives the workers.
      let hosts = '';
      try { hosts = execFileSync('pgrep', ['-f', `turn-host ${stateDir}`], { encoding: 'utf8' }); } catch { /* none is there */ }
      for (const pid of hosts.trim().split('\n').filter(Boolean)) process.kill(Number(pid), 'SIGKILL');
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
  /** A message put into the run's turn. */
  async insert(native: string, target: Run, prompt: string): Promise<Run> {
    const { id } = await this.web.enqueue(`claude:${native}`, prompt, {}, OWNER);
    return this.web.steer(id, { targetRunId: target.id });
  }
}

const CODEX_THREAD = '60000000-0000-4000-8000-000000000001';
/** The `n`th turn of the one Codex conversation, up to where Codex works on it. */
export class CodexTurn {
  private constructor(private readonly server: FakeClaude, readonly prompt: string) {}
  static async take(all: RealWorkers, n = 1): Promise<CodexTurn> {
    const opens = (line: Record<string, any>) => /^thread\/(start|resume)$/.test(line.method);
    // Codex is also started for other questions, which nobody answers here.
    const server = await until(() => all.world.claudes.filter(({ lines }) => lines.some(opens))[n - 1], PATIENCE_MS);
    const opened = await server.got(opens);
    answer(server, opened, { thread: { id: CODEX_THREAD, status: { type: 'idle' } }, approvalsReviewer: opened.params.approvalsReviewer });
    const started = await server.got(line => line.method === 'turn/start');
    answer(server, started, { turn: { id: 'turn', status: 'inProgress' } });
    return new CodexTurn(server, started.params.input[0].text);
  }
  /** It is told something while it works. */
  async told(): Promise<string> {
    const steered = await this.server.got(line => line.method === 'turn/steer');
    answer(this.server, steered, { turnId: 'turn' });
    return steered.params.input[0].text;
  }
  async finish(text: string): Promise<void> {
    for (const [method, value] of [['item/completed', { turnId: 'turn', item: { type: 'agentMessage', id: 'message', text } }], ['turn/completed', { turn: { id: 'turn', status: 'completed' } }]] as const)
      this.server.do({ out: `${JSON.stringify({ method, params: { threadId: CODEX_THREAD, ...value } })}\n` });
    // Tower ends the process then.
    await until(() => this.server.gone, PATIENCE_MS);
  }
}
const answer = (server: FakeClaude, { id }: Record<string, any>, result: object) => server.do({ out: `${JSON.stringify({ id, result })}\n` });

/** Tower's tools as the turn's process reaches them. */
export function toolsOf(claude: FakeClaude): Record<string, HttpMcpServer> {
  return (JSON.parse(readFileSync(claude.args[claude.args.indexOf('--mcp-config') + 1]!, 'utf8')) as { mcpServers: Record<string, HttpMcpServer> }).mcpServers;
}
