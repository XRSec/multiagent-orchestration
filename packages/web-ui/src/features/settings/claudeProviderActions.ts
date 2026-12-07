/**
 * Purpose: Async daemonStore mutation helpers for ClaudeProviderEditor (model fetching, saving/activating, deleting, and local/env imports).
 * Context: Extracted from ClaudeProviderEditor.tsx to keep UI components concise and well within line limits.
 * Exports/Usage: Export async provider editor actions from './claudeProviderActions.ts'.
 * Prerequisites: ../../store/daemonStore.ts, ./claudeProviderModel.ts, ../../types/index.ts.
 */
import type { Dispatch, SetStateAction } from 'react';
import { daemonStore } from '../../store/daemonStore.ts';
import type { ClaudeProviderProfile } from '../../types/index.ts';
import {
  buildFetchModelsInput,
  draftToClaudeProviderProfile,
  mergeFetchedClaudeModels,
  profileToClaudeProviderDraft,
  validateClaudeProviderDraft,
  type ClaudeProviderDraft,
} from './claudeProviderModel.ts';

export type EditorFeedback = { readonly tone: 'ok' | 'danger'; readonly text: string } | null;

export async function fetchClaudeModelsForDraft(
  draft: ClaudeProviderDraft,
  setDraft: Dispatch<SetStateAction<ClaudeProviderDraft>>,
  setFetching: (v: boolean) => void,
  setFeedback: (fb: EditorFeedback) => void,
): Promise<void> {
  const input = buildFetchModelsInput(draft);
  if (!input.baseUrl) {
    setFeedback({ tone: 'danger', text: '请先填写 Base URL 再拉取模型列表。' });
    return;
  }
  setFetching(true);
  setFeedback(null);
  try {
    const res = await daemonStore.fetchClaudeProviderModels(input);
    const merged = mergeFetchedClaudeModels(draft.models, res.models);
    setDraft((prev) => ({ ...prev, models: merged }));
    setFeedback({ tone: 'ok', text: `已从端点拉取 ${res.models.length} 个模型，当前共 ${merged.length} 个。` });
  } catch (err) {
    setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : '拉取模型列表失败。' });
  } finally {
    setFetching(false);
  }
}

export async function saveAndActivateDraft(
  draft: ClaudeProviderDraft,
  setSaving: (v: boolean) => void,
  setFeedback: (fb: EditorFeedback) => void,
  onSaved?: (profile: ClaudeProviderProfile, activated: boolean) => void,
): Promise<void> {
  const errText = validateClaudeProviderDraft(draft);
  if (errText) {
    setFeedback({ tone: 'danger', text: errText });
    return;
  }
  setSaving(true);
  setFeedback(null);
  try {
    const payload = draftToClaudeProviderProfile(draft);
    await daemonStore.saveClaudeProvider(payload);
    await daemonStore.activateClaudeProvider(payload.id);
    onSaved?.(payload, true);
  } catch (err) {
    setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : '保存并激活供应商失败。' });
  } finally {
    setSaving(false);
  }
}

export async function deleteProviderProfile(
  profile: ClaudeProviderProfile,
  setSaving: (v: boolean) => void,
  setFeedback: (fb: EditorFeedback) => void,
  onDeleted?: (profile: ClaudeProviderProfile) => void,
): Promise<void> {
  setSaving(true);
  setFeedback(null);
  try {
    await daemonStore.deleteClaudeProvider(profile.id);
    onDeleted?.(profile);
  } catch (err) {
    setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : '删除供应商失败。' });
  } finally {
    setSaving(false);
  }
}

export async function applyLocalProviderToDraft(
  providerId: string,
  name: string,
  setDraft: Dispatch<SetStateAction<ClaudeProviderDraft>>,
  setSaving: (v: boolean) => void,
  setFeedback: (fb: EditorFeedback) => void,
  onImported?: (profile: ClaudeProviderProfile) => void,
): Promise<void> {
  setSaving(true);
  setFeedback(null);
  try {
    await daemonStore.applyClaudeProviderConfig({ providerId });
    const snap = await daemonStore.loadClaudeProviders();
    const imported = snap.providers.find((p) => p.id === providerId || p.id === snap.activeProviderId) ?? null;
    if (imported) {
      setDraft(profileToClaudeProviderDraft(imported));
      onImported?.(imported);
    }
    setFeedback({ tone: 'ok', text: `已导入本机配置「${name}」。` });
  } catch (err) {
    setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : '导入本机配置失败。' });
  } finally {
    setSaving(false);
  }
}

export async function applyDirectSnippetConfig(
  rawSnippet: string,
  setSaving: (v: boolean) => void,
  setFeedback: (fb: EditorFeedback) => void,
  onApplied?: (activeProviderId: string | null) => void,
): Promise<void> {
  setSaving(true);
  setFeedback(null);
  try {
    await daemonStore.applyClaudeProviderConfig({ rawSnippet });
    const snap = await daemonStore.loadClaudeProviders().catch(() => null);
    setFeedback({ tone: 'ok', text: '已直接应用环境变量覆盖。' });
    onApplied?.(snap?.activeProviderId ?? null);
  } catch (err) {
    setFeedback({ tone: 'danger', text: err instanceof Error ? err.message : '应用环境变量失败。' });
  } finally {
    setSaving(false);
  }
}
