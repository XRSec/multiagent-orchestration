/**
 * Purpose: 3-mode destination picker (bound/persistent/fresh), workspace directory selector, and UnifiedModelSelector fields for RoutineFormDialog.
 * Context: Extracted from RoutineFormDialog.tsx to keep dialog under 420 lines while unlocking partner/conversation rebinding and smart-route selection.
 * Exports/Usage: Export RoutinePartnerAndModelRow and RoutineDestinationSection from './RoutineDestinationAndModelFields.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../model-selector/index.ts, ../projects/index.ts, ./routineFormatters.ts.
 */
import { useEffect, useMemo, useState } from 'react';
import { FolderOpen, Search } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { createDaemonClient } from '../../api/daemonClient.ts';
import { Input, SegmentedControl, type SegmentedOption } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import type {
  ConversationRecord,
  RegisteredPartnerRecord,
  RoutineRunMode,
  TopicThreadRecord,
} from '../../types/index.ts';
import { harvestWorkspaceOptions, type WorkspaceOption } from '../home/homeWorkspacePathFilter.ts';
import { UnifiedModelSelector, type UnifiedModelSelectionPatch } from '../model-selector/index.ts';
import { projectStore, useProjectStore } from '../projects/index.ts';
import {
  buildBoundConversationChangePatch,
  filterSelectableRoutineConversations,
  formatRoutineConversationOptionLabel,
  isSelectableRoutineConversation,
  type RoutineFormState,
} from './routineFormatters.ts';
import './routineFormExtras.css';

function PartnerSelectField(props: {
  partnerId: string;
  partners: readonly RegisteredPartnerRecord[];
  onSelect: (partnerId: string) => void;
}) {
  const { t } = useTranslation('routines');
  return (
    <label className="mbot-routine-field">
      <span className="mbot-routine-field__label">{t('routines.form.partnerLabel')}</span>
      <select className="mbot-routine-select" value={props.partnerId} onChange={(e) => props.onSelect(e.target.value)}>
        {props.partners.length === 0 ? <option value="">{t('routines.form.noPartners')}</option> : null}
        {props.partners.map((p) => (
          <option key={p.partnerId} value={p.partnerId}>
            {p.name.trim() || p.partnerId}
          </option>
        ))}
      </select>
    </label>
  );
}

export function RoutinePartnerAndModelRow(props: {
  form: RoutineFormState;
  partners: readonly RegisteredPartnerRecord[];
  modelTouched: boolean;
  onPatch: (patch: Partial<RoutineFormState>) => void;
  onTouchModel: () => void;
}) {
  const { t } = useTranslation('routines');
  const handlePartnerChange = (partnerId: string): void => {
    const matched = props.partners.find((p) => p.partnerId === partnerId);
    const shouldSyncHarness = !props.modelTouched && !props.form.modelOverride && matched;
    props.onPatch({ partnerId, ...(shouldSyncHarness ? { harness: matched.defaultHarness } : {}) });
  };
  const handleModelChange = (next: UnifiedModelSelectionPatch): void => {
    props.onTouchModel();
    props.onPatch({ harness: next.engine, modelOverride: next.modelId, effortLevel: next.modelId ? next.effortLevel : null });
  };

  return (
    <div className="mbot-routine-field__row">
      <PartnerSelectField partnerId={props.form.partnerId} partners={props.partners} onSelect={handlePartnerChange} />
      <div className="mbot-routine-field">
        <span className="mbot-routine-field__label">{t('routines.form.modelLabel')}</span>
        <div className="mbot-routine-model-wrap">
          <UnifiedModelSelector
            engine={props.form.harness}
            modelId={props.form.modelOverride}
            effortLevel={props.form.effortLevel}
            engineFilter="all"
            allowNull={true}
            inheritTriggerLabel={t('routines.form.inheritModelTrigger')}
            inheritOptionLabel={t('routines.form.inheritModelOption')}
            placement="bottom"
            align="right"
            onChange={handleModelChange}
          />
        </div>
      </div>
    </div>
  );
}

function useFilteredBoundConversations(
  conversations: readonly ConversationRecord[],
  selectedId: string,
  searchQuery: string,
) {
  const filteredConvs = useMemo(
    () => filterSelectableRoutineConversations(conversations, searchQuery),
    [conversations, searchQuery],
  );
  const selectedOutsideFilter = useMemo(() => {
    if (!selectedId || filteredConvs.some((c) => c.id === selectedId)) return null;
    const match = conversations.find((c) => c.id === selectedId);
    return match && isSelectableRoutineConversation(match) ? match : null;
  }, [filteredConvs, conversations, selectedId]);
  return { filteredConvs, selectedOutsideFilter };
}

