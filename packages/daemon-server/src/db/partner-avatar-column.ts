/**
 * Purpose: Idempotent SQLite column migration, row mapper, and upsert SQL for partners.avatar & partners.avatar_color.
 * Context: Keeps db/schema.ts and db/sqlite-store.ts <= 500 lines while persisting partner avatars cleanly.
 * Exports/Usage: Export ensurePartnerAvatarColumns, readPartnerAvatarFields, and UPSERT_PARTNER_SQL.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), node:sqlite, and ../media/avatar-value.ts.
 */
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { AvatarHueSchema, type AvatarHue } from '@multiagent/agent-bridge/contracts';
import type { RegisteredPartnerRecord } from '../contracts.ts';
import { resolvePartnerEffectiveAvatar } from '../media/avatar-value.ts';

export function ensurePartnerAvatarColumns(db: DatabaseSync): void {
  const cols = db.prepare('PRAGMA table_info(partners)').all() as Array<{ name?: string }>;
  if (!cols.some((c) => c.name === 'avatar')) {
    db.exec('ALTER TABLE partners ADD COLUMN avatar TEXT DEFAULT NULL;');
  }
  if (!cols.some((c) => c.name === 'avatar_color')) {
    db.exec('ALTER TABLE partners ADD COLUMN avatar_color TEXT DEFAULT NULL;');
  }
}

export function readPartnerAvatarFields(
  row: Record<string, SQLOutputValue>,
  partnerId: string,
): { avatar: string | null; avatarColor: AvatarHue | null } {
  const rawAvatar = typeof row.avatar === 'string' ? row.avatar : null;
  const rawColor = typeof row.avatar_color === 'string' ? row.avatar_color : null;
  const parsedColor = rawColor ? AvatarHueSchema.safeParse(rawColor) : null;
  return {
    avatar: resolvePartnerEffectiveAvatar(partnerId, rawAvatar),
    avatarColor: parsedColor?.success ? parsedColor.data : null,
  };
}

export const UPSERT_PARTNER_SQL = `INSERT INTO partners (
  partner_id, name, description, default_harness, model_tier,
  allowed_tools_json, skills_json, mcp_servers_json, runtime_epoch_sha256,
  updated_at, config_json, avatar, avatar_color
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(partner_id) DO UPDATE SET
  name = excluded.name, description = excluded.description, default_harness = excluded.default_harness,
  model_tier = excluded.model_tier, allowed_tools_json = excluded.allowed_tools_json,
  skills_json = excluded.skills_json, mcp_servers_json = excluded.mcp_servers_json,
  runtime_epoch_sha256 = excluded.runtime_epoch_sha256, updated_at = excluded.updated_at,
  config_json = excluded.config_json, avatar = excluded.avatar, avatar_color = excluded.avatar_color`;

export function buildPartnerConfigJson(record: RegisteredPartnerRecord): string {
  const configBlob = {
    ...(record.defaultModel ? { defaultModel: record.defaultModel } : {}),
    ...(record.defaultEffort ? { defaultEffort: record.defaultEffort } : {}),
    ...(record.ultracode !== undefined ? { ultracode: record.ultracode } : {}),
    ...(record.fastMode !== undefined ? { fastMode: record.fastMode } : {}),
    ...(record.fallbackModels ? { fallbackModels: record.fallbackModels } : {}),
    ...(record.defaultPermissionMode ? { defaultPermissionMode: record.defaultPermissionMode } : {}),
    ...(record.mainAgent !== undefined ? { mainAgent: record.mainAgent } : {}),
    ...(record.subagent !== undefined ? { subagent: record.subagent } : {}),
    ...(record.guideOnly !== undefined ? { guideOnly: record.guideOnly } : {}),
    ...(record.internalOnly !== undefined ? { internalOnly: record.internalOnly } : {}),
  };
  return JSON.stringify(configBlob);
}

import { mapPartnerRow, parseJson, type SqlRow } from './schema.ts';
export function mapRegisteredPartner(row: SqlRow): RegisteredPartnerRecord {
  const partner = mapPartnerRow(row);
  const config = parseJson<{ internalOnly?: boolean }>(row.config_json, {});
  return config?.internalOnly === true || partner.partnerId === 'memory-curator' ? { ...partner, internalOnly: true } : partner;
}
