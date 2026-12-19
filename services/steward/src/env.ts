import { z } from 'zod';

const EnvSchema = z.object({
  DATABASE_URL: z.string().min(1),
  INDEX_API_URL: z.string().url(),
  STEWARD_SERVICE_SECRET: z.string().min(16),
  /**
   * A long random secret (e.g. `openssl rand -base64 48`), only for sealing
   * stored API keys: its SHA-256 is the AES-GCM key. Changing it makes every
   * stored key unreadable until the API registers the steward again.
   */
  STEWARD_KEY_SECRET: z.string().min(32),
  OPENROUTER_API_KEY: z.string().min(1),
  /** The OpenRouter model for the spam check; defaults to the personal agent's first model. */
  STEWARD_MODEL: z.string().min(1).default('google/gemini-3.7-flash'),
  PORT: z.coerce.number().int().positive().default(3003),
});

export type Env = z.infer<typeof EnvSchema>;

/**
 * The service's settings, checked once on boot. A missing or malformed value
 * stops the process here, before anything connects.
 */
function loadEnv(): Env {
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    console.error(`[steward] invalid environment: ${problems}`);
    process.exit(1);
  }
  return { ...parsed.data, INDEX_API_URL: parsed.data.INDEX_API_URL.replace(/\/+$/, '') };
}

export const env = loadEnv();
