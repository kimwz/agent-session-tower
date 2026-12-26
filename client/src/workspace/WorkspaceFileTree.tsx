import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronRight, File, Folder, LoaderCircle, RefreshCw } from 'lucide-react';
import { api } from '../common/lib';
import { workspacePath } from '../remote/scope';
import { translate as t, translateMessage, useI18n } from '../i18n/i18n';

export type WorkspaceEntry = { name: string; path: string; type: 'file' | 'directory' };
/** A file or folder to show in its place in the tree; each request is another object, so asking again shows it again. */
export type Revealed = { path: string; folder: boolean };
type TreeSelection = {
  expanded: ReadonlySet<string>;
  folder: string;
  selectedFile?: string;
  /** The entry to scroll to once it is listed. */
  target?: { path: string; show: (name: HTMLElement | null) => void };
  disabled: boolean;
  onFolder: (path: string) => void;
  onFile: (path: string) => void;
};

/** Paths are compared in NFC: macOS may list a name decomposed that an agent wrote composed, and means the same file. */
const key = (path: string) => path.normalize('NFC');
const same = (path: string, other: string | undefined) => other !== undefined && key(path) === key(other);
/** The folders a path lies in, the outermost first. */
const parents = (path: string) => path.split('/').slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join('/'));

/** Nested lists preserve sibling context while each folder controls its own children. */
export function WorkspaceTreeEntries({ entries, childrenFor, ...selection }: TreeSelection & { entries: WorkspaceEntry[]; childrenFor: (path: string) => ReactNode }) {
  return <ul className="workspace-tree-entries">{entries.map(entry => {
    const directory = entry.type === 'directory';
    const expanded = directory && selection.expanded.has(key(entry.path));
    const selected = same(entry.path, directory ? selection.folder : selection.selectedFile);
    return <li key={entry.path}>
      <button type="button" disabled={selection.disabled} className={selected ? 'selected' : ''} title={entry.path} aria-expanded={directory ? expanded : undefined} aria-current={selected ? 'true' : undefined} onClick={() => directory ? selection.onFolder(entry.path) : selection.onFile(entry.path)}>
        {directory ? <ChevronRight size={12} className={`workspace-tree-chevron ${expanded ? 'expanded' : ''}`} /> : <span className="workspace-tree-spacer" />}
        {directory ? <Folder size={15} /> : <File size={15} />}<span ref={same(entry.path, selection.target?.path) ? selection.target?.show : undefined}>{entry.name}</span>
      </button>
      {expanded && childrenFor(entry.path)}
    </li>;
  })}</ul>;
}

type DirectoryProps = TreeSelection & { cwd: string; path: string; refresh: number };
function DirectoryListing({ cwd, path, refresh, ...selection }: DirectoryProps) {
  const [entries, setEntries] = useState<WorkspaceEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    setLoading(true); setError('');
    void api<{ entries: WorkspaceEntry[] }>(workspacePath(cwd, '/api/workspace/tree', { path }), { signal: abort.signal }).then(result => {
      if (!abort.signal.aborted) setEntries(result.entries);
    }).catch(error => {
      if (!abort.signal.aborted) setError(error instanceof Error ? error.message : String(error));
    }).finally(() => { if (!abort.signal.aborted) setLoading(false); });
    return () => abort.abort();
  }, [cwd, path, refresh, retry]);
  return <div className="workspace-tree-branch" aria-busy={loading}>
    {loading && !entries.length && <div className="workspace-tree-status" role="status"><LoaderCircle size={12} className="spin" /><span>{t('불러오는 중…')}</span></div>}
    {error && <div className="workspace-tree-error" role="alert"><span>{translateMessage(error)}</span><button type="button" disabled={selection.disabled} onClick={() => setRetry(value => value + 1)} title={t('다시 시도')} aria-label={t('다시 시도')}><RefreshCw size={13} /></button></div>}
    <WorkspaceTreeEntries {...selection} entries={entries} childrenFor={child => <DirectoryListing key={child} {...selection} cwd={cwd} path={child} refresh={refresh} />} />
    {!loading && !error && !entries.length && <p className="workspace-tree-status">{t('비어 있는 폴더')}</p>}
  </div>;
}

/**
 * The folders of the selected file are open; `reveal` also scrolls to what was asked for from elsewhere (a conversation),
 * once the tree is `shown`.
 */
export function WorkspaceFileTree({ cwd, refresh, reveal, shown, onSelectFolder, ...selection }: Omit<TreeSelection, 'expanded' | 'onFolder' | 'target'> & { cwd: string; refresh: number; reveal?: Revealed; shown: boolean; onSelectFolder: (path: string) => void }) {
  useI18n();
  const list = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const expand = (paths: string[]) => setExpanded(previous => paths.every(path => previous.has(key(path))) ? previous : new Set([...previous, ...paths.map(key)]));
  useEffect(() => { if (selection.selectedFile) expand(parents(selection.selectedFile)); }, [selection.selectedFile]);
  useEffect(() => {
    if (!reveal) return;
    expand(reveal.folder ? [...parents(reveal.path), reveal.path] : parents(reveal.path));
    if (!reveal.path) list.current?.scrollTo(0, 0);
  }, [reveal]);
  // Its row may be listed only later; once scrolled to, the owner's own scrolling is left alone.
  const scrolled = useRef<Revealed>(undefined);
  const target = useMemo(() => shown && reveal ? { path: reveal.path, show: (name: HTMLElement | null) => {
    if (!name || scrolled.current === reveal) return;
    scrolled.current = reveal;
    name.scrollIntoView({ block: 'center', inline: 'nearest' });
  } } : undefined, [reveal, shown]);
  const onFolder = (path: string) => {
    onSelectFolder(path);
    setExpanded(previous => { const next = new Set(previous); if (!next.delete(key(path))) next.add(key(path)); return next; });
  };
  return <div className="workspace-file-list" ref={list}><DirectoryListing {...selection} target={target} cwd={cwd} path="" refresh={refresh} expanded={expanded} onFolder={onFolder} /></div>;
}
