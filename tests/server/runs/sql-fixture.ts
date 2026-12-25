import { mkdir } from 'node:fs/promises';
import { RunManager as ProductionRunManager } from '../../../server/runs/manager.js';
import type { Inserts } from '../../../server/runs/inserts.js';
import type { LiveTurns } from '../../../server/runs/live-turns.js';
import type { Queue } from '../../../server/runs/queue.js';
import type { ToolNotices } from '../../../server/runs/tool-notices.js';
import type { Outcomes } from '../../../server/runs/outcomes.js';
import type { UpdateDrain } from '../../../server/runs/update-drain.js';
import type { RunTable } from '../../../server/runs/run-table.js';
import type { RunView } from '../../../server/runs/run-view.js';
import type { RetentionGate } from '../../../server/runs/retention-gate.js';
import type { AttachmentSweep } from '../../../server/stores/attachment-sweep.js';
import type { StorageClient, StorageClientOptions } from '../../../server/storage/client.js';
import { StorageCommandError } from '../../../server/storage/contract.js';
import { RunsRepository } from '../../../server/runs/storage-repository.js';
import { RetentionRepository } from '../../../server/sessions/retention/storage-repository.js';
import { canonical, type RunDocuments } from '../../../server/runs/storage-codec.js';
import { TriggersRepository } from '../../../server/triggers/storage-repository.js';
import { empty, serializeState } from '../../../server/triggers/state.js';
import { currentStorage } from '../../helpers/current-storage.js';
import { faultBuild } from '../../helpers/fault-storage.js';

/** The command error class of the SDK a fixture client belongs to: the product's, or its fault build's. */
const commandErrors = new WeakMap<StorageClient, typeof StorageCommandError>();
export function fixtureCommandError(client: StorageClient) {
  const error = commandErrors.get(client);
  if (!error) throw new Error('Fixture SDK error class is not captured.');
  return error;
}
/**
 * The runs fixture's storage in `stateDir`: the current build (currentStorage) with only the runs authority, imported
 * from `initial` (or empty) when it is missing. `threadFault` makes it with a fault build of its own that also carries
 * the fixture domain (putThenDie, …), whose client then throws that build's command errors.
 */
export async function actualStorage(stateDir: string, initial?: RunDocuments, threadFault = false, onUnavailable?: StorageClientOptions['onUnavailable'], limits?: StorageClientOptions['limits']) {
  let client: StorageClient;
  if (threadFault) {
    const build = await faultBuild(undefined, { threadFaultDomain: true });
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    client = await build.storage.openStorage({ stateDir, bundle: build.bundle(), onUnavailable, limits });
    commandErrors.set(client, build.storage.StorageCommandError);
    try { await client.prepare({ allowMigration: true }); } catch (error) { await client.close(); throw error; }
  } else {
    client = await currentStorage(stateDir, { initialize: false, onUnavailable, limits });
    commandErrors.set(client, StorageCommandError);
  }
  try {
    const repository = new RunsRepository(client);
    if (!await repository.databaseAuthority()) await repository.importPrepared(initial ?? { runs: [], created: [], instructions: {} }, 'a'.repeat(64), 'runs-fixture-initial-import');
    else if (initial) throw new Error('Fixture initial import cannot overwrite an existing SQL authority.');
    return client;
  } catch (error) { await client.close(); throw error; }
}

/** Import only the missing runs authority on the consumer's existing shared SDK. */
export async function importFixtureRuns(client: StorageClient, initial: RunDocuments = { runs: [], created: [], instructions: {} }): Promise<void> {
  const repository = new RunsRepository(client);
  if (!await repository.databaseAuthority()) {
    await repository.importPrepared(initial, 'a'.repeat(64), 'runs-fixture-initial-import');
    const receipt = await client.receipt('runs-fixture-initial-import-commit');
    if (!receipt.found || receipt.receipt.scope !== 'runs' || !await repository.databaseAuthority()) throw new Error('Runs fixture import receipt/authority is missing.');
  }
}

/** Retention and observer fixtures share the runs SDK and its released SQL commands. */
export async function importFixtureRetention(client: StorageClient, migratedAt = Date.UTC(2026, 8, 1)): Promise<void> {
  const repository = new RetentionRepository(client);
  if (!await repository.databaseAuthority()) {
    await repository.importPrepared({
      journal: { version: 1, migratedAt, entries: [], policies: [] }, observations: { version: 1, entries: [] },
    }, 'a'.repeat(64), 'retention-fixture-initial-import');
    const receipt = await client.receipt('retention-fixture-initial-import-commit');
    if (!receipt.found || receipt.receipt.scope !== 'retention' || !await repository.databaseAuthority()) throw new Error('Retention fixture import receipt/authority is missing.');
  }
}

/** Fresh consumer state uses the released trigger owner on the common actual SDK. */
export async function importFixtureTriggers(client: StorageClient): Promise<void> {
  const repository = new TriggersRepository(client);
  if (!await repository.databaseAuthority()) {
    await repository.importPrepared(empty(), 'b'.repeat(64), 'triggers-fixture-initial-import');
    const receipt = await client.receipt('triggers-fixture-initial-import-commit');
    if (!receipt.found || receipt.receipt.scope !== 'triggers' || !await repository.databaseAuthority()) throw new Error('Triggers fixture import receipt/authority is missing.');
  }
}

