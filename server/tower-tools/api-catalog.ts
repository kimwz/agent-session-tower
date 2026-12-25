import { OPERATIONS } from '../../shared/api/operations.js';
import { issueRequest } from '../../shared/issues.js';

/**
 * The routes the owner's pages use, for the model. The master calls exactly these routes, so anything the pages can
 * do it can do unless a route below is explicitly owner-only. `/api/v1` operations are listed from their own definitions.
 */
const ROUTES = `
State
- GET /api/snapshot — everything the canvas shows: sessions (id, provider, cwd, title, status, lastMessage), runs (status, prompt; no output), autoPrompts, groups, repositories, triggers overview, providers.
- GET /api/sessions/{id}?limit=&before=|after= — a conversation's messages (newest last) and the session: the newest page, the one ending at \`before\`, or the one going on from \`after\` (a joined computer on an older version ignores \`after\` and answers the newest page).
- GET /api/session-search?q=&days=&provider=&cwd=&cursor= — the owner's sidebar search of what conversations say; agents are refused and use sessions.search.
- GET /api/attachments/{id} · GET /api/chat-images/{id} — a file attached to a message, an image shown in a conversation.

Sessions and work
- POST /api/sessions {provider:"claude"|"codex", cwd, prompt, title?, model?, effort?, modelRole?:"master.worker"} — start a new session with a first request. With modelRole, provider may be omitted and missing model fields use that role; explicit fields win.
- POST /api/sessions/{id}/messages {prompt, model?, effort?} — send a message to a session (queued if it is working).
- POST /api/sessions/{id}/title {title} · POST /api/sessions/{id}/(close|reopen) {} · POST /api/sessions/{id}/acknowledge {} (mark a finished turn seen)
- GET /api/sessions/{id}/compaction — the conversation's latest compaction (state, progress, newSessionId, the new session's model/effort) or null. POST /api/sessions/{id}/compaction {} and POST /api/sessions/{id}/compaction/cancel {} are the owner's compact button only; master, local agents and run-capability callers are refused.
- POST /api/runs/{runId}/cancel {} — stop a running request. Only when the owner asked to stop it.
- POST /api/runs/{runId}/steer {} — insert a queued message into the running turn now.
- POST /api/runs/{runId}/resume {} — a queued run with scheduled.resume "limit" waits for the provider's usage limit to reset (scheduled.at); start it now, only when the owner asked. Cancel takes it back.
- POST /api/runs/{runId}/dismiss {} — hide a failed run.
- POST /api/runs/{runId}/approvals/{approvalId} {decision:"allow"|"deny"} or {answers:{[question]:{answers:[...]}}} or {action:"accept"|"decline"|"cancel", content} — the approval id as the run gives it, URL-encoded.
- POST /api/auto-prompts {requestId(uuid), provider, prompt, cwd?, sessionMode?:"new", targetSessionId?, model?, effort?, modelRole?:"master.worker"} — with modelRole, provider may be omitted; role model defaults apply only to new sessions. Let Tower route a task to the right project/session. GET /api/auto-prompts/{id} · POST /api/auto-prompts/{id}/cancel {}
- Register an issue in a project's repository: POST /api/sessions in that folder with a short title ("이슈 등록: …") and the prompt ${JSON.stringify(issueRequest('<the issue as the owner described it>'))}; the session analyses it and files it.

Folders, git, files, terminals
- POST /api/groups {cwd, title?, pinned?, hidden?} — folder name, pin, hide.
- POST /api/repositories {cwd, action:"refresh"|"pull"|"push"}
- GET /api/workspace/tree?cwd=&path= · GET /api/workspace/file?cwd=&path= · GET /api/workspace/media?cwd=&path= (image, video or audio bytes; Range) · POST /api/workspace/file {cwd, path, content, revision|null} · POST /api/workspace/directory {cwd, path}
- GET /api/workspace/changes?cwd= — the files the folder's git repository says changed since its branch left the base (upstream or default branch), untracked ones included. GET /api/workspace/changes/file?cwd=&path=&from=&base= — one file's unified diff (from: a renamed file's old path, base: the list's base commit, both as listed). GET /api/workspace/changes/edited?cwd=&session= — which files in the folder that conversation changed with its edit tools.
- GET /api/workspace/terminals?cwd= · GET /api/workspace/terminals/all (every shell open on this computer, with its folder) · POST /api/workspace/terminals {cwd, cols, rows} · POST /api/workspace/terminals/{id}/input {data} · POST /api/workspace/terminals/{id}/resize {cols, rows} · POST /api/workspace/terminals/{id}/close {} (read a terminal's recent output with terminal_read)

Skills and guidance
- GET /api/skills?cwd= — skills (where each applies, pinned), Tower-kept skills, proposals, notes, settings, and guidance {owner, revision}. GET /api/skills/detail?dir=&cwd= — one skill's files. GET /api/skills/summary — ready proposals.
- POST /api/skills/save {name, description, body, targets:{all:true}|{projects:[cwd]}, pinned?, proposalId?} — a new Tower skill; edit one with {dir, revision, name, description, body, targets?, targetsRevision?}.
- POST /api/skills/pin {dir, pinned, cwd?} · POST /api/skills/assign {dir, targets, targetsRevision?} — the projects a Tower skill applies to.
- POST /api/skills/(link|merge|adopt) {dir, cwd?} — link a skill where it applies, merge duplicate folders, take an outside skill into Tower.
- POST /api/skills/delete {dir, cwd?} · POST /api/skills/dismiss {id} (a proposal) · POST /api/skills/settings {enabled?, provider?} (automatic proposals) · POST /api/skills/backfill {days?}
- POST /api/skills/guidance {owner, revision} — the owner's guidance every agent gets (revision from GET /api/skills).
- POST /api/skills/export {dirs:[dir], guidance?} → the bundle file · POST /api/skills/import-plan <the bundle file itself as the body> → what each skill would do · POST /api/skills/import {bundle, choices:[{index, action:"add"|"replace"|"skip", cwd?}]} — cwd is the project folder, required for a project skill (the plan lists each skill's scope)

Other computers (joined to this one)
- Any route above for a joined computer: pass node:"<32-hex id>" (it goes to /api/nodes/{node}/...). Their ids are in GET /api/link (nodes).
- GET /api/link — this computer's link: hub, nodes, controllers, exclusions. GET /api/link/changes
- POST /api/link/hub {enabled?, port?} · POST /api/link/invite {} · POST /api/link/join {code} · POST /api/link/nodes/{id} {label} · POST /api/link/nodes/{id}/(update|remove) {} · POST /api/link/nodes/{id}/follow {follow} (호스트 설정 따르기) · POST /api/link/nodes/{id}/clone {url} (a repository into a new folder there; it must follow this Tower) · POST /api/link/nodes/{id}/workspace {} (its ~/Workspace as a project folder, to open a terminal and sign in) · POST /api/link/controllers/{id}/remove {}
- GET /api/remote/exclusions · POST /api/remote/exclusions {add}|{remove}|{reset:true} · POST /api/nodes/{node}/view {cwd, pinned?, hidden?}

Slack, public agents, notifications, fast judgments
- GET /api/slack/summary — the connection, tone, rules, and every Slack conversation without its messages (id, title, status, sessionId, replied, replyCount, start of the reply). GET /api/slack/event?id= — one whole conversation: thread, prompt, follow-ups, replies and their requestKey. GET /api/slack is all of them whole, several MB; do not read it.
- POST /api/slack/(connect|disconnect|settings|rules|tone/collect|tone/save|replies/approve)?view=none — without view=none the answer is that whole overview.
- GET /api/public-agents · GET /api/public-agents/conversation?agent=&id= · POST /api/public-agents/(create|update|password|rotate|delete|reset|delete-conversation|listener)
- GET /api/notifications · POST /api/notifications/(update|remove|test) {id,...} · POST /api/notifications/subscribe (needs the owner's browser)
- GET /api/decisions · POST /api/decisions/settings {provider?, apiKey?|null, features?} · POST /api/decisions/test {}
- POST /api/auto-prompt-suggestions {prompt, provider, cwd?, node?} — where Auto Prompt would send a request.

Master agent (not for the master itself)
- GET /api/master · GET /api/master/state · POST /api/master/start {provider, text, model?, effort?, replace?} · POST /api/master/release {} · POST /api/master/settings {...}
- GET /api/master/voice/voices · GET /api/master/voice/timings · POST /api/master/voice/preview {voiceId}

Backup (the owner and their local agents; never the master)
- GET /api/backup · POST /api/backup/settings {remote:{endpoint, bucket, prefix, region?, accessKeyId, secretAccessKey?}, passphrase?, intervalHours, keep, ...} · POST /api/backup/(run|test|remote) {}
- POST /api/backup/export {passphrase} · POST /api/backup/remote/download {key} — the encrypted file. POST /api/backup/restore/check {file, passphrase} → {id} · POST /api/backup/restore/(apply|cancel) {id}

Session retention (owner pages only; master, local agents and run-capability callers are refused)
- GET /api/retention — policy status, migration grace, provider safety gates, protected/deferred counts, journal entries and child choices. This read does not run a sweep or change files.
- POST /api/retention/check {} — observe current records under the worker's policy. Blocked providers keep original files, listings and scan load; checking does not automatically create backups.
- POST /api/retention/(archive|backup) {id:sessionId} — archive requests require a proven inactive child; backup explicitly copies an eligible retention candidate and retains originals. Close session remains hide-only. Active/pending work is protected, including descendants.
- GET /api/retention/bundles/{bundleId} — a cold manifest. GET /api/retention/bundles/{bundleId}/files/{fileName} — bounded original JSONL preview with truncated status; fileName must be a manifest file named file-N.gz. Reading never restores a native session.
- POST /api/retention/restore {id:bundleId} — explicit restore only when the provider's reservation/restore contract is supported; blocked providers never receive a restore command.
- POST /api/retention/export {id:bundleId, cwd, path} · POST /api/retention/import {id:"import", cwd, path} — separate versioned cold directory export/import with manifest hashes and journal. cwd must be a registered workspace, path a relative directory without traversal or symlinks; export destination must be empty. Cold bundles are not included in settings backups. These return JSON status, not a file download.

Storage diagnostics/recovery
- GET /api/storage/status — the worker's storage diagnosis and admission status; available while sessions are held.
- All storage POST routes below are owner pages only; master, local agents and run-capability callers are refused.
- POST /api/storage/runs-receipt {commandId} — owner pages only: resolve the pending admission by its existing fixed receipt ID; creates no new command ID, starts no provider and resends no work. Existing startup/admission holds remain in force. This mutation is unavailable to agent tools.
- POST /api/storage/retry {} — explicitly retry storage startup.
- POST /api/storage/snapshot {} — snapshot admitted storage. POST /api/storage/adopt {snapshotId, reason} — adopt a snapshot under a recovery hold.
- POST /api/storage/reconcile {barrierId, scopes:[string], by, evidence} — reconcile named recovery scopes with owner evidence.

Todos (this computer's; turns Tower runs also have the simpler tower_todos tools: todos_list, todos_add, todos_complete, …)
- GET /api/todos — projects, sections, labels, open tasks and their links. GET /api/todos/tasks/{id} — one task with its sub-tasks, comments, attachments, completions and links. GET /api/todos/search?q=&completed=1 · GET /api/todos/completed?projectId=&before=&limit=
- POST /api/todos/ops {requestId(uuid), ops:[…]} — changes applied together or not at all: task.create|update|move|complete|uncomplete|delete|restore, link.create|delete, project.*, section.*, label.*, comment.*, file.delete|restore. New items take ids you choose (letters, digits, - or _).
- POST /api/todos/github/import {request:{requestId, ops}, taskId} — the same request, whose task.create (id taskId) has a GitHub issue address as its whole title: that issue comes in as a todo synced with it, or the todo already synced with it is named.

Account and Tower (this computer only)
- GET /api/auth/overview · POST /api/auth/unblock {ip} (the login password, which also opens the secret vault, is changed only on the owner's own page)
- POST /api/tower/update {version?} — background-service installs. POST /api/runner/force-update {} — update the execution worker now (running turns wrap up first).
`.trim();

/** Routes whose answer or body is a whole file: an agent sends them with curl (see the local tools' guide), not through a tool result. */
export const FILE_ROUTES: readonly string[] = ['/api/backup/export', '/api/backup/remote/download', '/api/backup/restore/check', '/api/skills/export', '/api/skills/import-plan', '/api/skills/import',
  '/api/attachments/{id}', '/api/chat-images/{id}', '/api/workspace/media'];
/** Whether a route (without its query) is one of the file routes. */
export function isFileRoute(route: string): boolean {
  return FILE_ROUTES.some(file => file.endsWith('/{id}') ? route.startsWith(file.slice(0, -'{id}'.length)) && !route.slice(file.length - '{id}'.length).includes('/') : route === file);
}

function operations(): string {
  return Object.entries(OPERATIONS).map(([name, definition]) => `- POST /api/v1/${name} — ${definition.summary}${definition.write ? '' : ' (read)'}`).join('\n');
}

export function apiCatalog(): string {
  return `${ROUTES}\n\nTower operations (the body is exactly the operation's input)\n${operations()}`;
}
