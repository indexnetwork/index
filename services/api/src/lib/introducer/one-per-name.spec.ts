import { describe, expect, it } from 'bun:test';

import { onePerName } from './one-per-name';

const person = (id: string, kind: 'member' | 'contact', name: string, line: string | null) => ({ id, kind, name, line });
const ids = (people: ReturnType<typeof person>[]) => onePerName(people).map((p) => p.id);

describe('onePerName', () => {
  it('keeps the filled-in account over an empty one and contacts with the same name', () => {
    expect(ids([
      person('m1', 'member', 'Nora Vale', null),
      person('m2', 'member', 'Nora Vale', 'Seed investor'),
      person('c1', 'contact', 'nora  vale', 'Partner'),
      person('c2', 'contact', 'Nora Vale', null),
    ])).toEqual(['m2']);
  });

  it('keeps every account that says something', () => {
    expect(ids([person('m1', 'member', 'Nora Vale', 'Investor'), person('m2', 'member', 'Nora Vale', 'Potter')])).toEqual(['m1', 'm2']);
  });

  it('keeps one contact when nobody by that name has an account, the one with something known', () => {
    expect(ids([person('c1', 'contact', 'Nora Vale', null), person('c2', 'contact', 'Nora Vale', 'Partner')])).toEqual(['c2']);
  });

  it('leaves one-word names and different names alone, in order', () => {
    expect(ids([person('m1', 'member', 'Nora Vale', null), person('c1', 'contact', 'Sam', null), person('c2', 'contact', 'Sam', 'Chef')])).toEqual(['m1', 'c1', 'c2']);
  });
});
