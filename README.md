# Agent Radar — 多 Agent 进度雷达

一个本地小胶囊，把几个 Agent 的进度收进同一个视图：**谁在跑、谁在等你批准、谁在等你回答、谁刚做完没看**。
全部在本机 `127.0.0.1`，不联网、不上传。

> 一份核心，两种交付：用 DSH 就装插件；不装 DSH 也能用独立进程看 Claude Code / Codex / DuMate / WorkBuddy。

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

## 安装（一行）

**独立版（不依赖 DSH）**

```bash
curl -fsSL https://raw.githubusercontent.com/pawsey0319/dsh-agent-suite/main/install.sh | bash
```

它只做三件事：下载最新包到 `~/.agent-radar/pkg`、打印版本、跑只读体检（`doctor` 11 项）。**不写任何配置**。
看完体检想真的接进去（hooks / notify 会先备份、失败回滚）：

```bash
curl -fsSL https://raw.githubusercontent.com/pawsey0319/dsh-agent-suite/main/install.sh | bash -s -- --apply
```

**DSH 插件**

```bash
curl -fsSL https://raw.githubusercontent.com/pawsey0319/dsh-agent-suite/main/install.sh | bash -s -- --plugin
```

或者直接在 DSH 会话里说一句：

```text
plugin_manager install_bundle https://github.com/pawsey0319/dsh-agent-suite/releases/download/v0.9.22/pawsey0319-dsh-agent-suite-0.9.22.tgz
```

**让其他 Agent 帮你装**（Claude Code / Codex / DSH 都能照做）——把下面这段原样发给它：

```text
帮我装 agent-radar（多 agent 进度雷达）：跑
curl -fsSL https://raw.githubusercontent.com/pawsey0319/dsh-agent-suite/main/install.sh | bash
把 doctor 输出贴给我；我同意后你再跑同样的命令并加 -s -- --apply。
写 hooks/notify 前必须先备份，失败就停并回滚，不要打印任何 token。
```

## 装完怎么用

```bash
AR="node $HOME/.agent-radar/pkg/packages/agent-radar/bin/agent-radar.mjs"
$AR install --all          # 先看计划（dry-run，不动文件）
$AR install --all --apply  # 真写入（写前备份）
$AR start                  # 起守护进程 + 胶囊
$AR doctor                 # 随时体检
$AR stop                   # 停止（顺带收掉胶囊；0.9.23+ 胶囊也会在宿主消失后自退）
```

## 组成

| 包 | 作用 |
| --- | --- |
| `packages/radar-core` | 统一事件模型 `eventModel 1.0.0`：归一化、去重、优先级、各家解析器 |
| `packages/radar-hud` | 桌面胶囊（原生 AppKit 二进制，随包分发，无需本机编译） |
| `packages/agent-radar` | 独立版：`agent-radar` CLI（安装/守护/体检/升级回滚）+ 本地 HTTP `127.0.0.1:47821` |
| 交付 A | DSH 插件 `@pawsey0319/dsh-task-radar` / `dsh-agent-bridge` / `dsh-judge` / `dsh-office-artifacts` |

## 边界与已知限制

- **只读**：外部 Agent 的批准/回答不会被代做，胶囊只负责告诉你、并把你送回去。唯一例外是 DSH 自己接管后的提问。
- **WorkBuddy 没有完成态**：它的审计日志只记安全决策，不记任务开始/结束，所以只会在「命令待确认」时出声。
- **DuMate 需要 App 开着**：读的是它正在写的日志，App 关掉就没有新事件。
- **安全**：HTTP 只监听回环地址，跨站请求（`Sec-Fetch-Site: cross-site`）与非本机 `Host`（防 DNS rebinding）一律 403。
- **卸载**：`node "$AR" uninstall --all --apply` 会逐字节还原改过的配置（`~/.claude/settings.json`、`~/.codex/config.toml`）。

## 常见问题

- **胶囊没了**：先看守护进程是否在跑 `node "$AR" doctor`（K-10）；`$AR start` 起回来。
- **出现两个胶囊**：旧版高概率残留（宿主退出后胶囊没退）。0.9.23 起胶囊会盯住自己的宿主，宿主消失约 15 秒后自己退出；升级后跑一次 `$AR stop` 清掉老进程即可。
- **Codex 显示运行但已经结束**：需要新版 adapter（0.9.11 起识别 `task_complete` 等终止事件，并用「10 分钟无进展 / 进程已退出」兜底）。

PRD 与设计记录：`docs/PRD.md`（R18）、`docs/specs/`；发布流程见 `docs/RELEASE.md`。
