import { validateApprovalResponse } from '../../shared/approval-interactions.js';
import type { RunApproval, RunApprovalResponse } from '../../shared/types.js';
import { claudeApprovalReason } from './denials.js';
import { SteeringError } from './steering.js';
import { TowerError } from '../../shared/errors.js';

type Message = Record<string, unknown>;
/** `shown`: the owner sees it and may answer. The others wait for their turn, in the order Claude asked. */
type Pending = { requestId: string; approval: RunApproval; serializedInput: string; toolUseId?: string; shown?: true };
/** The largest single request the owner can be shown, and how much is shown at once; subagents ask at the same time. */
const MAX_INPUT_BYTES = 64_000;
const MAX_SHOWN = 8;
const MAX_SHOWN_BYTES = 256_000;
/** With what waits behind them. */
const MAX_PENDING = 256;
const record = (value: unknown): value is Message => !!value && typeof value === 'object' && !Array.isArray(value);
const validId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\x00-\x1f]/.test(value);
const failed = (message: string) => new TowerError('conflict', message);
const ANSWER_LOST = 'Claude Code disconnected while the permission response was being sent. It was not sent again.';
const bytes = (items: Iterable<Pending>) => [...items].reduce((sum, item) => sum + Buffer.byteLength(item.serializedInput), 0);

/** Claude keys its returned answers by question text; Tower uses stable per-request IDs. */
function questionInteraction(input: Message): RunApproval['interaction'] {
  const questions = input.questions;
  if (!Array.isArray(questions) || !questions.length || questions.length > 4
    || questions.some(question => !record(question) || typeof question.question !== 'string' || !question.question.trim()
      || typeof question.header !== 'string' || (question.multiSelect !== undefined && typeof question.multiSelect !== 'boolean')
      || !Array.isArray(question.options) || question.options.length < 2 || new Set(question.options.map(option => record(option) ? option.label : undefined)).size !== question.options.length || question.options.some(option => !record(option) || typeof option.label !== 'string' || !option.label.trim() || typeof option.description !== 'string'))
    || new Set(questions.map(question => question.question)).size !== questions.length) throw new Error('Claude Code sent invalid AskUserQuestion input.');
  return { type: 'questions', requireAnswers: true, questions: questions.map((question, index) => ({
    id: String(index), header: question.header, question: question.question,
    multiSelect: question.multiSelect === true, isOther: true, isSecret: false,
    options: question.options.map((option: Message) => ({ label: option.label as string, description: option.description as string })),
  })) };
}

interface ClaudeControlOptions {
  /** Sends a message, after those before it. `lost` is told, later, if it did not reach Claude. */
  write(message: Message, lost: () => void): void;
  /** The time, and an ID no other step of this process has: read back from the turn's journal while that is rebuilt. */
  now(): number;
  newId(): string;
  /** Whether Claude's input is there to write to; without it no message is taken, so it stays queued. */
  open?(): boolean;
  onApproval(approval: RunApproval): void;
  onCancelled(id: string): void;
  /** A request was settled: its answer is written, or Claude took it back. */
  onSettled?(): void;
  /** Claude takes a message sent into the conversation, which starts a turn if none is under way; `notice`: a private one. */
  onTaken?(notice: boolean): void;
  onError(error: Error): void;
  /** Claude has the prompt: from now on the turn can take inserted instructions. */
  onReady?(): void;
  initializeTimeoutMs?: number;
  /** How long an instruction may wait for its replay once the turn has ended. */
  steerTimeoutMs?: number;
}

/** What came of a request to Claude: `refused` by it, `silent` within its time, or `closed` before an answer could come. */
export type ControlAnswer = { kind: 'answered'; response: Message } | { kind: 'refused' | 'silent' | 'closed' };

