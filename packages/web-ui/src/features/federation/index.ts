/**
 * Purpose: Barrel export for MBot federated daemon-to-daemon group UI, store, and helpers.
 * Context: Re-exports FederationGroupSection, JoinFederatedGroupDialog, federationStore, and mention/badge helpers.
 * Exports/Usage: Import from '../federation/index.ts'.
 * Prerequisites: ./FederationGroupSection.tsx, ./JoinFederatedGroupDialog.tsx, ./federationStore.ts, ./federatedMentionHelpers.ts.
 */
export { FederationGroupSection, CROSS_NODE_POLICY_OPTIONS, type FederationGroupSectionProps } from './FederationGroupSection.tsx';
export { JoinFederatedGroupDialog, type JoinFederatedGroupDialogProps } from './JoinFederatedGroupDialog.tsx';
export {
  federationStore,
  createFederationStore,
  useFederationIdentity,
  useFederationRoom,
  type FederationStore,
  type FederationStoreState,
} from './federationStore.ts';
export {
  mergeFederatedMentionCandidates,
  extractFederatedMentionsFromText,
  extractFederatedMessageBadge,
  extractCrossNodePermissionTrigger,
  type FederatedMentionCandidate,
  type FederatedMessageBadge,
  type CrossNodePermissionTrigger,
} from './federatedMentionHelpers.ts';
