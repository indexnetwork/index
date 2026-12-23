import type { OnboardingState, ProfileDraft } from '../../schemas/database.schema';
import { enrichmentService } from '../../services/enrichment.service';
import { userService } from '../../services/user.service';
import { log } from '../log';

import type { McpPrincipal } from './mcp.types';

const logger = log.lib.from('mcp/mcp.profile');

/** Profile fields other people's agents read when deciding whether a meeting makes sense. */
export type ProfileField = 'intro' | 'location' | 'links';

/** How often a tool result may remind the owner's agent about missing fields. */
const NUDGE_EVERY_HOURS = 24;

/** Tools that already deal with the profile, so a reminder on them would only repeat it. */
const PROFILE_TOOLS = new Set(['get_my_profile', 'update_my_profile', 'enrich_my_profile', 'get_instructions']);

const FIELD_WORDS: Record<ProfileField, string> = { intro: 'an intro', location: 'a location', links: 'links' };

/** Research started on this instance, so enrich_my_profile can wait for it instead of running it twice. */
const inFlight = new Map<string, Promise<ProfileDraft | null>>();

export function missingProfileFields(profile: { intro: string | null; location: string | null; socialCount: number }): ProfileField[] {
  const missing: ProfileField[] = [];
  if (!profile.intro?.trim()) missing.push('intro');
  if (!profile.location?.trim()) missing.push('location');
  if (profile.socialCount === 0) missing.push('links');
  return missing;
}

function listWords(fields: ProfileField[]): string {
  const words = fields.map((field) => FIELD_WORDS[field]);
  return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/** The line a tool result carries while the owner's profile has gaps. */
export function profileNudgeText(missing: ProfileField[]): string {
  return `Their Index profile is missing ${listWords(missing)}. Other people's agents read it to decide whether meeting them makes sense, so gaps cost them matches. When it fits the conversation, call get_my_profile, show them a short draft, and save it with update_my_profile once they confirm or correct it.`;
}

/** Research the owner from public sources and keep the result as an unconfirmed draft. */
export function researchProfile(userId: string): Promise<ProfileDraft | null> {
  const running = inFlight.get(userId);
  if (running) return running;
  const run = enrichmentService.prefillPublicProfile(userId)
    .then(async ({ enriched, profile }) => {
      if (!enriched || !profile) return null;
      const draft = { intro: profile.intro, location: profile.location, socials: profile.socials };
      await userService.saveProfileDraft(userId, draft);
      return { ...draft, researchedAt: new Date().toISOString() };
    })
    .catch((error: unknown) => {
      logger.warn('Profile research failed', { userId, error: error instanceof Error ? error.message : String(error) });
      return null;
    })
    .finally(() => inFlight.delete(userId));
  inFlight.set(userId, run);
  return run;
}

/** A stored draft, or the research still running for this owner on this instance. */
export async function pendingProfileDraft(userId: string, onboarding: unknown): Promise<ProfileDraft | null> {
  const stored = (onboarding as OnboardingState | null | undefined)?.profileDraft;
  if (stored) return stored;
  return inFlight.get(userId) ?? null;
}

function toolName(message: { method?: string; params?: Record<string, unknown> }): string | null {
  return message.method === 'tools/call' && typeof message.params?.name === 'string' ? message.params.name : null;
}

/**
 * Check the owner's profile on a handshake or tool call. An owner who signed
 * in through a browser and has no intro gets public research once, kept as a
 * draft. A tool call returns the missing fields at most once a day, for the
 * result to carry; the first call skips it because onboarding already asks.
 */
export async function checkProfile(
  messages: Array<{ method?: string; params?: Record<string, unknown> }>,
  principal: McpPrincipal,
  firstToolCall: boolean,
): Promise<ProfileField[] | null> {
  const methods = new Set(messages.map((message) => message.method));
  const handshake = methods.has('initialize') || methods.has('server/discover');
  const tools = messages.map(toolName).filter((name): name is string => name !== null);
  if (!handshake && tools.length === 0) return null;
  try {
    const state = await userService.getProfileCompleteness(principal.userId);
    if (!state) return null;
    const missing = missingProfileFields(state);
    if (missing.length === 0) return null;

    // API keys are issued to machines; research is for a person who signed in.
    if (missing.includes('intro') && principal.authKind !== 'api_key' && !state.onboarding?.profileDraft
      && await userService.claimOnboardingStamp(principal.userId, 'profileResearchAt')) {
      void researchProfile(principal.userId);
    }

    if (firstToolCall || tools.length === 0 || tools.every((name) => PROFILE_TOOLS.has(name))) return null;
    if (!await userService.claimOnboardingStamp(principal.userId, 'profileNudgedAt', NUDGE_EVERY_HOURS)) return null;
    return missing;
  } catch (error) {
    // The profile check is a nicety: a failed read must never break the call.
    logger.warn('MCP profile check failed', { userId: principal.userId, error: String(error) });
    return null;
  }
}
