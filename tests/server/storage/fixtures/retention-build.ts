import assert from 'node:assert/strict';
import { build, type Plugin } from 'esbuild';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { storageManifest } from '../../../../server/storage/schema.js';
import { APP_VERSION } from '../../../../shared/app-identity.js';
import { retentionSchema } from '../../../../server/sessions/retention/storage-schema.js';
import { triggersSchema } from '../../../../server/triggers/storage-schema.js';
import { permissionsSchema } from '../../../../server/permissions/storage-schema.js';
import { remoteSchema } from '../../../../server/remote/storage-schema.js';
import { autoPromptSchema } from '../../../../server/auto-prompt/storage-schema.js';
import { workflowsSchema } from '../../../../server/coordinator/storage-schema.js';
import { runsSchema } from '../../../../server/runs/storage-schema.js';
import { buildIdentityModule, buildIdentityPlugin, STORAGE_BUNDLE_FORMAT, type StorageThreadArtifact } from '../../../../server/storage/thread-bundle.mjs';
import type * as Parent from './parent.js';
import { fixtureSchema } from './fixture-domain.js';
import { fixtureCompileCache } from './compile-cache.js';
export interface OfflineServiceFixture { installed:boolean; loadedAtCheck?:number; ownerAtCheck?:number; readFailure?:boolean; ownerReadFailure?:boolean; managerQueryFailure?:boolean }

