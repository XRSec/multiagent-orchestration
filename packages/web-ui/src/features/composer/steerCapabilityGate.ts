/**
 * Purpose: Pure Steer capability & slash-command gate preventing invalid optimistic steer on non-steerable harnesses or /commands.
 * Context: Aligns MBot composer delivery routing with Paseo #13058 while keeping ComposerBar.tsx <= 495 lines and CC <= 10.
 * Exports/Usage: Export isSlashCommandDraft, doesHarnessSupportSteer, canOptimisticallySteer, resolveEffectiveDeliveryMode, resolveRunningTurnId, resolveSteerBlockedReason, resolveFooterSendControls.
 * Prerequisites: Node >= 22.18.0 ESM (erasableSyntaxOnly: true), ../../types/index.ts, ./composerModel.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type { ActivePartnerTurn, HarnessId, MessageDeliveryMode } from '../../types/index.ts';
import { resolveComposerSendCopy } from './composerModel.ts';

export interface SteerCapabilityInput {
  readonly draftText: string;
  readonly isRunning: boolean;
  readonly supportsSteer?: boolean;
  readonly activeTurnId?: string | null;
}

export interface EffectiveDeliveryModeInput extends SteerCapabilityInput {
  readonly requestedMode: MessageDeliveryMode;
}

export function isSlashCommandDraft(draftText: string): boolean {
  return draftText.trimStart().startsWith('/');
}

export function doesHarnessSupportSteer(harness?: HarnessId | string | null): boolean {
  return harness === 'claude-code';
}

export function resolveRunningTurnId(runningTurns: readonly ActivePartnerTurn[]): string | null {
  for (const turn of runningTurns) {
    if (turn.status === 'running' && typeof turn.turnId === 'string' && turn.turnId.trim().length > 0) {
      return turn.turnId.trim();
    }
  }
  return null;
}

export function canOptimisticallySteer(input: SteerCapabilityInput): boolean {
  if (!input.isRunning || input.supportsSteer === false) return false;
  if (typeof input.activeTurnId !== 'string' || input.activeTurnId.trim().length === 0) return false;
  return !isSlashCommandDraft(input.draftText);
}

export function resolveEffectiveDeliveryMode(input: EffectiveDeliveryModeInput): MessageDeliveryMode {
  return input.requestedMode === 'steer' && !canOptimisticallySteer(input) ? 'queue' : input.requestedMode;
}

export function resolveSteerBlockedReason(input: SteerCapabilityInput): string | null {
  if (!input.isRunning) return null;
  if (isSlashCommandDraft(input.draftText)) return i18n.t('composer:steerGate.slashCommand');
  if (input.supportsSteer === false) return i18n.t('composer:steerGate.unsupportedEngine');
  if (typeof input.activeTurnId !== 'string' || input.activeTurnId.trim().length === 0) {
    return i18n.t('composer:steerGate.waitingTurn');
  }
  return null;
}

export function resolveFooterSendControls(params: {
  readonly draftText: string;
  readonly runningTurns: readonly ActivePartnerTurn[];
  readonly supportsSteer: boolean;
  readonly requestedMode: MessageDeliveryMode;
  readonly canSend: boolean;
  readonly isQueueEdit: boolean;
  readonly isMessageEdit: boolean;
  readonly messageEditSubmitting: boolean;
}) {
  const isRunning = params.runningTurns.length > 0;
  const gateInput: SteerCapabilityInput = {
    draftText: params.draftText,
    isRunning,
    supportsSteer: params.supportsSteer,
    activeTurnId: resolveRunningTurnId(params.runningTurns),
  };
  const steerAllowed = canOptimisticallySteer(gateInput);
  const effectiveMode = resolveEffectiveDeliveryMode({ ...gateInput, requestedMode: params.requestedMode });
  const copy = resolveComposerSendCopy(isRunning, params.canSend, effectiveMode);
  const sendLabel = params.isQueueEdit
    ? i18n.t('composer:queueEdit.saveButtonLabel')
    : params.isMessageEdit
      ? (params.messageEditSubmitting ? i18n.t('composer:messageEdit.resendingLabel') : i18n.t('composer:messageEdit.submitLabel'))
      : copy.sendLabel;
  return {
    effectiveMode,
    steerAllowed,
    sendLabel,
    gateMode: (mode: MessageDeliveryMode) => resolveEffectiveDeliveryMode({ ...gateInput, requestedMode: mode }),
  };
}
