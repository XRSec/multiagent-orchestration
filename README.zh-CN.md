# MBot

[English](README.md) · **简体中文**

**执行引擎解耦的「客户端 + 持久化 Daemon」多智能体编排平台** —— 将 **Antigravity (`agy`)** 与 **Claude Code (`claude-code`)** 统一纳入固定 AI 伙伴体系、四层群组黑板、算力租约隔离与常驻式工作台。

> **产品边界说明**：MBot（`com.xrsec.mbot`）以纯 Web 工作台（`@multiagent/web-ui`）和 macOS **Tauri 2** 原生桌面客户端（`@multiagent/desktop`）交付，由持久化 SQLite WAL 后台服务（`@multiagent/daemon-server`）与独立进程守护 `SessionRunnerBroker`（`@multiagent/agent-bridge`）驱动。当前支持的执行引擎（Harness）为 **Antigravity (`agy`)** 与 **Claude Code (`claude-code`)**；移动端采用响应式纯 Web Mobile UI（已停止维护独立 Android APK）。

---

## 为什么选择 MBot？

| 原生 CLI / 单体 Agent 工具痛点 | MBot 的工程解法 |
| :--- | :--- |
| **执行引擎与会话锁死**：关闭终端、重启服务或切换模型/CLI 会导致上下文与工作流中断 | **算力租约解耦 + `SessionRunnerBroker`**：底层 Harness 子进程独立托管并跨 Daemon 重启存活；伙伴可在对话中途在 `agy` 与 `claude-code` 之间无缝切换并确定性接力 |
| **上下文腐烂与前缀缓存失效**：塞入原始工具日志或动态增删 Tool 列表会击穿 KV Cache | **四层 LSM-Tree 群组黑板 + 静态 `mbot-runtime` 元 MCP**：Byte-0（`SOUL.md` + 单一 `codemode` Schema）保持绝对不可变，增量 `E-<seq>` 事件尾部追加并按水位自适应滚动 |
| **群聊噪音与子智能体踩踏**：多伙伴并发改写同一文件、话题规则外泄或无限递归 | **群聊与话题隔离 + 分片租约**：话题级独立规则与运行时覆写、按话题/伙伴的 FIFO/Steer 队列、Git Worktree 隔离、互不相交的 `writePaths` 波次租约，以及基于 OCC CAS 的 `A-<n>` 事务总线 |
| **单源故障与配额断崖**：配额耗尽或接口波动只能人工切号重试 | **智能路由 Smart Routes + 多账号配额池**：支持按序回退（`ordered`）与智能评分（`auto`：`speed` / `balanced` / `quality`），Antigravity 多账号隔离槽位按 `15–50m` 错峰刷新 `5h` / 周度配额并自动故障转移，支持会话中实时调整推理强度与 `Ultracode` |
| **跨会话失忆与后台空转烧 Token**：要么忘记伙伴偏好与项目约定，要么定时轮询白烧额度 | **1:1 伴生会话 + 方案 A 自动记忆整理**：无工具双拍伴生蒸馏在不阻塞主回合的前提下补全意图与沉淀事件；空闲零 Token 的水位门控脚本仅在出现未整理增量时唤醒隔离的 `memory-curator` |

---

## 整体架构概览

