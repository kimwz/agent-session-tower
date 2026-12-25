import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import type { Http2ServerRequest, Http2ServerResponse } from 'node:http2';
import { handleSecretLink } from '../../../server/link/secret-routes.js';

/** One link request from controller `controllerId`, answered by the node-side handler with a fixture worker. */
async function linkRequest(path: string, method: string, body: unknown, calls: [string, unknown[]][], follows: (id: string) => Promise<boolean>, headers: Record<string, string> = {}) {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, url: path, headers }) as unknown as Http2ServerRequest;
  let status = 0; let text = '';
  const res = { writeHead(code: number) { status = code; }, end(value: string) { text = value; } } as unknown as Http2ServerResponse;
  await handleSecretLink(req, res, 'controller-route', { secretCall: async (operation, args = []) => {
    calls.push([operation, args]);
    if (operation === 'peers') return [{ device: { id: 'controller-device' }, routeId: 'controller-route', direction: 'controller', enabled: true }];
    if (operation === 'poll') return { requests: [] };
    return { vault: 'open', trusted: true };
  } }, { follows });
  return { status, body: JSON.parse(text) as Record<string, unknown> };
}

test('a computer aligns secret trust only with the host it follows', async () => {
  const calls: [string, unknown[]][] = [];
  const device = { id: 'host-device' };
  const followed = await linkRequest('/secret-align', 'POST', { device }, calls, async id => id === 'controller-route');
  assert.equal(followed.status, 200);
  assert.deepEqual(calls, [['align', [{ routeId: 'controller-route', direction: 'controller', device }]]], 'no existing trust is needed for it');
  calls.length = 0;
  assert.equal((await linkRequest('/secret-align', 'POST', {}, calls, async () => false)).status, 403, 'another controller');
  assert.equal((await linkRequest('/secret-align', 'GET', undefined, calls, async () => true)).status, 403);
  assert.deepEqual(calls, []);
});

test('a relay may say its host serves the catalog or is locked; anything else it says is dropped', async () => {
  const calls: [string, unknown[]][] = [];
  await linkRequest('/secret-relay', 'GET', undefined, calls, async () => true, { 'x-tower-secret-features': 'available, catalog,locked,list' });
  assert.deepEqual(calls.find(([operation]) => operation === 'poll'), ['poll', ['controller-route', ['available', 'catalog', 'locked']]]);
});
