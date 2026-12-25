import test from 'node:test';
import assert from 'node:assert/strict';
import { compareProtocol, methodsInUse, type Protocol, type Recorded } from '../../scripts/cli-contract/protocol.js';

const codex: Protocol = { requests: ['turn/start', 'thread/queue/add'], notifications: ['turn/completed'], serverRequests: ['item/tool/call'] };
const recorded: Recorded = { notMethods: ['application/json'], answeredForOlderCodex: ['currentTime/read'], serverRequests: ['item/tool/call'], notifications: ['turn/completed'] };
const used = new Map([['turn/start', ['server/runs/a.ts']], ['turn/completed', ['server/runs/a.ts']], ['thread/queue/add', ['server/runs/b.ts']],
  ['application/json', ['server/runs/b.ts']], ['currentTime/read', ['server/runs/b.ts']]]);
const compare = (now: Partial<Protocol>) => compareProtocol(used, { ...codex, ...now }, recorded);

test('a Codex that still has every method Tower uses breaks nothing', () => {
  assert.deepEqual(compare({}), { broken: [], notes: [] });
});

test('a method Tower uses that Codex dropped is broken, with the files that use it', () => {
  assert.deepEqual(compare({ requests: ['turn/start'] }).broken, ["`thread/queue/add` (server/runs/b.ts) is not in Codex's protocol."]);
});

test('a new request Codex may send is broken until it is recorded; one it no longer sends is only noted', () => {
  assert.deepEqual(compare({ serverRequests: ['item/tool/call', 'item/new/ask'] }).broken,
    ['Codex can now send the request `item/new/ask`; see how a turn answers it, then record it.']);
  const recordedLater = compareProtocol(used, { ...codex, serverRequests: ['item/other'] }, { ...recorded, serverRequests: ['item/tool/call', 'item/other'] });
  assert.deepEqual(recordedLater, { broken: [], notes: ['Requests Codex no longer sends: item/tool/call'] });
});

test('a new notification is only noted', () => {
  const { broken, notes } = compare({ notifications: ['turn/completed', 'turn/new'] });
  assert.deepEqual([broken, notes.at(-1)], [[], 'New notifications: turn/new']);
});

test('generated types this check can no longer read are broken, not an empty protocol', () => {
  assert.match(compare({ serverRequests: [] }).broken[0]!, /list no serverRequests: their format changed/);
});

test("the methods Tower uses come from its own code: the files that speak the app server's protocol, and no others", async () => {
  const real = await methodsInUse();
  // One each of a request Tower sends, a notification it reads and a request it answers, and one only the bridge to a running Codex uses.
  for (const name of ['turn/start', 'turn/completed', 'item/commandExecution/requestApproval', 'thread/queue/add']) assert.ok(real.has(name), name);
  assert.deepEqual(await methodsInUse(new Map([['server/a.ts', "spawn(codex, ['app-server']); send('turn/start'); // turn/other"], ['server/b.ts', "accept('text/plain')"]])),
    new Map([['turn/start', ['server/a.ts']]]));
});
