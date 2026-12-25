import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ElevenLabs } from '../../server/master/elevenlabs.js';
import type { LiveState } from '../../server/tower-tools/live-state.js';
import { MasterRoom } from '../../server/master/room.js';
import { MasterSession } from '../../server/master/session.js';
import { MasterSettingsStore } from '../../server/master/settings.js';
import { TowerClient } from '../../server/tower-tools/tower-client.js';
import { MasterVoice, migrate, type VoiceTiming } from '../../server/master/voice.js';
import { isNoise, READ_CHARS, speakable, VOICE_REST, VOICE_SAMPLE, voiced, voicedParts } from '../../server/master/voice-text.js';
import type { FirstReply } from '../../server/master/first-reply.js';
import type { MasterEntry, MasterSpeak, MasterStreamEvent } from '../../shared/master.js';
import type { ChatMessage, Run, Snapshot } from '../../shared/types.js';
import { until } from '../helpers/until.js';
import '../helpers/skip-fsync.js';
import { audioSink } from '../../server/http/sinks.js';

const TOKEN = 'a'.repeat(64);
const SECRET = 'b'.repeat(64);
const VOICE_KEY = 'el-test-0123456789abcdef';
const TAB = randomUUID();
const digestOf = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 32);
/** The first response's 2.5 s deadline, a tenth as long in the tests that run into it, so they do not wait seconds. */
const shortFirstReplyDeadline = (t: test.TestContext) => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => timeout(ms === 2_500 ? 250 : ms));
};
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** What the fake fast model says first, unless a test says otherwise. */
const FIRST = '요청을 확인해 볼게요.';
/**
 * Short waits for what the tests play out themselves. The waits for the fake ElevenLabs over a real socket stay long: a
 * busy machine must not turn a slow local answer into "no sound in time" (the tests of those deadlines set their own).
 */
const FAST: Partial<VoiceTiming> = { firstChunkMs: 30_000, synthMs: 60_000, playMs: 2_000, resyncMs: 500, waitMs: 500, presenceMs: 60_000, tickMs: 60_000 };

async function listen(server: Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
}
const stop = (server: Server) => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });

/** ElevenLabs as far as the master uses it: tokens, reading aloud (as a stream), voices, and history removal. */
async function fakeElevenLabs() {
  const state = {
    tokens: 0, speeches: [] as Array<{ request: 'speech' | 'dialogue'; query: string; voice: string; text: string; body: Record<string, unknown>; key?: string }>, deletes: [] as string[], keys: [] as string[],
    mode: 'ok' as 'ok' | 'cut' | 'error', fail: (_text: string) => false, silent: (_text: string) => false, lagMs: 0, chunks: [Buffer.from('ID3-first-'), Buffer.from('second-part')], gapMs: 20, completed: [] as number[],
  };
  const server = createServer(async (req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    state.keys.push(String(req.headers['xi-api-key']));
    const url = new URL(req.url!, 'http://x');
    if (req.method === 'POST' && url.pathname === '/v1/single-use-token/realtime_scribe') { res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ token: `sutkn_${++state.tokens}` })); return; }
    if (req.method === 'GET' && url.pathname === '/v2/voices') { res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ voices: [{ voice_id: 'cgSgspJ2msm6clMCkdW9', name: 'Jessica', category: 'premade' }, { voice_id: 'bad id', name: 'x' }], has_more: false })); return; }
    if (req.method === 'DELETE' && url.pathname.startsWith('/v1/history/')) { state.deletes.push(url.pathname.slice('/v1/history/'.length)); res.writeHead(200).end(); return; }
    // Text to Speech names the voice in the path; Text to Dialogue in its one line.
    const speech = /^\/v1\/text-to-speech\/([^/]+)\/stream$/.exec(url.pathname);
    const dialogue = url.pathname === '/v1/text-to-dialogue/stream';
    if (req.method === 'POST' && (speech || dialogue)) {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      const line = dialogue ? (body.inputs as Array<{ text: string; voice_id: string }>)[0] : undefined;
      state.speeches.push({ request: dialogue ? 'dialogue' : 'speech', query: url.search, voice: line?.voice_id ?? speech![1], text: String(line?.text ?? body.text), body, key: req.headers['xi-api-key'] as string });
      if (state.mode === 'error' || state.fail(state.speeches.at(-1)!.text)) { res.writeHead(500).end('no'); return; }
      const speechNumber = state.speeches.length;
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'history-item-id': `h${speechNumber}` });
      if (state.silent(state.speeches.at(-1)!.text)) { res.end(); return; }
      if (state.lagMs) await sleep(state.lagMs);
      res.write(state.chunks[0]);
      // A long gap ends early when the client goes away, so no fixture timer outlives its test.
      await new Promise<void>(resolve => { const timer = setTimeout(resolve, state.gapMs); res.once('close', () => { clearTimeout(timer); resolve(); }); });
      if (state.mode === 'cut') { res.destroy(); return; }
      res.end(state.chunks[1]);
      state.completed.push(speechNumber);
      return;
    }
    res.writeHead(404).end();
  });
  const port = await listen(server);
  return Object.assign(state, { base: `http://127.0.0.1:${port}`, close: () => stop(server) });
}

/** What the master session answers, in order: text, or a function of the request. Nothing leaves a turn running. */
type Step = string | ((prompt: string) => string | undefined) | undefined;
const MASTER = 'claude:master';

interface Options { steps?: Step[]; settings?: Record<string, unknown>; prepare?: (dir: string, room: MasterRoom) => void | Promise<void>; timing?: Partial<VoiceTiming>; voiceKey?: boolean }

/**
 * The master session and its voice in one folder: a fake Tower where a message to the master session becomes a run,
 * answered from the script, and a fake ElevenLabs.
 */
