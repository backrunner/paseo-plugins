# Agent Goal

Agent Goal tracks long-running objectives, milestone checklists, live task status, blockers, and elapsed active turn time across Codex, Claude Code, Antigravity, OpenCode, and any Paseo provider.

## How it works

Agent Goal combines native provider `/goal` integrations with an automatic Paseo plugin-managed Goal engine and four synchronized Paseo 0.21 UI surfaces:

- **Composer pill and popover**: Displays live status icons, checklist ratios, and elapsed turn duration above the composer, opening a quick workbench to start, edit, append to, pause, resume, hand off, or clear a Goal.
- **Live chat footer card**: Renders an inline progress card at the bottom of active chats showing the current step, visual milestone progress bar, elapsed timer, and blocker recovery actions.
- **Goal Inspector and Workspace Goals panels**: Provides an agent-scoped Goal Inspector panel (`Mod+Shift+G` or `/goal-panel`) with interactive milestone checklists and Markdown objectives, alongside a workspace-wide multi-agent Goal dashboard.
- **Workspace sidebar row badge**: Shows active, blocked, paused, or completed Goal badges directly under workspace titles in the Paseo sidebar.

Interactive sessions also receive the `goal_manager` tool so agents can inspect existing objectives, maintain milestone checklists, report current tasks or blockers, and coordinate cross-provider Goal handoffs.

## Supported providers

- **Codex**: Uses Codex's native `/goal` lifecycle and reads `thread_goals` (`active`, `paused`, `blocked`, `usage_limited`, `budget_limited`, and `complete`) from Codex's local SQLite store in read-only mode (`CODEX_HOME`, `CODEX_SQLITE_HOME`, or `sqlite_home` in `config.toml`). Supports preserving paused or blocked Goal states when handing off into an empty Codex session.
- **Claude Code**: Uses Claude Code's native `/goal` command and reads `goal_status` attachment records from the local `.jsonl` session transcript (`CLAUDE_CONFIG_DIR` or `~/.claude`). Pausing interrupts an active `/goal` turn when needed, clears the native run, and preserves the objective in Paseo metadata for resumption.
- **Antigravity**: Uses Antigravity's native `/goal` command and inspects the Paseo session timeline for active runs, `<!-- GOAL_COMPLETE -->` / `<!-- GOAL_CANCELLED -->` markers, explicit pauses, and early-interrupted turns.
- **OpenCode**: Uses OpenCode's server Goal RPC and command endpoints when `PASEO_OPENCODE_SERVER_URL` (and optional `PASEO_OPENCODE_SERVER_PASSWORD`) is configured.
- **Automatic Paseo Plugin Goal fallback**: Any other Paseo provider—or any Codex, Claude Code, Antigravity, or OpenCode installation where native `/goal` is unavailable—automatically falls back to Paseo plugin-managed Goals with optional bounded autonomous turn continuation.

## Setup

Requires Paseo 0.21.1 or later and a daemon runtime on Node.js 22.13 or later (for built-in `node:sqlite`). Works across macOS, Linux, and Windows hosts, and across Paseo desktop, web, iOS, and Android clients.

Settings are configured under **Settings -> Plugins -> Agent Goal**:

- **Interface surfaces**: Independently toggle the composer pill, live chat footer card, and workspace sidebar row badge.
- **Automatic Paseo Plugin Goal fallback**: Fall back to plugin-managed Goals when a provider lacks native `/goal` (default: on).
- **Default autonomous continuation for Plugin Goals**: Automatically queue bounded follow-up turns for active plugin-managed Goals until completed, blocked, or the turn budget (3, 5, 8, or 15 turns) is reached (default: off).
- **Send notifications when blocked or complete**: Notify connected Paseo clients when a Goal finishes or blocks (default: on).

Keyboard shortcuts (`Mod+Shift+G`, `Mod+Enter`, `P`, `E`, `R`) can be rebound under **Settings -> Shortcuts**.

## Capabilities, data handling, and limits

- Reads local Codex SQLite files (`goals_1.sqlite` / `state_5.sqlite`) and local Claude Code session transcripts in read-only mode on the daemon host.
- Stores checklists, activity notes, elapsed timer state, compact sidebar summaries, and plugin-managed objectives in Paseo agent metadata on your host.
- Sends requests only to `PASEO_OPENCODE_SERVER_URL` when explicitly configured for OpenCode sessions; sends no data to external third-party services.
- Autonomous continuation applies only to plugin-managed Goals when explicitly enabled and stops automatically on errors, pending permissions, stalled progress, or turn budget limits.
