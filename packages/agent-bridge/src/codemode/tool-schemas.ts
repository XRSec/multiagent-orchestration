/**
 * Purpose: Complete self-describing parameter and return-shape schemas for all built-in mbot_codemode `tools.*` APIs.
 * Context: Prevents models from guessing parameter names, enum values, or return shapes across skill, MCP, blackboard, workflow, dispatch, peer comms, harness, control, and curation tools.
 * Exports/Usage: Export CODEMODE_TOOL_SCHEMAS, CURATION_TOOL_SCHEMAS, MBOT_CONTROL_TOOL_SCHEMAS, describeCodemodeTools, getCodemodeToolReturnHint, and schema descriptor types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax TS), ./tool-schemas-control.ts, ./tool-schemas-curation.ts, and ./tool-schemas-dispatch.ts.
 */
import {
  BOOL,
  MBOT_CONTROL_TOOL_SCHEMAS,
  NULLABLE_STR,
  NUM,
  STR,
  schemaArr,
  schemaObj,
  type CodemodeToolSchemaEntry,
} from './tool-schemas-control.ts';
import { CURATION_TOOL_SCHEMAS } from './tool-schemas-curation.ts';
import { DISPATCH_HARNESS_PEER_TOOL_SCHEMAS } from './tool-schemas-dispatch.ts';

export { CURATION_TOOL_SCHEMAS, MBOT_CONTROL_TOOL_SCHEMAS, type CodemodeToolSchemaEntry };

export interface DescribeCodemodeToolsInput {
  readonly names?: readonly string[];
}

export interface DescribeCodemodeToolsResult {
  readonly tools: readonly CodemodeToolSchemaEntry[];
  readonly unknownNames?: readonly string[];
}

const SCOPE_TYPE_ENUM = { type: 'string', enum: ['global', 'workspace', 'group'] } as const;
const DIGEST_PREFIX_ENUM = { type: 'string', enum: ['G', 'W', 'S', 'U'] } as const;

const AFFAIR_DELIVERABLE_SCHEMA = schemaObj(
  {
    actorId: STR,
    runId: STR,
    summary: STR,
    files: schemaArr(STR),
    checks: schemaArr(STR),
    unresolvedRisks: schemaArr(STR),
    recordedAt: STR,
  },
  ['summary'],
);

const AFFAIR_EVIDENCE_SCHEMA = schemaObj(
  {
    verifierId: STR,
    verdict: { type: 'string', enum: ['passed', 'failed'] },
    summary: STR,
    checks: schemaArr(STR),
    failedCriteria: schemaArr(STR),
    recordedAt: STR,
  },
  ['verdict', 'summary'],
);

