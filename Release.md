<!--
  MBot Release Notes (CI Auto-Extraction Enabled)
  Convention for scripts/extract-release-notes.mjs:
  - Keep `## [Unreleased]` at the top for upcoming changes.
  - Use `## [vX.Y.Z] - YYYY-MM-DD` (matching with or without leading `v`, optional date suffix) for each tagged release.
  - HTML comment blocks are automatically stripped when CI publishes GitHub Release notes.
-->

# MBot Release Notes

## [Unreleased]

### ✨ 核心亮点 (Highlights)
- **全仓中英双语化基座、`WorkbenchSettings.locale` 持久化、界面语言切换器与 `audit:i18n` 棘轮门禁 (`T184`)**：在 `packages/web-ui` 落地零悬停异步的 `i18next` + `react-i18next` + `i18next-cli` 同步基座（`src/i18n/{index,formatters,types}.ts` 与 10 个命名空间词典 `common`/`sidebar`/`chat`/`composer`/`home`/`partners`/`routines`/`workspace`/`settings`/`providers`，Node `--test` 环境默认锁定 `'zh-CN'` 零破坏存量单测），同步扩展后端 `contracts-settings.ts` / `settings-store.ts` 原子持久化 `WorkbenchSettings.locale`（`'system' | 'zh-CN' | 'en-US'`），在通用设置页上线实时生效并双端同步的「界面语言 / Language」切换器，并新增 `docs/i18n-glossary.md`、`scripts/i18n-ratchet.json` 与零依赖 `npm run audit:i18n` 门禁校验双语键/占位符/品牌术语对齐及已锁目录零硬编码中文。
- **侧边追问 `/btw` 全面升级（复用主输入框 TipTap/附件/`UnifiedModelSelector`、可选只读工具模式、`localStorage` 持久化与一键转临时会话）及定时任务伙伴名去 ID (`T183`)**：后端扩展 `contracts-btw.ts`、`side-question-materializer.ts`、`side-question-service.ts` 与 `btw-stream-route.ts` 支持最多 6 张图片/文件附件透传与可选 `enableReadOnlyTools` 严格只读模式（仅放行 AGY `read_file`/`grep_search`/`find_by_name`/`list_dir`/`search_web`/`read_url_content` 或 Claude `Read`/`Grep`/`Glob`/`WebSearch`/`WebFetch`，强制 `enableWriteTools: false`、`enableMcpTools: false`、`mcpServers: {}`，零污染主消息与记忆库）并新增 SSE `event: tool` 进度帧；前端新增 `BtwComposerBox.tsx` 与 `btwPersistence.ts`，全面复用主输入框的模块化 TipTap `ComposerRichEditor`、`useImageAttachments`、`AttachmentStrip`、`ComposerAddButton` 与 `UnifiedModelSelector`，支持截图粘贴/拖拽/上传、「只读工具」开关、`localStorage` LRU 轻量持久（`mbot.btw.v2`，最多 24 会话 × 20 条，落盘剥离原图 base64 并兼容旧 `sessionStorage` 迁移）以及卡片一键「填入主输入框」与「转临时会话」（对接 T182 `meta.ephemeral = true`）；同步清理定时任务工作台（`RoutineDestinationAndModelFields`、`RoutineTable`、`RoutineCard`、`RoutinesView`），伙伴存在显示名时不再拼接冗余 `@partnerId`，仅在名称为空时兜底展示 ID。
- **定时调度器防重入与脚本延迟建会话、记忆任务 1 分钟错峰、新建临时会话及侧边栏「自动化任务」独立分区 (`T182`)**：在 `routine-scheduler.ts`（配合 `routine-scheduler-helpers.ts`）为 1s `tick()` 增加 `#tickRunning` 重入锁并在 `await` 前同步将当轮全部到期任务预占入 `#inFlight`，彻底杜绝多轮重复派发；`executionMode === 'script'` 改为先以只读 `cwd` 执行门禁脚本，仅当 `shouldEscalate === true` 时才调用 `resolveRoutineDestination()` 创建 `fresh`/`persistent` 会话，空闲巡检 0 空壳会话；`memory-curation-seeder.ts` 将内置记忆整理排期改为确定性 1 分钟错峰分配（群 `03:00` 起、伙伴 `03:20` 起，跨小时自动顺延并跳过已占用槽位），同时在 `isEligibleGroupConversation`、整理 Prompt 与 `scripts/memory-curation-check.mjs` 中全面排除 `meta.ephemeral === true` 临时会话；前端首页 `HeroComposer` 新增「临时会话」一键开关（写入 `meta.ephemeral = true` 且保留 `distillMode: 'auto'` 完整享受伴生会话与蒸馏增益），在 `ConversationHeaderBar` 与侧栏展示 `临时` 徽标；侧边栏落地 `sidebarAutomationModel.ts` 与可折叠 `AutomationTasksSection`（「自动化任务」独立分区，状态持久化至 `mbot.sidebarAutomationCollapsed.v1`），实现用户对话、AI 对话（`API`/`MCP`）与自动化任务（`routine`/`system`/`meta.routineId`/`[定时]`/`[Routine]`）三态清晰分层。
- **原生不中断 `ask_question` / `AskUserQuestion` 协议与前端多题 `200ms` 自动跳题交互 (`T181`)**：零额外 MCP 工具、零命名冲突全面对齐 Orca / T3Code / Claude Desktop——AGY 侧新增纯零依赖 `acp-elicitation.ts` 解析 ACP `elicitation/create` 表单（`string`/`boolean`/`array`/`number`/`integer`、`enum`/`oneOf`/`items.anyOf`/`_other` 手写伴随字段）并编解码 `{ action: 'accept', content }` / `{ action: 'decline' }` 回执，`agy-adapter.ts` 在 `initialize` 声明 `clientCapabilities.elicitation.form: {}`，`acp-permission-gate.ts` 与 `agy-session-handle.ts` 接入 `elicitation/create` 与 `interaction_*` 永不自动放行护栏，同时在 `acp-stdio-transport.ts` 与 `claude-code-stdio-transport.ts` / `claude-session-handle.ts` 中将 `bypass` 模式的自动放行统一收归 MBot 宿主层执行（不再透传 `--dangerously-skip-permissions` / `--permission-mode bypassPermissions` 屏蔽 CLI 回调），常规工具毫秒级自动放行而交互提问原地挂起并在同一 Turn 内无中断回填续跑；前端新增 `askQuestionMarkdownParser.ts` 逆向连续扫描修复多题 Markdown 仅抓末题截断缺陷（完整正序返回 `[Q1, Q2, Q3]`），并新增 `useAskQuestionStepper.ts` 为 `InteractiveAskQuestionCard` 接入单选点选 / `1–9` 快捷键 `200ms` 自动跳下一题（末题不自动提交、完整清理定时器）与可折叠头部。
- **模块化 TipTap 行内原子胶囊输入框与工作台交互体验升级 (`T180`)**：在 `packages/web-ui` 引入对标 Cindy 的精简模块化 TipTap v3 套件（零 `@tiptap/starter-kit`），新增纯函数双向序列化器 `composerTokenCodec.ts`（无损往返 `/skill-id`、`@partnerId` 与 `mbot://` 深链，排除代码块并精确映射光标偏移）、原子 `NodeView` 组件 `ComposerChipNode.tsx` 与 SSR/CJK IME 安全的 `ComposerRichEditor.tsx`（含 `composerRichEditor.css`，零 `backdrop-filter`），在 `ComposerBar` 与 `HeroComposer` 中实现 `/skill`、`@partner`、`mbot://` 行内原地原子胶囊替换与 Backspace 整块删除，并撤除 `ComposerLinkRefStrip` 上方多余技能/链接预览条（仅保留代码行引用芯片）；同期合入 `Cmd+F` 会话内搜索（`ChatSearchBar`）、窄窗红绿灯避让与窄窗 Hover 侧边栏（`useMobileHoverPeek` / `sidebarPeek.css`）。
- **三层记忆模型与方案 A 定时记忆整理任务体系、零 Token 水位门禁及 `blackboard.json` 裁剪 (`T179`)**：`partner-memory-store.ts` 自引导扩展 `scope_kind`（`'dm'` / `'group_private'`）与 `scope_id` 严格隔离伙伴私聊记忆与群聊私有记忆（零修改 `db/schema.ts`）；新增 `partner-memory-projection.ts` 原子输出三层 `MEMORY.md` 镜像（`partners/<id>/MEMORY.md`、`groups/<convId>/partners/<id>/MEMORY.md`、`groups/<convId>/MEMORY.md`），并由 `partner-memory-injection.ts` 接入 `blackboard-coordinator.ts` 实现 Byte-0 缓存安全尾部自动注入（DM 注入 Tier 1、群聊仅注入该伙伴自己的 Tier 2）；`blackboard-projection.ts` 限制磁盘 `blackboard.json` 最多导出最近 20 条 `affairs.done`（SQLite 保留全量），根治磁盘膨胀；新增零依赖水位门禁脚本 `scripts/memory-curation-check.mjs`（默认 `>= 20` 条增量人类消息或黑板变更触发 `exit 2` 升级，空闲 `exit 0` 零 Token 静默跳过）与 `memory-curation-seeder.ts`（每群 1 条 `rtn_mem_group_<convId>` `30 3 * * *` + 每非 `guideOnly` 伙伴 1 条 `rtn_mem_partner_<partnerId>` `40 3 * * *`，配套 `seeded-memory-routines.json` 防复活台账与永久删群/删伙伴级联清理）；定时任务工作台新增 `全部 / 业务任务 / 记忆整理` 分类筛选、`记忆整理` 徽标与记忆视图内一键批量启停。
- **定时任务对标 Cindy 全面升级：发送位置三态（`bound` / `persistent` / `fresh`）、工作目录 `cwd`、编辑态可改绑与统一模型/智能路由/思考强度选择器 (`T175`)**：扩展 `contracts-routine.ts` 与自引导边车表 `routine_runtime_configs`（含一次性幂等放宽 `routines.conversation_id` 外键迁移，零修改 `db/schema.ts`）；落地 `routine-destination-helper.ts` 支持「绑定已有会话」（目标会话缺失或进回收站自动暂停并记 `bound_conversation_missing`）、「持续专属会话」（按 `cwd` 自动建 `[定时] <任务名>` 并持久复用）与「每次新建会话」（每次触发新建带时间戳独立会话并刷新 `autoConversationId`）；解锁编辑态重新绑定执行伙伴、目标会话与话题分支（换绑会话自动清空陈旧 `modelOverride`），并将创建/编辑弹窗全面接入 `UnifiedModelSelector`（支持具体模型、`route:<id>` 智能路由与思考强度一键配置）及列表/卡片「打开会话」精准直达最新运行会话。
- **AGY & ACP 深度适配 6 项加固 (`T169`)**：新增 `agy-acp-capabilities.ts` 纯模块并全面加固 ACP/AGY 运行时——回合 `abort` 收口自动结清未完工具调用、stdin `EPIPE` 附带 `exitCode`/`stderrTail` 真实根因；12KB MCP 工具描述预算置顶保底 `mbot-runtime` 并按 `initialize` 协商的 `mcpCapabilities`（`http`/`sse`）动态过滤外部 MCP；统一拒批原因透传（`rejectReason` + `rejectionCount`）；配额遥测支持 `reset_time` 零值即时归零、HTTP 403 账号熔断与 `3p-gemini` / `google-agy` 池隔离防误降级；多文本块以 `\n\n` 防粘连并护栏 `/slash` 命令及透传 `error.data`、缺失 `Node` 引导与 `plan`/`session_info_update` 进度事件。
- **内置 MBot 核心开发群默认关闭的 5 天周期巡检与复盘定时任务 (`T171`)**：扩展 `BundledGroupTemplateSchema` 与 `mbot-core.json` 预置两项默认关闭（`enabled: false`）的每 5 天定时任务——上游 AGY/ACP 适配巡检（`rtn_bundled_mbot_agy_acp_watch_5d`）与全量会话/工具失败复盘扫描（`rtn_bundled_mbot_session_retro_5d`），新增 `bundled-group-routine-helper.ts` 落地 `seeded-bundled-routines.json` 非复活台账，覆盖 `conv_bundled_mbot-core` 与历史 `CORE_DEV_GROUP_ID` 幂等播种，用户删除或禁用后重启绝不复活。
- **原生 `mbot://` 自定义协议深度链接、网页端主动唤醒桌面端与「打开网页版」入口 (`T168`)**：在 Tauri v2 桌面端零新增依赖注册 `mbot://` 系统协议（`Info.plist` `CFBundleURLTypes` + `deep_link.rs` 冷/热启动队列与 `mbot:deep-link` 事件）并严格隔离保留命名空间 `mbot://avatar/...`；新增受控 `open_external_url` IPC（严检 `http://`/`https://`）与系统托盘「打开网页版」入口；Web UI 落地纯模块 `mbotProtocol.ts` 与 `WorkbenchLinkChip` `mbot://chat/...` 识别，6 处复制链接默认生成 `mbot://` 链接并接通 `mbot://invite/<token>` 至跨机入群弹窗；桌面浏览器访问网页版自动展示零 `backdrop-filter` 实色顶栏 `OpenInDesktopBanner`（支持一键唤醒桌面端与可选自动唤醒），同时在桌面端通用设置与远程访问设置页提供一键「打开网页版」入口。
- **MBot 联邦式 Daemon-to-Daemon 跨机多人类 / 多 Agent 群聊协作总线 (`T163`–`T167`)**：零新增依赖落地纯对等联邦群聊 Mesh——节点自动生成 `0600` 持久化 Ed25519 密钥对与防重放签名信封，自引导 4 张联邦 SQLite 表，邀请方公网 URL 托管 `/api/federation/ws` 权威账本，受邀方零公网 IP 主动出站反向长连接入群（支持指数退避重连、`afterSeq` 无损增量追帧与踢人原子卸载）；支持 `@partnerId` 与重名消歧 `@partnerId@nodeAlias`（与邮箱隔离）、`{{promptCacheBoundary}}` 后置联邦 `<group_roster>` 注入及零轨迹泄漏的轻量 `processSummary` 同步；落地物理宿主对称 **`Downgrade-to-Ask`** 权限守卫（跨机唤醒默认对写文件/命令执行强制本机弹 `[跨机触发 · 来自 <name>]` 审批，支持按节点切换 `read_only_only` / `trust_peer`）；实现群上下文共享蒸馏（`S-*`/`W-*`/`A-*` 保全人类与双方 Agent 署名）与本机主人独占个人记忆（`memory-scribe` 短路零写入 `partner_memories`、硬拦截远端 `U-*`/`G-*`）及行为预测主客体（$Y$ vs $X_{\text{env}}$）严格分离；前端全面上线 `FederationGroupSection`、`JoinFederatedGroupDialog`、跨机归属徽标、`@partner@node` 补全与跨机审批警示并通过双 `MbotDaemonService` 实机端到端压测。
- **项目自动图标四级有界扫描管线、持久化缓存与来源/候选 UI (`T162`)**：新增 `project-icon-discovery.ts` 四级有界瀑布流（Stage 1 本地 `package.json` / `app.json` / `tauri.conf.json` / Web Manifest / 18+ 约定与 Monorepo 路径及 `.ico` 最大 PNG 解包入库 `mbot-media://`；Stage 2 `homepage` SSRF 安全官网图标抓取；Stage 3 `README.md` 唯一匹配子包反推；Stage 4 GitHub 元数据官网图标与显式 `candidate: true` 候选头像防误覆盖）；升级 `project-auto-icon.ts` 原子持久化至 `<stateDir>/project-auto-icons.json`（正向 24h + `mtimeMs` 实时失效、负缓存 1h、离线保底、请求去重与全局 3 并发限流）并新增 `GET /api/projects/auto-icon`；前端在侧栏、顶栏与新建会话页统一回退 `project.icon ?? project.autoIcon`，并在项目设置弹窗新增 `ProjectAutoIconBanner` 展示图标来源、重新扫描、`[恢复默认]` 与 GitHub 候选头像一键 `[采用候选]`。
- **交互式可点选 `ask_question` 提问卡片与 `bypass` 拦截护栏 (`T155`)**：在 `AcpPermissionGate` 与 `ClaudeSessionHandle` 中阻断 `ask_question` / `AskUserQuestion` 在自动放行模式下的静默跳过，并结构化透传 `answers` / `customText`；前端落地可点选/键盘快捷键驱动的多题步进 `InteractiveAskQuestionCard` 与 `ComposerAskQuestionDock`，同时支持实时工具提问与已结算 Markdown 选项卡片一键回复。
- **浏览器/WebView 空白屏三合一根治 (`T159`)**：新增零依赖原子构建脚本 `scripts/build-web-ui-atomic.mjs`（构建至 `dist.staging`、保留上一代 `N-1` 哈希资源并以 `renameSync` 原子替换 `index.html`），`npm run verify` 改用隔离目录 `.vite-verify-dist` 避免破坏在线服务；`static-ui-handler` 增加 `ENOENT` 竞态防御与 `nosniff`；前端接入双层 `WorkbenchErrorBoundary` 与 15s 冷却单次自愈 `modulePreloadSelfHeal`。
- **REA 完整内置伙伴与 `reverse-engineer-anything` 全套资产 (`T154`)**：将 `REA` 升级为开箱即用内置逆向工程专家，完整内置 `SKILL.md`、8 份 `references/*.md` 与跨平台辅助脚本及可移植 `rea-mcp-launcher.mjs`，启动自动补齐脚本可执行权限且不覆盖用户已有自定义。
- **项目运行期继承、`.worktreeinclude` / `.worktree-keep`、首页 `Branch | Worktree` 胶囊与缺失树一键恢复 (`T151`–`T153`)**：回合启动时动态继承所属项目的 `extraDirs`（不反写污染会话 DB）并在 `{{promptCacheBoundary}}` 动态尾部注入 `project.instructions` 保住 Byte-0 KV Cache；新建 Worktree 自动按 `.worktreeinclude` 复制未追踪本地配置，清理遇 `.worktree-keep` 自动保护跳过；新增本地项目图标自动识别（`mbot-media://` + 24h 缓存）、`GET /api/projects/git-status` 与缺失 Worktree 目录一键恢复 API；首页新建对话新增 `ProjectAvatar` 选择器、Cindy 同款 `Branch | Worktree` 分支/独立副本胶囊与首条发送自动建树；会话顶栏支持点击所属项目徽标直达设置、侧栏项目标题支持双击行内重命名、首次 0 项目引导 3 卡片页及聊天区顶部缺失 Worktree 一键恢复横幅。
- **一等公民项目实体、双源创建/安全删前预检与侧栏单项目多 Worktree 树 (`T149` / `T150`)**：新增自引导 SQLite `workspace_projects` 注册表、本地文件夹与安全 Git 克隆双源创建、跨平台 Worktree 归属折叠（覆盖 `.mbot-worktrees` / `.cindy-worktrees` / `.claude/worktrees` 等约定）及永不删除主目录的影响面预检删除 API；前端配套创建/编辑/删除预检弹窗、4 合 1 项目图标与侧栏单项目挂载多棵可折叠并行 Worktree 分支树 UI。
- **Claude Desktop 精华融合：收起态实时动作轮换、右上角任务胶囊与 `/btw` 双圆角浮动卡片 (`T142` / `T145`)**：收起态运行条支持 3s 线性微光与中文实时动作/累计进度平滑轮换及抢占；右上角动态任务胶囊聚合子代理、后台命令与待审批提醒（支持 `Alt+B`/`Cmd+Shift+B` 安全快捷键与实色速览面板）；桌面端打开 `/btw` 分屏时主/侧会话无缝切换为独立 12px 圆角浮动双卡片布局，全仓保持 0 `backdrop-filter`。
- **KV-Cache 静态前缀硬分区、`.skill` ZIP 导入导出与离主线程 Worker 引擎 (`T144` / `T146` / `T147`)**：在 AGY 与 Claude Code 编译器中落地显式 `{{promptCacheBoundary}}` 静态前缀硬分区与 `builtGen` SHA-256 缓存（线缆层自动剥离标记）；新增零依赖 `.skill` ZIP 安全编解码与两阶段 `reference/*.md` 零 Token 渐进分片发现；落地离主线程 `fileIndexWorker`（支持 `stage -> commit / discard` 原子切换）与 `stallSamplerWorker` 主线程卡顿看门狗。
- **免裁剪画质压缩头像上传、剪贴板粘贴与本地化 URL/站点图标扫描 (`T141`)**：取消强制圆形裁剪，支持免裁剪画质压缩上传、全弹窗 `Cmd/Ctrl+V` 粘贴与拖拽，以及带 SSRF 防护的站点图标扫描并最终全部本地持久化入库 `mbot-media`；同时补齐新建会话工作目录候选列表删除与一键恢复能力。
- **独立常驻 `terminal-worker` 守护进程与重启无损 PTY 接管 (`T125`)**：借鉴 `SessionRunnerBroker` 守护模式构建独立 `terminal-worker`（`0600` UDS/回环描述符、SHA-256 + `timingSafeEqual` Token 鉴权、防脑裂锁与死进程清理），Daemon 热重启期间所有集成终端会话与回放流无缝保活接管。
- **Git Worktree 任务隔离、孤儿回收与跨 Worktree 测试互斥锁 (`T127` / `T133`)**：新增 `.mbot-preparing` 原子标记、死进程孤儿回收、主工作区/脏目录删除保护及 REST 接口，配套前端 WorkspaceHub Worktree 隔离默认开关与孤儿清理抽屉；同时落地基于 `MBOT_TEST_GATE_LOCK` 的跨 Worktree 并发验证排队锁。
- **Phase 3 单群限权访客邀请与伙伴 1:1 伴生记忆 + `/relay` 移仓 (`T131` / `T132`)**：正式上线单群限权邀请链接（`read_only` / `collaborator` 角色、TTL、最大使用次数、路由级隔离守卫）与远程设备会话审计/一键吊销其余设备；解冻并落地伙伴 1:1 伴生记忆库（Byte-0 缓存安全尾部注入）、`memory-scribe` 蒸馏与 `/relay` 结构化跨会话/跨伙伴移仓引擎。
- **集成终端 Phase 2 与 Terminal v2 全面落地 (`T101-Impl` / `T119`)**：全端上线基于 Daemon PTY 引擎的集成终端（支持多 Shell 子标签、工作区多根目录切换、T90-Perf LRU WebGL 池、`file:line` 点击跳转、移动端触控键栏），并在 v2 中补齐 CJK IME 光标内嵌组合预览、`OSC 7` 实时 CWD 追踪、`OSC 9;4` 进度徽章、Split-Pane 分屏布局、WebGL 字形缓存保活及 Windows `pwsh` 优先探测。
- **全工作台 URL 路由与跨对话 SQLite FTS5 全局检索 (`T111` / `T123` / `T130`)**：支持完整工作台视图 URL 同步与浏览器历史/刷新恢复；新增支持重音折叠、CJK 子串、标题/名称优先加权与黑板条目的 `GET /api/search` 全文检索引擎（含空查询零 SQL 短路），深度接入 `Cmd+K` 命令面板与已归档对话（Archived）标签页。
- **安全回撤护栏与长对话大纲导航 (`T117` / `T121`)**：检查点回撤前执行 `previewRestoreFromHiddenGitCheckpoint` 干跑冲突检测，默认拒绝覆盖未跟踪文件并支持自动生成 `pre-restore` 安全引用实现一键撤销回撤；聊天侧边新增 24 刻度长对话大纲滑轨与 `F6` / `Shift+F6` 区域焦点循环。

