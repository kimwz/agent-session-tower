import { chmodSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { TurnHostClient } from '../../../../server/turns/client.js';
import { startTurnHost, type HeldProcess, type StepRequest } from '../../../../server/turns/host.js';
import { canonical } from '../../../../server/runs/storage-codec.js';
import type { JournalEntry } from '../../../../server/turns/journal.js';
import type { Run, Session } from '../../../../shared/types.js';
import { removeTemporaryFixture, temporaryFixture } from '../../../helpers/temporary.js';
import { until } from '../../../helpers/until.js';
import { OpenRunManager as RunManager } from '../sql-fixture.js';
import { MemoryStorage } from './memory-storage.js';

export type Frame = Record<string, unknown>;
export const NATIVE = '50000000-0000-4000-8000-000000000001', SESSION = `claude:${NATIVE}`;
export const OWNER = { origin: { kind: 'owner' as const } };
export const FINISHED = new Set(['completed', 'error', 'cancelled']);
const never = new Promise<never>(() => {});

// What Claude writes, as far as these tests need it.
export const init: Frame = { type: 'system', subtype: 'init', permissionMode: 'auto' };
/** Claude replays each message it takes. */
export const taken = (uuid: string, text = 'Do the work'): Frame => ({ type: 'user', isReplay: true, uuid, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text }] } });
export const says = (text: string): Frame => ({ type: 'assistant', parent_tool_use_id: null, message: { model: 'claude-fixture-1', content: [{ type: 'text', text }] } });
export const result = (extra: Frame = {}): Frame => ({ type: 'result', subtype: 'success', is_error: false, result: '', ...extra });
export const asks = (id: string): Frame => ({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'git push' }, tool_use_id: `call-${id}` } });
/** A subagent it waits for, and a development server, which it does not. */
export const agent = (task: string): Frame => ({ type: 'system', subtype: 'task_started', task_id: task, task_type: 'local_agent', description: 'Review' });
export const devServer: Frame[] = [{ type: 'assistant', parent_tool_use_id: null, message: { model: 'claude-fixture-1', content: [{ type: 'tool_use', id: 'call-server', name: 'Bash', input: { command: 'npm run dev', run_in_background: true } }] } },
  { type: 'system', subtype: 'task_started', task_id: 'server', task_type: 'local_bash', tool_use_id: 'call-server', description: 'npm run dev' }];
export const taskEnded = (task: string): Frame[] => [{ type: 'system', subtype: 'task_notification', task_id: task, status: 'completed', summary: `${task} is over`, output_file: `/tmp/${task}.out` },
  taken(`notice-${task}`, `<task-notification>\n<task-id>${task}</task-id>\n<status>completed</status>\n</task-notification>`)];

