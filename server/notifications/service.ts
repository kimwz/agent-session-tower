import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { AskedQuestions, Run, RunApproval, Session, Snapshot } from '../../shared/types.js';
import { takeAnswered, answersNothing } from '../../shared/questions.js';
import { DEFAULT_NOTIFICATION_EVENTS, type NotificationDevice, type NotificationEvents, type NotificationLanguage, type NotificationOverview, type NotificationPayload } from '../../shared/notifications.js';
import { TowerError } from '../../shared/errors.js';
import { readPrivateJson, writePrivateJson } from '../stores/private-json.js';
import { generateVapidKeys, sendPush, type PushResult, type PushTarget, type VapidKeys } from './web-push.js';
import type { TurnAttention, TurnAttentionInput } from './attention.js';
import type { SecretBlockNotice } from '../runs/runner-protocol.js';
import { waitsForLimit } from '../runs/limit-resume.js';
import type { SecretShareNotice } from '../../shared/secrets.js';
import type { LoginReading } from '../../shared/link.js';
import { loginMessage, LoginWatch, savedLoginMarks, type LoginMark } from './logins.js';

export type NotificationKind = keyof NotificationEvents;
export interface NotificationEvent { key: string; kind: NotificationKind; at: number; run: Run; approval?: RunApproval; asked?: AskedQuestions }
/** What a notification says happened; the page's words for it depend on the device language. */
export type NotificationVariant = 'done' | 'failed' | 'limit' | 'needsOwner' | 'blocked' | 'question' | 'asked' | 'approval' | 'started';
/** How the web process describes the work a notification is about. */
export interface NotificationContext {
  runs(): readonly Run[];
  session(id: string): Session | undefined;
  /** The name the page shows for a conversation's project. */
  project(session: Session): string;
  trigger(id: string): string | undefined;
  /**
   * Whether a finished turn needs the owner now, when fast judgments are set up; undefined keeps every finished
   * turn announced. A failure or a slow answer announces the turn as before.
   */
  attention?(input: TurnAttentionInput, signal: AbortSignal): Promise<TurnAttention | undefined>;
  /** Secret uses the worker's reviewer refused lately; each is announced once, to devices that want to hear what waits on them. */
  secretBlocks?(): readonly SecretBlockNotice[];
  /**
   * The joined computers that follow this Tower ("호스트 설정 따르기"), with what they share now, and this Tower's id
   * there: the work it sent them is announced here, where its devices subscribe.
   */
  following?(): { self: string; computers: readonly FollowingComputer[] } | undefined;
  /** The Tower this computer follows: the work it sent here is announced there, so not here too. */
  followedHost?(): string | undefined;
  /** Secret requests of computers that follow this Tower (not shared with them, or this vault locked); each is announced once. */
  secretShares?(): readonly SecretShareNotice[];
  /**
   * This computer and every joined one within reach, as they are now. What waits on the owner there outside the turns
   * Tower runs (a sign-in that ends, a terminal session that asks) is told here for all of them; a computer that follows
   * a host leaves its own to it, but for what that host cannot see.
   */
  computers?(): readonly WatchedComputer[];
}
/** `id` is a joined computer's; this one has none. Of its sessions those that wait are enough. */
export interface WatchedComputer { id?: string; name: string; snapshot: Pick<Snapshot, 'providers' | 'sessions' | 'groups'>;
  /** The last reading of Codex itself, not a quota shown from before; none from a joined computer that predates saying so. */
  codexLogin?: LoginReading;
  /** Sessions among these that the Tower this computer follows does not get to see, such as in a folder kept out of sharing. */
  unshared?: ReadonlySet<string> }
/** A joined computer that follows this Tower, as its link mirrors it. */
export interface FollowingComputer { id: string; name: string; snapshot: Snapshot }
interface Device extends NotificationDevice { endpoint: string; keys: PushTarget['keys'] }
interface Saved { vapid: VapidKeys; devices: Device[]; delivered?: { since: string; keys: string[] };
  /** What was told of each computer's sign-ins. Apart from `delivered`, whose keys go once enough newer ones came. */
  logins?: Record<string, LoginMark> }

const SUBJECT = 'https://github.com/kimwz/agent-session-tower';
const MAX_DEVICES = 20;
const KEPT_KEYS = 500;
/** Work that finished while the web server was down is still announced when it comes back, unless it is this old. */
const CATCH_UP_MS = 60 * 60_000;
/** Status reports reach this process a moment after the worker records them. */
const ARRIVAL_MS = 60_000;
/** A judgment that takes longer than this is skipped and the turn announced as before. */
const ATTENTION_MS = 6_000;
const CLOSE_WAIT_MS = 2_000;
/**
 * A terminal session's owner is often at that terminal: they are told only once it has waited a minute. The registry that
 * says so is read about every 8 seconds and takes a moment to arrive here, so a check right at the minute could tell of one
 * answered before it; with a quarter of a minute more, what it sees was read after the minute.
 */
const TERMINAL_WAIT_MS = 75_000;
const B64URL = /^[A-Za-z0-9_-]+$/;

