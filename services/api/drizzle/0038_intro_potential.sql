-- IF NOT EXISTS: this column was added by hand to the shared dev database
-- while the feature was being built, before the migration had its number.
ALTER TABLE "intents" ADD COLUMN IF NOT EXISTS "intro_potential" integer;
