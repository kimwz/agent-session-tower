import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ModelOption, Provider, ProviderAccount, ProviderHealth, ProviderUsage, UsageWindow } from '../../shared/types.js';
import { CLAUDE_EFFORT_LEVELS, validEffort, validModelId } from './models.js';
import { RequestRefused, stdioClient } from './codex-app-server.js';
import { CLAUDE_ALIASES, CLAUDE_EFFORTS, ClaudeModelCatalog, type readClaudeModels } from './claude-models.js';
import { APP_TITLE, APP_VERSION, LEGACY_APP_NAME } from '../../shared/app-identity.js';
import { readPrivateJson, writePrivateJson } from '../stores/private-json.js';
import { claudeStorage, oauthOf, readClaudeStore, systemKeychain } from './claude-accounts/storage.js';

const execute = promisify(execFile);
const MAX_JSON = 2 * 1024 * 1024;
type Json = Record<string, unknown>;
export type Capabilities = Pick<ProviderHealth, 'usage' | 'account' | 'loginEndsAt' | 'models' | 'defaultModel' | 'efforts' | 'defaultEffort'>;
type Reason = 'not_signed_in' | 'not_supported' | 'credentials_unavailable' | 'rate_limited' | 'unreachable' | 'no_data';
const object = (value: unknown): Json | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
const timestamp = (value: unknown): string | undefined => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : undefined;
/** A stored time in milliseconds; one that is no time at all is none, never a guess. */
const isoTime = (value: unknown): string | undefined => typeof value === 'number' && value > 0 && value <= 8.64e15 ? new Date(value).toISOString() : undefined;
const percentage = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
const unavailable = (reason: Reason): ProviderUsage => ({ status: reason === 'unreachable' || reason === 'rate_limited' ? 'error' : 'unavailable', windows: [], reason });
const copyModel = (model: ModelOption): ModelOption => ({ ...model, ...(model.efforts ? { efforts: model.efforts.map(effort => ({ ...effort })) } : {}) });

/** `ka***@example.com`: enough for the owner to tell accounts apart, without the address itself. */
export function maskEmail(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 320 || /\s/.test(value)) return undefined;
  const at = value.lastIndexOf('@');
  if (at < 1 || at === value.length - 1) return undefined;
  return `${value.slice(0, at > 2 ? 2 : 1)}***${value.slice(at)}`;
}
const planId = (value: unknown): string | undefined => typeof value === 'string' && /^[a-z0-9_]{1,40}$/.test(value) ? value : undefined;
const accountOrNone = (email?: string, plan?: string): ProviderAccount | undefined =>
  email || plan ? { ...(email ? { email } : {}), ...(plan ? { plan } : {}) } : undefined;

/** The masked email and plan of Codex's sign-in; tokens and other account details stay private. */
export function parseCodexAccount(value: unknown): ProviderAccount | undefined {
  const account = object(object(value)?.account);
  if (account?.type === 'apiKey') return { plan: 'api_key' };
  return account?.type === 'chatgpt' ? accountOrNone(maskEmail(account.email), planId(account.planType)) : undefined;
}

/** Copy only quota windows; account identity, credit balances and tokens stay private. */
export function parseCodexUsage(value: unknown, now = Date.now()): ProviderUsage {
  const root = object(value);
  const limits = object(object(root?.rateLimitsByLimitId)?.codex) || object(root?.rateLimits);
  const windows: UsageWindow[] = [];
  for (const id of ['primary', 'secondary']) {
    const window = object(limits?.[id]);
    if (!window || !percentage(window.usedPercent)) continue;
    const duration = window.windowDurationMins;
    const resets = typeof window.resetsAt === 'number' && Number.isFinite(window.resetsAt) ? window.resetsAt * 1000 : NaN;
    const resetsAt = Number.isFinite(resets) && Math.abs(resets) <= 8.64e15 ? new Date(resets).toISOString() : undefined;
    windows.push({ id, usedPercent: window.usedPercent,
      ...(typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? { windowMinutes: duration } : {}),
      ...(resetsAt ? { resetsAt } : {}) });
  }
  return quota(windows, now);
}

