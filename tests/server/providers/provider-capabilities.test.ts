import assert from 'node:assert/strict';
import '../../helpers/skip-fsync.js';
import test from 'node:test';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { settle, until } from '../../helpers/until.js';
import { join } from 'node:path';
import { parseClaudeUsage, parseCodexUsage, parseCodexModels, parseCodexConfig, readClaudeDefaultEffort, claudeStorage, readClaudeCredential, readClaudeUsage, readCodexCapabilities, ProviderCapabilities, parseSavedUsage, maskEmail, parseCodexAccount, readClaudeEmail } from '../../../server/providers/capabilities.js';
import { loginReading, providerLogin } from '../../../server/link/readiness.js';
import type { ProviderHealth, ProviderUsage } from '../../../shared/types.js';

const now = Date.parse('2026-09-15T00:00:00Z');
const reset = '2026-09-16T00:00:00.000Z';
const signal = () => new AbortController().signal;
const credential = { claudeAiOauth: { accessToken: 'private-access-token', refreshToken: 'private-refresh-token', scopes: ['user:profile'], expiresAt: Date.now() + 3600000 } };
const signedIn = (account = 'aaaaaaaaaaaaaaaa') => async () => ({ token: 'fixture-token', account });

test('quota parsers whitelist real windows and never infer primary means five hours', () => {
  const usage = parseCodexUsage({ accountId: 'private-account', rateLimits: { primary: { usedPercent: 30, windowDurationMins: 300 } },
    rateLimitsByLimitId: { codex: { primary: { usedPercent: 62, windowDurationMins: 10080, resetsAt: Date.parse(reset) / 1000 }, secondary: null, credits: { balance: 'secret' } },
      another: { primary: { usedPercent: 99 } } } }, now);
  assert.deepEqual(usage, { status: 'available', windows: [{ id: 'primary', usedPercent: 62, windowMinutes: 10080, resetsAt: reset }], updatedAt: new Date(now).toISOString() });
  const claude = parseClaudeUsage({ five_hour: { utilization: 4.5, resets_at: reset }, seven_day: { utilization: 60, resets_at: reset },
    seven_day_sonnet: null, extra_usage: { used_credits: 'private' }, account_id: 'private' }, now);
  assert.deepEqual(claude.windows.map(window => [window.id, window.usedPercent, window.windowMinutes]), [['five_hour', 4.5, 300], ['seven_day', 60, 10080]]);
  assert.doesNotMatch(JSON.stringify([usage, claude]), /private|credits|another/);
});

test('unknown, invalid and expired quota is never fabricated as zero', () => {
  for (const value of [null, {}, { five_hour: { utilization: -1 } }, { five_hour: { utilization: 101 } }, { five_hour: { utilization: '0' } }]) {
    assert.equal(parseClaudeUsage(value, now).status, 'unavailable');
    assert.deepEqual(parseClaudeUsage(value, now).windows, []);
  }
  const expired = parseCodexUsage({ rateLimits: { primary: { usedPercent: 70, resetsAt: now / 1000 - 1 } } }, now);
  assert.equal(expired.status, 'unavailable'); assert.equal(expired.stale, true); assert.equal(expired.windows[0].usedPercent, 70);
  assert.equal(parseClaudeUsage({ five_hour: { utilization: 0, resets_at: reset } }, now).status, 'available');
});

