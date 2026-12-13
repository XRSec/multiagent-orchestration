/**
 * Purpose: Track T99 unit and integration tests for Release.md and scripts/extract-release-notes.mjs.
 * Context: Verifies pure parsing/extraction/formatting/validation functions and CLI behavior against fixtures and real repo Release.md.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t99-release-notes-extractor.test.ts`.
 * Prerequisites: Node >= 22.18.0 ESM (node:test, node:assert/strict).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

interface ReleaseSection {
  rawHeading: string;
  label: string;
  normalizedTag: string;
  isUnreleased: boolean;
  date: string | null;
  rawBody: string;
  body: string;
}

interface ExtractResult {
  section: ReleaseSection;
  body: string;
  fallbackUsed: 'unreleased' | 'latest' | null;
}

interface ValidationResult {
  ok: boolean;
  errors: string[];
  sections: ReleaseSection[];
}

interface ExtractorModule {
  normalizeVersionTag(rawTag: string): string;
  stripHtmlComments(markdown: string): string;
  hasMeaningfulContent(body: string): boolean;
  parseReleaseMarkdown(markdown: string): ReleaseSection[];
  extractReleaseSection(
    markdownOrSections: string | ReleaseSection[],
    options?: { tag?: string; latest?: boolean; fallbackUnreleased?: boolean },
  ): ExtractResult;
  formatReleaseBody(
    extractedOrBody: string | ExtractResult,
    options?: { checksumsText?: string },
  ): string;
  validateReleaseMarkdown(markdown: string): ValidationResult;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../..');
const EXTRACTOR_PATH = path.join(REPO_ROOT, 'scripts', 'extract-release-notes.mjs');
const RELEASE_MD_PATH = path.join(REPO_ROOT, 'Release.md');
const extractor = (await import(pathToFileURL(EXTRACTOR_PATH).href)) as ExtractorModule;

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = 'mbot-t99-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const SAMPLE_RELEASE_MD = `<!--
  Top CI comment should be stripped.
-->

# MBot Release Notes

## [Unreleased]

### Highlights
<!-- - upcoming item -->

---

## [v0.2.0] - 2026-12-20

<!-- Author note -->
### Highlights
- Second release with multi-platform packaging.

\`\`\`markdown
## [v9.9.9] - 2099-01-01
Inside code block must not split section.
\`\`\`

---

## [0.1.0] - 2026-12-11

### Highlights
- First public release.
`;

describe('T99 Pure Release Notes Parser & Extractor', () => {
  it('normalizes tags with or without leading v and refs/tags prefix', () => {
    assert.equal(extractor.normalizeVersionTag('v0.1.0'), '0.1.0');
    assert.equal(extractor.normalizeVersionTag('V0.1.0'), '0.1.0');
    assert.equal(extractor.normalizeVersionTag('0.1.0'), '0.1.0');
    assert.equal(extractor.normalizeVersionTag('refs/tags/v0.2.0'), '0.2.0');
    assert.equal(extractor.normalizeVersionTag('unreleased'), 'Unreleased');
  });

  it('isolates version sections, ignores fenced headings, and strips HTML comments', () => {
    const sections = extractor.parseReleaseMarkdown(SAMPLE_RELEASE_MD);
    assert.equal(sections.length, 3);
    assert.equal(sections[0].isUnreleased, true);
    assert.equal(sections[1].normalizedTag, '0.2.0');
    assert.equal(sections[1].date, '2026-12-20');
    assert.equal(sections[2].normalizedTag, '0.1.0');

    const v020 = extractor.extractReleaseSection(sections, { tag: '0.2.0' });
    assert.equal(v020.fallbackUsed, null);
    assert.match(v020.body, /Second release with multi-platform packaging\./);
    assert.match(v020.body, /## \[v9\.9\.9\] - 2099-01-01/);
    assert.equal(v020.body.includes('Author note'), false);
    assert.equal(v020.body.includes('First public release'), false);

    const v010 = extractor.extractReleaseSection(SAMPLE_RELEASE_MD, { tag: 'v0.1.0' });
    assert.match(v010.body, /First public release\./);
    assert.equal(v010.body.includes('Second release'), false);
  });

  it('extracts newest semver section with --latest option', () => {
    const md = `
## [v0.1.0] - 2026-12-01
- Initial

## [v0.2.0-rc.1] - 2026-12-10
- RC

## [v0.2.0] - 2026-12-15
- Stable 0.2.0
`;
    const latest = extractor.extractReleaseSection(md, { latest: true });
    assert.equal(latest.section.normalizedTag, '0.2.0');
    assert.match(latest.body, /Stable 0\.2\.0/);
  });

  it('falls back to [Unreleased] when populated, or latest section when [Unreleased] has only template comments', () => {
    const populatedUnreleased = `
## [Unreleased]
### Highlights
- Ready for next tag!

## [v0.1.0] - 2026-12-11
- Old note
`;
    const fromUnreleased = extractor.extractReleaseSection(populatedUnreleased, {
      tag: 'v0.3.0',
      fallbackUnreleased: true,
    });
    assert.equal(fromUnreleased.fallbackUsed, 'unreleased');
    assert.match(fromUnreleased.body, /Ready for next tag!/);

    const fromLatest = extractor.extractReleaseSection(SAMPLE_RELEASE_MD, {
      tag: 'v0.3.0',
      fallbackUnreleased: true,
    });
    assert.equal(fromLatest.fallbackUsed, 'latest');
    assert.equal(fromLatest.section.normalizedTag, '0.2.0');

    assert.throws(
      () => extractor.extractReleaseSection(SAMPLE_RELEASE_MD, { tag: 'v0.3.0', fallbackUnreleased: false }),
      /not found or empty/,
    );
  });

  it('formats release body and appends SHA-256 checksums block', () => {
    const extracted = extractor.extractReleaseSection(SAMPLE_RELEASE_MD, { tag: 'v0.1.0' });
    const formatted = extractor.formatReleaseBody(extracted, {
      checksumsText: 'deadbeef  MBot_0.1.0_aarch64.dmg\ncafebabe  MBot_0.1.0_x64-setup.exe\n',
    });
    assert.match(formatted, /### Highlights\n- First public release\./);
    assert.match(formatted, /\n\n### Checksums \(SHA-256\)\n\n```text\ndeadbeef  MBot_0\.1\.0_aarch64\.dmg/);
    assert.equal(formatted.endsWith('```\n'), true);
  });

  it('validates release markdown structure, duplicates, and D7 home path leaks', () => {
    const valid = extractor.validateReleaseMarkdown(SAMPLE_RELEASE_MD);
    assert.equal(valid.ok, true);
    assert.deepEqual(valid.errors, []);

    const forbiddenPath = ['', 'Users', 'alice', 'project'].join('/');
    const badMd = `## [v0.1.0]\n- Built at ${forbiddenPath}\n## [0.1.0]\n- Duplicate\n`;
    const invalid = extractor.validateReleaseMarkdown(badMd);
    assert.equal(invalid.ok, false);
    assert.equal(invalid.errors.some((e) => /home path/i.test(e)), true);
    assert.equal(invalid.errors.some((e) => /Duplicate/i.test(e)), true);
  });
});

describe('T99 CLI & Repository Release.md Contract', () => {
  it('supports RELEASE.md fallback, --out, and --append-checksums via CLI', () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, 'RELEASE.md'), SAMPLE_RELEASE_MD, 'utf8');
    fs.writeFileSync(path.join(dir, 'SHA256SUMS.txt'), 'abc123  mbot-arm64.apk\n', 'utf8');
    const outPath = path.join(dir, 'dist', 'release-body.md');

    execFileSync(
      process.execPath,
      [EXTRACTOR_PATH, '--tag', 'v0.1.0', '--out', outPath, '--append-checksums', 'SHA256SUMS.txt'],
      { cwd: dir, encoding: 'utf8' },
    );

    const written = fs.readFileSync(outPath, 'utf8');
    assert.match(written, /First public release\./);
    assert.match(written, /### Checksums \(SHA-256\)/);
    assert.match(written, /abc123  mbot-arm64\.apk/);
  });

  it('passes --check on real repo Release.md, extracts v0.1.0 cleanly, and enforces line/D7 budgets', () => {
    const checkOutput = execFileSync(process.execPath, [EXTRACTOR_PATH, '--check'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.match(checkOutput, /Release\.md check passed/);

    const bodyWithV = execFileSync(process.execPath, [EXTRACTOR_PATH, '--tag', 'v0.1.0'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    const bodyWithoutV = execFileSync(process.execPath, [EXTRACTOR_PATH, '--tag', '0.1.0'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.equal(bodyWithV, bodyWithoutV);
    assert.equal(bodyWithV.includes('<!--'), false);
    assert.equal(bodyWithV.includes('-->'), false);

    for (const marker of ['T94', 'T95', 'A-43', 'T91', 'T89', 'T90', 'T93', 'T90-Perf', 'T97', 'T92', 'T96', 'macOS', 'Windows', 'Android']) {
      assert.equal(bodyWithV.includes(marker), true, `Expected v0.1.0 release notes to include "${marker}"`);
    }

    const releaseMdRaw = fs.readFileSync(RELEASE_MD_PATH, 'utf8');
    const extractorRaw = fs.readFileSync(EXTRACTOR_PATH, 'utf8');
    const d7Re = new RegExp(['', 'Users', ''].join('/'));
    assert.equal(d7Re.test(releaseMdRaw), false, 'Release.md must not contain machine-specific /Users/ path');
    assert.equal(d7Re.test(extractorRaw), false, 'extract-release-notes.mjs must not contain machine-specific /Users/ path');
    assert.equal(extractorRaw.split('\n').length <= 220, true, 'extract-release-notes.mjs must stay <= 220 lines');
  });
});
