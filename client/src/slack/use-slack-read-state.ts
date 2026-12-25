import { useCallback, useEffect, useMemo, useState } from 'react';
import { slackCompletionRevision, type SlackWorkflow, type SlackWorkflowSummary } from '../../../shared/slack';
import { readSlackState, SLACK_READ_KEY } from './slack-read-state';

export function useSlackReadState(events: SlackWorkflowSummary[], selectedId: string | null | undefined, visible = true) {
  const [read, setRead] = useState(() => { try { return readSlackState(localStorage.getItem(SLACK_READ_KEY)); } catch { return {}; } });
  const revision = events.find(event => event.id === selectedId)?.revision ?? '';
  const acknowledge = useCallback(() => {
    if (!visible || !selectedId || !revision || document.visibilityState !== 'visible') return;
    setRead(previous => {
      if (previous[selectedId] === revision) return previous;
      const next = { ...previous, [selectedId]: revision };
      try { localStorage.setItem(SLACK_READ_KEY, JSON.stringify(next)); } catch { /* Memory state remains usable. */ }
      return next;
    });
  }, [selectedId, revision, visible]);
  useEffect(() => {
    const sync = (event: StorageEvent) => { if (event.key === SLACK_READ_KEY) setRead(readSlackState(event.newValue)); };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  const unreadIds = useMemo(() => new Set(events.filter(event => event.revision && read[event.id] !== event.revision).map(event => event.id)), [events, read]);
  return { unreadIds, acknowledge };
}

/** Tells that an open conversation was read. `revision` is what the list says of it, which can be ahead of `record`. */
export function useSlackRecordRead(record: SlackWorkflow | null, revision: string, onRead?: () => void) {
  const shown = !!record && slackCompletionRevision(record) === revision;
  useEffect(() => {
    if (!shown || !onRead) return;
    onRead();
    // Nothing is marked in a hidden browser tab, and an unchanged record brings no later chance: the owner's return is one.
    document.addEventListener('visibilitychange', onRead);
    return () => document.removeEventListener('visibilitychange', onRead);
  }, [shown, onRead]);
}