test('Codex catalog keeps each model\'s advertised reasoning efforts and a default only when it is listed', () => {
  assert.deepEqual(parseCodexModels({ data: [
    { model: 'native-model', displayName: 'Native', defaultReasoningEffort: 'medium', supportedReasoningEfforts: [
      { reasoningEffort: 'low', description: 'Fast' }, { reasoningEffort: 'medium', description: 'Balanced' }, { reasoningEffort: '--config' }, 'high'] },
    { model: 'unlisted-default', displayName: 'Other', defaultReasoningEffort: 'xhigh', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
  ] }), { models: [
    { id: 'native-model', label: 'Native', efforts: [{ id: 'low', description: 'Fast' }, { id: 'medium', description: 'Balanced' }], defaultEffort: 'medium' },
    { id: 'unlisted-default', label: 'Other', efforts: [{ id: 'high' }] },
  ] });
});

test('Codex catalog uses callable model slug and strips hidden models and private fields', () => {
  assert.deepEqual(parseCodexModels({ data: [{ id: 'opaque-id', model: 'native-model', displayName: 'Native Model', isDefault: true, accountId: 'secret' },
    { model: 'hidden', hidden: true }, { model: '--config' }, { model: 42 }] }), { models: [{ id: 'native-model', label: 'Native Model' }], defaultModel: 'native-model' });
});

test('Claude credential roots match native explicit storage override and keychain precedence', async () => {
  assert.deepEqual(claudeStorage({ USER: 'developer' }, '/home/developer'), { directory: '/home/developer/.claude', service: 'Claude Code-credentials', account: 'developer' });
  const regular = claudeStorage({ CLAUDE_CONFIG_DIR: '/custom/claude', USER: 'bad user' });
  assert.match(regular.service, /^Claude Code-credentials-[a-f0-9]{8}$/); assert.equal(regular.account, 'claude-code-user');
  assert.equal(claudeStorage({ CLAUDE_CONFIG_DIR: '/custom/claude', CLAUDE_SECURESTORAGE_CONFIG_DIR: '/secure', USER: 'dev' }).directory, '/secure');
  let reads = 0;
  assert.deepEqual(await readClaudeCredential({ platform: 'darwin', signal: signal(), keychain: async () => '{}', readJson: async () => { reads++; return credential; } }), { reason: 'not_signed_in' });
  assert.equal(reads, 0);
  const found = await readClaudeCredential({ env: { CLAUDE_CONFIG_DIR: '/custom/claude' }, platform: 'linux', signal: signal(), readJson: async path => { assert.equal(path, '/custom/claude/.credentials.json'); return credential; } });
  assert.equal(found.token, 'private-access-token'); assert.match(found.account!, /^[a-f0-9]{16}$/);
});

test('the Claude account fingerprint tells sign-ins apart without revealing their tokens', async () => {
  const read = (oauth: object) => readClaudeCredential({ platform: 'linux', signal: signal(), readJson: async () => ({ claudeAiOauth: { ...credential.claudeAiOauth, ...oauth } }) });
  const first = await read({});
  assert.equal((await read({ accessToken: 'refreshed-access-token' })).account, first.account); // a new access token of the same sign-in
  const other = await read({ accessToken: 'other-access-token', refreshToken: 'other-refresh-token' });
  assert.notEqual(other.account, first.account);
  const expired = await read({ accessToken: 'other-access-token', refreshToken: 'other-refresh-token', expiresAt: 1 });
  assert.deepEqual(expired, { reason: 'not_signed_in', account: other.account, stored: true, renews: true }); // an expired new sign-in is still told apart
  assert.doesNotMatch(JSON.stringify([first, other, expired].map(item => item.account)), /private|other|token/);
});

test('missing, malformed and expired credentials yield safe reasons without auth refresh', async () => {
  const read = (value: unknown) => readClaudeCredential({ platform: 'linux', signal: signal(), readJson: async () => value });
  assert.deepEqual(await read({}), { reason: 'not_signed_in' });
  assert.equal((await read({ claudeAiOauth: { ...credential.claudeAiOauth, expiresAt: 1 } })).reason, 'not_signed_in');
  assert.equal((await read({ claudeAiOauth: { ...credential.claudeAiOauth, scopes: [] } })).reason, 'not_supported');
  assert.deepEqual(await readClaudeCredential({ platform: 'linux', signal: signal(), readJson: async () => { throw Object.assign(new Error('secret path'), { code: 'ENOENT' }); } }), { reason: 'not_signed_in' });
  assert.deepEqual(await readClaudeCredential({ platform: 'darwin', signal: signal(), keychain: async () => '{private-bad-json', readJson: async () => credential }), { reason: 'credentials_unavailable' });
});

test('explicit Claude auth does not display quota from a different stored account', async () => {
  let reads = 0;
  const options = { platform: 'linux', signal: signal(), readJson: async () => { reads++; return credential; } };
  assert.equal((await readClaudeCredential({ ...options, env: { CLAUDE_CODE_OAUTH_TOKEN: 'explicit-oauth-token', CLAUDE_CODE_OAUTH_SCOPES: 'user:profile user:inference' } })).token, 'explicit-oauth-token');
  assert.deepEqual(await readClaudeCredential({ ...options, env: { CLAUDE_CODE_OAUTH_TOKEN: 'explicit-oauth-token' } }), { reason: 'not_supported' });
  for (const env of [{ ANTHROPIC_API_KEY: 'api-secret' }, { ANTHROPIC_AUTH_TOKEN: 'proxy-secret' }, { CLAUDE_CODE_USE_BEDROCK: '1' },
    { CLAUDE_CODE_USE_VERTEX: 'true' }, { ANTHROPIC_BASE_URL: 'https://proxy.example' }, { CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '4' }, { CLAUDE_CODE_SIMPLE: '1' }]) {
    assert.deepEqual(await readClaudeCredential({ ...options, env }), { reason: 'not_supported' });
  }
  assert.equal(reads, 0);
});

test('Claude sends credentials only to official HTTPS endpoint and sanitizes HTTP failures', async () => {
  const request = async (status: number) => readClaudeUsage({ platform: 'linux', signal: signal(), readJson: async () => credential, fetch: (async (url, init) => {
    assert.equal(url, 'https://api.anthropic.com/api/oauth/usage'); assert.equal(init?.redirect, 'error');
    assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer private-access-token');
    return new Response(status === 200 ? JSON.stringify({ five_hour: { utilization: 12, resets_at: new Date(Date.now() + 3600000).toISOString() }, accessToken: 'private' }) : 'private body accessToken', { status });
  }) as typeof fetch });
  assert.equal((await request(200)).windows[0].usedPercent, 12);
  for (const [status, reason] of [[401, 'not_signed_in'], [403, 'not_supported'], [429, 'rate_limited'], [500, 'unreachable']] as const) {
    assert.equal((await request(status)).reason, reason); assert.doesNotMatch(JSON.stringify(await request(status)), /private/);
  }
});

test('native default efforts come only from Claude Code\'s override or settings and Codex\'s effective config', async () => {
  const settings = (value: unknown) => async () => value;
  assert.equal(await readClaudeDefaultEffort({ CLAUDE_CONFIG_DIR: '/fixture' }, settings({ effortLevel: 'xhigh', apiKeyHelper: 'private' })), 'xhigh');
  assert.equal(await readClaudeDefaultEffort({ CLAUDE_CODE_EFFORT_LEVEL: 'low' }, settings({ effortLevel: 'max' })), 'low');
  assert.equal(await readClaudeDefaultEffort({ CLAUDE_CODE_EFFORT_LEVEL: 'auto' }, settings({ effortLevel: 'max' })), undefined);
  assert.equal(await readClaudeDefaultEffort({}, settings({ effortLevel: '--flag' })), undefined);
  assert.equal(await readClaudeDefaultEffort({}, async () => { throw new Error('missing'); }), undefined);
  assert.deepEqual(parseCodexConfig({ config: { model: 'native-model', model_reasoning_effort: 'high', api_key: 'secret' } }), { defaultModel: 'native-model', defaultEffort: 'high' });
  assert.deepEqual(parseCodexConfig({ config: { model: '--config', model_reasoning_effort: null } }), {});
});

test('read-only Codex app-server enumerates quota and paginated catalog, then exits without thread calls', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tower-capabilities-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executable = join(directory, 'codex');
  const recorded = join(directory, 'methods.jsonl');
  await writeFile(executable, `#!${process.execPath}
import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
createInterface({input:process.stdin}).on('line', line => {
  const r=JSON.parse(line); appendFileSync(process.env.RECORDED, JSON.stringify({method:r.method,params:r.params})+'\\n');
  if(r.method==='initialized') return;
  const result=r.method==='account/read'?{account:{type:'chatgpt',email:'private.person@example.com',planType:'plus'},requiresOpenaiAuth:true}:r.method==='account/rateLimits/read'?{rateLimits:{primary:{usedPercent:19,windowDurationMins:10080}}}:r.method==='config/read'?{config:{model:'second',model_reasoning_effort:'high',api_key:'private'}}:r.method==='model/list'?{data:[{model:r.params.cursor?'second':'first',displayName:'Native',isDefault:!r.params.cursor}],nextCursor:r.params.cursor?null:'next'}:{};
  process.stdout.write(JSON.stringify({id:r.id,result})+'\\n');
});
`);
  await chmod(executable, 0o700);
  const capabilities = await readCodexCapabilities(executable, { ...process.env, RECORDED: recorded }, signal());
  assert.equal(capabilities.usage?.windows[0].windowMinutes, 10080);
  assert.deepEqual(capabilities.models?.map(model => model.id), ['first', 'second']);
  assert.equal(capabilities.defaultModel, 'second', 'the configured model wins over the catalog default');
  assert.equal(capabilities.defaultEffort, 'high');
  assert.deepEqual(capabilities.account, { email: 'pr***@example.com', plan: 'plus' });
  assert.doesNotMatch(JSON.stringify(capabilities), /private/);
  const requests = (await readFile(recorded, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(requests.map(request => request.method), ['initialize', 'initialized', 'account/rateLimits/read', 'account/read', 'model/list', 'model/list', 'config/read']);
});

test('what a Codex that cannot be read prints is no reason; only its own refusal of a request is', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tower-capabilities-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const read = async (name: string, onRequest: string) => {
    const executable = join(directory, name);
    await writeFile(executable, `#!${process.execPath}
import {createInterface} from 'node:readline';
const send = value => process.stdout.write((typeof value === 'string' ? value : JSON.stringify(value)) + '\\n');
createInterface({input:process.stdin}).on('line', line => { const r=JSON.parse(line); if (!r.id) return; ${onRequest} });
`);
    await chmod(executable, 0o700);
    return readCodexCapabilities(executable, process.env, signal());
  };
  assert.deepEqual(await read('chatty', "send('Not logged in');"), { usage: { status: 'error', windows: [], reason: 'unreachable' } });
  assert.deepEqual((await read('long-winded', "send('Not logged in'.repeat(200_000));")).usage?.reason, 'unreachable');
  const refused = await read('signed-out', `send(r.method === 'account/rateLimits/read' ? {id:r.id,error:{message:'Not logged in'}} : {id:r.id,result:r.method === 'model/list' ? {data:[{model:'one'}]} : {}});`);
  assert.equal(refused.usage?.reason, 'not_signed_in');
  assert.deepEqual(refused.models?.map(model => model.id), ['one'], 'one refusal leaves the other readings');
  // A request of the server's own that happens to carry the same number is not the answer.
  const asking = await read('asking', `send({id:r.id,method:'some/request',params:{}}); send({id:r.id,result:r.method === 'model/list' ? {data:[{model:'one'}]} : {}});`);
  assert.deepEqual(asking.models?.map(model => model.id), ['one']);
});

test('aborting an unresponsive Codex reader force-kills its child a second after SIGTERM when SIGTERM is ignored', { timeout: 60_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tower-capability-abort-'));
  const executable = join(directory, 'codex');
  const pidFile = join(directory, 'pid');
  const endFile = join(directory, 'stdin-ended');
  let pid: number | undefined;
  t.after(async () => { if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* Already reaped. */ } } await rm(directory, { recursive: true, force: true }); });
  // The fake CLI ignores SIGTERM, publishes its pid whole (renamed into place), and notes when its input is closed.
  await writeFile(executable, `#!${process.execPath}
import {renameSync,writeFileSync} from 'node:fs';
process.on('SIGTERM',()=>{});
process.stdin.on('end',()=>writeFileSync(process.env.END_FILE,'')); process.stdin.resume();
writeFileSync(process.env.PID_FILE+'.pending',String(process.pid)); renameSync(process.env.PID_FILE+'.pending',process.env.PID_FILE);
setInterval(()=>{},1000);
`);
  await chmod(executable, 0o700);
  // The second between SIGTERM and SIGKILL runs on a fake clock from the start; the process stays real.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());
  const controller = new AbortController();
  const pending = readCodexCapabilities(executable, { ...process.env, PID_FILE: pidFile, END_FILE: endFile }, controller.signal);
  let ended = false;
  void pending.finally(() => { ended = true; });
  // A busy machine can take seconds to start the fake CLI.
  pid = await until(() => (existsSync(pidFile) && Number(readFileSync(pidFile, 'utf8'))) || undefined, 30_000);
  controller.abort();
  // The reader closes the child's input, sends SIGTERM and sets its one-second kill timer in one step: once the child
  // has seen its input end, that timer is set.
  await until(() => existsSync(endFile), 30_000);
  t.mock.timers.tick(999);
  await settle(() => true, 20);
  assert.equal(ended, false, 'not ended before the second has passed');
  assert.doesNotThrow(() => process.kill(pid!, 0), 'the child ignoring SIGTERM still runs');
  t.mock.timers.tick(1);
  await until(() => ended, 30_000);
  t.mock.timers.reset();
  const result = await pending;
  assert.equal(result.usage?.status, 'error'); assert.equal(result.usage?.reason, 'unreachable');
  assert.throws(() => process.kill(pid!, 0), { code: 'ESRCH' });
  pid = undefined;
});

