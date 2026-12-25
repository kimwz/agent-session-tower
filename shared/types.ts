import type { AutoUpdateStatus, RemoteNode } from './link.js';
import type { RepositoryStatus } from './repositories.js';
import type { TriggerOverview } from './triggers.js';
import type { SessionScope, SessionSummary } from './session-scope.js';
export type Provider = 'claude' | 'codex';
/** Who reviews Codex approval requests. Absent keeps Codex's own configured reviewer. */
export type CodexApprovalsReviewer = 'user' | 'auto_review';
export type SessionStatus = 'working' | 'idle' | 'completed' | 'error';
/** How a conversation's last turn left things for the owner. `progress`: the agent said it carries on by itself. */
export type SessionOutcome = 'done' | 'needsOwner' | 'blocked' | 'progress';
export interface Session {
  id: string;
  /** Set only in a controller's page, for an item of a joined computer: that computer's id. Servers never send it. */
  node?: string;
  nativeId: string;
  provider: Provider;
  title: string;
  customTitle?: string;
  closed?: boolean;
  /**
   * Handed to retention to leave for cold storage once its work is over (a completed todo's sessions). Its work goes on;
   * pages only list it with the closed sessions (`putAway`), and reopening it takes the request back.
   */
  archiveRequested?: true;
  creationPending?: boolean;
  /** Stable starting project directory, not the agent shell's latest directory. */
  cwd: string;
  project: string;
  parentId?: string;
  /** Correlated shell-launched child; native parent metadata remains authoritative. */
  parentLink?: 'exec';
  /**
   * A non-interactive run (`codex exec`, `codex review`) that another agent or script started.
   * It is that agent's work, not a user conversation: it never appears as its own canvas session.
   */
  launchedByAgent?: boolean;
  /**
   * The master agent's own conversation (or one of its subagents): run in the master's folder and used only through the
   * master's chat and voice, so it is never listed as a session, counted, or shown on the canvas.
   */
  master?: boolean;
  /** Created by a trigger. Like agent-launched work, it leaves the canvas once its work is done. */
  launchedBy?: { kind: 'trigger'; triggerId: string };
  agentName?: string;
  model?: string;
  /** The reasoning effort the latest answer ran with, as the native record states it (Claude answers, Codex turn context). */
  effort?: string;
  contextUsage?: SessionContextUsage;
  status: SessionStatus;
  statusReason: string;
  /**
   * A terminal session that waits on its owner, since when (first seen; the same for as long as it waits). Its status stays
   * `working`: the turn goes on once they answer there. A turn Tower runs has approval cards and questions instead.
   */
  waiting?: { for: 'approval' | 'answer'; since: string };
  createdAt: string;
  updatedAt: string;
  lastRequestAt?: string;
  lastCompletedAt?: string;
  lastMessage: string;
  messageCount: number;
  /** Snapshot change marker calculated before provider output is omitted. */
  readRevision?: string;
  isSubagent: boolean;
  resumable: boolean;
  activeProcess?: boolean;
  filePath?: string;
  /** When a continuation the agent scheduled for itself resumes this conversation. */
  scheduledAt?: string;
  /** A fast judgment of how its last turn ended; only while it is not working and that turn is still its last. */
  outcome?: SessionOutcome;
  /** What the conversation worked on, task by task, oldest first; summarized after its turns (server/sessions/tasks.ts). */
  tasks?: SessionTask[];
  /**
   * Only in a page's scoped view (shared/session-scope.ts), on a family root whose other members are not sent:
   * one of them is working or has a turn running or queued.
   */
  familyActive?: boolean;
}
/**
 * The owner's request to compact a conversation: its whole history is summarized and a new session of the same provider,
 * model and effort carries the work on. The original is never changed.
 */