export const deviceId = (endpoint: string) => createHash('sha256').update(endpoint).digest('hex');

/** The value, or undefined once `ms` passed; the wait keeps the process alive and ends with the value. */
function within<T>(value: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([value, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), Math.max(0, ms)); })])
    .finally(() => clearTimeout(timer));
}

/** A queued message the owner inserted into a running turn became part of it and ends with it. */
const merged = (run: Run) => run.steering?.state === 'delivered';

/**
 * What to announce: turns you started that finished, each trigger event's first run as it starts, and every
 * approval or question a conversation waits on. Agent-started, Slack and trigger turns finishing are not announced;
 * cancelled turns were stopped by someone. A message inserted into a running turn is announced with that turn.
 * A question an agent asked while it goes on is announced by its message, so once however many runs report it.
 */
export function pendingEvents(runs: readonly Run[], cutoff: number, handled: ReadonlySet<string>, now = Date.now()): NotificationEvent[] {
  const events: NotificationEvent[] = [];
  for (const run of runs) {
    if (run.origin?.kind === 'owner' && (run.status === 'completed' || run.status === 'error') && run.finishedAt && !merged(run)) {
      events.push({ key: `done:${run.id}`, kind: 'runCompleted', at: Date.parse(run.finishedAt), run });
    } else if (run.origin?.kind === 'trigger' && run.origin.triggerId && run.startedAt && run.status !== 'queued' && run.status !== 'cancelled') {
      events.push({ key: `trigger:${run.origin.triggerId}:${run.origin.eventId ?? run.id}`, kind: 'triggerStarted', at: Date.parse(run.startedAt), run });
    }
    // Whoever started it, only the owner can answer; approvals carry no time of their own, so they count as new now.
    if (run.status === 'running') for (const approval of run.approvals ?? []) events.push({ key: `wait:${run.id}:${approval.id}`, kind: 'runWaiting', at: now, run, approval });
    // Runs keep their questions for as long as they are listed, which can outlast the marks of what was announced.
    for (const asked of run.asked ?? []) if (Date.parse(asked.askedAt) > now - CATCH_UP_MS) events.push({ key: `asked:${run.sessionId}:${asked.id}`, kind: 'runWaiting', at: Date.parse(asked.askedAt), run, asked });
  }
  const seen = new Set(handled);
  return events.filter(event => event.at > cutoff).sort((a, b) => a.at - b.at)
    .filter(event => !seen.has(event.key) && seen.add(event.key));
}

/**
 * The turn is not where the conversation stands: a continuation it scheduled, a message sent while it ran that ran
 * after it, or anything the owner sent after it ended (they have seen it). Judged from how the runs relate rather
 * than from what runs now, so it still holds after that next turn ends or a restart. A message cancelled before it
 * started continued nothing. Work an agent, a trigger or Slack put into the conversation does not count.
 */
export function followedUp(run: Run, runs: readonly Run[]): boolean {
  const finished = run.finishedAt;
  const later = (other: Run) => !!finished && (other.createdAt > finished
    || (other.createdAt >= run.createdAt && (other.startedAt === undefined ? other.status === 'queued' : other.startedAt >= finished)));
  // Only the owner's own next turn counts: it is announced in turn, and only the owner sending one shows they saw this.
  return runs.some(other => other.id !== run.id && other.sessionId === run.sessionId && !merged(other) && other.origin?.kind === 'owner'
    && (other.scheduled?.afterRunId === run.id || later(other)));
}

/** The continuation of a turn a usage limit ended, however it stands now. */
const limitContinuation = (run: Run, runs: readonly Run[]) => runs.find(other => other.scheduled?.resume === 'limit' && other.scheduled.afterRunId === run.id);

/** The request a turn works on: a scheduled continuation goes back to the turn that scheduled it, with messages inserted along the way. */
export function turnRequest(run: Run, runs: readonly Run[]): string {
  const byId = new Map(runs.map(item => [item.id, item]));
  const chain = [run];
  for (let hops = 0; chain[0].scheduled && hops < 20; hops++) {
    const previous = byId.get(chain[0].scheduled.afterRunId);
    if (!previous) break;
    chain.unshift(previous);
  }
  const turns = new Set(chain.map(item => item.id));
  const inserted = runs.filter(item => merged(item) && turns.has(item.steering!.targetRunId)).map(item => item.prompt);
  return [chain[0].prompt, ...inserted].join('\n\n');
}

const SCOPED = /^@([a-f0-9]{32})\/([\s\S]+)$/;
const scoped = (computer: string, id: string) => `@${computer}/${id}`;
/** A joined computer's folder as its own lists name it, and where it is. */
const projectThere = (computer: Pick<WatchedComputer, 'name' | 'snapshot'>, session: Session): string =>
  `${computer.snapshot.groups?.find(group => group.cwd === session.cwd)?.title || session.project} (${computer.name})`;

/**
 * This Tower's runs and those of the computers that follow it as one view. A computer's runs and sessions take the ids
 * this Tower's page gives them (`@<computer>/<id>`), so a notification opens them in this page, and its runs never
 * meet this computer's. Which of them are announced here is `announced`'s to say.
 */
