/**
 * Purpose: T3-style 3-level route breadcrumbs with persistent Level-3 retention and Level-2 quick switcher popover.
 * Context: Replaces crowded header chips, remembers Level-3 routes when returning to Level-2, and offers ranked quick switching.
 * Exports/Usage: Export ConversationRouteBreadcrumbs and ConversationRouteBreadcrumbsProps from './ConversationRouteBreadcrumbs.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../../store/subagentRouteStore.ts.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, ChevronRight, Folder } from 'lucide-react';
import { useConversationCompanionPresence } from '../../api/companionClient.ts';
import { Badge } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import {
  isSubagentPaneResolvedTerminal,
  reconcileSubagentRouteOptions,
} from '../../store/runningTasksSelector.ts';
import {
  useResolvedSubagentStatuses,
  type ResolvedSubagentStatusEntry,
} from '../../store/subagentResolvedStatusStore.ts';
import {
  collectConversationSubagentOptions,
  resolveConversationBreadcrumbRoute,
  type SubagentRouteOption,
} from '../../store/subagentRouteModel.ts';
import { useSubagentRouteStore } from '../../store/subagentRouteStore.ts';
import {
  toScopeKey,
  type ActivePartnerTurn,
  type ConversationRecord,
  type ManagedHarnessRunRecord,
  type SubagentChildToolCall,
  type SubagentPaneEntry,
} from '../../types/index.ts';
import { resolveConversationOwningProject, useProjectStore } from '../projects/index.ts';
import { isSidebarGroupChat } from '../sidebar/sidebarGroupChats.ts';
import { SplitRightBreadcrumbButton } from '../split-pane/SplitPaneHeader.tsx';
import { ConversationHeaderProjectBadge, usePopoverDismiss } from './ConversationHeaderBadges.tsx';
import { extractGroupExtraDirs } from './GroupWorkspaceDirsSection.tsx';
import { SubagentBreadcrumbSwitcher } from './SubagentBreadcrumbSwitcher.tsx';

export interface ConversationRouteBreadcrumbsProps {
  conversation: ConversationRecord;
}

function getCwdBasename(cwd: string): string {
  const cleaned = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!cleaned) return '';
  const parts = cleaned.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? cleaned;
}

const DEDICATED_GROUP_WORKSPACE_RE = /(?:^|[\\/])workspaces[\\/]groups[\\/]conv_[^\\/]+[\\/]?$/i;

export function isDedicatedGroupWorkspacePath(cwd: string): boolean {
  return DEDICATED_GROUP_WORKSPACE_RE.test(cwd.trim());
}

function isToolCallNodeRunning(
  nodes: readonly SubagentChildToolCall[] | undefined,
  pathIds: readonly string[],
  depthIdx: number,
): boolean {
  if (!nodes || depthIdx >= pathIds.length) return false;
  const target = nodes.find((n) => n.toolCallId === pathIds[depthIdx]);
  if (!target) return false;
  if (depthIdx === pathIds.length - 1) {
    return target.status === 'running' || target.subagent?.status === 'running';
  }
  return isToolCallNodeRunning(target.subagent?.toolCalls, pathIds, depthIdx + 1);
}

function isTurnSubagentRunning(turn: ActivePartnerTurn, pane: SubagentPaneEntry): boolean {
  if (turn.status !== 'running') return false;
  const rootCall = turn.toolCalls[pane.rootToolCallId];
  if (!rootCall) return false;
  if (pane.pathToolCallIds.length <= 1) {
    return rootCall.status === 'running' || rootCall.subagent?.status === 'running';
  }
  return isToolCallNodeRunning(rootCall.subagent?.toolCalls, pane.pathToolCallIds, 1);
}

function isSubagentPaneRunning(
  pane: SubagentPaneEntry,
  activeTurns: Record<string, ActivePartnerTurn> | undefined,
  managedRuns: readonly ManagedHarnessRunRecord[] | undefined,
  resolvedStatuses: ReadonlyMap<string, ResolvedSubagentStatusEntry>,
): boolean {
  if (isSubagentPaneResolvedTerminal(pane, resolvedStatuses)) return false;
  if (pane.managedRunId) {
    return Boolean(managedRuns?.some((r) => r.runId === pane.managedRunId && r.status === 'running'));
  }
  if (!activeTurns) return false;
  return Object.values(activeTurns).some((turn) => isTurnSubagentRunning(turn, pane));
}

function openSubagentLineage(panes: readonly SubagentPaneEntry[]): void {
  const sorted = [...panes].sort((a, b) => a.depth - b.depth);
  for (const pane of sorted) daemonStore.openSubagentPane(pane);
}

function ActiveSubagentBreadcrumbItems({
  panes,
  activeTurns,
  managedRuns,
  resolvedStatuses,
}: {
  panes: readonly SubagentPaneEntry[];
  activeTurns: Record<string, ActivePartnerTurn> | undefined;
  managedRuns: readonly ManagedHarnessRunRecord[] | undefined;
  resolvedStatuses: ReadonlyMap<string, ResolvedSubagentStatusEntry>;
}) {
  const { t } = useTranslation('chat');
  return (
    <>
      {panes.map((pane, idx) => {
        const isLast = idx === panes.length - 1;
        const label = pane.roleLabel;
        const running = isSubagentPaneRunning(pane, activeTurns, managedRuns, resolvedStatuses);
        return (
          <span key={pane.paneId} className="mbot-crumb-segment">
            <ChevronRight size={13} className="mbot-crumb-sep" aria-hidden="true" />
            {isLast ? (
              <span className="mbot-crumb mbot-crumb--current" aria-current="page" title={label}>
                {running ? <span className="mbot-hub-dot mbot-hub-dot--pulse" aria-hidden="true" /> : null}
                <span className="mbot-crumb__text">{label}</span>
              </span>
            ) : (
              <button
                type="button"
                className="mbot-crumb mbot-crumb--link"
                title={t('header.returnLabel', { label })}
                onClick={() => daemonStore.closeSubagentPaneFromDepth(pane.depth + 1)}
              >
                <span className="mbot-crumb__text">{label}</span>
              </button>
            )}
          </span>
        );
      })}
    </>
  );
}

function RememberedSubagentBreadcrumbItems({
  panes,
  activeTurns,
  managedRuns,
  resolvedStatuses,
  onEnterSlice,
}: {
  panes: readonly SubagentPaneEntry[];
  activeTurns: Record<string, ActivePartnerTurn> | undefined;
  managedRuns: readonly ManagedHarnessRunRecord[] | undefined;
  resolvedStatuses: ReadonlyMap<string, ResolvedSubagentStatusEntry>;
  onEnterSlice: (slice: readonly SubagentPaneEntry[]) => void;
}) {
  const { t } = useTranslation('chat');
  return (
    <>
      {panes.map((pane, idx) => {
        const label = pane.roleLabel;
        const running = isSubagentPaneRunning(pane, activeTurns, managedRuns, resolvedStatuses);
        return (
          <span key={pane.paneId} className="mbot-crumb-segment">
            <ChevronRight size={13} className="mbot-crumb-sep mbot-crumb-sep--muted" aria-hidden="true" />
            <button
              type="button"
              className="mbot-crumb mbot-crumb--remembered"
              data-testid="remembered-subagent-crumb"
              title={t('header.returnRememberedSubagent', { label })}
              onClick={() => onEnterSlice(panes.slice(0, idx + 1))}
            >
              {running ? <span className="mbot-hub-dot mbot-hub-dot--pulse" aria-hidden="true" /> : null}
              <span className="mbot-crumb__text">{label}</span>
            </button>
          </span>
        );
      })}
    </>
  );
}

function BreadcrumbBackButton({ targetDepth }: { targetDepth: number }) {
  const { t } = useTranslation('chat');
  return (
    <button
      type="button"
      className="mbot-crumb-back-btn"
      data-testid="breadcrumb-back-btn"
      aria-label={t('header.backLevelAria')}
      title={t('header.backLevelTitle')}
      onClick={() => daemonStore.closeSubagentPaneFromDepth(targetDepth)}
    >
      <ArrowLeft size={14} aria-hidden="true" />
    </button>
  );
}

function useBreadcrumbRouteData(conversation: ConversationRecord) {
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const openSubagentPanes = useDaemonStore((s) => s.openSubagentPanes);
  const activeThreadId = useDaemonStore((s) => s.activeThreadId);
  const scopeKey = toScopeKey(conversation.id, activeThreadId);
  const activeTurns = useDaemonStore((s) => s.activeTurnsByScope[scopeKey]);
  const messages = useDaemonStore((s) => s.messagesByScope[scopeKey]);
  const managedRuns = useDaemonStore((s) => s.managedHarnessesByConv[conversation.id]);
  const companionSnapshot = useConversationCompanionPresence(conversation.id, { baseUrl: daemonBaseUrl });
  const routeState = useSubagentRouteStore();
  const resolvedStatuses = useResolvedSubagentStatuses();

  const rankedOptions = useMemo(() => {
    const rawOptions = collectConversationSubagentOptions({
      conversationId: conversation.id, threadId: activeThreadId, activeTurns, messages, managedRuns, companionSnapshot, conversation,
    });
    return reconcileSubagentRouteOptions(rawOptions, resolvedStatuses);
  }, [conversation, activeThreadId, activeTurns, messages, managedRuns, companionSnapshot, resolvedStatuses]);
  const route = useMemo(
    () => resolveConversationBreadcrumbRoute({
      conversationId: conversation.id, openSubagentPanes, routeState, rankedOptions,
    }),
    [conversation.id, openSubagentPanes, routeState, rankedOptions],
  );
  return { activeTurns, managedRuns, resolvedStatuses, rankedOptions, route };
}

function Level2ConvBreadcrumb({
  conversation,
  isL3Active,
  rankedOptions,
  selectedPane,
  switcherOpen,
  convWrapRef,
  onConvClick,
  onToggleSwitcher,
  onSelectOption,
}: {
  conversation: ConversationRecord;
  isL3Active: boolean;
  rankedOptions: readonly SubagentRouteOption[];
  selectedPane: SubagentPaneEntry | null;
  switcherOpen: boolean;
  convWrapRef: RefObject<HTMLDivElement | null>;
  onConvClick: () => void;
  onToggleSwitcher: () => void;
  onSelectOption: (option: SubagentRouteOption) => void;
}) {
  const { t } = useTranslation('chat');
  const hasOptions = rankedOptions.length > 0;
  const cls = `mbot-crumb mbot-crumb--conv${isL3Active ? ' mbot-crumb--link' : ' mbot-crumb--current'}${!isL3Active && hasOptions ? ' mbot-crumb--switchable' : ''}`;
  const title = isL3Active
    ? t('header.backMainTitle', { title: conversation.title })
    : hasOptions
      ? t('header.switchableTitle', { title: conversation.title })
      : conversation.title;
  return (
    <div ref={convWrapRef} className="mbot-crumb-conv-wrap">
      <button type="button" className={cls} title={title} aria-current={isL3Active ? undefined : 'page'} onClick={onConvClick}>
        <span className="mbot-crumb__text">{conversation.title}</span>
      </button>
      <SubagentBreadcrumbSwitcher
        options={rankedOptions}
        selectedPane={selectedPane}
        open={switcherOpen}
        onToggle={onToggleSwitcher}
        onSelectOption={onSelectOption}
      />
    </div>
  );
}

export interface ResolvedProjectCrumb {
  readonly label: string;
  readonly title: string;
}

export function resolveProjectLabel(conversation: ConversationRecord): ResolvedProjectCrumb {
  if (conversation.meta?.workspaceKind === 'dialogue') return { label: '', title: '' };
  if (isSidebarGroupChat(conversation)) return { label: '', title: '' };
  const isDedicatedPartner = Boolean(conversation.dedicatedPartnerId?.trim());
  if (isDedicatedPartner || !conversation.cwd) return { label: '', title: '' };
  if (!isDedicatedGroupWorkspacePath(conversation.cwd)) {
    return { label: getCwdBasename(conversation.cwd), title: conversation.cwd };
  }
  const extraDirs = extractGroupExtraDirs(conversation.meta);
  if (extraDirs.length === 0) return { label: '', title: '' };
  const primaryLabel = getCwdBasename(extraDirs[0]);
  if (!primaryLabel) return { label: '', title: '' };
  const label = extraDirs.length > 1 ? `${primaryLabel} +${extraDirs.length - 1}` : primaryLabel;
  return { label, title: extraDirs.join('\n') };
}

function ProjectCrumbSegment({
  conversation,
  cwd,
  label,
}: {
  conversation: ConversationRecord;
  cwd: string;
  label: string;
}) {
  const projects = useProjectStore((s) => s.projects);
  if (!label) return null;
  const ownership = resolveConversationOwningProject(conversation, projects);
  const extraDirs = isDedicatedGroupWorkspacePath(conversation.cwd) ? extractGroupExtraDirs(conversation.meta) : [];
  const multiDirOverride = extraDirs.length > 1 && ownership
    ? `${ownership.project.name} +${extraDirs.length - 1}`
    : undefined;
  const titleOverride = extraDirs.length > 1 ? cwd : undefined;

  return (
    <span className="mbot-crumb-segment mbot-crumb-segment--project">
      {ownership ? (
        <ConversationHeaderProjectBadge
          conversation={conversation}
          className="mbot-crumb--project"
          labelOverride={multiDirOverride}
          titleOverride={titleOverride}
        />
      ) : (
        <span className="mbot-crumb mbot-crumb--project" title={cwd}>
          <Folder size={13} className="mbot-crumb__icon" aria-hidden="true" />
          <span className="mbot-crumb__text">{label}</span>
        </span>
      )}
      <ChevronRight size={13} className="mbot-crumb-sep" aria-hidden="true" />
    </span>
  );
}

function ConversationStatusBadge({ conversation }: { conversation: ConversationRecord }) {
  const { t } = useTranslation('chat');
  if (conversation.trashedAt) return <Badge tone="danger" size="xs">{t('header.trashedBadge')}</Badge>;
  if (conversation.archivedAt) return <Badge tone="warn" size="xs">{t('header.archivedBadge')}</Badge>;
  return null;
}

function SubagentRouteTrail({
  isL3Active,
  activePanes,
  rememberedPanes,
  activeTurns,
  managedRuns,
  resolvedStatuses,
  onEnterSlice,
}: {
  isL3Active: boolean;
  activePanes: readonly SubagentPaneEntry[];
  rememberedPanes: readonly SubagentPaneEntry[];
  activeTurns: Record<string, ActivePartnerTurn> | undefined;
  managedRuns: readonly ManagedHarnessRunRecord[] | undefined;
  resolvedStatuses: ReadonlyMap<string, ResolvedSubagentStatusEntry>;
  onEnterSlice: (slice: readonly SubagentPaneEntry[]) => void;
}) {
  if (isL3Active) {
    return (
      <ActiveSubagentBreadcrumbItems
        panes={activePanes}
        activeTurns={activeTurns}
        managedRuns={managedRuns}
        resolvedStatuses={resolvedStatuses}
      />
    );
  }
  if (rememberedPanes.length === 0) return null;
  return (
    <RememberedSubagentBreadcrumbItems
      panes={rememberedPanes}
      activeTurns={activeTurns}
      managedRuns={managedRuns}
      resolvedStatuses={resolvedStatuses}
      onEnterSlice={onEnterSlice}
    />
  );
}

interface SourceGroupBackTarget {
  readonly groupId: string;
  readonly groupTitle: string;
  readonly sessionIdHint: string | null;
}

function resolveSourceGroupBackTarget(
  conversation: ConversationRecord,
  conversations: readonly ConversationRecord[],
): SourceGroupBackTarget | null {
  const rawId = conversation.meta?.sourceGroupId;
  if (typeof rawId !== 'string') return null;
  const groupId = rawId.trim();
  if (!groupId) return null;
  const liveTitle = conversations.find((c) => c.id === groupId)?.title?.trim();
  const metaTitle = typeof conversation.meta?.sourceGroupTitle === 'string' ? conversation.meta.sourceGroupTitle.trim() : '';
  const groupTitle = liveTitle || metaTitle || i18n.t('chat:header.sourceGroupFallback');
  const rawExt = conversation.meta?.sourceSessionExternalId;
  const sessionIdHint = typeof rawExt === 'string' && rawExt.trim() ? rawExt.trim() : null;
  return { groupId, groupTitle, sessionIdHint };
}

function SourceGroupBackButton({ target }: { target: SourceGroupBackTarget }) {
  const { t } = useTranslation('chat');
  const title = target.sessionIdHint
    ? t('header.backSourceGroupSession', { title: target.groupTitle, sessionId: target.sessionIdHint })
    : t('header.backSourceGroup', { title: target.groupTitle });
  return (
    <button
      type="button"
      className="mbot-crumb-back-btn"
      data-testid="source-group-back-btn"
      aria-label={t('header.backSourceGroupAria')}
      title={title}
      onClick={() => { void daemonStore.selectConversation(target.groupId); }}
    >
      <ArrowLeft size={14} aria-hidden="true" />
    </button>
  );
}

function SourceGroupCrumbSegment({ target }: { target: SourceGroupBackTarget }) {
  const { t } = useTranslation('chat');
  const title = target.sessionIdHint
    ? t('header.backSourceGroupSession', { title: target.groupTitle, sessionId: target.sessionIdHint })
    : t('header.backSourceGroup', { title: target.groupTitle });
  return (
    <span className="mbot-crumb-segment">
      <button
        type="button"
        className="mbot-crumb mbot-crumb--link"
        data-testid="source-group-crumb"
        title={title}
        onClick={() => { void daemonStore.selectConversation(target.groupId); }}
      >
        <span className="mbot-crumb__text">{target.groupTitle}</span>
      </button>
      <ChevronRight size={13} className="mbot-crumb-sep" aria-hidden="true" />
    </span>
  );
}

export function ConversationRouteBreadcrumbs({ conversation }: ConversationRouteBreadcrumbsProps) {
  const { t } = useTranslation('chat');
  const conversations = useDaemonStore((s) => s.conversations);
  const { activeTurns, managedRuns, resolvedStatuses, rankedOptions, route } = useBreadcrumbRouteData(conversation);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const convWrapRef = useRef<HTMLDivElement | null>(null);
  const closeSwitcher = useCallback(() => setSwitcherOpen(false), []);
  usePopoverDismiss(switcherOpen, convWrapRef, closeSwitcher);
  useEffect(() => { setSwitcherOpen(false); }, [conversation.id]);

  const sourceGroup = resolveSourceGroupBackTarget(conversation, conversations);
  const projectCrumb = resolveProjectLabel(conversation);
  const activeLast = route.activePanes[route.activePanes.length - 1] ?? null;
  const rememberedLast = route.rememberedPanes[route.rememberedPanes.length - 1] ?? null;
  const selectedPane = route.isL3Active ? activeLast : rememberedLast;

  const handleConvClick = (): void => {
    if (route.isL3Active) { setSwitcherOpen(false); daemonStore.clearSubagentPanes(); }
    else if (rankedOptions.length > 0) setSwitcherOpen((v) => !v);
  };
  const enterLineage = (slice: readonly SubagentPaneEntry[]): void => {
    setSwitcherOpen(false);
    openSubagentLineage(slice);
  };

  return (
    <nav className="mbot-breadcrumbs" aria-label={t('header.breadcrumbsAria')} data-testid="conversation-breadcrumbs">
      {activeLast ? <BreadcrumbBackButton targetDepth={activeLast.depth} /> : sourceGroup ? <SourceGroupBackButton target={sourceGroup} /> : null}
      {sourceGroup ? <SourceGroupCrumbSegment target={sourceGroup} /> : <ProjectCrumbSegment conversation={conversation} cwd={projectCrumb.title} label={projectCrumb.label} />}
      <Level2ConvBreadcrumb
        conversation={conversation} isL3Active={route.isL3Active} rankedOptions={rankedOptions}
        selectedPane={selectedPane} switcherOpen={switcherOpen} convWrapRef={convWrapRef}
        onConvClick={handleConvClick} onToggleSwitcher={() => setSwitcherOpen((v) => !v)}
        onSelectOption={(opt) => enterLineage(opt.lineage)}
      />
      <SubagentRouteTrail
        isL3Active={route.isL3Active} activePanes={route.activePanes} rememberedPanes={route.rememberedPanes}
        activeTurns={activeTurns} managedRuns={managedRuns} resolvedStatuses={resolvedStatuses}
        onEnterSlice={enterLineage}
      />
      {route.isL3Active ? <SplitRightBreadcrumbButton /> : null}
      <ConversationStatusBadge conversation={conversation} />
    </nav>
  );
}
