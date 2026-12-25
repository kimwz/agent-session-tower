import '../../helpers/skip-fsync.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { APP_VERSION } from '../../../shared/app-identity.js';
import { startTurnHost, turnHostPaths } from '../../../server/turns/host.js';
import { turnHostUsage } from '../../../server/turns/usage.js';
import { removeTemporaryFixture, temporaryFixture } from '../../helpers/temporary.js';

const MB = 1024 * 1024;

test('what the turn hosts take is shown for all revisions together, and nothing when none runs', async t => {
  const stateDir = await temporaryFixture('tower-turn-usage-');
  t.after(() => removeTemporaryFixture(stateDir));
  assert.equal(await turnHostUsage(stateDir), null, 'none has run here');
  const old = await startTurnHost({ stateDir, revision: 1 }), host = await startTurnHost({ stateDir, revision: 2 });
  t.after(() => Promise.all([old.close(), host.close()]));
  for (const [revision, size] of [[1, 2 * MB], [2, 3 * MB]] as const) await writeFile(join((await turnHostPaths(stateDir, revision)).journals, 'run.jsonl'), Buffer.alloc(size));
  const { memory, ...rest } = (await turnHostUsage(stateDir))!;
  assert.deepEqual(rest, { version: APP_VERSION, turns: 0, journals: 5 * MB });
  assert.ok(memory > 0 && memory % MB === 0, 'in whole megabytes, so a page is not sent every change of a few bytes');
  await Promise.all([old.close(), host.close()]);
  assert.equal(await turnHostUsage(stateDir), null, 'they have ended');
});