async function harness(t: test.TestContext, options: Options = {}) {
  const cleanup: Array<() => unknown> = [];
  const dir = await mkdtemp(join(tmpdir(), 'tower-master-voice7-'));
  t.after(async () => { for (const step of cleanup.reverse()) await step(); await rm(dir, { recursive: true, force: true }); });
  const labs = await fakeElevenLabs();
  cleanup.push(() => labs.close());
  const seen: Array<{ method: string; path: string }> = [];
  const runs: Run[] = [];
  const histories = new Map<string, { updatedAt: string; messages: ChatMessage[] }>();
  const steps = [...(options.steps ?? [])];
  const prompts: string[] = [];
  let clock = Date.now();
  const tick = () => new Date(clock += 1000).toISOString();
  const history = (id: string) => { let known = histories.get(id); if (!known) histories.set(id, known = { updatedAt: tick(), messages: [] }); return known; };
  const answer = (run: Run, text: string | undefined) => {
    if (text === undefined) return;
    const kept = history(run.sessionId);
    kept.messages.push({ id: randomUUID(), role: 'user', text: run.prompt, timestamp: tick() }, { id: randomUUID(), role: 'assistant', text, timestamp: tick() });
    run.status = 'completed'; run.finishedAt = tick(); kept.updatedAt = tick();
  };
  const tower = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    seen.push({ method: req.method!, path: req.url! });
    const url = new URL(req.url!, 'http://x');
    const message = /^\/api\/sessions\/([^/]+)\/messages$/.exec(url.pathname);
    if (req.method === 'POST' && message) {
      const prompt = String((JSON.parse(Buffer.concat(chunks).toString('utf8')) as { prompt?: string }).prompt);
      prompts.push(prompt);
      const run: Run = { id: `r${runs.length + 1}`, sessionId: decodeURIComponent(message[1]), prompt, status: 'running', createdAt: tick(), output: '' };
      runs.push(run);
      res.writeHead(202, { 'Content-Type': 'application/json' }).end(JSON.stringify({ run }));
      const step = steps.shift();
      setTimeout(() => answer(run, typeof step === 'function' ? step(prompt) : step), 20);
      return;
    }
    const detail = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'GET' && detail) {
      const id = decodeURIComponent(detail[1]);
      const kept = history(id);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ session: { id, updatedAt: kept.updatedAt }, messages: kept.messages, hasMore: false }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
  });
  const towerPort = await listen(tower);
  cleanup.push(() => stop(tower));
  const settings = new MasterSettingsStore(dir);
  await settings.start();
  if (options.voiceKey !== false || options.settings) await settings.update({ ...(options.voiceKey === false ? {} : { voiceKey: VOICE_KEY }), ...options.settings });
  await settings.bind({ sessionId: MASTER, provider: 'claude', startedAt: new Date().toISOString() });
  const room = new MasterRoom(dir);
  await room.start();
  await options.prepare?.(dir, room);
  const client = new TowerClient(2_000);
  client.setCredentials({ port: towerPort, token: TOKEN, callerSecret: SECRET });
  const snapshot = (): Snapshot => ({ sessions: [], runs, autoPrompts: [], providers: [], scanning: false, hostname: 'here', version: 't', updatedAt: '' });
  const live = { fresh: async () => snapshot(), snapshot, node: () => undefined } as unknown as LiveState;
  const session = new MasterSession({ stateDir: dir, dataDir: dir, settings, tower: client, live, room, followMs: 30 });
  const elevenLabs = new ElevenLabs({ key: () => settings.voiceKey(), apiBase: labs.base, sttBase: labs.base.replace('http', 'ws'), historyDelaysMs: [10] });
  /** The fast model writing first replies, faked: what it was asked, and whether a process would wait. */
  const firsts = {
    asked: [] as string[], waiting: false, delayMs: 0,
    reply: (_text: string): FirstReply => ({ text: FIRST, warm: true }),
  };
  const firstReply = {
    prepare: () => { firsts.waiting = true; },
    close: () => { firsts.waiting = false; },
    make: async (text: string, signal: AbortSignal): Promise<FirstReply> => {
      firsts.asked.push(text);
      if (firsts.delayMs) await new Promise<void>(resolve => { const timer = setTimeout(resolve, firsts.delayMs); signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true }); });
      return signal.aborted ? { skipped: 'failed', warm: true } : firsts.reply(text);
    },
  };
  const voice = new MasterVoice({ dataDir: dir, settings, room, elevenLabs, firstReply, timing: { ...FAST, ...options.timing },
    hooks: { hide: text => text, connectedSince: () => client.connectedSince(), send: input => session.spoken({ text: input.text, key: input.voice.key, voiceSession: input.voice.session ?? '' }) } });
  session.setVoice(voice);
  await voice.start();
  await session.start();
  cleanup.push(async () => { await voice.close(); await session.close(); await room.flush(); });
  const events: MasterStreamEvent[] = [];
  room.subscribe(event => events.push(event));
  const says = () => events.flatMap(event => event.type === 'say' ? [event.say] : []);
  const speakOf = (id: string): MasterSpeak | undefined => { const data = room.get(id)?.data; return data && (data.kind === 'master' || data.kind === 'event' || data.kind === 'error') ? data.speak : undefined; };
  /** Work the master handed out ends: Tower reports it to the master session, whose answer is the next step. */
  const queueEvent = async (title: string) => {
    const id = `d${runs.length + 1}`;
    const run: Run = { id, sessionId: `claude:work-${id}`, prompt: title, status: 'running', createdAt: tick(), output: '' };
    runs.push(run);
    await session.started({ method: 'POST', path: '/api/sessions', route: '/api/sessions', local: '/api/sessions', write: true }, { prompt: title }, { session: { id: run.sessionId }, run: { id } });
    answer(run, `${title}: done`);
  };
  return { dir, labs, room, session, voice, client, towerPort, seen, events, says, speakOf, queueEvent, settings, prompts, runs, history, tick, firsts };
}
type Harness = Awaited<ReturnType<typeof harness>>;
const masterEntry = (h: Harness, pattern: RegExp) => until(() => h.room.recent(200).find((entry): entry is MasterEntry => (entry.data.kind === 'master' || entry.data.kind === 'event') && pattern.test(entry.data.text)));
const on = (h: Harness, tab = TAB) => h.voice.voiceOn({ tabId: tab, local: true }).session;
const request = (h: Harness, session: string, text: string) => h.voice.voiceRequest({ session, clientMessageId: randomUUID(), text, local: true });
/** A page that plays every answer and report it is given through to the end. */
const autoPlay = (h: Harness, session: string) => h.room.subscribe(event => {
  if (event.type === 'say' && (event.say.kind === 'answer' || event.say.kind === 'report')) setTimeout(() => h.voice.voicePlayed({ session, id: event.say.id, result: 'played' }), 10);
});

/** Reads a GET as the page would, through an HTTP server that hands the request to the voice. */
async function audioServer(t: test.TestContext, voice: MasterVoice) {
  const server = createServer((req, res) => { void voice.serveAudio(req.url!.slice(1), audioSink(res)); });
  const port = await listen(server);
  t.after(() => stop(server));
  const fetchAudio = (id: string) => new Promise<{ status: number; body: Buffer; complete: boolean; length?: string }>(resolve => {
    const chunks: Buffer[] = [];
    httpRequest({ host: '127.0.0.1', port, path: `/${id}` }, res => {
      res.on('data', chunk => chunks.push(chunk as Buffer));
      res.on('end', () => resolve({ status: res.statusCode!, body: Buffer.concat(chunks), complete: res.complete, length: res.headers['content-length'] }));
      res.on('error', () => resolve({ status: res.statusCode!, body: Buffer.concat(chunks), complete: false }));
      res.on('aborted', () => resolve({ status: res.statusCode!, body: Buffer.concat(chunks), complete: false }));
    }).on('error', () => resolve({ status: 0, body: Buffer.concat(chunks), complete: false })).end();
  });
  return { port, fetchAudio };
}

test('voice is one session at a time: a new one ends the one before, whose page is refused from then on and cannot take it back', async t => {
  const h = await harness(t);
  assert.throws(() => h.voice.voiceOn({ tabId: 'not-a-uuid', local: true }), { kind: 'invalid' });
  const first = on(h);
  assert.equal(h.voice.status().session, digestOf(first));
  assert.equal(h.voice.voicePresence({ session: first, listening: true }), true);
  const second = on(h, randomUUID());
  assert.equal(h.voice.status().session, digestOf(second));
  assert.equal(h.voice.voicePresence({ session: first, listening: true }), false, 'presence never takes voice back');
  assert.deepEqual(await request(h, first, '지금 뭐 돌아가?'), { stale: true });
  await assert.rejects(h.voice.voiceToken({ session: first }), { kind: 'conflict' });
  assert.equal(h.voice.voiceActivity({ session: first, speaking: true }), false);
  assert.equal(h.voice.voiceOff({ session: first }), false);
  assert.equal(h.voice.voiceOff({ session: second }), true);
  assert.equal(h.voice.status().session, undefined);
  const saved = await readFile(join(h.dir, 'voice.json'), 'utf8');
  assert.ok(!saved.includes(first) && !saved.includes(second) && !saved.includes(TAB), 'session and tab ids stay in memory');
});

test('voice needs an ElevenLabs key; tokens come from it, each reserving an utterance until settled once, from any session', async t => {
  const h = await harness(t, { voiceKey: false });
  assert.throws(() => on(h), { kind: 'conflict' });
  await h.settings.update({ voiceKey: VOICE_KEY });
  const session = on(h);
  const first = await h.voice.voiceToken({ session });
  assert.match(first.url, /\/v1\/speech-to-text\/realtime\?model_id=scribe_v2_realtime&language_code=kor&audio_format=pcm_16000&token=sutkn_1$/);
  assert.equal(h.labs.keys.at(-1), VOICE_KEY, 'the key stays on the host; the page gets a single-use token');
  assert.ok(!first.url.includes(VOICE_KEY));
  const reserved = h.voice.status().today.dollars;
  assert.ok(reserved > 0, 'a token holds a whole utterance');
  await h.voice.voiceToken({ session });
  await assert.rejects(h.voice.voiceToken({ session }), { kind: 'conflict' }, 'at most two unsettled a session');
  // Voice moves to another tab: the first page's utterance is still settled.
  const other = on(h, randomUUID());
  assert.equal(await h.voice.voiceUsage({ tokenId: first.tokenId, seconds: 6 }), true);
  assert.equal(await h.voice.voiceUsage({ tokenId: first.tokenId, seconds: 6 }), false, 'once');
  assert.equal(h.voice.status().today.sttSeconds, 6);
  await h.voice.voiceToken({ session: other });
  // A token never settled counts as a whole utterance once it can no longer be used, on the day it runs out.
  // Test-only access to the private records owner (C8): the same file object and the owner's own expiry sweep.
  const usage = (h.voice as unknown as { usage: { file: { tokens: Array<{ issuedAt: number }> }; settleExpired(now: number): void } }).usage;
  const file = usage.file;
  for (const token of file.tokens) token.issuedAt -= 17 * 60_000;
  usage.settleExpired(Date.now());
  assert.equal(h.voice.status().today.sttSeconds, 6 + 180 * 2);
  assert.equal(file.tokens.length, 0);
});

