## 0.9.41 — 2026-12-14

- 修复 DSH Desktop 0.3.0-rc.1 升级后的原生胶囊离线。保留宿主鉴权，原生窗口与套件内部通信分开。
- 相对公开版 0.9.38，改进主会话与子任务识别，修正 Claude Desktop 长任务的通用超时误判。
- 增加当前用户可读的 DSH 活动主会话摘要，范围及安装说明见仓库首页。此版本只分发 macOS 26+、Apple Silicon 的 DSH 插件。

## 0.9.34 — 2026-12-07

- 修复（用户复报「还是有 mnemon 弹出」）：`mnemon-review-v1-*` 是**子会话**（header 有 `parentSession`、
  `origin=subagent`），但它把 delegated review 的提示词写成了 `source.kind="user"`，于是被来源判据
  判成人的会话而显示。现在判据先看 header：**有 `parentSession` ⇒ `subagent-session`，直接不显示**，
  再谈有没有用户消息。子会话天然不是用户任务，这条也不依赖任何插件名字。
- 单测 9/9（新增 child 两条）、守卫 99/99；SKIP-3 现在会先剥掉块注释再查插件名。

## 0.9.33 — 2026-12-04

- 修复（用户现场）：点 Codex 胶囊里的会话没有反应。根因是 `OPEN_AGENT_APPS.codex` 为空数组、
  深链表里也没有 codex 项，于是 `opened` 恒假、只弹「无法跳转」。Codex 桌面端就是 ChatGPT.app
  （Info.plist 注册 `codex` scheme，asar 里 `codex://threads/<threadId>` 即打开某条线程），
  现在由 rollout ref 末尾的 thread uuid 组成 `codex://threads/<uuid>`，用 `open -a ChatGPT` 打开；
  取不到 uuid 仍退回 `open -a ChatGPT`（开 App、不假称定位到会话）。
- 守卫：新增 CODEX-1（99/99）。

## 0.9.32 — 2026-12-04

- 修正 0.9.31 的误藏：旧版本会话里，人真实输入的那条 `user/message` 不带 `source.kind="user"`
  （实测 `9f0ce89e…`「继续：PC外设×DuMate解决方案」，7 条 user/message 全是 task-ledger/agent-instructions/
  runtime-context/skill-catalog/time-context/dsh-mnemon），按「只认 kind=user」会把它当插件会话藏掉。
- 现在三分类：`user`（有 kind=user 的消息 → 永不隐藏）/ `empty`（整份没有一条 user/message → 插件建壳派活，
  隐藏 `no-user-input`）/ `injected-only`（有消息但全是注入 → **保持可见**，交回退路判）。
  宁可多显示一行，也不隐藏人的会话。
- 单测 7/7、守卫 98/98 不变；雷达构建仍只读缓存（实测 154–207ms）。

## 0.9.31 — 2026-12-04

- 修复 0.9.30 的性能回归：来源判定原来在雷达构建路径里同步读会话文件，实测一次构建 **4122ms**
  （预算 800ms）——900KB 的会话被整份解压。现在 `session-origin.js` 只做**后台判定**
  （`readFile` + `setImmediate` 排队，`pending` 去重，结论按 id 缓存），`verdict()` 只读缓存、
  零磁盘 IO；本轮拿不到结论先用 `blank`/前缀兜底，下一轮自动落定。
- 守卫 98/98、单测 6/6 不变。

## 0.9.30 — 2026-12-04

- 修复（用户要求「你来修」）：非用户发起的会话改用**会话文件里的事实**判定，而不是插件名字或
  投影里的 `blank`。新增 `lib/session-origin.js`：读
  `~/.dsh/sessions/<ws>/<id>/session.v4.jsonl.zstd` 的追加帧，找
  `user/message` 且 `data.source.kind ∈ {user, user-approval, skill-invocation, agent-teams-command}`。
  找到 ⇒ 用户发起的会话，永不隐藏；整份读完都没有 ⇒ 程序自动发起（`no-user-input`）。
  以后任何插件起多少种后台会话都自动识别，不需要加规则。
