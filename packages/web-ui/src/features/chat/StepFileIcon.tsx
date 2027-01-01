/**
 * Purpose: Crisp 14x14 inline file-type icon and language glyph badges matching Antigravity step rows.
 * Context: Rendered inside borderless StepFilePill items in TrajectoryTree without heavy pill frames.
 * Exports/Usage: Export StepFileIcon and resolveFileIconKind from './StepFileIcon.tsx'.
 * Prerequisites: React 19, lucide-react; erasableSyntaxOnly-compliant TypeScript.
 */
import { FileCode2, FileText } from 'lucide-react';
import type { StepCallDetail } from './trajectoryModel.ts';

export type StepVerbKey =
  | 'trajectory.stepVerbRead'
  | 'trajectory.stepVerbReadRunning'
  | 'trajectory.stepVerbEdit'
  | 'trajectory.stepVerbEditRunning'
  | 'trajectory.stepVerbSearch'
  | 'trajectory.stepVerbSearchRunning'
  | 'trajectory.stepVerbPlan'
  | 'trajectory.stepVerbTool';

const STEP_VERB_MAP: Partial<Record<StepCallDetail['category'], { readonly done: StepVerbKey; readonly active: StepVerbKey }>> = {
  read: { done: 'trajectory.stepVerbRead', active: 'trajectory.stepVerbReadRunning' },
  edit: { done: 'trajectory.stepVerbEdit', active: 'trajectory.stepVerbEditRunning' },
  search: { done: 'trajectory.stepVerbSearch', active: 'trajectory.stepVerbSearchRunning' },
};

/** Resolves a natural localized verb label ("已查看" / "Analyzed") for a trajectory step. */
export function resolveStepVerbLabel(detail: StepCallDetail, t: (key: StepVerbKey) => string): string {
  const isRunning = detail.call.status === 'running' || detail.call.status === 'pending';
  const mapped = STEP_VERB_MAP[detail.category];
  if (mapped) return t(isRunning ? mapped.active : mapped.done);
  if (detail.category === 'plan') return t('trajectory.stepVerbPlan');
  return detail.mcpLabel ?? t('trajectory.stepVerbTool');
}

/** Formats non-file step rows (search/plan/mcp) using localized verbs without raw snake_case tool names. */
export function formatNonFileStepLabel(detail: StepCallDetail, t: (key: StepVerbKey) => string): string {
  if (detail.category === 'search') {
    const verb = resolveStepVerbLabel(detail, t);
    return detail.targetSnippet ? `${verb} ${detail.targetSnippet}` : verb;
  }
  if (detail.category === 'plan') {
    const verb = resolveStepVerbLabel(detail, t);
    return detail.targetSnippet ? `${verb} · ${detail.targetSnippet}` : verb;
  }
  return detail.label;
}

export type FileIconKind = 'react' | 'ts' | 'js' | 'css' | 'py' | 'rs' | 'json' | 'md' | 'doc';

const EXT_ICON_MAP: Readonly<Record<string, FileIconKind>> = {
  tsx: 'react',
  jsx: 'react',
  ts: 'ts',
  mts: 'ts',
  cts: 'ts',
  js: 'js',
  mjs: 'js',
  cjs: 'js',
  css: 'css',
  scss: 'css',
  less: 'css',
  py: 'py',
  pyi: 'py',
  rs: 'rs',
  json: 'json',
  jsonc: 'json',
  md: 'md',
  mdx: 'md',
};

const GLYPH_SPEC: Readonly<Record<Exclude<FileIconKind, 'react' | 'doc'>, { readonly text: string; readonly color: string; readonly fontSize: number }>> = {
  ts: { text: 'TS', color: '#3178c6', fontSize: 8.5 },
  js: { text: 'JS', color: '#d97706', fontSize: 8.5 },
  css: { text: '#', color: '#2563eb', fontSize: 10.5 },
  py: { text: 'py', color: '#3776ab', fontSize: 9 },
  rs: { text: 'rs', color: '#ea580c', fontSize: 9 },
  json: { text: '{}', color: '#ca8a04', fontSize: 9.5 },
  md: { text: 'M', color: '#64748b', fontSize: 9 },
};

/** Resolves a lightweight file-type icon category from a file path or filename. */
export function resolveFileIconKind(filePath: string): FileIconKind {
  const clean = filePath.split(/[?#]/, 1)[0]?.trim() ?? '';
  const base = clean.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot < 0 || dot === base.length - 1) return 'doc';
  const ext = base.slice(dot + 1).toLowerCase();
  return EXT_ICON_MAP[ext] ?? 'doc';
}

function ReactAtomSvg() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="1.4" fill="#38bdf8" />
      <ellipse cx="8" cy="8" rx="6.2" ry="2.4" stroke="#38bdf8" strokeWidth="1.1" />
      <ellipse cx="8" cy="8" rx="6.2" ry="2.4" stroke="#38bdf8" strokeWidth="1.1" transform="rotate(60 8 8)" />
      <ellipse cx="8" cy="8" rx="6.2" ry="2.4" stroke="#38bdf8" strokeWidth="1.1" transform="rotate(120 8 8)" />
    </svg>
  );
}

/** Renders a 14x14 borderless file-type icon matching AGY step rows. */
export function StepFileIcon({ filePath }: { readonly filePath: string }) {
  const kind = resolveFileIconKind(filePath);
  if (kind === 'react') {
    return <span className="mbot-step-file-icon" data-file-icon="react" aria-hidden="true"><ReactAtomSvg /></span>;
  }
  if (kind === 'doc') {
    return (
      <span className="mbot-step-file-icon" data-file-icon="doc" aria-hidden="true">
        {filePath.includes('.') ? <FileCode2 size={13} strokeWidth={1.8} /> : <FileText size={13} strokeWidth={1.8} />}
      </span>
    );
  }
  const spec = GLYPH_SPEC[kind];
  return (
    <span className="mbot-step-file-icon" data-file-icon={kind} aria-hidden="true">
      <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
        <text
          x="8"
          y="11.5"
          textAnchor="middle"
          fill={spec.color}
          fontFamily="var(--font-mono)"
          fontWeight="700"
          fontSize={spec.fontSize}
        >
          {spec.text}
        </text>
      </svg>
    </span>
  );
}