export function withFollowing(context: NotificationContext): NotificationContext {
  if (!context.following) return context;
  const computers = () => context.following?.()?.computers ?? [];
  const find = (id: string) => {
    const match = SCOPED.exec(id);
    const computer = match && computers().find(item => item.id === match[1]);
    return computer ? { computer, id: match![2]! } : undefined;
  };
  return {
    ...context,
    runs: () => [...context.runs(), ...computers().flatMap(computer => computer.snapshot.runs.map(run => ({ ...run, id: scoped(computer.id, run.id), sessionId: scoped(computer.id, run.sessionId),
      // A trigger this Tower set up there is named by that computer's ids, so its events never meet this one's.
      ...(run.origin?.triggerId ? { origin: { ...run.origin, triggerId: scoped(computer.id, run.origin.triggerId), ...(run.origin.eventId ? { eventId: scoped(computer.id, run.origin.eventId) } : {}) } } : {}),
      ...(run.scheduled ? { scheduled: { ...run.scheduled, afterRunId: scoped(computer.id, run.scheduled.afterRunId) } } : {}),
      ...(run.steering ? { steering: { ...run.steering, targetRunId: scoped(computer.id, run.steering.targetRunId) } } : {}) })))],
    session: id => {
      const found = find(id);
      if (!found) return context.session(id);
      const session = found.computer.snapshot.sessions.find(item => item.id === found.id);
      return session && { ...session, id };
    },
    project: session => {
      const found = find(session.id);
      return found ? projectThere(found.computer, session) : context.project(session);
    },
  };
}

/**
 * Whether this Tower announces a run: of a computer that follows it, only the work it sent there; of its own, all but
 * the work of the Tower it follows, which that Tower announces. So a turn is announced once, wherever it ran.
 */
export function announced(run: Run, context: Pick<NotificationContext, 'following' | 'followedHost'>): boolean {
  if (SCOPED.test(run.id)) return Boolean(run.origin?.controllerId) && run.origin?.controllerId === context.following?.()?.self;
  const host = context.followedHost?.();
  return !host || run.origin?.controllerId !== host;
}