- 修正 0.9.29 的说法：`sessionListMetadata.lastPromptAt` 不是可靠判据（老会话投影常缺该字段，
  实测 8 条真实会话为 null），已在代码与文档中降级为「读不到会话文件时的退路」。
- 守卫：SKIP-2 改写为「按会话文件里的用户消息判定且在名字判据之前」，新增 SKIP-3
  「来源判据只看 user/message + source.kind，不认插件名」；单元测试
  `docs/verify/t43-repro/session-origin.test.mjs` 6/6；守卫总数 98/98。

## 0.9.29 — 2026-12-04

- 改进：把「非用户发起的会话」的判据从**插件黑名单**换成**宿主事实**。DSH 会话投影里的
  `sessionListMetadata.lastPromptAt` 只在人类说过话时有值，插件自建的 agent 会话（mnemon 空闲回顾、
  delegated 执行，以及以后任何插件的后台分析）恒为空——现在按 `lastPromptAt == null ⇒ 不是用户任务`
  过滤，插件新增多少种会话都不用再改规则。`mnemon-*` 前缀只保留为快速路径。
- 守卫：新增 SKIP-2（97/97）。

## 0.9.28 — 2026-12-04

- 修复：胶囊里反复出现「Mnemon · Idle review」。那是 `dsh-mnemon` 自己起的后台 agent 会话
  （id 形如 `mnemon-review-owner-v1-<uuid>`），跑完即归档，不是用户任务，却按普通会话进了雷达。
  现在按 id 前缀（`mnemon-(review|review-owner|task|run)-v1-`）与固定标题（`Mnemon · `）双重识别并跳过，
  两条取会话的路径（`sessionController` 与兜底 `sessions.list`）都过滤；首次命中记一行
  `session hide housekeeping id=…` 便于核对。
- 守卫：新增 SKIP-1（96/96）。

## 0.9.27 — 2026-12-03

- 文档：README 的能力表补上 **Claude 桌面端（Claude.app）** 一行（此前还写着「目前不支持」），
  并写明只读接入的边界：不能就地批准、App 中途退出时标「结果未确认」、CLI 与桌面端同任务靠 `session_id` 对齐属未证假设。
- 无代码变更，仅为发布出去的那份 README 不再自相矛盾。

## 0.9.26 — 2026-12-03

- 修（0.9.25 的更正）：**Claude 桌面端点击仍然不落到会话**。上一版用的
  `claude://code/continue?session=local_<uuid>` 在这个 3P 构建里**永远被丢弃**——
  `~/Library/Logs/Claude-3p/main.log` 每次都写
  `claudeURLHandler: code entry deep link ignored (entry points off)`（code 入口整体关闭）。
  改为 cowork 路由 `claude://claude.ai/cowork/<sessionId>`（app.asar 里 `fd.Cowork → aja()`
  按路径直接导航），并用 `open -a Claude <url>` 同时把 App 拉到前台。
- 证据：深链前后 OCR 窗口标题从「学习App文件记忆导出」变为「运行10秒」；
  `main.log` 出现为该会话 `Merging N buffered message(s)`。
- 回归：`t43-checks` 95/95；ANS-9 断言改为 cowork 形态 + 禁止 `code/continue`，负向对照（改回 code 深链）94/95 FAIL。

# 变更记录（CHANGELOG）

## 0.9.25 — 2026-12-03

- 修：**Claude 桌面端的行被点击后只打开 App，不定位到那一条会话**。改为用会话深链
  `claude://code/continue?session=local_<uuid>` 直接落到该会话；uuid 从
  `…/local-agent-mode-sessions/<account>/00000000/local_<uuid>.json` 的文件名解析。
  解析不到时退回 `open -a Claude`，日志里 `app=deep-link` / `app=open-app` 可区分，不假称已定位。
