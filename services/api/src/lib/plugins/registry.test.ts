import { describe, expect, test } from 'bun:test';

import { catalogPlugins } from './registry';

describe('catalogPlugins capability filter', () => {
  test('matches ANY capability by default and ALL when requested', () => {
    expect(catalogPlugins(undefined, { capabilities: ['availability'] }).map((plugin) => plugin.slug)).toEqual([
      'google-calendar',
      'calendly',
      'cal-com',
      'dev-test-calendar',
    ]);
    expect(catalogPlugins(undefined, { capabilities: ['booking_link'] }).map((plugin) => plugin.slug)).toEqual([
      'calendly',
      'cal-com',
    ]);
    expect(catalogPlugins(undefined, { capabilities: ['availability', 'booking_link'] }).map((plugin) => plugin.slug)).toEqual([
      'google-calendar',
      'calendly',
      'cal-com',
      'dev-test-calendar',
    ]);
    expect(catalogPlugins(undefined, { capabilities: ['availability', 'booking_link'], match: 'all' }).map((plugin) => plugin.slug)).toEqual([
      'calendly',
      'cal-com',
    ]);
  });
});
