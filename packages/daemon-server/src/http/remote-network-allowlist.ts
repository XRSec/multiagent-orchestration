/**
 * Purpose: Private LAN, link-local, and Tailscale CGNAT IP host allowlist helpers.
 * Context: Allows direct HTTP/Origin access by private IP when daemon bindHost is 0.0.0.0 or :: while keeping remote auth enforced.
 * Exports/Usage: Export isPrivateLanOrTailscaleHost from './remote-network-allowlist.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), node:net.
 */
import { isIPv4, isIPv6 } from 'node:net';

const PRIVATE_IPV4_RANGES: readonly (readonly [number, number, number])[] = [
  [10, 0, 255],
  [172, 16, 31],
  [192, 168, 168],
  [100, 64, 127],
  [169, 254, 254],
];

function isPrivateIpv4(host: string): boolean {
  if (!isIPv4(host)) return false;
  const [a, b] = host.split('.').map(Number);
  return PRIVATE_IPV4_RANGES.some(([octetA, minB, maxB]) => a === octetA && b >= minB && b <= maxB);
}

function stripIpv6BracketsAndZone(raw: string): string {
  const unbracketed = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  const zoneIdx = unbracketed.indexOf('%');
  return zoneIdx >= 0 ? unbracketed.slice(0, zoneIdx) : unbracketed;
}

function isPrivateIpv6(host: string): boolean {
  const clean = stripIpv6BracketsAndZone(host);
  if (!isIPv6(clean)) return false;
  if (clean.startsWith('::ffff:')) {
    return isPrivateIpv4(clean.slice('::ffff:'.length));
  }
  const firstSep = clean.indexOf(':');
  const firstGroup = firstSep >= 0 ? clean.slice(0, firstSep) : clean;
  if (!firstGroup) return false;
  const hextet = Number.parseInt(firstGroup, 16);
  if (!Number.isFinite(hextet)) return false;
  return (hextet & 0xfe00) === 0xfc00 || (hextet & 0xffc0) === 0xfe80;
}

export function isPrivateLanOrTailscaleHost(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!clean) return false;
  return isPrivateIpv4(clean) || isPrivateIpv6(clean);
}
