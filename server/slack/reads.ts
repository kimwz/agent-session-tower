import { createHash } from 'node:crypto';
import { TowerError } from '../../shared/errors.js';

/** A value a page follows, with the tag of its content. */
export interface Tagged<T> { etag: string; value?: T }

/**
 * `value` is left out when the reader already holds content with the same tag. The tag is taken from the content on
 * every read, so no change has to be announced for a reader to see it.
 */
export function tagged<T>(value: T, held?: string): Tagged<T> {
  const etag = createHash('sha256').update(JSON.stringify(value)).digest('hex');
  return etag === held ? { etag } : { etag, value };
}

/** One conversation that was asked for by its ID, or the refusal the page shows when it is not there. */
export function found<T>(workflow: T | undefined): T {
  if (workflow === undefined) throw new TowerError('not-found', '이 멘션 기록을 찾을 수 없습니다.');
  return workflow;
}
