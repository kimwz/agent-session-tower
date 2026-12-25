import { collectAutomationSettings, restoreAutomationSettings, guardSlackConnectionRestore } from '../slack/backup.js';
import type { WorkerSqlSettings } from '../backup/payload.js';
import { RemoteRepository } from '../remote/storage-repository.js';
import { AutoPromptRepository } from '../auto-prompt/storage-repository.js';
import { WorkflowRepository } from '../coordinator/storage-repository.js';
import { PermissionsRepository } from '../permissions/storage-repository.js';
import { captureStorageBundle, storageBuildContext, StorageCommandError } from '../storage/index.js';
import { ReceiptCleanup } from '../storage/receipt-cleanup.js';
import { settleRunsRetirements, unsettledRunsRetirements } from '../storage/stranded-stages.js';
import { latestNativeUserMessage } from './native-user-message.js';
import { noticeAdmission, noticeTiming } from './continuations.js';
import { installLaunchShims, launchMarksDir } from '../sessions/launch-marks.js';
import { finishedAutomationSessionIds } from '../../shared/automation-sessions.js';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import type { Session } from '../../shared/types.js';
import { AutoPromptManager } from '../auto-prompt/manager.js';
import { SlackService } from '../slack/service.js';
import { takeWorkerRestore, workerRestoreWaits } from '../backup/restore-files.js';
import { lockedPorts } from '../instance/state-lock.js';
import { hostLock, outliveWeb, thisBuild } from '../ipc/launch.js';
import { TurnHostClient } from '../turns/client.js';
import { trustWorkspace } from '../providers/workspace-trust.js';
import { SessionService } from '../sessions/service.js';
import { ClosedSessionStore } from '../stores/closed-sessions.js';
import { ProjectGroupStore } from '../stores/project-groups.js';
import { cloneRepository, folderRepository, workspaceClones } from '../repositories/clone.js';
import { gitRunner } from '../repositories/git.js';
import { WorktreeJanitor } from '../worktrees/janitor.js';
import { openCodexBridgeRun } from './codex-bridge.js';
import { RunManager } from './manager.js';
import { inMasterFolder } from './subscription.js';
import { PUBLIC_TRIGGER_PREFIX } from './origin.js';
import { autoUpdateEnabled, ToolUpdates } from '../updates/tools.js';
import { isDefaultStateDir } from '../state-dir.js';
import { join } from 'node:path';
import { readHandoffCarry } from './handoff.js';
import { REMOTE_FOLDER_REFUSED, TriggerService } from '../triggers/service.js';
import { GitHubCoordinator } from '../triggers/github-coordinator.js';
import { PublicAgentService } from '../public-agents/service.js';
import { TowerApi } from '../api/tower-api.js';
import { CapabilityRegistry } from '../api/mcp.js';
import { sessionToolsKey } from '../api/session-tools.js';
import { DecisionService } from '../decisions/service.js';
import { relatedSessionNotes } from '../sessions/related.js';
import { sessionBrowsers } from '../api/run-tools.js';
import { heldByTurn } from '../api/turn-tools.js';
import { browserNote } from '../browser/tools.js';
import { RemoteExclusionStore } from '../remote/exclusions.js';
import { FollowedHostStore } from '../link/follow.js';
import type { ManagedSection } from '../../shared/managed.js';
import { remoteSessionIds, remoteTriggerLaunch } from '../remote/visibility.js';
import { RemoteRequestLedger } from '../remote/request-ledger.js';
import { SkillService } from '../skills/service.js';
import { SessionTasks } from '../sessions/tasks.js';
import { SessionCompactions } from '../sessions/compaction/service.js';
import { PageSearch } from '../sessions/page-search.js';
import type { SearchConversation } from '../sessions/search.js';
import { SecretService } from '../secrets/service.js';
import { SecretRuntime } from '../secrets/runtime.js';
import { SecretUseReviewer } from '../secrets/reviewer.js';
import { SECRET_CONNECTION_INSTRUCTIONS } from '../secrets/notices.js';
import { SecretStore } from '../triggers/secrets.js';
import { listPendingSecretImports, importPendingSecret } from '../secrets/imports.js';
import { openLegacyImport } from '../backup/secrets.js';
import { installAgentGuidance } from '../agent-guidance/install.js';
import { PermissionService } from '../permissions/service.js';
import { PermissionReviewer } from '../permissions/reviewer.js';
import { readConversation } from '../permissions/context.js';
import { PermissionRunner } from '../permissions/runner.js';
import { TOWER_NOTICE } from '../../shared/task-notification.js';
import { MAX_RUN_SECONDS, ruleGuards, type PermissionRequest } from '../../shared/permissions.js';
import { skillHomes } from '../skills/files.js';
import { runAutoPromptModel } from '../auto-prompt/native.js';
import { modelRoleNotes } from '../models/notes.js';
import { runnerContext } from './runner-context.js';
import { runnerPaths } from './runner-protocol.js';
import { startRunnerHost, type RunnerHostOptions, type WorkerManagedSection } from './worker-host.js';
import { leaving, WorkerServices } from './worker-services.js';
import { WorkerStorage } from './worker-storage.js';
import { TowerError } from '../../shared/errors.js';
import { RetentionService } from '../sessions/retention/service.js';
import { RetentionCycleLog } from '../sessions/retention/cycle-log.js';
import { RetentionArchive } from '../sessions/retention/archive.js';
import { RetentionStore } from '../sessions/retention/store.js';
import { permissionRetentionPending, RetentionObserver } from '../sessions/retention/observer.js';
import { createNativeRetentionAdapter } from '../sessions/retention/provider.js';
import { TemporaryCollector, inspectTemporaryProtection } from '../temporary/directories.js';

/**
 * The execution worker: starts every service in order behind the storage gate, then serves the web until a newer worker
 * takes over or nothing needs it. `testing` is for tests only (no production caller passes it): its `scheduleChecks`
 * drives every host this worker starts, so a test can count completed handoff checks instead of waiting seconds.
 */
