/**
 * Purpose: Inline Session Import & Relay section inside SettingsView reusing SessionImportPanel.
 * Context: Provides full inline session scanning/filtering plus 1-click jump to already-imported conversations (e.g. b72a43f6, 7514d656).
 * Exports/Usage: Export InlineSessionImportSection from './InlineSessionImportSection.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../import/index.ts.
 */
import { useMemo } from 'react';
import { ArrowUpRight, ExternalLink, History } from 'lucide-react';
import { Badge, Button } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { ConversationRecord } from '../../types/index.ts';
import { SessionImportPanel } from '../import/index.ts';

interface ImportedRelayShortcut {
  conversationId: string;
  title: string;
  shortExtId: string;
}

function extractImportedConversations(conversations: readonly ConversationRecord[]): ImportedRelayShortcut[] {
  const list: ImportedRelayShortcut[] = [];
  for (const conv of conversations) {
    const meta = conv.meta;
    if (!meta || typeof meta !== 'object') continue;
    const importedFrom = meta.importedFrom as Record<string, unknown> | undefined;
    const ext =
      (typeof importedFrom?.externalId === 'string' ? importedFrom.externalId : '') ||
      (typeof meta.externalId === 'string' ? meta.externalId : '');
    if (!ext.trim()) continue;
    list.push({
      conversationId: conv.id,
      title: conv.title || `会话 ${ext.slice(0, 8)}`,
      shortExtId: ext.trim().slice(0, 8),
    });
  }
  return list.slice(0, 6);
}

function ImportedRelayShortcutsCard({
  shortcuts,
  onJump,
}: {
  shortcuts: readonly ImportedRelayShortcut[];
  onJump: (id: string) => void;
}) {
  if (shortcuts.length === 0) return null;
  return (
    <section className="mbot-settings-card mbot-settings-card--compact" aria-label="已入库会话快速打开">
      <div className="mbot-settings-imported-bar">
        <span className="mbot-settings-imported-bar__label"><History size={14} /><span>已入库可接力会话：</span></span>
        <div className="mbot-settings-imported-bar__chips">
          {shortcuts.map((item) => (
            <button key={item.conversationId} type="button" className="mbot-settings-imported-chip" onClick={() => onJump(item.conversationId)}>
              <Badge tone="outline" size="xs" mono>#{item.shortExtId}</Badge>
              <span className="mbot-settings-imported-chip__title">{item.title}</span>
              <ArrowUpRight size={12} aria-hidden="true" />
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}

export function InlineSessionImportSection() {
  const conversations = useDaemonStore((s) => s.conversations);
  const importedShortcuts = useMemo(() => extractImportedConversations(conversations), [conversations]);

  return (
    <div className="mbot-settings-stack">
      <header className="mbot-settings-page-head mbot-settings-page-head--row">
        <div>
          <h2 className="mbot-settings-page-head__title">会话导入与接力</h2>
          <p className="mbot-settings-page-head__desc">扫描本机 Antigravity 与 Claude Code 历史轨迹，一键无损入库或接力已有长轨迹会话。</p>
        </div>
        <Button variant="secondary" size="sm" onClick={() => daemonStore.setImportModalOpen(true)}>
          <ExternalLink size={13} /><span>弹窗视图打开</span>
        </Button>
      </header>
      <ImportedRelayShortcutsCard shortcuts={importedShortcuts} onJump={(id) => { daemonStore.setActiveNav('chat'); void daemonStore.selectConversation(id); }} />
      <section className="mbot-settings-card" aria-label="外部会话扫描面板"><SessionImportPanel /></section>
    </div>
  );
}
