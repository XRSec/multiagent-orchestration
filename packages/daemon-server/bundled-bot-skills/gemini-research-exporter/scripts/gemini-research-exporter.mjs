#!/usr/bin/env node
/**
 * Purpose: Gemini Deep Research and conversation parser & self-contained HTML/Markdown exporter.
 * Context: Gemini Research Exporter skill, supports zero-CDN responsive HTML with TOC and hover citations.
 * Usage: node gemini-research-exporter.mjs <input-file> [--out=<dir>] [--format=html|md|all] [--title=<title>]
 * Prerequisites: Node.js 18+
 */

import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ============================================================================
// 1. GeminiResearchParser
// ============================================================================
export class GeminiResearchParser {
  /**
   * Parse raw research text/markdown or JSON into a normalized structure
   * @param {string} raw
   * @param {object} [options]
   * @returns {{ title: string, metadata: object, sections: Array, citations: Array, contentMarkdown: string }}
   */
  static parse(raw, options = {}) {
    let rawStr = typeof raw === "string" ? raw.trim() : JSON.stringify(raw);

    // Try parsing as JSON first
    if (rawStr.startsWith("{") || rawStr.startsWith("[")) {
      try {
        const jsonData = JSON.parse(rawStr);
        return this.parseJson(jsonData, options);
      } catch (e) {
        // Fall back to markdown parsing
      }
    }

    return this.parseMarkdown(rawStr, options);
  }

  static parseJson(data, options = {}) {
    // Check if Gemini API candidate format
    const candidate = data.candidates?.[0];
    if (candidate) {
      const textParts = candidate.content?.parts?.map(p => p.text).filter(Boolean) || [];
      const content = textParts.join("\n\n");
      const title = options.title || data.title || "Gemini 深度研究报告";
      const grounding = candidate.groundingMetadata || {};
      const chunks = grounding.groundingChunks || [];
      const citations = chunks.map((c, i) => {
        const web = c.web || {};
        let domain = "";
        try {
          domain = new URL(web.uri).hostname;
        } catch (_) {
          domain = web.title || `来源 ${i + 1}`;
        }
        return {
          id: i + 1,
          index: i + 1,
          title: web.title || domain,
          domain: domain,
          url: web.uri || "#",
          snippet: ""
        };
      });

      return this.parseMarkdown(content, { ...options, title, initialCitations: citations });
    }

    // Custom JSON format
    const title = options.title || data.title || "深度研究报告";
    const content = data.content || data.markdown || data.text || "";
    const citations = (data.citations || data.sources || []).map((c, i) => ({
      id: c.id || i + 1,
      index: i + 1,
      title: c.title || c.domain || `来源 ${i + 1}`,
      domain: c.domain || (c.url ? new URL(c.url).hostname : ""),
      url: c.url || c.href || "#",
      snippet: c.snippet || ""
    }));

    return this.parseMarkdown(content, { ...options, title, initialCitations: citations });
  }

  static parseMarkdown(content, options = {}) {
    const lines = content.split("\n");
    let detectedTitle = options.title || "";
    const citations = options.initialCitations ? [...options.initialCitations] : [];
    const citationMap = new Map();

    // Populate initial citations
    citations.forEach(c => citationMap.set(c.url, c));

    // 1. Detect title
    let contentStartIdx = 0;
    for (let i = 0; i < Math.min(lines.length, 25); i++) {
      const line = lines[i].trim();
      if (!detectedTitle && line.startsWith("# ") && !line.startsWith("## ")) {
        detectedTitle = line.replace(/^#\s+/, "").trim();
        contentStartIdx = i + 1;
        break;
      }
    }
    if (!detectedTitle) {
      detectedTitle = "Gemini 深度研究报告";
    }

    // 2. Extract references / sources section at the end if present
    let mainLines = [];
    let isSourceSection = false;
    let sourceLines = [];

    const sourceHeadingPattern = /^#+\s+(?:📚\s*)?(?:参考文献|参考资料|引用源|引用来源|Sources|References)/i;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (sourceHeadingPattern.test(line.trim())) {
        isSourceSection = true;
        continue;
      }

      if (isSourceSection) {
        sourceLines.push(line);
      } else {
        mainLines.push(line);
      }
    }

    // Parse source lines
    // Examples:
    // 1. [**netnxt.com**｜macOS Admin Has No Secure Token? Here Is the Fix - NetNXT](https://netnxt.com/blog/...)
    // 1. [Title](url)
    // 1. https://...
    for (const sline of sourceLines) {
      const trimmed = sline.trim();
      if (!trimmed) continue;

      const linkMatch = trimmed.match(/^(\d+)[\.\)]\s+\[(.*?)\]\((https?:\/\/[^\s\)]+)\)/);
      if (linkMatch) {
        const idx = parseInt(linkMatch[1], 10);
        const rawText = linkMatch[2];
        const url = linkMatch[3];

        let domain = "";
        let title = rawText;

        // Check if format is [**domain**｜title] or [**domain**]
        const domainTitleMatch = rawText.match(/\*\*([^*]+)\*\*(?:[｜|](.+))?/);
        if (domainTitleMatch) {
          domain = domainTitleMatch[1].trim();
          title = (domainTitleMatch[2] || domainTitleMatch[1]).trim();
        } else {
          try {
            domain = new URL(url).hostname;
          } catch (_) {}
        }

        const citationObj = {
          id: idx,
          index: idx,
          title: title || domain,
          domain: domain || (url ? new URL(url).hostname : ""),
          url: url,
          snippet: ""
        };

        citationMap.set(url, citationObj);
        const existingIdx = citations.findIndex(c => c.id === idx || c.url === url);
        if (existingIdx >= 0) {
          citations[existingIdx] = citationObj;
        } else {
          citations.push(citationObj);
        }
        continue;
      }

      const bareUrlMatch = trimmed.match(/^(\d+)[\.\)]\s+(https?:\/\/[^\s]+)/);
      if (bareUrlMatch) {
        const idx = parseInt(bareUrlMatch[1], 10);
        const url = bareUrlMatch[2];
        let domain = "";
        try { domain = new URL(url).hostname; } catch (_) {}
        const citationObj = {
          id: idx,
          index: idx,
          title: domain || url,
          domain: domain,
          url: url,
          snippet: ""
        };
        citationMap.set(url, citationObj);
        citations.push(citationObj);
      }
    }

    // Ensure citations are sorted by index
    citations.sort((a, b) => a.index - b.index);

    // 3. Build sections outline
    const sections = [];
    let currentSection = null;
    const bodyText = mainLines.join("\n").trim();

    mainLines.forEach((line, idx) => {
      const headerMatch = line.match(/^(#{1,6})\s+(.+)$/);
      if (headerMatch) {
        const level = headerMatch[1].length;
        const text = headerMatch[2].trim();
        const id = "sec-" + text.toLowerCase().replace(/[^\w\u4e00-\u9fa5]+/g, "-").replace(/^-+|-+$/g, "");
        const sec = {
          level,
          title: text,
          id: id || `sec-${idx}`,
          line: idx
        };
        sections.push(sec);
      }
    });

    return {
      title: detectedTitle,
      metadata: {
        exportedAt: new Date().toISOString(),
        sectionsCount: sections.length,
        citationsCount: citations.length,
        wordCount: bodyText.length
      },
      sections,
      citations,
      contentMarkdown: bodyText
    };
  }
}

