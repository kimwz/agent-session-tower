import test, { type TestContext } from 'node:test'; import assert from 'node:assert/strict'; import { mkdtemp,realpath,writeFile,chmod,rm } from 'node:fs/promises'; import { tmpdir } from 'node:os'; import {join,delimiter} from 'node:path';
import { providerDirectories } from '../../../server/providers/discovery.js';
import { CodexMaintenanceClient } from '../../../server/sessions/retention/codex-maintenance.js';
import { settle } from '../../helpers/until.ts';
test('unresponsive owned maintenance process is bounded and closed after startup timeout',async t=>{const temp=await mkdtemp(join(tmpdir(),'tower-maintenance-fixture-')); const root=await realpath(temp); const script=join(root,'native'); await writeFile(script,'#!/usr/bin/env node\nprocess.stdin.resume(); setInterval(()=>{},1000);\n'); await chmod(script,0o700); const client=new CodexMaintenanceClient(script,root,80);try{await assert.rejects(()=>client.metadata('fixture'),/timed out/);
// The close's one-second grace before SIGTERM passes on a fake clock: the close ends once it has, however long the real exit takes.
t.mock.timers.enable({apis:['setTimeout']});const closing=client.close();t.mock.timers.tick(1000);await closing;t.mock.timers.reset();assert.throws(()=>process.kill((client as unknown as {child:{pid:number}}).child.pid,0));}finally{await client.close();await rm(temp,{recursive:true,force:true});}});

test('maintenance uses the shared provider lookup PATH under a minimal launch environment', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'tower-maintenance-path-')); const root = await realpath(temp);
  const script = join(root, 'owned-maintenance-fixture');
  const env = { ...process.env, PATH: `relative${delimiter}${root}${delimiter}/usr/bin${delimiter}/bin` };
  await writeFile(script, `#!${process.execPath}
const readline = require('node:readline');
readline.createInterface({ input: process.stdin }).on('line', line => { const req = JSON.parse(line); if (!req.id) return; let result = {}; if (req.method === 'thread/loaded/list') result = {data:[]}; if (req.method === 'thread/read') result = {thread:{id:req.params.threadId,path:process.env.PATH}}; process.stdout.write(JSON.stringify({id:req.id,result})+'\\n'); });
`);
  await chmod(script, 0o700);
  const client = new CodexMaintenanceClient('owned-maintenance-fixture', root, 5000, env);
  try { assert.equal((await client.metadata('fixture')).path, providerDirectories(env).join(delimiter)); }
  finally { await client.close(); await rm(temp, { recursive: true, force: true }); }
});

/** A maintenance server that has no thread loaded and answers `thread/read`; `onRequest` sees every request first and returns true to answer it itself. */
async function maintenance(t: TestContext, onRequest: string): Promise<CodexMaintenanceClient> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tower-maintenance-')));
  const script = join(root, 'native');
  await writeFile(script, `#!${process.execPath}
const send = value => process.stdout.write((typeof value === 'string' ? value : JSON.stringify(value)) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (!request.id || (request => { ${onRequest} })(request)) return;
  send({ id: request.id, result: request.method === 'thread/loaded/list' ? { data: [] } : request.method === 'thread/read' ? { thread: { id: request.params.threadId, path: null } } : {} });
});
`);
  await chmod(script, 0o700);
  const client = new CodexMaintenanceClient(script, root);
  t.after(async () => { await client.close(); await rm(root, { recursive: true, force: true }); });
  return client;
}

test('a maintenance request without an answer fails alone; the next one is still sent', async t => {
  const client = await maintenance(t, "return request.method === 'thread/archive';");
  assert.deepEqual(await client.metadata('one'), { id: 'one', path: null });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const archive = assert.rejects(client.archive('one'), /thread\/archive timed out/);
  await settle();
  t.mock.timers.tick(15_000);
  await archive;
  t.mock.timers.reset();
  assert.deepEqual(await client.metadata('two'), { id: 'two', path: null });
});

test('what the maintenance server prints stays out of its errors, which are kept with the session', async t => {
  for (const [name, onRequest] of [
    ['no protocol', "send('private.person@example.com'); return true;"],
    ['its end', "process.stderr.write('private.person@example.com', () => process.exit(1)); return true;"],
  ] as const) await t.test(name, async t => {
    const client = await maintenance(t, onRequest);
    await assert.rejects(client.archive('one'), (error: Error) => /native maintenance/i.test(error.message) && !error.message.includes('private'));
  });
});
