import type { IncomingMessage } from 'node:http';
import type { ClientHttp2Session, Http2ServerRequest, Http2ServerResponse } from 'node:http2';
import { HOST_TODO_FEATURE } from '../../shared/link.js';
import { TowerError } from '../../shared/errors.js';
import { errorStatus, readJson } from '../http/requests.js';
import { HOST_TODO_BATCH } from '../todo/host-tools.js';
import type { TodoStore } from '../todo/store.js';
import type { RemoteNodes } from './nodes.js';
import { linkRequest } from './transport.js';

const PATH = '/todo-relay';
/** What one answer holds at most: a batch of comments one way, a piece of a file (4 MiB, as base64) or a whole todo the other. */
const POLL_BYTES = 1024 * 1024, PIECE_BYTES = 6 * 1024 * 1024, ANSWER_BYTES = 4 * 1024 * 1024;
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

export interface TodoRelayOptions {
  nodes: Pick<RemoteNodes, 'list' | 'session' | 'ready'>;
  store: Pick<TodoStore, 'handOver' | 'handedNodes' | 'forgetHandedNode'>;
  /** Judges and does one request of a joined computer (todo/handed-work.ts). */
  answer(nodeId: string, request: unknown, piece: (request: string, file: number, offset: number) => Promise<Buffer>): Promise<unknown>;
}

/**
 * The controlling Tower's side of the todos its issue masters hand to joined computers: it records which work is whose,
 * and every second asks the computers with such work what their agents want of the todo. A request whose answer does not
 * get there is still waiting on the other computer, and answered again, with nothing made twice.
 */
export class TodoRelay {
  private timer?: NodeJS.Timeout;
  private stopped = false;
  /** The polls (by computer) and requests (by computer and id) under way: a long file holds up neither the polls nor the others. */
  private readonly active = new Set<string>();
  constructor(private readonly options: TodoRelayOptions) {}

  start(): void {
    this.timer = setInterval(() => { void this.pump().catch(error => console.error(`Todos handed to joined computers are not answered: ${error instanceof Error ? error.message : String(error)}`)); }, 1000);
    this.timer.unref();
  }
  close(): void { this.stopped = true; clearInterval(this.timer); }

  /**
   * Records, before it is sent, that this request gives a joined computer work for a todo, and answers what tells that
   * computer (HOST_TODO_HEADER). Undefined, and the work goes as it always did, when the computer does not know these
   * tools, the todo is not open or the record cannot be made.
   */
  handOver(nodeId: string, requestId: unknown, taskId: string): string | undefined {
    if (typeof requestId !== 'string' || !UUID.test(requestId) || !this.options.nodes.list().some(node => node.id === nodeId && node.features.includes(HOST_TODO_FEATURE))) return undefined;
    const id = requestId.toLowerCase();
    try { return this.options.store.handOver(id, taskId, nodeId) ? `${id} ${taskId}` : undefined; }
    catch (error) { console.error(`Work for a todo goes to a joined computer without its todo tools: ${error instanceof Error ? error.message : String(error)}`); return undefined; }
  }

  async pump(): Promise<void> {
    const { nodes, store } = this.options;
    if (this.stopped || !nodes.ready) return;
    const known = new Map(nodes.list().map(node => [node.id, node]));
    await Promise.all(store.handedNodes().map(async id => {
      const node = known.get(id);
      if (!node) { store.forgetHandedNode(id); return; }
      const session = nodes.session(id);
      if (node.status !== 'connected' || !session || !node.features.includes(HOST_TODO_FEATURE)) return;
      const polled = await this.once(id, () => linkRequest(session, 'GET', PATH, undefined, 5000, { maxBytes: POLL_BYTES }));
      const requests = (polled?.json as { requests?: unknown } | undefined)?.requests;
      if (polled?.status !== 200 || !Array.isArray(requests)) return;
      await Promise.all(requests.slice(0, HOST_TODO_BATCH).map((request: { id?: unknown } | null) => this.once(`${id} ${request?.id}`, () => this.handle(id, session, request))));
    }));
  }

  private async once<T>(key: string, work: () => Promise<T>): Promise<T | undefined> {
    if (this.stopped || this.active.has(key)) return undefined;
    this.active.add(key);
    try { return await work(); }
    catch { return undefined; /* best-effort: the link went or answered late; what waits there is asked for again. */ }
    finally { this.active.delete(key); }
  }

  private async handle(nodeId: string, session: ClientHttp2Session, request: { id?: unknown } | null): Promise<void> {
    const piece = async (request: string, file: number, offset: number) => {
      const answer = await linkRequest(session, 'GET', `${PATH}/${request}/files/${file}?offset=${offset}`, undefined, 30_000, { maxBytes: PIECE_BYTES });
      const data = (answer.json as { data?: unknown } | undefined)?.data;
      if (answer.status !== 200 || typeof data !== 'string') throw new TowerError('unavailable', 'The file could not be read from your computer.');
      return Buffer.from(data, 'base64');
    };
    // Begun as soon as the poll brought it, which gave it another 30 s there: what is written was not given up yet.
    const answer = await this.options.answer(nodeId, request, piece).then(result => ({ result }),
      error => ({ error: error instanceof TowerError ? error.message : 'The Tower that gave you this work could not do that now.' }));
    await linkRequest(session, 'POST', PATH, { id: request?.id, ...answer }, 5000);
  }
}

/** The joined computer's side: hands what its turns ask to the controller it is asked of, and that one's answers back. */
export async function handleTodoLink(req: Http2ServerRequest, res: Http2ServerResponse, controllerId: string, worker: { hostTodoCall(operation: string, args: unknown[]): Promise<unknown> }): Promise<boolean> {
  const url = new URL(req.url, 'https://tower.invalid');
  if (url.pathname !== PATH && !url.pathname.startsWith(`${PATH}/`)) return false;
  const reply = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
  const file = /^\/todo-relay\/([a-f\d-]{36})\/files\/(\d)$/.exec(url.pathname);
  try {
    if (req.method === 'GET' && file) reply(200, await worker.hostTodoCall('piece', [controllerId, file[1], Number(file[2]), Number(url.searchParams.get('offset'))]));
    else if (req.method === 'GET' && url.pathname === PATH) reply(200, await worker.hostTodoCall('poll', [controllerId]));
    else if (req.method === 'POST' && url.pathname === PATH) {
      const { id, ...answer } = await readJson(req as unknown as IncomingMessage, ANSWER_BYTES);
      reply(200, await worker.hostTodoCall('answer', [controllerId, id, answer]));
    } else reply(404, { error: '찾을 수 없습니다.' });
  } catch (error) { reply(errorStatus(error), { error: error instanceof Error ? error.message : String(error) }); }
  return true;
}
