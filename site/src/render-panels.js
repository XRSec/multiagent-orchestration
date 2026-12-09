/**
 * Purpose: Pure HTML panel renderers for Live Story Dialogue, Timeline, Inspector, Comparison, and Ecosystem.
 * Context: Browser ES module invoked by `site/src/app.js` with escaped dynamic payloads and plain Chinese labels.
 * Exports: escapeHtml, renderScenarioMeta, renderTimelinePanel, renderInspectorPanel, renderComparisonTable, renderEcosystemCards.
 * Prerequisites: `trace-engine.js` constants and `scenarios.js` data shape.
 */

const TAB_LABELS = {
  request: '这一步发了什么',
  runtime: '底层怎么跑的',
  compression: '省了多少上下文',
};

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderScenarioMeta(container, scenario, activeStep, filterNodeId, nodes, onClearFilter) {
  if (!container) return;
  const filteredNode = filterNodeId ? nodes.find((n) => n.id === filterNodeId) : null;
  const filterHtml = filteredNode
    ? `<span class="filter-pill">仅看节点: ${escapeHtml(filteredNode.name)} <button type="button" class="filter-clear" data-clear-filter="true" aria-label="清除节点过滤">×</button></span>`
    : `<span class="tag">${escapeHtml(scenario.highlights?.costSplit ?? '端云协同闭环')}</span>`;

  const storyLine = activeStep?.dialogue
    ? `<div class="live-story-banner"><span class="live-story-speaker">${escapeHtml(activeStep.speaker || activeStep.title)}</span><span class="live-story-text">${escapeHtml(activeStep.dialogue)}</span></div>`
    : '';

  container.innerHTML = `
    <div class="scenario-meta-top">
      <div><strong>${escapeHtml(scenario.subtitle)}</strong></div>
      <div>${filterHtml}</div>
    </div>
    ${storyLine}
  `;

  container.onclick = (e) => {
    if (e.target.closest('[data-clear-filter]')) onClearFilter();
  };
}

export function renderTimelinePanel(container, scenario, activeStep, filterNodeId, nodes, onSelectStep) {
  if (!container) return;
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const rows = scenario.steps
    .map((step, idx) => {
      const isActive = activeStep && step.id === activeStep.id;
      const matchesFilter =
        !filterNodeId || step.lane === filterNodeId || step.from === filterNodeId || step.to === filterNodeId;
      const laneNode = nodeMap.get(step.lane);
      const fromName = nodeMap.get(step.from)?.shortName ?? step.from;
      const toName = nodeMap.get(step.to)?.shortName ?? step.to;
      const laneColor = laneNode ? `var(${laneNode.colorVar})` : 'var(--accent)';
      const cls = ['timeline-step', isActive ? 'is-active' : '', !matchesFilter ? 'is-dimmed' : '']
        .filter(Boolean)
        .join(' ');

      return `
        <button type="button" class="${cls}" data-step-index="${idx}">
          <span class="step-idx" style="border-color: ${laneColor}; color: ${laneColor};">${step.index}</span>
          <span class="step-main">
            <span class="step-title">${escapeHtml(step.title)}</span>
            <span class="step-route">${escapeHtml(fromName)} → ${escapeHtml(toName)} · ${step.durationMs}ms</span>
          </span>
          <span class="step-proto">${escapeHtml(step.edgeLabel)}</span>
        </button>
      `;
    })
    .join('');

  container.innerHTML = `
    <h3 class="panel-title">
      <span>完整联动剧本（点击任意步骤定点查看）</span>
      <span class="tag">共 ${scenario.steps.length} 步</span>
    </h3>
    <div class="timeline-list">${rows}</div>
  `;

  container.onclick = (e) => {
    const row = e.target.closest('[data-step-index]');
    if (row) onSelectStep(Number(row.getAttribute('data-step-index')));
  };
}

function renderMetricsGrid(metrics) {
  const totalTokens = metrics.totalTokenIn + metrics.totalTokenOut;
  return `
    <div class="metrics-grid">
      <div class="metric-box">
        <div class="metric-label">累计负载压缩</div>
        <div class="metric-value">${metrics.compressionRatio} 倍（省 ${metrics.savedPercent}%）</div>
      </div>
      <div class="metric-box">
        <div class="metric-label">累计耗时 / 消耗</div>
        <div class="metric-value">${metrics.totalDurationMs}ms · ${totalTokens} tokens</div>
      </div>
      <div class="metric-box">
        <div class="metric-label">云端挂载工具数</div>
        <div class="metric-value">仅 ${metrics.topLevelSchemaCount} 个入口</div>
      </div>
    </div>
  `;
}

