import { getConnectorManifest, isCustomPluginSlug } from '@indexnetwork/protocol';

export type ConnectionCapabilitySource = 'catalog' | 'custom';

export function isCustomConnection(input: { source?: ConnectionCapabilitySource; pluginSlug: string; connectorId?: string }): boolean {
  return input.source === 'custom'
    || isCustomPluginSlug(input.pluginSlug)
    || input.connectorId === 'custom-mcp';
}

/** Capabilities that are active for a connected catalog connector. Custom servers have none. */
export function capabilitiesForConnection(input: {
  source?: ConnectionCapabilitySource;
  pluginSlug: string;
  connectorId: string;
}): string[] {
  if (isCustomConnection(input)) return [];
  const listed = getConnectorManifest(input.pluginSlug, input.connectorId)?.capabilities ?? [];
  return listed.filter((item) => typeof item === 'string' && item.trim().length > 0);
}

export function connectionHasCapability(
  input: { source?: ConnectionCapabilitySource; pluginSlug: string; connectorId: string },
  capability: string,
): boolean {
  return capabilitiesForConnection(input).includes(capability);
}
