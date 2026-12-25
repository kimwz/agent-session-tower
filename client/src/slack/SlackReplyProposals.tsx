import { useEffect, useRef, useState } from 'react';
import { slackCompletionRevision, type SlackWorkflow, type SlackWorkflowSummary } from '../../../shared/slack';
import { useI18n, translateMessage } from '../i18n/i18n';
import { SlackConversationAlert } from './SlackConversationAlert';
import { slackPost } from './slack-reads';
import { SLACK_CHANGED_EVENT, useSlackWorkflow } from './use-slack-monitor';

/**
 * Above a coordinator conversation's chat: what went wrong in it, and the replies the owner can send from here.
 * `onShown` names the result (its completion revision) whose replies are on screen, or none.
 */
export function SlackConversationBanner({ workflow, token, connected, onShown }: { workflow?: SlackWorkflowSummary; token: string; connected: boolean; onShown: (revision: string) => void }) {
  const { workflow: record, error, refresh } = useSlackWorkflow(workflow?.replyCount ? workflow.id : undefined, connected);
  useEffect(() => { onShown(record ? slackCompletionRevision(record) : ''); }, [record, onShown]);
  const retry = () => void refresh();
  return <>
    <SlackConversationAlert workflow={workflow} />
    {record ? <><SlackReplyProposals key={record.id} token={token} workflow={record} />{error && <SlackRecordPending error={error} onRetry={retry} />}</>
      : !!workflow?.replyCount && <SlackReplyProposalsPending count={workflow.replyCount} error={error} onRetry={retry} />}
  </>;
}

/** Holds the proposals' place until their text is here, or says why it is not. */
export function SlackReplyProposalsPending({ count, error, onRetry }: { count: number; error: string; onRetry: () => void }) {
  const { t } = useI18n();
  return <details className="slack-reply-proposals" open>
    <summary>{t('Slack 답변 제안')} <span className="slack-reply-count">({count})</span></summary>
    <SlackRecordPending error={error} onRetry={onRetry} />
  </details>;
}

/** A whole conversation that is on its way, or could not be read. */
export function SlackRecordPending({ error, onRetry }: { error: string; onRetry: () => void }) {
  const { t } = useI18n();
  return error ? <p role="alert">{translateMessage(error)} <button type="button" className="slack-monitor-back" onClick={onRetry}>{t('다시 시도')}</button></p> : <p role="status">{t('불러오는 중')}</p>;
}

/** Displays persisted proposals and provides direct approval alongside chat authorization. */
export function SlackReplyProposals({ workflow, token = '' }: { workflow?: Pick<SlackWorkflow, 'id' | 'mode' | 'replies'>; token?: string }) {
  const { t } = useI18n();
  const locked = useRef(new Set<string>());
  const [local, setLocal] = useState<Partial<Record<string, 'sending' | 'sent' | 'uncertain'>>>({});
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState(true);
  if (!workflow?.replies?.length) return null;
  async function approve(requestKey: string, text: string) {
    if (!workflow || !token || locked.current.has(requestKey)) return;
    locked.current.add(requestKey);
    setLocal(previous => ({ ...previous, [requestKey]: 'sending' }));
    setError('');
    try {
      await slackPost('replies/approve', token, { workflowId: workflow.id, requestKey, text });
      setLocal(previous => ({ ...previous, [requestKey]: 'sent' }));
    } catch (cause) {
      setLocal(previous => ({ ...previous, [requestKey]: 'uncertain' }));
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      window.dispatchEvent(new Event(SLACK_CHANGED_EVENT));
    }
  }
  return <details className="slack-reply-proposals" open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>{t('Slack 답변 제안')} <span className="slack-reply-count">({workflow.replies.length})</span></summary>
    <p>{t(workflow.mode === 'conversation' ? '답변 텍스트를 클릭하면 Slack에 전송됩니다. 채팅에서 “3번 답변을 Slack에 보내주세요” 또는 수정을 요청할 수도 있습니다.' : '답변 텍스트를 클릭하면 Slack에 전송됩니다.')}</p>
    <ol>{workflow.replies.map(reply => {
      const status = reply.status === 'proposed' ? local[reply.requestKey] || reply.status : reply.status;
      return <li key={reply.requestKey}>
        {status === 'proposed' ? <button type="button" className="slack-reply-text" title={t('이 내용으로 Slack에 전송')} disabled={!token} onClick={() => void approve(reply.requestKey, reply.text)}>{reply.text}</button>
          : <><p className="slack-monitor-text">{reply.text}</p><span role="status">{t(status === 'sent' ? 'Slack에 전송됨' : status === 'sending' ? '댓글 전송 중' : '답글 전송 여부를 확인할 수 없습니다. 원본 Slack 스레드를 확인하세요.')}</span></>}
      </li>;
    })}</ol>
    {error && <p role="alert">{translateMessage(error)}</p>}
  </details>;
}
