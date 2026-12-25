import { useOpenWorkspace } from './WorkspaceOverlay';
import { CodeXml, FileDiff, Terminal } from 'lucide-react';
import { translate as t, useI18n } from '../i18n/i18n';
import { localPart } from '../remote/scope';

/**
 * `machine` names the joined computer a scoped folder belongs to, and `session` the conversation the folder is opened
 * from. `note` says why the tools are unavailable when
 * the reason is not plain from the page; the buttons then stay reachable so it can be read.
 */
export function WorkspaceActions({ cwd, token, disabled = false, note, machine, session }: { cwd: string; token: string; disabled?: boolean; note?: string; machine?: string; session?: string }) {
  useI18n();
  const openWorkspace = useOpenWorkspace();
  const unavailable = disabled || !token || !localPart(cwd).startsWith('/');
  const folder = localPart(cwd);
  const tools = [
    { tool: 'changes', Icon: FileDiff, label: t('{0} 폴더의 변경 내용 보기', { 0: folder }), title: t('변경 내용 보기') },
    { tool: 'editor', Icon: CodeXml, label: t('{0} 폴더를 코드 에디터에서 열기', { 0: folder }), title: t('브라우저 코드 에디터 열기') },
    { tool: 'terminal', Icon: Terminal, label: t('{0} 폴더에서 터미널 열기', { 0: folder }), title: t('브라우저 터미널 열기') },
  ] as const;
  return <div className="workspace-actions nodrag nopan" onClick={event => event.stopPropagation()}>
    <div className="workspace-action-buttons" role="group" aria-label={t('폴더 도구')}>
      {tools.map(({ tool, Icon, label, title }) => <button type="button" key={tool} className={`project-group-action ${unavailable ? 'is-disabled' : ''}`} disabled={(unavailable && !note) || !openWorkspace} onClick={() => { if (!unavailable) openWorkspace?.(cwd, tool, machine, undefined, session); }} aria-disabled={unavailable} aria-description={unavailable ? note : undefined} tabIndex={unavailable && !note ? -1 : undefined} aria-label={label} title={unavailable && note ? note : title}><Icon size={15} /></button>)}
    </div>
  </div>;
}
