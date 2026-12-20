# Session Git

See the current branch for each agent session above the composer, even when different sessions in the same workspace operate in separate Git worktrees. Press the pill for the full branch, main or linked worktree path, active directory, workspace path if different, and the session's last recorded branch if a shared checkout moved. A detached HEAD shows the short commit ID.

Select another local branch to run `git switch` in that session's resolved worktree. Switching affects all sessions sharing that worktree. The plugin blocks switches when any active agent is working in the target worktree, when there are local changes or untracked files, or when the target branch is already checked out in another worktree. It never forces a switch or stashes changes. The daemon checks active agents and directories immediately before switching; this check and Git are separate operations without a shared lock.

Requires Paseo 0.21.1 or later and Git 2.31 or later on the host. No configuration is needed. Supports macOS, Linux and Windows.

When a repository has multiple worktrees (or the workspace itself is not a Git repository), the host inspects recent tool activity from the session timeline (worktree setup, file edits, shell working directories, `cd`, and `git -C`) and, for Claude Code sessions, the session's local `cwd`/`gitBranch` metadata to resolve the live worktree on disk before querying Git. Opening details refreshes the result and lists local branches. Visible sessions refresh every 5 seconds while running and 10 seconds while idle. No data is sent to third parties.
