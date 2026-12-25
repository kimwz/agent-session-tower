import { randomUUID } from 'node:crypto';
import { MASTER_PANELS, TODO_MASTER_ISSUE_HEADER, type MasterDirectiveResult, type MasterFilter, type MasterPanel, type MasterScreenCommand, type MasterStreamEvent } from '../../shared/master.js';
import { NODE_ID, TOWER_TOOLS, TowerTools, truncate, type TowerToolsOptions } from '../tower-tools/tools.js';
import { apiTarget } from '../tower-tools/api-target.js';
import { masterWorkerModel, parseModelSettings } from '../../shared/models.js';
import { TowerError } from '../../shared/errors.js';
import { MASTER_REPLY_TOOL, SESSION_MESSAGE_TOOL, SESSION_START_TOOL } from '../runs/subscription.js';

/** How long a screen command waits for the page to say it was done. */
const ACK_MS = 5_000;
/** A page that said it shows the master within this time is where screen commands go. */
const PRESENCE_MS = 2 * 60_000;

/** The tools the master session gets from Tower, besides its own and Tower's MCP operations: the Tower tools and the owner's screen. */
export const MASTER_TOOLS = [
  ...TOWER_TOOLS.filter(tool => tool.name !== 'terminal_read'),
  { name: SESSION_START_TOOL, description: 'Hand work to a new session in a project folder: POST /api/sessions. Omit provider/model/effort unless the owner chose them; Tower applies master.worker.',
    inputSchema: { type: 'object', properties: {
      cwd: { type: 'string', description: 'The project folder (absolute path).' }, prompt: { type: 'string' }, title: { type: 'string' },
      provider: { type: 'string', enum: ['claude', 'codex'] }, model: { type: 'string' }, effort: { type: 'string' },
      node: { type: 'string', description: '32-hex id of a joined computer, or omit for this computer.' },
    }, required: ['cwd', 'prompt'], additionalProperties: false } },
  { name: SESSION_MESSAGE_TOOL, description: 'Hand work to an existing session (queued if it is working): POST /api/sessions/{id}/messages.',
    inputSchema: { type: 'object', properties: {
      sessionId: { type: 'string' }, prompt: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' },
      node: { type: 'string', description: '32-hex id of the joined computer the session is on, or omit for this computer.' },
    }, required: ['sessionId', 'prompt'], additionalProperties: false } },
  { name: 'ui', description: 'Do something on the owner\'s screen, in the tab showing you, with the page\'s own controls. The result says whether the page did it.',
    inputSchema: { type: 'object', properties: {
      action: { type: 'string', enum: ['openSession', 'close', 'openPanel', 'filter', 'setPreference'], description: 'openSession: show a conversation. close: close the open conversation. openPanel: open one of the page\'s panels. filter: set the sidebar filters. setPreference: language or chat text size.' },
      sessionId: { type: 'string' },
      node: { type: 'string', description: '32-hex id of the joined computer the session, folder or Auto Prompt is on.' },
      panel: { type: 'string', enum: [...MASTER_PANELS], description: 'sessions: the session list. newSession/autoPrompt open their dialogs (cwd, and for newSession title/prompt, prefill them).' },
      cwd: { type: 'string' }, title: { type: 'string' }, prompt: { type: 'string' },
      filter: { type: 'object', additionalProperties: false, properties: {
        reset: { type: 'boolean', description: 'Clear the search and filters first.' }, query: { type: 'string' },
        provider: { type: 'string', enum: ['all', 'claude', 'codex'] }, status: { type: 'string', enum: ['all', 'working', 'idle', 'completed', 'error'] },
        period: { type: 'string', enum: ['1', '7', '30', 'all'], description: 'Days of activity shown.' },
        project: { type: 'string', description: 'A folder (cwd); on a joined computer, give computer too.' },
        computer: { type: 'string', description: '"all", "local" or a joined computer\'s id.' },
        closed: { type: 'boolean', description: 'Show closed sessions instead of open ones.' }, showHidden: { type: 'boolean', description: 'Show hidden folders on the canvas.' },
      } },
      language: { type: 'string', enum: ['ko', 'en'] },
      chatFontSize: { type: 'integer', minimum: 11, maximum: 22 },
    }, required: ['action'], additionalProperties: false } },
  { name: MASTER_REPLY_TOOL, description: 'Answer a request another master sent you (its message starts with "[From master: … · request <id>]"): your final result, once the request is done including the work you handed out for it. Tower reports it to that master\'s current session. Once per request.',
    inputSchema: { type: 'object', properties: {
      requestId: { type: 'string', description: 'The request id from the first line of that master\'s message.' },
      text: { type: 'string', description: 'The result, written for that master: what was done, where, what remains.' },
    }, required: ['requestId', 'text'], additionalProperties: false } },
  ...TOWER_TOOLS.filter(tool => tool.name === 'terminal_read'),
];

