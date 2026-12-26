import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { apiCatalog, FILE_ROUTES, isFileRoute } from '../../server/tower-tools/api-catalog.js';
import { ACTIONS } from '../../shared/api/actions.js';
import { OPERATIONS } from '../../shared/api/operations.js';

/** Where Tower's HTTP routes are matched. */
const SOURCES = ['server/http/server.ts', 'server/link/routes.ts', 'server/master/routes.ts'];

/** Routes an agent never calls, and why. Anything else a page can call must be in the catalog. */
const NOT_FOR_AGENTS = new Map<string, string>([
  ['/api/health', 'liveness, not an operation'],
  ['/api/bootstrap', 'the page token; the tools send it themselves'],
  ['/api/auth/status', 'sign-in state of a browser'],
  ['/api/auth/login', 'sign-in of a browser'],
  ['/api/auth/logout', 'sign-out of a browser'],
  ['/api/events', 'the live stream; tower_query reads it'],
  ['/api/events/scope', 'a page changing which sessions its live stream holds'],
  ['/api/sessions/resume-candidates', 'the trigger editor\'s session choices; sessions.list serves agents'],
  ['/api/master/events', 'the master page\'s live stream'],
  ['/api/workspace/terminals/{}/events', 'a terminal\'s live stream; terminal_read reads it'],
  ['/api/workspace/terminals/{}/socket', 'a terminal tab\'s WebSocket; agents use the input route and terminal_read'],
  ['/api/?:nodes/{}/workspace/terminals/{}/socket', 'the same WebSocket for a joined computer\'s terminal tab'],
  ['/api/master/presence', 'a page saying it shows the master'],
  ['/api/master/approval-notice', 'the master host telling the owner an approval still waits; only its own caller secret passes'],
  ['/api/master/directives/{}', 'a page answering a screen command'],
  ['/api/master/voice/audio/{}', 'audio a page plays'],
  ...['on', 'off', 'presence', 'token', 'usage', 'request', 'activity', 'finished', 'played', 'progress', 'missed'].map(action => [`/api/master/voice/${action}`, 'the page\'s microphone and speaker'] as [string, string]),
  ['/api/nodes/{}/{}', 'the joined-computer prefix; every route takes it through node'],
  ...['settings','session','sharing','session-connect','session-disconnect','session-reallow','initialize','unlock','lock','password','create','remove','trust','untrust','preview','import','view-unlock','value','value-update','view-lock'].map(action => [`/api/secrets/${action}`, 'dedicated owner Vault input; agents use run-scoped reference-only secret MCP tools'] as [string, string]),
  ['/api/runs/{}/take-back', 'puts a waiting message back into the owner\'s composer; agents have runs/{}/cancel'],
  ['/api/runs/{}/denials/{}/approve', 'overrules the provider\'s reviewer; only the owner\'s own page does'],
  ['/api/runs/{}/tasks/{}/stop', 'ends one background task of a running turn; only the owner\'s own page does'],
  ['/api/runs/{}/tasks/{}/output', 'the log of such a task may hold what a command printed; only the owner\'s own page reads it'],
  ['/api/auth/credentials', 'the login password also opens the secret vault; only the owner\'s own page changes it'],
  ...['/api/remote-mcp', '/api/remote-mcp/create', '/api/remote-mcp/revoke'].map(route => [route, 'keys of the owner\'s outside MCP clients; only the owner\'s own page makes or revokes them'] as [string, string]),
]);

/** `(a|b)` alternatives expanded, and parameters (`{id}` or a capturing pattern) written `{}`. */
function expand(route: string): string[] {
  const group = /\(([^()]*)\)(\?)?/.exec(route);
  if (!group) return [route];
  const options = group[1]!.split('|').concat(group[2] ? [''] : []);
  return options.flatMap(option => expand(route.slice(0, group.index) + option + route.slice(group.index + group[0].length)));
}

function sourceRoutes(text: string): string[] {
  const routes = new Set<string>();
  for (const [, literal] of text.matchAll(/(?:(?:path|local) === |case )'(\/api\/[^']+)'/g)) routes.add(literal!);
  // A route kept in a constant, compared by name.
  for (const [, name, literal] of text.matchAll(/const ([A-Z_]+) = '(\/api\/[^']+)'/g)) if (new RegExp(`path === ${name}\\b`).test(text)) routes.add(literal!);
  // A route of a joined computer answered here rather than passed on.
  for (const [, rest] of text.matchAll(/nodeRoute\[2\] === '([^']+)'/g)) routes.add(`/api/nodes/{}/${rest}`);
  for (const [, pattern] of text.matchAll(/\/\^(\\\/api\\\/.*?)\$\//g)) {
    const route = pattern!
      .replace('([a-z][a-zA-Z]*\\.[a-zA-Z]+)', '{}')
      .replace(/\\\//g, '/')
      .replace(/\((?:\?:)?nodes\/\[a-f0-9\]\{32\}\/\)\?/g, '')
      .replace(/\(\(\?:.*\)$/, '{}')
      .replace(/\((?:\[[^\]]+\](?:\{\d+\}|\+)?|\.\+|\[a-z\]\+\\\.\[a-zA-Z\]\+)\)/g, '{}')
      .replace(/\[[^\]]+\](?:\{\d+\}|\+)/g, '{}');
    for (const item of expand(route)) routes.add(item);
  }
  return [...routes];
}

function catalogRoutes(text: string): Set<string> {
  const routes = new Set<string>();
  for (const [token] of text.matchAll(/\/api\/[A-Za-z0-9/{}().|_-]+/g)) {
    for (const item of expand(token.replace(/\{[^}]*\}/g, '{}').replace(/\.$/, ''))) routes.add(item);
  }
  for (const name of Object.keys(OPERATIONS)) routes.add(`/api/v1/${name}`);
  return routes;
}

