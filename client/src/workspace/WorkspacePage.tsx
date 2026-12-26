import { useCallback, useEffect, useRef, useState } from 'react';
import { Download, File, FileDiff, Folder, FolderPlus, FilePlus, PanelLeft, RefreshCw, Save, Terminal, X } from 'lucide-react';
import { api } from '../common/lib';
import type { LinkOverview } from '../../../shared/link';
import { REQUEST_TOKEN_HEADER } from '../../../shared/app-identity';
import { translate as t, translateMessage, useI18n } from '../i18n/i18n';
import { WorkspaceEditor } from './WorkspaceEditor';
import { WorkspaceChanges } from './WorkspaceChanges';
import { WorkspaceMedia } from './WorkspaceMedia';
import { WorkspaceTerminal } from './WorkspaceTerminal';
import { WorkspaceFileTree, type Revealed } from './WorkspaceFileTree';
import { nodePath, splitScopedId, workspacePath } from '../remote/scope';
import { downloadWorkspaceFile, readWorkspacePath, type WorkspaceDocument } from './workspace-document';

const unsaved = (document: WorkspaceDocument | null) => document?.kind === 'text' && document.content !== document.saved;
const parentOf = (path: string) => path.split('/').slice(0, -1).join('/');
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * `machine` names the joined computer a scoped `cwd` belongs to; `path`, a file or folder inside it (empty: the folder
 * itself), is shown with each `toolRequest`.
 * `session` is the conversation open next to it.
 */
