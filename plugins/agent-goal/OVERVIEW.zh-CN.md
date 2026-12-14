# Agent Goal（多提供方目标追踪与任务面板）

Agent Goal 为 Paseo 0.21+ 提供跨 Codex、Claude Code、Antigravity、OpenCode 及任意提供方的长期目标管理、里程碑清单、实时步骤状态、受阻诊断与累计活跃用时追踪。

## 工作方式

Agent Goal 将各 CLI 的原生 `/goal` 能力与 Paseo 插件托管目标引擎结合，并在四个 Paseo 0.21 原生界面位置实时同步状态：

- **输入框胶囊与快捷浮层**：在输入框上方展示状态图标、里程碑完成比例与累计用时，点击可创建、编辑、追加、暂停、继续、跨模型带入或清除目标。
- **对话底部实时进度卡片**：在活跃对话流底部内联显示当前步骤、可视化里程碑进度条、实时计时器与受阻恢复入口。
- **目标检查器与工作区目标总览面板**：提供单会话的「目标检查器」侧栏标签页（快捷键 `Mod+Shift+G` 或 `/goal-panel`）支持交互式勾选/增删里程碑与 Markdown 目标渲染，同时提供跨会话汇总的「工作区目标总览」面板。
- **侧边栏工作区状态徽标**：在侧栏工作区标题下方直观展示进行中、受阻、暂停或已完成徽标。

交互式会话会自动注入 `goal_manager` 工具，供 Agent 读取既有目标、维护里程碑清单、上报当前子任务或受阻原因，并在切换提供方后协同完成目标交接。

## 提供方支持

- **Codex**：驱动原生 `/goal` 命令并以只读方式读取本地 SQLite（`CODEX_HOME`、`CODEX_SQLITE_HOME` 或 `config.toml` 中的 `sqlite_home`）中的 `thread_goals` 记录（含 `active`、`paused`、`blocked`、`usage_limited`、`budget_limited` 与 `complete` 状态）；支持将暂停或受阻状态带入空白 Codex 会话。
- **Claude Code**：驱动原生 `/goal` 命令并从本地会话转录文件（`CLAUDE_CONFIG_DIR` 或 `~/.claude`）尾部流式解析 `goal_status` 记录；暂停时按需中断运行中的 `/goal` 回合、清理原生运行态并在 Paseo 元数据中保存目标以便随时继续。
- **Antigravity**：驱动原生 `/goal` 命令并通过 Paseo 会话时间线识别运行中状态、`<!-- GOAL_COMPLETE -->` / `<!-- GOAL_CANCELLED -->` 标记、显式暂停以及被新消息提前打断的回合。
- **OpenCode**：在配置 `PASEO_OPENCODE_SERVER_URL`（及可选 `PASEO_OPENCODE_SERVER_PASSWORD`）时对接 OpenCode 服务端原生目标接口与轮数统计。
- **自动回退至 Paseo 插件托管模式**：其他提供方，或未提供原生 `/goal` 命令的 CLI 环境，会自动无缝切换为插件托管目标，并支持按需开启带轮数与停滞保护的自动多轮续跑。

## 配置与环境要求

需要 Paseo 0.21.1 或更高版本，且 daemon 运行在 Node.js 22.13 或更高版本（使用内置 `node:sqlite`）。支持 macOS、Linux、Windows 宿主及 Paseo 桌面端、网页端、iOS 和 Android 客户端。

可在 **设置 → 插件 → Agent Goal** 中调整以下选项：

- **界面展示位置**：独立开关输入框胶囊、对话底部实时进度卡片与侧边栏工作区状态徽标。
- **自动回退至 Paseo 插件托管目标**：当提供方不支持原生 `/goal` 时自动使用插件托管模式（默认开启）。
- **插件托管目标默认开启自动续跑**：开启后，活跃的插件托管目标在回合结束未完成时自动排入续跑提示，直至完成、受阻或达到轮数上限（可选 3、5、8、15 轮，默认关闭）。
- **目标受阻或完成时发送通知**：当目标进入受阻或已完成状态时推送 Paseo 通知（默认开启）。

所有快捷键（`Mod+Shift+G`、`Mod+Enter`、`P`、`E`、`R`）均可在 Paseo **设置 → 快捷键** 中自定义。

## 能力、数据处理与边界

- 在 daemon 所在主机本地以只读方式读取 Codex SQLite 数据库（`goals_1.sqlite` / `state_5.sqlite`）和 Claude Code 本地 `.jsonl` 会话转录文件。
- 里程碑清单、当前步骤说明、计时器状态、侧栏摘要与插件托管目标保存在当前 Paseo 主机的 Agent 元数据中。
- 仅在显式配置 `PASEO_OPENCODE_SERVER_URL` 时访问该 OpenCode 服务地址；不会向任何外部第三方服务发送数据。
- 自动多轮续跑仅在插件托管目标上且显式启用时生效，遇到报错、待审批权限、连续无进展或达到轮数预算时会自动停止并暂停等待检查。
