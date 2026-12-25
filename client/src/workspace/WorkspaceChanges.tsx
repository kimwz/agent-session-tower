import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ChevronRight, CodeXml, FileDiff, LoaderCircle, RefreshCw } from 'lucide-react';
import { EMPTY_BASE, MAX_CHANGE_DIFF_BYTES, type ChangeNote, type ConversationEdits, type WorkspaceChange, type WorkspaceChanges as Changes, type WorkspaceFileChange } from '../../../shared/workspace-changes';
import { api, ApiError } from '../common/lib';
import { localPart, nodeOf, workspacePath } from '../remote/scope';
import { translate as t, translateMessage, useI18n } from '../i18n/i18n';
import { diffLines, shownPath, type DiffLine } from './unified-diff';

/** Drawn at once; a phone takes long to lay out more. */
const LINES_AT_ONCE = 1500;
/** A longer line (minified code) is cut on the page. */
const LINE_LENGTH = 2000;
/** What an older Tower answers for a route it does not have (server/remote/router.ts). */
const NO_ROUTE = '찾을 수 없습니다.';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
/** One address's last answer, and which `version` of the question it answered. */
interface Answer<T> { path?: string; version?: number; value?: T; error?: unknown; loading: boolean }
/** Reads one address again whenever it or `version` changes, keeping the last answer until the next one. */
function useAnswer<T>(path: string | undefined, version: number): Answer<T> {
  const [answer, setAnswer] = useState<Answer<T>>({ loading: path !== undefined });
  useEffect(() => {
    if (path === undefined) return;
    const abort = new AbortController();
    setAnswer(previous => previous.path === path ? { ...previous, loading: true } : { path, loading: true });
    void api<T>(path, { signal: abort.signal }).then(value => { if (!abort.signal.aborted) setAnswer({ path, version, value, loading: false }); },
      error => { if (!abort.signal.aborted) setAnswer({ path, version, error, loading: false }); });
    return () => abort.abort();
  }, [path, version]);
  return answer.path === path ? answer : { loading: path !== undefined };
}

function statusLabel(change: Pick<WorkspaceChange, 'status'>): string {
  return { added: t('추가됨'), modified: t('수정됨'), deleted: t('삭제됨'), renamed: t('이름 바뀜'), untracked: t('새 파일') }[change.status];
}
/** Said in the list, in place of line counts. */
function shortNote(note: ChangeNote): string {
  return { binary: t('바이너리'), filtered: t('비교 안 함'), repository: t('다른 저장소'), symlink: t('링크'), mode: t('권한만'), name: '' }[note];
}
/** Why there are no lines to show. */
function noteText(note: ChangeNote): string {
  return {
    binary: t('바이너리 파일이라 줄 단위로 비교할 수 없습니다.'),
    filtered: t('Git 필터(예: Git LFS)를 거치는 파일이라 내용을 비교하지 않았습니다. Tower는 저장소의 필터를 실행하지 않습니다.'),
    repository: t('다른 Git 저장소가 들어 있는 폴더입니다. 여기에는 그 저장소의 커밋이 바뀐 것만 보입니다.'),
    symlink: t('심볼릭 링크라 내용을 읽지 않았습니다.'),
    mode: t('내용은 그대로이고 실행 권한만 바뀌었습니다.'),
    name: t('파일 이름에 여기서 열 수 없는 문자가 있습니다.'),
  }[note];
}

function DiffRow({ line }: { line: DiffLine }) {
  if (line.kind === 'hunk') return <div className="workspace-diff-line is-hunk"><span /><code>{line.text || '⋯'}</code></div>;
  if (line.kind === 'note') return <div className="workspace-diff-line is-note"><span /><code>{line.text === 'No newline at end of file' ? t('파일 끝에 줄바꿈이 없습니다.') : line.text}</code></div>;
  const long = line.text.length > LINE_LENGTH;
  return <div className={`workspace-diff-line is-${line.kind}`}><span>{line.number}</span><i>{line.kind === 'added' ? '+' : line.kind === 'removed' ? '−' : ' '}</i>
    <code>{long ? line.text.slice(0, LINE_LENGTH) : line.text}{long && <em> {t('… 줄이 길어 잘렸습니다')}</em>}</code></div>;
}

/** The lines of one file's change, or why there are none. */
export function FileChange({ change }: { change: WorkspaceFileChange }) {
  useI18n();
  const lines = useMemo(() => diffLines(change.diff), [change.diff]);
  const [shown, setShown] = useState(LINES_AT_ONCE);
  const none = change.note ? noteText(change.note) : change.status === 'unchanged' ? t('지금은 기준과 같습니다. 목록을 새로고침하세요.')
    : change.status === 'renamed' ? t('이름만 바뀌었습니다.') : t('빈 파일입니다.');
  return <>
    {(change.note || !lines.length) && <p className="workspace-change-note">{none}</p>}
    {lines.length > 0 && <div className="workspace-diff">{lines.slice(0, shown).map((line, index) => <DiffRow key={index} line={line} />)}</div>}
    {lines.length > shown && <button type="button" className="workspace-diff-more" onClick={() => setShown(value => value + LINES_AT_ONCE)}>{t('나머지 {0}줄 더 보기', { 0: lines.length - shown })}</button>}
    {change.cut && lines.length <= shown && <p className="workspace-change-note">{t('변경이 커서 앞부분 {0}KB까지만 보여 줍니다.', { 0: MAX_CHANGE_DIFF_BYTES / 1024 })}</p>}
  </>;
}