export async function runRunnerWorker(stateDir: string, testing: Pick<RunnerHostOptions, 'scheduleChecks'> = {}): Promise<void> {
  const paths = await runnerPaths(stateDir);
  // Read once, before anything is started: children of this worker must inherit neither the proof nor its stdin.
  const handoffNonce = process.env.TOWER_HANDOFF && /^[a-f\d]{32}$/.test(process.env.TOWER_HANDOFF) ? process.env.TOWER_HANDOFF : undefined;
  delete process.env.TOWER_HANDOFF;
  let carry = handoffNonce ? await readHandoffCarry(process.stdin) : undefined;
  const release = await hostLock(paths.runtime).catch(error => { carry?.fill(0); throw error; });
  if (!release) { carry?.fill(0); return; }
  const bundle = await captureStorageBundle();
  const sessions = new SessionService({ launchProofs: join(stateDir, 'agent-launches.json'), launchMarks: launchMarksDir(stateDir) });
  await sessions.quiesce();
  const runOptions: ConstructorParameters<typeof RunManager>[0] = { stateDir, getSession: id => sessions.get(id), refreshSessions: () => sessions.refresh(true),
    latestUserMessage: id => latestNativeUserMessage(runs, id, nativeId => sessions.detail(nativeId, undefined, 200)),
    openCodexBridge: options => openCodexBridgeRun({ ...options, codexHome: sessions.codexHome }), trustWorkspace, holdUntilReady: true,
    turnHost: new TurnHostClient({ stateDir, instance: randomUUID() }) };
  const runs: RunManager = new RunManager(runOptions);
  const services = new WorkerServices();
  services.add('runs', runs);
  let host: Awaited<ReturnType<typeof startRunnerHost>> | undefined;
  /** What the start waits for when that is not the storage, which is ready by then. */
  let waitsFor: string | undefined;
  const storage = new WorkerStorage({ stateDir, bundle, build: storageBuildContext(bundle), runs, sessions, services, serve: () => serveHeld(), changed: () => host?.changed() });
  const { requireEffects } = storage;
  // Every host has it, the diagnostic one too: pages know what the owner closed only from the worker.
  const closedSessions = new ClosedSessionStore(stateDir);
  const everyHost: RunnerHostOptions = { ...testing, stateDir, sessions, runs, closedSessions, releaseStateLock: release, handoffNonce,
    storage: () => waitsFor && storage.status.state === 'ready' ? { ...storage.status, reason: waitsFor } : storage.status, retryStorage: storage.retry, storageRecovery: storage.recover, closeStorage: storage.close, onCloseFailure: () => storage.fail(), restoreWaits: () => workerRestoreWaits(stateDir),
    busy: exit => exit === 'storage' && storage.busy() || services.busy(exit), hold: reason => { void services.hold(reason); }, release: reason => services.release(reason) };
  /** The diagnostic host: pages see why the start waits or failed, and the owner can retry, recover or hand over. */
  const serveHeld = async () => {
    host ??= await startRunnerHost({ ...everyHost, restoring: true,
      settle: async () => { await storage.settled(); await sessions.quiesce(); }, quiesce: () => runs.flushState(), resume: () => storage.show(),
      onHandedOff: () => { carry?.fill(0); sessions.stop(); setTimeout(() => process.exit(0), 100); } });
  };
  await storage.attempt();
  // Gate(core), not prepare's claim, precedes every restore and startup effect.
  await storage.startupGate();
  // A retired runs write (this start or an earlier one whose restore was not saved) may have started a queued run.
  const runsRetirements = await unsettledRunsRetirements(stateDir).catch((error: unknown) => {
    console.error(`Stranded stage evidence could not be listed; runs restore starts no queued run: ${error instanceof Error ? error.message : String(error)}`);
    return ['(unlisted)'];
  });
  const database = storage.database!;
  runs.useStorage(database, { afterRetiredStage: runsRetirements.length > 0 });
  await storage.startupGate();
  const externalRemote = new RemoteRepository(database);
  const externalPrompts = new AutoPromptRepository(database);
  const externalWorkflows = new WorkflowRepository(database);
  const externals = [externalRemote, externalPrompts, externalWorkflows];
  const permissionRepository = new PermissionsRepository(database, stateDir, error => storage.fail({ code: 'permissions-receipt-held', reason: String(error) }));
  storage.externalPending = () => externals.some(repository => Boolean(repository.pending()));
  // openWorkerStorage made every domain authority present.
  await storage.step(() => permissionRepository.load(), error => ({ code: 'all-domains-bootstrap-held', reason: String(error), sessionsAvailable: false }));
  storage.permissionsHeld = async () => permissionRepository.held();
  await storage.startupGate();
  storage.domainsReady = true;
  const settingsOwner = {
    restore: async (name: import('../backup/payload.js').WorkerSqlFile, incoming: unknown) => {
      await requireEffects();
      if (name === 'permissions.json') {
        const settingsPermissions = new PermissionService({ stateDir, repository: permissionRepository, session: id => runs.getSession(id) });
        await settingsPermissions.start();
        const head = await permissionRepository.head();
        if (!head.authority) throw new Error('Permission SQL authority missing.');
        await settingsPermissions.restoreBackup(incoming, `backup-${randomUUID()}`, head.authority.generation);
      } else await restoreAutomationSettings(externalWorkflows, name === 'slack-automation.json' ? 'slack' : 'github', incoming);
    },
    guardSlackConnection: async (existing: unknown, incoming: unknown) => {
      await requireEffects();
      await guardSlackConnectionRestore(externalWorkflows, existing, incoming);
    },
  };
  const restoring = await takeWorkerRestore(stateDir, settingsOwner).catch(error => { console.error(`A waiting restore was not applied: ${error instanceof Error ? error.message : String(error)}`); return undefined; });
  // Only the Tower on the account's own state folder keeps its Claude Code and Codex current, so two never update one install.
  // It is there even with automatic updates off: an install a previous worker left running is still waited for.
  const tools = isDefaultStateDir(stateDir) ? new ToolUpdates({ stateDir, env: process.env,
    // npm replaces files as it goes: then no session of that CLI may be working anywhere, in Tower's terminals included.
    hold: (provider, quiet) => quiet && sessions.list().some(session => session.provider === provider && session.status === 'working') ? undefined : runs.holdProvider(provider) }) : undefined;
  let initializedRetention: RetentionService | undefined;
  let coldIssues: string[] = [];
  const nativeRoots = { claude: [join(sessions.claudeHome, 'projects')], codex: [join(sessions.codexHome, 'sessions'), join(sessions.codexHome, 'archived_sessions')] };
  const retentionStore = new RetentionStore(join(stateDir, 'retention'), { storage: database });
  const retentionArchive = new RetentionArchive(join(stateDir, 'retention-cold'), [...nativeRoots.claude, ...nativeRoots.codex], [join(stateDir, 'retention-originals')]);
  const nativeRetention = createNativeRetentionAdapter(nativeRoots, { coldRoot: join(stateDir, 'retention-originals'), codexHome: sessions.codexHome, claudeHome: sessions.claudeHome });
  let publishedMembers: ReturnType<RetentionStore['list']>[number]['members'] = [];
  const publishCold = () => {
    let allMembers = retentionStore.list().flatMap(entry => entry.members || []);
    if (storage.status.state !== 'ready') {
      const retained = new Map((publishedMembers || []).map(member => [`${member.operationId}:${member.sessionId}`, member]));
      for (const member of allMembers) if (member.state === 'cold' || !retained.has(`${member.operationId}:${member.sessionId}`)) retained.set(`${member.operationId}:${member.sessionId}`, member);
      allMembers = [...retained.values()];
    }
    publishedMembers = allMembers;
    runs.setRetentionLineage(allMembers,sessions.retentionRecords().launchers);
    const members = allMembers.filter(member => member.state === 'cold');
    sessions.setColdRegistry(members.flatMap(member => [member.originalPath, ...(member.coldPath ? [member.coldPath] : [])]), allMembers.filter(member => member.state !== 'restored').map(member => `${member.provider}:${member.nativeId}`), async () => { if (storage.status.state !== 'ready') return { complete: false, issues: ['storage-held'] }; await initializedRetention?.reconcileCold(); const issues = initializedRetention?.coldInspectionIssues() || coldIssues; return { complete: !issues.length, issues }; });
    // One in conflict whose record is not read here either is as far away: a message brings it back, or says why it cannot.
    const away = allMembers.filter(member => member.state === 'cold' || member.state === 'conflict' && !sessions.get(`${member.provider}:${member.nativeId}`));
    runs.setColdSessions(away.map(member => member.sessionId), id => initializedRetention ? initializedRetention.restoreSession(id) : Promise.reject(new Error('Retention is not ready.')));
  };
  let temporaryReferences = (): string[] => [];
  const temporary = new TemporaryCollector({ protection: async () => {
    const inspected = await inspectTemporaryProtection();
    const underway = new Set(runs.list().filter(run => run.status === 'queued' || run.status === 'running').map(run => run.sessionId));
    return { complete: inspected.complete && !sessions.scanning,
    issues: [...inspected.issues, ...(sessions.scanning ? ['session-scan-in-progress'] : [])], openedPaths: inspected.openedPaths, paths: [...inspected.paths, ...temporaryReferences(), stateDir, paths.directory,
      ...runs.sessionList(sessions.list()).filter(session => session.activeProcess || session.status === 'working' || session.scheduledAt || session.creationPending || underway.has(session.id)).map(session => session.cwd)] }; } });
  try {
    await closedSessions.start();
    // Physical failures of the storage say so themselves; a cold journal that cannot be read holds a healthy one.
    await storage.step(() => retentionStore.start(), error => database.status().state === 'unavailable' ? {} : { code: 'cold-journal-unavailable', reason: String(error) });
    storage.publishCold = publishCold;
    try {
      const entries = retentionStore.list();
      const members = entries.flatMap(entry => entry.members || []).filter(member => member.state !== 'restored');
      if (members.length) {
        const inspected = await nativeRetention.inspectCold(members);
        coldIssues = inspected.complete ? [] : inspected.issues;
        const updates = new Map(inspected.members.map(member => [`${member.operationId}:${member.sessionId}`, member]));
        const changed = entries.map(entry => ({ ...entry, members: entry.members?.map(member => updates.get(`${member.operationId}:${member.sessionId}`) || member) })).filter((entry, index) => JSON.stringify(entry) !== JSON.stringify(entries[index]));
        if (changed.length) { await storage.startupGate(); await retentionStore.putMany(changed); }
      }
    } catch (error) { coldIssues = ['cold-inspection-failed']; console.error(`Cold inspection unavailable: ${String(error)}`); }
    await storage.startupGate();
    publishCold();
    sessions.resume();
    await sessions.start();
    publishCold();
    storage.status.sessionsAvailable = true;
    await storage.startupGate();
    const shims = await installLaunchShims(stateDir, thisBuild()).catch(error => { console.error(`Launch shims were not installed: ${error instanceof Error ? error.message : String(error)}`); return undefined; });
    if (shims) runOptions.launchMarks = { shims, marks: launchMarksDir(stateDir) };

    // Before any turn can start: a CLI still being replaced by an installer from before is held first.
    await storage.startupGate();
    await tools?.start(autoUpdateEnabled());
    await storage.startupGate();
    // What the turn host still runs is taken over first; while that does not answer, pages see why this start waits.
    await runs.start({ waiting: () => { waitsFor = 'Tower waits for its turn host, which does not answer at the moment. The tasks it runs go on.'; return serveHeld(); } });
    waitsFor = undefined;
    // runs.start() saved the restore (its flush throws otherwise): the queued runs it cancelled stay cancelled.
    if (runsRetirements.length) await settleRunsRetirements(runsRetirements.filter(path => path !== '(unlisted)')).catch(error => console.error(`Retired runs stage evidence stays unsettled: ${error instanceof Error ? error.message : String(error)}`));
    // The web process saves the remote-sharing exclusion list; this copy follows it on every refresh.
    const exclusions = new RemoteExclusionStore(stateDir);
    await exclusions.start();
    // The web saves which controlling Tower this computer follows; decisions that depend on it read it again first.
    const followedHost = new FollowedHostStore(stateDir);
    await followedHost.start();
    /** Each section's owning module registers its export and apply here (see WorkerManagedSection). */
    const managed = new Map<ManagedSection, WorkerManagedSection>();
    const externalGate = async () => { await requireEffects(); for (const repository of externals) await repository.gate(); };
    const ledger = new RemoteRequestLedger(stateDir,Date.now,undefined,externalRemote,externalGate);
    await ledger.start();
    services.add('ledger', ledger);
    const context = await runnerContext({ stateDir, runs, sessions, exclusions });
    // Remote requests route without excluded folders and without any coordinator conversation, Slack or GitHub.
    let coordinators = (): ReadonlySet<string> => new Set();
    const git = gitRunner();
    const autoPrompts = new AutoPromptManager({ stateDir, runs, repository:externalPrompts, effectGate:externalGate, remote: { prepare: (paths, options) => exclusions.prepare(paths, options), matcher: () => exclusions.matcher(), coordinators: () => coordinators() },
      workspace: { clones: () => workspaceClones(), repositoryOf: cwd => folderRepository(cwd, git), clone: (url, signal) => cloneRepository(url, { git, signal }) }, ...context });
    services.add('autoPrompts', autoPrompts);
    await storage.startupGate();
    await autoPrompts.start();
    // The owner's fast-judgment settings are read again each time, so a change on the settings page applies at once.
    const decisions = new DecisionService(stateDir,undefined,undefined,externalGate);
    const slack = new SlackService({ stateDir, runs, autoPrompts, repository:externalWorkflows,effectGate:externalGate, refresh: context.refresh,
      followUpEngine: async () => { await decisions.start(); return decisions.engine('slackFollowUps'); } });
    // GitHub coordinators use a trigger's credentials; the trigger engine starts right after.
    let triggerEngine: TriggerService | undefined;
    const github = new GitHubCoordinator({ stateDir, runs, autoPrompts, repository:externalWorkflows,effectGate:externalGate, currentSource:id=>triggerEngine?.githubSource(id), refresh: context.refresh, language: () => slack.language(),
      github: (triggerId, fresh, beforeSend) => { if (!triggerEngine) throw new Error('Triggers are still starting.'); return triggerEngine.githubClient(triggerId, fresh, beforeSend); } });
    services.add('github', github);
    coordinators = () => new Set([...slack.coordinatorSessionIds(), ...github.coordinatorSessionIds()]);
    // A delegated task's run stays until its coordinator has finished with it, across pruning and restarts.
    runs.setRetained(() => [...slack.automation.retainedRuns(), ...github.automation.retainedRuns()]);
    const capabilities = new CapabilityRegistry(heldByTurn(runs));
    capabilities.grant(await sessionToolsKey(stateDir), { kind: 'session-reader' });
    const secretService = new SecretService({ stateDir });
    await secretService.start();
    const secretStore = new SecretStore(stateDir, { vault: secretService });
    // Uses by sessions the owner did not open are checked for obvious attacks first; a storage hold refuses them.
    const secretReviewer = new SecretUseReviewer({ stateDir, gate: requireEffects,
      model: (request, options) => runAutoPromptModel(request, { stateDir, timeoutMs: options.timeoutMs, beforeSpawn: options.beforeSpawn }),
      sources: {
        subject: context => {
          const origin = runs.get(context.runId)?.origin ?? runs.sessionOrigin(context.sessionId);
          return { ...(origin ? { origin: { kind: origin.kind, workflowId: origin.workflowId, triggerId: origin.triggerId, controllerId: origin.controllerId } } : {}), outsideInput: runs.sessionOrigin(context.sessionId)?.untrustedInput === true };
        },
        // One page from the end: the review reads only the last few messages.
        conversation: async sessionId => (await sessions.detail(runs.nativeSessionId(sessionId), undefined, 40, { previousUser: false }))?.messages ?? [],
      } });
    const secrets = new SecretRuntime({ stateDir, service: secretService, runs, reviewer: secretReviewer, effects: requireEffects, effectsReady: storage.effectsReady, followed: () => followedHost.reload(),
      onConnect: sessionId => runs.notifyToolChange(SECRET_CONNECTION_INSTRUCTIONS, sessionId),
      onShareNotice: () => host?.changed(),
      isClosed: async id => { const saved = new ClosedSessionStore(stateDir); await saved.start(); return saved.closedIds().has(id); },
      migrate: () => secretStore.migrate(), pendingImports: () => listPendingSecretImports(stateDir),
      importPending: (id, password) => importPendingSecret(stateDir, id, password, secretService, { openLegacy: openLegacyImport, restoreTriggers: async backup => { if (!triggerEngine) throw new Error('Triggers are still starting.'); await triggerEngine.restoreBackup(backup); } }) });
    services.add('secrets', secrets);
    // The previous worker's open vault: turns restored below find it as the owner left it.
    if (carry) await secrets.adopt(carry).catch(() => { console.error('The vault handed over by the previous worker did not open; it stays locked until unlocked.'); }).finally(() => { carry?.fill(0); carry = undefined; });
    // A computer that follows a host opens its vault by itself (made first when it has none).
    await secrets.machineVault().catch(() => { console.error('This computer\'s vault did not open by itself; the owner can open it once.'); });
    const secretExpiry = setInterval(() => { void secrets.sweep().catch(() => { console.error('Secret expiry cleanup failed; the vault remains unavailable until unlocked.'); }); }, 60_000); secretExpiry.unref();
    const visible = await runnerContext({ stateDir, runs, sessions, slack, exclusions });
    autoPrompts.updateContext(visible);
    runs.setFirstTurnNotes(async (run, session) => {
      await decisions.start();
      return relatedSessionNotes(decisions.engine('relatedSessions'), run, session, visible.allSessions(), id => sessions.recentRequests(runs.nativeSessionId(id)));
    });
    await storage.startupGate();
    services.add('slack', slack);
    await slack.start();
    // Sessions created before provenance existed are classified once from surviving ledger links.
    runs.setExternalLinkResolver(ids => { const linked = slack.linkedSessions().sessionIds; return ids.some(id => linked.has(id)); });
    runs.backfillSessionOrigins(slack.linkedSessions());
    // Ports seen once stay blocked, so a web restart never opens a moment when Tower can call itself.
    const towerPorts = new Set<number>();
    const ownPorts = async () => { for (const port of await lockedPorts(stateDir)) towerPorts.add(port); return [...towerPorts]; };
    const publicAgents = new PublicAgentService({ stateDir, runs });
    await storage.startupGate();
    services.add('publicAgents', publicAgents);
    await publicAgents.start();
    // Skill files live in the account's home; only the Tower on its own state folder proposes new ones.
    const skills = new SkillService({ stateDir, homes: skillHomes(stateDir), sessions: () => visible.allSessions(), runs: () => runs.list(), origin: id => runs.sessionOrigin(id),
      projects: () => (visible.snapshot().groups ?? []).map(group => group.cwd),
      history: async (session, limit) => (await sessions.detail(runs.nativeSessionId(session.id), undefined, limit))?.messages,
      model: async (request, options) => { await requireEffects(); return runAutoPromptModel(request, { stateDir, beforeSpawn:requireEffects, ...(options?.timeoutMs ? { timeoutMs: options.timeoutMs } : {}) }); },
      advise: isDefaultStateDir(stateDir), seed: isDefaultStateDir(stateDir),
      // Only the Tower on the account's own state folder points the agents' global instructions at itself.
      ...(isDefaultStateDir(stateDir) ? { installGuidance: async () => { await installAgentGuidance({ stateDir, claudeHome: process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), codexHome: process.env.CODEX_HOME || join(homedir(), '.codex') }); } } : {}) });
    // Skills never keep the worker from starting.
    await storage.startupGate();
    services.add('skills', skills);
    await skills.start().catch(error => console.error(`Skills did not start: ${error instanceof Error ? error.message : String(error)}`));
    managed.set('skills', { export: () => skills.exportManaged(), apply: value => skills.applyManaged(value) });
    // What each conversation works on, summarized after its turns.
    const tasks = new SessionTasks({ stateDir, sessions: () => visible.allSessions(),
      history: (session, limit, before) => sessions.detail(runs.nativeSessionId(session.id), before, limit),
      model: async (request, options) => { await requireEffects(); return runAutoPromptModel(request, { stateDir, timeoutMs: options.timeoutMs, beforeSpawn:requireEffects }); } });
    await storage.startupGate();
    services.add('tasks', tasks);
    await tasks.start().catch(error => console.error(`Session tasks did not start: ${error instanceof Error ? error.message : String(error)}`));
    runs.setSessionOverlay(session => tasks.apply(session));
    runs.on('change', () => tasks.changed());
    sessions.on('change', () => tasks.changed());
    tasks.changed();
    // A conversation compacted on the owner's request into a new session of the same model and effort.
    // The master's conversation is looked up here without its mark; marked, the shared rule refuses it.
    const compactions = new SessionCompactions({ stateDir, session: id => { const found = runs.getSession(id); return found && inMasterFolder(stateDir, found.cwd) ? { ...found, master: true } : found; }, runs: () => runs.list(),
      history: (session, before, limit) => sessions.detail(runs.nativeSessionId(session.id), before, limit, { previousUser: false, fullText: true }),
      model: async (request, options) => { await requireEffects(); return runAutoPromptModel(request, { stateDir, timeoutMs: options.timeoutMs, beforeSpawn:requireEffects }); },
      create: (input, admission) => runs.create(input, admission),
      refuse: session => coordinators().has(session.id) ? 'Slack·GitHub 코디네이터 대화는 압축할 수 없습니다.' : undefined,
      untrusted: session => runs.sessionOrigin(session.id)?.untrustedInput === true,
      // The list as the web saved it now, the folders of the conversation and its parents looked at again (as Auto Prompt
      // and the remote router do), and the one sharing rule for a controller's view.
      remote: {
        prepare: async session => {
          await exclusions.reload();
          const chain: string[] = [];
          for (let current: Session | undefined = session, depth = 0; current && depth < 32; current = current.parentId ? runs.getSession(current.parentId) : undefined, depth++) chain.push(current.cwd);
          await exclusions.prepare(chain, { fresh: true });
        },
        visible: session => remoteSessionIds(visible.allSessions(), { matcher: exclusions.matcher(), coordinators: coordinators() }).has(session.id),
      } });
    await compactions.load();
    services.add('compactions', compactions);
    // Made just below; the permission service only calls it once requests arrive.
    let reviewer!: PermissionReviewer;
    // One-shot runs: the command runs in this worker; the conversation hears its end unless it already read the result.
    // A claude or codex a run starts counts as the requesting conversation's own run, never as one the owner started.
    const runner: PermissionRunner = new PermissionRunner({ stateDir, update: (id, run): Promise<void> => permissions.updateRun(id, run), env: (sessionId, env) => { if (storage.status.state !== 'ready') throw new TowerError('unavailable', storage.status.reason); return runs.launchEnv(sessionId, env); },
      beforeStart: async id => {
        const approved = () => permissions.overview().requests.some(request => request.id === id && request.status === 'approved' && request.run?.status === 'waiting');
        const gate = async () => {
          try { await requireEffects(); return true; }
          catch (error) { if (error instanceof TowerError && error.disposition === 'not-admitted') return false; throw error; }
        };
        if (!approved()) return false;
        if (!await gate()) return approved() ? 'defer' : false;
        if (!approved()) return false;
        // confirmReviewed itself uses the same effect gate; only that explicit refusal may defer.
        let reviewed: boolean;
        try { reviewed = await permissions.confirmReviewed(id); }
        catch (error) { if (error instanceof TowerError && error.disposition === 'not-admitted') return approved() ? 'defer' : false; throw error; }
        if (!reviewed || !approved()) return false;
        if (!await gate()) return approved() ? 'defer' : false;
        return approved();
      }, beforeLaunch: (id, command, cwd, timeout, launch) => permissions.launchReviewed(id, command, cwd, timeout, launch) });
    services.add('runner', runner);
    let stopping = false;
    let paused = false;
    // Read from the web's saved file each time: the owner may close a conversation at any moment.
    const closedNow = async (sessionId: string) => { await closedSessions.start(); return closedSessions.closedIds().has(sessionId); };
    const permissionAdmission = (request: PermissionRequest) => {
      const current = runs.getSession(request.sessionId);
      if (closedSessions.closedIds().has(request.sessionId) || !current || current.cwd !== request.cwd
        || request.provider && request.provider !== (current.provider === 'codex' ? 'codex' : 'claude')) throw new TowerError('forbidden', 'Permission current conversation/provider refused.');
      if (request.decidedBy === 'auto') {
        const origin = runs.sessionOrigin(request.sessionId);
        const run = request.runId ? runs.get(request.runId) : undefined;
        if (origin?.untrustedInput || [origin?.triggerId, run?.origin?.triggerId].some(id => id?.startsWith(PUBLIC_TRIGGER_PREFIX))) throw new TowerError('forbidden', 'Permission source policy refused.');
      }
    };
    /** Tells a finished run's result, once its conversation is quiet; 'later' when it should be tried again. */
    const tellRun = async (request: PermissionRequest): Promise<'done' | 'later'> => {
      const now = permissions.overview().requests.find(item => item.id === request.id);
      if (!now?.run || now.run.delivered || !now.run.notify) return 'done';
      // The result reaches the conversation as the work it already was; a turn that can no longer be found is not guessed at.
      const run = request.runId ? runs.get(request.runId) : undefined;
      // Nobody left to tell, or the owner closed the conversation: nothing is sent, and it is not tried again.
      if (!run?.origin || !runs.getSession(request.sessionId) || await closedNow(request.sessionId)) { await permissions.markTold(request.id); return 'done'; }
      const timing = noticeTiming(runs.list(request.sessionId));
      if (timing === 'later') return 'later';
      if (timing === 'unneeded') { await permissions.markTold(request.id); return 'done'; }
      const result = now.run.status === 'failed' ? `실패: ${now.run.error ?? '알 수 없는 이유'}` : now.run.timedOut ? '시간 제한으로 중단됨' : `종료 코드 ${now.run.exitCode ?? now.run.signal ?? '?'}${now.run.error ? `, ${now.run.error}` : ''}`;
      await runs.enqueue(request.sessionId, `${TOWER_NOTICE} 한 번 실행을 요청한 명령이 끝났습니다 (${result}). permissions_runResult에 id "${request.id}"를 주면 출력을 받습니다.`, {},
        noticeAdmission(run));
      await permissions.markTold(request.id);
      return 'done';
    };
    // Only an attempt under way counts as work for a handoff; one waiting to try again is picked up by the next worker.
    const runNotices = new Set<ReturnType<typeof setTimeout>>();
    const runWaits = new Set<ReturnType<typeof setTimeout>>();
    // After about an hour of failures to send, the conversation reads the result with permissions_runResult instead.
    const MAX_TELLS = 120;
    const runFinished = (request: PermissionRequest, delay = 5_000, attempt = 0) => {
      const timer = setTimeout(() => {
        runWaits.delete(timer);
        // A worker handing off or pausing sends nothing more; the next one tells what is left.
        if (stopping) return;
        if (paused) { runFinished(request, 30_000, attempt); return; }
        runNotices.add(timer);
        void tellRun(request).catch(error => { console.error(`A run's result could not reach its conversation: ${error instanceof Error ? error.message : String(error)}`); return 'failed' as const; })
          .then(async next => {
            runNotices.delete(timer);
            if (next === 'done' || stopping) return;
            // Only failures count toward giving up; a conversation that is just busy is waited for.
            const failures = next === 'failed' ? attempt + 1 : attempt;
            if (failures >= MAX_TELLS) { await permissions.markTold(request.id).catch(() => {}); return; }
            runFinished(request, 30_000, failures);
          });
      }, delay);
      timer.unref();
      runWaits.add(timer);
    };
    services.add('notices', { pause: () => { paused = true; }, resume: () => { paused = false; }, inFlight: () => runNotices.size > 0,
      close: () => { stopping = true; for (const timer of runWaits) clearTimeout(timer); runWaits.clear(); } });
    const permissions: PermissionService = new PermissionService({ stateDir, repository: permissionRepository, effectGate: requireEffects,
      requestGate: async request => { await closedSessions.start(); permissionAdmission(request); }, requestAdmission: permissionAdmission, session: id => runs.getSession(id), globalCodex: isDefaultStateDir(stateDir),
      decision: async (request, prompt, options) => runs.permissionDecision(request, prompt, { ...options, closed: await closedNow(request.sessionId) }),
      // Told to the work that asked, with its authority and review; a run no longer known is told as the owner's, as before.
      resume: async (request, prompt) => { await runs.enqueue(request.sessionId, prompt, {}, noticeAdmission(request.runId ? runs.get(request.runId) : undefined)); },
      // A public agent's requests always wait for the owner: its conversations carry outsiders' words.
      autoReviewSkip: request => {
        const origin = runs.sessionOrigin(request.sessionId);
        const run = request.runId ? runs.get(request.runId) : undefined;
        if ([origin?.triggerId, run?.origin?.triggerId].some(id => id?.startsWith(PUBLIC_TRIGGER_PREFIX))) return '공개 에이전트의 요청은 소유자가 정합니다.';
        return undefined;
      },
      onReviewQueued: () => reviewer?.wake(),
      startRun: request => runner.start(request.id, request.rule.value, request.cwd, request.timeoutSeconds ?? MAX_RUN_SECONDS, request.sessionId),
      onRunFinished: runFinished,
      runOutput: id => runner.output(id),
      forgetRun: id => runner.forget(id),
      onAutoReviewChange: settings => { if (!settings.enabled) reviewer?.abort(); },
      followedHost: () => followedHost.reload() });
    // "호스트 설정 따르기": the host's rules for every project, reviewer setting and precedents (permissions/managed.ts).
    managed.set('permissions', { export: () => permissions.exportManaged(), apply: (value, context) => permissions.applyManaged(value, context.hostId) });
    await storage.startupGate();
    storage.bindPermissions = () => permissions.bindAfterStorageRetry();
    services.add('permissions', permissions);
    await permissions.start();
    await closedSessions.start();
    await storage.startupGate();
    await permissions.bootstrapEffects(closedSessions.closedIds());
    // Runs a previous worker left: allowed ones start now; ones it left running are stopped only when provably its own.
    // Nothing new runs, and the worker is not handed off, until that is done.
    const left = permissions.unfinishedRuns();
    runner.hold(Promise.all(left.running.map(async request => { await permissions.updateRun(request.id, await runner.recover(request.run!)); }))
      .catch(error => console.error(`Permission runs did not recover: ${error instanceof Error ? error.message : String(error)}`)));
    // Results a stopped worker never told their conversation are told now.
    for (const request of permissions.untoldRuns()) runFinished(request);
    for (const request of left.start) runner.start(request.id, request.rule.value, request.cwd, request.timeoutSeconds ?? MAX_RUN_SECONDS, request.sessionId);
    // Rules for one conversation go when it is closed or gone, or after their time.
    const expireRules = async () => { const saved = new ClosedSessionStore(stateDir); await saved.start(); await permissions.expire(saved.closedIds()); };
    void expireRules().catch(() => {});
    const expiryTimer = setInterval(() => { void expireRules().catch(() => {}); }, 10 * 60 * 1000);
    expiryTimer.unref();
    reviewer = new PermissionReviewer({ service: permissions,
      model: async (request, options) => { await requireEffects(); return runAutoPromptModel(request, { stateDir, timeoutMs: options.timeoutMs, beforeSpawn:requireEffects }); },
      files: { stateDir, server: scope => { const build = thisBuild(); return { command: build.command, args: [...build.args, '--review-files-mcp', scope] }; } },
      sources: {
        runs: () => runs.list(),
        outsideInput: sessionId => runs.sessionOrigin(sessionId)?.untrustedInput === true,
        sessionTrigger: sessionId => { const origin = runs.sessionOrigin(sessionId); return origin?.kind === 'trigger' ? origin.triggerId : undefined; },
        trigger: id => {
          // A trigger deleted since (or a public agent's, which is no trigger here) has no instructions to read.
          let kept: ReturnType<TriggerService['get']> | undefined;
          try { kept = triggerEngine?.get(id); } catch { return undefined; }
          if (!kept?.trigger) return undefined;
          const trigger = kept.trigger;
          return { name: trigger.name, instructions: trigger.handler.kind === 'task' ? trigger.handler.instructions : trigger.handler.rules.map(rule => `${rule.name}: ${rule.condition}\n${rule.instructions}`).join('\n\n') };
        },
        authority: cwd => skills.authority(cwd),
        // The conversation, page by page back to its start, each message whole; incomplete when that cannot be done.
        conversation: async sessionId => {
          const session = runs.getSession(sessionId);
          // A child conversation's history leaves out what it inherited from its parent: not all of the owner's words.
          if (!session || session.parentId) return { messages: [], complete: false };
          return readConversation(before => sessions.detail(runs.nativeSessionId(sessionId), before, 200, { previousUser: false, fullText: true }));
        },
        answers: sessionId => runs.ownerAnswers(sessionId),
        rules: cwd => permissions.overview(cwd).rules,
        guards: rule => ruleGuards(rule),
        requests: sessionId => permissions.overview().requests.filter(item => item.sessionId === sessionId).reverse(),
        hostPrecedents: cwd => permissions.hostPrecedents(cwd),
      },
      // The decision reaches the conversation as the work it already was: the requesting turn's origin and approvals.
      reachable: request => Boolean(request.runId && runs.get(request.runId)?.origin),
      notify: (request, message, options) => runs.permissionDecision(request, `${TOWER_NOTICE} ${message}`, options).then(() => undefined) });
    services.add('reviewer', reviewer);

    runs.setClaudeSettings((cwd, sessionId) => permissions.claudeSettings(cwd, sessionId));
    // Turns the followed host starts here get the notes for every turn as well.
    runs.setFollowedHost(() => followedHost.reload());
    runs.setTurnNotes(async (_run, session) => {
      const notes = await Promise.all([skills.turnNotes(session), modelRoleNotes(stateDir).catch(() => undefined), browserNote(sessionBrowsers(stateDir, runs, session))]);
      return notes.filter(Boolean).join('\n\n') || undefined;
    });
    runs.on('change', () => skills.recordRuns());
    // Worktrees a conversation made are removed once the owner closes it or automation finishes it.
    const worktrees = new WorktreeJanitor({ stateDir, sessions: () => visible.allSessions(), runs: () => runs.list(),
      closedIds: async () => { const saved = new ClosedSessionStore(stateDir); await saved.start(); return saved.closedIds(); },
      finishedAutomation: () => finishedAutomationSessionIds(slack.automation.workflows(), visible.allSessions(), runs.list()),
      // Folders a trigger works in, and projects the owner pinned, are in use even with no conversation open there.
      // Pins are read from the web's saved file each time: this worker's copy is only read when it starts.
      reserved: async () => { const groups = new ProjectGroupStore(stateDir); await groups.start();
        const triggers = triggerEngine?.list({ includeArchived: true }) ?? [];
        // A trigger that continues a conversation works where that conversation does.
        const continued = sessionTargets(triggers).flatMap(id => { const cwd = runs.getSession(id)?.cwd; return cwd ? [cwd] : []; });
        return [...folderSettings(triggers), ...continued, ...groups.list().filter(group => group.pinned).map(group => group.cwd)]; } });
    await storage.startupGate();
    services.add('worktrees', worktrees);
    await worktrees.start().catch(error => console.error(`Worktree cleanup did not start: ${error instanceof Error ? error.message : String(error)}`));
    const triggers = new TriggerService({ stateDir, storage: database, secretStore, slack: () => slack.projection(), publicAgents: () => publicAgents.projection(), ownPorts,
      // A trigger set up from a controlling computer checks the sharing list as it is when it runs.
      sharing: { check: async path => { await exclusions.reload(); return exclusions.excludesNow(path); }, now: path => exclusions.matcher().excludes(path) }, executor: {
      submitAutoPrompt: async (request, internal) => { await context.refresh(); return autoPrompts.submit(request, internal); },
      getAutoPrompt: id => autoPrompts.get(id),
      create: (input, internal) => runs.create(input, internal),
      enqueue: (id, prompt, request, internal) => runs.enqueue(id, prompt, request, internal),
      runs: () => runs.list(),
      session: id => runs.getSession(id),
      coordinate: event => github.coordinate(event),
      coordination: id => github.coordination(id),
    } });
    services.add('triggers', triggers);
    triggerEngine = triggers;
    const restoredTriggers = await storage.step(() => triggers.start(restoring?.restore.triggers ? { restore: restoring.restore.triggers } : {}),
      error => ({ code: 'triggers-bootstrap-held', reason: String(error) }));
    await restoring?.applied({ parts: restoring.restore.triggers ? ['triggers'] : [], errors: restoredTriggers.errors })
      .catch(error => console.error(`The restore's progress was not recorded: ${error instanceof Error ? error.message : String(error)}`));
    await storage.startupGate();
    await github.start();
    // Slack and triggers share one limit on provider turns running at once.
    runs.setAutomationLimit(triggers.settings().maxConcurrentRuns);
    triggers.on('settings', (settings: { maxConcurrentRuns: number }) => runs.setAutomationLimit(settings.maxConcurrentRuns));
    // A run still waiting when its trigger is turned off or deleted never starts.
    // A coordinator conversation already under way continues, like an accepted Slack conversation; only its first turn waits on the trigger.
    const remoteLaunch = remoteTriggerLaunch(exclusions, runs);
    runs.setLaunchGate(run => {
      if (run.permissionRequestIds?.length) {
        const applicationError = permissions.ruleApplicationError(runs.getSession(run.sessionId)?.cwd ?? '');
        if (applicationError) return `Permission rules were not applied: ${applicationError}`;
      }
      if (run.permissionRequestIds?.length && visible.allSessions().some(session => session.id === run.sessionId && session.closed)) return 'The owner closed the conversation before permission continuation.';
      if (run.origin?.kind !== 'trigger' || !run.origin.triggerId) return undefined;
      // A public agent's work starts only while that agent still exists and is on.
      if (run.origin.triggerId.startsWith(PUBLIC_TRIGGER_PREFIX)) return publicAgents.launchAllowed(run.origin.triggerId.slice(PUBLIC_TRIGGER_PREFIX.length)) ? undefined : 'The public agent was turned off or deleted before this run started, so it did not run.';
      if (!(run.origin.workflowId && run.autoPromptId !== run.origin.workflowId) && !triggers.launchAllowed(run.origin.triggerId, run.origin.eventId)) return 'The trigger was turned off before this run started, so it did not run.';
      // Once more as the provider is about to start: a trigger set up remotely never works in a folder kept from sharing.
      return remoteLaunch.refused(run) ? REMOTE_FOLDER_REFUSED : undefined;
    }, run => remoteLaunch.prepareRun(run));
    const searchConversation: SearchConversation = async (id, query) => runs.getSession(id) ? (await sessions.search(runs.nativeSessionId(id), query)) ?? { count: 0, matches: [], bytes: 0 } : undefined;
    const pageSearch = new PageSearch({ sessions: () => visible.allSessions(), search: searchConversation });
    const api = new TowerApi({ stateDir, triggers, runs, github, permissions, followedHost: () => followedHost.reload(),
      remote: async paths => { await exclusions.reload(); await exclusions.prepare(paths, { fresh: true }); return { matcher: exclusions.matcher(), coordinators: coordinators() }; },
      projects: () => {
        const snapshot = visible.snapshot();
        const titles = new Map((snapshot.groups ?? []).map(group => [group.cwd, group]));
        const counts = new Map<string, number>();
        for (const session of snapshot.sessions) if (!session.isSubagent && !session.launchedByAgent && !session.master && session.cwd) counts.set(session.cwd, (counts.get(session.cwd) ?? 0) + 1);
        for (const group of snapshot.groups ?? []) if (group.pinned && !counts.has(group.cwd)) counts.set(group.cwd, 0);
        return [...counts].map(([cwd, sessions]) => ({ cwd, title: titles.get(cwd)?.title || cwd.split('/').filter(Boolean).at(-1) || cwd, sessions, pinned: titles.get(cwd)?.pinned === true }))
          .sort((a, b) => b.sessions - a.sessions);
      },
      // Local lookups reach every conversation: past work the canvas no longer shows is often the context an agent needs.
      sessions: { list: () => visible.snapshot().sessions, all: () => visible.allSessions(),
        read: async (id, limit, before) => runs.getSession(id) ? (await sessions.detail(runs.nativeSessionId(id), before, limit)) ?? { messages: [], hasMore: false } : undefined,
        search: searchConversation },
      autoPrompts: { submit: async (request, internal) => { await context.refresh(); return autoPrompts.submit(request, internal); }, get: id => autoPrompts.get(id) } });
    const observer = new RetentionObserver({ stateDir, storage: database, journalMembers: () => retentionStore.list().flatMap(entry=>entry.members || []), snapshot: () => sessions.completedRetentionRecords(),
      reconcile: native => runs.sessionList(native), runs: () => runs.list(), settled: () => runs.settledRunIds(),
      protectedIds: () => {
        const ids = new Set(coordinators());
        const jobs = new Map(autoPrompts.list().map(job => [job.id, job]));
        for (const job of jobs.values()) if (!['completed', 'error', 'cancelled'].includes(job.status)) {
          if (job.sessionId) ids.add(job.sessionId); if (job.targetSessionId) ids.add(job.targetSessionId);
        }
        for (const workflow of [...slack.automation.list(), ...github.automation.list()]) {
          const pending = !['completed', 'ignored', 'error'].includes(workflow.status);
          if (pending && workflow.sessionId) ids.add(workflow.sessionId);
          for (const task of workflow.delegatedTasks ?? []) if (!task.delegatedFinished || !task.notifiedRunId) {
            const id = task.createdSessionId ?? jobs.get(task.requestId)?.sessionId; if (id) ids.add(id);
          }
        }
        for (const id of sessionTargets(triggers.list().filter(trigger => trigger.enabled))) ids.add(id);
        const triggerOverview = triggers.overview();
        for (const event of [...triggerOverview.recent, ...triggerOverview.updated ?? []]) if (!['completed', 'error', 'cancelled', 'skipped', 'coalesced'].includes(event.status)) {
          for (const id of [event.dispatch?.sessionId, event.dispatch?.createdSessionId,
            event.input.target.mode === 'session' ? event.input.target.sessionId : undefined]) if (id) ids.add(id);
        }

        for (const request of permissions.overview().requests) if (permissionRetentionPending(request)) ids.add(request.sessionId);
        return ids;
      } });
    temporaryReferences = () => {
      const ids = new Set([...coordinators(), ...runs.retentionReservedIds(), ...sessionTargets(triggers.list().filter(trigger => trigger.enabled))]);
      return [...ids].map(id => runs.getSession(id)?.cwd || sessions.get(runs.nativeSessionId(id))?.cwd).filter((cwd): cwd is string => Boolean(cwd));
    };
    const retentionService = new RetentionService({ store: retentionStore, archive: retentionArchive,
      adapter: nativeRetention, observe: () => observer.observe(), reserveAdmission: ids => runs.reserveRetention(ids),
      onColdChanged: () => publishCold(), refresh: () => sessions.refresh(true), log: new RetentionCycleLog(join(stateDir, 'retention')),
      onError: error => console.error(`Session retention: ${error instanceof Error ? error.message : String(error)}`) });
    let retention: RunnerHostOptions['retention'];
    let retentionUnavailable: string | undefined;
    try {
      await storage.startupGate();
      await observer.start();
      await storage.startupGate();
      await retentionService.start();
      initializedRetention = retentionService;
      services.add('retention', retentionService); services.add('temporary', temporary);
      await storage.startupGate(); publishCold(); temporary.start();
      retention = { service: retentionService, archive: retentionArchive, temporary };
    } catch (error) {
      retentionService.stop();
      retentionUnavailable = `세션 보관 정책 초기화가 보류되었습니다. 기존 세션은 유지됩니다: ${error instanceof Error ? error.message : String(error)}`;
      console.error(retentionUnavailable);
    }
    // A restore's skills are being written (below).
    let restoringSkills = false;
    services.add('restoredSkills', { inFlight: () => restoringSkills });
    const settingsBackup = async (): Promise<WorkerSqlSettings> => {
      await requireEffects();
      await permissionRepository.gate();
      const settings = { 'permissions.json': permissions.exportBackup(), 'slack-automation.json': await collectAutomationSettings(externalWorkflows, 'slack'), 'github-automation.json': await collectAutomationSettings(externalWorkflows, 'github') };
      await requireEffects();
      return settings;
    };
    const receiptCleanup = new ReceiptCleanup({ storage: database,
      // The gate also refuses while a permission commit kept on disk is unresolved. Writes lost since the start are the cleaner's own check.
      ready: async () => { if (paused) return false; await requireEffects(); return !paused; },
      onError: error => console.error(`Old storage receipts were not removed: ${error instanceof Error ? error.message : String(error)}`) });
    services.add('receipts', receiptCleanup);
    const stopTimers = () => { clearInterval(secretExpiry); clearInterval(expiryTimer); };
    const hostOptions: RunnerHostOptions = { ...everyHost, settingsBackup, retention, retentionUnavailable, autoPrompts, slack, github, triggers, publicAgents, skills, sessionTasks: tasks, compactions, pageSearch, api, secrets, capabilities, ledger, exclusions, managed,
      handoffCarry: () => secrets.handoff(), secretBlocks: () => secrets.blocks(), secretShares: () => secrets.shares(),
      // Work a Slack or GitHub coordinator delegated: its coordinator hears how it ended and decides what follows.
      delegated: run => Boolean(run.origin?.workflowId) && !coordinators().has(run.sessionId),
      ...leaving({ services, sessions, runs, autoPrompts, stopTimers, show: () => storage.show() }),
      // What still runs goes on without this worker, so nothing is cancelled; the successor owns the state from here.
      onHandedOff: () => {
        stopTimers();
        void services.close().catch(error => console.error('A service did not close after the handoff:', error));
        sessions.stop();
        setTimeout(() => process.exit(0), 2000);
      } };
    storage.wired = true;
    if (host) host.activate(hostOptions); else host = await startRunnerHost(hostOptions);
    await storage.startupGate();
    await permissions.reconcileNotifications().catch(error => console.error(`Permission decisions did not recover: ${error instanceof Error ? error.message : String(error)}`));
    await storage.startupGate();
    // Each may begin again after a storage failure halfway: what it had done is done, and it goes on from there.
    await storage.step(() => autoPrompts.startRuntimeEffects());
    await storage.step(() => slack.startRuntimeEffects());
    await storage.step(() => github.startRuntimeEffects());
    // Only now, though it runs since the start: an update under way does not keep a start that fails from ending.
    if (tools) services.add('tools', tools);
    storage.admit();
    services.release('startup');
    runs.markReady();
    host.changed();
    receiptCleanup.start();
    void retention?.service.cycle('scheduled', 'startup').catch(error => console.error(`Session retention: ${error instanceof Error ? error.message : String(error)}`));
    // A restore's skills are written once the worker serves: linking into project folders (on a slow volume, say) never
    // keeps it from starting. The restore is recorded as done after them; a worker that stops first leaves it to the next.
    if (restoring) {
      // From here on a handoff waits for them; one that came before, and a start that failed, leave them to the next worker.
      restoringSkills = true;
      void (async () => {
        const restoredSkills = restoring.restore.skills ? await skills.restore(restoring.restore.skills).catch(error => ({ restored: [], skipped: [{ name: '스킬', reason: error instanceof Error ? error.message : String(error) }] })) : undefined;
        await restoring.finish({ parts: restoredSkills ? ['skills'] : [], errors: [], ...(restoredSkills ? { skills: restoredSkills } : {}) });
      })().catch(error => console.error(`The restore's outcome was not recorded: ${error instanceof Error ? error.message : String(error)}`)).finally(() => { restoringSkills = false; });
    }
    outliveWeb();
  } catch (error) {
    if (error instanceof StorageCommandError || database.status().state === 'unavailable' || runs.ownsWork() || services.busy('storage')) {
      // A startup failure is not permission to terminate accepted work or hand its lock to a second writer. Nothing of
      // this start is left for a retry to go on with: the worker serves its diagnosis until a newer one takes over.
      storage.fail({ reason: error instanceof Error ? error.message : String(error) });
      storage.show();
      await serveHeld();
      console.error('Startup continuation remains diagnostic; accepted work is preserved:', error);
      return;
    }
    // The turns of the turn host go on without this worker.
    try { await services.pause(); await runs.pauseTurns(); carry?.fill(0); void tools?.stop(); sessions.stop(); }
    finally { await storage.close(); await release(); }
    throw error;
  }
}

/** Every `cwd` a setting names, at any depth: the folders triggers and their rules work in. */
function folderSettings(value: unknown, found: string[] = []): string[] {
  if (Array.isArray(value)) for (const item of value) folderSettings(item, found);
  else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) {
    if (key === 'cwd' && typeof item === 'string' && item.startsWith('/')) found.push(item);
    else folderSettings(item, found);
  }
  return found;
}

/** The conversations triggers continue (`target: { mode: 'session', sessionId }`). */
function sessionTargets(value: unknown, found: string[] = []): string[] {
  if (Array.isArray(value)) for (const item of value) sessionTargets(item, found);
  else if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (record.mode === 'session' && typeof record.sessionId === 'string') found.push(record.sessionId);
    for (const item of Object.values(record)) sessionTargets(item, found);
  }
  return found;
}
