import { followedRun } from '../../../server/runs/continuations.js';
import { externalStorageFixture } from '../remote/external-storage-fixture.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { CapabilityRegistry, handleMcpRequest } from '../../../server/api/mcp.js';
import { startSlackMcp } from '../../../server/slack/mcp-bridge.js';
import { SLACK_SESSION_TOOLS } from '../../../server/slack/channel.js';
import { SlackService } from '../../../server/slack/service.js';
import { SlackApiError } from '../../../server/slack/client.js';
import { GitHubCoordinator, GITHUB_SESSION_TOOLS, issueMention } from '../../../server/triggers/github-coordinator.js';
import { issueOf } from '../../../server/triggers/github.js';
import { until } from '../../helpers/until.js';
import type { RunAdmission } from '../../../server/runs/admission.js';
import type { SlackMention, SlackMessage, SlackRule } from '../../../shared/slack.js';
import type { TriggerEvent } from '../../../shared/triggers.js';
import type { AutoPromptJob, AutoPromptRequest, CreateSessionRequest, Run } from '../../../shared/types.js';

/**
 * What agents, the owner's intent judge and the chat apps read from the two coordinators, word for word. A change of
 * any of it shows up as a diff of the files in `golden/`, for both channels: one channel's wording never changes by
 * accident with the other's.
 */
const GOLDEN = join(import.meta.dirname, 'golden');
const UPDATE = 'UPDATE_COORDINATOR_GOLDEN=1 node --import tsx --test tests/server/coordinator/wording.test.ts';

class Golden {
  private readonly sections: string[] = [];
  private readonly blocks: Array<{ name: string; text: string }> = [];
  constructor(private readonly file: string, private readonly stateDir = '\0') {}
  /** A long text many others repeat: written once, and shown as «name» where it occurs later, the longest first. */
  block(name: string, text: string): void { this.add(name, text); this.blocks.push({ name, text }); this.blocks.sort((a, b) => b.text.length - a.text.length); }
  add(name: string, value: unknown): void {
    let text = typeof value === 'string' ? value : JSON.stringify(value, null, 1);
    for (const block of this.blocks) text = text.replaceAll(block.text, `«${block.name}»`).replaceAll(JSON.stringify(block.text).slice(1, -1), `«${block.name}»`);
    // Times and the test's own folder are the only parts that differ from one run to the next.
    text = text.replaceAll(this.stateDir, '<state>').replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, '<time>');
    this.sections.push(`=== ${name}\n${text}\n`);
  }
  async check(): Promise<void> {
    const path = join(GOLDEN, this.file), text = this.sections.join('\n');
    if (process.env.UPDATE_COORDINATOR_GOLDEN === '1') { await writeFile(path, text); return; }
    assert.ok(existsSync(path), `no golden file: create it with ${UPDATE}`);
    // Section by section, so a failure names what changed instead of printing two whole files.
    const split = (value: string) => value.split(/^(?==== )/m);
    const saved = split(await readFile(path, 'utf8')), now = split(text);
    for (const [index, section] of now.entries()) assert.equal(section, saved[index], `An intended change is written with ${UPDATE}`);
    assert.equal(saved.length, now.length);
  }
}

type Kind = 'slack' | 'github';
const RULES: SlackRule[] = [
  { id: 'review', name: 'Review', enabled: true, condition: 'A Slack or GitHub request for a review', instructions: 'Review it. Never use slack_send for this in Slack (슬랙).', replyInstructions: 'Say what was found', provider: 'codex', model: 'gpt-6-astra' },
  { id: 'fix', name: 'Fix', enabled: true, condition: 'A bug', instructions: 'Fix it', replyInstructions: 'Summarize the fix', provider: 'claude', autoReply: true },
  { id: 'off', name: 'Off', enabled: false, condition: 'Never', instructions: 'Nothing', replyInstructions: 'Nothing', provider: 'codex' },
];
/** Someone else's words that name Slack: a repository, a rule, a message. */
const FOREIGN = 'repository slack_tools of Slack (슬랙) is archived';