export interface SessionCompaction {
  id: string;
  sessionId: string;
  state: 'reading' | 'summarizing' | 'creating' | 'done' | 'failed' | 'cancelled';
  createdAt: string;
  updatedAt: string;
  /** While summarizing: model calls finished of those planned. */
  progress?: { done: number; total: number };
  /** The new conversation, once created. */
  newSessionId?: string;
  error?: string;
  /** What the new session runs with, and where each value came from. */
  continuation?: { provider: Provider; model?: string; effort?: string; modelSource: ContinuationSource; effortSource: ContinuationSource };
  /** The compaction model that read the conversation. */
  compactor?: { provider: Provider; model?: string; effort?: string };
}
/** `observed`: the native record of the latest answer; `lastRun`: Tower's latest turn request; `default`: the CLI's own. */
export type ContinuationSource = 'observed' | 'lastRun' | 'default';
/** A feature-level unit of work in a conversation and the stage it reached. The current one is the latest updated. */
export interface SessionTask { id: string; title: string; stage: string; startedAt: string; updatedAt: string }
export interface SessionContextUsage {
  usedTokens: number;
  contextWindow?: number;
  usedPercent?: number;
  updatedAt?: string;
  capacitySource?: 'model-default';
}
export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'tool' | 'system';
  text: string;
  timestamp: string;
  images?: { source: string; name: string; url: string }[];
  toolName?: string;
  /** For a tool call and its result: the id they share (Codex gives them different ids of their own). */
  callId?: string;
  isError?: boolean;
  /** Claude's narration: the server's summary of what the agent said between tool calls (server/sessions/claude-narration.ts). */
  summary?: true;
  /** What the message asks while the agent goes on working (shared/questions.ts); `text` says the same in words. */
  questions?: AgentQuestion[];
}
/** `options` is absent when the answer is free text. */
export interface AgentQuestion { title: string; options?: string[] }
export interface SessionDetail {
  session: Session;
  messages: ChatMessage[];
  hasMore: boolean;
  nextBefore?: number;
  /** Where the page after this one starts, on a page read onward from a place in the conversation; absent at its end. */
  nextAfter?: number;
  /** Your last message before this page, which the page's first messages answer; only when there is earlier history. */
  previousUser?: ChatMessage;
  /** Records on this page that could not be read (too large or malformed) and are left out. */
  skipped?: number;
  /** Worktrees this conversation made that Tower removed, or kept and why, after its work was over. */
  worktrees?: WorktreeCleanup[];
}
/** Why Tower kept a worktree a finished conversation made. */
export type WorktreeKeptReason = 'openSession' | 'reserved' | 'process' | 'processesUnknown' | 'locked' | 'nested' | 'ignoredWork' | 'changes' | 'unpushed' | 'unpublished' | 'failed';
export interface WorktreeCleanup {
  path: string;
  state: 'removed' | 'kept';
  reason?: WorktreeKeptReason;
  /** The open session using it, the branch with unpushed commits, the number of changes, or git's message. */
  detail?: string;
  /** Where the files git ignored in it (notes, review records, local settings) were moved before it was removed. */
  archive?: string;
  at: string;
}
export interface ProviderHealth {
  provider: Provider;
  available: boolean;
  executable?: string;
  sessionCount: number;
  error?: string;
  usage?: ProviderUsage;
  /** The signed-in account, for this computer's own screen only: never sent to a remote controller. */
  account?: ProviderAccount;
  /** When the stored Claude sign-in ends and must be made again (not its access token, which renews itself); Codex states none. */
  loginEndsAt?: string;
  models?: ModelOption[];
  defaultModel?: string;
  /** Effort levels for models outside the catalog, such as a session's observed full model ID. */
  efforts?: EffortOption[];
  /** The native configuration's effort, used whenever a request does not choose one. */
  defaultEffort?: string;
}
export interface ProviderAccount {
  /** Masked on the server (`ka***@example.com`); the full address never leaves it. */
  email?: string;
  /** The native plan id, such as `max` or `plus`; `api_key` for a Codex API key sign-in. */
  plan?: string;
}
/**
 * A Claude account saved on this computer for switching, as the owner's own page sees it (never in the snapshot): the full
 * email, so similar addresses stay apart. `active` is the account Claude Code signs in with now.
 */
