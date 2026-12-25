import { TowerError } from './errors.js';

/** A conversation's or folder's name as the owner gave it; blank takes the name away. */
export function normalizeSessionTitle(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length > 120) {
    throw new TowerError('invalid', '제목은 120자 이하의 문자열이어야 합니다.');
  }
  return value.trim();
}
