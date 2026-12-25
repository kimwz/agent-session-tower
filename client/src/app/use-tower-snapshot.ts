import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Snapshot } from '../../../shared/types';
import { REQUEST_TOKEN_HEADER } from '../../../shared/app-identity';
import { sameScope, scopeParams, type SessionScope } from '../../../shared/session-scope';
import { api, recoverRefusedConnection } from '../common/lib';
import { releaseWhileHidden } from '../common/hidden-release';
import { translate as t } from '../i18n/i18n';
import { combinedView } from '../remote/hosts';
import { connectSnapshotStream, NodeSnapshotStore, SnapshotStore, type SnapshotConnection } from './snapshot-stream';

export type TowerSnapshot = ReturnType<typeof useTowerSnapshot>;

/**
 * What this Tower last said: its snapshot and the joined computers', the token changes are sent with, and whether the
 * page still hears from it. `useSnapshotStream` fills it. The two are apart because what the page asks for hangs on
 * what it holds: the connection lets Slack be read, Slack says which conversation is open, and that is in the scope.
 */
export function useTowerSnapshot() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [snapshots] = useState(() => new SnapshotStore(setSnapshot));
  // Joined computers' snapshots arrive on the same stream; `view` shows them beside this computer's.
  const [nodeSnapshots, setNodeSnapshots] = useState<ReadonlyMap<string, Snapshot>>(() => new Map());
  const [nodeStore] = useState(() => new NodeSnapshotStore(setNodeSnapshots));
  const { view, hosts, complete: hostsComplete } = useMemo(() => combinedView(snapshot, nodeSnapshots), [snapshot, nodeSnapshots]);
  const [connection, setConnection] = useState<'connecting' | 'connected' | 'offline'>('connecting');
  const [loadError, setLoadError] = useState('');
  const [token, setToken] = useState('');
  return { snapshot, snapshots, nodeStore, view, hosts, hostsComplete, connection, setConnection, connected: connection === 'connected', loadError, setLoadError, token, setToken };
}

/** Keeps `tower` up to date with the sessions `scope` names. `refresh` asks for them at once, for the owner and after a change. */
export function useSnapshotStream({ snapshots, nodeStore, token, setConnection, setLoadError, setToken }: TowerSnapshot, scope: SessionScope) {
  const [refreshing, setRefreshing] = useState(false);
  const scopeRef = useRef(scope);
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const connectionRef = useRef<SnapshotConnection | undefined>(undefined);
  useEffect(() => {
    if (sameScope(scopeRef.current, scope)) return;
    scopeRef.current = scope;
    connectionRef.current?.rescope();
  }, [scope]);

  const readToken = useCallback(() => {
    // best-effort: the next connection or refresh asks for the token again.
    void api<{ token: string }>('/api/bootstrap').then(value => setToken(value.token)).catch(() => {});
  }, [setToken]);

  const refresh = useCallback(() => {
    setRefreshing(true);
    const request = snapshots.beginRequest();
    void api<Snapshot>(`/api/snapshot?${scopeParams(scopeRef.current)}`).then(value => { snapshots.response(request, value); setLoadError(''); }).catch(error => setLoadError(error instanceof Error ? error.message : t("서버에 연결하지 못했습니다."))).finally(() => setRefreshing(false));
    readToken();
  }, [snapshots, setLoadError, readToken]);

  useEffect(() => {
    // The event stream supplies the initial snapshot; HTTP refresh is only for explicit refreshes and edits.
    const disconnect = connectSnapshotStream(snapshots, {
      onFrame: () => { setConnection('connected'); setLoadError(''); },
      onUnreadable: () => setLoadError(t("세션 업데이트를 읽지 못했습니다. 새로고침해 주세요.")),
      onOpen: () => { setConnection('connected'); readToken(); },
      onError: retrying => { setConnection('offline'); if (retrying) void recoverRefusedConnection(); },
    }, undefined, undefined, nodeStore, {
      current: () => scopeRef.current,
      send: async (stream, next) => {
        if (!tokenRef.current) return false;
        await api('/api/events/scope', { method: 'POST', headers: { 'Content-Type': 'application/json', [REQUEST_TOKEN_HEADER]: tokenRef.current }, body: JSON.stringify({ stream, scope: next }) });
        return true;
      },
    });
    connectionRef.current = disconnect;
    // Phones suspend a page in the background and drop its connection without saying so; coming back reconnects at once.
    const wake = () => { if (!document.hidden) disconnect.wake(); };
    const events = ['pageshow', 'online', 'focus'] as const;
    document.addEventListener('visibilitychange', wake);
    for (const name of events) window.addEventListener(name, wake);
    // A tab left in the background lets its stream go, so the Tower page in use keeps connections to work with.
    const release = releaseWhileHidden(() => disconnect.sleep(), () => disconnect.wake());
    return () => {
      connectionRef.current = undefined;
      release(); disconnect();
      document.removeEventListener('visibilitychange', wake);
      for (const name of events) window.removeEventListener(name, wake);
    };
  }, [snapshots, nodeStore, setConnection, setLoadError, readToken]);
  return { refresh, refreshing };
}