### 🚀 新增功能 (New Features)
- **零依赖全量会话与工具失败复盘脚本及 P2 可观测性升级 (`npm run retro` / `npm run retro:tools`, `T178`)**：新增 `scripts/session-retrospective.mjs`（配套纯辅助模块 `scripts/session-retrospective-helpers.mjs`）与 `scripts/tool-failure-audit.mjs` 只读复盘 CLI，基于内置 `node:sqlite` 导出多日会话档案、关键 KPI、异常信号及跨 SQLite / AGY 原始 `transcript_full.jsonl` 的硬/软工具失败根因聚合；保留 `conv_bundled_*` 完整短名避免截断撞名，拆分 `idleRollovers` 与 `capacityRollovers` 并按伙伴聚合防误报、对单回合 `>= 300K` 膨胀输出 `high_context_turn` 告警，同时新增 `duplicate_dispatch_job` 重复派单探针与全量回归单测。
- **群聊排队消息折叠/展开/行内编辑与 `GroupWakeBar` 去重 (`T156`)**：多成员群聊全面启用完整 `ComposerQueuePanel`（与私聊一致支持折叠/展开、行内编辑、拖拽排序、立即引导与撤回），`GroupWakeBar` 自动过滤已被队列面板覆盖的伙伴唤醒并新增展开预览操作。
- **远程访问本机角色顶栏与「客户端 / 服务端」双视图分离 (`T157`)**：重构远程访问设置页，顶部清晰展示本机角色与当前连接目标，并拆分为「连接其他主机（客户端）」与「对外提供服务（服务端）」双标签视图，消除本地与远端配置混淆。
- **正式停更并清理独立 Android APK 客户端 (`T160`)**：移除 `packages/desktop/src-tauri/gen/android`、`icons/android`、`scripts/android-deploy.mjs`、根 `deploy:android` 脚本及 Android CI/Release 流水线，全面聚焦 macOS/Windows 桌面端与纯 Web 移动端响应式体验。
- **高频日常交互套件 (`T126`)**：文件查看器选中行一键「引用到输入框」并渲染为聊天可点击高亮代码卡；群聊进群自动定位「以下为 N 条未读消息」分割线与「回到底部 (+N)」胶囊；右侧栏收起态提醒红点、思考强度滚轮/拖拽快调、Markdown 外链 Punycode/非 HTTP(S) 安全悬浮预览，以及消息与侧栏一键「分叉新会话」菜单。
- **远端重启静默等待、节点延迟卡片与按键组合反查快捷键 (`T128`)**：Daemon 计划重启期间进入静默宽限等待窗（快速重连探测、不误闪离线报错）；远程主机卡片展示连接路径类型（本机/局域网/Tailscale/远端）与实时 RTT 延迟分级；新增交互式按键组合反查快捷键弹窗。
- **智能路由三档策略与来源权重 (`T129`)**：支持 `speed`（极速优先）/ `balanced`（均衡默认）/ `quality`（质量优先）三档策略预设、单来源 `1–100` 权重调节，以及干跑与调度时的 `selectionReason` 命中理由透出。
- **移动端额度条、原图发送开关与拍照附带 (`T130`)**：侧栏底部支持紧凑移动端配额/活跃会话条；输入框附件支持「原图发送（不压缩）」持久化开关与移动端相机直接拍照上传。
- **统一内容寻址媒体库与头像体系 (`T104`)**：新增 `mbot-media://` 去重媒体存储与伙伴/群聊共享头像渲染能力。
- **独立 Castor 回调与可扩展任务完成回调引擎 (`T109`)**：支持配置专用 Castor 回调接收器及可扩展的最终完成事件回调管道。
- **飞书 Webhook 与按会话粒度通知策略 (`T110` / `T120`)**：支持飞书自定义机器人 Webhook 推送与群聊/私聊独立通知配置；新增 `needs_attention` 仅需介入时提醒模式（跳过常规 `turn_completed`，仅在权限审批、`ask_question`、错误或显式需要关注时触发）。
- **时间线行内交互、乐观昵称状态与 Steer 门禁 (`T122`)**：支持 `ask_question` 问题预览与选中项行内展示、Turn 启动乐观昵称状态、下一轮自动清理已完成 Checklist、乐观 `steer` 能力/斜杠命令门禁及可点击 `/chat/:convId` 会话深链。

