import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { OpenRunManager as RunManager, actualStorage } from './sql-fixture.js';
import { RunsRepository } from '../../../server/runs/storage-repository.js';
import { parseRunDocuments } from '../../../server/runs/storage-codec.js';
import { parseMessages, towerInstructionsBlock } from '../../../server/sessions/parser.js';
import type { CodexStdioOptions } from '../../../server/runs/codex-stdio.js';
import type { Run, Session } from '../../../shared/types.js';

const NATIVE = '40000000-0000-4000-8000-000000000001';
const now = '2026-09-28T00:00:00.000Z';

/** A manager whose providers never start: each launch is recorded, then refused. */
async function fixture(t: TestContext, notes?: (run: Run, session: Session) => Promise<string | undefined>, saved?: { runs: unknown[] }, turnNotes?: (run: Run, session: Session) => Promise<string | undefined>,
  followedHost?: () => Promise<string | undefined>) {
  const directory = await mkdtemp(join(tmpdir(), 'tower-run-instructions-'));
  const stateDir = join(directory, 'state');
  await mkdir(stateDir, { recursive: true });
  if (saved) await writeFile(join(stateDir, 'runs.json'), JSON.stringify(saved.runs), { mode: 0o600 });
  const native: Session = { id: `codex:${NATIVE}`, nativeId: NATIVE, provider: 'codex', title: 'Native', cwd: directory, project: 'fixture',
    status: 'completed', statusReason: 'Finished', createdAt: now, updatedAt: now, lastMessage: '', messageCount: 1, isSubagent: false, resumable: true };
  const codex: CodexStdioOptions[] = [];
  const claude: string[][] = [];
  const initial = saved ? parseRunDocuments({ runs: Buffer.from(JSON.stringify(saved.runs)), created: Buffer.from('[]'), instructions: Buffer.from('{}') }) : undefined;
  const db = await actualStorage(stateDir, initial);
  const manager = new RunManager({ stateDir, storage: db, getSession: id => id === native.id ? native : undefined, refreshSessions: async () => {}, pollMs: 60_000,
    findExecutable: async provider => `/fixture/${provider}`,
    spawnProcess: ((_command: string, args: string[]) => { claude.push(args); throw new Error('Fixtures never start providers.'); }) as never,
    openCodexStdio: async options => { codex.push(options); throw new Error('Fixtures never start providers.'); },
    ...(notes ? { firstTurnNotes: notes } : {}), ...(turnNotes ? { turnNotes } : {}), ...(followedHost ? { followedHost } : {}) });
  await manager.start();
  t.after(async () => { await manager.close(); await db.close(); await rm(directory, { recursive: true, force: true }); });
  const settled = async (id: string) => { for (let i = 0; i < 200 && manager.list().find(run => run.id === id)?.status === 'queued'; i++) await new Promise(resolve => setTimeout(resolve, 10)); };
  return { directory, stateDir, db, manager, native, codex, claude, settled };
}

test('instructions reach the provider beside the request, and never leave the worker', async t => {
  const f = await fixture(t);
  const { run } = await f.manager.create({ provider: 'codex', cwd: f.directory, prompt: 'Look at the Slack request' },
    { origin: { kind: 'slack', workflowId: 'w' }, untrustedInput: true, instructions: { text: 'Coordinator policy', required: true } });
  assert.equal(run.instructions, undefined, 'the answer to the page leaves them out');
  await f.settled(run.id);
  assert.equal(f.codex[0].prompt, 'Look at the Slack request', 'the request is its own block');
  assert.equal(f.codex[0].instructions, 'Coordinator policy');
  assert.ok(f.manager.list().every(item => item.instructions === undefined), 'pages never receive them');
  // Keep periodic manager writes outside the multi-page export, after the refused provider settles.
  f.manager.holdStorage();
  try {
    await f.manager.flushState();
    assert.equal(f.codex.length, 1, 'the provider was called once');
    assert.equal(f.manager.list().find(item => item.id === run.id)?.status, 'error');
    assert.equal(f.manager.busy(), false, 'the provider and manager have settled');
    assert.doesNotMatch(JSON.stringify((await new RunsRepository(f.db).exportCurrent()).documents.runs), /Coordinator policy/, 'their text never reaches disk, where an older Tower could show it');
  } finally { f.manager.releaseStorage(); }

  const claude = await f.manager.create({ provider: 'claude', cwd: f.directory, prompt: 'Owner reply' }, { origin: { kind: 'owner' }, instructions: { text: 'Receipt' } });
  await f.settled(claude.run.id);
  assert.ok(!f.claude[0]!.includes('--append-system-prompt'), 'Claude keeps a conversation’s first system prompt, so instructions go in the message');
  await assert.rejects(f.manager.create({ provider: 'codex', cwd: f.directory, prompt: 'x' }, { instructions: { text: 'x'.repeat(48_001) } }), { kind: 'too-large' });
});

