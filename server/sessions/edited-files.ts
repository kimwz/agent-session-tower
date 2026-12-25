import { isAbsolute } from 'node:path';
import type { ChatMessage, Session, SessionDetail } from '../../shared/types.js';
import { codexShellCalls } from '../worktrees/commands.js';

/** A file an agent changed with an edit tool, as the tool named it: absolute, or relative to `cwd`, the folder it worked in. */
export interface EditedFile { cwd: string; path: string }

/** Claude Code's edit tools; their input names the file. */
const CLAUDE_EDITS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
const PAGE = 200;
/** A conversation is read from its end; with its subagents, at most this much of it. */
const MOST_PAGES = 30, MOST_SESSIONS = 40, MOST_FILES = 2000;
const TIME_MS = 5000;

/** The files a patch names. Inside a script a new line may be written `\n`. */
const patched = (text: string): string[] => !text.includes('*** Begin Patch') ? []
  : [...text.matchAll(/\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)(?=\\r|\\n|[\r\n]|$)/g)].map(match => match[1]!.trim()).filter(Boolean);

/**
 * The files one Codex tool call patched. A patch is the tool's whole input, or is sent by a shell command, which can name
 * a folder of its own (`workdir`), itself or inside a script. Where that folder cannot be read (a long input is cut),
 * only the files named by their whole path are known.
 */
function codexEdits(source: string, cwd: string): EditedFile[] {
  const files = patched(source);
  if (!files.length) return [];
  const named = (paths: string[], folder: string | undefined) => paths.flatMap(path => folder || isAbsolute(path) ? [{ cwd: folder ?? cwd, path }] : []);
  if (source.trimStart().startsWith('*** Begin Patch')) return named(files, cwd);
  if (source.trimStart().startsWith('{')) {
    let input: Record<string, unknown>;
    try { input = JSON.parse(source); } catch { return named(files, undefined); }
    const calls = codexShellCalls({ type: 'function_call', arguments: { ...input, workdir: input.workdir ?? input.working_directory } }, cwd);
    return calls.length ? calls.flatMap(call => named(patched(call.command), call.cwd)) : named(files, cwd);
  }
  const sent = codexShellCalls({ type: 'custom_tool_call', input: source }, cwd).flatMap(call => named(patched(call.command), call.cwd));
  const known = new Set(sent.map(file => file.path)), rest = files.filter(path => !known.has(path));
  // The script's own patches are applied in the conversation's folder; a command it writes otherwise may run elsewhere.
  return [...sent, ...named(rest, source.includes('apply_patch(') || !source.includes('workdir') ? cwd : undefined)];
}

/** The files one tool call edited. A long input is cut in the middle of its JSON, so the name is looked for in the text. */
export function editedFiles(message: Pick<ChatMessage, 'role' | 'toolName' | 'text'>, cwd: string): EditedFile[] {
  if (message.role !== 'tool' || message.toolName === 'result') return [];
  if (!CLAUDE_EDITS.has(message.toolName ?? '')) return codexEdits(message.text, cwd);
  const named = /"(?:file|notebook)_path":\s*("(?:[^"\\]|\\.)*")/.exec(message.text)?.[1];
  return named ? [JSON.parse(named) as string].filter(Boolean).map(path => ({ cwd, path })) : [];
}

/** The conversation and the subagents under it, itself first. */
export function withSubagents(sessions: readonly Session[], id: string): Session[] {
  const family = sessions.filter(session => session.id === id);
  for (let index = 0; index < family.length; index++) family.push(...sessions.filter(session => session.isSubagent && session.parentId === family[index]!.id && !family.includes(session)));
  return family;
}

/** The files these conversations edited, read from their ends as far back as the budget reaches (`cut`: not to their start). */
export async function conversationEdits(sessions: readonly Session[], read: (id: string, before?: number, limit?: number) => Promise<SessionDetail | undefined>,
  budget: { pages?: number; now?: () => number; signal?: AbortSignal } = {}): Promise<{ files: EditedFile[]; cut: boolean }> {
  const now = budget.now ?? (() => performance.now());
  const deadline = now() + TIME_MS;
  let pages = budget.pages ?? MOST_PAGES;
  const found = new Map<string, EditedFile>();
  for (const session of sessions.slice(0, MOST_SESSIONS)) {
    let before: number | undefined;
    // Read from the end, a call's result comes before the call. Codex's results do not say whether they failed.
    const failed = new Set<string>();
    do {
      if (budget.signal?.aborted || pages-- <= 0 || now() > deadline || found.size >= MOST_FILES) return { files: [...found.values()], cut: true };
      const page = await read(session.id, before, PAGE);
      for (const message of page?.messages ?? []) if (message.isError && message.callId) failed.add(message.callId);
      for (const message of page?.messages ?? []) {
        if (message.callId && failed.has(message.callId)) continue;
        for (const file of editedFiles(message, session.cwd)) found.set(`${file.cwd}\0${file.path}`, file);
      }
      before = page?.hasMore ? page.nextBefore : undefined;
    } while (before !== undefined);
  }
  return { files: [...found.values()], cut: sessions.length > MOST_SESSIONS };
}
