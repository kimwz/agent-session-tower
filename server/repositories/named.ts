import { normalizeRemoteUrl, repositoryKey } from './remote-url.js';

/**
 * A repository a text names: its normalized address and where to clone it from. `guess`: only a bare `a/b` names it, which
 * is as likely a branch, a path or two words.
 */
export interface NamedRepository { address: string; url: string; guess?: true }

const MAX_NAMED = 20;
/** A web link; GitHub's also without its scheme. Only plain characters: text right after a link (`…/pull/49를`) ends it. */
const LINK = /(?:https?:\/\/([A-Za-z0-9.-]+)|(?<![\w./@-])(github\.com))\/([A-Za-z0-9._~/-]+)/gi;
const SSH = /(?:ssh:\/\/(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9.-]+(?::\d+)?\/|(?<![\w./:@-])[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:)[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)+/g;
/** `owner/repo` on its own, not a piece of a longer path. */
const SHORT = /(?<![\w./~@:-])([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+)(?![\w/-])/g;
/** Without the full stops that end a sentence. */
const trimmed = (name: string) => { let end = name.length; while (name[end - 1] === '.') end--; return name.slice(0, end); };

/**
 * Whose a repository is: `github.com/planetarium`. Where another host keeps its accounts is not known (`/scm/<project>/`,
 * `v3/<organization>/…`), so there it is everything before the repository's own name.
 */
export const repositoryOwner = (address: string): string => repositoryKey(address).split('/').slice(0, /^git(hub|lab)\.com\//.test(address) ? 2 : -1).join('/');

/**
 * The repositories a text names: ssh addresses, links to GitHub repositories and anything in them (a pull request, an
 * issue, a file), links of other hosts that show where the repository ends (`….git`, GitLab's `/-/`), and then GitHub
 * `owner/repo` names. The first form that names a repository is the one it is cloned from: someone who writes its ssh
 * address beside a pull request link signs in that way.
 */
export function namedRepositories(text: string): NamedRepository[] {
  const found = new Map<string, NamedRepository>();
  const add = (url: string, guess = false) => {
    const address = normalizeRemoteUrl(url);
    if (address && !found.has(repositoryKey(address))) found.set(repositoryKey(address), { address, url, ...(guess ? { guess } : {}) });
  };
  for (const [address] of text.matchAll(SSH)) add(trimmed(address));
  for (const [, anyHost, github, path] of text.matchAll(LINK)) {
    const host = (anyHost ?? github)!.toLowerCase(), parts = path!.split('/').filter(Boolean);
    const end = host === 'github.com' ? 2 : parts.includes('-') ? parts.indexOf('-') : parts.findIndex(part => /\.git$/i.test(trimmed(part))) + 1;
    if (end >= 2 && parts.length >= end) add(`https://${host}/${[...parts.slice(0, end - 1), trimmed(parts[end - 1]!)].join('/')}`);
  }
  for (const [, owner, name] of text.matchAll(SHORT)) if (trimmed(name!)) add(`https://github.com/${owner}/${trimmed(name!)}`, true);
  return [...found.values()].slice(0, MAX_NAMED);
}