export interface ClaudeAccountSummary {
  id: string;
  email: string;
  displayName?: string;
  organizationName?: string;
  plan?: string;
  addedAt: string;
  active: boolean;
  /** The last quota reading; `stale` with `reason` when the newest attempt failed. */
  usage?: { windows: UsageWindow[]; updatedAt: string };
  stale?: boolean;
  reason?: string;
  /** The saved sign-in was refused: only a new sign-in brings it back. */
  problem?: 'sign_in_again';
}
/** Adding an account: Tower's `claude auth login`, waiting for the code its sign-in page shows. */
export interface ClaudeLoginStatus {
  id: string;
  state: 'starting' | 'waiting_code' | 'verifying' | 'done' | 'failed';
  url?: string;
  error?: string;
  account?: ClaudeAccountSummary;
}
/** `reason`: why this Tower does not manage Claude accounts, when `available` is false. */
export interface ClaudeAccountsAnswer { available: boolean; accounts: ClaudeAccountSummary[]; login?: ClaudeLoginStatus; reason?: string }
export interface UsageWindow {
  id: string;
  usedPercent: number;
  windowMinutes?: number;
  resetsAt?: string;
}
export interface ProviderUsage {
  status: 'loading' | 'available' | 'unavailable' | 'error';
  windows: UsageWindow[];
  updatedAt?: string;
  reason?: string;
  stale?: boolean;
}
export interface ModelOption {
  id: string;
  label: string;
  description?: string;
  /** Reasoning effort levels the model accepts. An empty list means the model has no effort control. */
  efforts?: EffortOption[];
  defaultEffort?: string;
}
export interface EffortOption {
  id: string;
  description?: string;
}
/**
 * Who started a run. Tower decides tools, owner-chat approval and steering from this record,
 * never from request fields. Records written before origins existed have none.
 */
export interface RunOrigin {
  kind: 'owner' | 'agent' | 'trigger' | 'slack' | 'unknown';
  workflowId?: string;
  triggerId?: string;
  eventId?: string;
  /** For an agent origin: the owner run whose tool call started this work. */
  runId?: string;
  /**
   * Set when the work came from a paired controller over a remote link, or from an agent that such work
   * started. Remote work never selects a folder this machine excludes from remote sharing.
   */
  controllerId?: string;
}
/**
 * Who wrote a request the owner's authority sent, when it was not the owner on a page: `master` is the master agent.
 * Set only by the entry point that authenticated the caller, and for display only: nothing is granted or refused by it.
 */
export type RunSender = 'master';
/**
 * Set by the worker only on a message one master sent into another master's conversation: the sending master, the main
 * master or a todo's issue master (server/runs/origin.ts `parseRunSenderMaster`). Never the owner's word.
 */
export type RunSenderMaster = 'main' | `todo:${string}`;
/** Authenticated caller links for reporting, independent of the authority in RunOrigin. */
export interface RunDelegation {
  parentRunId: string; rootRunId: string;
  /**
   * Found when the turn was admitted: whether a public agent is among the turns that started it (absent: not every one
   * was known, or an earlier version's record). Secret use judges calling turns that have left history by it.
   */
  publicChain?: boolean;
}
/**
 * The controlling Tower's todo that work was handed over for: its agent reads that todo and comments on it
 * (server/todo/host-tools.ts). `assignment` is what that Tower saved before it sent the work, and all it goes by; `todo`
 * only tells work for one todo from work for another here. `runId`: the run it was given to, on one that carries that on.
 */