test('capability cache shares in-flight reads and retains explicitly stale observations on failure', async t => {
  const initial: ProviderHealth[] = [{ provider: 'codex', available: true, executable: '/fixture/codex', sessionCount: 0 }];
  let reads = 0;
  let release: (() => void) | undefined;
  let failing = false;
  let updates = 0;
  const cache = new ProviderCapabilities(initial, { health: async () => initial, onChange: () => { updates++; }, read: async () => {
    reads++;
    if (failing) throw new Error('secret raw failure');
    await new Promise<void>(resolve => { release = resolve; });
    return { usage: parseCodexUsage({ rateLimits: { primary: { usedPercent: 45 } } }), models: [{ id: 'native', label: 'Native' }] };
  } });
  t.after(() => cache.stop());
  assert.equal(cache.list()[0].usage?.status, 'loading');
  const first = cache.refresh(); assert.equal(cache.refresh(), first);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 1); release!(); await first;
  failing = true; await cache.refresh();
  const result = cache.list()[0];
  assert.equal(result.usage?.status, 'error'); assert.equal(result.usage?.stale, true); assert.equal(result.usage?.windows[0].usedPercent, 45);
  assert.deepEqual(result.models, [{ id: 'native', label: 'Native' }]); assert.equal(updates, 2);
  assert.doesNotMatch(JSON.stringify(result), /secret/);
});

