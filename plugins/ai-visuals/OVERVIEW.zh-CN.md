AI 图表与公式渲染（AI Visuals）向 Agent 注入单个聚合工具 `render_visual`，用于在 Paseo 对话时间线中直接渲染 Mermaid 图表、LaTeX/KaTeX 数学公式、原始 SVG 图形以及 AntV Infographic 信息图。

Agent 只需传入 `format`（`mermaid`、`latex`、`svg` 或 `infographic`）、`content` 和可选 `title` 即可渲染，插件会自动去除多余的代码块围栏与公式定界符，对原始 SVG 进行服务端与客户端双重安全净化，并在服务端通过 KaTeX 预渲染与校验 LaTeX 语法。渲染结果以独立卡片嵌入对话流，基于 Paseo 沙箱 `HtmlFrame` 跨端运行，支持明暗主题实时同步、缩放、全屏弹窗查看、源码切换以及一键复制源码和 SVG。

需要 Paseo 0.21.1 及以上版本，支持桌面端、网页端及支持 `HtmlFrame` 的移动端。无需额外账号、密钥或外部 CDN；KaTeX 样式与字体、Mermaid 和 AntV Infographic 均内置本地离线运行。

44 KiB 以内的可视化内容直接写入规范时间线项；超过 44 KiB（上限 2 MiB）的内容保存在宿主 `~/.paseo/plugin-data/ai-visuals` 缓存目录中，并由客户端通过插件 RPC 按需读取。插件不会向外部服务发送任何内容，`HtmlFrame` 保持严格隔离策略（`connect-src 'none'`）。
