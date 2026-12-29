/** As much of someone you can pick as it takes to spot the same person twice. */
interface Named {
  kind: 'member' | 'contact';
  name: string;
  line: string | null;
}

/**
 * The same person once. One person is often several records: a contact per
 * email address, a contact whose address isn't the one they joined with, an
 * account they opened and never filled in. Records with the same full name
 * become the best one: an account over a contact, then one with something
 * said about them, then the first.
 *
 * Accounts that both say something all stay, since each is someone's real
 * profile. So do one-word names: two contacts called "Sam" are likely two people.
 */
export function onePerName<T extends Named>(people: T[]): T[] {
  const groups = new Map<string, T[]>();
  for (const person of people) {
    const key = person.name.trim().replace(/\s+/g, ' ').toLowerCase();
    groups.set(key, [...(groups.get(key) ?? []), person]);
  }
  const kept = new Set<T>();
  for (const [name, same] of groups) {
    if (!name.includes(' ')) {
      same.forEach((person) => kept.add(person));
      continue;
    }
    const members = same.filter((person) => person.kind === 'member');
    const filledIn = members.filter((person) => person.line);
    if (filledIn.length) filledIn.forEach((person) => kept.add(person));
    else kept.add(members[0] ?? same.find((person) => person.line) ?? same[0]!);
  }
  return people.filter((person) => kept.has(person));
}
