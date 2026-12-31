# Paseo plugins

Paseo 社区插件 monorepo，与 Paseo 官方项目无隶属关系。已有插件支持 Paseo 0.16.2+ / 0.17.4+（Secure Write 需 0.18.0+，Agent Goal 需 0.21.1+）。宿主通过插件清单检查版本，SubscriptionEvo 连接时还会核对主机身份、授予的权限和持久化请求回执能力。

| 插件 | 版本 | 用途 | 说明 |
| --- | --- | --- | --- |
| SubscriptionEvo | 0.2.0 | 定时消息与新对话、额度恢复与临时错误续跑 | [使用与验证](docs/subscription-evo-implementation.md) |
| Session Reference | 0.2.0 | 按 Paseo 标题或消息内容跨项目查找会话，预览最近提问，多选引用并按需读取 | [使用与安装](docs/session-reference.md) |
| Session Git | 0.1.0 | 输入框上方显示分支名，点击查看工作树或在空闲时切换本地分支（Paseo 0.21.1+） | [插件说明](plugins/session-git/OVERVIEW.zh-CN.md) |
| Media Preview | 0.2.0 | 在工作区文件标签页预览音频、视频与 3D 模型（支持播放与视角键盘快捷键） | [使用与安装](plugins/media-preview/README.md) |
| Secure Write | 0.1.0 | 弹窗安全输入密钥并直接写文件，完全绕过 Agent 上下文 | [插件说明](plugins/secure-write/OVERVIEW.zh-CN.md) |
| Agent Goal | 0.1.0 | 跨 Codex、Claude Code、Antigravity 等多提供方的现代化目标与里程碑进度追踪面板 | [插件说明](plugins/agent-goal/OVERVIEW.zh-CN.md) |
| AI Visuals | 0.1.0 | 通过单一聚合 AI 工具内嵌渲染 Mermaid 图表、LaTeX/KaTeX 公式、SVG 图形与 AntV Infographic | [插件说明](plugins/ai-visuals/OVERVIEW.zh-CN.md) |

当前版本仍处于开发阶段；各插件的实际验收范围和限制见对应说明。

SubscriptionEvo 提供定时消息、定时新对话、额度恢复后延迟发送与临时错误续跑。输入区的“稍后发送”展开原生浮层；“队列 · N”只在有待处理消息时出现。浮层只负责消息和发送时间。续跑在插件设置中按会话配置；目标管理与可视化统一由 Agent Goal 插件提供。

在已有工作区新建对话时，可从输入框工具栏选择「定时开始」。选定目标工作区和本地时间后，确认页面上的首条消息与模型配置。到期由 daemon 创建对话，原草稿保留。可从 Command Center 的「定时新对话」查看、编辑或撤回任务。已有待处理计划时，侧栏也会显示入口。

SubscriptionEvo 0.1.9 已在 Paseo 0.16.2、0.17.4、0.18.0、0.18.1 和 0.18.2 的独立 daemon 上验证。使用本地 ACP 测试 provider 重现五小时额度错误，在到期前重载，原消息仍只发送一次。定时新对话、撤回和缺少额度报告时暂停也已验证。0.2.0 在 Paseo 0.18.2 桌面端从新对话草稿安排了定时启动。断开测试客户端并热重载后，隔离 daemon 在目标工作区创建了新对话，首条消息出现一次，本地 ACP 测试 provider 回显一致。在 Paseo 0.21.1 隔离 daemon 上，用本地模拟服务商分别触发 503 和周额度耗尽。等待期间热重载 Evo，服务商记录和会话历史均确认每条续跑只发送一次，正常完成后计数归零。真实账户的额度耗尽与恢复仍待验证。

## 本地开发

**Session Reference（会话引用）** 在输入框工具栏点「引用会话」，可查当前项目、全部项目或指定项目。按 Paseo 侧栏标题搜索，点击标题预览最近 3 条提问，点击「引用」或「＋」添加，选好后点「完成」。也可用 `/ref 关键词` 直接跨项目搜索，或从原生附件菜单添加。附件只携带来源和截止位置，agent 按需读取概览、搜索和分页历史。详见[会话引用说明](docs/session-reference.md)。