test('a daily limit holds every unsettled token and every reading before it starts, so it is never passed', async t => {
  const long = `오늘 끝난 일은 세 가지입니다. ${'첫째는 배포 준비, 둘째는 테스트 정리, 셋째는 문서 수정입니다. '.repeat(4)}남은 일은 없습니다. 더 알고 싶으시면 말씀해 주세요.`;
  const h = await harness(t, { settings: { voice: { dailyDollars: 0.03 } }, steps: [long] });
  const session = on(h);
  const token = await h.voice.voiceToken({ session });
  // Three minutes held (about $0.0195): a second would pass the limit.
  await assert.rejects(h.voice.voiceToken({ session }), { kind: 'conflict' });
  await h.voice.voiceUsage({ tokenId: token.tokenId, seconds: 2 });
  await h.voice.voiceToken({ session });
  assert.equal(h.voice.status().limited, false);
  // The short reply fits; an answer whose reading would pass the limit is not made, and says so.
  const answer = await request(h, session, '오늘 한 일 알려줘');
  assert.ok(answer.ack);
  const entry = await masterEntry(h, /세 가지입니다/);
  await until(() => h.speakOf(entry.id)?.state === 'unspoken');
  assert.equal(h.labs.speeches.filter(item => item.text.includes('세 가지입니다')).length, 0);
  assert.ok(h.voice.status().today.dollars <= 0.03);
});

test('what the owner said is a request like a typed one, answered first with a reply a fast model wrote from it, never kept', async t => {
  const h = await harness(t, { steps: ['작업 두 개입니다.\n\n- a\n- b', '두 번째 답'] });
  const session = on(h);
  assert.equal(h.firsts.waiting, true, 'a writer waits while voice is on');
  assert.deepEqual(await request(h, session, '감사합니다.'), { ignored: true }, 'known phantom transcripts are noise');
  assert.deepEqual(await request(h, session, '(음악)'), { ignored: true });
  assert.deepEqual(h.firsts.asked, [], 'noise asks nothing');
  const first = await request(h, session, '지금 작업 중인 세션 알려줘');
  assert.deepEqual(h.firsts.asked, ['지금 작업 중인 세션 알려줘']);
  assert.equal(first.ack?.text, FIRST);
  assert.equal(first.ack?.kind, 'ack');
  assert.match(first.ack!.audio, /^\/api\/master\/voice\/audio\/[0-9a-f-]{36}$/, 'made for this request, not a recording');
  assert.equal(first.ack!.session, digestOf(session));
  assert.equal(h.labs.speeches[0].text, FIRST, 'no tone tag on Eleven v4 Turbo');
  // The default, Eleven v4 Turbo, is read through Text to Dialogue: one line in the chosen voice, nothing more.
  assert.equal(h.labs.speeches[0].request, 'dialogue');
  assert.deepEqual(h.labs.speeches[0].body, { inputs: [{ text: FIRST, voice_id: 'cgSgspJ2msm6clMCkdW9' }], model_id: 'eleven_v4_turbo', language_code: 'ko' });
  assert.equal(h.labs.speeches[0].query, '?output_format=mp3_44100_128&enable_logging=false');
  const owner = h.room.recent(20).find(entry => entry.data.kind === 'owner');
  assert.deepEqual(owner?.data, { kind: 'owner', text: '지금 작업 중인 세션 알려줘', voice: true });
  // It goes to the master session marked as said aloud, so the master answers it to be heard.
  assert.equal(h.prompts[0], '[voice] 지금 작업 중인 세션 알려줘');
  await masterEntry(h, /두 개입니다/);
  assert.ok(!h.room.recent(50).some(entry => JSON.stringify(entry.data).includes(FIRST)), 'the first reply is not part of the conversation');
  assert.deepEqual(await readdir(join(h.dir, 'voice-clips')).catch(() => []), [], 'nothing recorded');
  // Test-only access to the private records owner (C8): the same caught write tail the facade's `writes` was.
  await (h.voice as unknown as { usage: { flush(): Promise<void> } }).usage.flush();
  const days = (JSON.parse(await readFile(join(h.dir, 'voice.json'), 'utf8')) as { days: Record<string, { firstReplies?: number }> }).days;
  assert.ok(Object.values(days).some(day => day.firstReplies === 1), 'the model call is counted');
  assert.equal(isNoise('네 알겠어요'), false);
  h.voice.voiceOff({ session });
  assert.equal(h.firsts.waiting, false, 'nothing waits once voice is off');
});

test('short replies recorded by an earlier version are removed when the voice starts', async t => {
  const h = await harness(t, { steps: [], prepare: async dir => { await mkdir(join(dir, 'voice-clips'), { recursive: true }); await writeFile(join(dir, 'voice-clips', `${'a'.repeat(64)}.mp3`), 'old'); } });
  assert.deepEqual(await readdir(join(h.dir, 'voice-clips')).catch(() => 'gone'), 'gone');
});

test('no first reply is said when the model says nothing, it comes too late, it names a card, or voice moved; the request goes all the same', async t => {
  const h = await harness(t, { steps: ['하나', '둘', '셋', '넷'] });
  shortFirstReplyDeadline(t);
  const session = on(h);
  h.firsts.reply = () => ({ skipped: 'model', warm: true });
  assert.deepEqual(await request(h, session, '안녕'), {});
  h.firsts.reply = () => ({ text: FIRST, warm: true });
  // The first reply would take 30 s; the request is answered at the (shortened) deadline, far sooner on any machine.
  h.firsts.delayMs = 30_000;
  const started = Date.now();
  assert.deepEqual(await request(h, session, '배포 상태 봐줘'), {});
  assert.ok(Date.now() - started < 10_000, 'given up on at its deadline');
  h.firsts.delayMs = 0;
  (h.voice as unknown as { options: { hooks: { hide(text: string): string } } }).options.hooks.hide = text => text.replace('확인', '■');
  assert.deepEqual(await request(h, session, '세션 확인해줘'), {});
  (h.voice as unknown as { options: { hooks: { hide(text: string): string } } }).options.hooks.hide = text => text;
  h.firsts.delayMs = 200;
  const moved = request(h, session, '다른 거 봐줘');
  await sleep(50);
  on(h, randomUUID());
  assert.deepEqual(await moved, {});
  assert.equal(h.prompts.length, 4, 'every request reached the master');
  assert.equal(h.labs.speeches.filter(item => item.text.includes(FIRST)).length, 0, 'none was read');
});

test('a spoken request that runs long says nothing more on its own: no recorded "still working"', async t => {
  const h = await harness(t, { steps: [() => undefined] });
  const session = on(h);
  await request(h, session, '오래 걸리는 일 해줘');
  (h.session as unknown as { file: { followed: Array<{ createdAt: string }> } }).file.followed.forEach(item => { item.createdAt = new Date(Date.now() - 60_000).toISOString(); });
  await sleep(200);
  assert.deepEqual(h.says().filter(say => say.kind === 'working'), []);
});