export function parseClaudeUsage(value: unknown, now = Date.now()): ProviderUsage {
  const root = object(value);
  const windows: UsageWindow[] = [];
  const durations: Record<string, number> = { five_hour: 300, seven_day: 10080, seven_day_sonnet: 10080, seven_day_opus: 10080 };
  for (const [id, windowMinutes] of Object.entries(durations)) {
    const window = object(root?.[id]);
    if (!window || !percentage(window.utilization)) continue;
    const resetsAt = timestamp(window.resets_at);
    windows.push({ id, usedPercent: window.utilization, windowMinutes, ...(resetsAt ? { resetsAt } : {}) });
  }
  return quota(windows, now);
}

function quota(windows: UsageWindow[], now: number): ProviderUsage {
  if (!windows.length) return { ...unavailable('no_data'), updatedAt: new Date(now).toISOString() };
  // An elapsed reset is not proof that usage is zero. Keep the observation marked stale.
  const stale = windows.some(window => window.resetsAt && Date.parse(window.resetsAt) <= now);
  return { status: stale ? 'unavailable' : 'available', windows, updatedAt: new Date(now).toISOString(),
    ...(stale ? { stale: true, reason: 'no_data' } : {}) };
}

export function parseCodexModels(value: unknown): Pick<Capabilities, 'models' | 'defaultModel'> {
  const entries = object(value)?.data;
  if (!Array.isArray(entries)) return { models: [] };
  const models = new Map<string, ModelOption>();
  let defaultModel: string | undefined;
  for (const entry of entries) {
    const item = object(entry);
    if (!item || item.hidden === true || !validModelId(item.model)) continue;
    const id = item.model;
    const efforts = Array.isArray(item.supportedReasoningEfforts) ? item.supportedReasoningEfforts.map(object)
      .filter((option): option is Json => !!option && validEffort(option.reasoningEffort)).slice(0, 12)
      .map(option => ({ id: option.reasoningEffort as string, ...(typeof option.description === 'string' ? { description: option.description.slice(0, 300) } : {}) })) : undefined;
    const defaultEffort = efforts?.some(effort => effort.id === item.defaultReasoningEffort) ? item.defaultReasoningEffort as string : undefined;
    models.set(id, { id, label: typeof item.displayName === 'string' ? item.displayName.slice(0, 160) : id,
      ...(typeof item.description === 'string' ? { description: item.description.slice(0, 300) } : {}),
      ...(efforts ? { efforts } : {}), ...(defaultEffort ? { defaultEffort } : {}) });
    if (item.isDefault === true) defaultModel = id;
  }
  return { models: [...models.values()], ...(defaultModel ? { defaultModel } : {}) };
}

async function privateJson(path: string): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > MAX_JSON) throw new Error('invalid_private_file');
    return JSON.parse(await file.readFile('utf8'));
  } finally { await file.close(); }
}

export { claudeStorage };

type CredentialReaderOptions = {
  env?: NodeJS.ProcessEnv; platform?: string; signal: AbortSignal;
  readJson?: (path: string) => Promise<unknown>;
  keychain?: (account: string, service: string, signal: AbortSignal) => Promise<string>;
};

/**
 * A signed-in Claude account: its token, and an opaque fingerprint that tells a different sign-in apart without keeping either secret.
 * `stored` marks a sign-in from Claude Code's own storage, whose profile its global configuration describes; `plan` is its subscription.
 * `renews` marks one whose access token has expired or soon will: the next Claude Code to start renews it.
 * `loginEndsAt` is when the sign-in itself ends, after which nothing renews it.
 */
export type ClaudeCredential = { token?: string; account?: string; reason?: Reason; stored?: boolean; plan?: string; renews?: true; loginEndsAt?: string };
// Claude Code renews a token some minutes before it expires; this leaves room around that.
const RENEWS_WITHIN = 15 * 60_000;
// A token refresh also changes it; that only costs one early reading.
export const accountOf = (secret: string): string => createHash('sha256').update(`tower-claude-account:${secret}`).digest('hex').slice(0, 16);
const ACCOUNT = /^[a-f0-9]{16}$/;

