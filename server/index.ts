import { AttachmentStore } from './stores/attachments.js';
import { AttachmentUploads } from './stores/attachment-uploads.js';
// First: Tower's processes never carry the identity of an agent turn that started them.
import './sessions/launch-env.js';
import { parseRunOptions } from './cli-options.js';
import { captureStorageBundle, preflightStorage } from './storage/index.js';
import { webStorageCheck } from './storage/web-preflight.js';
import { hostname, homedir } from 'node:os';
import { stat, truncate } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { isSea } from 'node:sea';
import { withoutMasterFolder } from './runs/subscription.js';
import { asListed } from './sessions/page-search.js';
import { SessionTitleStore } from './stores/session-titles.js';
import { DismissedRunStore } from './stores/dismissed-runs.js';
import { worktreeCleanupFor, worktreeCleanupVisible } from './worktrees/janitor.js';
import { ProjectGroupStore } from './stores/project-groups.js';
import { TodoStore } from './todo/store.js';
import { TodoFiles } from './todo/files.js';
import { TodoBackup } from './todo/backup.js';
import { TodoAgents } from './todo/agents.js';
import { ghTodoGitHub } from './todo/github/client.js';
import { TodoGitHubSync } from './todo/github/sync.js';
import { removeTodoMasterGuide, writeTodoMasterGuide } from './master/guide.js';
import { DurableRunManager } from './runs/durable-runner.js';
import { limitedBefore } from './runs/limit-resume.js';
import { runRunnerWorker } from './runs/worker.js';
import { runTerminalHost } from './terminals/host.js';
import { TerminalHostClient } from './terminals/client.js';
import { runMasterHost } from './master/host.js';
import { runMasterMcp } from './master/mcp.js';
import { startReviewFilesMcp } from './permissions/inspect.js';
import { runMasterQuery } from './master/query-process.js';
import { MasterClient } from './master/client.js';
import { BackupService } from './backup/service.js';
import { masterRoutes } from './master/routes.js';
import { VoiceTurnEnd } from './master/voice-turn-end.js';
import type { WebCredentials } from './tower-tools/tower-client.js';
import { ownerMcpOverHttp, startOwnerMcp } from './owner-mcp/tools.js';
import { RemoteMcpKeys } from './remote-mcp/keys.js';
import { remoteMcpOverHttp } from './remote-mcp/tools.js';
import { startSlackMcp, startTowerMcp } from './slack/mcp-bridge.js';
import { getProviderHealth } from './providers/discovery.js';
import { createMonitorServer } from './http/server.js';
import { acquireStateLock, MonitorAlreadyRunning } from './instance/state-lock.js';
import { existingServerUrl } from './instance/existing-server.js';
import { networkAccess } from './http/remote-access.js';
import { AuthStore } from './auth/store.js';
import { readWebAsset } from './http/web-assets.js';
import { projectSessionStates } from './sessions/snapshot.js';
import { claudeEnvironmentSignIn, ProviderCapabilities, type ClaudeCredential } from './providers/capabilities.js';
import { ClaudeAccounts } from './providers/claude-accounts/accounts.js';
import { ClaudeLogin } from './providers/claude-accounts/login.js';
import { claudeAccountLink, type ClaudeAccountRoutes } from './http/claude-account-routes.js';
import { RepositoryMonitor, watchedRepositoryPaths } from './repositories/monitor.js';
import { installAgentGuidance } from './agent-guidance/install.js';
import type { SkillBundle, SkillDetail, SkillImportPlan, SkillOverview, SkillSummary } from '../shared/skills.js';
import { startSessionsMcp } from './api/session-tools.js';
import { startTodosMcp, todoToolsKey } from './todo/agent-mcp.js';
import { answerTodoTools } from './todo/agent-tools.js';
import { startSecretsMcp } from './secrets/runtime.js';
import { runSecretsCommand } from './secrets/cli.js';
import { SecretRelay } from './link/secret-relay.js';
import { handleTodoLink, TodoRelay } from './link/todo-relay.js';
import { answerHandedWork } from './todo/handed-work.js';
import { folderSources, handleSecretLink, nodeSecretLink, ownerSecretControl } from './link/secret-routes.js';
import { FollowingSecrets } from './link/secret-follow.js';
import { SECRET_EXCLUSIONS_FEATURE, SECRET_MACHINES_FEATURE, SECRET_SHARING_FEATURE } from './secrets/folders.js';
import type { SecretPeer } from '../shared/secrets.js';
import type { RemoteSecretResponse } from './secrets/remote.js';
import { overlapsRepository } from '../shared/repositories.js';
import { RemoteExclusionStore } from './remote/exclusions.js';
import { createRemoteRouter } from './remote/router.js';
import type { RequestContext } from './http/request-context.js';
import { actionPath } from '../shared/api/actions.js';
import { errorDisposition } from './http/requests.js';
import type { Backend } from './http/server.js';
import { loadLinkIdentity } from './link/identity.js';
import { ControllerLinks } from './link/controller.js';
import { NodeLinks } from './link/node.js';
import { FollowedHostStore } from './link/follow.js';
import { ManagedSettingsReceiver, ManagedSettingsSync, announcingHost } from './link/managed-settings.js';
import { remoteUrlOf } from './repositories/remote-url.js';
import { cloneAction, workspaceAction } from './repositories/clone.js';
import { GhLogin, loginReading, providerLogin } from './link/readiness.js';
import { unsharedSessions } from './remote/visibility.js';
import type { ManagedFolder } from '../shared/managed.js';
import { runLinkCommand } from './link/cli.js';
import { runModelsCommand } from './models/cli.js';
import { applyManagedModelSettings, exportManagedModelSettings, resolveModel } from './models/settings.js';
import { RemoteNodes } from './link/nodes.js';
import { linkRequest } from './link/transport.js';
import { RemoteAudit } from './remote/audit.js';
import { NodeViewStore } from './link/views.js';
import { newerVersion, refreshService } from './link/service.js';
import { releasePackage, releasePublished } from './link/join-code.js';
import { SystemMonitor, systemSources } from './system/status.js';
import { diskFree, handoffHeld, heldWorkerEntry, managedByService, runUpdateHelper, serviceSteps, updateActive, Updates } from './link/update.js';
import { LatestReleases } from './updates/latest.js';
import { TowerAutoUpdate } from './updates/tower.js';
import { autoUpdateEnabled, publicToolUpdates, readToolUpdates, unlessUpdating } from './updates/tools.js';
import { HOST_TODO_FEATURE, type AutoUpdateStatus } from '../shared/link.js';
import type { ComponentVersions, Snapshot, ProviderHealth, ProviderUsage, Run } from '../shared/types.js';
import { defaultStateDir, isDefaultStateDir } from './state-dir.js';
import { PublicListener } from './public-agents/listener.js';
import { NotificationService, type FollowingComputer, type WatchedComputer } from './notifications/service.js';
import { judgeTurn } from './notifications/attention.js';
import { DecisionService } from './decisions/service.js';
import { SessionOutcomes } from './sessions/outcomes.js';
import { autoPromptSuggestionResponse } from './auto-prompt/suggestion.js';
import { insertInBackground } from './runs/steer-timing.js';
import { APP_TITLE, APP_VERSION, STATE_DIR_NAME } from '../shared/app-identity.js';
import { TowerError, isUpdatePending, statusOf } from '../shared/errors.js';

/** Every request this web server admits comes from the owner's browser session. */
const OWNER = { kind: 'owner' } as const;

