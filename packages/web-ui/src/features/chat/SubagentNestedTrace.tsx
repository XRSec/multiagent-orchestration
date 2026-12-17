/**
 * Purpose: Nested subagent execution trace panel (objective, collapsible thinking, child tool calls, final output).
 * Context: Extracted from TrajectoryTree.tsx to keep every module <= 500 lines and every function <= 50 lines.
 * Exports/Usage: Import SubagentNestedTrace and resolveSubagentStatusLabel from './SubagentNestedTrace.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../types/index.ts, ./subagentTrace.css.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Badge, type BadgeTone } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import type { SubagentChildToolCall, SubagentTrajectory } from '../../types/index.ts';
import './subagentTrace.css';

export function resolveSubagentStatusLabel(status: string): string {
  if (status === 'completed') return i18n.t('chat:trajectory.statusCompleted');
  if (status === 'failed') return i18n.t('chat:trajectory.statusFailed');
  if (status === 'running') return i18n.t('chat:trajectory.statusRunning');
  if (status === 'pending') return i18n.t('chat:trajectory.statusPending');
  return status;
}

export function statusToBadgeTone(status: string): BadgeTone {
  if (status === 'failed' || status === 'cancelled') return 'danger';
  if (status === 'completed') return 'ok';
  if (status === 'running' || status === 'pending' || status === 'steered') return 'thinking';
  return 'neutral';
}

function formatCompactArgs(args: Record<string, unknown>): string {
  const entries = Object.entries(args);
  if (entries.length === 0) return '';
  const priorityKeys = ['Path', 'path', 'file_path', 'CommandLine', 'command', 'cmd', 'Query', 'query', 'Pattern', 'pattern'];
  for (const key of priorityKeys) {
    const val = args[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      const compact = val.replace(/\s+/g, ' ').trim();
      return compact.length <= 48 ? compact : `${compact.slice(0, 47)}…`;
    }
  }
  const serialized = JSON.stringify(args);
  return serialized.length <= 56 ? serialized : `${serialized.slice(0, 55)}…`;
}

function ChildToolCallRow({ tool }: { tool: SubagentChildToolCall }) {
  const { t } = useTranslation('chat');
  const [outputOpen, setOutputOpen] = useState(false);
  const displayName = tool.serverName ? `${tool.serverName} · ${tool.toolName}` : tool.toolName || tool.canonicalName;
  const argPreview = formatCompactArgs(tool.arguments);
  const hasOutput = typeof tool.output === 'string' && tool.output.trim().length > 0;

  return (
    <div className="mbot-traj-subagent-tool">
      <div className="mbot-traj-subagent-tool__head">
        <div className="mbot-traj-subagent-tool__info">
          <span className={`mbot-traj-subagent-dot mbot-traj-subagent-dot--${tool.status}`} aria-hidden="true" />
          <span className="mbot-traj-subagent-tool__name">{displayName}</span>
          {argPreview ? <span className="mbot-traj-subagent-tool__args" title={argPreview}>{argPreview}</span> : null}
        </div>
        <div className="mbot-traj-subagent-tool__controls">
          {hasOutput ? (
            <button type="button" className="mbot-step-args-toggle" onClick={() => setOutputOpen((v) => !v)} aria-expanded={outputOpen}>
              {outputOpen ? t('trajectory.collapseOutput') : t('trajectory.showOutput')}
            </button>
          ) : null}
          <Badge tone={statusToBadgeTone(tool.status)} size="xs">{resolveSubagentStatusLabel(tool.status)}</Badge>
        </div>
      </div>
      {outputOpen && hasOutput ? <div className="mbot-traj-subagent-output">{tool.output}</div> : null}
    </div>
  );
}

export interface SubagentNestedTraceProps {
  subagent?: SubagentTrajectory;
  objectiveFallback?: string;
  outputFallback?: string;
}

export function SubagentNestedTrace({ subagent, objectiveFallback, outputFallback }: SubagentNestedTraceProps) {
  const { t } = useTranslation('chat');
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const objective = subagent?.description || objectiveFallback || '';
  const thinking = subagent?.thinking || '';
  const toolCalls = subagent?.toolCalls ?? [];
  const finalOutput = subagent?.finalOutput || outputFallback || '';

  return (
    <div className="mbot-traj-subagent-panel">
      {objective ? (
        <div className="mbot-traj-subagent-section">
          <span className="mbot-traj-subagent-section__title">{t('trajectory.objectiveTitle')}</span>
          <div className="mbot-traj-subagent-objective">{objective}</div>
        </div>
      ) : null}
      {thinking ? (
        <div className="mbot-traj-subagent-section">
          <button
            type="button"
            className="mbot-traj-subagent-thinking-toggle"
            onClick={() => setThinkingOpen((v) => !v)}
            aria-expanded={thinkingOpen}
          >
            {thinkingOpen ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
            <span>{t('trajectory.subagentThinking')}</span>
          </button>
          {thinkingOpen ? <div className="mbot-traj-subagent-thinking">{thinking}</div> : null}
        </div>
      ) : null}
      {toolCalls.length > 0 ? (
        <div className="mbot-traj-subagent-section">
          <span className="mbot-traj-subagent-section__title">{t('trajectory.childToolCalls', { count: toolCalls.length })}</span>
          <div className="mbot-traj-subagent-tools">
            {toolCalls.map((tool) => (
              <ChildToolCallRow key={tool.toolCallId} tool={tool} />
            ))}
          </div>
        </div>
      ) : null}
      {finalOutput ? (
        <div className="mbot-traj-subagent-section">
          <span className="mbot-traj-subagent-section__title">{t('trajectory.outputSummary')}</span>
          <div className="mbot-traj-subagent-output">{finalOutput}</div>
        </div>
      ) : null}
    </div>
  );
}