/** One channel's real service on a real store, with a fake provider, router, chat app and intent judge. */
async function open(t: TestContext, kind: Kind, language: 'ko' | 'en' = 'ko') {
  const stateDir = await mkdtemp(join(tmpdir(), 'tower-coordinator-wording-'));
  const storage = await externalStorageFixture(t, stateDir);
  const runs: Run[] = [];
  const jobs = new Map<string, AutoPromptJob>();
  const turns: Array<{ request: Record<string, unknown>; admission: Omit<RunAdmission, 'instructions'> & { required?: boolean }; prompt: string; instructions: string }> = [];
  const submitted: Array<{ request: AutoPromptRequest; admission: unknown }> = [];
  /** What reached the chat app. */
  const sent: unknown[] = [];
  /** Requests to the intent judge, and its answer. */
  const judged: Array<{ systemPrompt: string; prompt: string; schema: unknown }> = [];
  const state: { intent: unknown; thread: SlackMessage[] | Error; send?: Error; submit?: Error } = { intent: { intent: 'none' }, thread: [] };
  const turn = (sessionId: string, input: object, admission: RunAdmission): Run => {
    const { prompt, ...request } = input as { prompt: string };
    const { instructions, ...rest } = admission;
    turns.push({ request, admission: { ...rest, ...(instructions ? { required: instructions.required } : {}) } as typeof turns[number]['admission'], prompt, instructions: instructions?.text ?? '' });
    const run: Run = { id: `run-${runs.length + 1}`, sessionId, prompt, status: 'completed', createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, runs.length)).toISOString(), output: '', autoPromptId: admission.autoPromptId };
    runs.push(run); return run;
  };
  const native = {
    list: (id?: string) => structuredClone(id ? runs.filter(run => run.sessionId === id) : runs), followed: (id: string) => structuredClone(followedRun(runs, id)),
    create: async (input: CreateSessionRequest, admission: RunAdmission) => {
      const run = turn(`codex:session-${runs.length + 1}`, input, admission);
      return { run, session: { id: run.sessionId } };
    },
    enqueue: async (sessionId: string, prompt: string, input: object, admission: RunAdmission) => turn(sessionId, { sessionId, prompt, ...input }, admission),
  };
  const autoPrompts = {
    get: (id: string) => structuredClone(jobs.get(id)),
    submit: async (request: AutoPromptRequest, admission: unknown) => {
      if (state.submit) throw state.submit;
      submitted.push({ request, admission });
      const job: AutoPromptJob = { id: request.requestId, provider: request.provider ?? 'codex', prompt: request.prompt, routerModel: '', status: 'queued', createdAt: '', updatedAt: '' };
      jobs.set(job.id, job); return structuredClone(job);
    },
  };
  const model = (async (request: { systemPrompt: string; prompt: string; schema: unknown }) => {
    judged.push({ systemPrompt: request.systemPrompt, prompt: request.prompt, schema: request.schema });
    if (state.intent instanceof Error) throw state.intent;
    return state.intent;
  }) as never;
  const threadNow = () => { if (state.thread instanceof Error) throw state.thread; return structuredClone(state.thread); };
  const common = { stateDir, repository: storage.workflows, effectGate: storage.effectGate, runs: native as never, autoPrompts: autoPrompts as never, refresh: async () => {} };
  let service: SlackService | GitHubCoordinator;
  if (kind === 'slack') {
    const slack = new SlackService({ ...common, followUpEngine: async () => ({ decide: async () => ({ audience: { probabilities: { owner: 0.75 } } }) }) as never }, {
      client: () => ({ auth: async () => ({ teamId: 'T1', userId: 'U1', userName: 'karl' }), thread: async () => threadNow(),
        reply: async (...args: unknown[]) => { if (state.send) throw state.send; sent.push(['reply', ...args]); return { ts: `9.${sent.length}` }; },
        react: async (...args: unknown[]) => { sent.push(['react', ...args]); },
        fileInfo: async () => { throw new SlackApiError('missing_scope'); }, download: async () => { throw new Error('Must not download'); } }),
      socket: () => ({ start() {}, stop() {} }), model });
    await slack.start(); await slack.startRuntimeEffects();
    await slack.mutate('connect', { appToken: 'xapp-test-1234567890', userToken: 'xoxp-test-1234567890' });
    await slack.mutate('rules', { rules: RULES }); await slack.mutate('settings', { language });
    // Ticks happen only when the test asks for one.
    slack.pause(); service = slack;
  } else {
    const github = new GitHubCoordinator({ ...common, language: () => language, model, currentSource: () => ({ kind: 'github' }) as never,
      github: async () => async (path, _etag, send) => {
        if (send) { if (state.send) throw state.send; sent.push([path, send.body]); return { status: path.endsWith('/reviews') ? 200 : 201, body: { id: 9000 + sent.length } }; }
        const [opening, ...comments] = threadNow();
        const page = (body: unknown) => ({ status: 200, body });
        if (/\/pulls\/\d+$/.test(path)) return page({ html_url: 'https://github.com/octo/app/pull/2', head: { label: 'author:cache', sha: 'abc123' }, base: { ref: 'main' }, changed_files: 3, additions: 40, deletions: 2 });
        if (/\/pulls\/\d+\/reviews/.test(path)) return page([{ id: 7, user: { login: 'me' }, state: 'CHANGES_REQUESTED', commit_id: 'old456', body: 'Please add a test' }]);
        if (/\/pulls\/\d+\/comments/.test(path)) return page([{ id: 8, user: { login: 'me' }, path: 'src/a.ts', line: 3, body: 'Rename this' }]);
        if (/\/comments/.test(path)) return page(comments.map(message => ({ id: Number(message.ts), user: { login: message.user }, body: message.text })));
        const [title, ...body] = opening!.text.split('\n\n');
        return page({ title, body: body.join('\n\n'), user: { login: opening!.user } });
      } });
    await github.start(); await github.startRuntimeEffects(); github.pause(); service = github;
  }
  t.after(async () => { service.close(); await rm(stateDir, { recursive: true, force: true }); });
  const automation = service.automation;
  /** The request a conversation begins with, as each channel makes it. */
  const mention = (id: string, text: string, body: string, review?: 'comment' | 'any'): SlackMention => kind === 'slack' ? { id, teamId: 'T1', channel: 'C1', user: 'U2', ts: '1.1', threadTs: '1.0', text }
    : issueMention({ id, triggerId: 'trigger-1', input: { ...(review ? { review: { verdicts: review } } : {}) },
      payload: { ...issueOf({ number: 2, title: text, body, user: { login: 'reporter' }, ...(review ? { pull_request: {} } : {}) }, 'octo/app'), reviewRequested: !!review } } as unknown as TriggerEvent);
  const thread = (text: string, body: string): SlackMessage[] => kind === 'slack'
    ? [{ user: 'U3', ts: '1.0', text: 'The build is red' }, { user: 'U2', ts: '1.1', text, files: [{ id: 'F1', name: 'log.txt', mimetype: 'text/plain', size: 2048 }] }, { user: 'U3', ts: '1.2', text: 'It says slack_tools in Slack (슬랙)' }]
    : [{ user: 'reporter', ts: 'issue', text: `${text}\n\n${body}` }, { user: 'teammate', ts: '5', text: 'It says slack_tools in Slack (슬랙)' }];
  /** A conversation whose first turn is over. */
  const begin = async (id: string, options: { text?: string; body?: string; thread?: SlackMessage[]; rules?: SlackRule[]; approvals?: 'auto' | 'owner'; review?: 'comment' | 'any' } = {}) => {
    const text = options.text ?? 'Please review', body = options.body ?? 'It crashes.';
    if (!(state.thread instanceof Error)) state.thread = options.thread ?? thread(text, body);
    const request = mention(id, text, body, options.review);
    const item = await automation.ingest(request, options.rules ?? RULES, kind === 'github' ? options.approvals ?? 'auto' : undefined);
    await automation.tick();
    const current = () => automation.list().find(value => value.id === item.id)!;
    return { id: item.id, mention: request, current, sessionId: current().sessionId!, chat: (message: string) => service.ownerChat(current().sessionId!, message), tool: (name: string, args: Record<string, unknown>) => service.tool(item.id, name, args) };
  };
  /** The delegated task's work, over: with the given output, or refused before it began. */
  const finish = (requestId: string, outcome: { output: string; error?: string } | { refused: string; routerReason?: string }) => {
    const job = jobs.get(requestId)!;
    if ('refused' in outcome) { Object.assign(job, { status: 'error', error: outcome.refused, ...(outcome.routerReason ? { routerReason: outcome.routerReason } : {}) }); return; }
    const run: Run = { id: `run-${runs.length + 1}`, sessionId: `codex:work-${runs.length + 1}`, prompt: '', status: outcome.error ? 'error' : 'completed', createdAt: '2026-01-01T00:00:00.000Z', output: outcome.output, ...(outcome.error ? { error: outcome.error } : {}), autoPromptId: requestId };
    runs.push(run); Object.assign(job, { status: 'completed', runId: run.id, sessionId: run.sessionId });
  };
  return { kind, stateDir, storage, service, automation, runs, jobs, turns, submitted, sent, judged, state, thread, begin, finish };
}
type Side = Awaited<ReturnType<typeof open>>;
const failure = (work: Promise<unknown>) => work.then(value => { throw new Error(`Did not fail: ${JSON.stringify(value)}`); }, (error: Error) => error.message);