export interface MasterScreenOptions {
  /** Sends a screen command to the pages. */
  broadcast(event: MasterStreamEvent): void;
  ackMs?: number;
}

/**
 * The owner's screen as the masters use it: the tab that last said it shows a master, and the page's word on each
 * command. One for the host, shared by the main master and the issue masters, as the page's dispatcher is.
 */
export class MasterScreen {
  private readonly acks = new Map<string, (value: { result: MasterDirectiveResult; note?: string }) => void>();
  private tab?: { id: string; at: number };

  constructor(private readonly options: MasterScreenOptions) {}

  /** A page showing a master says so, and screen commands go to it. */
  present(tabId: string): void { this.tab = { id: tabId, at: Date.now() }; }

  /** The page's word on a screen command. */
  ack(id: string, result: MasterDirectiveResult, note?: string): boolean {
    const waiting = this.acks.get(id);
    waiting?.({ result, ...(note ? { note } : {}) });
    return Boolean(waiting);
  }

  /** A screen command in the tab showing a master, done by the page with its own controls. */
  async show(args: Record<string, unknown>): Promise<unknown> {
    let command: MasterScreenCommand;
    try { command = screenCommand(args); } catch (error) { return { error: (error as Error).message }; }
    const tab = this.tab && Date.now() - this.tab.at < PRESENCE_MS ? this.tab.id : undefined;
    if (!tab) return { result: 'no-page', note: 'No page of the owner shows the master now, so nothing was shown.' };
    const id = randomUUID();
    const reply = await new Promise<{ result: MasterDirectiveResult; note?: string } | undefined>(resolve => {
      const finish = (value: { result: MasterDirectiveResult; note?: string } | undefined) => { clearTimeout(timer); this.acks.delete(id); resolve(value); };
      const timer = setTimeout(() => finish(undefined), this.options.ackMs ?? ACK_MS);
      this.acks.set(id, finish);
      this.options.broadcast({ type: 'directive', seq: 0, directive: { ...command, id, tabId: tab, expiresAt: Date.now() + 30_000 } });
    });
    return reply ? { result: reply.result, ...(reply.note ? { note: truncate(reply.note, 300) } : {}) } : { result: 'no-answer', note: 'The page did not confirm; it may be closed or in the background.' };
  }
}

export type MasterToolsOptions = TowerToolsOptions & (MasterScreenOptions | { screen: MasterScreen }) & {
  /** Whatever stands in the way of answering an approval (see MasterSession.approvalGate). Without one, nothing is answered. */
  approvalGate?(input: { node?: string; runId: string; approvalId: string; body: unknown }): Promise<string | undefined>;
  /** Answers another master's request (MasterSession.reply). Without one, there is nothing to answer yet. */
  reply?(args: Record<string, unknown>): Promise<unknown>;
};

/**
 * What a master session's `tower_master` tools do, run here in the master host, which calls Tower like a page.
 * Nothing is limited: the master may do whatever the owner's pages can.
 */
export class MasterTools extends TowerTools {
  readonly screen: MasterScreen;

  constructor(private readonly master: MasterToolsOptions) {
    // Work an issue master hands to a joined computer is for its todo too, which the web tells that computer.
    super({ ...master, nodeHeaders: [TODO_MASTER_ISSUE_HEADER] });
    this.screen = 'screen' in master ? master.screen : new MasterScreen(master);
  }

