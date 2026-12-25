import type { TestContext } from 'node:test';
import type { Run } from '../../../../shared/types.js';
import { FakeClaude, NATIVE, OWNER, World, type Frame } from './hosted-worker.js';

export const SESSION = `codex:${NATIVE}`, TURN = 'turn-1', START = 1_789_516_800;

// What Codex says, as far as these tests need it.
export const notice = (method: string, params: Frame): Frame => ({ method, params: { threadId: NATIVE, turnId: TURN, ...params } });
export const says = (id: string, text: string, turnId = TURN): Frame => notice('item/completed', { turnId, item: { id, type: 'agentMessage', text } });
/** A line longer than any of Claude's: Codex writes whole pictures. */
export const picture: Frame = notice('item/completed', { item: { id: 'picture', type: 'imageGeneration', result: 'x'.repeat(2_100_000) } });
export const asks = (id: string, method = 'item/commandExecution/requestApproval', params: Frame = { command: 'make deploy', itemId: id }): Frame => ({ id, ...notice(method, params) });
export const asksPin = (id: string): Frame => asks(id, 'item/tool/requestUserInput', { itemId: id, questions: [{ id: 'pin', header: 'PIN', question: 'The PIN?', isOther: true, isSecret: true, options: null }] });
export const asksForm = (id: string): Frame => asks(id, 'mcpServer/elicitation/request', { turnId: null, mode: 'form', serverName: 'bank', message: 'Your code', requestedSchema: { type: 'object', properties: { code: { type: 'string' } } } });
export const refuses = (reviewId: string, turnId = TURN): Frame => notice('item/autoApprovalReview/completed', { turnId, reviewId, targetItemId: 'item', startedAtMs: 1, completedAtMs: 2, decisionSource: 'agent',
  review: { status: 'denied', riskLevel: 'high', userAuthorization: 'low', rationale: 'Not asked for.' }, action: { type: 'command', source: 'shell', command: 'touch /etc/hosts', cwd: '/w' } });
export const goal = (status: string): Frame => notice('thread/goal/updated', { goal: { status } });
export const begins = (turnId: string): Frame => notice('turn/started', { turnId, turn: { id: turnId, status: 'inProgress', startedAt: START + 10 } });
export const completes = (turn: Frame = {}): Frame => notice('turn/completed', { turnId: turn.id ?? TURN, turn: { id: TURN, status: 'completed', completedAt: START + 9, items: [], ...turn } });

/** One process of the made-up Codex app server: the same program as the made-up Claude, which says what it is told to. */
export class HostedCodex extends FakeClaude {
  private readonly answered = new Set<unknown>();
  /** Only once its test answers. */
  protected override greet(): void {}
  override say(...frames: Frame[]): void { this.do({ out: frames.map(frame => `${JSON.stringify(frame)}\n`).join('') }); }
  /** Answers the first request of this method that has no answer yet. */
  async answer(method: string, result: Frame): Promise<Record<string, any>> {
    const { id, params } = await this.got(line => line.method === method && !this.answered.has(line.id));
    this.answered.add(id);
    this.say({ id, result });
    return params;
  }
  /** Up to its confirmation of the turn. */
  override async open(turn: Frame = {}): Promise<void> {
    await this.answer('initialize', {});
    await this.answer('thread/resume', { thread: { id: NATIVE, status: { type: 'idle' } }, approvalsReviewer: 'auto_review' });
    await this.answer('turn/start', { turn: { id: TURN, status: 'inProgress', startedAt: START, items: [], ...turn } });
  }
  asked(method: string): boolean { return this.lines.some(line => line.method === method); }
}

export const codexWorld = (t: TestContext, options: { host?: boolean } = {}): Promise<World> => World.open(t, { ...options, provider: 'codex', Process: HostedCodex });
export const codexOf = (world: World, n = 1): Promise<HostedCodex> => world.claude(n) as Promise<HostedCodex>;
/** A run's turn in its process, which Codex has confirmed. */
export async function working(world: World, prompt = 'Do the work'): Promise<{ run: Run; codex: HostedCodex }> {
  const before = world.claudes.length, run = await world.manager.enqueue(SESSION, prompt, {}, OWNER), codex = await codexOf(world, before + 1);
  await codex.open();
  await world.reached(manager => manager.get(run.id)?.startedAt === new Date(START * 1000).toISOString());
  return { run, codex };
}
