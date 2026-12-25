import { useState } from 'react';
import { ChevronDown, LoaderCircle, ShieldX } from 'lucide-react';
import type { Run, RunDenial } from '../../../shared/types';
import { MAX_RUN_DENIALS } from '../../../shared/run-denials';
import { clockTime } from '../common/lib';
import { translate as t, translateMessage, useI18n } from '../i18n/i18n';
import { approveDeniedRetry } from './chat-approvals';

/**
 * The conversation's latest turn, when some of its actions were refused. Only a run that started is one: not a message
 * taken back while it waited, nor one inserted into a turn.
 */
export function refusedTurn(runs: readonly Run[]): Run | undefined {
  let latest: Run | undefined, latestAt = -Infinity;
  for (const run of runs) {
    const at = run.startedAt && !run.steering ? Date.parse(run.startedAt) : NaN;
    if (at >= latestAt) { latest = run; latestAt = at; }
  }
  return latest?.denied?.length ? latest : undefined;
}

/** What a turn was not allowed to do without the owner being asked: one line, opened to read each action and why. */
export function DeniedActions({ runId, denied, token, disabled = false, onSnapshotRefresh }: {
  runId: string; denied: readonly RunDenial[]; token: string; disabled?: boolean; onSnapshotRefresh: () => void;
}) {
  useI18n();
  const [sending, setSending] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const count = { 0: denied.length };

  async function retry(id: string) {
    if (sending) return;
    setSending(id); setErrors(previous => ({ ...previous, [id]: '' }));
    try { await approveDeniedRetry(runId, id, token); }
    catch (error) { setErrors(previous => ({ ...previous, [id]: error instanceof Error ? error.message : t('재시도 승인을 보내지 못했습니다.') })); }
    finally { setSending(''); onSnapshotRefresh(); }
  }

  // It stands at the end of the chat, where what it opens would stay below the edge.
  return <details className="denied-actions" onToggle={event => { if (event.currentTarget.open) event.currentTarget.scrollIntoView({ block: 'nearest' }); }}>
    <summary><ShieldX size={12} aria-hidden="true" /><span>{denied.every(item => item.auto) ? t('자동으로 거부된 동작 {0}개', count) : t('거부된 동작 {0}개', count)}</span>
      {denied.length >= MAX_RUN_DENIALS && <small>{t('최근 것만 표시')}</small>}
      {denied.some(item => item.retry === 'open') && <small className="denied-actions-offer">{t('재시도 승인 가능')}</small>}
      <ChevronDown size={12} aria-hidden="true" /></summary>
    <ol>{denied.map(item => <li key={item.id}>
      <div className="denied-action-heading"><strong>{item.tool}</strong><span>{item.auto ? t('자동 거부') : t('거부됨')}</span><time dateTime={item.at}>{clockTime(item.at)}</time></div>
      {item.detail && <pre>{item.detail}</pre>}
      {item.cwd && <p>{t('실행 폴더')} <code>{item.cwd}</code></p>}
      {item.reason && <p>{item.reason}</p>}
      {item.retry === 'open' && <div className="denied-action-retry"><small>{t('승인하면 에이전트가 이 동작만 한 번 더 시도할 수 있습니다. 다시 검토를 거칩니다.')}</small>
        <button type="button" disabled={disabled || !token || !!sending} onClick={() => { void retry(item.id); }}>{sending === item.id && <LoaderCircle size={11} className="spin" aria-hidden="true" />}{t('한 번 재시도 승인')}</button></div>}
      {item.retry === 'approved' && <small>{t('재시도를 한 번 승인했습니다.')}</small>}
      {errors[item.id] && <p className="run-approval-error" role="alert">{translateMessage(errors[item.id])}</p>}
    </li>)}</ol>
  </details>;
}