// ============================================================================
// 2. GeminiHtmlRenderer
// ============================================================================
export class GeminiHtmlRenderer {
  /**
   * Render parsed research data into a standalone, single-file HTML document
   * @param {object} parsed
   * @returns {string} HTML string
   */
  static renderToHtml(parsed) {
    const { title, metadata, sections, citations, contentMarkdown } = parsed;

    // Convert Markdown to clean HTML with citation tags
    const htmlBody = this.markdownToHtml(contentMarkdown, citations);

    // Generate TOC
    const tocHtml = sections.map(sec => {
      const indentClass = `toc-level-${sec.level}`;
      return `<a href="#${sec.id}" class="toc-item ${indentClass}" data-target="${sec.id}">${this.escapeHtml(sec.title)}</a>`;
    }).join("\n");

    // Generate Citations List HTML
    const citationsHtml = citations.map(c => {
      return `
        <li id="cite-source-${c.index}" class="citation-card-item">
          <div class="citation-header">
            <span class="citation-badge">#${c.index}</span>
            <span class="citation-domain">${this.escapeHtml(c.domain)}</span>
            <a href="#cite-ref-${c.index}" class="citation-back-link" title="返回正文引用处">↩</a>
          </div>
          <div class="citation-body">
            <a href="${this.escapeHtml(c.url)}" target="_blank" rel="noopener noreferrer" class="citation-title-link">
              ${this.escapeHtml(c.title)}
            </a>
            ${c.snippet ? `<p class="citation-snippet">${this.escapeHtml(c.snippet)}</p>` : ""}
          </div>
          <div class="citation-url">
            <a href="${this.escapeHtml(c.url)}" target="_blank" rel="noopener noreferrer">${this.escapeHtml(c.url)}</a>
          </div>
        </li>
      `;
    }).join("\n");

    const citationsJson = JSON.stringify(citations).replace(/</g, "\\u003c");

    return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${this.escapeHtml(title)} - Gemini 深度研报</title>
  <style>
    :root {
      --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
      
      /* Dark Theme (Default) */
      --bg-primary: #0d1117;
      --bg-secondary: #161b22;
      --bg-tertiary: #21262d;
      --bg-hover: #30363d;
      --border-color: #30363d;
      --border-light: #21262d;
      --text-primary: #e6edf3;
      --text-secondary: #8b949e;
      --text-muted: #6e7681;
      --accent: #58a6ff;
      --accent-rgb: 88, 166, 255;
      --accent-subtle: rgba(88, 166, 255, 0.15);
      --badge-bg: #1f2937;
      --code-bg: #161b22;
      --card-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
      --toc-active-bg: rgba(88, 166, 255, 0.12);
    }

    [data-theme="light"] {
      --bg-primary: #ffffff;
      --bg-secondary: #f6f8fa;
      --bg-tertiary: #eaeef2;
      --bg-hover: #e1e4e8;
      --border-color: #d0d7de;
      --border-light: #eaeef2;
      --text-primary: #1f2328;
      --text-secondary: #57609a;
      --text-muted: #656d76;
      --accent: #0969da;
      --accent-rgb: 9, 105, 218;
      --accent-subtle: rgba(9, 105, 218, 0.1);
      --badge-bg: #eff2f5;
      --code-bg: #f6f8fa;
      --card-shadow: 0 8px 24px rgba(0, 0, 0, 0.08);
      --toc-active-bg: rgba(9, 105, 218, 0.08);
    }

    * { box-sizing: border-box; margin: 0; padding: 0; }
    html { scroll-behavior: smooth; }
    body {
      font-family: var(--font-sans);
      background-color: var(--bg-primary);
      color: var(--text-primary);
      line-height: 1.7;
      font-size: 15px;
      display: flex;
      min-height: 100vh;
    }

    /* Layout */
    .app-layout {
      display: flex;
      width: 100%;
      min-height: 100vh;
    }

    /* Sidebar TOC */
    .sidebar {
      width: 320px;
      min-width: 320px;
      height: 100vh;
      position: sticky;
      top: 0;
      background: var(--bg-secondary);
      border-right: 1px solid var(--border-color);
      display: flex;
      flex-direction: column;
      padding: 24px 16px;
      overflow-y: auto;
      z-index: 10;
    }

    .sidebar-header {
      padding-bottom: 16px;
      border-bottom: 1px solid var(--border-color);
      margin-bottom: 16px;
    }

    .sidebar-title {
      font-size: 13px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--text-secondary);
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .toc-list {
      display: flex;
      flex-direction: column;
      gap: 4px;
      flex: 1;
    }

    .toc-item {
      text-decoration: none;
      color: var(--text-secondary);
      font-size: 13px;
      padding: 6px 12px;
      border-radius: 6px;
      transition: all 0.15s ease;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      display: block;
    }

    .toc-item:hover {
      color: var(--text-primary);
      background: var(--bg-hover);
    }

    .toc-item.active {
      color: var(--accent);
      background: var(--toc-active-bg);
      font-weight: 600;
    }

    .toc-level-1 { padding-left: 10px; font-weight: 600; }
    .toc-level-2 { padding-left: 20px; }
    .toc-level-3 { padding-left: 32px; font-size: 12px; color: var(--text-muted); }
    .toc-level-4 { padding-left: 44px; font-size: 11px; color: var(--text-muted); }

    /* Main Content */
    .main-container {
      flex: 1;
      max-width: 980px;
      margin: 0 auto;
      padding: 48px 40px;
      overflow-x: hidden;
    }

    /* Top Bar & Actions */
    .top-bar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 32px;
      padding-bottom: 16px;
      border-bottom: 1px solid var(--border-light);
    }