const HELP = `${APP_TITLE} ${APP_VERSION}

Usage: agent-session-tower [run] [options]

  run                  Start the local session monitor (default)
  doctor               Check local CLI availability
  join <code>          Let another Tower control this computer (the code comes from its Remote computers panel)
  service <action>     install | uninstall | status: keep Tower running in the background (macOS)
  models <command>     list | get <role> | args <role>: the models Tower's roles use (models --help)
  mcp                  Tower's tools over stdio for your own agents on this computer, with your rights
                       e.g. claude mcp add tower-local -- agent-session-tower mcp
  --port <number>      Listening port (default: 8000)
  --host <IPv4>        Bind address (default: 127.0.0.1; 0.0.0.0 for remote access)
  --public-url <url>   Also accept requests for this origin from a reverse proxy or tunnel (repeatable)
  --no-open            Do not open the browser automatically
  --state-dir <path>   Managed task state (default: ~/${STATE_DIR_NAME})
  --help               Show this help
  --version            Print version

Direct localhost access requires no login. Set a remote account in local Account management.
Remote access requires login; 5 failed attempts permanently block that IP until locally unblocked.
Only salted password hashes are stored in <state-dir>/auth.json.
Uses existing Claude Code and Codex sign-ins.
Native histories are read directly; tasks use the existing Codex app server or CLI.
`;

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === '--sessions-mcp') {
    if (args.length !== 2) throw new Error('The session tools require a state directory.');
    await startSessionsMcp(resolve(args[1]));
    return;
  }
  if (args[0] === '--todos-mcp') {
    if (args.length !== 2) throw new Error('The todo tools require a state directory.');
    await startTodosMcp(resolve(args[1]));
    return;
  }
  // A turn's own tools are served by the worker (see api/turn-tools.ts). A worker of 1.190 or earlier, still in service after
  // an update replaced its files, starts these four from the new ones; they go once no such worker is left to serve.
  if (args[0] === '--tower-mcp') {
    if (args.length !== 2) throw new Error('Tower MCP requires a state directory.');
    await startTowerMcp(resolve(args[1]));
    return;
  }
  if (args[0] === '--secrets-mcp') {
    if (args.length !== 2 || !args[1]) throw new Error('Secrets MCP requires a state directory.');
    await startSecretsMcp(resolve(args[1])); return;
  }
  if (args[0] === '--slack-mcp') {
    if (args.length !== 3) throw new Error('Slack MCP requires a state directory and workflow ID.');
    await startSlackMcp(resolve(args[1]), args[2]);
    return;
  }
  if (args[0] === '--master-mcp') {
    await runMasterMcp(args.slice(1));
    return;
  }
  if (args[0] === 'secrets') { await runSecretsCommand(args.slice(1)); return; }
  if (args[0] === '--runner-worker') {
    if (args.length !== 2 || !args[1]) throw new Error('Runner worker requires a state directory.');
    await runRunnerWorker(resolve(args[1]));
    return;
  }
  if (args[0] === '--update-helper') {
    if (args.length !== 4 && !(args.length === 5 && args[4] === '--resume')) throw new Error('The update helper requires a state directory, a version and a port.');
    await runUpdateHelper(resolve(args[1]), args[2], serviceSteps(resolve(args[1]), Number(args[3])), args[4] === '--resume');
    return;
  }
  if (args[0] === 'models') { await runModelsCommand(args.slice(1)); return; }
  if (args[0] === 'mcp') {
    if (!(args.length === 1 || (args.length === 3 && args[1] === '--state-dir' && args[2]))) throw new Error('Usage: agent-session-tower mcp [--state-dir <path>]');
    await startOwnerMcp(args.length === 3 ? resolve(args[2]) : defaultStateDir());
    process.exit(0);
  }
  if (args[0] === 'join' || args[0] === 'service' || args[0] === 'storage') {
    await runLinkCommand(args);
    return;
  }
  if (args[0] === '--terminal-host') {
    if (args.length !== 2 || !args[1]) throw new Error('Terminal host requires a state directory.');
    await runTerminalHost(resolve(args[1]));
    return;
  }
  if (args[0] === '--master-query') {
    await runMasterQuery();
    return;
  }
  if (args[0] === '--review-files-mcp') {
    if (args.length !== 2 || !args[1]) throw new Error('The review file tools require a scope file.');
    await startReviewFilesMcp(resolve(args[1]));
    return;
  }
  if (args[0] === '--master-host') {
    if (args.length !== 2 || !args[1]) throw new Error('Master host requires a state directory.');
    await runMasterHost(resolve(args[1]));
    return;
  }
  const parsed = parseRunOptions(args, defaultStateDir());
  if (parsed.kind === 'help') { console.log(HELP); return; }
  if (parsed.kind === 'version') { console.log(APP_VERSION); return; }
  const { command, port, host, open, stateDir, publicUrls } = parsed;
  const access = networkAccess(host, port, undefined, publicUrls);
  const providers: ProviderHealth[] = await getProviderHealth();
  if (command === 'doctor') {
    for (const provider of providers) console.log(`${provider.available ? '✓' : '✗'} ${provider.provider}: ${provider.executable || provider.error || 'CLI not found'}`);
    console.log(`Session roots: ${process.env.CODEX_HOME || join(homedir(), '.codex')}, ${process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')}`);
    return;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const clientDir = isSea() ? here : here.includes(`${join('dist', 'server')}`) ? resolve(here, '../client') : resolve(here, '../dist/client');
  if (!await readWebAsset(clientDir, '/')) throw new Error('Web UI is unavailable. Rebuild or replace this installation.');
  // The background service appends to one log file; it is started over when it grows large.
  const serviceLog = process.env.TOWER_SERVICE_LOG;
  // Only this process reads it; the worker, shells and agents it starts do not inherit it.
  delete process.env.TOWER_SERVICE_LOG;
  if (serviceLog) await stat(serviceLog).then(info => info.size > 10 * 1024 * 1024 ? truncate(serviceLog, 0) : undefined).catch(() => {});
  let releaseLock: () => Promise<void>;
  try { releaseLock = await acquireStateLock(stateDir, port); }
  catch (error) {
    if (error instanceof MonitorAlreadyRunning) {
      // Started as the service while a Tower started by hand holds the folder: it ends as a failure, so launchd or
      // systemd start it again later and it takes over once that Tower has stopped.
      if (serviceLog) { console.error(`Another Tower (pid ${error.owner.pid}) is using ${stateDir}; the service tries again shortly.`); process.exitCode = 75; return; }
      const url = await existingServerUrl(error, { bindHost: host, remoteAccess: access.remote, probeHosts: access.probeHosts });
      if (url) {
        console.log(`Agent Session Tower is already running.\n${url}`);
        printRemoteAccess(host, error.owner.port, stateDir, publicUrls);
        if (open) openBrowser(url);
        return;
      }
    }
    throw error;
  }
  const auth = new AuthStore(stateDir);
  try { await auth.start(); }
  catch (error) { auth.close(); await releaseLock(); throw error; }
  // Without a localhost listener, nobody could set the account this remote access needs.
  if (!auth.configured() && access.remote && !host.startsWith('127.') && host !== '0.0.0.0') {
    auth.close(); await releaseLock();
    throw new Error('Configure an account first: start with --host 127.0.0.1 or --host 0.0.0.0, then open local Account management.');
  }
  // Only the owner's own Tower (default state directory) points their global instructions at itself.
  if (isDefaultStateDir(stateDir)) {
    await installAgentGuidance({ stateDir, claudeHome: process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), codexHome: process.env.CODEX_HOME || join(homedir(), '.codex') })
      .catch(error => console.error(`Agent guidance was not updated: ${error instanceof Error ? error.message : String(error)}`));
  }
  const titles = new SessionTitleStore(stateDir);
  const dismissedRuns = new DismissedRunStore(stateDir);
  const groups = new ProjectGroupStore(stateDir);
  const exclusions = new RemoteExclusionStore(stateDir);
  // Opened under the state lock taken above, and closed before it is released.
  const todos = new TodoStore(stateDir);
  const todoFiles = new TodoFiles(stateDir, todos);
  const todoBackup = new TodoBackup(todos, todoFiles, { onChange: () => changed() });
  // Linked projects and sections keep their todos and GitHub issues alike (todo/github/sync.ts); what comes down from
  // GitHub moves issue masters and pages as the page's own changes do.
  const todoSync = new TodoGitHubSync({ store: todos, stateDir, github: ghTodoGitHub(),
    changed: changes => { todoAgents.settle(changes.tasks.map(task => task.id)); changed(); } });
  // The page's and the agents' todo calls: a change tells the pages either way.
  const todoCalls = {
    overview: () => todos.overview(),
    detail: (id: string) => todos.detail(id),
    completed: (input: Parameters<TodoStore['completed']>[0]) => todos.completed(input),
    search: (query: string, input: Parameters<TodoStore['search']>[1]) => todos.search(query, input),
    // A change that opened or closed todos moves their issue masters at once, and the answer carries them.
    apply: (request: Parameters<TodoStore['apply']>[0], by: Parameters<TodoStore['apply']>[1]) => {
      const changes = todos.apply(request, by);
      const agents = todoAgents.settle(changes.tasks.map(task => task.id));
      changed();
      todoSync.nudge();
      return Object.keys(agents).length ? { ...changes, revision: todos.revision(), agents } : changes;
    },
    attachFile: async (input: { taskId: string; commentId: string | null; path: string }) => {
      const attached = await todoFiles.attachLocal(input);
      changed();
      todoSync.nudge();
      return attached.file;
    },
    attachPieces: async (...input: Parameters<TodoFiles['attachPieces']>) => {
      const attached = await todoFiles.attachPieces(...input);
      changed();
      todoSync.nudge();
      return attached.file;
    },
    // A todo brought in from a GitHub issue moves pages and issue masters as any added todo does.
    importIssue: async (request: Parameters<TodoGitHubSync['importIssue']>[0], taskId: string) => {
      const result = await todoSync.importIssue(request, taskId);
      if (!result.changes) return result;
      const agents = todoAgents.settle(result.changes.tasks.map(task => task.id));
      changed();
      todoSync.nudge();
      return Object.keys(agents).length ? { ...result, changes: { ...result.changes, revision: todos.revision(), agents } } : result;
    },
  };
  // The Todo tools every turn Tower runs gets (todo/agent-mcp.ts) reach the web with this key. Without one (a state
  // folder it cannot write) only those tools are unavailable; Tower starts all the same.
  const todoToolKey = await todoToolsKey(stateDir).catch(error => { console.error(`The agents' todo tools are unavailable: ${error instanceof Error ? error.message : String(error)}`); return undefined; });
  const todoTools = todoToolKey ? { key: todoToolKey, answer: (body: Record<string, unknown>) => answerTodoTools(todoCalls, body) } : undefined;
  // Only the background service's own install is replaced by an update; an update left unfinished is settled first.
  const updates = new Updates({ stateDir, version: APP_VERSION, port, managed: await managedByService(stateDir, process.argv[1], Boolean(serviceLog)) });
  // Started as the background service, this version writes the service the way it runs it best, for its next start;
  // not while an update is being tried, since going back must find the service as it was.
  if (updates.managed) {
    const refresh = async (): Promise<boolean> => {
      if (updateActive(await updates.status())) return false;
      if (await refreshService(stateDir)) console.log('  The background service settings were updated for the next start.');
      return true;
    };
    const retry = setInterval(() => { void refresh().then(done => { if (done) clearInterval(retry); }, () => clearInterval(retry)); }, 60_000);
    retry.unref();
    void refresh().then(done => { if (done) clearInterval(retry); }, error => {
      clearInterval(retry);
      console.error(`The background service settings were not updated: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
  await updates.recover().catch(error => console.error(`The last update could not be settled: ${error instanceof Error ? error.message : String(error)}`));
  // While an update is tried, the worker stays the previous version's, and one that is needed is started from it.
  const runs = new DurableRunManager({ stateDir, handoffHeld: () => handoffHeld(stateDir), heldWorkerEntry: () => heldWorkerEntry(stateDir) });
  // This web's own storage runtime, checked when health is asked until it passes or is refused for good. A build whose
  // runtime cannot run it answers 503 whatever its worker says.
  const storageRefusal = webStorageCheck(() => captureStorageBundle().then(bundle => preflightStorage({ bundle })),
    refusal => console.error(`This build's storage runtime is unsupported (${refusal.code}): ${refusal.message}`));
  // Load persisted history before shutdown or an HTTP request can touch the runner.
  try { await titles.start(); await dismissedRuns.start(); await groups.start(); await exclusions.start(); await runs.start(); } catch (error) { auth.close(); await releaseLock(); throw error; }
  todos.start();
  todos.purge();
  const purgeTodoFiles = () => todoFiles.purge().catch(error => console.error(`Todo attachment cleanup failed: ${error instanceof Error ? error.message : String(error)}`));
  await todoFiles.start().then(purgeTodoFiles, error => console.error(`Todo attachments are unavailable: ${error instanceof Error ? error.message : String(error)}`));
  const todoPurge = setInterval(() => { todos.purge(); void purgeTodoFiles(); }, 6 * 60 * 60 * 1000);
  todoPurge.unref();
  const attachmentStores = { chat: new AttachmentStore(stateDir), auto: new AttachmentStore(join(stateDir, 'auto-prompt-staging')) };
  const attachmentUploads = new AttachmentUploads(stateDir, { ...attachmentStores,
    publishedGC: false,
    protectedChat: () => new Set(runs.list().flatMap(run => run.attachments?.map(item => item.id) ?? [])),
    protectedAuto: () => new Set(runs.autoPromptList().filter(job => ['queued', 'routing', 'dispatching'].includes(job.status)).map(job => job.id)),
  });
  try {
    await Promise.all([attachmentStores.chat.start(), attachmentStores.auto.start()]);
    await attachmentUploads.start();
  } catch (error) {
    attachmentUploads.close();
    clearInterval(todoPurge);
    todoBackup.close();
    todos.close();
    auth.close();
    try { await runs.close(); } finally { await releaseLock(); }
    throw error;
  }
  /** Local browser requests are the owner's; a remote controller's carry its own origin and request ID. */
  const forgetConversation = async (sessionId: string) => {
    const closedAt = new Date().toISOString();
    for (let attempt = 0; attempt < 12; attempt += 1) {
      try { await runs.api('permissions.forgetConversation', { sessionId, closedAt }); return; }
      catch { await new Promise(resolve => setTimeout(resolve, 15_000).unref()); } // best-effort: the worker's own sweep catches the rest
    }
  };
  const admit = (context?: RequestContext) => ({ ...(context?.heartbeat ? { heartbeat: context.heartbeat } : {}), origin: context?.origin ?? OWNER, ...(context?.callerCapability ? { callerCapability: context.callerCapability } : {}), ...(context?.requestId ? { requestId: context.requestId } : {}), ...(context?.sender ? { sender: context.sender } : {}), ...(context?.senderMaster ? { senderMaster: context.senderMaster } : {}), ...(context?.hostTodo ? { hostTodo: context.hostTodo } : {}) });
  const listeners = new Set<() => void>();
  const changed = () => { for (const listener of listeners) listener(); };
  let componentVersions: ComponentVersions | undefined;
  // CPU, memory and disk of this computer, for the rings on its host node.
  const system = new SystemMonitor(systemSources(stateDir), changed);
  // The Claude accounts saved on this computer, switched from the usage meter; each meter reading of Claude Code's own
  // sign-in tells them which one is in use. Only the Tower on the default state directory keeps them for the owner's own
  // sign-in: a fixture or check Tower elsewhere would copy and renew the same tokens (one with a Claude config folder of its
  // own touches only that). An environment sign-in has nothing to switch.
  const claudeAccountsOff = claudeEnvironmentSignIn(process.env) ? '이 컴퓨터의 Claude는 환경 변수의 로그인을 써서 계정을 전환할 수 없습니다.'
    : !isDefaultStateDir(stateDir) && !process.env.CLAUDE_CONFIG_DIR ? '기본 상태 폴더의 Tower에서만 Claude 계정을 전환할 수 있습니다.' : undefined;
  const claudeAccounts = new ClaudeAccounts({ stateDir, onChange: changed, refreshMeter: () => { void capabilities.refresh(); },
    onSwitched: () => { void runs.resumeProviderLimits('claude').catch(error => console.warn('What waited for the earlier Claude account\'s limit still waits:', error instanceof Error ? error.message : error)); } });
  const claudeLogin = new ClaudeLogin({ directory: claudeAccounts.directory, adopt: directory => claudeAccounts.adopt(directory), onChange: changed });
  const claudeAccountRoutes: ClaudeAccountRoutes = { accounts: claudeAccounts, login: claudeLogin, unavailable: () => claudeAccountsOff };
  // The probes start the CLIs, so they never run while this account's CLI is being updated.
  let readingChanged = (): void => {};
  const capabilities = new ProviderCapabilities(providers, { health: getProviderHealth, onChange: () => { changed(); readingChanged(); }, stateDir, unlessUpdating: (provider, read) => unlessUpdating(stateDir, provider, read),
    ...(claudeAccountsOff ? {} : { onClaudeReading: (credential: ClaudeCredential, usage: ProviderUsage) => claudeAccounts.observe(credential, usage) }) });
  // How long Codex stays signed out is counted from this, here or on a controlling Tower: only what a reading itself said.
  const codexLogin = () => { const reading = loginReading(capabilities.reading('codex')); return reading ? { codexLogin: reading } : {}; };
  // This Tower keeps itself current when it runs as the service; its worker keeps Claude Code and Codex current.
  let pairedControllers = (): number => 0;
  const latestReleases = new LatestReleases();
  const towerUpdates = new TowerAutoUpdate({ stateDir, version: APP_VERSION, enabled: autoUpdateEnabled(), updates, controllers: () => pairedControllers(), latest: () => latestReleases.latest(), onChange: changed });
  let toolUpdates: AutoUpdateStatus['tools'] = {};
  const readTools = async () => {
    const next = publicToolUpdates(await readToolUpdates(stateDir), true);
    if (JSON.stringify(next) !== JSON.stringify(toolUpdates)) { toolUpdates = next; changed(); }
  };
  // This computer's own page also gets the commands that make a Tower run by hand keep itself current and that
  // reinstall a broken CLI; controllers do not.
  const autoUpdate = (local = false): AutoUpdateStatus => {
    const tower = towerUpdates.status();
    // The installed service is named after the folder as it is written, so only the exact default leaves it out.
    const serviceCommand = local && tower.kind === 'unmanaged' && tower.latest && newerVersion(tower.latest, APP_VERSION)
      ? `npx --yes ${releasePackage(tower.latest)} service install --port ${port}${stateDir === defaultStateDir() ? '' : ` --state-dir '${stateDir.replace(/'/g, `'\\''`)}'`}` : undefined;
    return { enabled: autoUpdateEnabled(), tower: { ...tower, ...(serviceCommand ? { serviceCommand } : {}) }, tools: local ? toolUpdates : publicToolUpdates(toolUpdates) };
  };
  runs.on('change', changed);
  const repositories = new RepositoryMonitor({
    watched: () => watchedRepositoryPaths(runs.sessionList(), withoutMasterFolder(groups.list(), stateDir)),
    busy: status => runs.sessionList().some(session => session.status === 'working' && overlapsRepository(status, session.cwd))
      || runs.list().some(run => (run.status === 'running' || (run.status === 'queued' && !(run.scheduled && Date.parse(run.scheduled.at) > Date.now()))) && overlapsRepository(status, runs.getSession(run.sessionId)?.cwd ?? '')),
    onChange: changed,
  });
  let controlledBy = (): string[] => [];
  // Pushes for work this Tower sent to computers that follow it come from here; on a computer that follows one, from there.
  let followingComputers = (): { self: string; computers: FollowingComputer[] } | undefined => undefined;
  let followedHostId = (): string | undefined => undefined;
  // The joined computers whose state arrives now, for what is told of them here.
  let joinedComputers = (): WatchedComputer[] => [];
  let controllerJoined = (): { name: string; at: string } | undefined => undefined;
  let remoteNodes: RemoteNodes | undefined;
  let secretRouteKnown = (_direction: string, _id: string) => false;
  // Secrets for the computers that follow this Tower: trust, card state, clones' folders and locked-vault notices.
  let followingSecrets: FollowingSecrets | undefined;
  let followerName = (_id: string): string | undefined => undefined;
  // Fast multiple-choice judgments (Jev, or whatever replaces it) for the web's own features; off without an API key.
  const decisions = new DecisionService(stateDir);
  await decisions.start().catch(error => console.error(`Fast judgment settings were not loaded: ${error instanceof Error ? error.message : String(error)}`));
  // Sessions as the page sees them, before the judged outcome of their last turn is added.
  const sessionViews = (all = runs.sessionList(), managed = runs.list()) => projectSessionStates(all, managed, runs.settledRunIds()).map(session => runs.applyClosed(titles.apply(session)));
  const outcomes = new SessionOutcomes({
    stateDir, engine: () => decisions.engine('sessionOutcomes'), sessions: () => sessionViews(),
    history: async session => (await runs.sessionHistory(runs.nativeSessionId(session.id), undefined, 60))?.messages,
    project: session => groups.list().find(group => group.cwd === session.cwd)?.title || session.project,
    title: session => session.customTitle || session.title,
    record: entry => decisions.record(entry), onChange: changed,
  });
  runs.on('change', () => outcomes.changed());
  const snapshot = (): Snapshot => {
    const all = runs.sessionList();
    const controllers = controlledBy();
    const joined = controllerJoined();
    const nodes = remoteNodes?.list() ?? [];
    const managed = runs.list();
    return {
      ...(runs.storageStatus() ? { storage: runs.storageStatus() } : {}),
      sessions: sessionViews(all, managed).map(session => outcomes.apply(session)),
      groups: withoutMasterFolder(groups.list(), stateDir),
      todoRevision: todos.revision(),
      repositories: repositories.list(),
      providers: capabilities.list().map(provider => ({ ...provider, sessionCount: all.filter(session => session.provider === provider.provider && !session.master).length })),
      runs: dismissedRuns.visible(managed), autoPrompts: runs.autoPromptList(), scanning: !runs.sessionsKnown(), hostname: hostname(), version: APP_VERSION,
      ...(runs.triggerOverview() ? { triggers: runs.triggerOverview() } : {}),
      ...(runs.fullService() ? { compaction: true as const, secretSharing: true as const } : {}),
      ...(runs.supports('sessionSearch') ? { sessionSearch: true as const } : {}),
      ...(runs.runnerVersion() ? { runnerVersion: runs.runnerVersion() } : {}),
      ...(componentVersions ? { componentVersions } : {}),
      // Only an older worker is waiting to be replaced; a newer one left by an update that was undone stays as it is.
      ...(runs.runnerVersion() && (runs.runnerVersion() === 'legacy' || newerVersion(APP_VERSION, runs.runnerVersion()!)) ? { runnerUpdate: runs.runnerVersion() === 'legacy' ? 'manual' as const : 'automatic' as const } : {}),
      ...(runs.runnerVersion() && runs.runnerVersion() !== 'legacy' && newerVersion(APP_VERSION, runs.runnerVersion()!) ? { runnerForceUpdate: true } : {}),
      ...(runs.updateDrain() ? { updateDrain: runs.updateDrain() } : {}),
      ...(controllers.length ? { controlledBy: controllers } : {}),
      ...(joined ? { controllerJoined: joined } : {}),
      ...(remoteNodes?.ready ? { nodes } : {}),
      autoUpdate: autoUpdate(true),
      ...(system.status() ? { system: system.status() } : {}),
      updatedAt: new Date().toISOString(),
    };
  };
  const detail = async (id: string, before?: number, limit?: number, after?: number) => {
    const session = runs.getSession(id);
    if (!session) {
      const problem = runs.restoreProblem(id);
      if (problem) throw new TowerError('conflict', problem);
      return undefined;
    }
    const page = await runs.sessionHistory(runs.nativeSessionId(id), before, limit, after);
    // What became of the worktrees it made, once its work was over; the worker records it. Why one was kept only holds while
    // the conversation stays closed (or its automated work finished).
    const over = worktreeCleanupVisible(session, id => runs.getSession(id), root => Boolean(runs.applyClosed(root).closed));
    const worktrees = before === undefined && after === undefined ? (await worktreeCleanupFor(stateDir, [session.id]).catch(() => [])).filter(item => over || item.state === 'removed') : [];
    return { ...(page || { messages: [], hasMore: false }), session: runs.applyClosed(titles.apply(session)), ...(worktrees.length ? { worktrees } : {}) };
  };
  // A retried request returns the message it already queued; that message is judged once only.
  const judgedMessages = { ids: new Set<string>(), claim(id: string) {
    if (this.ids.has(id)) return false;
    this.ids.add(id);
    if (this.ids.size > 500) this.ids.delete(this.ids.values().next().value!);
    return true;
  } };
  // Push notifications are sent from here: the web process sees every run the worker reports.
  const notifications = new NotificationService(stateDir, {
    runs: () => runs.list(),
    session: id => { const found = runs.getSession(id); return found && titles.apply(found); },
    project: session => groups.list().find(group => group.cwd === session.cwd)?.title || session.project,
    trigger: id => runs.triggerOverview()?.triggers.find(item => item.id === id)?.name,
    secretBlocks: () => runs.secretBlocks(),
    following: () => followingComputers(),
    followedHost: () => followedHostId(),
    computers: () => {
      const waiting = runs.waitingSessions(), coordinators = runs.coordinators();
      const unshared = waiting.length && followedHostId() ? unsharedSessions(waiting, runs.sessionList(), coordinators && { matcher: exclusions.matcher(), coordinators }) : undefined;
      return [{ name: hostname(), snapshot: { providers: capabilities.list(), sessions: waiting.length ? sessionViews(waiting) : [] }, ...codexLogin(), ...(unshared ? { unshared } : {}) }, ...joinedComputers()];
    },
    secretShares: () => [...runs.secretShares(), ...followingSecrets?.notices() ?? []].map(notice => ({ ...notice, ...(followerName(notice.nodeId) ? { nodeName: followerName(notice.nodeId) } : {}) })),
    attention: async (input, signal) => {
      const engine = decisions.engine('attentionNotifications');
      if (!engine) return undefined;
      const started = performance.now();
      const subject = input.conversation || input.request;
      try {
        const judged = await judgeTurn(engine, input, signal);
        decisions.record({ feature: 'attentionNotifications', subject, result: judged.quiet ? 'quiet' : 'notify', probabilities: judged.probabilities, ms: performance.now() - started });
        return judged;
      } catch (error) {
        decisions.record({ feature: 'attentionNotifications', subject, result: 'failed', probabilities: {}, detail: error instanceof Error ? error.message : String(error), ms: performance.now() - started });
        throw error;
      }
    },
  });
  runs.on('change', () => notifications.changed());
  readingChanged = () => notifications.changed();
  // Visitor pages of public agents, on their own port bound to this computer only; a tunnel publishes them.
  const publicListener = new PublicListener({ stateDir, backend: runs, reservedPorts: () => [port] });
  /** A conversation as the lists show it: by the name the owner gave it, and whether it was closed. */
  const listed = (id: string) => { const found = runs.getSession(id); return found && runs.applyClosed(titles.apply(found)); };
  const setClosed = async (id: string, closed: boolean) => {
    const session = runs.getSession(id);
    if (closed) { if (!session) return undefined; await runs.secretCall('close-session', [session.id]); }
    // Reopening is the worker's to answer: it brings back a session moved to compressed storage, which this web does not list.
    const updated = await runs.setClosed(session?.id ?? id, closed);
    if (!updated) return undefined;
    // Closing a conversation also stops what its agent planned to do in it later.
    if (closed) for (const run of runs.list()) if (run.sessionId === updated.id && run.status === 'queued' && run.scheduled) await runs.cancel(run.id).catch(() => {});
    // Its rules for this conversation go now. A worker busy handing off is asked again for a few minutes.
    if (closed) void forgetConversation(updated.id);
    changed();
    return titles.apply(updated);
  };
  const compaction = (action: 'start' | 'get' | 'cancel', id: string, context?: RequestContext) => {
    // The title the owner sees, which may be one only this web process keeps.
    const session = runs.getSession(id);
    const title = session && titles.apply(session);
    return runs.compaction(action, id, title ? { title: title.customTitle || title.title } : {}, admit(context));
  };
  const backend: Backend = {
    storageStatus: () => runs.storageStatus(), storageRetry: () => runs.storageRetry(), storageRecovery: (action, input) => runs.storageRecovery(action, input),
    snapshot, detail, sessionSearch: async input => asListed(await runs.sessionSearch(input), listed),
    retention: (action, value, extra) => runs.retention(action, value, extra),
    session: listed,
    coordinators: () => runs.coordinators(),
    actions: {
      'sessions.setTitle': async ([id], title) => {
        const session = runs.getSession(id);
        if (!session) return undefined;
        const updated = await titles.set(session, title);
        changed();
        return runs.applyClosed(updated);
      },
      'sessions.close': ([id]) => setClosed(id, true),
      'sessions.reopen': ([id]) => setClosed(id, false),
      'sessions.acknowledge': async ([id]) => {
        const session = sessionViews().find(item => item.id === id);
        if (!session) return undefined;
        if (outcomes.acknowledge(session)) changed();
        return outcomes.apply(session);
      },
      'sessions.compact': ([id], _, context) => compaction('start', id, context),
      'sessions.cancelCompaction': ([id], _, context) => compaction('cancel', id, context),
      'runs.cancel': ([id]) => runs.cancel(id),
      'runs.steer': ([id], target) => runs.steer(id, target),
      'runs.takeBack': ([id]) => runs.takeBack(id),
      'runs.resume': ([id]) => runs.resumeLimited(id),
      'runs.dismiss': async ([id]) => {
        const list = runs.list(), run = list.find(item => item.id === id);
        await dismissedRuns.dismiss(id, run);
        // The page showed this one in place of the turns the usage limit ended before it; they do not come back for it.
        for (const before of limitedBefore(list, run)) await dismissedRuns.dismiss(before.id, before);
        changed();
      },
      'runs.answerApproval': ([id, approvalId], response) => runs.respondToApproval(id, approvalId, response),
      'runs.retryDenied': ([id, denialId]) => runs.approveDenied(id, denialId),
    },
    createSession: async (input, context) => {
      await repositories.prepareRun(input.cwd);
      const created = await runs.create(input, admit(context));
      // A session an issue master (or one of its sessions) started joins its family, so it closes with the todo.
      todoAgents.recordFamily(created.run);
      return created;
    },
    compaction: id => compaction('get', id),
    startAutoPrompt: (input, context) => runs.submitAutoPrompt(input, admit(context)),
    getAutoPrompt: id => runs.getAutoPrompt(id),
    cancelAutoPrompt: id => runs.cancelAutoPrompt(id),
    secrets: async (action, input) => {
      if (action === 'trust' && (typeof input.direction !== 'string' || typeof input.routeId !== 'string' || !secretRouteKnown(input.direction, input.routeId))) throw new TowerError('invalid', '연결 설정에서 먼저 승인한 컴퓨터를 선택하세요.');
      const answer = await ownerSecretControl(remoteNodes, runs, action, input);
      // An opened vault, or trust changed by hand, is a moment to make the trust with following computers again.
      if (['initialize', 'unlock', 'view-unlock', 'trust', 'untrust'].includes(action)) followingSecrets?.alignAll();
      return answer;
    },
    slackOverview: () => runs.slackOverview(),
    api: (operation, input, context) => runs.api(operation, input, context && admit(context)),
    slackMutate: (action, body) => runs.slackMutate(action, body),
    slackSummary: held => runs.slackSummary(held),
    slackWorkflow: (id, held) => runs.slackWorkflow(id, held),
    slackChange: (action, body) => runs.slackChange(action, body),
    publicAgents: {
      overview: async () => ({ ...await runs.publicAgentsOverview(), listener: publicListener.status() }),
      conversation: (agentId, conversationId) => runs.publicAgentsConversation(agentId, conversationId),
      mutate: async (action, body) => {
        // Where the pages are served belongs to this web process; everything else to the worker.
        if (action === 'listener') { await publicListener.configure(body); return { ...await runs.publicAgentsOverview().catch(() => ({ agents: [] })), listener: publicListener.status() }; }
        return { ...await runs.publicAgentsMutate(action, body), listener: publicListener.status() };
      },
    },
    skills: {
      overview: input => runs.skills('skillsOverview', [input]) as Promise<SkillOverview>,
      detail: input => runs.skills('skillsDetail', [input]) as Promise<SkillDetail>,
      summary: () => runs.skills('skillsSummary', []) as Promise<SkillSummary>,
      mutate: (action, body) => runs.skills('skillsMutate', [action, body]) as Promise<SkillOverview>,
      exportBundle: body => runs.skills('skillsExport', [body]) as Promise<SkillBundle>,
      importPlan: bundle => runs.skills('skillsImportPlan', [bundle]) as Promise<SkillImportPlan>,
    },
    setGroup: async patch => { const group = await groups.set(patch); changed(); return group; },
    todos: {
      ...todoCalls,
      startAgent: (id, text) => todoAgents.begin(id, text),
      issueSession: (taskId, sessionId) => todoAgents.recordIssueSession(taskId, sessionId),
      issueJob: (taskId, jobId) => todoAgents.recordIssueJob(taskId, jobId),
      handOver: (nodeId, requestId, taskId) => todoRelay?.handOver(nodeId, requestId, taskId),
      agentSessions: () => todos.agentSessions(),
      chatPresets: () => todos.chatPresets(),
      setChatPresets: presets => { const saved = todos.setChatPresets(presets); changed(); return saved; },
      github: {
        check: repo => todoSync.check(repo),
        link: async input => { const binding = await todoSync.link(input); changed(); return binding; },
        unlink: id => { todoSync.unlink(id); changed(); },
        importIssue: todoCalls.importIssue,
      },
      files: {
        startUpload: input => todoFiles.startUpload(input),
        uploadOffset: id => todoFiles.uploadOffset(id),
        appendUpload: (id, offset, chunks) => todoFiles.appendUpload(id, offset, chunks),
        completeUpload: async id => { const attached = await todoFiles.completeUpload(id); changed(); todoSync.nudge(); return attached; },
        cancelUpload: id => todoFiles.cancelUpload(id),
        openFile: (id, inline) => todoFiles.openFile(id, inline),
      },
    },
    enqueue: async (id, prompt, attachments, context) => {
      const cwd = runs.getSession(id)?.cwd;
      if (cwd) await repositories.prepareRun(cwd);
      const run = await runs.enqueue(id, prompt, attachments, admit(context));
      // A message sent from this computer's page while the conversation works may belong to that work; the answer does
      // not wait for the judgment. Requests from a controlling computer (with `context`) are left as they are.
      if (!context?.origin) insertInBackground({ engine: () => decisions.engine('steerTiming'), canTarget: () => true, runs: () => runs.list(),
        steer: (runId, targetRunId) => runs.steer(runId, { targetRunId }), record: entry => decisions.record(entry), claim: runId => judgedMessages.claim(runId) }, run);
      return run;
    },
    repositoryAction: (cwd, action) => repositories.act(cwd, action),
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  // Issue masters follow their todos (todo/agents.ts): their sessions are handed to retention and taken back here.
  const todoAgents = new TodoAgents({
    stateDir, store: todos,
    // An empty list would look like masters gone missing.
    sessions: () => runs.sessionsKnown() ? sessionViews() : undefined,
    run: id => runs.list().find(run => run.id === id),
    jobs: () => runs.autoPromptList(),
    reopen: id => setClosed(id, false),
    // The worker's retention moves them (and their sub-agents) to compressed storage once their work is over.
    requestArchive: ids => runs.retention('requestArchive', ids),
    withdrawArchive: ids => runs.retention('withdrawRequest', ids),
    createSession: input => backend.createSession!(input),
    uncertain: error => errorDisposition(error) === 'uncertain',
    model: () => resolveModel(stateDir, 'todo.master'),
    writeGuide: writeTodoMasterGuide, removeGuide: removeTodoMasterGuide,
    startHost: () => master.call('ping'),
    onChange: () => changed(),
  });
  // Other computers: those this one controls, those that control it, and what it answers them with.
  // Without a usable identity only remote computers are unavailable; everything else runs as usual.
  let linkError = '';
  const identity = await loadLinkIdentity(stateDir).catch(error => {
    linkError = `원격 컴퓨터를 사용할 수 없습니다: ${error instanceof Error ? error.message : String(error)}`;
    console.error(`Remote computers are unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  });
  const workspaceTerminals = new TerminalHostClient({ stateDir });
  // What controlling computers change here is kept for this computer's owner to read, with each one's name then.
  let controllerName = (_id: string): string | undefined => undefined;
  const remoteChanges = new RemoteAudit(stateDir, { name: id => controllerName(id) });
  await remoteChanges.start();
  const remoteRouter = createRemoteRouter({ attachmentStores, attachmentUploads, backend, exclusions, terminals: workspaceTerminals, audit: remoteChanges, followedHost: () => followedHost.reload() });
  // "호스트 설정 따르기": which controlling Tower this computer follows (the worker reads the same file), what it
  // applies from that one, and, as a controller, what it keeps on the computers that follow it.
  const followedHost = new FollowedHostStore(stateDir);
  await followedHost.start();
  const folderRemotes = new Map<string, { at: number; url?: string }>();
  const managedFolders = async (): Promise<ManagedFolder[]> => {
    const cwds = [...new Set([...groups.list().map(group => group.cwd), ...runs.sessionList().map(session => session.cwd)].filter((cwd): cwd is string => Boolean(cwd)))].slice(0, 300);
    const folders: ManagedFolder[] = [];
    for (const cwd of cwds) {
      if (await exclusions.excludesNow(cwd)) continue;
      const known = folderRemotes.get(cwd);
      const url = known && Date.now() - known.at < 10 * 60_000 ? known.url : await remoteUrlOf(cwd);
      folderRemotes.set(cwd, { at: known && Date.now() - known.at < 10 * 60_000 ? known.at : Date.now(), ...(url ? { url } : {}) });
      folders.push({ cwd, ...(url ? { remoteUrl: url } : {}) });
    }
    return folders;
  };
  const ghLogin = new GhLogin();
  const managedReceiver = new ManagedSettingsReceiver({ stateDir, follow: followedHost, folders: managedFolders });
  await managedReceiver.start();
  // The work the followed host sent here is announced there while it keeps syncing, from here otherwise (an older host).
  followedHostId = () => announcingHost(followedHost.hostId(), managedReceiver.applied(), Date.now());
  let managedSync: ManagedSettingsSync | undefined;
  const controllerLinks = identity && new ControllerLinks({ stateDir, identity, version: APP_VERSION, hostname, published: releasePublished, managed: id => managedSync?.status(id), secrets: id => followingSecrets?.status(id) });
  if (controllerLinks) { managedSync = new ManagedSettingsSync({ controller: controllerLinks }); managedSync.on('change', () => changed()); }
  // Sections register their export (managedSync) and apply (managedReceiver) here, beside their owning modules.
  managedSync?.register('permissions', () => runs.managedCall('permissions', 'export'));
  managedReceiver.register('permissions', async (value, context) => { await runs.managedCall('permissions', 'apply', value, context); });
  // Skills live in the worker's stores; model roles are one file every process reads; fast judgments are this web's.
  managedSync?.register('skills', () => runs.managedCall('skills', 'export'));
  // The worker links them into this computer's folders of the same repositories, as this web knows the folders now.
  managedReceiver.register('skills', async (value, context) => { await runs.managedCall('skills', 'apply', { section: value, folders: await managedFolders() }, context); });
  managedSync?.register('models', () => exportManagedModelSettings(stateDir));
  managedReceiver.register('models', async value => { if (await applyManagedModelSettings(stateDir, value)) changed(); });
  managedSync?.register('decisions', async () => decisions.exportManaged());
  managedReceiver.register('decisions', async value => { if (await decisions.applyManaged(value)) { outcomes.changed(); changed(); } });
  // The followed Tower clones a repository into a new folder here, or opens a terminal in the Workspace folder (to sign
  // in to Claude, Codex or gh); either becomes a project folder, shown on its canvas like any other.
  const projectFolder = async (cwd: string) => { if (!groups.list().some(group => group.cwd === cwd)) { await groups.set({ cwd, title: basename(cwd) }); changed(); } };
  managedReceiver.action('clone', cloneAction({ register: projectFolder }));
  managedReceiver.action('workspace', workspaceAction({ register: projectFolder }));
  const nodeLinks = identity && new NodeLinks({ stateDir, identity, version: APP_VERSION, hostname, follow: followedHost,
    // What this computer can do for a controller depends on the worker it runs with right now; reporting on itself
    // and updating do not.
    features: () => [...runs.coordinators() ? ['read', 'workspace', 'followHost', ...runs.fullService() ? ['work', 'triggers', 'models', 'secrets', SECRET_SHARING_FEATURE, SECRET_EXCLUSIONS_FEATURE, 'compaction', 'managedSettings', SECRET_MACHINES_FEATURE, ...runs.supports('hostTodo') ? [HOST_TODO_FEATURE] : []] : []] : [], 'status', ...updates.managed ? ['update'] : [], 'claudeAccounts'],
    handle: async (req, res, principal) => {
      if (await managedReceiver.handle(req, res, principal)) return;
      // Its saved Claude accounts, managed from the controller's owner page; each change is recorded for this computer's owner.
      if (await claudeAccountLink(req, res, claudeAccountRoutes, change => { remoteChanges.record({ controllerId: principal.controllerId, action: 'claude-account', detail: change }); changed(); })) return;
      if (await handleSecretLink(req, res, principal.controllerId, runs, { excluded: path => exclusions.excludesNow(path), follows: async id => await followedHost.reload() === id })) return;
      if (await handleTodoLink(req, res, principal.controllerId, runs)) return;
      return remoteRouter.handle(req, res, principal);
    },
    update: {
      request: version => updates.request(version),
      report: async () => {
        const [update, free, running, gh] = await Promise.all([updates.status(), diskFree(stateDir), workspaceTerminals.hostVersion().catch(() => undefined), ghLogin.state()]);
        // A host that runs what this version needs is not reported as one waiting to move.
        const terminalHost = running && !workspaceTerminals.hostCurrent() ? running : undefined;
        const worker = runs.runnerVersion();
        return { versions: { web: APP_VERSION, ...(worker ? { worker } : {}), ...(terminalHost ? { terminalHost } : {}) }, service: updates.managed,
          ...(update ? { update } : {}), ...(free !== undefined ? { diskFree: free } : {}), autoUpdate: autoUpdate(),
          // Whether new work can start here, and how far the followed Tower's settings reached.
          logins: { claude: providerLogin(capabilities.list().find(item => item.provider === 'claude')), codex: providerLogin(capabilities.list().find(item => item.provider === 'codex')), gh },
          ...codexLogin(),
          ...(managedReceiver.applied() ? { managed: managedReceiver.applied() } : {}) };
      },
    } });
  secretRouteKnown = (direction, id) => direction === 'node' ? Boolean(controllerLinks?.list().some(node => node.id === id)) : direction === 'controller' && Boolean(nodeLinks?.list().some(controller => controller.id === id && controller.state === 'paired'));
  if (nodeLinks) {
    nodeLinks.on('disconnected', (controllerId: string) => {
      remoteRouter.disconnect(controllerId);
      // What that controller's relay said its worker serves no longer holds.
      // best-effort: an unconfirmed relay also lapses by itself within 30 seconds.
      void runs.secretCall('peer-offline', [controllerId]).catch(() => {});
    });
    controlledBy = () => nodeLinks.list().filter(item => item.status === 'connected').map(item => item.name);
    nodeLinks.on('change', changed);
    controllerName = id => nodeLinks.list().find(item => item.id === id)?.name;
    pairedControllers = () => nodeLinks.list().filter(item => item.state === 'paired').length;
    nodeLinks.on('paired', (controllerId: string) => { remoteChanges.record({ controllerId, action: 'joined' }); changed(); });
    // Asked again while the same update is under way, it is the same update.
    nodeLinks.on('update', (controllerId: string, update: { version: string; startedAt: string }) => remoteChanges.record({ controllerId, action: 'update', detail: update.version }, `update:${update.startedAt}`));
    // Only while that computer still controls this one.
    controllerJoined = () => {
      const joined = remoteChanges.lastJoin();
      const controller = joined && nodeLinks.list().find(item => item.id === joined.controllerId);
      return joined && controller?.state === 'paired' ? { name: controller.name, at: joined.at } : undefined;
    };
  }
  let secretRelay: SecretRelay | undefined;
  let todoRelay: TodoRelay | undefined;
  const nodeViews = new NodeViewStore(stateDir);
  await nodeViews.start().catch(error => console.error(`Remote folder views were not loaded: ${error instanceof Error ? error.message : String(error)}`));
  if (controllerLinks) {
    remoteNodes = new RemoteNodes(controllerLinks, nodeViews);
    remoteNodes.on('summary', () => { changed(); notifications.changed(); });
    const nodes = remoteNodes, links = controllerLinks, self = identity?.id;
    followingComputers = () => self ? { self, computers: links.list().filter(node => node.following).flatMap(node => {
      const snapshot = nodes.snapshot(node.id);
      return snapshot ? [{ id: node.id, name: node.label || node.name, snapshot }] : [];
    }) } : undefined;
    joinedComputers = () => {
      const live = new Set(nodes.list().filter(node => node.streaming).map(node => node.id));
      return links.list().flatMap(node => {
        const snapshot = live.has(node.id) ? nodes.snapshot(node.id) : undefined;
        return snapshot ? [{ id: node.id, name: node.label || node.name, snapshot, ...(node.report?.codexLogin ? { codexLogin: node.report.codexLogin } : {}) }] : [];
      });
    };
    remoteNodes.on('change', () => notifications.changed());
    followingSecrets = new FollowingSecrets({ controller: controllerLinks, worker: runs, link: nodeSecretLink(nodes), canonical: (node, path) => folderSources(nodes, runs).ask(node, path), folders: id => managedSync?.folders(id) ?? [] });
    followingSecrets.on('change', changed);
    // Folders of a following computer, reported on connect, after a clone and every few minutes.
    managedSync?.on('folders', (id: string, folders: ManagedFolder[]) => { void followingSecrets?.shareFolders(id, folders).catch(error => { if (!isUpdatePending(error)) console.warn(`Secrets were not shared with a following computer's folders: ${error instanceof Error ? error.message : String(error)}`); }); });
    followerName = id => controllerLinks.list().find(node => node.id === id)?.name;
  }
  // While following a host, this computer's vault opens by itself; the worker checks again as the switch changes, and
  // one that waits for its update leaves that to its successor's start.
  followedHost.on('change', () => { void runs.secretCall('machine-vault').catch(error => { if (!isUpdatePending(error)) console.warn('This computer\'s vault did not open by itself; the owner can open it once.'); }); });
  // The master agent runs in its own process; this web only starts it, tells it how to reach this API, and relays.
  let webCredentials: WebCredentials | undefined;
  const localMcp = ownerMcpOverHttp(stateDir, () => webCredentials?.port);
  const remoteMcpTools = remoteMcpOverHttp(stateDir, () => webCredentials?.port);
  const remoteMcp = { keys: await RemoteMcpKeys.open(stateDir), answer: remoteMcpTools.answer };
  const masterCallerSecret = randomBytes(32).toString('hex');
  // A todo's issue master open (or still being handed to retention) brings the host back after a restart, as the main
  // master's binding does.
  const master = new MasterClient({ stateDir, credentials: () => webCredentials, issueMastersOpen: () => todos.hasOpenAgents() });
  // Full backups: the worker gives its skills; restores go through each process's own stores (see BackupService.apply).
  const backups = new BackupService({ stateDir, version: APP_VERSION, skills: () => runs.skillsBackup(), triggers: () => runs.triggersBackup(), settings: () => runs.settingsBackup(), restartWorker: () => runs.restartWorker(),
    stores: { groups, exclusions, decisions }, master: body => master.call('settings', { body }), todos: todoBackup, onChange: () => { changed(); void todoAgents.recheckAll(); } });
  await backups.start();
  // The terminal and master hosts keep their own code until they restart; what they run is looked at every half
  // minute, never starting one and never keeping one alive (the master host does not count pings as use; the terminal
  // host is asked once per run of it), so the page can show every version Tower runs here.
  // A process that could not be asked is left out (unknown), never shown as not running; one look at a time.
  let asking = false;
  const askComponents = async () => {
    if (asking) return;
    asking = true;
    try {
      const [terminalHost, masterHost] = await Promise.all([workspaceTerminals.displayVersion().catch(() => undefined), master.hostVersion().catch(() => undefined)]);
      const next: ComponentVersions = { ...(terminalHost !== undefined ? { terminalHost } : {}), ...(terminalHost && workspaceTerminals.hostCurrent() ? { terminalHostCurrent: true } : {}),
        ...(masterHost !== undefined ? { master: masterHost } : {}) };
      if (JSON.stringify(next) !== JSON.stringify(componentVersions)) { componentVersions = next; changed(); }
    } finally { asking = false; }
  };
  void askComponents();
  const componentTimer = setInterval(() => void askComponents(), 30_000);
  componentTimer.unref();
  // A message this page sends to a joined computer's conversation is judged here, as one sent to a conversation on
  // this computer would be, and inserted there into the turn it was judged against.
  const insertRemote = (nodeId: string, run: Run) => {
    const nodes = remoteNodes;
    if (!nodes || !identity) return;
    insertInBackground({ engine: () => decisions.engine('steerTiming'), canTarget: () => nodes.known(nodeId),
      runs: () => nodes.snapshot(nodeId)?.runs ?? [],
      steer: async (runId, targetRunId) => {
        const session = nodes.session(nodeId);
        if (!session) throw Object.assign(new Error('The joined computer is not connected.'), { disposition: 'rejected' });
        let answer: { status: number; json: unknown };
        try { answer = await linkRequest(session, 'POST', actionPath('runs.steer', runId), { targetRunId }, 30_000); }
        catch (error) { throw Object.assign(new Error(`The joined computer did not confirm the insert: ${error instanceof Error ? error.message : String(error)}`), { disposition: 'uncertain' }); }
        const body = (answer.json ?? {}) as { run?: Run; error?: string; disposition?: string };
        if (answer.status === 200 && body.run) return body.run;
        // A refusal (an older computer, a changed turn) leaves the message waiting; only a failure after it may have run is uncertain.
        throw Object.assign(new Error(body.error || `The joined computer answered ${answer.status}.`), { disposition: body.disposition === 'uncertain' || (answer.status >= 500 && answer.status !== 503) ? 'uncertain' : 'rejected' });
      },
      record: entry => decisions.record(entry), claim: runId => judgedMessages.claim(`${nodeId}:${runId}`), sentBy: identity.id }, run);
  };
  const { server, dispose, token: pageToken } = createMonitorServer({ attachmentStores, attachmentUploads, port, clientDir, backend, nodes: remoteNodes, onNodeMessage: insertRemote, master: { callerSecret: masterCallerSecret, handle: masterRoutes(master, { turnEnd: new VoiceTurnEnd({ engine: () => decisions.engine('voiceTurnEnd'),
      known: async session => await master.call('voiceKnown', { session }) === true, record: entry => decisions.record(entry) }) }) },
    auth, exclusions, links: identity && controllerLinks && nodeLinks ? { identity, hostname, controller: controllerLinks, node: nodeLinks, exclusions, changes: remoteChanges,
      sessionNames: () => new Map(runs.sessionList().map(session => { const titled = titles.apply(session); return [session.id, titled.customTitle || titled.title]; })), managed: managedSync,
      // The trust is made first when it is still pending (right after joining), so the folder can be shared at once.
      afterClone: async id => { await followingSecrets?.align(id); await followingSecrets?.shareFolders(id, managedSync?.folders(id) ?? []); } } : { error: linkError },
    workspaceTerminals, remote: access.remote ? { origins: access.origins } : undefined, service: updates.managed, notifications, backup: backups, localMcp, remoteMcp, todoTools, claudeAccounts: claudeAccountRoutes,
    decisions: {
      overview: () => decisions.overview(),
      // Turning the key or the canvas outcomes on or off shows or hides them at once.
      update: async body => { const overview = await decisions.update(body); outcomes.changed(); changed(); return overview; },
      test: () => decisions.test(),
      suggestAutoPrompt: async (input, load, signal) => {
        const started = performance.now();
        const response = await autoPromptSuggestionResponse(decisions.engine('autoPromptSuggestions'), load, input, signal);
        if (response.available && !signal.aborted) {
          const found = response.suggestion;
          decisions.record({ feature: 'autoPromptSuggestions', subject: input.prompt.trim(), result: response.error ? 'failed' : found ? 'suggested' : 'noSuggestion',
            probabilities: found ? { project: found.projectConfidence, conversation: found.sessionConfidence } : {},
            ...(response.error ? { detail: response.error } : found ? { detail: `${found.project} › ${found.sessionTitle ?? 'new'}` } : {}), ms: performance.now() - started });
        }
        return response;
      },
    },
    forceRunnerUpdate: async () => {
      try { const answer = await runs.forceUpdate(); changed(); return { status: 202, body: answer }; }
      catch (error) { return { status: statusOf(error) ?? 500, body: { error: error instanceof Error ? error.message : 'The update could not start.' } }; }
    },
    storageRefusal,
    towerUpdate: async version => {
      if (!updates.managed) return { status: 409, body: { code: 'not-service', error: 'This Tower does not run as the background service, so it cannot replace itself.' } };
      const answer = await towerUpdates.updateNow(version);
      changed();
      return answer;
    } });
  await new Promise<void>((accept, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.removeListener('error', reject); accept(); });
  }).catch(async error => {
    dispose();
    auth.close();
    clearInterval(todoPurge);
    todoSync.stop();
    todoAgents.close();
    todoBackup.close();
    todos.close();
    try { await finishCleanup([auth.flush(), titles.flush(), dismissedRuns.flush(), groups.flush(), runs.close()]); } finally { await releaseLock(); }
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') throw new Error(`Port ${port} is already in use. Open http://localhost:${port} if Agent Session Tower is already running, or choose --port 8001.`);
    throw error;
  });
  const listening = server.address();
  webCredentials = { port: listening && typeof listening === 'object' ? listening.port : port, token: pageToken, callerSecret: masterCallerSecret };
  master.start();
  todoAgents.start();
  todoSync.start();
  console.log(`\n  Agent Session Tower\n  ${access.browserUrl}\n`);
  printRemoteAccess(host, port, stateDir, publicUrls);
  if (!auth.configured()) console.log(`  Remote account not configured. Open http://localhost:${port} and select Account management in the expanded navigation.\n`);
  console.log('  Reading local Claude Code and Codex sessions…\n  Press Ctrl+C to stop the web server. Agent work continues independently.\n');
  if (open) openBrowser(access.browserUrl);
  let closing = false;
  // Versions an update left behind go once neither the worker nor the terminal or master host runs them.
  // A version is in use while one of them runs it; when any cannot be asked, nothing is removed.
  const prune = async () => {
    const worker = runs.runnerVersion();
    if (!worker || worker === 'legacy') return;
    await updates.prune(async () => [worker, await workspaceTerminals.hostVersion(), await master.hostVersion()]);
  };
  const pruneLater = () => { void prune().catch(error => console.error(`Old versions were not removed: ${error instanceof Error ? error.message : String(error)}`)); };
  const pruning = [setTimeout(pruneLater, 60_000), setInterval(pruneLater, 60 * 60_000),
    // The worker writes how its CLI updates went; the page and controllers read it from here.
    setInterval(() => { void readTools().catch(() => {}); }, 30_000)];
  for (const timer of pruning) timer.unref();
  void readTools().catch(() => {});
  backups.schedule();
  void towerUpdates.start().catch(error => console.error(`Automatic updates are unavailable: ${error instanceof Error ? error.message : String(error)}`));
  if (remoteNodes) {
    secretRelay = new SecretRelay({ nodes: remoteNodes, peers: () => runs.secretCall('peers') as Promise<SecretPeer[]>,
      // Whether that computer follows this Tower now decides whether it gets the catalog and refusal reasons.
      workerAnswer: (id, request) => runs.secretCall('answer', [id, request, { following: controllerLinks?.list().some(node => node.id === id && node.followHost) === true && controllerLinks?.following(id) === true }]) as Promise<RemoteSecretResponse>,
      lockedNodes: async () => {
        const followers = controllerLinks?.list().filter(node => node.followHost && node.following && node.status === 'connected' && node.features.includes(SECRET_MACHINES_FEATURE)).map(node => node.id) ?? [];
        if (!followers.length) return [];
        const status = await runs.secretCall('status') as { initialized?: boolean; locked?: boolean };
        return status.initialized && status.locked ? followers : [];
      },
      onLocked: id => followingSecrets?.locked(id) });
    secretRelay.start();
    todoRelay = new TodoRelay({ nodes: remoteNodes, store: todos, answer: (nodeId, request, piece) => answerHandedWork({ todos: todoCalls, store: todos, attach: todoCalls.attachPieces }, nodeId, request, piece) });
    todoRelay.start();
  }
  capabilities.start();
  if (!claudeAccountsOff) claudeAccounts.start();
  repositories.start();
  system.start();
  await outcomes.start();
  await notifications.start().catch(error => console.error(`Notifications are unavailable: ${error instanceof Error ? error.message : String(error)}`));
  await publicListener.start().catch(error => console.error(`Public agent pages are unavailable: ${error instanceof Error ? error.message : String(error)}`));
  if (publicListener.status().listening) console.log(`  Public agent pages: http://127.0.0.1:${publicListener.status().port}${publicListener.status().publicUrl ? ` (${publicListener.status().publicUrl})` : ''}\n`);
  // Links come up after the web server, so a joining computer never reaches a half-started Tower.
  await Promise.all([controllerLinks?.start(), nodeLinks?.start()]).catch(error => console.error(`Remote computers are unavailable: ${error instanceof Error ? error.message : String(error)}`));
  managedSync?.start();
  followingSecrets?.start();
  followingSecrets?.alignAll();
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    for (const timer of pruning) clearTimeout(timer);
    system.close();
    towerUpdates.stop();
    backups.close();
    remoteNodes?.close();
    managedSync?.close();
    followingSecrets?.close();
    secretRelay?.close();
    todoRelay?.close();
    const stoppingLinks = Promise.all([nodeLinks?.close(), controllerLinks?.close()]).then(() => { remoteRouter.dispose(); return nodeViews.flush(); });
    const stoppingCapabilities = Promise.all([capabilities.stop(), claudeAccounts.stop(), claudeLogin.stop()]);
    const stoppingRepositories = repositories.stop();
    const stoppingPublic = publicListener.close();
    auth.close();
    // The master host keeps running; this web only lets go of it.
    master.dispose();
    localMcp.close();
    remoteMcpTools.close();
    attachmentUploads.close();
    dispose();
    server.closeAllConnections();
    clearInterval(todoPurge);
    todoSync.stop();
    todoAgents.close();
    todoBackup.close();
    todos.close();
    server.close();
    try { await finishCleanup([auth.flush(), stoppingLinks, stoppingPublic, stoppingCapabilities, stoppingRepositories, titles.flush(), dismissedRuns.flush(), groups.flush(), exclusions.flush(), remoteChanges.flush(), backups.flush(), notifications.close(), outcomes.close(), decisions.close(), runs.close()]); } finally { await releaseLock(); }
  };
  const onSignal = () => { void shutdown().catch(error => { console.error(`Agent Session Tower shutdown: ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; }); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  changed();
  // The worker has indexed native sessions before it answers, so the session list is complete here.
  console.log(`  Ready: ${runs.sessionList().length} sessions discovered.\n`);
}

async function finishCleanup(operations: Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(operations);
  const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason);
  if (errors.length) throw new AggregateError(errors, errors.map(error => error instanceof Error ? error.message : String(error)).join('; '));
}

function printRemoteAccess(host: string, port: number, stateDir: string, publicUrls: string[]) {
  const access = networkAccess(host, port, undefined, publicUrls);
  if (!access.remote) return;
  const localhost = host.startsWith('127.') || host === '0.0.0.0';
  console.log(`  Remote URLs:\n${access.urls.map(url => `  ${url}`).join('\n')}\n  Remote login: account configured in local Account management\n  Account state: ${join(stateDir, 'auth.json')}\n  ${localhost ? 'Direct localhost access does not require login.' : 'For local account management, stop and restart with --host 127.0.0.1 using the same state directory.'}\n`);
}

function openBrowser(url: string) {
  const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer.exe' : 'xdg-open';
  const child = spawn(opener, [url], { stdio: 'ignore', detached: true });
  child.on('error', () => console.log(`Open ${url} in your browser.`));
  child.unref();
}

main().catch(error => {
  console.error(`Agent Session Tower: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
