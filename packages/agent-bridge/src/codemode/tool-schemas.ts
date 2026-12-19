/**
 * Purpose: Compact self-describing parameter schemas for built-in codemode `tools.*` APIs.
 * Context: Prevents models from guessing parameter names (e.g. `patches` vs `ops`) on blackboard, workflow, dispatch, and harness tools.
 * Exports/Usage: Export CODEMODE_TOOL_SCHEMAS, describeCodemodeTools, and schema descriptor types.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax TS).
 */

export interface CodemodeToolSchemaEntry {
  readonly name: string;
  readonly signature: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface DescribeCodemodeToolsInput {
  readonly names?: readonly string[];
}

export interface DescribeCodemodeToolsResult {
  readonly tools: readonly CodemodeToolSchemaEntry[];
  readonly unknownNames?: readonly string[];
}

function obj(
  properties: Record<string, unknown>,
  required?: readonly string[],
): Record<string, unknown> {
  return {
    type: 'object',
    properties,
    ...(required && required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
}

function arr(items: Record<string, unknown>): Record<string, unknown> {
  return { type: 'array', items };
}

const STR = { type: 'string' } as const;
const NUM = { type: 'number' } as const;
const BOOL = { type: 'boolean' } as const;

export const CODEMODE_TOOL_SCHEMAS: Readonly<Record<string, CodemodeToolSchemaEntry>> = {
  list_skills: {
    name: 'list_skills',
    signature: 'list_skills()',
    description: 'List all granted and per-turn skills for this partner session.',
    inputSchema: obj({}),
  },
  load_skill: {
    name: 'load_skill',
    signature: 'load_skill({ id?, name?, resourcePath? })',
    description: 'Load a granted skill SKILL.md (or relative resourcePath inside it) and return { id, resourcePath, skillRoot, filePath, content }.',
    inputSchema: obj({
      id: STR,
      name: STR,
      resourcePath: STR,
    }),
  },
  read_skill: {
    name: 'read_skill',
    signature: 'read_skill({ id?, name?, resourcePath? })',
    description: 'Alias for load_skill({ id?, name?, resourcePath? }) returning { id, resourcePath, skillRoot, filePath, content }.',
    inputSchema: obj({
      id: STR,
      name: STR,
      resourcePath: STR,
    }),
  },
  search_tools: {
    name: 'search_tools',
    signature: 'search_tools({ query?, namespace? })',
    description: 'Search allowlisted MCP tool descriptors by keyword or server namespace.',
    inputSchema: obj({
      query: STR,
      namespace: STR,
    }),
  },
  describe_namespace: {
    name: 'describe_namespace',
    signature: 'describe_namespace({ namespace })',
    description: 'Inspect transport and tool descriptors for a single allowlisted MCP server namespace.',
    inputSchema: obj({
      namespace: STR,
    }, ['namespace']),
  },
  call_mcp: {
    name: 'call_mcp',
    signature: 'call_mcp({ server, tool, args?, arguments? })',
    description: 'Invoke a tool on an allowlisted MCP server with arguments/args.',
    inputSchema: obj({
      server: STR,
      tool: STR,
      args: { type: 'object' },
      arguments: { type: 'object' },
    }, ['server', 'tool']),
  },
  board_read: {
    name: 'board_read',
    signature: 'board_read({ preset?, conversationId?, cwd?, fields?, excludeFields?, entryLimit? })',
    description: 'Read filtered/projected Group Blackboard state (same-cwd cross-session allowed; cross-cwd needs mbot-control). Note: preset="affairs_only" returns a bucketed object { affairs: { inProgress, awaitingVerify, todo }, workflow?: { activeRun } } without done/dropped; pass fields: ["affairs.done"] or preset: "full" for completed/dropped history.',
    inputSchema: obj({
      preset: { type: 'string', enum: ['compact', 'affairs_only', 'worker_brief', 'verifier_audit', 'distiller', 'full'] },
      conversationId: STR,
      cwd: STR,
      fields: arr(STR),
      excludeFields: arr(STR),
      entryLimit: NUM,
    }),
  },
  board_affairs_patch: {
    name: 'board_affairs_patch',
    signature: 'board_affairs_patch({ conversationId?, patches: [{ action: "ADD"|"UPDATE"|"DONE"|"DROP", affairKey?, status?, title?, outcome?, expectedRevision?, actorRole? }] })',
    description: 'Create, update, complete, or drop blackboard affairs in batch.',
    inputSchema: obj({
      conversationId: STR,
      patches: arr(obj({
        action: { type: 'string', enum: ['ADD', 'UPDATE', 'DONE', 'DROP'] },
        affairKey: STR,
        status: { type: 'string', enum: ['todo', 'in_progress', 'awaiting_verify', 'done', 'dropped'] },
        title: STR,
        outcome: STR,
        owner: STR,
        assignee: STR,
        workflowRunId: STR,
        stage: STR,
        dependsOn: arr(STR),
        fromEntries: arr(STR),
        files: arr(STR),
        expectedRevision: NUM,
        actorRole: { type: 'string', enum: ['companion', 'lead', 'worker', 'verifier', 'admin'] },
        verdict: { type: 'string', enum: ['pending', 'passed', 'failed'] },
      }, ['action'])),
    }, ['patches']),
  },
  board_digest_upsert: {
    name: 'board_digest_upsert',
    signature: 'board_digest_upsert({ scopeType?: "global"|"workspace"|"group", keyId?, prefix?: "G"|"W"|"S"|"U", workspaceRoot?, content })',
    description: 'Add or update a single blackboard digest record.',
    inputSchema: obj({
      scopeType: { type: 'string', enum: ['global', 'workspace', 'group'] },
      keyId: STR,
      prefix: { type: 'string', enum: ['G', 'W', 'S', 'U'] },
      workspaceRoot: STR,
      content: STR,
    }, ['content']),
  },
  board_digest_patch: {
    name: 'board_digest_patch',
    signature: 'board_digest_patch({ patches: [{ op: "ADD"|"SUPERSEDE"|"REVOKE", scopeType?, keyId?, prefix?, targetKeyId?, newKeyId?, workspaceRoot?, content? }] })',
    description: 'Apply atomic ADD, SUPERSEDE, or REVOKE patches to blackboard digests.',
    inputSchema: obj({
      patches: arr(obj({
        op: { type: 'string', enum: ['ADD', 'SUPERSEDE', 'REVOKE'] },
        scopeType: { type: 'string', enum: ['global', 'workspace', 'group'] },
        keyId: STR,
        prefix: { type: 'string', enum: ['G', 'W', 'S', 'U'] },
        targetKeyId: STR,
        newKeyId: STR,
        workspaceRoot: STR,
        content: STR,
      }, ['op'])),
    }, ['patches']),
  },
  board_digests: {
    name: 'board_digests',
    signature: 'board_digests({ workspaceRoot?, scopeType?, status?: "active"|"superseded"|"revoked"|"all", includeGlobal?, includeWorkspace? })',
    description: 'List blackboard digests across global, workspace, and group scopes.',
    inputSchema: obj({
      workspaceRoot: STR,
      scopeType: { type: 'string', enum: ['global', 'workspace', 'group'] },
      status: { type: 'string', enum: ['active', 'superseded', 'revoked', 'all'] },
      includeGlobal: BOOL,
      includeWorkspace: BOOL,
    }),
  },
  board_page: {
    name: 'board_page',
    signature: 'board_page({ beforeSeq?, limit?, includeArchived? })',
    description: 'Page backward through blackboard entries in the current conversation.',
    inputSchema: obj({ beforeSeq: NUM, limit: NUM, includeArchived: BOOL }),
  },
  board_search: {
    name: 'board_search',
    signature: 'board_search({ query, limit? })',
    description: 'Search unarchived blackboard entries by keyword.',
    inputSchema: obj({ query: STR, limit: NUM }, ['query']),
  },
  board_raw: {
    name: 'board_raw',
    signature: 'board_raw({ entrySeq })',
    description: 'Fetch full raw content of a single blackboard entry by sequence number.',
    inputSchema: obj({ entrySeq: NUM }, ['entrySeq']),
  },
  board_compact: {
    name: 'board_compact',
    signature: 'board_compact({ force? })',
    description: 'Compact older blackboard entries into digests and advance the lease epoch.',
    inputSchema: obj({ force: BOOL }),
  },
  peer_activity: {
    name: 'peer_activity',
    signature: 'peer_activity({ cwd?, partnerId?, excludeConversationId?, limit? })',
    description: 'Query recent activity from sibling/peer sessions.',
    inputSchema: obj({ cwd: STR, partnerId: STR, excludeConversationId: STR, limit: NUM }),
  },
  workflow_activate: {
    name: 'workflow_activate',
    signature: 'workflow_activate({ workflowId?, name?, stages?: [{ id, label, ownerPartnerId?, description?, optional? }], affairId?, initialNote? })',
    description: 'Activate a structured workflow run for the current conversation.',
    inputSchema: obj({
      workflowId: STR,
      name: STR,
      stages: arr(obj({ id: STR, label: STR, ownerPartnerId: STR, description: STR, optional: BOOL }, ['id', 'label'])),
      affairId: STR,
      initialNote: STR,
    }),
  },
  workflow_advance: {
    name: 'workflow_advance',
    signature: 'workflow_advance({ runId?, stageId, status: "pending"|"running"|"completed"|"skipped"|"failed", note?, nextStageId?, verdict?: "passed"|"failed", evidenceSummary?, failedCriteria? })',
    description: 'Advance or finish a workflow stage with optional verification verdict.',
    inputSchema: obj({
      runId: STR,
      stageId: STR,
      status: { type: 'string', enum: ['pending', 'running', 'completed', 'skipped', 'failed'] },
      note: STR,
      nextStageId: STR,
      verdict: { type: 'string', enum: ['passed', 'failed'] },
      evidenceSummary: STR,
      failedCriteria: arr(STR),
    }, ['stageId', 'status']),
  },
  workflow_control: {
    name: 'workflow_control',
    signature: 'workflow_control({ runId?, action: "pause"|"resume"|"skip"|"abort" })',
    description: 'Pause, resume, skip, or abort the active workflow run.',
    inputSchema: obj({
      runId: STR,
      action: { type: 'string', enum: ['pause', 'resume', 'skip', 'abort'] },
    }, ['action']),
  },
  dispatch_job: {
    name: 'dispatch_job',
    signature: 'dispatch_job({ target, delivery?: "new"|"queue"|"steer"|"preempt", mode?: "read_only"|"write", writePaths?, title, brief, affairKey?, harness?, model?, permissionMode?, waveId?, wakePolicy?: "each"|"on_error_or_wave_idle"|"never", repoRoot?, forceRetry? })',
    description: 'Dispatch a non-blocking job to a group partner or worker with optional path leases, wave grouping, canonical repo root selection, and forceRetry wave-deduplication override.',
    inputSchema: obj({
      target: STR,
      delivery: { type: 'string', enum: ['new', 'queue', 'steer', 'preempt'] },
      mode: { type: 'string', enum: ['read_only', 'write'] },
      writePaths: arr(STR),
      title: STR,
      brief: STR,
      affairKey: STR,
      harness: { type: 'string', enum: ['agy', 'claude-code'] },
      model: STR,
      permissionMode: STR,
      waveId: STR,
      wakePolicy: { type: 'string', enum: ['each', 'on_error_or_wave_idle', 'never'] },
      repoRoot: STR,
      forceRetry: BOOL,
    }, ['target', 'title', 'brief']),
  },
  manage_job: {
    name: 'manage_job',
    signature: 'manage_job({ action: "list"|"status"|"update_queued"|"steer"|"preempt"|"cancel", jobId?, brief?, text?, writePaths? })',
    description: 'Inspect, update, steer, preempt, or cancel dispatched jobs.',
    inputSchema: obj({
      action: { type: 'string', enum: ['list', 'status', 'update_queued', 'steer', 'preempt', 'cancel'] },
      jobId: STR,
      brief: STR,
      text: STR,
      writePaths: arr(STR),
    }, ['action']),
  },
  ask_lead: {
    name: 'ask_lead',
    signature: 'ask_lead({ jobId?, question, context?, options? })',
    description: 'Ask the group lead a blocking clarification question from a worker/partner.',
    inputSchema: obj({ jobId: STR, question: STR, context: STR, options: arr(STR) }, ['question']),
  },
  reply_lead: {
    name: 'reply_lead',
    signature: 'reply_lead({ jobId?, summary, status?: "completed"|"blocked"|"progress", touchedFiles? })',
    description: 'Report progress, completion, or blocker status back to the group lead.',
    inputSchema: obj({
      jobId: STR,
      summary: STR,
      status: { type: 'string', enum: ['completed', 'blocked', 'progress'] },
      touchedFiles: arr(STR),
    }, ['summary']),
  },
  answer_worker: {
    name: 'answer_worker',
    signature: 'answer_worker({ questionId, answer, grantPaths? })',
    description: 'Answer a pending worker question and optionally grant additional write paths.',
    inputSchema: obj({ questionId: STR, answer: STR, grantPaths: arr(STR) }, ['questionId', 'answer']),
  },
  acquire_verify_lock: {
    name: 'acquire_verify_lock',
    signature: 'acquire_verify_lock({ label?, ttlMs?, repoRoot? })',
    description: 'Acquire the single-repo verification mutex before running full-repo checks.',
    inputSchema: obj({ label: STR, ttlMs: NUM, repoRoot: STR }),
  },
  release_verify_lock: {
    name: 'release_verify_lock',
    signature: 'release_verify_lock({ token, repoRoot? })',
    description: 'Release a previously acquired verification mutex.',
    inputSchema: obj({ token: STR, repoRoot: STR }, ['token']),
  },
  spawn_harness: {
    name: 'spawn_harness',
    signature: 'spawn_harness({ prompt, harness?, role?, title?, cwd?, model?, providerId?, routeId?, accountId?, effort?, permissionMode?, systemPrompt?, agentName?, affairKey?, wait?, timeoutMs?, notifyOnComplete? })',
    description: 'Spawn a broker-managed child harness run (defaults to non-blocking Spawn-and-Wake).',
    inputSchema: obj({
      prompt: STR,
      harness: { type: 'string', enum: ['agy', 'claude-code'] },
      role: STR,
      title: STR,
      cwd: STR,
      model: STR,
      providerId: STR,
      routeId: STR,
      accountId: STR,
      effort: STR,
      permissionMode: STR,
      systemPrompt: STR,
      agentName: STR,
      affairKey: STR,
      wait: BOOL,
      timeoutMs: NUM,
      notifyOnComplete: BOOL,
    }, ['prompt']),
  },
  wait_harness: {
    name: 'wait_harness',
    signature: 'wait_harness({ runIds, timeoutMs? })',
    description: 'Idempotent chunked wait (default 45_000ms) for one or more managed child runs.',
    inputSchema: obj({ runIds: arr(STR), timeoutMs: NUM }, ['runIds']),
  },
  list_harnesses: {
    name: 'list_harnesses',
    signature: 'list_harnesses()',
    description: 'List active and recent broker-managed child harness runs in this session.',
    inputSchema: obj({}),
  },
  read_harness: {
    name: 'read_harness',
    signature: 'read_harness({ runId })',
    description: 'Inspect status, recent tool calls, thinking tail, and output of a child run.',
    inputSchema: obj({ runId: STR }, ['runId']),
  },
  steer_harness: {
    name: 'steer_harness',
    signature: 'steer_harness({ runId, text })',
    description: 'Inject steering instructions into a running managed child harness.',
    inputSchema: obj({ runId: STR, text: STR }, ['runId', 'text']),
  },
  abort_harness: {
    name: 'abort_harness',
    signature: 'abort_harness({ runId })',
    description: 'Abort a running managed child harness.',
    inputSchema: obj({ runId: STR }, ['runId']),
  },
  list_peers: {
    name: 'list_peers',
    signature: 'list_peers({ scope?, includeArchived? })',
    description: 'Discover current group members, all registered workspace partners, and accessible DM/group conversations for peer-to-peer or cross-domain collaboration.',
    inputSchema: obj({ scope: STR, includeArchived: BOOL }),
  },
  send_to_peer: {
    name: 'send_to_peer',
    signature: 'send_to_peer({ target, message, conversationId?, threadId?, deliveryMode?, replyExpected? })',
    description: 'Send a direct peer-to-peer message to another partner in the current group or in a target conversation (with anti-loop hop guard and busy coalescing).',
    inputSchema: obj({ target: STR, message: STR, conversationId: STR, threadId: STR, deliveryMode: STR, replyExpected: BOOL }, ['target', 'message']),
  },
  dispatch_cross_conversation: {
    name: 'dispatch_cross_conversation',
    signature: 'dispatch_cross_conversation({ targetConversationId?, targetPartnerId?, message, title?, cwd?, threadId?, deliveryMode?, waitForReply?, timeoutMs? })',
    description: 'Dispatch a depth-guarded cross-domain message or task across DM <-> Group or Group <-> Group conversations (optionally waiting for reply).',
    inputSchema: obj({ targetConversationId: STR, targetPartnerId: STR, message: STR, title: STR, cwd: STR, threadId: STR, deliveryMode: STR, waitForReply: BOOL, timeoutMs: NUM }, ['message']),
  },
  run_readonly_cmd: {
    name: 'run_readonly_cmd',
    signature: 'run_readonly_cmd({ command, args?, cwd?, timeoutMs? })',
    description: 'Run an allowlisted shell-free read-only inspection command (git read ops, rg, find, wc, ls, cat, head, tail, stat).',
    inputSchema: obj({ command: STR, args: arr(STR), cwd: STR, timeoutMs: NUM }, ['command']),
  },
  describe_tools: {
    name: 'describe_tools',
    signature: 'describe_tools({ names? })',
    description: 'Return exact parameter signatures and JSON schemas for built-in codemode tools.* methods.',
    inputSchema: obj({ names: arr(STR) }),
  },
};

export function describeCodemodeTools(input?: DescribeCodemodeToolsInput): DescribeCodemodeToolsResult {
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
