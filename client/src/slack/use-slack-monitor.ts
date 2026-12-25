import { useEffect, useRef, useState } from 'react';
import type { SlackStatusSummary, SlackWorkflow } from '../../../shared/slack';
import { useRead } from '../common/use-read';
import { useI18n } from '../i18n/i18n';
import { SLACK_SUMMARY, slackPost, slackWorkflowPath } from './slack-reads';

/** While disconnected the last answer stays, so hidden sessions and what is selected do not jump. */
const followed = { every: 3000, deadline: 15_000 };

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
  const { value: slack = null, error, refresh } = useRead<SlackStatusSummary>(SLACK_SUMMARY, { ...followed, on: connected });
  const loadError = error?.message ?? '';
  return { slack, error: languageError || loadError, loadError, refresh };
}

/**
 * The whole record of a conversation that is open, read again by its own tag: it can change without anything in the
 * list changing. Without an ID nothing is read.
 */
export function useSlackWorkflow(id: string | undefined, connected: boolean) {
  const { value: workflow = null, error, refresh } = useRead<SlackWorkflow>(id && slackWorkflowPath(id), { ...followed, on: connected });
  return { workflow, error: error?.message ?? '', refresh };
}