  /** `headers` go with the call's changes on this computer: an issue master's turn sends its reporting credential. */
  override async call(name: string, args: Record<string, unknown>, headers?: Record<string, string>): Promise<unknown> {
    if (name === MASTER_REPLY_TOOL) return this.master.reply ? this.master.reply(args) : { error: '이 마스터를 아직 찾지 못해 회신하지 않았습니다. 잠시 뒤 다시 시도하세요.' };
    // The delegation tools are their tower_api call, so they are followed, reported and given master.worker the same way.
    if (name === SESSION_START_TOOL || name === SESSION_MESSAGE_TOOL) {
      const delegation = delegationCall(name, args);
      if ('error' in delegation) return delegation;
      name = 'tower_api';
      args = delegation;
    }
    if (name === 'tower_api' && args.method === 'POST') {
      try {
        const target = apiTarget(String(args.method), String(args.path), typeof args.node === 'string' ? args.node : undefined);
        const answering = /^\/api\/runs\/([^/]+)\/approvals\/([^/]+)$/.exec(target.local);
        if (answering) {
          const refused = this.master.approvalGate
            ? await this.master.approvalGate({ ...(target.node ? { node: target.node } : {}), runId: decodeURIComponent(answering[1]!), approvalId: decodeURIComponent(answering[2]!), body: args.body })
            : '이 마스터를 아직 찾지 못해 승인에 답하지 않았습니다. 잠시 뒤 다시 시도하세요.';
          if (refused) return { error: refused };
        }
        if (['/api/sessions', '/api/auto-prompts', '/api/v1/autoPrompt.submit'].includes(target.local)) {
          const body = args.body && typeof args.body === 'object' && !Array.isArray(args.body) ? args.body as Record<string, unknown> : {};
          let input: Record<string, unknown> = { ...body, modelRole: 'master.worker' };
          // Old remote create endpoints ignored unknown fields. Read the receiving worker's actual registry before
          // sending a concrete, backwards-compatible request; never infer support from client-side defaults.
          if (target.node && target.local === '/api/sessions') {
            const reply = await this.master.tower.call('POST', `/api/nodes/${target.node}/v1/models.settings`, {}, { write: false, signal: AbortSignal.timeout(30_000) });
            const settings = (reply.body as { result?: { settings?: { roles?: Record<string, unknown> } } } | undefined)?.result?.settings;
            if (reply.state !== 'succeeded' || !settings?.roles?.['master.worker']) return { error: '연결된 컴퓨터가 master.worker를 지원하지 않습니다. 업데이트 후 다시 보내세요. 아직 작업을 보내지 않았습니다.' };
            const resolved = masterWorkerModel(parseModelSettings(settings, true), body);
            const { modelRole: _role, ...explicit } = body;
            input = { ...explicit, ...resolved };
          }
          args = { ...args, body: input };
        }
      } catch (error) { return { error: (error as Error).message }; }
    }
    if (name !== 'ui') return super.call(name, args, headers);
    if (!this.master.tower.hasCredentials()) return { error: 'Tower 웹에 아직 연결되지 않았습니다. 잠시 뒤 다시 하세요.' };
    return this.screen.show(args);
  }

  present(tabId: string): void { this.screen.present(tabId); }
  ack(id: string, result: MasterDirectiveResult, note?: string): boolean { return this.screen.ack(id, result, note); }
}

/** The tower_api call a delegation tool stands for, with only the fields its route takes. */
function delegationCall(name: string, args: Record<string, unknown>): Record<string, unknown> | { error: string } {
  const pick = (fields: readonly string[]) => Object.fromEntries(fields.flatMap(field => args[field] === undefined ? [] : [[field, args[field]]]));
  const node = typeof args.node === 'string' && args.node ? { node: args.node } : {};
  if (typeof args.prompt !== 'string' || !args.prompt.trim()) return { error: 'prompt가 필요합니다.' };
  if (name === SESSION_START_TOOL) {
    if (typeof args.cwd !== 'string' || !args.cwd) return { error: 'cwd가 필요합니다.' };
    return { method: 'POST', path: '/api/sessions', body: pick(['provider', 'cwd', 'prompt', 'title', 'model', 'effort']), ...node };
  }
  if (typeof args.sessionId !== 'string' || !args.sessionId) return { error: 'sessionId가 필요합니다.' };
  return { method: 'POST', path: `/api/sessions/${encodeURIComponent(args.sessionId)}/messages`, body: pick(['prompt', 'model', 'effort']), ...node };
}

