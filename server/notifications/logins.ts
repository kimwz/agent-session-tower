import { SLOWEST_READING_MS } from '../providers/capabilities.js';
import { daysLeft, LOGIN_STAGES, loginStage, type LoginStage } from '../../shared/login-end.js';
import type { NotificationLanguage, NotificationPayload } from '../../shared/notifications.js';
import type { Provider } from '../../shared/types.js';
import type { WatchedComputer } from './service.js';

/**
 * What was told of one sign-in. Claude's states when it ends, and is told of as that comes near; Codex's states nothing, so
 * a mark says it was seen signed in, and it is told of only once that is over.
 */
export interface LoginMark { endsAt?: string; told?: LoginStage }
/** A sign-in the owner must make again, or soon must. */
export interface LoginNotice { key: string; mark: LoginMark; provider: Provider; computer: WatchedComputer; stage: LoginStage; endsAt?: string }

/** One refusal says little about Codex's sign-in; only one that lasts this long is told. */
const SIGNED_OUT_MS = 10 * 60_000;
/** Without a reading for this long (a computer asleep or out of reach), how long it lasted is not known. Readings that keep failing are up to half of it apart. */
const UNSEEN_MS = 2 * SLOWEST_READING_MS;
/** The same sign-in's date may be written again seconds off; one further away is another sign-in, also when two accounts were signed in one after the other. */
const SAME_LOGIN_MS = 5 * 60_000;

/** Decides when a computer's sign-ins are told of: each stage once, over restarts, and again only after a new sign-in. */
export class LoginWatch {
  private readonly signedOut = new Map<string, { since: number; seen: number }>();
  constructor(readonly marks: Record<string, LoginMark>) {}

  /** What there is to tell now, until `told` settles it. Of stages that passed unseen, only the current one is told. */
  due(computers: readonly WatchedComputer[], now: number): LoginNotice[] {
    return computers.flatMap(computer => [this.claude(computer, now), this.codex(computer)]).filter(notice => notice !== undefined);
  }
  /** Settles it for the sign-in it was about: one made meanwhile has a mark of its own. */
  told(notice: LoginNotice): void { notice.mark.told = notice.stage; }

  private claude(computer: WatchedComputer, now: number): LoginNotice | undefined {
    const endsAt = computer.snapshot.providers.find(item => item.provider === 'claude')?.loginEndsAt;
    const ends = Date.parse(endsAt ?? '');
    // Not signed in without a date can also be an access token that only waits to be renewed: only the date says it is over.
    if (!endsAt || !Number.isFinite(ends)) return undefined;
    const login = `${computer.id ?? 'here'}/claude`;
    const last = this.marks[login];
    const mark: LoginMark = last?.endsAt && Math.abs(Date.parse(last.endsAt) - ends) <= SAME_LOGIN_MS ? last : { endsAt };
    this.marks[login] = mark;
    const stage = loginStage(endsAt, now);
    if (!stage || (mark.told && LOGIN_STAGES.indexOf(stage) <= LOGIN_STAGES.indexOf(mark.told))) return undefined;
    const about = new Date(Math.round(Date.parse(mark.endsAt!) / SAME_LOGIN_MS) * SAME_LOGIN_MS).toISOString();
    return { key: `login:${login}:${about}:${stage}`, mark, provider: 'claude', computer, stage, endsAt };
  }

  /** By the times of the readings alone: whatever else changes meanwhile, the same reading never counts as a later one. */
  private codex(computer: WatchedComputer): LoginNotice | undefined {
    const login = `${computer.id ?? 'here'}/codex`, reading = computer.codexLogin, at = Date.parse(reading?.readAt ?? '');
    if (!reading || !Number.isFinite(at)) return undefined;
    if (reading.state === 'ok') {
      this.signedOut.delete(login);
      this.marks[login] = {};
      return undefined;
    }
    // A computer without Codex says `missing` too.
    const out = reading.state === 'missing' && computer.snapshot.providers.some(item => item.provider === 'codex' && item.available);
    const mark = this.marks[login];
    if (!out || !mark || mark.told) return undefined;
    const last = this.signedOut.get(login);
    const since = last && Math.abs(at - last.seen) <= UNSEEN_MS ? last.since : at;
    this.signedOut.set(login, { since, seen: at });
    return at - since > SIGNED_OUT_MS ? { key: `login:${login}:${since}`, mark, provider: 'codex', computer, stage: 'ended' } : undefined;
  }
}

/** The marks as saved, without anything that is none. */
export function savedLoginMarks(value: unknown): Record<string, LoginMark> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value as Record<string, Partial<LoginMark> | null>).flatMap(([login, mark]) => mark && typeof mark === 'object' ? [[login, {
    ...(typeof mark.endsAt === 'string' && Number.isFinite(Date.parse(mark.endsAt)) ? { endsAt: mark.endsAt } : {}),
    ...(LOGIN_STAGES.includes(mark.told as LoginStage) ? { told: mark.told } : {}) }]] : []));
}

/** Which computer, which CLI and how long is left; nothing of the account. */
export function loginMessage(notice: LoginNotice, language: NotificationLanguage, now: number): NotificationPayload {
  const ko = language === 'ko', name = notice.provider === 'claude' ? 'Claude' : 'Codex', computer = notice.computer.name;
  const over = notice.stage === 'ended';
  const days = notice.stage === 'week' ? daysLeft(notice.endsAt!, now) : undefined;
  const body = ko
    ? over ? `${computer}의 ${name} 로그인이 끝났습니다. 다시 로그인해야 그 컴퓨터에서 ${name} 작업을 할 수 있습니다.`
      : `${computer}의 ${name} 로그인이 ${days ? `${days}일 뒤` : '하루 안에'} 끝납니다. 그 전에 다시 로그인하세요.`
    : over ? `The ${name} sign-in on ${computer} has ended. Sign in there again to work with ${name}.`
      : `The ${name} sign-in on ${computer} ends ${days ? `in ${days} days` : 'within a day'}. Sign in again before then.`;
  return { title: ko ? over ? '로그인 만료' : '로그인 만료 예정' : over ? 'Sign-in ended' : 'Sign-in ends soon', body, url: '/', tag: notice.key };
}