- 日志：`row activate agent=claude ref=claude:desktop:<account>:<short> result=ok app=deep-link`
- 回归：`t43-checks` 95/95（新增 ANS-9，负向对照改回 `app=open-app` 即 FAIL）。

## 0.9.24 — 2026-12-03

- 新增：**Claude 桌面端（Claude.app / Cowork）接入**。不再只认 `~/.claude` 的 hooks：桌面会话写在 `~/Library/Application Support/Claude-3p/local-agent-mode-sessions/<account>/00000000/<session>/audit.jsonl`，现在只读解析它就能看到「运行中 / 等批准 / 等回答 / 完成 / 失败」五态，不依赖 hooks 是否触达桌面端。支持 `DSH 插件`与独立 `agent-radar` 两种宿主，状态机只有一份（`packages/radar-core/src/desktop.js`）。
- 改：**终态权威是 audit，不是 hook**。同一个会话里 hook 的 Stop/StopFailure 只在「audit 还没有终态」时成立；audit 一旦落终态就覆盖，`detail` 与失败原因以 audit 原文为准（例：`API Error: 403 …` 不会被改写成「会话被中断」）。同秒撞键按「内容指纹」补发，仍是同一行。
- 改：**等待态可见 24 小时，从首次入库起算**。心跳/续发不得延长寿命；到点先撤回已发布行再停止，不再出现「守护进程里活 48 小时、冷启动 25 小时就消失」两种口径不一致。
- 改：**Claude hook 与桌面会话按身份合并**（一会话一行）。真实数据里 audit 的 `session_id` 与 hook 的 `sid` 可关联时合并；无关联证据时不猜、保留诊断字段。
- 组件版本：`dsh-task-radar` **0.7.9**、`radar-core` **1.0.0**、`radar-hud` `561204676b957865`、`agent-radar` **1.0.1**。
- 验证：`docs/verify/t43-repro/t43-checks.mjs` **94/94**；`packages/radar-core/test` 25/25；`packages/agent-radar/test` 104/104（含桌面 30 例）；24 小时长跑双侧 1441 轮逐档一致；`~/.claude/settings.json` 字节未变。
- 已知限制：真机上「audit `session_id` == CLI hook `sid`」尚无跨端样本（真实库只有 audit 单侧），同任务合并按夹具验证；不计为已证。
整合包 `@pawsey0319/dsh-agent-suite`。逐条对应可验证的行为与证据位置，不写「优化体验」这类无法核对的话。

## 0.9.22 — 2026-12-01

- 改：**README 重写为多 agent 雷达定位**。这份包不再只讲「DSH 装个胶囊」：开头先说清它盯的是 Claude Code / Codex / WorkBuddy / DSH 四路 agent 的进度，再把安装压成两种——①终端四条命令（curl + tar + doctor + install `--apply`）；②把一段自然语言丢给任意一个 agent，让它自己下载、校验、先给计划再动手。两者用的是同一份产物与同一套 `--dry-run` 默认值。
- 改：**独立包 `agent-radar` 升到 1.0.1**（本包 `packages/` 侧同步）。相对 1.0.0 的唯一行为变更是 L-2：WorkBuddy 无预览的待批条目在标题后追加 `#<pairKey 短哈希>`，同一次会话里两条「等待批准」不再长得一模一样。协议（HTTP 路由、事件字段、`EVENT_MODEL_VERSION`）不变，1.0.0 的宿主无需跟着升。
- 修：**WorkBuddy 待批标题不可区分**（L-2）。`~/.workbuddy/audit-log` 的待批准记录没有可读摘要时，旧标题一律是「等待批准」，两条并列就得逐条点开才知道是哪条。现在取记录 `pairKey` 的 `sha256` 前 4 位拼成 `#a1b2`，同一记录稳定、不同记录可区分；有预览文本时仍然优先用预览。
- 改：`packages/agent-radar/README.md` 进包。解包后 `package/packages/agent-radar/README.md` 就在，用户不必回仓库翻文档。
- 组件版本：`dsh-task-radar` **0.7.7**、`radar-core` **1.0.0**、`radar-hud` `561204676b957865`、`agent-radar` **1.0.1**。
- 验证：`docs/verify/t43-repro/t43-checks.mjs` **94/94**；`packages/radar-core/test` 25/25；`packages/agent-radar/test` 78/78；`--gate dual` **17 通过 / 0 失败 / 0 警告**。