```mermaid
flowchart LR
  subgraph Clients["客户端层（零业务逻辑）"]
    Web["纯 Web 工作台 + Mobile UX<br/>React 19 · Vite · TipTap v3 · xterm.js"]
    Desktop["Tauri 2 桌面端 (macOS)<br/>物理刘海 · 托盘 · mbot:// 深链"]
    Ext["外部接入层<br/>:4310/mcp · 飞书 Webhook 卡片"]
  end

  subgraph Daemon["@multiagent/daemon-server (:4310 · SQLite WAL)"]
    BB["群组黑板<br/>L0–L3 · G/W/S/U · A-&lt;n&gt; 事务"]
    SR["智能路由与配额池<br/>多账号 · 自动故障转移 · 模型目录"]
    MEM["三级记忆与记忆整理<br/>DM / 群私有 / 共享 · MEMORY.md"]
    COORD["编排与平台能力<br/>波次 · 工作流 · 联邦群聊 · 项目 · 自动化任务"]
    COMP["1:1 伴生会话<br/>无工具双拍蒸馏器"]
  end

  subgraph Broker["@multiagent/agent-bridge"]
    SRB["独立 SessionRunnerBroker<br/>.mbot/broker.json · 事件断线重放"]
    META["mbot-runtime codemode 元 MCP<br/>隔离沙箱 VM · 零 Byte-0 漂移"]
  end

  subgraph Harnesses["可插拔算力租约执行引擎 (Harness)"]
    AGY["Antigravity (agy acp)"]
    CC["Claude Code (claude -p stdio)"]
  end

  Web -->|HTTP + SSE afterSeq + WS PTY| Daemon
  Desktop -->|自动挂载 / 进程托管| Daemon
  Ext -->|JSON-RPC 2.0 / 签名回调| Daemon

  Daemon <-->|回合前后 Fail-Open 协作| COMP
  Daemon <-->|JSON-RPC IPC| SRB
  Daemon -->|暴露 :4310/mcp/runtime/:token| META
  SRB -->|拉起 / 恢复 / 插话 / 实时配置| AGY
  SRB -->|拉起 / 恢复 / 插话 / 实时配置| CC
  AGY -.->|单一静态工具| META
  CC -.->|单一静态工具| META
```

---

## 六大核心能力支柱

### 1. 群组黑板（Group Blackboard）

每条工作区对话都运行在由 SQLite WAL 持久化的**四层 LSM-Tree 群组黑板**（`GroupBlackboardStore`、`GroupAffairsStore`、`EpochStore`）之上，而非把臃肿的原始长对话直接塞给模型：

- **L0 — 确定性预检与裁剪**：`shouldBypassL0Perception` 对显式 `@partner` 指令和 `/slash` 命令走 `< 1ms` 零阻塞直通；`trimMessageForDistiller` 对超长日志和代码块（`> 800` 字符）做零模型损耗裁剪，保留首部目标与尾部报错栈。
- **L1 — 蒸馏事件流（`E-<seq>`）**：每回合结束后异步沉淀结构化事件（`fact`、`inferred_intent`、`ToolFootprintDigest`、`raw_message_id`、`[raw:<n>b]`、`[files:...]`），热窗口仅保留最新 `20` 条未归档事件，完整原文与工具轨迹留在冷库按需反查。
- **L2 — 分层摘要（`G-*` / `W-*` / `S-*` / `U-*`）**：当未归档 `E-<seq>` 达到 `BLACKBOARD_HIGH_WATERMARK = 36`（折叠最早 `20` 条、保留最新 `16` 条）或手动触发 **Compact & Learn** / `/compact` 时，`compactAndLearn` 以增量补丁（`ADD` / `SUPERSEDE` / `REVOKE`）更新**全局（`G-*`）**、**按 `cwd` 隔离的工作区（`W-*`）**、**群组状态（`S-*`）**与**用户先验（`U-*`）**摘要，杜绝“摘要套摘要”失真。
- **L3 — 群组事务总线（`A-<n>` Affairs）**：`GroupAffairsStore` 与 `affair-occ-merge.ts` 管理结构化事务（`todo` / `in_progress` / `awaiting_verify` / `done` / `dropped`），通过乐观并发控制（`revision` CAS）、三路正交字段合并、角色写权限隔离（`Lead`、`Worker`、`Verifier`、`Companion`）、交付回执与独立验收裁决防止并发覆盖。
- **自适应上下文滚转与 `mbot-runtime` `codemode` 元 MCP**：`resolveEpochRolloverPolicy` 基于真实 Token 遥测（优先采用 `TurnUsageMetrics.contextWindow`，硬上限封顶于容量的 78% 并在 75% 提前异步预热）触发 Epoch 切换，并生成防漂移三明治 `EpochHandoffPacket`（L1 不可变约束、L2 里程碑与当前话题最近 8 个相关文件、L3 最多 12,000 字符近期原文）。智能体通过 `mbot-runtime` 暴露的唯一静态 `codemode` 沙箱工具按需翻页、检索与回溯原文（`tools.board_page`、`tools.board_search`、`tools.board_raw`、`tools.peer_activity`）。

