/**
 * Purpose: Unified 3-phase Chinese storyline merging Fast Direct, Heavy Swarm, and Bidirectional Cloud-Local Review.
 * Context: Browser ES module & Node >= 22.18 test fixture; zero external dependencies and zero DOM references.
 * Exports: NODE_IDS, NODES, PHASES, SCENARIOS, ECOSYSTEM_REPOS, COMPARISON_ROWS.
 * Prerequisites: None (pure static data module).
 */

export const NODE_IDS = ['gemini', 'aura', 'pi', 'mbot', 'castor'];

export const NODES = [
  {
    id: 'gemini',
    name: 'Gemini 云端大脑',
    shortName: 'Gemini',
    role: '提需求、做决策、最终评审拍板',
    badge: '云端大脑 · 决策',
    url: null,
    colorVar: '--node-gemini',
    summary: '负责听懂需求、架构拍板与最终验收；只需挂载 1 个 Aura 入口就能调动整套本地团队。',
    highlights: [
      '顶层仅 1 个统一入口，稳稳保住对话缓存',
      '不被几十个零散工具定义撑爆上下文',
      '随时在网页端查看建议并做最终评审',
    ],
  },
  {
    id: 'aura',
    name: 'Aura 本地网关',
    shortName: 'Aura',
    role: '单入口沙箱、轻重分流与汇报压缩',
    badge: '本地网关 · 收口',
    url: 'https://github.com/XRSec/Aura',
    colorVar: '--node-aura',
    summary: '云端通往本机的唯一安全入口：小活直接交 Pi 秒改，大活派给 MBot，干完压缩整理后向 Gemini 提建议。',
    highlights: [
      '一次脚本并发完成搜索、改码、派单与核验',
      '严格目录沙箱，把海量终端日志压缩 4-12 倍',
      '结案时自动整理改动与建议，呈交云端评审',
    ],
  },
  {
    id: 'pi',
    name: 'Pi 本地引擎',
    shortName: 'Pi',
    role: '毫秒级检索、精准改码与语法检查',
    badge: '本地执行 · 秒改',
    url: null,
    colorVar: '--node-pi',
    summary: '本机高速代码引擎，负责快速查代码、修小问题与语言服务诊断，轻任务 2 秒内搞定。',
    highlights: [
      '毫秒级符号与文件定位，精准摸清改动边界',
      '按行锚点精准替换，不动无关代码',
      '改完立刻跑类型检查，零低级错误',
    ],
  },
  {
    id: 'mbot',
    name: 'MBot 后台编排',
    shortName: 'MBot',
    role: '多账号并行写代码、黑板记忆与验收',
    badge: '后台编排 · 多号',
    url: 'https://github.com/XRSec/multiagent-orchestration',
    colorVar: '--node-mbot',
    summary: '脱离网页常驻本机的多伙伴团队：高阶号拆任务，轻量号并行写代码，独立验收员跑通全仓测试。',
    highlights: [
      'Ultra 账号管架构，Pro / Pixel Pro 账号写代码',
      '网页关掉或服务重启，后台任务依然不中断',
      '黑板记录状态，独立只读验收员把关质量',
    ],
  },
  {
    id: 'castor',
    name: 'Castor 浏览器桥',
    shortName: 'Castor',
    role: '让本地代理反向请教网页版 Gemini',
    badge: '浏览器桥 · 回环',
    url: 'https://github.com/XRSec/Castor',
    colorVar: '--node-castor',
    summary: 'Chrome 扩展与本地桥接服务：当本地 MBot 拿不准方案时，自动通过网页 Gemini 求助并无损带回结论。',
    highlights: [
      '直接复用已登录的 Gemini 网页标签页，零反代',
      '自动放行受信任的本地 Aura 只读查码弹窗',
      '无损抓取 Markdown 裁决并异步唤醒 MBot',
    ],
  },
];