for (const kind of ['slack', 'github'] as const) {
  test(`the ${kind} coordinator's instructions, receipts, results and messages are word for word what they were`, async t => {
    const side = await open(t, kind), { automation, turns, state } = side;
    const golden = new Golden(`${kind}.txt`, side.stateDir);
    const name = (action: string) => `${kind}_${action}`;
    const last = () => turns.at(-1)!;
    const recorded = (title: string) => {
      const { prompt, instructions, ...rest } = last();
      golden.add(`${title}: turn`, rest); golden.add(`${title}: message`, prompt); golden.add(`${title}: instructions`, instructions);
    };

    const first = await side.begin('first');
    const { prompt: started, instructions } = last();
    const chat = await first.chat('무엇을 찾았나요?');
    // What every turn repeats: how to delegate and when to send.
    const guidance = /\[Tower delegation guidance: ([\s\S]*)\]$/.exec(chat.instructions!)![1]!;
    golden.block('delegation and sending guidance', guidance);
    golden.block('language', chat.instructions!.split('\n\n').at(-2)!);
    golden.block('with each owner message', chat.instructions!.split('\n\n').slice(-2).join('\n\n'));
    golden.add('start: turn', { ...turns[0], prompt: undefined, instructions: undefined });
    golden.add('start: message', started); golden.block('start: instructions', instructions);
    golden.add('owner intent judgment', side.judged[0]!.systemPrompt);
    golden.add('owner intent judgment: input', side.judged[0]!.prompt); golden.add('owner intent judgment: schema', side.judged[0]!.schema);

    if (kind === 'github') for (const verdicts of ['any', 'comment'] as const) {
      await side.begin(`review-${verdicts}`, { review: verdicts });
      recorded(`start of a review (${verdicts})`);
    }

    // Tower's receipts for what the owner writes. Each case has a conversation of its own.
    const receipts: Array<[title: string, prepare: (conversation: Awaited<ReturnType<Side['begin']>>) => Promise<unknown>, messages: string[]]> = [
      ['no permission in the message', async () => {}, ['무엇을 찾았나요?']],
      ['told not to send', async () => {}, ['아직 보내지 마세요', '무엇을 찾았나요?']],
      ['told not to send, with a permission pending', item => item.chat('답변 보내주세요'), ['취소', '답변 취소해주세요']],
      ['send now', async () => {}, ['답변 보내주세요']],
      ['send now, after a send that may have arrived', async item => { await item.chat('답변 보내주세요'); state.send = new Error('Connection reset'); await item.tool(name('send'), { requestKey: 's', text: 'On it' }).catch(() => undefined); state.send = undefined; }, ['답변 보내주세요']],
      ['send after work, before any task', async () => {}, ['끝나면 알려주세요']],
      ['send after work, bound to a task', item => item.tool('tower_auto_prompt', { requestKey: 'work', ruleId: 'review', prompt: 'Review octo/app.' }), ['끝나면 알려주세요']],
      ['exact words after work', item => item.tool('tower_auto_prompt', { requestKey: 'work', ruleId: 'review', prompt: 'Review octo/app.' }), ['작업이 완료되면 LGTM이라고 댓글 달아주세요']],
      ['exact words after work, with no task', async () => {}, ['작업이 완료되면 LGTM이라고 댓글 달아주세요']],
      ['a proposal chosen, then approved', async item => { for (const text of ['First', 'Second']) await item.tool(name('reply'), { requestKey: text, text }); }, ['2번', '보내주세요', '무엇을 찾았나요?']],
    ];
    for (const [title, prepare, messages] of receipts) {
      const conversation = await side.begin(title);
      await prepare(conversation);
      for (const message of messages) golden.add(`owner: ${title}: ${message}`, (await conversation.chat(message)).instructions!);
    }
    const unclear = await side.begin('unclear');
    state.intent = new Error('judge unavailable'); golden.add('owner: the judge failed', (await unclear.chat('음, 글쎄요')).instructions!);
    state.intent = { intent: 'cancel' }; golden.add('owner: judged a withdrawal', (await unclear.chat('그건 접어 두죠')).instructions!);
    state.intent = { intent: 'none' };
    const uncertain = await side.begin('uncertain');
    await uncertain.tool(name('reply'), { requestKey: 'p', text: 'Perhaps' });
    state.send = new Error('Connection reset'); golden.add('owner: an approved proposal failed to send', (await uncertain.chat('1번 보내주세요')).instructions!);
    await uncertain.chat('답변 보내주세요');
    golden.add('an uncertain send', await uncertain.tool(name('send'), { requestKey: 's', text: 'Maybe' }).catch((error: Error) => error.message));
    if (kind === 'slack') {
      golden.add('an uncertain send tried again', await uncertain.tool('slack_send', { requestKey: 's', text: 'Maybe' }));
      golden.add('an uncertain send tried again under another key', await failure(uncertain.tool('slack_send', { requestKey: 's2', text: 'Maybe' })));
    }
    golden.add('approving what may have been sent', await failure(automation.approveReply(uncertain.id, 'p', 'Perhaps')));
    await uncertain.tool(name('reply'), { requestKey: 'again', text: 'Perhaps' });
    golden.add('approving the same words again', await failure(automation.approveReply(uncertain.id, 'again', 'Perhaps')));
    state.send = undefined;

    // Results of delegated work.
    const outcomes: Array<[title: string, ruleId: string, owner: string | undefined, outcome: Parameters<Side['finish']>[1]]> = [
      ['a result', 'review', undefined, { output: 'Looks fine in Slack.' }],
      ['a result the owner wants reported', 'review', '끝나면 알려주세요', { output: 'Looks fine.' }],
      ['a result for exact words', 'review', '작업이 완료되면 LGTM이라고 댓글 달아주세요', { output: 'Looks fine.' }],
      ['a result under a rule that reports', 'fix', undefined, { output: '', error: 'It failed' }],
      ['work that never started', 'review', undefined, { refused: 'No project was found.', routerReason: 'Nothing matches slack_tools.' }],
    ];
    for (const [title, ruleId, owner, outcome] of outcomes) {
      const conversation = await side.begin(title);
      const task = await conversation.tool('tower_auto_prompt', { requestKey: 'work', ruleId, prompt: 'Look at octo/app.' }) as { requestId: string };
      if (title === 'a result') { golden.add('delegating', task); golden.add('delegated', side.submitted.at(-1)); }
      if (owner) await conversation.chat(owner);
      side.finish(task.requestId, outcome);
      await automation.tick();
      recorded(title);
      if (title === 'a result') golden.add('task status', await conversation.tool('tower_task_status', { requestKey: 'work' }));
      if (owner) golden.add(`${title}: reported`, await conversation.tool('tower_task_complete', { requestId: task.requestId, runId: side.jobs.get(task.requestId)!.runId, outcome: 'succeeded', evidence: 'The run', text: 'Done' }));
    }

    // Later messages in the thread. Tower brings a GitHub conversation none.
    const followed = await side.begin('followed');
    if (kind === 'slack') {
      const later = (ts: string, text: string, mentioned: boolean) => automation.followUp({ channel: followed.mention.channel, threadTs: followed.mention.threadTs, user: 'U2', ts, text, mentioned });
      assert.equal(await later('8.1', 'Can I merge? slack_tools in Slack', true), true);
      await automation.tick(); recorded('a later message');
      assert.equal(await later('8.2', 'And now?', true), true); assert.equal(await later('8.3', 'Is it done?', false), true);
      await automation.tick(); recorded('later messages');
      golden.add('later messages: record', followed.current().followUps);
    }

    // What the tools answer and refuse.
    const tools = await side.begin('tools');
    golden.add('a proposal', await tools.tool(name('reply'), { requestKey: 'p', text: 'Done' }));
    golden.add('a reaction', await tools.tool(name('react'), { name: 'eyes', action: 'add' }));
    if (kind === 'slack') {
      golden.add('a reply', await tools.tool('slack_send', { requestKey: 'r', text: 'On it <@U2>' }));
      golden.add('a reply repeated', await tools.tool('slack_send', { requestKey: 'r', text: 'On it <@U2>' }));
    }
    golden.add('the thread', await tools.tool(name('thread'), {}));
    const refusals: Array<[string, Record<string, unknown>]> = [
      ['nothing', { requestKey: 'x' }], ['nothing', {}], [name('send'), { text: 'Sneaky' }], [name('send'), {}], [name('reply'), { requestKey: 'x' }], [name('reply'), { requestKey: 'p', text: 'Other' }],
      [name('react'), { name: 'no such', action: 'add' }], [name('react'), { name: 'eyes', action: 'add', ts: '77.7' }], ['tower_task_status', { requestKey: 'none' }],
      ['tower_task_complete', {}], ['tower_task_complete', { requestId: 'none', outcome: 'failed', evidence: 'x' }],
      ['tower_auto_prompt', { requestKey: 'x' }], ['tower_auto_prompt', { requestKey: 'x', prompt: 'Work' }], ['tower_auto_prompt', { requestKey: 'x', prompt: 'Work', ruleId: 'none' }], ['tower_auto_prompt', { requestKey: 'x', prompt: 'Work', ruleId: 'review', provider: 'claude' }],
    ];
    for (const [tool, args] of refusals) golden.add(`refused: ${tool} ${JSON.stringify(args)}`, await failure(tools.tool(tool, args)));
    golden.add('refused: a conversation that is not there', await failure(automation.tool(randomUUID(), name('thread'), {})));
    golden.add('refused: a proposal that is not there', await failure(automation.approveReply(tools.id, 'none', 'none')));
    await tools.chat('아직 보내지 마세요');
    golden.add('refused while told not to send', await failure(tools.tool(name('send'), { requestKey: 'h', text: 'Held' })));
    state.thread = new Error(FOREIGN); golden.add('a failure of the chat app, through a tool', await failure(tools.tool(name('thread'), {})));
    state.submit = new Error(FOREIGN); golden.add('a failure of the router, through a tool', await failure(tools.tool('tower_auto_prompt', { requestKey: 'y', prompt: 'Work', ruleId: 'review' })));
    state.submit = undefined;

    // Conversations that could not begin.
    golden.add('not begun: a failure of the chat app', (await side.begin('unreadable')).current().error!);
    state.thread = []; if (kind === 'slack') { await automation.ingest({ ...tools.mention, id: 'empty' }); await automation.tick(); golden.add('not begun: an empty thread', automation.list().at(-1)!.error!); }
    golden.add('not begun: too long a thread', (await side.begin('long', { text: 'x'.repeat(33_000) })).current().error!);
    golden.add('not begun: too long rules', (await side.begin('rules', { rules: Array.from({ length: 6 }, (_, index) => ({ ...RULES[0]!, id: `r${index}`, instructions: 'y'.repeat(7_900) })) })).current().error!);
    golden.add('not taken: a request without an ID', await failure(automation.ingest({ ...tools.mention, id: '' })));
    golden.add('not taken: rules that are not rules', await failure(automation.ingest({ ...tools.mention, id: 'bad-rules' }, [{} as SlackRule])));

    golden.add('sent to the chat app', side.sent);
    const rows = (await side.storage.workflows.loadRows()).filter(row => row.channel === kind);
    // The saved form is read by other versions: field names, their values and the IDs computed for a request.
    golden.add('saved rows', rows.filter(row => row.kind !== 'workflow' || [first.id, uncertain.id, followed.id, tools.id].includes(row.id)));
    await golden.check();
  });
}

