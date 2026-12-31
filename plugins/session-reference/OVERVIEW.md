# Session Reference

Attach a previous conversation to a new prompt and let the agent retrieve the parts it needs to continue. Choose a conversation from the composer toolbar picker, from the native attachment menu, or through the full browser via Command Center or `/ref`, then write what you want the agent to do and send normally.

On supported clients, the toolbar and `/ref` show the current project's most recently updated conversations, including archived ones. Titles follow the Paseo sidebar when available. Switch to **All projects** or **Choose project** to find another project by name or path. The project picker also offers **This directory only**. In New workspace, the list follows the selected project. Without project or workspace context it opens across the host.

Use `/ref keywords` to search all projects directly. Title matches come first, followed by conversation details and messages. Select **Titles only** to skip message search. Changing projects keeps your search and selected references.

Select a title to preview up to three recent user prompts, the initial request and recent updates. On phones, go back to return to the same list position. Tap the reference count to review or remove selections. Wide screens show the preview beside the list. **Attach** or **+** captures the history cutoff. Choose **Done** to return to the composer.

Search covers conversation details, user prompts and assistant replies. The list loads 40 conversation summaries at a time. Quick search checks the latest 100 projected entries in each of the first 12 conversations in the current scope. Choose **Search all messages** to look through older history in that scope. Stop at any time to keep the results so far. The native attachment menu and older pickers support quick search only. Preview looks back up to 500 projected entries and shows up to 600 characters per prompt.

The attachment contains a short reference instead of the full transcript. The agent can read an overview, page through older messages, search for text, and read long entries in chunks. The overview contains verbatim excerpts, including Paseo 0.19 provider-switch markers and attached-image notes; it is not an AI-generated handoff summary. This plugin does not call a model to generate summaries.

The daemon and client require Paseo 0.16.x from 0.16.2, or Paseo 0.17.4 and later. Composer controls, provider icons, and the browser screen activate automatically on hosts and apps that support them (Paseo 0.18/0.19+). The source must be on the composer's host and have readable history. Search covers sidebar and original titles, project names, directories, providers, models, and IDs. Each query considers up to 2,000 recent conversations. The project picker counts eligible conversations in that host-wide sample. Internal and background helper agents are excluded. Conversations without history are omitted or reported when selected.

The reference records the source host, conversation, history epoch, and cutoff when attached or when the attachment-menu result is prepared. Later messages are excluded. A history reset, removed source, or changed cutoff entry requires attaching the source again. References survive plugin reloads as long as the underlying history remains valid; they are not independent transcript backups.

Search, preview and agent tools read history on demand from the source daemon. Message search only matches user and assistant text. Retrieved excerpts enter the receiving agent's context and are processed by its selected provider. Tool-call details are excluded by default and can be requested; reasoning and plugin-owned rows are excluded. No separate transcript database, credentials, or account configuration is required.

The plugin does not stop the old agent, copy files, switch branches, or clear an existing context. Use a fresh conversation to reduce accumulated context. Savings depend on how much history the receiving agent reads. Providers must allow Paseo plugin tools; if the tools are disabled or unavailable, the reference alone cannot convey the old task.
