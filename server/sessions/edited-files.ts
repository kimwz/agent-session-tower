import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import type { ChatMessage, Session, SessionDetail } from '../../shared/types.js';
import { codexShellCalls, commandFolders, type ShellCall } from '../worktrees/commands.js';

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

/** Relative paths are only known with the folder they are in; `cwd` is the conversation's. */
const inFolder = (paths: string[], folder: string | undefined, cwd: string): EditedFile[] => paths.flatMap(path => folder || isAbsolute(path) ? [{ cwd: folder ?? cwd, path }] : []);

/**
 * The files a shell command patched, in the one folder it runs `apply_patch` in (`cd ../feature && apply_patch …`). A
 * patch that it only writes down, or hands to something else, edited nothing.
 */
function shellEdits({ command, cwd: start }: ShellCall, cwd: string): EditedFile[] {
  const paths = patched(command);
  const folders = paths.length ? [...new Set(commandFolders(command, start, homedir(), ['apply_patch', 'applypatch']))] : [];
  return folders.length ? inFolder(paths, folders.length === 1 ? folders[0] : undefined, cwd) : [];
}
/** How often `apply_patch` stands in a text as a shell runs it, not as a script calls it. */
const shellPatches = (text: string) => [...text.replace(/\*\*\* Begin Patch.*?\*\*\* End Patch/gs, '').matchAll(/\bapply_?patch\s*<|[|&;]\s*apply_?patch\b(?!\s*\()|\bapply_?patch\s+[^\s(]/g)].length;

/**
 * The files one Codex tool call patched. A patch is the tool's whole input, or is sent by a shell command, which can run in
 * a folder of its own (`workdir`, `cd`), itself or inside a script. Where that folder cannot be read (a long input is cut),
 * only the files named by their whole path are known.
 */
function codexEdits(source: string, cwd: string): EditedFile[] {
  const files = patched(source);
  if (!files.length) return [];
  if (source.trimStart().startsWith('*** Begin Patch')) return inFolder(files, cwd, cwd);
  if (source.trimStart().startsWith('{')) {
    let input: Record<string, unknown>;
    try { input = JSON.parse(source); } catch { return inFolder(files, undefined, cwd); }
    const calls = codexShellCalls({ type: 'function_call', arguments: { ...input, workdir: input.workdir ?? input.working_directory } }, cwd);
    return calls.length ? calls.flatMap(call => shellEdits(call, cwd)) : inFolder(files, cwd, cwd);
  }
  const calls = codexShellCalls({ type: 'custom_tool_call', input: source }, cwd);
  const sent = new Set(calls.flatMap(call => patched(call.command)));
  // The script's own patches are applied in the conversation's folder; a command that could not be read may run elsewhere.
  const elsewhere = shellPatches(source) > calls.reduce((sum, call) => sum + shellPatches(call.command), 0) || (source.includes('workdir') && !source.includes('apply_patch('));
  return [...calls.flatMap(call => shellEdits(call, cwd)), ...inFolder(files.filter(path => !sent.has(path)), elsewhere ? undefined : cwd, cwd)];
}

const said = (words: string) => new RegExp(String.raw`(?:^|"(?:text|output)":\s*")(?:\w*\s?[Ee]rror:\s*)*(?:${words})`, 'm');
/** What Codex's `apply_patch`, or a shell without it, says of a patch that was not applied, or not wholly. */
const REFUSED = said("apply_patch verification failed|patch rejected|Invalid patch|Failed to (?:find expected lines in |find context '|read file to update |delete file |write file )|(?:\\S+: )*(?:line \\d+: )?(?:command not found: apply_?patch|apply_?patch: (?:command )?not found)");
/** What Codex puts above the output of a script or command that failed, or says in place of it. */
const FAILED = said('Script (?:failed|terminated)\\b|(?:Process exited with code|Exit code:) (?!0\\b)-?\\d|aborted by user|execution error|exec_command failed|command timed out');

/**
 * The patched files Codex's answer to the call lets stand. Codex keeps no flag for a failure, so its words tell; of a call
 * that failed, the files `apply_patch` listed as updated before that were changed all the same. An answer in parts is their
 * JSON here, so a new line in it can be written `\n`. What other commands of a script printed says nothing about its patch.
 */
function applied(files: EditedFile[], answer: string): EditedFile[] {
  const text = answer.replace(/\\+n/g, '\n').replace(/\\+"/g, '"');
  const output = text.search(/^Output:/m);
  const above = output < 0 ? text.split('\n', 1)[0]! : text.slice(0, output);
  if (!REFUSED.test(text) && !FAILED.test(above) && !/^\{"output":.*"metadata":\s*\{\s*"exit_code":\s*(?!0\b)-?\d/s.test(text)) return files;
  const updated = new Set([...text.matchAll(/Success\. Updated the following files:\n((?:[AMD] .+(?:\n|$))+)/g)].flatMap(list => list[1]!.split('\n').map(line => line.slice(2).trim())));
  return files.filter(file => updated.has(file.path));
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
    // Read from the end, a call's result comes before the call; it is kept until then.
    const results = new Map<string, ChatMessage>();
    do {
      if (budget.signal?.aborted || pages-- <= 0 || now() > deadline || found.size >= MOST_FILES) return { files: [...found.values()], cut: true };
      const page = await read(session.id, before, PAGE);
      for (const message of page?.messages ?? []) if (message.callId && message.toolName === 'result') results.set(message.callId, message);
      for (const message of page?.messages ?? []) {
        if (message.toolName === 'result') continue;
        const files = editedFiles(message, session.cwd), result = message.callId ? results.get(message.callId) : undefined;
        if (message.callId) results.delete(message.callId);
        if (!files.length || result?.isError) continue;
        for (const file of result?.isError === undefined && result ? applied(files, result.text) : files) found.set(`${file.cwd}\0${file.path}`, file);
      }
      before = page?.hasMore ? page.nextBefore : undefined;
    } while (before !== undefined);
  }
  return { files: [...found.values()], cut: sessions.length > MOST_SESSIONS };
}
