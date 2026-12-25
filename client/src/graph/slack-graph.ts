import type { SlackWorkflowSummary } from '../../../shared/slack';
import { compareSlackActivity } from '../slack/slack-monitor';
/** Where the Slack monitor was left before it became the trigger monitor; read once to carry it over. */
export const SLACK_POSITION_KEY = 'tower.slack-monitor.position.v1';
export const SLACK_PAGE_SIZE = 5;
/** Where the cards start: below the lane's header, its tabs and its status line. */
const LANE_TOP = 156;
/** `rows` is the room for cards: the fullest tab's, so the lane keeps its size when another tab is shown. */
export function slackMentionLayout(count: number, hasMore: boolean, rows = count) {
  return {
    width: 344,
    height: LANE_TOP + Math.max(1, count, rows) * 78 + (hasMore ? 42 : 12),
    positions: Array.from({ length: count }, (_, index) => ({ x: 16, y: LANE_TOP + index * 78 })),
  };
}
export function parseSlackPosition(value: string | null): { x: number; y: number } | null {
  try { const p = JSON.parse(value || 'null'); return p && typeof p.x === 'number' && typeof p.y === 'number' && Number.isFinite(p.x) && Number.isFinite(p.y) ? { x: p.x, y: p.y } : null; } catch { return null; }
}
export function visibleSlackMentions(events: SlackWorkflowSummary[], limit: number, selected?: string | null) {
  const sorted = [...events].sort(compareSlackActivity);
  const result = sorted.slice(0, limit);
  const selectedEvent = sorted.find(event => event.id === selected);
  if (selectedEvent && !result.some(event => event.id === selected)) result.push(selectedEvent);
  return result;
}
