import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { settle, until } from '../../helpers/until.js';
import { CLAUDE_ALIASES, ClaudeModelCatalog, parseClaudeModels, readClaudeModels } from '../../../server/providers/claude-models.js';
import { credentialOf, ProviderCapabilities, type ClaudeCredential } from '../../../server/providers/capabilities.js';
import type { ModelOption, ProviderHealth } from '../../../shared/types.js';

const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const row = (value: string, resolvedModel: string, displayName: string, more: object = {}) => ({ value, resolvedModel, displayName, description: `About ${displayName}`, supportsEffort: true, supportedEffortLevels: LEVELS, ...more });
/** What Claude Code 2.1.347 answers to `initialize`, shortened. */
const answer = { models: [
  row('default', 'claude-opus-5-5', 'Default (recommended)'), row('opus', 'claude-opus-5-5', 'Opus 5.5'), row('fable', 'claude-fable-5-2', 'Fable 5.2'),
  row('sonnet', 'claude-sonnet-5-5', 'Sonnet 5.5'), row('haiku', 'claude-haiku-5-5', 'Haiku 5.5'), row('claude-fable-5-1[1m]', 'claude-fable-5-1', 'Fable 5.1', { overflow: true }),
], account: { email: 'private@example.com' } };
const names = (models: readonly ModelOption[]) => models.map(model => `${model.id}=${model.label}`);
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
};
const signal = () => new AbortController().signal;
const dir = async (t: TestContext) => {
  const directory = await mkdtemp(join(tmpdir(), 'tower-claude-models-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
};

test('each alias is named after the model Claude Code says it selects', () => {
  const models = parseClaudeModels(answer);
  assert.deepEqual(names(models), ['opus=Opus 5.5', 'fable=Fable 5.2', 'sonnet=Sonnet 5.5', 'haiku=Haiku 5.5']);
  assert.deepEqual(models[1], { id: 'fable', label: 'Fable 5.2', description: 'About Fable 5.2', efforts: LEVELS.map(id => ({ id })) });
  const moved = parseClaudeModels({ models: [row('fable', 'claude-fable-6', 'Fable 6', { supportedEffortLevels: ['low', 'high', 'made-up'] })] })[0];
  assert.deepEqual(moved, { id: 'fable', label: 'Fable 6', description: 'About Fable 6', efforts: [{ id: 'low' }, { id: 'high' }] }, 'only levels `claude --effort` takes');
  assert.deepEqual(parseClaudeModels({ models: [row('haiku', 'claude-haiku-4-5', 'Haiku 4.5', { supportsEffort: undefined })] })[0]?.efforts, []);
});

test('an alias pointed at another model stays selectable, without a version', () => {
  // With ANTHROPIC_DEFAULT_OPUS_MODEL set, Claude Code lists the model in place of the alias.
  const models = parseClaudeModels({ models: [row('claude-opus-5-5', 'claude-opus-5-5', 'Opus 5.5'), row('fable', 'claude-fable-5-2', 'Fable 5.2')] });
  assert.deepEqual(names(models), ['claude-opus-5-5=Opus 5.5', 'fable=Fable 5.2', 'opus=Opus', 'sonnet=Sonnet', 'haiku=Haiku']);
});

test('an answer without usable models is an error, not an empty list', () => {
  for (const value of [undefined, {}, { models: 'opus' }, { models: [] }, { models: [null, { value: '--model', displayName: 'x' }, { value: 'opus' }, row('default', 'a', 'Default')] }]) {
    assert.throws(() => parseClaudeModels(value), /listed no models/);
  }
});

test('the fallback names never carry a version', () => {
  assert.deepEqual(names(CLAUDE_ALIASES), ['opus=Opus', 'fable=Fable', 'sonnet=Sonnet', 'haiku=Haiku']);
  for (const alias of CLAUDE_ALIASES) assert.doesNotMatch(alias.label, /\d/);
});

async function fakeClaude(directory: string, body: string): Promise<string> {
  const executable = join(directory, 'claude');
  await writeFile(executable, `#!${process.execPath}\nconst fs = require('node:fs');\n${body}`);
  await chmod(executable, 0o700);
  return executable;
}

test('the reader sends initialize and no prompt, in safe mode, outside the agent session that started Tower', async t => {
  const directory = await dir(t);
  const recorded = join(directory, 'recorded.json');
  const executable = await fakeClaude(directory, `
let input = '';
process.stdin.on('data', data => {
  input += data;
  if (!input.includes('\\n')) return;
  const request = JSON.parse(input);
  fs.writeFileSync(process.env.RECORDED, JSON.stringify({ args: process.argv.slice(2), input, nested: process.env.CLAUDECODE ?? process.env.CLAUDE_CODE_SESSION_ID ?? null }));
  console.log(JSON.stringify({ type: 'system', subtype: 'ui_invalidate' }));
  console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: request.request_id, response: ${JSON.stringify(answer)} } }));
});
`);
  const models = await readClaudeModels(executable, { ...process.env, RECORDED: recorded, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'outer' }, signal());
  assert.deepEqual(names(models), ['opus=Opus 5.5', 'fable=Fable 5.2', 'sonnet=Sonnet 5.5', 'haiku=Haiku 5.5']);
  const { args, input, nested } = JSON.parse(await readFile(recorded, 'utf8'));
  for (const flag of ['-p', '--safe-mode', '--no-session-persistence', '--strict-mcp-config']) assert.ok(args.includes(flag), flag);
  assert.deepEqual(input.trim().split('\n').map((line: string) => JSON.parse(line).request), [{ subtype: 'initialize' }]);
  assert.equal(nested, null);
});

test('a Claude Code that refuses, ends or does not speak the protocol is an error', async t => {
  const directory = await dir(t);
  const refusing = await fakeClaude(directory, `process.stdin.once('data', data => console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: JSON.parse(data).request_id, error: 'private' } })));`);
  await assert.rejects(readClaudeModels(refusing, process.env, signal()), { message: 'Claude Code refused to list its models.' });
  const ending = await fakeClaude(directory, `console.error("error: unknown option '--safe-mode'"); process.exit(1);`);
  await assert.rejects(readClaudeModels(ending, process.env, signal()));
  const talking = await fakeClaude(directory, `console.log('private text'); setInterval(() => {}, 1000);`);
  await assert.rejects(readClaudeModels(talking, process.env, signal()), { message: 'Claude Code did not answer in JSON.' });
});

test('a wrapper script\'s own child is ended with it', { timeout: 60_000 }, async t => {
  const directory = await dir(t);
  const pidFile = join(directory, 'pids');
  const silent = await fakeClaude(directory, `
const child = require('node:child_process').spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); console.error('up'); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'inherit', 'pipe'] });
child.stderr.once('data', () => { fs.writeFileSync(process.env.PID_FILE + '.new', process.pid + ' ' + child.pid); fs.renameSync(process.env.PID_FILE + '.new', process.env.PID_FILE); });
setInterval(() => {}, 1000);`);
  const controller = new AbortController();
  const reading = assert.rejects(readClaudeModels(silent, { ...process.env, PID_FILE: pidFile }, controller.signal), /did not answer in time/);
  const pids = await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').split(' ').map(Number), 30_000);
  t.after(() => { for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* Already ended. */ } } });
  controller.abort();
  await reading;
  for (const pid of pids) await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
});

