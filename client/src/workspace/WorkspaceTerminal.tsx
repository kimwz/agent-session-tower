import { useEffect, useId, useImperativeHandle, useRef, useState, type Ref } from 'react';
import { Terminal } from '@xterm/xterm';
import { Maximize2, Minimize2, Plus, Users, X } from 'lucide-react';
import { FitAddon } from '@xterm/addon-fit';
import { isTerminalReport, TypedInput } from './terminal-input';
import { openTerminalSocket, openTerminalStream, socketUrl, type TerminalConnection, type TerminalConnectionHandlers } from './terminal-connection';
import { bindWorkspaceTerminal, workspaceTerminalSession, forgetWorkspaceTerminal, MAX_TERMINAL_TABS, nextTerminalTab, readTerminalTabs, saveTerminalTabs, savedWorkspaceTerminal, settleTerminalRequest, shellMayRun, terminalRequest, terminalSlot, type TerminalTab } from './terminal-session';
import { absoluteTime, api, ApiError, relativeTime } from '../common/lib';
import { localPart, nodeHeaders, nodeOf, nodePath, requestId, workspacePath } from '../remote/scope';
import { REQUEST_TOKEN_HEADER } from '../../../shared/app-identity';
import { translate as t, translateMessage, useI18n } from '../i18n/i18n';

/** The terminal host's refusal when the computer has as many shells as it allows (other 429s are request budgets). */
const TERMINAL_LIMIT = /^열려 있는 터미널이 너무 많습니다/;
/** `fresh`: start a new shell if the tab's shell is gone; otherwise only reach the one it has again. */
interface TerminalControls { close(): Promise<void>; restart(fresh: boolean): void }
/**
 * A shell in this folder, and who opened it as this page sees it: this computer (`self`), the computer it runs on
 * (`computer`), or a controlling computer (`controller`, named when known).
 */
interface SharedShell { id: string; openedAt: string; origin: 'self' | 'computer' | 'controller'; openedBy?: string }
/** A shell in another folder of the same computer: it counts against the computer's limit like any other. */
interface OtherShell extends SharedShell { cwd: string }
/** `lost`: the tab could not reach its shell, which may still be running. */
interface TerminalState { starting: boolean; exited: boolean; lost?: boolean }

