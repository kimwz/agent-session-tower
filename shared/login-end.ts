/** How near the end of a sign-in is: within a week, within a day, or over. Further away than a week it is nothing to tell. */
export type LoginStage = 'week' | 'day' | 'ended';
/** From the furthest to the nearest, so a later one is told after an earlier one and never the other way round. */
export const LOGIN_STAGES: readonly LoginStage[] = ['week', 'day', 'ended'];
const DAY_MS = 24 * 60 * 60_000;

export function loginStage(endsAt: string | undefined, now: number): LoginStage | undefined {
  const left = endsAt === undefined ? NaN : Date.parse(endsAt) - now;
  if (!Number.isFinite(left)) return undefined;
  return left <= 0 ? 'ended' : left <= DAY_MS ? 'day' : left <= 7 * DAY_MS ? 'week' : undefined;
}
/** Days until then, a part of a day counted whole. */
export const daysLeft = (endsAt: string, now: number): number => Math.ceil((Date.parse(endsAt) - now) / DAY_MS);
