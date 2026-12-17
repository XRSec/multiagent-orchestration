/**
 * Purpose: Inline Session Import & Relay section inside SettingsView reusing SessionImportPanel.
 * Context: Provides full inline session scanning/filtering plus 1-click jump to already-imported conversations (e.g. b72a43f6, 7514d656).
 * Exports/Usage: Export InlineSessionImportSection from './InlineSessionImportSection.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../import/index.ts.
 */
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowUpRight, ExternalLink, History } from 'lucide-react';
import { Badge, Button } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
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
      title: conv.title || i18n.t('settings:imports.defaultConvTitle', { id: ext.slice(0, 8) }),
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
  const { t } = useTranslation('settings');
  if (shortcuts.length === 0) return null;
  return (
    <section className="mbot-settings-card mbot-settings-card--compact" aria-label={t('imports.importedCardAria')}>
      <div className="mbot-settings-imported-bar">
        <span className="mbot-settings-imported-bar__label"><History size={14} /><span>{t('imports.importedLabel')}</span></span>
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
  const { t } = useTranslation('settings');
  const conversations = useDaemonStore((s) => s.conversations);
  const importedShortcuts = useMemo(() => extractImportedConversations(conversations), [conversations]);

  return (
    <div className="mbot-settings-stack">
      <header className="mbot-settings-page-head mbot-settings-page-head--row">
        <div>
          <h2 className="mbot-settings-page-head__title">{t('imports.title')}</h2>
          <p className="mbot-settings-page-head__desc">{t('imports.desc')}</p>
        </div>
        <Button variant="secondary" size="sm" onClick={() => daemonStore.setImportModalOpen(true)}>
          <ExternalLink size={13} /><span>{t('imports.openModalBtn')}</span>
        </Button>
      </header>
      <ImportedRelayShortcutsCard shortcuts={importedShortcuts} onJump={(id) => { daemonStore.setActiveNav('chat'); void daemonStore.selectConversation(id); }} />
      <section className="mbot-settings-card" aria-label={t('imports.panelAria')}><SessionImportPanel /></section>
    </div>
  );
}
