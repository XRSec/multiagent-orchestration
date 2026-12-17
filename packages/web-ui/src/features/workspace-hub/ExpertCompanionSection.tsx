/**
 * Purpose: 1:1 Companion Distiller section for RightSidebarExpertTab showing launch command, 80K token meter, digests, E-seq briefs, and auto/off switch.
 * Context: Consumes ConversationExpertRuntimeSnapshot.companion, companionDisplayHelpers, and PATCH /api/conversations/:id/distill-mode.
 * Exports/Usage: Export ExpertCompanionSection and ExpertCompanionSectionProps from './ExpertCompanionSection.tsx'.
 * Prerequisites: React 19, lucide-react, ../../api/companionClient.ts, ../../api/expertRuntimeClient.ts, ../../components/ui/index.ts, ../../store/daemonStore.ts.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FileCode2, RefreshCw, Sparkles } from 'lucide-react';
import { formatLocaleTime, i18n } from '../../i18n/index.ts';
import {
  computeCompanionTokenProgress,
  DEFAULT_COMPANION_TOKEN_WATERMARK,
  formatCompanionActorLabel,
  resolveCompanionDigestScopeTag,
} from '../../api/companionClient.ts';
import {
  setConversationDistillMode,
  type CompanionDistillMode,
} from '../../api/expertRuntimeClient.ts';
import { Badge, Button, Switch, type BadgeTone } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import type {
  BlackboardDigestRecord,
  ConversationCompanionEntry,
  ConversationExpertRuntimeSnapshot,
} from '../../types/index.ts';
import {
  COMPANION_FILES_FOLD_LIMIT,
  resolveCompanionDistillMode,
  resolveCompanionEntryDisplay,
  resolveIntentTagBadgeTone,
  type StructuredIntentTag,
} from './companionDisplayHelpers.ts';
import { ExpertLaunchCommandCard } from './ExpertLaunchCommandCard.tsx';
import { formatExpertHarnessLabel } from './expertCommandFormat.ts';

export interface ExpertCompanionSectionProps {
  readonly companion: ConversationExpertRuntimeSnapshot['companion'];
  readonly loading: boolean;
  readonly onRefresh: () => void;
  readonly cwd?: string | null;
  readonly baseUrl?: string;
  readonly distillMode?: CompanionDistillMode;
  readonly onDistillModeChange?: (nextMode: CompanionDistillMode) => void;
}

function digestTone(tag: 'G' | 'W' | 'S' | 'U'): BadgeTone {
  if (tag === 'G') return 'accent';
  if (tag === 'W') return 'ok';
  if (tag === 'U') return 'thinking';
  return 'info';
}

function formatEntryClock(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return formatLocaleTime(ms, { hour: '2-digit', minute: '2-digit', second: '2-digit' }) || iso;
}

function useCompanionDistillToggle(input: {
  readonly conversationId: string;
  readonly resolvedMode: CompanionDistillMode;
  readonly baseUrl: string;
  readonly onRefresh: () => void;
  readonly onDistillModeChange?: (nextMode: CompanionDistillMode) => void;
}) {
  const { conversationId, resolvedMode, baseUrl, onRefresh, onDistillModeChange } = input;
  const [mode, setMode] = useState<CompanionDistillMode>(resolvedMode);
  const [toggling, setToggling] = useState(false);
  const [toggleError, setToggleError] = useState<string | null>(null);

  useEffect(() => {
    setMode(resolvedMode);
    setToggleError(null);
  }, [conversationId, resolvedMode]);

  const handleToggle = async (): Promise<void> => {
    const prevMode = mode;
    const nextMode: CompanionDistillMode = prevMode === 'auto' ? 'off' : 'auto';
    setMode(nextMode);
    setToggling(true);
    setToggleError(null);
    try {
      const result = await setConversationDistillMode(conversationId, nextMode, true, { baseUrl });
      setMode(result.distillMode);
      onDistillModeChange?.(result.distillMode);
      onRefresh();
    } catch (err) {
      setMode(prevMode);
      setToggleError(err instanceof Error ? err.message : i18n.t('workspace:expert.toggleDistillFailed'));
    } finally {
      setToggling(false);
    }
  };

  return { mode, toggling, toggleError, handleToggle };
}

function CompanionMeterBlock({
  companion,
}: {
  readonly companion: ConversationExpertRuntimeSnapshot['companion'];
}) {
  const { t } = useTranslation('workspace');
  const { session } = companion;
  const meter = computeCompanionTokenProgress(
    session.cumulativeTokens,
    session.tokenWatermark || DEFAULT_COMPANION_TOKEN_WATERMARK,
  );
  return (
    <div className="mbot-expert-meter">
      <div className="mbot-expert-meter__head">
        <span>{t('expert.watermarkLabel')}</span>
        <span className="mbot-expert-mono" data-testid="expert-companion-tokens">
          {meter.label} ({meter.percent}%)
        </span>
      </div>
      <div
        className="mbot-expert-meter__track"
        role="progressbar"
        aria-valuenow={meter.percent}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div
          className={`mbot-expert-meter__fill${meter.isNearRollover ? ' mbot-expert-meter__fill--warn' : ''}`}
          style={{ width: `${meter.percent}%` }}
        />
      </div>
      {session.daemonSessionId || session.externalSessionId ? (
        <div className="mbot-expert-kv">
          {session.daemonSessionId ? <span>{t('expert.sessionShort', { id: session.daemonSessionId.slice(0, 14) })}</span> : null}
          {session.externalSessionId ? <span>{t('expert.externalShort', { id: session.externalSessionId.slice(0, 14) })}</span> : null}
          {session.updatedAt ? <span>{t('expert.updatedShort', { time: formatEntryClock(session.updatedAt) })}</span> : null}
        </div>
      ) : null}
    </div>
  );
}

function CompanionDigestChips({ digests }: { readonly digests: readonly BlackboardDigestRecord[] }) {
  const { t } = useTranslation('workspace');
  return (
    <div className="mbot-expert-subblock">
      <div className="mbot-expert-subblock__head">
        <span>{t('expert.digestsTitle')}</span>
        <span className="mbot-expert-mono">{digests.length}</span>
      </div>
      {digests.length === 0 ? (
        <div className="mbot-expert-muted">{t('expert.noDigests')}</div>
      ) : (
        <div className="mbot-expert-digests">
          {digests.map((digest) => (
            <div key={`${digest.scopeType}:${digest.keyId}`} className="mbot-expert-digest-row">
              <Badge tone={digestTone(resolveCompanionDigestScopeTag(digest))} size="xs" mono>
                {digest.keyId}
              </Badge>
              <span className="mbot-expert-digest-row__text">{digest.content}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function CompanionIntentTagList({ tags }: { readonly tags: readonly StructuredIntentTag[] }) {
  if (tags.length === 0) return null;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }} data-testid="expert-companion-intent-tags">
      {tags.map((tag, idx) => (
        <div key={`${tag.label}-${idx}`} className="mbot-expert-brief__line" style={{ display: 'flex', alignItems: 'baseline', gap: '6px', flexWrap: 'wrap' }}>
          <Badge tone={resolveIntentTagBadgeTone(tag.tone)} size="xs">{tag.label}</Badge>
          <span>{tag.text}</span>
        </div>
      ))}
    </div>
  );
}

function CompanionTouchedFilesList({ files }: { readonly files: readonly string[] }) {
  const { t } = useTranslation('workspace');
  const [expanded, setExpanded] = useState(false);
  if (files.length === 0) return null;
  const hiddenCount = Math.max(0, files.length - COMPANION_FILES_FOLD_LIMIT);
  const visible = expanded || hiddenCount === 0 ? files : files.slice(0, COMPANION_FILES_FOLD_LIMIT);
  return (
    <div className="mbot-expert-badges" data-testid="expert-companion-touched-files">
      {visible.map((file) => (
        <Badge key={file} tone="outline" size="xs" mono title={file}>
          <FileCode2 size={10} aria-hidden="true" />
          <span>{file}</span>
        </Badge>
      ))}
      {hiddenCount > 0 ? (
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          data-testid="expert-companion-files-toggle"
          style={{
            border: '1px solid var(--border-subtle)',
            background: 'var(--bg-surface)',
            color: 'var(--text-secondary)',
            borderRadius: '999px',
            padding: '1px 7px',
            fontSize: '10.5px',
            fontFamily: 'var(--font-mono)',
            cursor: 'pointer',
          }}
        >
          {expanded ? t('subagent.collapse') : t('subagent.expandMore', { count: hiddenCount })}
        </button>
      ) : null}
    </div>
  );
}

function CompanionBriefEntryRow({
  entry,
  cwd,
}: {
  readonly entry: ConversationCompanionEntry;
  readonly cwd: string | null;
}) {
  const actorLabel = formatCompanionActorLabel(entry.actorId);
  const display = resolveCompanionEntryDisplay(entry, cwd);
  return (
    <article className="mbot-expert-brief" data-testid={`expert-companion-entry-${entry.entrySeq}`}>
      <div className="mbot-expert-brief__head">
        <div className="mbot-expert-badges">
          <Badge tone="neutral" size="xs" mono>E-{entry.entrySeq}</Badge>
          <Badge tone={entry.actorId === 'user' ? 'accent' : 'info'} size="xs">{actorLabel}</Badge>
          {entry.rawBytes > 0 ? <span className="mbot-expert-mono">{entry.rawBytes} B</span> : null}
        </div>
        <span className="mbot-expert-mono">{formatEntryClock(entry.createdAt)}</span>
      </div>
      {display.fact ? (
        <div className="mbot-expert-brief__line">
          <span className="mbot-expert-brief__tag">fact</span>
          <span>{display.fact}</span>
        </div>
      ) : null}
      <CompanionIntentTagList tags={display.intentTags} />
      {display.fallbackSummary ? <div className="mbot-expert-brief__summary">{display.fallbackSummary}</div> : null}
      <CompanionTouchedFilesList files={display.touchedFiles} />
    </article>
  );
}

function CompanionBriefListBlock({
  entries,
  cwd,
}: {
  readonly entries: readonly ConversationCompanionEntry[];
  readonly cwd: string | null;
}) {
  const { t } = useTranslation('workspace');
  return (
    <div className="mbot-expert-subblock">
      <div className="mbot-expert-subblock__head">
        <span>{t('expert.briefsTitle')}</span>
        <span className="mbot-expert-mono">{t('subagent.entriesCount', { count: entries.length })}</span>
      </div>
      {entries.length === 0 ? (
        <div className="mbot-expert-muted">{t('expert.noBriefs')}</div>
      ) : (
        <div className="mbot-expert-brief-list">
          {entries.map((entry) => <CompanionBriefEntryRow key={entry.entrySeq} entry={entry} cwd={cwd} />)}
        </div>
      )}
    </div>
  );
}

function CompanionDistillSwitch({
  mode,
  disabled,
  onToggle,
}: {
  readonly mode: CompanionDistillMode;
  readonly disabled: boolean;
  readonly onToggle: () => void;
}) {
  const { t } = useTranslation('workspace');
  return (
    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }} data-testid="expert-companion-distill-control">
      <span className="mbot-expert-mono" data-testid="expert-companion-distill-label">
        {mode === 'auto' ? t('expert.distillModeAuto') : t('expert.distillModeOff')}
      </span>
      <Switch
        checked={mode === 'auto'}
        disabled={disabled}
        ariaLabel={t('expert.distillSwitchAria')}
        onCheckedChange={onToggle}
      />
    </div>
  );
}

function CompanionSectionHeader({ loading, onRefresh }: { readonly loading: boolean; readonly onRefresh: () => void }) {
  const { t } = useTranslation('workspace');
  return (
    <div className="mbot-hub-section__header">
      <span className="mbot-hub-section__title">
        <Sparkles size={13} aria-hidden="true" />
        <span>{t('expert.companionSectionTitle')}</span>
      </span>
      <Button variant="ghost" size="xs" disabled={loading} onClick={onRefresh} aria-label={t('expert.refreshCompanionAria')} data-testid="expert-companion-refresh-btn">
        <RefreshCw size={11} className={loading ? 'mbot-subagent-pane__refresh-spin' : undefined} aria-hidden="true" />
        <span>{loading ? t('subagent.refreshing') : t('subagent.refresh')}</span>
      </Button>
    </div>
  );
}

export function ExpertCompanionSection({
  companion,
  loading,
  onRefresh,
  cwd: cwdProp,
  baseUrl: baseUrlProp,
  distillMode: distillModeProp,
  onDistillModeChange,
}: ExpertCompanionSectionProps) {
  const { t } = useTranslation('workspace');
  const { session, active, launchCommand, activeDigests, entries } = companion;
  const storeBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const conversation = useDaemonStore((s) => s.conversations.find((c) => c.id === companion.conversationId));
  const cwd = cwdProp !== undefined ? cwdProp : (conversation?.cwd ?? null);
  const resolvedMode = resolveCompanionDistillMode({
    explicitMode: distillModeProp,
    companionActive: active,
    companionDistillMode: (companion as { distillMode?: unknown }).distillMode,
    conversation,
  });
  const toggleState = useCompanionDistillToggle({
    conversationId: companion.conversationId,
    resolvedMode,
    baseUrl: baseUrlProp ?? storeBaseUrl,
    onRefresh,
    onDistillModeChange,
  });

  return (
    <section className="mbot-hub-section" data-testid="expert-companion-section">
      <CompanionSectionHeader loading={loading} onRefresh={onRefresh} />
      <div className="mbot-expert-card">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
          <div className="mbot-expert-badges">
            <Badge tone={active ? 'ok' : 'neutral'} size="xs">{active ? t('subagent.statusActive') : t('subagent.statusWaiting')}</Badge>
            {session.harness ? <Badge tone="info" size="xs">{formatExpertHarnessLabel(session.harness)}</Badge> : null}
            {session.model ? <Badge tone="outline" size="xs" mono>{session.model}</Badge> : null}
          </div>
          <CompanionDistillSwitch mode={toggleState.mode} disabled={toggleState.toggling || loading} onToggle={() => void toggleState.handleToggle()} />
        </div>
        {toggleState.toggleError ? <div className="mbot-hub-error" role="alert">{toggleState.toggleError}</div> : null}
        <CompanionMeterBlock companion={companion} />
        <ExpertLaunchCommandCard launchCommand={launchCommand} emptyText={t('expert.emptyCompanionCmd')} testId="expert-companion-launch-cmd" />
        <CompanionDigestChips digests={activeDigests} />
        <CompanionBriefListBlock entries={entries} cwd={cwd} />
      </div>
    </section>
  );
}