async function missingFrom(catalog: string): Promise<string[]> {
  const listed = catalogRoutes(catalog);
  const missing: string[] = [];
  // The actions on a conversation or run are matched from their definitions.
  const actions = Object.values(ACTIONS).map(({ path }) => `/api/${path.replace(/:\w+/g, '{}')}`);
  for (const routes of [actions, ...await Promise.all(SOURCES.map(async source => sourceRoutes(await readFile(source, 'utf8'))))]) {
    for (const route of routes) {
      if (route === '/api/v1/{}' || NOT_FOR_AGENTS.has(route) || listed.has(route)) continue;
      missing.push(route);
    }
  }
  return missing;
}

test('the route catalog the master and the owner\'s agents read lists every route the pages can call', async () => {
  assert.deepEqual(await missingFrom(apiCatalog()), [], 'add these to server/tower-tools/api-catalog.ts, or to NOT_FOR_AGENTS with the reason');
  const listed = catalogRoutes(apiCatalog());
  for (const route of FILE_ROUTES) assert.ok(listed.has(route.replace('{id}', '{}')), route);
  assert.ok(isFileRoute('/api/attachments/abc') && isFileRoute('/api/backup/export') && isFileRoute('/api/workspace/media') && isFileRoute('/api/workspace/download') && !isFileRoute('/api/attachments/a/b') && !isFileRoute('/api/backup') && !isFileRoute('/api/workspace/file'));
});

test('a route left out of the catalog is noticed, whether matched by literal, pattern, constant or for a joined computer', async () => {
  const without = (catalog: string, ...lines: RegExp[]) => catalog.split('\n').filter(line => !lines.some(pattern => pattern.test(line))).join('\n');
  const catalog = apiCatalog();
  assert.deepEqual(await missingFrom(without(catalog, /\/api\/auto-prompt-suggestions/)), ['/api/auto-prompt-suggestions']);
  assert.deepEqual(await missingFrom(without(catalog, /\/api\/remote\/exclusions/)), ['/api/remote/exclusions', '/api/nodes/{}/view']);
  assert.ok((await missingFrom(without(catalog, /\/api\/skills\/pin/))).includes('/api/skills/pin'));
  assert.ok((await missingFrom(without(catalog, /\/api\/backup\/\(run/))).includes('/api/backup/run'));
  assert.deepEqual(await missingFrom(without(catalog, /\/compaction|\/steer/)), ['/api/sessions/{}/compaction', '/api/sessions/{}/compaction/cancel', '/api/runs/{}/steer', '/api/sessions/{}/compaction']);
});


test('agents are not offered the login password change or the vault\'s value routes', () => {
  const listed = catalogRoutes(apiCatalog());
  for (const route of ['/api/auth/credentials', '/api/secrets/view-unlock', '/api/secrets/value', '/api/secrets/value-update', '/api/secrets/view-lock', '/api/secrets/update']) assert.equal(listed.has(route), false, route);
});

test('the catalog scanner recognizes the camelCase operation matcher', () => {
  assert.deepEqual(sourceRoutes(String.raw`const operation = path.match(/^\/api\/v1\/([a-z][a-zA-Z]*\.[a-zA-Z]+)$/);`), ['/api/v1/{}']);
  assert.ok(catalogRoutes(apiCatalog()).has('/api/v1/autoPrompt.submit'));
});

test('retention routes describe their owner-only access and separate cold backup boundary', () => {
  const catalog = apiCatalog();
  assert.match(catalog, /Session retention \(owner pages only; master, local agents and run-capability callers are refused\)/);
  assert.match(catalog, /GET \/api\/retention\/bundles\/\{bundleId\}\/files\/\{fileName\}/);
  assert.match(catalog, /path a relative directory without traversal or symlinks/);
  assert.match(catalog, /Cold bundles are not included in settings backups/);
  assert.match(catalog, /Close session remains hide-only/);
  assert.equal(isFileRoute('/api/retention/export'), false, 'cold exports return status for a directory operation, not a download body');
});