/** `base` is the commit the list was compared with; `onBaseGone` hears that it is not there any more. */
function OpenedChange({ cwd, base, change, version, onBaseGone, onOpenFile }: { cwd: string; base: string; change: WorkspaceChange; version: number; onBaseGone: () => void; onOpenFile: (path: string) => void }) {
  // Neither can be asked for: a link is never read, and the name cannot be sent.
  const refused = change.note === 'symlink' || change.note === 'name';
  const { value, error, loading } = useAnswer<WorkspaceFileChange>(refused ? undefined : workspacePath(cwd, '/api/workspace/changes/file', { path: change.path, ...(change.from ? { from: change.from } : {}), base }), version);
  // It stays gone while the same commit is asked for again, so a list that keeps naming it is read again only once.
  const gone = error instanceof ApiError && error.status === 410;
  useEffect(() => { if (gone) onBaseGone(); }, [gone, onBaseGone]);
  const openable = !refused && change.status !== 'deleted' && change.note !== 'repository';
  return <div className="workspace-change-detail" aria-busy={loading}>
    {openable && <button type="button" className="workspace-change-open" onClick={() => onOpenFile(change.path)}><CodeXml size={14} />{t('파일 열기')}</button>}
    {refused && <p className="workspace-change-note">{noteText(change.note!)}</p>}
    {loading && !value && <p className="workspace-change-note" role="status"><LoaderCircle size={13} className="spin" />{t('불러오는 중…')}</p>}
    {error !== undefined && <p className="workspace-change-note is-error" role="alert">{translateMessage(message(error))}</p>}
    {value && <FileChange key={version} change={value} />}
  </div>;
}

/** One changed file; opened, it shows its diff below and stays at the top while that is read. */
export function ChangeRow({ change, edited, open, onToggle, children }: { change: WorkspaceChange; edited: boolean; open: boolean; onToggle: () => void; children?: ReactNode }) {
  const path = shownPath(change.path), name = path.slice(path.lastIndexOf('/') + 1), folder = path.slice(0, path.length - name.length);
  const from = change.from && shownPath(change.from);
  // A large file is not counted; without a word its row would look like one without changed lines.
  const lines = change.note ? shortNote(change.note) : change.added === undefined ? t('줄 수 생략') : '';
  const toggle = (row: HTMLElement) => {
    onToggle();
    // Closed from deep inside a long diff, the row would be far above what is shown.
    if (open) requestAnimationFrame(() => row.scrollIntoView({ block: 'nearest' }));
  };
  return <li className={open ? 'is-open' : undefined}>
    <button type="button" className="workspace-change-row" aria-expanded={open} title={from ? `${from} → ${path}` : path} onClick={event => toggle(event.currentTarget)}>
      <ChevronRight size={14} className={`workspace-tree-chevron ${open ? 'expanded' : ''}`} />
      <span className="workspace-change-name"><span><strong>{name}</strong>{edited && <em className="workspace-change-mine">{t('이 대화')}</em>}</span>
        {(folder || from) && <small>{folder}{from && ` ← ${from}`}</small>}</span>
      <span className={`workspace-change-status is-${change.status}`}>{statusLabel(change)}</span>
      <span className="workspace-change-lines">{lines ? <small>{lines}</small> : <LineCounts added={change.added} removed={change.removed} />}</span>
    </button>
    {children}
  </li>;
}
function LineCounts({ added, removed }: { added?: number; removed?: number }) {
  return <>{Boolean(added) && <ins aria-label={t('{0}줄 추가', { 0: added! })}>+{added}</ins>}{Boolean(removed) && <del aria-label={t('{0}줄 삭제', { 0: removed! })}>−{removed}</del>}</>;
}

function baseText(changes: Changes): string {
  const commit = changes.base?.commit?.slice(0, 7) ?? '';
  if (changes.base?.kind === 'branch') return t('{0}에서 갈라진 뒤({1}) 바뀐 파일입니다. 커밋하지 않은 변경도 들어 있습니다.', { 0: changes.base.name ?? '', 1: commit });
  if (changes.base?.kind === 'commit') return t('비교할 기준 브랜치가 없어, 마지막 커밋({0}) 뒤에 바뀐 파일만 보입니다.', { 0: commit });
  return t('아직 커밋이 없는 저장소라 모든 파일이 새 파일입니다.');
}

