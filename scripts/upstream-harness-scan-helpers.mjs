/**
 * Purpose: Pure classification, git output parsing, atomic state persistence, and report formatting helpers for upstream CC+AGY harness scanner.
 * Context: Supports scripts/scan-upstream-harness-updates.mjs while keeping CLI orchestration modular, unit-testable, and <= 450 lines.
 * Exports/Usage: Export CC_RULES, AGY_RULES, classifyCommit, classifyCommits, parseLsRemoteHead, parseGitLogWithFiles, readScanState, writeScanStateAtomic, applyScanResultToState, applyMarkMergedToState, formatRoutineSummary, formatMarkdownReport.
 * Prerequisites: Node >= 22.18.0 ESM; zero external npm dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';

const MAX_HISTORY_ENTRIES = 20;
const DEFAULT_ROUTINE_MAX_CHARS = 1800;

export const CC_RULES = [
  { label: 'claude-code', pattern: /\bclaude[\s_-]*code\b/i },
  { label: 'claude-agent-sdk', pattern: /claude[\s_-]*agent[\s_-]*sdk/i },
  { label: 'anthropic', pattern: /\banthropic\b/i },
  { label: 'claude-model', pattern: /claude[\s_-]*(?:opus|sonnet|haiku)\b/i },
  { label: 'stream-json', pattern: /stream[\s_-]*json/i },
  { label: 'fast_mode', pattern: /fast[\s_-]*mode/i },
  { label: 'effort', pattern: /\beffort\b/i },
  { label: 'rate_limit', pattern: /rate[\s_-]*limit/i },
  { label: 'mcp', pattern: /(?:^|[^a-z0-9])mcp(?:$|[^a-z0-9])|Mcp/ },
  { label: 'hooks', pattern: /\bhooks?\b/i },
];

export const AGY_RULES = [
  { label: 'antigravity', pattern: /antigravity/i },
  { label: 'agy', pattern: /(?:^|[^a-z0-9])agy(?:$|[^a-z0-9])|Agy/ },
  { label: 'acp', pattern: /(?:^|[^a-z0-9])acp(?:$|[^a-z0-9])|Acp/ },
  { label: 'gemini', pattern: /\bgemini\b/i },
  { label: 'neon', pattern: /(?:^|[^a-z0-9])neon(?:$|[^a-z0-9])|Neon/ },
  { label: 'carbon', pattern: /(?:^|[^a-z0-9])carbon(?:$|[^a-z0-9])|Carbon/ },
  { label: 'helium', pattern: /(?:^|[^a-z0-9])helium(?:$|[^a-z0-9])|Helium/ },
  { label: 'hydrogen', pattern: /(?:^|[^a-z0-9])hydrogen(?:$|[^a-z0-9])|Hydrogen/ },
  { label: 'quota', pattern: /\bquota\b|quota[-_]|[-_]quota/i },
  { label: 'failover', pattern: /fail[\s_-]?over/i },
];

export function matchRuleLabels(text, rules) {
  const source = String(text ?? '');
  const labels = [];
  for (const rule of rules) {
    if (rule.pattern.test(source)) labels.push(rule.label);
  }
  return labels;
}

export function classifyCommit(commit) {
  const files = Array.isArray(commit?.files) ? commit.files : [];
  const haystack = `${String(commit?.subject ?? '')}\n${files.join('\n')}`;
  const ccMatches = matchRuleLabels(haystack, CC_RULES);
  const agyMatches = matchRuleLabels(haystack, AGY_RULES);
  const isCC = ccMatches.length > 0;
  const isAGY = agyMatches.length > 0;
  const buckets = [];
  if (isCC) buckets.push('CC');
  if (isAGY) buckets.push('AGY');
  return { ...commit, files, isCC, isAGY, ccMatches, agyMatches, buckets };
}

export function classifyCommits(commits) {
  const classified = (commits ?? []).map(classifyCommit);
  const ccCommits = classified.filter((c) => c.isCC);
  const agyCommits = classified.filter((c) => c.isAGY);
  const relevantCommits = classified.filter((c) => c.isCC || c.isAGY);
  return {
    classified,
    ccCommits,
    agyCommits,
    relevantCommits,
    ccCount: ccCommits.length,
    agyCount: agyCommits.length,
    totalDelta: classified.length,
    ignoredCount: classified.length - relevantCommits.length,
  };
}

export function parseLsRemoteHead(stdout, branch) {
  const expectedRef = `refs/heads/${branch}`;
  const lines = String(stdout ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    const [oid, ref] = line.split(/\s+/);
    if (oid && /^[0-9a-f]{40,64}$/i.test(oid) && ref === expectedRef) return oid.toLowerCase();
  }
  return null;
}

export function parseGitLogWithFiles(stdout, options = {}) {
  const includeParents = Boolean(options?.includeParents);
  const skipRootCommits = Boolean(options?.skipRootCommits);
  const blocks = String(stdout ?? '').split('__COMMIT__\n').filter((b) => b.trim());
  const commits = [];
  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    const header = lines.shift() ?? '';
    const parts = header.split('\t');
    const sha = (parts[0] ?? '').trim();
    if (!/^[0-9a-f]{7,64}$/i.test(sha)) continue;
    const date = (parts[1] ?? '').trim();
    const parentsRaw = includeParents ? (parts[2] ?? '').trim() : '';
    const subjectParts = includeParents ? parts.slice(3) : parts.slice(2);
    const parents = parentsRaw ? parentsRaw.split(/\s+/).filter(Boolean) : [];
    if (skipRootCommits && parents.length === 0) continue;
    const files = lines.map((l) => l.trim()).filter(Boolean);
    commits.push({
      sha: sha.trim().toLowerCase(),
      date,
      subject: subjectParts.join('\t').trim(),
      files,
    });
  }
  return commits;
}

export function readScanState(stateFilePath) {
  const raw = fs.readFileSync(stateFilePath, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || !parsed.repos || typeof parsed.repos !== 'object') {
    throw new Error(`Invalid scan state structure in ${stateFilePath}`);
  }
  if (!Array.isArray(parsed.history)) parsed.history = [];
  return parsed;
}

export function writeScanStateAtomic(stateFilePath, state) {
  const resolved = path.resolve(stateFilePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tmpPath = `${resolved}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, resolved);
}

function cloneState(state) {
  return JSON.parse(JSON.stringify(state));
}

function buildRepoHistoryEntry(repoResult) {
  return {
    status: repoResult.status,
    head: repoResult.remoteHead ?? null,
    delta: repoResult.totalDelta ?? 0,
    ccCount: repoResult.ccCount ?? 0,
    agyCount: repoResult.agyCount ?? 0,
    truncated: Boolean(repoResult.truncated ?? repoResult.rangeTruncated),
    scannedDepth: repoResult.scannedDepth ?? 0,
    ...(repoResult.error ? { error: repoResult.error } : {}),
  };
}

export function applyScanResultToState(state, outcome, nowIso) {
  const next = cloneState(state);
  next.lastScannedAt = nowIso;
  const repoSummary = {};
  for (const res of outcome.results) {
    repoSummary[res.repo] = buildRepoHistoryEntry(res);
    const repoEntry = next.repos[res.repo];
    if (!repoEntry || res.status === 'error') continue;
    if (res.remoteHead) repoEntry.lastScannedHead = res.remoteHead;
    if (res.headDate) repoEntry.lastScannedCommitDate = res.headDate;
  }
  next.lastScanSummary = {
    ccCount: outcome.ccCount,
    agyCount: outcome.agyCount,
    totalDelta: outcome.totalDelta,
    status: outcome.status,
  };
  const history = Array.isArray(next.history) ? next.history : [];
  history.push({
    scannedAt: nowIso,
    status: outcome.status,
    ccCount: outcome.ccCount,
    agyCount: outcome.agyCount,
    totalDelta: outcome.totalDelta,
    repos: repoSummary,
  });
  next.history = history.slice(-MAX_HISTORY_ENTRIES);
  return next;
}

export function applyMarkMergedToState(state, targetRepos, nowIso) {
  const next = cloneState(state);
  const updatedRepos = [];
  for (const repoName of targetRepos) {
    const entry = next.repos[repoName];
    if (!entry) continue;
    if (entry.lastMergedHead !== entry.lastScannedHead || entry.lastMergedAt !== nowIso) {
      entry.lastMergedHead = entry.lastScannedHead;
      entry.lastMergedAt = nowIso;
      updatedRepos.push(repoName);
    }
  }
  next.lastMergedAt = nowIso;
  return { nextState: next, updatedRepos };
}

function formatRepoSummaryLines(res, stateRepos) {
  if (res.status === 'error') return [`- ${res.repo}: ERROR (${res.error})`];
  const cfg = stateRepos?.[res.repo];
  const head = (res.remoteHead ?? cfg?.lastScannedHead ?? '').slice(0, 8);
  const unmerged = cfg && res.remoteHead && cfg.lastMergedHead !== res.remoteHead ? ', unmerged' : '';
  if (res.status === 'unchanged' && res.totalDelta === 0) {
    return [`- ${res.repo}: unchanged (${head}${unmerged})`];
  }
  const depthPart = `, depth=${res.scannedDepth ?? 0}`;
  const truncPart = res.truncated ? ', TRUNCATED' : '';
  const lines = [
    `- ${res.repo}: +${res.totalDelta} commits (CC=${res.ccCount}, AGY=${res.agyCount}, head=${head}${unmerged}${depthPart}${truncPart})`,
  ];
  for (const commit of res.relevantCommits.slice(0, 3)) {
    lines.push(`  * [${commit.buckets.join('+')}] ${commit.sha.slice(0, 7)} ${commit.subject.slice(0, 90)}`);
  }
  if (res.relevantCommits.length > 3) {
    lines.push(`  * ... +${res.relevantCommits.length - 3} more CC/AGY commits`);
  }
  return lines;
}

export function formatRoutineSummary(outcome, stateRepos = {}, maxChars = DEFAULT_ROUTINE_MAX_CHARS) {
  const suffix = `\nSTATUS: ${outcome.status}`;
  const header = `Upstream CC+AGY scan (cc=${outcome.ccCount}, agy=${outcome.agyCount}, delta=${outcome.totalDelta}${outcome.dryRun ? ', dry-run' : ''}):`;
  const lines = [header];
  for (const res of outcome.results) {
    lines.push(...formatRepoSummaryLines(res, stateRepos));
  }
  const body = lines.join('\n');
  if (body.length + suffix.length <= maxChars) return `${body}${suffix}`;
  const allowed = Math.max(0, maxChars - suffix.length - 16);
  return `${body.slice(0, allowed)}\n...[truncated]${suffix}`;
}

function formatRepoMarkdownSection(res, cfg) {
  const lines = [`## ${res.repo}`, ''];
  if (res.status === 'error') {
    lines.push(`- Status: \`error\``, `- Error: ${res.error}`, '');
    return lines;
  }
  const unmerged = cfg && res.remoteHead && cfg.lastMergedHead !== res.remoteHead;
  lines.push(
    `- Status: \`${res.status}\``,
    `- Remote Head: \`${res.remoteHead ?? cfg?.lastScannedHead ?? 'unknown'}\` (${res.headDate ?? 'n/a'})`,
    `- Last Merged Head: \`${cfg?.lastMergedHead ?? 'unknown'}\` (${unmerged ? 'unmerged delta' : 'synced'})`,
    `- Commits Inspected: ${res.totalDelta} (CC=${res.ccCount}, AGY=${res.agyCount})`,
    `- Shallow Scan: truncated=\`${Boolean(res.truncated)}\`, scannedDepth=${res.scannedDepth ?? 0}`,
    '',
  );
  if (res.relevantCommits.length > 0) {
    for (const c of res.relevantCommits) {
      const tags = [...c.ccMatches, ...c.agyMatches].join(', ');
      const fileHint = c.files.slice(0, 4).join(', ');
      lines.push(`- **${c.buckets.join('+')}** \`${c.sha.slice(0, 8)}\` (${c.date}) ${c.subject} [${tags}]${fileHint ? ` — \`${fileHint}\`` : ''}`);
    }
    lines.push('');
  }
  return lines;
}

export function formatMarkdownReport(outcome, state) {
  const lines = [
    '# Upstream Harness CC + AGY Scan Report',
    '',
    `- Scanned At: ${outcome.scannedAt}`,
    `- Status: \`${outcome.status}\``,
    `- Summary: CC=${outcome.ccCount}, AGY=${outcome.agyCount}, Total Delta=${outcome.totalDelta}`,
    '',
  ];
  for (const res of outcome.results) {
    lines.push(...formatRepoMarkdownSection(res, state.repos?.[res.repo]));
  }
  return `${lines.join('\n')}\n`;
}