test('an agent is told of reactions and later messages only what its channel does', async t => {
  for (const [kind, tools] of [['slack', SLACK_SESSION_TOOLS], ['github', GITHUB_SESSION_TOOLS]] as const) {
    const side = await open(t, kind);
    const conversation = await side.begin('first');
    const { requestId } = await conversation.tool('tower_auto_prompt', { requestKey: 'work', ruleId: 'review', prompt: 'Look at octo/app.' }) as { requestId: string };
    side.finish(requestId, { output: 'Looks fine.' }); await side.automation.tick();
    const told = [...side.turns.map(turn => turn.instructions), (await conversation.chat('무엇을 찾았나요?')).instructions!];
    assert.equal(told.length, 3);
    const marksLater = 'ts' in tools.find(tool => tool.name === `${kind}_react`)!.inputSchema.properties;
    for (const text of told) assert.equal(/\bts\b/.test(text), marksLater, `${kind}: a reaction on a later message`);
    assert.equal(/Tower brings later messages in this thread/.test(told[0]!), kind === 'slack');
    assert.equal(/Tower does not bring later messages/.test(told[0]!), kind === 'github');
  }
});

test('a GitHub request names people as GitHub does and shows its issue once, as it reads now', async t => {
  const side = await open(t, 'github');
  const asked = async (id: string, options: Parameters<Side['begin']>[1]) => { const { current } = await side.begin(id, options); return side.turns.find(turn => turn.admission.autoPromptId === current().id)?.prompt; };
  const issue = (text: string): SlackMessage => ({ user: 'reporter', ts: 'issue', text }), comment: SlackMessage = { user: 'teammate', ts: '5', text: 'On main too' };
  assert.equal(await asked('alone', { thread: [issue('Please review\n\nIt crashes.')] }), 'GitHub request from @reporter in octo/app:\nPlease review\n\nIt crashes.');
  assert.equal(await asked('grown', { thread: [issue('Please review\n\nIt crashes. Since 1.2.'), comment] }), 'GitHub request from @reporter in octo/app:\nPlease review\n\nIt crashes. Since 1.2.\n\nThread:\n@teammate (5): On main too');
  assert.equal(await asked('edited', { thread: [issue('Never mind\n\nFixed.'), comment] }), 'GitHub request from @reporter in octo/app:\nPlease review\n\nIt crashes.\n\nThread:\n@reporter (issue): Never mind\n\nFixed.\n@teammate (5): On main too', 'what was asked is not lost');
  assert.match(await asked('review', { review: 'any' }) ?? '', /^GitHub request from @reporter in octo\/app:\nPlease review\n\nIt crashes\.\n\nPull request https:[^\n]*\n\nThread:\n@teammate \(5\)/);
  // The event carries a long issue cut short: it is the same issue still, which shown twice would not fit a turn.
  const long = `${'x'.repeat(24_990)}the end.`;
  assert.equal(await asked('long', { body: long, thread: [issue(`Please review\n\n${long}`)] }), `GitHub request from @reporter in octo/app:\nPlease review\n\n${long}`);
  assert.match(await asked('long-edited', { body: long, thread: [issue(`Please review\n\nShort now.`)] }) ?? '', /x… \[cut\]\n\nThread:\n@reporter \(issue\): Please review\n\nShort now\.$/);
  assert.match(await asked('renamed', { thread: [{ ...issue('Please review\n\nIt crashes.'), user: 'reporter-two' }] }) ?? '', /^GitHub request from @reporter-two /);
});

