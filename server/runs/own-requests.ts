import type { Run } from '../../shared/types.js';
import { TowerError } from '../../shared/errors.js';
import { requestFingerprint } from '../remote/request-ledger.js';
import type { RunAdmission } from './admission.js';
import { FINISHED } from './run-records.js';

/** Kept with every change of a run that has not ended: whether what was asked may have reached the provider by now. */
export function noteHanded(run: Run): void {
  if (!run.request || FINISHED.has(run.status)) return;
  if (run.status === 'running' || run.handedToApp) run.request.handed = true; else delete run.request.handed;
}

/**
 * The run a request made, for the same request sent again: the latest one, while it waits or runs, once it completed and
 * once it was taken back, as its words are in a composer then. Any other that ended before it was handed to its provider
 * did nothing, so the request is a new one. One that failed or was stopped after that may have done part of it, so the
 * owner looks first; a turn Codex refused to start is among those, as its run does not tell it apart.
 */
export function requestedRun(runs: Iterable<Run>, id: string, unsaved: (runId: string) => boolean): Run | undefined {
  let run: Run | undefined;
  for (const item of runs) if (item.request?.id === id) run = item;
  if (!run) return undefined;
  if (unsaved(run.id) || run.steering?.state === 'uncertain') throw uncertain();
  if (!FINISHED.has(run.status) || run.status === 'completed' || run.takenBack) return run;
  if (run.request!.handed) throw uncertain();
  return undefined;
}
const uncertain = () => new TowerError('conflict', '이전 요청의 처리 여부가 확실하지 않습니다. 대화 상태를 확인한 뒤 필요하면 새로 보내세요.', { disposition: 'uncertain' });

/**
 * Keeps a request of this computer's own pages, sent again after its answer was lost, from running twice. The run itself
 * carries the request's ID and is saved before its provider starts, so nothing else is kept, and an ID is known only as
 * long as its run is: it prevents a second run, it promises nothing. A joined controller's requests have the ledger.
 */
export class OwnRequests {
  /** Requests still being admitted here: one sent again meanwhile gets the same answer. */
  private readonly asking = new Map<string, { content: string; answer: Promise<unknown> }>();

  constructor(private readonly made: (id: string) => Run | undefined) {}

  /** `execute` runs with what is saved on the run; `replay` makes the answer from the run an earlier send made. */
  async once<T>(admitted: RunAdmission, asked: unknown, execute: (admitted: RunAdmission) => Promise<T>, replay: (run: Run) => T | undefined): Promise<T> {
    const id = admitted.requestId;
    if (!id) return execute(admitted);
    // Whose request it is belongs to it, so an ID never answers anyone else with this run.
    const content = requestFingerprint([admitted.origin, admitted.delegation?.parentRunId, admitted.sender, admitted.senderMaster, asked]);
    const same = (known: string) => { if (known !== content) throw new TowerError('conflict', '같은 요청 ID에 다른 내용을 보낼 수 없습니다.', { disposition: 'not-admitted' }); };
    const held = this.asking.get(id);
    if (held) { same(held.content); return held.answer as Promise<T>; }
    const run = this.made(id);
    if (run) {
      same(run.request!.content);
      const answer = replay(run);
      if (answer === undefined) throw uncertain();
      return answer;
    }
    const answer = execute({ ...admitted, request: { id, content } });
    this.asking.set(id, { content, answer });
    try { return await answer; } finally { this.asking.delete(id); }
  }
}