/** The current build's domain handlers and captured SDK, compiled with the fixture's thread faults; no mocked import support. */
export async function retentionBuild(output?: string, includePermissions = false, externalDomains = false, product?: {artifact:StorageThreadArtifact;manifest:import('../../../../server/storage/contract.js').StorageBuildManifest;serviceFixture?:OfflineServiceFixture}, threadFaultDomain = false, defaultFault = 'normal', reuseThreads = true) {
  const directory = output ?? await mkdtemp(join(tmpdir(), 'tower-retention-artifact-'));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const root = fileURLToPath(new URL('../../../../', import.meta.url));
  const servicePlugin: Plugin = { name: 'retention-fixture-service', setup(builder) {
    const serviceFixture=product?.serviceFixture;
    if(serviceFixture) {
      // Only the OS manager boundary is replaced. Actual installation reuse, pointer/pin,
      // captured SDK, selected executable contract and SQL completion remain product code.
      builder.onResolve({filter:/^\.\/service\.js$/},args=>args.importer.endsWith('/server/link/cli.ts') ? {path:'offline-service-manager',namespace:'offline-fixture'} : undefined);
      builder.onLoad({filter:/^offline-service-manager$/,namespace:'offline-fixture'},()=>({loader:'ts',resolveDir:root,contents:`
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { currentVersion } from ${JSON.stringify(join(root,'server/link/service.ts'))};
export * from ${JSON.stringify(join(root,'server/link/service.ts'))};
let statusChecks=0;
export async function serviceStatus(stateDir:string) {
 if(${!!serviceFixture.readFailure}) throw new Error('fixture manager read unavailable');
 return {manager:'launchd',installed:${serviceFixture.installed},loaded:++statusChecks>=${serviceFixture.loadedAtCheck ?? 'Infinity'},version:await currentVersion(stateDir)};
}
export async function installService(stateDir:string,input:unknown) {
 await writeFile(join(stateDir,'offline-service-fixture-start.json'),JSON.stringify({version:await currentVersion(stateDir),input}),{flag:'wx',mode:0o600});
 return 'launchd';
}` }));
      builder.onResolve({filter:/^\.\.\/instance\/state-lock\.js$/},args=>args.importer.endsWith('/server/link/cli.ts') ? {path:'offline-owner-query',namespace:'offline-fixture'} : undefined);
      builder.onResolve({filter:/^node:child_process$/},args=>args.importer.endsWith('/server/link/cli.ts') ? {path:'offline-manager-query',namespace:'offline-fixture'} : undefined);
      builder.onLoad({filter:/^offline-manager-query$/,namespace:'offline-fixture'},()=>({loader:'ts',contents:`
import { execFile as actualExecFile } from 'node:child_process';
import { promisify } from 'node:util';
export * from 'node:child_process';
export const execFile=Object.assign((...args:any[])=>actualExecFile(...args),{
 [promisify.custom]:async(command:string,args:string[],options:unknown)=>{
   if(command==='launchctl') {
     if(${!!serviceFixture.managerQueryFailure}) throw new Error('fixture manager query unavailable');
     return {stdout:'services = {\\n}',stderr:''};
   }
   return promisify(actualExecFile)(command,args,options);
 }
});
`}));
      builder.onLoad({filter:/^offline-owner-query$/,namespace:'offline-fixture'},()=>({loader:'ts',resolveDir:root,contents:`
export * from ${JSON.stringify(join(root,'server/instance/state-lock.ts'))};
let ownerChecks=0;
export async function lockOwners() {
 if(${!!serviceFixture.ownerReadFailure}) throw new Error('fixture owner read unavailable');
 return ++ownerChecks>=${serviceFixture.ownerAtCheck ?? 'Infinity'} ? [{pid:2147483647,port:1}] : [];
}
`}));
    }
  } };
  const manifest = storageManifest([retentionSchema,runsSchema,triggersSchema, ...(includePermissions ? [permissionsSchema] : []), ...(externalDomains ? [remoteSchema,autoPromptSchema,workflowsSchema] : []), ...(threadFaultDomain ? [fixtureSchema] : [])],APP_VERSION);
  const artifacts: Record<string, StorageThreadArtifact> = {};
  for (const fault of ['normal', ...(externalDomains ? ['remote-completed-refused', 'inspect-exit-once', 'runs-before'] : []), 'before', 'after', 'after-native-hold', 'after-steer-hold', 'runs-refuse-compensation-loss', 'after-unsent-compensation', 'refuse-once', 'corrupt', 'io']) {
    const entry = `
import { parentPort } from 'node:worker_threads';
import { existsSync, writeFileSync } from 'node:fs';
import { runStorageThread } from './server/storage/thread/runtime.js';
import { retentionDomain as domain } from './server/sessions/retention/storage-commands.js';
import { runsDomain } from './server/runs/storage-commands.js';
import { triggersDomain } from './server/triggers/storage-commands.js';
${includePermissions ? `import { permissionsDomain } from './server/permissions/storage-commands.js';` : ''}
${externalDomains ? `import { remoteDomain } from './server/remote/storage-commands.js';
import { autoPromptDomain } from './server/auto-prompt/storage-commands.js';
import { workflowsDomain } from './server/coordinator/storage-commands.js';` : ''}
${threadFaultDomain ? `import { fixtureDomain, fault } from './tests/server/storage/fixtures/fixture-domain.js';
const postFault = parentPort.postMessage.bind(parentPort);
parentPort.postMessage = message => { if (fault.dieBeforeAnswer) process.exit(9); postFault(message); };` : ''}
${fault === 'inspect-exit-once' ? `parentPort.on('message', message => {
  const armed = ${JSON.stringify(join(directory, 'inspect-exit-armed'))}, consumed = ${JSON.stringify(join(directory, 'inspect-exit-consumed'))};
  if (message.op === 'inspect' && existsSync(armed) && !existsSync(consumed)) { writeFileSync(consumed, 'consumed', {flag:'wx',mode:0o600}); process.exit(9); }
});` : ''}
${!['before', 'after', 'runs-before'].includes(fault) ? '' : `let commitId = -1;
parentPort.on('message', message => { if (message.op === 'write' && ['commit', 'apply'].includes(message.command)${fault === 'runs-before' ? " && message.domain === 'runs'" : ''}) { commitId = message.id; ${['before', 'runs-before'].includes(fault) ? 'process.exit(9);' : ''} } });
const post = parentPort.postMessage.bind(parentPort);
parentPort.postMessage = message => { if (message.id === commitId) process.exit(9); post(message); };`}
// The text of the rows a one-command save carries.
const savedRows = message => message.op === 'write' && message.command === 'apply' ? Buffer.from(JSON.parse(message.payload).data, 'base64').toString('utf8') : '';
${['after-native-hold', 'after-steer-hold', 'runs-refuse-compensation-loss'].includes(fault) ? `let lostIntent, lostCommitId = -1;
const lossMarker = ${JSON.stringify(join(directory, `${fault}-consumed`))};
parentPort.on('message', message => {
  if (existsSync(lossMarker) || !savedRows(message).includes(${JSON.stringify(fault === 'after-steer-hold' ? 'sending' : 'native-hold-response-lost')})) return;
  lostIntent = JSON.parse(message.payload).intent; lostCommitId = message.id;
});
const post = parentPort.postMessage.bind(parentPort);
parentPort.postMessage = message => { if (message.id === lostCommitId && message.ok) { writeFileSync(lossMarker, 'consumed', { flag: 'wx', mode: 0o600 }); process.exit(9); } post(message); };` : ''}
${fault === 'after-unsent-compensation' ? `let armed = false, compensationCommit = -1;
const compensationMarker = ${JSON.stringify(join(directory, 'after-unsent-compensation-consumed'))};
parentPort.on('message', message => {
  if (existsSync(compensationMarker) || message.domain !== 'runs') return;
  const text = savedRows(message);
  if (text.includes('sending')) armed = true;
  else if (armed && text.includes('queued')) compensationCommit = message.id;
});
const post = parentPort.postMessage.bind(parentPort);
parentPort.postMessage = message => { if (message.id === compensationCommit && message.ok) { writeFileSync(compensationMarker, 'consumed', { flag: 'wx', mode: 0o600 }); process.exit(9); } post(message); };` : ''}
${fault === 'runs-refuse-compensation-loss' ? `const apply = runsDomain.commands.apply;
let refused = false;
runsDomain.commands.apply = { ...apply, run(context, payload) {
  if (!refused && lostIntent === payload.intent && !existsSync(lossMarker)) { refused = true; throw Object.assign(new Error('fixture known runs write refusal'), { storageCode: 'domain-failed' }); }
  return apply.run(context, payload);
} };` : ''}
${fault === 'refuse-once' ? `const apply = domain.commands.apply;
let refused = false;
domain.commands.apply = { ...apply, run(context, payload) {
  if (!refused) { refused = true; throw Object.assign(new Error('fixture known write refusal'), { storageCode: 'domain-failed' }); }
  return apply.run(context, payload);
} };` : ''}
${['corrupt', 'io'].includes(fault) ? `const head = domain.commands.head;
domain.commands.head = { ...head, run(context, payload) {
  const sqlite = process.getBuiltinModule('node:sqlite');
  // Genuine SQLite errors on disposable fixture paths, classified by the
  // production thread; no fabricated errcode or replacement SDK response.
  const db = new sqlite.DatabaseSync(${JSON.stringify(join(directory, fault === 'corrupt' ? 'corrupt.sqlite' : 'missing-parent/io.sqlite'))});
  try { db.prepare('SELECT * FROM damage').all(); } finally { db.close(); }
  return head.run(context, payload);
} };` : ''}
${fault === 'remote-completed-refused' && externalDomains ? `const apply = remoteDomain.commands.apply;
remoteDomain.commands.apply = { ...apply, run(context, payload) {
  const [, ...rows] = Buffer.from(payload.data, 'base64').toString('utf8').trimEnd().split('\\n');
  if (rows.some(row => JSON.parse(JSON.parse(row).json).result)) throw Object.assign(new Error('fixture completed receipt refusal'), { storageCode: 'domain-failed' });
  return apply.run(context, payload);
} };` : ''}
runStorageThread([domain, runsDomain, triggersDomain${includePermissions ? ', permissionsDomain' : ''}${externalDomains ? ', remoteDomain, autoPromptDomain, workflowsDomain' : ''}${threadFaultDomain ? ', fixtureDomain' : ''}]);`;
    const profile = JSON.stringify({ root, includePermissions, externalDomains, threadFaultDomain, manifest: manifest.digest, product: product && { sourceHash: product.artifact.sourceHash, serviceFixture: product.serviceFixture } });
    // Product normal bytes are validated and replaced below on every call; only generated fault strings are reused.
    const body = await fixtureCompileCache.compile(entry, directory, profile, async contents => {
      const result = await build({ stdin: { contents, resolveDir: root, sourcefile: 'retention-fixture-thread.ts', loader: 'ts' }, bundle: true, write: false, platform: 'node', format: 'cjs', target: 'node22', plugins: [servicePlugin], logLevel: 'silent' });
      return result.outputFiles[0].text;
    }, reuseThreads);
    const sourceHash = createHash('sha256').update(body).digest('hex');
    artifacts[fault] = { format: STORAGE_BUNDLE_FORMAT, sourceHash, source: `var __TOWER_STORAGE_SOURCE_HASH__ = "${sourceHash}";\n${body}` };
  }
  if(product) {
    if(JSON.stringify(product.manifest)!==JSON.stringify(manifest)) throw new Error('Exact final product profile mismatch.');
    const artifact=product.artifact, first=`var __TOWER_STORAGE_SOURCE_HASH__ = "${artifact.sourceHash}";\n`;
    if(!artifact.source.startsWith(first) || createHash('sha256').update(artifact.source.slice(first.length)).digest('hex')!==artifact.sourceHash) throw new Error('Product source bytes mismatch.');
    artifacts.normal=artifact;
  }
  const parentPath = join(directory, 'parent.mjs');
  // Compile only immutable parent code once. Every fixture still imports a private module and private identity.
  await writeFile(join(directory, 'identity-profile.mjs'), buildIdentityModule({ artifact: JSON.stringify(artifacts[defaultFault]), contexts: Object.values(artifacts).map(artifact => ({ sourceHash: artifact.sourceHash, manifest })) }));
  const parentProfile = JSON.stringify({ root, includePermissions, externalDomains, threadFaultDomain, serviceFixture: product?.serviceFixture });
  const parentBody = await fixtureCompileCache.compile('private-parent-module', directory, `parent:${parentProfile}`, async () => {
    const result = await build({ entryPoints: [join(root, 'tests/server/storage/fixtures/parent.ts')], write: false, bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'silent', external: ['tower-fixture-private-identity'], plugins: [servicePlugin, buildIdentityPlugin('export { BUILD_STORAGE } from "tower-fixture-private-identity";')] });
    const body = result.outputFiles[0].text;
    assert.ok(body.includes('"tower-fixture-private-identity"'), 'private identity import was not retained');
    return body.replaceAll('"tower-fixture-private-identity"', '"./identity-profile.mjs"');
  }, reuseThreads);
  await writeFile(parentPath, parentBody);
  const storage = await import(pathToFileURL(parentPath).href) as typeof Parent;
  const bundle = (fault = defaultFault) => {
    const captured = storage.storageBundleFromArtifact(JSON.stringify(artifacts[fault]), 'artifact');
    if (!captured.ok) throw new Error(captured.failure.message);
    return captured;
  };
  await writeFile(join(directory, 'manifest.json'), JSON.stringify({ manifest, artifacts: Object.fromEntries(Object.entries(artifacts).map(([key, artifact]) => [key, artifact.sourceHash])) }));
  return { directory, manifest, storage, bundle };
}

/** Product-profile tests and benchmark share the exact built candidate SDK, including SEA source identity. */
export async function currentProductProfile() {
  const root=fileURLToPath(new URL('../../../../',import.meta.url));
  const storage=await import(pathToFileURL(join(root,'dist/server/storage/index.js')).href) as typeof Parent;
  const context=storage.storageBuildContext(await storage.captureStorageBundle());
  if(!context.ok) throw new Error('Built product SDK contract held.');
  const artifact=JSON.parse(await readFile(join(root,'dist/server/storage/generated/thread-bundle.json'),'utf8')) as StorageThreadArtifact;
  if(artifact.sourceHash!==context.identity.sourceHash) throw new Error('Built product source identity mismatch.');
  return {artifact,manifest:context.manifest};
}
