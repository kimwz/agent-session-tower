import assert from 'node:assert/strict';
import test from 'node:test';
import { insertedAs } from '../../../server/runs/steering.js';

test('a message someone sent moves the turn\'s foreground work aside; Tower\'s own words wait for the step underway and answer nothing', () => {
  assert.deepEqual(insertedAs({}), { background: true, notice: false });
  assert.deepEqual(insertedAs({ updateWrapUp: true }), { background: false, notice: true });
  assert.deepEqual(insertedAs({ permissionNotice: { targetRunId: 'run-1' } }), { background: false, notice: true });
});