test('the other language, and approvals the owner keeps, change only what they should', async t => {
  const golden = new Golden('variants.txt');
  for (const kind of ['slack', 'github'] as const) {
    const side = await open(t, kind, 'en');
    await side.begin('en', { approvals: 'owner' });
    const [language, rest] = side.turns.at(-1)!.instructions.split('\n\n');
    golden.add(`${kind}: start in English: language`, language);
    golden.add(`${kind}: start in English: approvals`, /[^.]*(?:Auto approval review|the owner’s approvals in Tower)\./.exec(rest!)![0].trim());
    golden.add(`${kind}: turn`, { ...side.turns.at(-1)!.request, cwd: undefined });
  }
  await golden.check();
});

/** Every shape of sentence the owner may use, and what Tower takes it for in each channel before asking a model. */
const SENTENCES = [
  '아직 보내지 마세요', '슬랙에 보내지 마세요', 'Slack에도 답변을 보내지 마', 'slack에 댓글 달지 말아주세요', '깃허브에 댓글 달지 마세요', '깃헙에도 보내지 마세요', 'GitHub에 답변 전송하지 마세요', "don't send it", 'do not send', '예약 답변 취소해줘',
  '1번 보내주세요', '1번 슬랙에 보내줘', '1 Slack에 전송', '1번 깃허브에 보내줘', '1 GitHub에 전송', '답변 1 승인', '2번', 'send reply 1', 'send reply 1 to Slack', 'send reply 1 to GitHub', 'send option 1 to 깃허브', 'send reply 1 to 슬랙',
  '1번으로 이대로 슬랙에 답변 달아주세요', 'First', '보내주세요', '슬랙에 보내주세요', 'Slack에 보내줘', '깃허브에 보내주세요', '깃헙에 보내줘', 'GitHub에 보내주세요', '답변 보내주세요', '이 문구로 슬랙에 보내주시겠어요?', '수정한 내용으로 깃허브에 보내도 됩니다', '슬랙에 보내도 됩니다',
  '끝나면 알려주세요', '작업이 끝나면 그냥 슬랙에 알려주세요', '완료되면 Slack에 알려줘', '완료되면 깃허브에 알려주시면 됩니다', '끝나면 GitHub에 알려줘', '작업이 완료되면 LGTM이라고 댓글 달아주세요',
  'LGTM을 달아주세요', 'LGTM 달아주세요', '슬랙 내용을 요약해서 여기 알려주세요', '슬랙에 보낼 수 있나요?',
];
test('what the owner writes is taken for the same thing in each channel', async t => {
  const golden = new Golden('owner-sentences.txt');
  const found: Record<Kind, string[]> = { slack: [], github: [] };
  for (const kind of ['slack', 'github'] as const) {
    const side = await open(t, kind);
    for (const [index, sentence] of SENTENCES.entries()) {
      const conversation = await side.begin(`sentence-${index}`);
      for (const text of ['First', 'Second']) await conversation.tool(`${kind}_reply`, { requestKey: text, text });
      const asked = side.judged.length, sent = side.sent.length;
      await conversation.chat(sentence);
      const { ownerConditionalReply: consent, ownerReplySelection: selected, repliesHeld } = conversation.current();
      const taken = [side.sent.length > sent && 'sent', selected && `chose ${selected.text}`, consent && `${consent.mode ?? 'exact'} ${consent.requestId} ${consent.status}`, repliesHeld && 'held', side.judged.length > asked && 'asked the judge'].filter(Boolean);
      found[kind].push(taken.join(', ') || 'nothing');
    }
  }
  golden.add('sentence | Slack | GitHub', SENTENCES.map((sentence, index) => `${sentence} | ${found.slack[index]} | ${found.github[index]}`).join('\n'));
  await golden.check();
});

