/**
 * Purpose: Pure parsing, formatting, rollover aggregation, and anomaly detection helpers for session-retrospective CLI.
 * Context: Extracted from scripts/session-retrospective.mjs to keep CLI orchestration modular, testable, and <= 495L.
 * Exports/Usage: Export truncateText, formatConversationRef, parseRolloverInfo, summarizeSessionRollovers, aggregateCapacityRolloversByPartner, normalizeDispatchTitle, detectAllAnomalies.
 * Prerequisites: Node >= 22.18.0 ESM; zero external npm dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';

const IDLE_ROLLOVER_RE = /缓存空闲超时|idle[\s_-]*(?:cache|rollover|timeout|expired)/i;
const CONTEXT_K_PREFIX_RE = /上下文已达\s*(\d+(?:\.\d+)?)\s*K\b/i;
const CONTEXT_K_BEFORE_RE = /\b(\d+(?:\.\d+)?)\s*K\b(?=[^\n]*(?:token|context|threshold|watermark|rollover|epoch|新会话|上下文))/i;
const CONTEXT_K_AFTER_RE = /(?:token|context|threshold|watermark|rollover|epoch|新会话|上下文)[^\n]*?\b(\d+(?:\.\d+)?)\s*K\b/i;
const GENERIC_ROLLOVER_RE = /Epoch|新会话/i;
const UUID_CONV_RE = /^conv_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i;
const NON_PARTNER_WORDS = new Set(['new', 'epoch', 'idle', 'auto', 'the', 'a', 'session', 'this']);

export function truncateText(text, maxChars) {
  const clean = String(text ?? '').trim();
  if (!maxChars || maxChars <= 0 || clean.length <= maxChars) return clean;
  const head = Math.floor(maxChars * 0.72);
  const tail = Math.max(0, maxChars - head);
  return `${clean.slice(0, head)}\n... [omitted ${clean.length - maxChars} chars; orig=${clean.length}] ...\n${clean.slice(clean.length - tail)}`;
}

export function formatConversationRef(conversationId) {
  const id = String(conversationId ?? '').trim();
  if (!id) return '';
  if (id.startsWith('conv_bundled_')) return id;
  if (UUID_CONV_RE.test(id)) return id.slice(0, 13);
  return id.length > 24 ? id.slice(0, 13) : id;
}

export function normalizeDispatchTitle(title) {
  return String(title ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function extractRolloverPartner(text, meta, senderId) {
  if (typeof meta?.partnerId === 'string' && meta.partnerId.trim()) return meta.partnerId.trim();
  const atMatch = text.match(/@([A-Za-z0-9_.-]+)/);
  if (atMatch) return atMatch[1];
  const kvMatch = text.match(/\bpartner(?:Id)?\s*[:=]\s*([A-Za-z0-9_.-]+)/i)
    || text.match(/\bfor\s+([A-Za-z0-9_.-]+)/i);
  if (kvMatch && !NON_PARTNER_WORDS.has(kvMatch[1].toLowerCase())) return kvMatch[1];
  const cleanSender = String(senderId ?? '').trim();
  if (cleanSender && cleanSender !== 'system' && cleanSender !== 'mbot-blackboard') return cleanSender;
  return 'default';
}

function extractRolloverK(text, meta) {
  const kMatch = text.match(CONTEXT_K_PREFIX_RE)
    || text.match(CONTEXT_K_BEFORE_RE)
    || text.match(CONTEXT_K_AFTER_RE);
  if (kMatch) return Number(kMatch[1]);
  if (typeof meta?.previousTokens === 'number' && meta.previousTokens > 0) {
    return Math.round(meta.previousTokens / 1000);
  }
  return null;
}

export function parseRolloverInfo(senderKind, senderId, rawContent, meta = {}) {
  const isSystem = senderKind === 'system' || meta?.kind === 'epoch_rollover';
  if (!isSystem) return { isRollover: false, kind: null, partnerId: null, rolloverK: null };

  const text = String(rawContent ?? '');
  const isIdle = meta?.reason === 'idle_expired' || IDLE_ROLLOVER_RE.test(text);
  if (isIdle) {
    return {
      isRollover: true,
      kind: 'idle',
      partnerId: extractRolloverPartner(text, meta, senderId),
      rolloverK: null,
    };
  }

  const hasCapacityK = Boolean(
    text.match(CONTEXT_K_PREFIX_RE) || text.match(CONTEXT_K_BEFORE_RE) || text.match(CONTEXT_K_AFTER_RE),
  );
  if (meta?.reason === 'token_watermark' || hasCapacityK) {
    return {
      isRollover: true,
      kind: 'capacity',
      partnerId: extractRolloverPartner(text, meta, senderId),
      rolloverK: extractRolloverK(text, meta),
    };
  }

  if (meta?.kind === 'epoch_rollover' || GENERIC_ROLLOVER_RE.test(text)) {
    return {
      isRollover: true,
      kind: 'other',
      partnerId: extractRolloverPartner(text, meta, senderId),
      rolloverK: null,
    };
  }

  return { isRollover: false, kind: null, partnerId: null, rolloverK: null };
}

export function summarizeSessionRollovers(messages) {
  let rollovers = 0;
  let idleRollovers = 0;
  let capacityRollovers = 0;
  let maxRolloverK = 0;
  const capacityRolloversByPartner = {};

  for (const m of messages) {
    if (!m.flags.epochRollover) continue;
    rollovers += 1;
    if (m.flags.rolloverKind === 'idle') {
      idleRollovers += 1;
      continue;
    }
    if (m.flags.rolloverKind === 'capacity') {
      capacityRollovers += 1;
      const partner = m.flags.rolloverPartner || 'default';
      capacityRolloversByPartner[partner] = (capacityRolloversByPartner[partner] || 0) + 1;
      if (typeof m.flags.rolloverK === 'number' && m.flags.rolloverK > maxRolloverK) {
        maxRolloverK = m.flags.rolloverK;
      }
    }
  }
  return { rollovers, idleRollovers, capacityRollovers, maxRolloverK, capacityRolloversByPartner };
}

export function aggregateCapacityRolloversByPartner(sessions) {
  const totals = {};
  for (const sess of sessions) {
    for (const [partner, count] of Object.entries(sess.counts.capacityRolloversByPartner || {})) {
      totals[partner] = (totals[partner] || 0) + count;
    }
  }
  return totals;
}

function collectRunAndJobAnomalies(runs, dispatchJobs, anomalies) {
  for (const run of runs) {
    if (run.status === 'completed') continue;
    anomalies.push({
      severity: /daemon restart/i.test(run.errorMessage || '') ? 'high' : 'medium',
      category: 'harness_run_failure',
      conversationId: run.parentConversationId,
      ref: run.runId.slice(0, 8),
      summary: `[${run.status}] ${run.title}: ${run.errorMessage || 'no error message'}`,
    });
  }
  for (const job of dispatchJobs) {
    if (job.status === 'completed') continue;
    anomalies.push({
      severity: job.status === 'failed' ? 'high' : 'low',
      category: 'dispatch_job_non_completed',
      conversationId: job.conversationId,
      ref: job.id.slice(0, 12),
      summary: `[${job.status}] ${job.title} (wave=${job.waveId || '-'})`,
    });
  }
}

function collectDuplicateDispatchAnomalies(dispatchJobs, anomalies) {
  const groups = new Map();
  for (const job of dispatchJobs) {
    const convId = String(job.conversationId ?? '').trim();
    const waveId = String(job.waveId ?? '').trim();
    const normTitle = normalizeDispatchTitle(job.title);
    if (!convId || !waveId || !normTitle) continue;
    const key = `${convId}\0${waveId}\0${normTitle}`;
    const list = groups.get(key) || [];
    list.push(job);
    groups.set(key, list);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const first = group[0];
    const convRef = formatConversationRef(first.conversationId);
    anomalies.push({
      severity: 'medium',
      category: 'duplicate_dispatch_job',
      conversationId: first.conversationId,
      ref: convRef,
      waveId: first.waveId,
      count: group.length,
      summary: `${convRef} wave=${first.waveId} has ${group.length} duplicate dispatch jobs for "${String(first.title ?? '').trim()}"`,
    });
  }
}

function collectCallbackAndAffairAnomalies(callbacks, affairs, anomalies) {
  for (const cb of callbacks) {
    if (cb.status === 'delivered') continue;
    anomalies.push({
      severity: 'medium',
      category: 'callback_failure',
      conversationId: cb.conversationId,
      ref: cb.id,
      summary: `[${cb.status}] ${cb.label || cb.id}: ${truncateText(cb.lastError || '', 140)}`,
    });
  }
  for (const af of affairs) {
    if (af.status === 'done' || af.status === 'dropped') continue;
    const looksDone = /passed|verified|EXIT 0|upgraded|duplicate of/i.test(af.outcome || '');
    anomalies.push({
      severity: looksDone ? 'medium' : 'low',
      category: looksDone ? 'stale_open_affair' : 'open_affair',
      conversationId: af.conversationId,
      ref: af.affairKey,
      summary: `[${af.status}] ${af.convTitle || formatConversationRef(af.conversationId)} · ${af.affairKey}: ${af.title}`,
    });
  }
}

function collectSessionAnomalies(sessions, anomalies) {
  for (const sess of sessions) {
    const convRef = formatConversationRef(sess.id);
    const syncDups = sess.messages.filter((m) => m.flags.sourceSynced && m.senderKind === 'user').length;
    if (sess.isSourceSession && syncDups >= 2) {
      const contents = sess.messages.filter((m) => m.senderKind === 'user').map((m) => m.content.trim());
      if (new Set(contents).size < contents.length) {
        anomalies.push({
          severity: 'medium',
          category: 'duplicate_user_message',
          conversationId: sess.id,
          ref: convRef,
          summary: `Source session ${convRef} (${sess.sourceGroupTitle || sess.title}) has repeated user prompt entries`,
        });
      }
    }
    for (const [partnerId, capCount] of Object.entries(sess.counts.capacityRolloversByPartner || {})) {
      if (capCount < 3) continue;
      anomalies.push({
        severity: 'low',
        category: 'high_epoch_rollover',
        conversationId: sess.id,
        ref: convRef,
        partnerId,
        summary: `${sess.title} (${convRef}) partner @${partnerId} had ${capCount} capacity rollovers in window`,
      });
    }
    if ((sess.counts.maxRolloverK || 0) >= 300) {
      anomalies.push({
        severity: 'medium',
        category: 'high_context_turn',
        conversationId: sess.id,
        ref: convRef,
        maxRolloverK: sess.counts.maxRolloverK,
        summary: `${sess.title} (${convRef}) hit ${sess.counts.maxRolloverK}K context on rollover (>= 300K)`,
      });
    }
  }
}

const LARGE_BLACKBOARD_JSON_BYTES = 250_000;

export function collectMemoryAndBlackboardAnomalies(memoryAudit, activeSessionsCount, anomalies) {
  if (!memoryAudit) return;
  for (const orph of memoryAudit.orphanDigests || []) {
    anomalies.push({
      severity: 'medium',
      category: 'orphan_blackboard_digest',
      conversationId: orph.conversationId,
      ref: formatConversationRef(orph.conversationId),
      summary: `Deleted conversation ${formatConversationRef(orph.conversationId)} still has ${orph.count} active group digests`,
    });
  }
  for (const large of memoryAudit.largeBlackboardFiles || []) {
    const kb = Math.round(large.bytes / 1024);
    anomalies.push({
      severity: 'low',
      category: 'large_blackboard_json',
      conversationId: large.conversationId,
      ref: formatConversationRef(large.conversationId),
      summary: `blackboard.json for ${formatConversationRef(large.conversationId)} reached ${kb} KB (>= 250 KB)`,
    });
  }
  if (activeSessionsCount > 0 && (memoryAudit.partnerMemoryFilesUpdated3d ?? 0) === 0) {
    anomalies.push({
      severity: 'low',
      category: 'zero_partner_memory_writes',
      conversationId: null,
      ref: 'MemoryScribe',
      summary: `0 partner MEMORY.md files updated across ${activeSessionsCount} active sessions in window`,
    });
  }
}

export function scanDiskMemoryAndBlackboards(stateDir, sinceMs) {
  const largeBlackboardFiles = [];
  const groupsDir = path.join(stateDir, 'groups');
  if (fs.existsSync(groupsDir)) {
    try {
      for (const entry of fs.readdirSync(groupsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const bbPath = path.join(groupsDir, entry.name, 'blackboard.json');
        if (!fs.existsSync(bbPath)) continue;
        const size = fs.statSync(bbPath).size;
        if (size >= LARGE_BLACKBOARD_JSON_BYTES) largeBlackboardFiles.push({ conversationId: entry.name, bytes: size });
      }
    } catch { /* ignore */ }
  }
  let partnerMemoryFilesTotal = 0;
  let partnerMemoryFilesUpdated3d = 0;
  for (const base of [path.join(stateDir, 'partners'), path.join(stateDir, 'runtime', 'agy', 'partners')]) {
    if (!fs.existsSync(base)) continue;
    try {
      for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const memFile = path.join(base, entry.name, 'MEMORY.md');
        if (!fs.existsSync(memFile)) continue;
        partnerMemoryFilesTotal += 1;
        if (fs.statSync(memFile).mtimeMs >= sinceMs) partnerMemoryFilesUpdated3d += 1;
      }
    } catch { /* ignore */ }
  }
  return { largeBlackboardFiles, partnerMemoryFilesTotal, partnerMemoryFilesUpdated3d };
}

export function detectAllAnomalies(data) {
  const anomalies = [];
  collectRunAndJobAnomalies(data.runs, data.dispatchJobs, anomalies);
  collectDuplicateDispatchAnomalies(data.dispatchJobs, anomalies);
  collectCallbackAndAffairAnomalies(data.callbacks, data.affairs, anomalies);
  collectSessionAnomalies(data.sessions, anomalies);
  collectMemoryAndBlackboardAnomalies(data.memoryAudit, data.sessions.length, anomalies);
  return anomalies;
}
