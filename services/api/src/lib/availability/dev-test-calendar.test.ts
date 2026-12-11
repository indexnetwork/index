import { describe, expect, test } from 'bun:test';

import { queryDevTestFreeBusy, zonedLocalToUtc } from './dev-test-calendar';

describe('dev test calendar adapter', () => {
  test('returns deterministic weekday busy blocks and stores nothing', () => {
    // Tuesday Dec 1, 2026 in America/Chicago.
    const start = zonedLocalToUtc(2026, 12, 1, 0, 0, 'America/Chicago');
    const end = zonedLocalToUtc(2026, 12, 2, 0, 0, 'America/Chicago');
    const first = queryDevTestFreeBusy({ start: start.toISOString(), end: end.toISOString() });
    const again = queryDevTestFreeBusy({ start: start.toISOString(), end: end.toISOString() });
    expect(first.timeZone).toBe('America/Chicago');
    expect(first.busy).toEqual([
      {
        start: zonedLocalToUtc(2026, 12, 1, 12, 0, 'America/Chicago').toISOString(),
        end: zonedLocalToUtc(2026, 12, 1, 13, 0, 'America/Chicago').toISOString(),
      },
      {
        start: zonedLocalToUtc(2026, 12, 1, 16, 0, 'America/Chicago').toISOString(),
        end: zonedLocalToUtc(2026, 12, 1, 17, 0, 'America/Chicago').toISOString(),
      },
    ]);
    expect(again).toEqual(first);
  });

  test('skips weekends and clips to the window', () => {
    const start = zonedLocalToUtc(2026, 12, 5, 0, 0, 'America/Chicago'); // Saturday
    const end = zonedLocalToUtc(2026, 12, 7, 12, 30, 'America/Chicago'); // Monday 12:30
    const { busy } = queryDevTestFreeBusy({ start: start.toISOString(), end: end.toISOString() });
    expect(busy).toEqual([
      {
        start: zonedLocalToUtc(2026, 12, 7, 12, 0, 'America/Chicago').toISOString(),
        end: zonedLocalToUtc(2026, 12, 7, 12, 30, 'America/Chicago').toISOString(),
      },
    ]);
  });
});
