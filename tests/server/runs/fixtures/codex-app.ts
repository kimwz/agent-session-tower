import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { WebSocketServer, type WebSocket } from 'ws';

export type Request = { id: number; method: string; params: any };
export type QueueItem = { id: string; clientUserMessageId: string; input: unknown[] };
export type FakeTurn = { id: string; status: string; items: any[]; error?: { message: string; codexErrorInfo?: string } };
/** Sees every request first; true when it was dealt with there, which can also be by no answer at all. */
export type Hook = (request: Request, fake: FakeApp) => boolean | void;

/**
 * A made-up Codex desktop app: its app server on the control socket of a temporary Codex home, with one conversation,
 * its queue and its turns. The turns go on whoever is connected, as in the real one.
 */
export async function openFakeApp(t: TestContext, hook?: Hook, threadId = 'thread'): Promise<FakeApp> {
  // macOS Unix socket paths are limited to 104 bytes; its usual TMPDIR is long.
  const codexHome = await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'am-codex-'));
  await mkdir(join(codexHome, 'app-server-control'));
  const fake = new FakeApp(codexHome, threadId, hook);
  await fake.listen();
  t.after(async () => { await fake.quit(); await rm(codexHome, { recursive: true, force: true }); });
  return fake;
}

export class FakeApp {
  /** The connection made last. */
  socket!: WebSocket;
  requests: Request[] = [];
  /** The conversations open in it. */
  loaded: string[];
  private readonly subscribed = new Set<WebSocket>();
  /** Whether a turn runs in the conversation. */
  active = false;
  queue: QueueItem[] = [];
  /** The newest first. */
  turns: FakeTurn[] = [];
  /** The messages still being written, each with what there is of it. */
  private readonly writing = new Map<string, { turn: FakeTurn; text: string }>();
  /** Ids of the requests this fake has answered. */
  answered = new Set<number>();
  private serving?: { server: ReturnType<typeof createServer>; sockets: WebSocketServer };
  constructor(readonly codexHome: string, readonly threadId: string, public hook?: Hook) { this.loaded = [threadId]; }

  async listen(): Promise<void> {
    const server = createServer(), sockets = new WebSocketServer({ server });
    sockets.on('connection', socket => {
      this.socket = socket;
      socket.on('message', data => {
        const request = JSON.parse(data.toString());
        this.requests.push(request);
        if (!request.method || request.method === 'initialized') return;
        if (this.hook?.(request, this)) return;
        this.handle(request);
      });
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(join(this.codexHome, 'app-server-control/app-server-control.sock'), resolve); });
    this.serving = { server, sockets };
  }
  /** It closes a conversation in which nothing runs once nobody was subscribed to it for a minute. Its history can still be read. */
  minutePasses(): void { if (!this.active && ![...this.subscribed].some(socket => socket.readyState === socket.OPEN)) this.loaded = []; }
  /** Every connection ends, as those of a worker do that is gone. */
  drop(): void { for (const socket of this.serving?.sockets.clients ?? []) socket.terminate(); }
  /** The owner quits the app: its server is gone, and its socket with it. */
  async quit(): Promise<void> {
    const { serving } = this;
    if (!serving) return;
    this.serving = undefined;
    for (const socket of serving.sockets.clients) socket.terminate();
    await new Promise<void>(resolve => serving.sockets.close(() => resolve()));
    await new Promise<void>(resolve => serving.server.close(() => resolve()));
  }

  reply(request: Request, result: unknown) { this.answered.add(request.id); this.send({ id: request.id, result }); }
  error(request: Request, text: string) { this.answered.add(request.id); this.send({ id: request.id, error: { code: -32600, message: text } }); }
  /** Requests still waiting for an answer, apart from those of `except`. */
  unanswered(...except: string[]) { return this.requests.filter(request => request.method && request.method !== 'initialized' && !except.includes(request.method) && !this.answered.has(request.id)); }
  /** What was asked of it by this method, by every connection there was. */
  asked(method: string): Request[] { return this.requests.filter(request => request.method === method); }
  notice(method: string, params: object) { this.send({ method, params }); }
  /** All that was said so far on the connection made last has arrived, and what is done about it at once is done. */
  arrived(): Promise<void> { const { socket } = this; return new Promise(resolve => { socket.once('pong', () => resolve()).once('close', () => resolve()); socket.ping(); }); }
  private send(message: object): void { this.socket?.send(JSON.stringify(message)); }

