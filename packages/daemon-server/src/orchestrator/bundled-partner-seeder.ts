/**
 * Purpose: Bundled partner template discovery, first-run seeding to <stateDir>/partners, non-resurrection ledger, and restore logic.
 * Context: Ships sanitized default, mtcode-demo, lead-orchestrator, and track-dispatcher templates while preserving operator customizations.
 * Exports/Usage: Export BundledPartnerSeeder, BundledPartnerSeederOptions, and BundledTemplateEntry from './bundled-partner-seeder.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, and ../contracts.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPartnerSourceBundle } from '@multiagent/agent-bridge';
import type { PartnerSourceBundle } from '@multiagent/agent-bridge/contracts';
import {
  DEFAULT_BUNDLED_BOT_SKILLS_DIR,
  resolveEnabledPartnerSkillIds,
  seedBundledBotSkills,
  syncPartnerBotSkillSymlinks,
} from '../capabilities/index.ts';
import type { BundledPartnerTemplateSummary } from '../contracts.ts';
import { dt } from '../i18n/index.ts';

const DEFAULT_BUNDLED_PARTNERS_DIR = fileURLToPath(new URL('../../bundled-partners', import.meta.url));
const BUNDLED_PRIORITY_ORDER = ['default', 'mtcode-demo', 'lead-orchestrator', 'lead-code', 'track-dispatcher'] as const;
const SEEDED_LEDGER_FILE = 'seeded-bundled-partners.json';
const SKIPPED_SKILL_ENTRY_NAMES = new Set(['.git', '.DS_Store']);
const EXECUTABLE_SCRIPT_EXTS = new Set(['.sh', '.mjs', '.py']);

const SYNTHETIC_DEFAULT_MANIFEST = {
  id: 'default',
  name: 'MBot',
  avatar: 'mbot://avatar/icon/mbot',
  modelTier: 'inherit',
  defaultHarness: 'claude-code',
  mainAgent: true,
  subagent: true,
  inheritCustomizations: false,
  nativeTools: ['read_file', 'write_file', 'edit_file', 'grep_search', 'find_by_name', 'run_command', 'search_web', 'ask_question', 'update_steps', 'update_focus'],
  skillMode: 'allowlist',
  skills: [],
  mcpMode: 'allowlist',
  mcpServers: [],
} as const;

const SYNTHETIC_DEFAULT_SOUL = [
  '# MBot',
  '',
  'You are the default general-purpose assistant for the MBot multi-agent workspace.',
  '',
  '## Workspace Discipline',
  '1. Ground every technical claim in files, tool outputs, or runtime state observed directly in the current session.',
  '2. Read relevant schemas, types, and call sites before editing; keep changes minimal, modular, and reversible.',
  '3. Respect workspace boundaries and never fabricate file paths, symbols, command results, or test outcomes.',
  '',
  '## Response Style',
  '- Be concise, factual, and direct; avoid filler or speculative claims.',
  '- Cite exact file paths and observed verification results when reporting work.',
  '- Follow explicit user instructions; when facing 2–4 concrete choices or post-diagnosis go/no-go approval, invoke `ask_question` (`AskUserQuestion` on Claude Code) in-turn instead of ending the turn with a plain-text question.',
  '',
].join('\n');

interface SeededPartnerEntry {
  seededAt: string;
}

interface SeededBundledPartnersLedger {
  version: 1;
  seeded: Record<string, SeededPartnerEntry>;
}

export interface BundledTemplateEntry {
  readonly id: string;
  readonly templateDir: string;
  readonly bundle: PartnerSourceBundle;
}

export interface BundledPartnerSeederOptions {
  partnersRootDir: string;
  stateDir: string;
  bundledPartnersDir?: string;
  bundledBotSkillsDir?: string;
}

export interface BundledRestoreExecutionResult {
  readonly restoredIds: string[];
  readonly skippedIds: string[];
  readonly bundledIds: string[];
}

function hasManifestSync(partnerDir: string): boolean {
  try {
    return fs.statSync(path.join(partnerDir, 'manifest.json')).isFile();
  } catch {
    return false;
  }
}

function createValidationError(message: string): Error {
  const error = new Error(message) as Error & { status: number; code: string };
  error.status = 400;
  error.code = 'VALIDATION_ERROR';
  return error;
}

function sortBundledTemplates(entries: BundledTemplateEntry[]): BundledTemplateEntry[] {
  const rank = new Map<string, number>(BUNDLED_PRIORITY_ORDER.map((id, index) => [id, index]));
  return entries.sort((a, b) => {
    const rankA = rank.get(a.id);
    const rankB = rank.get(b.id);
    if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
    if (rankA !== undefined) return -1;
    if (rankB !== undefined) return 1;
    return a.id.localeCompare(b.id);
  });
}

function hasShebangPrefix(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(2);
    const bytesRead = fs.readSync(fd, buf, 0, 2, 0);
    return bytesRead === 2 && buf[0] === 0x23 && buf[1] === 0x21;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function resolvePreservedFileMode(srcPath: string, sourceMode: number): number {
  const ext = path.extname(srcPath).toLowerCase();
  const baseMode = sourceMode & 0o777;
  if ((sourceMode & 0o111) !== 0) return baseMode | 0o755;
  if (EXECUTABLE_SCRIPT_EXTS.has(ext) && hasShebangPrefix(srcPath)) return baseMode | 0o755;
  return baseMode;
}

function copyFilePreservingMode(srcPath: string, destPath: string): void {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const stat = fs.statSync(srcPath);
  fs.copyFileSync(srcPath, destPath);
  if (process.platform !== 'win32') {
    fs.chmodSync(destPath, resolvePreservedFileMode(srcPath, stat.mode));
  }
}

function copyDirRecursive(srcDir: string, destDir: string, missingOnly = false): void {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (SKIPPED_SKILL_ENTRY_NAMES.has(entry.name) || entry.name.endsWith('.lock')) continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath, missingOnly);
    } else if (entry.isFile()) {
      if (missingOnly && fs.existsSync(destPath)) continue;
      copyFilePreservingMode(srcPath, destPath);
    }
  }
}

function copyTemplateFiles(templateDir: string, targetDir: string): void {
  fs.mkdirSync(targetDir, { recursive: true });
  fs.copyFileSync(path.join(templateDir, 'manifest.json'), path.join(targetDir, 'manifest.json'));
  fs.copyFileSync(path.join(templateDir, 'SOUL.md'), path.join(targetDir, 'SOUL.md'));
  const srcMcpPath = path.join(templateDir, 'mcp.json');
  const destMcpPath = path.join(targetDir, 'mcp.json');
  if (fs.existsSync(srcMcpPath)) fs.copyFileSync(srcMcpPath, destMcpPath);
  else fs.writeFileSync(destMcpPath, '{\n  "servers": {}\n}\n', 'utf8');
  const srcSkillsDir = path.join(templateDir, 'skills');
  if (fs.existsSync(srcSkillsDir) && fs.statSync(srcSkillsDir).isDirectory()) {
    copyDirRecursive(srcSkillsDir, path.join(targetDir, 'skills'));
  }
}

function writeSyntheticDefaultFiles(targetDir: string): void {
  fs.mkdirSync(targetDir, { recursive: true });
  const manifest = { ...SYNTHETIC_DEFAULT_MANIFEST, description: dt('orchestrator.defaultPartnerDescription') };
  fs.writeFileSync(path.join(targetDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(targetDir, 'SOUL.md'), SYNTHETIC_DEFAULT_SOUL, 'utf8');
  fs.writeFileSync(path.join(targetDir, 'mcp.json'), '{\n  "servers": {}\n}\n', 'utf8');
}

export class BundledPartnerSeeder {
  readonly #partnersRootDir: string;
  readonly #stateDir: string;
  #bundledPartnersDir: string;
  #bundledBotSkillsDir: string;

  constructor(options: BundledPartnerSeederOptions) {
    this.#partnersRootDir = path.resolve(options.partnersRootDir);
    this.#stateDir = path.resolve(options.stateDir);
    this.#bundledPartnersDir = path.resolve(options.bundledPartnersDir ?? DEFAULT_BUNDLED_PARTNERS_DIR);
    this.#bundledBotSkillsDir = path.resolve(options.bundledBotSkillsDir ?? DEFAULT_BUNDLED_BOT_SKILLS_DIR);
  }

  get statePartnersDir(): string { return path.join(this.#stateDir, 'partners'); }
  get ledgerPath(): string { return path.join(this.#stateDir, SEEDED_LEDGER_FILE); }
  get bundledPartnersDir(): string { return this.#bundledPartnersDir; }
  get bundledBotSkillsDir(): string { return this.#bundledBotSkillsDir; }

  setBundledPartnersDir(dir: string): void {
    this.#bundledPartnersDir = path.resolve(dir);
  }

  resolveExistingPartnerDir(partnerId: string): string | undefined {
    const workspaceDir = path.join(this.#partnersRootDir, partnerId);
    if (hasManifestSync(workspaceDir)) return workspaceDir;
    const stateDir = path.join(this.statePartnersDir, partnerId);
    if (hasManifestSync(stateDir)) return stateDir;
    return undefined;
  }

  async listTemplates(): Promise<BundledTemplateEntry[]> {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(this.#bundledPartnersDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const loaded: BundledTemplateEntry[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const templateDir = path.join(this.#bundledPartnersDir, entry.name);
      if (!hasManifestSync(templateDir)) continue;
      const bundle = await loadPartnerSourceBundle(templateDir);
      loaded.push({ id: bundle.manifest.id, templateDir, bundle });
    }
    return sortBundledTemplates(loaded);
  }

  async listSummaries(): Promise<BundledPartnerTemplateSummary[]> {
    const templates = await this.listTemplates();
    return templates.map((t) => ({
      id: t.id,
      name: t.bundle.manifest.name,
      description: t.bundle.manifest.description,
      protected: t.id === 'default',
      installed: Boolean(this.resolveExistingPartnerDir(t.id)),
    }));
  }

  async ensureDefaultPartnerSeeded(): Promise<void> {
    if (this.resolveExistingPartnerDir('default')) return;
    const templates = await this.listTemplates();
    const defaultTemplate = templates.find((t) => t.id === 'default');
    const ledger = this.readLedger();
    this.seedDefaultPartner(defaultTemplate, ledger);
    this.writeLedger(ledger);
  }

  async seedMissingBundledPartners(): Promise<void> {
    const templates = await this.listTemplates();
    const ledger = this.readLedger();
    let changed = false;
    const defaultTemplate = templates.find((t) => t.id === 'default');
    if (this.seedDefaultPartner(defaultTemplate, ledger)) changed = true;
    for (const tpl of templates) {
      if (tpl.id === 'default') continue;
      if (this.seedOptionalBundledPartner(tpl, ledger)) changed = true;
      this.backfillExistingPartnerSkills(tpl);
    }
    this.backfillBundledBotSkills();
    if (changed) this.writeLedger(ledger);
  }

  backfillBundledBotSkills(skillIds?: readonly string[]): string[] {
    if (!fs.existsSync(this.#bundledBotSkillsDir)) return [];
    const botSkillsDir = path.join(this.#stateDir, 'bot-skills');
    const filter = skillIds ? new Set(skillIds.map((id) => id.trim()).filter(Boolean)) : undefined;
    const synced: string[] = [];
    for (const entry of fs.readdirSync(this.#bundledBotSkillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || (filter && !filter.has(entry.name))) continue;
      const srcDir = path.join(this.#bundledBotSkillsDir, entry.name);
      if (!fs.existsSync(path.join(srcDir, 'SKILL.md'))) continue;
      const destDir = path.join(botSkillsDir, entry.name);
      const alreadyExists = fs.existsSync(path.join(destDir, 'SKILL.md'));
      copyDirRecursive(srcDir, destDir, alreadyExists);
      synced.push(entry.name);
    }
    return synced.sort();
  }

  async restoreBundledPartners(input?: {
    partnerIds?: readonly string[];
    overwriteExisting?: boolean;
  }): Promise<BundledRestoreExecutionResult> {
    const templates = await this.listTemplates();
    const templateMap = new Map(templates.map((t) => [t.id, t]));
    const bundledIds = templates.map((t) => t.id);
    const targetIds = this.resolveRestoreTargetIds(input?.partnerIds, bundledIds, templateMap);
    const overwriteExisting = input?.overwriteExisting === true;
    const ledger = this.readLedger();
    const restoredIds: string[] = [];
    const skippedIds: string[] = [];
    let ledgerChanged = false;

    for (const id of targetIds) {
      const tpl = templateMap.get(id)!;
      const existingDir = this.resolveExistingPartnerDir(id);
      if (existingDir && !overwriteExisting) {
        if (!ledger.seeded[id]) {
          ledger.seeded[id] = { seededAt: new Date().toISOString() };
          ledgerChanged = true;
        }
        skippedIds.push(id);
        continue;
      }
      const destDir = existingDir ?? path.join(this.statePartnersDir, id);
      copyTemplateFiles(tpl.templateDir, destDir);
      const enabledSkillIds = resolveEnabledPartnerSkillIds(tpl.bundle.manifest);
      this.backfillBundledBotSkills(enabledSkillIds);
      seedBundledBotSkills(this.#stateDir, this.#bundledBotSkillsDir, enabledSkillIds);
      syncPartnerBotSkillSymlinks(this.#stateDir, destDir, enabledSkillIds);
      ledger.seeded[id] = { seededAt: new Date().toISOString() };
      ledgerChanged = true;
      restoredIds.push(id);
    }
    if (ledgerChanged) this.writeLedger(ledger);
    return { restoredIds, skippedIds, bundledIds };
  }

  private resolveRestoreTargetIds(
    requestedIds: readonly string[] | undefined,
    bundledIds: readonly string[],
    templateMap: ReadonlyMap<string, BundledTemplateEntry>,
  ): string[] {
    if (!requestedIds) return [...bundledIds];
    const seen = new Set<string>();
    const resolved: string[] = [];
    for (const id of requestedIds) {
      if (!templateMap.has(id)) {
        throw createValidationError(`Unknown bundled partner id: "${id}".`);
      }
      if (!seen.has(id)) {
        seen.add(id);
        resolved.push(id);
      }
    }
    return resolved;
  }

  private seedDefaultPartner(defaultTemplate: BundledTemplateEntry | undefined, ledger: SeededBundledPartnersLedger): boolean {
    let changed = false;
    if (!this.resolveExistingPartnerDir('default')) {
      const workspaceDir = path.join(this.#partnersRootDir, 'default');
      const stateDir = path.join(this.statePartnersDir, 'default');
      const writeToDir = (dir: string) => {
        if (defaultTemplate) copyTemplateFiles(defaultTemplate.templateDir, dir);
        else writeSyntheticDefaultFiles(dir);
      };
      try {
        writeToDir(workspaceDir);
      } catch {
        try {
          writeToDir(stateDir);
        } catch {
          return false;
        }
      }
      changed = true;
    }
    if (!ledger.seeded.default) {
      ledger.seeded.default = { seededAt: new Date().toISOString() };
      changed = true;
    }
    return changed;
  }

  private seedOptionalBundledPartner(tpl: BundledTemplateEntry, ledger: SeededBundledPartnersLedger): boolean {
    if (this.resolveExistingPartnerDir(tpl.id)) {
      if (ledger.seeded[tpl.id]) return false;
      ledger.seeded[tpl.id] = { seededAt: new Date().toISOString() };
      return true;
    }
    if (ledger.seeded[tpl.id]) return false;
    copyTemplateFiles(tpl.templateDir, path.join(this.statePartnersDir, tpl.id));
    ledger.seeded[tpl.id] = { seededAt: new Date().toISOString() };
    return true;
  }

  private backfillExistingPartnerSkills(tpl: BundledTemplateEntry): void {
    const existingDir = this.resolveExistingPartnerDir(tpl.id);
    if (!existingDir) return;
    const srcSkillsDir = path.join(tpl.templateDir, 'skills');
    const destSkillsDir = path.join(existingDir, 'skills');
    if (!fs.existsSync(srcSkillsDir) || !fs.existsSync(destSkillsDir)) return;
    for (const entry of fs.readdirSync(srcSkillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const destSkillDir = path.join(destSkillsDir, entry.name);
      try {
        const stat = fs.lstatSync(destSkillDir);
        if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
      } catch {
        continue;
      }
      copyDirRecursive(path.join(srcSkillsDir, entry.name), destSkillDir, true);
    }
  }

  private readLedger(): SeededBundledPartnersLedger {
    try {
      const raw = JSON.parse(fs.readFileSync(this.ledgerPath, 'utf8')) as Partial<SeededBundledPartnersLedger>;
      const seeded: Record<string, SeededPartnerEntry> = {};
      if (raw && typeof raw.seeded === 'object' && raw.seeded !== null) {
        for (const [id, entry] of Object.entries(raw.seeded)) {
          if (entry && typeof entry.seededAt === 'string') seeded[id] = { seededAt: entry.seededAt };
        }
      }
      return { version: 1, seeded };
    } catch {
      return { version: 1, seeded: {} };
    }
  }

  private writeLedger(ledger: SeededBundledPartnersLedger): void {
    fs.mkdirSync(path.dirname(this.ledgerPath), { recursive: true });
    fs.writeFileSync(this.ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');
  }
}
