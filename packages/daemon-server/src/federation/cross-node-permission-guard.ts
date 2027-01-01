/**
 * Purpose: Symmetric physical-host cross-node permission guard, tool mutation classifier, and active turn provenance registry.
 * Context: Enforces Downgrade-to-Ask / Read-Only / Trust-Peer policies locally regardless of remote caller claims or bypass mode.
 * Exports/Usage: Export classifyToolMutationRisk, resolveEffectiveCrossNodePermissionPolicy, CrossNodeTurnContextRegistry, crossNodeTurnRegistry, decorateCrossNodePermissionTicket.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), @multiagent/agent-bridge/contracts, ../contracts.ts, ./federation-protocol.ts.
 */
import type { SessionPermissionMode } from '@multiagent/agent-bridge/contracts';
import type { PermissionTicketRecord } from '../contracts.ts';
import { dt } from '../i18n/index.ts';
import type { CrossNodePolicy } from './federation-protocol.ts';

export type ToolMutationRisk = 'read_only' | 'mutating';
export type EffectiveCrossNodePolicyMode = 'local_passthrough' | CrossNodePolicy;
export type CrossNodeToolDecision = 'allow' | 'ask' | 'deny';

export interface ResolveCrossNodePermissionInput {
  readonly callerNodeId?: string;
  readonly localNodeId: string;
  readonly peerTrustPolicy?: CrossNodePolicy;
  readonly conversationPermissionMode?: SessionPermissionMode;
}

export interface EffectiveCrossNodePermissionPolicy {
  readonly isCrossNode: boolean;
  readonly effectivePolicy: EffectiveCrossNodePolicyMode;
  shouldDowngradeTool(toolName: string, input?: Record<string, unknown>): CrossNodeToolDecision;
}

export interface CrossNodeTriggerInfo {
  readonly callerNodeId: string;
  readonly callerDisplayName: string;
  readonly callerNodeAlias?: string;
}

export interface CrossNodeTurnContext extends CrossNodeTriggerInfo {
  readonly peerTrustPolicy: CrossNodePolicy;
  readonly dispatchId?: string;
  readonly registeredAt?: number;
}

export type CrossNodePermissionTicket = PermissionTicketRecord & {
  readonly crossNodeTrigger?: CrossNodeTriggerInfo;
};

const READ_ONLY_TOOL_NAMES = new Set([
  'read_file', 'view_file', 'view_file_outline', 'view_code_item', 'list_dir', 'list_files',
  'grep', 'grep_search', 'search', 'find_by_name', 'glob', 'ripgrep', 'rg', 'cat', 'ls',
  'head', 'tail', 'stat', 'pwd', 'web_search', 'fetch_url', 'read_blackboard',
  'board_read', 'board_page', 'board_search', 'board_raw', 'list_skills', 'load_skill',
  'get_conversation', 'list_messages', 'list_partners',
]);

const EXPLICIT_MUTATING_NAMES = new Set([
  'write_file', 'write_to_file', 'edit_file', 'apply_patch', 'replace_file_content',
  'multi_replace_file_content', 'notebookedit', 'run_command', 'bash', 'shell', 'exec',
  'command_status', 'send_command_input', 'delete_file', 'remove_file', 'rm', 'mv',
  'mkdir', 'git_commit', 'git_push', 'spawn_harness', 'board_write', 'board_append',
  'create_file', 'patch_file', 'codemode', 'mbot_codemode',
]);

const MUTATING_VERB_RE = /(?:write|edit|patch|delete|remove|exec|shell|bash|command|commit|push|drop|rm|create|replace|append|insert|update|upsert|mutate|kill|spawn|send|post)/i;
const READ_ONLY_PREFIX_RE = /^(?:read|view|list|grep|search|find|get|inspect|describe|status|fetch)_/i;

function normalizeBaseToolName(rawName: string): string {
  const lower = rawName.trim().toLowerCase();
  if (!lower) return '';
  const mcpSplit = lower.split('__').pop() ?? lower;
  const slashSplit = mcpSplit.split('/').pop() ?? mcpSplit;
  return slashSplit.split(':').pop() ?? slashSplit;
}

export function classifyToolMutationRisk(
  toolName: string,
  _input?: Record<string, unknown>,
): ToolMutationRisk {
  const normalized = normalizeBaseToolName(toolName);
  if (!normalized) return 'mutating';
  if (EXPLICIT_MUTATING_NAMES.has(normalized)) return 'mutating';
  if (READ_ONLY_TOOL_NAMES.has(normalized)) return 'read_only';
  if (MUTATING_VERB_RE.test(normalized)) return 'mutating';
  if (READ_ONLY_PREFIX_RE.test(normalized)) return 'read_only';
  return 'mutating';
}