    .badge-group {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      align-items: center;
    }

    .badge {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 4px 10px;
      font-size: 12px;
      border-radius: 20px;
      background: var(--badge-bg);
      color: var(--text-secondary);
      border: 1px solid var(--border-color);
      font-family: var(--font-mono);
    }

    .badge-accent {
      background: var(--accent-subtle);
      color: var(--accent);
      border-color: rgba(var(--accent-rgb), 0.3);
      font-weight: 600;
    }

    .action-group {
      display: flex;
      gap: 8px;
    }

    .btn {
      background: var(--bg-secondary);
      border: 1px solid var(--border-color);
      color: var(--text-primary);
      padding: 6px 14px;
      border-radius: 6px;
      font-size: 13px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: all 0.2s;
    }

    .btn:hover {
      background: var(--bg-hover);
      border-color: var(--text-secondary);
    }

    /* Header */
    .report-header {
      margin-bottom: 40px;
    }

    .report-title {
      font-size: 32px;
      font-weight: 800;
      letter-spacing: -0.02em;
      line-height: 1.3;
      margin-bottom: 16px;
      color: var(--text-primary);
    }

    .report-meta {
      font-size: 13px;
      color: var(--text-muted);
      display: flex;
      gap: 16px;
      flex-wrap: wrap;
    }

    /* Article Body Typography */
    .article-body {
      color: var(--text-primary);
      font-size: 15px;
      line-height: 1.8;
    }

    .article-body h1, .article-body h2, .article-body h3, .article-body h4 {
      color: var(--text-primary);
      font-weight: 700;
      margin-top: 36px;
      margin-bottom: 16px;
      line-height: 1.35;
      scroll-margin-top: 32px;
    }

    .article-body h1 { font-size: 26px; border-bottom: 1px solid var(--border-color); padding-bottom: 10px; }
    .article-body h2 { font-size: 22px; border-bottom: 1px solid var(--border-light); padding-bottom: 8px; }
    .article-body h3 { font-size: 18px; }
    .article-body h4 { font-size: 15px; }

    .article-body p {
      margin-bottom: 18px;
    }

    .article-body ul, .article-body ol {
      margin-bottom: 18px;
      padding-left: 24px;
    }

    .article-body li {
      margin-bottom: 6px;
    }

    .article-body blockquote {
      border-left: 4px solid var(--accent);
      background: var(--bg-secondary);
      padding: 14px 18px;
      margin: 20px 0;
      border-radius: 0 8px 8px 0;
      color: var(--text-secondary);
      font-size: 14px;
    }

    .article-body table {
      width: 100%;
      border-collapse: collapse;
      margin: 24px 0;
      background: var(--bg-secondary);
      border-radius: 8px;
      overflow: hidden;
      font-size: 14px;
    }

    .article-body th, .article-body td {
      padding: 10px 14px;
      border: 1px solid var(--border-color);
      text-align: left;
    }

    .article-body th {
      background: var(--bg-tertiary);
      font-weight: 600;
      color: var(--text-primary);
    }

    .article-body pre {
      background: var(--code-bg);
      border: 1px solid var(--border-color);
      border-radius: 8px;
      padding: 16px;
      overflow-x: auto;
      margin: 20px 0;
      font-family: var(--font-mono);
      font-size: 13px;
      line-height: 1.5;
    }

    .article-body code {
      font-family: var(--font-mono);
      background: var(--bg-secondary);
      border: 1px solid var(--border-light);
      padding: 2px 6px;
      border-radius: 4px;
      font-size: 13px;
    }

    .article-body pre code {
      background: none;
      border: none;
      padding: 0;
    }

    .article-body a {
      color: var(--accent);
      text-decoration: none;
    }

    .article-body a:hover {
      text-decoration: underline;
    }

    /* Citation Badges & Popups */
    .citation-ref {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 11px;
      font-weight: 700;
      line-height: 1;
      height: 16px;
      min-width: 16px;
      padding: 0 4px;
      margin: 0 2px;
      vertical-align: super;
      border-radius: 4px;
      background: var(--accent-subtle);
      color: var(--accent);
      border: 1px solid rgba(var(--accent-rgb), 0.3);
      cursor: pointer;
      text-decoration: none !important;
      position: relative;
      transition: all 0.15s ease;
    }

    .citation-ref:hover {
      background: var(--accent);
      color: #ffffff;
      box-shadow: 0 2px 8px rgba(var(--accent-rgb), 0.4);
    }

    /* Tooltip Card */
    .citation-tooltip {
      position: absolute;
      bottom: calc(100% + 8px);
      left: 50%;
      transform: translateX(-50%);
      width: 280px;
      background: var(--bg-secondary);
      border: 1px solid var(--border-color);
      border-radius: 8px;
      padding: 12px;
      box-shadow: var(--card-shadow);
      z-index: 100;
      pointer-events: none;
      opacity: 0;
      transition: opacity 0.2s ease, transform 0.2s ease;
      font-size: 12px;
      line-height: 1.4;
      text-align: left;
      font-family: var(--font-sans);
    }

    .citation-ref:hover .citation-tooltip {
      opacity: 1;
      transform: translateX(-50%) translateY(-2px);
      pointer-events: auto;
    }

    .citation-tooltip-domain {
      font-weight: 700;
      color: var(--accent);
      margin-bottom: 4px;
      display: flex;
      align-items: center;
      gap: 6px;
    }

    .citation-tooltip-title {
      font-weight: 600;
      color: var(--text-primary);
      margin-bottom: 6px;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }

    .citation-tooltip-url {
      color: var(--text-muted);
      font-size: 11px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    /* References Section */
    .references-section {
      margin-top: 60px;
      padding-top: 32px;
      border-top: 2px dashed var(--border-color);
    }

    .references-title {
      font-size: 22px;
      font-weight: 700;
      margin-bottom: 24px;
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .citation-card-list {
      list-style: none;
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(400px, 1fr));
      gap: 16px;
    }

    .citation-card-item {
      background: var(--bg-secondary);
      border: 1px solid var(--border-color);
      border-radius: 8px;
      padding: 16px;
      transition: border-color 0.2s;
    }

    .citation-card-item:hover {
      border-color: var(--accent);
    }

    .citation-header {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-bottom: 8px;
    }

    .citation-badge {
      background: var(--accent-subtle);
      color: var(--accent);
      font-size: 11px;
      font-weight: 700;
      padding: 2px 6px;
      border-radius: 4px;
      font-family: var(--font-mono);
    }

    .citation-domain {
      font-size: 12px;
      font-weight: 600;
      color: var(--text-secondary);
    }

    .citation-back-link {
      margin-left: auto;
      font-size: 14px;
      color: var(--text-muted);
      text-decoration: none;
      padding: 2px 6px;
      border-radius: 4px;
    }

    .citation-back-link:hover {
      color: var(--accent);
      background: var(--bg-hover);
    }

    .citation-title-link {
      font-size: 14px;
      font-weight: 600;
      color: var(--text-primary);
      text-decoration: none;
      display: block;
      margin-bottom: 6px;
      line-height: 1.4;
    }

    .citation-title-link:hover {
      color: var(--accent);
      text-decoration: underline;
    }

    .citation-snippet {
      font-size: 12px;
      color: var(--text-secondary);
      margin-bottom: 8px;
    }

    .citation-url a {
      font-size: 11px;
      color: var(--text-muted);
      word-break: break-all;
    }

    /* Print styling */
    @media print {
      .sidebar, .top-bar, .action-group, .citation-tooltip, .citation-back-link { display: none !important; }
      body { background: #fff !important; color: #000 !important; }
      .main-container { max-width: 100% !important; padding: 0 !important; }
      .article-body pre, .article-body table { border-color: #ddd !important; background: #fafafa !important; }
      .citation-card-list { grid-template-columns: 1fr; }
    }

    /* Mobile */
    @media (max-width: 900px) {
      .sidebar { display: none; }
      .main-container { padding: 24px 16px; }
      .citation-card-list { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
  <div class="app-layout">
    <!-- TOC Sidebar -->
    <aside class="sidebar">
      <div class="sidebar-header">
        <div class="sidebar-title">
          <span>📑 研报目录索引</span>
        </div>
      </div>
      <nav class="toc-list">
        ${tocHtml}
        <a href="#section-references" class="toc-item toc-level-1">📚 参考文献与出处 (${citations.length})</a>
      </nav>
    </aside>

    <!-- Main Content Area -->
    <main class="main-container">
      <div class="top-bar">
        <div class="badge-group">
          <span class="badge badge-accent">⚡ Gemini Deep Research</span>
          <span class="badge">📖 字数: ${metadata.wordCount}</span>
          <span class="badge">🔗 引用出处: ${citations.length} 篇</span>
          <span class="badge">⏱️ ${metadata.exportedAt.slice(0, 10)}</span>
        </div>
        <div class="action-group">
          <button class="btn" id="theme-toggle" title="切换深色/浅色模式">🌓 主题</button>
          <button class="btn" onclick="window.print()" title="打印或保存为 PDF">🖨️ 打印/PDF</button>
        </div>
      </div>

      <header class="report-header">
        <h1 class="report-title">${this.escapeHtml(title)}</h1>
        <div class="report-meta">
          <span>来源: Google Gemini 深度研究 (Deep Research)</span>
          <span>•</span>
          <span>生成环境: Paseo + Antigravity ACP 架构团队</span>
        </div>
      </header>

      <article class="article-body">
        ${htmlBody}
      </article>

      ${citations.length > 0 ? `
      <section id="section-references" class="references-section">
        <h2 class="references-title">📚 参考文献与数据出处 (${citations.length})</h2>
        <ul class="citation-card-list">
          ${citationsHtml}
        </ul>
      </section>
      ` : ""}
    </main>
  </div>

  <script>
    // Theme Toggle
    const themeBtn = document.getElementById('theme-toggle');
    const htmlEl = document.documentElement;
    themeBtn?.addEventListener('click', () => {
      const current = htmlEl.getAttribute('data-theme') || 'dark';
      const next = current === 'dark' ? 'light' : 'dark';
      htmlEl.setAttribute('data-theme', next);
      localStorage.setItem('gemini-theme', next);
    });

    if (localStorage.getItem('gemini-theme')) {
      htmlEl.setAttribute('data-theme', localStorage.getItem('gemini-theme'));
    }

    // Scrollspy for TOC
    const tocItems = document.querySelectorAll('.toc-item[data-target]');
    const headings = Array.from(tocItems).map(item => {
      const id = item.getAttribute('data-target');
      return document.getElementById(id);
    }).filter(Boolean);

    window.addEventListener('scroll', () => {
      const scrollPos = window.scrollY + 100;
      let currentActiveId = null;

      for (let i = 0; i < headings.length; i++) {
        if (headings[i].offsetTop <= scrollPos) {
          currentActiveId = headings[i].id;
        } else {
          break;
        }
      }

      tocItems.forEach(item => {
        if (item.getAttribute('data-target') === currentActiveId) {
          item.classList.add('active');
        } else {
          item.classList.remove('active');
        }
      });
    }, { passive: true });
  </script>
</body>
</html>`;
  }

  static renderToMarkdown(parsed) {
    const { title, metadata, citations, contentMarkdown } = parsed;
    let md = `# ${title}\n\n`;
    md += `> 导出自 Google Gemini 深度研究 (Deep Research)\n`;
    md += `> 导出时间: ${metadata.exportedAt ? metadata.exportedAt.replace("T", " ").slice(0, 19) : new Date().toISOString().slice(0, 19)}\n`;
    md += `> 调研指标: ${metadata.wordCount || 0} 字符 | ${citations.length} 篇参考出处\n\n`;
    md += `---\n\n`;
    md += contentMarkdown.trim();

    if (citations.length > 0) {
      md += "\n\n---\n\n## 📚 参考文献与引用源\n\n";
      citations.forEach(c => {
        if (c.domain && c.title && c.title !== c.domain) {
          md += `${c.index}. [**${c.domain}**｜${c.title}](${c.url})\n`;
        } else if (c.domain) {
          md += `${c.index}. [**${c.domain}**](${c.url})\n`;
        } else {
          md += `${c.index}. [${c.url}](${c.url})\n`;
        }
      });
    }

    return md + "\n";
  }

  static markdownToHtml(md, citations = []) {
    const citationMap = new Map();
    citations.forEach(c => citationMap.set(c.index, c));

    // Process blocks
    const lines = md.split("\n");
    let html = "";
    let inPre = false;
    let preLang = "";
    let preLines = [];
    let inTable = false;
    let tableLines = [];
    let inList = false;
    let listTag = "";

    function closeBlocks() {
      let out = "";
      if (inTable) {
        out += renderTable(tableLines);
        inTable = false;
        tableLines = [];
      }
      if (inList) {
        out += `</${listTag}>\n`;
        inList = false;
        listTag = "";
      }
      return out;
    }

    function renderTable(rows) {
      if (rows.length === 0) return "";
      let t = '<div style="overflow-x:auto;"><table>\n';
      let isHeader = true;
      rows.forEach((r, idx) => {
        if (r.trim().match(/^\|?[\s\-:|]+\|?$/)) {
          isHeader = false;
          return;
        }
        const cells = r.split("|").slice(1, -1).map(c => c.trim());
        if (isHeader) {
          t += "<thead><tr>" + cells.map(c => `<th>${c}</th>`).join("") + "</tr></thead><tbody>\n";
        } else {
          t += "<tr>" + cells.map(c => `<td>${c}</td>`).join("") + "</tr>\n";
        }
      });
      t += "</tbody></table></div>\n";
      return t;
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      // Code blocks
      if (line.trim().startsWith("```")) {
        if (!inPre) {
          html += closeBlocks();
          inPre = true;
          preLang = line.trim().slice(3).trim();
          preLines = [];
        } else {
          inPre = false;
          html += `<pre><code class="language-${preLang}">${GeminiHtmlRenderer.escapeHtml(preLines.join("\n"))}</code></pre>\n`;
          preLines = [];
        }
        continue;
      }

      if (inPre) {
        preLines.push(line);
        continue;
      }

      // Tables
      if (line.trim().startsWith("|") && line.trim().endsWith("|")) {
        html += inList ? closeBlocks() : "";
        inTable = true;
        tableLines.push(line);
        continue;
      } else if (inTable) {
        html += closeBlocks();
      }

      // Headings
      const hMatch = line.match(/^(#{1,6})\s+(.+)$/);
      if (hMatch) {
        html += closeBlocks();
        const level = hMatch[1].length;
        const text = hMatch[2].trim();
        const id = "sec-" + text.toLowerCase().replace(/[^\w\u4e00-\u9fa5]+/g, "-").replace(/^-+|-+$/g, "");
        html += `<h${level} id="${id}">${GeminiHtmlRenderer.inlineFormatting(text, citationMap)}</h${level}>\n`;
        continue;
      }

      // Lists
      const ulMatch = line.match(/^[\*\-]\s+(.+)$/);
      const olMatch = line.match(/^(\d+)[\.\)]\s+(.+)$/);
      if (ulMatch || olMatch) {
        if (inTable) html += closeBlocks();
        const tag = ulMatch ? "ul" : "ol";
        const content = ulMatch ? ulMatch[1] : olMatch[2];
        if (!inList || listTag !== tag) {
          html += closeBlocks();
          inList = true;
          listTag = tag;
          html += `<${listTag}>\n`;
        }
        html += `<li>${GeminiHtmlRenderer.inlineFormatting(content, citationMap)}</li>\n`;
        continue;
      } else if (inList) {
        html += closeBlocks();
      }

      // Blockquotes
      if (line.trim().startsWith(">")) {
        html += closeBlocks();
        const bqText = line.replace(/^>\s*/, "");
        html += `<blockquote><p>${GeminiHtmlRenderer.inlineFormatting(bqText, citationMap)}</p></blockquote>\n`;
        continue;
      }

      // Empty line
      if (!line.trim()) {
        html += closeBlocks();
        continue;
      }

      // Paragraph
      html += closeBlocks();
      html += `<p>${GeminiHtmlRenderer.inlineFormatting(line.trim(), citationMap)}</p>\n`;
    }

    html += closeBlocks();
    return html;
  }

  static inlineFormatting(text, citationMap = new Map()) {
    let s = this.escapeHtml(text);

    // Citations tags like [^1] or [1]
    s = s.replace(/\[\^?(\d+)\]/g, (match, idxStr) => {
      const idx = parseInt(idxStr, 10);
      const cite = citationMap.get(idx);
      if (cite) {
        const domain = this.escapeHtml(cite.domain || "来源");
        const title = this.escapeHtml(cite.title || cite.url);
        const url = this.escapeHtml(cite.url || "#");
        return `<a id="cite-ref-${idx}" href="#cite-source-${idx}" class="citation-ref" title="${domain}: ${title}">
          ${idx}
          <div class="citation-tooltip">
            <div class="citation-tooltip-domain">🌐 ${domain}</div>
            <div class="citation-tooltip-title">${title}</div>
            <div class="citation-tooltip-url">${url}</div>
          </div>
        </a>`;
      }
      return `<span class="citation-ref">${idx}</span>`;
    });

    // Bold
    s = s.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
    // Italic
    s = s.replace(/\*(.+?)\*/g, "<em>$1</em>");
    // Inline code
    s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
    // Links [text](url)
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s\)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');

    return s;
  }

  static escapeHtml(str) {
    if (!str) return "";
    return str
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }
}

// ============================================================================
// 3. CLI Runner
// ============================================================================
function todayStamp() {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
}

function runEgoScript(scriptSource) {
  return new Promise((resolve, reject) => {
    const child = spawn("ego-browser", ["nodejs"], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`ego-browser exited with code ${code}: ${stderr || stdout}`));
      } else {
        resolve({ stdout, stderr });
      }
    });
    child.stdin.write(scriptSource);
    child.stdin.end();
  });
}