export const PHASES = [
  { id: 'fast', label: '① 极速单兵', tag: '2秒摸底秒改', startIndex: 0 },
  { id: 'swarm', label: '② 重工程编排', tag: '多号后台并行', startIndex: 3 },
  { id: 'loop', label: '③ 端云闭环', tag: '求助与等待评审', startIndex: 5 },
];

export const SCENARIOS = [
  {
    id: 'full-ecosystem-story',
    label: '全链路实战示例',
    tag: '8 步完整闭环',
    subtitle: '示例任务：「修个配置拼写错误，再给项目加上多账号隔离登录与全量测试」',
    summary: '同一条任务自动串起极速单兵、重工程多号编排与端云双向回环，最后由 Aura 整理成果与建议呈交 Gemini 等待评审。',
    highlights: { schemaCount: 1, brokerAlive: true, costSplit: '小活 2 秒直改 · 大活多号并行 · 结案等评审' },
    steps: [
      {
        id: 'st-1', index: 1, phaseId: 'fast', lane: 'gemini', from: 'gemini', to: 'aura',
        edgeLabel: '下发需求与摸底脚本',
        speaker: 'Gemini Chat',
        dialogue: '「用户要修个配置拼写错误，还要加多账号隔离登录。Aura，先用 1 条脚本帮我查清代码，小错直接改，大重构准备派后台团队！」',
        title: 'Gemini Chat 接单并经 Aura 单入口发起侦察',
        summary: '你在网页 Gemini 说完需求，Gemini 只调 1 个 Aura 统一脚本入口，把查代码与改小错打包发往本机。',
        durationMs: 160, accountBadge: '云端大脑 · Gemini Chat',
        tokenIn: 680, tokenOut: 210, rawBytes: 5400, compressedBytes: 980,
        payloadTab: {
          request: 'Gemini Chat 发出 1 次 Aura 脚本调用:\n1. 检索 auth 与 config 相关文件\n2. 若发现简单拼写错误，直接修复并跑语法校验\n3. 返回多账号改造涉及的模块清单，决定是否派给 MBot',
          runtime: '云端全程只挂载 1 个 Aura 工具定义，前缀缓存完整命中，不被几十个琐碎工具撑爆上下文。',
          compression: '把多轮零散探路合并为 980 B 一次发出，减少 81.8% 通信往返。',
        },
      },
      {
        id: 'st-2', index: 2, phaseId: 'fast', lane: 'aura', from: 'aura', to: 'pi',
        edgeLabel: '本地极速查码并秒修小错',
        speaker: 'Aura → Pi',
        dialogue: '「已确认路径在安全工作区内。Pi，1 秒内定位配置拼写错误直接修掉，同时把登录模块的 6 个关联文件摸出来。」',
        title: '【极速单兵】Aura 交由 Pi 2 秒内秒改小错并摸清边界',
        summary: 'Pi 在本地毫秒级检索定位，顺手把配置里的拼写错误直接改完并通过类型诊断，同时划清主重构涉及的 6 个文件。',
        durationMs: 820, accountBadge: 'Pi 本地引擎 · < 2s 秒改',
        tokenIn: 0, tokenOut: 0, rawBytes: 18400, compressedBytes: 1720,
        payloadTab: {
          request: 'Pi 本机执行记录:\n• 检索符号 (18ms) -> 命中 6 个文件\n• 精准替换拼写错误 (7ms) -> config.ts 已修复\n• 语言服务诊断 (690ms) -> 0 错误 0 警告',
          runtime: '轻任务绝不兴师动众：纯本机管道 1 秒内解决，零后台队列与冷启动开销。',
          compression: '18.4 KB 原始源码与诊断输出自动精简为 1.72 KB 文件边界清单。',
        },
      },
      {
        id: 'st-3', index: 3, phaseId: 'fast', lane: 'pi', from: 'pi', to: 'mbot',
        edgeLabel: '大活升级派单给 MBot',
        speaker: 'Aura + Pi → MBot',
        dialogue: '「小拼写已经修好了！但多账号隔离要改前后端 6 个文件和单测，直接派给本机常驻 MBot 群聊总控去后台并行干。」',
        title: '识别到跨模块重重构，一键移交 MBot 常驻后台',
        summary: 'Aura 拿到 Pi 摸出的清晰文件边界后，通过本地 MCP 直接派单给 MBot 总控（Ultra 账号固定目录），关掉网页也照常运行。',
        durationMs: 420, accountBadge: 'Ultra · Neon 总控接单',
        tokenIn: 960, tokenOut: 340, rawBytes: 15200, compressedBytes: 2460,
        payloadTab: {
          request: '派单给 MBot (lead-orchestrator):\n• 账号固定: Ultra · Neon + 专属隔离 --gemini-dir\n• 拆分子车道: [后端隔离车道] + [前端开关车道] + [独立验收]',
          runtime: '任务落进脱离式常驻 Broker，网页刷新、合盖休眠或主服务热重启都不会把子进程杀掉。',
          compression: '冻结接口契约后再派单，避免下游伙伴重复读全仓，省去 83.8% 冗余指令。',
        },
      },
      {
        id: 'st-4', index: 4, phaseId: 'swarm', lane: 'mbot', from: 'mbot', to: 'mbot',
        edgeLabel: '多账号并行写代码',
        speaker: 'MBot 多伙伴团队',
        dialogue: '「Ultra 总控已锁定接口契约，现在自动分配 2 个 Pro / Pixel Pro 的 Hydrogen 账号并行写前后端代码，互不冲突、不烧贵号额度！」',
        title: '【重工程编排】MBot 按账号矩阵并行拉起编码子代理',
        summary: 'MBot 按模型比例矩阵自动把高频编码分流给轻量账号池并行写代码，完工后把改动清单写入四层黑板。',
        durationMs: 4100, accountBadge: 'Pro / Pixel Pro · Hydrogen 并行',
        tokenIn: 3600, tokenOut: 1850, rawBytes: 92000, compressedBytes: 7900,
        payloadTab: {
          request: 'MBot 后台并行施工:\n• 工人 A (Pro · Hydrogen) -> 完成后端多账号隔离目录与路由\n• 工人 B (Pixel Pro · Hydrogen) -> 完成前端切换开关与状态栏\n• 黑板已登记结构化交付回执',
          runtime: '自动拆账：高阶额度只留给思考与总控，高频写代码全走轻量账号池。',
          compression: '92 KB 编码过程日志全留本地子会话，只向上提交 7.9 KB 差异摘要。',
        },
      },
      {
        id: 'st-5', index: 5, phaseId: 'swarm', lane: 'mbot', from: 'mbot', to: 'castor',
        edgeLabel: '拿不准边界，呼叫 Castor 求助',
        speaker: 'MBot → Castor',
        dialogue: '「写到 Token 并发刷新时发现有个竞态边界拿不准——Castor，帮我连一下网页版 Gemini，让云端大脑结合源码给个稳妥方案！」',
        title: '遇到棘手安全边界，MBot 经 Castor 反向求助云端',
        summary: '本地团队不盲猜高风险安全逻辑，直接调 Castor 向已登录的 Gemini 网页版发起外脑架构复核。',
        durationMs: 240, accountBadge: 'MBot → Castor 浏览器桥',
        tokenIn: 480, tokenOut: 170, rawBytes: 5800, compressedBytes: 1020,
        payloadTab: {
          request: 'MBot 呼叫 Castor:\n目标: 复用已登录的 Gemini 网页标签页\n问题: 两个子代理同时触发 OAuth 刷新，应该做文件锁还是内存单飞合并？',
          runtime: 'MBot 挂起异步回调后继续处理其他任务，零阻塞等待。',
          compression: '只传问题与路径指针（1.02 KB），不用把整段代码手工贴进网页。',
        },
      },
      {
        id: 'st-6', index: 6, phaseId: 'loop', lane: 'castor', from: 'castor', to: 'gemini',
        edgeLabel: '网页求助 + 自动查码拍板',
        speaker: 'Castor ⇄ Gemini 网页版',
        dialogue: '「已复用 Gemini 网页标签发问！Gemini 顺手借 Aura + Pi 查了一眼 auth.ts（Castor 已自动放行只读弹窗），拍板用“单飞合并 + 原子落盘”。」',
        title: '【端云闭环】Gemini 网页自动查完本地源码后给出裁决',
        summary: 'Castor 复用你的 Gemini 网页会话并自动放行受信任的 Aura 只读查码，Gemini 看完真实代码后输出清晰 Markdown 方案。',
        durationMs: 1950, accountBadge: 'Gemini 网页 · Castor 自动放行',
        tokenIn: 1380, tokenOut: 640, rawBytes: 24600, compressedBytes: 3100,
        payloadTab: {
          request: '双向闭环自动完成:\n1. Castor 自动发问并放行 Gemini 调用 Aura 只读查 auth.ts\n2. Gemini 给出裁决: 使用 per-account singleflight + 0o600 原子写入\n3. Castor 无损抓回纯 Markdown 结论',
          runtime: '零人工复制粘贴、零守在电脑前点确认，网页额度与本地代码库彻底打通。',
          compression: '24.6 KB 源码检索与网页 DOM 清洗为 3.1 KB 干净可执行裁决。',
        },
      },
      {
        id: 'st-7', index: 7, phaseId: 'loop', lane: 'castor', from: 'castor', to: 'mbot',
        edgeLabel: '唤醒落地 + 独立验收全绿',
        speaker: 'Castor → MBot 验收官',
        dialogue: '「裁决已送回 MBot！本地伙伴按方案补齐并发锁，独立只读验收官刚跑完 `npm run verify` 全仓测试全绿，0 报错、0 进程泄漏。」',
        title: 'Castor 唤醒 MBot 落地修复，独立验收官跑通全仓门禁',
        summary: 'MBot 被异步唤醒后自动补齐并发锁，再拉起禁止改代码的独立验收员实跑全仓构建与单测，确认全绿后沉淀进黑板。',
        durationMs: 2650, accountBadge: '独立只读验收门禁 · PASS',
        tokenIn: 840, tokenOut: 290, rawBytes: 72000, compressedBytes: 2600,
        payloadTab: {
          request: '独立验收结果:\n• 并发单飞锁 + 单测已补齐\n• 全仓构建与 889/889 单测全部通过 (EXIT 0)\n• 黑板已沉淀本次架构决策与验收凭据',
          runtime: '施工者绝不自判通过，必须由全新上下文的只读验收官拿出真实命令结果。',
          compression: '72 KB 完整构建测试终端日志，蒸馏为 2.6 KB 客观验收证明。',
        },
      },
      {
        id: 'st-8', index: 8, phaseId: 'loop', lane: 'aura', from: 'aura', to: 'gemini',
        edgeLabel: '提交建议 · 等待 Gemini 评审',
        speaker: 'Aura → Gemini Chat',
        dialogue: '「全部活已干完并验收全绿！我把改动清单、测试结果和 2 条后续优化建议压缩成精简报告发回给你，请 Gemini 最终评审并向用户汇报。」',
        title: 'Aura 汇总成果并向 Gemini 提出建议，等待最终评审',
        summary: 'Aura 将 230+ KB 的本地过程噪音压缩为 1.1 KB 评审报告，附改动文件、验收凭据与下一步建议交回 Gemini Chat 等待拍板。',
        durationMs: 260, accountBadge: 'Aura 汇报 · 等待云端评审',
        tokenIn: 420, tokenOut: 220, rawBytes: 14800, compressedBytes: 1120,
        payloadTab: {
          request: 'Aura 提交给 Gemini Chat 的评审单:\n• 已完成: 配置拼写秒修 + 多账号隔离登录前后端 + 并发单飞锁\n• 验收凭据: 全仓测试 889/889 PASS\n• Aura 建议: 1) 顺手补充失败指数退避  2) 确认无误后可执行 git push\n• 状态: 等待 Gemini 评审确认',
          runtime: '主对话始终干净清爽，云端只审核心结论与建议，真正做到「云端管方向、本地自动干完」。',
          compression: '整套 8 步闭环把 248 KB 本地原始日志压缩到 ~20 KB，省下 90%+ 上下文。',
        },
      },
    ],
  },
];