/** One process of the made-up Claude (claude-process.mjs), as the test sees and drives it. */
export class FakeClaude {
  pid = 0; args: string[] = [];
  /** Each line Tower wrote to it. */
  readonly lines: Record<string, any>[] = [];
  readonly told: Record<string, any>[] = [];
  gone = false;
  /** How many lines the test had it write. */
  said = 0;
  constructor(private readonly socket: Socket) {
    socket.on('error', () => {}).on('close', () => { this.gone = true; });
    createInterface({ input: socket }).on('error', () => {}).on('line', text => {
      const said = JSON.parse(text);
      if (said.pid) { this.pid = said.pid; this.args = said.args; } else if (said.line) this.lines.push(said.line); else this.told.push(said);
      if (said.line?.method === 'initialize') this.greet(said.line.id);
    });
  }
  /** Started as Codex, it is asked this first by whoever wants something of it. */
  protected greet(id: unknown): void { this.do({ out: `${JSON.stringify({ id, result: {} })}\n` }); }
  do(what: { out?: string; exit?: number; stubborn?: true; busy?: true; deaf?: true; server?: true }): void { this.said += (what.out ?? '').split('\n').length - 1; this.socket.write(`${JSON.stringify(what)}\n`); }
  /** Lines it writes at once; every frame gets the ID of the conversation it was started for. */
  say(...frames: Frame[]): void { this.do({ out: frames.map(frame => `${JSON.stringify({ session_id: this.args[this.args.indexOf('--resume') + 1], ...frame })}\n`).join('') }); }
  exit(code = 0): void { this.do({ exit: code }); }
  has(what: string): Promise<Record<string, any>> { return this.hears(() => this.told.find(said => what in said)); }
  got(is: (line: Record<string, any>) => unknown): Promise<Record<string, any>> { return this.hears(() => this.lines.find(is)); }
  private hears<T>(look: () => T | undefined): Promise<T> { return until(() => { const found = look(); if (!found && this.gone) throw new Error('This Claude has ended.'); return found; }, 60_000); }
  request(subtype: string): Promise<Record<string, any>> { return this.got(line => line.request?.subtype === subtype); }
  /** Answers the first request, and waits for the prompt. */
  async open(): Promise<void> {
    this.say({ type: 'control_response', response: { subtype: 'success', request_id: (await this.request('initialize')).request_id, response: {} } });
    await this.got(line => line.type === 'user');
  }
  /** Of the messages Tower wrote, the text of each. */
  messages(): string[] { return this.lines.filter(line => line.type === 'user').map(line => line.message.content[0].text); }
  close(): void { this.socket.destroy(); }
}

/** After which entry of the journal a worker dies: with all that came of it, or before anything of that was saved. */
export interface Cut { after: number; saved: boolean }

/** The worker's client, which knows how far its worker has come and can end it at an entry. */
class WatchedClient extends TurnHostClient {
  /** The last entry of each process that was handled. */
  readonly handled = new Map<string, number>();
  /** How many lines of each process were read. */
  readonly heard = new Map<string, number>();
  worker!: Worker;
  override async *read(id: string, from = 0): AsyncGenerator<JournalEntry> {
    for await (const entry of super.read(id, from)) {
      this.nears(entry.n);
      if ('out' in entry) this.heard.set(id, (this.heard.get(id) ?? 0) + 1);
      // The last entry ends the reading.
      try { yield entry; }
      finally {
        this.handled.set(id, entry.n);
        if (entry.n === this.worker.cut?.after) await this.worker.cutOff();
      }
    }
  }
  // The run of a process that never got its request has another one under the same ID, with a journal of its own.
  override start(...args: Parameters<TurnHostClient['start']>): ReturnType<TurnHostClient['start']> { this.handled.delete(args[0]); this.heard.delete(args[0]); return super.start(...args); }
  override record(id: string, step: StepRequest): Promise<void> {
    // Nobody reads what follows in the journal of a process that is let go of.
    if (!step.key.startsWith('let-go')) this.nears((this.handled.get(id) ?? 0) + 1);
    return super.record(id, step);
  }
  private nears(entry: number): void { const { cut } = this.worker; if (cut && !cut.saved && entry === cut.after) this.worker.saves = false; }
}
type ManagerOptions = ConstructorParameters<typeof RunManager>[0];
/** `ownHost`: its turn host is a process of its own, as in service; the test ends that. */
export interface WorkerOptions extends Partial<ManagerOptions> { cut?: Cut; ownHost?: true }

