import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { stillRuns } from '../../../server/instance/process-start.js';
import { hostAbsent } from '../../../server/ipc/client.js';
import { TurnHostClient } from '../../../server/turns/client.js';
import { TURN_HOST_REVISION, turnHostPaths } from '../../../server/turns/host.js';
import type { JournalEntry } from '../../../server/turns/journal.js';
import { readLines } from '../../helpers/child-processes.js';
import { removeTemporaryFixture, temporaryFixture } from '../../helpers/temporary.js';
import { until } from '../../helpers/until.ts';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
/** Only bounds a broken test. */
const LIMIT = 60_000;

/** The host as its own process, started by this build's own entry; no Claude Code, Codex or account is reached. */
test('the host and its turns go on when the worker that started it and its parent are killed; when it is killed itself, they lose their pipes', { timeout: 2 * LIMIT }, async t => {
  const directory = await temporaryFixture('tower-turn-process-'), stateDir = join(directory, 'state'), left = new Set<number>();
  t.after(async () => {
    for (const pid of left) { try { process.kill(-pid, 'SIGKILL'); } catch { /* it has ended */ } }
    await removeTemporaryFixture(directory);
  });
  await mkdir(stateDir);
  // The worker under a shell, in a group of their own: both are killed at once, as a closed terminal or a logout does.
  const shell = spawn('/bin/sh', ['-c', '"$@" & wait', 'sh', process.execPath, '--import', 'tsx', here('./fixtures/worker.ts'), stateDir, here('./fixtures/provider.mjs')],
    { detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
  left.add(shell.pid!);
  const said: string[] = [];
  readLines(shell.stdout!, line => { said.push(line); });
  const begun = JSON.parse(await until(() => said[0], LIMIT)) as { toolPort: number; pid: number };
  left.add(begun.pid);
  // The host is the turn's parent.
  const host = Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(begun.pid)], { encoding: 'utf8' }));
  left.add(host);
  process.kill(-shell.pid!, 'SIGKILL');
  await once(shell, 'close');

  const client = new TurnHostClient({ stateDir, instance: 'next' });
  t.after(() => client.dispose());
  assert.deepEqual(await client.attach(), { toolPort: begun.toolPort });
  const [held] = await client.list();
  assert.deepEqual([held!.id, held!.pid, held!.meta, held!.seen], ['run', begun.pid, { run: 'run' }, [0]]);
  const entries: JournalEntry[] = [];
  const reading = (async () => { for await (const entry of client.read('run')) entries.push(entry); })();
  const failed = assert.rejects(reading, hostAbsent);
  await client.record('run', { seen: held!.entries, key: 'more', step: [{ in: JSON.stringify({ id: 'more' }) }] });
  const lines = () => entries.flatMap(entry => 'out' in entry ? [entry.out] : []);
  await until(() => lines().includes('{"took":"more"}'), LIMIT);
  assert.deepEqual(lines(), ['{"ready":true}', '{"took":"prompt"}', '{"n":1}', '{"n":2}', '{"n":3}', '{"took":"more"}']);
  assert.equal(existsSync(join((await turnHostPaths(stateDir)).journals, 'run.jsonl')), true);

  // A signal meant for a terminal's programs does not reach its turns; only a kill does. Then no worker waits
  // for them: a process that ends with its input, as this one, is gone; one that does not would go on by itself.
  process.kill(host, 'SIGTERM');
  process.kill(host, 'SIGINT');
  assert.equal((await client.status())!.processes, 1);
  process.kill(host, 'SIGKILL');
  await failed;
  assert.equal(await client.attach(), undefined);
  assert.equal(await client.status(), null);
  await until(async () => !await stillRuns({ pid: begun.pid }), LIMIT);
});

test('a build with another revision of the host cannot start this one: that is said at once, and nothing is taken', { timeout: 2 * LIMIT }, async t => {
  const stateDir = await temporaryFixture('tower-turn-revision-'), revision = TURN_HOST_REVISION + 1;
  t.after(() => removeTemporaryFixture(stateDir));
  const client = new TurnHostClient({ stateDir, instance: 'w', revision, startupTimeoutMs: LIMIT });
  t.after(() => client.dispose());
  await assert.rejects(client.open(), { message: 'This build of Tower cannot start the turn host.', disposition: 'not-admitted' });
  assert.equal(existsSync((await turnHostPaths(stateDir, revision)).runtime), false);
  assert.equal(existsSync((await turnHostPaths(stateDir)).runtime), false);
});
