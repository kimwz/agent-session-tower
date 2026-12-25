import type { Provider } from '../../../shared/types';
import { dropDraft, saveDraft, takeDraft } from '../common/draft-storage';
import { resumeRequest, type PendingRequest } from '../remote/scope';

/** The new-session dialog's draft, and the name its request to a joined computer keeps an ID under. */
export const NEW_SESSION = 'new-session';
/** What was being written in the dialog. `sent`: it was being started, so it comes back exactly as it was sent. */
export interface KeptSession {
  title: string; prompt: string;
  sent?: { machine?: string; provider: Provider; cwd: string; model?: string; effort?: string; request?: PendingRequest };
}

export function keepSession(kept: KeptSession): void {
  if (kept.title.trim() || kept.prompt.trim()) saveDraft(NEW_SESSION, kept); else dropDraft(NEW_SESSION);
}
/** What an earlier load of the page left. Started again unchanged, it is the same request. */
export function keptSession(): KeptSession | undefined {
  const saved = takeDraft(NEW_SESSION) as KeptSession | undefined;
  if (typeof saved?.title !== 'string' || typeof saved.prompt !== 'string') return undefined;
  if (saved.sent?.request) resumeRequest(saved.sent.machine, NEW_SESSION, saved.sent.request);
  return saved;
}
