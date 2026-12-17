/**
 * Purpose: Cindy-style 2-pane Master-Detail Partners Settings View combining PartnerRosterRail, PartnerSettingsPanel, and CreatePartnerDialog.
 * Context: Mounted inside SettingsView ('partners' tab); preserves dedicatedPartnerId chat launch.
 * Exports/Usage: Export PartnersView from './PartnersView.tsx' or './index.ts'.
 * Prerequisites: React 19, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./PartnerRosterRail.tsx, ./PartnerSettingsPanel.tsx, ./CreatePartnerDialog.tsx.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type {
  BundledPartnerTemplateSummary,
  ConversationRecord,
  CreateConversationInput,
  PartnerDetailRecord,
  RegisteredPartnerRecord,
  RestoreBundledPartnersResult,
} from '../../types/index.ts';
import { getPartnerDisplayName } from '../sidebar/sidebarSelectors.ts';
import { formatPartnerNamesList, resolvePartnerDisplayName } from '../../utils/partnerDisplayName.ts';
import { isHiddenSourceSessionConversation } from '../sidebar/sidebarShortcutsModel.ts';
import { isDefaultPartnerId } from './partnerEditorModel.ts';
import { consumePartnerNavSelection, subscribePartnerNavTarget } from './partnerNavTarget.ts';
import { reconcileSelectedPartnerId } from './partnerSettingsModel.ts';
import {
  countPartnerCategories,
  filterPartnerRoster,
  type PartnerRosterCategory,
} from './partnerRosterModel.ts';
import { PartnerRosterRail } from './PartnerRosterRail.tsx';
import { PartnerSettingsPanel } from './PartnerSettingsPanel.tsx';
import { CreatePartnerDialog } from './CreatePartnerDialog.tsx';
import { RestoreBundledPartnersDialog } from './RestoreBundledPartnersDialog.tsx';
import './partnerEditor.css';
import './partners.css';

interface FeedbackBanner {
  readonly kind: 'ok' | 'danger';
  readonly message: string;
}

type DedicatedConversation = ConversationRecord & { dedicatedPartnerId?: string | null };
type DedicatedCreateInput = CreateConversationInput & { dedicatedPartnerId?: string | null };

function matchesDedicatedPartner(conv: DedicatedConversation, partnerId: string): boolean {
  if (isHiddenSourceSessionConversation(conv)) return false;
  const dedicated = conv.dedicatedPartnerId;
  if (!dedicated) return false;
  if (dedicated === partnerId) return true;
  return isDefaultPartnerId(partnerId) && isDefaultPartnerId(dedicated);
}

function findExistingDedicatedChat(
  conversations: readonly ConversationRecord[],
  partnerId: string,
): ConversationRecord | undefined {
  return conversations
    .filter((c) => !c.trashedAt && !isHiddenSourceSessionConversation(c))
    .find((c) => matchesDedicatedPartner(c, partnerId));
}

export async function openPartnerDedicatedChat(
  conversations: readonly ConversationRecord[],
  defaultCwd: string,
  partner: RegisteredPartnerRecord,
): Promise<void> {
  if (partner.guideOnly) return;
  const existing = findExistingDedicatedChat(conversations, partner.partnerId);
  if (existing) {
    await daemonStore.selectConversation(existing.id);
    daemonStore.closeSettings();
    daemonStore.setActiveNav('chat');
    return;
  }
  const fallbackCwd = defaultCwd.trim() || conversations.find((c) => c.cwd.trim().length > 0)?.cwd || '.';
  const normalizedId = isDefaultPartnerId(partner.partnerId) ? 'default' : partner.partnerId;
  const payload: DedicatedCreateInput = {
    kind: 'dm',
    title: getPartnerDisplayName(partner.partnerId, [partner]),
    cwd: fallbackCwd,
    keepAlive: true,
    dedicatedPartnerId: normalizedId,
    members: [{ partnerId: normalizedId, harness: partner.defaultHarness, role: 'lead' }],
  };
  await daemonStore.createConversation(payload);
  daemonStore.closeSettings();
}

export function usePartnerDetailLoader(selectedId: string | null) {
  const [detail, setDetail] = useState<PartnerDetailRecord | null>(null);
  const [loading, setLoading] = useState(false);

  const loadDetail = useCallback(async (partnerId: string | null): Promise<void> => {
    if (!partnerId) { setDetail(null); return; }
    setLoading(true);
    try {
      const rec = await daemonStore.fetchPartnerDetail(partnerId);
      setDetail(rec);
    } catch {
      setDetail(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  return { detail, loading, reloadDetail: () => loadDetail(selectedId) };
}

function formatRestoredBundledBanner(result: RestoreBundledPartnersResult): FeedbackBanner {
  if (result.restoredIds.length > 0) {
    return { kind: 'ok', message: `已恢复内置伙伴：${formatPartnerNamesList(result.restoredIds, daemonStore.getState().partners)}。` };
  }
  return { kind: 'ok', message: '未有需要恢复的内置伙伴（已存在项已保留）。' };
}

async function runResetBundledPartner(
  partner: RegisteredPartnerRecord,
  reloadDetail: () => Promise<void>,
  reloadBundled: () => Promise<void>,
  setReloading: (v: boolean) => void,
  setFeedback: (v: { kind: 'ok' | 'danger'; message: string } | null) => void,
): Promise<void> {
  setReloading(true);
  setFeedback(null);
  try {
    const result = await daemonStore.restoreBundledPartners({ partnerIds: [partner.partnerId], overwriteExisting: true });
    await Promise.all([reloadDetail(), reloadBundled()]);
    const label = resolvePartnerDisplayName(partner.partnerId, daemonStore.getState().partners, partner.name);
    setFeedback({ kind: 'ok', message: result.restoredIds.includes(partner.partnerId) ? `已重置内置伙伴「${label}」为默认配置。` : `未变更「${label}」。` });
  } catch (e) { setFeedback({ kind: 'danger', message: e instanceof Error ? e.message : String(e) }); }
  finally { setReloading(false); }
}

function usePartnersWorkspaceActions(
  selectedId: string | null,
  setSelectedId: (id: string | null) => void,
  reloadDetail: () => Promise<void>,
  reloadBundled: () => Promise<void>,
) {
  const conversations = useDaemonStore((s) => s.conversations);
  const defaultCwd = useDaemonStore((s) => s.settings.defaultCwd);
  const [reloading, setReloading] = useState(false);
  const [feedback, setFeedback] = useState<FeedbackBanner | null>(null);

  const handleReloadAll = async (): Promise<void> => {
    setReloading(true);
    setFeedback(null);
    try {
      await daemonStore.reloadPartners();
      await reloadDetail();
      setFeedback({ kind: 'ok', message: `伙伴目录已刷新，当前共 ${daemonStore.getState().partners.length} 位伙伴。` });
    } catch (err) { setFeedback({ kind: 'danger', message: err instanceof Error ? err.message : '热重载伙伴失败。' }); }
    finally { setReloading(false); }
  };

  const handleOpenChat = async (partner: RegisteredPartnerRecord): Promise<void> => {
    if (partner.guideOnly) return;
    try { await openPartnerDedicatedChat(conversations, defaultCwd, partner); }
    catch (err) { setFeedback({ kind: 'danger', message: err instanceof Error ? err.message : '打开专属对话失败。' }); }
  };

  const handleSaved = async (partnerId: string): Promise<void> => {
    if (partnerId === selectedId) await reloadDetail();
    setFeedback({ kind: 'ok', message: `已保存伙伴「${resolvePartnerDisplayName(partnerId, daemonStore.getState().partners)}」配置。` });
  };
  const handleDeleted = (partnerId: string): void => {
    const label = resolvePartnerDisplayName(partnerId, daemonStore.getState().partners);
    if (selectedId === partnerId) setSelectedId(null);
    void reloadBundled();
    setFeedback({ kind: 'ok', message: `已删除伙伴「${label}」。` });
  };

  const handleRestoredBundled = async (result: RestoreBundledPartnersResult): Promise<void> => {
    await Promise.all([reloadDetail(), reloadBundled()]);
    if (!selectedId && result.restoredIds[0]) setSelectedId(result.restoredIds[0]);
    setFeedback(formatRestoredBundledBanner(result));
  };

  const handleResetBundled = (partner: RegisteredPartnerRecord): Promise<void> =>
    runResetBundledPartner(partner, reloadDetail, reloadBundled, setReloading, setFeedback);

  return { reloading, feedback, setFeedback, handleReloadAll, handleOpenChat, handleSaved, handleDeleted, handleRestoredBundled, handleResetBundled };
}

function useBundledPartnersSummary() {
  const [items, setItems] = useState<BundledPartnerTemplateSummary[]>([]);
  const reloadBundled = useCallback(async (): Promise<void> => {
    try {
      const next = await daemonStore.listBundledPartners?.();
      if (next) setItems(next);
    } catch { /* ignore transient fetch errors */ }
  }, []);
  useEffect(() => { void reloadBundled(); }, [reloadBundled]);
  const bundledPartnerIds = useMemo(() => new Set(items.map((item) => item.id)), [items]);
  const deletedBundledCount = useMemo(() => items.filter((item) => !item.installed).length, [items]);
  return { bundledPartnerIds, deletedBundledCount, reloadBundled };
}

