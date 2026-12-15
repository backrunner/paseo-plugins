# Session Git

See the current branch above the composer. Press the pill for the full branch, main or linked worktree path, session directory and workspace path if different. A detached HEAD shows the short commit ID.

Select another local branch to run git switch in this worktree. Switching affects all sessions sharing the worktree. The plugin blocks switches for active agents in the workspace or worktree, local changes, untracked files and branches checked out elsewhere. It never forces a switch or stashes changes. The daemon checks agent state and directories immediately before switching. This check and Git are separate operations without a shared lock.

Requires Paseo 0.21.1 or later and Git 2.31 or later on the host. No configuration is needed. Supports macOS, Linux and Windows.

The host runs read-only Git queries in the registered session directory and returns the paths and branch or commit to the Paseo client. Opening details refreshes the result and lists local branches. Visible sessions refresh about every ten seconds. Temporary directory changes inside individual commands are outside its scope. The plugin reads no conversation content and sends no data to third parties.
