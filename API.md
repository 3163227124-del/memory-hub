# Memory Hub 本机 API

浏览器与本机服务同源。除下载外均使用 JSON，错误返回 {error}。路径中的 ID 需 encodeURIComponent。业务数据沿用下划线字段，备份接口采用下表列出的字段。

## 记忆管理与备份

| 请求 | 行为 |
| --- | --- |
| `GET /api/memories/:id/source` | 提供原始会话、消息及摘录。本机没有会话时可能只有摘录。 |
| `POST /api/memory-categories` | 发送 `{items:[{id,expected_rev_id}],category}`。每项都要能编辑且版本一致，成功返回 `{updated}`，任何一项失效则整批回滚。 |
| `GET /api/backups` | 返回 `enabled`、`intervalHours`、`keep`、`directory`、`nextAt`、`running`、`lastSuccess` 和 `history`。 |
| `POST /api/backups/plan` | `{enabled,intervalHours,keep}` 更新计划，不安装系统任务。 |
| `POST /api/backups/run` | `{}` 请求一次手动快照。 |
| `POST /api/backups/:id/verify` | `{}` 重新核验已有副本。 |
| `POST /api/backups/:id/restore` | `{confirm:true}` 校验并恢复到独立目录，`path` 返回包含 `memory-hub.db` 的目录，不替换活动库。 |
| `GET /api/backups/task` | 获取 Windows 任务状态，检查失败时不推断成已开启。 |
| `POST /api/backups/task` | 显式确认后发送 `{action,confirm:true}`，限 `install`、`enable`、`disable`、`remove`。 |
| `GET /api/continuity` | 返回 `enabled`、`sources`、`autoRemember`、`rememberedDecisions`、`idleMinutes`、`pollMs`、`debounceMs`、`lastCheckedAt`、`lastScanAt`、`lastChangeAt`、`lastOrganizedAt`、`pendingSessions`、`nextOrganizeAt`、`running`、`lastError`、`addedCandidates`、`revision`、`summaries` 和 `lastMcpCall`。`rememberedDecisions` 为本机累计自动写入数，包含随后被遗忘或替代的记忆。暂停或无待整理会话时 `nextOrganizeAt` 为 null。 |
| `POST /api/continuity` | 传 `{enabled,sources,idleMinutes,autoRemember?}` 保存配置。启用时必须选源。可选布尔值 `autoRemember` 仅影响后续增量，省略时保留旧设置，未配置时为 false。传 `{action:'scan'\|'organize'}` 可立即扫描或整理。 |
| `GET /api/peers` | 读取局域网设备配对状态，含 `enabled`、`deviceName`、`peers`、`pending`、`request`、`lastError`、`revision`、`syncIntervalMs`、`notifyDebounceMs`。默认关闭，零监听。 |
| `POST /api/peers` | `{action,id?,invitation?}`，支持 `invite`、`join`、`approve`、`reject`、`revoke`、`disable`、`sync`。仅 `invite` 返回本次一次性的 `invitation` 与 `expiresAt`。 |
| `POST /api/gateway/status` | `{}` 只读探测本机 `127.0.0.1:3425` 的 `/v1/magpie/quotas` 与 `/v1/magpie/usage`，剥离账号名、凭据与错误正文，不调用模型。 |
| `GET /api/health` | 返回当前进程的 ok、app 和 version。 |
| `POST /api/mcp/check` | 启动使用当前本机库的 stdio 进程，检查工具列表和覆盖统计。 |
| `GET /api/agents` | 返回每个客户端的 `client`、`installed`、`lastReadAt`、`lastReadCount` 以及可能的 `outdated`、`foreign` 或 `error`。读取时间与数量为 null 表示尚未收到读取回执，数量为 0 表示本次没有可用记忆。 |
| `POST /api/agents` | 从同源界面提交 `{client,action,confirm:true}`。客户端可选 codex、gemini、claude、alma，操作可选 enable 或 disable。 |
| `POST /api/agents/context` | 发送 `{cwd}` 预览匹配的项目名、记忆摘要、共享上下文和路径脱敏标志。空字符串只取全局。已接入的 Alma 插件额外发送 `client:'alma'` 记录首次读取。 |
| `POST /api/agents/refresh` | 本机启动钩子发送 `{}`，自动导入和自动记住均开启时合并并发请求，检查已授权来源的增量。 |
| `POST /api/agents/read` | 已接入的命令行客户端回传 `{client,count}`，记录最近一次读取的时间和数量。 |
| `GET /api/subscription` | 检查本机 Codex CLI 登录状态，只返回状态类别。 |
| `POST /api/subscription` | 提交 `{action:"login"}` 启动官方浏览器登录。 |
| `POST /api/summaries` | `{provider:"gateway"或"codex",dailyLimit:8,confirm:true}` 选择后台模型，`{provider:"off"}` 停用并清空队列。 |

所有 POST 使用 `application/json`。`GET /api/locations?type=memory&id=…` 查询可用的本机位置，类型支持 `memory`、`session`、`project`。`POST /api/locations/open` 提交 `{type,id,index,token}` 定位该记录的已知路径，拒绝自填路径。仅在用户主动点击时调用。

## 原有接口

- GET /api/state → {projects,memories,conflicts,sources,alerts,trend,stats,settings,tools,logs,mcp}。projects 附加 paths、aliases、devices 数组，session_count、by_source、memory_count、latest_session。sources 包含 warnings 数组、session_count、message_count、candidate_count、active_count、redactions、last_sync、status、source。memories 附 source，conflicts 为 open 行。alerts 字符串数组，trend 为 {date,count}[]，stats 为 {sessions,messages,redactions}。settings 为 {gateway,model,webdav_url,webdav_user,has_password,has_key}。tools 是工具名数组，logs 含 tool、client、ok、created_at，mcp 为配置对象。
- GET /api/sessions?project_id= → session[]，GET /api/sessions/:id → {...session,messages}，GET /api/memories/:id → {...memory,revisions}，GET /api/resume/:projectId → {markdown,...}。GET /api/search?q=&source=&project_id=&type= → [{type:'project'|'message'|'memory',id,title,snippet,project_id,session_id,source}]。GET /api/bundle 下载。
- POST /api/projects 新建，/api/projects/:id 编辑或 {action:'merge',target_id}，/api/sessions/:id {project_id}，/api/memories 新建，/api/memories/:id {action:'edit'|'approve'|'reject'|'supersede'|'revert'|'forget'|'restore',rev_id?,title?,content?,reason?...}，/api/conflicts/:id {action:'keep_a'|'keep_b'|'merge'|'dismiss',title?,content?,reason?}。
- POST /api/sync 同步直到完成，/api/extract {mode:'offline'|'gateway'} → {added}，/api/bundle {preview:boolean,bundle} → {added,updated,conflicts,skipped}，/api/settings {gateway,model,webdav_url,webdav_user,password,key}，/api/webdav {action:'test'|'push'|'pull',preview?}。pull 返回合入预览和 bundle，确认用本地 /api/bundle 提交同一份数据。