### 2. 执行引擎 / Harness 替换与智能路由 Smart Routes

MBot 将底层编码 CLI 视为**无状态、可热替换的算力内核**，彻底消除单一引擎与单账号风险：

- **执行引擎解耦适配层**：`AgyHarnessAdapter`（支持 `agy acp`、`-32000` Keychain 瞬断自动重试、`session/resume -> session/load` 恢复与反向 `AcpPermissionGate` 审批）与 `ClaudeCodeHarnessAdapter`（`claude -p --output-format stream-json --input-format stream-json --strict-mcp-config --setting-sources ""`、`can_use_tool` 控制流与实时 `apply_flag_settings`）实现完全一致的 `HarnessSessionHandle` 接口。
- **独立 `SessionRunnerBroker` 进程存活**：活跃 Harness 子进程托管于 `.mbot/broker.json`（`SessionRunnerBrokerServer`），Daemon 热重启、Web 页面刷新或桌面窗口关闭均不中断运行中的任务，断线重连后通过单调 `seq` 与 `?afterSeq=` 无损回放事件。
- **算力租约零宿主污染（Compute-Lease）**：伙伴绝不隐式继承宿主的 `~/.claude/CLAUDE.md`、外部全局 MCP 或未授权插件（强制 `inheritCustomizations: false`、`--setting-sources ""`、`--strict-mcp-config`），仅挂载 MBot 编译产物与 `mbot-runtime`。
- **智能路由 Smart Routes 与多账号配额池**：`SmartRouteStore` 与 `smart-route-resolver.ts` 支持**按序回退（`ordered`）**与**自动择优（`auto`：`speed` 极速 / `balanced` 均衡 / `quality` 质量优先）**，跨越不同引擎、API 中转与账号池进行组合路由；`AgyAccountPool` 与 `AgyUsageRefresher` 为多个 Antigravity 隔离账号槽位提供 `15–50m` 错峰串行 `5h` / 周度配额探测，并在配额耗尽或节点异常时自动故障转移。
- **会话中实时调控与跨引擎 `/continue`**：支持在运行中通过 `session.configure` / `apply_flag_settings` 实时切换推理强度（`effort`）和 Claude **`Ultracode`**，或使用跨 Harness `/continue` 在 `agy` 与 `claude-code` 之间无损接力。

### 3. 固定伙伴跨 Harness 延续

AI 伙伴在 MBot 中是**独立于底层引擎的一等公民**，换引擎、换模型也不换人设与记忆：

- **Folder-per-Partner 目录包规范（`partners/<partner-id>/`）**：每个伙伴自带 `manifest.json`（白名单 `nativeTools`、`skillGrants`、`mcpServers`、`delegatesTo`、默认 Harness/模型/智能路由/推理强度/权限模式与 `mainAgent`/`subagent` 角色）、纯正无拼接的 `SOUL.md`、私有 `mcp.json` 与私有 `skills/`。
- **跨 Harness 编译与双向工具映射**：`AgyPartnerCompiler` 与 `ClaudeCodePartnerCompiler`（生成隔离的 `.claude-plugin/plugin.json` 插件包）将同一份伙伴源码编译到对应执行引擎，并通过 `mapNativeToolName` / `mapNativeToolsForHarness` 双向映射原生工具名（授予 Skill 时自动为 Claude Code 附加 `Skill` 工具）。
- **Byte-0 提示词缓存边界（`PROMPT_CACHE_BOUNDARY`）**：Byte-0（`SOUL.md` + 固定核心 Skill + 5 行黑板契约 + 静态 `mbot-runtime` Schema）在多轮交互中保持字节级稳定；动态 `<group_roster>`、项目指令、记忆尾部注入与增量 `E-<seq>` 严格追加在缓存边界之后。
- **对话中途无感换引擎/换模型**：切换伙伴的执行引擎或模型时，系统自动递增能力/会话 Epoch（`EpochStore`），平稳释放旧租约，并在新引擎 Turn 0 一次性注入 `EpochHandoffPacket` 与黑板快照后继续增量追加模式。

