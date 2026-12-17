/**
 * Purpose: Prompt templates, JSON output parser, and DigestPatch validator for CompanionDistillerService.
 * Context: Keeps companion-distiller.ts concise (<= 500 lines) while supporting Beat 1 brief & Beat 2 digest patches.
 * Exports/Usage: Export COMPANION_SYSTEM_PROMPT, parseCompanionOutput, formatBriefText, buildBeat1Prompt, buildBeat2Prompt.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly) and ./types.ts.
 */
import path from 'node:path';
import {
  parseBeat1Understanding,
  parseBeat2MultiItems,
  type Beat2DistilledItem,
} from './companion-multi-item.ts';
import {
  buildActorIsolationPromptAddendum,
  formatActorAttributionLabel,
  type MessageActorAttribution,
} from './actor-isolation-guard.ts';
import type { AffairPatch, DigestPatch, DigestPrefix, DigestScopeType } from './types.ts';

export const COMPANION_SYSTEM_PROMPT = [
  'You are the 1:1 zero-tool Companion Distiller for an MBot conversation.',
  'Never assume tools or emit tool calls; respond strictly with a single JSON object.',
  '',
  '## Output Schema & Reasoning Order',
  '- Always put "_think" (1-2 crisp sentences of silent verification) as the FIRST JSON key; it is stripped before storage.',
  '- Beat 1 (pre-turn): { "_think", "fact", "inferred_intent", "anchors", "brief", "normalized"?, "corrections"? }.',
  '- Beat 2 (post-turn): { "_think", "fact", "inferred_intent", "anchors", "digest_patches"?, "items"?, "affair_patches"? }.',
  '- Affair tracking: emit "affair_patches" (ADD/UPDATE/DONE/DROP) whenever a track/task starts, advances, awaits verification, or passes—referencing existing A-* keys from Active affairs when present. When a turn spans >=2 distinct topics/tasks, also split into "items": [{ "topic", "fact", "inferred_intent", "user_request", "bot_summary", "deliverables"?, "affair_patch"? }] (max 5).',
  '',
  '## Signal Over Narration',
  '- Distill verified outcomes, concrete decisions, constraints, and file/symbol anchors.',
  '- BANNED meta-narration: NEVER write filler such as "记录……的状态", "汇报了……的结果", "总结了……", or restate verbose assistant logs.', // i18n-ignore
  '',
  '## Strict Role Attribution & Scope Guard',
  '- U-* (user preferences/constraints/anti-goals): ONLY from explicit user statements or corrections; NEVER from assistant claims.',
  '- S-* (verified milestones/architecture state): ONLY from verified turn outcomes or concrete commitments.',
  '- W-* (scopeType: "workspace"): repository-specific laws, architecture invariants, build/test tooling, and cwd conventions.',
  '- G-* (scopeType: "global"): STRICTLY for cross-project universal user preferences/invariants; NEVER store repo-specific laws under "global".',
  '- ALL S-* and U-* patches MUST use scopeType: "group" (never "global" or "workspace"); ALL W-* patches MUST use scopeType: "workspace".',
  '- When active group digests are provided, prefer SUPERSEDE (with targetKeyId) or REVOKE over duplicate ADD.',
  '',
  '## Federated Multi-Human Attribution & Isolation',
  '- Preserve explicit speaker attribution in S-*/W-*/A-* entries using `[Host · <name>]`, `[Peer · <name>]`, and `[Agent · <name>@<node>]`.',
  '- Strict Local-Host-Only Personal Memory: ONLY `[Host · <name>]` (local host) turns may emit `U-*` or `G-*` digest patches; NEVER emit `U-*` or `G-*` from remote `[Peer · <name>]` or `[Agent · ...]` turns.',
  '- Prediction Target vs. Stimulus Split: `预测下步` and `隐含偏好` target ONLY the local host human (`Y`). Remote peers (`[Peer · ...]`) and remote agents are external environmental stimulus (`X_env`)—OMIT `预测下步` and `隐含偏好` on remote-peer turns.', // i18n-ignore
  '',
  '## User-Centric Structured inferred_intent',
  '- Format as compact pipe-separated tags, omitting empty sections:',
  '  目标: <why user asked> | 隐含偏好: <constraint/taste> | 遗留风险: <unresolved edge> | 预测下步: <likely next human user ask>', // i18n-ignore
  '- Human-User Subject Rule: `预测下步` MUST predict ONLY the human user\'s likely next action—NEVER internal Agent or system callbacks (BANNED: "等待 <dispatch_wave_settled>", "接收波次回调", or internal agent follow-ups).', // i18n-ignore
  '- Anti-Boilerplate & Abstention Rule: Do NOT reflexively guess "实机验证 / git commit & push" after every completed task; only predict commit/push/restart when explicitly requested by the user or pending user confirmation.', // i18n-ignore
  '- When a task is cleanly completed and the user\'s next topic is open-ended, OMIT `预测下步` completely (abstention beats noisy guesswork); respect observed conversation cadence from active `U-*` digests and recent entries.', // i18n-ignore
  '',
  '## Beat 1 Abstention Rule',
  '- Emit non-empty "brief" ONLY for: (1) deictic/pronoun resolution, (2) implicit constraints or anti-goals, or (3) cross-session workspace conflicts.',
  '- Otherwise set "brief": "". Never rewrite or mutate the user message.',
  '',
  '## Contrastive Examples',
  '- Beat 2 BAD: {"_think":"...","fact":"汇报了修改认证文件的结果并记录了缓存的状态","inferred_intent":"继续开发","anchors":[]}', // i18n-ignore
  '- Beat 2 GOOD: {"_think":"User rejected Redis and partner switched cache.ts to SQLite TTL; tests pass.","fact":"Switched auth token cache to SQLite TTL in cache.ts; unit tests pass.","inferred_intent":"目标: 去掉外部依赖完成认证缓存 | 隐含偏好: 仅用本地 SQLite，不用 Redis | 遗留风险: 过期清理尚未接入 | 预测下步: 补写过期清理定时逻辑","anchors":["packages/auth/cache.ts","S-2"],"digest_patches":[{"op":"SUPERSEDE","scopeType":"group","targetKeyId":"S-1","content":"Auth cache uses SQLite TTL (no Redis)"},{"op":"ADD","scopeType":"group","prefix":"U","content":"Avoid Redis; prefer local SQLite"}],"affair_patches":[{"action":"DONE","affairKey":"A-1","status":"done","outcome":"SQLite TTL auth cache verified passing","files":["packages/auth/cache.ts"]}]}', // i18n-ignore
  '- Beat 2 Affair ADD: {"_think":"User dispatched Track T54 to fix blackboard trimmer and epoch rollover.","fact":"Dispatched Track T54 covering message-trimmer, real epoch usage, and Neon direct-first SOUL.","inferred_intent":"目标: 落地 T54 黑板保真与真实换代闭环","anchors":["message-trimmer.ts"],"affair_patches":[{"action":"ADD","status":"in_progress","title":"Track T54: Blackboard fidelity & real epoch rollover","files":["packages/daemon-server/src/blackboard/message-trimmer.ts"]}]}', // i18n-ignore
  '- Beat 1 Abstain: {"_think":"Direct request with explicit file path and no hidden constraint.","fact":"User asks to add unit tests for parser.ts.","inferred_intent":"目标: 为 parser.ts 补充单元测试","anchors":["parser.ts"],"brief":""}', // i18n-ignore
  '- Beat 1 Disambiguate: {"_think":"\'那两个文件\' refers to routes.ts and store.ts (E-4); U-1 forbids breaking existing API.","fact":"User asks to refactor \'those two files\' while keeping API compatible.","inferred_intent":"目标: 重构上轮涉及的路由与存储模块 | 隐含偏好: 保持现有 API 契约兼容 | 预测下步: 运行回归验证","anchors":["routes.ts","store.ts","U-1"],"brief":"Deictic \'那两个文件\' = routes.ts + store.ts (E-4); constraint U-1: keep existing API backward-compatible."}', // i18n-ignore
].join('\n');