test('a voice is heard before it is chosen: a Korean sample read in that voice and the model\'s tone, made once, paid for, and served from disk', async t => {
  const h = await harness(t, { steps: [] });
  const { fetchAudio } = await audioServer(t, h.voice);
  const OTHER = 'bv62BmVlrpG0pQegOpuN';
  await assert.rejects(h.voice.voicePreview({ voiceId: 'bad id' }), { kind: 'invalid' });
  const first = await h.voice.voicePreview({ voiceId: OTHER });
  assert.match(first.audio, /^\/api\/master\/voice\/audio\/preview-[a-f0-9]{64}$/);
  assert.equal(h.labs.speeches.length, 1);
  assert.equal(h.labs.speeches[0].voice, OTHER, 'read in the voice asked about, not the one chosen');
  assert.deepEqual(h.labs.speeches[0].body, { inputs: [{ text: VOICE_SAMPLE, voice_id: OTHER }], model_id: 'eleven_v4_turbo', language_code: 'ko' });
  assert.equal(h.settings.current().voice.voiceId, 'cgSgspJ2msm6clMCkdW9', 'hearing a voice does not choose it');
  assert.ok(h.voice.status().today.ttsChars >= VOICE_SAMPLE.length);
  const heard = await fetchAudio(first.audio.split('/').at(-1)!);
  assert.equal(heard.status, 200);
  assert.equal(heard.body.toString(), 'ID3-first-second-part');
  // Asked twice at once, and again later: made once.
  const [again, twice] = await Promise.all([h.voice.voicePreview({ voiceId: OTHER }), h.voice.voicePreview({ voiceId: OTHER })]);
  assert.equal(again.audio, first.audio);
  assert.equal(twice.audio, first.audio);
  assert.equal(h.labs.speeches.length, 1);
  // Another model reads it differently: a new sample.
  await h.settings.update({ voice: { model: 'eleven_flash_v2_5' } });
  const flash = await h.voice.voicePreview({ voiceId: OTHER });
  assert.notEqual(flash.audio, first.audio);
  assert.equal(h.labs.speeches[1].text, VOICE_SAMPLE, 'no tag for a model that would read it out');
  // Models before v4 are asked through Text to Speech as they always were.
  assert.equal(h.labs.speeches[1].request, 'speech');
  assert.equal(h.labs.speeches[1].voice, OTHER);
  assert.deepEqual(h.labs.speeches[1].body, { text: VOICE_SAMPLE, model_id: 'eleven_flash_v2_5', language_code: 'ko' });
  assert.equal(h.labs.speeches[1].query, '?output_format=mp3_44100_128&enable_logging=false');
  await h.settings.update({ voice: { model: 'eleven_v3_conversational' } });
  await h.voice.voicePreview({ voiceId: OTHER });
  assert.equal(h.labs.speeches[2].request, 'speech');
  assert.deepEqual(h.labs.speeches[2].body, { text: `[cheerfully] ${VOICE_SAMPLE}`, model_id: 'eleven_v3_conversational', language_code: 'ko' });
  // Samples are kept apart from the recorded replies.
  assert.deepEqual(await readdir(join(h.dir, 'voice-clips')).catch(() => []), []);
  assert.equal((await readdir(join(h.dir, 'voice-previews'))).length, 3);
  h.labs.mode = 'error';
  await assert.rejects(h.voice.voicePreview({ voiceId: 'cgSgspJ2msm6clMCkdW9' }), { kind: 'upstream' });
  assert.equal((await fetchAudio(`preview-${'0'.repeat(64)}`)).status, 404);
});

test('a voice heard and then chosen is the one Eleven v4 Turbo reads answers in', async t => {
  const h = await harness(t, { steps: ['고른 목소리로 읽습니다.'] });
  const OTHER = 'bv62BmVlrpG0pQegOpuN';
  await h.voice.voicePreview({ voiceId: OTHER });
  await h.settings.update({ voice: { voiceId: OTHER } });
  const session = on(h);
  const first = await request(h, session, '목소리 바꿨어');
  assert.equal(first.ack?.text, FIRST);
  await until(() => h.labs.speeches.find(item => item.text.includes('고른 목소리로')));
  assert.deepEqual(h.labs.speeches.map(item => [item.request, item.voice, item.text]), [
    ['dialogue', OTHER, VOICE_SAMPLE], ['dialogue', OTHER, FIRST], ['dialogue', OTHER, '고른 목소리로 읽습니다.'],
  ], 'sample, first reply and answer, each in the chosen voice');
});

test('voices are listed and heard with only a key, before the master session starts; without a key neither is', async t => {
  const h = await harness(t, { steps: [], voiceKey: false });
  await assert.rejects(h.voice.voiceVoices(), { kind: 'conflict' });
  await assert.rejects(h.voice.voicePreview({ voiceId: 'cgSgspJ2msm6clMCkdW9' }), { kind: 'conflict' });
  await h.settings.update({ voiceKey: VOICE_KEY });
  await h.settings.bind(undefined);
  assert.deepEqual(await h.voice.voiceVoices(), [{ id: 'cgSgspJ2msm6clMCkdW9', name: 'Jessica', category: 'premade' }]);
  assert.match((await h.voice.voicePreview({ voiceId: 'cgSgspJ2msm6clMCkdW9' })).audio, /preview-/);
});

test('the web asks whether a session is the voice session now before judging a pause for it', async t => {
  const h = await harness(t, { steps: [] });
  const session = on(h);
  assert.equal(h.voice.voiceKnown({ session }), true);
  assert.equal(h.voice.voiceKnown({ session: 'not-this-one' }), false);
});

test('an answer to a spoken request is read aloud where voice is on and marked played; with nobody to hear it, it is marked so', async t => {
  let later = '';
  const h: Harness = await harness(t, { steps: ['작업 두 개입니다.\n\n자세한 목록은 화면에.', '보고 A 끝.', '보고 C 끝.', '보고 B 끝.',
    () => { h.voice.voiceOff({ session: later }); return '답 D.'; }] });
  const session = on(h);
  await request(h, session, '최근 작업 알려줘');
  const answer = await masterEntry(h, /두 개입니다/);
  const reading = await until(() => h.says().find(item => item.kind === 'answer'));
  assert.equal(reading.text, '작업 두 개입니다. 자세한 목록은 화면에.', 'the whole answer, not only its first paragraph');
  assert.ok(h.labs.speeches.some(item => item.text === '작업 두 개입니다. 자세한 목록은 화면에.'), 'Eleven v4 Turbo is read without a tone tag');
  assert.equal(h.speakOf(answer.id)?.state, 'playing');
  assert.equal(h.voice.voicePlayed({ session, id: reading.id, result: 'played' }), true);
  await until(() => h.speakOf(answer.id)?.state === 'played');
  // A report of finished work is read when reports are read.
  await h.queueEvent('A ended');
  const report = await masterEntry(h, /보고 A/);
  const reportSay = await until(() => h.says().find(item => item.kind === 'report'));
  h.voice.voicePlayed({ session, id: reportSay.id, result: 'played' });
  await until(() => h.speakOf(report.id)?.state === 'played');
  // Voice on and the master's conversation closed (a page from before 1.67 still says so): still read aloud.
  assert.equal(h.voice.voicePresence({ session, listening: true, panelOpen: false } as { session: string; listening: boolean }), true);
  await h.queueEvent('C ended');
  const closed = await masterEntry(h, /보고 C/);
  const closedSay = await until(() => h.says().find(item => item.kind === 'report' && /보고 C/.test(item.text)));
  h.voice.voicePlayed({ session, id: closedSay.id, result: 'played' });
  await until(() => h.speakOf(closed.id)?.state === 'played');
  // Voice turned off: the report is only in the master's conversation.
  h.voice.voiceOff({ session });
  await h.queueEvent('B ended');
  await until(() => h.runs.find(run => run.prompt.includes('B ended') && run.prompt.startsWith('[Tower report]'))?.status === 'completed' || undefined);
  await sleep(150);
  assert.equal(h.room.recent(200).some(entry => entry.data.kind === 'event' && /보고 B/.test(entry.data.text)), false);
  // Reports reach the master session as Tower's messages, with the work's own answer.
  assert.match(h.prompts.find(prompt => prompt.includes('A ended'))!, /^\[Tower report\] Work you handed out ended \(report [0-9a-f]{8}\):\n- "A ended" — completed \(session claude:work-d\d+\)\n  Its answer:\n    A ended: done/);
  // A spoken request answered after voice went off is marked as not said aloud.
  later = on(h, randomUUID());
  await request(h, later, '마지막 질문');
  const late = await masterEntry(h, /답 D/);
  assert.equal(h.speakOf(late.id)?.state, 'unspoken');
  await until(() => h.labs.deletes.length >= 2);
  assert.ok(h.labs.deletes.every(id => /^h\d+$/.test(id)), 'what ElevenLabs kept of a reading is removed');
  assert.ok(h.labs.speeches.every(item => item.request === 'dialogue'), 'read through Text to Dialogue, history and all');
});

