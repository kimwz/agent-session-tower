import type { AutoPromptManager } from '../auto-prompt/manager.js';
import type { PermissionReviewer } from '../permissions/reviewer.js';
import type { PermissionRunner } from '../permissions/runner.js';
import type { PermissionService } from '../permissions/service.js';
import type { PublicAgentService } from '../public-agents/service.js';
import type { RemoteRequestLedger } from '../remote/request-ledger.js';
import type { SecretRuntime } from '../secrets/runtime.js';
import type { SessionCompactions } from '../sessions/compaction/service.js';
import type { RetentionService } from '../sessions/retention/service.js';
import type { SessionService } from '../sessions/service.js';
import type { SessionTasks } from '../sessions/tasks.js';
import type { SkillService } from '../skills/service.js';
import type { SlackService } from '../slack/service.js';
import type { ReceiptCleanup } from '../storage/receipt-cleanup.js';
import type { TemporaryCollector } from '../temporary/directories.js';
import type { GitHubCoordinator } from '../triggers/github-coordinator.js';
import type { TriggerService } from '../triggers/service.js';
import type { ToolUpdates } from '../updates/tools.js';
import type { WorktreeJanitor } from '../worktrees/janitor.js';
import type { RunManager } from './manager.js';
import type { RunnerHostOptions } from './worker-host.js';

/**
 * Why services start nothing new. `startup`: the worker is not serving yet. `storage`: storage is held until the
 * owner's retry. `waiting`: a handoff waits for something other than a turn; `overdue`: for ten minutes already.
 * `intake`: a handoff waited too long for a quiet moment, or the owner asked to update now. `settling`: a handoff begins,
 * and what the worker does by itself and may take longer than a write ends while the turns still have their tools.
 * `leaving`: the worker saves everything to hand over, or to close because nothing needs it.
 */
export type HoldReason = 'startup' | 'storage' | 'waiting' | 'overdue' | 'intake' | 'settling' | 'leaving';

/**
 * Who asks whether something is still under way. `ordinary`: a restore's handoff and the idle close, which leave nothing
 * unfinished. `handoff`: a newer worker takes over, and with it whatever is saved. `forced`: the same as the owner's
 * "update now", which also throws away what only costs time to do again. `storage`: a handoff while storage is held,
 * which starts nothing but waits for what was already accepted.
 */
export type Exit = 'ordinary' | 'handoff' | 'forced' | 'storage';

interface Hold {
  for: readonly HoldReason[];
  /** What it returns settles once nothing of the service is under way any more. */
  hold(reason: HoldReason): void | Promise<void>;
  release(): void | Promise<void>;
}

interface WorkerService {
  holds?: readonly Hold[];
  /** Work of this instant that must end here. What is saved and followed by the next worker does not count. */
  busy?(exit: Exit): boolean;
  /** Saves what is not saved yet, before a handover. */
  flush?(): Promise<void>;
  /** For good, once paused: after a handover, or when an idle worker closes. */
  close?(): void | Promise<void>;
}

/**
 * Every service of the worker, and what it does when the worker starts, loses its storage, hands over or closes. They
 * start again in this order and stop in the reverse one: triggers before the coordinators they start, the reviewer and
 * the runner before the permissions they write to.
 *
 * Turns and Auto Prompt jobs are asked for by the handover itself (`WorkerHandover.quiet`), and closed last, by an idle
 * worker only: at a handover the turns that run on, and the jobs that wait, belong to the next worker, and so do the
 * files that closing would write.
 */
