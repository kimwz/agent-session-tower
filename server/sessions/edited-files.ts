import type { ChatMessage, Session, SessionDetail } from '../../shared/types.js';

/** A file an agent changed with an edit tool, as the tool named it: absolute, or relative to the conversation's folder. */
export interface EditedFile { cwd: string; path: string }

/** Claude Code's edit tools; their input names the file. */
const CLAUDE_EDITS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
const PAGE = 200;
/** A conversation is read from its end; with its subagents, at most this much of it. */
const MOST_PAGES = 30, MOST_SESSIONS = 40, MOST_FILES = 2000;
const TIME_MS = 5000;

/**
 * The files one tool call edited. A long input is cut in the middle of its JSON, so the name is looked for in the text.
 * Codex sends its patch as text, as a shell command, or inside a script, where a new line may be written `\n`.
 */
export function editedPaths(message: Pick<ChatMessage, 'role' | 'toolName' | 'text'>): string[] {
  if (message.role !== 'tool' || message.toolName === 'result') return [];
  if (CLAUDE_EDITS.has(message.toolName ?? '')) {
    const named = /"(?:file|notebook)_path":\s*("(?:[^"\\]|\\.)*")/.exec(message.text)?.[1];
    return named ? [JSON.parse(named) as string].filter(Boolean) : [];
  }
  if (!message.text.includes('*** Begin Patch')) return [];
  return [...message.text.matchAll(/\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)(?=\\r|\\n|[\r\n]|$)/g)].map(match => match[1]!.trim()).filter(Boolean);
}

/** The conversation and the subagents under it, itself first. */
export function withSubagents(sessions: readonly Session[], id: string): Session[] {
  const family = sessions.filter(session => session.id === id);
  for (let index = 0; index < family.length; index++) family.push(...sessions.filter(session => session.isSubagent && session.parentId === family[index]!.id && !family.includes(session)));
  return family;
}

/** The files these conversations edited, read from their ends as far back as the budget reaches (`cut`: not to their start). */
export async function conversationEdits(sessions: readonly Session[], read: (id: string, before?: number, limit?: number) => Promise<SessionDetail | undefined>,
  budget: { pages?: number; now?: () => number } = {}): Promise<{ files: EditedFile[]; cut: boolean }> {
  const now = budget.now ?? (() => performance.now());
  const deadline = now() + TIME_MS;
  let pages = budget.pages ?? MOST_PAGES;
  const found = new Map<string, EditedFile>();
  for (const session of sessions.slice(0, MOST_SESSIONS)) {
    let before: number | undefined;
    do {
      if (pages-- <= 0 || now() > deadline || found.size >= MOST_FILES) return { files: [...found.values()], cut: true };
      const page = await read(session.id, before, PAGE);
      for (const path of (page?.messages ?? []).flatMap(editedPaths)) found.set(`${session.cwd}\0${path}`, { cwd: session.cwd, path });
      before = page?.hasMore ? page.nextBefore : undefined;
    } while (before !== undefined);
  }
  return { files: [...found.values()], cut: sessions.length > MOST_SESSIONS };
}
