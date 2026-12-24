<p align="center">
  <img src="web/public/hub.svg" width="76" height="76" alt="">
</p>

<h1 align="center">Memory Hub</h1>

<p align="center">
  <strong>让不同 AI 助手在同一个项目里共享记忆</strong><br>
  在本机汇集 15 个来源的对话，按项目保存决定，让已接入的 Agent 通过 MCP 读取。
</p>

<p align="center">
  <a href="https://github.com/3163227124-del/memory-hub/releases/tag/v0.4.0">下载 v0.4.0</a> ·
  <a href="#快速上手">快速上手</a> ·
  <a href="MCP.md">MCP 指南</a> ·
  <a href="CHANGELOG.md">更新日志</a> ·
  <a href="CONTRIBUTING.md">参与贡献</a>
</p>

![Memory Hub 0.4.0 工作台。左侧按来源浏览记忆，右侧对照原始消息核实项目决定。图中均为演示数据。](design/Memory-Hub-Desktop.png)

例如，你在 Codex 中确认了「潮位保留一位小数，默认展示最近 24 小时」。换到配置好 MCP 的 Claude Code 后，可以让它「查一下潮汐手册的显示规则，再给图表加上日落标记」。客户端可以直接从 Memory Hub 检索这条决定。

## 安装

从 [GitHub Releases](https://github.com/3163227124-del/memory-hub/releases/tag/v0.4.0) 选择对应平台的压缩包，完整解压后启动。便携包内置运行环境。已发布的 **0.4.0** 通过 MCP 按需读取记忆。默认全选和新对话自动读取见[开发预览](#开发预览)。

| 平台 | 压缩包 | 启动方式 |
| --- | --- | --- |
| Windows x64 | `Memory-Hub-Windows-x64.zip` | 双击 `Memory Hub.exe` |
| macOS 13.5+ · Apple 芯片 | `Memory-Hub-macOS-arm64.zip` | 将 `Memory Hub.app` 放入「应用程序」后打开 |
| macOS 13.5+ · Intel | `Memory-Hub-macOS-x64.zip` | 同上 |

<details>
<summary>系统要求、浏览器入口与升级</summary>

- **Windows** 需要 .NET Framework 4.8。缺少 WebView2 Runtime 时会使用本机浏览器，也可运行 `Start Memory Hub.cmd`。关闭窗口后服务仍在托盘运行，右键托盘图标可退出。
- **macOS** 启动程序使用本地签名，应用尚未经过 Apple 公证。系统可能要求在「隐私与安全性」中确认来源。浏览器入口位于应用包的 `Contents/Resources/app/Start Memory Hub.command`。按 ⌘Q 退出。
- **升级** 前先退出旧版和访问同一资料库的 MCP 服务，备份数据目录。变更安装路径时，请同步更新客户端 MCP 配置中的绝对路径。

</details>

<details>
<summary>从源码运行 · Node.js 24</summary>

在仓库根目录执行以下命令。

```sh
npm ci
npm run build
npm start
```

浏览器访问 `http://127.0.0.1:4177/`。可通过 `PORT` 指定端口。开发、测试与打包步骤见[贡献指南](CONTRIBUTING.md)。

</details>

## 快速上手

1. **导入本机对话**。在「连接设置 → 设备与采集」勾选需要的来源，点击「启用自动采集」。只想查看已有记录时，可在工作台选择「导入本机历史」。
2. **确认项目记忆**。在「数据来源」点击「从已导入会话提炼候选记忆」。回到工作台查看待审核内容，核对原文后点击「审核通过」。也可以在单条消息旁点击「存为记忆」。
3. **接入 Agent**。在「连接设置 → MCP 接入」选择客户端，将配置合入客户端设置并重载。让客户端调用 `memory_list`，回到调用日志核对结果。详见 [MCP 指南](MCP.md)。

保持 Memory Hub 运行即可自动导入新消息。会话默认空闲 **15 分钟** 后整理，继续聊天会重新计时。用 <kbd>Ctrl</kbd> + <kbd>K</kbd> 或 <kbd>⌘</kbd> + <kbd>K</kbd> 搜索原始消息、项目和记忆。

<details>
<summary>查看支持的 15 个来源和同步频率</summary>

| 客户端 | 支持的默认历史格式 |
| --- | --- |
| Codex、Claude Code | `~/.codex/sessions` 中的 rollout JSONL、`~/.claude/projects` 主会话 JSONL |
| Cursor | `~/.cursor/projects/*/agent-transcripts` 下的 JSONL 或旧版 TXT |
| GitHub Copilot Chat、Copilot CLI | VS Code 的 `workspaceStorage/*/chatSessions` JSON / JSONL 和 `~/.copilot/session-state/*/events.jsonl` |
| Cline、Roo Code | VS Code 对应扩展的 `globalStorage` 中的 `tasks/*/ui_messages.json` |
| OpenCode、Pi、原生 Gemini CLI | `~/.local/share/opencode/opencode.db`、`~/.pi/agent/sessions`、`~/.gemini/tmp/*/chats` |
| Antigravity、Antigravity CLI | 各自目录的 `conversation_summaries.db`，有全文时读取全文，缺失时使用摘要 |
| Alma 对话、Alma 文档、Orca | 本机 `chat_threads.db`、`MEMORY.md` / `USER.md`、`agent-session-domain.db` |

客户端升级、非默认用户配置、远程工作区、私密会话等会影响覆盖范围。没有可靠项目路径的会话进入未归类，可手动调整。新增的编辑器与 Copilot 读取器对单文件使用 16 MiB 限额，异常文件在数据来源里显示诊断。

应用合并约 1.5 秒内的文件变化通知，另每 5 秒核对一次来源状态。首次导入的历史可立即搜索，自动整理从后续新增消息开始。需要即时处理时，在「设备与采集」点击「立即扫描」或「立即整理」。

</details>

## 开发预览

以下功能已在本地开发版实现，尚未随 v0.4.0 发布。

- **自动导入**。首次默认勾选全部 15 个来源，确认后生效。工作台显示实际收录的来源和会话数，暂停后恢复会沿用已保存的选择。
- **提炼全部历史**。在「最近会话」里批量整理旧对话，有新候选时直接进入审核。
- **新对话自动读取**。在「连接设置 → Agent 接入」选择客户端，输入项目目录，点击「预览记忆」核对共享内容。

<details>
<summary>查看开发版工作台和来源选择</summary>

![开发版工作台，演示项目的商品图规格和来源消息](design/Memory-Hub-Overview.png)

![首次自动导入，15 个来源默认全选，可逐个取消](design/Memory-Hub-Auto-Import.png)

</details>

| 客户端 | 读取时机 | 首次配置 |
| --- | --- | --- |
| Codex | 新会话启动时 | 在 Hooks 设置或 `/hooks` 中审阅并信任 |
| Claude Code、Gemini CLI | 新会话启动时 | 完成接入后重启客户端 |
| Alma | 新对话的第一条文字消息 | 在插件页启用 Memory Hub，保持本机服务运行 |
| 其他支持 MCP 的客户端 | 调用记忆工具时 | 在「连接设置 → MCP 接入」配置服务 |

自动读取会选取最近 **4 条全局记忆和 8 条项目记忆**的摘要，限已确认且无冲突的内容。工作目录无法匹配时只带入全局记忆，可在「项目 → 关联路径与设备」补充目录。客户端使用的模型可以看到带入的摘要。

## 数据与同步

- **本机存储**。历史导入、全文搜索和规则提炼可离线运行。Memory Hub 只读访问原始记录，删除源会话后，本机索引仍保留已导入的副本。
- **跨电脑同步**。两台电脑在同一局域网配对后会自动交换差异。同步范围包括项目路径、各状态的记忆、版本、冲突及选中的来源摘录。完整会话留在各自电脑。
- **模型摘要**。默认关闭。启用后，所选来源的新增消息片段会发送到配置的模型，生成的内容需经审核。

<details>
<summary>配对第二台电脑</summary>

1. 在第一台电脑打开「连接设置 → 设备与采集 → 配对设备」，点击「生成邀请」。邀请码含临时凭据，有效期 10 分钟。开发版入口为「自动同步 → 跨电脑同步」。
2. 在第二台电脑点击「输入邀请」，粘贴后选择「确认加入」。回到第一台电脑核对设备名称并批准。
3. 在第二台电脑关联项目目录并接入客户端。应用内修改通常在约 0.3 秒后触发同步，另每 30 秒核对一次差异。

每个工作区支持一个对端。配对使用独立的局域网 IPv4 端口和 TLS 1.3 PSK。首次连接可能需要允许本地网络通信，地址改变后可能需要重新配对。两台电脑无法同时在线时，可在「手动同步」通过 JSON 或 WebDAV/NAS 预览并合入更改。传输上限与冲突处理见[版本与同步](VERSIONING.md)。

</details>

<details>
<summary>配置模型与订阅</summary>

本地导入、搜索和整理可以离线使用。后台模型摘要默认关闭。启用前先选择采集来源，再到「连接设置 → 模型与订阅」。

- **ChatGPT 订阅** 通过本机 Codex CLI 执行。安装支持只读、临时会话和结构化输出的 CLI 后，点「检查登录」。未登录时可在官方浏览器流程中授权，账号由 CLI 管理。
- **Magpie 或兼容网关** 填写网关地址（通常以 `/v1` 结尾）、模型及可选密钥，保存后确认启用。网关密钥只驻留在进程内，重启后需要重新填写。可单独检查本机 Magpie 的订阅额度和请求状态。账号切换、路由及套餐限额由提供方管理。

模型接收已授权来源的新增片段，每批最多 24 段、8,000 字符，按配置限制每天发起的摘要调用批次。采用本地日历日，失败重试也占用次数。达到上限后任务排队，关闭摘要或更换通道会清空待发送队列。单次摘要可能包含多次提供方内部请求，次数上限不等同于费用上限。模型生成的摘要需要人工审核。审阅来源时要考虑文字可能被截短。

</details>

<details>
<summary>资料库位置与备份</summary>

Windows 使用解压目录下的 `data/memory-hub.db`。升级前退出旧服务和 MCP，备份并保留整个 `data` 目录。Mac 使用 `~/Library/Application Support/Memory Hub/memory-hub.db`。可用 `MEMORY_HUB_DB` 指向独立路径。不要同时在不同设备打开云盘里的同一 SQLite 文件。

本机数据库和快照为明文。启用按小时、6 小时、每天或每周的计划后，后台服务会创建一致性快照并保留设定的份数。Windows 可另行开启用户任务。恢复会校验并输出独立副本。见 [备份与恢复](BACKUPS.md)。导入前会做规则脱敏，仍可能保留私人内容。请在配对、授权模型或导出前核对范围。

</details>

## 文档与维护

| 文档 | 内容 |
| --- | --- |
| [MCP 指南](MCP.md) | 客户端配置、工具调用与记忆检索 |
| [版本与同步](VERSIONING.md) | 变更历史、回滚、冲突裁决、局域网配对和 WebDAV |
| [备份与恢复](BACKUPS.md) | 自动快照、保留策略、校验和恢复 |
| [本机 API](API.md) | 本机服务接口和请求示例 |
| [更新日志](CHANGELOG.md) | 开发中的变更和历史版本 |
| [贡献指南](CONTRIBUTING.md) | 问题反馈、本地开发、测试和打包 |

来源图标来自 [Lobe Icons](web/public/sources/LICENSE.txt)，界面字体为 [Geist](web/public/geist-LICENSE.txt) 与 [Noto Sans SC](web/public/noto-sans-sc-LICENSE.txt)。各商标归各自权利人所有。
