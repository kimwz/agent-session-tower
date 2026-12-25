import { conflict, invalid, notFound, unavailable, type TowerError } from '../../shared/errors.js';
import type { BackgroundTask, TaskOutput } from '../../shared/types.js';
import type { BackgroundTaskTracker } from './background-tasks.js';
import type { ClaudeControl } from './claude-control.js';

/** Claude Code that knows these requests answers at once. */
const ANSWER_MS = 5000;
/** Claude Code gives the last 8 KiB of a log itself; this holds whatever a later version does. */
const MAX_OUTPUT = 8 * 1024;
export const taskGone = (): TowerError => notFound('이미 끝났거나 이 요청에 없는 작업입니다.');

/** The background tasks of one live Claude process, as the owner's page lists, stops and reads them. Nothing is kept. */
export class ClaudeTasks {
  private readonly stops = new Map<string, Promise<void>>();
  constructor(private readonly tracker: BackgroundTaskTracker, private readonly claude: Pick<ClaudeControl, 'request'>) {}

  list(): BackgroundTask[] { return this.tracker.list(); }

  private find(id: string): BackgroundTask {
    const task = this.tracker.list().find(item => item.id === id);
    if (!task) throw taskGone();
    return task;
  }

  /** Ends this task alone: the turn and the others go on. Asked again meanwhile, it is the same stop. */
  stop(id: string): Promise<void> {
    const underWay = this.stops.get(id);
    if (underWay) return underWay;
    const stop = this.end(id).finally(() => this.stops.delete(id));
    this.stops.set(id, stop);
    return stop;
  }

  private async end(id: string): Promise<void> {
    this.find(id);
    const end: { stopped?: boolean } = {};
    this.tracker.stopping(id, stopped => { end.stopped = stopped; });
    const { kind } = await this.claude.request({ subtype: 'stop_task', task_id: id }, ANSWER_MS);
    // The task's own end, which Claude writes before its answer, is what counts: it says yes to an ID it does not know too.
    if (end.stopped) return;
    if (end.stopped === false) throw conflict('중지하기 전에 작업이 스스로 끝났습니다.');
    if (kind === 'closed') throw taskGone();
    if (kind === 'answered') throw conflict('작업이 중지됐는지 확인하지 못했습니다. 목록에 계속 남아 있으면 다시 시도하세요.');
    if (kind === 'refused') this.tracker.notStopping(id);
    throw unavailable('이 Claude Code에서는 작업 하나만 따로 중지할 수 없습니다. Claude Code를 업데이트한 뒤 시작한 작업에서 쓸 수 있습니다.');
  }

  /** The end of what a command or monitor wrote so far, as Claude has it now. */
  async output(id: string): Promise<TaskOutput> {
    if (this.find(id).kind === 'agent') throw invalid('에이전트가 한 일은 그 에이전트의 대화에서 볼 수 있습니다.');
    const answer = await this.claude.request({ subtype: 'get_task_output', task_id: id }, ANSWER_MS);
    if (answer.kind === 'closed') throw taskGone();
    if (answer.kind !== 'answered' || typeof answer.response.output !== 'string') {
      // Claude refuses a task that ended meanwhile as it refuses a request it does not know.
      this.find(id);
      throw unavailable('이 Claude Code에서는 작업 로그를 볼 수 없습니다. Claude Code를 업데이트한 뒤 시작한 작업에서 볼 수 있습니다.');
    }
    const { output, total_bytes: total, truncated } = answer.response;
    const cut = truncated === true || output.length > MAX_OUTPUT;
    // The cut may fall inside a character.
    return { output: cut ? output.slice(-MAX_OUTPUT).replace(/^\uFFFD+/, '') : output, totalBytes: typeof total === 'number' ? total : Buffer.byteLength(output), truncated: cut };
  }
}
