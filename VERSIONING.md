# 记忆版本、冲突裁决与跨设备接续

`server/versioning.mjs` 导出 `createVersioning(db)`。传入已初始化的 SQLite `DatabaseSync` 即可得到服务 `v`。服务在同一数据库中保存版本详情和冲突双方的版本 ID。

## 查看与恢复历史

`memories.current_rev_id` 指向当前采用的快照。每次变更都追加版本，记录父版本、标题、正文、状态、分类、主题、来源、替代关系、原因、作者、设备和时间。编辑和状态操作可传 `expected_rev_id`，与当前版本不符时返回 HTTP 409。

| 操作 | 接口与行为 |
| --- | --- |
| 创建和编辑 | `POST /api/memories` 创建正式记忆或候选，`PATCH /api/memories/:id` 编辑正文及元数据。可传 `reason` 和 `author_agent`。 |
| 审核与遗忘 | `POST /api/memories/:id/:action` 支持 `approve`、`reject`、`forget`、`restore`。拒绝候选和遗忘都将状态改为 `forgotten`。恢复沿第一父版本回溯到最近一次遗忘前的状态。 |
| 替代与回滚 | 同一操作接口的 `supersede` 可指定同范围内的正式记忆 `replacement_id`，也可提供正文创建替代项。`revert` 按 `rev_id` 复制历史快照。恢复与回滚均追加版本，用 `reverted_from` 记录目标。 |
| 历史与差异 | `GET /api/memories/:id/revisions` 按本机追加序号降序返回。`GET /api/memories/:id/diff?from=版本ID&to=版本ID` 比较同一记忆的两个版本，返回正文逐行差异 `lines`、标题差异 `title` 和状态变化 `status`。 |

## 来源与项目接续

创建记忆或编辑来源时，可选填 `source_message_id` 关联本机已有消息。服务从消息推导 `source_session_id`，校验显式提供的会话 ID，并用脱敏后的消息前 500 个字符生成 `source_excerpt`。仅关联会话时也会检查会话是否存在。`origin_flag` 记录生成方式，可取 `manual`、`heuristic`、`llm`、`imported` 或 `demo`。

`GET /api/memories/:id/source` 返回来源 ID、摘录及本机可查到的 `session` 和 `message`。跨设备同步携带来源引用和摘录。目标设备缺少原会话或消息时，对应对象返回 `null`，仍可按 ID 和摘录核对。

`GET /api/projects/:id/resume` 或 `v.resume(id)` 生成项目目标、进度、决策、工作流、失败经验、待办、下一步、近期会话摘要、来源索引，以及可复制的 `markdown` 和 `prompt`。推荐只采用本项目中没有待裁决冲突的 `active` 记忆。冲突单列，路径标注为“本机可用”或“仅其他设备或本机缺失”，并过滤敏感路径。

## 导入预览与分叉

`GET /api/bundle` 或 `v.exportBundle()` 导出脱敏的 `memory-hub` v1 JSON，包含项目、记忆、完整版本历史和冲突记录。原始会话、消息表和连接凭据不随包导出。项目优先按 ID 匹配，其次按可用的 `git_remote` 匹配，合并路径、别名和设备列表时本机条目优先。

1. 向 `POST /api/bundle` 提交 `{bundle, preview: true}`。预览在事务保存点内执行实际校验、合并和冲突检测，随后回滚。项目、记忆、版本、冲突及同步日志均不落库。`v.importBundle(bundle)` 默认预览，HTTP 接口要求显式传布尔值。
2. 核对 `added`（新增记忆）、`updated`（已有记忆补入版本）、`skipped`（该记忆的版本均已存在）和 `conflicts`（新增待裁决冲突）。保留分叉也计入 `updated`，当前采用的内容可能仍是本机版本。
3. 确认后向同一接口提交 `{bundle, preview: false}`，按当时的本机状态重新合并并记录同步摘要。重复版本 ID 的快照不一致、祖先缺失、替代链成环等校验失败会使整次导入回滚。

同一记忆沿 `parent_rev_id` 和 `merge_parent_id` 两条父链判断祖先关系。导入按父版本在前的顺序扫描全部分支，找出从本机当前版本可达的分支末端。`rev_no` 只表示本机追加顺序，`rev_count` 包含各分支上的版本。

| 远端历史 | 导入结果 |
| --- | --- |
| 本机当前版本是远端当前版本的祖先 | 快进到远端版本，补齐中间快照并保留父子关系。 |
| 远端当前版本与本机分叉，转发的其他分支中有唯一一个本机后代末端 | 沿本机分支快进到该末端，采用其内容、状态和来源等快照信息。保留远端分叉，按末端版本登记冲突。 |
| 远端当前版本与本机分叉，转发的其他分支中有多个本机后代末端 | 将本机原结论追加为一个 `sync_import` 版本，使它成为独立末端，各分支保留供裁决。重复导入同一包只跳过已有版本。 |
| 远端历史没有本机当前版本的后代 | 保留本机当前版本，追加新分叉并登记待裁决冲突。 |
| 相同包或已包含的旧历史 | 跳过已有版本。重放已合并的旧分支不会重新触发同一冲突。 |