test('the tools each channel offers, over HTTP and over stdio', async () => {
  const golden = new Golden('tools.txt');
  const capabilities = new CapabilityRegistry();
  for (const kind of ['slack', 'github'] as const) {
    const capability = capabilities.issue({ kind: `${kind}-workflow`, workflowId: 'w', runId: 'r', sessionId: 's' });
    const context = { capabilities, run: () => undefined, [`${kind}Tool`]: async () => 'called' };
    const listed = await handleMcpRequest(context, capability, { method: 'tools/list' }) as { tools: Array<{ name: string }> };
    golden.add(kind, listed);
    for (const { name } of listed.tools) assert.equal(await handleMcpRequest(context, capability, { method: 'tools/call', name }), 'called');
    const other = kind === 'slack' ? 'github_reply' : 'slack_reply';
    golden.add(`${kind}: a tool of the other channel`, await failure(handleMcpRequest(context, capability, { method: 'tools/call', name: other })));
    if (kind === 'github') continue;
    let output = '';
    await startSlackMcp('/tmp/fixture', randomUUID(), Readable.from([`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`]), new Writable({ write(chunk, _encoding, done) { output += chunk; done(); } }));
    assert.deepEqual(JSON.parse(output).result.tools, listed.tools, 'the same tools over stdio');
  }
  await golden.check();
});