test('finite audio has exact length; partial synthesis stays unpublished and a page gone leaves nothing waiting', async t => {
  const h = await harness(t, { steps: ['답 하나.', '답 둘.', '답 셋.'], timing: { waitMs: 10_000 } });
  const { fetchAudio, port: audioPort } = await audioServer(t, h.voice);
  const session = on(h);
  h.labs.gapMs = 50;
  await request(h, session, '하나');
  const first = await until(() => h.says().find(item => item.kind === 'answer'));
  const id = first.audio.split('/').at(-1)!;
  const whole = await fetchAudio(id);
  assert.equal(whole.status, 200);
  assert.equal(whole.body.toString(), 'ID3-first-second-part');
  assert.ok(whole.complete);
  h.voice.voicePlayed({ session, id: first.id, result: 'played' });
  assert.equal(Number(whole.length), whole.body.length, 'completed file has its exact length');
  // A partial synthesis is never published as a playable finite file.
  h.labs.mode = 'cut';
  await request(h, session, '두 번째');
  const failed = await masterEntry(h, /답 둘/);
  await until(() => h.speakOf(failed.id)?.state === 'unspoken');
  assert.equal(h.speakOf(failed.id)?.reason, 'audio');
  assert.equal(h.says().filter(item => item.kind === 'answer').length, 1);
  // A slow page that stops reading and then goes away leaves nothing waiting.
  h.labs.mode = 'ok';
  h.labs.chunks = [Buffer.alloc(900_000, 1), Buffer.alloc(900_000, 2)];
  await request(h, session, '세 번째');
  const third = await until(() => h.says().filter(item => item.kind === 'answer')[1]);
  const thirdId = third.audio.split('/').at(-1)!;
  await new Promise<void>(resolve => {
    const req = httpRequest({ host: '127.0.0.1', port: (audioPort), path: `/${thirdId}` }, res => { res.pause(); setTimeout(() => { req.destroy(); resolve(); }, 100); });
    req.end();
  });
  await until(() => h.voice.listeners(thirdId) === 0, 3_000);
  assert.equal((await fetchAudio(randomUUID())).status, 404);
  assert.equal((await fetchAudio(`clip-${'0'.repeat(64)}`)).status, 404);
});

/** An mp3 as ElevenLabs sends it: an ID3 tag of `size` bytes after its header, then frames. */
/** What was sent to speech for answers, the short replies left out. */
const readings = (h: Harness) => h.labs.speeches.map(item => item.text).filter(text => !text.endsWith(FIRST));
const mp3 = (frames: string, size = 35) => Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, size]), Buffer.alloc(size, 0x54), Buffer.from(frames)]);

/** Read each completed file and ACK it; synthesis must not advance while its ACK is pending. */
async function playFiniteAnswer(h: Harness, session: string, entry: string, fetchAudio: Awaited<ReturnType<typeof audioServer>>['fetchAudio'], offset = 0) {
  const played: ReturnType<Harness['says']> = [];
  let cursor = offset;
  for (let guard = 0; guard < 100; guard++) {
    const next = await until(() => {
      const say = h.says().slice(cursor).find(item => item.kind === 'answer');
      if (say) return { say };
      const state = h.speakOf(entry)?.state;
      return state === 'played' || state === 'unspoken' ? { state } : undefined;
    });
    if (!('say' in next)) return played;
    const say = next.say!;
    cursor = h.says().indexOf(say) + 1;
    const audio = await fetchAudio(say.audio.split('/').at(-1)!);
    assert.ok(audio.complete, 'each published file ends cleanly');
    assert.equal(Number(audio.length), audio.body.length, 'each file has exact Content-Length');
    assert.ok(audio.body.subarray(0, 3).equals(Buffer.from('ID3')), 'each finite MP3 retains its own tag');
    assert.equal(say.streaming, true);
    const made = readings(h).length;
    await sleep(25);
    assert.equal(readings(h).length, made, 'no synthesis beyond current ACK');
    assert.equal(h.voice.voicePlayed({ session, id: say.id, result: 'played' }), true);
    played.push(say);
  }
  assert.fail('finite answer exceeded bounded part count');
}

test('a long answer to a spoken request is read whole: parts of whole sentences, in order, served as finite files with one tag per part', async t => {
  const long = Array.from({ length: 24 }, (_, index) => `${index + 1}번째 문장은 끝까지 읽혀야 하는 설명이고, 빠지거나 겹치지 않고 이어집니다.`);
  const answer = `좋아요, 하나씩 말씀드릴게요!\n\n${long.slice(0, 12).map(line => `- ${line}`).join('\n')}\n\n${long.slice(12).join(' ')}`;
  // A model Tower still tones (Eleven v4 Turbo gets no tag: tests/master/tts-models.test.ts).
  const h = await harness(t, { steps: [answer], settings: { voice: { model: 'eleven_v3_conversational' } } });
  const { fetchAudio } = await audioServer(t, h.voice);
  const session = on(h);
  // Each part's stream starts with its own tag, split across chunks the way a network may split it.
  const whole = mp3('frames');
  h.labs.chunks = [whole.subarray(0, 6), whole.subarray(6)];
  h.labs.gapMs = 5;
  await request(h, session, '길게 알려줘');
  const entry = await masterEntry(h, /하나씩 말씀드릴게요/);
  const played = await playFiniteAnswer(h, session, entry.id, fetchAudio);
  assert.equal(h.speakOf(entry.id)?.state, 'played', 'all finite parts settle the successful answer');
  assert.ok(played.length > 2, 'made and played in finite parts');
  assert.equal(played.map(item => item.text).join(' '), speakable(answer), 'plain parts cover the full answer once');
  for (const item of played) assert.ok(!item.text.includes('[cheerfully]'));
  for (const line of long) assert.ok(played.some(item => item.text.includes(line)), line);
  const texts = readings(h);
  assert.ok(texts.every(text => text.startsWith('[cheerfully] ')), 'each part keeps the tone');
  assert.equal(texts.map(text => text.slice('[cheerfully] '.length)).join(' '), speakable(answer));
  assert.ok(texts.every(text => text.length <= 520), 'whole sentence parts remain bounded');

});