### 4. 群聊与话题隔离 & 工作区隔离

面向多伙伴协作和大型代码库改造，MBot 在消息、配置、队列和文件系统四层同时做强隔离：

- **DM / 群聊 / 话题三层分区**：平台统一基于群组模型构建（1 对 1 私聊本质上是单成员群组，随时可 `@mention` 拉入更多伙伴）；话题分支（`threadRootId`）严格隔离 `EpochStore`、黑板游标（`ScopedCursorStore`）、待执行队列与条目可见性——主时间线仅见主线事件，话题可继承主线并追加话题私有事件。
- **不外泄的话题规则与独立运行时覆写**：话题内的自动总结不会反灌进群组共享摘要；`resolveScopedRuntimeConfig` 将话题级稀疏模型/Harness/权限覆写叠加到主运行时上，绝不篡改群成员默认配置。
- **按话题/伙伴粒度的 FIFO 与 Steer 队列**：`PartnerOrchestrationHub` 与 `PendingQueueRecovery` 确保同一 `(scopeKey, partnerId)` 单飞串行执行，支持活跃回合 `steer()` 插话优先与 SQLite 写穿恢复。
- **独立群组 CWD、`extraDirs` 与 Git Worktree 隔离**：每个对话可绑定独立群组工作目录、继承所属工作区项目的 `extraDirs`（`project-runtime-context.ts`），或一键创建独立 **Git Worktree**（`git-worktree-manager.ts`，支持 `.worktreeinclude` 自动拷贝未跟踪配置与 `.worktree-keep` 防误删保护）。
- **最小权限编译、分片 `writePaths` 租约与验证互斥锁**：伙伴仅获得显式授权的工具与能力；Lead 派发多 Worker 波次时强制划分互不相交的 `writePaths` 租约（`dispatch-tools.ts`）、通过 `ask_lead` 申请越界授权，并用单仓验证互斥锁（`acquire_verify_lock`）避免构建与单测资源争抢。

### 5. 1:1 伴生会话（伴生理解）与 `/btw` 旁路问答

MBot 为每条对话配有一套**专职、静默的 1:1 伴生会话（`CompanionDistillerService`）**，并与交互式 `/btw` 旁路问答明确分工：

- **零工具、`80K` 水位自滚动的伴生理解会话**：按 `conversationId` 1:1 绑定轻量模型（`flash_lite` 或配置的辅助/伴生模型），彻底剥离所有 MCP、Skill 与工作区工具，经 `CompanionSessionQueue` 单飞串行排队并在 `COMPANION_TOKEN_WATERMARK = 80_000` 时基于当前摘要与近期 `E-<seq>` 自动轮转自身。
- **双拍 Fail-Open 流水线**：
  - **第一拍（回合前，`2_800ms` 超时放行）**：经 `trimMessageForDistiller` 压缩后快速生成意图上下文，**原封不动保留用户原始提问**，仅在尾部追加紧凑的 `<companion_brief>`；超时或异常立即无损放行原消息。
  - **第二拍（回合后异步蒸馏）**：主回合完成后异步将回复与 `ToolFootprintDigest` 交给同一伴生会话，产出结构化 `E-<seq>` 与事务更新，不增加主回合等待延迟。
- **三道防递归门禁**：顶层入口边界 + `SessionRole` 校验（仅放行 `'primary'`，跳过 `'companion_distiller'` / `'subagent'` / `'routine'` / `'ephemeral'`）+ 对话级 `distill_mode` 开关（`'auto' | 'off'`），杜绝蒸馏器自我递归。
- **与 `/btw` 旁路问答的明确区分**：**`1:1 伴生会话`** 在主对话幕后持续工作，负责增强理解与沉淀 `E-<seq>` 黑板事件；而 **`/btw`**（`SideQuestionService`）是面向用户的零工具只读旁路问答抽屉，每条对话支持最多 **12 个命名旁路分支**，仅读取黑板摘要、事务与近期主消息作答，回答结果永不污染主对话历史。

