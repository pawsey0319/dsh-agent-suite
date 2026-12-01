# Agent Radar — 多 Agent 进度雷达

一个本地雷达，把 **DSH / Claude Code / Codex / WorkBuddy** 的任务状态收进同一个视图：
谁在跑、谁在等你批准、谁刚做完还没看。桌面胶囊 + 本地 HTTP，全部在本机，不联网。

> 不是一个「DSH 插件」，而是**一份核心、两种交付**：
> 用 DSH 就装插件；不装 DSH 也能用独立进程看 Claude Code / Codex / WorkBuddy。

## 包含什么

**核心（唯一一份，两边共用）**

| 包 | 作用 |
| --- | --- |
| `packages/radar-core` | 统一事件模型 `eventModel 1.0.0`：归一化、去重、优先级、三家 agent 的解析器 |
| `packages/radar-hud` | 桌面胶囊（原生 AppKit 二进制，随包分发，无需本机编译 Swift） |

**交付 A：DSH 插件**（`pawsey0319-dsh-agent-suite-*.tgz`）

| 成员 | 作用 |
| --- | --- |
| `@pawsey0319/dsh-task-radar` | 把核心事件画成胶囊；跳回会话、接管提问、清账 |
| `@pawsey0319/dsh-agent-bridge` | 把 Codex / Claude Code / WorkBuddy 接成「外部 run」，带 `dsh-bridge` 命令行 |
| `@pawsey0319/dsh-judge` | L1 验收判别层：契约 → 确定性检查 → LLM 裁决 → 通知门 |
| `@pawsey0319/dsh-office-artifacts` | 扫描工作区里的 docx/xlsx/pptx/pdf，并在 Finder 中定位 |

**交付 B：独立守护进程**（`agent-radar-*.tgz`）

| 组成 | 作用 |
| --- | --- |
| `agent-radar` CLI | 安装器 / 守护进程 / doctor / 升级回滚，默认 dry-run |
| 三家接入 | Claude Code hooks、Codex notify 链、WorkBuddy 审计日志 |
| 本地 HTTP | `127.0.0.1:47821`，胶囊从它取数；也可以给别的工具当数据源 |

## 安装

两种方式，按你手边的工具选一个。

### 方式一：终端一条命令

**独立版（不依赖 DSH，看 Claude Code / Codex / WorkBuddy）**

```bash
curl -fL -o /tmp/agent-radar.tgz \
  https://github.com/pawsey0319/dsh-agent-suite/releases/download/v0.9.21/agent-radar-1.0.0.tgz \
&& rm -rf ~/.agent-radar/pkg && mkdir -p ~/.agent-radar/pkg \
&& tar -xzf /tmp/agent-radar.tgz -C ~/.agent-radar/pkg --strip-components=1 \
&& node ~/.agent-radar/pkg/packages/agent-radar/bin/agent-radar.mjs doctor
```

装好后接上各家（**默认 dry-run，只打印要改什么**；确认无误再加 `--apply`）：

```bash
AR="node $HOME/.agent-radar/pkg/packages/agent-radar/bin/agent-radar.mjs"
$AR install --all            # 先看计划：要写哪些 hook / notify
$AR install --all --apply    # 真写入（写前备份，失败回滚）
$AR start                    # 起守护进程 + 胶囊
$AR doctor                   # 11 项只读体检
```

**DSH 插件**

```bash
plugin_manager install_bundle https://github.com/pawsey0319/dsh-agent-suite/releases/download/v0.9.21/pawsey0319-dsh-agent-suite-0.9.21.tgz
```

装完重启 DSH，再跑 `bash scripts/smoke.sh`（期望五项全 ✅）。

### 方式二：在 agent 里用自然语言装

把下面这段原样丢给 **Claude Code / Codex / DSH** 任意一个，它会自己完成下载、校验、安装，并在写入任何配置前先给你看计划：

```text
帮我装一下 agent-radar（多 agent 进度雷达），按下面步骤来，每一步做完告诉我结果：

1. 下载 https://github.com/pawsey0319/dsh-agent-suite/releases/download/v0.9.21/agent-radar-1.0.0.tgz
   到 /tmp/agent-radar.tgz，解到 ~/.agent-radar/pkg（tar --strip-components=1，先清空旧目录）。
2. 用 `node ~/.agent-radar/pkg/packages/agent-radar/bin/agent-radar.mjs --version` 确认版本是 1.0.0。
3. 跑 `... install --all`（只有 dry-run，先别写），把计划贴给我看。
4. 我确认后你再跑 `... install --all --apply`，然后 `... start`、`... doctor`。
5. 任何一步失败就停下，把命令和报错原样贴出来，不要自己改配置绕过去。

注意：写入 ~/.claude/settings.json 或 ~/.codex/config.toml 前必须有备份；不要把 token 之类的内容打印出来。
```

如果你用的是 DSH，也可以直接说「装这个 bundle：<上面 A 包的 release 链接>」，剩下的交给插件管理器。

## 胶囊怎么用

- **悬停**展开任务列表，**双击**回到 DSH（独立版双击打开对应 App）；
- 圆球颜色：**红** = 有任务等你批准，**绿** = 有任务完成未看；
- 点 **待批准** 行：可回执的（DSH 桥）直接批准/拒绝；只读来源（WorkBuddy）显示「回 WorkBuddy 里处理」并打开该 App；
- 点 **完成** 行 → 跳回那段对话 / 打开对应 App；
- 点 **进行中** 行 → 进度（已运行时长、最近活动、下一步）；点 **产物** 行 → Finder 定位；
- 进了详情/审批/事件流后，**鼠标移开约 1.2 秒自动收回**胶囊。

## 前置条件

- macOS **arm64**（胶囊是原生 AppKit 二进制，已随包分发）
- Node.js ≥ 18（独立版与安装器）
- 可选：DSH 桌面版、Claude Code CLI、Codex CLI、WorkBuddy.app
- 聚合 API：读 `~/.dsh/profiles/desktop/cordis.patch.yml` 里 `llm-pi-ai` 的第一个 provider，插件不另存配置

## 文档

- [发布说明](docs/RELEASE.md)：包清单、安装/卸载、验收标准、已知限制
- [开发笔记](docs/DEV.md)：宿主插件纪律、数据契约、踩过的坑

## License

MIT