test('stopping the capability cache aborts a pending provider read and prevents updates', async () => {
  const initial: ProviderHealth[] = [{ provider: 'codex', available: true, executable: '/fixture/codex', sessionCount: 0 }];
  let aborted = false;
  let updates = 0;
  const cache = new ProviderCapabilities(initial, { health: async () => initial, onChange: () => { updates++; }, read: async (_provider, signal) => {
    await new Promise<void>(resolve => signal.addEventListener('abort', () => { aborted = true; resolve(); }, { once: true }));
    return {};
  } });
  cache.start(); await new Promise(resolve => setImmediate(resolve)); await cache.stop();
  assert.equal(aborted, true); assert.equal(updates, 0);
});

test('saved quota keeps only whitelisted windows whose reset is still ahead', () => {
  const saved = parseSavedUsage({ providers: {
    claude: { updatedAt: '2026-09-14T23:00:00Z', windows: [{ id: 'five_hour', usedPercent: 30, windowMinutes: 300, resetsAt: reset, email: 'x' }, { id: 'seven_day', usedPercent: 60, resetsAt: '2026-09-14T00:00:00Z' }] },
    codex: { updatedAt: '2026-09-14T23:00:00Z', windows: [{ id: 'primary', usedPercent: 10, resetsAt: '2026-09-14T00:00:00Z' }] },
    other: { updatedAt: '2026-09-14T23:00:00Z', windows: [{ id: 'x', usedPercent: 1, resetsAt: reset }] },
  } }, now);
  assert.deepEqual(saved, { claude: { usage: { status: 'loading', stale: true, updatedAt: '2026-09-14T23:00:00.000Z', windows: [{ id: 'five_hour', usedPercent: 30, windowMinutes: 300, resetsAt: reset }] } } });
  assert.equal(parseSavedUsage({ providers: { claude: { updatedAt: '2026-09-14T23:00:00Z', account: 'bbbbbbbbbbbbbbbb', windows: [{ id: 'five_hour', usedPercent: 30, resetsAt: reset }] } } }, now).claude?.account, 'bbbbbbbbbbbbbbbb');
  assert.equal(parseSavedUsage({ providers: { claude: { updatedAt: '2026-09-14T23:00:00Z', account: 'karl@example.com', windows: [{ id: 'five_hour', usedPercent: 30, resetsAt: reset }] } } }, now).claude?.account, undefined);
  assert.deepEqual(parseSavedUsage('garbage', now), {});
});

