import type { IncomingMessage } from 'node:http';
import type { Http2ServerRequest } from 'node:http2';
import { ACTIONS, type ActionAnswers, type ActionInput, type ActionKind, type ActionName } from '../../shared/api/actions.js';
import { TowerError } from '../../shared/errors.js';
import { readJson } from './requests.js';
import type { RequestContext } from './request-context.js';

/** What this computer's code gives back; a conversation can be gone by then. */
interface Done { session: ActionAnswers['session'] | undefined; run: ActionAnswers['run']; compaction: ActionAnswers['compaction']; log: ActionAnswers['log']; ok: void }
/** What each action does on this computer. `ids` as its path names them, `context` only with a controller's request. */
export type ActionHandlers = { [Name in ActionName]?: (ids: string[], input: ActionInput<Name>, context?: RequestContext) => Promise<Done[ActionKind<Name>]> };

/**
 * Reads and checks the body, then does it: the same order and the same words on this computer and on a joined one.
 * `controller`, on a joined computer, says who asks once the rest is known to be right. `detail` is for its record.
 */
export async function runAction<Name extends ActionName>(handlers: ActionHandlers, name: Name, ids: string[], req: IncomingMessage | Http2ServerRequest,
  controller?: () => Promise<RequestContext>): Promise<{ done: Done[ActionKind<Name>]; detail?: string }> {
  // The one place where a name known only at run time meets its own types.
  const definition = ACTIONS[name] as unknown as { body(body: Record<string, unknown>): ActionInput<Name>; joinedBody?(body: Record<string, unknown>): ActionInput<Name>; unavailable: string; noteDetail?(input: ActionInput<Name>): string };
  const body = await readJson(req);
  const input = (controller && definition.joinedBody ? definition.joinedBody : definition.body)(body);
  const handler = handlers[name];
  if (!handler) throw new TowerError('unavailable', definition.unavailable);
  return { done: await handler(ids, input, await controller?.()), detail: definition.noteDetail?.(input) };
}