export interface RunHostTodo { assignment: string; todo: string; runId?: string }
export interface Run {
  id: string;
  sessionId: string;
  /** Set only in a controller's page, for an item of a joined computer: that computer's id. Servers never send it. */
  node?: string;
  origin?: RunOrigin;
  delegation?: RunDelegation;
  hostTodo?: RunHostTodo;
  sender?: RunSender;
  senderMaster?: RunSenderMaster;
  /** Authenticated internal heartbeat admission, never selectable in a public message body. */
  heartbeat?: import('./master.js').HeartbeatAdmission;
  /** Original admitted heartbeat run; retained only through managed continuations. */
  heartbeatRootRunId?: string;
  /**
   * Trigger work set to approve automatically. Tower's own turns always run in the provider's automatic approval
   * mode; this marks the automated work that does too.
   */
  unattended?: boolean;
  /** For a turn the owner started: whether Tower's tools reached it, and if not, why. */
  towerTools?: 'attached' | 'desktop-app' | 'external-input' | 'not-owner-session' | 'remote';
  prompt: string;
  /**
   * What Tower tells the agent for this turn beside the request: policy, receipts, hints. The provider receives it as
   * system or developer instructions, so the conversation shows only the request. The worker keeps it; pages never
   * receive it. A turn whose instructions are `required` never goes ahead without them.
   */
  instructions?: RunInstructions;
  status: 'queued' | 'running' | 'completed' | 'error' | 'cancelled';
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  output: string;
  error?: string;
  attachments?: Attachment[];
  model?: string;
  effort?: string;
  /** The reviewer a trigger or Slack thread started with. Tower's own turns always use the automatic one. */
  codexApprovalsReviewer?: CodexApprovalsReviewer;
  autoPromptId?: string;
  /**
   * The page's own request this run was made for: its ID, a fingerprint of what it asked, and whether that may have
   * reached the provider (server/runs/own-requests.ts). The worker keeps it; pages never receive it.
   */
  request?: { id: string; content: string; handed?: true };
  contextUsage?: SessionContextUsage & { model: string; updatedAt: string };
  approvals?: RunApproval[];
  /** Actions refused in this run without the owner being asked, oldest first; only the latest are kept. */
  denied?: RunDenial[];
  canSteer?: boolean;
  /** Why a queued instruction cannot go into the turn running in its session now. Live, like `canSteer`. */
  steerBlocked?: SteerBlock;
  /** The owner's own waiting message, which they may take back into the composer now (`runs.takeBack`). Live, like `canSteer`. */
  editable?: true;
  steering?: { targetRunId: string; state: 'sending' | 'delivered' | 'uncertain'; requestedAt: string; deliveredAt?: string };
  /**
   * A continuation the agent scheduled for itself (Claude's ScheduleWakeup) in the turn `afterRunId`. The native
   * wakeup lives only inside the provider process, which ends with Tower's turn, so Tower keeps the run queued
   * until `at` and then resumes the conversation with the agent's own prompt. Background recovery uses the same
   * queue; its persisted attempt count limits retries after unexpected provider exits.
   */
  /** Tower's own request that a running turn wrap up for a forced worker update; not work of its own. */
  updateWrapUp?: true;
  /** A decision notice belongs only to the named live turn; it never launches a provider. */
  permissionNotice?: { targetRunId: string };
  /** Durable decision receipts, including cancelled and consumed continuations. */
  permissionRequestIds?: string[];
  /** A withdrawn request may be reopened and decided again; a new decision is not a delivery retry. */
  permissionDecisionRevisions?: Record<string, string>;
  /** Earliest request represented by this continuation; native replacement checks begin before approval. */
  permissionRequestedAt?: string;
  /** Durable evidence of an explicit owner stop, distinct from provider/update cancellation. */
  ownerStopped?: true;
  /** The owner took it back to change it, with this `cancelled`: its words are in a composer, and its request is answered. */
  takenBack?: true;
  /**
   * The process in the turn host that serves the run, or served it last (see server/runs/hosted-turns.ts); `ended` once
   * its end was told. Kept in the run's record only, never shown.
   */
  turn?: { id: string; pid: number; started?: string; ended?: true };
  /** Given to the open Codex app, which may run it from then on while it is still queued here. */
  handedToApp?: true;
  /**
   * What a worker needs to go on with a request it did not give to the Codex app itself (see server/runs/app-turns.ts):
   * the conversation's last turn before it (null: there was none), noted right before it goes out, then its place in the
   * app's queue and its turn, as they are known. Without `after` it surely never went out. `unreviewed`: the app did not
   * take the automatic reviewer. Kept in the run's record only, never shown.
   */
  app?: { after?: string | null; queueId?: string; turnId?: string; unreviewed?: true };
  scheduled?: { at: string; afterRunId: string; backgroundRecoveryAttempt?: number;
    /**
     * Tower's own continuation for a turn a forced worker update ended, a permission waited for, or the provider's usage
     * limit ended (`limit`: it starts once the limit resets); watchers of `afterRunId` follow it.
     */
    resume?: 'update' | 'permission' | 'limit';
    /** `limit` only: how many turns in a row, up to this one, the limit ended before they got anywhere. */
    limits?: number };
  /**
   * A running turn: it has answered, but background work it waits for (a background agent; a command or monitor too
   * when others read its result) still runs inside the provider process, and the turn stays open so the agent can
   * pick up the results. A finished run: it ended at its answer and its process is kept for background work no run
   * waits for any more (a server, or work past the wait limit), until that ends. `since` is when this began and `tasks`
   * how many are still running (0 while Claude is about to take a finished one). `work`, set on a finished run only,
   * counts those that are not a service (agents, builds, renders): while any is left the conversation shows as working.
   * Records of a running turn and from before 1.188 have none.
   */
  backgroundWait?: { since: string; tasks: number; work?: number };
  /**
   * What runs in the background of the Claude process that serves this run, or served it last and is kept, oldest first
   * (`runs.stopTask`, `runs.taskOutput`). Live, like `canSteer`: read from the process, never saved.
   */
  backgroundTasks?: BackgroundTask[];
  /** How many more there are than `backgroundTasks` lists. */
  moreBackgroundTasks?: number;
  /**
   * The master's turns only: what it writes, text block by text block as it streams, so its words can be read aloud
   * while they are written. Unlike `output`, it holds no tool notes and is never cut at its start.
   */
  replies?: RunReply[];
  /** Replies were dropped or cut to stay small: they no longer hold every word of the turn. */
  repliesTrimmed?: true;
  /** The latest questions the turn asked while it went on, by the ID of the message the history records them in. */
  asked?: AskedQuestions[];
}
/**
 * What Claude runs in the background: `other` is what Claude Code has besides commands, monitors and agents. Only a
 * command and a monitor have a log, and an agent's `id` is also its own conversation's `nativeId`.
 */
