import { isDevPluginSlug, isPluginSlug, listEnabledPluginManifests, parseEnabledPlugins, type PluginManifest, type PluginSlug } from '@indexnetwork/protocol';

import { googleCalendarConfigured } from '../availability/google-oauth';

export type PluginUnavailableReason = 'oauth_unavailable';

export type CatalogPlugin = PluginManifest & {
  connectable: boolean;
  reason?: PluginUnavailableReason;
};

/** Production or a hosted deployment (Railway may not set NODE_ENV). */
export function isProductionLike(): boolean {
  return process.env.NODE_ENV === 'production'
    || Boolean(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_ENVIRONMENT_NAME);
}

export function enabledCatalogSlugs(): PluginSlug[] {
  return listEnabledPluginManifests(process.env.ENABLED_PLUGINS, undefined, { production: isProductionLike() })
    .map((plugin) => plugin.slug);
}

export function isCatalogPluginEnabled(slug: string): slug is PluginSlug {
  return isPluginSlug(slug) && enabledCatalogSlugs().includes(slug);
}

export function isDevTestVisible(): boolean {
  return isCatalogPluginEnabled('dev-test-calendar');
}

/**
 * A plugin is connectable only when its OAuth (or dev) flow is implemented
 * and available in this environment. Calendly and Cal.com stay unavailable
 * until those flows ship. Google Calendar requires configured credentials.
 * Dev Test Calendar is connectable in development, and in production only
 * when explicitly listed in ENABLED_PLUGINS.
 */
export function isPluginConnectable(slug: string): boolean {
  if (slug === 'google-calendar') return googleCalendarConfigured();
  if (slug === 'dev-test-calendar') return isDevTestVisible();
  return false;
}

export function pluginConnectability(slug: string): Pick<CatalogPlugin, 'connectable' | 'reason'> {
  if (isPluginConnectable(slug)) return { connectable: true };
  return { connectable: false, reason: 'oauth_unavailable' };
}

export function catalogPlugins(query?: string, opts?: { capabilities?: string[]; match?: 'any' | 'all' }): CatalogPlugin[] {
  return listEnabledPluginManifests(process.env.ENABLED_PLUGINS, query, {
    production: isProductionLike(),
    capabilities: opts?.capabilities,
    match: opts?.match,
  }).map((plugin) => ({
    ...plugin,
    ...pluginConnectability(plugin.slug),
  }));
}

export { isDevPluginSlug, parseEnabledPlugins };