test('a restarted cache shows the last saved quota as stale until a new reading arrives, and saves new readings', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tower-usage-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const initial: ProviderHealth[] = [{ provider: 'claude', available: true, executable: '/fixture/claude', sessionCount: 0 }];
  const future = new Date(Date.now() + 3600_000).toISOString();
  const available = (usedPercent: number): ProviderUsage => ({ status: 'available', windows: [{ id: 'five_hour', usedPercent, windowMinutes: 300, resetsAt: future }], updatedAt: new Date().toISOString() });
  let answer: ProviderUsage = available(42);
  const options = { health: async () => initial, onChange: () => {}, stateDir: directory, env: { CLAUDE_CODE_EFFORT_LEVEL: 'high' }, claudeCredential: signedIn(), claudeUsage: async () => answer };
  const first = new ProviderCapabilities(initial, options);
  await first.refresh(); await first.stop();
  const file = JSON.parse(await readFile(join(directory, 'provider-usage.json'), 'utf8'));
  assert.equal(file.providers.claude.windows[0].usedPercent, 42);
  assert.doesNotMatch(JSON.stringify(file), /token|email/); assert.equal(file.providers.claude.account, 'aaaaaaaaaaaaaaaa');

  answer = { status: 'error', windows: [], reason: 'rate_limited' };
  let restored!: () => void;
  const loaded = new Promise<void>(resolve => { restored = resolve; });
  const second = new ProviderCapabilities(initial, { ...options, onChange: () => restored() });
  t.after(() => second.stop());
  await loaded;
  assert.equal(second.list()[0].usage?.status, 'loading'); assert.equal(second.list()[0].usage?.stale, true); assert.equal(second.list()[0].usage?.windows[0].usedPercent, 42);
  await second.refresh();
  const usage = second.list()[0].usage!;
  assert.equal(usage.reason, 'rate_limited'); assert.equal(usage.stale, true); assert.equal(usage.windows[0].usedPercent, 42);
  await second.stop();
  assert.equal(JSON.parse(await readFile(join(directory, 'provider-usage.json'), 'utf8')).providers.claude.windows[0].usedPercent, 42);
});

test('a sign-in that cannot show usage drops the saved quota of an earlier account', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tower-usage-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const initial: ProviderHealth[] = [{ provider: 'claude', available: true, executable: '/fixture/claude', sessionCount: 0 }];
  const future = new Date(Date.now() + 3600_000).toISOString();
  await writeFile(join(directory, 'provider-usage.json'), JSON.stringify({ version: 1, providers: { claude: { updatedAt: new Date().toISOString(), windows: [{ id: 'five_hour', usedPercent: 87, windowMinutes: 300, resetsAt: future }] } } }));
  const cache = new ProviderCapabilities(initial, { health: async () => initial, onChange: () => {}, stateDir: directory, env: { CLAUDE_CODE_EFFORT_LEVEL: 'high' },
    claudeCredential: async () => ({ reason: 'not_supported' }), claudeUsage: async () => ({ status: 'unavailable', windows: [], reason: 'not_supported' }) });
  const updating = new ProviderCapabilities(initial, { health: async () => [{ ...initial[0], available: false }], onChange: () => {}, stateDir: directory });
  await updating.refresh(); await updating.stop();
  assert.equal(updating.list()[0].usage?.windows[0].usedPercent, 87); // a CLI missing while it updates keeps the reading
  await cache.refresh(); await cache.stop();
  assert.deepEqual(cache.list()[0].usage?.windows, []);
  assert.deepEqual(JSON.parse(await readFile(join(directory, 'provider-usage.json'), 'utf8')).providers, {});
});

test('stopping while the saved quota loads starts no provider read', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tower-usage-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const initial: ProviderHealth[] = [{ provider: 'claude', available: true, executable: '/fixture/claude', sessionCount: 0 }];
  let reads = 0;
  const cache = new ProviderCapabilities(initial, { health: async () => initial, onChange: () => {}, stateDir: directory, read: async () => { reads++; return {}; } });
  cache.start(); await cache.stop();
  assert.equal(reads, 0);
});