/** `machine` names the joined computer a scoped `cwd` belongs to; its shells run there and other controllers can join them. */
export function WorkspaceTerminal({ cwd, machine, token, maximized, onToggleMaximized }: { cwd: string; machine?: string; token: string; maximized: boolean; onToggleMaximized: () => void }) {
  useI18n();
  const [tabs, setTabs] = useState(() => readTerminalTabs(cwd));
  const [active, setActive] = useState(() => tabs[0]?.key ?? '');
  const [states, setStates] = useState<Record<string, TerminalState>>({});
  const [error, setError] = useState('');
  const controls = useRef(new Map<string, TerminalControls>());
  const tabButtons = useRef(new Map<string, HTMLButtonElement>());
  useEffect(() => { const saved = readTerminalTabs(cwd); setTabs(saved); setActive(saved[0]?.key ?? ''); }, [cwd]);
  const current = states[active];
  const commit = (next: TerminalTab[]) => { setTabs(next); saveTerminalTabs(cwd, next); };
  const node = nodeOf(cwd);
  const full = tabs.length >= MAX_TERMINAL_TABS;
  const add = (shell?: string) => {
    if (full) return;
    const next = nextTerminalTab(tabs);
    // Joining a shell opened elsewhere: the new tab reconnects to it instead of starting one.
    const tab: TerminalTab = shell ? { ...next, joined: true } : next;
    if (shell) bindWorkspaceTerminal(terminalSlot(cwd, tab), shell);
    commit([...tabs, tab]); setActive(tab.key); setError(''); setShared(null);
  };
  // Shells in this folder that no tab here shows, whoever opened them.
  const [shared, setShared] = useState<SharedShell[] | null>(null);
  const [others, setOthers] = useState<{ shells: OtherShell[]; hidden: number }>({ shells: [], hidden: 0 });
  const [ending, setEnding] = useState('');
  const sharedId = useId();
  const sharedToggle = useRef<HTMLButtonElement>(null);
  const sharedMenu = useRef<HTMLDivElement>(null);
  const showShared = async () => {
    try {
      const { terminals } = await api<{ terminals: SharedShell[] }>(workspacePath(cwd, '/api/workspace/terminals'));
      const shown = new Set(tabs.map(tab => savedWorkspaceTerminal(terminalSlot(cwd, tab))).filter(Boolean));
      // The rest of the computer's shells: the limit counts them all, wherever they were opened. A computer too old to
      // list them shows only this folder's.
      const all = await api<{ terminals: OtherShell[] | null; hidden?: number }>(nodePath(node, '/api/workspace/terminals/all')).catch(() => ({ terminals: null, hidden: 0 }));
      const here = new Set(terminals.map(shell => shell.id));
      setOthers({ shells: (all.terminals ?? []).filter(shell => !here.has(shell.id) && !shown.has(shell.id)), hidden: all.hidden ?? 0 });
      setShared(terminals.filter(shell => !shown.has(shell.id))); setEnding('');
    } catch (value) { setError(value instanceof Error ? value.message : String(value)); }
  };
  const hideShared = (focus = false) => { setShared(null); setEnding(''); if (focus) sharedToggle.current?.focus(); };
  useEffect(() => {
    if (!shared) return;
    sharedMenu.current?.querySelector<HTMLButtonElement>('.workspace-terminal-shared-menu button:not(:disabled)')?.focus();
    const outside = (event: PointerEvent) => { if (!sharedMenu.current?.contains(event.target as Node)) hideShared(); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [shared !== null]);
  // Ending a shell is explicit and ends it for every window and computer using it.
  const end = async (shell: SharedShell) => {
    try { await api(nodePath(node, `/api/workspace/terminals/${encodeURIComponent(shell.id)}/close`), { method: 'POST', headers: nodeHeaders(node, { 'Content-Type': 'application/json', [REQUEST_TOKEN_HEADER]: token }), body: '{}' }); }
    catch (value) { if (!(value instanceof ApiError) || ![404, 409].includes(value.status)) { setError(value instanceof Error ? value.message : String(value)); return; } }
    setEnding(''); setShared(list => list?.filter(item => item.id !== shell.id) ?? null);
    setOthers(current => ({ ...current, shells: current.shells.filter(item => item.id !== shell.id) }));
    // The row that had focus is gone; focus moves on to the next one, or back to the list's button.
    window.setTimeout(() => (sharedMenu.current?.querySelector<HTMLButtonElement>('.workspace-terminal-shared-menu button:not(:disabled)') ?? sharedToggle.current)?.focus());
  };
  const opener = (shell: SharedShell) => shell.origin === 'self' ? t('이 컴퓨터에서 연 터미널') : shell.origin === 'computer' ? t('그 컴퓨터에서 연 터미널')
    : shell.openedBy ? t('{0}이(가) 연 터미널', { 0: shell.openedBy }) : t('다른 제어 컴퓨터가 연 터미널');
  // Closing a tab is the explicit stop action for its shell; a failed close keeps the tab. A tab that joined a
  // shell opened elsewhere only leaves it, and the shell stays open for whoever uses it.
  const close = async (tab: TerminalTab) => {
    settleTerminalRequest(terminalSlot(cwd, tab));
    if (tab.joined) {
      const slot = terminalSlot(cwd, tab);
      const id = savedWorkspaceTerminal(slot);
      if (id) forgetWorkspaceTerminal(slot, id);
    } else {
      try { await controls.current.get(tab.key)?.close(); }
      catch (value) { setError(value instanceof Error ? value.message : String(value)); return; }
    }
    // Read the latest tabs: another close may have finished while this one waited.
    setTabs(current => {
      const index = current.findIndex(item => item.key === tab.key);
      const next = current.filter(item => item.key !== tab.key);
      saveTerminalTabs(cwd, next);
      setActive(selected => selected === tab.key ? next[Math.min(index, next.length - 1)]?.key ?? '' : selected);
      return next;
    });
    setError('');
  };
  // A joined tab whose shell ended starts its own on request, and from then on closing it ends that one.
  const own = (key: string) => setTabs(current => {
    const next = current.map(item => item.key === key ? { key: item.key, number: item.number } : item);
    saveTerminalTabs(cwd, next);
    return next;
  });
  const move = (from: string, offset: number) => {
    const index = tabs.findIndex(tab => tab.key === from);
    const target = tabs[(index + offset + tabs.length) % tabs.length];
    if (!target) return;
    setActive(target.key); tabButtons.current.get(target.key)?.focus();
  };
  return <section className="workspace-terminal"><div className="workspace-terminal-toolbar">
    <div className="workspace-terminal-tabs" role="tablist" aria-label={t('터미널')}>
      {tabs.map(tab => {
        const label = t('터미널 {0}', { 0: tab.number });
        const state = states[tab.key];
        const leave = tab.joined ? t('{0}에서 나가기 (터미널은 계속 열려 있습니다)', { 0: label }) : t('{0} 닫기 (터미널이 끝납니다)', { 0: label });
        return <div key={tab.key} className={`workspace-terminal-tab${tab.key === active ? ' active' : ''}${state?.exited ? ' exited' : ''}`}>
          <button ref={element => { if (element) tabButtons.current.set(tab.key, element); else tabButtons.current.delete(tab.key); }} role="tab" id={`workspace-terminal-tab-${tab.key}`} aria-selected={tab.key === active} aria-controls={`workspace-terminal-panel-${tab.key}`} tabIndex={tab.key === active ? 0 : -1}
            title={tab.joined ? t('다른 곳에서 연 터미널입니다') : undefined}
            onClick={() => setActive(tab.key)} onKeyDown={event => { if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') { event.preventDefault(); move(tab.key, event.key === 'ArrowRight' ? 1 : -1); } }}>{tab.joined && <Users size={11} aria-hidden="true" />}{label}</button>
          <button className="workspace-terminal-tab-close" aria-label={leave} title={leave} disabled={!state || (state.starting && !tab.joined)} onClick={() => { void close(tab); }}><X size={12} /></button>
        </div>;
      })}
      <button className="workspace-terminal-add" aria-label={t('새 터미널 탭')} title={full ? t('터미널 탭은 최대 {0}개까지 열 수 있습니다.', { 0: MAX_TERMINAL_TABS }) : t('새 터미널 탭')} disabled={full} onClick={() => add()}><Plus size={14} /></button>
    </div>
    <div className="workspace-terminal-shared" ref={sharedMenu} onKeyDown={event => { if (event.key === 'Escape' && shared) { event.preventDefault(); event.stopPropagation(); hideShared(true); } }}>
      <button ref={sharedToggle} aria-expanded={shared !== null} aria-controls={shared ? sharedId : undefined} title={t('이 폴더에 열려 있는 다른 터미널에 들어가거나 끝냅니다')} onClick={() => { if (shared) hideShared(); else void showShared(); }}><Users size={14} />{t('열린 터미널')}</button>
      {shared && <div id={sharedId} className="workspace-terminal-shared-menu" role="group" aria-label={t('열린 터미널')}>{shared.length ? <ul>{shared.map(shell => {
        const who = opener(shell);
        return <li key={shell.id}><span><strong>{who}</strong><small title={absoluteTime(shell.openedAt)}>{relativeTime(shell.openedAt)}</small></span>
          {ending === shell.id
            ? <><button className="danger" onClick={() => { void end(shell); }}>{t('모두에게서 끝내기')}</button><button onClick={() => setEnding('')}>{t('취소')}</button></>
            : <><button disabled={full} title={full ? t('터미널 탭은 최대 {0}개까지 열 수 있습니다.', { 0: MAX_TERMINAL_TABS }) : undefined} onClick={() => add(shell.id)}>{t('들어가기')}</button>
              <button aria-label={t('이 터미널 끝내기: {0}', { 0: who })} title={t('이 터미널을 끝냅니다')} onClick={() => setEnding(shell.id)}><X size={12} /></button></>}
        </li>;
      })}</ul> : <p>{t('다른 곳에서 연 터미널이 없습니다.')}</p>}
        {(others.shells.length > 0 || others.hidden > 0) && <>
          <strong className="workspace-terminal-shared-heading">{t('이 컴퓨터의 다른 폴더')}</strong>
          {others.shells.length > 0 && <ul>{others.shells.map(shell => {
            const who = opener(shell);
            return <li key={shell.id}><span><strong title={shell.cwd}>{shell.cwd}</strong><small title={absoluteTime(shell.openedAt)}>{who} · {relativeTime(shell.openedAt)}</small></span>
              {ending === shell.id
                ? <><button className="danger" onClick={() => { void end(shell); }}>{t('모두에게서 끝내기')}</button><button onClick={() => setEnding('')}>{t('취소')}</button></>
                : <button aria-label={t('이 터미널 끝내기: {0}', { 0: shell.cwd })} title={t('이 터미널을 끝냅니다')} onClick={() => setEnding(shell.id)}><X size={12} /></button>}
            </li>;
          })}</ul>}
          {others.hidden > 0 && <p>{t('공유하지 않는 폴더에도 터미널 {0}개가 열려 있습니다. 그 컴퓨터에서 끝낼 수 있습니다.', { 0: others.hidden })}</p>}
        </>}</div>}
    </div>
    <span>{machine ? t('명령은 {0}에서 실행됩니다', { 0: machine }) : t('명령은 Tower 서버에서 실행됩니다')}</span>
    {current?.exited && <button onClick={() => controls.current.get(active)?.restart(!current.lost)}>{current.lost ? t('다시 연결') : t('새 터미널')}</button>}
    <button aria-label={maximized ? t('터미널 최대화 해제') : t('터미널 최대화')} title={maximized ? t('터미널 최대화 해제') : t('터미널 최대화')} aria-pressed={maximized} onClick={onToggleMaximized}>{maximized ? <Minimize2 size={15} /> : <Maximize2 size={15} />}</button>
  </div>
  {error && <p role="alert" className="workspace-error">{translateMessage(error)}</p>}
  {tabs.map(tab => <TerminalPane key={tab.key} ref={value => { if (value) controls.current.set(tab.key, value); else controls.current.delete(tab.key); }} cwd={cwd} tab={tab} token={token} active={tab.key === active}
    onState={state => setStates(previous => ({ ...previous, [tab.key]: state }))} onOwned={() => own(tab.key)} onTooMany={() => { if (!shared) void showShared(); }} />)}
  {!tabs.length && <div className="workspace-terminal-empty"><p>{t('열린 터미널이 없습니다.')}</p><button onClick={() => add()}><Plus size={14} />{t('새 터미널')}</button></div>}
  </section>;
}

function TerminalPane({ cwd, tab, token, active, onState, onOwned, onTooMany, ref }: { cwd: string; tab: TerminalTab; token: string; active: boolean; onState: (state: TerminalState) => void; onOwned: () => void; onTooMany: () => void; ref: Ref<TerminalControls> }) {
  const host = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<{ terminal: Terminal; fit: FitAddon }>(undefined);
  const closeSession = useRef<() => Promise<void>>(async () => {});
  const report = useRef(onState);
  report.current = onState;
  const owned = useRef(onOwned);
  owned.current = onOwned;
  const tooMany = useRef(onTooMany);
  tooMany.current = onTooMany;
  // A tab that joined a shell opened elsewhere starts one only when asked to after that shell is gone.
  const joined = useRef(Boolean(tab.joined));
  const fresh = useRef(false);
  const visible = useRef(active);
  visible.current = active;
  const [error, setError] = useState('');
  const [exited, setExited] = useState(false);
  const [lost, setLost] = useState(false);
  const [starting, setStarting] = useState(true);
  const [generation, setGeneration] = useState(0);
  const slot = terminalSlot(cwd, tab);
  useImperativeHandle(ref, () => ({ close: () => closeSession.current(), restart: value => { fresh.current = value; setGeneration(current => current + 1); } }), []);
  useEffect(() => { report.current({ starting, exited, lost }); }, [starting, exited, lost]);
  useEffect(() => {
    if (!active || !terminalRef.current || !host.current?.clientWidth) return;
    terminalRef.current.fit.fit(); terminalRef.current.terminal.focus();
  }, [active]);
  useEffect(() => {
    if (!host.current || !token) return;
    let disposed = false;
    let id = '';
    let closed = false;
    let connection: TerminalConnection | undefined;
    let ready = false;
    const typed = new TypedInput();
    /** The page says that something typed may not have arrived, until the line it belonged to is sent or given up. */
    let missed = false;
    let reconnect: ReturnType<typeof setTimeout> | undefined;
    // Replayed output can contain queries a program sent long ago. Answering them again
    // would type the replies (such as `1;2c`) into whatever now owns the shell.
    let created = false;
    let replayUntil = 0;
    let replaying = 0;
    /** Output before a connection is listening is history, unless the shell is new. */
    let history = false;
    /** The place in the shell's output this tab has shown up to, to continue from after a reconnect. */
    let lastId: string | undefined;
    /** Whether the screen shows any of the shell's output. */
    let shown = false;
    /** Proxies in front of Tower may refuse WebSockets; after two that never opened, the tab uses an event stream. */
    let stream = false;
    let socketFailures = 0;
    const terminal = new Terminal({ cursorBlink: true, fontSize: 13, fontFamily: 'ui-monospace, monospace', theme: { background: '#0c1420', foreground: '#dce6f3' } });
    const fit = new FitAddon(); terminal.loadAddon(fit); terminal.open(host.current); fit.fit();
    terminalRef.current = { terminal, fit };
    setError(''); setExited(false); setLost(false); setStarting(true);
    const asked = fresh.current;
    fresh.current = false;
    let failedOpens = 0;
    let requestToken = token;
    const node = nodeOf(cwd);
    /** `once` is the ID of a request another computer must run only once, even when it is sent again later. */
    const postPath = async <T,>(path: string, body: object, once?: string): Promise<T> => {
      // Another computer runs a request once per request ID, including when it is sent again below.
      const extra = once ? { 'X-Tower-Request-Id': once } : nodeHeaders(node, {});
      const send = () => api<T>(nodePath(node, path), { method: 'POST', headers: { 'Content-Type': 'application/json', [REQUEST_TOKEN_HEADER]: requestToken, ...extra }, body: JSON.stringify(body) });
      try { return await send(); }
      catch (error) {
        // A 403 rejects before terminal input is delivered. Never retry a lost response.
        if (!(error instanceof ApiError) || error.status !== 403 || !await refreshToken()) throw error;
        return send();
      }
    };
    /** Whether the server gave a token other than the one this tab used (it restarted since). */
    const refreshToken = async () => {
      const fresh = await api<{ token: string }>('/api/bootstrap');
      if (fresh.token === requestToken) return false;
      requestToken = fresh.token;
      return true;
    };
    const post = (action: string, body: object) => postPath(`/api/workspace/terminals/${encodeURIComponent(id)}/${action}`, body);
    const fail = (value: unknown) => { if (!disposed) setError(value instanceof Error ? value.message : t('터미널 연결에 실패했습니다.')); };
    const input = terminal.onData(data => {
      if (closed || (replaying && isTerminalReport(data))) return;
      if (missed && ready && /[\r\x03]/.test(data)) { missed = false; setError(''); }
      typed.type(data);
    });
    const resize = terminal.onResize(({ cols, rows }) => { if (ready && !closed) connection?.resize(cols, rows); });
    const observer = new ResizeObserver(() => { if (!disposed && host.current?.clientWidth && host.current.clientHeight) fit.fit(); }); observer.observe(host.current);
    const finish = () => { forgetWorkspaceTerminal(slot, id); closed = true; ready = false; typed.end(); terminal.options.disableStdin = true; connection?.close(); setExited(true); };
    closeSession.current = async () => { if (!id || closed) { if (id) forgetWorkspaceTerminal(slot, id); return; } try { await post('close', {}); }
      catch (error) { if (!(error instanceof ApiError) || ![404, 409].includes(error.status)) throw error; }
      finish(); };
    void workspaceTerminalSession(slot,
      saved => postPath(`/api/workspace/terminals/${encodeURIComponent(saved)}/resize`, { cols: terminal.cols, rows: terminal.rows }),
      async () => {
        if (joined.current && !asked) throw Object.assign(new Error(t('이 터미널은 닫혔습니다. 새 터미널을 열 수 있습니다.')), { status: 404 });
        // From here the tab has a shell of its own, and closing it ends that shell.
        if (joined.current) { joined.current = false; owned.current(); }
        // A shell whose answer was lost is the one a new try gets back, even after a reload, not a second shell.
        const once = node ? terminalRequest(slot, () => requestId()) : undefined;
        // Only a request never sent before is sure to get a shell with no history to replay.
        created = !once?.reused;
        try { const { id } = await postPath<{ id: string }>('/api/workspace/terminals', { cwd: localPart(cwd), cols: terminal.cols, rows: terminal.rows }, once?.id); settleTerminalRequest(slot); return id; }
        catch (error) {
          // 410: it ran, and its shell was closed since. Anything else keeps the request for the next try.
          if ((error as { status?: number }).status === 410) settleTerminalRequest(slot);
          throw error;
        }
      },
    ).then(result => {
      id = result;
      if (disposed) return;
      setStarting(false);
      const gone = () => { if (disposed || closed) return; terminal.writeln(`\r\n${t('터미널이 더 이상 없습니다.')}`); finish(); };
      // Before listening again, check the shell is still there: a closed one ends this tab instead of retrying forever.
      const retry = () => {
        if (disposed || closed) return;
        // Whatever the shell printed meanwhile is replayed, so it is not answered as if it were new.
        created = false;
        postPath(`/api/workspace/terminals/${encodeURIComponent(id)}/resize`, { cols: terminal.cols, rows: terminal.rows }).then(() => {
          if (!disposed && !closed) connect();
        }, error => {
          if (disposed || closed) return;
          if (error instanceof ApiError && [404, 409].includes(error.status)) gone();
          else reconnect = setTimeout(retry, 5000);
        });
      };
      const connect = () => {
        ready = false;
        history = !created;
        // A connection that cannot continue where this tab got to replays the shell's output from the start; the
        // screen starts over so nothing shows twice.
        const resumes = !stream && lastId !== undefined;
        if (!resumes && shown) { terminal.reset(); shown = false; lastId = undefined; }
        const handlers: TerminalConnectionHandlers = {
          ready: () => {
            if (disposed || closed) return;
            ready = true; failedOpens = 0; socketFailures = 0;
            // A new shell has no history on its first connection; every reconnect replays some (an event stream that
            // reconnected by itself too).
            if (!created) replayUntil = Date.now() + 500;
            history = false; created = false;
            connection?.resize(terminal.cols, terminal.rows);
            missed ||= typed.dropping;
            setError(missed ? t('연결이 끊길 때 입력한 내용은 셸에 전달되지 않았을 수 있습니다. 다시 보내지 않았으니 화면을 확인하고 입력하세요.') : '');
            if (connection) typed.listening(connection);
            if (visible.current) terminal.focus();
          },
          output: (data, outputId) => {
            if (outputId !== undefined) lastId = outputId;
            shown = true;
            if (!history && Date.now() >= replayUntil) { terminal.write(data); return; }
            replaying++; terminal.write(data, () => { replaying--; });
          },
          exit: exitCode => { if (disposed || closed) return; terminal.writeln(`\r\n${t('터미널 종료 (코드 {0})', { 0: exitCode })}`); finish(); },
          gone,
          interrupted: () => { if (!disposed && !closed) setError(t('터미널 연결이 끊겼습니다. 다시 연결하는 중입니다.')); },
          lost: (opened, undelivered) => {
            if (disposed || closed) return;
            ready = false;
            typed.lost(undelivered);
            setError(typed.dropping ? t('터미널 연결이 끊겨 다시 연결하는 중입니다. 방금 입력한 내용은 셸에 전달되지 않았을 수 있고, 다시 연결될 때까지 입력을 받지 않습니다.') : t('터미널 연결이 끊겼습니다. 다시 연결하는 중입니다.'));
            // Two sockets that never reached the server: use the event stream, and try a socket again once it drops. One
            // left over a key that did not arrive did not drop.
            if (stream) { if (!undelivered) { stream = false; socketFailures = 0; } }
            else if (!opened && ++socketFailures >= 2) stream = true;
            if (++failedOpens >= 3) setError(node ? t('터미널에 다시 연결하지 못했습니다. 이 터미널을 보는 창이 너무 많거나 그 컴퓨터에 닿지 않습니다. 계속 다시 시도합니다.')
              : t('터미널에 다시 연결하지 못했습니다. 이 터미널을 보는 창이 너무 많을 수 있습니다. 계속 다시 시도합니다.'));
            reconnect = setTimeout(retry, failedOpens <= 1 ? 500 : Math.min(3000 * failedOpens, 30_000));
          },
          refused: (_status, message) => fail(new Error(message)),
        };
        const path = nodePath(node, `/api/workspace/terminals/${encodeURIComponent(id)}/${stream ? 'events' : 'socket'}`);
        connection = stream ? openTerminalStream(path, (action, body) => post(action, body), handlers)
          : openTerminalSocket(socketUrl(path), requestToken, resumes ? lastId : undefined, handlers, { refusedHello: () => { void refreshToken().catch(() => {}); /* best-effort: the next try asks again */ } });
      };
      connect();
    }).catch(value => {
      closed = true; terminal.options.disableStdin = true; fail(value);
      // Without an answer that the shell is gone, it may still be running: the tab offers to reach it again. A refusal
      // from a computer that is there (an old terminal host, a shell that did not start) is not a lost connection.
      const { status } = value as { status?: number };
      // The computer has as many shells as it allows: show where they are, so the owner can end the ones left over.
      if (status === 429 && !disposed && value instanceof Error && TERMINAL_LIMIT.test(value.message)) tooMany.current();
      if (!disposed) { setStarting(false); setExited(true); setLost(shellMayRun(slot, value)); }
    });
    return () => { disposed = true; typed.end(); clearTimeout(reconnect); input.dispose(); resize.dispose(); observer.disconnect(); connection?.close(); terminal.dispose(); if (terminalRef.current?.terminal === terminal) terminalRef.current = undefined; };
  }, [cwd, slot, token, generation]);
  return <div className="workspace-terminal-panel" role="tabpanel" id={`workspace-terminal-panel-${tab.key}`} aria-labelledby={`workspace-terminal-tab-${tab.key}`} hidden={!active}>
    {error && <p role="alert" className="workspace-error">{translateMessage(error)}</p>}
    <div ref={host} className="workspace-terminal-screen" />
  </div>;
}