function usePartnersSplitController() {
  const partners = useDaemonStore((s) => s.partners);
  const { bundledPartnerIds, deletedBundledCount, reloadBundled } = useBundledPartnersSummary();
  const [searchQuery, setSearchQuery] = useState('');
  const [category, setCategory] = useState<PartnerRosterCategory>('all');
  const [selectedId, setSelectedId] = useState<string | null>(() => consumePartnerNavSelection());
  const [createModal, setCreateModal] = useState<{ open: boolean; cloneSource: PartnerDetailRecord | null }>({ open: false, cloneSource: null });
  const [restoreModal, setRestoreModal] = useState<{ open: boolean; mode: 'all' | 'deleted' }>({ open: false, mode: 'all' });

  const searchFiltered = useMemo(
    () => filterPartnerRoster(partners, { query: searchQuery, category: 'all', bundledIds: bundledPartnerIds }),
    [partners, searchQuery, bundledPartnerIds],
  );
  const categoryCounts = useMemo(
    () => countPartnerCategories(searchFiltered, bundledPartnerIds),
    [searchFiltered, bundledPartnerIds],
  );
  const filtered = useMemo(
    () => filterPartnerRoster(partners, { query: searchQuery, category, bundledIds: bundledPartnerIds }),
    [partners, searchQuery, category, bundledPartnerIds],
  );
  const effectiveSelectedId = useMemo(() => reconcileSelectedPartnerId(selectedId, filtered), [filtered, selectedId]);
  const selectedPartner = useMemo(() => partners.find((p) => p.partnerId === effectiveSelectedId) ?? null, [partners, effectiveSelectedId]);
  const detailState = usePartnerDetailLoader(effectiveSelectedId);
  const actions = usePartnersWorkspaceActions(effectiveSelectedId, setSelectedId, detailState.reloadDetail, reloadBundled);

  useEffect(() => subscribePartnerNavTarget(() => {
    const targetId = consumePartnerNavSelection();
    if (targetId) setSelectedId(targetId);
  }), []);

  useEffect(() => {
    if (effectiveSelectedId !== selectedId) setSelectedId(effectiveSelectedId);
  }, [effectiveSelectedId, selectedId]);

  return {
    partners, bundledPartnerIds, deletedBundledCount, filtered, searchQuery, setSearchQuery, category, setCategory, categoryCounts,
    effectiveSelectedId, setSelectedId, selectedPartner, createModal, setCreateModal, restoreModal, setRestoreModal, detailState, actions,
  };
}

