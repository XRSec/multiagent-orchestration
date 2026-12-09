/**
 * Purpose: Animated 5-node SVG topology renderer with full-chain activation and collision-free label lanes.
 * Context: Nodes occupy strictly y=[112..186]; upper edge pills sit at y=30 and lower edge pills sit at y=250..292.
 * Exports: renderTopologySvg.
 * Prerequisites: None (pure DOM/SVG string renderer).
 */

const NODE_POSITIONS = {
  gemini: { x: 100, y: 149 },
  aura: { x: 310, y: 149 },
  pi: { x: 520, y: 149 },
  mbot: { x: 730, y: 149 },
  castor: { x: 940, y: 149 },
};

const NODE_W = 152;
const NODE_H = 74;
const NODE_TOP = 149 - NODE_H / 2;
const NODE_BOTTOM = 149 + NODE_H / 2;
const ORDER = ['gemini', 'aura', 'pi', 'mbot', 'castor'];

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function measurePillWidth(label) {
  let units = 0;
  for (const ch of String(label)) {
    units += ch.charCodeAt(0) > 255 ? 12.6 : 7.4;
  }
  return Math.min(280, Math.max(108, Math.round(units + 28)));
}

function buildEdgeGeometry(fromId, toId) {
  const a = NODE_POSITIONS[fromId] ?? NODE_POSITIONS.gemini;
  const b = NODE_POSITIONS[toId] ?? NODE_POSITIONS.aura;

  if (fromId === toId) {
    const cx = a.x;
    const d = `M ${cx - 28} ${NODE_TOP} C ${cx - 34} ${NODE_TOP - 48}, ${cx + 34} ${NODE_TOP - 48}, ${cx + 28} ${NODE_TOP}`;
    return { d, labelX: cx, labelY: 32 };
  }

  const idxA = ORDER.indexOf(fromId);
  const idxB = ORDER.indexOf(toId);
  const hopSpan = Math.abs(idxA - idxB);
  const midX = (a.x + b.x) / 2;

  if (hopSpan === 1) {
    if (idxB > idxA) {
      const startX = a.x + 28;
      const endX = b.x - 28;
      const d = `M ${startX} ${NODE_TOP} C ${startX + 18} 60, ${endX - 18} 60, ${endX} ${NODE_TOP}`;
      return { d, labelX: midX, labelY: 32 };
    }
    const startX = a.x - 28;
    const endX = b.x + 28;
    const d = `M ${startX} ${NODE_BOTTOM} C ${startX - 18} 236, ${endX + 18} 236, ${endX} ${NODE_BOTTOM}`;
    return { d, labelX: midX, labelY: 256 };
  }

  const arcDepth = 52 + hopSpan * 20;
  const ctrlY = NODE_BOTTOM + arcDepth;
  const d = `M ${a.x} ${NODE_BOTTOM} C ${a.x} ${ctrlY}, ${b.x} ${ctrlY}, ${b.x} ${NODE_BOTTOM}`;
  const labelY = Math.min(292, Math.round(NODE_BOTTOM + arcDepth * 0.72));
  return { d, labelX: midX, labelY };
}

function collectScenarioNodes(steps) {
  const active = new Set();
  for (const step of steps ?? []) {
    if (step?.from) active.add(step.from);
    if (step?.to) active.add(step.to);
  }
  return active;
}

function renderFullChainEdges(nodeMap, steps, activeStep) {
  const spinePairs = [
    ['gemini', 'aura'],
    ['aura', 'pi'],
    ['pi', 'mbot'],
    ['mbot', 'castor'],
  ];
  const usedPairs = new Set((steps ?? []).map((s) => `${s.from}->${s.to}`));

  const spineMarkup = spinePairs
    .map(([u, v], idx) => {
      const a = NODE_POSITIONS[u];
      const b = NODE_POSITIONS[v];
      const linePath = `M ${a.x + NODE_W / 2} ${a.y} L ${b.x - NODE_W / 2} ${b.y}`;
      const srcColor = `var(${nodeMap.get(u)?.colorVar ?? '--accent'})`;
      const isLit = usedPairs.has(`${u}->${v}`) || usedPairs.has(`${v}->${u}`);
      const dur = (2.1 + idx * 0.25).toFixed(2);
      return `
        <path d="${linePath}" fill="none" stroke="${srcColor}" stroke-width="${isLit ? 2.4 : 1.6}" opacity="${isLit ? 0.65 : 0.34}" class="topo-live-chain" />
        <circle r="${isLit ? 3.4 : 2.6}" fill="${srcColor}" opacity="${isLit ? 0.85 : 0.45}">
          <animateMotion dur="${dur}s" repeatCount="indefinite" path="${linePath}" />
        </circle>
      `;
    })
    .join('');

  const returnArc = buildEdgeGeometry('castor', 'gemini');
  const isReturnActive = activeStep && activeStep.from === 'castor' && activeStep.to === 'gemini';
  const showReturnCaption = !activeStep || Math.abs(ORDER.indexOf(activeStep.from) - ORDER.indexOf(activeStep.to)) <= 1;
  const caption = showReturnCaption
    ? `<text x="${returnArc.labelX}" y="${returnArc.labelY + 12}" text-anchor="middle" font-size="11.5" font-weight="600" fill="var(--ink-muted)">Castor ⇄ Gemini 端云双向闭环</text>`
    : '';
  const returnDot = isReturnActive
    ? ''
    : `<circle r="3.4" fill="var(--node-castor)" opacity="0.72"><animateMotion dur="3.4s" repeatCount="indefinite" path="${returnArc.d}" /></circle>`;

  return `${spineMarkup}
    <path d="${returnArc.d}" fill="none" stroke="var(--node-castor)" stroke-width="1.9" opacity="0.5" class="topo-live-chain" />
    ${returnDot}${caption}`;
}