/** The path before conversations: one judgment, one delegated run, one reply proposal. Rows of it may still be open. */
test('the one-shot path and the tone guide keep their words', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'tower-coordinator-one-shot-'));
  const storage = await externalStorageFixture(t, stateDir);
  const golden = new Golden('slack-one-shot.txt', stateDir);
  const asked: Array<Record<string, unknown>> = [], submitted: unknown[] = [];
  let job: AutoPromptJob | undefined;
  const answers = [{ ruleId: 'review', reason: 'It asks for a review' }, { text: '확인했습니다.' }, { guide: 'Short.' }];
  const service = new SlackService({ stateDir, repository: storage.workflows, effectGate: storage.effectGate, refresh: async () => {},
    runs: { list: () => [], followed: id => job && { id, sessionId: 's', prompt: '', status: 'completed', createdAt: '', output: 'Reviewed' } },
    autoPrompts: { get: () => job, submit: async (request, admission) => { submitted.push({ request, admission }); return job = { id: request.requestId, provider: 'codex', prompt: request.prompt, routerModel: '', status: 'completed', createdAt: '', updatedAt: '', runId: 'run', sessionId: 's' }; } } }, {
    client: () => ({ auth: async () => ({ teamId: 'T1', userId: 'U1' }), thread: async () => [{ user: 'U2', ts: '1.0', text: 'Review PR 5' }], reply: async () => { throw new Error('Must not send'); }, searchOwnMessages: async () => ['네, 확인했습니다'] }),
    model: (async (request: Record<string, unknown>) => { asked.push({ provider: request.provider, model: request.model, systemPrompt: request.systemPrompt, prompt: request.prompt, schema: request.schema }); return answers.shift(); }) as never,
  });
  t.after(async () => { service.close(); await rm(stateDir, { recursive: true, force: true }); });
  await service.start(); await service.startRuntimeEffects();
  await service.mutate('connect', { appToken: 'xapp-test-1234567890', userToken: 'xoxp-test-1234567890' }); await service.mutate('rules', { rules: RULES }); service.pause();
  await service.automation.ingest({ id: 'one-shot', teamId: 'T1', channel: 'C1', user: 'U2', ts: '1.1', threadTs: '1.0', text: '<@U1> review this' });
  await service.automation.tick();
  await service.mutate('tone/collect', {});
  await until(() => service.overview().tone.status !== 'collecting');
  for (const [index, name] of ['rule judgment', 'reply draft', 'tone guide'].entries()) { const { systemPrompt, ...rest } = asked[index]!; golden.add(name, systemPrompt); golden.add(`${name}: request`, rest); }
  golden.add('delegated', submitted); golden.add('outcome', service.overview().events);
  await golden.check();
});