## 0.9.21 — 2026-12-01

- 修：**HUD 子视图态收不起来**（用户现场：胶囊展开后缩不回去）。详情/审批/折叠列表移开后 1.2s 自动收起；HUD 重建为 `b3497adf4bc099b7…`，本版产物携带该修复。
- 修：**Claude hooks 卸载会连带删掉用户自己的 hook**。旧逻辑按「组」判归属、按组 `filter` 删除，混合 matcher 组里非我方的命令一起没了。现在按**子 hook** 删除，只回收确实归属自己的组，其余 hooks 与组元数据（`matcher` 等）原样保留。
- 修：**Codex notify 卸载后配置没还原**。原校验恒要求 `notify` 为非空数组，而卸载的正确结果可能是整条删掉；现按 uninstall 语义分别校验。
- 改：**两宿主共用同一终态解析**。`plugins/dsh-task-radar` 的 `codexTurnState` 改为委托 `radar-core` 的 `parseRolloutLines`，同一 rollout 在两宿主得到同一结论（旧实现缺 `turn_complete`/`shutdown_complete`，插件侧把已完成的 turn 报成 running）。
- 新增：**`--gate dual` 双产物门**（D-00…D-13）。A 从 `release/agent-suite` 的 HEAD、B 从主仓库 HEAD 各自 `git archive` 重建后解包核对：core 字节一致、HUD 同 sha、B 的 feed 契约与 fail-closed、rollback 不碰 A、真实配置 gate 前后不变、门结束无残留进程/端口。
- 新增：D-05 加固 + **B 包 HUD 值钉死**（D-05b）。改正「旧字节一致地发布」这类静默缺陷：门禁要求产物里的 HUD sha256 等于 `b3497adf…`，不等于已知旧值 `6ea8e7d7ca45…`，否则 BLOCKED。
- 新增：`packages/agent-radar/scripts/pack.sh` —— 独立包 B 的规格打包脚本（相对布局、打进 `radar-core` 与 `radar-hud` 二进制）。
- 修：`plugins/dsh-task-radar/package.json` 的 `files` 删掉三条已不存在的 `native/*`。**插件不单独发布到 npm**，分发路径是仓库根整合包；HUD 由 `packages/radar-hud/` 提供、随整合包与独立包携带。
- 修：`release/agent-suite/scripts/build-tarball.sh` 两处失效路径（`bundle/` → 仓库根、`lib/radar/native/RadarHUD` → `packages/radar-hud/RadarHUD`）。
- 修：文档现行时纠错（`README.md`、`docs/RELEASE.md`）：发布源不再是 `bundle/`，包构成与版本行按实际更新；历史段落保留原值并加「历史记录」标注。
- 组件版本：`dsh-task-radar` **0.7.7**、`radar-core` **1.0.0**、`radar-hud` `b3497adf4bc099b7`、`agent-radar` **1.0.0**。
- 验证：`docs/verify/t43-repro/t43-checks.mjs` **94/94**；`packages/radar-core/test` 25/25；`packages/agent-radar/test` 75/75；`--gate dual` **17 通过 / 0 失败 / 0 警告**。

## 0.9.20 — 2026-11-30

