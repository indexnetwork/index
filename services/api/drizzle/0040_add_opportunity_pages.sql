CREATE TABLE "opportunity_pages" (
	"opportunity_id" text PRIMARY KEY NOT NULL,
	"content" jsonb NOT NULL,
	"source_key" text NOT NULL,
	"share_code" text NOT NULL,
	"consents" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"hidden" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"generated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "opportunity_pages" ADD CONSTRAINT "opportunity_pages_opportunity_id_opportunities_id_fk" FOREIGN KEY ("opportunity_id") REFERENCES "public"."opportunities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "opportunity_pages_share_code_idx" ON "opportunity_pages" USING btree ("share_code");