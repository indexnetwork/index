import { describe, expect, test } from 'bun:test';

import { activeCutoff, dormantDays, isPersonClick, isQuiet, SCANNER_CLICK_MS } from './dormancy.policy';

const now = new Date('2026-12-20T12:00:00Z');
const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);

describe('dormancy', () => {
  test('defaults to 30 days and reads DORMANT_DAYS', () => {
    expect(dormantDays({})).toBe(30);
    expect(dormantDays({ DORMANT_DAYS: '45' })).toBe(45);
    expect(dormantDays({ DORMANT_DAYS: 'nope' })).toBe(30);
    expect(dormantDays({ DORMANT_DAYS: '0' })).toBe(30);
  });

  test('the cutoff is that many days before now', () => {
    expect(activeCutoff(now, 30).toISOString()).toBe('2026-11-20T12:00:00.000Z');
  });

  test('a verified member is quiet once their last activity is at or past the cutoff', () => {
    expect(isQuiet({ verified: true, lastActiveAt: daysAgo(29) }, now, 30)).toBe(false);
    expect(isQuiet({ verified: true, lastActiveAt: daysAgo(30) }, now, 30)).toBe(true);
    expect(isQuiet({ verified: true, lastActiveAt: daysAgo(90) }, now, 30)).toBe(true);
  });

  test('a verified member with no recorded activity is quiet', () => {
    expect(isQuiet({ verified: true, lastActiveAt: null }, now, 30)).toBe(true);
  });

  test('an unverified account is never quiet', () => {
    expect(isQuiet({ verified: false, lastActiveAt: null }, now, 30)).toBe(false);
    expect(isQuiet({ verified: false, lastActiveAt: daysAgo(400) }, now, 30)).toBe(false);
  });

  test('a click within two minutes of delivery is a scanner, not the person', () => {
    const delivered = new Date('2026-12-20T08:00:00Z');
    expect(isPersonClick(delivered, new Date(delivered.getTime() + 5_000))).toBe(false);
    expect(isPersonClick(delivered, new Date(delivered.getTime() + SCANNER_CLICK_MS))).toBe(false);
    expect(isPersonClick(delivered, new Date(delivered.getTime() + SCANNER_CLICK_MS + 1))).toBe(true);
    expect(isPersonClick(delivered, new Date(delivered.getTime() + 3_600_000))).toBe(true);
  });

  test('a click with no recorded delivery is not counted', () => {
    expect(isPersonClick(null, now)).toBe(false);
  });
});
