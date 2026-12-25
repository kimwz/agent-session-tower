import test from 'node:test';
import assert from 'node:assert/strict';
import { subscribeClock } from '../../../client/src/common/use-clock.js';

test('one clock tells everyone who listens and stops when nobody does', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let heard = '';
  const leaveA = subscribeClock(() => { heard += 'a'; }), leaveB = subscribeClock(() => { heard += 'b'; });
  t.mock.timers.tick(29_999); assert.equal(heard, '');
  t.mock.timers.tick(1); assert.equal(heard, 'ab');
  leaveA(); t.mock.timers.tick(30_000); assert.equal(heard, 'abb');
  leaveB(); t.mock.timers.tick(90_000); assert.equal(heard, 'abb');
  const leave = subscribeClock(() => { heard += 'c'; });
  t.mock.timers.tick(30_000); assert.equal(heard, 'abbc');
  leave();
});