### ⚡ 性能与体验优化 (Performance & UX)
- **并行 `npm run verify` 流水线与 `audit:arch` 架构守卫 (`T102` / `T116`)**：启用增量 `tsc`、移除重复全量类型检查并引入并行测试编排；新增零依赖 `scripts/audit-arch.mjs` 守卫（校验 `<=500L` 文件、D7 零绝对路径、D11 纯英文 `SOUL.md` 及 CSS 规范），并完成全仓库遗留 `-webkit-overflow-scrolling: touch` 规则清理与 `T124` 多波次端到端回归压测。
- **前端 Store 零分配对比与音频/动画按需调度 (`T118`)**：引入零分配 `shallowEqual`、无变更 `setState` 短路守卫与静态 Store Actions；`AudioContext` 改为懒初始化并在空闲后自动挂起，运行指示动画改为按需挂载。
- **多端触控体验、Android 精简包与统一媒体/远端热刷新 (`T103` / `T106`)**：完善 macOS 刘海屏外部点击自动收起、纯 Web 客户端 Host 管理、移动端滑动手势与 Android 安全区适配，并支持 ~10 MB 精简版 Release APK 与远端 Web UI 热刷新。
- **精简黑板投影、稳定 Epoch 轮转与 Pro Pool 路由 (`T112` / `T113` / `T114`)**：`affairs_only` 剔除冗余历史已完成卡片并压缩 `l3TailVerbatimTurns` 交接包；修复 Epoch 轮转乒乓自触发与 Turn-0 交接注入稳定性；将 1 小时闲置缓存轮转统一覆盖至自动蒸馏 DM，并在新会话轮转时重置粘性账号与 Smart Route 绑定以支持 Pro Pool `dispatch_job` 路由。
- **历史投影缓存与 AGY 标题清洗 (`T117`)**：拆分 `conversation-history-projection.ts` 并加入写失效已结算计数缓存；导入 Antigravity 会话标题时自动剥离前导 XML 上下文块并使用 `Intl.Segmenter` 进行 Emoji/CJK 字素安全截断。