export const ECOSYSTEM_REPOS = [
  {
    name: 'Aura',
    repo: 'XRSec/Aura',
    url: 'https://github.com/XRSec/Aura',
    role: '云端到本机的单入口 MCP 网关',
    bullets: [
      '把几十个零散工具收口为 1 个脚本入口，牢牢保住云端缓存。',
      '内置安全目录沙箱，小活交 Pi 秒改，大活一键派给 MBot。',
      '自动将海量终端与测试输出压缩 4-12 倍后再呈交云端评审。',
    ],
    snippet: '1 个 Aura 入口 = 本地秒改 + 调度 MBot + 压缩汇报',
  },
  {
    name: 'MBot',
    repo: 'XRSec/multiagent-orchestration',
    url: 'https://github.com/XRSec/multiagent-orchestration',
    role: '本机常驻多智能体编排与黑板中枢',
    bullets: [
      '独立后台进程托管会话，关闭网页或重启服务任务照常跑完。',
      '支持按模型比例多账号分流：高阶号做架构，轻量号并行写代码。',
      '内置四层黑板、伴生蒸馏与独立只读验收官，确保交付质量。',
    ],
    snippet: '多伙伴隔离 + 多账号分流 + 脱离式后台保活',
  },
  {
    name: 'Castor',
    repo: 'XRSec/Castor',
    url: 'https://github.com/XRSec/Castor',
    role: '本机反向连接 Gemini 网页版的双向桥',
    bullets: [
      'Chrome 扩展直接复用已登录的 Gemini 网页标签页，零反代风险。',
      '自动放行受信任的链式 Aura 本地工具弹窗，全程无需人工点确认。',
      '无损回收云端 Markdown 结论并异步唤醒本地 Agent 继续执行。',
    ],
    snippet: '本地 MBot -> Castor -> Gemini 网页版 -> 异步回调',
  },
];

