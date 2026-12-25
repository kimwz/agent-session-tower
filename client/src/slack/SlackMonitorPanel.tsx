import { SlackTonePanel } from './SlackTonePanel';
import { slackCardState } from './slack-read-state';
import { useState } from 'react';
import { CornerUpRight } from 'lucide-react';
import type { SlackStatusSummary, SlackWorkflow, SlackWorkflowSummary } from '../../../shared/slack';
import type { AutoPromptJob } from '../../../shared/types';
import { SessionTail } from '../chat/SessionTail';
import { SLACK_PAGE_SIZE, visibleSlackMentions } from '../graph/slack-graph';
import { useI18n, translateMessage } from '../i18n/i18n';
import { SlackRecordPending, SlackReplyProposals } from './SlackReplyProposals';
import { slackMentionTitle, slackWorkflowLabel, slackWorkflowWorking } from './slack-monitor';
import { useSlackWorkflow } from './use-slack-monitor';
import { useSlackRecordRead } from './use-slack-read-state';

const FOLLOW_UP_LABELS: Record<NonNullable<SlackWorkflow['followUps']>[number]['status'], string> = { received: '판단 대기', pending: '대화에 전달 대기', delivering: '대화에 전달 중', delivered: '대화에 전달함', skipped: '전달하지 않음', error: '오류', uncertain: '작업 접수 확인 필요' };

/** Slack's part of the trigger monitor: the connection, reply tone and received mentions. */
export function SlackOverview({ slack, token, unreadIds, onSelectMention }: { slack: SlackStatusSummary | null; token: string; unreadIds?: ReadonlySet<string>; onSelectMention: (id: string) => void }) {
  const { t } = useI18n();
  const [mentionLimit, setMentionLimit] = useState(SLACK_PAGE_SIZE);
  return <>
    {slack?.connected && <SlackTonePanel key={`${slack.account?.teamId}:${slack.account?.userId}`} slack={slack} token={token} />}
    {slack?.account && <p>{slack.account.teamName} · {slack.account.userName}</p>}
    <p>{slack?.connected ? slack.enabled ? t('멘션 감시 중') : t('멘션 감시 꺼짐') : t('Slack 연결 없음')}</p>
    {slack?.error && <p role="alert">{translateMessage(slack.error)}</p>}
    {!slack?.events.length && <p>{t('아직 받은 멘션이 없습니다.')}</p>}
    {visibleSlackMentions(slack?.events || [], mentionLimit).map(event => { const state = slackCardState(event, !!unreadIds?.has(event.id));
      return <button key={event.id} className={`slack-monitor-entry ${state}`} onClick={() => onSelectMention(event.id)}><strong>{slackMentionTitle(event)}{state === 'replied' && <CornerUpRight className="slack-replied-mark" size={13} aria-label={t('Slack에 전송됨')} />}</strong><span>{slackWorkflowLabel(event.status)}</span><time>{new Date(event.activityAt).toLocaleString()}</time></button>; })}
    {slack && slack.events.length > mentionLimit && <button className="slack-monitor-back" onClick={() => setMentionLimit(limit => limit + SLACK_PAGE_SIZE)}>{t('멘션 더 보기')} ({slack.events.length - mentionLimit})</button>}
  </>;
}

/** One Slack mention: what came in, what the agent decided, and the conversation that did the work. */
export function SlackMentionDetail({ workflow, job, token, connected, onRead, onNavigate }: { workflow: SlackWorkflowSummary; job?: AutoPromptJob; token: string; connected: boolean; onRead?: () => void; onNavigate: (id: string) => void }) {
  const { t } = useI18n();
  const { workflow: record, error, refresh } = useSlackWorkflow(workflow.id, connected);
  useSlackRecordRead(record, workflow.revision, onRead);
  const sessionId = workflow.sessionId || job?.sessionId;
  return <>
    {record ? <SlackWorkflowRecord key={record.id} token={token} workflow={record} job={job} /> : <SlackWorkflowPreview workflow={workflow} />}
    {(!record || error) && <SlackRecordPending error={error} onRetry={() => void refresh()} />}
    {sessionId ? <SessionTail sessionId={sessionId} selection={workflow.id} onNavigate={onNavigate} /> : <p>{t('아직 실행 세션이 생성되지 않았습니다.')}</p>}
  </>;
}