当前开发检查使用 Node 26.12.1 和仓库指定的 pnpm 12.3.4：

```sh
pnpm install --frozen-lockfile
pnpm verify:evo
```

`verify:evo` 只检查 SubscriptionEvo，运行类型检查、模拟调度器、适配器、存储、界面及安装命令测试。测试使用临时目录和模拟客户端，不连接 Paseo，不调用模型。`pnpm verify` 可用于全 monorepo 检查。

### 更新 SubscriptionEvo 内置单价

运行 `pnpm prices:update`，检查 `plugins/subscription-evo/shared/prices.generated.ts` 的差异，再运行 `pnpm verify:evo`。脚本读取 [LiteLLM 价格目录](https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json) 最近一次修改的提交，提取所选服务商的对话模型基础文本单价，统一为美元/百万 Token。服务商范围在 `scripts/update-evo-prices.mjs` 中维护。快照随插件分发，日常计量无需联网。

`pnpm prices:update --check` 只比对上游与本地版本。加上 `--ref <PRICE_REVISION>` 可按快照中的完整提交 SHA 复核或重新生成。遇到同一服务商和模型的报价冲突时，脚本会提示并跳过该模型。无效单价、目录不完整或请求失败时保留原文件。

## 安装和更新开发版

以下操作留给人工执行。将 `/absolute/path/to/paseo-home` 替换为你选定的 daemon home；可以先选择独立开发实例。命令没有默认目标，也不读取 `PASEO_HOST` 来决定目标。

先预览，不读取目标配置、不连接 daemon：

```sh
pnpm plugin:install --home /absolute/path/to/paseo-home --dry-run
pnpm plugin:update --home /absolute/path/to/paseo-home --dry-run
```

正式安装、修改源码后更新：

```sh
pnpm plugin:install --home /absolute/path/to/paseo-home
pnpm plugin:update --home /absolute/path/to/paseo-home
```

目标 daemon 需要已经运行，且已由你开启插件总开关。命令会先运行 `verify:evo`，确认同名插件来自本仓库，再安装本地目录或只重载 `subscription-evo`。成功后检查插件状态是否为 `running`。不会启用插件总开关、启动或重启 daemon，也不会替换其他目录的同名插件。SubscriptionEvo 连接时会检查 daemon 版本、主机标识及会话权限，支持的版本列在插件 manifest 中。

开发版直接引用 `plugins/subscription-evo`，不需要 npm 发布。源码改动需要运行更新命令；单纯改文件不会自动重载。

SubscriptionEvo 启动时自动连接所在主机，无需先打开“稍后发送”。已有绑定优先，临时连接失败时会指数退避重试。主机身份不符时停止连接，可在“稍后发送”里核对并重新绑定。自动继续默认关闭。Codex 自动模式需要确认原生 `/goal` 已关闭。

在发出任务后输入 `/evo-retry`，或在 **设置 → 插件 → SubscriptionEvo → 自动继续** 中选择会话。按需打开 **临时错误后重试**、**额度恢复后继续**，再保存。两项都关掉并保存即可停止自动继续。正常完成不会追加消息，单独安排的消息无需开启这两项。

两种中断共用继续消息和连续尝试上限，默认 5 次。额度恢复后的等待时间可填固定分钟数或范围，如 `0` 表示不额外等待，`2-5` 表示随机等待 2 到 5 分钟。手动发消息、取消回合、关闭会话或遇到权限请求都会暂停自动继续。关闭额度恢复会解除它给定时和空闲消息额外添加的等待条件，单独安排的额度消息仍按原条件发送。保存设置保留暂停状态，点击 **检查后恢复** 才会清零计数并处理之后的中断。

## 输入与队列

