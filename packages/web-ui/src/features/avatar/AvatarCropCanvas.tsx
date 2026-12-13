/**
 * Purpose: Direct non-cropping avatar uploader supporting local drag-drop/paste, quality-only compression, and URL/website icon scanning.
 * Context: Rendered inside AvatarPickerDialog Tab 3 ('上传与获取') for both Partner and Group avatars; persists every image into mbot-media.
 * Exports/Usage: Export AvatarCropCanvas and AvatarCropCanvasProps from './AvatarCropCanvas.tsx'.
 * Prerequisites: React 19, lucide-react, ../../api/mediaClient.ts, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./avatarImageProcessor.ts.
 */
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import { Globe, Search, Upload } from 'lucide-react';
import { importMediaFromUrl, scanMediaIcons, uploadMediaImage } from '../../api/mediaClient.ts';
import { Button, Input } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import type { ManagedMediaImageRecord, ScannedIconCandidate, ScanMediaIconsResult } from '../../types/index.ts';
import {
  canUseOriginalPreset,
  extractClipboardImageFile,
  formatByteSize,
  formatScannedSourceLabel,
  loadImageElement,
  prepareAvatarBase64ForUpload,
  readFileAsDataUrl,
  transcodeDataUrlToLocalBase64,
  validateLocalAvatarFile,
  type AvatarQualityPreset,
} from './avatarImageProcessor.ts';
import './avatarUploader.css';

export interface AvatarCropCanvasProps {
  readonly defaultLabel?: string;
  readonly initialFile?: File | null;
  readonly onConsumeInitialFile?: () => void;
  readonly onUploaded: (image: ManagedMediaImageRecord) => void;
  readonly onCancel?: () => void;
}

type UploadMode = 'local' | 'url';

interface LocalImagePreview {
  readonly file: File;
  readonly dataUrl: string;
  readonly width: number;
  readonly height: number;
}

const LOCAL_FILE_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif,image/svg+xml,image/x-icon,image/vnd.microsoft.icon,.ico';
const QUALITY_PRESETS: readonly { readonly id: AvatarQualityPreset; readonly label: string }[] = [
  { id: 'auto', label: '智能压缩（不裁剪）' },
  { id: 'original', label: '原图直传' },
  { id: 'compact', label: '紧凑画质' },
];

function LocalDropzone({
  dragging, onPickFile, onDragState, onDropFile,
}: {
  readonly dragging: boolean;
  readonly onPickFile: () => void;
  readonly onDragState: (active: boolean) => void;
  readonly onDropFile: (file: File) => void;
}) {
  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    onDragState(false);
    const file = e.dataTransfer?.files?.[0];
    if (file) onDropFile(file);
  };
  return (
    <div
      className={`mbot-avup__dropzone${dragging ? ' mbot-avup__dropzone--dragging' : ''}`}
      data-testid="avatar-dropzone" role="button" tabIndex={0} onClick={onPickFile}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onPickFile(); } }}
      onDragOver={(e) => { e.preventDefault(); onDragState(true); }}
      onDragLeave={() => onDragState(false)} onDrop={handleDrop}
    >
      <Upload size={22} className="mbot-avup__dropzone-icon" aria-hidden="true" />
      <p className="mbot-avup__hint">
        支持直接拖拽、选择文件或 Cmd/Ctrl+V 粘贴图片；默认保留完整尺寸不裁剪，仅按需降低画质后存入本地。
      </p>
      <Button
        type="button" variant="secondary" size="sm" data-testid="avatar-choose-file-btn"
        onClick={(e) => { e.stopPropagation(); onPickFile(); }}
      >
        <Upload size={14} aria-hidden="true" />
        <span>选择本地图片…</span>
      </Button>
    </div>
  );
}

