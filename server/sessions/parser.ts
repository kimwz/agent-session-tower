import { parseExecLaunch, promptDigest, type ExecLaunch } from './exec-lineage.js';
import { isTaskNotification, taskNotice, TASK_NOTICE } from '../../shared/task-notification.js';
import { isCommandOutput, isLocalCommand } from '../../shared/local-command.js';
import { agentQuestions, QUESTION_TOOL, questionsText } from '../../shared/questions.js';
import { readdir, stat } from 'node:fs/promises';
import { compressedTranscript, transcriptChunks } from './transcript-file.js';
import { narrationText } from './claude-narration.js';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { AgentQuestion, ChatMessage, Provider, Session } from '../../shared/types.js';
import type { ProcessSnapshot } from './processes.js';
import { validEffort } from '../providers/models.js';
import { claudeContextUsage, claudeInputTokens, contextCapacity as contextWindow, contextTokens as tokenCount, modelContextWindow } from './context.js';

// Reading a session means replaying an append-only JSONL rollout written by
// someone else's CLI: every record is untrusted, partial and format-specific.
// This module turns those bytes into a Session summary; the service above it
// only decides which files to read and when.

type Json = Record<string, any>;
type Activity = 'working' | 'completed' | 'error';
export interface RecordState {
  session: Session;
  execLaunches?: ExecLaunch[];
  execOrigin?: boolean;
  /** Started by `claude -p` or an SDK rather than an interactive Claude Code window. */
  programmatic?: boolean;
  firstPrompt?: string;
  /** Where reading stopped, and how far the content goes: in a compressed transcript, positions in its JSONL. */
  offset: number;
  size: number;
  /** A compressed transcript's bytes on disk. */
  stored?: number;
  mtimeMs: number;
  ino: number;
  metadataSeen: boolean;
  titleSet: boolean;
  activity: Activity;
  activityAt: number;
  explicitTurn: boolean;
  archived: boolean;
  timestampSeen: boolean;
  internal: boolean;
  ordinal: number;
  historyStartOrdinal?: number;
  historyStartOffset?: number;
  /** The latest user requests, newest first and shortened; they say what a session is working on. */
  recentRequests?: string[];
  /** When a slash command the person typed was recorded, until Claude answers it (then it was a request) or they type on. */
  commandAt?: string;
  /** The Claude answer whose rows stated the session's effort. */
  effortAnswer?: string;
}

export const CHUNK = 128 * 1024;
export const MAX_LINE = 16 * 1024 * 1024;
const MAX_TEXT = 100_000;
const FRESH_MS = 120_000;
const RECENT_REQUESTS = 8;
const RECENT_REQUEST_CHARS = 300;

function text(value: unknown, maximum = MAX_TEXT): string {
  if (typeof value === 'string') return value.length > maximum ? `${value.slice(0, maximum)}\n… [truncated]` : value;
  if (Array.isArray(value)) return value.map((part) => {
    if (typeof part === 'string') return part;
    if (!part || typeof part !== 'object') return '';
    if (part.type === 'image' || part.type === 'input_image') return '[Image attachment]';
    return typeof part.text === 'string' ? part.text : '';
  }).filter(Boolean).join('\n').slice(0, maximum);
  return '';
}

function compact(value: string, max = 180): string { return value.replace(/\s+/g, ' ').trim().slice(0, max); }
function validCwd(value: unknown): value is string {
  return typeof value === 'string' && isAbsolute(value) && !value.includes('\0');
}
function time(value: unknown, fallback: string): string {
  const ms = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : fallback;
}
function validTime(value: unknown): string | undefined {
  return time(value, '') || undefined;
}
function latestTime(previous: string | undefined, candidate: string | undefined): string | undefined {
  return candidate && (!previous || candidate > previous) ? candidate : previous;
}
const TOWER_INSTRUCTIONS_OPEN = '<tower-instructions>\n';
const TOWER_INSTRUCTIONS_CLOSE = '\n</tower-instructions>';
/**
 * Tower's instructions for a turn travel as a text block of their own after the request, so the agent reads them and the
 * conversation leaves them out. Only a whole block in this exact form is left out; text the user or a channel wrote is
 * always part of the request's own block.
 */