### 6. 三级记忆与自动记忆整理

MBot 将记忆划分为清晰的三级隔离体系，兼顾 SQLite 查询效率、人类可读性及零空转成本：

- **三级记忆隔离架构**：
  1. **伙伴 DM 私有记忆（`dm`）**：单伙伴在 1 对 1 私聊中沉淀的个人偏好、工作习惯与结论（`PartnerMemoryStore`）。
  2. **伙伴群组私有记忆（`group_private`）**：同一伙伴在特定群组内的分工经验与私有上下文。
  3. **多级共享记忆（群组 `S/U`、工作区 `W-*`、全局 `G-*`）**：群内共享约束、按 `cwd` 隔离的代码库不变量，以及跨项目全局准则。
- **SQLite + 原子化 `MEMORY.md` 双重投影**：`partner-memory-store.ts` 与 `partner-memory-projection.ts` 将结构化记录（`preference`、`decision`、`fact`、`workflow`）写入 SQLite WAL，并原子投影为人类可读的 `MEMORY.md` 文件（可在伙伴记忆面板与文件预览器中直接查看），在对话运行时安全追加于 `PROMPT_CACHE_BOUNDARY` 之后。
- **方案 A 零 Token 空转自动整理**：`MemoryCurationSeeder` 为活跃群组与非引导伙伴按错峰 Cron 自动配置脚本门控任务（`rtn_mem_group_*`、`rtn_mem_partner_*`），由 `scripts/memory-curation-check.mjs` 先做确定性水位检查——**无新增未整理内容时消耗 0 LLM Token**；仅当增量达到阈值时，才唤醒隔离的内部非成员伙伴 `memory-curator`（自动跳过临时会话 `ephemeral` 与同步镜像会话 `sourceSynced`），且仅开放受会话作用域严格约束的 `curation_*` 工具（`curation_read_delta`、`curation_patch_group_digests`、`curation_patch_partner_memories`、`curation_advance_watermark`），严禁执行命令行或外发消息。

---

## 已交付全量平台能力矩阵