/** Rows other versions wrote, as they are in their databases. */
const saved = (kind: Kind, id: string): Record<string, unknown> => ({
  id, mode: 'conversation', ...(kind === 'github' ? { approvals: 'owner' } : { repliesHeld: 'unclear' }), conversationClaimed: true, createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T01:00:00.000Z', status: 'completed', sessionId: 'codex:s', runId: 'r1', prompt: 'p', reply: 'Done', replyTs: '2.0',
  mention: kind === 'github' ? { id: 'e1', teamId: 'github:trigger-1', channel: 'octo/app', user: 'reporter', ts: '2', threadTs: '2', text: 'Bug', review: { verdicts: 'any' } } : { id: 'e1', teamId: 'T1', channel: 'C1', user: 'U2', ts: '1.1', threadTs: '1.0', text: '<@U1> hi' },
  rules: RULES, thread: [{ user: 'U2', ts: '1.0', text: 'hi', ...(kind === 'slack' ? { files: [{ id: 'F1', name: 'a.txt', mimetype: 'text/plain', size: 3 }] } : {}) }],
  delegatedTasks: [{ requestKey: 'k', requestId: 'q', prompt: 'Work', provider: 'codex', model: 'gpt-6-astra', cwd: '/project', submitted: true, delegatedRunId: 'r2', createdSessionId: 'codex:w', delegatedFinished: true, notificationClaimed: true, notifiedRunId: 'r3' }],
  replies: [{ requestKey: 'a', text: 'Done', status: 'sent', approvedAt: '2026-10-01T00:30:00.000Z', ts: '2.0' }, { requestKey: 'b', text: 'Maybe', status: 'uncertain' }],
  ownerConditionalReply: { mode: 'composed', ruleId: 'fix', requestIds: ['q'], instruction: 'i', requestId: 'q', requestKey: 'rule-auto-x', text: 't', status: 'sent', authorizedAt: '2026-10-01T00:20:00.000Z', evidence: 'e' }, ownerReplySelection: { requestKey: 'a', text: 'Done' },
  reactions: [{ name: 'eyes', action: 'add', at: '2026-10-01T00:10:00.000Z' }],
  ...(kind === 'slack' ? { workingMarks: [{ ts: '1.1', name: 'eyes', state: 'off' }], followUps: [{ ts: '1.5', user: 'U2', text: 'again', mentioned: true, status: 'delivered', receivedAt: '2026-10-01T00:40:00.000Z', runId: 'r4', deliveredAt: '2026-10-01T00:41:00.000Z' }] } : {}),
});
test('a saved conversation is read as it is and written back the same', async t => {
  // The ID a request gets, from its team and event alone: another way of computing it would take every request up again.
  const IDS = { slack: '70f69cec-4eee-5cfc-aac0-544397f9485f', github: '5a85ebce-1552-583d-a09e-70a8d33bdf1d' };
  for (const kind of ['slack', 'github'] as const) {
    const stateDir = await mkdtemp(join(tmpdir(), 'tower-coordinator-row-'));
    t.after(() => rm(stateDir, { recursive: true, force: true }));
    const storage = await externalStorageFixture(t, stateDir);
    const workflow = saved(kind, IDS[kind]);
    const json = canonicalJson(workflow);
    await storage.workflows.update([{ channel: kind, kind: 'workflow', id: IDS[kind], ordinal: 0, json, previous: null }]);
    const source = storage.workflows.source(await storage.workflows.loadRows(), kind);
    assert.deepEqual(source.workflows, [workflow]);
    assert.equal(storage.workflows.row(source.workflows[0]!, kind, 0).json, json);
  }
});
/** Keys in order at every level, as rows are stored. */
const canonicalJson = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1)) : item);