function useLazyConversationThreads(
  conversationId: string,
  enabled: boolean,
  threadsByConv: Record<string, TopicThreadRecord[]>,
): readonly TopicThreadRecord[] {
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const storeThreads = conversationId ? threadsByConv[conversationId] : undefined;
  const [loadedMap, setLoadedMap] = useState<Record<string, TopicThreadRecord[]>>({});

  useEffect(() => {
    if (!enabled || !conversationId || storeThreads !== undefined || loadedMap[conversationId] !== undefined) {
      return;
    }
    let cancelled = false;
    void createDaemonClient(daemonBaseUrl)
      .listThreads(conversationId)
      .then((list) => {
        if (!cancelled) setLoadedMap((prev) => ({ ...prev, [conversationId]: list }));
      })
      .catch(() => {
        if (!cancelled) setLoadedMap((prev) => ({ ...prev, [conversationId]: [] }));
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, conversationId, storeThreads, loadedMap, daemonBaseUrl]);

  return conversationId ? (storeThreads ?? loadedMap[conversationId] ?? []) : [];
}

function BoundConversationSelects(props: {
  form: RoutineFormState;
  filteredConvs: readonly ConversationRecord[];
  selectedOutsideFilter: ConversationRecord | null;
  threads: readonly TopicThreadRecord[];
  hasSearchQuery: boolean;
  onPatch: (patch: Partial<RoutineFormState>) => void;
}) {
  const { t } = useTranslation('routines');
  return (
    <div className="mbot-routine-field__row">
      <label className="mbot-routine-field">
        <span className="mbot-routine-field__label">{t('routines.form.targetConversationLabel')}</span>
        <select
          className="mbot-routine-select"
          value={props.form.conversationId}
          onChange={(e) => props.onPatch(buildBoundConversationChangePatch(props.form, e.target.value))}
        >
          {props.filteredConvs.length === 0 && !props.selectedOutsideFilter ? (
            <option value="">{props.hasSearchQuery ? t('routines.form.noMatchingConversations') : t('routines.form.noAvailableConversations')}</option>
          ) : null}
          {props.selectedOutsideFilter ? (
            <option value={props.selectedOutsideFilter.id}>{formatRoutineConversationOptionLabel(props.selectedOutsideFilter)}</option>
          ) : null}
          {props.filteredConvs.map((c) => (
            <option key={c.id} value={c.id}>{formatRoutineConversationOptionLabel(c)}</option>
          ))}
        </select>
      </label>
      <label className="mbot-routine-field">
        <span className="mbot-routine-field__label">{t('routines.form.targetThreadLabel')}</span>
        <select className="mbot-routine-select" value={props.form.threadId} onChange={(e) => props.onPatch({ threadId: e.target.value })}>
          <option value="">{t('routines.form.mainTimelineOption')}</option>
          {props.threads.map((tItem) => <option key={tItem.id} value={tItem.id}>#{tItem.title}</option>)}
        </select>
      </label>
    </div>
  );
}

function BoundConversationFields(props: {
  form: RoutineFormState;
  conversations: readonly ConversationRecord[];
  threadsByConv: Record<string, TopicThreadRecord[]>;
  onPatch: (patch: Partial<RoutineFormState>) => void;
}) {
  const { t } = useTranslation('routines');
  const [searchQuery, setSearchQuery] = useState('');
  const threads = useLazyConversationThreads(props.form.conversationId, true, props.threadsByConv);
  const { filteredConvs, selectedOutsideFilter } = useFilteredBoundConversations(
    props.conversations,
    props.form.conversationId,
    searchQuery,
  );

  return (
    <>
      <div className="mbot-routine-conv-search">
        <Search size={13} className="mbot-routine-conv-search__icon" aria-hidden="true" />
        <Input size="sm" aria-label={t('routines.form.searchConversationAria')} placeholder={t('routines.form.searchConversationPlaceholder')} value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} />
      </div>
      <BoundConversationSelects
        form={props.form}
        filteredConvs={filteredConvs}
        selectedOutsideFilter={selectedOutsideFilter}
        threads={threads}
        hasSearchQuery={Boolean(searchQuery.trim())}
        onPatch={props.onPatch}
      />
    </>
  );
}

function useRoutineWorkspaceOptions(
  conversations: readonly ConversationRecord[],
  cwd: string,
): { defaultCwd: string; workspaceOptions: readonly WorkspaceOption[] } {
  const defaultCwd = useDaemonStore((s) => s.settings.defaultCwd);
  const stateDir = useDaemonStore((s) => s.health?.stateDir ?? null);
  const projects = useProjectStore((s) => s.projects);
  const projectLoaded = useProjectStore((s) => s.loaded);
  const projectLoading = useProjectStore((s) => s.loading);

  useEffect(() => {
    if (!projectLoaded && !projectLoading) void projectStore.refreshProjects();
  }, [projectLoaded, projectLoading]);

  const workspaceOptions = useMemo(
    () => harvestWorkspaceOptions(conversations, null, cwd, defaultCwd, undefined, stateDir, projects),
    [conversations, cwd, defaultCwd, stateDir, projects],
  );
  return { defaultCwd, workspaceOptions };
}

function WorkspaceCwdFields(props: {
  cwd: string;
  conversations: readonly ConversationRecord[];
  onChangeCwd: (cwd: string) => void;
}) {
  const { t } = useTranslation('routines');
  const { defaultCwd, workspaceOptions } = useRoutineWorkspaceOptions(props.conversations, props.cwd);
  const matchedOptionValue = workspaceOptions.some((o) => o.cwd === props.cwd.trim()) ? props.cwd.trim() : '';

  return (
    <div className="mbot-routine-cwd-stack">
      <label className="mbot-routine-field">
        <span className="mbot-routine-field__label mbot-routine-cwd-label-row">
          <FolderOpen size={12} aria-hidden="true" />
          <span>{t('routines.form.cwdLabel')}</span>
        </span>
        <select
          className="mbot-routine-select"
          aria-label={t('routines.form.selectKnownCwdAria')}
          value={matchedOptionValue}
          onChange={(e) => { if (e.target.value) props.onChangeCwd(e.target.value); }}
        >
          <option value="">{t('routines.form.quickSelectCwdOption')}</option>
          {workspaceOptions.map((opt) => (
            <option key={opt.cwd} value={opt.cwd}>{opt.basename} ({opt.sourceHint}) · {opt.cwd}</option>
          ))}
        </select>
      </label>
      <Input
        size="sm"
        aria-label={t('routines.form.customCwdAria')}
        placeholder={defaultCwd ? t('routines.form.defaultCwdPlaceholder', { defaultCwd }) : t('routines.form.customCwdPlaceholder')}
        value={props.cwd}
        onChange={(e) => props.onChangeCwd(e.target.value)}
      />
    </div>
  );
}

export function RoutineDestinationSection(props: {
  form: RoutineFormState;
  conversations: readonly ConversationRecord[];
  threadsByConv: Record<string, TopicThreadRecord[]>;
  defaultCwd: string;
  onPatch: (patch: Partial<RoutineFormState>) => void;
}) {
  const { t } = useTranslation('routines');
  const runModeOptions: readonly SegmentedOption<RoutineRunMode>[] = [
    { value: 'bound', label: t('routines.form.runModes.bound') },
    { value: 'persistent', label: t('routines.form.runModes.persistent') },
    { value: 'fresh', label: t('routines.form.runModes.fresh') },
  ];
  const runModeHints: Record<RoutineRunMode, string> = {
    bound: t('routines.form.runModeHints.bound'),
    persistent: t('routines.form.runModeHints.persistent'),
    fresh: t('routines.form.runModeHints.fresh'),
  };
  const handleRunModeChange = (runMode: RoutineRunMode): void => {
    const firstConv = filterSelectableRoutineConversations(props.conversations)[0];
    const nextConvId = runMode === 'bound' && !props.form.conversationId ? (firstConv?.id ?? '') : props.form.conversationId;
    const nextCwd = runMode !== 'bound' && !props.form.cwd.trim() ? props.defaultCwd.trim() : props.form.cwd;
    props.onPatch({
      runMode,
      conversationId: nextConvId,
      cwd: nextCwd,
      ...(runMode === 'persistent' ? { persistentSession: true } : runMode === 'fresh' ? { persistentSession: false } : {}),
    });
  };

  return (
    <div className="mbot-routine-dest-card">
      <div className="mbot-routine-dest-card__head">
        <span className="mbot-routine-field__label">{t('routines.form.destinationLabel')}</span>
        <SegmentedControl fullWidth size="sm" ariaLabel={t('routines.form.runModeAria')} options={runModeOptions} value={props.form.runMode} onChange={handleRunModeChange} />
        <span className="mbot-routine-hint">{runModeHints[props.form.runMode]}</span>
      </div>
      {props.form.runMode === 'bound' ? (
        <BoundConversationFields form={props.form} conversations={props.conversations} threadsByConv={props.threadsByConv} onPatch={props.onPatch} />
      ) : (
        <WorkspaceCwdFields cwd={props.form.cwd} conversations={props.conversations} onChangeCwd={(cwd) => props.onPatch({ cwd })} />
      )}
    </div>
  );
}
