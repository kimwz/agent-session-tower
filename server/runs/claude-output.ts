import { randomUUID } from 'node:crypto';
import type { Run } from '../../shared/types.js';
import { validModelId } from '../providers/models.js';
import { narrationText } from '../sessions/claude-narration.js';
import { claudeInputTokens, contextCapacity, modelContextWindow } from '../sessions/context.js';
import { ReplyLog } from './replies.js';
import type { TurnHost } from './turn-host.js';

type Event = Record<string, any>;

/** What the run a Claude process serves shows of its output, what is read aloud of it, and how full its context is. */
export class ClaudeOutput {
  // What Claude itself put in the output, apart from Tower's notes: its final result is shown only if nothing was.
  private shown = false;
  private messageHasPartial = false;
  // The master's words, block by block, so they can be read aloud as they are written.
  private replies?: ReplyLog;
  private replyMessage = '';
  /** Messages whose words came as partial text: their complete form adds nothing. */
  private readonly streamedMessages = new Set<string>();
  private context?: { model: string; usedTokens: number };

  /** `served`: none while Claude works by itself in a kept process; its words are in the conversation only. */
  constructor(private readonly host: Pick<TurnHost, 'append' | 'notifyOutput'>, private readonly served: () => Run | undefined, private readonly master: boolean) {}

  /** The process serves this run from here, or none. */
  serve(run: Run | undefined): void { this.replies = run && this.master ? new ReplyLog(run, Date.now) : undefined; }

  /** Each turn reports its own reply. */
  begin(): void { this.shown = false; this.messageHasPartial = false; }

  show(text: string): void {
    this.shown = true;
    const run = this.served();
    if (run) this.host.append(run, text);
  }

  /** `main`: said by the main conversation, not by a subagent. */
  observe(event: Event, main: boolean): void {
    if (main && event.type === 'system' && event.subtype === 'compact_boundary') this.context = undefined;
    if (event.type === 'stream_event') {
      if (main && this.replies) this.readPart(this.replies, event.event);
      this.showPart(event.event);
    } else if (event.type === 'assistant') {
      if (main && !event.isMeta && !event.is_meta && !String(event.message?.model || '').includes('synthetic')) this.measure(event.message);
      this.showMessage(event.message, main ? this.replies : undefined);
    }
  }

  /** A turn is over: its result is shown if nothing else was. */
  finish(result: unknown): void { if (!this.shown && result) this.show(String(result)); }

  /** How full the context is; only a result names the model's window. */
  usage(modelUsage: unknown): Run['contextUsage'] {
    const { context } = this;
    const contextWindow = context && modelContextWindow(modelUsage, context.model);
    if (!context || !contextCapacity(contextWindow)) return undefined;
    return { ...context, contextWindow, usedPercent: context.usedTokens / contextWindow * 100, updatedAt: new Date().toISOString() };
  }

  private measure(message: any): void {
    const usedTokens = claudeInputTokens(message?.usage);
    this.context = validModelId(message?.model) && usedTokens !== undefined ? { model: message.model, usedTokens } : undefined;
  }

  private replied(changed: boolean): void {
    const run = this.served();
    if (changed && run) this.host.notifyOutput(run);
  }

  private readPart(replies: ReplyLog, part: any): void {
    const block = `${this.replyMessage}:${Number(part?.index) || 0}`;
    if (part?.type === 'message_start') this.replyMessage = typeof part.message?.id === 'string' ? part.message.id : randomUUID();
    else if (part?.type === 'content_block_start' && part.content_block?.type === 'text') this.replied(replies.add(block, typeof part.content_block.text === 'string' ? part.content_block.text : ''));
    else if (part?.type === 'content_block_delta' && part.delta?.type === 'text_delta' && typeof part.delta.text === 'string') {
      this.streamedMessages.add(this.replyMessage);
      this.replied(replies.add(block, part.delta.text));
    } else if (part?.type === 'content_block_stop') this.replied(replies.finish(block));
  }

  private showPart(part: any): void {
    if (part?.type === 'message_start') this.messageHasPartial = false;
    if (part?.delta?.type === 'text_delta' && typeof part.delta.text === 'string') { this.show(part.delta.text); this.messageHasPartial = true; }
    if (part?.type === 'message_stop' && this.messageHasPartial) this.show('\n\n');
  }

  private showMessage(message: any, replies: ReplyLog | undefined): void {
    const id = typeof message?.id === 'string' ? message.id : randomUUID();
    for (const [index, block] of (message?.content ?? []).entries()) {
      if (block.type === 'text' && replies && !this.streamedMessages.has(id)) this.replied(replies.add(`${id}:a${index}`, String(block.text), true));
      if (block.type === 'text' && !this.messageHasPartial) this.show(String(block.text) + '\n\n');
      // Narration arrives whole as a thinking block, never as text deltas.
      const narration = narrationText(block);
      if (narration !== undefined) this.show(narration.trim() + '\n\n');
      if (block.type === 'tool_use') this.show(`[${block.name}]\n`);
    }
    this.messageHasPartial = false;
  }
}
