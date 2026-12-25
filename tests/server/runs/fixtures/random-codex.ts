import type { TestContext } from 'node:test';
import type { RunApproval } from '../../../../shared/types.js';
import { CHILD, playCodex, ROOT, settled, START, TURN, type Frame, type Played } from './fake-codex.js';
import type { Random } from './random-turn.js';

const GRAND = '10000000-0000-4000-8000-000000000003', OTHER = '10000000-0000-4000-8000-000000000004';
const QUESTIONS = [{ id: 'which', header: 'Which', question: 'Which one?', isOther: true, isSecret: false, options: null }];

/**
 * One random order of what Codex says, the owner does, the disk answers and the pipe carries. What comes of it is not
 * judged here, but for that the turn ends: it only leaves a journal behind.
 */
export async function randomCodex(t: TestContext, random: Random): Promise<Played> {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  const one = <T>(of: readonly T[]): T => of[random(of.length)], chance = (one: number): boolean => !random(one);
  const saves: { yes(saved: boolean): void; no(error: Error): void }[] = [];
  const goal = chance(6) ? '/goal resume' : undefined, limited = chance(6);
  const played = await playCodex(t, { master: chance(5), creating: chance(4), mayContinue: () => !chance(5),
    run: { ...(goal ? { prompt: goal } : {}), ...(limited ? { scheduled: { resume: 'limit', at: '', afterRunId: 'before' } as never } : {}), ...(chance(5) ? { origin: { kind: 'trigger', triggerId: 'daily' } } : {}) },
    ...(chance(3) ? { servers: { tower: { url: 'http://127.0.0.1:1/mcp/tower', headers: { Authorization: 'Bearer of-this-turn' } } } } : {}),
    saved: () => new Promise((yes, no) => { saves.push({ yes, no }); }) });
  const { codex, run, turn } = played;
  // Whoever asked for something hears whatever becomes of it.
  const asked = (promise: Promise<unknown>): void => { void promise.catch(() => {}); };
  let root = TURN, turns = 0, items = 0, calls = 0, reviews = 0;
  const childTurns = new Map<string, string>();
  const item = (): string => `item-${random(items + 1)}`;
  const place = (): { threadId: string; turnId: string } => {
    const threadId = one([ROOT, ROOT, ROOT, CHILD, GRAND]);
    return { threadId, turnId: threadId === ROOT ? (chance(12) ? 'an-older-turn' : root) : childTurns.get(threadId) ?? 'child-0' };
  };
  const work = (): object => { items++; return one([{ type: 'agentMessage', text: `Words ${items}`, ...(chance(4) ? { questions: [{ title: 'Which?', options: ['One'] }] } : {}) }, { type: 'commandExecution', command: 'make', aggregatedOutput: 'ok' }, { type: 'fileChange', changes: [{ path: '/a', diff: '+' }] }, { type: 'reasoning' }]); };
  const answerOf = ({ method, params }: Frame): unknown => {
    switch (method) {
      case 'account/read': return { account: { type: 'chatgpt' } };
      case 'thread/start': case 'thread/resume': return { thread: { id: ROOT, status: { type: 'idle' } }, modelProvider: 'openai', approvalsReviewer: chance(8) ? 'user' : 'auto_review' };
      case 'turn/start': return { turn: { id: TURN, status: chance(12) ? 'completed' : 'inProgress', ...(chance(5) ? {} : { startedAt: START }), items: [] } };
      case 'turn/steer': return { turnId: chance(6) ? 'another' : params.expectedTurnId };
      case 'thread/read': return { thread: { id: params.threadId, parentThreadId: chance(25) ? OTHER : params.threadId === CHILD ? ROOT : CHILD, status: { type: 'active' } } };
      case 'thread/turns/list': return { data: [{ id: childTurns.get(params.threadId) ?? 'child-0', status: 'inProgress', startedAt: START + random(3) - 1 }] };
      case 'thread/items/list': return { data: chance(2) ? [{ turnId: params.turnId, item: { id: item(), type: 'fileChange', changes: [{ path: '/b', diff: '-' }] } }] : [], nextCursor: chance(3) ? null : 'more' };
      case 'thread/goal/get': return { goal: chance(4) ? null : { status: one(['active', 'blocked', 'paused', 'usageLimited', 'complete']) } };
      case 'account/rateLimits/read': return { rateLimits: { primary: { usedPercent: 100, resetsAt: START + 500 } } };
      default: return {};
    }
  };
  const answers = (): void => {
    const waiting = codex.sent.filter(({ frame, answered }) => frame.method && frame.id !== undefined && !answered);
    if (!waiting.length) return;
    const next = one(waiting); next.answered = true;
    if (chance(40)) codex.say({ id: next.frame.id, error: { message: one(['No.', 'url is not supported for stdio\nin `mcp_servers.tower`', 'unknown approvals_reviewer']) } });
    else codex.say({ id: next.frame.id, result: answerOf(next.frame) });
  };
  const approvalOf = ({ interaction }: RunApproval) => interaction?.type === 'questions' ? { answers: { which: { answers: ['This'] } } } : 'allow' as const;
  const events: [weight: number, () => void][] = [
    [14, answers],
    [3, () => { const save = saves.shift(); if (chance(12)) save?.no(new Error('The disk is full.')); else save?.yes(true); }],
    [8, () => codex.notice('item/agentMessage/delta', { ...place(), itemId: item(), delta: 'and ' })],
    [4, () => codex.notice('item/started', { ...place(), item: { id: item(), ...work() } })],
    [5, () => codex.notice('item/completed', { ...place(), item: { id: item(), ...work() } })],
    [6, () => { const { threadId, turnId } = place(), id = chance(8) ? random(calls + 1) : ++calls;
      const [method, params] = one<[string, object]>([['item/commandExecution/requestApproval', { command: 'make' }], ['item/commandExecution/requestApproval', { command: null }], ['item/fileChange/requestApproval', {}],
        ['item/tool/requestUserInput', { questions: QUESTIONS }], ['mcpServer/elicitation/request', { mode: 'url', url: 'https://example.com', serverName: 's', message: 'Go' }], ['item/permissions/requestApproval', { permissions: { network: { enabled: true } } }]]);
      const itemId = item(), change = method.startsWith('item/fileChange');
      // One that says too little ends the turn, so it seldom does.
      if ('command' in params && !params.command && !chance(8)) return;
      if (change && !chance(8)) codex.say({ method: 'item/started', params: { threadId, turnId, item: { id: itemId, type: 'fileChange', changes: [{ path: '/a', diff: '+' }] } } });
      codex.say({ id, method, params: { threadId, turnId, itemId, ...params } }); }],
    [2, () => codex.say({ method: 'serverRequest/resolved', params: { threadId: place().threadId, requestId: random(calls + 1) } })],
    [3, () => codex.say({ method: 'thread/started', params: { thread: one([{ id: CHILD, parentThreadId: ROOT, agentNickname: 'Faraday' }, { id: GRAND, parentThreadId: CHILD }]) } })],
    [3, () => { const threadId = one([CHILD, GRAND]), turnId = chance(4) ? 'child-0' : `child-${++turns}`; childTurns.set(threadId, turnId); codex.say({ method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress', startedAt: START + 5 } } }); }],
    [2, () => { const threadId = one([CHILD, GRAND]); codex.say(chance(3) ? { method: 'thread/closed', params: { threadId } } : { method: 'turn/completed', params: { threadId, turn: { id: childTurns.get(threadId) ?? 'child-0', status: 'completed' } } }); }],
    [4, () => codex.say(chance(5) ? { method: 'thread/goal/cleared', params: { threadId: ROOT } } : { method: 'thread/goal/updated', params: { threadId: ROOT, goal: { status: chance(4) ? 'complete' : 'active' } } })],
    [2, () => codex.notice('turn/completed', { turnId: root, turn: { id: root, items: [], completedAt: START + 50, ...one([{ status: 'completed' }, { status: 'completed' }, { status: 'completed' }, { status: 'interrupted' }, { status: 'failed', error: { message: 'Failed.' } }, { status: 'failed', error: { message: 'Limit.', codexErrorInfo: 'usageLimitExceeded' } }]) } })],
    [3, () => { root = `turn-${++turns}`; codex.say({ method: 'turn/started', params: { threadId: ROOT, turn: { id: root, status: 'inProgress', startedAt: START + 60 } } }); }],
    [3, () => codex.notice('item/autoApprovalReview/completed', { ...place(), reviewId: chance(4) ? `review-${random(reviews + 1)}` : `review-${++reviews}`, targetItemId: 'i', startedAtMs: 1, completedAtMs: 2, decisionSource: 'agent', review: { status: 'denied', rationale: 'No.' }, action: { type: 'command', source: 'shell', command: 'make', cwd: '/w' } })],
    [1, () => codex.say({ id: `clock-${++calls}`, method: 'currentTime/read', params: {} })],
    // The owner, and whoever else changes the run.
    [5, () => { const approval = run.approvals?.[random(run.approvals.length)]; if (approval) asked(turn.answer!(approval.id, chance(2) ? 'deny' : approvalOf(approval))); }],
    [3, () => { if (turn.canSteer()) asked(turn.steer({ id: `insert-${++calls}`, prompt: 'And this' })); }],
    [3, () => { const denial = run.denied?.find(({ id }) => turn.canApproveDenied!(id)); if (denial) asked(turn.approveDenied!(denial.id)); }],
    // The clock and the pipe.
    [4, () => t.mock.timers.tick(one([1, 90, 700, 5000, 9000]))],
  ];
  const rare: (() => void)[] = [() => asked(turn.stop()), () => asked(turn.end()), () => { run.status = 'error'; }, () => { codex.broken = true; }, () => codex.breaks('write ECONNRESET'), () => codex.leaves(chance(2) ? 1 : null, 'SIGKILL'), () => codex.exits(1, null, 'codex: fell over'), () => codex.say(null as never), () => t.mock.timers.tick(20_000)];
  const deck = events.flatMap(([weight, event]) => Array<() => void>(weight).fill(event));
  for (let count = 20 + random(60); count && !codex.over && !codex.stopped; count--) {
    // Until Codex took the turn there is little else to happen.
    (chance(60) ? one(rare) : !codex.sent.some(({ frame, answered }) => frame.method === 'turn/start' && answered) && chance(2) ? one([answers, events[1][1]]) : one(deck))();
    if (chance(2)) await settled();
  }
  await settled();
  if (!codex.over) codex.exits(null, 'SIGTERM');
  await settled();
  return played;
}
