import { useCallback, useRef, useState } from 'react';
import { ACTIONS, actionPath, type ActionAnswers, type ActionKind, type ActionName } from '../../../shared/api/actions';
import { REQUEST_TOKEN_HEADER } from '../../../shared/app-identity';
import { forgetRequest, nodeHeaders, nodePath, outcomeUnknownThere, settleRequest, splitScopedId } from '../remote/scope';
import { api } from './lib';

/**
 * Sends a change to this computer, or to joined computer `node`. `once` names a request that must not run twice there:
 * sent again unchanged after a lost answer it keeps its request ID and runs once. Once that computer answers that it
 * cannot tell whether an earlier send ran, the owner has been told to look first, and the next send is a new request.
 * This computer knows IDs only of what starts a turn (chat-drafts.ts, new-session-draft.ts), so nothing here has one.
 */
export async function sendChange<T>(path: string, token: string, body: unknown = {}, { node, once, signal }: { node?: string; once?: string; signal?: AbortSignal } = {}): Promise<T> {
  const key = node && once, text = JSON.stringify(body), plain = { 'Content-Type': 'application/json', [REQUEST_TOKEN_HEADER]: token };
  try {
    const answer = await api<T>(nodePath(node, path), { method: 'POST', headers: key ? nodeHeaders(node, plain, key, text) : plain, body: text, ...(signal ? { signal } : {}) });
    if (key) settleRequest(node, key);
    return answer;
  } catch (error) {
    if (key) { if (outcomeUnknownThere(error)) forgetRequest(node, key); else settleRequest(node, key, error); }
    throw error;
  }
}

/**
 * Does something to one conversation or run (shared/api/actions.ts), named as this page names it, on the computer it is
 * on; `ids` are what else the action's path names. A joined computer asks for a request ID with what starts work. Each
 * press is a request of its own: what must not happen twice there is told by what it is about.
 */
export async function sendAction<Name extends ActionName>(name: Name, scoped: string, token: string, body: unknown = {}, ...ids: string[]): Promise<Pick<ActionAnswers, ActionKind<Name>>> {
  const { node, id } = splitScopedId(scoped), plain = { 'Content-Type': 'application/json', [REQUEST_TOKEN_HEADER]: token };
  return api(nodePath(node, actionPath(name, id, ...ids)), { method: 'POST', headers: ACTIONS[name].startsWork ? nodeHeaders(node, plain) : plain, body: JSON.stringify(body) });
}

const quiet = { error: '', notice: '' };
/**
 * The changes one part of the page makes: one at a time, and what the last one said. `shown` is what that part is
 * about (a computer, a folder); an outcome is never said of another one.
 */
export function useChange(shown?: unknown) {
  const [busy, setBusy] = useState('');
  const [said, setSaid] = useState({ ...quiet, of: shown });
  if (said.of !== shown) setSaid({ ...quiet, of: shown });
  const running = useRef(false), place = useRef(shown);
  place.current = shown;
  const say = useCallback((words: Partial<typeof quiet>) => setSaid({ ...quiet, ...words, of: place.current }), []);
  /**
   * Answers what the change did, or nothing when it failed. `done` is what to say of it. While one runs another does
   * nothing, so what asks for one, and what is cleared after it, is disabled while `busy`, which says `name`.
   */
  const run = useCallback(async <R,>(work: () => Promise<R>, done: string | ((value: R) => string | Partial<typeof quiet>) = '', name = 'change'): Promise<{ value: R } | undefined> => {
    if (running.current) return undefined;
    running.current = true;
    const from = place.current;
    const end = (words: Partial<typeof quiet>) => { if (from === place.current) say(words); };
    setBusy(name); say({});
    try {
      const value = await work();
      const words = typeof done === 'function' ? done(value) : done;
      end(typeof words === 'string' ? { notice: words } : words);
      return { value };
    } catch (error) { end({ error: error instanceof Error ? error.message : String(error) }); return undefined; }
    finally { running.current = false; setBusy(''); }
  }, [say]);
  return { busy, error: said.error, notice: said.notice, run, say };
}
