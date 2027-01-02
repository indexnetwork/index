CREATE TABLE "personal_agent_decisions" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"opportunity_id" text NOT NULL,
	"intent_id" text,
	"choice" text NOT NULL,
	"decided_by" text NOT NULL,
	"reason" text NOT NULL,
	"seen" jsonb,
	"submitted" boolean,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "personal_agent_memory" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"fact" text NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"done_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "personal_agent_decisions" ADD CONSTRAINT "personal_agent_decisions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "personal_agent_decisions" ADD CONSTRAINT "personal_agent_decisions_opportunity_id_opportunities_id_fk" FOREIGN KEY ("opportunity_id") REFERENCES "public"."opportunities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "personal_agent_memory" ADD CONSTRAINT "personal_agent_memory_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "personal_agent_decisions_user_created_idx" ON "personal_agent_decisions" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "personal_agent_memory_user_idx" ON "personal_agent_memory" USING btree ("user_id");--> statement-breakpoint
-- Agents negotiate without a deadline now: only the people's window, once both agents agree, runs out.
UPDATE "opportunities" SET "expires_at" = NULL WHERE "status" = 'negotiating' AND "expires_at" IS NOT NULL;