/** An execution worker as far as its runs go: the real run manager on the world's rows and turn host. */
export class Worker {
  readonly manager: RunManager;
  readonly client: WatchedClient;
  alive = true;
  /** Nothing is saved any more once this is off, as if it died before the write. */
  saves = true;
  cut?: Cut;
  readonly dead: Promise<void>;
  private die!: () => void;
  /** Its start has made the folders it needs, or failed: a dead one, too, would make them after the fixture is gone. */
  settled: Promise<unknown> = Promise.resolve();
  private readonly reads: Promise<void>;
  constructor(world: World, instance: string, { cut, ownHost, ...options }: WorkerOptions) {
    this.cut = cut;
    this.dead = new Promise(resolve => { this.die = resolve; });
    this.client = new WatchedClient({ stateDir: world.stateDir, instance, ...(ownHost ? {} : { hostEntry: '/nonexistent/must-not-spawn.js' }), patienceMs: 5000 });
    this.client.worker = this;
    const { client } = world.storage;
    let read!: () => void;
    this.reads = new Promise(resolve => { read = resolve; });
    const storage = { ...client, read: (...args: Parameters<typeof client.read>) => { read(); return client.read(...args); }, write: (...args: Parameters<typeof client.write>) => this.saves ? client.write(...args) : never } as typeof client;
    this.manager = new RunManager({ stateDir: world.stateDir, storage, turnHost: this.client, getSession: id => id === world.session.id ? world.session : undefined, refreshSessions: async () => {}, pollMs: 20,
      findExecutable: async () => world.executable, env: world.env, claudeFinishRecheckMs: 1, ...options });
  }
  async start(): Promise<void> {
    const started = this.manager.start().catch(error => { if (this.alive) throw error; });
    this.settled = Promise.race([started, this.reads]);
    // One may die while it takes over what the last one left.
    await Promise.race([started, this.dead]);
  }
  /** It is gone at once, as by SIGKILL: nothing it had not done happens. */
  kill(): void {
    if (!this.alive) return;
    this.alive = this.saves = false;
    this.manager['hosted']['closed'] = true;
    this.client.dispose();
    this.manager['table'].stop();
    this.manager['queue'].stop();
    void this.manager.pauseAttachmentCleanup();
    this.die();
  }
  async cutOff(): Promise<void> {
    const { manager } = this;
    // What the turn did about the entry is sent within a few turns of the loop, and saved after that.
    for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve));
    await manager['hosted'].recorded();
    if (this.cut!.saved) await manager['table'].flush();
    this.kill();
  }
  run(id: string): Run | undefined { return this.manager.list().find(run => run.id === id); }
}

/**
 * One computer: its turn host, its saved runs, the conversation, and the made-up Claude processes. Workers come and go
 * on it, one at a time.
 */
export class World {
  stateDir!: string;
  readonly storage = new MemoryStorage();
  readonly session: Session;
  readonly claudes: FakeClaude[] = [];
  readonly workers: Worker[] = [];
  host?: Awaited<ReturnType<typeof startTurnHost>>;
  executable!: string;
  env!: NodeJS.ProcessEnv;
  /** How often each run was saved as ended after it had not been. */
  readonly ends = new Map<string, number>();
  private constructor(provider: Session['provider']) {
    const at = new Date(0).toISOString();
    this.session = { id: `${provider}:${NATIVE}`, nativeId: NATIVE, provider, title: 'Hosted', cwd: '', project: 'hosted', status: 'completed', statusReason: '', createdAt: at, updatedAt: at, lastMessage: '', messageCount: 1, isSubagent: false, resumable: true };
  }
  /** `host: false`: the test brings the turn host itself, or none. `Process`: how the test drives another provider's (see hosted-codex.ts). */
  static async open(t: TestContext, { host = true, provider = 'claude' as Session['provider'], Process = FakeClaude } = {}): Promise<World> {
    const world = new World(provider), directory = await temporaryFixture('tower-hosted-');
    world.stateDir = join(directory, 'state');
    world.session.cwd = directory;
    world.executable = join(directory, provider);
    writeFileSync(world.executable, `#!/bin/sh\nexec '${process.execPath}' '${fileURLToPath(new URL('./claude-process.mjs', import.meta.url))}' "$@"\n`);
    chmodSync(world.executable, 0o700);
    const socket = join(directory, 'claude.sock');
    world.env = { PATH: process.env.PATH, FIXTURE_CLAUDE: socket };
    const server = createServer(connection => { world.claudes.push(new Process(connection)); });
    await new Promise<void>(resolve => server.listen(socket, resolve));
    world.storage.save = async (rows, write) => {
      for (const { kind, id, value } of rows) {
        const before = world.storage.rows.find(row => row.kind === kind && row.id === id);
        if (kind === 'run' && value && FINISHED.has(value.status) && !(before && FINISHED.has(JSON.parse(before.json).status))) world.ends.set(id, (world.ends.get(id) ?? 0) + 1);
      }
      return write();
    };
    t.after(async () => {
      for (const worker of world.workers) worker.kill();
      await Promise.allSettled(world.workers.map(worker => worker.settled));
      // Each made-up Claude ends with its connection.
      server.close();
      for (const claude of world.claudes) claude.close();
      await world.host?.close();
      await removeTemporaryFixture(directory);
    });
    if (host) await world.startHost();
    return world;
  }
  async startHost(): Promise<void> { this.host = await startTurnHost({ stateDir: this.stateDir, killMs: 1 }); }