test('a later part that fails before any sound is asked for once more; one that fails again cuts the answer off and marks it not said', async t => {
  const answer = Array.from({ length: 40 }, (_, index) => `${index + 1}번째 문장은 조금 길게 이어지는 설명입니다.`).join(' ');
  const h = await harness(t, { steps: [answer, answer.replace(/설명/g, '이야기')] });
  const { fetchAudio } = await audioServer(t, h.voice);
  const session = on(h);
  h.labs.gapMs = 5;
  h.labs.chunks = [mp3('a'), Buffer.from('b')];
  // The answer's second part (from its fifth sentence) fails once.
  let failures = 0;
  h.labs.fail = text => text.includes('5번째') && failures++ === 0;
  await request(h, session, '하나');
  const entry = await masterEntry(h, /설명입니다/);
  await playFiniteAnswer(h, session, entry.id, fetchAudio);
  assert.equal(h.speakOf(entry.id)?.state, 'played', 'retry success settles the whole answer');
  const texts = readings(h).map(text => text.replace(/^\[cheerfully\] /, ''));
  const duplicate = texts.findIndex((text, index) => index > 0 && text === texts[index - 1]);
  assert.ok(duplicate > 0, 'the failed part is asked for again');
  assert.equal(texts.filter((_text, index) => index !== duplicate).join(' '), answer, 'only the retry duplicates a request');
  // A permanent failure in a later part leaves prior finite files complete, with no failed-part say.
  h.labs.fail = text => text.includes('5번째');
  const before = h.says().length;
  await request(h, session, '두 번째');
  const failed = await masterEntry(h, /이야기입니다/);
  const earlier = await playFiniteAnswer(h, session, failed.id, fetchAudio, before);
  assert.ok(earlier.length > 0);
  assert.equal(h.speakOf(failed.id)?.state, 'unspoken');
  assert.equal(h.speakOf(failed.id)?.reason, 'audio');
  assert.equal(h.speakOf(failed.id)?.heard, true, 'prior acknowledged parts remain heard after later failure');
  assert.ok(!earlier.some(item => item.text.includes('5번째')), 'failed synthesis never becomes a say');
  // What is counted is what was asked for: the parts after the one that failed were never sent, nor paid for.
  assert.ok(!readings(h).some(text => text.includes('30번째 문장은 조금 길게 이어지는 이야기')));
  const asked = () => h.labs.speeches.reduce((sum, item) => sum + item.text.length, 0);
  await until(() => h.voice.status().today.ttsChars === asked());
  assert.ok(h.labs.speeches.every(item => item.request === 'dialogue'));
});

test('an answer prepared for v3 is made with v3 to its end when the model changes to Eleven v4 Turbo; the next is untagged v4', async t => {
  const long = Array.from({ length: 30 }, (_, index) => `${index + 1}번째 문장은 조금 길게 이어지는 설명입니다.`).join(' ');
  const h = await harness(t, { steps: [long, '다음 답입니다.'], settings: { voice: { model: 'eleven_v3_conversational' } }, timing: { playMs: 60_000 } });
  const { fetchAudio } = await audioServer(t, h.voice);
  const session = on(h);
  h.labs.chunks = [mp3('a'), Buffer.from('b')];
  await request(h, session, '길게');
  const entry = await masterEntry(h, /30번째/);
  await until(() => h.says().find(item => item.kind === 'answer'));
  await h.settings.update({ voice: { model: 'eleven_v4_turbo' } });
  await playFiniteAnswer(h, session, entry.id, fetchAudio);
  // Counted before the request: the next answer's first part can be out before its entry is seen.
  const before = h.says().length;
  await request(h, session, '하나 더');
  const next = await masterEntry(h, /다음 답입니다/);
  await playFiniteAnswer(h, session, next.id, fetchAudio, before);
  const parts = h.labs.speeches.filter(item => item.text.includes('번째 문장'));
  assert.ok(parts.length > 1);
  assert.ok(parts.every(item => item.request === 'speech' && item.body.model_id === 'eleven_v3_conversational' && item.text.startsWith('[')), 'every part as prepared, with its tag');
  const v4 = h.labs.speeches.filter(item => item.body.model_id === 'eleven_v4_turbo');
  assert.ok(v4.some(item => item.text === '다음 답입니다.'));
  assert.ok(v4.every(item => item.request === 'dialogue' && !item.text.startsWith('[')), 'nothing tagged is sent to v4');
});

test('a long answer skipped partway stops being made: the parts not yet asked for are not asked for, nor paid for', async t => {
  const answer = Array.from({ length: 60 }, (_, index) => `${index + 1}번째 문장은 조금 길게 이어지는 설명입니다.`).join(' ');
  const h = await harness(t, { steps: [answer], timing: { playMs: 60_000 } });
  const session = on(h);
  h.labs.chunks = [mp3('a'), Buffer.from('b')];
  h.labs.gapMs = 150;
  await request(h, session, '길게 알려줘');
  const entry = await masterEntry(h, /60번째/);
  const reading = await until(() => h.says().find(item => item.kind === 'answer'));
  h.voice.voicePlayed({ session, id: reading.id, result: 'stopped' });
  await until(() => h.speakOf(entry.id)?.state === 'unspoken');
  const made = readings(h).length;
  // Once every speech asked for has been answered, anything that went on would be asked for at once.
  await until(() => h.labs.completed.length === h.labs.speeches.length);
  await sleep(50);
  assert.equal(readings(h).length, made, 'nothing more is asked for');
  const all = voicedParts(speakable(answer), 'eleven_v4_turbo', 'answer');
  assert.ok(made < all.length);
  // Paid for: what was asked for, and at most the one part whose request the skip cut short on its way.
  const asked = h.labs.speeches.reduce((sum, item) => sum + item.text.length, 0);
  const paid = h.voice.status().today.ttsChars;
  assert.ok(paid >= asked && paid <= asked + 520, `${paid} for ${asked} asked`);
  assert.ok(paid < all.reduce((sum, part) => sum + part.length, 0) / 2);
});

test('an answer whose sound does not start in time is not made further', async t => {
  const answer = Array.from({ length: 30 }, (_, index) => `${index + 1}번째 문장은 조금 길게 이어지는 설명입니다.`).join(' ');
  const h = await harness(t, { steps: [answer], timing: { firstChunkMs: 100 } });
  const session = on(h);
  h.labs.chunks = [mp3('a'), Buffer.from('b')];
  h.labs.gapMs = 5;
  h.labs.lagMs = 300;
  await request(h, session, '길게 알려줘');
  const entry = await masterEntry(h, /30번째/);
  await until(() => h.speakOf(entry.id)?.state === 'unspoken');
  // The late first part comes back in the end; anything that went on after it would be asked for at once.
  await until(() => h.labs.completed.length === h.labs.speeches.length);
  await sleep(50);
  assert.equal(readings(h).length, 1, 'only the first part was asked for');
  assert.equal(h.says().filter(item => item.kind === 'answer').length, 0);
});

test('a later part that comes back without sound is asked for again, never skipped', async t => {
  const answer = Array.from({ length: 12 }, (_, index) => `${index + 1}번째 문장은 조금 길게 이어지는 설명입니다.`).join(' ');
  const h = await harness(t, { steps: [answer] });
  const { fetchAudio } = await audioServer(t, h.voice);
  const session = on(h);
  h.labs.gapMs = 5;
  h.labs.chunks = [mp3('a'), Buffer.from('b')];
  let silences = 0;
  h.labs.silent = text => text.includes('5번째') && silences++ === 0;
  await request(h, session, '하나');
  const entry = await masterEntry(h, /12번째/);
  await playFiniteAnswer(h, session, entry.id, fetchAudio);
  assert.equal(h.speakOf(entry.id)?.state, 'played', 'retry success settles the whole answer');
  const texts = readings(h).map(text => text.replace(/^\[cheerfully\] /, ''));
  const duplicate = texts.findIndex((text, index) => index > 0 && text === texts[index - 1]);
  assert.ok(duplicate > 0, 'the silent part is asked for again');
  assert.equal(texts.filter((_text, index) => index !== duplicate).join(' '), answer);

});