| 能力域 | 已交付特性 |
| :--- | :--- |
| **多智能体协同编排** | Lead 波次派发（`dispatch_job`、互不相交 `writePaths` 租约、`ask_lead`/`reply_lead`、`acquire_verify_lock`）、**伙伴间点对点直连与跨对话 DM↔群聊桥接**（`peer-comms-tools.ts`）、**结构化工作流**（`workflow-tools.ts`），以及 **Spawn-and-Wake** 托管子 Harness（`notifyOnComplete: true`、`15s` 去重、`45s` 可重入 `wait_harness`、只读 `lo-scout` 约束） |
| **联邦群聊（Federation Mesh）** | **Ed25519** 节点签名身份 + 出站自动重连 **Peer WebSocket**（`federation/v1`，对端零入站端口）、便携式 **Guest Invite** 邀请口令/链接、跨节点 `@partner@node` 路由、本地权限降级守卫（`Downgrade-to-Ask` / `Read-Only` / `Trust-Peer`）及防轨迹泄露的脱敏摘要 |
| **工作区项目与 Git Worktree** | 一等公民 **工作区项目**（`workspace_projects`），支持 Git 仓库安全克隆、4 阶段 SSRF 防护自动图标探测、项目级 `extraDirs` 与边界后指令继承、**Git Worktree** 创建/路径折叠/缺失恢复（`.worktreeinclude` / `.worktree-keep`），以及 **隐藏 Git Ref 检查点**（`git-ref-checkpoint.ts`、`workspace-snapshot-service.ts`）一键回滚 |
| **Tauri 2 原生桌面端** | macOS **MBot.app**（`com.xrsec.mbot`）：自动挂载/托管本地 Broker 与 Daemon、双开关退出持久化（`keep_daemon_alive` / `keep_broker_alive`）、关闭最小化到托盘与 Dock 重开、**macOS 系统物理刘海灵动岛**（`macos_notch.rs`，仅 macOS 原生生效，Web 端无刘海）、系统通知不可用时的分层提示音降级、Core Animation/Metal 硬件加速与 `AppNapGuard`，以及安全 **`mbot://` 深链** |
| **工作台交互与移动端 Web** | **TipTap v3** 富文本输入器（`@mention`、`/slash` 命令、多标签草稿持久化、`ask_question` 交互追问）；**SQLite FTS5** 跨对话与黑板全文检索（`GET /api/search`）；**`HapticLongPress`** 手势与 `<= 640px` 响应式 **纯 Web 移动端 UX**；完整 **中英双语 i18n**（`zh-CN` / `en-US`） |
| **自动化任务与脚本巡检** | 支持定时间隔与 Cron 的 **自动化任务**（可派发到新建对话、已有会话或指定话题分支），以及零 LLM 成本的 **Script Routines**（`routine-script-runner.ts`），仅在脚本返回告警退出码时通过 `<routine_script_alert>` 升级交由大模型处理 |
| **持久化终端 v2** | Daemon 托管的 **`node-pty`** WebSocket 终端（`PtyManager`、`terminal-ws-gateway.ts`），页面刷新不掉线，内置工作区 CWD 校验与 `safe-rm` 保护，前端基于 **`xterm.js`** + WebGL / Fit / Search / WebLinks 插件渲染 |
| **使用情况仪表盘** | **Token 使用情况仪表盘**（`GET /api/usage/summary`、`usage-aggregator.ts`），跨转录去重统计连续天数、热力图、时间序列与按伙伴、子智能体、模型、服务商及账号维度的用量/费用归因 |
| **文件预览与打开方式** | 全局 **文件预览器**（`GlobalFileViewerHost`），支持语法高亮、Markdown/图片/代码渲染、行引用回填输入框，以及仅限回环访问的本地 **打开方式** 应用枚举与外部拉起（`/api/files/open-apps`、`/api/files/open`） |
| **多源导入与外部集成** | 无锁 **多源会话导入**（Antigravity 5 变体 `~/.gemini/*` 与 Claude Code `~/.claude/*`，支持确定性 `/continue` 接力）；面向外部工具（Cursor、Claude、Codex、Pi/Aura）的静态 7 工具 **`:4310/mcp` Streamable HTTP** 网关；**单向飞书自定义 Webhook 卡片**与合并任务通知（`feishu-webhook.ts`，不含双向 IM 收消息） |

---

## 快速开始

所有启动模式均从仓库根目录运行，并共享同一份 `.mbot/` 状态目录（`daemon.sqlite`、`broker.json`、`partners/`）。环境要求：**Node.js `>= 22.18.0`**（构建 macOS 桌面端还需 **Rust `>= 1.88`** 与 Xcode Command Line Tools）。

### 1. macOS 桌面客户端（Tauri 2）

```bash
npm --prefix packages/desktop install   # 首次安装桌面端 CLI 依赖
npm run dev:desktop                     # 启动桌面开发模式（代理 Vite :15173）
npm run build:desktop                   # 构建 Web UI 并生成 MBot.app / .dmg
```

### 2. 稳定运行模式（日常使用 / Agent 自托管开发推荐）

当 MBot 中的智能体正在修改本仓库代码时，建议使用无 watch 自动重启的稳定模式：

```bash
npm run build:ui        # 构建 packages/web-ui/dist（由 :4310 统一托管）
npm run start:broker    # 可选：预先拉起独立 SessionRunnerBroker
npm run start:daemon    # 启动持久化 API + Web UI（http://127.0.0.1:4310）
```

### 3. 开发调试模式（HMR 热更新）