test('a request whose instructions are refused leaves none of its files', async t => {
  const f = await fixture(t), attachments = [{ name: 'notes.txt', mimeType: 'text/plain', data: Buffer.from('notes').toString('base64') }];
  const files = async () => (await readdir(join(f.stateDir, 'attachments'), { recursive: true, withFileTypes: true })).filter(entry => entry.isFile()).length;
  await f.manager.enqueue(f.native.id, 'x', { attachments }, { instructions: { text: 'Policy' } });
  const kept = await files();
  assert.ok(kept > 0);
  await assert.rejects(f.manager.enqueue(f.native.id, 'x', { attachments }, { instructions: { text: 'x'.repeat(48_001) } }), { kind: 'too-large' });
  assert.equal(await files(), kept);
});

test('a new conversation’s first turn gets its notes; a later turn does not', async t => {
  const asked: string[] = [];
  const f = await fixture(t, async run => { asked.push(run.prompt); return '## Possibly related earlier sessions\n- claude:earlier'; });
  const created = await f.manager.create({ provider: 'codex', cwd: f.directory, prompt: 'Fix the payment webhook' }, { origin: { kind: 'owner' }, instructions: { text: 'Policy', required: true } });
  await f.settled(created.run.id);
  assert.equal(f.codex[0].instructions, 'Policy\n\n## Possibly related earlier sessions\n- claude:earlier', 'added after what the turn already had');
  const next = await f.manager.enqueue(f.native.id, 'Continue', {}, { origin: { kind: 'owner' } });
  await f.settled(next.id);
  assert.deepEqual(asked, ['Fix the payment webhook']);
  assert.equal(f.codex[1].instructions, undefined);
  // Work from a controlling computer is not told about this computer's sessions.
  const remote = await f.manager.create({ provider: 'codex', cwd: f.directory, prompt: 'Remote task' }, { origin: { kind: 'owner', controllerId: 'c'.repeat(32) } });
  await f.settled(remote.run.id);
  assert.deepEqual(asked, ['Fix the payment webhook']);
});

test('every turn gets the owner’s pinned skills after the first turn’s notes, but not work from a controlling computer', async t => {
  const f = await fixture(t, async () => 'Related: claude:earlier', undefined, async (_run, session) => `Check skills in ${session.provider}`);
  const created = await f.manager.create({ provider: 'codex', cwd: f.directory, prompt: 'New feature' }, { origin: { kind: 'owner' }, instructions: { text: 'Policy', required: true } });
  await f.settled(created.run.id);
  assert.equal(f.codex[0].instructions, 'Policy\n\nRelated: claude:earlier\n\nCheck skills in codex');
  const next = await f.manager.enqueue(f.native.id, 'Another task', {}, { origin: { kind: 'trigger', triggerId: 't' } });
  await f.settled(next.id);
  assert.equal(f.codex[1].instructions, 'Check skills in codex', 'later turns and automation get them too');
  const remote = await f.manager.create({ provider: 'codex', cwd: f.directory, prompt: 'Remote task' }, { origin: { kind: 'owner', controllerId: 'c'.repeat(32) } });
  await f.settled(remote.run.id);
  assert.equal(f.codex[2].instructions, undefined);
});

test('work the followed host starts gets the notes for every turn, never the related conversations; another controller’s gets none', async t => {
  const host = 'a'.repeat(32);
  let followed: string | undefined = host;
  const related: string[] = [];
  const f = await fixture(t, async run => { related.push(run.prompt); return 'Related: claude:earlier'; }, undefined, async (_run, session) => `Pinned skills for ${session.provider}`, async () => followed);
  const hosted = await f.manager.create({ provider: 'codex', cwd: f.directory, prompt: 'Host task' }, { origin: { kind: 'owner', controllerId: host } });
  await f.settled(hosted.run.id);
  assert.equal(f.codex[0].instructions, 'Pinned skills for codex', 'pinned skills and model roles, as for the owner’s own turn here');
  assert.deepEqual(related, [], 'earlier conversations may lie in folders kept from sharing');
  const other = await f.manager.create({ provider: 'codex', cwd: f.directory, prompt: 'Other task' }, { origin: { kind: 'owner', controllerId: 'b'.repeat(32) } });
  await f.settled(other.run.id);
  assert.equal(f.codex[1].instructions, undefined);
  followed = undefined;
  const after = await f.manager.create({ provider: 'codex', cwd: f.directory, prompt: 'After unfollowing' }, { origin: { kind: 'owner', controllerId: host } });
  await f.settled(after.run.id);
  assert.equal(f.codex[2].instructions, undefined, 'not once this computer stops following it');
});