/** Native stream-json control protocol, with one explicit decision per request. */
export class ClaudeControl {
  private readonly pending = new Map<string, Pending>();
  private readonly settled = new Set<string>();
  /** What Tower asked Claude and has no answer to yet, by request ID, and until when it waits for one. */
  private readonly asked = new Map<string, { due: number; end(answer: ControlAnswer): void }>();
  /** Tool calls refused through here; a `reason` only on Tower's own refusals, which nobody was asked about. */
  private readonly refusals = new Map<string, { reason?: string }>();
  private input?: Message;
  /** The turn's own request is on its way to Claude, or there. */
  prompted = false;
  private promptAllowed = false;
  private closed = false;
  private initialized = false;
  private sessionId?: string;
  private readonly steers = new Map<string, { sessionId: string; resolve(): void; reject(error: SteeringError): void; due?: number; background?: true; notice?: true }>();
  /** Claude takes a queued instruction at its next step, so it can only be overdue while no turn is running. */
  private turnIdle = false;
  private readonly submittedSteers = new Set<string>();
  /** Answers on their way out, by the step that sent them: their requests are no longer shown. */
  private readonly answering = new Map<string, { resolve(): void; lost(): void }[]>();

  constructor(private readonly options: ClaudeControlOptions) {}

  /** Prepares the turn; its prompt goes out once Claude answered `initialize` and `allowPrompt` was called. */
  start(input: Message): void {
    this.input = input;
    this.sessionId = typeof input.session_id === 'string' ? input.session_id : undefined;
    this.ask({ subtype: 'initialize' }, this.options.initializeTimeoutMs ?? 15_000, ({ kind }) => {
      if (kind === 'answered') { this.initialized = true; this.submit(); return; }
      this.fail(new Error(kind === 'silent' ? 'Claude Code did not initialize its permission connection. No instruction was submitted.'
        : kind === 'refused' ? 'Claude Code could not initialize its permission connection. No instruction was submitted.' : 'Claude Code disconnected from its permission input channel.'));
    });
  }

  /**
   * Asks Claude something once the connection stands. It never fails the turn: an older Claude Code refuses what it does
   * not know, or says nothing. `heard` is told in the very step that brings the answer (see `ask`), a promise only later.
   */
  request(request: Message, limitMs: number, heard?: (answer: ControlAnswer) => void): Promise<ControlAnswer> {
    if (!this.canSteer()) return Promise.resolve({ kind: 'closed' });
    return new Promise(resolve => this.ask(request, limitMs, answer => { heard?.(answer); resolve(answer); }));
  }

  /** `settle` is called once, in the step that brings the answer: what follows the answer in Claude's output comes after it. */
  private ask(request: Message, limitMs: number, settle: (answer: ControlAnswer) => void): void {
    const id = `tower-${this.options.newId()}`;
    const end = (answer: ControlAnswer): void => { if (this.asked.delete(id)) settle(answer); };
    this.asked.set(id, { due: this.options.now() + limitMs, end });
    this.options.write({ type: 'control_request', request_id: id, request }, () => end({ kind: 'closed' }));
  }

  /** Until when Claude may leave each request and instruction without a word; `overdue` is told of one it did. */
  dues(): [id: string, at: number][] {
    return [...this.asked, ...this.steers].flatMap(([id, { due }]): [string, number][] => due === undefined ? [] : [[id, due]]);
  }
  overdue(id: string): void {
    this.asked.get(id)?.end({ kind: 'silent' });
    this.failSteer(id, 'Claude Code has not acknowledged this instruction. Delivery is uncertain; it will not be sent again automatically.');
  }

