/** Purpose: Build model selector props for the main composer and isolated topic composers.
 * Context: Inherited models stay unpinned when changing only effort or UltraCode.
 * Usage: useComposerRuntimeSlot inside the footer selector. */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { readConversationRuntime, type ConversationRecord, type UpdateConversationRuntimeConfigInput } from '../../types/index.ts';
import type { UnifiedModelSelectionPatch, UnifiedModelSelectorProps } from '../model-selector/index.ts';
import { formatCatalogOrRouteLabel } from '../partners/partnerSettingsModel.ts';
import { resolveDefaultModeAvailability, type ProviderAvailabilityContext } from '../settings/providerAvailability.ts';

function useStoreAvailabilityCtx(): ProviderAvailabilityContext {
  const claudeProviders = useDaemonStore((s) => s.claudeProviders);
  const activeClaudeProviderId = useDaemonStore((s) => s.activeClaudeProviderId);
  const agyAccounts = useDaemonStore((s) => s.agyAccounts);
  const agyApiProviders = useDaemonStore((s) => s.agyApiProviders);
  const agyStatus = useDaemonStore((s) => s.enginesStatus.agy);
  return { claudeProviders, activeClaudeProviderId, agyAccounts, agyStatus, agyApiProviders };
}

function pickEffectiveDefaultModelId(
  leadPartner: { readonly defaultModel?: string | null; readonly model?: string | null } | undefined,
  defaultStartupModel: string | null | undefined,
): string {
  return leadPartner?.defaultModel?.trim() || leadPartner?.model?.trim() || defaultStartupModel?.trim() || '';
}

function composeDefaultLabel(t: ReturnType<typeof useTranslation<'composer'>>['t'], available: boolean, resolvedDefaultLabel: string | null) {
  return !available
    ? (resolvedDefaultLabel ? t('slot.defaultWithLabelUnavailable', { label: resolvedDefaultLabel }) : t('slot.defaultUnavailable'))
    : (resolvedDefaultLabel ? t('slot.defaultWithLabel', { label: resolvedDefaultLabel }) : t('slot.followDefault'));
}

function useComposerSlotDefaults(
  conversation: ConversationRecord,
  rtCfg: ReturnType<typeof readConversationRuntime>,
) {
  const { t } = useTranslation('composer');
  const partners = useDaemonStore((s) => s.partners);
  const smartRoutes = useDaemonStore((s) => s.smartRoutes);
  const modelsCatalog = useDaemonStore((s) => s.modelsCatalog.models);
  const defaultStartupModel = useDaemonStore((s) => s.settings.defaultStartupModel);
  const defaultHarness = useDaemonStore((s) => s.settings.defaultHarness);
  const availabilityCtx = useStoreAvailabilityCtx();
  const leadMember = conversation.members.find((m) => m.role === 'lead') ?? conversation.members[0];
  const leadPartner = leadMember ? partners.find((p) => p.partnerId === leadMember.partnerId) : undefined;
  const fallbackHarness = rtCfg.harness ?? leadMember?.harness ?? leadPartner?.defaultHarness ?? defaultHarness;
  const effectiveDefaultModel = pickEffectiveDefaultModelId(leadPartner, defaultStartupModel);
  const defaultAvail = resolveDefaultModeAvailability({
    defaultStartupModel: effectiveDefaultModel || null,
    defaultHarness,
    smartRoutes,
    catalog: modelsCatalog,
    availabilityCtx,
  });
  const leadHarness = rtCfg.modelOverride ? fallbackHarness : defaultAvail.engine;
  const resolvedDefaultLabel = formatCatalogOrRouteLabel(effectiveDefaultModel, { smartRoutes, modelsCatalog });
  const inheritLabel = composeDefaultLabel(t, defaultAvail.available, resolvedDefaultLabel);
  const inheritedModelId = rtCfg.modelOverride || effectiveDefaultModel;
  const label = formatCatalogOrRouteLabel(inheritedModelId, { smartRoutes, modelsCatalog }) ?? t('slot.followDefault');
  return { leadHarness, inheritLabel, defaultUnavailable: !defaultAvail.available, inheritedModelId, label };
}

function modelPatch(next: UnifiedModelSelectionPatch, threadId: string | null) {
  if (threadId && next.modelId === null) return { modelOverride: null };
  return {
    modelOverride: next.modelId,
    effortLevel: next.effortLevel,
    ultracode: next.ultracode,
    ...(next.fastMode !== undefined ? { fastMode: next.fastMode } : {}),
    harness: next.engine,
  };
}

export function useThreadRuntime(conversationId: string, threadId: string | null) {
  return useDaemonStore((s) => {
    const threads = s.threadsByConv[conversationId];
    return threadId && Array.isArray(threads) ? threads.find((thread) => thread.id === threadId)?.runtimeConfig : undefined;
  });
}

export function useComposerRuntimeSlot(conversation: ConversationRecord, threadId: string | null) {
  const { t } = useTranslation('composer');
  const [error, setError] = useState<string | null>(null);
  const main = readConversationRuntime(conversation);
  const defaults = useComposerSlotDefaults(conversation, main);
  const local = useThreadRuntime(conversation.id, threadId);
  const save = (patch: UpdateConversationRuntimeConfigInput) => {
    setError(null);
    const request = threadId ? daemonStore.patchThreadRuntime(conversation.id, threadId, patch)
      : daemonStore.patchConversationRuntime(conversation.id, patch);
    void request.catch(() => setError(t('slot.saveFailed')));
  };
  const follow = t('slot.followMain', { label: defaults.label });
  const selector: UnifiedModelSelectorProps = {
    engine: local?.harness ?? defaults.leadHarness,
    modelId: threadId ? local?.modelOverride : main.modelOverride,
    effortLevel: local?.effortLevel ?? main.effortLevel,
    ultracode: local?.ultracode ?? main.ultracode,
    fastMode: local?.fastMode ?? main.fastMode,
    inheritTriggerLabel: threadId ? follow : defaults.inheritLabel,
    defaultUnavailable: threadId && main.modelOverride ? false : defaults.defaultUnavailable,
    onChange: (next) => save(modelPatch(next, threadId)),
    ...(threadId ? { portalAboveTrigger: true, inheritOptionLabel: follow, inheritedModelId: defaults.inheritedModelId,
      onQuickChange: save } : {}),
  };
  return { selector, error };
}
