import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { translate as t, useI18n } from '../i18n/i18n';
import { startSlackMonitorPoll } from './slack-monitor-poll';
import { readSlackSummary, slackPost, slackWorkflowReader } from './slack-reads';

export const SLACK_CHANGED_EVENT = 'tower:slack-changed';

const listTimeout = () => t('세션 표시 정보를 불러오는 시간이 초과되었습니다. 다시 시도해 주세요.');
const recordTimeout = () => t('대화 기록을 불러오는 시간이 초과되었습니다. 다시 시도해 주세요.');

/** Follows what `read` answers while connected: every few seconds, and at once after a change made on this page. */
function useFollowed<T>(read: ((signal: AbortSignal) => Promise<T>) | undefined, connected: boolean, timeoutMessage: () => string) {
  type State = { read: unknown; value: T | null; error: string };
  const [state, setState] = useState<State>({ read, value: null, error: '' });
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  const refresh = useCallback(() => refreshRef.current(), []);
  useEffect(() => {
    // Keep the last successful answer across disconnects so hidden sessions and Slack selection stay stable.
    if (!connected || !read) return;
    const update = (patch: Partial<State>) => setState(previous => {
      const next: State = { ...(previous.read === read ? previous : { read, value: null, error: '' }), ...patch };
      // An unchanged answer is the same object; returning the same state keeps React from drawing anything.
      return next.read === previous.read && next.value === previous.value && next.error === previous.error ? previous : next;
    });
    const poll = startSlackMonitorPoll({
      read,
      loaded: value => update({ value, error: '' }),
      failed: cause => update({ error: cause.message }),
      timeoutMessage,
    });
    const changed = () => { void poll.changed(); };
    refreshRef.current = poll.refresh;
    window.addEventListener(SLACK_CHANGED_EVENT, changed);
    return () => {
      poll.dispose();
      refreshRef.current = async () => {};
      window.removeEventListener(SLACK_CHANGED_EVENT, changed);
    };
  }, [read, connected]);
  const own = state.read === read;
  return { value: own ? state.value : null, error: own ? state.error : '', refresh };
}

export function useSlackMonitor(connected: boolean, token = '') {
  const { language } = useI18n();
  const languageUpdates = useRef<Promise<unknown>>(Promise.resolve());
  const [languageError, setLanguageError] = useState('');
  useEffect(() => {
    if (!connected || !token) return;
    let disposed = false;
    const update = languageUpdates.current.catch(() => {}).then(async () => {
      if (disposed) return;
      await slackPost('settings', token, { language });
      if (!disposed) setLanguageError('');
    });
    languageUpdates.current = update;
    void update.catch(cause => { if (!disposed) setLanguageError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { disposed = true; };
  }, [connected, token, language]);
  const { value: slack, error, refresh } = useFollowed(readSlackSummary, connected, listTimeout);
  return { slack, error: languageError || error, loadError: error, refresh };
}

/**
 * The whole record of a conversation that is open, read again by its own tag: it can change without anything in the
 * list changing. Without an ID nothing is read.
 */
export function useSlackWorkflow(id: string | undefined, connected: boolean) {
  const read = useMemo(() => id ? slackWorkflowReader(id) : undefined, [id]);
  const { value: workflow, error, refresh } = useFollowed(read, connected, recordTimeout);
  return { workflow, error, refresh };
}