/** The production manager as it is, with its parts open to tests that set a state up, or look at one, that no request shows. */
export class OpenRunManager extends ProductionRunManager {
  declare readonly table: RunTable;
  declare readonly live: LiveTurns;
  declare readonly outcomes: Outcomes;
  declare readonly drain: UpdateDrain;
  declare readonly inserts: Inserts;
  declare readonly notices: ToolNotices;
  declare readonly queue: Queue;
  declare readonly view: RunView;
  declare readonly retention: RetentionGate;
  declare readonly attachmentSweep: AttachmentSweep;
}

/** Consumer fixtures run the production manager against an actual imported SQL authority, with a short Claude finish recheck. */
export class RunManager extends OpenRunManager {
  private fixtureClient?: StorageClient;
  private bound: boolean;
  private fixtureClosed = false;
  constructor(private readonly fixtureOptions: ConstructorParameters<typeof ProductionRunManager>[0] & { fixtureInitial?: RunDocuments; fixtureThreadFault?: boolean; fixtureOnUnavailable?: StorageClientOptions['onUnavailable']; fixtureLimits?: StorageClientOptions['limits'] }) {
    // Fake Claude processes write their bookends with the result; they need no 250 ms grace for a later stdout chunk.
    // A fixture that names the option (even as undefined, for the production default) gets exactly what it names.
    super({ ...fixtureOptions, claudeFinishRecheckMs: 'claudeFinishRecheckMs' in fixtureOptions ? fixtureOptions.claudeFinishRecheckMs : 1 }); this.bound = Boolean(fixtureOptions.storage);
  }
  override useStorage(storage: StorageClient): void { super.useStorage(storage); this.bound = true; }
  fixtureIsClosed(): boolean { return this.fixtureClosed; }
  sqlFixture(): StorageClient {
    const client = this.fixtureClient ?? this.fixtureOptions.storage;
    if (!client) throw new Error('Run fixture SQL has not started.');
    return client;
  }
  override async start(): Promise<void> {
    if (!this.bound) {
      if (!this.fixtureOptions.stateDir) throw new Error('Run fixture requires its isolated stateDir.');
      this.fixtureClient = await actualStorage(this.fixtureOptions.stateDir, this.fixtureOptions.fixtureInitial, this.fixtureOptions.fixtureThreadFault, this.fixtureOptions.fixtureOnUnavailable, this.fixtureOptions.fixtureLimits);
      this.useStorage(this.fixtureClient);
    }
    this.fixtureClosed = false;
    await super.start();
  }
  override async close(): Promise<void> {
    try { await super.close(); } finally { await this.fixtureClient?.close(); this.fixtureClosed = true; }
  }
}

export async function fixtureDocuments(manager: RunManager): Promise<RunDocuments> {
  const client = manager.sqlFixture();
  // Reopening the same fixture SDK is sequential with the closed manager; never a second writer.
  const closed = manager.fixtureIsClosed();
  if (closed) { await client.reopen(); await client.prepare({ allowMigration: false }); }
  try { return (await new RunsRepository(client).exportCurrent()).documents; }
  finally { if (closed) await client.close(); }
}

export async function fixtureReplaceRuns(manager: RunManager, runs: RunDocuments['runs']): Promise<void> {
  const client = manager.sqlFixture(), closed = manager.fixtureIsClosed();
  if (closed) { await client.reopen(); await client.prepare({ allowMigration: false }); }
  try {
    const repository = new RunsRepository(client), { rows } = await repository.exportCurrent();
    await repository.update([
      ...rows.filter(row => row.kind === 'run').map(row => ({ ...row, previous: row.json, remove: true })),
      ...runs.map(run => ({ kind: 'run' as const, id: run.id, json: canonical(run), previous: null })),
    ]);
  } finally { if (closed) await client.close(); }
}

export async function fixtureTriggerText(manager: RunManager): Promise<string> {
  const client = manager.sqlFixture(), closed = manager.fixtureIsClosed();
  if (closed) { await client.reopen(); await client.prepare({ allowMigration: false }); }
  try { return serializeState((await new TriggersRepository(client).exportCurrent()).documents); }
  finally { if (closed) await client.close(); }
}

/** A quiet fixture models the process exit after final handoff flush, before releasing its SDK lease.
 * Ordinary owner close cancels queued work; a stopped predecessor must preserve it for the successor.
 */
const stoppedFixtureWriters = new WeakSet<ProductionRunManager>();
export async function stopFixtureWriter(manager: ProductionRunManager): Promise<void> {
  const stopped = manager as OpenRunManager;
  if (stoppedFixtureWriters.has(manager)) return;
  manager.holdStorage();
  await manager.pauseAttachmentCleanup();
  await manager.flushState();
  if (stopped.live.size) throw new Error('Only an exact quiet fixture writer can release its lease.');
  stopped.table.stop();
  stopped.queue.stop();
  stoppedFixtureWriters.add(manager);
}
