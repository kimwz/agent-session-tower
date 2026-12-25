import { sendChange } from '../common/change';
import { renewReads } from '../common/use-read';

/** The connection and every conversation without its messages; the canvas and the settings read the same one. */
export const SLACK_SUMMARY = '/api/slack/summary';
/** One whole conversation. */
export const slackWorkflowPath = (id: string) => `/api/slack/event?id=${encodeURIComponent(id)}`;

/** Sends a change. What it changed is read on its own, so the whole overview is not sent back. */
export const slackPost = (action: string, token: string, body: unknown) => sendChange<unknown>(`/api/slack/${action}?view=none`, token, body);
/** Reads again what the page shows of Slack, after a change made on it. */
export const slackChanged = () => renewReads('/api/slack/');