function catalogOf(read: typeof readClaudeModels, unlessUpdating?: <T>(read: () => Promise<T>) => Promise<T | undefined>) {
  const state = { now: 1, changes: 0 };
  const catalog = new ClaudeModelCatalog({ read, now: () => state.now, onChange: () => { state.changes++; }, ...(unlessUpdating ? { unlessUpdating } : {}) });
  return { catalog, state, fable: () => catalog.models.find(model => model.id === 'fable')!.label };
}

test('the list is read hourly, and at once for another build or account', async t => {
  const executable = await fakeClaude(await dir(t), '');
  let reads = 0;
  const { catalog, state, fable } = catalogOf(async () => { reads++; return parseClaudeModels(answer); });
  assert.equal(fable(), 'Fable', 'a plain alias before the first answer');
  await catalog.refresh(executable, 'a', {}); state.now += 60 * 60_000 - 1; await catalog.refresh(executable, 'a', {});
  assert.equal(reads, 1); assert.equal(fable(), 'Fable 5.2');
  state.now += 1; await catalog.refresh(executable, 'a', {});
  assert.equal(reads, 2); assert.equal(state.changes, 1, 'an unchanged list is not announced again');
  await utimes(executable, 1, 1); await catalog.refresh(executable, 'a', {});
  assert.equal(reads, 3, 'an updated Claude Code');
  await catalog.refresh(executable, 'b', {});
  assert.equal(reads, 4, 'another account');
});

