/** How the coordinator shows a channel's messages and the files on them to its conversation. */
import type { SlackFile, SlackMention, SlackMessage } from '../../shared/slack.js';
import type { CoordinatorChannel } from './policy.js';

/** A file and the message it came with. */
export interface SlackFileRef { file: SlackFile; user: string; ts: string }

const MB = 1024 * 1024;
const size = (bytes: number) => bytes >= MB ? `${(bytes / MB).toFixed(1)} MB` : bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${bytes} bytes`;
export const describeFile = (file: Pick<SlackFile, 'name' | 'mimetype' | 'size'>) =>
  `${JSON.stringify(file.name.length > 120 ? `${file.name.slice(0, 119)}…` : file.name)} (${file.mimetype || 'unknown type'}, ${size(file.size)})`;

/** Lines naming a message's files, so whoever reads the message knows they exist even when they could not be attached. */
export function fileLines(files?: readonly SlackFile[]): string {
  return files?.length ? `\n${files.map(file => `[file ${describeFile(file)}]`).join('\n')}` : '';
}

/** Ends a text its channel cut short. */
export const CUT = '… [cut]';

/** The mention and its thread as the conversation shows them: who wrote what, oldest first. Untrusted content. */
export function requestText({ label, person, requestTs }: Pick<CoordinatorChannel, 'label' | 'person' | 'requestTs'>, mention: SlackMention, thread: SlackMessage[], files = true): string {
  // Shown once, as it reads now. When it no longer says what was asked, both are shown.
  const asked = mention.text.endsWith(CUT) ? mention.text.slice(0, -CUT.length) : mention.text;
  const request = requestTs ? thread.find(message => message.ts === requestTs && message.text.startsWith(asked)) : undefined;
  const earlier = thread.filter(message => message !== request && message.ts !== mention.ts);
  const lines = (message?: SlackMessage) => files ? fileLines(message?.files) : '';
  return [`${label} request from ${person((request ?? mention).user)} in ${mention.channel}:`, (request?.text ?? mention.text) + lines(request ?? thread.find(message => message.ts === mention.ts)),
    ...(earlier.length ? ['', 'Thread:', ...earlier.map(message => `${person(message.user)} (${message.ts}): ${message.text}${lines(message)}`)] : [])].join('\n');
}
/** The files on these messages, in the order given. */
export const fileRefs = (messages: SlackMessage[]): SlackFileRef[] => messages.flatMap(message => (message.files ?? []).map(file => ({ file, user: message.user, ts: message.ts })));