export const CODEMODE_TOOL_SCHEMAS: Readonly<Record<string, CodemodeToolSchemaEntry>> = {
  list_skills: {
    name: 'list_skills',
    signature: 'list_skills()',
    description: 'List all granted and per-turn skills for this partner session.',
    returns: '{ skills: Array<{ id, description, pinned, source, contentSha256 }> }',
    inputSchema: schemaObj({}),
  },
  load_skill: {
    name: 'load_skill',
    signature: 'load_skill({ id?, name?, resourcePath? })',
    description: 'Load a granted skill SKILL.md (or relative resourcePath inside it) using { id } or { name }.',
    returns: '{ id, resourcePath, skillRoot, filePath, content }',
    inputSchema: schemaObj({ id: STR, name: STR, resourcePath: STR }),
  },
  read_skill: {
    name: 'read_skill',
    signature: 'read_skill({ id?, name?, resourcePath? })',
    description: 'Alias for load_skill({ id?, name?, resourcePath? }).',
    returns: '{ id, resourcePath, skillRoot, filePath, content }',
    inputSchema: schemaObj({ id: STR, name: STR, resourcePath: STR }),
  },
  search_tools: {
    name: 'search_tools',
    signature: 'search_tools({ query?, namespace? })',
    description: 'Search allowlisted MCP tool descriptors by keyword or server namespace.',
    returns: '{ tools: Array<{ server, name, description?, inputSchema? }> }',
    inputSchema: schemaObj({ query: STR, namespace: STR }),
  },
  describe_namespace: {
    name: 'describe_namespace',
    signature: 'describe_namespace({ namespace })',
    description: 'Inspect transport and tool descriptors for a single allowlisted MCP server namespace.',
    returns: '{ namespace, transport, tools: Array<McpToolDescriptor> }',
    inputSchema: schemaObj({ namespace: STR }, ['namespace']),
  },
  call_mcp: {
    name: 'call_mcp',
    signature: 'call_mcp({ server, tool, args?, arguments? })',
    description: 'Invoke a tool on an allowlisted MCP server with arguments/args.',
    returns: 'MCP tool call result payload',
    inputSchema: schemaObj(
      { server: STR, tool: STR, args: { type: 'object' }, arguments: { type: 'object' } },
      ['server', 'tool'],
    ),
  },
  board_read: {
    name: 'board_read',
    signature: 'board_read({ preset?, conversationId?, cwd?, fields?, excludeFields?, entryLimit? })',
    description: 'Read filtered/projected Group Blackboard state (same-cwd cross-session allowed; cross-cwd needs mbot-control). Note: preset="affairs_only" returns a bucketed object { affairs: { inProgress, awaitingVerify, todo }, workflow?: { activeRun } } without done/dropped; pass fields: ["affairs.done"] or preset: "full" for completed/dropped history.',
    returns: 'Projected blackboard object ({ conversationId, leaseEpoch?, boardRevision?, digests?, affairs?: { inProgress, awaitingVerify, todo, done?, dropped? }, entries?, workflow? }) — object, NOT an array',
    inputSchema: schemaObj({
      preset: { type: 'string', enum: ['compact', 'affairs_only', 'worker_brief', 'verifier_audit', 'distiller', 'full'] },
      conversationId: STR,
      cwd: STR,
      fields: schemaArr(STR),
      excludeFields: schemaArr(STR),
      entryLimit: NUM,
    }),
  },
  board_affairs_patch: {
    name: 'board_affairs_patch',
    signature: 'board_affairs_patch({ conversationId?, patches: [{ action: "ADD"|"UPDATE"|"DONE"|"DROP", affairKey?, status?, title?, outcome?, owner?, assignee?, workflowRunId?, stage?, dependsOn?, fromEntries?, files?, expectedRevision?, actorRole?, verdict?, deliverable?, evidence? }] })',
    description: 'Create, update, complete, or drop blackboard affairs in batch (supports worker deliverables and verifier evidence attachments).',
    returns: '{ affairs: { inProgress, awaitingVerify, todo, done, dropped }, applied: number }',
    inputSchema: schemaObj(
      {
        conversationId: STR,
        patches: schemaArr(
          schemaObj(
            {
              action: { type: 'string', enum: ['ADD', 'UPDATE', 'DONE', 'DROP'] },
              affairKey: STR,
              status: { type: 'string', enum: ['todo', 'in_progress', 'awaiting_verify', 'done', 'dropped'] },
              title: STR,
              outcome: NULLABLE_STR,
              owner: NULLABLE_STR,
              assignee: NULLABLE_STR,
              workflowRunId: NULLABLE_STR,
              stage: NULLABLE_STR,
              dependsOn: schemaArr(STR),
              fromEntries: schemaArr(STR),
              files: schemaArr(STR),
              expectedRevision: NUM,
              actorRole: { type: 'string', enum: ['companion', 'lead', 'worker', 'verifier', 'admin'] },
              verdict: { type: 'string', enum: ['pending', 'passed', 'failed'] },
              deliverable: AFFAIR_DELIVERABLE_SCHEMA,
              evidence: AFFAIR_EVIDENCE_SCHEMA,
            },
            ['action'],
          ),
        ),
      },
      ['patches'],
    ),
  },
  board_digest_upsert: {
    name: 'board_digest_upsert',
    signature: 'board_digest_upsert({ scopeType?: "global"|"workspace"|"group", keyId?, prefix?: "G"|"W"|"S"|"U", workspaceRoot?, content })',
    description: 'Add or update a single blackboard digest record.',
    returns: '{ digest: BlackboardDigestRecord, digests: BlackboardDigestRecord[] }',
    inputSchema: schemaObj(
      { scopeType: SCOPE_TYPE_ENUM, keyId: STR, prefix: DIGEST_PREFIX_ENUM, workspaceRoot: STR, content: STR },
      ['content'],
    ),
  },
  board_digest_patch: {
    name: 'board_digest_patch',
    signature: 'board_digest_patch({ patches: [{ op: "ADD"|"SUPERSEDE"|"REVOKE", scopeType?, keyId?, prefix?, targetKeyId?, newKeyId?, workspaceRoot?, content? }] })',
    description: 'Apply atomic ADD, SUPERSEDE, or REVOKE patches to blackboard digests. ADD uses scopeType+content (optional keyId/prefix); SUPERSEDE uses targetKeyId+content (optional newKeyId); REVOKE uses targetKeyId.',
    returns: '{ digests: BlackboardDigestRecord[] }',
    inputSchema: schemaObj(
      {
        patches: schemaArr({
          oneOf: [
            schemaObj(
              { op: { const: 'ADD' }, scopeType: SCOPE_TYPE_ENUM, keyId: STR, prefix: DIGEST_PREFIX_ENUM, workspaceRoot: NULLABLE_STR, content: STR },
              ['op', 'scopeType', 'content'],
            ),
            schemaObj(
              { op: { const: 'SUPERSEDE' }, scopeType: SCOPE_TYPE_ENUM, targetKeyId: STR, newKeyId: STR, workspaceRoot: NULLABLE_STR, content: STR },
              ['op', 'targetKeyId', 'content'],
            ),
            schemaObj(
              { op: { const: 'REVOKE' }, scopeType: SCOPE_TYPE_ENUM, targetKeyId: STR, workspaceRoot: NULLABLE_STR },
              ['op', 'targetKeyId'],
            ),
          ],
        }),
      },
      ['patches'],
    ),
  },
  board_digests: {
    name: 'board_digests',
    signature: 'board_digests({ workspaceRoot?, scopeType?, status?: "active"|"superseded"|"revoked"|"all", includeGlobal?, includeWorkspace? })',
    description: 'List blackboard digests across global, workspace, and group scopes.',
    returns: '{ digests: BlackboardDigestRecord[] }',
    inputSchema: schemaObj({
      workspaceRoot: STR,
      scopeType: SCOPE_TYPE_ENUM,
      status: { type: 'string', enum: ['active', 'superseded', 'revoked', 'all'] },
      includeGlobal: BOOL,
      includeWorkspace: BOOL,
    }),
  },
  board_page: {
    name: 'board_page',
    signature: 'board_page({ beforeSeq?, limit?, includeArchived? })',
    description: 'Page backward through blackboard entries in the current conversation.',
    returns: '{ entries: BlackboardEntry[], nextBeforeSeq?: number }',
    inputSchema: schemaObj({ beforeSeq: NUM, limit: NUM, includeArchived: BOOL }),
  },
  board_search: {
    name: 'board_search',
    signature: 'board_search({ query, limit?, includeArchived? })',
    description: 'Search blackboard entries (including archived history by default) by keyword.',
    returns: '{ entries: BlackboardEntry[] }',
    inputSchema: schemaObj({ query: STR, limit: NUM, includeArchived: BOOL }, ['query']),
  },
  board_raw: {
    name: 'board_raw',
    signature: 'board_raw({ entrySeq?, rawMessageId? })',
    description: 'Fetch full verbatim message content and metadata for a blackboard entry by entrySeq or rawMessageId.',
    returns: 'BlackboardEntry | null',
    inputSchema: schemaObj({ entrySeq: NUM, rawMessageId: STR }),
  },
  board_compact: {
    name: 'board_compact',
    signature: 'board_compact({ force? })',
    description: 'Compact older blackboard entries into digests and advance the lease epoch.',
    returns: '{ compacted, unarchivedCount, foldedCount, keptCount, archivedEntryIds, patches, newLeaseEpoch }',
    inputSchema: schemaObj({ force: BOOL }),
  },
  peer_activity: {
    name: 'peer_activity',
    signature: 'peer_activity({ cwd?, partnerId?, excludeConversationId?, limit? })',
    description: 'Query recent activity from sibling/peer sessions.',
    returns: '{ items: PeerActivityItem[] }',
    inputSchema: schemaObj({ cwd: STR, partnerId: STR, excludeConversationId: STR, limit: NUM }),
  },
  workflow_activate: {
    name: 'workflow_activate',
    signature: 'workflow_activate({ workflowId?, name?, stages?: [{ id, label, ownerPartnerId?, description?, optional? }], affairId?, initialNote? })',
    description: 'Activate a structured workflow run for the current conversation.',
    returns: 'Workflow run state object ({ run, ... })',
    inputSchema: schemaObj({
      workflowId: STR,
      name: STR,
      stages: schemaArr(
        schemaObj({ id: STR, label: STR, ownerPartnerId: NULLABLE_STR, description: STR, optional: BOOL }, ['id', 'label']),
      ),
      affairId: STR,
      initialNote: STR,
    }),
  },
  workflow_advance: {
    name: 'workflow_advance',
    signature: 'workflow_advance({ runId?, stageId, status: "pending"|"running"|"completed"|"skipped"|"failed", note?, nextStageId?, verdict?: "passed"|"failed", evidenceSummary?, failedCriteria? })',
    description: 'Advance or finish a workflow stage with optional verification verdict.',
    returns: 'Updated workflow run state object',
    inputSchema: schemaObj(
      {
        runId: STR,
        stageId: STR,
        status: { type: 'string', enum: ['pending', 'running', 'completed', 'skipped', 'failed'] },
        note: STR,
        nextStageId: STR,
        verdict: { type: 'string', enum: ['passed', 'failed'] },
        evidenceSummary: STR,
        failedCriteria: schemaArr(STR),
      },
      ['stageId', 'status'],
    ),
  },
  workflow_control: {
    name: 'workflow_control',
    signature: 'workflow_control({ runId?, action: "pause"|"resume"|"skip"|"abort" })',
    description: 'Pause, resume, skip, or abort the active workflow run.',
    returns: 'Updated workflow run state object',
    inputSchema: schemaObj(
      { runId: STR, action: { type: 'string', enum: ['pause', 'resume', 'skip', 'abort'] } },
      ['action'],
    ),
  },
  ...DISPATCH_HARNESS_PEER_TOOL_SCHEMAS,
  run_readonly_cmd: {
    name: 'run_readonly_cmd',
    signature: 'run_readonly_cmd({ command, args?, cwd?, timeoutMs? })',
    description: 'Run an allowlisted shell-free read-only inspection command (git read ops, rg, find, wc, ls, cat, head, tail, stat, or tools/ & scripts/ node scripts). Pass bare binary in "command" and split flags/paths into "args": [...]; confined to workspaceRoot and configured extraDirs.',
    returns: '{ command, args, cwd, exitCode, stdout, stderr, truncated, durationMs }',
    inputSchema: schemaObj({ command: STR, args: schemaArr(STR), cwd: STR, timeoutMs: NUM }, ['command']),
  },
  describe_tools: {
    name: 'describe_tools',
    signature: 'describe_tools({ names? })',
    description: 'Return exact parameter signatures, JSON schemas, and return shapes for built-in mbot_codemode tools.* methods.',
    returns: '{ tools: CodemodeToolSchemaEntry[], unknownNames?: string[] } — object with .tools array, NOT a bare array',
    inputSchema: schemaObj({ names: schemaArr(STR) }),
  },
  ...MBOT_CONTROL_TOOL_SCHEMAS,
};

