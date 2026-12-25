import type { Provider, Run, RunApprovalResponse, Session } from '../../shared/types.js';
import type { AttachmentStore, StoredAttachment } from '../stores/attachments.js';
import type { OpenPipe, PipeReader, SpawnProcess } from '../turns/pipe.js';
import type { ClaudeTasks } from './claude-tasks.js';
import type { LimitPassed } from './claude-turn-state.js';
import type { CodexBridgeOptions, CodexBridgeRun } from './codex-bridge.js';
import type { CodexStdioOptions, CodexStdioResult, CodexStdioRun } from './codex-stdio.js';
import type { LimitStop } from './limit-resume.js';
import type { RunTools } from './session-mcp.js';
import type { CreatedSessionRegistry } from './session-registry.js';
import type { checkClaudeSubscription } from './subscription.js';
import type { LaunchMarks } from './turn-env.js';
import type { TurnNotes } from './turn-notes.js';
import type { Wakeup } from './wakeup.js';

/** What is inserted into a running turn. */
export interface Insert {
  id: string;
  prompt: string;
  attachments?: readonly StoredAttachment[];
  /** Tower's own private words, not a message anyone waits to have answered. */
  notice?: boolean;
  /** Claude moves its foreground work aside, so it takes this at once (see ClaudeControl.steer). */
  background?: boolean;
}

/**
 * One live turn, whoever runs it. Where the providers differ it says so here, so the rest of the runner asks this and
 * not which one it is. Its module makes it; the queue registers it, and only `exited` takes it out again.
 */
export interface LiveTurn {
  readonly provider: 'claude' | 'codex' | 'codex-app';
  readonly sessionId: string;
  /**
   * Whether the provider says itself that an insert arrived and that a stop took effect: both are then waited for, and a
   * stop it does not confirm in time ends the run with that error and rejects. Claude takes an insert at its next step,
   * which can be minutes away, and Tower ends its process whatever it answers.
   */
  readonly confirms: boolean;
  /** Whether it takes an insert now. */
  canSteer(): boolean;
  steer(insert: Insert): Promise<void>;
  /** Answers what the turn asked the owner; the Codex app asks its own user. */
  answer?(id: string, response: RunApprovalResponse): Promise<void>;
  canApproveDenied?(id: string): boolean;
  approveDenied?(id: string): Promise<void>;
  stop(): Promise<void>;
  /** Tower shuts down: stopped, and gone. Rejects when the stop was not confirmed. */
  end(): Promise<void>;

  // A Claude Code process, which can outlive the run it was started for.
  /** What runs in its background, for the owner's page. */
  tasks?: ClaudeTasks;
  /** It was told to stop and takes a moment to go. */
  stopping?(): boolean;
  /** Lets it close its input if nothing is left to send. */
  finishInput?(): void;
  /** Whether its run's turn is over while the owner is still asked something (see claude-turn-state.ts). */
  awaitsAnswer?(): boolean;
  /** Whether `adopt` would take a run now. */
  canAdopt?(): boolean;
  /**
   * Makes `run` the process's run and sends it as a turn of its own, if no turn is under way in it (see ClaudeTurn);
   * the promise settles when Claude takes it. Undefined when the process cannot take it now.
   */
  adopt?(run: Run, attachments: readonly StoredAttachment[]): Promise<void> | undefined;
  /** An adopted run's message did not reach Claude: the process serves none again, the run before it was its last. */
  disown?(run: Run): boolean;

  // A turn that need not end with this worker.
  /**
   * Whether it goes on when this worker ends, and the next one goes on with it: its process is one of the turn host's, from
   * when that is asked for (see HostedTurns), or the Codex app has it (see AppTurns).
   */
  outlives?(): boolean;
  /**
   * Whether another worker can go on with the turn. One of the host's: its request is on its way, or there; before that its
   * run is started again there (see JournaledTurn). One the Codex app has: no stop or insert waits here for the app's answer.
   */
  readonly prompted?: boolean;
  /** Once this has settled, the turn changes nothing any more, here or for its process, until `resume`. */
  pause?(): Promise<void>;
  resume?(): void;
}

/** A turn that was made from its journal (see `foldTurn`): it lives, for the runs it has copies of, once it goes on. */
export interface RestoredTurn extends LiveTurn, Pick<PipeReader, 'take'> {
  /** The runs its process has served, the last one last. */
  readonly runIds: readonly string[];
  /** Whether the provider takes each message that went into the turn, by its run. */
  readonly deliveries: ReadonlyMap<string, Promise<unknown>>;
  /** From here it lives again, with its process's pipe. `config`: where its private configuration is, if its provider has one. */
  goOn(host: TurnHost, open: OpenPipe, runs: (id: string) => Run | undefined, config?: string): void;
}

/** Where a turn's process runs, decided before its tools are composed: they may have to be reached somewhere else there. */
export interface TurnPlace { open: OpenPipe; toolPort?: number }