例如，C 当前采用 B1，A 转发的包中包含当前版本 A1 和从 B1 继续编辑的 B2。C 导入后采用 B2，只需裁决 A1 与 B2 这一对版本。C 可将两条分支继续转发，也可裁决后将双亲合并版本同步回 A 和 B。

## 冲突裁决

`GET /api/conflicts` 默认返回待裁决项及双方快照 `a`、`b`。冲突按双方版本 ID 去重。除同一记忆分叉外，服务也检查同一范围内主题相同或内容近似的正式记忆，识别端口、数值、路径及肯定与否定的差异。可调用 `v.detect()` 重新扫描全部记忆。

向 `POST /api/conflicts/:id` 提交 `action` 和可选的 `reason`。`merge` 需要新正文 `content`，标题 `title` 可选。

- **同一记忆分叉**时，`keep_a`、`keep_b` 采用指定快照，`merge` 采用新结论，`dismiss` 沿用本机当前内容。四种操作均追加双亲合并版本，`parent_rev_id` 指向本机原当前版本，`merge_parent_id` 指向另一分支末端。另一台设备导入后可沿任一父链快进。
- **不同记忆冲突**时，`keep_a` 或 `keep_b` 使另一条记忆被替代，并在保留项上记录裁决。`merge` 创建新记忆并替代双方。`dismiss` 仅忽略这一对版本。

## WebDAV 配置与防覆盖

创建 WebDAV 客户端时读取一次环境变量。也可用 `v.webdav.configure({url, path, username, password})` 调整运行时配置。`status()` 返回 `configured` 和 `has_password` 两个标志。未配置时仍可通过本地 JSON 包同步。

| 环境变量 | 含义 |
| --- | --- |
| `MEMORY_HUB_WEBDAV_URL` | WebDAV 目录地址。使用 HTTPS，HTTP 仅限 IPv4 回环地址（如 `127.0.0.1`）。地址须省略凭据、查询串和片段。 |
| `MEMORY_HUB_WEBDAV_PATH` | 同源目标文件路径，默认 `memory-hub.json`。 |
| `MEMORY_HUB_WEBDAV_USERNAME` | 可选的 Basic 认证用户名。 |
| `MEMORY_HUB_WEBDAV_PASSWORD` | 可选的 Basic 认证密码，仅在运行时使用。 |

`POST /api/webdav` 的 `action` 可取 `test`、`pull` 或 `push`。`test` 对目录发送 OPTIONS。`pull` 通过 GET 返回 `{bundle, preview}`，确认导入仍需提交同一份包到 `/api/bundle`。客户端拒绝重定向，单次请求超时为 5 秒，下载上限为 16 MiB。

- 首次上传或缺少安全更新条件时，`push` 使用 `If-None-Match: *`，仅允许创建新文件。
- 更新已有文件需在同一客户端先 `pull`，取得单个强 ETag，且预览中 `added`、`updated`、`conflicts` 均为 0，`skipped` 等于远端记忆总数。若拉取发现新版本，先确认导入并裁决分叉，再拉取一次。
- 推送前核对包格式和版本、远端全部历史快照（忽略本机序号）、记忆范围和祖先关系。每条远端当前版本都须与本机当前版本相同或为其祖先。远端已有的冲突记录须逐条一致。
- 每个远端项目都须在本机保留。各设备独立创建 `inbox`，项目比较忽略 `created_at` 和 `updated_at` 的差异。`root_paths_json`、`devices_json`、`aliases_json` 按字符串集合比较，本机可以调整顺序或增加条目，须保留全部远端条目。其余项目字段须完全一致。以上检查全部通过后才发送带该强 ETag 的 `If-Match` 条件 PUT。
- 如果文件已存在而请求只允许创建，或远端在拉取后已变化，服务器可返回 HTTP 412。客户端报告 `WEBDAV_CONFLICT`，应重新拉取并核对差异。每次 PUT 后、端点或凭据变更后，需重新拉取才能再次更新已有文件。

## 双机配对与项目迁移

在局域网中以一次性邀请和设备批准建立一对一配对。待批准的角色随本机状态持久化。应用内的编辑通常经 300 毫秒防抖发出，双方另有约 30 秒的周期核对，用于发现跨进程写入和重试。离线期间保留本地修改。设备不再互信时应在两端明确撤销。

双方先交换内容摘要。有效基线对应最近一次对端接收的本端摘要，失效时回退到完整包。项目迁移通过追加 move 版本记录来源和目标，合并历史保留重定向。跨端分叉由用户裁决。两端都应使用 0.4.0 或兼容新版本。老版本直接改写归属且缺少迁移记录的矛盾历史可能需要先人工核对。

4 MiB 以上的包使用分块协议，每块最多 512 KiB。接收端验证偏移和摘要，在全部块到齐并通过校验后才合入。半成品不推进已接受的版本，30 分钟内同一传输可从最新完整块恢复。局域网快照处理上限为 16 MiB 和合计 50,000 行。