test('notes that fail or take too long never hold up or break the turn', async t => {
  const f = await fixture(t, async () => { throw new Error('judgment unavailable'); });
  const { run } = await f.manager.create({ provider: 'codex', cwd: f.directory, prompt: 'Task' }, { origin: { kind: 'owner' } });
  await f.settled(run.id);
  assert.equal(f.codex.length, 1);
  assert.equal(f.codex[0].instructions, undefined);
});

test('a continuation keeps the instructions its turn could not go without, and is not started without them after a restart', async t => {
  const after: Run = { id: '50000000-0000-4000-8000-000000000001', sessionId: `codex:${NATIVE}`, origin: { kind: 'owner' }, prompt: 'Approve 1', status: 'completed', createdAt: now, output: '',
    instructions: { text: 'Receipt: owner approved reply 1', required: true } };
  const f = await fixture(t);
  const { runs } = f.manager.table, { outcomes } = f.manager;
  runs.set(after.id, after);
  outcomes.schedule(after, { prompt: 'Check the task', at: Date.now() + 3_600_000 });
  const scheduled = [...runs.values()].find(run => run.scheduled)!;
  assert.deepEqual(scheduled.instructions, after.instructions);
  runs.set('50000000-0000-4000-8000-000000000002', { ...after, id: '50000000-0000-4000-8000-000000000002', sessionId: 'codex:another', instructions: { text: 'Possibly related' } });
  outcomes.schedule(runs.get('50000000-0000-4000-8000-000000000002')!, { prompt: 'Later', at: Date.now() + 3_600_000 });
  const plain = [...runs.values()].find(run => run.scheduled && run.id !== scheduled.id)!;
  assert.equal(plain.instructions, undefined, 'a first turn’s notes do not go on');
  await f.manager.flushState();
  const saved = JSON.stringify((await new RunsRepository(f.db).exportCurrent()).documents.runs);
  assert.doesNotMatch(saved, /Receipt: owner approved/);
  const g = await fixture(t, undefined, { runs: JSON.parse(saved) as unknown[] });
  const restored = new Map(g.manager.list().map(run => [run.id, run]));
  assert.equal(restored.get(scheduled.id)?.status, 'cancelled', 'never started without what it needed');
  assert.match(restored.get(scheduled.id)!.error!, /without the instructions/);
  assert.equal(restored.get(plain.id)?.status, 'queued', 'other continuations wait as before');
});

test('the conversation leaves out exactly Tower’s own instruction blocks', () => {
  const block = towerInstructionsBlock('Coordinator policy');
  const [claude] = parseMessages('claude', { type: 'user', uuid: 'u', timestamp: now, message: { role: 'user', content: [{ type: 'text', text: 'Look at the request' }, { type: 'text', text: block }] } });
  assert.equal(claude!.text, 'Look at the request');
  const [codex] = parseMessages('codex', { type: 'response_item', timestamp: now, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Look at the request' }, { type: 'input_text', text: block }] } });
  assert.equal(codex!.text, 'Look at the request');
  // A message Claude took while it worked is recorded as a queued command; its instruction block is left out there too.
  const [queued] = parseMessages('claude', { type: 'attachment', uuid: 'c', timestamp: now, attachment: { type: 'queued_command', prompt: [{ type: 'text', text: 'Also check the logs' }, { type: 'text', text: block }] } });
  assert.equal(queued!.text, 'Also check the logs');
  // What someone wrote stays whole, even when it quotes such a block.
  const quoted = `Please check this:\n\n${block}\nand fix it`;
  assert.equal(parseMessages('claude', { type: 'user', uuid: 'q', timestamp: now, message: { role: 'user', content: quoted } })[0]!.text, quoted);
  assert.equal(parseMessages('codex', { type: 'response_item', timestamp: now, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: quoted }] } })[0]!.text, quoted);
  // An assistant quoting one is shown as written.
  assert.match(parseMessages('claude', { type: 'assistant', uuid: 'a', timestamp: now, message: { role: 'assistant', content: [{ type: 'text', text: block }] } })[0]!.text, /Coordinator policy/);
});

test('notes that would exceed the limit are left out; the turn’s own instructions stay', async t => {
  const f = await fixture(t, async () => 'x'.repeat(48_000));
  const { run } = await f.manager.create({ provider: 'codex', cwd: f.directory, prompt: 'Task' }, { origin: { kind: 'owner' }, instructions: { text: 'Policy', required: true } });
  await f.settled(run.id);
  assert.equal(f.codex[0].instructions, 'Policy');
});