```bash
npm run dev:broker      # 独立 SessionRunnerBroker（Daemon 重启时保持存活）
npm run dev:daemon      # node --watch 自动重载的后台 Daemon（:4310）
npm run dev:ui          # Vite HMR 开发服务器（:15173，/api 自动代理至 :4310）
```

常用运维快捷命令：`npm run status`、`npm run restart:daemon`、`npm run restart:desktop`、`npm run kill`。

---

## 仓库结构与验证命令

| 路径 | 职责说明 |
| :--- | :--- |
| [packages/agent-bridge/](packages/agent-bridge/) | 核心桥接库、Folder-per-Partner 编译器、`mbot-runtime` `codemode` 沙箱、Harness 适配器（`agy`、`claude-code`）与独立 `SessionRunnerBroker`（[开发者文档](packages/agent-bridge/README.md)） |
| [packages/daemon-server/](packages/daemon-server/) | 持久化 HTTP/SSE 后台服务（`:4310`）、SQLite WAL 存储、群组黑板与事务、智能路由、三级记忆与伴生会话、联邦群聊、工作区项目、终端与自动化调度（[开发者文档](packages/daemon-server/README.md)） |
| [packages/web-ui/](packages/web-ui/) | 纯 Web React 19 + Vite 工作台，集成 TipTap v3、`xterm.js`、使用情况仪表盘、文件预览与移动端响应式 UX（[开发者文档](packages/web-ui/README.md)） |
| [packages/desktop/](packages/desktop/) | Tauri 2 macOS 原生桌面壳（`MBot.app`、`com.xrsec.mbot`），提供服务托管、物理刘海灵动岛与 `mbot://` 深链（[开发者文档](packages/desktop/README.md)） |
| [partners/](partners/) | 与引擎无关的 Folder-per-Partner 源码包（`manifest.json`、`SOUL.md`、`mcp.json`、`skills/`） |
| [skills/mbot-api/](skills/mbot-api/) | 供外部编排器调用 `:4310/mcp` 与 `node:http` 的技能文档 |
| [.agents/](.agents/) | 工作区编译后的伙伴注册表挂载点（`.agents/agents.json`） |
| [docs/](docs/) | 渐进式披露架构文档、工程规范分片与 [docs/intent-blackboard.json](docs/intent-blackboard.json) |
| [tools/](tools/) | 独立运维与审计 CLI 工具集（`agy-session-analyzer`、`agy-wrapper`、`gemini-exporter`、`gemini-web`、`mbot-task-reader`） |
| `extensions/` · `archive/` | Git 忽略的只读参考实现（`extensions/`）与已冻结历史版本（`archive/`） |

### 验证命令

```bash
npm run verify                  # 全仓验证门禁（agent-bridge、daemon-server、web-ui）
npm run verify:serial           # 串行稳定验证模式
npm run audit:arch              # 架构边界与文件行数预算审计
npm run audit:i18n              # en-US / zh-CN 词条一致性检查
```

---

## 文档导航

- **Agent 操作宪章**：[AGENTS.md](AGENTS.md)
- **架构记忆与协议契约**：[MEMORY.md](MEMORY.md)
- **意图黑板账本 (SSOT)**：[docs/intent-blackboard.json](docs/intent-blackboard.json)
- **文档总路由与目录**：[docs/INDEX.md](docs/INDEX.md) · [docs/README.md](docs/README.md)
- **核心架构设计分片**：[算力租约、黑板与 `codemode` MCP](docs/design/mbot/shards/08-compute-lease-blackboard-and-codemode-mcp.md) · [伴生蒸馏、滚动 Epoch 与外部 `:4310/mcp`](docs/design/mbot/shards/09-companion-distiller-rolling-epochs-and-peer-awareness.md)
- **各子包开发者指南**：[`@multiagent/agent-bridge`](packages/agent-bridge/README.md) · [`@multiagent/daemon-server`](packages/daemon-server/README.md) · [`@multiagent/web-ui`](packages/web-ui/README.md) · [`@multiagent/desktop`](packages/desktop/README.md)