test('Claude usage is read at most every three minutes and backs off after 429s', async t => {
  const initial: ProviderHealth[] = [{ provider: 'claude', available: true, executable: '/fixture/claude', sessionCount: 0 }];
  let clock = now;
  const calls: number[] = [];
  const answers: ProviderUsage[] = [];
  const cache = new ProviderCapabilities(initial, { health: async () => initial, onChange: () => {}, env: { CLAUDE_CODE_EFFORT_LEVEL: 'high' }, now: () => clock, claudeCredential: signedIn(),
    claudeUsage: async () => { calls.push(clock); return answers.shift() || { status: 'error', windows: [], reason: 'rate_limited' }; } });
  t.after(() => cache.stop());
  const minutes = async (value: number) => { clock += value * 60_000; await cache.refresh(); };
  answers.push({ status: 'available', windows: [{ id: 'five_hour', usedPercent: 5 }], updatedAt: new Date(clock).toISOString() });
  await cache.refresh();
  await minutes(1); await minutes(1);
  assert.equal(calls.length, 1); assert.equal(cache.list()[0].usage?.status, 'available');
  await minutes(1); // 3 minutes after the reading: read again, and 429
  assert.equal(calls.length, 2); assert.equal(cache.list()[0].usage?.reason, 'rate_limited'); assert.equal(cache.list()[0].usage?.windows[0].usedPercent, 5);
  await minutes(4); assert.equal(calls.length, 2);
  await minutes(1); assert.equal(calls.length, 3); // 5 minutes after the first 429
  await minutes(9); assert.equal(calls.length, 3);
  await minutes(1); assert.equal(calls.length, 4); // 10 minutes after the second
  await minutes(15); assert.equal(calls.length, 5); // capped at 15
  await minutes(15); assert.equal(calls.length, 6);
  answers.push({ status: 'error', windows: [], reason: 'unreachable' });
  await minutes(15); assert.equal(calls.length, 7);
  await minutes(1); assert.equal(calls.length, 8); // other failures keep the normal cadence
  await minutes(14); assert.equal(calls.length, 8); // an unreachable read between 429s keeps the 15-minute step
  await minutes(1); assert.equal(calls.length, 9);
  await minutes(15); assert.equal(calls.length, 10);
  answers.push({ status: 'available', windows: [{ id: 'five_hour', usedPercent: 6, resetsAt: new Date(clock + 16.5 * 60_000).toISOString() }], updatedAt: new Date(clock).toISOString() });
  await minutes(15); assert.equal(calls.length, 11);
  await minutes(1); assert.equal(calls.length, 11);
  await minutes(1); assert.equal(calls.length, 12); // a window that has reset is read again at once
  clock -= 3600_000; await cache.refresh(); assert.equal(calls.length, 13); // a clock set back never stretches the wait
});

test('another Claude sign-in is read at once and never shows the earlier account\'s quota', async t => {
  const initial: ProviderHealth[] = [{ provider: 'claude', available: true, executable: '/fixture/claude', sessionCount: 0 }];
  let clock = now;
  let account = 'aaaaaaaaaaaaaaaa';
  let expired = false;
  const calls: string[] = [];
  const answers: ProviderUsage[] = [];
  const available = (usedPercent: number): ProviderUsage => ({ status: 'available', windows: [{ id: 'five_hour', usedPercent, resetsAt: new Date(Date.now() + 3600_000).toISOString() }], updatedAt: new Date(clock).toISOString() });
  const cache = new ProviderCapabilities(initial, { health: async () => initial, onChange: () => {}, env: { CLAUDE_CODE_EFFORT_LEVEL: 'high' }, now: () => clock,
    claudeCredential: async () => expired ? { reason: 'not_signed_in', account } : { token: 'fixture-token', account },
    claudeUsage: async credential => { calls.push(credential.account!); return credential.token ? answers.shift() || { status: 'error', windows: [], reason: 'rate_limited' } : { status: 'unavailable', windows: [], reason: credential.reason }; } });
  t.after(() => cache.stop());
  const usage = () => cache.list()[0].usage!;
  const switchTo = async (next: string) => { account = next; clock += 60_000; await cache.refresh(); };

  answers.push(available(100));
  await cache.refresh();
  assert.equal(usage().windows[0].usedPercent, 100);
  answers.push(available(3));
  await switchTo('bbbbbbbbbbbbbbbb'); // within the three-minute wait of the first account
  assert.deepEqual(calls, ['aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb']); assert.equal(usage().status, 'available'); assert.equal(usage().windows[0].usedPercent, 3);

  await switchTo('cccccccccccccccc'); // the new account's first reading is rate limited
  assert.equal(usage().reason, 'rate_limited'); assert.deepEqual(usage().windows, []); assert.equal(usage().stale, undefined);
  clock += 60_000; await cache.refresh(); // and its backoff never brings the earlier quota back
  assert.equal(calls.length, 3); assert.deepEqual(usage().windows, []);

  answers.push(available(40));
  await switchTo('dddddddddddddddd');
  assert.equal(usage().windows[0].usedPercent, 40);
  expired = true;
  clock += 60_000; await cache.refresh(); // the same account with an expired token keeps its reading
  assert.equal(usage().windows[0].usedPercent, 40);
  clock += 3 * 60_000; await cache.refresh();
  assert.equal(usage().reason, 'not_signed_in'); assert.equal(usage().stale, true); assert.equal(usage().windows[0].usedPercent, 40);
  await switchTo('eeeeeeeeeeeeeeee'); // another sign-in whose token has expired
  assert.equal(usage().reason, 'not_signed_in'); assert.deepEqual(usage().windows, []);
});

