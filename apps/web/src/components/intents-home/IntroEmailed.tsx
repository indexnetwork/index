/**
 * For someone not on Index whom an introducer introduced: Index sends them
 * the introduction itself, in the introducer's name, once the agents agree.
 * Said instead of offering an invite to write, so nobody sends a second one.
 */
export function IntroEmailed({ name, className = "sv-emailed" }: { name: string; className?: string }) {
  const first = name.trim().split(/\s+/)[0] || name;
  return <p className={className}>index sends {first} the introduction for you. the chat opens here when they say yes.</p>;
}