/** The environment selects a sign-in other than Claude Code's own stored one: an API key, another provider, a token. */
export function claudeEnvironmentSignIn(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.CLAUDE_CODE_OAUTH_TOKEN) || accountFromEnvironment(env);
}
const accountFromEnvironment = (env: NodeJS.ProcessEnv): boolean => Boolean(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR || env.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR
  || ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_SIMPLE'].some(key => env[key] === '1' || env[key] === 'true')
  || env.ANTHROPIC_BASE_URL && env.ANTHROPIC_BASE_URL.replace(/\/$/, '') !== 'https://api.anthropic.com');

/** A stored `claudeAiOauth` record as a credential: usable token, or why not. */
export function credentialOf(oauth: Record<string, unknown> | undefined, now = Date.now()): ClaudeCredential {
  if (!oauth || typeof oauth.accessToken !== 'string' || !oauth.accessToken || /[\r\n]/.test(oauth.accessToken)) return { reason: 'not_signed_in' };
  // The refresh token outlives each access token, so the fingerprint changes less often.
  const account = accountOf(typeof oauth.refreshToken === 'string' && oauth.refreshToken ? oauth.refreshToken : oauth.accessToken);
  const plan = planId(oauth.subscriptionType);
  const loginEndsAt = isoTime(oauth.refreshTokenExpiresAt);
  const stored = { account, stored: true, ...(plan ? { plan } : {}), ...(loginEndsAt ? { loginEndsAt } : {}), ...(typeof oauth.expiresAt === 'number' && oauth.expiresAt - now <= RENEWS_WITHIN ? { renews: true as const } : {}) };
  // Out of a usable token until the next Claude Code renews it; without a day of its end, nothing says the sign-in still can be.
  if (typeof oauth.expiresAt === 'number' && oauth.expiresAt <= now) return { reason: loginEndsAt && Date.parse(loginEndsAt) > now ? 'no_data' : 'not_signed_in', ...stored };
  if (!Array.isArray(oauth.scopes) || !oauth.scopes.includes('user:profile')) return { reason: 'not_supported', ...stored };
  return { token: oauth.accessToken, ...stored };
}

/** Read the same native storage, without refresh, permission changes or copies. */
export async function readClaudeCredential(options: CredentialReaderOptions): Promise<ClaudeCredential> {
  const env = options.env || process.env;
  // Match native auth precedence: an explicit account must never fall through to
  // the unrelated personal subscription stored on this machine.
  if (accountFromEnvironment(env)) return { reason: 'not_supported' };
  if (env.CLAUDE_CODE_OAUTH_TOKEN) {
    if (!env.CLAUDE_CODE_OAUTH_SCOPES?.split(/\s+/).includes('user:profile')) return { reason: 'not_supported' };
    return /[\r\n]/.test(env.CLAUDE_CODE_OAUTH_TOKEN) ? { reason: 'credentials_unavailable' } : { token: env.CLAUDE_CODE_OAUTH_TOKEN, account: accountOf(env.CLAUDE_CODE_OAUTH_TOKEN) };
  }
  const keychain = options.keychain;
  const reading = await readClaudeStore({ env, signal: options.signal, ...(options.platform ? { platform: options.platform } : {}),
    ...(keychain ? { keychain: { ...systemKeychain, read: (account, service, signal) => keychain(account, service, signal!) } } : {}), ...(options.readJson ? { readJson: options.readJson } : {}) });
  if (reading.kind === 'none') return { reason: 'not_signed_in' };
  if (reading.kind === 'unreadable') return { reason: 'credentials_unavailable' };
  return credentialOf(oauthOf(reading));
}

const MAX_CLAUDE_CONFIG = 32 * 1024 * 1024;
let claudeProfile: { path: string; mtimeMs: number; size: number; email?: string } | undefined;
/** The masked email of Claude Code's signed-in profile, from its global configuration; parsed again only after the file changes. */
export async function readClaudeEmail(env: NodeJS.ProcessEnv, home = homedir()): Promise<string | undefined> {
  const path = join(env.CLAUDE_CONFIG_DIR || home, '.claude.json');
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > MAX_CLAUDE_CONFIG) return undefined;
      if (claudeProfile?.path === path && claudeProfile.mtimeMs === info.mtimeMs && claudeProfile.size === info.size) return claudeProfile.email;
      const email = maskEmail(object(object(JSON.parse(await file.readFile('utf8')))?.oauthAccount)?.emailAddress);
      claudeProfile = { path, mtimeMs: info.mtimeMs, size: info.size, email };
      return email;
    } finally { await file.close(); }
  // best-effort: a missing or unreadable profile only leaves the email out.
  } catch { return undefined; }
}