function QualityPresetPills({
  preset, allowOriginal, disabled, onSelect,
}: {
  readonly preset: AvatarQualityPreset;
  readonly allowOriginal: boolean;
  readonly disabled: boolean;
  readonly onSelect: (next: AvatarQualityPreset) => void;
}) {
  return (
    <div className="mbot-avup__presets" role="radiogroup" aria-label="画质处理模式">
      {QUALITY_PRESETS.map((opt) => {
        const isDisabled = disabled || (opt.id === 'original' && !allowOriginal);
        const active = preset === opt.id;
        return (
          <button
            key={opt.id} type="button" role="radio" aria-checked={active} disabled={isDisabled}
            data-testid={`avatar-quality-${opt.id}`}
            className={`mbot-avup__preset-btn${active ? ' mbot-avup__preset-btn--active' : ''}`}
            onClick={() => onSelect(opt.id)}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

function LocalPreviewCard({
  preview, preset, uploading, onSelectPreset, onRepick, onCancel, onUpload,
}: {
  readonly preview: LocalImagePreview;
  readonly preset: AvatarQualityPreset;
  readonly uploading: boolean;
  readonly onSelectPreset: (next: AvatarQualityPreset) => void;
  readonly onRepick: () => void;
  readonly onCancel?: () => void;
  readonly onUpload: () => void;
}) {
  return (
    <>
      <div className="mbot-avup__preview-card">
        <div className="mbot-avup__preview-stage">
          <img src={preview.dataUrl} alt={preview.file.name || '待上传头像'} className="mbot-avup__preview-img" />
        </div>
        <div className="mbot-avup__preview-side">
          <div className="mbot-avup__badge-row">
            <div className="mbot-avup__circle-badge" title="圆形头像预览">
              <img src={preview.dataUrl} alt="圆形头像预览" />
            </div>
            <div className="mbot-avup__meta">
              <span className="mbot-avup__filename">{preview.file.name || '粘贴图片'}</span>
              <span className="mbot-avup__dims">{`${preview.width} × ${preview.height} · ${formatByteSize(preview.file.size)}`}</span>
            </div>
          </div>
          <QualityPresetPills preset={preset} allowOriginal={canUseOriginalPreset(preview.file)} disabled={uploading} onSelect={onSelectPreset} />
        </div>
      </div>
      <div className="mbot-avup__actions">
        <div style={{ display: 'inline-flex', gap: 6 }}>
          <Button type="button" variant="ghost" size="xs" disabled={uploading} onClick={onRepick}>重选图片</Button>
          {onCancel ? <Button type="button" variant="ghost" size="xs" disabled={uploading} onClick={onCancel}>返回</Button> : null}
        </div>
        <Button type="button" variant="cta" size="sm" loading={uploading} data-testid="avatar-direct-upload-btn" onClick={onUpload}>
          存入本地并选用
        </Button>
      </div>
    </>
  );
}

function UrlCandidateCard({
  candidate, busy, onSelect,
}: {
  readonly candidate: ScannedIconCandidate;
  readonly busy: boolean;
  readonly onSelect: () => void;
}) {
  const dimsText = candidate.width && candidate.height ? `${candidate.width}×${candidate.height}` : null;
  const sizeText = candidate.bytes > 0 ? formatByteSize(candidate.bytes) : null;
  const metaText = [dimsText, sizeText].filter(Boolean).join(' · ') || candidate.mimeType;
  return (
    <button type="button" className="mbot-avup__cand-card" disabled={busy} onClick={onSelect}>
      <div className="mbot-avup__cand-thumb">
        {candidate.previewDataUrl ? <img src={candidate.previewDataUrl} alt={candidate.label} /> : <Globe size={18} aria-hidden="true" />}
      </div>
      <span className="mbot-avup__cand-source">{formatScannedSourceLabel(candidate.source)}</span>
      <span className="mbot-avup__cand-meta">{metaText}</span>
    </button>
  );
}

function UrlScannerPanel({
  urlInput, scanning, importingUrl, scanResult, onUrlChange, onScan, onDirectImport, onSelectCandidate, onCancel,
}: {
  readonly urlInput: string;
  readonly scanning: boolean;
  readonly importingUrl: string | null;
  readonly scanResult: ScanMediaIconsResult | null;
  readonly onUrlChange: (val: string) => void;
  readonly onScan: () => void;
  readonly onDirectImport: () => void;
  readonly onSelectCandidate: (candidate: ScannedIconCandidate) => void;
  readonly onCancel?: () => void;
}) {
  const busy = scanning || importingUrl !== null;
  return (
    <>
      <p className="mbot-avup__hint">网址仅作为获取图片的手段，选定后将下载并持久化到本地图片库（不依赖外链）。</p>
      <div className="mbot-avup__url-row">
        <div className="mbot-avup__url-input-wrap">
          <Input
            size="sm" value={urlInput} placeholder="输入网站域名（如 github.com）或图片直链…"
            aria-label="网站域名或图片直链" data-testid="avatar-url-input" disabled={busy}
            onChange={(e) => onUrlChange(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); onScan(); } }}
          />
        </div>
        <Button type="button" variant="secondary" size="sm" loading={scanning} disabled={busy} data-testid="avatar-url-scan-btn" onClick={onScan}>
          <Search size={13} aria-hidden="true" /><span>扫描图标</span>
        </Button>
        <Button type="button" variant="cta" size="sm" loading={importingUrl === '__direct__'} disabled={busy} data-testid="avatar-url-import-btn" onClick={onDirectImport}>
          直接导入
        </Button>
      </div>
      {scanResult && scanResult.candidates.length > 0 ? (
        <div className="mbot-avup__candidates" data-testid="avatar-url-candidates">
          {scanResult.candidates.map((cand) => (
            <UrlCandidateCard key={`${cand.source}:${cand.url}`} candidate={cand} busy={busy} onSelect={() => onSelectCandidate(cand)} />
          ))}
        </div>
      ) : null}
      {onCancel ? (
        <div className="mbot-avup__actions">
          <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={onCancel}>返回</Button>
        </div>
      ) : null}
    </>
  );
}

function useLocalPasteAndInitialFile(
  props: AvatarCropCanvasProps,
  mode: UploadMode,
  onForceLocal: () => void,
  loadFile: (file: File) => Promise<void>,
): void {
  useEffect(() => {
    if (!props.initialFile) return;
    onForceLocal();
    void loadFile(props.initialFile);
    props.onConsumeInitialFile?.();
  }, [props.initialFile, props.onConsumeInitialFile, onForceLocal, loadFile]);

  useEffect(() => {
    if (mode !== 'local') return;
    const handlePaste = (e: ClipboardEvent): void => {
      if (e.defaultPrevented) return;
      const file = extractClipboardImageFile(e.clipboardData);
      if (!file) return;
      e.preventDefault();
      void loadFile(file);
    };
    window.addEventListener('paste', handlePaste);
    return () => window.removeEventListener('paste', handlePaste);
  }, [mode, loadFile]);
}

function useLocalUploadState(
  props: AvatarCropCanvasProps,
  mode: UploadMode,
  onForceLocal: () => void,
  setError: (err: string | null) => void,
) {
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [preview, setPreview] = useState<LocalImagePreview | null>(null);
  const [preset, setPreset] = useState<AvatarQualityPreset>('auto');
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);

  const loadFile = useCallback(async (file: File) => {
    const err = validateLocalAvatarFile(file);
    if (err) { setError(err); return; }
    setError(null);
    try {
      const dataUrl = await readFileAsDataUrl(file);
      const { width, height } = await loadImageElement(dataUrl);
      setPreview({ file, dataUrl, width, height });
      setPreset((prev) => (prev === 'original' && !canUseOriginalPreset(file) ? 'auto' : prev));
    } catch (readErr) { setError(readErr instanceof Error ? readErr.message : '读取图片失败。'); }
  }, [setError]);

  useLocalPasteAndInitialFile(props, mode, onForceLocal, loadFile);

  const handleFileInput = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) void loadFile(file);
  };

  const handleUpload = async () => {
    if (!preview || uploading) return;
    setUploading(true);
    setError(null);
    try {
      const prepared = await prepareAvatarBase64ForUpload({
        file: preview.file, preset, dataUrl: preview.dataUrl, naturalWidth: preview.width, naturalHeight: preview.height,
      });
      const res = await uploadMediaImage({ dataBase64: prepared.dataBase64, label: props.defaultLabel ?? preview.file.name }, { baseUrl: daemonBaseUrl });
      props.onUploaded(res.image);
    } catch (err) { setError(err instanceof Error ? err.message : '上传图片失败。'); }
    finally { setUploading(false); }
  };

  return { inputRef, preview, preset, setPreset, dragging, setDragging, uploading, loadFile, handleFileInput, handleUpload };
}

async function persistRemoteIconToMedia(params: {
  readonly daemonBaseUrl: string;
  readonly targetUrl: string;
  readonly label: string;
  readonly defaultLabel?: string;
}): Promise<ManagedMediaImageRecord> {
  const res = await importMediaFromUrl({ url: params.targetUrl, label: params.defaultLabel || params.label }, { baseUrl: params.daemonBaseUrl });
  if (res.saved) return res.image;
  const prepared = await transcodeDataUrlToLocalBase64(res.dataUrl, res.mimeType);
  const uploaded = await uploadMediaImage(
    { dataBase64: prepared.dataBase64, label: params.defaultLabel || res.suggestedLabel || params.label },
    { baseUrl: params.daemonBaseUrl },
  );
  return uploaded.image;
}

function useUrlImportState(props: AvatarCropCanvasProps, setError: (err: string | null) => void) {
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const [urlInput, setUrlInput] = useState('');
  const [scanning, setScanning] = useState(false);
  const [importingUrl, setImportingUrl] = useState<string | null>(null);
  const [scanResult, setScanResult] = useState<ScanMediaIconsResult | null>(null);

  const runBusyImport = async (busyKey: string, task: () => Promise<ManagedMediaImageRecord>) => {
    setImportingUrl(busyKey);
    setError(null);
    try { props.onUploaded(await task()); }
    catch (err) { setError(err instanceof Error ? err.message : '导入远程图片失败。'); }
    finally { setImportingUrl(null); }
  };

  const handleScan = async () => {
    const trimmed = urlInput.trim();
    if (!trimmed) { setError('请输入网站域名或图片链接。'); return; }
    setScanning(true);
    setError(null);
    try {
      const res = await scanMediaIcons({ url: trimmed }, { baseUrl: daemonBaseUrl });
      setScanResult(res);
      if (res.candidates.length === 0) setError('未从该网址发现可用图标，请尝试直接导入图片链接。');
    } catch (err) { setError(err instanceof Error ? err.message : '扫描站点图标失败。'); }
    finally { setScanning(false); }
  };

  const handleSelectCandidate = (cand: ScannedIconCandidate) => {
    if (cand.directImportable) {
      void runBusyImport(cand.url, () => persistRemoteIconToMedia({ daemonBaseUrl, targetUrl: cand.url, label: cand.label, defaultLabel: props.defaultLabel }));
      return;
    }
    if (!cand.previewDataUrl) { setError('该图标无法预览或导入，请选用其他图标。'); return; }
    const previewDataUrl = cand.previewDataUrl;
    void runBusyImport(cand.url, async () => {
      const prepared = await transcodeDataUrlToLocalBase64(previewDataUrl, cand.mimeType);
      return (await uploadMediaImage({ dataBase64: prepared.dataBase64, label: props.defaultLabel || cand.label }, { baseUrl: daemonBaseUrl })).image;
    });
  };

  const handleDirectImport = () => {
    const trimmed = urlInput.trim();
    if (!trimmed) { setError('请输入要直接导入的图片链接。'); return; }
    void runBusyImport('__direct__', () => persistRemoteIconToMedia({ daemonBaseUrl, targetUrl: trimmed, label: 'url-avatar', defaultLabel: props.defaultLabel }));
  };

  return { urlInput, setUrlInput, scanning, importingUrl, scanResult, handleScan, handleDirectImport, handleSelectCandidate };
}

function UploadModeTabs({ mode, onChange }: { readonly mode: UploadMode; readonly onChange: (next: UploadMode) => void }) {
  return (
    <div className="mbot-avup__modes" role="tablist" aria-label="图片获取方式">
      <button
        type="button" role="tab" aria-selected={mode === 'local'} data-testid="avatar-mode-local"
        className={`mbot-avup__mode-btn${mode === 'local' ? ' mbot-avup__mode-btn--active' : ''}`}
        onClick={() => onChange('local')}
      >
        本地 / 粘贴图片
      </button>
      <button
        type="button" role="tab" aria-selected={mode === 'url'} data-testid="avatar-mode-url"
        className={`mbot-avup__mode-btn${mode === 'url' ? ' mbot-avup__mode-btn--active' : ''}`}
        onClick={() => onChange('url')}
      >
        网址 / 站点图标
      </button>
    </div>
  );
}

export function AvatarCropCanvas(props: AvatarCropCanvasProps) {
  const [mode, setMode] = useState<UploadMode>('local');
  const [error, setError] = useState<string | null>(null);
  const forceLocal = useCallback(() => setMode('local'), []);
  const local = useLocalUploadState(props, mode, forceLocal, setError);
  const remote = useUrlImportState(props, setError);
  const pickFile = () => local.inputRef.current?.click();

  return (
    <div className="mbot-avup" data-testid="avatar-crop-canvas">
      <UploadModeTabs mode={mode} onChange={(next) => { setError(null); setMode(next); }} />
      <input ref={local.inputRef} type="file" accept={LOCAL_FILE_ACCEPT} data-testid="avatar-upload-file-input" style={{ display: 'none' }} onChange={local.handleFileInput} />
      {error ? <div className="mbot-apicker__error" role="alert">{error}</div> : null}
      {mode === 'local' ? (
        local.preview ? (
          <LocalPreviewCard
            preview={local.preview} preset={local.preset} uploading={local.uploading}
            onSelectPreset={local.setPreset} onRepick={pickFile} onCancel={props.onCancel} onUpload={() => void local.handleUpload()}
          />
        ) : (
          <>
            <LocalDropzone dragging={local.dragging} onPickFile={pickFile} onDragState={local.setDragging} onDropFile={(f) => void local.loadFile(f)} />
            {props.onCancel ? <div className="mbot-avup__actions"><Button type="button" variant="ghost" size="xs" onClick={props.onCancel}>返回</Button></div> : null}
          </>
        )
      ) : (
        <UrlScannerPanel
          urlInput={remote.urlInput} scanning={remote.scanning} importingUrl={remote.importingUrl} scanResult={remote.scanResult}
          onUrlChange={remote.setUrlInput} onScan={() => void remote.handleScan()}
          onDirectImport={remote.handleDirectImport} onSelectCandidate={remote.handleSelectCandidate} onCancel={props.onCancel}
        />
      )}
    </div>
  );
}
