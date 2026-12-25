import { useCallback, useRef, useState } from 'react';
import type { ProjectGroup, ProjectGroupPatch, Run, Session } from '../../../shared/types';
import type { RepositoryAction, RepositoryStatus } from '../../../shared/repositories';
import { REQUEST_TOKEN_HEADER } from '../../../shared/app-identity';
import { putAway } from '../../../shared/session-scope';
import { sendAction } from '../common/change';
import { api } from '../common/lib';
import { translate as t } from '../i18n/i18n';
import { localPart, nodeOf, nodePath, splitScopedId } from '../remote/scope';
import type { SessionList } from '../sessions/use-session-list';
import type { Navigation } from './use-navigation';
import type { TowerSnapshot } from './use-tower-snapshot';

export type SessionChanges = ReturnType<typeof useSessionChanges>;

/**
 * What the owner changes about folders and conversations. The page shows what the server accepted at once, until the
 * stream says it; a joined computer's change is shown when that computer's stream says it.
 */
export function useSessionChanges({ snapshots, token, connection }: TowerSnapshot, { selectSession, closePanel }: Navigation, { selectedMainSession, setShowClosed, showNewest }: SessionList, refresh: () => void) {
  const [groupSaving, setGroupSaving] = useState<ReadonlySet<string>>(() => new Set());
  const [groupErrors, setGroupErrors] = useState<Record<string, string>>({});
  const groupInFlight = useRef(new Set<string>());
  const updateGroup = useCallback(async (patch: ProjectGroupPatch): Promise<boolean> => {
    if (groupInFlight.current.has(patch.cwd) || !token || connection !== 'connected') return false;
    groupInFlight.current.add(patch.cwd);
    setGroupSaving(new Set(groupInFlight.current));
    setGroupErrors(previous => ({ ...previous, [patch.cwd]: '' }));
    try {
      const { node, id: cwd } = splitScopedId(patch.cwd);
      const headers = { 'Content-Type': 'application/json', [REQUEST_TOKEN_HEADER]: token };
      if (node) {
        // Another computer keeps its folder names; pins and hidden folders stay with this Tower.
        if (patch.title !== undefined) await api(nodePath(node, '/api/groups'), { method: 'POST', headers, body: JSON.stringify({ cwd, title: patch.title }) });
        if (patch.pinned !== undefined || patch.hidden !== undefined) await api(`/api/nodes/${node}/view`, { method: 'POST', headers, body: JSON.stringify({ cwd, ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}), ...(patch.hidden !== undefined ? { hidden: patch.hidden } : {}) }) });
        return true;
      }
      const { group } = await api<{ group: ProjectGroup }>('/api/groups', { method: 'POST', headers, body: JSON.stringify(patch) });
      snapshots.provisional(previous => previous ? { ...previous, groups: [...(previous.groups || []).filter(item => item.cwd !== group.cwd), group] } : previous);
      return true;
    } catch (error) {
      setGroupErrors(previous => ({ ...previous, [patch.cwd]: error instanceof Error ? error.message : t("그룹을 저장하지 못했습니다. 다시 시도해 주세요.") }));
      return false;
    } finally {
      groupInFlight.current.delete(patch.cwd);
      setGroupSaving(new Set(groupInFlight.current));
    }
  }, [connection, snapshots, token]);
  const repositoryAction = useCallback(async (cwd: string, action: RepositoryAction): Promise<string | undefined> => {
    if (!token || connection !== 'connected') return t("연결이 끊겨 있습니다.");
    try {
      const node = nodeOf(cwd);
      const { repository } = await api<{ repository: RepositoryStatus }>(nodePath(node, '/api/repositories'), { method: 'POST', headers: { 'Content-Type': 'application/json', [REQUEST_TOKEN_HEADER]: token }, body: JSON.stringify({ cwd: localPart(cwd), action }) });
      if (node) return repository.lastAction && !repository.lastAction.ok && action !== 'refresh' ? t("Git 작업을 처리하지 못했습니다.") : undefined;
      snapshots.provisional(previous => previous ? { ...previous, repositories: [...(previous.repositories || []).filter(item => item.cwd !== cwd), repository] } : previous);
      return repository.lastAction && !repository.lastAction.ok && action !== 'refresh' ? repository.lastAction.error : undefined;
    } catch (error) {
      return error instanceof Error ? error.message : t("Git 작업을 처리하지 못했습니다.");
    }
  }, [connection, snapshots, token]);

  const onSessionUpdate = useCallback((updated: Session) => {
    if (updated.node) return;
    snapshots.provisional(previous => previous ? { ...previous, sessions: previous.sessions.map(session => session.id === updated.id ? { ...session, customTitle: updated.customTitle } : session) } : previous);
  }, [snapshots]);
  const [changingClosed, setChangingClosed] = useState(false);
  const changeSessionClosed = useCallback(async () => {
    if (!selectedMainSession || changingClosed || !token || connection !== 'connected') return;
    const closing = !putAway(selectedMainSession);
    setChangingClosed(true);
    try {
      await sendAction(closing ? 'sessions.close' : 'sessions.reopen', selectedMainSession.id, token);
      snapshots.provisional(previous => previous ? { ...previous, sessions: previous.sessions.map(session => session.id === selectedMainSession.id ? { ...session, closed: closing, archiveRequested: undefined } : session) } : previous);
      if (closing) closePanel();
      else setShowClosed(false);
      refresh();
    } finally { setChangingClosed(false); }
  }, [changingClosed, closePanel, connection, refresh, selectedMainSession, setShowClosed, snapshots, token]);
  const acknowledgeOutcomeOf = useCallback(async (id: string) => {
    if (!token || connection !== 'connected') return;
    await sendAction('sessions.acknowledge', id, token);
    snapshots.provisional(previous => previous ? { ...previous, sessions: previous.sessions.map(session => session.id === id && (session.outcome === 'needsOwner' || session.outcome === 'blocked') ? { ...session, outcome: 'done' } : session) } : previous);
    refresh();
  }, [connection, refresh, snapshots, token]);
  const acknowledgeOutcome = useCallback(async () => { if (selectedMainSession) await acknowledgeOutcomeOf(selectedMainSession.id); }, [acknowledgeOutcomeOf, selectedMainSession]);
  const sessionCreated = useCallback((session: Session, run: Run) => {
    // Another computer's new session arrives on its own stream.
    if (!session.node) snapshots.provisional(previous => previous ? { ...previous, sessions: previous.sessions.some(item => item.id === session.id) ? previous.sessions : [...previous.sessions, session], runs: previous.runs.some(item => item.id === run.id) ? previous.runs : [...previous.runs, run] } : previous);
    showNewest();
    selectSession(session.id);
    refresh();
  }, [refresh, selectSession, showNewest, snapshots]);

  return { groupSaving, groupErrors, updateGroup, repositoryAction, onSessionUpdate, changingClosed, changeSessionClosed, acknowledgeOutcome, acknowledgeOutcomeOf, sessionCreated };
}
