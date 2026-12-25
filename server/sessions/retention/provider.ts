import { lstat, realpath, rename, link, unlink, open, mkdir, utimes } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { channel } from 'node:diagnostics_channel';
import type { Provider } from '../../../shared/types.js';
import type { RetentionRecord } from './policy.js';
import { RESTORE_REFUSED, type RetentionAdapter, type RetentionMember, type RetentionNode, type RetentionOperationContext, type RetentionSourceFile } from './types.js';
import { privateDirectory, validateOperationId } from './store.js';
import { CodexMaintenanceClient, type CodexMaintenance } from './codex-maintenance.js';
import { inspectNativeRetention, type NativeInspection } from './native-inspection.js';
import { retentionNodeMap, nodeAliases } from './ancestry.js';

export interface NativeRetentionOptions {
  coldRoot: string; codexHome: string; claudeHome: string; codexExecutable?: string;
  inspect?: () => Promise<NativeInspection>;
  codexClient?: () => CodexMaintenance;
}
function within(root: string, path: string): boolean { const child = relative(resolve(root), path); return child !== '' && child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child); }
function identity(info: Awaited<ReturnType<typeof lstat>>): RetentionMember['identity'] { return { dev: Number(info.dev), ino: Number(info.ino), size: Number(info.size), mtimeMs: Number(info.mtimeMs) }; }
/** Whether a file still is what was recorded: its size and time say so, as a home copied to another disk gives every file new numbers. */
function same(a: RetentionMember['identity'], b: RetentionMember['identity']): boolean { return a.size === b.size && sameTime(a, b); }
/** Equal times, or one is what a copy that keeps whole seconds made of the other. */
function sameTime({ mtimeMs: a }: RetentionMember['identity'], { mtimeMs: b }: RetentionMember['identity']): boolean { const cut = (time: number) => Math.floor(time / 1000) * 1000; return a === b || cut(a) === b || a === cut(b); }
/** Two names of one file. */
function sameFile(a: RetentionMember['identity'], b: RetentionMember['identity']): boolean { return a.dev === b.dev && a.ino === b.ino; }
async function exists(path: string): Promise<boolean> { try { await lstat(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; } }
async function sync(path: string): Promise<void> { const handle = await open(path, 'r'); try { await handle.sync(); } finally { await handle.close(); } }
/** The deepest folder of a path that is there; the file and its last folders can be gone. */
async function standingFolder(path: string): Promise<string> { let folder = dirname(path); while (!await exists(folder)) folder = dirname(folder); return folder; }
/**
 * Where a recorded path is under our own roots. After the home moved, Tower's journal and Codex's database still name
 * the old one, which leads here through a link. A path that leads anywhere else stays as it is, for the checks to refuse.
 * `folders` keeps where each folder led, for many paths looked at together.
 */
async function here(path: string, roots: readonly string[], folders = new Map<string, string>()): Promise<string> {
  if (!isAbsolute(path) || roots.some(root => within(root, path))) return path;
  const folder = dirname(path); let real = folders.get(folder);
  if (real === undefined) { const standing = await standingFolder(path); real = join(await realpath(standing), relative(standing, folder)); folders.set(folder, real); }
  const file = join(real, basename(path));
  return roots.some(root => within(root, file)) ? file : path;
}
async function safeFile(path: string, roots: readonly string[]): Promise<RetentionMember['identity']> {
  if (!isAbsolute(path)) throw new Error('Transcript must be absolute.');
  const root = roots.find(value => within(value, path)); if (!root) throw new Error('Transcript outside native roots.');
  const [rootReal, pathReal, info] = await Promise.all([realpath(root), realpath(path), lstat(path)]);
  if (rootReal !== resolve(root) || pathReal !== path || !info.isFile()) throw new Error('Unsafe transcript identity.');
  return identity(info);
}
/**
 * What a Codex archived original is known by now, or nothing when it is no longer the one recorded. Codex's rollout
 * compression worker replaces a rollout it has not touched for a while with `<name>.zst`, keeping its modification time,
 * while its state database still names `<name>`: that copy is the same original when it keeps the recorded time (size and
 * inode change with compression, so the recorded ones stay).
 */
async function codexArchived(path: string, roots: readonly string[], recorded: RetentionMember['identity']): Promise<RetentionMember['identity'] | undefined> {
  if (await exists(path) || !await exists(`${path}.zst`)) { const found = await safeFile(path, roots); return same(found, recorded) ? found : undefined; }
  const compressed = await safeFile(`${path}.zst`, roots);
  return sameTime(compressed, recorded) ? { ...recorded, dev: compressed.dev, mtimeMs: compressed.mtimeMs } : undefined;
}
function codexRows(home: string, ids: readonly string[]): Map<string, { path: string; archived: boolean }> {
  const db = new DatabaseSync(join(home, 'state_5.sqlite'), { readOnly: true });
  channel('tower.retention.codex-metadata-open').publish({ database: 'state_5.sqlite' });
  try { const query = db.prepare('SELECT id, rollout_path, archived FROM threads WHERE id = ?'); const rows = new Map<string, { path: string; archived: boolean }>();
    for (const id of ids) { const row = query.get(id); if (row && typeof row.rollout_path === 'string') rows.set(id, { path: row.rollout_path, archived: row.archived === 1 }); } return rows;
  } finally { db.close(); }
}
function codexSubtree(home: string, root: string): string[] {
  const db = new DatabaseSync(join(home, 'state_5.sqlite'), { readOnly: true });
  try { const ids = new Set<string>(); const pending = [root]; const query = db.prepare('SELECT child_thread_id FROM thread_spawn_edges WHERE parent_thread_id = ?');
    while (pending.length) { const id = pending.pop()!; if (ids.has(id)) continue; ids.add(id); if (ids.size > 1000) throw new Error('Native subtree exceeds retention budget.'); for (const row of query.all(id)) if (typeof row.child_thread_id === 'string') pending.push(row.child_thread_id); } return [...ids];
  } finally { db.close(); }
}

/** Originals remain in provider archive or managed cold storage; no thread/delete. */
export function createNativeRetentionAdapter(roots: Record<Provider, readonly string[]>, options?: NativeRetentionOptions): RetentionAdapter {
  const client = () => options!.codexClient?.() || new CodexMaintenanceClient(options!.codexExecutable || 'codex', options!.codexHome);
  const inspectOnce = () => options!.inspect?.() || inspectNativeRetention(options!.claudeHome, { ...roots, codex: [...roots.codex, join(options!.codexHome, 'thread-writer-locks')] });
  /** For a move or a restore, read anew up to three times: processes that come and go meanwhile, common on a busy computer, leave a reading incomplete. */
  const inspect = async () => { let read = await inspectOnce(); for (let again = 0; again < 2 && !read.complete; again++) read = await inspectOnce(); return read; };
  const configured = () => { if (!options) throw new Error('Native retention configuration unavailable.'); };
  /** A member with its paths as this home has them (see `here`). */
  async function local(member: RetentionMember): Promise<RetentionMember> {
    const native = roots[member.provider], stored = member.provider === 'claude' ? [options!.coldRoot] : roots.codex;
    return { ...member, originalPath: await here(member.originalPath, native), ...(member.coldPath ? { coldPath: await here(member.coldPath, stored) } : {}),
      ...(member.sidecars ? { sidecars: await Promise.all(member.sidecars.map(async file => ({ ...file, originalPath: await here(file.originalPath, native), coldPath: await here(file.coldPath, stored) }))) } : {}) };
  }
  /** Whether a file of the conversation is neither in storage nor in its own place, nor where Codex keeps it by now. */
  async function gone(saved: RetentionMember, rows?: ReturnType<typeof codexRows>): Promise<boolean> {
    const member = await local(saved);
    const nowhere = async (...paths: string[]) => { for (const path of paths) if (await exists(path)) return false; return true; };
    if (member.provider === 'claude') { for (const file of [member, ...member.sidecars || []]) if (await nowhere(file.originalPath, file.coldPath!)) return true; return false; }
    const plainOrCompressed = (path: string) => [path, `${path}.zst`];
    if (!await nowhere(...[member.coldPath!, member.originalPath].flatMap(plainOrCompressed))) return false;
    const row = (rows ?? codexRows(options!.codexHome, [member.nativeId])).get(member.nativeId);
    return !row || nowhere(...plainOrCompressed(row.path));
  }
  async function protectedNow(records: RetentionRecord[], context: RetentionOperationContext): Promise<boolean> {
    const fresh = await context.fresh(); const processes = await inspect(); if (!fresh.complete || !processes.complete) throw new Error('Fresh native retention inspection incomplete.');
    if ((fresh.ancestry?.length || 0) > 20_000) throw new Error('Native ancestry exceeds metadata budget.');
    const current = retentionNodeMap(fresh);
    for (const record of records) { let id: string | undefined = record.session.id; const seen = new Set<string>();
      while (id) {
        const native: RetentionNode | undefined = current.get(id) || (id === record.session.id ? record.session : undefined);
        if (!native) return true;
        if (seen.has(native.id)) return true; seen.add(native.id);
        if (nodeAliases(native).some(alias => fresh.protectedIds.has(alias) || fresh.blockedIds?.has(alias) || processes.activeIds.has(alias))) return true;
        if (native.isSubagent === undefined) return true;
        if (record.session.provider !== 'claude' || native.isSubagent === false) break;
        if (!native.parentId) return true;
        id = native.parentId;
      }
    } return false;
  }
  async function coldInspection(input: RetentionMember[], processesNow = inspect): Promise<{ complete: boolean; members: RetentionMember[]; issues: string[] }> {
    configured(); const members: RetentionMember[] = []; const issues: string[] = [];
    if (input.length > 20_000) return { complete: false, members: structuredClone(input), issues: ['Native cold inspection exceeds member budget.'] };
    const processes = await processesNow();
    if (!processes.complete) return { complete: false, members: structuredClone(input), issues: processes.issues.length ? [...processes.issues] : ['Native cold inspection incomplete.'] };
    const codexIds = [...new Set(input.filter(member => member.provider === 'codex' && member.state !== 'restored').map(member => member.nativeId))];
    let metadata = new Map<string, { path: string; archived: boolean }>(); const folders = new Map<string, string>();
    try { if (codexIds.length) metadata = codexRows(options!.codexHome, codexIds); }
    catch { return { complete: false, members: structuredClone(input), issues: ['Native cold metadata inspection failed.'] }; }
    for (const saved of input) { const member = structuredClone(saved); if (member.state === 'restored') { members.push(member); continue; }
      try {
        // The journal follows a home that moved: the paths and numbers its records have here are what it keeps from now on.
        Object.assign(member, await local(member));
        if (member.provider === 'codex') {
          const row = metadata.get(member.nativeId); if (!row) throw new Error('Native archived metadata missing.');
          const path = await here(row.path, roots.codex, folders);
          if (row.archived && roots.codex.some(root => basename(root) === 'archived_sessions' && within(root, path))) { member.coldPath = path; const observed = await codexArchived(path, roots.codex, member.identity); if ((processes.activeIds.has(member.sessionId) || processes.activeIds.has(`${member.provider}:${member.nativeId}`)) || !observed) { member.state = 'conflict'; member.error = 'Archived original changed; latest original preserved.'; } else { member.state = 'cold'; member.identity = observed; delete member.error; } }
          else if (!row.archived && roots.codex.some(root => basename(root) === 'sessions' && within(root, path))) { member.state = 'restored'; delete member.error; }
          else throw new Error('Unexpected native archived path.');
        } else {
          if (!member.coldPath || !within(options!.coldRoot, member.coldPath)) throw new Error('Invalid managed cold path.');
          const hot = await exists(member.originalPath); const cold = await exists(member.coldPath);
          if (hot && !cold) { member.state = 'restored'; delete member.error; }
          else if (cold) { const observed = await safeFile(member.coldPath, [options!.coldRoot]);
            if (hot || (processes.activeIds.has(member.sessionId) || processes.activeIds.has(`${member.provider}:${member.nativeId}`)) || !same(observed, member.identity)) { member.state = 'conflict'; member.error = 'New hot source or changed cold original preserved.'; }
            else { member.state = 'cold'; member.identity = observed; delete member.error; }
          } else throw new Error('Native source and managed cold original missing.');
          for (const sidecar of member.sidecars || []) {
            const source = await exists(sidecar.originalPath); const savedCold = await exists(sidecar.coldPath);
            const observed = member.state === 'cold' && savedCold && !source ? await safeFile(sidecar.coldPath, [options!.coldRoot]) : undefined;
            if ((member.state === 'restored' && savedCold) || (member.state === 'cold' && (!observed || !same(observed, sidecar.identity)))) { member.state = 'conflict'; member.error = 'Sidecar move incomplete or changed; both originals preserved.'; }
            else if (observed) sidecar.identity = observed;
          }
        }
      } catch (error) {
        // One that is nowhere any more is that conversation's loss alone: the others are read in full all the same.
        try { if (!await gone(member, metadata)) throw error; member.state = 'conflict'; member.error = RESTORE_REFUSED.missing; }
        catch (error) { issues.push(`${member.sessionId}: ${error instanceof Error ? error.message : 'Cold inspection failed.'}`); }
      }
      members.push(member);
    } return { complete: !issues.length, members, issues };
  }
  return {
    capability: () => options ? { status: 'supported' } : { status: 'blocked', reason: 'Native retention configuration unavailable.' },
    async reserve(candidate, records, context) {
      configured(); if (!context?.fresh || !context.commitMember || !context.journalMembers) throw new Error('Retention admission context required.'); validateOperationId(context.operationId);
      if (candidate.ids.length !== records.length || records.some(record => !candidate.ids.includes(record.session.id))) throw new Error('Retention membership mismatch.');
      if (await protectedNow(records, context)) return undefined;
      for (const record of records.filter(value => value.session.provider === 'codex')) {
        const expanded = codexSubtree(options!.codexHome, record.session.nativeId);
        const allowed = new Set(records.filter(value => value.session.provider === 'codex').map(value => value.session.nativeId));
        const extras = expanded.filter(id => !allowed.has(id));
        if (extras.length) {
          const managed = new Map(context.managedCold().filter(member => member.provider === 'codex' && member.state === 'cold').map(member => [member.nativeId, member]));
          const fresh = await context.fresh(); const processes = await inspect(); if (!fresh.complete || !processes.complete) throw new Error('Fresh native subtree inspection incomplete.');
          const rows = codexRows(options!.codexHome, extras);
          const managedBySession = new Map([...managed.values()].map(member => [member.sessionId, member]));
          const reservedRoots = new Set(records.map(value => value.session.id));
          const coveredByAdmission = (member: RetentionMember): boolean => {
            const seen = new Set<string>(); let parent = member.parentId;
            while (parent && !reservedRoots.has(parent)) { if (seen.has(parent)) return false; seen.add(parent); parent = managedBySession.get(parent)?.parentId; }
            return Boolean(parent && reservedRoots.has(parent));
          };
          for (const id of extras) {
            const member = managed.get(id), row = rows.get(id);
            if (!member || !coveredByAdmission(member) || !row?.archived) return undefined;
            const path = await here(row.path, roots.codex);
            if (path !== member.coldPath || fresh.protectedIds.has(member.sessionId) || fresh.protectedIds.has(`codex:${id}`) || processes.activeIds.has(member.sessionId) || processes.activeIds.has(`codex:${id}`)) return undefined;
            if (!roots.codex.some(root => basename(root) === 'archived_sessions' && within(root, path)) || !await codexArchived(path, roots.codex, member.identity)) return undefined;
          }
        }
      }
      const planned: RetentionMember[] = [];
      const journal = context.journalMembers();
      const ownersByNative = new Map<string, RetentionMember[]>();
      for (const member of journal) { const key = `${member.provider}:${member.nativeId}`; const owners = ownersByNative.get(key) || []; owners.push(member); ownersByNative.set(key, owners); }
      const relationshipsByParent = new Map<string, NonNullable<RetentionMember['relationships']>>();
      if (records.some(({ session }) => !ownersByNative.get(`${session.provider}:${session.nativeId}`)?.some(member => member.operationId === context.operationId))) {
        const fresh = await context.fresh();
        if (!fresh.complete || (fresh.ancestry?.length || 0) > 20_000) throw new Error('Direct child relationship inspection incomplete.');
        const nodes = retentionNodeMap(fresh);
        for (const { session: child } of fresh.records) {
          if (child.isSubagent !== true || !child.parentId || !child.createdAt || nodeAliases(child).some(alias => fresh.blockedIds?.has(alias))) continue;
          const parent = nodes.get(child.parentId)?.id;
          if (!parent || parent === child.id) continue;
          const relationships = relationshipsByParent.get(parent) || [];
          relationships.push({ id: child.id, provider: child.provider, nativeId: child.nativeId, parentId: parent, isSubagent: true, parentLink: child.parentLink, createdAt: child.createdAt });
          relationshipsByParent.set(parent, relationships);
        }
      }
      const claudeFiles = (member: RetentionMember) => [...member.sidecars || [], { originalPath: member.originalPath, coldPath: member.coldPath!, identity: member.identity }];
      const validateClaudePaths = (member: RetentionMember) => {
        const expected = join(resolve(options!.coldRoot), member.operationId, 'claude', member.nativeId, basename(member.originalPath));
        validateOperationId(member.operationId);
        if (!roots.claude.some(root => within(root, member.originalPath)) || member.coldPath !== expected) throw new Error('Invalid owned Claude cold path.');
        for (const sidecar of member.sidecars || []) if (sidecar.originalPath !== member.originalPath.replace(/\.jsonl$/, '.meta.json') || sidecar.coldPath !== join(dirname(expected), basename(sidecar.originalPath))) throw new Error('Invalid owned Claude sidecar path.');
      };
      const claudeFileReady = async (file: { originalPath: string; coldPath: string; identity: RetentionMember['identity'] }) => {
        const hot = await exists(file.originalPath), cold = await exists(file.coldPath);
        if (cold) return !hot && same(file.identity, await safeFile(file.coldPath, [options!.coldRoot]));
        return hot && same(file.identity, await safeFile(file.originalPath, roots.claude));
      };
      for (const { session } of records) {
        if (!session.filePath || !/^[A-Za-z0-9_-]+$/.test(session.nativeId)) throw new Error('Native transcript identity missing.');
        const owners = await Promise.all((ownersByNative.get(`${session.provider}:${session.nativeId}`) || []).map(local));
        for (const owner of owners.filter(member => member.operationId !== context.operationId)) {
          // A newer revision must not adopt a partially moved original belonging to an older journal.
          // Restored history alone is harmless; only an actually retained original defers this candidate.
          if (owner.provider === 'claude') {
            validateClaudePaths(owner);
            for (const file of claudeFiles(owner)) if (await exists(file.coldPath)) { await safeFile(file.coldPath, [options!.coldRoot]); return undefined; }
          } else if (owner.coldPath) {
            if (!roots.codex.some(root => basename(root) === 'archived_sessions' && within(root, owner.coldPath!))) throw new Error('Invalid owned native archive path.');
            for (const path of [owner.coldPath, `${owner.coldPath}.zst`]) if (await exists(path)) { await safeFile(path, roots.codex); return undefined; }
          }
        }
        const owned = owners.find(member => member.operationId === context.operationId);
        if (owned && (owned.sessionId !== session.id || owned.originalPath !== session.filePath || owned.parentId !== session.parentId)) return undefined;
        const member: RetentionMember = owned ? { ...structuredClone(owned), state: 'intent' } : {
          sessionId: session.id, nativeId: session.nativeId, provider: session.provider, parentId: session.parentId, isSubagent: session.isSubagent, parentLink: session.parentLink, createdAt: session.createdAt, originalPath: session.filePath,
          coldPath: session.provider === 'claude' ? join(resolve(options!.coldRoot), context.operationId, 'claude', session.nativeId, basename(session.filePath)) : join(options!.codexHome, 'archived_sessions', basename(session.filePath)),
          operationId: context.operationId, state: 'intent', identity: await safeFile(session.filePath, roots[session.provider]) };
        delete member.error;
        if (!owned) member.relationships = structuredClone(relationshipsByParent.get(session.id) || []);
        if (session.provider === 'claude') {
          validateClaudePaths(member);
          const sidecar = session.filePath.replace(/\.jsonl$/, '.meta.json');
          if (!member.sidecars?.length && await exists(sidecar)) member.sidecars = [{ originalPath: sidecar, coldPath: join(dirname(member.coldPath!), basename(sidecar)), identity: await safeFile(sidecar, roots.claude) }];
          if (!(await Promise.all(claudeFiles(member).map(claudeFileReady))).every(Boolean)) return undefined;
        }
        planned.push(member);
      }
      let maintenance: CodexMaintenance | undefined;
      const revalidate = async () => !await protectedNow(records, context) && (await Promise.all(planned.filter(member => member.state === 'intent').map(async member => member.provider === 'claude'
        ? (await Promise.all(claudeFiles(member).map(claudeFileReady))).every(Boolean)
        : same(member.identity, await safeFile(member.originalPath, roots.codex))))).every(Boolean);
      return {
        revalidate,
        async preserveOwnership() { if (!await revalidate()) throw new Error('Native retention preconditions changed.'); },
        async moveCold() {
          if (!await revalidate()) throw new Error('Native retention preconditions changed.'); for (const member of planned) await context.commitMember(member);
          for (const member of planned) {
            try {
              if (await protectedNow(records, context)) throw new Error('Native work resumed before cold move.');
              if (member.provider === 'codex') { const row = codexRows(options!.codexHome, [member.nativeId]).get(member.nativeId); if (!row?.archived) { maintenance ||= client(); await maintenance.archive(member.nativeId); } }
              else {
                const destination = await privateDirectory(dirname(member.coldPath!)), disk = (await lstat(destination)).dev;
                for (const file of [...member.sidecars || [], { originalPath: member.originalPath, coldPath: member.coldPath!, identity: member.identity }]) {
                  if (await exists(file.coldPath)) {
                    if (!await claudeFileReady(file)) throw new Error('Existing cold original changed or hot source appeared.');
                    continue;
                  }
                  const source = await safeFile(file.originalPath, roots.claude);
                  if (source.dev !== disk) throw new Error('Cold move requires the same filesystem.');
                  if (!same(source, file.identity)) throw new Error('Native source changed before cold move.');
                  await rename(file.originalPath, file.coldPath); await sync(dirname(file.originalPath)); await sync(destination);
                }
              }
              const observed = await coldInspection([member]); if (!observed.complete || observed.members[0]!.state !== 'cold') throw new Error(observed.issues.join('; ') || 'Native cold move conflicted.'); Object.assign(member, observed.members[0]);
            } catch (error) { member.state = 'conflict'; member.error = error instanceof Error ? error.message : 'Native cold move failed.'; }
            await context.commitMember(member);
          } return structuredClone(planned);
        },
        async sources(members): Promise<RetentionSourceFile[]> {
          const files: RetentionSourceFile[] = [];
          for (const member of members.filter(value => value.state === 'cold')) {
            for (const file of [{ originalPath: member.originalPath, coldPath: member.coldPath! }, ...member.sidecars || []]) {
              await safeFile(file.coldPath, member.provider === 'claude' ? [options!.coldRoot] : roots.codex); const root = roots[member.provider].find(value => within(value, file.originalPath)); if (!root) throw new Error('Original native root missing.');
              files.push({ path: file.coldPath, originalPath: file.originalPath, root, nativeId: member.nativeId, provider: member.provider, provenance: member.provider === 'codex' ? 'native-archive' : 'cold-original' });
            }
          } return files;
        },
        async release() { await maintenance?.close(); },
      };
    },
    async files(records) { const files = new Map<string, RetentionSourceFile>(); for (const { session } of records) { if (!session.filePath) throw new Error('Native transcript path missing.'); await safeFile(session.filePath, roots[session.provider]); const root = roots[session.provider].find(value => within(value, session.filePath!))!; const prior = files.get(session.filePath); if (prior && (prior.nativeId !== session.nativeId || prior.provider !== session.provider)) throw new Error('Conflicting transcript identity.'); files.set(session.filePath, { path: session.filePath, root, nativeId: session.nativeId, provider: session.provider }); } return [...files.values()]; },
    // Comes every half minute and the listing waits for it: a reading that fails is left to the next one.
    inspectCold: members => coldInspection(members, inspectOnce),
    async restore(_manifest, operationId, members, context) {
      configured(); validateOperationId(operationId); if (!context) throw new Error('Restore admission context required.'); const result: RetentionMember[] = []; let maintenance: CodexMaintenance | undefined;
      try {
        for (const saved of members) { const member = structuredClone(saved);
          try {
            // First: waiting for the records to be read in full brings back nothing that is gone.
            if (await gone(member)) throw new Error(RESTORE_REFUSED.missing);
            const fresh = await context.fresh(); const processes = await inspect(); if (!fresh.complete || !processes.complete) throw new Error(RESTORE_REFUSED.unread);
            // The reading that allows it holds until it is done: on a busy computer another may not be had, and would make a finished restore a failed one.
            const allowed = async () => processes;
            const clear = (aliases: string[]) => {
              if (aliases.some(alias => fresh.protectedIds.has(alias) || processes.activeIds.has(alias))) throw new Error(RESTORE_REFUSED.active);
              if (aliases.some(alias => fresh.blockedIds?.has(alias))) throw new Error(RESTORE_REFUSED.unclear);
            };
            clear([member.sessionId, `${member.provider}:${member.nativeId}`]);
            if (member.provider === 'claude') {
              if ((fresh.ancestry?.length || 0) > 20_000) throw new Error('Native ancestry exceeds metadata budget.');
              const records = retentionNodeMap(fresh); const seen = new Set<string>([member.sessionId]); let parent = member.parentId;
              while (parent) {
                const node = records.get(parent);
                clear([parent]);
                if (!node) break; // Missing role/ancestry must not prevent restoration of an owned original.
                clear(nodeAliases(node)); if (seen.has(node.id)) throw new Error(RESTORE_REFUSED.unclear);
                seen.add(node.id); parent = node.parentId;
              }
            }
            if (member.provider === 'codex') {
              const observation = await coldInspection([member], allowed); if (!observation.complete) throw new Error(observation.issues.join('; '));
              if (observation.members[0]!.state !== 'restored') { maintenance ||= client(); await maintenance.unarchive(member.nativeId); }
            } else {
              // The record keeps its paths; only the files are looked for where this home has them.
              const stored = await local(member);
              if (!stored.coldPath || !within(options!.coldRoot, stored.coldPath)) throw new Error('Invalid managed restore path.');
              const files = [{ originalPath: stored.originalPath, coldPath: stored.coldPath, identity: stored.identity }, ...stored.sidecars || []];
              // Preflight every member before publication. Partial moves can be repaired without replacing a hot source.
              for (const file of files) {
                if (!roots.claude.some(root => within(root, file.originalPath)) || !within(options!.coldRoot, file.coldPath)) throw new Error('Restore outside approved roots.');
                const folder = await standingFolder(file.originalPath);
                if (await realpath(folder) !== folder) throw new Error('Unsafe native restore parent.');
                const hot = await exists(file.originalPath), cold = await exists(file.coldPath);
                if (cold) await safeFile(file.coldPath, [options!.coldRoot]);
                if (hot) {
                  const current = await safeFile(file.originalPath, roots.claude);
                  // Back in its place with no copy here, it is the original, whatever was written to it since.
                  if (cold && !sameFile(current, await safeFile(file.coldPath, [options!.coldRoot]))) throw new Error(RESTORE_REFUSED.occupied);
                }
              }
              const now = new Date();
              for (const file of files) {
                const cold = await exists(file.coldPath);
                // Claude Code removes a project's folder once it holds no conversation.
                if (cold && !await exists(file.originalPath)) { await mkdir(dirname(file.originalPath), { recursive: true, mode: 0o700 }); await link(file.coldPath, file.originalPath); }
                else if (cold && !sameFile(await safeFile(file.originalPath, roots.claude), await safeFile(file.coldPath, [options!.coldRoot]))) throw new Error(RESTORE_REFUSED.occupied);
                // As it starts, it also removes every record not written for 30 days (`cleanupPeriodDays`). One brought back
                // counts from now, before its other name goes.
                await utimes(file.originalPath, now, now);
                if (cold) { await sync(dirname(file.originalPath)); await unlink(file.coldPath); await sync(dirname(file.coldPath)); }
              }
            }
            const restored = await coldInspection([{ ...member, state: 'intent' }], allowed); if (!restored.complete || restored.members[0]!.state !== 'restored') throw new Error('Native restoration not confirmed.'); member.state = 'restored'; delete member.error;
          } catch (error) { member.state = 'conflict'; member.error = error instanceof Error ? error.message : 'Native restore failed.'; }
          await context.commitMember(member); result.push(member);
        }
      } finally { await maintenance?.close(); } return result;
    },
  };
}