test('a restarted cache drops the saved quota of another or unknown account when the first reading fails', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tower-usage-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const initial: ProviderHealth[] = [{ provider: 'claude', available: true, executable: '/fixture/claude', sessionCount: 0 }];
  const future = new Date(Date.now() + 3600_000).toISOString();
  const run = async (saved: object, account: string) => {
    await writeFile(join(directory, 'provider-usage.json'), JSON.stringify({ version: 1, providers: { claude: { updatedAt: new Date().toISOString(), windows: [{ id: 'five_hour', usedPercent: 87, windowMinutes: 300, resetsAt: future }], ...saved } } }));
    const cache = new ProviderCapabilities(initial, { health: async () => initial, onChange: () => {}, stateDir: directory, env: { CLAUDE_CODE_EFFORT_LEVEL: 'high' },
      claudeCredential: signedIn(account), claudeUsage: async () => ({ status: 'error', windows: [], reason: 'rate_limited' }) });
    await cache.refresh(); await cache.stop();
    return cache.list()[0].usage!.windows.map(window => window.usedPercent);
  };
  assert.deepEqual(await run({ account: 'aaaaaaaaaaaaaaaa' }, 'aaaaaaaaaaaaaaaa'), [87]);
  assert.deepEqual(await run({ account: 'aaaaaaaaaaaaaaaa' }, 'bbbbbbbbbbbbbbbb'), []);
  assert.deepEqual(JSON.parse(await readFile(join(directory, 'provider-usage.json'), 'utf8')).providers, {});
  assert.deepEqual(await run({}, 'aaaaaaaaaaaaaaaa'), []); // saved before accounts were recorded
});

test('the signed-in account is shown only as a masked email and a plan', async t => {
  assert.equal(maskEmail('karl@planetariumhq.com'), 'ka***@planetariumhq.com');
  assert.equal(maskEmail('ab@x.io'), 'a***@x.io');
  for (const value of ['', '@x.io', 'name@', 'a b@x.io', 3, undefined]) assert.equal(maskEmail(value), undefined);
  assert.deepEqual(parseCodexAccount({ account: { type: 'apiKey' } }), { plan: 'api_key' });
  assert.deepEqual(parseCodexAccount({ account: { type: 'chatgpt', email: null, planType: 'team' } }), { plan: 'team' });
  assert.equal(parseCodexAccount({ account: { type: 'amazonBedrock', usesCodexManagedCredentials: true } }), undefined);
  assert.equal(parseCodexAccount({ account: null, requiresOpenaiAuth: true }), undefined);
  assert.equal(parseCodexAccount({ account: { type: 'chatgpt', email: 'x', planType: 'Not a plan!' } }), undefined);

  const stored = await readClaudeCredential({ platform: 'linux', signal: signal(), readJson: async () => ({ claudeAiOauth: { ...credential.claudeAiOauth, subscriptionType: 'max' } }) });
  assert.equal(stored.stored, true); assert.equal(stored.plan, 'max');
  const explicit = await readClaudeCredential({ platform: 'linux', signal: signal(), env: { CLAUDE_CODE_OAUTH_TOKEN: 'explicit-oauth-token', CLAUDE_CODE_OAUTH_SCOPES: 'user:profile' }, readJson: async () => credential });
  assert.equal(explicit.stored, undefined);

  const directory = await mkdtemp(join(tmpdir(), 'tower-claude-profile-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  assert.equal(await readClaudeEmail({ CLAUDE_CONFIG_DIR: directory }), undefined);
  await writeFile(join(directory, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'first.person@example.com', accountUuid: 'private-uuid' }, projects: {} }));
  assert.equal(await readClaudeEmail({ CLAUDE_CONFIG_DIR: directory }), 'fi***@example.com');
  await writeFile(join(directory, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'second.person@example.org' } }));
  assert.equal(await readClaudeEmail({ CLAUDE_CONFIG_DIR: directory }), 'se***@example.org'); // a new /login shows at the next reading

  const initial: ProviderHealth[] = [{ provider: 'claude', available: true, executable: '/bin/claude', sessionCount: 0 }];
  const read = async (fromStorage: boolean) => {
    const cache = new ProviderCapabilities(initial, { health: async () => initial, onChange: () => {}, env: { CLAUDE_CODE_EFFORT_LEVEL: 'high' },
      claudeCredential: async () => ({ token: 'fixture-token', account: 'aaaaaaaaaaaaaaaa', ...(fromStorage ? { stored: true, plan: 'max' } : {}) }),
      claudeUsage: async () => ({ status: 'unavailable', windows: [], reason: 'no_data' }), claudeEmail: async () => 'ka***@example.com' });
    await cache.refresh(); await cache.stop();
    return cache.list()[0].account;
  };
  assert.deepEqual(await read(true), { email: 'ka***@example.com', plan: 'max' });
  assert.equal(await read(false), undefined, 'an environment token may be another account than the stored profile');
});