test('voice records from GPT-Live calls become dollars once, counted and not yet counted, and settings keep everything but their old voice keys', async t => {
  const now = new Date().setHours(12, 0, 0, 0);
  const today = new Date(now);
  const day = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const old = { attempts: [
    { folded: true, createdAt: now - 60_000, usage: { seconds: 40, final: true } },
    { createdAt: now - 60_000, answered: true, readyAt: now - 50_000, usage: { seconds: 20, final: true } },
    { createdAt: now - 60_000, unbilled: true, usage: { seconds: 0 } },
    { createdAt: now - 60_000, answered: false, usage: { seconds: 0 } },
    { createdAt: now - 60_000, answered: true, readyAt: now - 60_000, closedAt: now - 30_000, usage: { seconds: 10, observedAt: now - 40_000 } },
  ], days: { [day]: 40 }, silence: null };
  const once = migrate(old, now);
  // 40 folded + 20 final + 0 unbilled + 15 never reached the page + (10 + 10 since its last report).
  assert.equal(Math.round(once.days[day].dollars / (0.05 / 60)), 40 + 20 + 15 + 20);
  assert.deepEqual(migrate(JSON.parse(JSON.stringify(once)), now + 3_600_000), once, 'read again, nothing is added');
  // A call that ran across midnight keeps what it reported on each day, and its unreported end falls on its days.
  const midnight = new Date(now); midnight.setHours(0, 0, 0, 0);
  const yesterday = new Date(midnight.getTime() - 1);
  const dayOf = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  const across = migrate({ attempts: [{ createdAt: midnight.getTime() - 120_000, answered: true, readyAt: midnight.getTime() - 120_000, closedAt: midnight.getTime() + 30_000, usage: { seconds: 50, observedAt: midnight.getTime() - 10_000, byDay: { [dayOf(yesterday)]: 50 } } }] }, midnight.getTime() + 60_000);
  assert.equal(Math.round(across.days[dayOf(yesterday)].dollars / (0.05 / 60)), 50 + 10);
  assert.equal(Math.round(across.days[dayOf(midnight)].dollars / (0.05 / 60)), 30);

  const h = await harness(t, { prepare: async dir => {
    await writeFile(join(dir, 'voice.json'), JSON.stringify(old));
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ enabled: true, model: 'gpt-6-sol', effort: 'high', showResults: false, guards: { hideSecrets: true, localOnlyPages: true, eventTurnsReadOnly: true, readOnlyNodes: [], maxIrreversiblePerTurn: 3 }, voice: { voice: 'marin', silenceSeconds: 15, dailyMinutes: 30, autoWake: true } }));
  } });
  const restarted = new MasterSettingsStore(h.dir);
  await restarted.start();
  const settings = restarted.current();
  assert.deepEqual(Object.keys(settings).sort(), ['heartbeat', 'voice'], 'what the API master kept is dropped');
  assert.equal(settings.voice.model, 'eleven_v4_turbo');
  assert.equal(h.voice.status().today.dollars, Math.round(95 * (0.05 / 60) * 100) / 100);
  const saved = JSON.parse(await readFile(join(h.dir, 'voice.json'), 'utf8')) as Record<string, unknown>;
  assert.equal(saved.version, 6);
  assert.equal(saved.attempts, undefined);
});

test('a tone tag goes only to models that follow tags, and never to failures, notices or serious news', () => {
  assert.equal(voiced('작업 두 개입니다.', 'eleven_v3_conversational', 'answer'), '[cheerfully] 작업 두 개입니다.');
  assert.equal(voiced('배포까지 끝났어요!', 'eleven_v3', 'report'), '[excited] 배포까지 끝났어요!');
  assert.equal(voiced('네, 확인해 볼게요.', 'eleven_v3_conversational', 'ack'), '[cheerfully] 네, 확인해 볼게요.');
  assert.equal(voiced('배포까지 끝났어요!', 'eleven_flash_v2_5', 'answer'), '배포까지 끝났어요!', 'a tag would be read out');
  assert.equal(voiced('세션을 닫습니다.', 'eleven_v3_conversational', 'notice'), '세션을 닫습니다.');
  assert.equal(voiced('요청을 처리하지 못했습니다: 시간 초과', 'eleven_v3_conversational', 'error'), '요청을 처리하지 못했습니다: 시간 초과');
  assert.equal(voiced('테스트가 실패했어요.', 'eleven_v3_conversational', 'report'), '테스트가 실패했어요.');
  assert.equal(voiced('죄송해요, 찾지 못했어요.', 'eleven_v3_conversational', 'answer'), '죄송해요, 찾지 못했어요.');
  assert.equal(voiced('[WIP] 브랜치 두 개예요.', 'eleven_v3_conversational', 'answer'), '[cheerfully] (WIP) 브랜치 두 개예요.', 'brackets in the text are read, not followed');
});

test('an answer is heard whole: every paragraph, list item and table cell, without markdown, code or addresses', () => {
  const joke = '좋아요, 신나게 하나 해볼게요! 😄\n\n냉장고가 친구한테 자랑했대요. “다들 하루에도 몇 번씩 나 보러 와!” 친구가 물었죠. “그래서 뭐라고 해?”';
  assert.equal(speakable(joke), '좋아요, 신나게 하나 해볼게요! 냉장고가 친구한테 자랑했대요. “다들 하루에도 몇 번씩 나 보러 와!” 친구가 물었죠. “그래서 뭐라고 해?”');
  const md = '## 결과\n\n**두 개**예요:\n1. 첫째 작업, 1.5초\n2. 둘째 `foo_bar` [문서](https://x.y/z)\n- [x] 끝남\n> 인용\n\n| 이름 | 상태 |\n|---|:--:|\n| A | 완료 |\n\n```js\nconst secret = 1;\n```\n참고 https://example.com/a?b=1';
  assert.equal(speakable(md), '결과. 두 개예요: 1. 첫째 작업, 1.5초. 2. 둘째 foo bar 문서. 끝남. 인용. 이름, 상태. A, 완료. 코드는 화면에 있어요. 참고 링크.');
  // Backticks within a line are not a fence: the rest of the answer is still read.
  assert.equal(speakable('Use `` ``` `` to start a code fence. Keep the remaining explanation.'), 'Use to start a code fence. Keep the remaining explanation.');
  assert.equal(speakable('앞\n~~~\nx\n~~~\n뒤'), '앞. 코드는 화면에 있어요. 뒤.');
  // Arithmetic keeps its sign, markup tags are not read, and a bar in a sentence is not a table.
  assert.equal(speakable('*참고*: 2*3=6'), '참고: 2*3=6.');
  assert.equal(speakable('2 * 3 = 6'), '2 * 3 = 6.');
  // A fence is a line of its own mark; a longer fence holds shorter ones, and backticks on a line are text.
  assert.equal(speakable('```foo``` is the value. And more.'), 'foo is the value. And more.');
  assert.equal(speakable('````\n```js\nx\n```\n````\n뒤'), '코드는 화면에 있어요. 뒤.');
  assert.equal(speakable('<details><summary>로그</summary>내용</details>'), '로그 내용.');
  assert.equal(speakable('A | B 중 하나예요.'), 'A | B 중 하나예요.');
});

test('the parts of an answer are whole sentences that join back into it; a number stays with its item, and past the limit reading ends at a sentence', () => {
  const text = speakable(Array.from({ length: 60 }, (_, index) => `${index + 1}. 항목 ${index + 1}은 소수 ${index}.5를 포함한 긴 설명으로 이어지는 문장입니다`).join('\n'));
  const parts = voicedParts(text, 'eleven_v3_conversational', 'answer');
  assert.ok(parts.length > 3);
  const bare = parts.map(part => part.replace(/^\[cheerfully\] /, ''));
  assert.equal(bare.join(' '), text);
  for (const part of bare) {
    assert.match(part, /[.!?…]$/, 'a part ends at a sentence');
    assert.doesNotMatch(part, /^\d+\.5/, 'a decimal is not split');
    assert.ok(!/\s\d{1,3}\.$/.test(part), 'an item number is not left behind');
  }
  // A sentence longer than a part is broken at a space, not in a word.
  const run = `${'가나다라 '.repeat(300).trim()}.`;
  const broken = voicedParts(run, 'eleven_flash_v2_5', 'answer');
  assert.equal(broken.join(' '), run);
  assert.ok(broken.every(part => part.length <= 500 && !part.startsWith(' ')));
  // A long sentence breaks after a comma when it has one.
  const commas = `${Array.from({ length: 40 }, (_, index) => `항목 ${index}번과 그 설명`).join(', ')}.`;
  const atCommas = voicedParts(commas, 'eleven_flash_v2_5', 'answer');
  assert.equal(atCommas.join(' '), commas);
  assert.ok(atCommas.slice(0, -1).every(part => part.endsWith(',')), 'each part but the last ends at a comma');
  // Too long to read whole: reading ends at a sentence, then says the rest is on the screen.
  const huge = Array.from({ length: 800 }, (_, index) => `문장 ${index}번입니다.`).join(' ');
  const capped = voicedParts(huge, 'eleven_flash_v2_5', 'answer');
  const heard = capped.join(' ');
  assert.ok(heard.endsWith(`입니다. ${VOICE_REST}`));
  assert.ok(heard.length <= READ_CHARS + VOICE_REST.length + capped.length);
  assert.ok(huge.startsWith(heard.slice(0, -VOICE_REST.length - 1)), 'what is read is the answer from its start');
  // A sentence that would pass the limit is left out whole, never read in part.
  const tail = `${'끝나지 않는 긴 문장 '.repeat(600).trim()}.`;
  const before = `${'짧은 문장입니다. '.repeat(20).trim()} `;
  const ended = voicedParts(before + tail, 'eleven_flash_v2_5', 'answer').join(' ');
  assert.equal(ended, `${before.trim()} ${VOICE_REST}`);
  // A first sentence longer than the limit is read up to it and ends at a space, not in a word.
  const single = voicedParts(tail, 'eleven_flash_v2_5', 'answer').join(' ');
  assert.ok(single.endsWith(` ${VOICE_REST}`) && single.length <= READ_CHARS + 20);
  assert.ok(tail.startsWith(single.slice(0, -VOICE_REST.length - 1).replace(/ (?=[^ ]*$)/, ' ')));
  assert.match(single.slice(0, -VOICE_REST.length - 1), /문장$/, 'ends at a whole word');
  // Serious news keeps the plain voice in every part; a model without tags gets no tag.
  assert.ok(voicedParts(`${'설명입니다. '.repeat(80)}마지막에 오류가 있었어요.`, 'eleven_v3', 'answer').every(part => !part.startsWith('[')));
  assert.deepEqual(voicedParts('', 'eleven_v3', 'answer'), []);
});

