import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { APP_VERSION } from '../../shared/app-identity.js';

const root = join(import.meta.dirname, '..', '..');

const STATE = 'requires a state directory.';
/** How each way to start Tower answers when it was started wrong: before it loads or touches anything. */
const REFUSED: ReadonlyArray<readonly [args: string[], says: string]> = [
  [['--sessions-mcp'], 'The session tools require a state directory.'], [['--todos-mcp', 'a', 'b'], 'The todo tools require a state directory.'],
  [['--tower-mcp'], `Tower MCP ${STATE}`], [['--secrets-mcp', ''], `Secrets MCP ${STATE}`], [['--slack-mcp', 'a'], 'Slack MCP requires a state directory and workflow ID.'],
  [['--master-mcp'], 'The master tools require a state directory.'], [['--runner-worker', ''], `Runner worker ${STATE}`], [['--terminal-host', 'a', 'b'], `Terminal host ${STATE}`],
  [['--turn-host', 'a'], 'Turn host requires a state directory and a revision.'], [['--master-host'], `Master host ${STATE}`], [['--review-files-mcp'], 'The review file tools require a scope file.'],
  [['--update-helper', 'a', '1.0.0', '8000', '--again'], 'The update helper requires a state directory, a version and a port.'],
  [['mcp', '--state-dir'], 'Usage: agent-session-tower mcp [--state-dir <path>]'],
  // An update helper of 1.125–1.137.x goes on only on this answer (see cli-options.ts).
  [['--storage-contract'], 'Unknown option: --storage-contract. Run with --help for usage.'],
];

// Node 22 warns of its own SQLite whenever that is loaded.
const env = { ...process.env, NODE_NO_WARNINGS: '1' };
const run = (args: string[], node: string[] = []) => new Promise<{ code: unknown; stdout: string; stderr: string }>(resolve => {
  execFile(process.execPath, ['--import', 'tsx', ...node, join(root, 'server/index.ts'), ...args], { cwd: root, env }, (error, stdout, stderr) => { resolve({ code: error?.code ?? 0, stdout, stderr }); });
});

test('a process started wrong says what it needs and ends as failed', async () => {
  for (const [args, says] of REFUSED) assert.deepEqual(await run(args), { code: 1, stdout: '', stderr: `Agent Session Tower: ${says}\n` }, args.join(' '));
  assert.deepEqual(await run(['--version']), { code: 0, stdout: `${APP_VERSION}\n`, stderr: '' });
  assert.match((await run(['run', '--help'])).stdout, /^Agent Session Tower .+\n\nUsage: agent-session-tower \[run\] \[options\]\n/);
});

test('--version answers only for an installation whose every lasting process can load', async () => {
  // As with a file or a package left out of a release: nothing that is resolved to it loads.
  const without = (missing: string) => ['--import', `data:text/javascript,${encodeURIComponent(`import { registerHooks } from 'node:module';
    registerHooks({ resolve(name, context, next) { const found = next(name, context); if (found.url === ${JSON.stringify(missing)} || name === ${JSON.stringify(missing)}) throw new Error('left out'); return found; } });`)}`];
  const parts = ['server/web.ts', 'server/runs/worker.ts', 'server/terminals/host.ts', 'server/master/host.ts', 'server/turns/host.ts'].map(path => pathToFileURL(join(root, path)).href);
  // The last is a package only the worker uses.
  const answers = await Promise.all([...parts, 'croner'].map(async missing => [missing, await run(['--version'], without(missing))] as const));
  for (const [missing, answer] of answers) assert.deepEqual(answer, { code: 1, stdout: '', stderr: 'Agent Session Tower: left out\n' }, missing);
});

test('a process loads only what it runs: the entry nothing but the choice, and the hosts that stay no package', async () => {
  const { metafile } = await build({ entryPoints: [join(root, 'server/index.ts')], absWorkingDir: root, bundle: true, write: false, metafile: true, platform: 'node', format: 'esm', packages: 'external', outdir: 'unused', logLevel: 'silent' });
  /** Everything `from` loads at once: what it imports, not what it loads when it needs it. */
  const loads = (from: string) => {
    const files = new Set([from]);
    for (const file of files) for (const { path, kind, external } of metafile.inputs[file]?.imports ?? []) if (kind !== 'dynamic-import' && !(external && path.startsWith('node:'))) files.add(path);
    return files;
  };
  assert.deepEqual([...loads('server/index.ts')].sort(), ['server/cli-options.ts', 'server/index.ts', 'server/sessions/launch-env.ts', 'server/state-dir.ts', 'shared/app-identity.ts']);
  // They stay for as long as a shell or a turn does, beside the worker and the web.
  for (const host of ['server/turns/host.ts', 'server/terminals/host.ts']) {
    assert.ok(metafile.inputs[host], host);
    assert.deepEqual([...loads(host)].filter(path => !/^(?:server|shared)\//.test(path)), [], host);
  }
});
