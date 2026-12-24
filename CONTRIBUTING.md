# 参与贡献

## 反馈问题

在 [Issues](https://github.com/3163227124-del/memory-hub/issues) 搜索相似问题。新建报告时，请说明使用的 Memory Hub 版本、系统与架构、启动方式、涉及的客户端、复现步骤、预期结果和实际结果。

导入问题可附「数据来源」中的状态和脱敏后的最小示例。同步问题请注明两端版本、配对方式和最近一次成功同步的时间。请用虚构的项目名、路径和对话复现问题，保护原始会话、数据库、邀请码和凭据。

## 本地开发

使用 Node.js 24 和 npm，在仓库根目录执行以下命令。

```sh
npm ci
npm run dev
```

默认入口为 `http://127.0.0.1:4177/`。设置 `PORT` 可以避开已运行的实例。`MEMORY_HUB_DB` 可以指向单独的 SQLite 文件。开发库也能读取本机对话，调试导入时可使用下面的隔离测试。

| 目录 | 主要职责 |
| --- | --- |
| `web/` | React 工作台、连接设置、导入与审核界面 |
| `server/adapters/` | 只读读取各客户端的本机记录 |
| `server/mcp/` | MCP 工具与调用记录 |
| `server/agents/`（开发预览） | 新会话启动上下文与客户端接入 |
| `server/history/` | 记忆版本、冲突和跨设备合并 |
| `desktop/`、`scripts/` | 桌面启动器、打包与验收脚本 |

## 验证改动

根据改动范围选择对应命令。浏览器检查使用 Chrome 或 Chromium，可用 `CHROME_PATH` 指定可执行文件。

| 目的 | 命令 |
| --- | --- |
| 生产构建 | `npm run build` |
| 单元与集成测试 | `npm test` |
| 完整业务流程 | `npm run test:flows` |
| MCP 协议 | `npm run test:mcp` |
| 浏览器验收 | `npm run test:browser`、`node tests/ui-browser.mjs` |
| 自动导入与设备配对 | `node tests/continuity-browser.mjs` |
| 工作台交互 | 将 `WORKBENCH_DIST` 指向构建目录后运行 `node --test test/workbench-browser.test.js` |

`npm run build` 会刷新 `dist/`。如果已有服务正在使用该目录，可在独立副本构建，并让 `WORKBENCH_DIST` 指向副本的产物。`npm run sync` 会读取最初六个本机来源并写入资料库。

## 提交变更

从 `main` 创建分支，每个 Pull Request 尽量解决一个明确的问题。在说明中写清用户可见的变化、复现方式、执行过的验证以及兼容性影响。涉及界面的改动请使用演示数据截图。面向用户的变更可记录在[更新日志](CHANGELOG.md)的「尚未发布」章节。

## 桌面打包

### Windows x64

准备 Python 3.11+、.NET Framework 编译器和 npm，完成生产构建后运行以下命令。

```sh
npm pack node-win-x64@24.24.0 --ignore-scripts
python scripts/package-windows.py
```

### macOS

使用 macOS 原生启动器工作流或 `desktop/macos/build.sh` 构建 `MemoryHub-arm64` 与 `MemoryHub-x64`，放到 `.test-mac-runtime/`。在已生成 Windows 便携包的同一工作树安装 Pillow，运行 `python scripts/package-macos.py` 生成两个架构的压缩包。
