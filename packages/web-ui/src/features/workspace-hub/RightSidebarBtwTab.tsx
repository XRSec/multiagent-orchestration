/**
 * Purpose: Right Sidebar Side Question (`/btw`) tab with a footer model selector, live SSE Markdown/tool feed, and TipTap BtwComposerBox.
 * Context: Mounted keep-alive inside WorkspaceHubPane; reads bounded localStorage LRU state from btwStore without polluting main chat.
 * Exports/Usage: Export RightSidebarBtwTab, RightSidebarBtwTabProps, and isBtwEnterSubmit from './RightSidebarBtwTab.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../model-selector/index.ts, ./btwStore.ts, ./BtwCards.tsx, ./BtwComposerBox.tsx.
 */
import { useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Trash2, X } from 'lucide-react';
import { Button } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import type { HarnessId } from '../../types/index.ts';
import type { ComposerEditorHandle } from '../composer/composerEditorHandle.ts';
import { UnifiedModelSelector } from '../model-selector/index.ts';
import { formatCatalogOrRouteLabel } from '../partners/partnerSettingsModel.ts';
import { BtwEmptyNotice, BtwFailedCard, BtwPendingCard, BtwQuestionCard } from './BtwCards.tsx';
import { BtwComposerBox, isBtwEnterSubmit } from './BtwComposerBox.tsx';
import {
  abortSideQuestion,
  clearFailedSideQuestion,
  clearSideQuestionQuote,
  clearSideQuestions,
  deleteSideQuestionItem,
  dismissBtwError,
  EMPTY_BTW_CONVERSATION_STATE,
  regenerateSideQuestionItem,
  retryLastSideQuestion,
  setBtwDraft, setBtwModelOverride,
  setBtwReadOnlyTools,
  submitSideQuestion,
  useBtwStore,
  type BtwConversationState,
} from './btwStore.ts';
import { BtwSessionList, BtwSessionNavigation } from './BtwSessionList.tsx';
import './rightSidebarBtw.css';

export { isBtwEnterSubmit };

export interface RightSidebarBtwTabProps {
  readonly active: boolean;
  readonly conversationId: string | null;
  readonly baseUrl: string;
}

function resolveSelectedModelEngine(
  selectedModel: string | null,
  catalogModels: readonly { readonly id: string; readonly engine: HarnessId }[],
  defaultHarness: HarnessId,
): HarnessId {
  if (!selectedModel) return defaultHarness;
  const matched = catalogModels.find((m) => m.id === selectedModel);
  return matched ? matched.engine : defaultHarness;
}

function useBtwToolbarModelConfig(selectedModel: string | null) {
  const { t } = useTranslation('workspace');
  const smartRoutes = useDaemonStore((s) => s.smartRoutes);
  const catalogModels = useDaemonStore((s) => s.modelsCatalog.models);
  const defaultAuxModel = useDaemonStore((s) => s.settings.defaultAuxModel);
  const defaultHarness = useDaemonStore((s) => s.settings.defaultHarness);
  const auxLabel = useMemo(
    () => formatCatalogOrRouteLabel(defaultAuxModel, { smartRoutes, modelsCatalog: catalogModels }),
    [defaultAuxModel, smartRoutes, catalogModels],
  );
  const engine = useMemo(
    () => resolveSelectedModelEngine(selectedModel, catalogModels, defaultHarness),
    [selectedModel, catalogModels, defaultHarness],
  );
  return {
    engine,
    inheritLabel: auxLabel ? t('btw.auxLabel', { label: auxLabel }) : t('btw.auxAuto'),
    inheritOptLabel: auxLabel ? t('btw.auxOptLabel', { label: auxLabel }) : t('btw.auxAuto'),
  };
}

