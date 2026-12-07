/**
 * Purpose: Reusable monospace command viewer for real captured HarnessLaunchCommand payloads.
 * Context: Used across Primary Sessions, 1:1 Companion Distiller, and Broker Managed Harnesses in RightSidebarExpertTab.
 * Exports/Usage: Export ExpertLaunchCommandCard and ExpertLaunchCommandCardProps from './ExpertLaunchCommandCard.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./expertCommandFormat.ts.
 */
import { useState } from 'react';
import { Check, ChevronDown, ChevronRight, Copy, FolderGit2 } from 'lucide-react';
import { Badge, showToast } from '../../components/ui/index.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import type { HarnessLaunchCommand } from '../../types/index.ts';
import { formatLaunchCommandPreview } from './expertCommandFormat.ts';

export interface ExpertLaunchCommandCardProps {
  readonly launchCommand: HarnessLaunchCommand | null;
  readonly emptyText?: string;
  readonly testId?: string;
}

function copyTextWithFeedback(text: string, onDone: () => void): void {
  if (!text) return;
  void copyTextToClipboard(text).then((ok) => {
    if (!ok) return;
    onDone();
    showToast({ kind: 'success', title: '已复制真实启动命令' });
  });
}

function LaunchEnvBadges({ envKeys }: { readonly envKeys: readonly string[] }) {
  if (envKeys.length === 0) return null;
  return (
    <div className="mbot-expert-cmd__env" aria-label="脱敏环境变量键">
      {envKeys.map((key) => (
        <Badge key={key} tone="outline" size="xs" mono>{key}</Badge>
      ))}
    </div>
  );
}

function CommandToolbar({
  hasCollapsiblePrompt,
  promptExpanded,
  promptCharCount,
  copied,
  onTogglePrompt,
  onCopy,
}: {
  readonly hasCollapsiblePrompt: boolean;
  readonly promptExpanded: boolean;
  readonly promptCharCount: number;
  readonly copied: boolean;
  readonly onTogglePrompt: () => void;
  readonly onCopy: () => void;
}) {
  return (
    <div className="mbot-expert-cmd__toolbar">
      {hasCollapsiblePrompt ? (
        <button
          type="button"
          className="mbot-expert-cmd__btn"
          onClick={onTogglePrompt}
          data-testid="expert-cmd-toggle-prompt"
        >
          {promptExpanded ? <ChevronDown size={11} aria-hidden="true" /> : <ChevronRight size={11} aria-hidden="true" />}
          <span>{promptExpanded ? '折叠 Prompt' : `展开完整 Prompt (${promptCharCount} 字符)`}</span>
        </button>
      ) : (
        <span className="mbot-expert-cmd__label">SHELL</span>
      )}
      <button
        type="button"
        className={`mbot-expert-cmd__btn${copied ? ' mbot-expert-cmd__btn--done' : ''}`}
        onClick={onCopy}
        data-testid="expert-cmd-copy-btn"
      >
        {copied ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
        <span>{copied ? '已复制' : '复制命令'}</span>
      </button>
    </div>
  );
}

export function ExpertLaunchCommandCard({
  launchCommand,
  emptyText = '尚未启动（发送消息后捕获真实启动命令）',
  testId,
}: ExpertLaunchCommandCardProps) {
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  if (!launchCommand) {
    return (
      <div className="mbot-expert-cmd__empty" data-testid={testId ? `${testId}-empty` : undefined}>
        {emptyText}
      </div>
    );
  }

  const formatted = formatLaunchCommandPreview(launchCommand, promptExpanded);
  const handleCopy = () => {
    copyTextWithFeedback(formatted.fullCommand, () => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    });
  };

  return (
    <div className="mbot-expert-cmd" data-testid={testId}>
      <div className="mbot-expert-cmd__meta">
        <span className="mbot-expert-cmd__cwd" title={launchCommand.cwd}>
          <FolderGit2 size={11} aria-hidden="true" />
          <span>{launchCommand.cwd || '-'}</span>
        </span>
        {typeof launchCommand.pid === 'number' ? (
          <Badge tone="neutral" size="xs" mono>PID {launchCommand.pid}</Badge>
        ) : null}
      </div>
      <div className="mbot-expert-cmd__box">
        <CommandToolbar
          hasCollapsiblePrompt={formatted.hasCollapsiblePrompt}
          promptExpanded={promptExpanded}
          promptCharCount={formatted.promptCharCount}
          copied={copied}
          onTogglePrompt={() => setPromptExpanded((v) => !v)}
          onCopy={handleCopy}
        />
        <pre className="mbot-expert-cmd__pre"><code>{formatted.renderedCommand}</code></pre>
      </div>
      <LaunchEnvBadges envKeys={launchCommand.envKeys ?? []} />
    </div>
  );
}
