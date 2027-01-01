/**
 * Purpose: Pure display formatting helper for permission ticket tool labels.
 * Context: Sanitizes oversized/multiline raw toolName strings (e.g., heredoc bash commands) for compact badges and banners.
 * Exports/Usage: Export PERMISSION_TOOL_LABEL_MAX_LEN and formatPermissionToolLabel.
 * Prerequisites: Node >= 22.18.0 ESM (erasableSyntaxOnly: true).
 */

export const PERMISSION_TOOL_LABEL_MAX_LEN = 48;

export function formatPermissionToolLabel(
  rawToolName: string,
  maxLen: number = PERMISSION_TOOL_LABEL_MAX_LEN,
): string {
  const collapsed = String(rawToolName ?? '').replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  if (maxLen <= 1) return collapsed.slice(0, Math.max(0, maxLen));
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1).trimEnd()}…`;
}