export function WorkspacePage({ cwd, machine: machineName, initialTool, path: requestedPath, session, toolRequest, onClose, registerGuard }: { cwd: string; machine?: string; initialTool: string; path?: string; session?: string; toolRequest?: number; onClose?: () => void; registerGuard?: (guard: () => boolean) => void }) {
  const { language, setLanguage } = useI18n();
  const [token, setToken] = useState('');
  const [explorerVisible, setExplorerVisible] = useState(() => !window.matchMedia('(max-width: 680px)').matches);
  const closeMobileExplorer = () => { if (window.matchMedia('(max-width: 680px)').matches) setExplorerVisible(false); };
  // A file that could not be opened is named with the reason, since it may have been asked for from a conversation.
  const [failure, setFailure] = useState<{ text: string; file: string; retry?: () => void }>({ text: '', file: '' });
  const error = failure.text;
  const setError = (text: string, file = '') => setFailure({ text, file });
  const [folder, setFolder] = useState('');
  const [fileLoading, setFileLoading] = useState(false);
  const [editorVersion, setEditorVersion] = useState(0);
  const [document, setDocument] = useState<WorkspaceDocument | null>(null);
  const documentRef = useRef(document); documentRef.current = document;
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [terminalVisible, setTerminalVisible] = useState(initialTool === 'terminal');
  const [terminalMaximized, setTerminalMaximized] = useState(initialTool === 'terminal');
  const [terminalStarted, setTerminalStarted] = useState(initialTool === 'terminal');
  // The changes take the place of the files, which stay as they are behind them (an unsaved edit included).
  const [changesVisible, setChangesVisible] = useState(initialTool === 'changes');
  const [creation, setCreation] = useState<'file' | 'directory' | null>(null);
  const [newName, setNewName] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [reveal, setReveal] = useState<Revealed>();
  const [downloading, setDownloading] = useState(false);
  const request = useRef(0);
  const dirty = unsaved(document);
  useEffect(() => { let active = true; void api<{ token: string }>('/api/bootstrap').then(result => { if (active) setToken(result.token); }).catch(error => { if (active) setError(message(error)); }); return () => { active = false; }; }, [refresh]);
  useEffect(() => { const beforeUnload = (event: BeforeUnloadEvent) => { if (unsaved(documentRef.current)) { event.preventDefault(); event.returnValue = ''; } }; window.addEventListener('beforeunload', beforeUnload); return () => window.removeEventListener('beforeunload', beforeUnload); }, []);
  const canLeave = () => !savingRef.current && (!unsaved(documentRef.current) || window.confirm(t('저장하지 않은 변경사항을 버리시겠습니까?')));
  useEffect(() => { registerGuard?.(canLeave); return () => registerGuard?.(() => true); }, [registerGuard]);
  useEffect(() => { setChangesVisible(initialTool === 'changes'); setTerminalVisible(initialTool === 'terminal'); setTerminalMaximized(initialTool === 'terminal'); if (initialTool === 'terminal') setTerminalStarted(true); }, [initialTool, toolRequest]);
  // Whatever is asked for last is shown: an answer still on its way to an earlier request is dropped.
  const supersede = () => { setFileLoading(false); return ++request.current; };
  const showFolder = (path: string) => { supersede(); setFolder(path); setCreation(null); setExplorerVisible(true); setReveal({ path, folder: true }); };
  /** `asked` from elsewhere (a conversation, the changes), the path is also shown in the explorer. */
  const openPath = async (path: string, { reload = false, asked = false } = {}) => {
    if (savingRef.current) return;
    const revision = supersede();
    const placed = () => { setFolder(parentOf(path)); if (asked) setReveal({ path, folder: false }); closeMobileExplorer(); };
    if (!reload && path === documentRef.current?.path) { setCreation(null); placed(); return; }
    setError(''); setFileLoading(true);
    try {
      const found = await readWorkspacePath(cwd, path);
      if (request.current !== revision) return;
      if (found.kind === 'folder') return showFolder(path);
      // Asked only now that something takes the place of the edit, which is held still while the path is read.
      if (!canLeave()) return;
      setDocument(found); setEditorVersion(value => value + 1); placed();
    } catch (error) { if (request.current === revision) setError(message(error), path); }
    finally { if (request.current === revision) setFileLoading(false); }
  };
  const download = async (path: string) => {
    setDownloading(true); setError('');
    try { await downloadWorkspaceFile(cwd, path); }
    catch (error) { setFailure({ text: message(error), file: path, retry: () => { void download(path); } }); }
    finally { setDownloading(false); }
  };
  // A clean document is read again, so a file the agent has just changed shows its current content. A later request
  // also lists the folders again, since the agent may have created the file after they were listed. One that comes while
  // a file is saved or created waits for that to end.
  const handled = useRef<{ request?: number }>(undefined);
  useEffect(() => {
    const later = handled.current !== undefined;
    if (saving || (later && handled.current?.request === toolRequest)) return;
    handled.current = { request: toolRequest };
    if (requestedPath === undefined) return;
    if (later) setRefresh(value => value + 1);
    if (requestedPath) void openPath(requestedPath, { reload: !unsaved(documentRef.current), asked: true });
    else showFolder('');
  }, [toolRequest, saving]);
  // Closed, the page asks nothing about an answer still on its way.
  useEffect(() => () => { ++request.current; handled.current = undefined; }, []);
  // Paths and bodies name the folder as its own computer knows it.
  const { node, id: folderPath } = splitScopedId(cwd);
  // A workspace page opened on its own asks this Tower for the computer's name.
  const [fetchedName, setFetchedName] = useState<string>();
  useEffect(() => {
    if (!node || machineName) return;
    let current = true;
    void api<LinkOverview>('/api/link').then(overview => { const found = overview.nodes.find(item => item.id === node); if (current && found) setFetchedName(found.label || found.name); }).catch(() => {});
    return () => { current = false; };
  }, [node, machineName]);
  const machine = node ? machineName ?? fetchedName ?? t('연결된 컴퓨터') : undefined;
  const post = (path: string, body: object) => api(nodePath(node, path), { method: 'POST', headers: { 'Content-Type': 'application/json', [REQUEST_TOKEN_HEADER]: token }, body: JSON.stringify({ ...body, cwd: folderPath }) });
  const save = useCallback(async () => {
    const current = documentRef.current;
    if (current?.kind !== 'text' || !token || savingRef.current || fileLoading) return;
    savingRef.current = true; setSaving(true); setError('');
    try {
      const result = await api<{ revision: string }>(nodePath(node, '/api/workspace/file'), { method: 'POST', headers: { 'Content-Type': 'application/json', [REQUEST_TOKEN_HEADER]: token }, body: JSON.stringify({ cwd: folderPath, path: current.path, content: current.content, revision: current.revision }) });
      setDocument(previous => previous?.kind === 'text' && previous.path === current.path ? { ...previous, saved: current.content, revision: result.revision } : previous); setRefresh(value => value + 1);
    } catch (error) { setError(message(error)); }
    finally { savingRef.current = false; setSaving(false); }
  }, [cwd, token, fileLoading]);
  const create = async () => {
    if (!newName.trim() || !creation || !token || savingRef.current || fileLoading) return;
    if (creation === 'file' && !canLeave()) return;
    savingRef.current = true; setSaving(true); setError('');
    const path = [folder, newName.trim()].filter(Boolean).join('/');
    try {
      if (creation === 'directory') await post('/api/workspace/directory', { cwd, path });
      else { const result = await post('/api/workspace/file', { cwd, path, content: '', revision: null }) as { revision: string }; supersede(); setDocument({ kind: 'text', path, content: '', saved: '', revision: result.revision }); closeMobileExplorer(); }
      setCreation(null); setNewName(''); setRefresh(value => value + 1);
    } catch (error) { setError(message(error)); }
    finally { savingRef.current = false; setSaving(false); }
  };
  const explorerShown = explorerVisible && !terminalMaximized && !changesVisible;
  return <main className={`workspace-page${terminalMaximized ? ' terminal-maximized' : ''}`}>
    <header className="workspace-page-header">{!terminalMaximized && !changesVisible && <button aria-label={t('파일 탐색기')} title={t('파일 탐색기')} aria-expanded={explorerVisible} aria-controls="workspace-explorer" onClick={() => setExplorerVisible(value => !value)}><PanelLeft size={17} /></button>}{!onClose && <a href="/" className="workspace-home" onClick={event => { if (!canLeave()) event.preventDefault(); }}>Tower</a>}<div className="workspace-page-title"><strong>{machine ? t('{0}의 작업 공간', { 0: machine }) : t('브라우저 작업 공간')}</strong><span title={folderPath}>{folderPath}</span></div><button onClick={() => setLanguage(language === 'ko' ? 'en' : 'ko')}>{language === 'ko' ? 'EN' : '한국어'}</button><button className={changesVisible && !terminalMaximized ? 'selected' : ''} aria-pressed={changesVisible && !terminalMaximized} aria-label={t('변경 내용')} title={t('변경 내용 보기')} onClick={() => { setTerminalMaximized(false); if (terminalMaximized) setTerminalVisible(false); setChangesVisible(terminalMaximized || !changesVisible); }}><FileDiff size={16} /><span className="workspace-header-label">{t('변경 내용')}</span></button><button className={terminalVisible ? 'selected' : ''} aria-pressed={terminalVisible} onClick={() => { setTerminalStarted(true); setTerminalMaximized(false); setTerminalVisible(value => !value); }}><Terminal size={16} />{t('터미널')}</button>{onClose && <button aria-label={t('작업 공간 닫기')} onClick={onClose}><X size={18} /></button>}</header>
    {error && <div className="workspace-page-error" role="alert"><span>{failure.file && <code title={failure.file}>{failure.file}</code>}{translateMessage(error)}</span><button onClick={() => { setError(''); if (failure.retry) failure.retry(); else if (failure.file) void openPath(failure.file, { reload: true, asked: true }); else setRefresh(value => value + 1); }}>{t('다시 시도')}</button><button aria-label={t('닫기')} onClick={() => setError('')}><X size={16} /></button></div>}
    <div className="workspace-page-body"><aside id="workspace-explorer" hidden={!explorerShown} className="workspace-explorer" aria-label={t('파일 탐색기')}><div className="workspace-explorer-toolbar"><strong>{t('파일')}</strong><button aria-label={t('새 파일')} title={t('새 파일')} disabled={!token || saving || fileLoading} onClick={() => { setCreation('file'); setNewName(''); }}><FilePlus size={16} /></button><button aria-label={t('새 폴더')} title={t('새 폴더')} disabled={!token || saving || fileLoading} onClick={() => { setCreation('directory'); setNewName(''); }}><FolderPlus size={16} /></button><button aria-label={t('새로고침')} title={t('새로고침')} onClick={() => setRefresh(value => value + 1)}><RefreshCw size={15} /></button></div>
      <div className="workspace-folder-path"><button disabled={saving || fileLoading} aria-pressed={!folder} aria-label={`${t('작업 폴더')}: ${folderPath}`} title={folderPath} onClick={() => { setFolder(''); setCreation(null); }}><Folder size={13} />/</button><span title={`${t('작업 폴더')}: ${folder || folderPath}`}>{t('작업 폴더')}: {folder ? `/${folder}` : '/'}</span></div>
      {creation && <form className="workspace-create" onSubmit={event => { event.preventDefault(); void create(); }}><label>{creation === 'file' ? t('새 파일 이름') : t('새 폴더 이름')}<input autoFocus value={newName} onChange={event => setNewName(event.target.value)} required disabled={saving} /></label><div><button type="submit" disabled={saving || !newName.trim()}>{t('만들기')}</button><button type="button" disabled={saving} onClick={() => setCreation(null)}>{t('취소')}</button></div></form>}
      <WorkspaceFileTree key={cwd} cwd={cwd} refresh={refresh} folder={folder} selectedFile={document?.path} reveal={reveal} shown={explorerShown} disabled={saving || fileLoading} onSelectFolder={path => { setFolder(path); setCreation(null); }} onFile={path => { void openPath(path); }} /></aside>
      <section className={`workspace-content ${terminalVisible ? 'with-terminal' : ''}`}>{changesVisible && !terminalMaximized && <WorkspaceChanges cwd={cwd} session={session} request={toolRequest} onOpenFile={path => { setChangesVisible(false); void openPath(path, { reload: !unsaved(documentRef.current), asked: true }); }} />}<div className="workspace-document" hidden={terminalMaximized || changesVisible}><div className="workspace-document-toolbar"><span title={document?.path}>{document ? `${document.path}${dirty ? ' •' : ''}` : t('파일을 선택하세요')}</span>{document && <><button disabled={saving || fileLoading} aria-label={t("파일 다시 불러오기")} title={t("파일 다시 불러오기")} onClick={() => { void openPath(document.path, { reload: true }); }}><RefreshCw size={15} /></button><button disabled={saving || fileLoading || downloading} aria-label={t('“{0}” 내려받기', { 0: nameOf(document.path) })} title={dirty ? t('내려받기 (저장하지 않은 변경은 들어가지 않습니다)') : t('내려받기')} onClick={() => { void download(document.path); }}><Download size={15} /></button>{document.kind === 'text' && <button disabled={fileLoading || !dirty || saving || !token} onClick={() => { void save(); }}><Save size={15} />{saving ? t('저장 중…') : t('저장')}</button>}<button disabled={saving || fileLoading} aria-label={t('파일 닫기')} onClick={() => { if (canLeave()) { supersede(); setDocument(null); } }}><X size={16} /></button></>}</div>{document ? <div className="workspace-editor-frame" inert={fileLoading || (saving && creation === 'file')} aria-busy={fileLoading || (saving && creation === 'file')}>{document.kind === 'media' ? <WorkspaceMedia key={`${document.path}:${editorVersion}`} cwd={cwd} path={document.path} media={document.media} version={editorVersion} onError={text => setError(text, document.path)} /> : document.kind === 'other' ? <div className="workspace-editor-empty"><File size={32} /><p>{nameOf(document.path)}</p><span>{translateMessage(document.reason)}</span><button className="workspace-download" disabled={saving || fileLoading || downloading} onClick={() => { void download(document.path); }}><Download size={15} />{t('내려받기')}</button></div> : <WorkspaceEditor key={`${document.path}:${editorVersion}`} path={document.path} content={document.content} onChange={content => setDocument(previous => previous?.kind === 'text' ? { ...previous, content } : previous)} onSave={() => { void save(); }} />}</div> : <div className="workspace-editor-empty"><File size={32} /><p>{t('왼쪽에서 파일을 선택하거나 새 파일을 만드세요.')}</p><span>{t('파일은 Tower 서버에 저장됩니다. 저장: Ctrl / ⌘ + S')}</span></div>}</div>
      {terminalStarted && token && <div className="workspace-terminal-pane" hidden={!terminalVisible}><WorkspaceTerminal cwd={cwd} machine={machine} token={token} maximized={terminalMaximized} onToggleMaximized={() => setTerminalMaximized(value => !value)} /></div>}</section></div>
  </main>;
}
