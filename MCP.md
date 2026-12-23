# Memory Hub MCP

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
| `memory_search` | `{"query":"分辨率"}` |
| `memory_add` | `{"title":"图片尺寸","content":"输出 1200px","topic_key":"image.size"}` |
| `memory_update` | `{"id":"记忆 ID","content":"输出 1600px","reason":"修订"}` |
| `memory_supersede` | `{"id":"旧记忆 ID","replacement_id":"新记忆 ID","reason":"切换方案"}` |
| `memory_conflicts` | `{"status":"open"}` |

应用设置页可从 `server/mcp/tools.ts` 导入 `tools` 并取 `tools.map(t => t.name)`。调用日志使用 SQLite 表 `mcp_calls(id, tool, ok, created_at)`，按 `id DESC` 读取。配置使用当前 `process.execPath` 和 `server/mcp.ts` 的绝对路径。

标准输入与输出使用每行一个 JSON-RPC 2.0 消息。先发送 `initialize` 和 `notifications/initialized`，再发送 `tools/list` 获取完整参数约束。成功结果的 `content[0].text` 为 JSON 文本。写入走应用的版本管理服务。调用记录只保留工具名、结果、客户端类别与时间。客户端类别来自客户端自行声明的名称，未知名称统一显示为其他客户端。自检会启动单独的 stdio 子进程，调用 coverage_report 并标为本机自检。

## 核对跨设备召回

先在第一台电脑新建带有唯一关键词的项目记忆。两端连接并同步后，在第二台打开「MCP 接入」，复制该设备自己的配置。Codex 使用 TOML，VS Code 用 servers，OpenCode 用 mcp，其他常用客户端可选对应的 mcpServers 片段。生成的配置显式指向当前数据库，移动应用和数据库后需要重新生成。

让客户端调用 project_list 查找正确的项目 ID，再调用 memory_search 或 project_resume_pack。默认检索正式记忆，待审内容需显式传入 status=candidate。接续包只采用该项目已确认并且没有未裁决冲突的结论。session_search 只搜索本机采集的消息。可在「模型与订阅」开启摘要，摘要经审核后进入默认召回。

项目来源读取与 MCP 客户端接入分别配置。若客户端没有主动调用工具，可以复制工作台的接续说明粘贴到目标会话。