export function towerInstructionsBlock(text: string): string { return `${TOWER_INSTRUCTIONS_OPEN}${text}${TOWER_INSTRUCTIONS_CLOSE}`; }
/** A message of Tower's own instructions, which only a full read returns (see parseMessages). */
export const TOWER_INSTRUCTIONS = 'tower-instructions';
function hiddenInstructions(blocks: unknown[], id: string, timestamp: string): ChatMessage[] {
  return blocks.filter(isTowerInstructions).map((block, index) => ({ id: `${id}:instructions:${index}`, role: 'system' as const, toolName: TOWER_INSTRUCTIONS, timestamp,
    text: ((block as { text: string }).text).slice(TOWER_INSTRUCTIONS_OPEN.length, -TOWER_INSTRUCTIONS_CLOSE.length) }));
}
function isTowerInstructions(block: unknown): boolean {
  const value = block && typeof block === 'object' ? (block as { text?: unknown }).text : undefined;
  return typeof value === 'string' && value.startsWith(TOWER_INSTRUCTIONS_OPEN) && value.endsWith(TOWER_INSTRUCTIONS_CLOSE);
}
function isRequestMessage(message: ChatMessage): boolean { return message.role === 'user' && !isLocalCommand(message.text); }
function isInjectedUser(value: string): boolean {
  return /^(?:# AGENTS\.md instructions|<environment_context>|<recommended_plugins>|<INSTRUCTIONS>|<system-reminder>|<in-app-browser-context|\[Request interrupted by user)/.test(value.trim());
}
/** A background task's notice: a user row of text alone, marked by Claude Code or tagged. Undefined for anything else. */
function taskNotification(row: Json, blocks: Json[], limit = MAX_TEXT): { text: string; failed: boolean } | undefined {
  if (!blocks.length || !blocks.every(block => block?.type === 'text')) return undefined;
  const raw = blocks.map(block => text(block.text, limit)).join('\n').trim();
  return row.origin?.kind === 'task-notification' || isTaskNotification(raw) ? taskNotice(raw) : undefined;
}
function printJson(value: unknown): string {
  if (typeof value === 'string') return text(value);
  return text(JSON.stringify(value ?? {}, null, 2));
}

/** What a recorded call asks, if it is one that asks. */
function recordedQuestions(call: Json): AgentQuestion[] | undefined {
  if (call.type !== 'function_call' || call.name !== QUESTION_TOOL || typeof call.call_id !== 'string' || !call.call_id) return undefined;
  // best-effort: a call that cannot be read is shown as the tool call it is, as recorded.
  try { return agentQuestions(JSON.parse(call.arguments)?.questions); } catch { return undefined; }
}

/**
 * Parse only messages people can see, excluding internal reasoning and prompt scaffolding. A `full` read (compaction)
 * keeps all of what the person, the agent and notices said, where pages cap it, and also returns Tower's hidden
 * instructions on a message as their own `TOWER_INSTRUCTIONS` message. Tool output keeps the cap either way.
 */
export function parseMessages(provider: Provider, row: Json, byteOffset = 0, fallbackTime = new Date(0).toISOString(), full = false): ChatMessage[] {
  const timestamp = time(row.timestamp, fallbackTime);
  const limit = full ? Infinity : MAX_TEXT;
  if (provider === 'codex') {
    if (row.type !== 'response_item') return [];
    const value = row.payload ?? {};
    const id = String(value.id || value.call_id || byteOffset);
    if (value.type === 'agent_message') {
      const content = text(value.content, limit);
      return content ? [{ id, role: 'system', text: content, timestamp }] : [];
    }
    if (value.type === 'message' && ['user', 'assistant'].includes(value.role)) {
      if (value.phase === 'analysis' || value.channel === 'analysis') return [];
      const kinds: string[] = value.internal_chat_message_metadata_passthrough?.content_item_kinds ?? [];
      const parts = Array.isArray(value.content) ? value.content.filter((_: unknown, index: number) =>
        value.role !== 'user' || !kinds[index] || /^(user\.|unknown)/.test(kinds[index]!)) : value.content;
      const content = text(value.role === 'user' && Array.isArray(parts) ? parts.filter((part: unknown) => !isTowerInstructions(part)) : parts, limit);
      const hidden = full && value.role === 'user' && Array.isArray(parts) ? hiddenInstructions(parts, id, timestamp) : [];
      if (!content || (value.role === 'user' && isInjectedUser(content))) return hidden;
      return [{ id, role: value.role, text: content, timestamp }, ...hidden];
    }
    if (['function_call', 'custom_tool_call', 'local_shell_call'].includes(value.type)) {
      const questions = recordedQuestions(value);
      // The live message of the same questions has the call's ID for its own.
      if (questions) return [{ id: value.call_id, callId: value.call_id, role: 'assistant', text: questionsText(questions), timestamp, questions }];
      const name = value.name || (value.type === 'local_shell_call' ? 'shell' : 'tool');
      return [{ id, role: 'tool', toolName: name, text: printJson(value.arguments ?? value.input ?? value.action), timestamp, ...(value.call_id ? { callId: String(value.call_id) } : {}) }];
    }
    if (['function_call_output', 'custom_tool_call_output'].includes(value.type)) {
      return [{ id: `${id}:result`, role: 'tool', toolName: 'result', text: printJson(value.output), timestamp, ...(value.call_id ? { callId: String(value.call_id) } : {}) }];
    }
    return [];
  }
  // A message sent while Claude works is written only as the queued command Claude took at its next step.
  const queued = row.type === 'attachment' && row.attachment?.type === 'queued_command' ? row.attachment : undefined;
  if (queued) {
    // A background task that ends while Claude works is taken the same way, as a queued notice rather than a user turn.
    const notice = queued.commandMode === 'task-notification';
    if (queued.isMeta || (queued.commandMode !== undefined && queued.commandMode !== 'prompt' && !notice)) return [];
    const blocks: Json[] = (Array.isArray(queued.prompt) ? queued.prompt : [{ type: 'text', text: queued.prompt }]).filter((block: Json) => !isTowerInstructions(block));
    const id = `${String(row.uuid || byteOffset)}:0`;
    if (notice) {
      const told = taskNotice(blocks.map(block => block?.type === 'text' ? text(block.text, limit) : '').join('\n').trim());
      return told.text ? [{ id, role: 'system', toolName: TASK_NOTICE, text: text(told.text, limit), timestamp, ...(told.failed ? { isError: true } : {}) }] : [];
    }
    const content = blocks.map(block => block?.type === 'text' ? text(block.text, limit) : block?.type === 'image' ? '[Image attachment]' : '').filter(Boolean).join('\n').trim();
    return content && !isInjectedUser(content) ? [{ id, role: 'user', text: content, timestamp }] : [];
  }
  // Claude Code 2.1.322 writes some slash commands it runs itself (`/model`) and their output as system rows; earlier
  // versions, and other commands still, write them as user rows. Both read the same.
  if (row.type === 'system' && row.subtype === 'local_command') {
    const content = typeof row.content === 'string' ? text(row.content, limit).trim() : '';
    return content && !row.isMeta ? [{ id: `${String(row.uuid || byteOffset)}:0`, role: 'user', text: content, timestamp }] : [];
  }
  if (!['user', 'assistant'].includes(row.type) || !row.message || row.isMeta) return [];
  const value = row.message;
  const id = String(row.uuid || value.id || byteOffset);
  const blocks: Json[] = Array.isArray(value.content) ? value.content : [{ type: 'text', text: value.content }];
  // Claude Code writes a background task's end into the conversation as a user turn; it is Claude Code's own notice.
  const notice = value.role === 'user' ? taskNotification(row, blocks, limit) : undefined;
  if (notice) return notice.text ? [{ id: `${id}:0`, role: 'system', toolName: TASK_NOTICE, text: text(notice.text, limit), timestamp, ...(notice.failed ? { isError: true } : {}) }] : [];
  const messages: ChatMessage[] = [];
  let prose = '';
  const flush = () => {
    if (prose.trim() && !(value.role === 'user' && isInjectedUser(prose))) {
      messages.push({ id: `${id}:${messages.length}`, role: value.role === 'assistant' ? 'assistant' : 'user', text: text(prose.trim(), limit), timestamp });
    }
    prose = '';
  };
  for (const block of blocks) {
    if (block.type === 'text' && value.role === 'user' && isTowerInstructions(block)) continue;
    const narration = value.role === 'assistant' ? narrationText(block) : undefined;
    if (narration !== undefined) {
      flush();
      messages.push({ id: `${id}:${messages.length}`, role: 'assistant', text: text(narration.trim(), limit), timestamp, summary: true });
    } else if (block.type === 'text') prose += `${text(block.text, limit)}\n`;
    else if (block.type === 'image') prose += '[Image attachment]\n';
    else if (block.type === 'tool_use') {
      flush();
      messages.push({ id: String(block.id || `${id}:${messages.length}`), role: 'tool', toolName: block.name || 'tool', text: printJson(block.input), timestamp, ...(block.id ? { callId: String(block.id) } : {}) });
    } else if (block.type === 'tool_result') {
      flush();
      messages.push({ id: `${block.tool_use_id || id}:result`, role: 'tool', toolName: 'result', text: text(block.content), timestamp, isError: Boolean(block.is_error), ...(block.tool_use_id ? { callId: String(block.tool_use_id) } : {}) });
    }
  }
  flush();
  if (full && value.role === 'user') messages.push(...hiddenInstructions(blocks, id, timestamp));
  return messages;
}

/**
 * `unreadable` hears of each folder that could not be listed, a missing one included, so a caller knows the list may be
 * incomplete. `compressed` lists Codex's compressed transcripts too (transcript-file.ts), except one whose `.jsonl` is
 * beside it: Codex writes that when the conversation goes on, and it is the live one.
 */
export async function walk(directory: string, maxDepth = 6, unreadable?: (path: string) => void, options: { compressed?: boolean } = {}): Promise<string[]> {
  const files: string[] = [];
  async function visit(path: string, depth: number): Promise<void> {
    let entries;
    try { entries = await readdir(path, { withFileTypes: true }); } catch { unreadable?.(path); return; }
    const plain = new Set(entries.filter(entry => entry.isFile() && entry.name.endsWith('.jsonl')).map(entry => entry.name));
    for (const entry of entries) {
      if (entry.isFile() && (plain.has(entry.name) || (options.compressed && compressedTranscript(entry.name) && !plain.has(entry.name.slice(0, -4))))) files.push(join(path, entry.name));
      else if (entry.isDirectory() && depth < maxDepth) await visit(join(path, entry.name), depth + 1);
      // Do not follow symlinks out of the explicitly selected session roots.
    }
  }
  await visit(directory, 0);
  return files;
}

export function initial(path: string, provider: Provider, info: Awaited<ReturnType<typeof stat>>, archived: boolean): RecordState {
  const subagent = provider === 'claude' && basename(dirname(path)) === 'subagents';
  const nativeId = provider === 'codex'
    ? basename(path).match(/([\da-f-]{36})\.jsonl(?:\.zst)?$/i)?.[1] || basename(basename(path, '.zst'), '.jsonl')
    : basename(path, '.jsonl').replace(/^agent-/, '');
  const createdAt = new Date(0).toISOString();
  return {
    session: {
      id: `${provider}:${nativeId}`, nativeId, provider, title: `${provider === 'codex' ? 'Codex' : 'Claude'} session`,
      cwd: '', project: 'Unknown project', parentId: subagent ? `claude:${basename(dirname(dirname(path)))}` : undefined,
      agentName: subagent ? nativeId : undefined, status: 'completed', statusReason: 'No running task detected',
      createdAt, updatedAt: createdAt, lastMessage: '', messageCount: 0, isSubagent: subagent,
      resumable: !subagent, filePath: path,
    },
    offset: 0, size: 0, mtimeMs: 0, ino: Number(info.ino), metadataSeen: false, titleSet: false,
    activity: 'completed', activityAt: 0, explicitTurn: false, archived, timestampSeen: false, internal: false, ordinal: 0,
  };
}

export function ownHistory(state: RecordState, row: Json, offset: number): boolean {
  if (!state.session.isSubagent || state.session.provider !== 'codex') return true;
  if (state.historyStartOrdinal !== undefined) return state.historyStartOffset !== undefined && offset >= state.historyStartOffset;
  // Older rollouts preserve the original timestamps when copying parent history.
  return Date.parse(time(row.timestamp, state.session.createdAt)) >= Date.parse(state.session.createdAt);
}

/** Latest native context observation, never the cumulative billing counters. */
function consumeContext(session: Session, row: Json, timestamp: string): void {
  if (row.type === 'compacted' || (row.type === 'event_msg' && row.payload?.type === 'context_compacted')
    || (row.type === 'system' && row.subtype === 'compact_boundary')) {
    delete session.contextUsage;
    return;
  }
  if (session.provider === 'codex') {
    if (row.type !== 'event_msg' || row.payload?.type !== 'token_count') return;
    const info = row.payload.info;
    if (!info) return; // Quota-only events carry no new context observation.
    const usedTokens = info.last_token_usage?.total_tokens;
    if (!tokenCount(usedTokens)) return;
    const capacity = info.model_context_window;
    session.contextUsage = { usedTokens, updatedAt: timestamp,
      ...(contextWindow(capacity) ? { contextWindow: capacity, usedPercent: usedTokens / capacity * 100 } : {}) };
    return;
  }
  if (row.type === 'assistant' && !row.isMeta && !String(row.message?.model || '').includes('synthetic')) {
    const usedTokens = claudeInputTokens(row.message?.usage);
    if (usedTokens === undefined) return;
    // Claude's native used_percentage counts prompt and cache tokens, excluding
    // output. Its capacity depends on native settings and cannot be inferred from
    // a model name. Catalog defaults remain explicitly marked as estimates.
    session.contextUsage = claudeContextUsage(session.model, usedTokens, timestamp, session.contextUsage);
  }
  if (row.type === 'result' && session.model && session.contextUsage) {
    const capacity = modelContextWindow(row.modelUsage, session.model);
    if (contextWindow(capacity)) {
      const { capacitySource: _estimated, ...usage } = session.contextUsage;
      session.contextUsage = { ...usage, contextWindow: capacity,
        usedPercent: usage.usedTokens / capacity * 100, updatedAt: timestamp };
    }
  }
}

function consume(state: RecordState, row: Json, offset: number, ordinal: number): void {
  const s = state.session;
  const timestamp = time(row.timestamp, s.updatedAt);
  const at = Date.parse(timestamp);
  if (row.timestamp && !state.timestampSeen) {
    state.timestampSeen = true;
    s.createdAt = timestamp;
  }
  if (s.provider === 'codex' && row.type === 'session_meta' && !state.metadataSeen) {
    const value = row.payload ?? {};
    state.metadataSeen = true;
    state.execOrigin = value.source === 'exec' && value.thread_source !== 'subagent' &&
      Boolean(validTime(value.timestamp ?? row.timestamp)) && validCwd(value.cwd);
    if (value.source === 'exec' && value.thread_source !== 'subagent') s.launchedByAgent = true;
    // Codex's permission assessor is runtime machinery, not a user coding agent.
    // Keep legitimate code-reviewer children; only exclude its exact native source.
    state.internal = value.thread_source === 'guardian_review' || value.source?.subagent?.other === 'guardian';
    s.nativeId = value.id || value.session_id || s.nativeId;
    s.id = `codex:${s.nativeId}`;
    s.createdAt = time(value.timestamp ?? row.timestamp, s.createdAt);
    s.updatedAt = s.createdAt;
    if (validCwd(value.cwd)) s.cwd = value.cwd;
    const spawned = value.source?.subagent?.thread_spawn;
    const parent = value.parent_thread_id || spawned?.parent_thread_id;
    // A user-created fork can also have a parent. Only native spawn metadata makes it a subagent.
    s.isSubagent = Boolean(state.internal || value.thread_source === 'subagent' || value.source?.subagent);
    s.parentId = parent ? `codex:${parent}` : undefined;
    if (s.isSubagent && Number.isSafeInteger(value.subagent_history_start_ordinal) && value.subagent_history_start_ordinal >= 0) {
      state.historyStartOrdinal = value.subagent_history_start_ordinal;
    }
    s.agentName = value.agent_nickname || spawned?.agent_nickname || value.agent_path?.split('/').pop();
    if (s.agentName) s.title = s.agentName;
  }
  if (state.internal) {
    // Guardians remain absent from user history, but retention needs their identity and terminal ordering.
    const value = row.payload ?? {};
    const terminal = row.type === 'event_msg' && ['task_complete', 'task_completed', 'turn_complete', 'turn_completed', 'turn_aborted', 'task_aborted', 'turn_interrupted', 'task_interrupted'].includes(value.type)
      || row.type === 'response_item' && value.type === 'message' && value.role === 'assistant' && ['final', 'final_answer'].includes(value.phase);
    const working = row.type === 'event_msg' && ['task_started', 'task_start', 'turn_started'].includes(value.type)
      || row.type === 'response_item' && value.type === 'message' && value.role === 'user';
    const failed = row.type === 'event_msg' && value.type === 'error' && !value.will_retry && !value.willRetry;
    if (terminal || failed || working) {
      state.activity = working ? 'working' : failed ? 'error' : 'completed';
      state.activityAt = validTime(row.timestamp) ? at : 0;
      if (validTime(row.timestamp)) {
        s.updatedAt = timestamp;
        if (working) s.lastRequestAt = timestamp; else s.lastCompletedAt = timestamp;
      }
    }
    return;
  }
  // Current Codex rewrites copied timestamps. Its explicit persisted-record boundary
  // is the source of truth for the child's own messages, events and history cursor.
  if (state.historyStartOrdinal !== undefined && ordinal >= state.historyStartOrdinal && state.historyStartOffset === undefined) {
    state.historyStartOffset = offset;
  }
  if (!ownHistory(state, row, offset)) return;
  const previousModel = s.model;
  if (s.provider === 'claude') {
    if (state.programmatic === undefined && typeof row.entrypoint === 'string') state.programmatic = row.entrypoint.startsWith('sdk');
    if (!state.metadataSeen && row.sessionId) {
      state.metadataSeen = true;
      if (!s.isSubagent) { s.nativeId = row.sessionId; s.id = `claude:${s.nativeId}`; }
      else s.parentId = `claude:${row.sessionId}`;
    }
    // Project membership follows the originating folder, not later shell `cd`s.
    if (!s.cwd && validCwd(row.cwd)) s.cwd = row.cwd;
    if (row.message?.model && !String(row.message.model).includes('synthetic')) s.model = row.message.model;
    // Claude Code records on each row of an answer the effort it ran with: the session's effort is the latest answer's,
    // and a newer answer that states none leaves it unknown. API error rows (`<synthetic>`) are no answer.
    if (row.type === 'assistant' && !row.isMeta && !String(row.message?.model || '').includes('synthetic')) {
      const answer = typeof row.message?.id === 'string' ? row.message.id : undefined;
      if (validEffort(row.effort)) { s.effort = row.effort; state.effortAnswer = answer; }
      else if (!answer || answer !== state.effortAnswer) { delete s.effort; delete state.effortAnswer; }
    }
    const title = row.customTitle || row.aiTitle;
    if (typeof title === 'string' && title.trim()) { s.title = compact(title, 120); state.titleSet = true; }
  } else if (row.type === 'turn_context') {
    if (typeof row.payload?.model === 'string') s.model = row.payload.model;
    if (validEffort(row.payload?.effort)) s.effort = row.payload.effort; else delete s.effort;
    if (!s.cwd && validCwd(row.payload?.cwd)) s.cwd = row.payload.cwd;
  }
  if (previousModel && s.model !== previousModel) delete s.contextUsage;
  consumeContext(s, row, timestamp);
  s.project = s.cwd ? basename(s.cwd) || s.cwd : 'Unknown project';

  const messages = parseMessages(s.provider, row, offset, timestamp);
  if (s.provider === 'codex' && state.execOrigin && !state.firstPrompt) {
    const first = messages.find(message => message.role === 'user');
    // Never correlate a truncated prompt.
    if (first) state.firstPrompt = first.text.length < MAX_TEXT ? promptDigest(first.text) : 'oversized';
  }
  if (s.provider === 'claude' && Array.isArray(row.message?.content) && validTime(row.timestamp)) {
    for (const part of row.message.content) {
      if (row.type === 'assistant' && part.type === 'tool_use' && part.name === 'Bash' && typeof part.id === 'string') {
        const launch = parseExecLaunch(part.input?.command, s.cwd);
        if (launch && (state.execLaunches?.length ?? 0) < 128 && !state.execLaunches?.some(item => item.toolId === part.id)) {
          (state.execLaunches ??= []).push({ ...launch, toolId: part.id, startedAt: at, background: part.input?.run_in_background === true });
        }
      } else if (row.type === 'user' && part.type === 'tool_result') {
        const launch = state.execLaunches?.find(item => item.toolId === part.tool_use_id);
        // Background Bash results acknowledge scheduling, not process completion.
        if (launch && !launch.background) launch.endedAt = at;
      }
    }
  }
  for (const message of messages) {
    // Narration is shown, but counting it would change every older conversation's count (read marks, outcome marks).
    if (message.summary) continue;
    s.messageCount++;
    if (message.role === 'user' && !state.titleSet) {
      s.title = compact(message.text, 100); state.titleSet = true;
    }
    // The list keeps showing what was last said: a question asked on the way is not where the conversation stands.
    if (['user', 'assistant'].includes(message.role) && !message.questions) s.lastMessage = compact(message.text);
    // Copied out, so a kept request never holds the whole (possibly very long) message in memory.
    if (message.role === 'user') state.recentRequests = [Buffer.from(compact(message.text, RECENT_REQUEST_CHARS)).toString(), ...(state.recentRequests ?? [])].slice(0, RECENT_REQUESTS);
  }
  if (row.timestamp && at > Date.parse(s.updatedAt)) s.updatedAt = timestamp;

  const rowTime = validTime(row.timestamp);
  const createdTime = row.payload?.internal_chat_message_metadata_passthrough?.create_time;
  const requestTime = s.provider === 'codex' && typeof createdTime === 'number' ? validTime(createdTime * 1000) ?? rowTime : rowTime;
  // A command's record becomes the request when Claude answers it before the person types anything else.
  if (messages.some(isRequestMessage)) { s.lastRequestAt = latestTime(s.lastRequestAt, requestTime); delete state.commandAt; }
  else if (row.type === 'user' && requestTime && messages.some(message => message.role === 'user' && !isCommandOutput(message.text))) state.commandAt = requestTime;
  else if (row.type === 'assistant' && row.message && !row.isMeta && state.commandAt) { s.lastRequestAt = latestTime(s.lastRequestAt, state.commandAt); delete state.commandAt; }

  const setActivity = (activity: Activity) => { state.activity = activity; state.activityAt = at; };
  const setCompleted = (activity: 'completed' | 'error') => {
    setActivity(activity);
    s.lastCompletedAt = latestTime(s.lastCompletedAt, rowTime);
  };
  if (s.provider === 'codex') {
    const value = row.payload ?? {};
    if (row.type === 'event_msg') {
      if (['task_started', 'task_start', 'turn_started'].includes(value.type)) { state.explicitTurn = true; setActivity('working'); }
      if (['task_complete', 'task_completed', 'turn_complete', 'turn_completed'].includes(value.type)) { state.explicitTurn = false; setCompleted('completed'); }
      if (['turn_aborted', 'task_aborted', 'turn_interrupted', 'task_interrupted'].includes(value.type)) { state.explicitTurn = false; setCompleted('error'); }
      if (value.type === 'error' && !value.will_retry && !value.willRetry) setCompleted('error');
    }
    if (row.type === 'response_item') {
      if (value.type === 'message' && value.role === 'user' && messages.length) setActivity('working');
      if (value.type === 'message' && value.role === 'assistant' && ['final', 'final_answer'].includes(value.phase)) { state.explicitTurn = false; setCompleted('completed'); }
      else if (state.explicitTurn && ['function_call', 'custom_tool_call', 'function_call_output', 'custom_tool_call_output', 'message'].includes(value.type)) setActivity('working');
    }
  } else {
    // A slash command's record starts no turn by itself; Claude's answer to one that prompts it does (shared/local-command.ts).
    if (row.type === 'user' && row.message && !row.isMeta && messages.some(isRequestMessage)) setActivity('working');
    if (row.type === 'assistant' && row.message && !row.isMeta) {
      if (['end_turn', 'stop_sequence'].includes(row.message.stop_reason)) setCompleted('completed');
      else if (row.message.stop_reason === 'max_tokens') setCompleted('error');
      else setActivity('working');
    }
    if (row.type === 'system' && row.subtype === 'turn_duration') setCompleted('completed');
    if (row.type === 'system' && row.subtype === 'stop_hook_summary' && !row.preventedContinuation) setCompleted('completed');
  }
}

/**
 * Stream each file once, then only appended bytes. Keep summaries, never entire transcripts. Without `end`, reads to the
 * end of the content (a compressed transcript is read whole, as it decompresses). Says where the content read ends.
 */
export async function appendFile(state: RecordState, end?: number): Promise<number> {
  let position = state.offset;
  let fragments: Buffer[] = [];
  let pendingBytes = 0;
  let droppingOversizedLine = false;
  const append = (fragment: Buffer): void => {
    if (droppingOversizedLine) return;
    pendingBytes += fragment.length;
    if (pendingBytes > MAX_LINE) { fragments = []; droppingOversizedLine = true; }
    else fragments.push(fragment);
  };
  for await (const data of transcriptChunks(state.session.filePath!, position, end)) {
    let start = 0;
    for (let newline = data.indexOf(10); newline !== -1; newline = data.indexOf(10, start)) {
      append(data.subarray(start, newline));
      if (!droppingOversizedLine) {
        try { consume(state, JSON.parse(Buffer.concat(fragments, pendingBytes).toString('utf8')), state.offset, state.ordinal); }
        catch { /* A malformed complete record cannot prevent later valid records. */ }
      }
      fragments = []; pendingBytes = 0; droppingOversizedLine = false;
      state.ordinal++;
      start = newline + 1;
      state.offset = position + start;
    }
    append(data.subarray(start));
    position += data.length;
  }
  // A final record without a newline may be in the middle of a write. Re-read it on the next append.
  return position;
}

/** What Claude Code's registry says a session waits for, when it is the owner's word; any other value (`dialog open`) is not told. */
const WAITS = new Map<string | undefined, NonNullable<Session['waiting']>['for']>([['permission prompt', 'approval'], ['sandbox request', 'approval'], ['worker request', 'approval'], ['input needed', 'answer']]);

export function applyStatus(state: RecordState, processes: ProcessSnapshot, now: number): void {
  const s = state.session;
  const registry = s.provider === 'claude' && !s.isSubagent ? processes.claude.get(s.nativeId) : undefined;
  const active = registry !== undefined || (s.provider === 'codex' && processes.codex.has(s.nativeId));
  s.activeProcess = active;
  const fresh = state.activityAt > 0 && now - state.activityAt < FRESH_MS;
  if (registry?.name && !state.titleSet) s.title = compact(registry.name, 120);
  const before = s.waiting;
  delete s.waiting;
  if (state.archived) {
    s.status = state.activity === 'completed' ? 'completed' : 'error';
    s.statusReason = state.activity === 'completed' ? 'Archived after the last task finished' : 'Archived without a completed last task';
    return;
  }
  // A prompt stays open whatever is recorded meanwhile (another tool's result, or the main answer's end while a subagent
  // asks), so until the registry is read again its word stands even against newer records.
  // `claude -p` says it waits too, but no terminal answers it: whoever started it does (Tower with its approval cards).
  const wait = registry?.status === 'waiting' && !registry.entrypoint?.startsWith('sdk') ? WAITS.get(registry.waitingFor) : undefined;
  if (wait) {
    s.status = 'working';
    s.statusReason = wait === 'approval' ? 'Claude process is waiting for an approval in its terminal' : 'Claude process is waiting for an answer in its terminal';
    // The registry's own time tells one prompt from the next, also when what came between was never seen, and is the same
    // after a new worker reads it. Without one (or ahead of the clock) it is the first sight of this kind of wait.
    const changed = registry!.statusUpdatedAt;
    s.waiting = { for: wait, since: changed && changed <= now ? new Date(changed).toISOString() : before?.for === wait ? before.since : new Date(now).toISOString() };
    return;
  }
  // Process discovery is cached. An older idle registry cannot override a newly started
  // log turn, and an older busy registry cannot override a newer recorded completion.
  const registryCurrent = registry && (registry.updatedAt !== undefined ? registry.updatedAt >= state.activityAt : !fresh);
  if (registryCurrent && registry.status === 'busy') { s.status = 'working'; s.statusReason = 'Claude process reports an active task'; return; }
  if (registryCurrent && registry.status === 'idle') { s.status = 'idle'; s.statusReason = 'Claude process is waiting for input'; return; }
  // Claude Code 2.1.322 reports `shell` while it waits for input with a background shell still running.
  if (registryCurrent && registry.status === 'shell') { s.status = 'idle'; s.statusReason = 'Claude process is waiting for input while a background shell runs'; return; }
  if (state.activity === 'working' && (active || fresh)) {
    s.status = 'working';
    s.statusReason = active ? 'Active process with an unfinished task' : 'Recent unfinished task in session log';
  } else if (state.activity === 'error') {
    s.status = 'error'; s.statusReason = 'The last task was interrupted or failed';
  } else if (active) {
    s.status = 'idle'; s.statusReason = 'Session is open and waiting for input';
  } else if (state.activity === 'working') {
    s.status = 'error'; s.statusReason = 'Session activity stopped without a recorded task completion';
  } else {
    s.status = 'completed';
    s.statusReason = 'The last task finished';
  }
}
