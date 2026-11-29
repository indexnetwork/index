import type { NegotiationTurnAction } from "@/services/negotiations";

/** How long ago, as the live wire shows it: "now", "4m", "2h", "3d", "5w". */
export function ago(at: string | number | Date, now: number = Date.now()): string {
  const seconds = Math.max(0, Math.floor((now - new Date(at).getTime()) / 1000));
  if (!Number.isFinite(seconds) || seconds < 60) return "now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  return `${Math.floor(days / 7)}w`;
}

/** Pleasantries say nothing about the deal, so the wire skips them. */
const PLEASANTRY = /^(thank you|thanks|hi|hello|hey|great|glad|appreciate|happy to hear)\b/i;

/** What a turn is about, in one whole sentence: the first that isn't a pleasantry. */
export function gist(message: string): string {
  const text = message.trim().replace(/\s+/g, " ");
  const sentences = text.split(/(?<=[.!?])\s+(?=[A-Z0-9"'“])/).filter(Boolean);
  return sentences.find((sentence) => !PLEASANTRY.test(sentence)) ?? sentences[0] ?? text;
}

const THEIR_VERB: Record<NegotiationTurnAction, string> = { propose: "wrote", counter: "replied", accept: "agreed", decline: "passed" };
const OWN_VERB: Record<NegotiationTurnAction, string> = { propose: "wrote to", counter: "replied to", accept: "agreed with", decline: "passed on" };

/**
 * Who did what, around their first name: "Zach's agent replied" or
 * "your agent replied to Zach's agent". `before` and `after` wrap the name.
 */
export function moveWords(action: NegotiationTurnAction, own: boolean): { before: string; after: string } {
  return own
    ? { before: `your agent ${OWN_VERB[action]} `, after: "'s agent" }
    : { before: "", after: `'s agent ${THEIR_VERB[action]}` };
}
