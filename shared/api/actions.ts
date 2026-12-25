import { TowerError } from '../errors.js';
import type { RemoteAction } from '../link.js';
import { normalizeSessionTitle } from '../session-title.js';
import type { Run, RunApprovalResponse, Session, SessionCompaction, TaskOutput } from '../types.js';

type Body = Record<string, unknown>;
/** What an action's answer holds, under the name of its kind. */
export interface ActionAnswers { session: Session; run: Run; compaction: SessionCompaction | null; log: TaskOutput; ok: true }

interface Action<Input, Kind extends keyof ActionAnswers> {
  /** After `/api/`; the first `:part` is the conversation or run it is about. Always a POST. */
  path: string;
  /** Its ids are a provider's own and may hold an encoded slash, so its path is matched as sent instead of decoded. */
  raw?: true;
  /** Checks the body; throws what the page is told. */
  body(body: Body): Input;
  /** What a joined computer takes instead, where a controller may say more than a page. */
  joinedBody?(body: Body): Input;
  answer: Kind;
  status?: 202;
  /**
   * Who may, when not everyone who may write: `owner` is no agent, `owner-page` only the owner's own page. Both are
   * decided where the page is, before a request crosses a link; a joined computer also asks for proof of the second.
   */
  who?: 'owner' | 'owner-page';
  /** What whoever may not is told. */
  refused?: string;
  /** What is said while this Tower cannot do it. */
  unavailable: string;
  /** How a joined computer records it, and which way it went; never what was in it. None for what only reads (see `readsOnly`). */
  note?: RemoteAction;
  noteDetail?(input: Input): string;
  /** Starts work, so a joined computer asks for a request ID, and that the conversation's folder is still shared. */
  startsWork?: true;
  /** For the agents' list of routes: the body, then what it does. None for what no agent may do. */
  text?: string;
}
const action = <Input, Kind extends keyof ActionAnswers>(definition: Action<Input, Kind>) => definition;

const invalid = (message: string) => new TowerError('invalid', message);
const ignored = (): undefined => undefined;
const empty = (message: string) => (body: Body): undefined => { if (Object.keys(body).length) throw invalid(message); };

const APPROVAL_REFUSED = '승인 응답 형식이 올바르지 않습니다. 실행 내용은 변경할 수 없습니다.', STEER_REFUSED = '끼워넣기 요청의 내용은 변경할 수 없습니다.';
/** Accept one unambiguous response envelope; provider code validates its pending schema. */
function approvalResponse(body: Body): RunApprovalResponse {
  const record = (value: unknown): value is Body => !!value && typeof value === 'object' && !Array.isArray(value);
  const keys = Object.keys(body);
  if (keys.length === 1 && (body.decision === 'allow' || body.decision === 'deny')) return body.decision;
  if (keys.length === 1 && record(body.answers) && Object.values(body.answers).every(answer => record(answer)
    && Object.keys(answer).length === 1 && Array.isArray(answer.answers) && answer.answers.every(value => typeof value === 'string'))) {
    return body as Extract<RunApprovalResponse, { answers: unknown }>;
  }
  if (keys.length === 2 && keys.includes('action') && keys.includes('content')
    && (body.action === 'accept' || body.action === 'decline' || body.action === 'cancel')
    && (body.content === null || record(body.content)) && (body.action === 'accept' || body.content === null)) {
    return body as Extract<RunApprovalResponse, { action: unknown }>;
  }
  throw invalid(APPROVAL_REFUSED);
}
/** How an approval was answered; never what was answered. */
const answerKind = (response: RunApprovalResponse) => typeof response === 'string' ? response : 'answers' in response ? 'answers' : response.action;
/** The only thing a controller may add is the one turn it judged the message against. */
function steerTarget(body: Body): { targetRunId: string } | undefined {
  const { targetRunId, ...rest } = body;
  if (Object.keys(rest).length || ('targetRunId' in body && (typeof targetRunId !== 'string' || !targetRunId))) throw invalid(STEER_REFUSED);
  return typeof targetRunId === 'string' ? { targetRunId } : undefined;
}

const CLOSING = { body: ignored, answer: 'session', unavailable: '세션 표시 상태를 저장할 수 없습니다.' } as const;
const COMPACTING = { body: empty('압축 요청의 본문은 비워 두세요.'), answer: 'compaction', who: 'owner', refused: '세션 압축은 소유자만 할 수 있습니다.', unavailable: '세션을 압축할 수 없습니다.' } as const;
const DECIDING = { raw: true, answer: 'run', unavailable: '이 실행기의 승인 요청을 처리할 수 없습니다.', note: 'approval' } as const;
/** The provider's own name for a task, and its log may show what a command printed: for the owner's own page alone. */
const TASK = { raw: true, body: ignored, who: 'owner-page', refused: '백그라운드 작업은 소유자의 화면에서만 다룰 수 있습니다.', unavailable: '이 실행기는 백그라운드 작업을 하나씩 다룰 수 없습니다.' } as const;

/**
 * What a page does to one conversation or run, on this computer or a joined one. The routes of both computers, who may,
 * a joined computer's sharing checks and its record, the page's calls and the agents' list of routes all come from the
 * one definition here. Only such buttons belong here: whatever else Tower does goes in operations.ts, which agents and
 * joined computers call by name.
 */
