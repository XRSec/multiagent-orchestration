/**
 * Purpose: Right Sidebar "侧边追问" (`/btw`) tab with compact model toolbar, live SSE Markdown feed, Stop/Abort, and auto-grow composer.
 * Context: Mounted keep-alive inside WorkspaceHubPane; reads ephemeral sessionStorage state from btwStore without polluting main chat.
 * Exports/Usage: Export RightSidebarBtwTab and RightSidebarBtwTabProps from './RightSidebarBtwTab.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./btwStore.ts, ./BtwCards.tsx.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { ArrowUp, Square, Trash2, X } from 'lucide-react';
import { Button } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import type { CatalogModelEntry, SmartRouteRecord } from '../../types/index.ts';
import { formatSideQuestionWithQuote } from '../chat/selectionQuoteModel.ts';
import {
  isMobileTouchComposerRuntime,
  resolveComposerEnterKeyHint,
  shouldSubmitComposerOnEnter,
} from '../composer/mobileEnterPolicy.ts';
import { useAutoResizeTextarea } from '../composer/useComposerState.ts';
import { formatCatalogOrRouteLabel } from '../partners/partnerSettingsModel.ts';
import { BtwEmptyNotice, BtwFailedCard, BtwPendingCard, BtwQuestionCard } from './BtwCards.tsx';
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
  setBtwModelOverride,
  submitSideQuestion,
  useBtwStore,
} from './btwStore.ts';
import './rightSidebarBtw.css';

export interface RightSidebarBtwTabProps {
  readonly active: boolean;
  readonly conversationId: string | null;
  readonly baseUrl: string;
}

interface BtwModelOption {
  readonly value: string;
  readonly label: string;
}

function buildBtwModelOptions(
  smartRoutes: readonly SmartRouteRecord[],
  catalogModels: readonly CatalogModelEntry[],
): BtwModelOption[] {
  const options: BtwModelOption[] = [];
  const seen = new Set<string>();
  for (const route of smartRoutes) {
    const value = `route:${route.id}`;
    if (seen.has(value)) continue;
    seen.add(value);
    options.push({ value, label: `✨ ${route.name.trim() || route.id}` });
  }
  for (const entry of catalogModels) {
    if (entry.enabled === false || seen.has(entry.id)) continue;
    seen.add(entry.id);
    const engineTag = entry.engine === 'agy' ? 'AGY' : 'Claude';
    options.push({ value: entry.id, label: `${entry.name?.trim() || entry.id} (${engineTag})` });
  }
  return options;
}

function BtwContextToolbar(props: {
  readonly conversationId: string;
  readonly itemCount: number;
  readonly selectedModel: string | null;
  readonly clearDisabled: boolean;
  readonly onClear: () => void;
}) {
  const smartRoutes = useDaemonStore((s) => s.smartRoutes);
  const catalogModels = useDaemonStore((s) => s.modelsCatalog.models);
  const defaultAuxModel = useDaemonStore((s) => s.settings.defaultAuxModel);
  const options = useMemo(() => buildBtwModelOptions(smartRoutes, catalogModels), [smartRoutes, catalogModels]);
  const auxLabel = useMemo(
    () => formatCatalogOrRouteLabel(defaultAuxModel, { smartRoutes, modelsCatalog: catalogModels }),
    [defaultAuxModel, smartRoutes, catalogModels],
  );
  const selectValue = props.selectedModel ?? '';
  const hasUnknownOverride = Boolean(selectValue && !options.some((o) => o.value === selectValue));

  return (
    <div className="mbot-btw-toolbar" data-testid="btw-toolbar">
      <div className="mbot-btw-toolbar__left">
        <span className="mbot-btw-context-pill">只读上下文 · 不入主历史</span>
        <select
          className="mbot-btw-model-select"
          aria-label="侧边追问模型"
          data-testid="btw-model-select"
          value={selectValue}
          onChange={(e) => setBtwModelOverride(props.conversationId, e.target.value || null)}
        >
          <option value="">{auxLabel ? `辅助模型 · ${auxLabel}` : '辅助模型（自动）'}</option>
          {hasUnknownOverride ? <option value={selectValue}>{selectValue}</option> : null}
          {options.map((opt) => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </select>
      </div>
      <div className="mbot-btw-toolbar__right">
        {props.itemCount > 0 ? (
          <span className="mbot-btw-toolbar__count" data-testid="btw-count-badge">{props.itemCount}</span>
        ) : null}
        <Button variant="ghost" size="xs" disabled={props.clearDisabled} onClick={props.onClear} aria-label="清空侧边追问记录" data-testid="btw-clear-btn">
          <Trash2 size={11} aria-hidden="true" />
          <span>清空</span>
        </Button>
      </div>
    </div>
  );
}

function BtwStagedQuoteBanner({ quote, onClear }: { readonly quote: string; readonly onClear: () => void }) {
  return (
    <div className="mbot-btw-staged-quote" data-testid="btw-staged-quote">
      <div className="mbot-btw-staged-quote__text" title={quote}>{quote}</div>
      <button type="button" className="mbot-btw-staged-quote__close" aria-label="移除选中引用" data-testid="btw-staged-quote-clear" onClick={onClear}>
        <X size={12} aria-hidden="true" />
      </button>
    </div>
  );
}

function useBtwComposerFocus(
  active: boolean,
  pendingQuote: string | null,
  inputRef: React.RefObject<HTMLTextAreaElement | null>,
) {
  const lastFocusedQuoteRef = useRef<string | null>(null);
  useEffect(() => {
    if (!pendingQuote) { lastFocusedQuoteRef.current = null; return; }
    if (active && lastFocusedQuoteRef.current !== pendingQuote) {
      lastFocusedQuoteRef.current = pendingQuote;
      inputRef.current?.focus();
    }
  }, [active, pendingQuote, inputRef]);
}

export function isBtwEnterSubmit(
  event: KeyboardEvent<HTMLTextAreaElement>,
  composing: boolean,
  isMobileTouch?: boolean,
): boolean {
  return shouldSubmitComposerOnEnter(event, composing, isMobileTouch);
}

function BtwActionButton(props: {
  readonly loading: boolean;
  readonly canSubmit: boolean;
  readonly onSubmit: () => void;
  readonly onStop: () => void;
}) {
  if (props.loading) {
    return (
      <button type="button" className="mbot-btw-composer__stop" aria-label="停止侧边追问" data-testid="btw-stop-btn" onClick={props.onStop}>
        <Square size={12} aria-hidden="true" />
      </button>
    );
  }
  return (
    <button type="button" className="mbot-btw-composer__send" disabled={!props.canSubmit} aria-label="发送侧边追问" data-testid="btw-send-btn" onClick={props.onSubmit}>
      <ArrowUp size={14} aria-hidden="true" />
    </button>
  );
}

function BtwBottomInput(props: {
  readonly active: boolean;
  readonly loading: boolean;
  readonly draft: string;
  readonly onDraftChange: (value: string) => void;
  readonly inputRef: React.RefObject<HTMLTextAreaElement | null>;
  readonly pendingQuote: string | null;
  readonly onClearQuote: () => void;
  readonly onSubmit: (text: string) => void;
  readonly onStop: () => void;
}) {
  const composingRef = useRef(false);
  const isMobileTouch = isMobileTouchComposerRuntime();
  useBtwComposerFocus(props.active, props.pendingQuote, props.inputRef);
  useAutoResizeTextarea(props.inputRef, props.draft, 120);
  const canSubmit = props.draft.trim().length > 0 && !props.loading;
  const placeholder = props.pendingQuote ? '针对选中内容追问（不进入主对话历史）…' : '顺便问一句（不进入主对话历史）…';
  const submit = () => {
    const trimmed = props.draft.trim();
    if (!trimmed || props.loading) return;
    props.onDraftChange('');
    if (props.pendingQuote) props.onClearQuote();
    props.onSubmit(formatSideQuestionWithQuote(props.pendingQuote ?? '', trimmed));
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isBtwEnterSubmit(event, composingRef.current, isMobileTouch)) { event.preventDefault(); submit(); }
  };
  return (
    <div className="mbot-btw-composer">
      {props.pendingQuote ? <BtwStagedQuoteBanner quote={props.pendingQuote} onClear={props.onClearQuote} /> : null}
      <div className="mbot-btw-composer__box">
        <textarea
          ref={props.inputRef} className="mbot-btw-composer__input" rows={1} value={props.draft} placeholder={placeholder}
          enterKeyHint={resolveComposerEnterKeyHint(isMobileTouch)}
          aria-label="侧边追问输入框" data-testid="btw-input"
          onChange={(e) => props.onDraftChange(e.target.value)} onKeyDown={handleKeyDown}
          onCompositionStart={() => { composingRef.current = true; }} onCompositionEnd={() => { composingRef.current = false; }}
        />
        <BtwActionButton loading={props.loading} canSubmit={canSubmit} onSubmit={submit} onStop={props.onStop} />
      </div>
    </div>
  );
}

function BtwErrorBanner({ error, onDismiss }: { readonly error: string; readonly onDismiss: () => void }) {
  return (
    <div className="mbot-btw-error" role="alert" data-testid="btw-error-banner">
      <span>{error}</span>
      <button type="button" className="mbot-btw-error__close" aria-label="关闭错误提示" onClick={onDismiss}>
        <X size={12} aria-hidden="true" />
      </button>
    </div>
  );
}

function BtwFeedBody(props: {
  readonly conversationId: string;
  readonly baseUrl: string;
  readonly convState: typeof EMPTY_BTW_CONVERSATION_STATE;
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
          key={item.id} item={item} conversationId={conversationId} busy={convState.loading}
          onRegenerate={() => { void regenerateSideQuestionItem(conversationId, item.id, { baseUrl }); }}
          onDelete={() => deleteSideQuestionItem(conversationId, item.id)}
        />
      ))}
      {convState.loading && convState.pendingQuestion ? (
        <BtwPendingCard
          question={convState.pendingQuestion} streamingAnswer={convState.streamingAnswer}
          streamingModel={convState.streamingModel} startedAtMs={convState.startedAtMs}
        />
      ) : null}
      {hasFailedCard ? (
        <BtwFailedCard
          question={convState.failedQuestion!} error={convState.error!}
          onRetry={() => { void retryLastSideQuestion(conversationId, { baseUrl }); }}
          onRestore={props.onRestoreFailed} onDismiss={() => dismissBtwError(conversationId)}
        />
      ) : null}
    </>
  );
}

function BtwConversationPanel({ active, conversationId, baseUrl }: { readonly active: boolean; readonly conversationId: string; readonly baseUrl: string }) {
  const btwState = useBtwStore();
  const convState = btwState.byConv[conversationId] ?? EMPTY_BTW_CONVERSATION_STATE;
  const [draft, setDraft] = useState('');
  const feedRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const hasFailedCard = Boolean(!convState.loading && convState.failedQuestion && convState.error);
  const isEmpty = convState.items.length === 0 && !convState.loading && !hasFailedCard;

  useEffect(() => {
    if (active && feedRef.current) feedRef.current.scrollTop = feedRef.current.scrollHeight;
  }, [active, convState.items.length, convState.loading, convState.streamingAnswer, hasFailedCard]);

  const handleSelectChip = (prompt: string) => {
    if (convState.pendingQuote) { setDraft(prompt); inputRef.current?.focus(); return; }
    void submitSideQuestion(conversationId, prompt, { baseUrl });
  };
  const handleRestoreFailed = () => {
    if (convState.failedQuestion) setDraft(convState.failedQuestion);
    clearFailedSideQuestion(conversationId);
    inputRef.current?.focus();
  };

  return (
    <div className="mbot-btw-panel" data-btw-card={active ? 'active' : undefined}>
      <BtwContextToolbar
        conversationId={conversationId} itemCount={convState.items.length} selectedModel={convState.selectedModel}
        clearDisabled={isEmpty} onClear={() => clearSideQuestions(conversationId)}
      />
      <div ref={feedRef} className="mbot-btw-feed" data-testid="btw-feed">
        <BtwFeedBody
          conversationId={conversationId} baseUrl={baseUrl} convState={convState} isEmpty={isEmpty}
          hasFailedCard={hasFailedCard} onSelectChip={handleSelectChip} onRestoreFailed={handleRestoreFailed}
        />
      </div>
      {convState.error && !hasFailedCard ? <BtwErrorBanner error={convState.error} onDismiss={() => dismissBtwError(conversationId)} /> : null}
      <BtwBottomInput
        active={active} loading={convState.loading} draft={draft} onDraftChange={setDraft} inputRef={inputRef}
        pendingQuote={convState.pendingQuote ?? null} onClearQuote={() => clearSideQuestionQuote(conversationId)}
        onSubmit={(text) => { void submitSideQuestion(conversationId, text, { baseUrl }); }}
        onStop={() => abortSideQuestion(conversationId)}
      />
    </div>
  );
}

export function RightSidebarBtwTab({ active, conversationId, baseUrl }: RightSidebarBtwTabProps) {
  return (
    <div className="mbot-rs-tabpanel" style={{ display: active ? 'flex' : 'none' }} data-testid="right-sidebar-panel-btw">
      {!conversationId ? (
        <div className="mbot-hub-empty">请先选择一个对话以开始侧边追问</div>
      ) : (
        <BtwConversationPanel active={active} conversationId={conversationId} baseUrl={baseUrl} />
      )}
    </div>
  );
}