  handle(event: Message): boolean {
    if (event.type === 'user' && event.isReplay === true && typeof event.uuid === 'string') {
      const pending = this.steers.get(event.uuid);
      if (pending && event.session_id === pending.sessionId && event.parent_tool_use_id == null) {
        this.steers.delete(event.uuid); pending.resolve(); this.options.onTaken?.(Boolean(pending.notice)); return true;
      }
    }
    if (event.type !== 'control_response' && event.type !== 'control_request' && event.type !== 'control_cancel_request') return false;
    if (this.closed) return true;
    if (event.type === 'control_response') {
      const response = event.response;
      if (record(response) && typeof response.request_id === 'string') {
        this.asked.get(response.request_id)?.end(response.subtype === 'success' ? { kind: 'answered', response: record(response.response) ? response.response : {} } : { kind: 'refused' });
      }
      return true;
    }
    if (event.type === 'control_cancel_request') {
      if (typeof event.request_id === 'string') {
        const pending = this.pending.get(event.request_id);
        if (pending) { this.remove(pending); this.options.onSettled?.(); }
      }
      return true;
    }
    const requestId = event.request_id;
    const request = event.request;
    if (!validId(requestId) || !record(request)) { this.fail(new Error('Claude Code sent an invalid permission request.')); return true; }
    if (request.subtype !== 'can_use_tool') {
      // No SDK hooks or user-dialog handlers were registered by initialize.
      // A cancelled dialog is an explicit non-answer; an error-shaped response
      // can leave newer Claude versions waiting forever for a human answer.
      if (request.subtype === 'request_user_dialog') this.send({ type: 'control_response', response: {
        subtype: 'success', request_id: requestId, response: { behavior: 'cancelled' },
      } });
      else this.send({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error: 'This host does not support this control request.' } });
      return true;
    }
    if (!this.initialized || !validId(request.tool_name) || !record(request.input)) {
      this.fail(new Error('Claude Code sent an invalid tool permission request.')); return true;
    }
    const input = JSON.stringify(request.input);
    const existing = this.pending.get(requestId);
    if (existing) {
      if (existing.approval.toolName !== request.tool_name || existing.serializedInput !== input) this.fail(new Error('Claude Code changed a pending permission request. Nothing was approved.'));
      return true;
    }
    if (this.settled.has(requestId)) { this.fail(new Error('Claude Code repeated a permission request that was already settled. Nothing was approved again.')); return true; }
    const toolUseId = validId(request.tool_use_id) ? request.tool_use_id : undefined;
    // Only this request is refused: the turn, and the work of the agents beside it, go on.
    if (Buffer.byteLength(input) > MAX_INPUT_BYTES) {
      this.refuse(requestId, toolUseId, `Agent Session Tower cannot show the owner a request larger than ${MAX_INPUT_BYTES} bytes, so it was not approved and nothing ran. Do it in smaller steps.`); return true;
    }
    if (this.pending.size >= MAX_PENDING) {
      this.refuse(requestId, toolUseId, 'Too many permission requests are already waiting for the owner, so this one was not approved and nothing ran. Wait for those first.'); return true;
    }
    const reason = claudeApprovalReason(request);
    const approval: RunApproval = { id: requestId, toolName: request.tool_name, input: JSON.parse(input),
      ...(typeof request.description === 'string' ? { description: request.description.slice(0, 2000) } : {}), ...(reason ? { reason } : {}) };
    if (request.tool_name === 'AskUserQuestion') {
      try { approval.interaction = questionInteraction(approval.input); }
      catch (error) { this.fail(error as Error); return true; }
    }
    this.pending.set(requestId, { requestId, approval, serializedInput: input,
      ...(toolUseId ? { toolUseId } : {}) });
    this.showWaiting();
    return true;
  }

  /** Shows the owner the oldest requests that fit; the first one always does. */
  private showWaiting(): void {
    for (const next of this.pending.values()) {
      if (next.shown) continue;
      const shown = [...this.pending.values()].filter(item => item.shown);
      if (shown.length >= MAX_SHOWN || bytes(shown) + Buffer.byteLength(next.serializedInput) > MAX_SHOWN_BYTES) return;
      next.shown = true;
      this.options.onApproval(structuredClone(next.approval));
    }
  }

  private refuse(requestId: string, toolUseId: string | undefined, message: string): void {
    this.settle(requestId);
    this.refusedCall(toolUseId, { reason: message });
    this.send({ type: 'control_response', response: { subtype: 'success', request_id: requestId,
      response: { behavior: 'deny', message, ...(toolUseId ? { toolUseID: toolUseId } : {}) } } });
  }

  /** Whether this tool call was refused through Tower: Claude's own list of refusals names those too. */
  refused(toolUseId: string): { reason?: string } | undefined { return this.refusals.get(toolUseId); }

  private refusedCall(toolUseId: string | undefined, refusal: { reason?: string }): void {
    if (!toolUseId) return;
    this.refusals.set(toolUseId, refusal);
    if (this.refusals.size > 1000) this.refusals.delete(this.refusals.keys().next().value!);
  }

  /** The start of the turn is saved, so no later worker would start it again (see TurnHost.runSaved). */
  allowPrompt(): void { this.promptAllowed = true; this.submit(); }

  private submit(): void {
    if (!this.initialized || !this.promptAllowed || !this.input) return;
    const input = this.input; this.input = undefined;
    this.prompted = true;
    this.options.write(input, () => { this.prompted = false; this.disconnected(); });
    this.options.onReady?.();
  }

  /** `denial` is what Claude is told when Tower, not the owner, denies it. Settles once the answer has left (`written`). */
  async respond(id: string, decision: RunApprovalResponse, denial = 'The user denied this tool request in Agent Session Tower.'): Promise<void> {
    const pending = this.pending.get(id);
    if (this.closed || !pending?.shown) throw failed('This permission request is no longer pending. Refresh the conversation.');
    const validated = validateApprovalResponse(pending.approval, decision);
    const updatedInput = JSON.parse(pending.serializedInput);
    if (typeof validated === 'object' && 'answers' in validated && pending.approval.interaction?.type === 'questions') {
      updatedInput.answers = Object.fromEntries(pending.approval.interaction.questions.map(question => [question.question, validated.answers[question.id].answers.join(', ')]));
    }
    const response = validated !== 'deny'
      ? { behavior: 'allow', updatedInput, ...(pending.toolUseId ? { toolUseID: pending.toolUseId } : {}) }
      : { behavior: 'deny', message: denial, ...(pending.toolUseId ? { toolUseID: pending.toolUseId } : {}) };
    return new Promise((resolve, reject) => {
      // Claimed at once, so repeated clicks cannot answer twice.
      const step = this.options.newId();
      const lost = () => reject(failed(ANSWER_LOST));
      this.answering.set(step, [...this.answering.get(step) ?? [], { resolve, lost }]);
      this.remove(pending);
      if (validated === 'deny') this.refusedCall(pending.toolUseId, {});
      this.options.write({ type: 'control_response', response: { subtype: 'success', request_id: pending.requestId, response } }, () => {
        this.answering.delete(step);
        this.fail(failed(ANSWER_LOST)); lost();
      });
    });
  }

  /** The lines of this step have left. */
  written(step: string): void {
    const answers = this.answering.get(step);
    if (!answers) return;
    this.answering.delete(step);
    this.options.onSettled?.();
    for (const { resolve } of answers) resolve();
  }

  canSteer(): boolean { return this.initialized && !this.input && !this.closed && this.options.open?.() !== false; }

  hasPendingSteers(): boolean { return this.steers.size > 0; }

  /** Something sent to Claude is still on its way: an instruction it has neither taken nor lost, or an answer being written. */
  sending(): boolean { return this.steers.size > 0 || this.answering.size > 0; }

  /**
   * Claude replays an instruction only when it takes it: at the next tool result of the running turn, which a long
   * reply can put minutes away, or as a turn of its own right after the result. Only the idle wait is timed.
   */
  setTurnIdle(idle: boolean): void {
    this.turnIdle = idle;
    for (const pending of this.steers.values()) pending.due = idle ? pending.due ?? this.steerDue() : undefined;
  }

  private steerDue(): number { return this.options.now() + (this.options.steerTimeoutMs ?? 15_000); }

  private failSteer(id: string, message: string, disposition: 'uncertain' | 'rejected' = 'uncertain'): void {
    const pending = this.steers.get(id);
    if (!pending) return;
    this.steers.delete(id);
    pending.reject(new SteeringError(message, disposition));
  }

  /**
   * `background` also moves the turn's foreground work (Bash commands, subagents) to the background, as Ctrl+B does in
   * the terminal: the blocking tool call returns at once, so Claude takes the instruction at that step instead of after
   * a command that can run for minutes. The work keeps running and its result reaches Claude as a task notification.
   * Until Claude takes the instruction, foreground work it starts meanwhile is moved aside too (`foregroundStarted`).
   * `notice`: Tower's own private words, not a message anyone waits to have answered.
   */
  steer(input: Message, options: { background?: boolean; notice?: boolean } = {}): Promise<void> {
    const id = input.uuid;
    if (!this.canSteer() || !validId(id) || !validId(this.sessionId) || input.session_id !== this.sessionId
      || input.type !== 'user' || input.parent_tool_use_id != null || !record(input.message) || input.message.role !== 'user') {
      return Promise.reject(new SteeringError('Claude Code is not ready to receive this instruction in the running conversation.', 'rejected'));
    }
    if (this.submittedSteers.has(id)) return Promise.reject(new SteeringError('This instruction was already submitted and will not be sent again.', 'uncertain'));
    this.submittedSteers.add(id);
    const taken = new Promise<void>((resolve, reject) => {
      this.steers.set(id, { sessionId: this.sessionId!, resolve, reject, ...(this.turnIdle ? { due: this.steerDue() } : {}), ...(options.background ? { background: true as const } : {}), ...(options.notice ? { notice: true as const } : {}) });
    });
    // "next" folds into the turn's next processing checkpoint (a tool result); "now" only ends the turn there.
    // Lost on its way it surely was not read, so it may be sent again.
    this.options.write({ ...input, priority: 'next' }, () => this.failSteer(id, 'Claude Code disconnected before the instruction reached it.', 'rejected'));
    // In the same step, right behind it: sent later, it could be lost with the worker, or sent twice.
    if (options.background && !this.turnIdle) this.backgroundForegroundWork();
    return taken;
  }

  /**
   * Claude started foreground work (a task registered with is_backgrounded false) in the running turn. An instruction
   * sent to be taken at once that Claude has not taken yet would wait for it, so it is moved aside as well: the
   * instruction may have arrived while Claude was still writing, before there was anything to move.
   */
  foregroundStarted(): void {
    if (this.turnIdle || ![...this.steers.values()].some(pending => pending.background)) return;
    this.backgroundForegroundWork();
  }

  /** Its answer is not awaited: a Claude Code without this request, or with nothing in the foreground, changes nothing. */
  private backgroundForegroundWork(): void {
    if (this.closed) return;
    // Lost, it changes nothing either: the instruction is already queued, and Claude takes it at its next step, as before.
    this.options.write({ type: 'control_request', request_id: `tower-steer-background-${this.options.newId()}`, request: { subtype: 'background_tasks' } }, () => {});
  }

  close(): void {
    if (this.closed) return;
    this.closed = true; this.input = undefined;
    for (const pending of this.steers.values()) pending.reject(new SteeringError('Claude Code closed before acknowledging the instruction. Delivery is uncertain.', 'uncertain'));
    this.steers.clear();
    for (const { end } of [...this.asked.values()]) end({ kind: 'closed' });
    for (const pending of this.pending.values()) if (pending.shown) this.options.onCancelled(pending.approval.id);
    this.pending.clear(); this.settled.clear();
  }

  /** Nothing more comes of the process. What became of an answer still on its way was told before, unless its host was lost. */
  ended(): void {
    this.close();
    for (const answers of this.answering.values()) for (const { lost } of answers) lost();
    this.answering.clear();
  }

  private remove(pending: Pending): void {
    this.pending.delete(pending.requestId);
    this.settle(pending.requestId);
    if (pending.shown) this.options.onCancelled(pending.approval.id);
    this.showWaiting();
  }

  private settle(requestId: string): void {
    this.settled.add(requestId);
    if (this.settled.size > 1000) this.settled.delete(this.settled.values().next().value!);
  }
  private send(message: Message): void {
    if (!this.closed) this.options.write(message, () => this.disconnected());
  }
  private disconnected(): void { this.fail(new Error('Claude Code disconnected from its permission input channel.')); }
  private fail(error: Error): void {
    if (this.closed) return;
    this.close(); this.options.onError(error);
  }
}
