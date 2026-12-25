# Using Agent Session Tower

## Start

Install Node.js 22.22.3 or later (22.x), 24.15.0+ or 26.0.0+, npm, and Git. Install and sign in to Claude Code, Codex, or both on the machine whose sessions you want to view. Their commands must be available on `PATH` to start or continue work from Tower.

```sh
npx --yes github:kimwz/agent-session-tower
```

This installs from GitHub and builds the web UI on the first run. No npm registry release is required. The server opens your browser at http://localhost:8000. Keep the terminal running; press `Ctrl+C` to stop.

To install the command for regular use:

```sh
npm install --global github:kimwz/agent-session-tower
agent-session-tower
```

The examples below use that installed command. You can also replace it with `npx --yes github:kimwz/agent-session-tower`.

## CLI options

```sh
agent-session-tower doctor
agent-session-tower --port 8001
agent-session-tower --no-open
agent-session-tower --state-dir /path/to/tower-state
agent-session-tower --help
```

`doctor` checks for the provider commands and reports the session directories. The default port is `8000`; the default bind address is `127.0.0.1`.

## Staying up to date

Install Tower as the background service to keep it current by itself:

```sh
agent-session-tower service install --port 8000
```

The service starts at login on macOS, and at boot with systemd on Linux. Joining another computer's Tower installs it the same way. If you already started Tower yourself, `service install` stops only that web server, and the service takes over: running agents and terminals go on. If the service does not come up as the new version with the running agents, it is stopped and the Tower you started is started again the same way.

- **Tower.** The service checks for the latest release every 30 minutes. It installs the release beside the running version, checks that it starts, and switches only the web server to it. It keeps the new version only once it answers again and has reconnected to any controlling computer; otherwise the previous version runs again. A version that failed is tried again after 1, 2, 4, 8 and 16 hours, then once a day; a newer release is tried at once. An update you ask for yourself is tried at once and does not move this schedule. A computer another Tower controls follows that Tower's version instead of moving ahead of it.
- **Claude Code and Codex.** The Tower on the default state directory checks every three hours whether each CLI is behind its latest npm release. Only these installs are updated:
  - Claude Code's native install, with `claude update`. It keeps each version separately and switches between them atomically.
  - A global npm install of Claude Code or Codex. npm reinstalls it in the same prefix and is never interrupted. If the CLI no longer starts afterwards, the previous version is put back; if that fails too, the sidebar shows the command that reinstalls it.

  An update starts only while Tower has no run of that CLI starting or running and no Auto Prompt or Slack routing call using it; new ones wait until it finishes. A global npm install, which replaces files as it goes, also waits until no conversation of that CLI is working anywhere, in a terminal included. A CLI you start in a terminal while an update runs is not held back. When Tower runs as root, it updates only a CLI, Node and npm that only root can change. Other installs, such as Homebrew or a manual download, are left alone and shown as not updated automatically.
- **What you see.**
  - The sidebar shows each CLI's version, and whether it is updating, waiting, or failed with the next retry time.
  - The header shows a Tower update that failed and when it runs again.
  - For a Tower you started yourself, the header shows a button that copies the `service install` command for the new release.
  - **Remote computers** shows the same for each joined computer.
  - Details are in `logs/update.log` and `logs/tool-update.log` in the state directory.

Set `TOWER_AUTO_UPDATE=off` in Tower's environment to turn all of this off, for example for a development instance. The service keeps the setting.

## The canvas

Projects group sessions by their working folder. Open a session node to read its conversation. Subagents are grouped with their parent; independently forked sessions remain separate.

Choose **한국어 / English** in the top bar to switch the interface language. The first visit follows your browser language, and your choice is remembered in that browser. Conversation text, session titles, and folder paths stay as written.

Use **새 세션** (New session) to choose a provider, existing absolute folder path, optional title, and first request. A project's **+** button preselects its folder. Rename or pin a project from its header, and select manual layout to drag projects and session cards. Layout preferences are stored in that browser; custom names, project pins, and hidden sessions are stored on the server.

Search and provider, time, and status filters narrow the graph. Blue **새 활동** (New activity) indicators mark unread conversation updates. **세션 종료** hides a session and its children; it does not stop their work or delete native history. Hidden sessions can be reopened from **종료한 세션**.

