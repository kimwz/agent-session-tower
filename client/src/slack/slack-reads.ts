import type { SlackStatusSummary, SlackWorkflow } from '../../../shared/slack';
import { authPost } from '../auth/AuthGate';
import { apiFailure } from '../common/lib';

/**
 * Reads one address again and again. While the server says its content is the same (304), the very object of the last
 * answer comes back, so a page that follows it has nothing to draw again.
 */
export function conditionalRead<T>(path: string): (signal?: AbortSignal) => Promise<T> {
  let held: { etag: string; value: T } | undefined;
  return async signal => {
    // A 304 speaks of the tag this request sent; another read may replace what is held meanwhile.
    const sent = held;
    const response = await fetch(path, { signal, headers: sent ? { 'If-None-Match': sent.etag } : {} });
    if (response.status === 304 && sent) return sent.value;
    if (!response.ok) throw await apiFailure(path, response);
    const value = await response.json() as T;
    const etag = response.headers.get('ETag');
    held = etag ? { etag, value } : undefined;
    return value;
  };
}

/** The connection and every conversation without its messages; the canvas and the settings read the same one. */
export const readSlackSummary = conditionalRead<SlackStatusSummary>('/api/slack?view=summary');
/** One whole conversation. */
export const slackWorkflowReader = (id: string) => conditionalRead<SlackWorkflow>(`/api/slack/event?id=${encodeURIComponent(id)}`);

/** Sends a change. What it changed is read on its own, so the whole overview is not sent back. */
export const slackPost = (action: string, token: string, body: unknown) => authPost<unknown>(`/api/slack/${action}?view=none`, token, body);
