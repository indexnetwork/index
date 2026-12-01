import { describe, expect, test } from 'bun:test';

import { filterEnabledTools, isToolEnabled, normalizeDisabledTools, toolNamesOf } from './disabled-tools';

const tools = [
  { name: 'list_events', description: 'List events' },
  { name: 'create_event' },
  { name: 'ping' },
];

describe('toolNamesOf', () => {
  test('returns unique trimmed names and ignores blanks', () => {
    expect(toolNamesOf([{ name: ' ping ' }, { name: 'ping' }, { name: '' }, 'create_event', 1 as never])).toEqual(['ping', 'create_event']);
  });
});

describe('normalizeDisabledTools', () => {
  test('defaults to none disabled', () => {
    expect(normalizeDisabledTools(tools, undefined)).toEqual([]);
    expect(normalizeDisabledTools(tools, null)).toEqual([]);
    expect(normalizeDisabledTools(tools, [])).toEqual([]);
  });

  test('keeps known names only, unique and trimmed', () => {
    expect(normalizeDisabledTools(tools, [' create_event ', 'missing', 'create_event', 'ping', 1])).toEqual(['create_event', 'ping']);
  });
});

describe('isToolEnabled', () => {
  test('is true unless the name is in the disabled list', () => {
    expect(isToolEnabled(undefined, 'ping')).toBe(true);
    expect(isToolEnabled(['ping'], 'ping')).toBe(false);
    expect(isToolEnabled(['ping'], 'create_event')).toBe(true);
  });
});

describe('filterEnabledTools', () => {
  test('drops disabled tools and leaves the rest in order', () => {
    expect(filterEnabledTools(tools, ['create_event']).map((tool) => tool.name)).toEqual(['list_events', 'ping']);
    expect(filterEnabledTools(tools, []).map((tool) => tool.name)).toEqual(['list_events', 'create_event', 'ping']);
  });
});