test('when a Claude sign-in ends is read from its own record, and nothing else of the record comes along', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tower-login-end-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'claude'));
  const env = { CLAUDE_CONFIG_DIR: join(directory, 'claude'), CLAUDE_CODE_EFFORT_LEVEL: 'high' };
  const ends = Date.now() + 20 * 86_400_000, at = new Date(ends).toISOString();
  const write = (oauth: object) => writeFile(join(directory, 'claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { ...credential.claudeAiOauth, refreshTokenExpiresAt: ends, ...oauth } }));
  const read = (over: object = {}) => readClaudeCredential({ platform: 'linux', signal: signal(), env, ...over });
  await write({});
  assert.equal((await read()).loginEndsAt, at);
  await write({ expiresAt: 1 });
  const waiting = await read();
  assert.deepEqual([waiting.token, waiting.reason, waiting.loginEndsAt], [undefined, 'no_data', at], 'an access token that only waits to be renewed ends no sign-in');
  await write({ expiresAt: 1, refreshTokenExpiresAt: 2 });
  assert.equal((await read()).reason, 'not_signed_in', 'neither can be used any more');
  await write({ expiresAt: 1, refreshTokenExpiresAt: undefined });
  assert.equal((await read()).reason, 'not_signed_in', 'nothing says it can still be renewed');
  for (const refreshTokenExpiresAt of [undefined, null, 'soon', 0, -1, Number.MAX_VALUE]) {
    await write({ refreshTokenExpiresAt });
    assert.equal((await read()).loginEndsAt, undefined, `${refreshTokenExpiresAt} is no date`);
  }
  await write({});
  assert.equal((await read({ env: { ...env, CLAUDE_CODE_OAUTH_TOKEN: 'explicit-oauth-token', CLAUDE_CODE_OAUTH_SCOPES: 'user:profile' } })).loginEndsAt, undefined, 'a token from the environment is another sign-in');
  const kept = Date.now() + 3 * 86_400_000;
  const fromKeychain = await read({ platform: 'darwin', keychain: async () => JSON.stringify({ claudeAiOauth: { ...credential.claudeAiOauth, refreshTokenExpiresAt: kept } }) });
  assert.equal(fromKeychain.loginEndsAt, new Date(kept).toISOString(), 'the record Claude Code itself uses decides');

  const initial: ProviderHealth[] = [{ provider: 'claude', available: true, executable: '/fixture/claude', sessionCount: 0 }];
  const cache = new ProviderCapabilities(initial, { health: async () => initial, onChange: () => {}, env, stateDir: directory, claudeCredential: signal => readClaudeCredential({ platform: 'linux', signal, env }),
    claudeUsage: async () => ({ status: 'error', windows: [], reason: 'unreachable' }) });
  await cache.refresh(); await cache.stop();
  assert.equal(cache.list()[0].loginEndsAt, at, 'known even when the quota is not');
  assert.doesNotMatch(JSON.stringify([cache.list(), cache.reading('claude')]), /private-|[a-f0-9]{16}/);

  await write({ expiresAt: 1 });
  const waits = new ProviderCapabilities(initial, { health: async () => initial, onChange: () => {}, env, claudeCredential: signal => readClaudeCredential({ platform: 'linux', signal, env }) });
  await waits.refresh(); await waits.stop();
  assert.notEqual(providerLogin(waits.list()[0]), 'missing', 'the computer\'s card asks for no new sign-in');
  assert.equal(waits.list()[0].loginEndsAt, at);
});

test('what a reading itself says of a sign-in is told apart from the quota still shown beside it', async t => {
  const initial: ProviderHealth[] = [{ provider: 'codex', available: true, executable: '/fixture/codex', sessionCount: 0 }];
  let answer: () => Promise<{ usage: ProviderUsage }> = async () => ({ usage: parseCodexUsage({ rateLimits: { primary: { usedPercent: 45 } } }) });
  let health = async () => initial, now = Date.parse('2026-12-25T00:00:00Z');
  const cache = new ProviderCapabilities(initial, { health: () => health(), onChange: () => {}, read: () => answer(), now: () => now });
  t.after(() => cache.stop());
  assert.equal(cache.reading('codex'), undefined, 'nothing was read yet');
  await cache.refresh();
  assert.deepEqual(loginReading(cache.reading('codex')), { state: 'ok', readAt: '2026-12-25T00:00:00.000Z' });
  answer = async () => { now += 5_000; throw new Error('unreachable'); };
  now += 60_000;
  await cache.refresh();
  assert.equal(providerLogin(cache.list()[0]), 'ok', 'the quota read before is still shown');
  assert.deepEqual(loginReading(cache.reading('codex')), { state: 'unknown', readAt: '2026-12-25T00:01:00.000Z' }, 'which says nothing about the sign-in now');
  answer = async () => ({ usage: { status: 'unavailable', windows: [], reason: 'not_signed_in' } });
  await cache.refresh();
  assert.equal(loginReading(cache.reading('codex'))?.state, 'missing');
  health = async () => { throw new Error('no health'); };
  await cache.refresh();
  assert.equal(cache.reading('codex'), undefined, 'a round that failed as a whole leaves no older observation');
});

test('a Codex that is being updated is not asked, so it neither is signed in nor signed out', async t => {
  const initial: ProviderHealth[] = [{ provider: 'codex', available: true, executable: '/fixture/codex', sessionCount: 0 }];
  let answer: { usage: ProviderUsage } | undefined = { usage: { status: 'unavailable', windows: [], reason: 'not_signed_in' } };
  const cache = new ProviderCapabilities(initial, { health: async () => initial, onChange: () => {}, unlessUpdating: async () => answer as never });
  t.after(() => cache.stop());
  await cache.refresh();
  assert.equal(loginReading(cache.reading('codex'))?.state, 'missing');
  answer = undefined;
  await cache.refresh();
  assert.equal(providerLogin(cache.list()[0]), 'missing', 'what was read before is still shown');
  assert.equal(loginReading(cache.reading('codex'))?.state, 'unknown');
});
