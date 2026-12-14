# Agent Radar — 多 Agent 进度雷达

一个本地小胶囊，把几个 Agent 的进度收进同一个视图：**谁在跑、谁在等你批准、谁在等你回答、谁刚做完没看**。
雷达在本机汇总状态。此仓库的 Release 提供 **DeepSeek Harness 桌面插件**，不是独立 App。

> **[v0.9.41 插件下载与校验](https://github.com/pawsey0319/dsh-agent-suite/releases/tag/v0.9.41)** · Apple Silicon（arm64）· macOS 26 或更高。已在 DSH Desktop 0.3.0-rc.1 验证，修复升级后原生胶囊一直离线。其他版本未验证。独立 App 另见 [agent-radar](https://github.com/pawsey0319/agent-radar)。

## 在 DSH 中安装或升级

复制这段话发给 DSH：

```text
请用 plugin_manager 的 install_bundle 安装或更新 @pawsey0319/dsh-agent-suite 到 0.9.41。下载 https://github.com/pawsey0319/dsh-agent-suite/releases/download/v0.9.41/pawsey0319-dsh-agent-suite-0.9.41.tgz 到本地，先校验 SHA-256 为 859174ba9fa0c256e9e8ed270f8b4ba17bf3d883cf51a275faa9d75e7112329d，不一致就停止；使用本地包安装。报告版本和是否需要重启，不自动重启。
```

如提示需重启，先保存工作再手动重启 DSH。请选 Release 中的 `.tgz` 而不是 Source code；包内历史说明的旧链接不适用于本次升级。

## 支持哪些 Agent

| Agent | 怎么接进来 | 能看到 | 就地批准/回答 | 点击跳回 |
| --- | --- | --- | --- | --- |
| **DSH 桌面版** | DSH 插件（宿主内通道） | 运行 / 等批准 / 等回答 / 完成 / 失败 | ✅ 被 DSH 接管时可答 | ✅ 跳到对应会话 |
| **Claude Code（CLI）** | `~/.claude/settings.json` hooks + 会话文件 | 运行 / 等批准 / 等回答 / 完成 | ❌ 只读，引导回 App | ✅ 打开 Claude Code |
| **Codex（CLI 与 ChatGPT.app 桌面端）** | `~/.codex` 的 rollout + notify 链 | 运行 / 完成 / 失败 | ❌ 只读 | ✅ 打开 ChatGPT |
| **Claude 桌面端（Claude.app）** | 只读 `~/Library/Application Support/Claude-3p/local-agent-mode-sessions/…/audit.jsonl`（不写任何配置、不依赖 hooks） | 运行 / 等批准 / 等回答 / 完成 / 失败（App 中途退出时标「结果未确认」） | ❌ 只读 | ✅ 跳到那一条会话 |
| **DuMate（桌面端）** | 本地日志流 `AgtEvent.log` | 运行 / 等回答 / 完成 / 失败 | ❌ 只读（回 DuMate 里答） | ✅ 打开 DuMate |
| **WorkBuddy（桌面版）** | 审计日志 `~/.workbuddy/audit-log` | 只报「命令待确认」；**没有完成态** | ❌ 只读 | ✅ 打开 WorkBuddy |
| 豆包 / Comate | 暂未接入（fail-closed，永不显示假状态） | — | — | — |

- **Claude 桌面端是只读接入**：它的代码跑在本机虚拟机里，但会话状态会写进 `audit.jsonl`，所以不装 hooks 也能看到五态。代价是两件事做不到——不能替你在胶囊里批准，也拿不到「用哪个模型」之类的会话细节；点行只跳到那一条会话，不在桌面端里操作。**已知限制**：同一任务同时走 CLI 与桌面端时，靠 `session_id` 与 hook 的 `session_id` 对齐，实测样本一致，但没有跨端可验证的同身份字段，属未证假设。
- 所有外部 Agent 都是**只读观察**：胶囊不会替你批准。能就地答的只有 DSH 自己被接管的那类提问；其余一律弹「回 X 里回答」，点一下直接跳过去。

## 装完怎么用

启用插件后，将鼠标移到圆形胶囊上展开任务列表。点击 DSH 会话请求跳转，按住 Option 点击查看详情。外部 Agent 需要各自的事件来源；安装插件并不等于已配置外部 hooks。

## 组成

| 包 | 作用 |
| --- | --- |
| `packages/radar-core` | 统一事件模型 `eventModel 1.0.0`：归一化、去重、优先级、各家解析器 |
| `packages/radar-hud` | 桌面胶囊（原生 AppKit 二进制，随包分发，无需本机编译） |
| 交付 A | DSH 插件 `@pawsey0319/dsh-task-radar` / `dsh-agent-bridge` / `dsh-judge` / `dsh-office-artifacts` |

## 边界与已知限制

- **只读**：外部 Agent 的批准/回答不会被代做，胶囊只负责告诉你、并把你送回去。唯一例外是 DSH 自己接管后的提问。
- **WorkBuddy 没有完成态**：它的审计日志只记安全决策，不记任务开始/结束，所以只会在「命令待确认」时出声。
- **DuMate 需要 App 开着**：读的是它正在写的日志，App 关掉就没有新事件。
- **数据范围**：原生胶囊使用插件专用连接。插件会在宿主状态目录生成 `active-roots-v1.json`（0600），包含散列标识、运行依据、经过滤的会话标题；标题仍可能含隐私。没有对话原文、审批凭据和跳转指令。独立版需另行授权读取。
- **卸载**：用 DSH 的插件管理移除整合包；独立 App、外部工具和它们的配置需分别管理。

## 常见问题

- **胶囊离线**：检查 DSH 当前加载的整合包版本和启用状态。普通浏览器直接请求接口返回 401 并不代表胶囊离线。
- **出现两个胶囊**：确认是否同时启动了插件和独立 App，再决定保留哪一个。
- **Codex 显示运行但已经结束**：需要新版 adapter（0.9.11 起识别 `task_complete` 等终止事件，并用「10 分钟无进展 / 进程已退出」兜底）。

版本记录见 [CHANGELOG](CHANGELOG.md)。