## Todos

**할 일** (Todos) beside **캔버스** in the top bar switches to a full-page todo list (**1** and **2** switch between the canvas and the todos wherever you are not typing); it opens on **전체** (All) unless the address names a list, and the address keeps the view (`?view=todo`), so reload and back return to it, and the canvas keeps its place while you are away. Todos stay on the computer whose Tower you open; a joined computer's Tower has its own.

- The sidebar holds **전체** (All), **관리함** (Inbox), **오늘** (Today: overdue and due today), **다가오는** (Upcoming), labels, projects (up to three levels, colors, favorites, archive) and search. A project's or label's **⋯** menu moves it up or down; a project's also moves it under another project (**상위 프로젝트 바꾸기**, keeping three levels). An archived project opens read-only under **보관된 프로젝트**, with **보관 해제** (Unarchive) in its banner.
- **전체** (All) shows every project at once: the Inbox, then each project in the sidebar's order (a sub-project on its own, after its parent), each in its own frame with its section columns as its own board shows them; its **섹션 없음** (No section) column shows only when it holds tasks, or when the project has no sections. Archived projects and sections, completed and deleted tasks stay out. Each column shows its first three cards; **더 보기** opens the rest and **접기** folds them again. Drag a card to any project's section to move it there with its sub-tasks: on a card it takes that card's place, and on a column's empty space or a folded column it goes first. Section headers move only among their own project's sections. Its calendar shows every project's tasks.
- Search shows open tasks; **완료 포함** (Include completed) adds the completed ones, faded, in a column of their own.
- **보드** (Board) shows a project's sections as columns, Today as overdue/today, and Upcoming as days; drag cards between columns to change section, date or priority, and drag section headers to reorder. Within a date (Today, Upcoming, a label's dates) drag cards to put that date's tasks in your own order; it holds until the task's date changes. A section's menu collapses it (its header and count stay, and cards still drop on it, first in the section) or archives it; **보관된 섹션 N** shows archived sections read-only, and their tasks leave the date lists. Drop files from your computer on a card to attach them to that task. On a phone one column shows at a time; press and hold a card to drag it. A card's open sub-tasks show under it; fold them and the card stays folded after a reload. The arrow keys choose a card (as the mouse does), **Enter** opens it, **E** completes it and **Esc** lets it go.
- **캘린더** (Calendar) shows a month or a week (three days on a phone) with a time grid. Drag tasks to another day or time, drag a block's lower edge to change its duration, click an empty slot to add a task there, and drag undated tasks from **날짜 없음**. The small circle beside a task completes it. Later dates of repeating tasks show faded and read-only. Completed tasks show where they were completed: as dots beside a month day's number, in two lines at most and in their project's color (grey for the Inbox; hover for the title, click to open the task, `+n` for the rest), or at their completion time in the week's grid. **표시** (Display) → **완료한 작업 표시** (Show completed tasks) turns them off for that list; it is on by default. **B** shows the board and **C** the calendar; pressed again where it already is, each goes back to the other one. **W** and **M** show the calendar by week or month; pressed again on the calendar already showing it, each goes back to the other one (**Shift V** switches board and calendar). A held key does not switch back and forth.
- **Q** opens quick add. It reads `#project`, `/section`, `@label`, `p1`–`p4`, `{deadline}`, dates and times such as `내일 오후 3시`, `10월 20일`, `next fri 15:00`, durations such as `1시간`, and repeats such as `매일`, `평일`, `매주 월,수`, `매월 15일`, `3일마다`, and `완료 후 3일마다` (counted from completion), with a start and an end such as `매주 월 10월 20일부터 12월 31일까지` (`starting oct 20 until dec 31`). Recognized words are listed under the field; the × on one turns it back into plain text. Attach files with the paperclip, by pasting (images too; a paste that carries text pastes the text) or by dropping them on the dialog: they upload to the new task once it is saved.
- Clicking a task opens its details on the right; clicking the page's empty space closes them. With the master agent's conversation open over the page, that click closes the conversation first, as on the canvas (and as **Esc** does); such a click only closes, so an empty calendar day then adds nothing. The most used properties (date, priority, labels, project) come first; a deadline or duration shows once set, and is added from the small links under them.
- A task has a description (Markdown), date and time, repeat, deadline, duration, priority, labels, sub-tasks (four levels), comments and attachments (up to 100 MB each; images show a preview in their own shape and open full size, videos and audio play in place). Paste or drop files anywhere in the details to attach them to the description (in the comment box, to the comment). Drag a sub-task's grip to reorder it among its siblings; the details' **⋯** menu moves the task under another task (**다른 작업 아래로 옮기기**) or out of its parent (**하위 작업에서 빼기**).
- A task's menu (on its card or in its details) also has **복제** (Duplicate: the task with its open sub-tasks, labels and description, right after it; up to 500 tasks at once) and **링크 복사** (Copy link: an address that opens the task). A repeating task's details list its past completions under **완료 기록**; the activity names what a change touched (for example "날짜·우선순위를 고쳤습니다").
- **다음** (Next) links say which task comes after which. They only order work: either task can be done first. **완료 및 후속작업** (Complete and add next, **Shift E**, or press and hold the check circle on a phone) completes a task and adds the next one in one step.
- **⌘Z** or a toast's **되돌리기** (Undo) takes back a change. Deleted tasks, sections, projects and attachments come back with the toast's **되돌리기** or **⌘Z**; they are removed for good after 30 days.
- **V** opens a list of lists under the title: **0** 전체, **1** 관리함, **2** 오늘, **3** 다가오는, and **4**–**9** the first six projects in the sidebar's order. A number goes there at once; the arrow keys and **Enter** choose one too, and **Esc**, **V** or a click outside close it.
- More keys: **N** adds the task that comes after the chosen one, **G A**, **G T**, **G U** and **G I** go to All, Today, Upcoming and the Inbox.
- Automatic backups include todos and their attachments; an exported backup file includes the todos but not attachment contents.
- **Issue masters.** A task's details have two tabs, **상세** (Details) and **채팅** (Chat). The first message you send in **채팅** starts an issue master: a master just for that task, with the same tools and powers as the master agent, which reads the task (description, sub-tasks, comments and attachments) before it starts. Its conversation then fills the tab like any chat, with approvals, attachments and stop. Its model is **Settings → Model → 이슈 마스터** (`todo.master`). A card shows its issue master at its right (grey while it waits, in colour while it works; a mouse over a card without one offers the chat). While the issue master or work it handed out (a session it started, a message it sent, an Auto Prompt) is still running, the card wears the canvas's moving border and the icon shows how many handed-out tasks are running, and the canvas marks the sessions an issue master made with the task's title. It leaves a comment with its results; completing the task is yours. Completing the task for good or deleting it hands the issue master and the sessions it made on this computer (directly, through Auto Prompt, or by the sessions it made in turn) to retention: work still running finishes, then within a few minutes they move to compressed storage and leave the canvas and Tower's scans, so finished issues do not weigh on Tower. A session it only continued (an Auto Prompt that picked an existing conversation, a message it sent) is left as it is. Sessions it made on a joined computer follow that computer's normal retention. Reopening the task brings the issue master back from compressed storage. Masters can ask each other: a message one master sends to another master's conversation shows who sent it (**메인 마스터** or **이슈마스터**, linking to its task), never counts as your word (it cannot answer approvals that are yours to decide, nor undo your stop), and the receiving master sends its final result back with `master_reply`, which reaches the asking master's current conversation as a report.
- Every agent Tower runs (your turns, the master's conversations, triggers, Slack and GitHub work, public agents, agents' own work, turns another computer started here) gets the `tower_todos` tools for this computer's todos: it can list, search, add (in Quick Add words), complete, complete and add the next, reopen, change, comment on and delete todos, and make any other change the page can. A comment can carry screenshots, screen recordings or audio from that computer (`todos_comment` with `files`), and agents are asked to attach real before/after captures of visible work when they have them, so a todo shows its result to you from any device. Claude and Codex call them without asking. A turn handed to the open Codex app runs with that app's own tools, without Tower's.

