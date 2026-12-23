# Memory Hub

把不同智能体的会话、项目决策和已验证的做法放进本机资料库。切换电脑时，从项目最近一次会话继续，或把已经核对过的记忆交给另一个客户端。

![工作台示例，使用演示数据](design/Memory-Hub-Desktop.png)

## 开始使用

在 [Releases](../../releases) 里下载对应平台的压缩包，完整解压到本机。内置 Node.js 24.24.0、网页、字体和图标。

| 平台 | 下载文件 | 启动和退出 |
| --- | --- | --- |
| Windows x64 | `Memory-Hub-Windows-x64.zip` | 双击 **Memory Hub.exe**。关窗后继续在托盘运行，右键托盘图标选「退出」结束服务。需 .NET Framework 4.8 和 WebView2 Runtime。WebView2 缺失时使用本机浏览器。 |
| macOS 13.5+，Apple 芯片 | `Memory-Hub-macOS-arm64.zip` | 将 **Memory Hub.app** 放到「应用程序」再启动。关闭窗口后可从程序坞重开，⌘Q 退出。 |
| macOS 13.5+，Intel | `Memory-Hub-macOS-x64.zip` | 启动同上。 |

这是未做商业代码签名的便携发行版。Mac 启动程序使用本地签名，应用未做 Apple 公证。系统可能要求在「隐私与安全性」手动确认来源。浏览器入口为 Windows 的 `Start Memory Hub.cmd` 和 Mac 包内 `Contents/Resources/app/Start Memory Hub.command`。服务只在本机 127.0.0.1:4177 打开界面。同版可复用现有服务，升级时先退出旧版和正在访问同一库的 MCP 服务。可通过 `PORT` 指定端口。

首次打开是空库。选「导入本机历史」并勾选来源，或者直接配对已有设备。可在「最近会话」找到一段原文，点「存为记忆」。在右侧检查内容、来源和版本，确认后就能在另一个客户端检索。Ctrl+K 或 ⌘K 可跨项目搜索。工作台的磁带表示当前项目，拖动刻度或使用前后键切换，点击会话标题回到原文。需要换工具时可直接复制接续说明。

## 两台电脑之间

1. 在同一局域网中启动两台电脑上的应用。第一台打开「连接设置 → 设备与采集 → 生成邀请」。邀请码含临时凭据，有效期 10 分钟，请用可信渠道传递。
2. 第二台选择「输入邀请」，粘贴后申请加入。回到第一台核实设备名称并批准。两台同时运行时自动交换差异。首次连接可能需要允许本地网络通信。
3. 检查设备名称、在线状态与最近同步时间。在第二台核对项目和记忆，或手动触发「立即同步」。可暂停、恢复、撤销。转到其他网络且地址改变时，可能需要重新配对。

目前每个工作区可配对一个对端，使用独立的局域网 IPv4 端口和 TLS 1.3 PSK。同步项目映射（含路径）、所有状态的记忆、版本、冲突和选中的来源摘录。原始会话库、代码、模型凭据、摘要任务和登录留在各自电脑上。无法同时联网时，可在「手动同步」用 JSON 文件或 WebDAV/NAS 预览再合入。文件同步和自动配对各自独立。

大于 4 MiB 的传输按 512 KiB 分块，接收后校验再导入。相同内容的断点暂存最多保留 30 分钟。当前单库局域网同步上限为 16 MiB 序列化数据与 5 万条项目、版本等记录合计，先达到的限制生效。会话全文保存在本机索引，单独计算。项目合并、分叉裁决和 WebDAV 的细节见 [版本与同步](VERSIONING.md)。

## 采集和审核

「设备与采集」里选择来源并开启自动采集。首次扫描建立基线，之后监听文件变化并定期校对。会话空闲达到指定分钟数（默认 15）后，或执行「立即整理」时，生成待审候选。要提炼此前导入的记录，在「数据来源」手动运行离线提炼。列表显示实际已接入的来源。外部会话保持只读，源中删除的会话不会自动从本机索引中清除。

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

## 模型与订阅

本地导入、搜索和整理可以离线使用。后台模型摘要默认关闭。启用前先选择采集来源，再到「连接设置 → 模型与订阅」。

- **ChatGPT 订阅** 通过本机 Codex CLI 执行。安装支持只读、临时会话和结构化输出的 CLI 后，点「检查登录」。未登录时可在官方浏览器流程中授权，账号由 CLI 管理。
- **Magpie 或兼容网关** 填写网关地址（通常以 `/v1` 结尾）、模型及可选密钥，保存后确认启用。网关密钥只驻留在进程内，重启后需要重新填写。可单独检查本机 Magpie 的订阅额度和请求状态。账号切换、路由及套餐限额由提供方管理。

模型接收已授权来源的新增片段，每批最多 24 段、8,000 字符，按配置限制每天发起的摘要调用批次。采用本地日历日，失败重试也占用次数。达到上限后任务排队，关闭摘要或更换通道会清空待发送队列。单次摘要可能包含多次提供方内部请求，次数上限不等同于费用上限。模型生成的摘要需要人工审核。审阅来源时要考虑文字可能被截短。

## 给智能体使用

在每台电脑的「连接设置 → MCP 接入」选择客户端，复制本机生成的配置，合并到客户端配置后重载。可先用「本机自检」测试本机握手，再从客户端调用 `memory_list`，回到调用记录核对。客户端不同，配置与工具调用策略也不同。[MCP 指南](MCP.md) 列出工具、状态和接续方式。

## 数据与备份

Windows 使用解压目录下的 `data/memory-hub.db`。升级前退出旧服务和 MCP，备份并保留整个 `data` 目录。Mac 使用 `~/Library/Application Support/Memory Hub/memory-hub.db`。可用 `MEMORY_HUB_DB` 指向独立路径。不要同时在不同设备打开云盘里的同一 SQLite 文件。

本机数据库和快照为明文。启用按小时、6 小时、每天或每周的计划后，后台服务会创建一致性快照并保留设定的份数。Windows 可另行开启用户任务。恢复会校验并输出独立副本。见 [备份与恢复](BACKUPS.md)。导入前会做规则脱敏，仍可能保留私人内容。请在配对、授权模型或导出前核对范围。

## 从源码构建

使用 Node.js 24 LTS。在仓库根目录运行以下命令。

```sh
npm ci
npm run build
npm start
```

`npm run dev` 开启开发模式。`npm run sync` 兼容最初六路来源，使用界面导入可以逐项选择。运行 `npm test`、`npm run test:flows`、`npm run test:browser`、`node tests/ui-browser.mjs`、`node tests/continuity-browser.mjs` 做回归。Windows 可设置 `WORKBENCH_DIST=dist` 与 `CHROME_PATH`。API 见 [接口说明](API.md)。

Windows 打包需要 Python 3.11+、.NET Framework 编译器和 npm。先运行 `npm pack node-win-x64@24.24.0 --ignore-scripts`，再运行 `python scripts/package-windows.py`。Mac 原生程序可用 macOS 构建工作流或 `desktop/macos/build.sh` 编译，将 `MemoryHub-arm64` 与 `MemoryHub-x64` 放入 `.test-mac-runtime/`。在完成 Windows 打包的同一工作树中安装 Pillow 后运行 `python scripts/package-macos.py`。

来源图标选自 Lobe Icons 1.107.0，各商标归对应权利人所有。字体为 Geist 和 Noto Sans SC。相关许可随资源提供。
