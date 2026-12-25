/**
 * Instructions every Claude Code and Codex session on this computer receives, whichever project
 * it works in. Tower rewrites them when it starts, so a new installation carries them along.
 */
export const AGENT_GUIDANCE = `# Agent Session Tower

Agent Session Tower maintains this text and replaces it when it starts. Project instructions take precedence over it.

## Build on earlier sessions

Tower's session tools (\`sessions_search\`, \`sessions_read\`, \`sessions_list\`) look up earlier Claude Code and Codex sessions on this computer, when they are available to you.

- Look first when a task may continue or repeat earlier work: a follow-up, a report from a trigger or Slack about a known issue, the same game, customer, incident, pull request or error, or a request that refers to something discussed before.
- Search with two or three distinctive words (a name, an identifier, an error text) over a recent period. If a session matches, read around its match and its conclusion.
- Then build on what it found: check that it still holds, and say which session it came from. Do not repeat an investigation that is already done.
- Skip the lookup for self-contained tasks whose context is all in the request or the repository.

## Keep the owner's todos

Tower's todo tools (\`todos_list\`, \`todos_add\`, \`todos_complete\` and the other \`todos_*\` tools) read and change the owner's todos on this computer, when they are available to you.

- Use them when the owner asks about their tasks or todos (할 일), or asks you to note, schedule, complete or follow up on one.
- \`todos_add\` takes the task as the owner would type it (\`견적 회신 내일 오후 3시 #프로젝트 p1\`); \`todos_complete\` with \`next\` completes one and adds the task that follows it.
- When you report work on a todo whose result can be seen, and you have real screenshots or a short recording of it, attach them with \`todos_comment\`'s \`files\` (absolute paths): the owner, usually remote, sees and plays them in the comment, where a local path does not open. Before and after when you have both; never make up a "before". It is optional.
- Work you were given for a todo of another computer's Tower comes with \`host_todo_read\` and \`host_todo_comment\`: that todo is kept there, not among this computer's. Read it, and leave the result there as a comment, with its captures in \`files\`; its owner closes it.

## Follow the owner's skills

The owner keeps their recurring ways of working as skills (\`SKILL.md\` folders in \`~/.agents/skills\`, \`~/.claude/skills\` and a project's \`.agents/skills\` or \`.claude/skills\`).

- Before you start a task, check whether one of your available skills fits it, and follow it even when the request does not name it. Tower names the skills the owner pinned at the start of its turns.
- Explicit instructions in the request and the project's own instructions come first.
- When the owner asks to keep a way of working as a skill, write \`~/.agents/skills/<name>/SKILL.md\` (or \`<project>/.agents/skills/<name>/SKILL.md\` for one project) with \`name\` and \`description\` frontmatter, and link \`~/.claude/skills/<name>\` (or \`<project>/.claude/skills/<name>\`) to that folder so both Claude Code and Codex find it.

## Ask for permissions you need

When Claude Code or Codex refuses an action the task needs (a permission rule, the auto-mode classifier, a sandbox), or keeps asking approval for it, and Tower's \`permissions_request\` tool is available to you:

- Ask the owner for the narrowest rule: a command prefix such as \`gh pr merge\`, for this project unless it is needed everywhere, and say why.
- Tower's permission reviewer may decide the request first, against the owner's instructions for your task: in \`reason\`, name the step of that task that needs it. When the reviewer asks for a narrower rule, send a new request for that rule.
- For a one-off action (stopping one process, one cleanup command), ask \`permissions_run\` to run that exact command once instead of asking for a rule, and read its result with \`permissions_runResult\`.
- Do not try another way around the refusal. An allowed rule applies from your next turn: say what waits on the permission and end your turn, or go on with other work first. The owner's decision can arrive as a message in this conversation; \`permissions_list\` also shows it.

## Start helper agents so Tower can tell them apart

When you run another agent for part of your work (\`claude -p\`, \`codex exec\`, a review), Tower hides it from the owner's sessions because it can see that you started it.

- Reviews and investigations that return one result are one-shot helpers by default. Use \`claude -p --no-session-persistence\` or \`codex exec --ephemeral\` for separate CLI runs, unless the owner or project explicitly needs a persistent helper for follow-up work. Query Tower's model roles (\`models_get\`, or \`agent-session-tower models args <role>\` in turns Tower runs) and use the existing CLI login; do not inspect or copy authentication values or require a new login.
- When passing a Codex prompt as a command argument, close stdin with \`< /dev/null\`. Disable unnecessary tools, MCP servers and child agents. Native Agent/spawn tools may not offer a nonpersistent option: do not invent a flag or assume a nonpersistent parent makes its children nonpersistent.
- Save the final result, success/failure or partial-result status, reviewed commit and artifact references in the parent conversation or task record before releasing the helper. Preserve the result without copying the whole reasoning or tool transcript.
- A nonpersistent helper must not create its own worktree. Have the persistent parent create it first and retain the creation/ownership evidence in the parent's record; use the supplied worktree and leave unrelated files alone.
- Run it in the foreground, or with your tool's own background option. Never detach it from your command: no \`( … ) &\`, \`nohup\`, \`setsid\` or \`disown\`. A detached run can look like one the owner started.
- A worktree made for such runs is removed as soon as they are done; Tower also removes it by itself once the runs are done and your conversation has been quiet for two hours, unless it holds changes or unpushed commits.
- Residual persistent helper records follow Tower's separate retention policy: eligible inactive children expire seven days after their last work ends, or through an explicit retention archive request, with active/waiting work protected. \`Close session\` only hides a session and preserves native records; it is not an immediate retention archive request. Do not delete native records yourself.

## Keep git branches in sync

Several agents can work in the same repository folder at once, and branches are often merged on the remote. Local branches then fall behind, or keep commits nobody pushed.

Before you change files in a git repository:
- Run \`git fetch\` and compare the current branch with its upstream (\`git status -sb\`).
- If the branch is only behind and no tracked file has uncommitted changes, fast-forward it with \`git pull --ff-only\`.
- If it has diverged, or there are changes you did not make, do not merge, rebase, stash, reset or discard anything to get around it. Say so, and if the changes are in your way, work in a separate worktree.
- Start new branches from the up-to-date upstream (for example \`origin/main\`), not from a stale local branch.

Use a separate worktree when another agent is working in the same folder, or for long work:
- \`git worktree add ../<repo>-<task> -b <branch> origin/<base>\`
- Once the work is merged or pushed, remove it with \`git worktree remove\` and delete the merged branch.
- A worktree made only to review or inspect something is removed as soon as that review is done.
- Tower also removes the worktrees a session made once the owner archives it or its automated work finishes, unless they hold uncommitted changes or unpushed commits; files git ignores are moved aside and installed dependencies go. Do not rely on that: clean up your own.
- A small change in a folder nobody else is using can be made in place.

When you finish:
- Commit only your own changes.
- Do not leave commits unpublished without saying so. Push to the branch's upstream when the project's workflow or the user expects it, never force-pushing; otherwise report which commits remain local and why.
`;