const SERVICES = {
  runs: (runs: RunManager) => ({
    holds: [
      { for: ['startup', 'storage'], hold: () => runs.holdStorage(), release: () => runs.releaseStorage() },
      { for: ['intake'], hold: () => runs.holdGoalFollowing(true), release: () => runs.holdGoalFollowing(false) },
      { for: ['storage', 'settling', 'leaving'], hold: () => runs.pauseAttachmentCleanup(), release: () => runs.resumeAttachmentCleanup() },
    ],
    flush: () => runs.flushState(),
  }),
  autoPrompts: (autoPrompts: AutoPromptManager) => ({
    holds: [
      { for: ['startup', 'storage'], hold: () => autoPrompts.holdStorage(), release: () => autoPrompts.releaseStorage() },
      { for: ['storage', 'settling', 'leaving'], hold: () => autoPrompts.pauseAttachmentCleanup(), release: () => autoPrompts.resumeAttachmentCleanup() },
    ],
    flush: () => autoPrompts.flush(),
  }),
  ledger: (ledger: RemoteRequestLedger) => ({ flush: () => ledger.flush() }),
  github: (github: GitHubCoordinator) => ({
    holds: [
      { for: ['storage', 'intake'], hold: () => github.hold(), release: () => github.release() },
      { for: ['leaving'], hold: () => github.pause(), release: () => github.resume() },
    ],
    // A conversation waiting for a turn is saved and followed by the next worker: only a restore and the idle close wait.
    busy: exit => exit === 'ordinary' ? github.inFlight() : github.automation.transient(),
    flush: () => github.flush(),
    close: () => github.close(),
  }),
  slack: (slack: SlackService) => ({
    holds: [
      // Mentions still arrive meanwhile, and are saved for whoever starts them.
      { for: ['storage', 'intake'], hold: () => slack.holdNewWork(), release: () => slack.releaseNewWork() },
      { for: ['leaving'], hold: () => slack.pause(), release: () => slack.resume() },
    ],
    busy: exit => exit === 'ordinary' ? slack.hasInFlight() : slack.hasTransient(),
    flush: () => slack.flush(),
    close: () => slack.close(),
  }),
  publicAgents: (publicAgents: PublicAgentService) => ({
    holds: [
      { for: ['storage', 'intake'], hold: () => publicAgents.hold(), release: () => publicAgents.release() },
      { for: ['leaving'], hold: () => publicAgents.pause(), release: () => publicAgents.resume() },
    ],
    busy: () => publicAgents.inFlight(),
    flush: () => publicAgents.flush(),
    close: () => { publicAgents.close(); return publicAgents.flush(); },
  }),
  skills: (skills: SkillService) => ({
    // An analysis takes minutes, and the next one follows on it.
    holds: [{ for: ['storage', 'waiting', 'intake', 'settling', 'leaving'], hold: () => skills.pause(), release: () => skills.resume() }],
    busy: () => skills.inFlight(),
    flush: () => skills.flush(),
    close: () => { skills.close(); return skills.flush(); },
  }),
  /** The skills of a restored backup, written once the worker serves: it leaves only after them. */
  restoredSkills: (restoredSkills: { inFlight(): boolean }) => ({ busy: () => restoredSkills.inFlight() }),
  tasks: (tasks: SessionTasks) => ({
    holds: [{ for: ['storage', 'waiting', 'intake', 'settling', 'leaving'], hold: () => tasks.pause(), release: () => tasks.resume() }],
    busy: () => tasks.inFlight(),
    flush: () => tasks.flush(),
    close: () => tasks.close(),
  }),
  compactions: (compactions: SessionCompactions) => ({
    // Not for the storage: only the owner starts one, which is refused then, and holding would throw away one that is
    // reading or summarizing. It is waited for instead, and refused as it creates its session if storage is still held.
    holds: [
      { for: ['intake'], hold: () => compactions.hold(), release: () => compactions.release() },
      { for: ['leaving'], hold: () => compactions.pause(), release: () => compactions.resume() },
    ],
    busy: exit => exit === 'forced' ? compactions.creating() : compactions.inFlight(),
    flush: () => compactions.flush(),
    close: () => compactions.close(),
  }),
  permissions: (permissions: PermissionService) => ({
    // Not for the intake: turns still wrapping up may ask, and the owner may answer, until the worker leaves.
    holds: [
      { for: ['storage', 'leaving'], hold: reason => reason === 'storage' ? permissions.pauseForStorage() : permissions.pause(), release: () => permissions.resume() },
      { for: ['overdue'], hold: () => permissions.holdCommands(), release: () => permissions.releaseCommands() },
    ],
    flush: () => permissions.flush(),
    close: () => { permissions.close(); return permissions.flush(); },
  }),
  runner: (runner: PermissionRunner) => ({
    // An approved command that waits is saved as waiting, and the next worker starts it.
    holds: [
      { for: ['storage'], hold: () => runner.holdStorage(), release: () => runner.releaseStorage() },
      { for: ['overdue'], hold: () => runner.holdCommands(), release: () => runner.releaseCommands() },
    ],
    busy: exit => exit === 'storage' ? runner.active() : runner.inFlight(),
    close: () => runner.flush(),
  }),
  reviewer: (reviewer: PermissionReviewer) => ({
    // A review writes receipts, so none starts before every startup gate has passed. The worker leaves only after the
    // one under way; held storage does not wait for it, as it may take minutes.
    holds: [{ for: ['startup', 'storage', 'intake', 'settling', 'leaving'], hold: reason => { reviewer.hold(); return reason === 'leaving' ? reviewer.flush() : undefined; }, release: () => reviewer.release() }],
    busy: () => reviewer.inFlight(),
    close: () => { reviewer.close(); return reviewer.flush(); },
  }),
  worktrees: (worktrees: WorktreeJanitor) => ({
    // A pass that was paused does not count as busy, and ends within seconds.
    holds: [{ for: ['storage', 'intake', 'settling', 'leaving'], hold: reason => { worktrees.pause(); return reason === 'settling' ? worktrees.flush() : undefined; }, release: () => worktrees.resume() }],
    busy: () => worktrees.inFlight(),
    flush: () => worktrees.flush(),
    close: () => { worktrees.close(); return worktrees.flush(); },
  }),
  triggers: (triggers: TriggerService) => ({
    holds: [
      { for: ['storage', 'intake'], hold: () => triggers.hold(), release: () => triggers.release() },
      { for: ['leaving'], hold: () => triggers.pause(), release: () => triggers.resume() },
    ],
    busy: () => triggers.inFlight(),
    flush: () => triggers.flush(),
    close: () => { triggers.close(); return triggers.settle(); },
  }),
  secrets: (secrets: SecretRuntime) => ({
    // Running turns go on using their keys; each use asks for the storage itself (`requireEffects`).
    holds: [
      { for: ['overdue'], hold: () => secrets.holdCommands(), release: () => secrets.releaseCommands() },
      { for: ['leaving'], hold: () => secrets.pause(), release: () => secrets.resume() },
    ],
    busy: () => secrets.inFlight(),
    flush: () => secrets.flush(),
    close: () => secrets.close(),
  }),
  tools: (tools: ToolUpdates) => ({
    // Updates of the CLIs write nothing to the storage, and wait for a moment without turns by themselves.
    holds: [{ for: ['settling', 'leaving'], hold: () => tools.pause(), release: () => tools.resume() }],
    busy: () => tools.busy(),
    close: () => tools.stop(),
  }),
  /** Results of permission runs told to their conversations. */
  notices: (notices: { pause(): void; resume(): void; inFlight(): boolean; close(): void }) => ({
    holds: [{ for: ['storage', 'leaving'], hold: () => notices.pause(), release: () => notices.resume() }],
    busy: () => notices.inFlight(),
    close: () => notices.close(),
  }),
  temporary: (temporary: TemporaryCollector) => ({
    holds: [{ for: ['storage', 'settling', 'leaving'], hold: () => temporary.quiesce(), release: () => temporary.resume() }],
    // Waited for before the turns pause for the handover, not while they do.
    busy: () => temporary.inFlight(),
    close: () => temporary.close(),
  }),
  retention: (retention: RetentionService) => ({
    holds: [{ for: ['storage', 'settling', 'leaving'], hold: () => retention.quiesce(), release: () => retention.resume() }],
    busy: () => retention.inFlight(),
    close: () => retention.stop(),
  }),
  receipts: (receipts: ReceiptCleanup) => ({
    // Each batch asks for the storage itself.
    holds: [{ for: ['settling', 'leaving'], hold: () => receipts.hold(), release: () => receipts.release() }],
    close: () => receipts.stop(),
  }),
} satisfies Record<string, (part: never) => WorkerService>;

