import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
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

const run = (args: string[]) => new Promise<{ code: unknown; stdout: string; stderr: string }>(resolve => {
  execFile(process.execPath, ['--import', 'tsx', join(root, 'server/index.ts'), ...args], { cwd: root }, (error, stdout, stderr) => { resolve({ code: error?.code ?? 0, stdout, stderr }); });
});

test('a process started wrong says what it needs and ends as failed', async () => {
  for (const [args, says] of REFUSED) assert.deepEqual(await run(args), { code: 1, stdout: '', stderr: `Agent Session Tower: ${says}\n` }, args.join(' '));
  assert.deepEqual(await run(['--version']), { code: 0, stdout: `${APP_VERSION}\n`, stderr: '' });
  assert.match((await run(['run', '--help'])).stdout, /^Agent Session Tower .+\n\nUsage: agent-session-tower \[run\] \[options\]\n/);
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