function BtwContextToolbar(props: {
  readonly itemCount: number;
  readonly clearDisabled: boolean;
  readonly onClear: () => void;
}) {
  const { t } = useTranslation('workspace');
  return (
    <div className="mbot-btw-toolbar" data-testid="btw-toolbar">
      <div className="mbot-btw-toolbar__left">
        <span className="mbot-btw-context-pill">{t('btw.readOnlyPill')}</span>
      </div>
      <div className="mbot-btw-toolbar__right">
        {props.itemCount > 0 ? (
          <span className="mbot-btw-toolbar__count" data-testid="btw-count-badge">{props.itemCount}</span>
        ) : null}
        <Button variant="ghost" size="xs" disabled={props.clearDisabled} onClick={props.onClear} aria-label={t('btw.clearAria')} data-testid="btw-clear-btn">
          <Trash2 size={11} aria-hidden="true" />
          <span>{t('btw.clearShort')}</span>
        </Button>
      </div>
    </div>
  );
}

function BtwErrorBanner({ error, onDismiss }: { readonly error: string; readonly onDismiss: () => void }) {
  const { t } = useTranslation('workspace');
  return (
    <div className="mbot-btw-error" role="alert" data-testid="btw-error-banner">
      <span>{error}</span>
      <button type="button" className="mbot-btw-error__close" aria-label={t('btw.closeErrorAria')} onClick={onDismiss}>
        <X size={12} aria-hidden="true" />
      </button>
    </div>
  );
}

function BtwFeedBody(props: {
  readonly conversationId: string;
  readonly baseUrl: string;
  readonly convState: BtwConversationState;
  readonly isEmpty: boolean;
  readonly hasFailedCard: boolean;
  readonly onSelectChip: (prompt: string) => void;
  readonly onRestoreFailed: () => void;
}) {
  const { conversationId, baseUrl, convState, isEmpty, hasFailedCard } = props;
  return (
    <>
      {isEmpty ? <BtwEmptyNotice onSelectChip={props.onSelectChip} /> : null}
      {convState.items.map((item) => (
        <BtwQuestionCard
          key={item.id}
          item={item}
          conversationId={conversationId}
          busy={convState.loading}
          onRegenerate={() => { void regenerateSideQuestionItem(conversationId, item.id, { baseUrl }); }}
          onDelete={() => deleteSideQuestionItem(conversationId, item.id)}
        />
      ))}
      {convState.loading && convState.pendingQuestion ? (
        <BtwPendingCard
          question={convState.pendingQuestion}
          attachments={convState.pendingAttachments}
          toolSteps={convState.streamingToolSteps}
          readOnlyToolsEnabled={convState.readOnlyToolsEnabled}
          streamingAnswer={convState.streamingAnswer}
          streamingModel={convState.streamingModel}
          startedAtMs={convState.startedAtMs}
        />
      ) : null}
      {hasFailedCard ? (
        <BtwFailedCard
          question={convState.failedQuestion!}
          error={convState.error!}
          onRetry={() => { void retryLastSideQuestion(conversationId, { baseUrl }); }}
          onRestore={props.onRestoreFailed}
          onDismiss={() => dismissBtwError(conversationId)}
        />
      ) : null}
    </>
  );
}

function useBtwPanelController(active: boolean, conversationId: string, baseUrl: string) {
  const btwState = useBtwStore();
  const convState = btwState.byConv[conversationId] ?? EMPTY_BTW_CONVERSATION_STATE;
  const draft = convState.draft;
  const setDraft = (value: string) => setBtwDraft(conversationId, value);
  const feedRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<ComposerEditorHandle | null>(null);
  const hasFailedCard = Boolean(!convState.loading && convState.failedQuestion && convState.error);
  const isEmpty = convState.items.length === 0 && !convState.loading && !hasFailedCard;

  useEffect(() => {
    if (active && feedRef.current) feedRef.current.scrollTop = feedRef.current.scrollHeight;
  }, [active, convState.activeSessionId, convState.showSessionList, convState.items.length, convState.loading, convState.streamingAnswer, convState.streamingToolSteps.length, hasFailedCard]);

  const onSelectChip = (prompt: string) => {
    if (convState.pendingQuote) { setDraft(prompt); editorRef.current?.focus(); return; }
    void submitSideQuestion(conversationId, prompt, { baseUrl });
  };
  const onRestoreFailed = () => {
    if (convState.failedQuestion) setDraft(convState.failedQuestion);
    clearFailedSideQuestion(conversationId);
    editorRef.current?.focus();
  };
  return { convState, draft, setDraft, feedRef, editorRef, hasFailedCard, isEmpty, onSelectChip, onRestoreFailed };
}