export type ServiceName = keyof typeof SERVICES;
export const SERVICE_NAMES = Object.keys(SERVICES) as ServiceName[];

/** The services of one worker, added as it starts them, and held, saved and closed together. */
export class WorkerServices {
  private readonly parts = new Map<ServiceName, WorkerService>();
  private readonly reasons = new Set<HoldReason>(['startup']);
  /** Held, whatever for; each is released when none of its reasons is left. */
  private readonly shut = new Set<Hold>();

  /** A service added while something holds its kind is held at once. */
  add<Name extends ServiceName>(name: Name, part: Parameters<(typeof SERVICES)[Name]>[0]): void {
    const service: WorkerService = (SERVICES[name] as (part: unknown) => WorkerService)(part);
    this.parts.set(name, service);
    for (const reason of this.reasons) void this.shutFor(reason, [[name, service]]);
  }

  /** At once, nothing it concerns starts any more. Settles when what was under way in them has ended; never rejects. */
  hold(reason: HoldReason): Promise<void> {
    this.reasons.add(reason);
    return this.shutFor(reason, this.all());
  }

  /**
   * The worker is about to leave: each is held and waited for in turn. A failure is the caller's, which stays in service
   * with `release('leaving')`.
   */
  async pause(): Promise<void> {
    this.reasons.add('leaving');
    for (const [, service] of this.all().reverse()) for (const hold of service.holds ?? []) if (hold.for.includes('leaving')) {
      this.shut.add(hold);
      await hold.hold('leaving');
    }
  }

