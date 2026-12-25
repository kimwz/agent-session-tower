import type { ProviderAccount, ProviderUsage, UsageWindow } from '../../../shared/types';
import { loginStage } from '../../../shared/login-end';
import { calendarDay } from '../common/lib';
import { translate as t } from '../i18n/i18n';

export function usageWindows(usage?: ProviderUsage): UsageWindow[] {
  if (usage?.status !== 'available' && !usage?.stale) return [];
  return (usage?.windows || []).filter(window => Number.isFinite(window.usedPercent) && window.usedPercent >= 0)
    .sort((a, b) => (a.windowMinutes ?? Infinity) - (b.windowMinutes ?? Infinity));
}
/** `ka***@example.com · Max`; the server masks the email before it reaches the page. */
export function accountLabel(account?: ProviderAccount): string | undefined {
  const plan = account?.plan === 'api_key' ? t('API 키') : account?.plan?.split('_').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
  return [account?.email, plan].filter(Boolean).join(' · ') || undefined;
}
/** Until when the account is signed in; `near` from a week before, when the owner is told of it too. */
export function loginEnd(endsAt: string | undefined, now: number): { text: string; near: boolean } | undefined {
  const day = calendarDay(endsAt ?? '');
  if (!day) return undefined;
  const stage = loginStage(endsAt, now);
  return { text: stage === 'ended' ? t('로그인이 {0}에 끝났습니다. 다시 로그인하세요.', { 0: day }) : t('로그인 {0}까지', { 0: day }), near: stage !== undefined };
}
export function usageWindowLabel(window: UsageWindow): string {
  if (window.id === 'seven_day_sonnet') return t('주간 · Sonnet');
  if (window.id === 'seven_day_opus') return t('주간 · Opus');
  if (window.windowMinutes === 300 || window.id === 'five_hour') return t('5시간');
  if (window.windowMinutes === 10080 || window.id === 'seven_day') return t('주간');
  if (window.windowMinutes && window.windowMinutes % 1440 === 0) return t('{0}일', { 0: window.windowMinutes / 1440 });
  if (window.windowMinutes && window.windowMinutes % 60 === 0) return t('{0}시간', { 0: window.windowMinutes / 60 });
  if (window.windowMinutes) return t('{0}분', { 0: window.windowMinutes });
  return window.id === 'primary' ? t('기본 한도') : window.id === 'secondary' ? t('추가 한도') : window.id;
}
export function usageUnavailableReason(usage?: ProviderUsage): string {
  if (usage?.status === 'loading') return t('사용량 확인 중');
  switch (usage?.reason) {
    case 'not_signed_in': return t('에이전트에 로그인하면 사용량을 확인할 수 있습니다.');
    case 'not_supported': return t('이 계정은 사용량 조회를 지원하지 않습니다.');
    case 'credentials_unavailable': return t('기존 로그인 정보를 읽을 수 없습니다.');
    case 'rate_limited': return t('사용량 조회 한도에 도달했습니다. 잠시 후 다시 확인합니다.');
    case 'unreachable': return t('사용량 서비스에 연결할 수 없습니다.');
    case 'no_data': return t('계정 사용량 정보가 아직 없습니다.');
    default: return t('사용량을 확인할 수 없습니다.');
  }
}
export function usagePercent(value: number): string {
  return `${Math.round(value)}%`;
}
/** How far the current window has run, from its length and reset time; undefined when either is unknown. */
export function usageElapsedPercent(window: UsageWindow, now = Date.now()): number | undefined {
  const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  if (!window.windowMinutes || !Number.isFinite(resetsAt)) return undefined;
  const length = window.windowMinutes * 60_000;
  return Math.min(100, Math.max(0, (now - (resetsAt - length)) / length * 100));
}
/** Usage has outrun the time that has passed in its window. */
export function usageAheadOfTime(window: UsageWindow, elapsed?: number): boolean {
  return elapsed !== undefined && window.usedPercent > elapsed;
}
