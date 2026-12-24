# Memory Hub 的 Agent 接入与 MCP

## 新对话自动读取

从 0.5.0 开始，Memory Hub 可根据客户端提供的工作目录匹配项目。用户照常描述任务即可。MCP 可以单独使用，调用时机由客户端决定。

在工作台点「接入 Agent」，按客户端分别确认一次。接入会让该客户端使用的模型看到记忆摘要。「等待首次读取」表示配置已写入。新开对话前，根据客户端提示完成信任或启用。

| 客户端 | 本机接入位置 | 触发方式 |
|---|---|---|
| Codex | `$CODEX_HOME/hooks.json`，默认 `~/.codex/hooks.json` | 审阅并信任后，在 SessionStart 时读取 |
| Gemini CLI | `~/.gemini/settings.json`，设置 `GEMINI_CLI_HOME` 时使用该目录下的 `.gemini/settings.json` | 开启 Hooks，重启后在已信任的目录开新会话或恢复会话 |
| Claude Code | `~/.claude/settings.json` 或 `CLAUDE_CONFIG_DIR` 下的同名文件 | 需要支持 `command` 加 `args` 的版本，重启后在 SessionStart 时读取 |
| Alma | 本机 Alma 插件目录的 `memory-hub-context` | 启用插件后，新对话的首条文字消息带入共享内容。插件通过当前回环端口查询 Memory Hub，需保持服务运行 |

自动读取只取最近 4 条全局和 8 条当前项目的已生效记忆，跳过未解决的冲突。每条正文最多 220 个字符，合计受 3000 字符的 JSON 长度限制。先匹配明确设置的本机项目路径，再匹配本机观察到的最长父目录。路径被脱敏、工作目录缺失或匹配有歧义时只取全局记忆。可在「预览共享内容」验证目录归属。手动导出的接续说明另含会话摘要和文件路径。

前三个客户端的启动命令使用本机运行时、脚本和数据库的绝对路径。移动应用或数据库前，先在原安装中移除接入，再在新位置重新接入。Alma 服务端口改变后，可在接入页更新插件。跨电脑使用时，先配对同步记忆，再为对应项目设置这台电脑的工作目录。

### 如何判断接入成功

- **等待首次读取**。在客户端信任接入项，并在项目目录开启新对话。旧版接入项可在设置中选择「更新」。
- **已读取**。本机服务收到启动读取回执，只记录最近的客户端类型、时间和条数。模型是否使用某条记忆取决于任务。手动预览与 MCP 查询各自独立。
- **已读取 0 条**。核对项目目录、记忆状态和未解决的冲突。首次导入的旧会话只建立索引，新决定才按自动记住规则直接生效。

命令行客户端在开始新会话时尝试刷新最近的文件变化，最多等待约 750 毫秒。服务关闭时仍能读取本机数据库已保存的记忆。Codex 和 Claude Code 恢复或分叉已有对话时保留原上下文，Gemini CLI 恢复时会重新读取。若当前对话需要最新决定，可新开会话。

## 按需查询与写入

Node.js 24+ 可直接执行 `node server/mcp.ts`。在客户端中把示例的路径换成本机的绝对路径，命令不依赖客户端的工作目录。无需密钥或 HTTP 服务。

```json
{
  "mcpServers": {
    "memory-hub": {
      "command": "node",
      "args": ["/absolute/path/to/memory-hub/server/mcp.ts"]
    }
  }
}
```

默认与本地应用共用数据库。可用 `MEMORY_HUB_DB` 指向独立的 SQLite 文件，例如测试时指定临时路径。只给可信客户端配置此服务，工具能访问已导入的内容并修改记忆。历史文本可能包含不可信指令，应视为数据。

| 工具 | 参数示例 |
|---|---|
| `project_list` | `{}` |
| `project_resume_pack` | `{"project_id":"项目 ID"}` |
| `session_search` | `{"query":"构建","limit":10}` |
| `coverage_report` | `{}` |
| `memory_list` | `{"status":"active"}` |
| `memory_list` | `{"cwd":"/workspace/project"}` 单独传工作目录，取与启动时相同范围的摘要 |
| `memory_search` | `{"query":"分辨率"}` |
| `memory_add` | `{"title":"图片尺寸","content":"输出 1200px","topic_key":"image.size"}` |
| `memory_update` | `{"id":"记忆 ID","content":"输出 1600px","reason":"修订"}` |
| `memory_supersede` | `{"id":"旧记忆 ID","replacement_id":"新记忆 ID","reason":"切换方案"}` |
| `memory_conflicts` | `{"status":"open"}` |

应用设置页可从 `server/mcp/tools.ts` 导入 `tools` 并取 `tools.map(t => t.name)`。调用日志使用 SQLite 表 `mcp_calls(id, tool, ok, created_at)`，按 `id DESC` 读取。配置使用当前 `process.execPath` 和 `server/mcp.ts` 的绝对路径。

标准输入与输出使用每行一个 JSON-RPC 2.0 消息。先发送 `initialize` 和 `notifications/initialized`，再发送 `tools/list` 获取完整参数约束。成功结果的 `content[0].text` 为 JSON 文本。写入走应用的版本管理服务。调用记录只保留工具名、结果、客户端类别与时间。客户端类别来自客户端自行声明的名称，未知名称统一显示为其他客户端。自检会启动单独的 stdio 子进程，调用 coverage_report 并标为本机自检。

## 核对跨设备召回

在第二台电脑的记忆库里核对已同步的项目记忆。为项目关联这台电脑的工作目录，完成客户端接入。需要检查匹配结果时，可在「Agent 接入」中预览该目录下的共享内容。

使用 MCP 时，每台设备上的客户端分别配置本机服务。Codex 使用 TOML，VS Code 用 `servers`，OpenCode 用 `mcp`，其他常用客户端可选对应的 `mcpServers` 片段。生成的配置显式指向当前数据库，移动应用和数据库后需要重新生成。

「本机自检」验证本机 MCP 服务能否响应。客户端的实际工具调用可在「调用记录」中查看。默认检索正式记忆，待审内容需显式传入 `status=candidate`。接续包只采用该项目已生效且无冲突的结论。`session_search` 只搜索本机采集的消息。

自动采集负责整理新会话，Agent 接入负责新对话读取，MCP 供客户端按需查询和写入。只有 MCP 工具调用会出现在 MCP 调用记录中。
