import type { SlackWorkflow, SlackWorkflowState, SlackWorkflowSummary } from '../../../shared/slack';
import { translate } from '../i18n/i18n';

const active = new Set<SlackWorkflowState>(['received', 'matching', 'dispatching', 'running', 'composing', 'sending']);
const labels: Record<SlackWorkflowState, string> = {
  received: '접수됨', matching: '지침 확인 중', ignored: '해당 없음',
  dispatching: '작업 준비 중', running: '작업 중', composing: '댓글 작성 중',
  sending: '댓글 전송 중', completed: '완료', error: '오류', 'admission-uncertain': '작업 접수 확인 필요', 'reply-uncertain': '댓글 전송 확인 필요',
};
export function slackWorkflowWorking(value: Pick<SlackWorkflow, 'status'> | SlackWorkflowState): boolean {
  return active.has(typeof value === 'string' ? value : value.status);
}
export function slackWorkflowLabel(value: Pick<SlackWorkflow, 'status'> | SlackWorkflowState): string {
  return translate(labels[typeof value === 'string' ? value : value.status]);
}
export function slackMentionTitle(event: SlackWorkflowSummary): string {
  return event.title || event.rule?.name || translate('Slack 멘션');
}
/** Most recent activity first; the id settles ties so the order never flickers. */
export function compareSlackActivity(a: SlackWorkflowSummary, b: SlackWorkflowSummary): number {
  return b.activityAt.localeCompare(a.activityAt) || b.id.localeCompare(a.id);
}
