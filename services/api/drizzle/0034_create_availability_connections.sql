CREATE TABLE "availability_connections" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"provider" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"consent_scope" text NOT NULL,
	"consent_granted_at" timestamp,
	"endpoint_url" text NOT NULL,
	"auth_header" text,
	"auth_token" text,
	"last_error" text,
	"last_tested_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "availability_connections" ADD CONSTRAINT "availability_connections_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "availability_connections_user_id_idx" ON "availability_connections" USING btree ("user_id");
