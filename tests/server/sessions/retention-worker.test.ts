import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { RetentionJournalEntry, RetentionOverview } from '../../../shared/retention.js';
import { statusOf } from '../../../shared/errors.js';
import { DurableRunManager } from '../../../server/runs/durable-runner.js';
import { sessionDetails } from '../../../server/runs/session-detail.js';
import { RetentionStore } from '../../../server/sessions/retention/store.js';
import { currentStorage } from '../../helpers/current-storage.js';
import { removeTemporaryFixture, temporaryFixture } from '../../helpers/temporary.js';
import { endTurnHost } from '../../helpers/turn-host.ts';
import { until } from '../../helpers/until.ts';

/** The product worker with nothing of it replaced, in a home of its own where `claude` only fails. */
const WORKER = fileURLToPath(new URL('../runs/fixtures/storage-diagnostic-worker.ts', import.meta.url));
const LIMIT = 60_000;
const at = '2026-11-01T00:00:00.000Z';

test('a worker takes up what an earlier build left in conflict: storage found whole, a message that opens one again, and why one cannot', { timeout: 2 * LIMIT }, async t => {
  const directory = await realpath(await temporaryFixture('tower-retention-worker-')), stateDir = join(directory, 'state');
  const claudeHome = join(directory, 'claude'), projects = join(claudeHome, 'projects/-work-app'), bin = join(directory, 'bin');
  for (const folder of [projects, bin, join(directory, 'codex/sessions'), join(directory, 'home')]) await mkdir(folder, { recursive: true });
  await writeFile(join(bin, 'claude'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

  const storage = await currentStorage(stateDir), store = new RetentionStore(join(stateDir, 'retention'), { storage });
  await store.start();
  /** An archived conversation in a bundle of its own, in conflict since its file has other numbers (and perhaps another size) than recorded. */
  const archived = async (nativeId: string, operationId: string, changedBy: number) => {
    const id = `claude:${nativeId}`, name = `${nativeId}.jsonl`, coldPath = join(stateDir, 'retention-originals', operationId, 'claude', nativeId, name);
    await mkdir(dirname(coldPath), { recursive: true, mode: 0o700 });
    await writeFile(coldPath, `${JSON.stringify({ type: 'user', uuid: nativeId, sessionId: nativeId, cwd: directory, timestamp: at, message: { role: 'user', content: 'archived words' } })}\n`);
    const { size, mtimeMs } = await lstat(coldPath), originalPath = join(projects, name);
    const entry: RetentionJournalEntry = { id: operationId, candidate: { rootId: id, ids: [id], reason: 'parent-limit', revisions: { [id]: 0 } }, phase: 'conflict', error: 'Some members could not be moved to cold storage.', updatedAt: at,
      members: [{ sessionId: id, nativeId, provider: 'claude', isSubagent: false, createdAt: at, originalPath, coldPath, operationId, state: 'conflict', error: 'New hot source or changed cold original preserved.', identity: { dev: 1, ino: 1, size: size + changedBy, mtimeMs } }] };
    await store.put(entry);
    return { id, originalPath, coldPath };
  };
  const whole = await archived('10000000-0000-4000-8000-000000000001', 'a'.repeat(64), 0);
  const changed = await archived('10000000-0000-4000-8000-000000000002', 'b'.repeat(64), 1);
  await storage.close();

  const workers: ChildProcess[] = [];
  const client = new DurableRunManager({ stateDir, workerEntry: WORKER, pollMs: 10, startupTimeoutMs: LIMIT, spawn: command => {
    const child = spawn(command.execPath, command.args, { stdio: 'ignore', env: { ...process.env, HOME: join(directory, 'home'), CODEX_HOME: join(directory, 'codex'), CLAUDE_CONFIG_DIR: claudeHome,
      PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(delimiter) } });
    workers.push(child);
  } });
  t.after(async () => {
    // Those that would write into the folder go before it: the worker, then the turn host that it started.
    client.close();
    for (const worker of workers) if (worker.exitCode === null && worker.signalCode === null) { worker.kill('SIGKILL'); await once(worker, 'close'); }
    await endTurnHost(stateDir);
    await removeTemporaryFixture(directory);
  });
  await client.start();
  // Its conversations are listed a moment before the last steps of its start: until those are done it admits nothing.
  await until(() => client.sessionsKnown() && client.storageStatus()?.admissionOpen, LIMIT);
  /** Again while the computer's processes come and go too fast to be read; every other refusal counts. */
  const settled = <T>(ask: () => Promise<T>) => until(async () => { try { return { value: await ask() }; } catch (error) { if (/not fully read yet/.test(String(error))) return false; throw error; } }, LIMIT);

  const bundle = async (id: string) => (await client.retention('overview') as RetentionOverview).entries.find(entry => entry.candidate.rootId === id)!;
  const found = await until(async () => { const entry = await bundle(whole.id); return entry.phase !== 'conflict' && entry; }, LIMIT);
  assert.deepEqual([found.phase, found.error, found.members![0]!.state], ['archived', undefined, 'cold']);
  assert.equal((await bundle(changed.id)).members![0]!.state, 'conflict');

  assert.equal(client.getSession(changed.id), undefined);
  await settled(() => client.enqueue(changed.id, 'go on'));
  assert.match(await readFile(changed.originalPath, 'utf8'), /archived words/);
  await until(() => client.getSession(changed.id), LIMIT);
  // The made-up `claude` failed, so the turn host its turn needed runs by now, and the end of this test finds it.
  await until(() => client.list().some(run => run.sessionId === changed.id && run.status === 'error'), LIMIT);

  const detail = sessionDetails(client, { apply: session => session }, stateDir);
  assert.equal(await detail(whole.id), undefined, 'nobody asked for it yet');
  await rm(whole.coldPath);
  const reason = 'The archived conversation could not be brought back. Its stored original is missing.';
  await assert.rejects(client.setClosed(whole.id, false), { kind: 'gone', message: reason });
  await until(() => client.restoreProblem(whole.id), LIMIT);
  await assert.rejects(detail(whole.id), error => { assert.equal(statusOf(error), 409); assert.equal((error as Error).message, reason); return true; });
});
