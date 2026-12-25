import assert from 'node:assert/strict';
import test from 'node:test';
import { listTools } from '../../helpers/tool-endpoint.js';
import { asks, NATIVE, result, says } from './fixtures/hosted-worker.js';
import { RealWorkers, toolsOf } from './fixtures/real-workers.js';

test('a real worker killed while Claude waits for an approval is replaced, and the turn goes on: same process, same approval, same tools, one end', { timeout: 240_000 }, async t => {
  const all = await RealWorkers.open(t, [NATIVE]), { run, claude } = await all.working(NATIVE);
  /** Asked again while the worker there is still starting, which it says. */
  const once = <T>(ask: () => Promise<T>) => all.sees(() => ask().catch((error: { disposition?: string }) => { if (error.disposition !== 'not-admitted') throw error; return undefined; }));
  claude.say(says('Looking.'), asks('ask-1'));
  await all.sees(() => all.run(run.id).approvals?.length);
  // Nobody starts another one but the web.
  all.web['options'].successorTimeoutMs = 50;
  await all.workers[0]!.kill();
  // Claude notices nothing of it: a tool it calls now answers once the next worker is there.
  const tools = listTools(toolsOf(claude).tower_sessions!);
  (await all.worker(2)).start();
  assert.ok((await tools).length);
  await once(() => all.web.respondToApproval(run.id, 'ask-1', 'allow'));
  assert.equal((await claude.got(line => line.type === 'control_response')).response.response.behavior, 'allow');
  await all.sees(() => !all.run(run.id).approvals?.length);
  claude.say(says('Pushed.'), result());
  await claude.has('ended');
  claude.exit();
  assert.equal((await all.ended(run.id)).output, 'Looking.\n\nPushed.\n\n');
  const shown = all.shown.get(run.id)!;
  assert.deepEqual(shown.slice(shown.indexOf('running ask-1')), ['running ask-1', 'running', 'completed'], 'the page never sees it interrupted');
  assert.deepEqual([all.workers.length, claude.messages(), all.claudes(NATIVE).length], [2, ['Do the work'], 1]);
});
