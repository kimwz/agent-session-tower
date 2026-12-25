import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const file = (name: string) => readFile(new URL(`../../../server/runs/${name}`, import.meta.url), 'utf8');
const finder = (source: string) => (text: string) => { const index = source.indexOf(text); assert.notEqual(index, -1, text); return index; };

// The worker applies a restore before any service reads its files, and hands off only after the skills are restored.
test('the worker restores in order: files before services, the Vault before triggers, skills before a handoff', async () => {
  const source = await file('worker.ts'), at = finder(source);
  assert.ok(at('await storage.attempt();') < at('await storage.startupGate();'));
  const restoredRuns = at('runs.useStorage(database, { afterRetiredStage: runsRetirements.length > 0 })');
  assert.ok(at('await storage.startupGate();') < restoredRuns);
  assert.ok(restoredRuns < at('takeWorkerRestore(stateDir'));
  assert.ok(at('takeWorkerRestore(stateDir') < at('sessions.start()'));
  // A retired runs stage: restore cancels queued runs before anything can start them; the mark goes only after that restore was saved.
  assert.ok(at('await unsettledRunsRetirements(stateDir).catch(') < restoredRuns);
  assert.ok(at('    await runs.start();') < at('settleRunsRetirements(runsRetirements.filter('));
  assert.ok(at('settleRunsRetirements(runsRetirements.filter(') < at('runs.markReady()'));
  // A storage retry while running retired this worker's own runs stage: settled once its live runs were saved again.
  const storage = await file('worker-storage.ts'), retry = storage.slice(finder(storage)('private async again()'), finder(storage)('readonly recover ='));
  // The marks are fixed before the save and settled inside this retry, never ones a later retry makes.
  const marks = finder(retry)('const marks = await unsettledRunsRetirements(this.options.stateDir);');
  assert.ok(finder(retry)("services.release('storage')") < marks);
  assert.ok(marks < finder(retry)('await runs.flushState(); await settleRunsRetirements(marks);'));
  assert.ok(at('await sessions.quiesce()') < at('takeWorkerRestore(stateDir'));
  assert.ok(at('new SecretService(') < at('new TriggerService('));
  assert.ok(at('triggers.start(restoring') < at('runs.markReady()'));
  assert.ok(at('runs.markReady()') < at('restoring.finish('));
  // Known to the handover from the moment admission opens, with nothing between: an update asked for at once waits for
  // the skills, and a start that fails before leaves them to the next worker (storage-diagnostic-worker.test.ts).
  assert.doesNotMatch(source.slice(at('storage.admit();'), at('restoringSkills = true;')), /\bawait\b/);
  // A CLI update under way holds a handoff back only once the start cannot fail any more.
  assert.ok(at('github.startRuntimeEffects()') < at("services.add('tools', tools)"));
  assert.match(source, /importPending: \(id, password\) => importPendingSecret\([^\n]*restoreTriggers: async backup => \{[^\n]*triggerEngine\.restoreBackup\(backup\)/);
});

test('all seven authorities precede restore and effects; the storage opens with the global hold callback', async () => {
  const source = await file('worker.ts'), at = finder(source);
  assert.match(await file('worker-storage.ts'), /openWorkerStorage\(\{[^\n]*onUnavailable: status => this\.fail\(\{\}, status\)/);
  assert.ok(at('permissionRepository.load()') < at('storage.domainsReady = true'));
  assert.ok(at('storage.domainsReady = true') < at('await takeWorkerRestore'));
  const skills = source.slice(at('const skills = new SkillService'), at("services.add('skills'"));
  assert.match(skills, /runAutoPromptModel\(request, \{ stateDir, beforeSpawn:requireEffects/);
  // Old receipts go only once every domain has read its own unresolved writes, and never past a handoff or a hold.
  assert.ok(at("services.release('startup');") < at('receiptCleanup.start()'));
  assert.match(source, /ready: async \(\) => \{ if \(paused\) return false; await requireEffects\(\); return !paused; \}/);
});
