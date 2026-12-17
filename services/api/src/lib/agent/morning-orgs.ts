/**
 * Orgs the morning brief names beside a person in its subject, read from
 * MORNING_ORGS so no org list lives in this public repo:
 * `[{ "label": "Acme", "match": "acme\\.com|\\bAcme\\b" }]`, matched
 * case-insensitively against a member's email and intro.
 */
interface OrgRule { label: string; match: RegExp }

const rules: OrgRule[] = (() => {
  try {
    const parsed = JSON.parse(process.env.MORNING_ORGS ?? '[]') as { label?: unknown; match?: unknown }[];
    return parsed.flatMap((rule) => (typeof rule.label === 'string' && typeof rule.match === 'string'
      ? [{ label: rule.label, match: new RegExp(rule.match, 'i') }]
      : []));
  } catch {
    return [];
  }
})();

/** The first configured org whose pattern matches, or null. */
export const orgOf = (about: string): string | null => rules.find((rule) => rule.match.test(about))?.label ?? null;