## Existing sessions and new work

Tower reads native history directly from:

- `~/.claude/projects/**/*.jsonl`
- `~/.codex/sessions/**/*.jsonl`
- `~/.codex/archived_sessions/**/*.jsonl`

Custom `CLAUDE_CONFIG_DIR` and `CODEX_HOME` locations are supported. CLI credentials stay on the host machine. Account usage uses native Codex account APIs and the existing Claude Code OAuth credential; credentials are not sent to the browser or copied into Tower's state directory.

Status combines native lifecycle events, live process signals, and recent log activity. Some CLI versions provide fewer signals, so a status may be inferred; the UI's status explanation distinguishes this. macOS and Linux (with systemd for the background service) are verified; the test suite runs on both. Windows is not currently supported.

Sending a request continues the same native session. Claude sessions resume through the CLI. Codex sessions use the existing local app server when available, or an app-server process started by Tower when the session is no longer owned by another writer. Busy sessions queue requests; unavailable app-server connections may leave them waiting until the original session is released. Tower keeps one active request per session; independent sessions can run concurrently.

Subagent records without an independently resumable session ID are viewable through their parent. Existing terminals or desktop apps may need a refresh or resume to show changes made from the web. Claude Code does not list sessions started from Tower in its `claude --resume` picker; use the terminal button in the chat header to copy a command that resumes the session by ID in its project folder. Usage is billed through the existing provider account.