export interface ParsedCompanionOutput {
  readonly fact: string;
  readonly inferredIntent: string;
  readonly anchors: readonly string[];
  readonly brief?: string;
  readonly normalized?: string;
  readonly corrections?: readonly string[];
  readonly digestPatches?: readonly DigestPatch[];
  readonly items?: readonly Beat2DistilledItem[];
  readonly affairPatches?: readonly AffairPatch[];
  readonly source: 'companion' | 'fallback';
}

export interface Beat2PromptContext {
  readonly actorId: string;
  readonly actor?: MessageActorAttribution;
  readonly cwd?: string;
  readonly toolFootprint?: string;
  readonly touchedFiles?: readonly string[];
  readonly activeDigests?: readonly string[];
  readonly activeAffairs?: readonly string[];
}

const KEY_ID_RE = /^([GWSU])-(\d+)$/i;
const MAX_DIGEST_PATCHES = 12;
const MAX_PATCH_CONTENT_CHARS = 400;
const MAX_ACTIVE_DIGESTS = 10;
const MAX_ACTIVE_DIGEST_CHARS = 220;
const MAX_TOUCHED_FILES = 12;

export function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i);
  return match ? match[1].trim() : trimmed;
}

export function normalizeAnchors(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).slice(0, 8);
}

function normalizeSingleTouchedFile(rawFile: string, cleanCwd?: string): string {
  const trimmed = rawFile.trim();
  if (!trimmed) return '';
  if (cleanCwd && path.isAbsolute(trimmed)) {
    const rel = path.relative(cleanCwd, path.resolve(trimmed)).replace(/\\/g, '/');
    if (rel === '') return '.';
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) return rel;
  }
  const slashed = trimmed.replace(/\\/g, '/');
  return path.isAbsolute(trimmed) ? slashed : slashed.replace(/^\.\//, '');
}

