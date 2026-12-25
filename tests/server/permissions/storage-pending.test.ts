import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,realpath,readFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStorage } from '../../../server/storage/client.js';
import { captureStorageBundle } from '../../../server/storage/bundle.js';
import { StorageCommandError } from '../../../server/storage/contract.js';
import { storageFs } from '../../../server/storage/paths.js';
import { PermissionsRepository } from '../../../server/permissions/storage-repository.js';
import { currentStorage } from '../../helpers/current-storage.js';

/** The current build's storage in `stateDir` again, prepared: a restarted worker's. */
async function reopened(stateDir: string) {
  const client = await openStorage({ stateDir, bundle: await captureStorageBundle() });
  await client.prepare({ allowMigration: false });
  return client;
}

test('permission commit response loss keeps the same ID/hash and holds restart/effects after exact receipt resolution', async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'tower-permission-pending-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const stateDir=join(root,'state');
  const first=await currentStorage(stateDir,{initialize:false});
  const repository=new PermissionsRepository(first,stateDir);
  const write=first.write.bind(first);let sent=0;
  const mock=t.mock.method(first,'write',async(...args:Parameters<typeof first.write>)=>{
    sent++;await write(...args);
    // A start passes its gates, and other work has its effects, while a permission is being written.
    assert.equal(JSON.parse(await readFile(join(stateDir,'storage-permissions-pending.json'),'utf8')).phase,'pending');
    assert.equal(repository.held(),false,'a write under way is no unknown outcome');
    throw new StorageCommandError({phase:'command',code:'thread-exited',message:'fixture response lost after real SQL receipt',disposition:'unknown',retryable:false,commandId:args[3]});
  });
  const commandId='permissions-fixed-import';
  await assert.rejects(repository.importPrepared({version:1,rules:[],requests:[],codex:[]},'a'.repeat(64),commandId,async()=>{}),/response lost/);
  assert.equal(sent,1);mock.mock.restore();
  assert.equal(repository.held(),true);
  const before=JSON.parse(await readFile(join(stateDir,'storage-permissions-pending.json'),'utf8'));
  assert.equal(before.commandId,commandId);assert.equal(before.phase,'pending');
  await first.close();
  const second=await reopened(stateDir);t.after(()=>second.close());
  const restarted=new PermissionsRepository(second,stateDir);
  await assert.rejects(restarted.load(),/unresolved/);
  assert.equal(restarted.held(),true);
  assert.equal(restarted.pending()!.commandId,commandId);
  assert.equal(restarted.pending()!.payloadSha256,before.payloadSha256);
  assert.equal(await restarted.resolvePending(),'committed');
  await restarted.load();assert.equal(restarted.effectsAvailable(),false,'receipt lookup/reload cannot release effects');
  assert.equal(JSON.parse(await readFile(join(stateDir,'storage-permissions-pending.json'),'utf8')).phase,'resolved');
  await assert.rejects(restarted.gate(),/reconciliation/);
  await second.close();
  const third=await reopened(stateDir);t.after(()=>third.close());
  const again=new PermissionsRepository(third,stateDir);await again.load();
  assert.equal(again.effectsAvailable(),false,'the reconciliation hold also survives another restart');
  assert.equal(sent,1,'no resend, new command ID or provider effect occurred');
});

test('known SQL permission commit plus clear fsync fault retains exact pending receipt through restart', async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'tower-permission-clear-fault-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const stateDir=join(root,'state');
  const first=await currentStorage(stateDir,{initialize:false});
  const repository=new PermissionsRepository(first,stateDir);
  let known=false, sent=0, effects=0;
  const write=first.write.bind(first);
  const writeMock=t.mock.method(first,'write',async(...args:Parameters<typeof first.write>)=>{
    sent++;const answer=await write(...args);known=true;return answer;
  });
  const sync=storageFs.syncDirectory;
  const syncMock=t.mock.method(storageFs,'syncDirectory',async(path:string)=>{
    if(known && path===stateDir) throw new Error('fixture clear fsync fault after known SQL response');
    await sync(path);
  });
  const id='permissions-known-clear-fault';
  await assert.rejects(repository.importPrepared({version:1,rules:[],requests:[],codex:[]},'b'.repeat(64),id,async()=>{}),/clear fsync fault/);
  assert.equal(known,true);assert.equal(repository.effectsAvailable(),false);
  const marker=JSON.parse(await readFile(join(stateDir,'storage-permissions-pending.json'),'utf8'));
  assert.equal(marker.commandId,id);assert.equal(marker.phase,'pending');
  syncMock.mock.restore();writeMock.mock.restore();await first.close();
  const second=await reopened(stateDir);t.after(()=>second.close());
  const restarted=new PermissionsRepository(second,stateDir);
  await assert.rejects(restarted.load(),/unresolved/);
  assert.equal(restarted.pending()!.payloadSha256,marker.payloadSha256);
  assert.equal(await restarted.resolvePending(),'committed');
  await restarted.load();if(restarted.effectsAvailable()) effects++;
  assert.equal(effects,0);await assert.rejects(restarted.gate(),/reconciliation/);
  await restarted.releaseReconciledEffects();await restarted.gate();
  assert.equal(sent,1,'no new ID/import/write or replay during receipt reconciliation');
});