/** What the list already knows of a mention, until its whole record is here. */
export function SlackWorkflowPreview({ workflow }: { workflow: SlackWorkflowSummary }) {
  const { t } = useI18n();
  return <>
    <div className={`slack-monitor-state ${slackWorkflowWorking(workflow) ? 'working' : ''}`} role="status">{slackWorkflowLabel(workflow)}</div>
    <section><h3>{t('받은 멘션')}</h3><p className="slack-monitor-muted">{workflow.mention.user} · {workflow.mention.channel} · {new Date(workflow.createdAt).toLocaleString()}</p><p className="slack-monitor-text">{slackMentionTitle(workflow)}</p></section>
    {workflow.error && <p role="alert">{translateMessage(workflow.error)}</p>}
  </>;
}

export function SlackWorkflowRecord({ workflow, job, token = '' }: { workflow: SlackWorkflow; job?: AutoPromptJob; token?: string }) {
  const { t } = useI18n();
  const routeLabels: Record<AutoPromptJob['status'], string> = { queued: t('대기 중'), routing: t('라우팅 중'), dispatching: t('작업 준비 중'), completed: t('라우팅 완료'), error: t('오류'), cancelled: t('취소됨'), uncertain: t('작업 접수 확인 필요') };
  return <>
    <div className={`slack-monitor-state ${slackWorkflowWorking(workflow.status) ? 'working' : ''}`} role="status">{slackWorkflowLabel(workflow.status)}</div>
    <section><h3>{t('받은 멘션')}</h3><p className="slack-monitor-muted">{workflow.mention.user} · {workflow.mention.channel} · {new Date(workflow.createdAt).toLocaleString()}</p><p className="slack-monitor-text">{workflow.mention.text}</p>{workflow.thread && <details><summary>{t('원본 스레드')} ({workflow.thread.length})</summary>{workflow.thread.map(message => <div key={message.ts} className="slack-monitor-thread-message"><small>{message.user}</small><p className="slack-monitor-text">{message.text}</p></div>)}</details>}</section>
    <section><h3>{t('에이전트 판단')}</h3>{workflow.rule && <><strong>{workflow.rule.name}</strong><p className="slack-monitor-text">{workflow.rule.instructions}</p></> }<p className="slack-monitor-text">{workflow.reason || t('아직 판단 결과가 없습니다.')}</p>{workflow.prompt && <details><summary>{t('전달한 작업 지침')}</summary><p className="slack-monitor-text">{workflow.prompt}</p></details>}</section>
    {!!workflow.followUps?.length && <section><h3>{t('스레드 후속 메시지')} ({workflow.followUps.length})</h3>{workflow.followUps.map(followUp => <div key={followUp.ts} className="slack-monitor-thread-message"><small>{followUp.user} · {t(FOLLOW_UP_LABELS[followUp.status])}{followUp.mentioned ? ` · ${t('멘션')}` : followUp.addressed !== undefined ? ` · ${t('나에게 묻는 메시지일 확률')} ${followUp.addressed.toFixed(2)}` : ''}</small><p className="slack-monitor-text">{followUp.text}</p>{followUp.reason && <small>{translateMessage(followUp.reason)}</small>}</div>)}</section>}
    {job && <section><h3>Auto Prompt</h3><p>{t('라우팅 상태')}: {routeLabels[job.status]}</p>{job.decision && <><p>{job.decision.action === 'resume' ? t('기존 세션 이어서 실행') : t('새 세션 생성')} · {job.decision.cwd}</p><p className="slack-monitor-text">{job.decision.reason}</p></>}{job.error && <p role="alert">{translateMessage(job.error)}{job.routerReason && <><br />{t('라우터의 판단: {0}', { 0: job.routerReason })}</>}</p>}</section>}
    {workflow.error && <p role="alert">{translateMessage(workflow.error)}</p>}
    <SlackReplyProposals token={token} key={workflow.id} workflow={workflow} />
    {!workflow.replies?.length && workflow.reply && <section><h3>{workflow.replyTs ? t('Slack에 보낸 답글') : t('작성된 답글')}</h3><p className="slack-monitor-text">{workflow.reply}</p></section>}
    {workflow.status === 'reply-uncertain' && <p role="alert">{t('답글 전송 여부를 확인할 수 없습니다. 원본 Slack 스레드를 확인하세요.')}</p>}
  </>;
}