### Tool approvals

Every turn you start from Tower, or that your agents hand off through Tower's tools, runs in the provider's automatic approval mode. This covers the chat, new sessions and Auto Prompt, on this computer and on joined computers. Claude Code starts with `--permission-mode auto`, where its classifier decides which actions go ahead. Codex hands approval requests to its automatic reviewer (Approve for me), which judges sandbox escalations; the sandbox itself stays as configured.
- Tower never bypasses permissions or turns approvals off: the provider's own automatic mode decides.
- Codex keeps the automatic reviewer with the thread. Later requests in that session use it too, including requests sent from the Codex app. A turn forwarded to an open Codex desktop session asks the app for the automatic reviewer the same way.
- Where the automatic mode is not available, the turn still runs, the chat says so at the top of its output, and approvals wait for you. For example, Claude Code's auto mode may not be offered for your plan or model, and an older Codex may not support automatic review.

Triggers and Slack workflows follow their own **승인** setting. When one continues a Codex conversation that you have already sent turns to from Tower, the thread's automatic reviewer applies there as well. The separate Auto Prompt router runs with execution tools disabled, so it can only select a destination.

When a Tower-launched session still needs permission, the chat shows the requested tool and its input with **Allow once** and **Deny** buttons. Codex can also request additional filesystem or network access for the current turn; those requests show **Allow for this turn** and the requested access. Neither decision saves a permission rule or changes your global settings. The execution stays open while waiting. Canceling the run or stopping Tower clears its pending approvals, and an expired request cannot be approved later.

Codex approvals from verified child agents appear in the parent conversation with the requesting agent's name. Each pending request is answered separately; a child approval or child completion does not end the parent task. Requests from unrelated conversations or finished turns cannot be approved.

Codex questions show their choices and, when allowed, a text input. MCP connector requests can show a form or a link to an external flow. Complete the requested fields or follow the link yourself, then submit or decline the request. Tower supports the standard MCP form fields: text, numbers, booleans, and single or multiple selections. Unsupported form schemas remain visible for inspection and can be declined or canceled, but cannot be submitted. These controls do not automatically choose answers, open external links, or grant persistent permissions.

For work sent to an already open Codex desktop session, its original app continues to handle approvals. Check that app when it is waiting for permission. Explicit provider deny rules still apply.

You can upload up to 10 original files per request without a fixed file or total size limit. Disk space, network availability, and filesystem limits still apply. Tower transfers files in small chunks and sends only file references with the chat request. PNG, JPEG, GIF, and WebP images that fit the native image budget use image input; larger images and other files are provided as local copies. Accepted files remain on the host so the conversation can keep referencing them. If an upload fails, the draft retains its files and a retry resumes the upload. Unsubmitted uploads expire after 24 hours.

## Auto Prompt

Use the sparkle button in the upper-right corner of a machine or project box to open **Auto Prompt**. The machine button selects **Auto**; a project button selects that folder. On the canvas, **Shift+P** also opens it with **Auto** selected, regardless of the Korean or English keyboard layout. The shortcut does not interrupt text entry or another dialog, and reopening an unresolved request preserves its destination.