const same = (path: string) => path.normalize('NFC');
/** What a folder's repository says changed, with one file's diff opened below it. */
export function ChangesList({ changes, edits, opened, onToggle, detail }: { changes: Changes; edits?: ConversationEdits; opened: ReadonlySet<string>; onToggle: (path: string) => void; detail: (change: WorkspaceChange) => ReactNode }) {
  useI18n();
  const mine = useMemo(() => new Set(edits?.paths.map(same)), [edits]);
  const isMine = (change: WorkspaceChange) => mine.has(same(change.path)) || Boolean(change.from && mine.has(same(change.from)));
  if (!changes.repository) return <div className="workspace-editor-empty"><FileDiff size={32} /><p>{t('Git 저장소가 아닌 폴더라 변경 내용을 볼 수 없습니다.')}</p></div>;
  const marked = changes.files.some(isMine);
  return <>
    <div className="workspace-changes-about">
      <p>{baseText(changes)}</p>
      <p>{t('폴더 전체의 변경이라, 같은 폴더에서 일한 다른 대화의 변경도 들어 있을 수 있습니다.')}{marked && ` ${t('‘이 대화’는 이 대화가 편집 도구로 고친 파일입니다.')}`}{edits?.cut && ` ${t('대화가 길어, 이 대화가 고친 파일은 최근 부분에서만 찾았습니다.')}`}</p>
      {Boolean(edits?.outside) && <p className="is-notice">{t('이 대화가 고친 파일 {0}개는 이 폴더 밖(예: 따로 만든 워크트리)에 있어 여기에 없습니다.', { 0: edits!.outside })}</p>}
      {changes.uncounted && <p className="is-notice">{t('저장소가 커서 줄 수와 이름 변경은 계산하지 못했습니다. 내용이 그대로인 파일도 들어 있을 수 있습니다.')}</p>}
      {changes.cut && <p className="is-notice">{t('바뀐 파일이 많아 {0}개까지만 보여 줍니다.', { 0: changes.files.length })}</p>}
    </div>
    {changes.files.length ? <ul className="workspace-change-list">{changes.files.map(change => <ChangeRow key={change.path} change={change} edited={isMine(change)} open={opened.has(change.path)} onToggle={() => onToggle(change.path)}>{opened.has(change.path) && detail(change)}</ChangeRow>)}</ul>
      : <div className="workspace-editor-empty"><FileDiff size={32} /><p>{t('바뀐 파일이 없습니다.')}</p></div>}
  </>;
}

/** `session` is the conversation open next to the workspace; the files it edited are marked. */
export function WorkspaceChanges({ cwd, session, request, onOpenFile }: { cwd: string; session?: string; request?: number; onOpenFile: (path: string) => void }) {
  useI18n();
  const [refresh, setRefresh] = useState(0);
  // Asked for again from the conversation, the list is read again too.
  const version = refresh + (request ?? 0);
  const { value: changes, version: answered = 0, error, loading } = useAnswer<Changes>(workspacePath(cwd, '/api/workspace/changes'), version);
  const base = changes?.base?.commit ?? EMPTY_BASE;
  const onBaseGone = useCallback(() => setRefresh(value => value + 1), []);
  // A conversation of another computer edited nothing here, and marks that cannot be read are only missing.
  const { value: edits } = useAnswer<ConversationEdits>(session && nodeOf(session) === nodeOf(cwd) ? workspacePath(cwd, '/api/workspace/changes/edited', { session: localPart(session) }) : undefined, version);
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = (path: string) => setOpened(previous => { const next = new Set(previous); if (next.has(path)) next.delete(path); else next.add(path); return next; });
  const outdated = nodeOf(cwd) && error instanceof ApiError && error.status === 404 && error.message === NO_ROUTE;
  const added = changes?.files.reduce((sum, file) => sum + (file.added ?? 0), 0), removed = changes?.files.reduce((sum, file) => sum + (file.removed ?? 0), 0);
  return <section className="workspace-changes" aria-label={t('변경 내용')} aria-busy={loading}>
    <div className="workspace-document-toolbar"><strong>{t('변경 내용')}</strong><span className="workspace-changes-total">{Boolean(changes?.files.length) && <>{t('파일 {0}개', { 0: changes!.files.length })} <LineCounts added={added} removed={removed} /></>}</span>
      <button type="button" disabled={loading} aria-label={t('새로고침')} title={t('새로고침')} onClick={() => setRefresh(value => value + 1)}>{loading ? <LoaderCircle size={15} className="spin" /> : <RefreshCw size={15} />}</button></div>
    <div className="workspace-changes-scroll">
      {error !== undefined && <div className="workspace-editor-empty" role="alert"><p>{outdated ? t('그 컴퓨터의 Tower를 업데이트하면 변경 내용을 볼 수 있습니다.') : translateMessage(message(error))}</p></div>}
      {loading && !changes && error === undefined && <div className="workspace-editor-empty" role="status"><LoaderCircle size={20} className="spin" /><p>{t('변경 내용을 불러오는 중…')}</p></div>}
      {changes && <ChangesList changes={changes} {...(edits ? { edits } : {})} opened={opened} onToggle={toggle} detail={change => <OpenedChange cwd={cwd} base={base} change={change} version={answered} onBaseGone={onBaseGone} onOpenFile={onOpenFile} />} />}
    </div>
  </section>;
}