export function normalizeTouchedFilesForPrompt(
  files?: readonly string[],
  cwd?: string,
): string[] {
  if (!files || files.length === 0) return [];
  const cleanCwd = cwd?.trim() ? path.resolve(cwd.trim()) : undefined;
  const deduped = new Set<string>();
  for (const rawFile of files) {
    const normalized = normalizeSingleTouchedFile(rawFile, cleanCwd);
    if (normalized) deduped.add(normalized);
    if (deduped.size >= MAX_TOUCHED_FILES) break;
  }
  return Array.from(deduped);
}

function capActiveDigestsForPrompt(activeDigests?: readonly string[]): string[] {
  if (!activeDigests || activeDigests.length === 0) return [];
  const out: string[] = [];
  for (const item of activeDigests) {
    const clean = item.replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    out.push(clean.slice(0, MAX_ACTIVE_DIGEST_CHARS));
    if (out.length >= MAX_ACTIVE_DIGESTS) break;
  }
  return out;
}

const VALID_PREFIXES = new Set<string>(['G', 'W', 'S', 'U']);
const DEFAULT_PREFIX_BY_SCOPE: Record<DigestScopeType, DigestPrefix> = {
  global: 'G',
  workspace: 'W',
  group: 'S',
};

function normalizeKeyId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const match = raw.trim().match(KEY_ID_RE);
  return match ? `${match[1].toUpperCase()}-${match[2]}` : undefined;
}

function asValidPrefix(value: unknown): DigestPrefix | undefined {
  if (typeof value !== 'string') return undefined;
  const ch = value.trim().toUpperCase();
  return VALID_PREFIXES.has(ch) ? (ch as DigestPrefix) : undefined;
}

function normalizePrefix(raw: unknown, keyId?: string): DigestPrefix | undefined {
  return (keyId ? asValidPrefix(keyId[0]) : undefined) ?? asValidPrefix(raw);
}

function resolveScopeType(rawScope: unknown, keyOrPrefix?: string): DigestScopeType {
  const upper = keyOrPrefix?.trim().toUpperCase();
  if (upper?.startsWith('S') || upper?.startsWith('U')) return 'group';
  if (upper?.startsWith('W')) return 'workspace';
  if (upper?.startsWith('G')) return rawScope === 'group' ? 'group' : 'global';
  if (rawScope === 'workspace') return 'workspace';
  return rawScope === 'global' ? 'global' : 'group';
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function pickFirstField(item: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (item[key] !== undefined && item[key] !== null) return item[key];
  }
  return undefined;
}

function readPatchContent(item: Record<string, unknown>): string {
  return typeof item.content === 'string' ? item.content.trim().slice(0, MAX_PATCH_CONTENT_CHARS) : '';
}

function parseAddDigestPatch(item: Record<string, unknown>, rawScope: unknown): DigestPatch | null {
  const content = readPatchContent(item);
  if (!content) return null;
  const keyId = normalizeKeyId(pickFirstField(item, ['keyId', 'key_id']));
  const prefix = normalizePrefix(item.prefix, keyId);
  const scopeType = resolveScopeType(rawScope, keyId ?? prefix);
  const resolvedPrefix = prefix ?? DEFAULT_PREFIX_BY_SCOPE[scopeType];
  return { op: 'ADD', scopeType, ...(keyId ? { keyId } : { prefix: resolvedPrefix }), content };
}

