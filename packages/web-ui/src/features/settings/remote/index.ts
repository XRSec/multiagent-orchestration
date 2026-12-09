/**
 * Purpose: Barrel export for the Remote Access settings tab and helpers.
 * Context: Consumed by SettingsView.tsx and T63 UI tests.
 * Exports/Usage: Import { RemoteAccessSettingsSection, ... } from './remote/index.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */
export { RemoteAccessSettingsSection } from './RemoteAccessSettingsSection.tsx';
export { RemoteNetworkPanel, type RemoteNetworkPanelProps } from './RemoteNetworkPanel.tsx';
export { RemoteAuthPanel, type RemoteAuthPanelProps } from './RemoteAuthPanel.tsx';
export {
  formatSessionMetaLine,
  formatSessionTimestamp,
  generateStrongRemotePassword,
  resolveEffectiveRemoteUrl,
  summarizeDeviceAgent,
  validateListenPortInput,
} from './remoteAccessModel.ts';