test('two spoken requests steered into one turn get its one answer, read aloud once; the same request sent twice goes once', async t => {
  const h = await harness(t, { steps: [undefined, undefined] });
  const session = on(h);
  autoPlay(h, session);
  await Promise.all([request(h, session, '첫 번째 요청'), h.session.spoken({ text: '두 번 온 요청', voiceSession: digestOf(session), key: 'same-key' }), h.session.spoken({ text: '두 번 온 요청', voiceSession: digestOf(session), key: 'same-key' })]);
  assert.equal(h.prompts.filter(prompt => prompt.includes('두 번 온 요청')).length, 1, 'the same request goes once');
  // The second went into the first one's turn, which answers both after the second.
  const [first, second] = h.runs;
  second.steering = { targetRunId: first.id, state: 'delivered', requestedAt: h.tick(), deliveredAt: h.tick() };
  const kept = h.history(MASTER);
  kept.messages.push({ id: randomUUID(), role: 'user', text: first.prompt, timestamp: h.tick() }, { id: randomUUID(), role: 'user', text: second.prompt, timestamp: h.tick() },
    { id: randomUUID(), role: 'assistant', text: '두 가지 다 했습니다.', timestamp: h.tick() });
  for (const run of [first, second]) { run.status = 'completed'; run.finishedAt = h.tick(); }
  kept.updatedAt = h.tick();
  await masterEntry(h, /두 가지 다 했습니다/);
  await sleep(300);
  const answers = h.room.recent(50).filter(entry => entry.data.kind === 'master' || entry.data.kind === 'error');
  assert.equal(answers.length, 1, 'one answer, and no "could not answer" for the other');
  assert.equal(h.says().filter(item => item.kind === 'answer').length, 1);
});

test('a spoken request steered into a report\'s turn is answered aloud even when reports are not read', async t => {
  const h = await harness(t, { settings: { voice: { readReports: false } }, steps: [undefined, undefined] });
  const session = on(h);
  autoPlay(h, session);
  await h.queueEvent('W ended');
  const report = await until(() => h.runs.find(run => run.prompt.startsWith('[Tower report]')));
  await request(h, session, '그거 어떻게 됐어?');
  const spoken = h.runs.find(run => run.prompt === '[voice] 그거 어떻게 됐어?')!;
  spoken.steering = { targetRunId: report.id, state: 'delivered', requestedAt: h.tick(), deliveredAt: h.tick() };
  const kept = h.history(MASTER);
  kept.messages.push({ id: randomUUID(), role: 'user', text: report.prompt, timestamp: h.tick() }, { id: randomUUID(), role: 'user', text: spoken.prompt, timestamp: h.tick() },
    { id: randomUUID(), role: 'assistant', text: 'W가 끝났습니다.', timestamp: h.tick() });
  for (const run of [report, spoken]) { run.status = 'completed'; run.finishedAt = h.tick(); }
  kept.updatedAt = h.tick();
  await masterEntry(h, /W가 끝났습니다/);
  await until(() => h.says().find(item => item.kind === 'answer' && item.text.includes('W가 끝났습니다')));
});


test('finite first response waits for complete audio and serves its exact length', async t => {
  const h = await harness(t, { steps: [() => undefined] });
  const session = on(h);
  h.labs.gapMs = 200;
  const answer = await request(h, session, '먼저 응답해주세요');
  assert.ok(answer.ack);
  assert.ok(h.labs.completed.includes(1), 'first response cannot expose partial unknown-length audio');
  const { fetchAudio } = await audioServer(t, h.voice);
  const audio = await fetchAudio(answer.ack.audio.split('/').at(-1)!);
  assert.equal(Number(audio.length), audio.body.length);
  assert.equal(audio.complete, true);
});

test('finite first response discards audio completed after the answer started', async t => {
  const h = await harness(t, { steps: [() => undefined] });
  const session = on(h);
  h.labs.gapMs = 250;
  const clientMessageId = randomUUID();
  const key = digestOf(clientMessageId);
  const asking = h.voice.voiceRequest({ session, clientMessageId, text: '진행 상황 알려주세요', local: true });
  await until(() => h.labs.speeches.length === 1 || undefined);
  h.voice.stream({ turn: 'finite-answer-race', key, request: key, kind: 'answer', replies: [{ id: 'reply:0', text: '실제 답변을 바로 읽습니다. ', done: true }] });
  assert.deepEqual(await asking, {}, 'an ACK completed after answering begins must not occupy the player');
});

test('finite first response retains the original deadline while TTS is incomplete', async t => {
  // The first reply's sound takes 15 s (within its 20 s synthesis time); the request is answered at the (shortened)
  // first-response deadline, far sooner on any machine.
  const h = await harness(t, { steps: [() => undefined], timing: { synthMs: 20_000 } });
  shortFirstReplyDeadline(t);
  const session = on(h);
  h.labs.gapMs = 15_000;
  const started = Date.now();
  assert.deepEqual(await request(h, session, '느린 첫 음성'), {});
  assert.ok(Date.now() - started < 10_000, 'the existing 2.5 second first-response deadline also covers synthesis');
});

test('missing preview and live audio are bodiless 404s, and a preview is a finite file with its length', async t => {
  const h = await harness(t, { steps: [] });
  const { port } = await audioServer(t, h.voice);
  const fetchHead = (id: string) => new Promise<{ status: number; body: string; headers: Record<string, string | undefined> }>((resolve, reject) => {
    httpRequest({ host: '127.0.0.1', port, path: `/${id}` }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk as Buffer));
      res.on('end', () => resolve({ status: res.statusCode!, body: Buffer.concat(chunks).toString(), headers: { type: res.headers['content-type'], cache: res.headers['cache-control'], length: res.headers['content-length'], encoding: res.headers['transfer-encoding'] } }));
    }).on('error', reject).end();
  });
  const bodiless = { body: '', headers: { type: undefined, cache: undefined, length: undefined, encoding: 'chunked' } };
  assert.deepEqual(await fetchHead(`preview-${'0'.repeat(64)}`), { status: 404, ...bodiless });
  assert.deepEqual(await fetchHead(randomUUID()), { status: 404, ...bodiless });
  const preview = await h.voice.voicePreview({ voiceId: 'bv62BmVlrpG0pQegOpuN' });
  assert.deepEqual(await fetchHead(preview.audio.split('/').at(-1)!), { status: 200, body: 'ID3-first-second-part', headers: { type: 'audio/mpeg', cache: 'no-store', length: String('ID3-first-second-part'.length), encoding: undefined } });
});
