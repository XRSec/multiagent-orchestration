#!/usr/bin/env node
/**
 * Purpose: Zero-dependency deterministic release notes parser, validator, and CI extractor for Release.md.
 * Context: Used by GitHub Actions release workflows and local checks to extract clean Markdown per git tag.
 * Exports/Usage: Exports pure helpers (parseReleaseMarkdown, extractReleaseSection, formatReleaseBody, validateReleaseMarkdown) and CLI flags (--tag, --latest, --check, --file, --out, --fallback-unreleased, --append-checksums).
 * Prerequisites: Node >= 22.18.0 ESM; zero external npm dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const D7_HOME_PATH_RE = new RegExp(['', 'Users', ''].join('/'));
const HEADING_RE = /^##\s+\[([^\]]+)\](?:\s+-\s+(.+))?\s*$/;
const FENCE_RE = /^\s*(```|~~~)/;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const HR_LINE_RE = /^\s*(?:---+|\*\*\*+|___+)\s*$/;

export function normalizeVersionTag(rawTag) {
  const trimmed = String(rawTag ?? '').trim().replace(/^refs\/tags\//i, '');
  if (!trimmed) return '';
  return trimmed.toLowerCase() === 'unreleased' ? 'Unreleased' : trimmed.replace(/^[vV](?=\d)/, '');
}

export function stripHtmlComments(markdown) {
  const lines = String(markdown ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n');
  while (lines.length > 0 && (lines[0].trim() === '' || HR_LINE_RE.test(lines[0]))) lines.shift();
  while (lines.length > 0 && (lines[lines.length - 1].trim() === '' || HR_LINE_RE.test(lines[lines.length - 1]))) lines.pop();
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function hasMeaningfulContent(body) {
  return stripHtmlComments(body)
    .split('\n')
    .some((line) => line.trim() !== '' && !/^#{1,6}\s+/.test(line.trim()) && !HR_LINE_RE.test(line));
}

function parseHeading(line) {
  const match = HEADING_RE.exec(line);
  if (!match) return null;
  const label = match[1].trim();
  const normalizedTag = normalizeVersionTag(label);
  return { rawHeading: line, label, normalizedTag, isUnreleased: normalizedTag === 'Unreleased', date: match[2]?.trim() || null };
}

export function parseReleaseMarkdown(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n/g, '\n').split('\n');
  const sections = [];
  let active = null;
  let activeLines = [];
  let fenceMarker = null;
  const flush = () => {
    if (!active) return;
    const rawBody = activeLines.join('\n');
    sections.push({ ...active, rawBody, body: stripHtmlComments(rawBody) });
  };
  for (const line of lines) {
    const fence = FENCE_RE.exec(line);
    if (fence) {
      fenceMarker = fenceMarker === fence[1] ? null : fenceMarker ?? fence[1];
    } else if (!fenceMarker) {
      const heading = parseHeading(line);
      if (heading) {
        flush();
        active = heading;
        activeLines = [];
        continue;
      }
    }
    if (active) activeLines.push(line);
  }
  flush();
  return sections;
}

function comparePreRelease(aPre, bPre) {
  if (Boolean(aPre) !== Boolean(bPre)) return aPre ? 1 : -1;
  return String(bPre ?? '').localeCompare(String(aPre ?? ''));
}

function compareSemverDesc(a, b) {
  const ma = SEMVER_RE.exec(a.normalizedTag);
  const mb = SEMVER_RE.exec(b.normalizedTag);
  if (!ma) return mb ? 1 : 0;
  if (!mb) return -1;
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(mb[i]) - Number(ma[i]);
    if (diff !== 0) return diff;
  }
  return comparePreRelease(ma[4], mb[4]);
}

function pickLatestVersionSection(sections) {
  const candidates = sections.filter((s) => !s.isUnreleased && hasMeaningfulContent(s.body));
  return candidates.length > 0 ? [...candidates].sort(compareSemverDesc)[0] : null;
}

function resolveFallbackSection(sections) {
  const unreleased = sections.find((s) => s.isUnreleased && hasMeaningfulContent(s.body));
  if (unreleased) return { section: unreleased, body: unreleased.body, fallbackUsed: 'unreleased' };
  const latest = pickLatestVersionSection(sections);
  if (latest) return { section: latest, body: latest.body, fallbackUsed: 'latest' };
  return null;
}

export function extractReleaseSection(markdownOrSections, options = {}) {
  const sections = Array.isArray(markdownOrSections) ? markdownOrSections : parseReleaseMarkdown(markdownOrSections);
  if (options.latest) {
    const latest = pickLatestVersionSection(sections);
    if (!latest) throw new Error('No non-empty versioned release section found.');
    return { section: latest, body: latest.body, fallbackUsed: null };
  }
  const normalizedTarget = normalizeVersionTag(options.tag);
  if (!normalizedTarget) throw new Error('Either --tag or --latest is required.');
  const direct = sections.find((s) => s.normalizedTag.toLowerCase() === normalizedTarget.toLowerCase());
  if (direct && hasMeaningfulContent(direct.body)) return { section: direct, body: direct.body, fallbackUsed: null };
  if (options.fallbackUnreleased) {
    const fallback = resolveFallbackSection(sections);
    if (fallback) return fallback;
  }
  throw new Error(`Release section for tag "${options.tag}" not found or empty.`);
}

export function formatReleaseBody(extractedOrBody, options = {}) {
  const body = stripHtmlComments(typeof extractedOrBody === 'string' ? extractedOrBody : extractedOrBody?.body ?? '');
  const checksumsText = String(options.checksumsText ?? '').trim();
  const parts = body ? [body] : [];
  if (checksumsText) parts.push(`### Checksums (SHA-256)\n\n\`\`\`text\n${checksumsText}\n\`\`\``);
  return parts.length > 0 ? `${parts.join('\n\n')}\n` : '';
}

export function validateReleaseMarkdown(markdown) {
  const text = String(markdown ?? '');
  const errors = [];
  if (!text.trim()) errors.push('Release markdown file is empty.');
  if (D7_HOME_PATH_RE.test(text)) errors.push('Release markdown contains forbidden machine-specific home path.');
  const sections = parseReleaseMarkdown(text);
  if (sections.length === 0) errors.push('No "## [version]" release headings found.');
  const seen = new Set();
  for (const s of sections) {
    const key = s.normalizedTag.toLowerCase();
    if (seen.has(key)) errors.push(`Duplicate release section heading for "${s.label}".`);
    seen.add(key);
  }
  if (!sections.some((s) => hasMeaningfulContent(s.body))) errors.push('At least one release section must contain non-empty release notes.');
  return { ok: errors.length === 0, errors, sections };
}

function resolveReleaseFilePath(explicitFile, cwd = process.cwd()) {
  if (explicitFile) {
    const resolved = path.resolve(cwd, explicitFile);
    if (!fs.existsSync(resolved)) throw new Error(`Release file not found: ${explicitFile}`);
    return resolved;
  }
  for (const name of ['Release.md', 'RELEASE.md']) {
    const candidate = path.join(cwd, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('Release.md (or RELEASE.md) not found in repository root.');
}

function parseCliArgs(argv) {
  const opts = { tag: '', file: '', out: '', appendChecksums: '', fallbackUnreleased: false, latest: false, check: false, help: false };
  const valueFlags = { '--tag': 'tag', '--file': 'file', '--out': 'out', '--append-checksums': 'appendChecksums' };
  const boolFlags = { '-h': 'help', '--help': 'help', '--fallback-unreleased': 'fallbackUnreleased', '--latest': 'latest', '--check': 'check' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg in boolFlags) { opts[boolFlags[arg]] = true; continue; }
    const eq = arg.indexOf('=');
    const key = eq > 0 ? arg.slice(0, eq) : arg;
    if (!(key in valueFlags)) throw new Error(`Unknown CLI argument: ${arg}`);
    const val = eq > 0 ? arg.slice(eq + 1) : argv[++i];
    if (!val) throw new Error(`Missing value for ${key}`);
    opts[valueFlags[key]] = val;
  }
  return opts;
}

export function runCli(argv = process.argv.slice(2), cwd = process.cwd()) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    process.stdout.write('Usage: node scripts/extract-release-notes.mjs (--tag <tag> | --latest | --check) [--file Release.md] [--out path] [--fallback-unreleased] [--append-checksums path]\n');
    return 0;
  }
  const markdown = fs.readFileSync(resolveReleaseFilePath(opts.file, cwd), 'utf8');
  if (opts.check) {
    const res = validateReleaseMarkdown(markdown);
    if (!res.ok) throw new Error(res.errors.join(' '));
    process.stdout.write(`Release.md check passed (${res.sections.length} sections).\n`);
    return 0;
  }
  const extracted = extractReleaseSection(markdown, { tag: opts.tag, latest: opts.latest, fallbackUnreleased: opts.fallbackUnreleased });
  const checksumsPath = opts.appendChecksums ? path.resolve(cwd, opts.appendChecksums) : '';
  const checksumsText = checksumsPath && fs.existsSync(checksumsPath) ? fs.readFileSync(checksumsPath, 'utf8') : '';
  const formatted = formatReleaseBody(extracted, { checksumsText });
  if (opts.out) {
    const outPath = path.resolve(cwd, opts.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, formatted, 'utf8');
  } else process.stdout.write(formatted);
  return 0;
}

const isDirectCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectCli) {
  try {
    process.exitCode = runCli();
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
