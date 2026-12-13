/**
 * Purpose: Pure parsers for AskUserQuestion / ask_question previews, inline answers, and settled choice docks.
 * Context: Aligns timeline rows and ComposerAskQuestionDock with Claude Desktop, T3Code, and AGY ask_question flows.
 * Exports/Usage: Export isAskQuestionTool, extractAskQuestionPreview/Answer/Summary, extractStructuredAskQuestionsFromTool, extractInteractiveQuestionFromSettledMessage, formatUserChoiceReply.
 * Prerequisites: Node >= 22.18.0 ESM (erasableSyntaxOnly: true), zero DOM/React dependencies.
 */
export interface AskQuestionToolLike { readonly toolName?: string; readonly canonicalName?: string; readonly arguments?: Record<string, unknown>; readonly input?: Record<string, unknown>; readonly status?: string; readonly output?: unknown; readonly result?: unknown; }
export interface AskQuestionSummary { readonly questionPreview: string; readonly questionCount: number; readonly options: readonly string[]; readonly answerText: string | null; }
export interface StructuredAskOption { readonly label: string; readonly description?: string; readonly recommended?: boolean; }
export interface StructuredAskQuestion { readonly question: string; readonly header?: string; readonly options: readonly StructuredAskOption[]; readonly multiSelect?: boolean; }
export type ChoiceSelectionValue = string | readonly string[];