/** What a turn module may read of the runner's options. */
export interface TurnOptions {
  env?: NodeJS.ProcessEnv;
  /** The launch shims put first in every turn's PATH (see turn-env.ts). */
  launchMarks?: LaunchMarks;
  /** How a turn's process is started and used where no turn host has it (see directPipe). */
  openPipe?: OpenPipe;
  spawnProcess?: SpawnProcess;
  /** How the master's Claude sign-in is checked before its turn (tests replace it). */
  checkClaudeSubscription?: typeof checkClaudeSubscription;
  /** Settings for every Claude Code turn Tower starts: the owner's allow rules for its folder. */
  claudeSettings?: (cwd: string, sessionId: string) => string | undefined;
  openCodexBridge?: (options: Omit<CodexBridgeOptions, 'codexHome'>) => Promise<CodexBridgeRun | undefined>;
  openCodexStdio?: (options: CodexStdioOptions) => Promise<CodexStdioRun>;
  /** How long Claude may take to pick up a finished background task on its own before Tower hands it the notice. */
  backgroundFollowUpMs?: number;
  /** How long a turn that has answered stays open for background work still running before its input is closed. */
  backgroundWaitMaxMs?: number;
  /** How long a Claude turn that has answered waits for task bookends in later output before its input is closed (250 ms). */
  claudeFinishRecheckMs?: number;
}

/**
 * What the turn modules (Claude, Codex, Codex app) use of the run manager. They own their provider's protocol and what
 * they prepared; the last look before a provider starts is the queue's, and every turn's end is decided by `Outcomes`.
 */
export interface TurnHost {
  readonly options: Readonly<TurnOptions>;
  readonly registry: CreatedSessionRegistry;
  readonly attachments: AttachmentStore;
  readonly notes: TurnNotes;
  changed(...runs: Run[]): void;
  touch(run: Run): void;
  append(run: Run, text: string): void;
  notifyOutput(run: Run): void;
  /**
   * Waits until what was reported of the run so far is on disk, through the receipt of a write whose answer was lost;
   * false means it was stopped meanwhile. A provider gets the prompt only after this for the run's start, which is
   * `running` or, for the open Codex app, `handedToApp`: a run saved as plain `queued` may be started again by a later
   * worker (see restoreRuns). Also used for a new conversation's identity, and for where a request to the app is to be
   * looked for (`Run.app`).
   */
  runSaved(run: Run): Promise<boolean>;
  stopping(): boolean;
  updating(): boolean;
  /** Whether this run may take the goal's next turn, or should end at this turn so something else can go first. */
  goalMayContinue(run: Run): boolean;
  /** The launch gate's look and a permission continuation's check, taken again (may supersede the run). */
  prepareLaunch(run: Run): Promise<void>;
  refusedAtLaunch(run: Run): boolean;
  /** The only way a turn reports its end (see TurnExit). */
  exited(exit: TurnExit): void;
  /**
   * A Claude run ended at its answer while its process stays for background work no run waits for (`error` when it
   * stopped waiting at the limit, `limit` when the usage limit ended its turn). The process's own end is still reported
   * through `exited`, for the last run it served.
   */
  answered(run: Run, error?: string, limit?: LimitStop): void;
  /** Where the run's process is to run. `longestLine`: if its provider writes longer ones than Claude's. */
  placeFor(run: Run, longestLine?: number): Promise<TurnPlace>;
  runTools(run: Run, session: Session, toolPort?: number): RunTools;
  executable(provider: Provider): Promise<string | undefined>;
  getSession(id: string): Session | undefined;
  /** Whether someone else may be writing in the conversation now (see LiveTurns). */
  writtenElsewhere(session: Session | undefined): boolean;
  masterSession(session: Session): boolean;
}

/**
 * A turn prepared to start. Preparing awaits (files, tools, adapters); the queue then looks once more, registers what
 * `open` gives and calls `start` in one synchronous step, so nothing can land between its last look and the start.
 */
export type Prepared =
  /** An intermediate check refused; the module already cleaned up. */
  | { kind: 'refused' }
  /** A Codex app cannot take this turn (no app, or tools or instructions it must have); nothing to clean up. */
  | { kind: 'unsupported' }
  /**
   * `dispose` frees what was prepared when `open` throws or the last look refuses. `start` may answer when it settles; what
   * goes wrong from there is told by the turn's end.
   */
  | { kind: 'ready'; open(): LiveTurn; start(): void | Promise<void>; dispose(): void | Promise<void> };

/** How a Claude process ended, from which the run's outcome is decided. */
export interface ClaudeExitSummary {
  code: number | null; signal: NodeJS.Signals | null; streamError?: string; stderr: string;
  sawCompletion: boolean; sawSessionId: boolean; waitTimedOut?: LimitPassed; inputClosedByTower: boolean;
  /** Background work still running or unread, and a notice Tower handed over that Claude has not taken. */
  outstanding: number; noticePending: boolean; runningTasks: number; unreadTasks: number;
  pendingApproval: boolean; pendingSteer: boolean;
  /** A wakeup the turn scheduled. */
  wakeup?: Wakeup;
  /** The usage limit ended the turn. */
  limit?: LimitStop;
}

export type TurnExit =
  | { kind: 'claude'; run: Run; summary: ClaudeExitSummary }
  /** Its process was never there, or never got the run's request: the run may start again. */
  | { kind: 'unstarted'; run: Run }
  /** Tower's own Codex or the open app's. `settled`: the provider is known to be done with the run. */
  | { kind: 'codex'; run: Run; result: CodexStdioResult; started: boolean; settled: boolean }
  /** That the Codex app is to get its request could not be saved, so the request did not go out. */
  | { kind: 'not started'; run: Run; error: unknown };