test('an update or another account while Claude Code may not start drops the names until it may', async t => {
  const executable = await fakeClaude(await dir(t), '');
  let reads = 0;
  const { catalog, fable } = catalogOf(async () => { reads++; return parseClaudeModels(answer); });
  await catalog.refresh(executable, 'a', {}, true);
  await catalog.refresh(executable, 'a', {}, false);
  assert.equal(fable(), 'Fable 5.2', 'the same build and account keep their names');
  await utimes(executable, 1, 1); await catalog.refresh(executable, 'a', {}, false);
  assert.equal(fable(), 'Fable', 'an updated Claude Code'); assert.equal(reads, 1);
  await catalog.refresh(executable, 'a', {}, true);
  assert.equal(fable(), 'Fable 5.2');
  await catalog.refresh(executable, 'b', {}, false);
  assert.equal(fable(), 'Fable', 'another account'); assert.equal(reads, 2);
});

test('a failed reading keeps the same build\'s names, shows plain aliases otherwise, and is tried again after ten minutes', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  let reads = 0, fails = false;
  const { catalog, state, fable } = catalogOf(async () => { reads++; if (fails) throw new Error('no answer'); return parseClaudeModels(answer); });
  const refresh = (account: string) => catalog.refresh('/fixture/claude', account, {});
  await refresh('a');
  fails = true; state.now += 60 * 60_000; await refresh('a');
  assert.equal(fable(), 'Fable 5.2');
  await refresh('b');
  assert.equal(fable(), 'Fable', 'never another account\'s names');
  assert.equal(reads, 3); assert.equal(warn.mock.callCount(), 2);
  state.now += 10 * 60_000 - 1; await refresh('b');
  assert.equal(reads, 3);
  fails = false; state.now += 1; await refresh('b');
  assert.equal(fable(), 'Fable 5.2');
});

test('nothing is read while Claude Code is being updated, and the next look reads it', async () => {
  let reads = 0, updating = true;
  const { catalog, fable } = catalogOf(async () => { reads++; return parseClaudeModels(answer); }, async read => updating ? undefined : read());
  await catalog.refresh('/fixture/claude', 'a', {});
  assert.equal(reads, 0); assert.equal(fable(), 'Fable');
  updating = false; await catalog.refresh('/fixture/claude', 'a', {});
  assert.equal(fable(), 'Fable 5.2');
});

const usage = { status: 'available' as const, windows: [{ id: 'five_hour', usedPercent: 42, resetsAt: new Date(Date.now() + 3600_000).toISOString() }], updatedAt: new Date().toISOString() };
const signedIn = { env: { CLAUDE_CODE_EFFORT_LEVEL: 'high' }, claudeCredential: async () => ({ token: 'fixture-token', account: 'aaaaaaaaaaaaaaaa' }) };
const claude: ProviderHealth = { provider: 'claude', available: true, executable: '/fixture/claude', sessionCount: 0 };
const fableOf = (cache: ProviderCapabilities) => cache.list().find(item => item.provider === 'claude')!.models!.find(model => model.id === 'fable')!.label;

test('the quota never waits for the list, whose names appear when they arrive', async t => {
  const asked = deferred<void>(), list = deferred<ModelOption[]>(), named = deferred<void>();
  const gated: string[] = [];
  let health = claude;
  const cache: ProviderCapabilities = new ProviderCapabilities([claude], { ...signedIn, health: async () => [health], claudeUsage: async () => usage,
    onChange: () => { if (fableOf(cache) === 'Fable 5.2') named.resolve(); }, claudeModels: () => { asked.resolve(); return list.promise; },
    unlessUpdating: (provider, read) => { gated.push(provider); return read(); } });
  t.after(() => cache.stop());
  assert.equal(fableOf(cache), 'Fable', 'aliases from the first snapshot on');
  await cache.refresh(); await asked.promise;
  assert.equal(cache.list()[0]!.usage?.windows[0]?.usedPercent, 42); assert.equal(fableOf(cache), 'Fable');
  list.resolve(parseClaudeModels(answer)); await named.promise;
  await cache.refresh();
  assert.equal(fableOf(cache), 'Fable 5.2'); assert.equal(cache.list()[0]!.defaultEffort, 'high');
  assert.deepEqual(gated, ['claude']);
  health = { provider: 'claude', available: false, sessionCount: 0 }; await cache.refresh();
  assert.equal(fableOf(cache), 'Fable', 'no version without an installed Claude Code');
});