export interface BackgroundTask { id: string; label: string; kind: 'command' | 'monitor' | 'agent' | 'other'; startedAt: string }
/** The end of what a command or monitor wrote so far; `truncated` when it wrote more. */
export interface TaskOutput { output: string; truncated: boolean }
export interface AskedQuestions { id: string; askedAt: string; questions: AgentQuestion[] }
/**
 * One text block the agent wrote, in order. `id` is the message's id and the block's place in it (`message:block`), so
 * blocks of one message share the part before the colon. Its text only grows; `done` once the block is complete, `cut`
 * when it grew too long to keep more.
 */
export interface RunReply {
  id: string; text: string; done?: true; cut?: true;
  /** First nonempty text observed by the host, in epoch milliseconds; not provider creation time. */
  firstAt?: number;
  /** Completion observed by the host, in epoch milliseconds; absent until the block is complete. */
  completedAt?: number;
}
/**
 * `instructions`: it carries instructions Tower must not drop; `model`/`effort`: it asks for another one than the
 * running turn; `origin`: the running turn was started elsewhere (a trigger, Slack, another computer); `delegation`: the
 * same origin, but it or the running turn is work another turn handed over (`Run.delegation`) and the other is not, or comes
 * from another calling turn, or this one is for a todo of a controlling Tower that the running turn is not for; `starting`:
 * the running turn cannot take input right now (it is starting or ending, or a Codex turn is taking another insert).
 * Clients of an earlier version read an unknown reason as `starting`.
 */
export type SteerBlock = 'instructions' | 'model' | 'effort' | 'origin' | 'delegation' | 'starting';
export interface RunInstructions { text: string; required?: boolean }
export interface RunApproval {
  id: string;
  toolName: string;
  input: Record<string, unknown>;
  description?: string;
  /** Why the provider asks. Absent when it did not say, and from an older worker. */
  reason?: RunApprovalReason;
  scope?: 'turn';
  origin?: { threadId: string; turnId?: string; agentName?: string };
  interaction?:
    | { type: 'questions'; requireAnswers?: boolean; questions: Array<{ id: string; header: string; question: string; isOther: boolean; isSecret: boolean; multiSelect?: boolean; options: Array<{ label: string; description: string }> | null }> }
    | { type: 'mcp-form'; schema: Record<string, unknown>; serverName: string }
    | { type: 'mcp-url'; url: string; serverName: string };
}
/** The provider's own words, which it does not promise in any form: kept short, and shown only as plain text. */
export interface RunApprovalReason { text?: string; type?: string; path?: string }
/** One action a run did not get to do. `tool`, `detail` and `reason` are the provider's words, like `RunApprovalReason`. */
export interface RunDenial {
  /** What the provider calls it: Claude's tool call, Codex's review. */
  id: string;
  tool: string;
  detail?: string;
  /** Where it would have run, when that is not the conversation's own folder (Codex). */
  cwd?: string;
  reason?: string;
  /** Refused by the provider's own rules or reviewer, or by Tower itself. Absent when the source is not known. */
  auto?: true;
  at: string;
  /**
   * `open`: the owner may approve one retry of it now (Codex); live, only while the turn that was refused still runs.
   * `approved`: they did.
   */
  retry?: 'open' | 'approved';
}
export type RunApprovalResponse = 'allow' | 'deny'
  | { answers: Record<string, { answers: string[] }> }
  | { action: 'accept' | 'decline' | 'cancel'; content: Record<string, unknown> | null };
