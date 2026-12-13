/**
 * Purpose: Barrel entrypoint for @multiagent/daemon-server unified media store and avatar utilities.
 * Context: Exports MediaService, MediaBlobStore, MediaLedger, and avatar value/default helpers.
 * Exports/Usage: Import from './media/index.ts' or '../media/index.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly).
 */
export * from './avatar-value.ts';
export {
  MediaBlobStore,
  extractImageDimensions,
  mimeTypeFromMediaExt,
  sniffMediaImageType,
  type ImageDimensions,
  type SniffedMediaType,
} from './media-blob-store.ts';
export { MediaLedger, type LedgerDeleteResult, type UpsertMediaBlobInput } from './media-ledger.ts';
export { MediaService, type MediaServiceOptions } from './media-service.ts';
export {
  assertSafeRemoteHost,
  discoverHtmlIconCandidates,
  extractLargestPngFromIco,
  extractManifestUrl,
  fetchRemoteBytesSafe,
  fetchRemoteMediaForImport,
  isPrivateOrReservedIp,
  normalizeRemoteMediaUrl,
  parseWebManifestIcons,
  scanRemoteMediaIcons,
  sniffExtendedImageType,
  type DiscoveredIconCandidate,
  type FetchRemoteBytesOptions,
  type FetchRemoteBytesResult,
  type FetchedRemoteMediaImport,
  type RemoteDnsLookupFn,
  type RemoteDnsRecord,
  type RemoteMediaFetcherDeps,
  type SniffedExtendedImage,
} from './remote-media-fetcher.ts';