  get now(): Worker { return this.workers.at(-1)!; }
  get manager(): RunManager { return this.now.manager; }
  /** The next worker, before it starts. The one before it must be gone. */
  add(options: WorkerOptions = {}): Worker {
    const worker = new Worker(this, `worker-${this.workers.length + 1}`, options);
    this.workers.push(worker);
    return worker;
  }
  async worker(options: WorkerOptions = {}): Promise<Worker> {
    const worker = this.add(options);
    await worker.start();
    return worker;
  }
  /** A run's turn in its process: the request is there, and Claude works on it. */
  async working(prompt = 'Do the work'): Promise<{ run: Run; claude: FakeClaude }> {
    const before = this.claudes.length, run = await this.manager.enqueue(SESSION, prompt, {}, OWNER), claude = await this.claude(before + 1);
    await claude.open();
    claude.say(init, taken('prompt'));
    return { run, claude };
  }
  /** The process answers and stays for a development server it started. */
  async kept(prompt?: string): Promise<{ run: Run; claude: FakeClaude }> {
    const { run, claude } = await this.working(prompt);
    claude.say(...devServer, says('It runs.'), result());
    await this.reached(manager => manager.get(run.id)?.status === 'completed');
    return { run, claude };
  }
  /** What the host holds, as the worker there is now is told. */
  held(): Promise<HeldProcess[]> { return this.now.client.list(); }
  forgotten(): Promise<unknown> { return until(async () => !(await this.held()).length); }
  /** The `n`th process, once it runs: that may take a busy computer long. */
  claude(n = 1): Promise<FakeClaude> { return until(() => this.claudes[n - 1]?.pid ? this.claudes[n - 1] : undefined, 60_000); }
  /** A run as another worker saved it. */
  put(run: Run): void {
    const { rows } = this.storage, row = rows.find(item => item.kind === 'run' && item.id === run.id), json = canonical(run);
    if (row) row.json = json; else rows.push({ kind: 'run', id: run.id, json, ordinal: (rows.at(-1)?.ordinal ?? 0) + 1 });
  }
  /** The run as the next worker would read it. */
  saved(id: string): Run | undefined { const row = this.storage.rows.find(item => item.kind === 'run' && item.id === id); return row && JSON.parse(row.json); }
  /** Waits until the worker that is there then shows it. */
  reached<T>(read: (manager: RunManager) => T | undefined | false): Promise<T> { return until(() => { const { alive, manager } = this.now; return alive && manager['table'].started ? read(manager) : undefined; }); }
  /** What the worker there is now did is in the host's journals, and it has handled everything they have and every line a Claude was told to write. */
  async caughtUp(): Promise<void> {
    await until(async () => {
      const { now: worker } = this;
      if (!worker.alive || !worker.manager['table'].started) return false;
      await worker.manager['hosted'].recorded();
      const held = await worker.client.list().catch(() => undefined);
      return worker === this.now && worker.alive && held?.every(({ id, pid, entries }) => worker.client.handled.get(id) === entries && (worker.client.heard.get(id) ?? 0) === this.claudes.find(claude => claude.pid === pid)?.said);
    });
  }
}