export function getCodemodeToolReturnHint(toolName: string): string | undefined {
  if (Object.hasOwn(CODEMODE_TOOL_SCHEMAS, toolName)) return CODEMODE_TOOL_SCHEMAS[toolName]?.returns;
  if (Object.hasOwn(CURATION_TOOL_SCHEMAS, toolName)) return CURATION_TOOL_SCHEMAS[toolName]?.returns;
  return undefined;
}

export function describeCodemodeTools(input?: DescribeCodemodeToolsInput): DescribeCodemodeToolsResult {
  if (input?.names !== undefined && !Array.isArray(input.names)) {
    throw new Error('describe_tools expects "names" to be an array of strings.');
  }
  const requested = input?.names?.map((name) => name.trim()).filter((name) => name.length > 0);
  if (!requested || requested.length === 0) {
    return { tools: Object.values(CODEMODE_TOOL_SCHEMAS) };
  }
  const seen = new Set<string>();
  const tools: CodemodeToolSchemaEntry[] = [];
  const unknownNames: string[] = [];
  for (const name of requested) {
    if (seen.has(name)) continue;
    seen.add(name);
    const entry = Object.hasOwn(CODEMODE_TOOL_SCHEMAS, name) ? CODEMODE_TOOL_SCHEMAS[name] : undefined;
    if (entry) {
      tools.push(entry);
    } else {
      unknownNames.push(name);
    }
  }
  return unknownNames.length > 0 ? { tools, unknownNames } : { tools };
}
