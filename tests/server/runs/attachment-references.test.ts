import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DurableRunManager } from '../../../server/runs/durable-runner.js';

test('the worker receives references without web-side original store access', async () => {
  const manager = new DurableRunManager({ stateDir: join(tmpdir(), `nonexistent-tower-original-${randomUUID()}`) });
  const calls: unknown[][] = [];
  Object.assign(manager, { call: async (...args: unknown[]) => { calls.push(args); return {}; } });
  const attachmentIds = [randomUUID()];
  await manager.enqueue('codex:original', '', { attachmentIds });
  assert.equal(calls.length, 1);
  assert.deepEqual((calls[0][1] as unknown[])[2], { attachmentIds });
});