export interface Attachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
}
export interface AttachmentInput {
  name: string;
  mimeType: string;
  data: string;
}
export interface MessageAttachments {
  attachments?: AttachmentInput[];
  attachmentIds?: string[];
  model?: string;
  effort?: string;
}
export interface CreateSessionRequest {
  provider: Provider;
  cwd: string;
  prompt: string;
  title?: string;
  model?: string;
  effort?: string;
  /** Kept for triggers and Slack. Tower's own turns always use Codex's automatic reviewer, whatever a page sends. */
  codexApprovalsReviewer?: CodexApprovalsReviewer;
  attachments?: AttachmentInput[];
  attachmentIds?: string[];
}
export interface AutoPromptRequest {
  /** Defaults for a newly created session only; never changes authority or a resumed session's model. */
  modelRole?: 'master.worker';
  sessionMode?: 'new';
  /** Continue this conversation in `cwd` without asking the router (the owner accepted a suggestion). */
  targetSessionId?: string;
  routingContext?: string;
  model?: string;
  effort?: string;
  requestId: string;
  provider: Provider;
  cwd?: string;
  prompt: string;
  /** Kept for triggers and Slack. Tower's own turns always use Codex's automatic reviewer, whatever a page sends. */
  codexApprovalsReviewer?: CodexApprovalsReviewer;
  attachments?: AttachmentInput[];
  attachmentIds?: string[];
}
/** Only a request naming a model role may omit its provider; admission resolves it before creating a job. */
export type AutoPromptInput = Omit<AutoPromptRequest, 'provider'> & { provider?: Provider };
export type NewSessionInput = Omit<CreateSessionRequest, 'provider'> & { provider?: Provider; modelRole?: 'master.worker' };
export interface AutoPromptDecision {
  action: 'resume' | 'create';
  cwd: string;
  sessionId?: string;
  reason: string;
}
export interface AutoPromptJob {
  /** Role defaults captured on admission, used only when routing creates a new session. */
  newSessionModel?: { model?: string; effort?: string };
  /** Set only in a controller's page, for an item of a joined computer: that computer's id. Servers never send it. */
  node?: string;
  origin?: RunOrigin;
  delegation?: RunDelegation;
  /** Goes to the run it starts. */
  hostTodo?: RunHostTodo;
  sender?: RunSender;
  /** The master whose call submitted it (see MASTER_SENDER_HEADER); its run is marked when it lands in another master's conversation. */
  senderMaster?: RunSenderMaster;
  /** For remote work: the remote-sharing exclusion revision its candidates were filtered with. */
  exclusionRevision?: number;
  unattended?: boolean;
  /** The request carries external content, so it may only start a new session. */
  untrustedInput?: boolean;
  sessionMode?: 'new';
  targetSessionId?: string;
  routingContext?: string;
  model?: string;
  effort?: string;
  id: string;
  provider: Provider;
  cwd?: string;
  prompt: string;
  /** The reviewer a trigger or Slack thread started with. Tower's own turns always use the automatic one. */
  codexApprovalsReviewer?: CodexApprovalsReviewer;
  /** The router's model from the `autoPrompt.router` role when the job was accepted; empty for the CLI default. */
  routerModel: string;
  /** Set when the router runs on another provider than the work. */
  routerProvider?: Provider;
  routerEffort?: string;
  status: 'queued' | 'routing' | 'dispatching' | 'completed' | 'error' | 'cancelled' | 'uncertain';
  stage?: 'directory' | 'session';
  createdAt: string;
  updatedAt: string;
  attachments?: Array<Pick<Attachment, 'name' | 'mimeType' | 'size'>>;
  decision?: AutoPromptDecision;
  sessionId?: string;
  runId?: string;
  error?: string;
  /** Why the router chose no project, in its own words. It may name any project here, so it stays on this computer. */
  routerReason?: string;
}
export interface ProjectGroup {
  cwd: string;
  title: string;
  pinned: boolean;
  hidden?: boolean;
}
export interface ProjectGroupPatch {
  cwd: string;
  title?: string;
  pinned?: boolean;
  hidden?: boolean;
}
/** How busy the computer running a Tower is, measured every few seconds. Numbers only. */
export interface SystemStatus {
  /** Busy share of all cores since the previous sample, 0–100; absent on the first sample. */
  cpu?: number;
  cores: number;
  /** 1, 5 and 15-minute load averages (zero on Windows). */
  load: [number, number, number];
  /** Bytes. */
  memory: { total: number; used: number };
  /** Bytes on the volume that holds Tower's state directory. */
  disk?: { total: number; free: number };
  sampledAt: string;
}
/** The versions of Tower's own processes besides the web server and the worker. */
export interface ComponentVersions {
  terminalHost?: string | null;
  /** The terminal host runs what this Tower needs of it, whatever release it came with; it need not restart. */
  terminalHostCurrent?: boolean;
  master?: string | null;
  /** Holds the processes of Claude turns while workers are replaced; null when none runs. Sizes are in bytes, `memory` its own alone. */
  turnHost?: { version: string; turns: number; memory: number; journals: number } | null;
}