function BtwConversationPanel({
  active,
  conversationId,
  baseUrl,
}: {
  readonly active: boolean;
  readonly conversationId: string;
  readonly baseUrl: string;
}) {
  const c = useBtwPanelController(active, conversationId, baseUrl);
  const cfg = useBtwToolbarModelConfig(c.convState.selectedModel);
  if (c.convState.showSessionList) return <BtwSessionList conversationId={conversationId} state={c.convState} />;
  const modelSelector = (
    <div className="mbot-btw-model-selector" data-testid="btw-model-select">
      <UnifiedModelSelector
        compact allowNull placement="top" align="right" disabled={c.convState.loading}
        engine={cfg.engine} engineFilter="all" modelId={c.convState.selectedModel}
        inheritTriggerLabel={cfg.inheritLabel} inheritOptionLabel={cfg.inheritOptLabel}
        onChange={(next) => setBtwModelOverride(conversationId, next.modelId)}
      />
    </div>
  );
  return (
    <div className="mbot-btw-panel" data-btw-card={active ? 'active' : undefined}>
      <BtwSessionNavigation conversationId={conversationId} state={c.convState} />
      <BtwContextToolbar
        itemCount={c.convState.items.length}
        clearDisabled={c.isEmpty} onClear={() => clearSideQuestions(conversationId)}
      />
      <div ref={c.feedRef} className="mbot-btw-feed" data-testid="btw-feed">
        <BtwFeedBody
          conversationId={conversationId} baseUrl={baseUrl} convState={c.convState} isEmpty={c.isEmpty}
          hasFailedCard={c.hasFailedCard} onSelectChip={c.onSelectChip} onRestoreFailed={c.onRestoreFailed}
        />
      </div>
      {c.convState.error && !c.hasFailedCard ? <BtwErrorBanner error={c.convState.error} onDismiss={() => dismissBtwError(conversationId)} /> : null}
      <BtwComposerBox
        key={`${conversationId}:${c.convState.activeSessionId ?? 'initial'}`} rightToolbarSlot={modelSelector}
        active={active} loading={c.convState.loading} draft={c.draft} onDraftChange={c.setDraft} editorRef={c.editorRef}
        pendingQuote={c.convState.pendingQuote ?? null} readOnlyToolsEnabled={c.convState.readOnlyToolsEnabled}
        onToggleReadOnlyTools={(enabled) => setBtwReadOnlyTools(conversationId, enabled)}
        onClearQuote={() => clearSideQuestionQuote(conversationId)}
        onSubmit={(text, attachments) => { void submitSideQuestion(conversationId, text, { baseUrl, attachments }); }}
        onStop={() => abortSideQuestion(conversationId)}
      />
    </div>
  );
}

export function RightSidebarBtwTab({ active, conversationId, baseUrl }: RightSidebarBtwTabProps) {
  const { t } = useTranslation('workspace');
  return (
    <div className="mbot-rs-tabpanel" style={{ display: active ? 'flex' : 'none' }} data-testid="right-sidebar-panel-btw">
      {!conversationId ? (
        <div className="mbot-hub-empty">{t('btw.selectConvHint')}</div>
      ) : (
        <BtwConversationPanel active={active} conversationId={conversationId} baseUrl={baseUrl} />
      )}
    </div>
  );
}