export const ACTIONS = {
  'sessions.setTitle': action({ path: 'sessions/:id/title', body: body => normalizeSessionTitle(body.title), answer: 'session', unavailable: '제목을 저장할 수 없습니다.', note: 'title', text: '{title} — name a conversation.' }),
  'sessions.close': action({ path: 'sessions/:id/close', ...CLOSING, note: 'close',
    text: '{} — close a conversation: it is hidden, and what its agent planned to do in it later is cancelled. Its access to secrets, the permission rules made for it alone and the git worktrees it is done with go too, and reopening brings none of that back.' }),
  'sessions.reopen': action({ path: 'sessions/:id/reopen', ...CLOSING, note: 'reopen', text: '{} — show a closed one again.' }),
  'sessions.acknowledge': action({ path: 'sessions/:id/acknowledge', body: ignored, answer: 'session', unavailable: '세션 상태를 저장할 수 없습니다.', note: 'acknowledge', text: '{} — mark a finished turn seen.' }),
  'sessions.compact': action({ path: 'sessions/:id/compaction', ...COMPACTING, status: 202, startsWork: true, note: 'compact' }),
  'sessions.cancelCompaction': action({ path: 'sessions/:id/compaction/cancel', ...COMPACTING, note: 'compact-cancel' }),
  'runs.cancel': action({ path: 'runs/:runId/cancel', body: ignored, answer: 'ok', unavailable: '작업을 중지할 수 없습니다.', note: 'cancel', text: '{} — stop a running request. Only when the owner asked to stop it.' }),
  'runs.steer': action({ path: 'runs/:runId/steer', body: (body): ReturnType<typeof steerTarget> => empty(STEER_REFUSED)(body), joinedBody: steerTarget, answer: 'run', unavailable: '이 실행기는 요청 끼워넣기를 지원하지 않습니다.', note: 'steer', text: '{} — insert a queued message into the running turn now.' }),
  // Its words go back to the composer they were written in, so no agent has a use for it.
  'runs.takeBack': action({ path: 'runs/:runId/take-back', body: ignored, answer: 'run', who: 'owner', refused: '대기 메시지는 소유자만 고칠 수 있습니다.', unavailable: '이 실행기는 대기 메시지 수정을 지원하지 않습니다.', note: 'take-back' }),
  'runs.resume': action({ path: 'runs/:runId/resume', body: ignored, answer: 'run', unavailable: '이 실행기는 한도 대기 작업을 지원하지 않습니다.', note: 'resume',
    text: '{} — a queued run with scheduled.resume "limit" waits for the provider\'s usage limit to reset (scheduled.at); start it now, only when the owner asked. Cancel takes it back.' }),
  'runs.dismiss': action({ path: 'runs/:runId/dismiss', body: ignored, answer: 'ok', unavailable: '실패 기록을 지울 수 없습니다.', note: 'dismiss', text: '{} — hide a failed run.' }),
  'runs.answerApproval': action({ path: 'runs/:runId/approvals/:approvalId', ...DECIDING, body: approvalResponse, noteDetail: answerKind,
    text: '{decision:"allow"|"deny"} or {answers:{[question]:{answers:[...]}}} or {action:"accept"|"decline"|"cancel", content} — the approval id as the run gives it, URL-encoded.' }),
  // The provider's reviewer said no: only the owner overrules it, never the master, an agent or a program on this computer.
  'runs.retryDenied': action({ path: 'runs/:runId/denials/:denialId/approve', ...DECIDING, body: empty('재시도 승인 요청의 본문은 비워 두세요.'), who: 'owner-page', refused: '거부된 동작의 재시도는 소유자의 화면에서만 승인할 수 있습니다.', noteDetail: () => 'retry' }),
  'runs.stopTask': action({ path: 'runs/:runId/tasks/:taskId/stop', ...TASK, answer: 'ok', note: 'task-stop' }),
  // It changes nothing, but a page's GET names no origin, and only a page that does can be told to be the owner's.
  'runs.taskOutput': action({ path: 'runs/:runId/tasks/:taskId/output', ...TASK, answer: 'log' }),
};
export type ActionName = keyof typeof ACTIONS;
export type ActionInput<Name extends ActionName> = ReturnType<typeof ACTIONS[Name]['body']>;
export type ActionKind<Name extends ActionName> = typeof ACTIONS[Name]['answer'];

/** Whether it changes nothing: it is recorded nowhere, and uses up nobody's changes a minute. */
export const readsOnly = (name: ActionName): boolean => !ACTIONS[name].note;

const ROUTES = (Object.keys(ACTIONS) as ActionName[]).map(name => ({ name, raw: ACTIONS[name].raw, pattern: new RegExp(`^/api/${ACTIONS[name].path.replace(/:\w+/g, '([^/]+)')}$`) }));
/** The action a POST to this path asks for, and what it names. `pathname` is the path as sent, still encoded. */
export function actionAt(pathname: string): { name: ActionName; ids: string[] } | undefined {
  let path: string;
  try { path = decodeURIComponent(pathname); } catch { return undefined; } // best-effort: a path that cannot be read names no action
  for (const { name, raw, pattern } of ROUTES) {
    const ids = pattern.exec(raw ? pathname : path)?.slice(1);
    if (ids) return { name, ids: raw ? ids.map(decodeURIComponent) : ids };
  }
  return undefined;
}
/** Where an action is asked for; `ids` in the order its path names them. */
export function actionPath(name: ActionName, ...ids: string[]): string {
  return `/api/${ACTIONS[name].path.replace(/:\w+/g, () => encodeURIComponent(ids.shift() ?? ''))}`;
}
/** The actions agents may ask for, as their list of routes shows them. */
export const actionsText = () => ROUTES.flatMap(({ name }) => ACTIONS[name].text ? [`- POST /api/${ACTIONS[name].path.replace(/:(\w+)/g, '{$1}')} ${ACTIONS[name].text}`] : []).join('\n');