export function resolveEffectiveCrossNodePermissionPolicy(
  input: ResolveCrossNodePermissionInput,
): EffectiveCrossNodePermissionPolicy {
  const isCrossNode = Boolean(input.callerNodeId && input.callerNodeId !== input.localNodeId);
  if (!isCrossNode) {
    const mode = input.conversationPermissionMode;
    return {
      isCrossNode: false,
      effectivePolicy: 'local_passthrough',
      shouldDowngradeTool(toolName, toolInput) {
        if (mode === 'bypass') return 'allow';
        return classifyToolMutationRisk(toolName, toolInput) === 'read_only' ? 'allow' : 'ask';
      },
    };
  }

  const effectivePolicy: CrossNodePolicy = input.peerTrustPolicy ?? 'downgrade_to_ask';
  return {
    isCrossNode: true,
    effectivePolicy,
    shouldDowngradeTool(toolName, toolInput) {
      if (effectivePolicy === 'trust_peer') return 'allow';
      const risk = classifyToolMutationRisk(toolName, toolInput);
      if (risk === 'read_only') return 'allow';
      return effectivePolicy === 'read_only_only' ? 'deny' : 'ask';
    },
  };
}

function toConversationPartnerFallbackKey(scopeKey: string): string | null {
  const parts = scopeKey.split('::');
  if (parts.length < 3) return null;
  const convId = parts[0];
  const partnerId = parts[parts.length - 1];
  return convId && partnerId ? `${convId}::${partnerId}` : null;
}

export class CrossNodeTurnContextRegistry {
  readonly #byScopeKey = new Map<string, CrossNodeTurnContext>();
  readonly #byConvPartner = new Map<string, CrossNodeTurnContext>();

  register(scopeKey: string, ctx: CrossNodeTurnContext): void {
    const entry: CrossNodeTurnContext = { ...ctx, registeredAt: ctx.registeredAt ?? Date.now() };
    this.#byScopeKey.set(scopeKey, entry);
    const fallbackKey = toConversationPartnerFallbackKey(scopeKey);
    if (fallbackKey) this.#byConvPartner.set(fallbackKey, entry);
  }

  get(scopeKey: string): CrossNodeTurnContext | undefined {
    const direct = this.#byScopeKey.get(scopeKey);
    if (direct) return direct;
    const fallbackKey = toConversationPartnerFallbackKey(scopeKey);
    return fallbackKey ? this.#byConvPartner.get(fallbackKey) : undefined;
  }

  clear(scopeKey: string): void {
    this.#byScopeKey.delete(scopeKey);
    const fallbackKey = toConversationPartnerFallbackKey(scopeKey);
    if (fallbackKey) this.#byConvPartner.delete(fallbackKey);
  }

  clearConversation(conversationId: string): void {
    const prefix = `${conversationId}::`;
    for (const key of [...this.#byScopeKey.keys()]) {
      if (key.startsWith(prefix)) this.#byScopeKey.delete(key);
    }
    for (const key of [...this.#byConvPartner.keys()]) {
      if (key.startsWith(prefix)) this.#byConvPartner.delete(key);
    }
  }

  size(): number {
    return this.#byScopeKey.size;
  }
}

export const crossNodeTurnRegistry = new CrossNodeTurnContextRegistry();

export function formatCrossNodeTriggerPrefix(callerDisplayName: string): string {
  const cleanName = callerDisplayName.trim() || 'Remote Peer';
  return dt('federation.crossNodeTriggerPrefix', { name: cleanName });
}

export function decorateCrossNodePermissionTicket<T extends PermissionTicketRecord>(
  scopeKey: string,
  ticketDraft: T,
  registry: CrossNodeTurnContextRegistry = crossNodeTurnRegistry,
): T & { readonly crossNodeTrigger?: CrossNodeTriggerInfo } {
  const ctx = registry.get(scopeKey);
  if (!ctx) return ticketDraft;
  const prefix = formatCrossNodeTriggerPrefix(ctx.callerDisplayName);
  const alreadyTagged = ticketDraft.summary.startsWith('[跨机触发') || ticketDraft.summary.startsWith('[Cross-Node Trigger'); // i18n-ignore
  const summary = alreadyTagged
    ? ticketDraft.summary
    : `${prefix}${ticketDraft.summary}`;
  const crossNodeTrigger: CrossNodeTriggerInfo = {
    callerNodeId: ctx.callerNodeId,
    callerDisplayName: ctx.callerDisplayName,
    ...(ctx.callerNodeAlias ? { callerNodeAlias: ctx.callerNodeAlias } : {}),
  };
  return {
    ...ticketDraft,
    summary,
    crossNodeTrigger,
  };
}

export function pickPermissionAllowOptionId(ticket: PermissionTicketRecord): string | undefined {
  const match = ticket.options.find((o) => /allow/i.test(o.kind ?? '') || /allow/i.test(o.optionId));
  return match?.optionId ?? ticket.options[0]?.optionId;
}

export function enforceCrossNodePolicyOnPendingTicket(
  ticket: PermissionTicketRecord,
  policy: EffectiveCrossNodePermissionPolicy | undefined,
  respondPermission: (requestId: string, input: { optionId?: string; cancelled?: boolean }) => Promise<unknown>,
): void {
  if (!policy || ticket.status !== 'pending') return;
  const decision = policy.shouldDowngradeTool(ticket.toolName);
  if (decision === 'deny') {
    void respondPermission(ticket.requestId, { cancelled: true }).catch(() => {});
  } else if (decision === 'allow') {
    const optionId = pickPermissionAllowOptionId(ticket);
    if (optionId) void respondPermission(ticket.requestId, { optionId }).catch(() => {});
  }
}