test('a list that arrives while Codex is still being read is not replaced by the one from before', async t => {
  const list = deferred<ModelOption[]>(), named = deferred<void>(), codexAsked = deferred<void>(), codex = deferred<undefined>();
  const health: ProviderHealth[] = [claude, { provider: 'codex', available: true, executable: '/fixture/codex', sessionCount: 0 }];
  const cache: ProviderCapabilities = new ProviderCapabilities(health, { ...signedIn, health: async () => health, claudeUsage: async () => usage,
    onChange: () => { if (fableOf(cache) === 'Fable 5.2') named.resolve(); }, claudeModels: () => list.promise,
    unlessUpdating: (provider, read) => { if (provider === 'claude') return read(); codexAsked.resolve(); return codex.promise; } });
  t.after(() => cache.stop());
  const reading = cache.refresh();
  await codexAsked.promise;
  // Claude's part of the reading is complete, with the plain aliases, before the names arrive.
  await settle();
  list.resolve(parseClaudeModels(answer)); await named.promise;
  codex.resolve(undefined); await reading;
  assert.equal(fableOf(cache), 'Fable 5.2');
});

test('a list that arrives while Tower stops is not announced', async () => {
  const asked = deferred<void>(), list = deferred<ModelOption[]>(), held = deferred<ProviderHealth[]>();
  const reached = deferred<void>();
  let health = () => Promise.resolve([claude]), changes = 0;
  const cache = new ProviderCapabilities([claude], { ...signedIn, health: () => health(), claudeUsage: async () => usage, onChange: () => { changes++; }, claudeModels: () => { asked.resolve(); return list.promise; } });
  await cache.refresh(); await asked.promise;
  health = () => { reached.resolve(); return held.promise; }; void cache.refresh(); await reached.promise;
  const before = changes, stopped = cache.stop();
  list.resolve(parseClaudeModels(answer)); await settle();
  held.resolve([claude]); await stopped;
  assert.equal(changes, before); assert.equal(fableOf(cache), 'Fable');
});

test('a Claude Code that never answers is given twenty seconds', async t => {
  t.mock.method(console, 'warn', () => {});
  const limit = new AbortController(), limits: number[] = [];
  t.mock.method(AbortSignal, 'timeout', (ms: number) => { limits.push(ms); return limit.signal; });
  const { catalog, fable } = catalogOf((_executable, _env, signal) => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('no answer'))); limit.abort(); }));
  await catalog.refresh('/fixture/claude', 'a', {});
  assert.deepEqual(limits, [20_000]); assert.equal(fable(), 'Fable');
});

test('Claude Code is never started for its list while it would renew the sign-in', async t => {
  const now = Date.now();
  const stored = (minutes: number) => credentialOf({ accessToken: 'fixture', refreshToken: 'fixture', scopes: ['user:profile'], expiresAt: now + minutes * 60_000 }, now);
  const refresh = t.mock.method(ClaudeModelCatalog.prototype, 'refresh', async (..._args: Parameters<ClaudeModelCatalog['refresh']>) => {});
  const asks = async (credential: ClaudeCredential) => {
    const cache = new ProviderCapabilities([claude], { ...signedIn, health: async () => [claude], onChange: () => {}, claudeUsage: async () => usage, claudeEmail: async () => undefined,
      claudeCredential: async () => credential });
    await cache.refresh(); await cache.stop();
    return refresh.mock.calls.at(-1)!.arguments[3];
  };
  assert.equal(await asks(stored(60)), true);
  assert.equal(await asks(stored(10)), false, 'about to expire');
  assert.equal(await asks(stored(-1)), false, 'expired');
  assert.equal(await asks({ reason: 'credentials_unavailable' }), false, 'unknown');
  assert.equal(await asks({ reason: 'not_supported' }), true, 'an API key is never renewed');
});

test('stopping ends a reading under way without a warning', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const started = deferred<void>();
  let reads = 0;
  const { catalog, state } = catalogOf((_executable, _env, signal) => new Promise((_resolve, reject) => { reads++; signal.addEventListener('abort', () => reject(new Error('stopped'))); started.resolve(); }));
  const reading = catalog.refresh('/fixture/claude', 'a', {});
  await started.promise; await catalog.stop(); await reading;
  await catalog.refresh('/fixture/claude', 'b', {});
  assert.equal(reads, 1);
  assert.equal(warn.mock.callCount(), 0); assert.equal(state.changes, 0);
});
