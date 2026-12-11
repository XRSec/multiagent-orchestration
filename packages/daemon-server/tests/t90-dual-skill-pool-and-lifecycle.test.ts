/**
 * Purpose: Comprehensive tests for Track T90 Part B dual skill pool (skills/ vs bot-skills/), symlink lifecycle, migration, and bundled catalog.
 * Context: Verifies Section 2.1-2.3 and Section 4.2 acceptance criteria in @multiagent/daemon-server.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t90-dual-skill-pool-and-lifecycle.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict), ../src/index.ts, and ../src/capabilities/index.ts.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  DEFAULT_BUNDLED_BOT_SKILLS_DIR,
  migrateLegacyPartnerPrivateSkillsToBotPool,
} from '../src/capabilities/index.ts';
import {
  createMbotDaemon,
  type CapabilitiesSnapshot,
  type DiscoveredSkillSummary,
  type PartnerDetailWithGrantsRecord,
  type RestoreBundledPartnersResult,
  type SelfOwnedSkillDetail,
  type SelfOwnedSkillSummary,
} from '../src/index.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function mkTempDir(prefix = 'mbot-t90-b-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createStubAdapter(harness: HarnessId): HarnessAdapter {
  let seq = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = `t90_${harness}_${++seq}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness,
          cwd: request.cwd,
          state: 'idle',
          latestSeq: 0,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId }) { return { turnId: turnId ?? 'turn_1' }; },
        async steer() { return { outcome: 'injected' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() {},
        async close() { listeners.clear(); },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  };
}

function createTestSandbox(options?: { seedOptionalBundled?: boolean }) {
  const root = mkTempDir();
  const stateDir = path.join(root, '.mbot');
  const partnersRootDir = path.join(root, 'partners');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(partnersRootDir, { recursive: true });

  const daemon = createMbotDaemon({
    host: '127.0.0.1',
    port: 0,
    dbPath: path.join(stateDir, 'daemon.sqlite'),
    stateDir,
    workspaceRoot: root,
    partnersRootDir,
    seedOptionalBundled: options?.seedOptionalBundled ?? true,
    registerAgentsJson: 'none',
    webUiDistDir: false,
    autoStartScheduler: false,
    sseKeepaliveMs: 0,
    brokerMode: 'in-process',
    adapters: { agy: createStubAdapter('agy'), 'claude-code': createStubAdapter('claude-code') },
  });
  cleanups.push(() => daemon.stop({ shutdownSessions: true }));
  return { root, stateDir, partnersRootDir, daemon };
}

async function apiJson<T>(baseUrl: string, method: string, routePath: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${routePath}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as { ok: boolean; data?: T; error?: { code: string; message: string } };
  return { status: res.status, json };
}

function collectFilesRecursive(dirPath: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const abs = path.join(dirPath, entry.name);
    if (entry.isDirectory()) collectFilesRecursive(abs, out);
    else if (entry.isFile()) out.push(abs);
  }
  return out;
}

describe('Track T90 Part B: Dual Skill Pool, Symlink Lifecycle, Migration & Bundled Catalog', () => {
  it('ships all 7 bundled-bot-skills with zero /Users/ paths and symlink-safe gemini-research-exporter --help', () => {
    const expectedIds = [
      'cslite-remote',
      'ego-browser',
      'evidence-verification',
      'gemini-research-exporter',
      'prism-browser',
      'read-twitter',
      'reverse-engineer-anything',
    ];
    for (const id of expectedIds) {
      assert.equal(fs.existsSync(path.join(DEFAULT_BUNDLED_BOT_SKILLS_DIR, id, 'SKILL.md')), true, `Missing ${id}/SKILL.md`);
    }
    for (const filePath of collectFilesRecursive(DEFAULT_BUNDLED_BOT_SKILLS_DIR)) {
      const content = fs.readFileSync(filePath, 'utf8');
      assert.equal(/\/Users\//.test(content), false, `D7 violation (/Users/) in ${filePath}`);
    }

    const scriptPath = path.join(
      DEFAULT_BUNDLED_BOT_SKILLS_DIR,
      'gemini-research-exporter',
      'scripts',
      'gemini-research-exporter.mjs',
    );
    assert.equal(fs.existsSync(scriptPath), true);
    const linkSandbox = mkTempDir('mbot-t90-symlink-');
    const symlinkDir = path.join(linkSandbox, 'linked-skill', 'scripts');
    fs.mkdirSync(symlinkDir, { recursive: true });
    const linkedScript = path.join(symlinkDir, 'gemini-research-exporter.mjs');
    fs.symlinkSync(scriptPath, linkedScript);

    const helpOut = execFileSync(process.execPath, [linkedScript, '--help'], { encoding: 'utf8' });
    assert.match(helpOut, /Gemini Research Exporter CLI/);

    const bundledGdrDir = fileURLToPath(new URL('../bundled-partners/gemini-deep-research', import.meta.url));
    const gdrManifest = JSON.parse(fs.readFileSync(path.join(bundledGdrDir, 'manifest.json'), 'utf8')) as {
      skills: string[];
    };
    assert.deepEqual(gdrManifest.skills, ['gemini-research-exporter', 'ego-browser', 'vps-headless-gemini']);
    const gdrSoul = fs.readFileSync(path.join(bundledGdrDir, 'SOUL.md'), 'utf8');
    assert.equal(/\/Users\//.test(gdrSoul), false);
    assert.ok(gdrSoul.includes('$HOME/.local/bin'));
  });

  it('idempotently migrates physical partners/<id>/skills/<skillId> to bot-skills/<skillId> and replaces with symlink', () => {
    const root = mkTempDir('mbot-t90-mig-');
    const stateDir = path.join(root, '.mbot');
    const legacySkillDir = path.join(stateDir, 'partners', 'alpha', 'skills', 'custom-bot-tool');
    fs.mkdirSync(path.join(legacySkillDir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(legacySkillDir, 'SKILL.md'), '---\nname: custom-bot-tool\ndescription: Custom\n---\nBody\n', 'utf8');
    const scriptFile = path.join(legacySkillDir, 'scripts', 'run.sh');
    fs.writeFileSync(scriptFile, '#!/bin/sh\necho ok\n', 'utf8');
    fs.chmodSync(scriptFile, 0o755);

    const first = migrateLegacyPartnerPrivateSkillsToBotPool(stateDir);
    assert.deepEqual(first.migrated, [{ partnerId: 'alpha', skillId: 'custom-bot-tool' }]);

    const botPoolDir = path.join(stateDir, 'bot-skills', 'custom-bot-tool');
    assert.equal(fs.existsSync(path.join(botPoolDir, 'SKILL.md')), true);
    assert.equal(fs.lstatSync(legacySkillDir).isSymbolicLink(), true);
    assert.equal(fs.realpathSync(legacySkillDir), fs.realpathSync(botPoolDir));
    assert.equal(fs.statSync(path.join(botPoolDir, 'scripts', 'run.sh')).mode & 0o111, 0o111);

    const second = migrateLegacyPartnerPrivateSkillsToBotPool(stateDir);
    assert.deepEqual(second.migrated, []);
  });

  it('imports discovered skills into bot-skills/ with partnerId symlink + manifest enablement, and scans both pools', async () => {
    const { root, stateDir, partnersRootDir, daemon } = createTestSandbox({ seedOptionalBundled: false });
    const addr = await daemon.start();

    const createRes = await apiJson<PartnerDetailWithGrantsRecord>(addr.baseUrl, 'POST', '/api/partners', {
      id: 'researcher',
      name: 'Researcher',
      description: 'Test partner',
      modelTier: 'flash',
      nativeTools: ['read_file'],
      soulMarkdown: '# Researcher\n',
      skills: [],
      mcpConfig: { servers: {} },
    });
    assert.equal(createRes.status, 201);

    const globalUpsert = await apiJson<SelfOwnedSkillSummary>(addr.baseUrl, 'POST', '/api/capabilities/skills', {
      id: 'global-note',
      content: '---\nname: global-note\ndescription: Global skill\n---\nGlobal\n',
      pool: 'global',
    });
    assert.equal(globalUpsert.status, 201);
    assert.equal(globalUpsert.json.data?.pool, 'global');

    const candidateDir = path.join(root, '.agents', 'skills', 'ext-bot-skill');
    fs.mkdirSync(path.join(candidateDir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(candidateDir, 'SKILL.md'), '---\nname: ext-bot-skill\ndescription: Bot ext\n---\nBotExt\n', 'utf8');
    fs.writeFileSync(path.join(candidateDir, 'scripts', 'cli.mjs'), '#!/usr/bin/env node\n', 'utf8');
    fs.chmodSync(path.join(candidateDir, 'scripts', 'cli.mjs'), 0o755);

    const importRes = await apiJson<{ skill: SelfOwnedSkillSummary }>(
      addr.baseUrl,
      'POST',
      '/api/capabilities/skills/import',
      { id: 'ext-bot-skill', sourceDir: candidateDir, cwd: root, partnerId: 'researcher', pool: 'bot' },
    );
    assert.equal(importRes.status, 200);
    assert.equal(importRes.json.data?.skill.pool, 'bot');

    const botPoolPath = path.join(stateDir, 'bot-skills', 'ext-bot-skill');
    const partnerLinkPath = path.join(partnersRootDir, 'researcher', 'skills', 'ext-bot-skill');
    assert.equal(fs.existsSync(path.join(botPoolPath, 'SKILL.md')), true);
    assert.equal(fs.lstatSync(partnerLinkPath).isSymbolicLink(), true);
    assert.equal(fs.realpathSync(partnerLinkPath), fs.realpathSync(botPoolPath));
    assert.equal(fs.statSync(path.join(botPoolPath, 'scripts', 'cli.mjs')).mode & 0o111, 0o111);

    const detailAfter = await apiJson<PartnerDetailWithGrantsRecord>(addr.baseUrl, 'GET', '/api/partners/researcher/detail');
    assert.ok(detailAfter.json.data?.manifest.skills.includes('ext-bot-skill'));
    assert.equal(detailAfter.json.data?.manifest.skillGrants?.['ext-bot-skill']?.enabled, true);

    const capsRes = await apiJson<CapabilitiesSnapshot>(addr.baseUrl, 'GET', '/api/capabilities');
    assert.equal(capsRes.status, 200);
    assert.ok(capsRes.json.data?.skills.some((s) => s.id === 'global-note' && s.pool === 'global'));
    assert.ok(capsRes.json.data?.botSkills?.some((s) => s.id === 'ext-bot-skill' && s.pool === 'bot'));
    assert.equal(capsRes.json.data?.skills.some((s) => s.id === 'ext-bot-skill'), false);

    await apiJson<SelfOwnedSkillSummary>(addr.baseUrl, 'POST', '/api/capabilities/skills', {
      id: 'bot-only-skill',
      content: '---\nname: bot-only-skill\ndescription: Bot only\n---\nBotOnly\n',
      pool: 'bot',
    });

    const discRes = await apiJson<{ items: DiscoveredSkillSummary[] }>(addr.baseUrl, 'GET', '/api/capabilities/skills');
    assert.equal(discRes.status, 200);
    const botItem = discRes.json.data?.items.find((i) => i.id === 'bot-only-skill');
    assert.equal(botItem?.source, 'bot-pool');
    assert.equal(botItem?.pool, 'bot');
    assert.equal(botItem?.imported, true);
    assert.equal(discRes.json.data?.items.find((i) => i.id === 'ext-bot-skill')?.imported, true);

    const botDetail = await apiJson<SelfOwnedSkillDetail>(addr.baseUrl, 'GET', '/api/capabilities/skills/ext-bot-skill?pool=bot');
    assert.equal(botDetail.status, 200);
    assert.equal(botDetail.json.data?.pool, 'bot');

    const delBotSkill = await apiJson(addr.baseUrl, 'DELETE', '/api/capabilities/skills/bot-only-skill?pool=bot');
    assert.equal(delBotSkill.status, 200);
    assert.equal(fs.existsSync(path.join(stateDir, 'bot-skills', 'bot-only-skill')), false);
  });

  it('toggles bot skill symlinks ON/OFF via PUT /api/partners/:id without deleting bot-skills entity', async () => {
    const { stateDir, partnersRootDir, daemon } = createTestSandbox({ seedOptionalBundled: false });
    const addr = await daemon.start();

    await apiJson(addr.baseUrl, 'POST', '/api/capabilities/skills', {
      id: 'bot-radar',
      content: '---\nname: bot-radar\ndescription: Radar\n---\nRadar\n',
      pool: 'bot',
    });
    await apiJson(addr.baseUrl, 'POST', '/api/partners', {
      id: 'scout-bot',
      name: 'Scout',
      description: 'Scout',
      modelTier: 'flash',
      nativeTools: ['read_file'],
      soulMarkdown: '# Scout\n',
      skills: ['bot-radar'],
      skillGrants: { 'bot-radar': { enabled: true } },
      mcpConfig: { servers: {} },
    });

    const linkPath = path.join(partnersRootDir, 'scout-bot', 'skills', 'bot-radar');
    const entityPath = path.join(stateDir, 'bot-skills', 'bot-radar');
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);

    // Toggle OFF
    const offRes = await apiJson<PartnerDetailWithGrantsRecord>(addr.baseUrl, 'PUT', '/api/partners/scout-bot', {
      name: 'Scout',
      description: 'Scout',
      modelTier: 'flash',
      nativeTools: ['read_file'],
      soulMarkdown: '# Scout\n',
      skills: [],
      skillGrants: { 'bot-radar': { enabled: false } },
    });
    assert.equal(offRes.status, 200);
    assert.equal(fs.existsSync(linkPath), false);
    assert.equal(fs.existsSync(path.join(entityPath, 'SKILL.md')), true);

    // Toggle ON again
    const onRes = await apiJson<PartnerDetailWithGrantsRecord>(addr.baseUrl, 'PUT', '/api/partners/scout-bot', {
      name: 'Scout',
      description: 'Scout',
      modelTier: 'flash',
      nativeTools: ['read_file'],
      soulMarkdown: '# Scout\n',
      skills: ['bot-radar'],
      skillGrants: { 'bot-radar': { enabled: true } },
    });
    assert.equal(onRes.status, 200);
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);
    assert.equal(fs.realpathSync(linkPath), fs.realpathSync(entityPath));
  });

  it('preserves bot-skills/<id> on deletePartner and restores + symlinks on restoreBundledPartners Reset & Restore', async () => {
    const { stateDir, daemon } = createTestSandbox({ seedOptionalBundled: true });
    const addr = await daemon.start();

    const gdrLink = path.join(stateDir, 'partners', 'gemini-deep-research', 'skills', 'gemini-research-exporter');
    const botEntity = path.join(stateDir, 'bot-skills', 'gemini-research-exporter');
    assert.equal(fs.lstatSync(gdrLink).isSymbolicLink(), true);
    assert.equal(fs.realpathSync(gdrLink), fs.realpathSync(botEntity));

    // Delete gemini-deep-research -> bot-skills entity remains intact
    const delRes = await apiJson(addr.baseUrl, 'DELETE', '/api/partners/gemini-deep-research');
    assert.equal(delRes.status, 200);
    assert.equal(fs.existsSync(path.join(stateDir, 'partners', 'gemini-deep-research')), false);
    assert.equal(fs.existsSync(path.join(botEntity, 'SKILL.md')), true);

    // Delete bot-skills/gemini-research-exporter to test restore seeding from bundled-bot-skills
    fs.rmSync(botEntity, { recursive: true, force: true });
    assert.equal(fs.existsSync(botEntity), false);

    // Restore (overwriteExisting: false)
    const restoreRes = await apiJson<RestoreBundledPartnersResult>(addr.baseUrl, 'POST', '/api/partners/restore-bundled', {
      partnerIds: ['gemini-deep-research'],
      overwriteExisting: false,
    });
    assert.equal(restoreRes.status, 200);
    assert.deepEqual(restoreRes.json.data?.restoredIds, ['gemini-deep-research']);
    assert.equal(fs.existsSync(path.join(botEntity, 'SKILL.md')), true);
    assert.equal(fs.lstatSync(gdrLink).isSymbolicLink(), true);
    assert.equal(fs.realpathSync(gdrLink), fs.realpathSync(botEntity));

    // Reset (overwriteExisting: true) after deleting bot-skills/ego-browser
    const egoEntity = path.join(stateDir, 'bot-skills', 'ego-browser');
    const egoLink = path.join(stateDir, 'partners', 'gemini-deep-research', 'skills', 'ego-browser');
    fs.rmSync(egoEntity, { recursive: true, force: true });

    const resetRes = await apiJson<RestoreBundledPartnersResult>(addr.baseUrl, 'POST', '/api/partners/restore-bundled', {
      partnerIds: ['gemini-deep-research'],
      overwriteExisting: true,
    });
    assert.equal(resetRes.status, 200);
    assert.deepEqual(resetRes.json.data?.restoredIds, ['gemini-deep-research']);
    assert.equal(fs.existsSync(path.join(egoEntity, 'SKILL.md')), true);
    assert.equal(fs.lstatSync(egoLink).isSymbolicLink(), true);
    assert.equal(fs.realpathSync(egoLink), fs.realpathSync(egoEntity));
  });
});