const ASK_NAMES = new Set(['ask_question', 'askuserquestion', 'ask_user_question', 'request_user_input']);
const ANSWER_KEYS = ['answers', 'answer', 'selectedOptions', 'selected', 'selectedOption', 'choices', 'choice', 'response', 'value', 'output', 'result', 'content', 'text'] as const;
const REC_RE = /\(\s*recommended\s*\)|[（(]\s*推荐\s*[）)]/gi;
const CUE_RE = /[?？]|选择|请问|哪个|哪项|如何|怎么|偏好|方案|倾向|which|choose|select|prefer|option|pick|would you|do you/i;
const norm = (v: string): string => v.replace(/\s+/g, ' ').trim();
const clip = (v: string, max: number): string => { const c = norm(v); return !c ? '' : c.length <= max ? c : `${c.slice(0, Math.max(1, max - 1))}…`; };
const optIsRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const stripMcp = (n: string): string => n.trim().toLowerCase().replace(/^mcp__.*?__/, '');
const readStr = (rec: Record<string, unknown>, keys: readonly string[]): string => {
  for (const k of keys) if (typeof rec[k] === 'string' && norm(rec[k] as string)) return norm(rec[k] as string);
  return '';
};
function splitOptionLabelDesc(raw: string, explicitRec = false): StructuredAskOption | null {
  const recommended = explicitRec || REC_RE.test(raw);
  REC_RE.lastIndex = 0;
  const cleaned = norm(raw.replace(REC_RE, '').replace(/^\*\*|\*\*$/g, ''));
  if (!cleaned) return null;
  const sep = /\s+(?:—|–|-)\s+|[:：]\s+/.exec(cleaned);
  const label = norm((sep ? cleaned.slice(0, sep.index) : cleaned).replace(/\*\*/g, ''));
  const desc = sep ? norm(cleaned.slice(sep.index + sep[0].length)) : '';
  return { label: label || cleaned, ...(desc ? { description: desc } : {}), ...(recommended ? { recommended: true } : {}) };
}
function collectStructuredOptions(rawOptions: unknown): StructuredAskOption[] {
  if (!Array.isArray(rawOptions)) return [];
  return rawOptions.flatMap((opt): StructuredAskOption[] => {
    if (typeof opt === 'string') { const p = splitOptionLabelDesc(opt); return p ? [p] : []; }
    if (!optIsRec(opt)) return [];
    const p = splitOptionLabelDesc(readStr(opt, ['label', 'title', 'name', 'value']), opt.recommended === true);
    const desc = readStr(opt, ['description', 'desc', 'detail', 'subtitle']) || p?.description;
    return p ? [{ label: p.label, ...(desc ? { description: desc } : {}), ...(p.recommended ? { recommended: true } : {}) }] : [];
  });
}
function parseAnswerText(raw: string): string {
  const t = raw.trim();
  if (!t) return '';
  const quoted = [...t.matchAll(/"[^"]+"\s*=\s*"([^"]+)"/g)].map((m) => norm(m[1])).filter(Boolean);
  if (quoted.length > 0) return quoted.join(' · ');
  const numbered = t.split(/\r?\n/).map((l) => /^\s*(?:A\d+|Answer\s*\d*)\s*:\s*(.+)$/i.exec(l)?.[1] ?? '').map(norm).filter(Boolean);
  return numbered.length > 0 ? numbered.join(' · ') : norm(t);
}
function formatAnswerNode(v: unknown): string {
  if (typeof v === 'string') return parseAnswerText(v);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(formatAnswerNode).filter(Boolean).join(' · ');
  if (!optIsRec(v)) return '';
  return readStr(v, ['answer', 'selected', 'selectedOption', 'label', 'text', 'value', 'response']) || Object.values(v).map(formatAnswerNode).filter(Boolean).join(' · ');
}
function extractAnswerRaw(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (t.startsWith('{') || t.startsWith('[')) { try { const p = extractAnswerRaw(JSON.parse(t)); if (p) return p; } catch { /* fallback */ } }
    return parseAnswerText(raw);
  }
  if (Array.isArray(raw)) return formatAnswerNode(raw);
  if (!optIsRec(raw)) return '';
  for (const k of ANSWER_KEYS) if (raw[k] !== undefined) { const hit = extractAnswerRaw(raw[k]); if (hit) return hit; }
  return formatAnswerNode(raw);
}
export function isAskQuestionTool(toolStep: AskQuestionToolLike | null | undefined): boolean {
  return Boolean(toolStep && (ASK_NAMES.has(stripMcp(toolStep.toolName ?? '')) || ASK_NAMES.has(stripMcp(toolStep.canonicalName ?? ''))));
}
export function extractStructuredAskQuestionsFromTool(toolStep: AskQuestionToolLike | null | undefined): StructuredAskQuestion[] | null {
  if (!isAskQuestionTool(toolStep)) return null;
  const args = toolStep?.arguments ?? toolStep?.input;
  if (!optIsRec(args)) return null;
  const rawList = Array.isArray(args.questions) ? args.questions : [args];
  const out = rawList.flatMap((item): StructuredAskQuestion[] => {
    if (typeof item === 'string' && norm(item)) return [{ question: norm(item), options: [] }];
    if (!optIsRec(item)) return [];
    const question = readStr(item, ['question', 'prompt', 'text', 'title', 'message', 'header']);
    if (!question) return [];
    const header = readStr(item, ['header']);
    const multi = Boolean(item.multiSelect ?? item.multi_select ?? item.allowMultiple);
    return [{ question, ...(header && header !== question ? { header } : {}), options: collectStructuredOptions(item.options), ...(multi ? { multiSelect: true } : {}) }];
  });
  return out.length > 0 ? out : null;
}
export function extractAskQuestionPreview(toolStep: AskQuestionToolLike | null | undefined, maxLen = 88): string | null {
  const qs = extractStructuredAskQuestionsFromTool(toolStep);
  return qs ? (clip(qs.length === 1 ? qs[0].question : `${qs[0].question} (+${qs.length - 1})`, maxLen) || null) : null;
}
export function extractAskQuestionAnswer(toolStep: AskQuestionToolLike | null | undefined, maxLen = 120): string | null {
  if (!isAskQuestionTool(toolStep) || !toolStep || toolStep.status === 'pending' || toolStep.status === 'running') return null;
  return clip(extractAnswerRaw(toolStep.output !== undefined ? toolStep.output : toolStep.result), maxLen) || null;
}
export function extractAskQuestionSummary(toolStep: AskQuestionToolLike | null | undefined): AskQuestionSummary | null {
  const qs = extractStructuredAskQuestionsFromTool(toolStep);
  const questionPreview = extractAskQuestionPreview(toolStep), answerText = extractAskQuestionAnswer(toolStep);
  return (questionPreview || answerText) ? { questionPreview: questionPreview ?? '', questionCount: qs?.length ?? 0, options: (qs ?? []).flatMap((q) => q.options.map((o) => o.label)), answerText } : null;
}
function parseChoiceLine(line: string): { option: StructuredAskOption; explicit: boolean } | null {
  const exp = /^\s*(?:[-*+]\s+)?(?:\[\s*[xX ]?\s*\]\s*)?\[(\d{1,2})\]\s+(.+)$/.exec(line)
    ?? /^\s*[-*+]\s+\[\s*\]\s+(.+)$/.exec(line) ?? /^\s*(?:[-*+]\s+)?([A-H])[)）]\s+(.+)$/.exec(line);
  if (exp) { const option = splitOptionLabelDesc(exp[exp.length - 1]); return option ? { option, explicit: true } : null; }
  const num = /^\s*(?:[-*+]\s+)?(\d{1,2})[.)、]\s+(.+)$/.exec(line);
  const option = num ? splitOptionLabelDesc(num[2]) : null;
  return option ? { option, explicit: false } : null;
}
function extractTailMarkdownQuestion(content: string): StructuredAskQuestion[] | null {
  let inFence = false;
  const lines = content.split(/\r?\n/).map((l) => (/^\s*(?:```|~~~)/.test(l) ? ((inFence = !inFence), '') : inFence ? '' : l));
  let idx = lines.length - 1;
  while (idx >= 0 && !lines[idx].trim()) idx -= 1;
  if (idx >= 1 && !parseChoiceLine(lines[idx]) && parseChoiceLine(lines[idx - 1]) && lines[idx].trim().length <= 60 && /[?？:：]$/.test(lines[idx].trim())) idx -= 1;
  const parsed: Array<{ option: StructuredAskOption; explicit: boolean }> = [];
  for (; idx >= 0; idx -= 1) { const hit = parseChoiceLine(lines[idx]); if (!hit) break; parsed.unshift(hit); }
  if (parsed.length < 2) return null;
  while (idx >= 0 && !lines[idx].trim()) idx -= 1;
  const qLine = idx >= 0 ? norm(lines[idx].replace(/^[#>\s]+/, '').replace(/[*_`]+$/g, '').replace(/^[*_`]+/, '')) : '';
  if (!/[?？:：]$/.test(qLine) || (!parsed.every((p) => p.explicit) && qLine.endsWith(':') && !CUE_RE.test(qLine))) return null;
  return [{ question: qLine, options: parsed.map((p) => p.option) }];
}
function hasResolvedToolAnswer(step: AskQuestionToolLike): boolean {
  const raw = step.status === 'completed' ? (step.output !== undefined ? step.output : step.result) : undefined;
  if (raw === undefined || raw === null || raw === '') return false;
  if (typeof raw === 'string' && /^(?:waiting|pending|presented|asked)/i.test(raw.trim())) return false;
  return (!optIsRec(raw) || ANSWER_KEYS.some((k) => raw[k] !== undefined)) && Boolean(extractAskQuestionAnswer(step));
}
export function extractInteractiveQuestionFromSettledMessage(message: { readonly senderKind?: string; readonly content?: string; readonly meta?: unknown } | null | undefined): StructuredAskQuestion[] | null {
  if (!message || (message.senderKind && message.senderKind !== 'partner')) return null;
  const meta = optIsRec(message.meta) ? message.meta : null, traj = meta && optIsRec(meta.trajectory) ? meta.trajectory : null;
  const list = [traj?.toolCalls, meta?.toolCalls, traj?.steps, meta?.steps].find(Array.isArray) ?? [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const step = list[i] as AskQuestionToolLike;
    if (!isAskQuestionTool(step)) continue;
    if (hasResolvedToolAnswer(step)) return null;
    const qs = extractStructuredAskQuestionsFromTool(step);
    return qs?.some((q) => q.options.length > 0) ? qs : ((typeof message.content === 'string' ? extractTailMarkdownQuestion(message.content) : null) ?? qs);
  }
  return typeof message.content === 'string' ? extractTailMarkdownQuestion(message.content) : null;
}
export function formatUserChoiceReply(questions: readonly StructuredAskQuestion[], selections: Readonly<Record<string | number, ChoiceSelectionValue>>, customTexts: Readonly<Record<string | number, string>> = {}): string {
  return questions.flatMap((q, i) => {
    const raw = selections[i] ?? selections[q.question];
    const picked = (Array.isArray(raw) ? raw : raw ? [raw] : []).map((s) => norm(String(s))).filter(Boolean);
    const custom = norm(customTexts[i] ?? customTexts[q.question] ?? '');
    if (custom && !picked.includes(custom)) picked.push(custom);
    return picked.length === 0 ? [] : [questions.length === 1 ? picked.join('、') : `${i + 1}. ${q.header ?? q.question}: ${picked.join('、')}`];
  }).join('\n');
}