### 🐛 问题修复 (Bug Fixes)
- **黑板防覆写历史 `done` 卡、同标题去重、`source-session` 自动同步父群与作用域回调防提前消费 (`T177`)**：新增纯模块 `affair-hygiene-guard.ts` 接入 `group-affairs-store.ts`，拦截把历史 `done` 卡片标题覆写为无关新内容，并在 `ADD` 时对同会话完全一致归一化标题的开放卡片自动合并去重；在 `workflow-blackboard-service.ts` / `workflow-blackboard-facade.ts` 实现 `source-session` DM（`meta.sourceGroupId`）结项时自动匹配并同步关闭父群唯一对应开放卡；扩展 `contracts-callbacks.ts`、`callback-store.ts`、`callback-service.ts` 与 `callback-scope-guard.ts` 支持可选 `affairKey` / `waveId` 作用域绑定，防止前序波次结项提前误消费后续排队任务的回调。
- **修复 Castor MCP `isError` 瞬断跳过回调指数退避重试与 Antigravity `OAuth` 角标修正 (`T176`)**：在 `callback-mcp-client.ts` 新增纯函数 `isTransientMcpToolError`，对 `extension is not connected`、超时、`ECONNREFUSED`/`ECONNRESET`、`fetch failed`、`disconnected`、`502`/`503`/`504` 与 `temporarily unavailable` 等瞬态工具错误标记 `retryable: true` 以接入 `[2s, 10s, 30s]` 指数退避恢复，确定性参数/权限报错仍保持不重试；同时将 `ProviderRailSidebar.tsx` 中 Antigravity 行的鉴权角标由「插件」修正为 `OAuth`。
- **根治 `codemode` 65s 假超时与毫秒级幽灵双单 (`T172`)**：将 `managed-harness-manager.ts` 的 `handle.sendPrompt` 改为非阻塞派单并落地异步失败收敛（保留 `wait: true` 语义、立即落库 `job.runId` 恢复 `manage_job(cancel/steer)`，遇瞬断 `isTransientBrokerDisconnectError` 保持 `running` 不误杀）；在 `sandbox.ts` 新增 `timedOut` 熔断门禁阻断超时后僵尸闭包续跑与日志写入；在 `dispatch-queue-service.ts` / `dispatch-wave-helper.ts` 落地波次幂等去重（端到端透传 `forceRetry`）并放行绑定目录子树 `repoRoot` 与允许清单回显。
- **修复工具与 MCP `codemode` 报错被吞成 `completed` 误显绿勾 (`T173`)**：在 `@multiagent/agent-bridge` 抽出共享 `detectToolOutputFailure`（识别 `step.status === 'ERROR'`、非空 `step.error`、MCP `isError`/`is_error` 及软错误前缀，严格不误伤正常 `rg`/`grep` `exit code 1`），接入 `tool-normalizer.ts`（后置 `resultBucket.consume` 判错）与 `antigravity-transcript.ts` 统一持久化为 `failed`。
- **对齐 `board_read` 精简契约、派单 `cwd` 纪律与 `mbot-ctl` 活跃任务重启拦截 (`T174`)**：沿精简方向对齐 `board-tools-read.ts` 与 `blackboard-projection.ts` 的 `affairs_only` 3 桶输出并在 `tool-schemas.ts` / `CODEMODE_TOOL_DESCRIPTOR` 明示 `fields: ['affairs.done']` 契约，修正 `lead-orchestrator/SOUL.md` 无效 `lead_overview` 预设；在派单提示与 `lead-code/SOUL.md` 注入运行时 `cwd` 与绝对路径/无 `%20`/`EndLine >= StartLine` 纪律，在 `scout-readonly-binding.ts` 强制先探路径再读取；扩展 `/api/health` 暴露真实在途指标（`runningTurns` / `activeManagedRuns` / `activeDispatchJobs`），`scripts/mbot-ctl.mjs` 在 `kill` / `restart-daemon` / `restart-desktop` 前默认拦截活跃任务（仅空闲温会话放行，`--force` 强制放行）。
- **根治当前前台会话完成仍触发收件箱角标 +1 需切会话才清零缺陷 (`T170`)**：新增 `conversationReadState.ts` 并暴露 `daemonStore.markConversationRead` 单一真值源（移除 `SidebarPane` 孤立 `readOverrides` 影子态），在 `daemonSse` 收到当前聚焦前台会话的新消息及窗口 `focus` / `visibilitychange` 回归前台时自动静默消读（严格保留 `pending_permission` / `turn_error` 强提醒与源会话联动消读）。
- **修复侧栏悬停预览 Hook 引发的 React Error #185 无限更新循环**：在 `useSidebarPeek.ts` 中对 `usePeekTimers()` 增加 `useMemo` 稳定引用，使 `reset_idle` / `hover_leave` 在空转态返回原引用并在 `dispatch` 中加入 `Object.is` 无变更短路，彻底消除展开侧栏时的最大更新深度超限崩溃。
- **修复 Markdown 行内嵌套解析、本地文件链接与系统目录误判胶囊**：重写 `markdownParser.ts` 为反引号代码优先的递归行内扫描器（修复斜体/加粗嵌套反引号与通配符错乱）、放行安全 `file:///` 与 `mbot://` 链接并保留 0–4 级嵌套列表缩进；收紧 `fileViewerModel.ts` 阻止 `/tmp`、`/etc`、`/btw` 等单段顶层路径误转为文件胶囊。
- **新建会话页工作目录与最近目录彻底过滤群目录及伙伴私有路径 (`T161`)**：拆出 `homeWorkspacePathFilter.ts` 并与后端 `group-workspace-dir.ts` / `workspace-dir-routes.ts` / `worktree-path-folding.ts` 同步拦截 `<stateDir>` 及跨平台 `MBot` / `.mbot/{workspaces,groups,partners,runtime,...}` 内部私有目录，自动从群会话的 `projectDir` / `extraDirs` 恢复并折叠真实用户项目主仓路径。
- **修复连接远端主机修改端口误改/重启本机桌面 Daemon 缺陷 (`T157`)**：在桌面壳端口同步与重启逻辑中增加严格本机主机守卫，编辑或重启远端主机时绝不触发本机端口改写或桌面守护进程重启。
- **会话中途切高阶模型自动重选粘性账号与本地 stdio MCP 防递归保护 (`T143`)**：会话中途切换 `modelOverride` 或 Smart Route 至原粘性 Pro 账号不支持的高阶模型（如 `gemini-4-neon`）时自动解绑旧句柄并重选兼容账号；新增 `SELF_EXEC_BLOCKED` 守卫防止本地 stdio MCP 误递归自拉起宿主二进制。
- **跨会话跳转假胶囊彻底拦截与空会话保护 (`T142` / `T122-Fix` / `A-84`)**：屏蔽 `read_file` / `edit_file` / `grep_search` / `run_command` 等文件与命令行工具输出中的会话 ID 误提取，并在目标会话不存在/404 时以轻提示拦截，避免跳转至空白会话页。
- **集成终端 UTF-8/WebGL 乱码修复、移动端输入体验与群通知归属修复 (`T135` / `T138` / `T139` / `T140` / `A-90`)**：修复终端 POSIX UTF-8 Locale、CSI/OSC 回放边界与 WebGL 字体加载；统一 4 处输入框移动端软键盘回车换行；修复非专属群聊系统通知标题按群归属展示并标明发言伙伴；补齐伙伴直连通信与 DM↔群聊跨域调度。
- **排队消息投递时间重锚定 (`T105`)**：将排队消息的 `row_id` 与时间戳重锚定至实际进入会话处理时刻，避免时间线错序。
- **后台任务状态、防挂起 Watchdog 与异常退出清理 (`T107` / `T108` / `T120`)**：修复 AGY 后台运行中子代理误判为已完成的缺陷；引入休眠感知（Suspend-Safe）Turn Watchdog、自动放行通知抑制、`unref` SSE 定时器与全局测试超时护栏；加固 ACP 250ms 排空保活、404 重试边界及异常退出/断连后的陈旧后台任务确定性结算。

