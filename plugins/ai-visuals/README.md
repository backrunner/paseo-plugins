# AI Visuals

Paseo plugin that gives AI agents a single unified `render_visual` tool to render Mermaid diagrams, LaTeX/KaTeX formulas, raw SVG graphics, and AntV Infographics inline in chat timelines. See [OVERVIEW.md](OVERVIEW.md) or [中文说明](OVERVIEW.zh-CN.md) for capabilities and limits.

From the workspace root:

```sh
pnpm install
pnpm --filter @paseo-plugins/ai-visuals build:runtimes
pnpm --filter @paseo-plugins/ai-visuals typecheck
pnpm --filter @paseo-plugins/ai-visuals test
pnpm --filter @paseo-plugins/ai-visuals test:browser
paseo plugin install /absolute/path/to/paseo-plugins/plugins/ai-visuals
```

After editing plugin sources, rebuild runtimes if dependencies changed and run `paseo plugin reload ai-visuals`.