export const COMPARISON_ROWS = [
  {
    dimension: '上下文与缓存效率',
    traditional: '直接挂载 50+ 工具定义，每轮对话前缀极肥、极易选错工具且频繁击穿缓存。',
    stack: '云端只挂 1 个 Aura 统一入口，本地由 Pi 并发执行并压缩 4-12 倍后再回传。',
    delta: '仅 1 个入口 · 省 ~85% 噪音',
  },
  {
    dimension: '长任务稳定性',
    traditional: '网页超时、刷新或网络抖动就彻底断流，本地留下一堆改到一半的脏文件。',
    stack: 'MBot 独立常驻进程托管全部子任务，关掉网页或热重启也能无缝续跑。',
    delta: '脱离界面 · 永续不掉线',
  },
  {
    dimension: '多账号成本拆账',
    traditional: '查资料、写样板代码、跑测试全烧同一个最贵的旗舰模型额度，很快触顶。',
    stack: '高阶账号专心做架构与裁决，轻量账号池并行写代码与跑验收，各司其职。',
    delta: '按角色自动分流额度',
  },
  {
    dimension: '端云双向协同',
    traditional: '网页大模型和本地代码库互相隔离，需要人工来回复制代码和结论。',
    stack: 'Castor 把本地代理反向接回网页 Gemini，云端可自动读本地并把裁决送回落地。',
    delta: '零复制粘贴 · 全自动闭环',
  },
];
