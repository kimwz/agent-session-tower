import { useCallback, useState } from 'react';
import { AutoPromptDialog } from '../auto-prompt/AutoPromptDialog';
import { DialogBoundary } from '../common/AreaBoundary';
import { translate as t } from '../i18n/i18n';
import { IssueDialog } from '../project-groups/IssueDialog';
import { NewSessionDialog, type SessionDraft } from '../sessions/NewSessionDialog';
import type { SessionList } from '../sessions/use-session-list';
import type { SessionChanges } from './use-session-changes';
import type { TowerSnapshot } from './use-tower-snapshot';

export type OpenDialogs = ReturnType<typeof useAppDialogs>;

/** The windows that start work: a new session, Auto Prompt and a folder's issue, and what each was opened with. */
export function useAppDialogs() {
  const [showNewSession, setShowNewSession] = useState(false);
  const [newSessionCwd, setNewSessionCwd] = useState<string>();
  const [newSessionDraft, setNewSessionDraft] = useState<SessionDraft>();
  const openNewSession = useCallback((cwd?: string, draft?: SessionDraft) => { setNewSessionCwd(cwd); setNewSessionDraft(draft); setShowNewSession(true); }, []);
  const closeNewSession = useCallback(() => { setShowNewSession(false); setNewSessionCwd(undefined); setNewSessionDraft(undefined); }, []);
  const [showAutoPrompt, setShowAutoPrompt] = useState(false);
  const [autoPromptCwd, setAutoPromptCwd] = useState<string>();
  const [autoPromptNode, setAutoPromptNode] = useState<string>();
  const openAutoPrompt = useCallback((cwd?: string, node?: string) => { setAutoPromptCwd(cwd); setAutoPromptNode(node); setShowAutoPrompt(true); }, []);
  const closeAutoPrompt = useCallback(() => setShowAutoPrompt(false), []);
  const [issueCwd, setIssueCwd] = useState<string>();
  const closeIssue = useCallback(() => setIssueCwd(undefined), []);
  return { showNewSession, newSessionCwd, newSessionDraft, openNewSession, closeNewSession, showAutoPrompt, autoPromptCwd, autoPromptNode, openAutoPrompt, closeAutoPrompt, issueCwd, openIssue: setIssueCwd, closeIssue };
}

export function AppDialogs({ dialogs, tower, list, onCreated, onNavigate, onRefresh }: { dialogs: OpenDialogs; tower: TowerSnapshot; list: SessionList; onCreated: SessionChanges['sessionCreated']; onNavigate: (id: string) => void; onRefresh: () => void }) {
  const { showNewSession, newSessionCwd, newSessionDraft, closeNewSession, showAutoPrompt, autoPromptCwd, autoPromptNode, closeAutoPrompt, issueCwd, closeIssue } = dialogs;
  const { snapshot, view, hosts, token, connected } = tower;
  const { selectedSession, project, projects, sessions } = list;
  const providers = snapshot?.providers || [];
  const openAutoPromptSession = useCallback((id: string) => {
    onNavigate(id);
    onRefresh();
  }, [onNavigate, onRefresh]);
  return <>
    <DialogBoundary area="Auto Prompt" open={showAutoPrompt} onClose={closeAutoPrompt}>
    <AutoPromptDialog visible={showAutoPrompt} initialCwd={autoPromptCwd} initialNode={autoPromptNode === '' ? undefined : autoPromptNode ?? (autoPromptCwd ? undefined : selectedSession?.node)} providers={providers} hosts={hosts} projects={projects} sessions={sessions} jobs={view?.autoPrompts || []} token={token} connected={connected} onClose={closeAutoPrompt} onNavigate={openAutoPromptSession} onRefresh={onRefresh} />
    </DialogBoundary>
    <DialogBoundary area={t('이슈 등록')} open={!!issueCwd} onClose={closeIssue}>
    {issueCwd && <IssueDialog key={issueCwd} cwd={issueCwd} providers={providers} hosts={hosts} token={token} connected={connected} onClose={closeIssue} onCreated={onCreated} />}
    </DialogBoundary>
    <DialogBoundary area={t('새 세션')} open={showNewSession} onClose={closeNewSession}>
    {showNewSession && <NewSessionDialog providers={providers} hosts={hosts} projects={projects} folder={newSessionCwd} initialCwd={(selectedSession?.master ? undefined : selectedSession?.cwd) || (project !== 'all' ? project : undefined)} draft={newSessionDraft} token={token} connected={connected} onClose={closeNewSession} onCreated={onCreated} />}
    </DialogBoundary>
  </>;
}
