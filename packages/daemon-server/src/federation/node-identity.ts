/**
 * Purpose: Persistent Ed25519 node identity store and deterministic canonical JSON envelope signing/verification.
 * Context: Provides cryptographic nodeId derivation, alias sanitization, timestamp-skew checks, and LRU nonce anti-replay protection.
 * Exports/Usage: Export NodeIdentityStore, EnvelopeVerifier, deriveNodeId, sanitizeNodeAlias, canonicalizeJson, signFederationEnvelope, verifyFederationSignature.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), node:crypto, node:fs, node:os, node:path.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_MAX_SKEW_MS = 5 * 60 * 1000;
export const DEFAULT_MAX_NONCE_ENTRIES = 10_000;
export const MAX_NODE_ALIAS_LENGTH = 32;
export const MAX_DISPLAY_NAME_LENGTH = 64;

export interface NodeIdentityRecord {
  readonly version: 1;
  readonly nodeId: string;
  readonly displayName: string;
  readonly nodeAlias: string;
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface NodeIdentitySummary {
  readonly nodeId: string;
  readonly displayName: string;
  readonly nodeAlias: string;
  readonly publicKeyPem: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface NodeIdentityStoreOptions {
  readonly stateDir?: string;
  readonly displayName?: string;
  readonly nodeAlias?: string;
  readonly now?: () => number;
}

export interface EnvelopeVerifierOptions {
  readonly maxSkewMs?: number;
  readonly maxNonceEntries?: number;
  readonly now?: () => number;
}

export type EnvelopeVerificationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string; readonly message: string };

export function deriveNodeId(publicKeyPem: string): string {
  const hex = createHash('sha256').update(publicKeyPem, 'utf8').digest('hex');
  return `node_${hex.slice(0, 12)}`;
}

export function sanitizeNodeAlias(raw: string, fallback = 'mbot-node'): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_NODE_ALIAS_LENGTH)
    .replace(/-+$/g, '');
  if (cleaned.length > 0) return cleaned;
  const fb = fallback
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '')
    .slice(0, MAX_NODE_ALIAS_LENGTH);
  return fb.length > 0 ? fb : 'mbot-node';
}

function sanitizeDisplayName(raw: string | undefined, fallback: string): string {
  const trimmed = (raw ?? '').trim().slice(0, MAX_DISPLAY_NAME_LENGTH);
  return trimmed.length > 0 ? trimmed : fallback;
}

function toSummary(record: NodeIdentityRecord): NodeIdentitySummary {
  return {
    nodeId: record.nodeId,
    displayName: record.displayName,
    nodeAlias: record.nodeAlias,
    publicKeyPem: record.publicKeyPem,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function validateKeyPair(publicKeyPem: string, privateKeyPem: string): boolean {
  try {
    const pub = createPublicKey(publicKeyPem);
    const priv = createPrivateKey(privateKeyPem);
    return pub.asymmetricKeyType === 'ed25519' && priv.asymmetricKeyType === 'ed25519';
  } catch {
    return false;
  }
}

function generateIdentityRecord(options: NodeIdentityStoreOptions): NodeIdentityRecord {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const nodeId = deriveNodeId(publicKey);
  const hostName = os.hostname().trim() || 'MBot Node';
  const displayName = sanitizeDisplayName(options.displayName, hostName);
  const nodeAlias = sanitizeNodeAlias(options.nodeAlias ?? displayName, nodeId.slice(5, 13));
  const nowIso = new Date((options.now ?? Date.now)()).toISOString();
  return {
    version: 1,
    nodeId,
    displayName,
    nodeAlias,
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

function hasIdentityStringFields(r: Record<string, unknown>): boolean {
  return ['publicKeyPem', 'privateKeyPem', 'displayName', 'nodeAlias', 'createdAt', 'updatedAt']
    .every((key) => typeof r[key] === 'string');
}

function parsePersistedIdentity(raw: unknown): NodeIdentityRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (!hasIdentityStringFields(r)) return null;
  const pub = r.publicKeyPem as string;
  const priv = r.privateKeyPem as string;
  if (!validateKeyPair(pub, priv)) return null;
  const nodeId = deriveNodeId(pub);
  return {
    version: 1,
    nodeId,
    displayName: sanitizeDisplayName(r.displayName as string, 'MBot Node'),
    nodeAlias: sanitizeNodeAlias(r.nodeAlias as string, nodeId.slice(5, 13)),
    publicKeyPem: pub,
    privateKeyPem: priv,
    createdAt: r.createdAt as string,
    updatedAt: r.updatedAt as string,
  };
}

function writeIdentityFile(filePath: string, record: NodeIdentityRecord): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, filePath);
  fs.chmodSync(filePath, 0o600);
}

export class NodeIdentityStore {
  readonly #filePath: string | null;
  readonly #now: () => number;
  #record: NodeIdentityRecord;

  constructor(options: NodeIdentityStoreOptions = {}) {
    this.#now = options.now ?? (() => Date.now());
    this.#filePath = options.stateDir ? path.join(path.resolve(options.stateDir), 'node-identity.json') : null;
    this.#record = this.#loadOrInitialize(options);
  }

  get filePath(): string | null {
    return this.#filePath;
  }

  #loadOrInitialize(options: NodeIdentityStoreOptions): NodeIdentityRecord {
    if (this.#filePath && fs.existsSync(this.#filePath)) {
      try {
        const parsed = parsePersistedIdentity(JSON.parse(fs.readFileSync(this.#filePath, 'utf8')) as unknown);
        if (parsed) {
          fs.chmodSync(this.#filePath, 0o600);
          return parsed;
        }
      } catch {
        // Regenerate identity if persisted file is corrupted or unreadable.
      }
    }
    const created = generateIdentityRecord(options);
    if (this.#filePath) writeIdentityFile(this.#filePath, created);
    return created;
  }

  getPublicIdentity(): NodeIdentitySummary {
    return toSummary(this.#record);
  }

  getPrivateKeyPem(): string {
    return this.#record.privateKeyPem;
  }

  updateIdentity(patch: { readonly displayName?: string; readonly nodeAlias?: string }): NodeIdentitySummary {
    const nextDisplay = patch.displayName !== undefined
      ? sanitizeDisplayName(patch.displayName, this.#record.displayName)
      : this.#record.displayName;
    const nextAlias = patch.nodeAlias !== undefined
      ? sanitizeNodeAlias(patch.nodeAlias, this.#record.nodeId.slice(5, 13))
      : this.#record.nodeAlias;
    this.#record = {
      ...this.#record,
      displayName: nextDisplay,
      nodeAlias: nextAlias,
      updatedAt: new Date(this.#now()).toISOString(),
    };
    if (this.#filePath) writeIdentityFile(this.#filePath, this.#record);
    return toSummary(this.#record);
  }

  signEnvelope<T extends Record<string, unknown>>(payloadWithoutSig: T): T & { readonly signature: string } {
    return signFederationEnvelope(payloadWithoutSig, this.#record.privateKeyPem);
  }

  createSignedEnvelope<T extends Record<string, unknown>>(
    type: string,
    fields: T,
  ): T & {
    readonly protocol: 'federation/v1';
    readonly envelopeId: string;
    readonly senderNodeId: string;
    readonly sentAt: string;
    readonly nonce: string;
    readonly type: string;
    readonly signature: string;
  } {
    const unsigned = {
      protocol: 'federation/v1' as const,
      envelopeId: `env_${randomUUID()}`,
      senderNodeId: this.#record.nodeId,
      sentAt: new Date(this.#now()).toISOString(),
      nonce: randomBytes(16).toString('hex'),
      type,
      ...fields,
    };
    return signFederationEnvelope(unsigned, this.#record.privateKeyPem);
  }
}

function sortCanonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => sortCanonicalValue(item));
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      if (record[key] !== undefined) sorted[key] = sortCanonicalValue(record[key]);
    }
    return sorted;
  }
  return value;
}

export function canonicalizeJson(value: unknown): string {
  return JSON.stringify(sortCanonicalValue(value));
}

function stripSignature(envelope: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(envelope)) {
    if (key !== 'signature' && val !== undefined) copy[key] = val;
  }
  return copy;
}

export function signFederationEnvelope<T extends Record<string, unknown>>(
  envelopeWithoutSig: T,
  privateKeyPem: string,
): T & { readonly signature: string } {
  const canonical = canonicalizeJson(stripSignature(envelopeWithoutSig));
  const signature = cryptoSign(null, Buffer.from(canonical, 'utf8'), privateKeyPem).toString('base64');
  return { ...envelopeWithoutSig, signature };
}

export function verifyFederationSignature(
  envelope: Record<string, unknown>,
  signature: string,
  publicKeyPem: string,
): boolean {
  if (!signature || !publicKeyPem) return false;
  try {
    const canonical = canonicalizeJson(stripSignature(envelope));
    return cryptoVerify(null, Buffer.from(canonical, 'utf8'), publicKeyPem, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

export interface VerifiableEnvelope {
  readonly envelopeId: string;
  readonly senderNodeId: string;
  readonly sentAt: string;
  readonly nonce: string;
  readonly signature: string;
  readonly [key: string]: unknown;
}

export class EnvelopeVerifier {
  readonly #maxSkewMs: number;
  readonly #maxNonceEntries: number;
  readonly #now: () => number;
  readonly #seenNonces = new Map<string, number>();

  constructor(options: EnvelopeVerifierOptions = {}) {
    this.#maxSkewMs = options.maxSkewMs ?? DEFAULT_MAX_SKEW_MS;
    this.#maxNonceEntries = Math.max(1, options.maxNonceEntries ?? DEFAULT_MAX_NONCE_ENTRIES);
    this.#now = options.now ?? (() => Date.now());
  }

  #evictAndRecordNonce(key: string, nowMs: number): void {
    const expireBefore = nowMs - this.#maxSkewMs;
    for (const [existingKey, seenAt] of this.#seenNonces) {
      if (seenAt < expireBefore || this.#seenNonces.size >= this.#maxNonceEntries) {
        this.#seenNonces.delete(existingKey);
      }
      if (seenAt >= expireBefore && this.#seenNonces.size < this.#maxNonceEntries) break;
    }
    this.#seenNonces.set(key, nowMs);
  }

  verify(envelope: VerifiableEnvelope, publicKeyPem: string): EnvelopeVerificationResult {
    const sentAtMs = Date.parse(envelope.sentAt);
    if (!Number.isFinite(sentAtMs)) {
      return { ok: false, code: 'INVALID_TIMESTAMP', message: 'Envelope sentAt must be a valid ISO timestamp.' };
    }
    const nowMs = this.#now();
    if (Math.abs(nowMs - sentAtMs) > this.#maxSkewMs) {
      return { ok: false, code: 'TIMESTAMP_SKEW', message: 'Envelope timestamp exceeds allowed clock skew.' };
    }
    const nonce = envelope.nonce.trim();
    if (!nonce) {
      return { ok: false, code: 'INVALID_NONCE', message: 'Envelope nonce must be non-empty.' };
    }
    const nonceKey = `${envelope.senderNodeId}:${nonce}`;
    if (this.#seenNonces.has(nonceKey)) {
      return { ok: false, code: 'REPLAY_DETECTED', message: 'Duplicate envelope nonce rejected.' };
    }
    if (!verifyFederationSignature(envelope, envelope.signature, publicKeyPem)) {
      return { ok: false, code: 'INVALID_SIGNATURE', message: 'Ed25519 envelope signature verification failed.' };
    }
    this.#evictAndRecordNonce(nonceKey, nowMs);
    return { ok: true };
  }
}
