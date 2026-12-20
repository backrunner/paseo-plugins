# Session Reference

Attach a previous conversation to a new prompt and let the agent retrieve the parts it needs to continue. Choose a conversation from the composer toolbar picker, from the native attachment menu, or through the full browser via Command Center or `/ref`, then write what you want the agent to do and send normally.

On supported clients, the toolbar and `/ref` share a list. Conversations in the current workspace come first, followed by earlier work in the same directory, then other workspaces. Each group lists unarchived conversations first, with the most recently updated first in each section. Use **This directory only** to narrow the list or turn off **Include archived**. In New workspace, the selected project's directory takes priority. When the workspace is unknown, the list searches the whole host.

Search reads metadata. Select a title to preview the initial request and latest excerpts. **Attach** captures the history cutoff at that moment. Add more references, use **Remove** to undo a selection, or choose **Done** to return to the composer. Older clients retain the simpler picker or the native attachment menu.

The attachment contains a short reference instead of the full transcript. The agent can read an overview, page through older messages, search for text, and read long entries in chunks. The overview contains verbatim excerpts, including Paseo 0.19 provider-switch markers and attached-image notes; it is not an AI-generated handoff summary. This plugin does not call a model to generate summaries.

The daemon and client require Paseo 0.16.x from 0.16.2, or Paseo 0.17.4 and later; composer controls, provider icons, and the browser screen activate automatically on hosts and apps that support them (Paseo 0.18/0.19+). The source must be on the composer's host and have readable history. Search covers titles, workspace names, directories, providers, models, and IDs across the 2,000 most recently updated visible conversations, excluding internal and background helper agents. Conversations without history are omitted or reported when selected.

The reference records the source host, conversation, history epoch, and cutoff when attached or when the attachment-menu result is prepared. Later messages are excluded. A history reset, removed source, or changed cutoff entry requires attaching the source again. References survive plugin reloads as long as the underlying history remains valid; they are not independent transcript backups.

History stays on the source daemon until requested through an agent tool or opened in the browser preview. Retrieved excerpts enter the receiving agent's context and are processed by its selected provider. Tool-call details are excluded by default and can be requested; reasoning and plugin-owned rows are excluded. No separate transcript database, credentials, or account configuration is required.

The plugin does not stop the old agent, copy files, switch branches, or clear an existing context. Use a fresh conversation to reduce accumulated context. Savings depend on how much history the receiving agent reads. Providers must allow Paseo plugin tools; if the tools are disabled or unavailable, the reference alone cannot convey the old task.