Choose a folder on the left and the **Claude** or **Codex** icon on the right. The selected icon is colored; the other is gray. Then enter a request. File attachments, image paste, drag and drop, and **Ctrl/Cmd+Enter** work as in chat. Plain Enter inserts a newline.

With **Auto**, a separate routing agent first chooses from Tower's known project folders and the repositories in `~/Workspace`, then considers sessions in that folder. When the request names a repository this computer does not have (a link or `owner/repo`), Tower clones it into `~/Workspace` first. Selecting a folder skips the first step. The router's model is set by the **Auto Prompt routing** role in **Settings → Model** (by default it follows the request's provider) and uses your existing native sign-in. Routing consumes provider usage in addition to the eventual task. It does not change the model of the session receiving your request.

The router considers session titles, recent conversation, pending requests, and available context usage. It prefers the same session for a continuation. A new subject normally starts a new session; an idle session with useful project context can also be reused when its known context usage is **30% or less**. This percentage is context used, not account quota. When a native record does not supply the context window size, Tower does not assume that it is below 30%. Hidden sessions and subagents are excluded, and the chosen provider and folder are enforced.

The dialog shows the routing stage, chosen folder and session, and the reason. **Open conversation** takes you to the actual task. Existing busy sessions receive continuations through the normal queue. You can cancel while the router is deciding; once the request has been sent, use the conversation's normal stop control. Closing the dialog does not cancel the request.

Tower validates the selection again before sending the original prompt and attachments. If the destination changed, the model returned an invalid choice, or a folder could not be determined, it reports the problem without submitting elsewhere. Retrying an uncertain connection uses the same request ID. Interrupted routing requests are not automatically replayed after a server restart.

See [Auto Prompt architecture and API](auto-prompt.md) for integration details.

## Skills

Skills keep the ways you often work (how a new feature is designed and reviewed, how a code review is done, how a project is deployed) so Claude Code and Codex handle the same kind of request the same way without being told again. They are standard `SKILL.md` folders both agents load by themselves, inside and outside Tower.

- **Settings → Skills** lists the skills kept in Tower, with every other skill on this computer behind its ⋯ menu; **이 폴더의 스킬** in a project folder's menu lists the skills usable there: that project's own (from its folder up to its repository root) and the global ones.
- **새 스킬** keeps the skill in Tower's own folder, `<state>/skills`, and links it into `~/.agents/skills` (Codex) and `~/.claude/skills` (Claude Code); a project skill is linked into the project's `.agents/skills` and `.claude/skills`, and those links are listed in the repository's `.git/info/exclude`. Editing keeps any frontmatter Tower does not manage. Deleting moves the folder to `<state>/skills-trash`.
- **타워로 옮기기** moves a skill kept elsewhere into Tower's folder and leaves a link in its place, so the agents keep using it. A move that stops half way is finished or undone at the next start.
- **지침**: your own guidance, kept in `<state>/guidance/owner.md`, is given to every Claude Code and Codex conversation after Tower's text.
- **백업**: export the chosen Tower skills (and your guidance) as one file, and import it in Tower on another computer, choosing item by item what to add, replace or skip.
- **항상 확인** (always check) pins a skill: Tower names it at the start of every turn it runs (chats, triggers, Slack, the master), so agents follow it even when the request does not mention it. A project's pinned skills are named only in that project, and never to work from a controlling computer.
- **추천**: when a session you worked in on this computer has been quiet for 10 minutes, a light model (the **Skill proposals** role in **Settings → Model**; no tools, nothing saved as a conversation) sums up how you worked and may propose a skill. A proposal is shown once the same way of working appears in two sessions, or at once when you state it as a rule. Review and edit it, add it, or dismiss it for good. **최근 7일 분석** reads the last week at once. Work started by triggers, Slack, other agents or other computers, and closed sessions, are never read.

## Your own agents

An agent you run yourself on this computer (Claude Code, Codex, or anything else that speaks MCP over stdio) can use Tower on your behalf, with everything your pages can do on localhost:

```sh
claude mcp add tower-local -- agent-session-tower mcp
codex mcp add tower-local -- agent-session-tower mcp
```

From another computer that reaches this one's localhost, for example through `ssh -L 8000:127.0.0.1:8000 <this computer>` (keep the same port number on both ends), nothing needs to be installed: give the agent the address instead.

```sh
claude mcp add --transport http tower-local http://localhost:8000/mcp
```

`/mcp` answers only callers at this computer's localhost, never a page signed in from elsewhere. Registered for every Claude Code session, the HTTP address also reaches the master agent; prefer the command form there, which stays out of the master's way.

The command finds the Tower running for the state directory (`--state-dir` to pick another) and signs in like your localhost page; nothing is stored. Its tools are `tower_api` (every route the pages use), `tower_query` (one read-only SQL query over Tower's state; needs Node.js 24.10 or later, otherwise use `tower_api`), `session_read`, `terminal_read`, and `tower_guide`, which lists every route, every `/api/v1` operation's input, and how to send whole files (backups, skill bundles) with curl. Its changes have a budget of their own, so a busy agent never slows your pages. It works only for the user Tower runs as, on this computer.

### From outside, through the public HTTPS address

The owner's MCP clients on other computers (Claude Code, Codex) can use Tower at `https://<public address>/mcp` (for example `https://ast.kimwz.kr/mcp`) with two credentials:

- **Cloudflare Access sign-in.** In the Access application, turn on **Managed OAuth** (Advanced settings), with **Allow localhost clients** and **Allow loopback clients** on. Access then answers MCP clients with an OAuth sign-in instead of a browser redirect. The client opens the usual Access sign-in once: `/mcp` in Claude Code, or `codex mcp login`.
- **A Tower key.** Make one in **Settings → 외부 MCP**. It is shown once, with the commands to add it. The client sends it in the `X-Tower-Mcp-Key` header. From a page not on this computer, making a key asks for the Tower password again.

```sh
claude mcp add --transport http --scope user tower-remote https://ast.kimwz.kr/mcp --header "X-Tower-Mcp-Key: <key>"
```

```toml
[mcp_servers.tower-remote]
url = "https://ast.kimwz.kr/mcp"
env_http_headers = { "X-Tower-Mcp-Key" = "TOWER_MCP_KEY" }
```

The tools are the same five as above. They act with the rights of your page signed in from elsewhere, less what only you do in person: backups and restores, storage recovery, session compaction and retention, the secret vault, the Tower password and account management, Claude accounts, Tower and worker updates, and the keys themselves. A **read** key only reads; a **write** key also starts work, sends messages, changes triggers and types into terminals. Whole files cannot travel through these tools.

`/mcp` from elsewhere answers only over a configured HTTPS public address, never to a browser. A missing, wrong or revoked key gets `403`, never a sign-in prompt. Revoking a key in the same settings section stops it at once. Keys are kept only as hashes in `remote-mcp-keys.json` in the state directory. They are not part of backups.

## Account usage

The machine node shows separate usage indicators for the Claude Code and Codex accounts connected on that machine. Percentages represent **used capacity**, not remaining capacity. These are account-wide limits, so activity on other devices can count toward them.

Hover, focus, or select an indicator to see the available usage windows, such as five hours and one week, and their reset times. Not every provider, plan, or authentication method supplies the same windows. Missing data is shown as unavailable, and older data is marked stale instead of being displayed as a fresh zero. When you sign in to Claude Code with another account, the Claude indicator follows the new account at the next refresh, normally within a minute; an earlier account's usage is never kept as stale data for it. Tower reads the account Claude Code uses in Tower's own environment, so a shell signed in through a different `CLAUDE_CONFIG_DIR` does not change it.

The details also name the signed-in account: a masked email such as `ka***@example.com` and the plan (for example Max, Team, Plus or Pro; a Codex API key sign-in shows "API key"). Tower masks the email before it leaves the server and never stores it. A Claude sign-in through an environment token shows no account, because the profile Claude Code keeps may belong to another account. The account is shown only on the computer's own Tower page; a controlling Tower does not receive the accounts of joined computers.

## Model selection

The chat composer lets you choose a model for the next request. **Agent default** sends no model override and follows the native agent or session configuration. An explicit selection is saved with the request, so queued requests and retries keep their chosen model.

Codex models come from the native model catalog. Claude Code supports its native model aliases. Existing session models can also appear in the selector. Changing the selection does not interrupt the current turn; it applies when the next request runs. In an open Codex app session, an explicit choice updates that session's native model setting before the request is queued. Another client changing the same session's model settings can affect queued turns.

**Settings → Model** → **Master worker** (`master.worker`) controls new work sessions delegated by the master. Tower applies the role in code for direct session creation and Auto Prompt, including the master's run-scoped MCP calls. Each explicit provider, model, or effort takes precedence over that field's default. An explicit provider uses only that provider's stored pick. Existing-session messages and Auto Prompt continuations receive only explicitly requested model changes; a named existing session supplies its provider when omitted. Ordinary new chats and skill review roles are unchanged.

The role belongs to the computer that executes the work, including joined computers. Its initial choice is a Codex model with default effort; **Settings → Model** shows the current pick. Auto Prompt captures new-session defaults when it accepts a request, so settings changes and retries do not change an accepted job. A worker that cannot honor the role refuses the submission before starting work.

API clients may select these defaults with `modelRole: "master.worker"` on `POST /api/sessions`, `POST /api/auto-prompts`, or `autoPrompt.submit`; only a role-selected request may omit `provider`. The master's own tools add this selector automatically. `autoPrompt.submit` also accepts `sessionMode: "new"` or `targetSessionId` with `cwd`. Model settings remain version 1: older files acquire the new role without changing other roles, and saves from older pages preserve it. A legacy custom role named `master.worker` is promoted on read; an existing builtin takes precedence over a stale custom copy.

## Remote access

Stop the existing server before changing its bind address:

```sh
agent-session-tower --host 0.0.0.0 --port 8000
```

Open `http://localhost:8000` on the server computer. Open **Settings → Account** (the button at the upper right) to set an ID and a password (12–256 characters). Direct localhost access requires no login. Other devices see a login page; remote access stays unavailable until an account is configured. With `--state-dir`, the account and security records belong to that state directory.

Use the network address printed in the terminal from your other device and sign in with the configured ID/password. Passwords are stored only as salted scrypt hashes. Login sessions last up to 7 days and end on logout, password change, or IP block; they survive Tower restarts and updates. Only a digest of each session token is saved, in `<state-dir>/auth-sessions.json`. Ending a session also disconnects its live event and terminal-output streams.

Account management is available only through a direct localhost connection. It shows the latest 1,000 successful, failed, and blocked login attempts, with timestamps, entered IDs, and connection IPs. Local access without login does not create a login attempt.

Five cumulative failed logins from the same IP permanently block that IP. A successful login does not reset the count, and restarting Tower does not remove the block. In **Blocked IPs**, select **Unblock** to remove the block and reset its failure count. Devices sharing a network's public IP also share this limit. The fifth failed attempt is shown as **Blocked** because it activates the block.

`--host 0.0.0.0` permits both localhost administration and network access. To listen on only one nonloopback interface, configure the account first, then restart with `--host <the-machine's-IPv4-address>`. That mode does not listen on localhost; to change credentials, inspect history, or unblock an IP, stop Tower and restart on `127.0.0.1` or `0.0.0.0` with the same state directory.

The client device must be able to reach the host and port. Tower does not create a tunnel or public URL. Direct access uses HTTP, which does not encrypt passwords or conversations; use an encrypted VPN or a separately secured HTTPS deployment. The host machine and Tower must stay running.

### Behind a reverse proxy or tunnel

To serve Tower at an HTTPS address such as a Cloudflare Tunnel hostname, keep it on localhost and name that address:

```sh
agent-session-tower --host 127.0.0.1 --port 8000 --public-url https://tower.example.com
```

Point the proxy at `http://127.0.0.1:8000`. Repeat `--public-url` for more addresses. Requests for that address sign in like any other device, and the account is set on `http://localhost:8000` as above. Put the proxy's own login (such as Cloudflare Access) in front as well: Tower's login page is otherwise reachable by anyone.

Tower identifies clients by the socket address and does not trust forwarded IP values. Proxied clients therefore share the proxy's IP for blocking. Never expose Tower through a localhost proxy that rewrites the Host header to localhost and omits forwarding headers: such requests are indistinguishable from direct local administration. The proxy must keep the public Host and send forwarding headers such as `X-Forwarded-For` so local bypass is disabled; cloudflared and most proxies do both by default.

Earlier versions generated a plaintext `access-password` file and used HTTP Basic authentication. That credential is no longer accepted or loaded. Set an account locally after upgrading. An existing legacy file is left untouched; it may be removed after confirming the new account works.

## Stored settings

The default state directory is `~/.agent-monitor/`, retained for compatibility with earlier local builds. `--state-dir` overrides it. It contains account credentials, login security records, managed request history, custom titles, project pins, hidden-session settings, and uploaded attachments. `auth.json` stores the ID, salt, scrypt parameters, and password hash; `auth-security.json` stores login history, failure counts, and blocked IPs. These files use mode `0600`, and the state directory uses mode `0700`. Sign-ins are saved only as token digests in `auth-sessions.json`; the token itself stays in the browser's cookie.

Only one Tower server may use a state directory at a time. Launching it again opens the existing server. Avoid running separate state directories that control the same native session concurrently.

Stopping or restarting the Tower web server leaves accepted agent work running in a separate local execution process. Restart with the same state directory to reconnect to output, approvals, and queued requests. Use the task’s Stop action to cancel it. If the execution process itself crashes or the machine restarts, uncertain requests are not automatically replayed. Hiding a session, clearing a failed-request notification, or renaming a session does not delete its original Claude Code or Codex history.

## Once reservations and archived triggers

In **Settings → Triggers**, choose **Once only** for a single reservation. The browser converts the displayed local time to an offset-bearing absolute instant. Repeating cron and interval triggers keep their existing behavior. A once reservation is consumed and moved to **Archived** when its event is recorded; it never becomes an annual cron or automatically reissues itself. Pending and running work remains in the trigger monitor and history. **Cancel pending run** prevents a queued execution from starting, while already running work continues.

Consumption and a run ending do not establish whether the agent achieved its real goal. Failures, cancellations, limits and uncertain submissions do not automatically retry a consumed reservation. Create a new reservation only when a new attempt is actually needed. `latest` admits one pending reservation after downtime regardless of its age; `skip` consumes a reservation missed by more than the scheduler’s lateness threshold without running it. A failed state save or a full history leaves the reservation pending.

Archive finished definitions without deleting run or audit history. Unarchive restores a definition turned off; consumption remains permanent, so a consumed reservation cannot be enabled or manually run again. Disabled repeating definitions stay in the default list unless explicitly archived. Existing cron definitions are never inferred to be once reservations from their name. History keeps its existing bounded retention; deleting a definition does not immediately delete its event or audit records.

The API/MCP uses `{type: "once", at: "2026-10-03T12:00:00+09:00"}` only for schedule sources. `triggers.list` excludes archived definitions by default; `includeArchived: true` returns them too. `triggers.setArchived` requires the current revision and refuses unfinished work. Editing a consumed reservation cannot change its source; create a new ID. Backups merge consumption with local facts instead of rearming an old ID. Past unconsumed reservations restored from backup come in turned off, whereas a normal restart preserves genuinely pending reservations.

Up to 200 definitions are retained; delete an archived definition explicitly to free that storage. Once consumption records plus retained pending reservations have a fixed capacity of 2,000, shown in settings. Consumption records are not cleared by deletion, so reaching that capacity prevents additional once reservations; existing reservations and repeating triggers continue. Do not infer unlimited historical retention.

Older engines read new once definitions as disabled schedules with no execution time, preserving recurring triggers. Once management requires the new version. After an older engine changes a reservation, upgrading loads it turned off. Downgrading can prevent an already consumed queued execution from starting. An older engine does not preserve the new consumption ledger; re-upgrading recovers remaining definition snapshots, but consumed IDs deleted beyond that older engine’s tombstone retention are outside the downgrade compatibility guarantee. Avoid managing or restoring once reservations with an older engine.

Backup restore preserves local explicit archive/unarchive choices and archived definitions absent from the backup. Consumption still wins over any earlier enabled snapshot. Capacity is checked on the final merged state; exceeding it rejects the restore and keeps the existing state. A `skip` reservation still becomes skipped if it is over 90 seconds late when storage or capacity becomes available. An older engine counts archived definitions against its ordinary trigger limit, so it may refuse creation or restoration of a repeating definition after a downgrade.