function renderActiveEdge(activeStep, nodeMap) {
  if (!activeStep) return '';
  const { d, labelX, labelY } = buildEdgeGeometry(activeStep.from, activeStep.to);
  const srcNode = nodeMap.get(activeStep.from);
  const color = srcNode ? `var(${srcNode.colorVar})` : 'var(--accent)';
  const rawLabel = activeStep.edgeLabel || `${activeStep.from} → ${activeStep.to}`;
  const badgeW = measurePillWidth(rawLabel);
  const clampedX = Math.max(badgeW / 2 + 12, Math.min(1040 - badgeW / 2 - 12, labelX));
  const clampedY = Math.max(18, Math.min(294, labelY));

  return `
    <path d="${d}" fill="none" stroke="${color}" stroke-width="3.2" stroke-linecap="round" class="topo-active-arc" marker-end="url(#topo-arrow)" />
    <circle r="5.5" fill="${color}" stroke="var(--bg-surface)" stroke-width="2">
      <animateMotion dur="1.25s" repeatCount="indefinite" path="${d}" />
    </circle>
    <g transform="translate(${clampedX}, ${clampedY})">
      <rect x="${-badgeW / 2}" y="-13" width="${badgeW}" height="26" rx="13" fill="var(--bg-surface)" stroke="${color}" stroke-width="1.6" />
      <text x="0" y="4" text-anchor="middle" font-size="11.5" font-weight="700" fill="var(--ink-primary)">${esc(rawLabel)}</text>
    </g>
  `;
}

function renderNodeGroup(node, activeStep, scenarioNodes, filterNodeId) {
  const pos = NODE_POSITIONS[node.id] ?? NODE_POSITIONS.gemini;
  const x = pos.x - NODE_W / 2;
  const y = pos.y - NODE_H / 2;
  const color = `var(${node.colorVar})`;
  const softColor = `var(${node.colorVar}-soft)`;
  const isCurrent = Boolean(activeStep && (activeStep.from === node.id || activeStep.to === node.id));
  const inChain = scenarioNodes.size === 0 || scenarioNodes.has(node.id);
  const isFiltered = filterNodeId === node.id;
  const strokeWidth = isCurrent || isFiltered ? 2.5 : inChain ? 1.8 : 1.3;
  const strokeColor = isCurrent || isFiltered || inChain ? color : 'var(--border-strong)';

  const pulse = isCurrent
    ? `<rect x="${x - 5}" y="${y - 5}" width="${NODE_W + 10}" height="${NODE_H + 10}" rx="16" fill="none" stroke="${color}" stroke-width="2" class="topo-pulse-ring" />`
    : '';

  return `
    <g class="topo-node" data-node-id="${esc(node.id)}" tabindex="0" role="button" aria-label="过滤节点 ${esc(node.name)}" opacity="${inChain ? '1' : '0.68'}">
      ${pulse}
      <rect class="topo-node-rect" x="${x}" y="${y}" width="${NODE_W}" height="${NODE_H}" rx="13" fill="var(--bg-surface)" stroke="${strokeColor}" stroke-width="${strokeWidth}" />
      <rect x="${x + 12}" y="${y + 13}" width="10" height="10" rx="5" fill="${color}" />
      <text x="${x + 28}" y="${y + 22}" font-size="14" font-weight="700" fill="var(--ink-primary)">${esc(node.shortName)}</text>
      <rect x="${x + 10}" y="${y + 36}" width="${NODE_W - 20}" height="25" rx="7" fill="${softColor}" />
      <text x="${pos.x}" y="${y + 52}" text-anchor="middle" font-size="11" font-weight="600" fill="${color}">${esc(node.badge)}</text>
    </g>
  `;
}

export function renderTopologySvg(container, { nodes, steps, activeStep, filterNodeId, onSelectNode }) {
  if (!container) return;
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const scenarioNodes = collectScenarioNodes(steps);
  const nodesMarkup = nodes.map((n) => renderNodeGroup(n, activeStep, scenarioNodes, filterNodeId)).join('');

  container.innerHTML = `
    <svg class="topology-svg" viewBox="0 0 1040 310" role="img" aria-label="五节点端云闭环联动拓扑图">
      <defs>
        <marker id="topo-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--accent)" />
        </marker>
      </defs>
      ${renderFullChainEdges(nodeMap, steps, activeStep)}
      ${nodesMarkup}
      ${renderActiveEdge(activeStep, nodeMap)}
    </svg>
  `;

  container.onclick = (event) => {
    const target = event.target.closest('[data-node-id]');
    if (target && onSelectNode) onSelectNode(target.getAttribute('data-node-id'));
  };
  container.onkeydown = (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const target = event.target.closest('[data-node-id]');
    if (target && onSelectNode) {
      event.preventDefault();
      onSelectNode(target.getAttribute('data-node-id'));
    }
  };
}
