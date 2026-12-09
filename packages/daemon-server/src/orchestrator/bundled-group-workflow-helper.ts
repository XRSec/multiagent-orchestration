/**
 * Purpose: Helper converting bundled group defaultWorkflow templates into dormant GroupWorkflowStore definitions.
 * Context: Keeps BundledGroupSeeder concise while seeding default engineering stage chains and core-dev workflows without auto-activating.
 * Exports/Usage: Export CORE_DEV_GROUP_ID, CORE_DEV_DEFAULT_WORKFLOW, toUpsertGroupWorkflowInput, ensureWorkflowSeeded, and seedCoreDevWorkflowIfMissing.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), ../blackboard/group-workflow-store.ts, ../contracts.ts, and ../db/sqlite-store.ts.
 */
import type { GroupWorkflowStore } from '../blackboard/group-workflow-store.ts';
import type { GroupWorkflowStageDef, UpsertGroupWorkflowInput } from '../blackboard/workflow-types.ts';
import type { BundledGroupDefaultWorkflow, BundledGroupDefaultWorkflowStage } from '../contracts.ts';
import type { DaemonSqliteStore } from '../db/sqlite-store.ts';

export const CORE_DEV_GROUP_ID = 'conv_15dbd8ac-4997-4435-8ea1-2c6f2185545f';

export const CORE_DEV_DEFAULT_WORKFLOW: BundledGroupDefaultWorkflow = {
  name: 'Core Dev Delivery Loop',
  description: 'Staged core-dev loop: scout & contract freeze -> implementation -> independent verifier gate -> documentation & wrap-up.',
  activationHint: 'Activate via workflow_activate only for multi-step engineering tasks; keep dormant for pure Q&A or trivial single-file fixes.',
  enabled: true,
  stages: [
    {
      id: 'scout',
      label: 'Scout & Contract Freeze',
      ownerPartnerId: 'lead-orchestrator',
      mode: 'serial',
    },
    {
      id: 'implement',
      label: 'Implementation',
      ownerPartnerId: 'lead-orchestrator',
      mode: 'parallel',
    },
    {
      id: 'verify',
      label: 'Independent Verification',
      ownerPartnerId: 'research-auditor',
      mode: 'serial',
      gateVerdict: true,
    },
    {
      id: 'wrapup',
      label: 'Documentation & Wrap-up',
      ownerPartnerId: 'lead-orchestrator',
      mode: 'serial',
      description: 'Run strictly after verify stage passes (verdict: passed).',
    },
  ],
};

function formatStageDescription(stage: BundledGroupDefaultWorkflowStage): string | undefined {
  const base = stage.description?.trim() ?? '';
  const lower = base.toLowerCase();
  const tags: string[] = [];
  if (stage.mode && !lower.includes(stage.mode)) {
    tags.push(`mode=${stage.mode}`);
  }
  if (stage.gateVerdict && !lower.includes('verdict')) {
    tags.push('gate=verdict');
  }
  if (tags.length === 0) return base || undefined;
  const suffix = `[${tags.join(', ')}]`;
  return base ? `${base} ${suffix}` : suffix;
}

function mapWorkflowStage(stage: BundledGroupDefaultWorkflowStage): GroupWorkflowStageDef {
  const label = (stage.label ?? stage.name ?? stage.id).trim();
  const description = formatStageDescription(stage);
  return {
    id: stage.id,
    label,
    ...(stage.ownerPartnerId !== undefined ? { ownerPartnerId: stage.ownerPartnerId } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(stage.optional !== undefined ? { optional: stage.optional } : {}),
  };
}

export function toUpsertGroupWorkflowInput(tpl: BundledGroupDefaultWorkflow): UpsertGroupWorkflowInput {
  return {
    name: tpl.name.trim(),
    ...(tpl.description !== undefined ? { description: tpl.description } : {}),
    ...(tpl.activationHint !== undefined ? { activationHint: tpl.activationHint } : {}),
    enabled: tpl.enabled ?? true,
    stages: tpl.stages.map(mapWorkflowStage),
  };
}

export function ensureWorkflowSeeded(
  workflowStore: GroupWorkflowStore,
  conversationId: string,
  defaultWorkflow: BundledGroupDefaultWorkflow,
  overwriteExisting: boolean,
): boolean {
  if (!overwriteExisting && workflowStore.getWorkflow(conversationId)) return false;
  workflowStore.upsertWorkflow(conversationId, toUpsertGroupWorkflowInput(defaultWorkflow));
  return true;
}

export function seedCoreDevWorkflowIfMissing(
  store: DaemonSqliteStore,
  workflowStore?: GroupWorkflowStore,
): boolean {
  if (!workflowStore) return false;
  const conv = store.getConversation(CORE_DEV_GROUP_ID);
  if (!conv || conv.trashedAt) return false;
  return ensureWorkflowSeeded(workflowStore, conv.id, CORE_DEV_DEFAULT_WORKFLOW, false);
}