---

## [v0.1.0] - 2026-12-11

### ✨ 核心亮点 (Highlights)
- **MBot 多智能体桌面工作台与本地编排守护进程首次发布**：整合 Claude CLI、Antigravity CLI 与 Codex 多运行时调度，提供桌面端（macOS / Windows）、移动端（Android）与本地 Daemon/Broker 协同工作流。
- **端到端工程审阅与协同体验升级**：内置 Turn/Uncommitted/Branch 三模式 Diff 行内批注、全局 Attention Inbox 审批闭环、多屏灵动岛通知与群聊多根目录工作区支持。

### 🚀 新增功能 (New Features)
- **Workspace Diff 审阅与行内批注闭环 (`T94`)**：右侧栏支持 Turn / Uncommitted / Branch 三模式代码变更对比，支持选中代码行暂存行内批注并一键带上下文发送审阅意见。
- **全局 Attention Inbox 与审批态输入即拒单 (`T95`)**：聚合全工作区待审批与阻塞任务；在审批等待态直接于输入框键入内容即可触发拒单并附带拒绝理由，同步联动 macOS Dock 未读角标。
- **macOS 多屏物理刘海灵动岛与降级分事件提示音 (`A-43`)**：自动探测多显示器物理刘海（Notch）区域展示灵动岛状态胶囊，无刘海屏幕平滑降级为轻量化浮窗，并按事件类型播放差异化提示音。
- **侧边栏伙伴/群聊独立排序与快速新建 (`T91`)**：支持伙伴列表与群聊列表各自独立的排序策略与置顶管理，并提供顶部快捷新建入口。
- **Antigravity CLI `1.5.28` 四大原生适配 (`T89`)**：支持无头登录与登出、原生 `session/fork` 会话分叉、静默停机（silent stall）主动检测与恢复、以及多账号池配额感知调度。
- **双 Skill 实体池与软链生命周期 (`T90`)**：拆分内置精选 Skill 池与用户/工作区托管池，建立确定性符号链接同步、冲突校验与卸载清理机制。
- **跨 Track 并发波次派单引擎 (`T93`)**：基于任务依赖拓扑与文件写锁（Write Lease）自动编排多 Worker 并发波次执行，保障并行修改无冲突。

