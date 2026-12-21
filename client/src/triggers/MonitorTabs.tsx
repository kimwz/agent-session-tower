import { useId, type KeyboardEvent } from 'react';
import { CalendarClock, CircleDot, Globe, Slack, Zap, type LucideIcon } from 'lucide-react';
import { useI18n } from '../i18n/i18n';
import { monitorCountText, type MonitorTab, type MonitorTabId } from './trigger-monitor';

const TABS: Record<MonitorTabId, { label: string; Icon: LucideIcon }> = {
  slack: { label: 'Slack', Icon: Slack }, schedule: { label: '예약', Icon: CalendarClock }, github: { label: 'GitHub', Icon: CircleDot }, http: { label: 'HTTP', Icon: Globe }, other: { label: '기타', Icon: Zap },
};

/** What an empty tab says; runs are only known to be missing from history once all of it was read. */
export function emptyTabText(tab: Pick<MonitorTab, 'id' | 'more'>): string {
  return tab.id === 'slack' ? '아직 받은 멘션이 없습니다.' : tab.more ? '최근 실행에는 없습니다. 더 보면 이전 기록에서 찾습니다.'
    : tab.id === 'schedule' ? '아직 트리거가 실행되지 않았습니다. 트리거는 설정의 트리거에서 만듭니다.' : '남아 있는 실행 기록이 없습니다.';
}

/** The trigger monitor's tabs, in the canvas lane and in its panel: how much each holds, and whether it needs a look. */
export function MonitorTabs({ tabs, tab, onPick, panelId, className = '' }: { tabs: MonitorTab[]; tab: MonitorTabId; onPick: (id: MonitorTabId) => void; panelId?: string; className?: string }) {
  const { t } = useI18n();
  const ownId = useId();
  /** With a panel, tab ids follow its id so that the panel can name its tab. */
  const id = panelId ?? ownId;
  const move = (event: KeyboardEvent) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const index = tabs.findIndex(item => item.id === tab);
    const next = tabs[(index + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
    onPick(next.id);
    document.getElementById(`${id}-${next.id}`)?.focus();
  };
  return <div className={`monitor-tabs ${className}`} role="tablist" aria-label={t('트리거 종류')} onKeyDown={move}>
    {tabs.map(item => {
      const { label, Icon } = TABS[item.id];
      const count = monitorCountText(item);
      const state = item.failed ? 'failed' : item.unread ? 'unread' : item.working ? 'working' : '';
      const description = [t(label), count, item.working ? t('{0}개 작업 중', { 0: item.working }) : '', item.unread ? t('{0}개 읽지 않음', { 0: item.unread }) : '', item.failed ? t('{0}개 실패', { 0: item.failed }) : ''].filter(Boolean).join(' · ');
      return <button key={item.id} id={`${id}-${item.id}`} type="button" role="tab" aria-selected={item.id === tab} aria-controls={panelId} tabIndex={item.id === tab ? 0 : -1}
        title={description} aria-label={description} onClick={() => onPick(item.id)}>
        <Icon size={13} /><span>{t(label)}</span>{count && <small>{count}</small>}{state && <i className={state} aria-hidden="true" />}
      </button>;
    })}
  </div>;
}