1. 点击输入区的“稍后发送”，在浮层中填写消息。
2. 选择空闲、指定时间或额度恢复后发送。指定时间使用设备本地时间，提供 10 分钟到 2 小时及明早 9 点的快捷项；额度恢复可设置固定或随机延迟。
3. 点击“安排发送”只授权这一条消息按条件投递。自动续跑单独在设置中启用。
4. “队列 · N”显示待发送、发送中及结果待确认的消息；已发送、取消和过期历史不占入口。关闭浮层会保留本客户端未提交的正文；未确认提交保留相同请求 ID，重试不会重复入队。客户端退出或插件重载会清除这些未提交草稿。
5. 待发送消息可直接“编辑”或“撤回”。编辑期间原计划仍按原条件生效。保存会原位更新正文和条件；若此时已发出，界面会提示重新检查。旧版本明确暂停或仅排队的用户消息需编辑并保存才会安排发送。撤回后原文留在历史中，可复制；发送中和结果不明的消息不能撤回。
6. 每条消息的“更多操作”提供查看全文、复制和上移。历史入口仅在有历史记录时显示。正常重载保留队列顺序、发送条件和单条授权。发送中断后先核对历史。传输断线且未找到回执时，最多用同一消息 ID 重试 3 次。主机明确拒绝或重启时发现上次投递未完成，后续只核对回执。

SubscriptionEvo 的入口位于输入框上方，消息在浮层里填写。Evo 队列和普通输入均发送给原来的 `agentId`。

原有面板保留为 Command Center 与 slash 命令的备用入口：

```text
/evo-send idle -- 检查刚才的修改并运行测试
/evo-send at 2026-11-16T09:30+08:00 -- 继续处理剩余问题
/evo-send after-quota 2-5m -- continue
/evo-queue
/evo-retry
```

- `evo-send` 入队；指定时间必须是未来时间并包含时区。
- `evo-queue` 打开队列；`evo-retry` 打开当前会话的自动继续设置。
- 消息可编辑、上移或撤回。已到期的定时消息优先，其余待发送消息按队列顺序投递。
- 额度延迟从首次获得可信恢复报告开始计时；最小值与最大值相同就是固定延迟。随机延迟只抽样一次并持久化。
- 普通输入视为手动接管，会暂停自动续跑。要继续托管新任务，可以从 Evo 队列提交，或在面板检查后恢复。

**携带附件时不要使用 `/evo-*`。** Paseo 会跳过插件 slash handler，可能把命令原文发送给模型。请移除附件或使用“稍后发送”浮层；当前插件队列只支持浮层中的文本，不会带走原生输入框的附件。

Evo 独立于 Paseo 原生队列，两套队列各自排序。

## 当前边界

空闲发送会在投递前检查会话状态。其他客户端仍可能在最后一次检查后同时发送。待处理权限会阻止本次投递。

重试不限制 provider 名称。额度恢复还要求宿主能为该会话返回唯一、足够新鲜的额度报告，且所有窗口均有剩余额度；未知或多账户不明确时等待。预计重置时间不作为恢复证明。不要在托管期间切换订阅登录。

发送回执丢失或崩溃后的结果不明确时，消息停在“需要检查”，不会盲目重发。

详细实现、容量限制和人工验收步骤见 [实施与验证记录](docs/subscription-evo-implementation.md)。原始接口研究见 [可行性研究](docs/subscription-evo-research.md)。

可用 Paseo 官方源码中的编译器检查三个插件。脚本按源码的实际版本检查 manifest，也可用 `--plugin` 指定单个插件目录。

```sh
pnpm plugin:check-compiler --source /absolute/path/to/paseo-v0.18.2
pnpm plugin:check-compiler --source /absolute/path/to/paseo-v0.17.4
pnpm plugin:check-compiler --source /absolute/path/to/paseo-v0.16.2
```

此命令只读源码并编译插件，不启动或连接 Paseo。

## 获取源码

```sh
git clone https://github.com/backrunner/paseo-plugins.git
cd paseo-plugins
pnpm install --frozen-lockfile
pnpm verify
```

按各插件说明从本地目录安装到你选定的 daemon。包中的 `private: true` 用于防止误发到 npm，源码按下方许可证开源。

## 许可证

本项目采用 [Apache License 2.0](LICENSE)，版权声明见 [NOTICE](NOTICE)。第三方依赖保留各自的许可证。