### ⚡ 性能与体验优化 (Performance & UX)
- **全链路渲染与传输性能加固 (`T90-Perf`)**：桌面端引入零依赖消息流虚拟滚动（Virtualized List）、增量流式 Markdown 解析与窗口隐藏态节流；服务端实现 SSE Delta 合并（Coalescing）、工具输出预览裁剪及 SQLite WAL 模式事务加固。
- **侧边追问 `/btw` UI 美化与流式隔离修复 (`T97`)**：全面焕新 `/btw` 边栏追问交互卡片，支持真 SSE 流式输出、随时停止（Stop）与重试（Retry），并修复 Antigravity 隔离会话上下文串扰问题。
- **群聊多根目录 `extraDirs` 文件预览与搜索 (`T92`)**：工作区文件树预览、内容读取与路径/全文搜索原生覆盖群聊挂载的多个额外目录（`extraDirs`）。
- **`<group_roster>` 实时直连态、Beat 2 污点门禁与隐藏 Git Ref 检查点 (`T96`)**：提供群聊成员实时直连态投影，在 Beat 2 派单前执行工作区污点门禁校验，并通过隐藏 Git Ref 保存无侵入式检查点。

### 📦 安装包说明 (Platform Artifacts)

| 平台 (Platform) | 架构 (Arch) | 产物格式 (Artifacts) | 首次运行说明 (First-Run Notes) |
| --- | --- | --- | --- |
| **macOS** | Apple Silicon (`arm64`) / Intel (`x64`) | `.dmg` / `.app` | 若构建为未公证签名包，首次打开请右键应用选择「打开」，或在终端执行 `xattr -cr /Applications/MBot.app` 解除隔离属性。 |
| **Windows** | `x64` | `.exe` (NSIS) / `.msi` | 若 Windows SmartScreen 弹出未知发布者提示，点击「更多信息」→「仍要运行」即可完成安装。 |
| **Android** | `arm64-v8a` | `.apk` | 允许系统安装未知来源应用；首次启动后请在设置页配置远端 MBot Daemon 地址与访问令牌（Token）以连接桌面/服务器主机。 |

### ⚠️ 升级与注意事项 (Upgrade Notes)
- 本地 Daemon 与 Broker 运行时要求 **Node.js `>= 22.18.0`**；首次启动将自动启用 SQLite WAL 模式并完成表结构迁移。
- 使用 Antigravity 引擎的用户建议升级 CLI 至 **`1.5.28+`**，以启用原生 `session/fork` 与多池配额遥测。
- 正式发布包校验文件 `SHA256SUMS.txt` 将由 CI 自动附加在 Release 说明底部，部署或分发前请核对文件哈希。