/** A screen command from the model's arguments, checked field by field. */
export function screenCommand(args: Record<string, unknown>): MasterScreenCommand {
  const refuse = (message: string) => new TowerError('invalid', message);
  const text = (value: unknown, max: number, name: string) => {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || value.length > max) throw refuse(`${name}이(가) 올바르지 않습니다.`);
    return value;
  };
  const node = (value: unknown) => {
    const id = text(value, 32, 'node');
    if (id && !NODE_ID.test(id)) throw refuse('연결된 컴퓨터 ID가 올바르지 않습니다.');
    return id || undefined;
  };
  switch (args.action) {
    case 'openSession': {
      const sessionId = text(args.sessionId, 400, 'sessionId');
      if (!sessionId) throw refuse('sessionId가 필요합니다.');
      const where = node(args.node);
      return { kind: 'openSession', sessionId, ...(where ? { node: where } : {}) };
    }
    case 'close': return { kind: 'close' };
    case 'openPanel': {
      if (!(MASTER_PANELS as readonly unknown[]).includes(args.panel)) throw refuse(`panel은 ${MASTER_PANELS.join(', ')} 중 하나입니다.`);
      const cwd = text(args.cwd, 4096, 'cwd'), title = text(args.title, 200, 'title'), prompt = text(args.prompt, 8000, 'prompt'), where = node(args.node);
      return { kind: 'openPanel', panel: args.panel as MasterPanel, ...(cwd ? { cwd } : {}), ...(where ? { node: where } : {}), ...(title ? { title } : {}), ...(prompt ? { prompt } : {}) };
    }
    case 'filter': {
      const input = args.filter;
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw refuse('filter가 필요합니다.');
      const filter: MasterFilter = {};
      for (const [key, value] of Object.entries(input)) {
        const one = (allowed: readonly string[]) => { if (typeof value !== 'string' || !allowed.includes(value)) throw refuse(`${key} 값이 올바르지 않습니다.`); return value; };
        const flag = () => { if (typeof value !== 'boolean') throw refuse(`${key} 값이 올바르지 않습니다.`); return value; };
        if (key === 'reset') filter.reset = flag();
        else if (key === 'query') filter.query = text(value, 200, 'query') ?? '';
        else if (key === 'provider') filter.provider = one(['all', 'claude', 'codex']) as MasterFilter['provider'];
        else if (key === 'status') filter.status = one(['all', 'working', 'idle', 'completed', 'error']) as MasterFilter['status'];
        else if (key === 'period') filter.period = one(['1', '7', '30', 'all']) as MasterFilter['period'];
        else if (key === 'project') filter.project = text(value, 4096, 'project') ?? '';
        else if (key === 'computer') { const computer = text(value, 32, 'computer'); if (computer !== 'all' && computer !== 'local' && !NODE_ID.test(computer ?? '')) throw refuse('computer 값이 올바르지 않습니다.'); filter.computer = computer; }
        else if (key === 'closed') filter.closed = flag();
        else if (key === 'showHidden') filter.showHidden = flag();
        else throw refuse(`알 수 없는 필터: ${key}`);
      }
      return { kind: 'filter', filter };
    }
    case 'setPreference': {
      const language = args.language === undefined ? undefined : args.language === 'ko' || args.language === 'en' ? args.language : null;
      const size = args.chatFontSize === undefined ? undefined : Number.isInteger(args.chatFontSize) && (args.chatFontSize as number) >= 11 && (args.chatFontSize as number) <= 22 ? args.chatFontSize as number : null;
      if (language === null || size === null || (language === undefined && size === undefined)) throw refuse('language(ko, en) 또는 chatFontSize(11–22)를 주세요.');
      return { kind: 'preference', ...(language ? { language } : {}), ...(size !== undefined ? { chatFontSize: size } : {}) };
    }
  }
  throw refuse('action은 openSession, close, openPanel, filter, setPreference 중 하나입니다.');
}