const clip = (value: string, length: number) => {
  const text = value.replace(/<[^>]*>/g, ' ').replace(/\[([^\]]+)\]\([^)\s]*\)/g, '$1').replace(/[#*`>_\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > length ? `${text.slice(0, length - 1)}…` : text;
};

const TITLES: Record<NotificationVariant, [string, string]> = {
  done: ['작업 완료', 'Task finished'], failed: ['작업 실패', 'Task failed'], limit: ['사용 한도', 'Usage limit'], needsOwner: ['확인 필요', 'Needs you'],
  blocked: ['진행 막힘', 'Blocked'], question: ['답변 필요', 'Question for you'], asked: ['답을 기다리는 질문', 'Question waiting for you'], approval: ['승인 필요', 'Approval needed'], started: ['트리거 시작', 'Trigger started'],
};
/** The line under the conversation's name. */
const DETAIL_CHARS = 160;
/** Of that line, what the reason keeps however long the description is. */
const REASON_CHARS = 80;
/** What an approval is about, then why it is asked. */
function withReason(about: string, reason: string | undefined): string {
  const what = clip(about, DETAIL_CHARS), link = ' — ';
  const why = clip(reason ?? '', Math.max(REASON_CHARS, DETAIL_CHARS - link.length - what.length));
  return why ? `${clip(what, DETAIL_CHARS - link.length - why.length)}${link}${why}` : what;
}
/** When a limited turn goes on, on this computer's clock; the day too when it is not the day the turn ended. */
function resumesAt(run: Run, ended: number, runs: readonly Run[], ko: boolean): string {
  const at = new Date(limitContinuation(run, runs)?.scheduled?.at ?? NaN);
  if (Number.isNaN(at.getTime())) return ko ? '사용 한도로 멈췄습니다' : 'Stopped at the usage limit';
  const day = at.toDateString() === new Date(ended).toDateString() ? {} : { month: 'short', day: 'numeric' } as const;
  const time = at.toLocaleString(ko ? 'ko-KR' : 'en-US', { ...day, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return ko ? `사용 한도로 멈췄고 ${time}에 이어갑니다` : `Stopped at the usage limit; continues at ${time}`;
}
function waitingDetail(approval: RunApproval): string {
  const interaction = approval.interaction;
  if (interaction?.type === 'questions') return clip(interaction.questions.map(question => question.question || question.header).filter(Boolean).join(' / '), DETAIL_CHARS);
  return withReason(approval.description || approval.toolName, approval.reason?.text);
}

export function notificationMessage(event: NotificationEvent, context: NotificationContext, language: NotificationLanguage, variant: NotificationVariant = defaultVariant(event)): NotificationPayload {
  const { run } = event;
  const session = context.session(run.sessionId);
  const project = session ? context.project(session) : '';
  const conversation = clip(session?.customTitle || session?.agentName || session?.title || run.prompt, 80);
  const url = `/?session=${encodeURIComponent(session?.id ?? run.sessionId)}`;
  const ko = language === 'ko';
  const status = TITLES[variant][ko ? 0 : 1];
  if (event.kind === 'triggerStarted') {
    const name = context.trigger(run.origin!.triggerId!) || (ko ? '트리거' : 'Trigger');
    return { title: `${status} · ${name}`, body: [project, clip(run.prompt, 140)].filter(Boolean).join(' — '), url, tag: event.key };
  }
  const detail = event.approval ? waitingDetail(event.approval) : variant === 'limit' ? resumesAt(run, event.at, context.runs(), ko) : clip(event.asked ? event.asked.questions.map(question => question.title).join(' / ') : run.status === 'error' ? run.error || '' : run.output, DETAIL_CHARS);
  // A push with a tag already showing replaces it silently: what waits on the owner keeps a tag of its own, so it is heard.
  return { title: project ? `${project} · ${status}` : status, body: [conversation, detail].filter(Boolean).join('\n'), url, tag: event.approval || event.asked ? event.key : `session:${session?.id ?? run.sessionId}` };
}
/** A master did not settle an approval, or could not be told of it; the owner is told it still waits. */
export interface ApprovalNotice { key: string; sessionId: string; title: string; detail: string; reason?: string; question?: boolean }
export function approvalNoticeMessage(notice: ApprovalNotice, context: NotificationContext, language: NotificationLanguage): NotificationPayload {
  const session = context.session(notice.sessionId);
  const project = session ? context.project(session) : '';
  const ko = language === 'ko';
  const status = notice.question ? (ko ? '답변을 기다립니다' : 'Waiting for your answer') : (ko ? '승인을 기다립니다' : 'Waiting for your approval');
  return { title: project ? `${project} · ${status}` : status,
    body: [clip(session?.customTitle || session?.agentName || session?.title || notice.title, 80), withReason(notice.detail, notice.reason)].filter(Boolean).join('\n'),
    url: `/?session=${encodeURIComponent(session?.id ?? notice.sessionId)}`, tag: `approval-notice:${notice.key}` };
}
/** A session waiting in a terminal. What it wants to run is not said: only that terminal can answer, and shows it. */
export function terminalWaitMessage(session: Session, project: string, tag: string, language: NotificationLanguage): NotificationPayload {
  const ko = language === 'ko', approval = session.waiting?.for === 'approval';
  const waits = ko ? `터미널에서 ${approval ? '승인을' : '답변을'} 기다리고 있습니다. 그 터미널에서 답하세요.` : `It waits for your ${approval ? 'approval' : 'answer'} in its terminal. Answer it there.`;
  return { title: `${project} · ${TITLES[approval ? 'approval' : 'question'][ko ? 0 : 1]}`, body: [clip(session.customTitle || session.agentName || session.title, 80), waits].filter(Boolean).join('\n'),
    url: `/?session=${encodeURIComponent(session.id)}`, tag };
}
/** A refused secret use: the conversation, why, and which secrets; it opens the conversation. */
export function secretBlockMessage(block: SecretBlockNotice, context: NotificationContext, language: NotificationLanguage): NotificationPayload {
  const session = context.session(block.sessionId);
  const project = session ? context.project(session) : '';
  const ko = language === 'ko';
  const status = ko ? '시크릿 사용 차단' : 'Secret use blocked';
  const names = block.secrets.length ? `${ko ? '시크릿' : 'Secrets'}: ${clip(block.secrets.slice(0, 3).join(', '), 80)}${block.secrets.length > 3 ? ` +${block.secrets.length - 3}` : ''}` : '';
  return { title: project ? `${project} · ${status}` : status,
    body: [clip(session?.customTitle || session?.agentName || session?.title || '', 80), clip(block.reason, 160), names].filter(Boolean).join('\n'),
    url: `/?session=${encodeURIComponent(session?.id ?? block.sessionId)}`, tag: block.key };
}
/**
 * A following computer's work asked for a secret not shared with it, or found this vault locked. Opening it shows that
 * secret's sharing with a one-tap share to that computer (`client/src/secrets/share-request.ts`), or the vault to open.
 */
export function secretShareMessage(notice: SecretShareNotice, language: NotificationLanguage): NotificationPayload {
  // Names as they are: a secret's name is often an environment variable (`GITHUB_TOKEN`), not text to tidy up.
  const named = (value: string, length: number) => value.length > length ? `${value.slice(0, length - 1)}…` : value;
  const ko = language === 'ko'; const computer = named(notice.nodeName || (ko ? '원격 컴퓨터' : 'A remote computer'), 60);
  if (notice.kind === 'host-locked') return { title: ko ? '시크릿 보관함 잠김' : 'Secret vault locked',
    body: ko ? `${computer} 작업이 시크릿을 쓰려 했지만 이 컴퓨터의 보관함이 잠겨 있습니다. 보관함을 여세요.` : `${computer} needed a secret, but this computer's vault is locked. Open the vault.`,
    url: '/?secretShare=', tag: notice.key };
  const name = named(notice.secretName || notice.secretId || '', 80);
  return { title: ko ? '시크릿 공유 요청' : 'Secret share request',
    body: ko ? `${computer} 작업이 ${name}을(를) 쓰려 합니다. 눌러서 이 머신에 공유하세요.` : `${computer} wants to use ${name}. Tap to share it with that computer.`,
    url: `/?${new URLSearchParams({ secretShare: notice.secretId ?? '', machine: notice.hostId ?? '' })}`, tag: notice.key };
}
function defaultVariant(event: NotificationEvent): NotificationVariant {
  if (event.kind === 'triggerStarted') return 'started';
  if (event.asked) return 'asked';
  if (event.approval) return event.approval.interaction?.type === 'questions' ? 'question' : 'approval';
  return event.run.status === 'error' ? 'failed' : 'done';
}

function validDevice(value: unknown): value is Device {
  const device = value as Device;
  return !!device && typeof device === 'object' && typeof device.endpoint === 'string' && typeof device.id === 'string'
    && typeof device.keys?.p256dh === 'string' && typeof device.keys?.auth === 'string' && typeof device.label === 'string'
    && (device.language === 'ko' || device.language === 'en') && typeof device.events?.runCompleted === 'boolean'
    && typeof device.events?.triggerStarted === 'boolean' && (device.events.runWaiting === undefined || typeof device.events.runWaiting === 'boolean')
    && typeof device.createdAt === 'string';
}

function parseEvents(value: unknown, fallback: NotificationEvents): NotificationEvents {
  if (value === undefined) return fallback;
  const events = value as Record<string, unknown>;
  if (!events || typeof events !== 'object' || Object.keys(events).some(key => !(key in DEFAULT_NOTIFICATION_EVENTS)) || Object.values(events).some(item => typeof item !== 'boolean')) {
    throw new TowerError('invalid', '알림 종류 설정이 올바르지 않습니다.');
  }
  return { ...fallback, ...events as Partial<NotificationEvents> };
}
function parseLanguage(value: unknown, fallback: NotificationLanguage): NotificationLanguage {
  if (value === undefined) return fallback;
  if (value !== 'ko' && value !== 'en') throw new TowerError('invalid', '알림 언어가 올바르지 않습니다.');
  return value;
}
function parseLabel(value: unknown): string {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 80) : 'Browser';
}

/** Browser push notifications for this Tower's owner. The web process watches runs; push services deliver. */
export class NotificationService {
  private readonly path: string;
  private saved?: Saved;
  /** Events handled for good: sent, or decided not to send. Saved, so a restart does not handle them again. */
  private delivered = new Set<string>();
  /** Events being decided or sent right now, with when they happened. Not saved: after a restart they are decided again. */
  private readonly judging = new Map<string, number>();
  private readonly processing = new Set<Promise<void>>();
  private cutoff = Date.now();
  private writes: Promise<void> = Promise.resolve();
  private timer?: ReturnType<typeof setTimeout>;
  /** The next check, when nothing changes before then: a wait goes on in silence. */
  private recheck?: ReturnType<typeof setTimeout>;
  private lastSave = 0;
  private closed = false;
  /** Past the shutdown grace: anything still going neither sends, records nor saves; the next start takes it up. */
  private stopped = false;

  private readonly context: NotificationContext;
  private logins = new LoginWatch({});

  constructor(private readonly stateDir: string, context: NotificationContext, private readonly fetcher: typeof fetch = fetch, private readonly now = Date.now) {
    this.path = join(stateDir, 'notifications.json');
    this.context = withFollowing(context);
  }

  async start(): Promise<void> {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    let raw: unknown;
    try { raw = await readPrivateJson(this.path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const saved = raw as Partial<Saved> | undefined;
    const vapid = saved?.vapid;
    const validKeys = !!vapid && typeof vapid.publicKey === 'string' && typeof vapid.privateKey === 'string' && B64URL.test(vapid.publicKey) && B64URL.test(vapid.privateKey);
    // New keys would leave every existing subscription unusable, so they come only with a fresh list.
    this.saved = validKeys
      // Devices saved before an event kind existed receive it, as a new device would.
      ? { vapid: vapid!, devices: Array.isArray(saved!.devices) ? saved!.devices.filter(validDevice).map(device => ({ ...device, events: { ...DEFAULT_NOTIFICATION_EVENTS, ...device.events } })) : [], ...(saved!.delivered ? { delivered: saved!.delivered } : {}), logins: savedLoginMarks(saved!.logins) }
      : { vapid: generateVapidKeys(), devices: [] };
    this.logins = new LoginWatch(this.saved.logins ??= {});
    const since = Date.parse(this.saved.delivered?.since ?? '');
    const now = this.now();
    this.cutoff = Number.isFinite(since) ? Math.max(since - ARRIVAL_MS, now - CATCH_UP_MS) : now;
    this.delivered = new Set(Array.isArray(this.saved.delivered?.keys) ? this.saved.delivered.keys.filter(key => typeof key === 'string') : []);
    if (!validKeys) await this.save();
    this.check();
  }

  /** Called whenever runs change; checks shortly after, once for a burst of changes. */
  changed(): void {
    if (this.closed || this.timer || !this.saved) return;
    this.timer = setTimeout(() => { this.timer = undefined; this.check(); }, 300);
    this.timer.unref?.();
  }

  check(): void {
    if (this.closed || !this.saved) return;
    const handled = new Set([...this.delivered, ...this.judging.keys()]);
    const events = pendingEvents(this.context.runs(), this.cutoff, handled, this.now());
    // Work the followed Tower announces is decided here not to be sent, for good; a followed computer's own work is not this Tower's at all.
    for (const event of events) {
      if (announced(event.run, this.context)) this.track(event.key, event.at, () => this.handle(event));
      else if (!SCOPED.test(event.run.id)) this.track(event.key, event.at, async () => {});
    }
    for (const block of this.context.secretBlocks?.() ?? []) {
      if (block.at <= this.cutoff || handled.has(block.key)) continue;
      handled.add(block.key);
      this.track(block.key, block.at, () => this.tellOwner(language => secretBlockMessage(block, this.context, language)));
    }
    for (const notice of this.context.secretShares?.() ?? []) {
      if (notice.at <= this.cutoff || handled.has(notice.key)) continue;
      handled.add(notice.key);
      this.track(notice.key, notice.at, () => this.tellOwner(language => secretShareMessage(notice, language)));
    }
    this.checkComputers();
    // The mark moves forward even when nothing happened, so a restart does not announce old work again.
    if (this.now() - this.lastSave > 60_000) void this.save().catch(error => console.error(`Notification state was not saved: ${error instanceof Error ? error.message : String(error)}`));
  }

  /** What stands on this and the joined computers, told once each. */
  private checkComputers(): void {
    const now = this.now(), computers = this.context.computers?.() ?? [];
    // What the followed Tower tells of this computer is settled here without a push, so it is not told late should this one stop following.
    const tell = async (computer: WatchedComputer, message: (language: NotificationLanguage) => NotificationPayload, unshared = false) => {
      if (computer.id || unshared || !this.context.followedHost?.()) await this.tellOwner(message);
    };
    for (const notice of this.logins.due(computers, now)) {
      if (this.judging.has(notice.key)) continue;
      // Back to a saved account whose stage was told before another one was in use: nobody signed in again.
      if (this.delivered.has(notice.key)) { this.logins.told(notice); continue; }
      this.track(notice.key, now, async () => {
        await tell(notice.computer, language => loginMessage(notice, language, now));
        this.logins.told(notice);
      });
    }
    let next = Infinity;
    for (const computer of computers) for (const there of computer.snapshot.sessions) {
      const since = Date.parse(there.waiting?.since ?? '');
      if (!Number.isFinite(since) || there.isSubagent || there.launchedByAgent || there.master || there.closed || there.archiveRequested) continue;
      const session = computer.id ? { ...there, id: scoped(computer.id, there.id) } : there;
      const key = `waiting:${session.id}:${there.waiting!.since}`;
      // Only the newest keys are kept; one that still waits is among them, or it would be told again.
      if (this.delivered.delete(key)) this.delivered.add(key);
      else if (this.judging.has(key)) continue;
      else if (now - since < TERMINAL_WAIT_MS) next = Math.min(next, since + TERMINAL_WAIT_MS - now);
      else this.track(key, now, () => tell(computer, language => terminalWaitMessage(session, computer.id ? projectThere(computer, session) : this.context.project(session), key, language), computer.unshared?.has(there.id)));
    }
    clearTimeout(this.recheck);
    // A joined computer's clock may run ahead, so no longer than a wait lasts.
    this.recheck = Number.isFinite(next) ? setTimeout(() => this.check(), Math.min(next, TERMINAL_WAIT_MS)) : undefined;
    this.recheck?.unref?.();
  }

  /** What waits on the owner goes to the devices that want to hear of that. */
  private async tellOwner(message: (language: NotificationLanguage) => NotificationPayload): Promise<void> {
    await Promise.all(this.saved!.devices.filter(device => device.events.runWaiting).map(device => this.send(device, message(device.language))));
  }

  /** One event being handled: once it ends, sent or not, it is handled for good. */
  private track(key: string, at: number, handle: () => Promise<void>): void {
    this.judging.set(key, at);
    const work = handle().catch(error => console.error(`A notification was not sent: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => {
        if (this.stopped) return;
        this.judging.delete(key);
        this.delivered.add(key);
        this.processing.delete(work);
        void this.save().catch(error => console.error(`Notification state was not saved: ${error instanceof Error ? error.message : String(error)}`));
      });
    this.processing.add(work);
  }

  /**
   * A master's word that an approval still waits on the owner: each is announced once, however often it is said, so a
   * master unsure whether it got through can say it again.
   */
  approvalNotice(body: Record<string, unknown>): { ok: true } {
    this.ready();
    const text = (value: unknown, max: number) => typeof value === 'string' && value && value.length <= max;
    if (!text(body.key, 800) || !text(body.sessionId, 500) || !text(body.title, 500) || !text(body.detail, 4000) || (body.reason !== undefined && !text(body.reason, 4000)) || (body.question !== undefined && body.question !== true)) throw new TowerError('invalid', '승인 알림 형식이 올바르지 않습니다.');
    const notice = body as unknown as ApprovalNotice;
    const key = `approval-notice:${notice.key}`;
    if (this.closed || this.delivered.has(key) || this.judging.has(key)) return { ok: true };
    this.track(key, this.now(), () => this.tellOwner(language => approvalNoticeMessage(notice, this.context, language)));
    return { ok: true };
  }

  /** Decides whether an event still deserves a push, then sends it to the devices that chose its kind. */
  private async handle(event: NotificationEvent): Promise<void> {
    // The master's words come in its own chat and voice: neither its turns ending nor its questions are announced.
    if ((event.kind === 'runCompleted' || event.asked) && this.context.session(event.run.sessionId)?.master) return;
    const variant = await this.variant(event);
    if (variant && !this.stopped) await this.deliver(event, variant);
  }

  private async variant(event: NotificationEvent): Promise<NotificationVariant | undefined> {
    if (event.kind === 'triggerStarted') return 'started';
    const current = () => this.context.runs().find(run => run.id === event.run.id);
    if (event.approval) {
      const approval = event.approval;
      const now = current();
      return now?.status === 'running' && now.approvals?.some(item => item.id === approval.id) ? defaultVariant(event) : undefined;
    }
    const { run } = event;
    if (event.asked) {
      const runs = this.context.runs().filter(other => other.sessionId === run.sessionId);
      const asked = new Map([event.asked, ...runs.flatMap(other => other.asked ?? [])].map(item => [item.id, item]));
      let open = [...asked.values()].sort((a, b) => Date.parse(a.askedAt) - Date.parse(b.askedAt)).flatMap(({ id, askedAt, questions }) => questions.map(question => ({ id, askedAt, question })));
      for (const answer of runs.filter(other => !answersNothing(other)).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))) {
        const taken = new Set(takeAnswered(open.filter(item => item.askedAt <= answer.createdAt), answer.prompt).map(({ item }) => item));
        open = open.filter(item => !taken.has(item));
      }
      return current()?.status !== 'cancelled' && open.some(item => item.id === event.asked!.id) ? 'asked' : undefined;
    }
    // Tower goes on with it by itself: the owner is told when, or nothing once it did, as that turn is announced in turn.
    const next = run.status === 'error' ? limitContinuation(run, this.context.runs()) : undefined;
    if (next) return waitsForLimit(next, this.now()) ? 'limit' : undefined;
    // A failure is always news, even when another message already waits.
    if (run.status === 'error') return 'failed';
    if (followedUp(run, this.context.runs())) return undefined;
    let judged: TurnAttention | undefined;
    if (this.context.attention) {
      const session = this.context.session(run.sessionId);
      const signal = AbortSignal.timeout(ATTENTION_MS);
      // The turn's own output: nothing of another turn, and complete as soon as the turn ends.
      const input: TurnAttentionInput = { request: turnRequest(run, this.context.runs()), output: run.output,
        conversation: session?.customTitle || session?.agentName || session?.title || '', project: session ? this.context.project(session) : '' };
      judged = await within(this.context.attention(input, signal).catch(() => undefined), ATTENTION_MS + 500);
    }
    // The owner may have sent the next message while this was being judged.
    if (followedUp(run, this.context.runs())) return undefined;
    if (judged?.quiet) return undefined;
    return judged?.outcome === 'needsOwner' ? 'needsOwner' : judged?.outcome === 'blocked' ? 'blocked' : 'done';
  }

  overview(): NotificationOverview {
    const saved = this.ready();
    return { publicKey: saved.vapid.publicKey, devices: saved.devices.map(({ endpoint: _, keys: __, ...device }) => device) };
  }

  async subscribe(body: Record<string, unknown>): Promise<NotificationOverview> {
    const saved = this.ready();
    if (Object.keys(body).some(key => !['subscription', 'label', 'language', 'events'].includes(key))) throw new TowerError('invalid', '알림 구독 요청 형식이 올바르지 않습니다.');
    const subscription = body.subscription as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | undefined;
    const endpoint = subscription?.endpoint, p256dh = subscription?.keys?.p256dh, auth = subscription?.keys?.auth;
    let url: URL | undefined;
    try { url = typeof endpoint === 'string' && endpoint.length <= 2048 ? new URL(endpoint) : undefined; } catch { /* Checked below. */ }
    if (!url || url.protocol !== 'https:' || url.username || url.password || typeof p256dh !== 'string' || typeof auth !== 'string'
      || !B64URL.test(p256dh) || !B64URL.test(auth) || Buffer.from(p256dh, 'base64url').length !== 65 || Buffer.from(auth, 'base64url').length !== 16) {
      throw new TowerError('invalid', '브라우저 알림 구독 정보가 올바르지 않습니다.');
    }
    const id = deviceId(endpoint as string);
    const existing = saved.devices.find(device => device.id === id);
    const device: Device = {
      id, endpoint: endpoint as string, keys: { p256dh, auth }, label: parseLabel(body.label),
      language: parseLanguage(body.language, existing?.language ?? 'ko'),
      events: parseEvents(body.events, existing?.events ?? DEFAULT_NOTIFICATION_EVENTS),
      createdAt: existing?.createdAt ?? new Date(this.now()).toISOString(),
    };
    if (!existing && saved.devices.length >= MAX_DEVICES) throw new TowerError('conflict', `알림 기기는 최대 ${MAX_DEVICES}개까지 등록할 수 있습니다. 사용하지 않는 기기를 먼저 삭제하세요.`);
    saved.devices = existing ? saved.devices.map(item => item.id === id ? device : item) : [...saved.devices, device];
    await this.save();
    return this.overview();
  }

  async update(body: Record<string, unknown>): Promise<NotificationOverview> {
    const saved = this.ready();
    if (Object.keys(body).some(key => !['id', 'events', 'language'].includes(key))) throw new TowerError('invalid', '알림 설정 요청 형식이 올바르지 않습니다.');
    const device = saved.devices.find(item => item.id === body.id);
    if (!device) throw new TowerError('not-found', '알림 기기를 찾을 수 없습니다.');
    device.events = parseEvents(body.events, device.events);
    device.language = parseLanguage(body.language, device.language);
    await this.save();
    return this.overview();
  }

  async remove(body: Record<string, unknown>): Promise<NotificationOverview> {
    const saved = this.ready();
    if (Object.keys(body).some(key => key !== 'id') || typeof body.id !== 'string') throw new TowerError('invalid', '삭제할 알림 기기를 지정하세요.');
    saved.devices = saved.devices.filter(item => item.id !== body.id);
    await this.save();
    return this.overview();
  }

  async test(body: Record<string, unknown>): Promise<NotificationOverview> {
    const saved = this.ready();
    if (Object.keys(body).some(key => key !== 'id') || typeof body.id !== 'string') throw new TowerError('invalid', '테스트할 알림 기기를 지정하세요.');
    const device = saved.devices.find(item => item.id === body.id);
    if (!device) throw new TowerError('not-found', '알림 기기를 찾을 수 없습니다.');
    const ko = device.language === 'ko';
    const result = await this.send(device, { title: 'Agent Session Tower', body: ko ? '이 기기에서 알림을 받을 수 있습니다.' : 'This device can receive notifications.', url: '/', tag: 'test' });
    if (result !== 'sent') throw new TowerError('upstream', device.lastError || '알림을 보내지 못했습니다.');
    return this.overview();
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    clearTimeout(this.recheck);
    // Shutting down waits a moment for pushes being decided or sent. Any still going stay unhandled in the saved
    // state, so the next start takes them up again rather than losing them.
    // The wait keeps the process alive: shutdown must not end before the state below is saved.
    let grace: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.allSettled([...this.processing]), new Promise(resolve => { grace = setTimeout(resolve, CLOSE_WAIT_MS); })]);
    clearTimeout(grace);
    this.stopped = true;
    if (this.saved) await this.save().catch(() => {});
    await this.writes;
  }

  private ready(): Saved {
    if (!this.saved) throw new TowerError('unavailable', '알림을 사용할 수 없습니다.');
    return this.saved;
  }

  private async deliver(event: NotificationEvent, variant: NotificationVariant): Promise<void> {
    const devices = this.saved!.devices.filter(device => device.events[event.kind]);
    await Promise.all(devices.map(device => this.send(device, notificationMessage(event, this.context, device.language, variant))));
  }

  private async send(device: Device, payload: NotificationPayload): Promise<PushResult> {
    let result: PushResult;
    let error = '';
    try { result = await sendPush(device, payload, this.saved!.vapid, SUBJECT, this.fetcher); }
    catch (cause) { result = 'failed'; error = cause instanceof Error ? cause.message : String(cause); }
    // The browser dropped this subscription; it subscribes again the next time its page opens.
    if (this.stopped) return result;
    if (result === 'gone') this.saved!.devices = this.saved!.devices.filter(item => item.id !== device.id);
    else if (result === 'sent') { device.lastSentAt = new Date(this.now()).toISOString(); delete device.lastError; }
    else device.lastError = error || '푸시 서비스가 알림을 거부했습니다.';
    if (result !== 'sent') await this.save().catch(() => {});
    return result;
  }

  private save(): Promise<void> {
    const saved = this.saved!;
    this.lastSave = this.now();
    const kept = [...this.delivered].slice(-KEPT_KEYS);
    this.delivered = new Set(kept);
    // Events still being decided are not handled yet: the mark stays before them so a restart takes them up again.
    const since = Math.min(this.now(), ...this.judging.values());
    saved.delivered = { since: new Date(since).toISOString(), keys: kept };
    const data = `${JSON.stringify(saved)}\n`;
    const write = this.writes.then(() => writePrivateJson(this.path, data));
    this.writes = write.catch(() => {});
    return write;
  }
}
