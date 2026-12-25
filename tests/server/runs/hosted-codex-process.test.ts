import assert from 'node:assert/strict';
import test from 'node:test';
import { listTools } from '../../helpers/tool-endpoint.js';
import { asks, says } from './fixtures/hosted-codex.js';
import { NATIVE } from './fixtures/hosted-worker.js';
import { RealWorkers } from './fixtures/real-workers.js';

test('a real worker killed while Codex waits for an approval is replaced, and the turn goes on: same process, same approval, same tools, one end', { timeout: 240_000 }, async t => {
  const all = await RealWorkers.open(t), { run, codex } = await all.codex(NATIVE);
  codex.say(says('m1', 'Looking.'), asks('ask'));
  const [approval] = await all.sees(() => all.run(run.id).approvals);
  // Nobody starts another one but the web.
  all.web['options'].successorTimeoutMs = 50;
  await all.workers[0]!.kill();
  codex.say(says('m2', 'Meanwhile.'));
  // Codex notices nothing of it: a tool it calls now answers once the next worker is there.
  const tools = listTools(codex.tools.tower_sessions!);
  (await all.worker(2)).start();
  assert.ok((await tools).length);
  await all.once(() => all.web.respondToApproval(run.id, approval!.id, 'allow'));
  assert.deepEqual((await codex.process.got(line => line.id === 'ask')).result, { decision: 'accept' });
  await all.sees(() => !all.run(run.id).approvals?.length);
  await codex.finish('Deployed.');
  assert.equal((await all.ended(run.id)).output, 'Looking.\n\nMeanwhile.\n\nDeployed.\n\n');
  const shown = all.shown.get(run.id)!, asked = `running ${approval!.id}`;
  assert.deepEqual(shown.slice(shown.indexOf(asked)), [asked, 'running', 'completed'], 'the page never sees it interrupted');
  assert.deepEqual([all.workers.length, codex.process.lines.filter(line => line.method === 'turn/start').length], [2, 1]);
});