function renderInspectorSummary(activeStep) {
  const stepRatio =
    activeStep.compressedBytes > 0
      ? (activeStep.rawBytes / activeStep.compressedBytes).toFixed(1)
      : '1.0';
  return `
    <div class="inspector-card">
      <div class="kv-list">
        <div class="kv-row"><span class="kv-key">当前环节</span><span class="kv-val">第 ${activeStep.index} 步 · ${escapeHtml(activeStep.speaker || activeStep.title)}</span></div>
        <div class="kv-row"><span class="kv-key">执行角色</span><span class="kv-val">${escapeHtml(activeStep.accountBadge)}</span></div>
        <div class="kv-row"><span class="kv-key">单步压缩</span><span class="kv-val">${activeStep.rawBytes} B → ${activeStep.compressedBytes} B（压缩 ${stepRatio} 倍）</span></div>
      </div>
      <p style="margin:10px 0 0;color:var(--ink-secondary);">${escapeHtml(activeStep.summary)}</p>
    </div>
  `;
}

export function renderInspectorPanel(container, state, activeStep, metrics, onSelectTab) {
  if (!container || !activeStep) return;
  const tabsHtml = Object.entries(TAB_LABELS)
    .map(([key, label]) => {
      const cls = state.activeTab === key ? 'inspector-tab-btn is-active' : 'inspector-tab-btn';
      return `<button type="button" class="${cls}" data-tab-id="${key}">${label}</button>`;
    })
    .join('');

  const payloadText = activeStep.payloadTab?.[state.activeTab] ?? '';
  container.innerHTML = `
    ${renderMetricsGrid(metrics)}
    <div class="inspector-tabs" role="tablist">${tabsHtml}</div>
    ${renderInspectorSummary(activeStep)}
    <div class="snippet-box">
      <button type="button" class="copy-btn" data-copy="${escapeHtml(payloadText)}">复制</button>
      <pre><code>${escapeHtml(payloadText)}</code></pre>
    </div>
  `;

  container.onclick = (e) => {
    const tabBtn = e.target.closest('[data-tab-id]');
    if (tabBtn) onSelectTab(tabBtn.getAttribute('data-tab-id'));
  };
}

export function renderComparisonTable(container, rows) {
  if (!container) return;
  const body = rows
    .map(
      (row) => `
      <tr>
        <td><strong>${escapeHtml(row.dimension)}</strong></td>
        <td>${escapeHtml(row.traditional)}</td>
        <td class="comparison-col-stack">${escapeHtml(row.stack)}</td>
        <td><span class="tag tag-accent">${escapeHtml(row.delta)}</span></td>
      </tr>
    `,
    )
    .join('');

  container.innerHTML = `
    <table class="comparison-table">
      <thead>
        <tr>
          <th>对比维度</th>
          <th>传统直接挂 50+ 工具</th>
          <th>Gemini + Aura + Pi + MBot + Castor</th>
          <th>实际收益</th>
        </tr>
      </thead>
      <tbody>${body}</tbody>
    </table>
  `;
}

export function renderEcosystemCards(container, repos) {
  if (!container) return;
  container.innerHTML = repos
    .map((item) => {
      const bullets = item.bullets.map((b) => `<li>${escapeHtml(b)}</li>`).join('');
      return `
        <article class="card">
          <div class="card-header">
            <h3 class="card-title">${escapeHtml(item.name)}</h3>
            <a class="tag tag-accent" href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.repo)} ↗</a>
          </div>
          <div style="font-size:0.86rem;color:var(--ink-muted);font-weight:600;">${escapeHtml(item.role)}</div>
          <ul class="card-bullets">${bullets}</ul>
          <div class="snippet-box">
            <button type="button" class="copy-btn" data-copy="${escapeHtml(item.snippet)}">复制</button>
            <pre>${escapeHtml(item.snippet)}</pre>
          </div>
        </article>
      `;
    })
    .join('');
}