  createTurn(queueId: string, announce = true) {
    const index = this.queue.findIndex(item => item.id === queueId);
    assert.notEqual(index, -1);
    const queued = this.queue.splice(index, 1)[0];
    const turn: FakeTurn = { id: `turn-${queued.clientUserMessageId}`, status: 'inProgress', items: [{ type: 'userMessage', id: `user-${queued.id}`, clientId: queued.clientUserMessageId }] };
    this.turns.unshift(turn); this.active = true;
    if (announce) {
      this.notice('turn/started', { threadId: this.threadId, turn: { ...turn, items: [] } });
      this.notice('item/started', { threadId: this.threadId, turnId: turn.id, item: turn.items[0] });
    }
    return turn;
  }
  /** One item of a turn from its start to its end; the history has it once it is complete. */
  item(turn: FakeTurn, item: { id: string; type: string; [key: string]: unknown }): void {
    this.notice('item/started', { threadId: this.threadId, turnId: turn.id, item: item.type === 'agentMessage' ? { ...item, text: '' } : item });
    this.completeItem(turn, item);
  }
  /** The first words of a message that is still being written. */
  begins(turn: FakeTurn, id: string, delta: string): void {
    this.writing.set(id, { turn, text: '' });
    this.notice('item/started', { threadId: this.threadId, turnId: turn.id, item: { type: 'agentMessage', id, text: '' } });
    this.delta(turn, id, delta);
  }
  delta(turn: FakeTurn, itemId: string, delta: string): void {
    const message = this.writing.get(itemId);
    if (message) message.text += delta;
    this.notice('item/agentMessage/delta', { threadId: this.threadId, turnId: turn.id, itemId, delta });
  }
  completeItem(turn: FakeTurn, item: { id: string; type: string; [key: string]: unknown }): void {
    turn.items.push(item); this.writing.delete(item.id);
    this.notice('item/completed', { threadId: this.threadId, turnId: turn.id, item });
  }
  end(turn: FakeTurn, status = 'completed', error?: FakeTurn['error']): void {
    Object.assign(turn, { status, ...(error ? { error } : {}) }); this.active = false;
    this.notice('turn/completed', { threadId: this.threadId, turn: { ...turn, items: [] } });
  }
  complete(turn: FakeTurn, text: string, status = 'completed') {
    const item = { type: 'agentMessage', id: `agent-${turn.id}`, text };
    turn.items.push(item); turn.status = status; this.active = false;
    this.notice('item/agentMessage/delta', { threadId: this.threadId, turnId: turn.id, itemId: item.id, delta: text });
    this.notice('item/completed', { threadId: this.threadId, turnId: turn.id, item });
    this.notice('turn/completed', { threadId: this.threadId, turn });
  }
  handle(request: Request) {
    const p = request.params;
    if (!this.loaded.length && !['initialize', 'thread/loaded/list', 'thread/resume', 'thread/turns/list', 'thread/items/list'].includes(request.method)) this.error(request, `thread not loaded: ${this.threadId}`);
    else if (request.method === 'initialize') this.reply(request, {});
    else if (request.method === 'thread/loaded/list') this.reply(request, { data: this.loaded, nextCursor: null });
    else if (request.method === 'thread/resume') {
      this.loaded = [this.threadId]; this.subscribed.add(this.socket);
      this.reply(request, { thread: { id: p.threadId } });
      // As the real one does: whoever comes in the middle of a message is told it as begun, with what there is of it.
      for (const [id, { turn, text }] of this.writing) this.notice('item/started', { threadId: this.threadId, turnId: turn.id, item: { type: 'agentMessage', id, text } });
    }
    else if (request.method === 'thread/read') this.reply(request, { thread: { id: p.threadId, status: { type: this.active ? 'active' : 'idle' } } });
    else if (request.method === 'thread/queue/add') {
      const queued = { id: `queue-${p.clientUserMessageId}`, clientUserMessageId: p.clientUserMessageId, input: p.input };
      this.queue.push(queued); this.reply(request, { queuedSubmission: queued });
    } else if (request.method === 'thread/queue/list') this.reply(request, { data: this.queue, nextCursor: null });
    else if (request.method === 'thread/queue/start') {
      if (this.active) this.error(request, 'thread already has an active or pending turn');
      else this.reply(request, { turn: this.createTurn(p.queuedSubmissionId) });
    } else if (request.method === 'thread/queue/delete') {
      const index = this.queue.findIndex(item => item.id === p.queuedSubmissionId);
      if (index >= 0) this.queue.splice(index, 1);
      this.reply(request, { deleted: index >= 0 });
    } else if (request.method === 'thread/items/list') {
      let data = this.turns.flatMap(turn => turn.items.map(item => ({ turnId: turn.id, item })));
      if (p.turnId) data = data.filter(entry => entry.turnId === p.turnId);
      this.reply(request, { data, nextCursor: null });
    } else if (request.method === 'thread/turns/list') this.reply(request, { data: this.turns.map(turn => ({ ...turn, items: [] })), nextCursor: null });
    else if (request.method === 'turn/interrupt') {
      const turn = this.turns.find(turn => turn.id === p.turnId)!;
      assert.ok(turn); this.reply(request, {}); this.complete(turn, '', 'interrupted');
    } else if (request.method === 'thread/settings/update') this.reply(request, {});
    else if (request.method === 'turn/steer') this.reply(request, { turnId: p.expectedTurnId });
    else assert.fail(`Unexpected method ${request.method}`);
  }
}