async function extractFromEgoUrl(targetUrl, { spaceId = null, keepTab = false } = {}) {
  const tmpDir = path.resolve(process.cwd(), "tmp");
  await fs.mkdir(tmpDir, { recursive: true });
  const idMatch = targetUrl.match(/(?:\/app|\/devmode)\/([a-zA-Z0-9_-]+)/);
  const sessionKey = idMatch ? idMatch[1] : String(Date.now());
  const tmpJsonPath = path.join(tmpDir, `ego-raw-${sessionKey}.json`);

  const egoScript = `
const fs = await import("node:fs/promises");
const SPACE_ID = ${JSON.stringify(spaceId)};
const TARGET_URL = ${JSON.stringify(targetUrl)};
const OUT_JSON = ${JSON.stringify(tmpJsonPath)};
const KEEP_TAB = ${JSON.stringify(keepTab)};

const entry = SPACE_ID === null
  ? undefined
  : (await listTaskSpaces()).find((s) => s.id === SPACE_ID);

const task = !entry
  ? await taskSpace("extract gemini " + ${JSON.stringify(sessionKey)})
  : entry.ownership === "user"
    ? await claimTaskSpace(SPACE_ID)
    : entry.ownership === "agentDelegatedToUser"
      ? await takeOverTaskSpace(SPACE_ID)
      : await taskSpace(SPACE_ID);

const pages = await task.pages();
let page = null;
for (const p of pages) {
  if ((await p.url()).includes(${JSON.stringify(sessionKey)})) {
    page = p;
    break;
  }
}
let createdNew = false;
if (!page) {
  if (SPACE_ID === null && pages.length > 0) {
    page = pages[0];
  } else {
    page = await task.newPage();
    createdNew = true;
  }
  await page.goto(TARGET_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
}

await page.waitForSelector("model-response, message-content", { timeout: 20000 });
await page.waitForTimeout(2000);
// Deep Research immersive-panel renders asynchronously after model-response
try {
  await page.waitForSelector("immersive-panel .markdown-main-panel", { timeout: 12000 });
  await page.waitForTimeout(1000);
} catch {
  // Not a Deep Research immersive-panel session; fall back to regular conversation turns
}

const extracted = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const panel = document.querySelector("immersive-panel");
  const mdRoot = panel?.querySelector(".markdown-main-panel");

  function inlineToMd(node) {
    if (!node) return "";
    if (node.nodeType === Node.TEXT_NODE) return node.textContent;
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const tag = node.tagName;
    if (tag === "SOURCES-CAROUSEL-INLINE" || tag === "BUTTON" || tag === "MAT-ICON") return "";
    if (node.classList?.contains("sources-carousel-source")) return "";
    if (node.classList?.contains("math-inline") || tag === "MATH-INLINE") {
      const tex = node.getAttribute("data-math") || node.querySelector('annotation[encoding="application/x-tex"]')?.textContent || "";
      return tex.trim() ? "$" + tex.trim() + "$" : "";
    }
    if (node.classList?.contains("math-block") || tag === "MATH-BLOCK") {
      const tex = node.getAttribute("data-math") || node.querySelector('annotation[encoding="application/x-tex"]')?.textContent || "";
      return tex.trim() ? "\\n\\n$$\\n" + tex.trim() + "\\n$$\\n\\n" : "";
    }
    if (tag === "SOURCE-FOOTNOTE") {
      const sup = node.querySelector("sup[data-turn-source-index]");
      return sup ? "[" + sup.getAttribute("data-turn-source-index") + "]" : "";
    }
    if (tag === "BR") return "\\n";
    if (tag === "CODE") {
      if (node.closest("pre")) return node.textContent;
      const t = node.textContent;
      const bt = String.fromCharCode(96);
      return t.includes(bt) ? bt + bt + " " + t + " " + bt + bt : bt + t + bt;
    }
    if (tag === "STRONG" || tag === "B") {
      const inner = [...node.childNodes].map(inlineToMd).join("");
      return inner.trim() ? "**" + inner.trim() + "**" : inner;
    }
    if (tag === "EM" || tag === "I") {
      const inner = [...node.childNodes].map(inlineToMd).join("");
      return inner.trim() ? "*" + inner.trim() + "*" : inner;
    }
    if (tag === "A") {
      const href = node.getAttribute("href");
      const text = [...node.childNodes].map(inlineToMd).join("").trim();
      if (href && /^https?:\\/\\//.test(href)) return "[" + (text || href) + "](" + href + ")";
      return text;
    }
    return [...node.childNodes].map(inlineToMd).join("");
  }

  function blockToMd(node, listDepth = 0) {
    if (!node) return "";
    if (node.nodeType === Node.TEXT_NODE) {
      const t = node.textContent.trim();
      return t ? t + "\\n\\n" : "";
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const tag = node.tagName;
    if (tag === "SOURCES-CAROUSEL-INLINE" || node.classList?.contains("sources-carousel-source")) return "";
    if (node.classList?.contains("math-block") || tag === "MATH-BLOCK") {
      const tex = node.getAttribute("data-math") || node.querySelector('annotation[encoding="application/x-tex"]')?.textContent || "";
      return tex.trim() ? "$$\\n" + tex.trim() + "\\n$$\\n\\n" : "";
    }
    if (node.classList?.contains("math-inline") || tag === "MATH-INLINE") {
      const tex = node.getAttribute("data-math") || node.querySelector('annotation[encoding="application/x-tex"]')?.textContent || "";
      return tex.trim() ? "$" + tex.trim() + "$\\n\\n" : "";
    }

    if (/^H[1-6]$/.test(tag)) {
      const level = Number(tag[1]);
      const text = [...node.childNodes].map(inlineToMd).join("").replace(/\\s+/g, " ").trim();
      return text ? "#".repeat(level) + " " + text + "\\n\\n" : "";
    }
    if (tag === "P") {
      const text = [...node.childNodes].map(inlineToMd).join("").trim();
      return text ? text + "\\n\\n" : "";
    }
    if (tag === "HR") return "---\\n\\n";
    if (tag === "BLOCKQUOTE") {
      const inner = [...node.childNodes].map((n) => blockToMd(n, listDepth)).join("").trim();
      return inner.split("\\n").map((l) => "> " + l).join("\\n") + "\\n\\n";
    }
    if (tag === "CODE-BLOCK" || tag === "PRE") {
      const pre = tag === "PRE" ? node : node.querySelector("pre");
      const codeEl = (pre || node).querySelector("code") || pre || node;
      let lang = "";
      const m = (codeEl.className || "").match(/language-(\\S+)/);
      if (m) lang = m[1];
      if (!lang) {
        const langLabel = node.querySelector(".code-block-decoration span");
        const lt = langLabel?.innerText?.trim().toLowerCase() || "";
        if (lt && lt.length < 20 && !lt.includes("复制")) lang = lt;
      }
      const codeText = codeEl.textContent.replace(/\\n+$/, "");
      const fence = String.fromCharCode(96).repeat(3);
      return fence + lang + "\\n" + codeText + "\\n" + fence + "\\n\\n";
    }
    if (tag === "TABLE") {
      const rows = [...node.querySelectorAll("tr")];
      if (rows.length === 0) return "";
      const matrix = rows.map((tr) =>
        [...tr.querySelectorAll("th, td")].map((cell) =>
          [...cell.childNodes].map(inlineToMd).join("").replace(/\\n+/g, " ").replace(/\\|/g, "\\\\|").trim()
        )
      );
      const colCount = Math.max(...matrix.map((r) => r.length));
      const padRow = (r) => {
        const out = [...r];
        while (out.length < colCount) out.push("");
        return "| " + out.join(" | ") + " |";
      };
      const lines = [padRow(matrix[0]), "| " + Array(colCount).fill("---").join(" | ") + " |"];
      for (let i = 1; i < matrix.length; i++) lines.push(padRow(matrix[i]));
      return lines.join("\\n") + "\\n\\n";
    }
    if (tag === "UL" || tag === "OL") {
      const isOl = tag === "OL";
      let out = "";
      let idx = Number(node.getAttribute("start") || 1);
      for (const li of node.children) {
        if (li.tagName !== "LI") continue;
        const prefix = "  ".repeat(listDepth) + (isOl ? idx++ + ". " : "- ");
        let inlineBuf = "";
        let nestedBuf = "";
        for (const ch of li.childNodes) {
          if (ch.nodeType === Node.ELEMENT_NODE && (ch.tagName === "UL" || ch.tagName === "OL")) {
            nestedBuf += blockToMd(ch, listDepth + 1);
          } else if (ch.nodeType === Node.ELEMENT_NODE && (ch.tagName === "P" || ch.tagName === "DIV")) {
            const pText = [...ch.childNodes].map(inlineToMd).join("").trim();
            if (pText) inlineBuf += (inlineBuf ? " " : "") + pText;
          } else {
            inlineBuf += inlineToMd(ch);
          }
        }
        out += prefix + inlineBuf.trim() + "\\n";
        if (nestedBuf) out += nestedBuf;
      }
      return out + (listDepth === 0 ? "\\n" : "");
    }
    return [...node.childNodes].map((n) => blockToMd(n, listDepth)).join("");
  }

  if (mdRoot) {
    const citationMap = {};
    const walker = document.createTreeWalker(mdRoot, NodeFilter.SHOW_ELEMENT);
    let pendingIndices = [];
    const groups = [];
    let node;
    while ((node = walker.nextNode())) {
      if (node.tagName === "SOURCE-FOOTNOTE") {
        const sup = node.querySelector("sup[data-turn-source-index]");
        if (sup) {
          const idx = Number(sup.getAttribute("data-turn-source-index"));
          if (!pendingIndices.includes(idx)) pendingIndices.push(idx);
        }
      } else if (node.tagName === "SOURCES-CAROUSEL-INLINE") {
        if (pendingIndices.length > 0) {
          groups.push({ sci: node, indices: [...pendingIndices] });
          pendingIndices = [];
        }
      }
    }

    for (const g of groups) {
      if (g.indices.every((idx) => citationMap[idx])) continue;
      const btn = g.sci.querySelector("button[aria-controls='sources']");
      if (!btn) continue;
      if (btn.getAttribute("aria-expanded") !== "true") {
        btn.click();
        await sleep(70);
      }
      const openSources = [...panel.querySelectorAll(".sources-carousel-source:not(.hide)")];
      for (let k = 0; k < g.indices.length; k++) {
        const idx = g.indices[k];
        const srcEl = openSources[k];
        if (!srcEl || citationMap[idx]) continue;
        const a = srcEl.querySelector("a[href^='http']");
        const fileCard = srcEl.querySelector("file-card");
        if (a) {
          let domain = "";
          try { domain = new URL(a.href).hostname.replace(/^www\\./, ""); } catch {}
          const rawText = srcEl.innerText?.replace(/\\s+/g, " ").trim() || "";
          const title = rawText.replace(/\\s*https?:\\/\\/\\S+$/i, "").trim() || domain;
          citationMap[idx] = { id: idx, title, domain, url: a.href, snippet: "" };
        } else if (fileCard) {
          const fname = fileCard.innerText?.replace(/\\s+/g, " ").trim() || ("local-file-" + idx);
          citationMap[idx] = { id: idx, title: fname, domain: "attachment", url: "#file-" + encodeURIComponent(fname), snippet: "" };
        }
      }
    }

    const openBtn = mdRoot.querySelector("sources-carousel-inline button[aria-expanded='true']");
    if (openBtn) openBtn.click();

    let markdown = [...mdRoot.childNodes].map((n) => blockToMd(n, 0)).join("");
    markdown = markdown.replace(/\\n{3,}/g, "\\n\\n").trim();
    const citations = Object.values(citationMap).sort((a, b) => a.id - b.id);
    const titleEl = mdRoot.querySelector("h1");
    const title = titleEl ? titleEl.innerText.trim() : document.title.replace(/ - Google Gemini$/, "").trim();
    return { mode: "immersive-panel", title, url: location.href, markdown, citations };
  }

  const turns = [...document.querySelectorAll("user-query, model-response")];
  let turnIdx = 0;
  const parts = [];
  for (const el of turns) {
    if (el.tagName === "USER-QUERY") {
      turnIdx += 1;
      const qText = (el.querySelector(".query-text")?.innerText || el.innerText || "")
        .replace(/^(You said|你说)\\s*\\n+/i, "")
        .trim();
      if (qText) {
        parts.push("## Turn " + turnIdx + " · User\\n\\n" + qText);
      }
    } else if (el.tagName === "MODEL-RESPONSE") {
      const mdPanel = el.querySelector(".markdown-main-panel") || el.querySelector("message-content");
      if (mdPanel) {
        const respMd = [...mdPanel.childNodes].map((n) => blockToMd(n, 0)).join("").trim();
        if (respMd) {
          parts.push("### Gemini\\n\\n" + respMd);
        }
      }
    }
  }
  const markdown = parts.join("\\n\\n---\\n\\n").replace(/\\n{3,}/g, "\\n\\n").trim();
  const title = document.title.replace(/ - Google Gemini$/, "").trim();
  return { mode: "conversation", title, url: location.href, markdown, citations: [] };
});

await fs.writeFile(OUT_JSON, JSON.stringify(extracted, null, 2), "utf8");
if (!KEEP_TAB && createdNew) await page.close();
if (!KEEP_TAB && SPACE_ID === null) await task.finish({ keep: [] });
`;

  console.log(`🌐 [Gemini Research Exporter] 通过 ego-browser 提取: ${targetUrl}`);
  await runEgoScript(egoScript);
  const rawContent = await fs.readFile(tmpJsonPath, "utf-8");
  return { rawContent, sessionKey, tmpJsonPath };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes("-h") || args.includes("--help")) {
    console.log(`
Gemini Research Exporter CLI

用法:
  node gemini-research-exporter.mjs <输入文件或Gemini_URL> [选项]

选项:
  --out=<目录>       输出目录 (默认: documents/ 或输入文件同目录)
  --format=<格式>    导出格式: md | html | all (默认: md)
  --title=<标题>     覆盖报告标题
  --slug=<简写>      URL 模式下的文件简写 -> DR-<YYYYMMDD>-<slug>.{html,md}
  --space-id=<id>    复用已有的 ego-browser TaskSpace ID
  --keep-tab         提取后保留 ego-browser 标签页
  -h, --help         显示帮助

示例:
  node gemini-research-exporter.mjs "https://gemini.google.com/app/a377e8ae9e91f522" --slug=cindy-multi-agent
  node gemini-research-exporter.mjs report.md --out=documents/
  node gemini-research-exporter.mjs raw.json --format=html --title="架构调研报告"
`);
    process.exit(0);
  }

  let inputSource = "";
  let outDir = "";
  let format = "";
  let titleOverride = "";
  let slug = "";
  let spaceId = null;
  let keepTab = false;

  for (const arg of args) {
    if (arg.startsWith("--out=")) {
      outDir = arg.slice(6);
    } else if (arg.startsWith("--format=")) {
      format = arg.slice(9);
    } else if (arg.startsWith("--title=")) {
      titleOverride = arg.slice(8);
    } else if (arg.startsWith("--slug=")) {
      slug = arg.slice(7);
    } else if (arg.startsWith("--space-id=")) {
      spaceId = Number(arg.slice(11));
    } else if (arg === "--keep-tab") {
      keepTab = true;
    } else if (!arg.startsWith("-") && !inputSource) {
      inputSource = arg;
    }
  }

  if (!inputSource) {
    console.error("❌ 错误: 未指定输入文件路径或 Gemini URL！");
    process.exit(1);
  }

  const isUrl = /^https?:\/\/gemini\.google\.com\//i.test(inputSource);
  let rawContent = "";
  let rawPath = "";
  let urlSessionKey = "";

  if (isUrl) {
    const res = await extractFromEgoUrl(inputSource, { spaceId, keepTab });
    rawContent = res.rawContent;
    urlSessionKey = res.sessionKey;
    rawPath = res.tmpJsonPath;
    if (!outDir) outDir = "documents";
    if (!format) format = "md";
  } else {
    rawPath = path.resolve(process.cwd(), inputSource);
    rawContent = await fs.readFile(rawPath, "utf-8");
    if (!format) format = "md";
  }

  console.log(`🔍 [Gemini Research Exporter] 正在解析: ${isUrl ? inputSource : rawPath}`);
  const parsed = GeminiResearchParser.parse(rawContent, { title: titleOverride });

  const resolvedOutDir = outDir ? path.resolve(process.cwd(), outDir) : path.dirname(rawPath);
  await fs.mkdir(resolvedOutDir, { recursive: true });

  let baseName;
  if (isUrl) {
    const safeSlug = (slug || urlSessionKey).replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
    baseName = `DR-${todayStamp()}-${safeSlug}`;
  } else {
    baseName = (titleOverride || parsed.title || path.basename(inputSource, path.extname(inputSource)))
      .replace(/[\\/:*?"<>|]/g, "_")
      .trim();
  }

  const results = [];

  // Export Markdown
  if (format === "all" || format === "md") {
    const mdOut = GeminiHtmlRenderer.renderToMarkdown(parsed);
    const mdPath = path.join(resolvedOutDir, `${baseName}.md`);
    await fs.writeFile(mdPath, mdOut, "utf-8");
    results.push({ type: "Markdown", path: mdPath, size: mdOut.length });
  }

  // Export HTML
  if (format === "all" || format === "html") {
    const htmlOut = GeminiHtmlRenderer.renderToHtml(parsed);
    const htmlPath = path.join(resolvedOutDir, `${baseName}.html`);
    await fs.writeFile(htmlPath, htmlOut, "utf-8");
    results.push({ type: "HTML", path: htmlPath, size: htmlOut.length });
  }

  console.log("\n🎉 [Gemini Research Exporter] 导出完成:");
  results.forEach(r => {
    console.log(`   - [${r.type}] ${r.path} (${Math.round(r.size / 1024)} KB)`);
  });
  console.log(`   - 参考文献条数: ${parsed.citations.length}`);
  console.log(`   - 章节数量: ${parsed.sections.length}`);
}

// Run if called directly (supports both relative and absolute paths)
const thisFile = fileURLToPath(import.meta.url);
const isDirectEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(thisFile);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(thisFile);
  }
})();
if (isDirectEntry) {
  main().catch(err => {
    console.error("❌ 导出失败:", err);
    process.exit(1);
  });
}