export interface Snapshot {
  storage?: import('./storage.js').WorkerStorageStatus;
  sessions: Session[];
  /** Branch sync state of recently used project folders that are git repositories. */
  repositories?: RepositoryStatus[];
  providers: ProviderHealth[];
  runs: Run[];
  scanning: boolean;
  updatedAt: string;
  hostname: string;
  version: string;
  /** Version of the execution worker that runs requests; 'legacy' for workers too old to report it. */
  runnerVersion?: string;
  /** Tower's other processes on this computer, as last asked: null when one is not running. */
  componentVersions?: ComponentVersions;
  groups?: ProjectGroup[];
  /** Changes with every change to the owner's todos; the Todo page reloads them when it moves. */
  todoRevision?: number;
  autoPrompts?: AutoPromptJob[];
  /** Absent until the execution worker has opened its storage. */
  triggers?: TriggerOverview;
  /** This computer's execution worker compacts conversations (absent while an older one awaits replacement). */
  compaction?: true;
  /** This computer's execution worker searches what conversations say, for the page (absent while an older one awaits replacement). */
  sessionSearch?: true;
  /**
   * This computer's execution worker serves per-secret sharing and the secret settings and session views (absent while
   * an older one awaits replacement; their routes then answer 503 with `code: 'worker-update-pending'`).
   */
  secretSharing?: true;
  /** While the worker runs another build: whether it will hand over by itself. */
  runnerUpdate?: 'automatic' | 'manual';
  /** The owner asked to update now: running turns are wrapping up until `deadline`, then the worker switches. */
  updateDrain?: { startedAt: string; deadline: string; running: number };
  /** How many running turns that worker waits for before it hands over; absent of one that waits for all of them. */
  runnerTurns?: number;
  /** Whether that worker's replacement waits for something, turns or anything else; absent of one that does not say. */
  runnerHeldUp?: boolean;
  /** The attached worker can switch on request ("update now"). */
  runnerForceUpdate?: boolean;
  /** Names of the other Towers controlling this computer right now. */
  controlledBy?: string[];
  /** The latest computer that started controlling this one, for a notice here. */
  controllerJoined?: { name: string; at: string };
  /** Computers joined to this Tower; each one's own snapshot arrives on the same event stream. */
  nodes?: RemoteNode[];
  /** How this Tower keeps itself, Claude Code and Codex current. */
  autoUpdate?: AutoUpdateStatus;
  /** CPU, memory and disk of the computer running this Tower. */
  system?: SystemStatus;
  /** Only in a page's scoped view: which sessions it holds (shared/session-scope.ts). */
  sessionScope?: SessionScope;
  /** Only in a page's scoped view: what the page shows about all sessions, including those it was not sent. */
  sessionSummary?: SessionSummary;
}