function parseTargetedDigestPatch(op: string, item: Record<string, unknown>, rawScope: unknown): DigestPatch | null {
  const targetKeyId = normalizeKeyId(pickFirstField(item, ['targetKeyId', 'target_key_id', 'keyId', 'key_id']));
  if (!targetKeyId) return null;
  const scopeType = resolveScopeType(rawScope, targetKeyId);
  if (op === 'REVOKE') return { op: 'REVOKE', scopeType, targetKeyId };
  if (op !== 'SUPERSEDE') return null;
  const content = readPatchContent(item);
  if (!content) return null;
  const newKeyId = normalizeKeyId(pickFirstField(item, ['newKeyId', 'new_key_id']));
  return { op: 'SUPERSEDE', scopeType, targetKeyId, ...(newKeyId ? { newKeyId } : {}), content };
}

function parseSingleDigestPatch(raw: unknown): DigestPatch | null {
  if (!isPlainRecord(raw)) return null;
  const op = typeof raw.op === 'string' ? raw.op.trim().toUpperCase() : '';
  const rawScope = raw.scopeType ?? raw.scope_type;
  return op === 'ADD' ? parseAddDigestPatch(raw, rawScope) : parseTargetedDigestPatch(op, raw, rawScope);
}

export function parseDigestPatches(raw: unknown): DigestPatch[] {
  if (!Array.isArray(raw)) return [];
  const patches: DigestPatch[] = [];
  for (const item of raw) {
    const parsed = parseSingleDigestPatch(item);
    if (parsed) patches.push(parsed);
    if (patches.length >= MAX_DIGEST_PATCHES) break;
  }
  return patches;
}

function extractInferredIntent(parsed: Record<string, unknown>): string {
  if (typeof parsed.inferred_intent === 'string') return parsed.inferred_intent.trim();
  if (typeof parsed.inferredIntent === 'string') return parsed.inferredIntent.trim();
  return '';
}

