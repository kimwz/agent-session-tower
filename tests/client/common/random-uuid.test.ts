import assert from 'node:assert/strict';
import test from 'node:test';

test('a page opened over plain http, which has no crypto.randomUUID, makes its own IDs', async t => {
  const secure = Object.getOwnPropertyDescriptor(Crypto.prototype, 'randomUUID')!;
  Object.defineProperty(Crypto.prototype, 'randomUUID', { value: undefined, configurable: true, writable: true });
  t.after(() => { delete (crypto as { randomUUID?: unknown }).randomUUID; Object.defineProperty(Crypto.prototype, 'randomUUID', secure); });
  await import('../../../client/src/common/random-uuid');
  const ids = Array.from({ length: 50 }, () => crypto.randomUUID());
  for (const id of ids) assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(new Set(ids).size, ids.length);
});
