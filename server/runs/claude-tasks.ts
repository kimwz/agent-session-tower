import { conflict, invalid, notFound, unavailable, type TowerError } from '../../shared/errors.js';
import type { BackgroundTask, Run, TaskOutput } from '../../shared/types.js';
import type { BackgroundTaskTracker } from './background-tasks.js';
import type { ClaudeControl, ControlAnswer } from './claude-control.js';

/** Claude Code that knows these requests answers at once. */
const ANSWER_MS = 5000;
/** Claude Code gives the last 8 KiB of a log itself; this holds whatever a later version does. */
const MAX_OUTPUT = 8 * 1024;
/** What a page lists of the tasks; the rest it counts. */
const MAX_LISTED = 20;
/** What is asked of Claude about one task. */
export type TaskRequest = { subtype: 'stop_task' | 'get_task_output'; task_id: string };
export const taskGone = (): TowerError => notFound('이미 끝났거나 이 요청에 없는 작업입니다.');

/** The background tasks of one Claude process, as the owner's page lists, stops and reads them. Kept nowhere but in the turn's journal, which goes with the process. */
export class ClaudeTasks {
  private readonly stops = new Map<string, Promise<void>>();
  /** `over`: the process has ended, and what it ran with it. `ask` notes a request in the turn's journal and passes it to `send`. */
  constructor(private readonly tracker: BackgroundTaskTracker, private readonly claude: Pick<ClaudeControl, 'request'>, private readonly over: () => boolean,
    private readonly ask: (request: TaskRequest) => ReturnType<ClaudeTasks['send']>) {}

  /** What a run shows of them. */
  shown(): Pick<Run, 'backgroundTasks' | 'moreBackgroundTasks'> {
    const tasks = this.tracker.list(), more = tasks.length - MAX_LISTED;
    return { ...(tasks.length ? { backgroundTasks: tasks.slice(0, MAX_LISTED) } : {}), ...(more > 0 ? { moreBackgroundTasks: more } : {}) };
  }

  private find(id: string): BackgroundTask {
    const task = this.over() ? undefined : this.tracker.list().find(item => item.id === id);
    if (!task) throw taskGone();
    return task;
  }

  /** Nothing more can be written to Claude, though the task may run on. */
  private cutOff(id: string): TowerError {
    this.find(id);
    return unavailable('Claude Code와 연결이 끊겨 작업을 하나씩 다룰 수 없습니다. 멈추려면 이 요청의 백그라운드 작업을 모두 중지하세요.');
  }

  /** Ends this task alone: the turn and the others go on. Asked again meanwhile, it is the same stop. */
  stop(id: string): Promise<void> {
    const underWay = this.stops.get(id);
    if (underWay) return underWay;
    const stop = this.end(id).finally(() => this.stops.delete(id));
    this.stops.set(id, stop);
    return stop;
  }

  /** Asks Claude. Of a stop it also tells how the task ended, if it has. */
  async send(request: TaskRequest): Promise<{ answer: ControlAnswer; stopped?: boolean }> {
    const { task_id: id } = request, stops = request.subtype === 'stop_task';
    let stopped: boolean | undefined;
    if (stops) this.tracker.stopping(id, how => { stopped = how; });
    const answer = await this.claude.request(request, ANSWER_MS, ({ kind }) => {
      // Before the next line is read: an end that follows a refusal is not the owner's stop. One that follows no answer
      // still is, only late.
      if (stops && kind === 'refused') this.tracker.notStopping(id);
    });
    return { answer, stopped };
  }

  private async end(id: string): Promise<void> {
    this.find(id);
    const { answer: { kind }, stopped } = await this.ask({ subtype: 'stop_task', task_id: id });
    // The task's own end, which Claude writes before its answer, is what counts: it says yes to an ID it does not know too.
    if (stopped) return;
    if (stopped === false) throw conflict('중지하기 전에 작업이 스스로 끝났습니다.');
    if (kind === 'refused') throw unavailable('이 Claude Code에서는 작업 하나만 따로 중지할 수 없습니다. Claude Code를 업데이트한 뒤 시작한 작업에서 쓸 수 있습니다.');
    if (kind === 'closed') throw this.cutOff(id);
    throw conflict('작업이 중지됐는지 확인하지 못했습니다. 목록에 계속 남아 있으면 다시 시도하세요.');
  }

  /** The end of what a command or monitor wrote so far, as Claude has it now. */
  async output(id: string): Promise<TaskOutput> {
    const { kind } = this.find(id);
    if (kind !== 'command' && kind !== 'monitor') throw invalid('로그는 명령과 모니터에만 있습니다.');
    const { answer } = await this.ask({ subtype: 'get_task_output', task_id: id });
    if (answer.kind === 'closed') throw this.cutOff(id);
    if (answer.kind !== 'answered' || typeof answer.response.output !== 'string') {
      // Claude refuses a task that ended meanwhile as it refuses a request it does not know.
      this.find(id);
      throw unavailable(answer.kind === 'refused' ? '이 Claude Code에서는 작업 로그를 볼 수 없습니다. Claude Code를 업데이트한 뒤 시작한 작업에서 볼 수 있습니다.'
        : '작업 로그를 받지 못했습니다. 다시 시도하세요.');
    }
    const { output, truncated } = answer.response, cut = truncated === true || output.length > MAX_OUTPUT;
    // The cut may fall inside a character.
    return { output: cut ? output.slice(-MAX_OUTPUT).replace(/^\uFFFD+/, '') : output, truncated: cut };
  }
}