/** The effort Claude Code applies without `--effort`: its environment override, then user settings. */
export async function readClaudeDefaultEffort(env: NodeJS.ProcessEnv, readJson: (path: string) => Promise<unknown> = privateJson): Promise<string | undefined> {
  const configured = env.CLAUDE_CODE_EFFORT_LEVEL;
  if (configured !== undefined) return CLAUDE_EFFORT_LEVELS.includes(configured) ? configured : undefined;
  const directory = (env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')).normalize('NFC');
  const level = object(await readJson(join(directory, 'settings.json')).catch(() => undefined))?.effortLevel;
  return typeof level === 'string' && CLAUDE_EFFORT_LEVELS.includes(level) ? level : undefined;
}

/** Copy only the configured model and effort; the rest of the native configuration stays private. */
export function parseCodexConfig(value: unknown): Pick<Capabilities, 'defaultModel' | 'defaultEffort'> {
  const config = object(object(value)?.config);
  return { ...(validModelId(config?.model) ? { defaultModel: config.model } : {}),
    ...(validEffort(config?.model_reasoning_effort) ? { defaultEffort: config.model_reasoning_effort } : {}) };
}

/** Reads the signed-in account's quota; `credential` skips reading the native storage again. */
export async function readClaudeUsage(options: CredentialReaderOptions & { fetch?: typeof fetch; credential?: ClaudeCredential; now?: () => number }): Promise<ProviderUsage> {
  options = { ...options, signal: AbortSignal.any([options.signal, AbortSignal.timeout(5000)]) };
  const credentials = options.credential || await readClaudeCredential(options);
  if (!credentials.token) return unavailable(credentials.reason || 'not_signed_in');
  try {
    const response = await (options.fetch || fetch)('https://api.anthropic.com/api/oauth/usage', {
      method: 'GET', redirect: 'error', signal: options.signal,
      headers: { Authorization: `Bearer ${credentials.token}`, 'anthropic-beta': 'oauth-2025-04-20', 'Content-Type': 'application/json' },
    });
    if (!response.ok) {
      await response.body?.cancel();
      return unavailable(response.status === 401 ? 'not_signed_in' : response.status === 403 || response.status === 404 ? 'not_supported' : response.status === 429 ? 'rate_limited' : 'unreachable');
    }
    const body = response.body;
    if (!body) return unavailable('no_data');
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        if (size > MAX_JSON) { await reader.cancel(); return unavailable('no_data'); }
        chunks.push(part.value);
      }
      return parseClaudeUsage(JSON.parse(Buffer.concat(chunks).toString('utf8')), options.now ? options.now() : Date.now());
    } finally { reader.releaseLock(); }
  } catch { return unavailable('unreachable'); }
}

function rpcReason(error: unknown): Reason {
  // Only Codex's own refusal says something about the account; a broken connection quotes whatever was printed.
  const message = error instanceof RequestRefused ? error.message : '';
  if (/unauthenticated|unauthorized|not.*logged|not.*signed|authentication|401/i.test(message)) return 'not_signed_in';
  if (/rate.limit|429/i.test(message)) return 'rate_limited';
  if (/unsupported|not.support|method.not.found|not.available.*account|requires.*ChatGPT/i.test(message)) return 'not_supported';
  return 'unreachable';
}