  /** Starts again what nothing else holds; with storage held nothing starts, and what was let go meanwhile starts with it. */
  release(reason: HoldReason): void {
    this.reasons.delete(reason);
    if (this.reasons.has('storage')) return;
    for (const [name, service] of this.all()) for (const hold of service.holds ?? []) {
      if (!this.shut.has(hold) || hold.for.some(other => this.reasons.has(other))) continue;
      this.shut.delete(hold);
      // One that could not start is still held: the next release, such as the one of the owner's storage retry, tries it again.
      void (async () => hold.release())().catch(error => { this.shut.add(hold); console.error(`Worker service ${name} did not start again:`, error); });
    }
  }

  busy(exit: Exit): boolean { return this.all().some(([, service]) => service.busy?.(exit)); }

  async flush(): Promise<void> { await Promise.all(this.all().map(([, service]) => service.flush?.())); }

  async close(): Promise<void> { for (const [, service] of this.all().reverse()) await service.close?.(); }

  private async shutFor(reason: HoldReason, services: readonly (readonly [ServiceName, WorkerService])[]): Promise<void> {
    await Promise.all(services.flatMap(([name, service]) => (service.holds ?? []).filter(hold => hold.for.includes(reason)).map(async hold => {
      this.shut.add(hold);
      // A hold that ends in an error has ended all the same: it is reported, and never keeps the storage from its retry.
      try { await hold.hold(reason); } catch (error) { console.error(`Worker service ${name} ended its work with an error while it was held:`, error); }
    })));
  }

  private all(): [ServiceName, WorkerService][] {
    return SERVICE_NAMES.flatMap(name => { const service = this.parts.get(name); return service ? [[name, service] as [ServiceName, WorkerService]] : []; });
  }
}

/** What the worker's host asks of the services as it leaves, when it stays after all, and when it closes because nothing needs it. */
export function leaving({ services, sessions, runs, autoPrompts, stopTimers, show }: {
  services: WorkerServices; sessions: Pick<SessionService, 'quiesce' | 'stop'>; runs: Pick<RunManager, 'close'>; autoPrompts: Pick<AutoPromptManager, 'close'>;
  stopTimers(): void;
  /** Shows pages the sessions again, which `settle` stopped following. */
  show(): void;
}): Required<Pick<RunnerHostOptions, 'settle' | 'quiesce' | 'resume' | 'onIdle'>> {
  return {
    // A scan of the sessions takes seconds. Once it has ended and is saved, nothing is proved, or written, any more.
    settle: async () => { await Promise.all([services.hold('settling'), sessions.quiesce()]); },
    quiesce: async () => { await services.pause(); await services.flush(); },
    resume: () => { show(); services.release('settling'); services.release('leaving'); },
    // Paused first, as for a handoff, so nothing is under way in a service as it closes and saves what it has left.
    onIdle: async () => {
      await services.pause();
      stopTimers();
      await services.close();
      // best-effort: proofs of agent-launched runs that cannot be saved never keep an idle worker from ending.
      await sessions.quiesce().catch(() => {});
      sessions.stop();
      await autoPrompts.close();
      await runs.close();
    },
  };
}