- 修：**WorkBuddy 待批准点「批准」提示「胶囊没拿到回执通道」**（用户现场）。WorkBuddy 的审批来自审计日志（`~/.workbuddy/audit-log/*.jsonl`），没有可回执的审批对象（无 `approvalId`）；旧逻辑在空 id 分支一律弹这条错误。现在服务端在条目上投影 `decideChannel`（`host` 有 id+token 可代答 / `jump` 只能回原 App），HUD 对 `jump` 画成只读面板（「‹ 关闭」+「回 <Agent> 里处理」），点击直接打开那家 App，不再假装能提交。
- 改：**单核心合入**（评审 B-1）。`plugins/dsh-task-radar/index.js` 不再自带一份归一化/投影副本，改为 `import` `packages/radar-core/src/index.js`：`createRadarCore({log, processAlive})` 作契约权威、`normalizeAdapterEvent` 转发 core、`adapterItem` 只留一层 shim 补 `answerChannel/decideChannel/agentLabel`。插件**保留自有 store**（core 只做纯函数权威），避免两套 store 混用导致事件进 core 而 feed 读不到。
- 改：`scripts/sync-suite-bundle.sh` 现在会一并拷贝 `packages/radar-core/` 并对它跑 `node --check`；发布包多一个 `packages/radar-core` 成员。
- 组件版本：`dsh-task-radar` **0.7.7**、`radar-core` **1.0.0**、`radar-hud` 重建（`6ea8e7d7ca45`）。
- 验证：`docs/verify/t43-repro/t43-checks.mjs` **94/94**（新增 ANS-6/7/8 覆盖 `decideChannel` 与只读分支）；`packages/radar-core/test` 23/23；`packages/agent-radar` 66/66；规格引用门禁 `docs/specs` 190/0（存在 114 / 模板 7 / 待创建 69 / 不存在 0）。

## 0.9.19 — 2026-11-27

- 修：**待批准/等回答点「回答」后提示「服务端未确认，已本地关闭」**（用户现场）。根因是 HUD 的自由回答入口不问渠道，最后一律走 `decideApproval()`；外部 agent 行没有 approval id，请求到服务端就是 `missing id`。现在按服务端下发的 `answerChannel` 路由：`inline` 才就地作答，`jump` 直接换成「回 <Agent> 里答」按钮并打开那家的 App（同时复制问题 ref）。
- 修：**DSH 等回答在胶囊里输入答案后 DSH 不响应**（用户现场）。根因同上：文本被送进 approval-decide 后静默丢弃。被接管的 DSH 提问（`answerChannel=inline`）现在走 `/x-radar/question-answer` 的数组回执；未接管（DSH 桌面卡是权威入口）时按钮变成「回 DSH 里答」，点击直接跳到对应会话。
- 补：`plugins/dsh-task-radar` 的 adapter 提问行与 DSH 提问行都下发 `answerChannel` / `agentLabel`；HUD 缺省按 `jump` 处理，宁可说清楚也不发一个必然失败的请求。
- 自检 91/91（新增 ANS-1…ANS-5 静态守卫，含「自由回答不得再走 approval-decide」与「空 approval id 不再发请求」）；`dsh-task-radar` 0.7.6。

## 0.9.18 — 2026-11-26

- 修：DuMate 等外部 agent 的**已完成行**，第一次点击只弹「折叠详情」列表、不进 App（用户「有时候跳转有时候不动」）。根因是折叠桶分支排在跳转之前；现在完成行主点击先跳转，折叠明细改为 ⌥ 再点（`RadarHUD.swift`）。
- 修：折叠桶代表行缺 `sessionRef` 时，跳转 ref 从 `folded` 里取第一个非空（`externalJumpRef`）。
- 自检 86/86（新增 JUMP-2 / JUMP-2b 静态守卫）；`dsh-task-radar` 0.7.5。

## 0.9.17 — 2026-11-25

**成员版本**：`dsh-task-radar` 0.7.4、`dsh-agent-bridge` 0.5.2。

### 安全加固补完：Host 围栏（防 DNS rebinding）

0.9.16 只拦了 `Sec-Fetch-Site`。但 DNS rebinding 场景下浏览器会把攻击者域名解析到 127.0.0.1，此时 `Sec-Fetch-Site` 是 `same-origin`、挡不住（请求的 Host 是 `evil.com`）。

