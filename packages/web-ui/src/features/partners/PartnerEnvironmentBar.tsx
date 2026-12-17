/**
 * Purpose: Cross-environment partner runtime switcher and on-demand SOUL.md/manifest.json/mcp.json resource diff bar.
 * Context: Mounted below PartnerHomeHeader when at least one remote server profile exists; avoids circular imports with PartnersView.
 * Exports/Usage: Export PartnerEnvironmentBar and PartnerEnvironmentBarProps from './PartnerEnvironmentBar.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/*, ./partnerEnvDiffModel.ts, ./partnerEnvBar.css.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDownToLine, ArrowUpFromLine, Laptop, MessageSquare, RefreshCw, Server } from 'lucide-react';
import { Badge, Button, showToast, type BadgeTone } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { LOCAL_SERVER_ID, useServerProfilesStore } from '../../store/serverProfilesStore.ts';
import type { ConversationRecord, PartnerDetailRecord, RegisteredPartnerRecord } from '../../types/index.ts';
import { switchToLocalServer, switchToRemoteServer } from '../settings/remote/remoteServersModel.ts';
import { isDefaultPartnerId } from './partnerEditorModel.ts';
import {
  buildPartnerResourceUpsertPayload,
  comparePartnerResources,
  fetchPartnerDetailFromEnvironment,
  formatShortFingerprint,
  resolvePartnerEnvironmentTargets,
  syncPartnerResourcesToEnvironment,
  type PartnerEnvironmentComparison,
  type PartnerEnvironmentTarget,
  type PartnerResourceDiffItem,
  type PartnerResourceDiffStatus,
} from './partnerEnvDiffModel.ts';
import './partnerEnvBar.css';

export interface PartnerEnvironmentBarProps {
  readonly partner: RegisteredPartnerRecord;
  readonly detail: PartnerDetailRecord;
  readonly readOnly: boolean;
  readonly onSaved: (partnerId: string) => Promise<void>;
  readonly initialTargetEnvId?: string;
  readonly initialComparison?: PartnerEnvironmentComparison | null;
}

type DedicatedConversation = ConversationRecord & { dedicatedPartnerId?: string | null };
type BusyEnvAction = 'launch' | 'push' | 'pull' | null;

const DIFF_STATUS_META = {
  identical: { labelKey: 'env.status.identical', tone: 'ok' },
  modified: { labelKey: 'env.status.modified', tone: 'warn' },
  missing_on_target: { labelKey: 'env.status.missingOnTarget', tone: 'info' },
  unreachable: { labelKey: 'env.status.unreachable', tone: 'danger' },
} as const satisfies Record<PartnerResourceDiffStatus, { readonly labelKey: string; readonly tone: BadgeTone }>;

const ITEM_STATUS_BADGE = {
  same: { labelKey: 'env.itemStatus.same', tone: 'ok' },
  changed: { labelKey: 'env.itemStatus.changed', tone: 'warn' },
  missing: { labelKey: 'env.itemStatus.missing', tone: 'danger' },
} as const satisfies Record<PartnerResourceDiffItem['status'], { readonly labelKey: string; readonly tone: BadgeTone }>;

function findExistingDedicatedChat(conversations: readonly ConversationRecord[], partnerId: string): ConversationRecord | undefined {
  return conversations
    .filter((c) => !c.trashedAt)
    .find((conv) => {
      const dedicated = (conv as DedicatedConversation).dedicatedPartnerId;
      if (!dedicated) return false;
      return dedicated === partnerId || (isDefaultPartnerId(partnerId) && isDefaultPartnerId(dedicated));
    });
}

async function computeComparison(
  detail: PartnerDetailRecord,
  partnerId: string,
  target: PartnerEnvironmentTarget,
): Promise<PartnerEnvironmentComparison> {
  const res = await fetchPartnerDetailFromEnvironment(target.baseUrl, partnerId, target.authHeader);
  const meta = { envId: target.id, envName: target.name, baseUrl: target.baseUrl };
  if (res.ok) return comparePartnerResources(detail, res.detail, meta);
  if (res.notFound) return comparePartnerResources(detail, null, meta);
  return comparePartnerResources(detail, null, { ...meta, unreachableError: res.error });
}

async function launchPartnerInTargetEnv(target: PartnerEnvironmentTarget, partner: RegisteredPartnerRecord): Promise<void> {
  if (target.isLocal) await switchToLocalServer();
  else if (target.profile) await switchToRemoteServer(target.profile);
  const st = daemonStore.getState();
  const existing = findExistingDedicatedChat(st.conversations, partner.partnerId);
  if (existing) {
    await daemonStore.selectConversation(existing.id);
  } else {
    const matched = st.partners.find((p) => p.partnerId === partner.partnerId) ?? partner;
    const fallbackCwd = st.settings.defaultCwd.trim() || st.conversations.find((c) => c.cwd.trim().length > 0)?.cwd || '.';
    const normalizedId = isDefaultPartnerId(matched.partnerId) ? 'default' : matched.partnerId;
    await daemonStore.createConversation({
      kind: 'dm',
      title: matched.name || matched.partnerId,
      cwd: fallbackCwd,
      keepAlive: true,
      dedicatedPartnerId: normalizedId,
      members: [{ partnerId: normalizedId, harness: matched.defaultHarness, role: 'lead' }],
    });
  }
  daemonStore.closeSettings();
  daemonStore.setActiveNav('chat');
}

function resolveLaunchDisabledTooltip(
  comparison: PartnerEnvironmentComparison | null,
  guideOnly: boolean | undefined,
  comparing: boolean,
): string | undefined {
  if (guideOnly) return i18n.t('partners:env.launchDisabled.guideOnly');
  if (comparing || !comparison) return i18n.t('partners:env.launchDisabled.checking');
  if (comparison.status === 'missing_on_target') return i18n.t('partners:env.launchDisabled.missing');
  if (comparison.status === 'unreachable') return i18n.t('partners:env.launchDisabled.unreachable');
  return undefined;
}

interface PartnerEnvTargetRowProps {
  readonly activeServerId: string;
  readonly activeTarget: PartnerEnvironmentTarget;
  readonly targets: readonly PartnerEnvironmentTarget[];
  readonly selectedEnvId: string;
  readonly comparing: boolean;
  readonly busy: boolean;
  readonly onSelectEnv: (envId: string) => void;
  readonly onCompare: () => void;
}

function PartnerEnvTargetRow(p: PartnerEnvTargetRowProps) {
  const { t } = useTranslation('partners');
  const ActiveIcon = p.activeTarget.isLocal ? Laptop : Server;
  return (
    <div className="mbot-partner-env-bar__row">
      <div className="mbot-partner-env-bar__active">
        <ActiveIcon size={14} aria-hidden="true" />
        <span className="mbot-partner-env-bar__active-label">{t('env.currentEnvLabel')}</span>
        <span>{p.activeTarget.name}</span>
      </div>
      <div className="mbot-partner-env-bar__controls">
        <select
          className="mbot-partner-env-bar__select"
          aria-label={t('env.selectTargetAria')}
          value={p.selectedEnvId}
          disabled={p.busy}
          onChange={(e) => p.onSelectEnv(e.target.value)}
        >
          {p.targets.map((target) => (
            <option key={target.id} value={target.id}>
              {target.id === p.activeServerId ? t('env.currentEnvOption', { name: target.name }) : target.name}
            </option>
          ))}
        </select>
        <Button type="button" variant="secondary" size="xs" loading={p.comparing} disabled={p.busy || p.selectedEnvId === p.activeServerId} onClick={p.onCompare}>
          <RefreshCw size={12} aria-hidden="true" />
          <span>{t('env.compareVersions')}</span>
        </Button>
      </div>
    </div>
  );
}

interface PartnerEnvDiffActionsProps {
  readonly comparison: PartnerEnvironmentComparison | null;
  readonly guideOnly: boolean | undefined;
  readonly readOnly: boolean;
  readonly comparing: boolean;
  readonly busyAction: BusyEnvAction;
  readonly onLaunch: () => void;
  readonly onPush: () => void;
  readonly onPull: () => void;
}

function PartnerEnvDiffActions(p: PartnerEnvDiffActionsProps) {
  const { t } = useTranslation('partners');
  const anyBusy = p.busyAction !== null;
  const launchTooltip = resolveLaunchDisabledTooltip(p.comparison, p.guideOnly, p.comparing);
  const showPush = p.comparison?.status === 'modified' || p.comparison?.status === 'missing_on_target';
  const showPull = p.comparison?.status === 'modified' && !p.readOnly && p.comparison.targetDetail !== null;

  return (
    <div className="mbot-partner-env-diff__actions">
      <Button type="button" variant="primary" size="xs" loading={p.busyAction === 'launch'} disabled={anyBusy || Boolean(launchTooltip)} title={launchTooltip} data-testid="partner-launch-in-env-btn" onClick={p.onLaunch}>
        <MessageSquare size={12} aria-hidden="true" />
        <span>{t('env.launchInEnv')}</span>
      </Button>
      {showPush ? (
        <Button type="button" variant="secondary" size="xs" loading={p.busyAction === 'push'} disabled={anyBusy || p.comparing} data-testid="partner-push-env-btn" onClick={p.onPush}>
          <ArrowUpFromLine size={12} aria-hidden="true" />
          <span>{t('env.pushToTarget')}</span>
        </Button>
      ) : null}
      {showPull ? (
        <Button type="button" variant="secondary" size="xs" loading={p.busyAction === 'pull'} disabled={anyBusy || p.comparing} data-testid="partner-pull-env-btn" onClick={p.onPull}>
          <ArrowDownToLine size={12} aria-hidden="true" />
          <span>{t('env.pullFromTarget')}</span>
        </Button>
      ) : null}
    </div>
  );
}

function PartnerEnvDiffItems({ items }: { readonly items: readonly PartnerResourceDiffItem[] }) {
  const { t } = useTranslation('partners');
  return (
    <div className="mbot-partner-env-diff__items">
      {items.map((item) => {
        const itemMeta = ITEM_STATUS_BADGE[item.status];
        return (
          <div key={item.file} className="mbot-partner-env-diff__item">
            <span className="mbot-partner-env-diff__file">
              <span className={`mbot-partner-env-diff__dot mbot-partner-env-diff__dot--${item.status}`} aria-hidden="true" />
              <span>{item.file}</span>
            </span>
            <span className="mbot-partner-env-diff__summary">
              <span>{item.summary}</span>
              <Badge tone={itemMeta.tone} size="xs">{t(itemMeta.labelKey)}</Badge>
            </span>
          </div>
        );
      })}
    </div>
  );
}

interface PartnerEnvDiffCardProps extends PartnerEnvDiffActionsProps {
  readonly isSameAsActive: boolean;
  readonly detail: PartnerDetailRecord;
}

function PartnerEnvDiffCard(p: PartnerEnvDiffCardProps) {
  const { t } = useTranslation('partners');
  if (p.isSameAsActive) {
    return (
      <div className="mbot-partner-env-diff" data-testid="partner-env-diff-card">
        <div className="mbot-partner-env-diff__head">
          <Badge tone="ok" size="xs">{t('env.activeEnvVersionBadge', { sha: formatShortFingerprint(p.detail.runtimeEpochSha256) })}</Badge>
        </div>
        <p className="mbot-partner-env-diff__hint">{t('env.activeEnvHint')}</p>
      </div>
    );
  }
  const meta = p.comparison ? DIFF_STATUS_META[p.comparison.status] : null;
  return (
    <div className="mbot-partner-env-diff" data-testid="partner-env-diff-card">
      {p.comparing && !p.comparison ? <div className="mbot-partner-env-diff__hint">{t('env.comparingHint')}</div> : null}
      {p.comparison && meta ? (
        <>
          <div className="mbot-partner-env-diff__head">
            <Badge tone={meta.tone} size="xs">{t(meta.labelKey)}</Badge>
            <span className="mbot-partner-env-diff__sha">{t('env.shaComparison', { source: p.comparison.sourceFingerprint, target: p.comparison.targetFingerprint ?? t('env.missingShaFallback') })}</span>
          </div>
          {p.comparison.error ? <div className="mbot-partner-env-diff__error">{p.comparison.error}</div> : null}
          <PartnerEnvDiffItems items={p.comparison.items} />
        </>
      ) : null}
      <PartnerEnvDiffActions comparison={p.comparison} guideOnly={p.guideOnly} readOnly={p.readOnly} comparing={p.comparing} busyAction={p.busyAction} onLaunch={p.onLaunch} onPush={p.onPush} onPull={p.onPull} />
    </div>
  );
}

interface PartnerEnvActionInput {
  readonly partner: RegisteredPartnerRecord;
  readonly detail: PartnerDetailRecord;
  readonly readOnly: boolean;
  readonly onSaved: (partnerId: string) => Promise<void>;
  readonly effectiveTarget: PartnerEnvironmentTarget;
  readonly comparison: PartnerEnvironmentComparison | null;
  readonly runCompare: () => Promise<void>;
}

function usePartnerEnvBarActions(p: PartnerEnvActionInput) {
  const { t } = useTranslation('partners');
  const [busyAction, setBusyAction] = useState<BusyEnvAction>(null);
  const runAction = useCallback(async (kind: Exclude<BusyEnvAction, null>, failTitle: string, task: () => Promise<void>): Promise<void> => {
    setBusyAction(kind);
    try { await task(); }
    catch (err) { showToast({ kind: 'error', title: failTitle, detail: err instanceof Error ? err.message : String(err) }); }
    finally { setBusyAction(null); }
  }, []);

  const handleLaunch = useCallback(() => runAction('launch', t('env.toast.launchFailed'), async () => {
    await launchPartnerInTargetEnv(p.effectiveTarget, p.partner);
    showToast({ kind: 'success', title: t('env.toast.launchSuccess', { env: p.effectiveTarget.name }) });
  }), [p.effectiveTarget, p.partner, runAction, t]);

  const handlePush = useCallback(() => runAction('push', t('env.toast.pushFailed'), async () => {
    if (!p.comparison) return;
    await syncPartnerResourcesToEnvironment(p.effectiveTarget.baseUrl, p.detail, p.comparison.status === 'modified', p.effectiveTarget.authHeader);
    showToast({ kind: 'success', title: t('env.toast.pushSuccess', { name: p.partner.name, env: p.effectiveTarget.name }) });
    await p.runCompare();
  }), [p, runAction, t]);

  const handlePull = useCallback(() => runAction('pull', t('env.toast.pullFailed'), async () => {
    if (!p.comparison?.targetDetail || p.readOnly) return;
    await daemonStore.savePartner('edit', buildPartnerResourceUpsertPayload(p.comparison.targetDetail), p.partner.partnerId);
    await p.onSaved(p.partner.partnerId);
    showToast({ kind: 'success', title: t('env.toast.pullSuccess', { name: p.partner.name, env: p.effectiveTarget.name }) });
    await p.runCompare();
  }), [p, runAction, t]);

  return { busyAction, handleLaunch, handlePush, handlePull };
}

function usePartnerEnvCompareState(
  partnerId: string,
  detail: PartnerDetailRecord,
  initialTargetEnvId?: string,
  initialComparison?: PartnerEnvironmentComparison | null,
) {
  const { activeServerId, profiles } = useServerProfilesStore();
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const localBase = activeServerId === LOCAL_SERVER_ID && daemonBaseUrl ? daemonBaseUrl : undefined;
  const targets = useMemo(() => resolvePartnerEnvironmentTargets(profiles, localBase), [profiles, localBase]);
  const [selectedEnvId, setSelectedEnvId] = useState<string>(() => initialTargetEnvId ?? activeServerId);
  const [comparison, setComparison] = useState<PartnerEnvironmentComparison | null>(() => initialComparison ?? null);
  const [comparing, setComparing] = useState(false);

  const effectiveTarget = useMemo(() => targets.find((t) => t.id === selectedEnvId) ?? targets[0], [targets, selectedEnvId]);
  const activeTarget = useMemo(() => targets.find((t) => t.id === activeServerId) ?? targets[0], [targets, activeServerId]);

  useEffect(() => { if (!initialTargetEnvId) setSelectedEnvId(activeServerId); }, [activeServerId, initialTargetEnvId]);

  const runCompare = useCallback(async (): Promise<void> => {
    if (effectiveTarget.id === activeServerId) { setComparison(null); return; }
    setComparing(true);
    try { setComparison(await computeComparison(detail, partnerId, effectiveTarget)); }
    finally { setComparing(false); }
  }, [activeServerId, detail, effectiveTarget, partnerId]);

  useEffect(() => {
    if (initialComparison !== undefined && effectiveTarget.id === initialTargetEnvId) return;
    if (effectiveTarget.id === activeServerId) { setComparison(null); return; }
    let cancelled = false;
    setComparing(true);
    void computeComparison(detail, partnerId, effectiveTarget).then((next) => {
      if (!cancelled) { setComparison(next); setComparing(false); }
    });
    return () => { cancelled = true; };
  }, [activeServerId, detail, effectiveTarget, initialComparison, initialTargetEnvId, partnerId]);

  return { activeServerId, profilesCount: profiles.length, targets, activeTarget, effectiveTarget, comparison, comparing, setSelectedEnvId, setComparison, runCompare };
}

export function PartnerEnvironmentBar({ partner, detail, readOnly, onSaved, initialTargetEnvId, initialComparison }: PartnerEnvironmentBarProps) {
  const { t } = useTranslation('partners');
  const state = usePartnerEnvCompareState(partner.partnerId, detail, initialTargetEnvId, initialComparison);
  const actions = usePartnerEnvBarActions({ partner, detail, readOnly, onSaved, effectiveTarget: state.effectiveTarget, comparison: state.comparison, runCompare: state.runCompare });
  if (state.profilesCount === 0) return null;

  return (
    <section className="mbot-partner-env-bar" data-testid="partner-env-bar" aria-label={t('env.barAria')}>
      <PartnerEnvTargetRow
        activeServerId={state.activeServerId}
        activeTarget={state.activeTarget}
        targets={state.targets}
        selectedEnvId={state.effectiveTarget.id}
        comparing={state.comparing}
        busy={actions.busyAction !== null}
        onSelectEnv={(envId) => { state.setComparison(null); state.setSelectedEnvId(envId); }}
        onCompare={() => void state.runCompare()}
      />
      <PartnerEnvDiffCard
        isSameAsActive={state.effectiveTarget.id === state.activeServerId}
        detail={detail}
        comparison={state.comparison}
        comparing={state.comparing}
        guideOnly={partner.guideOnly}
        readOnly={readOnly}
        busyAction={actions.busyAction}
        onLaunch={() => void actions.handleLaunch()}
        onPush={() => void actions.handlePush()}
        onPull={() => void actions.handlePull()}
      />
    </section>
  );
}
