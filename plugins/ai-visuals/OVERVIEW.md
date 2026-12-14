AI Visuals adds a single unified `render_visual` agent tool so agents can render Mermaid diagrams, LaTeX and KaTeX formulas, raw SVG graphics, and AntV Infographics directly inside Paseo conversation timelines.

When an agent calls `render_visual` with a format (`mermaid`, `latex`, `svg`, or `infographic`), source content, and an optional title, the plugin normalizes accidental code fences or math delimiters, sanitizes raw SVG markup, pre-renders and validates LaTeX with KaTeX on the daemon, and appends a visual timeline card. Each card renders inside Paseo's sandboxed HtmlFrame with live light and dark theme synchronization, zoom controls, an expanded modal view, source code toggle, and one-click copy for source and rendered SVG.

Requires Paseo 0.21.1 or later on desktop, web, iOS, or Android. No external accounts, tokens, or network CDNs are required. All rendering runtimes (KaTeX stylesheet and fonts, Mermaid, and AntV Infographic) are bundled locally and served by the plugin daemon on demand.

Small visuals (up to 44 KiB) are embedded directly in the canonical timeline item. Larger visuals (up to 2 MiB) are stored in the daemon plugin cache under `~/.paseo/plugin-data/ai-visuals` and fetched through a plugin RPC. The plugin sends no visual content to external services and runs inside HtmlFrame with `connect-src 'none'`.