- 两个插件在路由入口加 Host 围栏：**带了 Host 就必须是回环地址**（`127.0.0.1` / `localhost` / `::1`），否则 403 `cross_origin_rejected`；没有 Host 的请求只可能来自进程内调用（浏览器和 curl 必带 Host），放过。
- 为什么不直接调 `ctx.connection.requestRejection()`：它在 0.2.2-rc.5 里**是存在的**（asar 里 16 处、含 TS 声明），但内部是「Host/Origin 围栏 + browserAuth 会话认证」，CLI 的 curl 与 HUD 的 URLSession 没有浏览器 Cookie，会被判 401，把胶囊和 CLI 一起打死；所以这里只复刻围栏两条判定（Host 回环 + `Sec-Fetch-Site`），认证层留给宿主。

**自检**：83 → 84 条（新增 SEC-3）。

## 0.9.16 — 2026-11-25

**成员版本**：`dsh-task-radar` 0.7.3、`dsh-agent-bridge` 0.5.1。

### 安全加固（市场收录复核意见）

awesome-dsh-plugin 维护者合并时按 main 上的实际代码补了一句：`webServer.register` 注册的路由没调用 `ctx.connection.requestRejection(req)`，也没用 `engines.dsh >= 0.2.3` 限定在默认鉴权的宿主上，所以 0.2.2 及以下宿主的浏览器页面能直接访问。

- 本机宿主是 **0.2.2-rc.5**，没有 `ctx.connection.requestRejection`，也不能加 `engines.dsh >= 0.2.3`（会把自己挡在门外），所以两个插件都在路由入口自己拦：只认浏览器必带的 `Sec-Fetch-Site`，`cross-site` / `same-site` 一律 403 `cross_origin_rejected`。
- 读接口也拦（会话标题、run 结果和写入一样敏感）；命令行、CLI、HUD 的 URLSession 不带该头，行为不变。
- 实测：无头 `GET /x-radar/radar` → 200；带 `Sec-Fetch-Site: cross-site` → 403，日志 `route guard tail=radar sec-fetch-site=cross-site -> 403`。

**自检**：81 → 83 条（新增 SEC-1/2 两条静态守卫）。

## 0.9.15 — 2026-11-25

**成员版本**：`dsh-task-radar` 0.7.2（其余成员随包不变）。

### 胶囊（dsh-task-radar 0.7.2）

- **codex「失败清不掉」的根因修复**：`normalizeAdapterEvent()` 入库前会削掉 `codex:` 前缀（store 键是 `<thread>:running`），而 codex 的 retract 一直写 `codex:<thread>:running` → `store.delete()` 永远 false 且**失败不打日志**；「先 poll 到 task_started、后 poll 到 task_complete」的时序（几乎必然）就留下幽灵 running，10 分钟后被 settle 改写成 `failed(stale-no-progress)`。现在 retract 消费端按同一套前缀规则归一化，未命中也会打 `adapter retract miss`。
- **settle 兜底**：改写 failed 之前先看同会话是否已有 `ts >= running.ts` 的 done/failed，有就静默收回（`reason=superseded`）；带时间比较，所以 DuMate 同会话开新一轮的 running 不会被误删。

**自检**：`node docs/verify/t43-repro/t43-checks.mjs` → 81/81（新增 RET-1/2/3 三条静态守卫）。

## 0.9.14 — 2026-11-25

**成员版本**：`dsh-task-radar` 0.7.1（其余成员随包不变）。

### 胶囊（dsh-task-radar 0.7.1）

