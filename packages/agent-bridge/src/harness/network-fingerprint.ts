/**
 * Purpose: Lightweight host network interface IP fingerprint helper for idle session recycling.
 * Context: Detects VPN/Wi-Fi IP changes so idle Claude Code processes can be closed cleanly before hanging on stale sockets.
 * Exports/Usage: Export computeNetworkInterfaceFingerprint and NetworkInterfacesProvider.
 * Prerequisites: Node >= 22.18.0 (node:os, erasableSyntaxOnly TS).
 */
import os from 'node:os';

export type NetworkInterfacesProvider = () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;

export function computeNetworkInterfaceFingerprint(
  getInterfaces: NetworkInterfacesProvider = os.networkInterfaces,
): string {
  try {
    const interfaces = getInterfaces();
    const entries: string[] = [];
    for (const [name, addrs] of Object.entries(interfaces)) {
      if (!Array.isArray(addrs)) continue;
      for (const info of addrs) {
        if (!info || info.internal || !info.address) continue;
        entries.push(`${name}:${info.family}:${info.address}`);
      }
    }
    entries.sort();
    return entries.join('|');
  } catch {
    return '';
  }
}
