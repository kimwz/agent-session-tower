import { normalizeRemoteUrl } from './remote-url.js';

/** A repository a text names: its normalized address and where to clone it from. */
export interface NamedRepository { address: string; url: string }

const MAX_NAMED = 20;
/** A web link; GitHub's also without its scheme. Only plain characters: text right after a link (`…/pull/49를`) ends it. */
const LINK = /(?:https?:\/\/([A-Za-z0-9.-]+)|(?<![\w./@-])(github\.com))\/([A-Za-z0-9._~/-]+)/gi;
const SSH = /(?:ssh:\/\/(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9.-]+(?::\d+)?\/|(?<![\w./:@-])[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:)[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)+/g;
/** `owner/repo` on its own, not a piece of a longer path. */
const SHORT = /(?<![\w./~@:-])([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+)(?![\w/-])/g;
/** Without the full stops that end a sentence. */
const trimmed = (name: string) => { let end = name.length; while (name[end - 1] === '.') end--; return name.slice(0, end); };

/** The owner part of an address: `github.com/planetarium`. */
export const repositoryOwner = (address: string): string => address.split('/').slice(0, 2).join('/').toLowerCase();

/**
 * The repositories a text names, in order: links to GitHub repositories and anything in them (a pull request, an issue,
 * a file), links of other hosts that show where the repository ends (`….git`, GitLab's `/-/`), ssh addresses, and then
 * GitHub `owner/repo` names. An `a/b` is as likely a branch or a path; `owners` (as `repositoryOwner` gives them) keeps
 * only the names of these owners.
 */
export function namedRepositories(text: string, owners?: ReadonlySet<string>): NamedRepository[] {
  const found = new Map<string, NamedRepository>();
  const add = (url: string) => {
    const address = normalizeRemoteUrl(url);
    if (address && !found.has(address.toLowerCase())) found.set(address.toLowerCase(), { address, url });
  };
  for (const [, anyHost, github, path] of text.matchAll(LINK)) {
    const host = (anyHost ?? github)!.toLowerCase(), parts = path!.split('/').filter(Boolean);
    const end = host === 'github.com' ? 2 : parts.includes('-') ? parts.indexOf('-') : parts.findIndex(part => /\.git$/i.test(trimmed(part))) + 1;
    if (end >= 2 && parts.length >= end) add(`https://${host}/${[...parts.slice(0, end - 1), trimmed(parts[end - 1]!)].join('/')}`);
  }
  for (const [address] of text.matchAll(SSH)) add(trimmed(address));
  for (const [, owner, name] of text.matchAll(SHORT)) if ((!owners || owners.has(`github.com/${owner!.toLowerCase()}`)) && trimmed(name!)) add(`https://github.com/${owner}/${trimmed(name!)}`);
  return [...found.values()].slice(0, MAX_NAMED);
}
