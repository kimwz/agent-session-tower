import { resolve } from 'node:path';
import type { Run, RunApprovalReason, RunDenial } from '../../shared/types.js';
import { TowerError } from '../../shared/errors.js';
import { MAX_RUN_DENIALS } from '../../shared/run-denials.js';

const MAX_TEXT = 500;
const MAX_NAME = 200;
/** Tool calls whose input is remembered until Claude says whether it refused them. */
const MAX_CALLS = 64;
type Fields = Record<string, unknown>;
const record = (value: unknown): value is Fields => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string';
const validId = (value: unknown): value is string => text(value) && value.length > 0 && value.length <= MAX_NAME && !/[\x00-\x1f\x7f]/.test(value);

/**
 * Provider text on one line and at most `max` long, or undefined when nothing readable is left. Control characters go,
 * and so do those that change the direction of what follows: they could make a path read as another one.
 */
export function plainText(value: unknown, max: number): string | undefined {
  if (!text(value)) return undefined;
  return cut(value.slice(0, max * 4).replace(REORDERING, '').replace(/[\s\x00-\x1f\x7f-\x9f]+/g, ' ').trim(), max);
}
/** The same for a command or its like, which keeps its lines and spaces: they decide what it does. */
function actionText(value: unknown): string | undefined {
  const plain = text(value) ? value.slice(0, MAX_TEXT * 4).replace(REORDERING, '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '') : '';
  return plain.trim() ? cut(plain, MAX_TEXT) : undefined;
}
const REORDERING = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const cut = (plain: string, max: number) => plain.length <= max ? plain || undefined : `${plain.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '')}…`;

/** Why Claude asks (`can_use_tool`): each of these fields is optional there. */
export function claudeApprovalReason(request: Fields): RunApprovalReason | undefined {
  const reasonText = plainText(request.decision_reason, MAX_TEXT), path = plainText(request.blocked_path, MAX_TEXT);
  const type = text(request.decision_reason_type) && /^[A-Za-z][\w-]{0,39}$/.test(request.decision_reason_type) ? request.decision_reason_type : undefined;
  if (!reasonText && !path && !type) return undefined;
  return { ...(reasonText ? { text: reasonText } : {}), ...(type ? { type } : {}), ...(path ? { path } : {}) };
}

/** Adds a refusal the run does not list yet. The list is replaced, never changed: copies of the run share it. */
export function recordDenial(run: Run, denial: RunDenial): boolean {
  if (run.denied?.some(item => item.id === denial.id)) return false;
  run.denied = [...(run.denied ?? []), denial].slice(-MAX_RUN_DENIALS);
  return true;
}

/** What a tool call would have done, by the input field that says so. */
function callDetail(input: unknown): string | undefined {
  if (!record(input)) return undefined;
  for (const key of ['command', 'file_path', 'notebook_path', 'path', 'url', 'query', 'pattern', 'description']) {
    const detail = actionText(input[key]);
    if (detail) return detail;
  }
  return Object.keys(input).length ? plainText(JSON.stringify(input), MAX_TEXT) : undefined;
}

/**
 * The refusals in one Claude process's events. Claude announces one it made itself (`permission_denied`), and names
 * every refusal of a turn, the owner's too, in its result. `answered` tells, by tool call ID, those that went through
 * Tower: a no to a request that was up for an answer has no reason and is not listed; one Tower refused before anyone
 * could see it (too large, too many) has one.
 */
export class ClaudeDenials {
  private readonly calls = new Map<string, string>();
  /** Every refusal this process was listed with, also those a run's short list has let go: a result names them all again. */
  private readonly listed = new Set<string>();
  constructor(private readonly answered: (toolUseId: string) => { reason?: string } | undefined, private readonly now: () => string = () => new Date().toISOString()) {}

  /** Whether the event changed what the run lists. */
  observe(run: Run, event: Fields): boolean {
    if (event.type === 'assistant') { this.remember(event.message); return false; }
    if (event.type === 'system' && event.subtype === 'permission_denied') {
      const id = event.tool_use_id, tool = plainText(event.tool_name, MAX_NAME);
      if (!validId(id) || !tool || this.answered(id)) return false;
      // `message` is what the model was told, and all there is when a rule refused.
      return this.add(run, id, tool, this.calls.get(id), plainText(event.decision_reason, MAX_TEXT) ?? plainText(event.message, MAX_TEXT), true);
    }
    if (event.type !== 'result' || !Array.isArray(event.permission_denials)) return false;
    let changed = false;
    for (const item of event.permission_denials) {
      // Without the call's ID nothing tells whether the owner refused it.
      if (!record(item) || !validId(item.tool_use_id)) continue;
      const tool = plainText(item.tool_name, MAX_NAME), tower = this.answered(item.tool_use_id);
      if (!tool || (tower && !tower.reason)) continue;
      changed = this.add(run, item.tool_use_id, tool, callDetail(item.tool_input), tower?.reason, Boolean(tower)) || changed;
    }
    return changed;
  }

  private add(run: Run, id: string, tool: string, detail: string | undefined, reason: string | undefined, auto: boolean): boolean {
    if (this.listed.has(id)) return false;
    this.listed.add(id);
    return recordDenial(run, { id, tool, ...(detail ? { detail } : {}), ...(reason ? { reason } : {}), ...(auto ? { auto: true as const } : {}), at: this.now() });
  }

  private remember(message: unknown): void {
    if (!record(message) || !Array.isArray(message.content)) return;
    for (const block of message.content) {
      if (!record(block) || block.type !== 'tool_use' || !validId(block.id)) continue;
      const detail = callDetail(block.input);
      if (detail) this.calls.set(block.id, detail);
      if (this.calls.size > MAX_CALLS) this.calls.delete(this.calls.keys().next().value!);
    }
  }
}

const list = (value: unknown): string | undefined => Array.isArray(value) ? value.filter(text).join(', ') : undefined;
/** Words a program was started with; one that is more than a plain word is quoted, so it is seen where it ends. */
const words = (value: unknown): string | undefined => Array.isArray(value) && value.length ? value.map(word => text(word) && /^[^\s"'\\]+$/.test(word) ? word : JSON.stringify(word)).join(' ') : undefined;

/** Which tool an action of a Codex review is, and what it does. */
function codexAction(action: Fields): [tool: string, what: unknown] {
  return action.type === 'command' ? ['Codex command', action.command]
    : action.type === 'execve' ? ['Codex command', words(action.argv) ?? action.program]
    : action.type === 'writeStdin' ? ['Codex terminal input', action.stdin]
    : action.type === 'applyPatch' ? ['Codex file changes', list(action.files)]
    : action.type === 'networkAccess' ? ['Codex network access', action.target ?? action.host]
    : action.type === 'mcpToolCall' ? [`MCP: ${text(action.server) ? action.server : '?'}`, action.toolTitle ?? action.toolName]
    : action.type === 'requestPermissions' ? ['Codex permissions', action.reason]
    : ['Codex', undefined];
}

/** A Codex review (`item/autoApprovalReview/completed`) that let the action not run; undefined for any other. `folder` is the conversation's own. */
export function codexDenial(params: Fields, at: string, folder: string): RunDenial | undefined {
  const review = params.review, action = record(params.action) ? params.action : {};
  if (!validId(params.reviewId) || !record(review) || (review.status !== 'denied' && review.status !== 'timedOut')) return undefined;
  const [tool, what] = codexAction(action);
  const detail = actionText(what), reason = plainText(review.rationale, MAX_TEXT);
  // The same command in another folder is another action, and the owner may be asked to allow one of them.
  const cwd = text(action.cwd) && resolve(action.cwd) !== resolve(folder) ? plainText(action.cwd, MAX_TEXT) : undefined;
  return { id: params.reviewId, tool: plainText(tool, MAX_NAME)!, ...(detail ? { detail } : {}), ...(cwd ? { cwd } : {}), ...(reason ? { reason } : {}), auto: true, at };
}

const SOURCES: Record<string, string> = { shell: 'shell', unifiedExec: 'unified_exec' };
const PROTOCOLS: Record<string, string> = { http: 'http', https: 'https', socks5Tcp: 'socks5_tcp', socks5Udp: 'socks5_udp' };

/** The action as Codex's core names it. Left out: terminal input and permission requests, whose core form differs in more than names. */
function guardianAction(action: Fields): Fields | undefined {
  const source = text(action.source) ? SOURCES[action.source] : undefined;
  if (action.type === 'command' && source) return { type: 'command', source, command: action.command, cwd: action.cwd };
  if (action.type === 'execve' && source) return { type: 'execve', source, program: action.program, argv: action.argv, cwd: action.cwd };
  if (action.type === 'applyPatch') return { type: 'apply_patch', cwd: action.cwd, files: action.files };
  if (action.type === 'networkAccess' && text(action.protocol) && PROTOCOLS[action.protocol]) return { type: 'network_access', target: action.target, host: action.host, protocol: PROTOCOLS[action.protocol], port: action.port };
  if (action.type === 'mcpToolCall') return { type: 'mcp_tool_call', server: action.server, tool_name: action.toolName, connector_id: action.connectorId ?? null, connector_name: action.connectorName ?? null, tool_title: action.toolTitle ?? null };
  return undefined;
}

/**
 * The event `thread/approveGuardianDeniedAction` takes, or undefined when this denial cannot be sent back. Verified with
 * Codex 0.178.0: it refuses the review as its own notification words it and wants the core's snake_case event.
 */
export function guardianDenialEvent(params: Fields, denial: RunDenial): Fields | undefined {
  const review = params.review;
  const action = record(params.action) ? guardianAction(params.action) : undefined;
  // Nothing is offered that the owner would see only a part of, or not as it is.
  if (!record(params.action) || (denial.cwd && denial.cwd !== params.action.cwd)) return undefined;
  const [, what] = codexAction(params.action);
  if (!text(what) || denial.detail !== what) return undefined;
  if (!action || !record(review) || review.status !== 'denied') return undefined;
  return { id: params.reviewId, target_item_id: params.targetItemId ?? null, turn_id: params.turnId, started_at_ms: params.startedAtMs, completed_at_ms: params.completedAtMs,
    status: 'denied', risk_level: review.riskLevel ?? null, user_authorization: review.userAuthorization ?? null, rationale: review.rationale ?? null, decision_source: params.decisionSource, action };
}

export const retryClosed = () => new TowerError('conflict', 'The refused action can no longer be retried: its turn has ended, or its one retry was already used.');

export function isSavedDenials(value: unknown): value is RunDenial[] {
  return Array.isArray(value) && value.length <= MAX_RUN_DENIALS && new Set(value.map(item => record(item) ? item.id : undefined)).size === value.length
    && value.every(item => record(item) && validId(item.id) && text(item.tool) && item.tool.length > 0 && item.tool.length <= MAX_NAME
      && [item.detail, item.cwd, item.reason].every(field => field === undefined || (text(field) && field.length <= MAX_TEXT))
      && (item.auto === undefined || item.auto === true) && text(item.at) && Number.isFinite(Date.parse(item.at))
      // An offer to retry belongs to the live turn it was made in.
      && (item.retry === undefined || item.retry === 'approved'));
}