export function PartnersView() {
  const vm = usePartnersSplitController();
  return (
    <section className="mbot-partners-cindy" aria-label="Partners Workshop">
      {vm.actions.feedback ? (
        <div className={`mbot-partners-banner mbot-partners-banner--${vm.actions.feedback.kind}`} role="status">
          <span>{vm.actions.feedback.message}</span>
          <Button variant="ghost" size="xs" onClick={() => vm.actions.setFeedback(null)}>关闭</Button>
        </div>
      ) : null}
      <div className="mbot-partners-split">
        <PartnerRosterRail
          partners={vm.filtered}
          totalCount={vm.partners.length}
          selectedId={vm.effectiveSelectedId}
          searchQuery={vm.searchQuery}
          reloading={vm.actions.reloading}
          category={vm.category}
          categoryCounts={vm.categoryCounts}
          bundledPartnerIds={vm.bundledPartnerIds}
          deletedBundledCount={vm.deletedBundledCount}
          onCategoryChange={vm.setCategory}
          onSearchChange={vm.setSearchQuery}
          onSelectPartner={vm.setSelectedId}
          onReload={() => void vm.actions.handleReloadAll()}
          onRestoreBundled={() => vm.setRestoreModal({ open: true, mode: 'all' })}
          onOpenDeletedBundled={() => vm.setRestoreModal({ open: true, mode: 'deleted' })}
          onCreatePartner={() => vm.setCreateModal({ open: true, cloneSource: null })}
          onOpenDedicatedChat={(p) => void vm.actions.handleOpenChat(p)}
        />
        <PartnerSettingsPanel partner={vm.selectedPartner} detail={vm.detailState.detail} isBundled={vm.selectedPartner ? vm.bundledPartnerIds.has(vm.selectedPartner.partnerId) : false} loading={vm.detailState.loading} reloading={vm.actions.reloading} onReload={() => void vm.actions.handleReloadAll()} onResetBundled={vm.actions.handleResetBundled} onOpenDedicatedChat={(p) => void vm.actions.handleOpenChat(p)} onClonePartner={(d) => vm.setCreateModal({ open: true, cloneSource: d })} onSaved={vm.actions.handleSaved} onDeleted={vm.actions.handleDeleted} />
      </div>
      <CreatePartnerDialog open={vm.createModal.open} cloneSource={vm.createModal.cloneSource} onClose={() => vm.setCreateModal({ open: false, cloneSource: null })} onCreated={(id) => { vm.setSelectedId(id); vm.actions.setFeedback({ kind: 'ok', message: `已创建伙伴 @${id}。` }); }} />
      <RestoreBundledPartnersDialog open={vm.restoreModal.open} mode={vm.restoreModal.mode} onClose={() => vm.setRestoreModal((prev) => ({ ...prev, open: false }))} onRestored={(res) => void vm.actions.handleRestoredBundled(res)} />
    </section>
  );
}
