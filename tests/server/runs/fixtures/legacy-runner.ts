import { randomUUID } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { RUNNER_PROTOCOL, runnerPaths, type RunnerReply, type RunnerSnapshot } from '../../../../server/runs/runner-protocol.js';

/**
 * Answers the runner protocol as a worker of `version` does (one older than `MIN_WORKER_VERSION` unless told otherwise;
 * `null` for one from before workers said theirs) and records what it is asked. `results` are its answers by operation;
 * a request meant for another worker is refused.
 */
export async function startLegacyRunner(stateDir: string, content: Pick<RunnerSnapshot, 'runs' | 'sessions' | 'nativeIds' | 'settled' | 'autoPrompts' | 'process' | 'capabilities' | 'coordinators' | 'handoff'>, results: Record<string, unknown> = {}, version: string | null = '1.180.0') {
  const paths = await runnerPaths(stateDir);
  const token = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
  const instance = randomUUID();
  const methods: string[] = [];
  /** The arguments each operation was last taken with; a request meant for another worker is in `methods` only. */
  const taken: Record<string, unknown[] | undefined> = {};
  const snapshot: RunnerSnapshot = { instance, revision: 1, ...(version === null ? {} : { version }), ...content };
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(403); res.end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { method: string; args?: unknown[]; instance?: string; revision?: number };
    methods.push(input.method);
    if (!input.instance || input.instance === instance) taken[input.method] = input.args;
    const reply: RunnerReply = { protocol: RUNNER_PROTOCOL, stateDir: paths.stateDir, instance };
    if (input.instance && input.instance !== instance) { reply.error = { message: 'Incompatible runner request.', statusCode: 409 }; reply.snapshot = snapshot; }
    else if (input.method in results) reply.result = results[input.method];
    else if (input.method !== 'snapshot' || input.revision !== snapshot.revision || input.instance !== instance) reply.snapshot = snapshot;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply));
  });
  await unlink(paths.socket).catch(() => {});
  await unlink(paths.token).catch(() => {});
  await writeFile(paths.token, token, { flag: 'wx', mode: 0o600 });
  await new Promise<void>(resolve => server.listen(paths.socket, resolve));
  return {
    instance,
    methods,
    taken,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await unlink(paths.socket).catch(() => {});
      await unlink(paths.token).catch(() => {});
    },
    directory: paths.directory,
  };
}
