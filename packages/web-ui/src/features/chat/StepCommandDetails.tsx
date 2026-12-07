/**
 * Purpose: T3 Code-style clean command & structured step details renderer for TrajectoryTree StepCallRow.
 * Context: Replaces raw JSON argument/output dumps with readable shell command blocks, clean unwrapped output, and opt-in Raw JSON toggle.
 * Exports/Usage: Export StepCallDetailsPanel from './StepCommandDetails.tsx'.
 * Prerequisites: React 19, lucide-react, ./trajectoryModel.ts, ./stepCommand.css.
 */
import { useState } from 'react';
import { Check, Code2, Copy, Terminal } from 'lucide-react';
import type { StepCallDetail } from './trajectoryModel.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import { formatToolOutputPreview } from './trajectoryModel.ts';
import './stepCommand.css';

const COMMAND_ARG_KEYS = ['CommandLine', 'command', 'cmd', 'script'] as const;
const SUMMARY_KEYS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['文件', ['TargetFile', 'AbsolutePath', 'file_path', 'Path', 'path', 'file', 'uri']],
  ['目录', ['Cwd', 'cwd', 'SearchPath', 'DirectoryPath']],
  ['查询', ['Query', 'query', 'Pattern', 'pattern']],
];

function readFirstArg(args: Record<string, unknown>, keys: readonly string[]): string {
  for (const k of keys) {
    const val = args[k];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return '';
}

function CommandDetailBody({
  command,
  cwd,
  output,
  status,
  rawArgs,
}: {
  readonly command: string;
  readonly cwd: string;
  readonly output: string;
  readonly status: string;
  readonly rawArgs: Record<string, unknown>;
}) {
  const [copied, setCopied] = useState(false);
  const [showRaw, setShowRaw] = useState(false);

  const handleCopy = (): void => {
    void copyTextToClipboard(command).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    });
  };

  return (
    <div className="mbot-t3-cmd">
      <div className="mbot-t3-cmd__head">
        <span className="mbot-t3-cmd__meta">
          <Terminal size={11} aria-hidden="true" />
          <span className="mbot-t3-cmd__cwd" title={cwd || undefined}>{cwd ? cwd.split(/[\\/]/).filter(Boolean).pop() : 'shell'}</span>
        </span>
        <span className="mbot-t3-cmd__actions">
          <button type="button" className="mbot-t3-cmd__btn" onClick={handleCopy} title="复制命令">
            {copied ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
          <button type="button" className="mbot-t3-cmd__btn" onClick={() => setShowRaw((v) => !v)} aria-expanded={showRaw}>
            <Code2 size={11} aria-hidden="true" />
            <span>{showRaw ? '隐藏 JSON' : 'JSON'}</span>
          </button>
        </span>
      </div>
      <pre className="mbot-t3-cmd__code" dir="ltr"><code>{`$ ${command}`}</code></pre>
      {showRaw ? <pre className="mbot-step-json">{JSON.stringify(rawArgs, null, 2)}</pre> : null}
      {output ? (
        <pre className={`mbot-t3-cmd__out${status === 'failed' ? ' mbot-t3-cmd__out--error' : ''}`} dir="ltr">{output}</pre>
      ) : status === 'running' || status === 'pending' ? (
        <div className="mbot-t3-cmd__running">命令执行中，等待输出…</div>
      ) : null}
    </div>
  );
}

export function StepCallDetailsPanel({ detail }: { readonly detail: StepCallDetail }) {
  const [showRaw, setShowRaw] = useState(false);
  const { call, category } = detail;
  const output = formatToolOutputPreview(call.output, 2400);
  const command = category === 'command' ? readFirstArg(call.arguments, COMMAND_ARG_KEYS) : '';

  if (command) {
    const cwd = readFirstArg(call.arguments, ['Cwd', 'cwd']);
    return <CommandDetailBody command={command} cwd={cwd} output={output} status={call.status} rawArgs={call.arguments} />;
  }

  const kvRows = SUMMARY_KEYS
    .map(([label, keys]) => ({ label, value: readFirstArg(call.arguments, keys) }))
    .filter((row) => row.value.length > 0);
  const hasArgs = Object.keys(call.arguments).length > 0;

  return (
    <div className="mbot-step-row__details">
      {kvRows.length > 0 ? (
        <div className="mbot-t3-kv-list">
          {kvRows.map((row) => (
            <div key={row.label} className="mbot-t3-kv-row">
              <span className="mbot-t3-kv-row__key">{row.label}</span>
              <code className="mbot-t3-kv-row__val">{row.value}</code>
            </div>
          ))}
        </div>
      ) : null}
      {output ? <pre className={`mbot-t3-cmd__out${call.status === 'failed' ? ' mbot-t3-cmd__out--error' : ''}`} dir="ltr">{output}</pre> : null}
      {hasArgs ? (
        <div>
          <button type="button" className="mbot-t3-cmd__btn" onClick={() => setShowRaw((v) => !v)} aria-expanded={showRaw}>
            <Code2 size={11} aria-hidden="true" />
            <span>{showRaw ? '隐藏原始参数' : '查看原始参数'}</span>
          </button>
          {showRaw ? <pre className="mbot-step-json" style={{ marginTop: 6 }}>{JSON.stringify(call.arguments, null, 2)}</pre> : null}
        </div>
      ) : null}
    </div>
  );
}
