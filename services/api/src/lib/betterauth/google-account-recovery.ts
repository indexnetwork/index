/** Called only by Better Auth after Google has authenticated the OAuth response. */
export async function recoverUnclaimedGoogleAccount(
  profile: { email?: string; email_verified?: boolean; sub?: string },
  options: {
    production: boolean;
    reviewerEmail?: string;
    verifyUnclaimedEmail?: (email: string) => Promise<void>;
  },
): Promise<void> {
  const email = profile.email?.trim().toLowerCase();
  // Password registration is disabled for these addresses in production.
  // Keep the upstream linking guard for environments/accounts that allow it.
  if (!options.production || !email || !profile.sub || profile.email_verified !== true) return;
  if (email === options.reviewerEmail) return;
  await options.verifyUnclaimedEmail?.(email);
}