- **只剩失败行时也能清**：清除按钮以前只在 `doneUnread > 0` 时出现，用户看到「codex 运行失败一直挂着」却没有入口；现在 `doneUnread > 0 || failed > 0` 都画按钮，文案按内容切换（`panel.clearDone` / `panel.clearFailed` / `panel.clearEnded`，zh/en 两份 locale 同步）。
- **`GET /x-radar/clear-done` 顺带清失败行**：把 adapter 失败行写进 `hidden-runs.json` + `hidden-sessions.json`（与单行「清掉这条」同一账本），响应新增 `failed=N`，日志 `panel clear-done … failed=N` 可复核；实测老实现对该场景返回 `cleared=0` 且行不消失。

**自检**：`node docs/verify/t43-repro/t43-checks.mjs` → 78/78；`bash native/build.sh` 重建 HUD（`e9317c7212e5`）。

## 0.9.0 — 2026-11-19

**成员版本**：`dsh-task-radar` 0.6.13、`dsh-agent-bridge` 0.6.2、`dsh-judge` / `dsh-office-artifacts` 随整合包发布。

### 胶囊（dsh-task-radar 0.6.13）

- **等回答/待批准/在跑三态可辨**：静态环形态表达状态（缺口=等你回答、双环=待批准、实心环=有新完成、中性细环=在跑），
  `sessionController.list()` 之外的信号（`typertGateway.getPendingRemoteEvents()`）产生 `kind=question` 条目；等回答的会话不再计入「进行中」。
- **宽胶囊**：待回答 / 待批准 / 失败时收起态是 44 高、178–234 宽（上限 240）的胶囊，直接写 `等回答：<问题首句>…`；
  锚点跟随圆盘位置，宽窄同一 NSWindow（不新建窗口）。
- **就地处置（选项类）**：HUD 存活且无活 Web 客户端时接管会话内提问，面板内点选项即提交，多选提交行；20s 未答 / HUD 退出 /
  插件卸载立刻 `next()` 让渡回桌面提问卡；回执形状 `{answers:[{id,selected,custom}]}`。
- **横幅**：点完成横幅一键跳会话（先标已读再跳）、`run` 打开详情、审批/提问打开处置页；条目被消费后横幅下一轮自动消失
  （`banner dismiss reason=item-consumed`），取数失败不吞提醒（`banner keep reason=feed-error`）。
- **未读口径**：以 DSH 可证事实清账（行消失 `dsh-gone`、会话又跑 `dsh-running`、完成后仍有输入 `dsh-prompt`），
  其余才回退雷达自己的 60 分钟保留。
- **僵尸 run**：桥把子进程 pid 落进 `runs/<id>/meta.json`，进程消失即写回 `failed + reason=process-exited`；
  雷达读侧两级判定（`pidAlive:false` 立即落终态，10 分钟只留给「活着但卡住」）。
- **性能与门禁**：呼吸改 Core Animation、feed stale-while-revalidate（p50 57.7ms → 0.3ms）、日志 10MB×3 轮转、
  胶囊窗口复用（不再 1→0 抖动）、`release-gate.sh --phase pre` 落升级前快照、`--bench` 输出真实 `cpu_pct`/`rss_kb`。

### 已知限制

- M9（10 万事件详情渲染）按用户 2026-11-18 裁定记 `KNOWN-DEFERRED`，阈值未改（50ms），由 F-04 追踪。
- 客户端半边的指纹自愈（R-03/U-04）本轮**未启用**：任何 `client.js` 改写都会 bump 客户端 bundle rev，
  运行期安装会导致页面按新 rev 拉 combo 404 → web-boot 失败，因此 `client.js` 与上一版字节一致，门禁记 `KNOWN-DEFERRED`。

## 0.8.2 — 2026-11-18

- 低危清理 N-18…N-21（SSE 终态结束、历史 `finalAnswer` 回填、空队列 clear 返回 200、clientHalf 心跳）。
- 雷达 0.6.7：`--bench` JSON Lines、日志轮转、重复实例不删存活 `hud.pid`。

## 0.8.1 / 0.8.0

- 首个可安装整合包：四个成员 + 原生胶囊二进制，`plugins == bundle == tarball` 三方哈希一致。