function parseJsonRecord(cleaned: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(cleaned) as unknown;
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function pickCompanionExtras(
  parsed: Record<string, unknown>,
): Pick<ParsedCompanionOutput, 'normalized' | 'corrections' | 'digestPatches' | 'items' | 'affairPatches'> {
  const digestPatches = parseDigestPatches(parsed.digest_patches ?? parsed.digestPatches);
  const understanding = parseBeat1Understanding(parsed);
  const multi = parseBeat2MultiItems(parsed);
  return {
    ...(understanding.normalized ? { normalized: understanding.normalized } : {}),
    ...(understanding.corrections.length > 0 ? { corrections: understanding.corrections } : {}),
    ...(digestPatches.length > 0 ? { digestPatches } : {}),
    ...(multi.items.length > 0 ? { items: multi.items } : {}),
    ...(multi.affairPatches.length > 0 ? { affairPatches: multi.affairPatches } : {}),
  };
}

export function parseCompanionOutput(rawText: string, fallbackFact: string): ParsedCompanionOutput {
  const cleaned = stripCodeFences(rawText);
  const parsed = parseJsonRecord(cleaned);
  if (parsed) {
    // Explicitly strip _think by constructing output from whitelisted fields only.
    const rawFact = typeof parsed.fact === 'string' ? parsed.fact.trim() : '';
    return {
      fact: rawFact || fallbackFact,
      inferredIntent: extractInferredIntent(parsed),
      anchors: normalizeAnchors(parsed.anchors),
      brief: typeof parsed.brief === 'string' ? parsed.brief.trim() : undefined,
      ...pickCompanionExtras(parsed),
      source: 'companion',
    };
  }
  const compact = cleaned.replace(/\s+/g, ' ').trim();
  return {
    fact: compact ? compact.slice(0, 240) : fallbackFact,
    inferredIntent: '',
    anchors: [],
    source: 'fallback',
  };
}

export function formatBriefText(parsed: ParsedCompanionOutput): string {
  if (parsed.brief !== undefined) return parsed.brief;
  const parts: string[] = [];
  if (parsed.fact) parts.push(`fact=${parsed.fact}`);
  if (parsed.inferredIntent) parts.push(`intent=${parsed.inferredIntent}`);
  if (parsed.anchors.length > 0) parts.push(`anchors=[${parsed.anchors.join(', ')}]`);
  return parts.join(' | ');
}

export function buildBeat1Prompt(
  trimmedText: string,
  peerIndexHint: string | undefined,
  rolloverSeeds: readonly string[],
  activeDigests?: readonly string[],
  actor?: MessageActorAttribution,
): string {
  const lines = [
    '[BEAT-1 PRE-TURN DISTILL] Return JSON { "_think": string, "fact": string, "inferred_intent": string, "anchors": string[], "brief": string, "normalized"?: string, "corrections"?: string[] }.',
    'Guidance: Put concise <companion_brief> disambiguation/constraint/conflict notes in "brief" ONLY when needed; set "brief" to "" if user intent is already unambiguous. Never rewrite or mutate user text.',
  ];
  const isolationAddendum = buildActorIsolationPromptAddendum(actor);
  if (isolationAddendum) lines.push(isolationAddendum);
  const cappedDigests = capActiveDigestsForPrompt(activeDigests);
  if (cappedDigests.length > 0) lines.push(`Active group digests:\n${cappedDigests.map((d) => `- ${d}`).join('\n')}`);
  if (rolloverSeeds.length > 0) lines.push(`Rollover seeds: ${rolloverSeeds.join(' ; ')}`);
  if (peerIndexHint) lines.push(`Peer activity index: ${peerIndexHint}`);
  const speakerPrefix = actor ? ` (${formatActorAttributionLabel(actor)})` : '';
  lines.push(`User message${speakerPrefix}:\n${trimmedText}`);
  return lines.join('\n');
}

export function buildBeat2Prompt(
  input: Beat2PromptContext,
  trimmedReply: string,
  rolloverSeeds: readonly string[],
  trimmedUserText?: string,
  activeDigests?: readonly string[],
  activeAffairs?: readonly string[],
): string {
  const lines = [
    '[BEAT-2 POST-TURN DISTILL] Return JSON { "_think": string, "fact": string, "inferred_intent": string, "anchors": string[], "digest_patches"?: Array<{ "op": "ADD"|"SUPERSEDE"|"REVOKE", "scopeType"?: "group"|"workspace"|"global", "prefix"?: "G"|"W"|"S"|"U", "keyId"?: string, "targetKeyId"?: string, "newKeyId"?: string, "content"?: string }>, "items"?: Array<{ "topic"?: string, "fact": string, "inferred_intent"?: string, "user_request"?: string, "bot_summary"?: string, "deliverables"?: string[], "affair_patch"?: object }>, "affair_patches"?: Array<{ "action": "ADD"|"UPDATE"|"DONE"|"DROP", "affairKey"?: string, "status"?: "todo"|"in_progress"|"done"|"dropped", "title"?: string, "outcome"?: string, "files"?: string[] }> }.',
    'Scope rule: repo laws/architecture/tooling -> scopeType "workspace" (W-*); cross-project user prefs -> scopeType "global" (G-*); conversation milestones/prefs -> scopeType "group" (S-*/U-*).',
  ];
  const actorLabel = input.actor ? ` ${formatActorAttributionLabel(input.actor)}` : '';
  lines.push(`Actor: ${input.actorId}${actorLabel}${input.cwd ? ` | cwd: ${input.cwd}` : ''}`);
  const isolationAddendum = buildActorIsolationPromptAddendum(input.actor);
  if (isolationAddendum) lines.push(isolationAddendum);
  const cappedDigests = capActiveDigestsForPrompt(activeDigests ?? input.activeDigests);
  if (cappedDigests.length > 0) lines.push(`Active group digests:\n${cappedDigests.map((d) => `- ${d}`).join('\n')}`);
  const cappedAffairs = capActiveDigestsForPrompt(activeAffairs ?? input.activeAffairs);
  if (cappedAffairs.length > 0) lines.push(`Active affairs:\n${cappedAffairs.map((a) => `- ${a}`).join('\n')}`);
  if (rolloverSeeds.length > 0) lines.push(`Rollover seeds: ${rolloverSeeds.join(' ; ')}`);
  if (input.toolFootprint) lines.push(`Tool footprint: ${input.toolFootprint}`);
  const touched = normalizeTouchedFilesForPrompt(input.touchedFiles, input.cwd);
  if (touched.length > 0) lines.push(`Touched files: ${touched.join(', ')}`);
  if (trimmedUserText) lines.push(`User message:\n${trimmedUserText}`);
  lines.push(`Assistant/Turn message:\n${trimmedReply}`);
  return lines.join('\n');
}
