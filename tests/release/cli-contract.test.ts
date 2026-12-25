import test from 'node:test';
import assert from 'node:assert/strict';
import { compareProtocol, methodsInUse, type Protocol, type Recorded } from '../../scripts/cli-contract/protocol.js';

const codex: Protocol = { requests: ['turn/start', 'thread/queue/add'], notifications: ['turn/completed'], serverRequests: ['item/tool/call'] };
const recorded: Recorded = { notMethods: ['application/json'], answeredForOlderCodex: ['currentTime/read'], serverRequests: ['item/tool/call'], notifications: ['turn/completed'] };
const used = new Map([['turn/start', ['server/runs/a.ts']], ['turn/completed', ['server/runs/a.ts']], ['thread/queue/add', ['server/runs/b.ts']],
  ['application/json', ['server/runs/b.ts']], ['currentTime/read', ['server/runs/b.ts']]]);
const compare = (now: Partial<Protocol>) => compareProtocol(used, { ...codex, ...now }, { ...codex, requests: ['turn/start'] }, recorded);

test('a Codex that still has every method Tower uses breaks nothing, and the experimental ones are named', () => {
  assert.deepEqual(compare({}), { broken: [], notes: ['Tower uses 3 app server methods, 1 of them experimental: thread/queue/add'] });
});

test('a method Tower uses that Codex dropped is broken, with the files that use it', () => {
  assert.deepEqual(compare({ requests: ['turn/start'] }).broken, ["`thread/queue/add` (server/runs/b.ts) is not in Codex's protocol."]);
});

test('any change in what Codex may ask of Tower is broken until it is recorded', () => {
  assert.deepEqual(compare({ serverRequests: ['item/tool/call', 'item/new/ask'] }).broken,
    ['Codex can now send the request `item/new/ask`; see how a turn answers it, then record it.']);
  assert.deepEqual(compare({ serverRequests: ['item/new/ask'] }).broken.at(-1), 'Codex no longer sends the request `item/tool/call`.');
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
  // One each of a request Tower sends, a notification it reads and a request it answers.
  for (const name of ['turn/start', 'turn/completed', 'item/commandExecution/requestApproval']) assert.ok(real.has(name), name);
  assert.deepEqual(await methodsInUse(new Map([['server/a.ts', "spawn(codex, ['app-server']); send('turn/start'); // turn/other"], ['server/b.ts', "accept('text/plain')"]])),
    new Map([['turn/start', ['server/a.ts']]]));
});
