/**
 * Purpose: Frozen Track T104 media library and 9-hue avatar contracts for @multiagent/web-ui.
 * Context: Mirrors daemon-server /api/media/* routes and four-tier partner/group avatar persistence fields.
 * Exports/Usage: Re-exported via src/types/index.ts for mediaClient, avatar components, partners, and group settings.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */

export const AVATAR_HUES = [
  'red',
  'orange',
  'amber',
  'green',
  'teal',
  'blue',
  'violet',
  'pink',
  'graphite',
] as const;

export type AvatarHue = (typeof AVATAR_HUES)[number];

export type MediaRefKind = 'partner-avatar' | 'group-avatar' | 'message-attachment';

export interface MediaRefRecord {
  readonly refKind: MediaRefKind;
  readonly refId: string;
}

export interface ManagedMediaImageRecord {
  readonly hash: string;
  readonly ext: string;
  readonly mimeType: string;
  readonly bytes: number;
  readonly width?: number | null;
  readonly height?: number | null;
  readonly label?: string | null;
  readonly url: string;
  readonly httpPath: string;
  readonly refCount: number;
  readonly refs: readonly MediaRefRecord[];
  readonly createdAt: string;
  readonly lastAccessedAt: string;
}

export interface UploadMediaImageInput {
  readonly dataBase64: string;
  readonly label?: string;
}

export interface UploadMediaImageResult {
  readonly image: ManagedMediaImageRecord;
  readonly deduplicated: boolean;
}

export interface DeleteMediaImageResult {
  readonly deleted: true;
  readonly hash: string;
}

export type ScannedIconSource =
  | 'direct'
  | 'apple-touch-icon'
  | 'manifest'
  | 'link-icon'
  | 'og-image'
  | 'twitter-image'
  | 'favicon-probe';

export interface ScanMediaIconsInput {
  readonly url: string;
}

export interface ScannedIconCandidate {
  readonly url: string;
  readonly source: ScannedIconSource;
  readonly mimeType: string;
  readonly bytes: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly directImportable: boolean;
  readonly previewDataUrl: string | null;
  readonly label: string;
}

export interface ScanMediaIconsResult {
  readonly normalizedUrl: string;
  readonly mode: 'direct-image' | 'site-icons';
  readonly candidates: readonly ScannedIconCandidate[];
}

export interface ImportMediaFromUrlInput {
  readonly url: string;
  readonly label?: string;
}

export type ImportMediaFromUrlResult =
  | {
      readonly saved: true;
      readonly image: ManagedMediaImageRecord;
      readonly deduplicated: boolean;
    }
  | {
      readonly saved: false;
      readonly needsClientTranscode: true;
      readonly dataUrl: string;
      readonly mimeType: string;
      readonly suggestedLabel: string | null;
    };
