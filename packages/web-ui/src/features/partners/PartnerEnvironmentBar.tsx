/**
 * Purpose: Cross-environment partner runtime switcher and on-demand SOUL.md/manifest.json/mcp.json resource diff bar.
 * Context: Mounted below PartnerHomeHeader when at least one remote server profile exists; avoids circular imports with PartnersView.
 * Exports/Usage: Export PartnerEnvironmentBar and PartnerEnvironmentBarProps from './PartnerEnvironmentBar.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/*, ./partnerEnvDiffModel.ts, ./partnerEnvBar.css.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowDownToLine, ArrowUpFromLine, Laptop, MessageSquare, RefreshCw, Server } from 'lucide-react';
import { Badge, Button, showToast, type BadgeTone } from '../../components/ui/index.ts';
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

const DIFF_STATUS_META: Record<PartnerResourceDiffStatus, { readonly label: string; readonly tone: BadgeTone }> = {
  identical: { label: '资源完全一致', tone: 'ok' },
  modified: { label: '存在资源差异', tone: 'warn' },
  missing_on_target: { label: '目标环境未部署', tone: 'info' },
  unreachable: { label: '无法连接', tone: 'danger' },
};

const ITEM_STATUS_BADGE: Record<PartnerResourceDiffItem['status'], { readonly label: string; readonly tone: BadgeTone }> = {
  same: { label: '一致', tone: 'ok' },
  changed: { label: '差异', tone: 'warn' },
  missing: { label: '缺失', tone: 'danger' },
};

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
  if (guideOnly) return '参考模板不可发起对话';
  if (comparing || !comparison) return '正在检查目标环境伙伴状态';
  if (comparison.status === 'missing_on_target') return '目标环境未部署该伙伴，请先推送资源';
  if (comparison.status === 'unreachable') return '无法连接目标环境';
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
  const ActiveIcon = p.activeTarget.isLocal ? Laptop : Server;
  return (
    <div className="mbot-partner-env-bar__row">
      <div className="mbot-partner-env-bar__active">
        <ActiveIcon size={14} aria-hidden="true" />
        <span className="mbot-partner-env-bar__active-label">当前环境</span>
        <span>{p.activeTarget.name}</span>
      </div>
      <div className="mbot-partner-env-bar__controls">
        <select
          className="mbot-partner-env-bar__select"
          aria-label="选择目标运行环境"
          value={p.selectedEnvId}
          disabled={p.busy}
          onChange={(e) => p.onSelectEnv(e.target.value)}
        >
          {p.targets.map((t) => (
            <option key={t.id} value={t.id}>
              {t.id === p.activeServerId ? `${t.name} (当前)` : t.name}
            </option>
          ))}
        </select>
        <Button type="button" variant="secondary" size="xs" loading={p.comparing} disabled={p.busy || p.selectedEnvId === p.activeServerId} onClick={p.onCompare}>
          <RefreshCw size={12} aria-hidden="true" />
          <span>对比版本</span>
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
  const anyBusy = p.busyAction !== null;
  const launchTooltip = resolveLaunchDisabledTooltip(p.comparison, p.guideOnly, p.comparing);
  const showPush = p.comparison?.status === 'modified' || p.comparison?.status === 'missing_on_target';
  const showPull = p.comparison?.status === 'modified' && !p.readOnly && p.comparison.targetDetail !== null;

  return (
    <div className="mbot-partner-env-diff__actions">
      <Button type="button" variant="primary" size="xs" loading={p.busyAction === 'launch'} disabled={anyBusy || Boolean(launchTooltip)} title={launchTooltip} data-testid="partner-launch-in-env-btn" onClick={p.onLaunch}>
        <MessageSquare size={12} aria-hidden="true" />
        <span>在该环境发起对话</span>
      </Button>
      {showPush ? (
        <Button type="button" variant="secondary" size="xs" loading={p.busyAction === 'push'} disabled={anyBusy || p.comparing} data-testid="partner-push-env-btn" onClick={p.onPush}>
          <ArrowUpFromLine size={12} aria-hidden="true" />
          <span>推送到目标环境</span>
        </Button>
      ) : null}
      {showPull ? (
        <Button type="button" variant="secondary" size="xs" loading={p.busyAction === 'pull'} disabled={anyBusy || p.comparing} data-testid="partner-pull-env-btn" onClick={p.onPull}>
          <ArrowDownToLine size={12} aria-hidden="true" />
          <span>从目标环境拉取</span>
        </Button>
      ) : null}
    </div>
  );
}

function PartnerEnvDiffItems({ items }: { readonly items: readonly PartnerResourceDiffItem[] }) {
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
              <Badge tone={itemMeta.tone} size="xs">{itemMeta.label}</Badge>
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
  if (p.isSameAsActive) {
    return (
      <div className="mbot-partner-env-diff" data-testid="partner-env-diff-card">
        <div className="mbot-partner-env-diff__head">
          <Badge tone="ok" size="xs">当前运行环境 · 版本 {formatShortFingerprint(p.detail.runtimeEpochSha256)}</Badge>
        </div>
        <p className="mbot-partner-env-diff__hint">在上方选择另一台设备，即可按需对比 SOUL.md、manifest.json 与 mcp.json 资源版本。</p>
      </div>
    );
  }
  const meta = p.comparison ? DIFF_STATUS_META[p.comparison.status] : null;
  return (
    <div className="mbot-partner-env-diff" data-testid="partner-env-diff-card">
      {p.comparing && !p.comparison ? <div className="mbot-partner-env-diff__hint">正在获取目标环境资源并对比版本…</div> : null}
      {p.comparison && meta ? (
        <>
          <div className="mbot-partner-env-diff__head">
            <Badge tone={meta.tone} size="xs">{meta.label}</Badge>
            <span className="mbot-partner-env-diff__sha">当前 {p.comparison.sourceFingerprint} ↔ 目标 {p.comparison.targetFingerprint ?? '无'}</span>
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
  const [busyAction, setBusyAction] = useState<BusyEnvAction>(null);
  const runAction = useCallback(async (kind: Exclude<BusyEnvAction, null>, failTitle: string, task: () => Promise<void>): Promise<void> => {
    setBusyAction(kind);
    try { await task(); }
    catch (err) { showToast({ kind: 'error', title: failTitle, detail: err instanceof Error ? err.message : String(err) }); }
    finally { setBusyAction(null); }
  }, []);

  const handleLaunch = useCallback(() => runAction('launch', '在目标环境发起对话失败', async () => {
    await launchPartnerInTargetEnv(p.effectiveTarget, p.partner);
    showToast({ kind: 'success', title: `已切换至 ${p.effectiveTarget.name} 并打开对话` });
  }), [p.effectiveTarget, p.partner, runAction]);

  const handlePush = useCallback(() => runAction('push', '推送伙伴资源失败', async () => {
    if (!p.comparison) return;
    await syncPartnerResourcesToEnvironment(p.effectiveTarget.baseUrl, p.detail, p.comparison.status === 'modified', p.effectiveTarget.authHeader);
    showToast({ kind: 'success', title: `已将「${p.partner.name}」推送到 ${p.effectiveTarget.name}` });
    await p.runCompare();
  }), [p, runAction]);

  const handlePull = useCallback(() => runAction('pull', '拉取伙伴资源失败', async () => {
    if (!p.comparison?.targetDetail || p.readOnly) return;
    await daemonStore.savePartner('edit', buildPartnerResourceUpsertPayload(p.comparison.targetDetail), p.partner.partnerId);
    await p.onSaved(p.partner.partnerId);
    showToast({ kind: 'success', title: `已从 ${p.effectiveTarget.name} 拉取并更新「${p.partner.name}」` });
    await p.runCompare();
  }), [p, runAction]);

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
  const state = usePartnerEnvCompareState(partner.partnerId, detail, initialTargetEnvId, initialComparison);
  const actions = usePartnerEnvBarActions({ partner, detail, readOnly, onSaved, effectiveTarget: state.effectiveTarget, comparison: state.comparison, runCompare: state.runCompare });
  if (state.profilesCount === 0) return null;

  return (
    <section className="mbot-partner-env-bar" data-testid="partner-env-bar" aria-label="伙伴运行环境与版本对比">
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
