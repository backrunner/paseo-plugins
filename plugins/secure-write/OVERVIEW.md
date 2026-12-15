# Secure Write

Secure Write adds an agent tool (`secure_write_file`) that prompts the user in Paseo to enter sensitive values—such as API keys, passwords, tokens, or certificates—and writes them directly to a local file while completely bypassing the agent context.

## How it works

When an agent invokes `secure_write_file`, the tool call pauses in the plugin daemon process and sends only non-secret metadata (target file path, write mode, field labels, reason, and a redacted preview) to connected Paseo clients.

Paseo opens a secure input modal (and also renders a timeline card, a composer pill, a sidebar item while pending, and an optional system notification). When you submit values in the dialog, the client sends them directly to the plugin backend over a Paseo plugin RPC. The backend writes the target file atomically on the daemon machine, updates the timeline card with redacted status metadata, and returns only a sanitized confirmation (status, path, mode, and written key names) to the agent.

Expand the request details to check the full path. Field help and templates open on demand. Single-line inputs are masked by default. Multiline inputs show plain text only while editing and hide it on blur. Closing the dialog clears the draft and keeps the request pending. Reopen it from the timeline or composer. Decline cancels the request.

## Supported write modes

- `dotenv`: Upserts one or more `KEY=VALUE` entries in a `.env` file while preserving existing comments and unrelated keys.
- `json`: Upserts values at dot-separated paths or RFC 6901 JSON Pointer paths in a JSON object file while preserving existing keys and indentation.
- `template`: Substitutes `{{fieldId}}` placeholders in an agent-provided template available in the template preview (suitable for YAML, TOML, INI, `.npmrc`, or custom config files). Existing files require `overwrite: true`.
- `raw`: Writes a single secret value as the entire file contents (suitable for PEM keys or token files). Existing files require `overwrite: true`.

## Setup

Requires Paseo 0.18.0 or later. No external accounts, tokens, or extra CLI tools are required. Works on macOS, Linux, and Windows daemons, and on Paseo desktop, web, iOS, and Android clients.

Settings are configured under **Settings -> Plugins -> Secure Write**:

- **Path boundary policy**: Warn and require explicit confirmation for paths outside the agent workspace (default), or restrict strictly to the agent workspace directory.
- **Permissions for newly created files**: `0600` (owner read/write only, default) or `0644`.
- **Automatically open input dialog**: Pop up the secure input modal automatically when a request arrives (default: on).
- **Send desktop/mobile notifications**: Send a Paseo notification when a request arrives (default: on).
- **Allow background agents**: Whether to attach `secure_write_file` to background agents (default: off).
- **Request timeout**: 2, 5 (default), or 9 minutes (within Paseo's 10-minute tool call limit).

## Capabilities, data handling, and limits

- Reads the target file metadata and existing contents locally to validate syntax, detect `.git`/`.ssh`/shell-profile/system paths, check `git ls-files` and `git check-ignore` status, and merge `dotenv`/`json` entries.
- Rechecks the destination, file version and policy before writing. A changed destination requires a new request. Merges refuse malformed quoted dotenv entries and JSON targets that would discard an object or array.
- Writes through a private temporary file in the target directory. Updating a file preserves its permission bits. Creating a new file requires hard link support so a file that appears in the meantime cannot be replaced.
- Secret values are never stored in plugin settings, timeline rows, agent metadata, logs, or tool results, and are never sent to external third-party services.
- Note on post-write file access: this plugin guarantees that entered secrets do not pass through the agent during writing and instructs the agent not to read them back, but it does not alter your agent provider's own filesystem sandbox permissions after the file exists on disk.
