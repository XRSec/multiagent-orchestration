---
name: gemini-research-exporter
description: 解析 Gemini（含 Deep Research / 联网搜索调研）长篇调研数据，保留完整引用出处与悬浮卡片，格式化导出为单文件自包含 HTML 与对齐 Markdown 文档
---

# Gemini 深度调研数据解析与精美文档导出 Skill (Gemini Research Exporter)

当用户需要整理、解析或导出 Gemini 联网搜索调研或 Deep Research 长篇成果时，使用本技能。

## 🎯 核心能力与特性
1. **多格式输入自动识别**：
   - Gemini API 原生 JSON（包含 `candidates[].groundingMetadata` 结构与 `groundingChunks` 来源）；
   - Gemini 导出的长篇 Markdown 或纯文本（自动提取 `[1]`, `[2]` 引用角标与文末 `Sources` 区域）；
   - 自定义调研结构化 JSON。
2. **保真引用对齐与交互（Citations & Sources）**：
   - 提取所有引用的网页标题、域名、原始 URL 及摘要说明；
   - 渲染 Gemini 原生风格的高清引用徽章角标；
   - 鼠标悬浮角标即时弹出 Hover 卡片预览来源与域名；
   - 双向对齐跳转（正文角标点击平滑滚动至文末出处，文末出处可反向回溯）。
3. **自包含单文件 HTML (Single-file HTML)**：
   - 零外部 CDN 依赖，内联全部 CSS、SVG 图标与交互逻辑；
   - 内置优雅的深色 / 浅色主题一键切换；
   - 自动生成侧边目录大纲树（TOC），支持滚动监听与实时高亮；
   - 自适应移动端与桌面端屏幕；
   - 支持一键打印与导出为精美 PDF 布局。
4. **标准 Markdown 导出**：
   - 同步输出整洁规范的 GFM Markdown 文件，文末附标准化 Sources 清单。

## 🛠️ CLI 命令行调用（唯一统一入口，默认仅导出 Markdown）
```bash
# 方式一：直接传入 Gemini 会话 URL（支持 /app/ 与 /devmode/，自动识别 Deep Research 报告或多轮对话记录），通过本机 ego-browser 提取并导出纯 Markdown 至 documents/DR-<YYYYMMDD>-<slug>.md
node .agents/skills/gemini-research-exporter/scripts/gemini-research-exporter.mjs "https://gemini.google.com/app/<session_id>" --slug=<topic-slug>

# 可选参数：复用已有 ego TaskSpace 或保留标签页
node .agents/skills/gemini-research-exporter/scripts/gemini-research-exporter.mjs "https://gemini.google.com/app/<session_id>" --slug=<topic-slug> --space-id=5 --keep-tab

# 方式二：离线转换本地 JSON / Markdown 文件
node .agents/skills/gemini-research-exporter/scripts/gemini-research-exporter.mjs <输入文件路径> --out=documents/

# 仅导出自包含单文件 HTML 并指定标题
node .agents/skills/gemini-research-exporter/scripts/gemini-research-exporter.mjs research.md --format=html --title="2026宏观深度调研报告"
```

## 📦 模块化编程调用
```javascript
import { GeminiResearchParser, GeminiHtmlRenderer } from './scripts/gemini-research-exporter.mjs';

// 1. 解析原始数据
const parsed = GeminiResearchParser.parse(rawResearchData);

// 2. 导出精美自包含 HTML
const html = GeminiHtmlRenderer.renderToHtml(parsed);

// 3. 导出规范对齐 Markdown
const md = GeminiHtmlRenderer.renderToMarkdown(parsed);
```

## ⚠️ 沙盒与路径注意事项
- 若当前工作目录无 `.agents/skills/`，请直接调用伙伴自身目录 `skills/gemini-research-exporter/scripts/gemini-research-exporter.mjs`（或共享目录软链接），执行时务必附带 `PATH="$HOME/.local/bin:$PATH"` 与 `BypassSandbox: true` 以确保本机 `ego-browser` 可用。
