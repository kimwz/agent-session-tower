import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { sourceFiles } from '../../tests/helpers/source-scan.js';

/** The app server's method names, as `codex app-server generate-ts` lists them. */
export interface Protocol { requests: string[]; notifications: string[]; serverRequests: string[] }
/**
 * What this build was last compared with (codex-protocol.json). `serverRequests` is every request Codex may send the
 * client: one Tower does not know can leave a turn waiting, so a new one is a failure until someone looked at it and
 * listed it. `notifications` only tells which ones are new. `notMethods` are strings in the same files that look like
 * a method; `answeredForOlderCodex` are names Tower keeps for versions that still had them.
 */
export interface Recorded { notMethods: string[]; answeredForOlderCodex: string[]; serverRequests: string[]; notifications: string[] }

export const recordedProtocol = async (): Promise<Recorded> => JSON.parse(await readFile(new URL('./codex-protocol.json', import.meta.url), 'utf8'));

/**
 * Every method name Tower's code spells out, with the files that do: string literals of a method's shape (`turn/start`)
 * in the server files that start or reach an app server.
 */
export async function methodsInUse(files?: ReadonlyMap<string, string>): Promise<Map<string, string[]>> {
  const used = new Map<string, string[]>();
  for (const [path, text] of files ?? await sourceFiles(['server'])) {
    if (!/'app-server(?:-control)?'/.test(text)) continue;
    for (const name of new Set([...text.matchAll(/'([a-z][a-zA-Z]*(?:\/[a-zA-Z_]+)+)'/g)].map(match => match[1]!))) used.set(name, [...used.get(name) ?? [], path]);
  }
  return used;
}

/** What no longer fits Tower in this Codex's protocol (`broken`), and what is only worth knowing (`notes`). */
export function compareProtocol(used: ReadonlyMap<string, readonly string[]>, now: Protocol, stable: Protocol, recorded: Recorded): { broken: string[]; notes: string[] } {
  const all = new Set([...now.requests, ...now.notifications, ...now.serverRequests]);
  const known = new Set([...recorded.notMethods, ...recorded.answeredForOlderCodex]);
  const broken = [
    ...Object.entries(now).filter(([, names]) => !names.length).map(([kind]) => `Codex's generated types list no ${kind}: their format changed.`),
    ...[...used].filter(([name]) => !all.has(name) && !known.has(name)).map(([name, files]) => `\`${name}\` (${files.join(', ')}) is not in Codex's protocol.`),
    ...now.serverRequests.filter(name => !recorded.serverRequests.includes(name)).map(name => `Codex can now send the request \`${name}\`; see how a turn answers it, then record it.`),
    ...recorded.serverRequests.filter(name => !now.serverRequests.includes(name)).map(name => `Codex no longer sends the request \`${name}\`.`),
  ];
  const usedOf = (names: readonly string[]) => names.filter(name => used.has(name));
  const experimental = usedOf([...all].filter(name => ![...stable.requests, ...stable.notifications, ...stable.serverRequests].includes(name)));
  const fresh = now.notifications.filter(name => !recorded.notifications.includes(name));
  return { broken, notes: [
    `Tower uses ${usedOf([...all]).length} app server methods, ${experimental.length} of them experimental: ${experimental.join(', ')}`,
    ...(fresh.length ? [`New notifications: ${fresh.join(', ')}`] : []),
  ] };
}

const methods = async (directory: string, type: string): Promise<string[]> =>
  [...new Set([...(await readFile(join(directory, `${type}.ts`), 'utf8')).matchAll(/"method": ?"([^"]+)"/g)].map(match => match[1]!))];

/** The protocol of the Codex at `executable`, which needs no sign-in to print it. */
export async function generatedProtocol(executable: string, directory: string, env: NodeJS.ProcessEnv, experimental: boolean): Promise<Protocol> {
  await promisify(execFile)(executable, ['app-server', 'generate-ts', ...(experimental ? ['--experimental'] : []), '--out', directory], { env: { ...process.env, ...env } });
  const [requests, notifications, serverRequests] = await Promise.all(['ClientRequest', 'ServerNotification', 'ServerRequest'].map(type => methods(directory, type)));
  return { requests: requests!, notifications: notifications!, serverRequests: serverRequests! };
}