/** Isolated read-only app-server: no threads, prompts, auth refresh or settings calls. */
export async function readCodexCapabilities(executable: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<Capabilities> {
  signal = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
  if (signal.aborted) return { usage: unavailable('unreachable') };
  const child = spawn(executable, ['app-server', '--stdio'], { env, stdio: 'pipe', shell: false });
  child.stderr.resume(); // Native diagnostics can contain private account details.
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  const codex = stdioClient(child, { maxLine: MAX_JSON });
  const aborted = () => codex.close(new Error('unreachable'));
  signal.addEventListener('abort', aborted, { once: true });
  try {
    await codex.initialize({ name: LEGACY_APP_NAME, title: APP_TITLE, version: APP_VERSION });
    const [usage, account, models] = await Promise.all([
      codex.request('account/rateLimits/read', {}).then(parseCodexUsage).catch(error => unavailable(rpcReason(error))),
      // Without refreshToken: reading the account never refreshes the sign-in.
      // best-effort: a Codex without account/read only leaves the account out.
      codex.request('account/read', {}).then(parseCodexAccount).catch(() => undefined),
      (async () => {
        const data: unknown[] = [];
        let cursor: string | undefined;
        const cursors = new Set<string>();
        for (let page = 0; page < 5; page++) {
          const result = object(await codex.request('model/list', { includeHidden: false, limit: 100, ...(cursor ? { cursor } : {}) }));
          if (!Array.isArray(result?.data)) throw new Error('unreachable');
          data.push(...result.data);
          cursor = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined;
          if (!cursor || cursors.has(cursor)) break;
          cursors.add(cursor);
        }
        return parseCodexModels({ data });
      })().catch(() => ({})),
    ]);
    const config = await codex.request('config/read', {}).then(parseCodexConfig).catch(() => ({}));
    return { usage, ...(account ? { account } : {}), ...models, ...config };
  } catch (error) { return { usage: unavailable(rpcReason(error)) }; }
  finally {
    signal.removeEventListener('abort', aborted);
    child.stdin.end();
    child.kill('SIGTERM');
    const kill = setTimeout(() => child.kill('SIGKILL'), 1000); kill.unref();
    await closed;
    clearTimeout(kill);
  }
}

// Anthropic's usage endpoint answers 429 readily, and Claude Code and other Towers share its limit.
const CLAUDE_USAGE_INTERVAL = 3 * 60_000;
const CLAUDE_RATE_LIMIT_BACKOFF = [5 * 60_000, 10 * 60_000, 15 * 60_000];
const USAGE_FILE = 'provider-usage.json';
const PROVIDERS: readonly Provider[] = ['claude', 'codex'];

type SavedUsage = { usage: ProviderUsage; account?: string };
/** Last successful quota windows, whitelisted, with only the account fingerprint; only readings whose reset is still ahead. */
export function parseSavedUsage(value: unknown, now = Date.now()): Partial<Record<Provider, SavedUsage>> {
  const saved = object(object(value)?.providers);
  const result: Partial<Record<Provider, SavedUsage>> = {};
  for (const provider of PROVIDERS) {
    const entry = object(saved?.[provider]);
    const updatedAt = timestamp(entry?.updatedAt);
    if (!updatedAt || !Array.isArray(entry?.windows)) continue;
    const windows: UsageWindow[] = [];
    for (const item of entry.windows.slice(0, 8)) {
      const window = object(item);
      const resetsAt = timestamp(window?.resetsAt);
      if (!window || typeof window.id !== 'string' || !/^[a-z0-9_]{1,40}$/.test(window.id) || !percentage(window.usedPercent) || !resetsAt || Date.parse(resetsAt) <= now) continue;
      const minutes = window.windowMinutes;
      windows.push({ id: window.id, usedPercent: window.usedPercent, ...(typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0 ? { windowMinutes: minutes } : {}), resetsAt });
    }
    if (windows.length) result[provider] = { usage: { status: 'loading', windows, updatedAt, stale: true },
      ...(typeof entry.account === 'string' && ACCOUNT.test(entry.account) ? { account: entry.account } : {}) };
  }
  return result;
}

type CapabilityOptions = {
  health: () => Promise<ProviderHealth[]>;
  onChange: () => void;
  env?: NodeJS.ProcessEnv;
  intervalMs?: number;
  timeoutMs?: number;
  read?: (provider: ProviderHealth, signal: AbortSignal) => Promise<Capabilities>;
  /** Runs a probe that starts the CLI unless its update is under way; undefined then, and the last reading stays. */
  unlessUpdating?: <T>(provider: Provider, read: () => Promise<T>) => Promise<T | undefined>;
  /** Keeps the last successful quota readings here, so a restart shows them until a new reading arrives. */
  stateDir?: string;
  claudeCredential?: (signal: AbortSignal) => Promise<ClaudeCredential>;
  claudeUsage?: (credential: ClaudeCredential, signal: AbortSignal) => Promise<ProviderUsage>;
  claudeEmail?: (env: NodeJS.ProcessEnv) => Promise<string | undefined>;
  claudeModels?: typeof readClaudeModels;
  /** Each reading of Claude Code's own sign-in and its quota, for the saved accounts of this computer. */
  onClaudeReading?: (credential: ClaudeCredential, usage: ProviderUsage) => void;
  now?: () => number;
};

/** The CLIs are read this often, and up to so many times slower while a reading fails. */
const READING_MS = 60_000, MAX_SLOWDOWN = 5;
export const SLOWEST_READING_MS = READING_MS * MAX_SLOWDOWN;
/** One reading of a CLI, and when it began. */
export interface ProviderReading { at: number; health: ProviderHealth }

/** In-memory cache with one bounded read per provider, including on initial load. */
export class ProviderCapabilities {
  private providers: ProviderHealth[];
  private stopped = false;
  private refreshing?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private controller?: AbortController;
  private failures = 0;
  private claudeUsageAfter = 0;
  private claudeRateLimits = 0;
  private lastClaudeUsage?: ProviderUsage;
  /** Fingerprint of the account the shown Claude quota belongs to; undefined when unknown. */
  private claudeAccount?: string;
  private readonly claudeModels: ClaudeModelCatalog;
  private readonly readings = new Map<Provider, ProviderReading>();
  private readonly loaded?: Promise<void>;
  private saving: Promise<void> = Promise.resolve();
  private saved = '';
  constructor(initial: ProviderHealth[], private readonly options: CapabilityOptions) {
    const gate = options.unlessUpdating;
    this.claudeModels = new ClaudeModelCatalog({ read: options.claudeModels, now: () => this.now(), ...(gate ? { unlessUpdating: read => gate('claude', read) } : {}),
      onChange: () => { this.providers = this.withClaudeModels(this.providers); options.onChange(); } });
    this.providers = this.withClaudeModels(initial.map(provider => ({ ...provider, usage: { status: 'loading', windows: [] } })));
    if (options.stateDir) this.loaded = this.load(join(options.stateDir, USAGE_FILE)).catch(() => {});
  }
  /**
   * The list arrives on its own time, so it is put on last: a reading that began before it never brings the old one back.
   * Without an installed Claude Code nothing vouches for the versions.
   */
  private withClaudeModels(providers: ProviderHealth[]): ProviderHealth[] {
    return providers.map(provider => provider.provider === 'claude' ? { ...provider, models: (provider.available && provider.executable ? this.claudeModels.models : CLAUDE_ALIASES).map(copyModel) } : provider);
  }
  private async load(path: string): Promise<void> {
    let saved: Partial<Record<Provider, SavedUsage>>;
    try { saved = parseSavedUsage(await readPrivateJson(path, 64_000), this.now()); }
    catch { return; }
    if (this.stopped) return;
    this.claudeAccount = saved.claude?.account;
    this.providers = this.providers.map(provider => {
      const usage = saved[provider.provider]?.usage;
      return usage && !provider.usage?.windows.length ? { ...provider, usage } : provider;
    });
    if (Object.keys(saved).length) this.options.onChange();
  }
  private save(): void {
    if (!this.options.stateDir) return;
    const providers: Record<string, { windows: UsageWindow[]; updatedAt: string; account?: string }> = {};
    for (const provider of this.providers) {
      const usage = provider.usage;
      if (usage?.windows.length && usage.updatedAt) providers[provider.provider] = { windows: usage.windows, updatedAt: usage.updatedAt,
        ...(provider.provider === 'claude' && this.claudeAccount ? { account: this.claudeAccount } : {}) };
    }
    const data = JSON.stringify({ version: 1, providers });
    if (data === this.saved) return;
    this.saved = data;
    const path = join(this.options.stateDir, USAGE_FILE);
    this.saving = this.saving.then(() => writePrivateJson(path, data)).catch(() => { this.saved = ''; });
  }
  private now(): number { return this.options.now ? this.options.now() : Date.now(); }
  /**
   * Claude usage reads paced on their own: at most one per interval, and longer after 429s.
   * The local sign-in is checked every time, so another account is read at once and never shown an earlier account's quota.
   */
  private async readClaudeUsagePaced(executable: string, signal: AbortSignal): Promise<{ usage: ProviderUsage; sameAccount: boolean; account?: ProviderAccount; loginEndsAt?: string }> {
    const now = this.now();
    const credential = await (this.options.claudeCredential || (signal => readClaudeCredential({ env: this.options.env, signal })))(signal);
    if (signal.aborted) return { usage: unavailable('unreachable'), sameAccount: false };
    // Asked at once, while this is still the account signed in. Never while Claude Code would renew the sign-in: ending
    // that short-lived process could lose the renewed token and sign this computer out. The next turn renews it.
    void this.claudeModels.refresh(executable, credential.account, this.options.env || process.env, !credential.renews && credential.reason !== 'credentials_unavailable');
    // An environment token can belong to another account than the profile Claude Code keeps in its configuration.
    const account = credential.stored ? accountOrNone(await (this.options.claudeEmail || readClaudeEmail)(this.options.env || process.env), credential.plan) : undefined;
    const paced = await this.readClaudeQuota(credential, now, signal);
    if (!signal.aborted) this.options.onClaudeReading?.(credential, paced.usage);
    return { ...paced, ...(account ? { account } : {}), ...(credential.loginEndsAt ? { loginEndsAt: credential.loginEndsAt } : {}) };
  }
  private async readClaudeQuota(credential: ClaudeCredential, now: number, signal: AbortSignal): Promise<{ usage: ProviderUsage; sameAccount: boolean }> {
    const sameAccount = !!credential.account && credential.account === this.claudeAccount;
    if (!sameAccount) {
      this.lastClaudeUsage = undefined;
      this.claudeUsageAfter = 0;
      this.claudeRateLimits = 0;
      this.claudeAccount = credential.account;
    }
    const last = this.lastClaudeUsage;
    // A window that has reset needs a new reading; a clock set back never stretches the wait.
    const waiting = now < this.claudeUsageAfter && this.claudeUsageAfter - now <= CLAUDE_RATE_LIMIT_BACKOFF.at(-1)!;
    if (last && waiting && !last.windows.some(window => window.resetsAt && Date.parse(window.resetsAt) <= now)) return { usage: last, sameAccount };
    const usage = await (this.options.claudeUsage || ((credential, signal) => readClaudeUsage({ env: this.options.env, signal, credential })))(credential, signal);
    if (signal.aborted) return { usage, sameAccount };
    if (usage.reason === 'rate_limited') {
      this.claudeUsageAfter = now + CLAUDE_RATE_LIMIT_BACKOFF[Math.min(this.claudeRateLimits, CLAUDE_RATE_LIMIT_BACKOFF.length - 1)];
      this.claudeRateLimits++;
    } else if (usage.status === 'available') {
      this.claudeRateLimits = 0;
      this.claudeUsageAfter = now + CLAUDE_USAGE_INTERVAL;
    } else this.claudeUsageAfter = 0;
    this.lastClaudeUsage = usage;
    return { usage, sameAccount };
  }
  list(): ProviderHealth[] {
    const now = Date.now();
    return this.providers.map(provider => {
      const usage = provider.usage;
      const expired = usage?.windows.some(window => window.resetsAt && Date.parse(window.resetsAt) <= now);
      return { ...provider, ...(provider.models ? { models: provider.models.map(copyModel) } : {}), ...(provider.account ? { account: { ...provider.account } } : {}),
        ...(provider.efforts ? { efforts: provider.efforts.map(effort => ({ ...effort })) } : {}),
        ...(usage ? { usage: { ...usage, windows: usage.windows.map(window => ({ ...window })), ...(expired ? { status: 'unavailable' as const, stale: true, reason: 'no_data' } : {}) } } : {}) };
    });
  }
  /**
   * What the last reading itself said of a CLI, before `list` keeps earlier quota beside it: a quota shown from before says
   * nothing about the sign-in now. Undefined while there is none; without usage when the CLI could not be asked.
   */
  reading(provider: Provider): ProviderReading | undefined { return this.readings.get(provider); }
  start(): void { void this.refresh(); }
  refresh(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    return this.refreshing ||= this.read().finally(() => {
      this.refreshing = undefined;
      if (!this.stopped) {
        this.timer = setTimeout(() => { this.timer = undefined; void this.refresh(); }, (this.options.intervalMs || READING_MS) * Math.min(MAX_SLOWDOWN, 2 ** this.failures));
        this.timer.unref();
      }
    });
  }
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.controller?.abort();
    await Promise.all([this.refreshing, this.claudeModels.stop()]);
    await this.saving;
  }
  private async read(): Promise<void> {
    await this.loaded;
    if (this.stopped) return;
    this.controller = new AbortController();
    const timeout = setTimeout(() => this.controller?.abort(), this.options.timeoutMs || 12_000); timeout.unref();
    const signal = this.controller.signal, began = this.now();
    try {
      const health = await this.options.health();
      const results = await Promise.all(health.map(async provider => {
        let capabilities: Capabilities;
        // Only a reading of the same account may keep showing earlier windows.
        let sameAccount = true;
        let asked = true;
        try {
          if (!provider.available || !provider.executable) capabilities = { usage: unavailable('not_supported') };
          else if (this.options.read) capabilities = await this.options.read(provider, signal);
          else if (provider.provider === 'codex') {
            const read = () => readCodexCapabilities(provider.executable!, this.options.env || process.env, signal);
            const previous = this.providers.find(item => item.provider === 'codex');
            const answer = await (this.options.unlessUpdating ? this.options.unlessUpdating('codex', read) : read());
            asked = answer !== undefined;
            capabilities = answer ?? { usage: previous?.usage ?? { status: 'loading', windows: [] }, ...(previous?.account ? { account: previous.account } : {}) };
          }
          else {
            const [claude, defaultEffort] = await Promise.all([this.readClaudeUsagePaced(provider.executable, signal), readClaudeDefaultEffort(this.options.env || process.env)]);
            const usage = claude.usage;
            sameAccount = claude.sameAccount;
            capabilities = { usage, ...(claude.account ? { account: claude.account } : {}), ...(claude.loginEndsAt ? { loginEndsAt: claude.loginEndsAt } : {}), models: this.claudeModels.models.map(copyModel), efforts: CLAUDE_EFFORTS.map(effort => ({ ...effort })), ...(defaultEffort ? { defaultEffort } : {}) };
          }
        } catch { capabilities = { usage: unavailable('unreachable') }; sameAccount = provider.provider !== 'claude'; }
        this.readings.set(provider.provider, { at: began, health: asked ? { ...provider, ...capabilities } : provider });
        const previous = this.providers.find(item => item.provider === provider.provider);
        // Usage this sign-in cannot show (an API key, another provider) must not keep an earlier account's quota;
        // a CLI missing for a moment (while it updates) says nothing about the account.
        const unsupported = capabilities.usage?.reason === 'not_supported' && provider.available && !!provider.executable;
        if (capabilities.usage?.status !== 'available' && sameAccount && !unsupported && !capabilities.usage?.windows.length && previous?.usage?.windows.length) {
          capabilities.usage = { ...capabilities.usage!, windows: previous.usage.windows, updatedAt: previous.usage.updatedAt, stale: true };
        }
        return { ...provider, ...(previous?.models ? { models: previous.models, defaultModel: previous.defaultModel, ...(previous.efforts ? { efforts: previous.efforts } : {}),
          // A removed native setting must stop showing; keep the old value only when this read failed.
          ...(previous.defaultEffort && !capabilities.models ? { defaultEffort: previous.defaultEffort } : {}) } : {}), ...capabilities };
      }));
      if (!this.stopped) {
        this.providers = this.withClaudeModels(results);
        // A rate-limited Claude read has its own backoff and must not slow the other providers.
        this.failures = results.some(provider => provider.usage?.status === 'error' && !(provider.provider === 'claude' && provider.usage.reason === 'rate_limited')) ? this.failures + 1 : 0;
        this.save();
        this.options.onChange();
      }
    } catch {
      this.readings.clear();
      if (!this.stopped) {
        this.failures++;
        this.providers = this.providers.map(provider => ({ ...provider, usage: {
          ...unavailable('unreachable'), ...(provider.usage?.windows.length ? { windows: provider.usage.windows, updatedAt: provider.usage.updatedAt, stale: true } : {}),
        } }));
        this.options.onChange();
      }
    } finally { clearTimeout(timeout); this.controller = undefined; }
  }
}
