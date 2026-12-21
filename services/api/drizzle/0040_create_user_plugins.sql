CREATE TABLE "user_plugin_connections" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"user_plugin_id" text NOT NULL,
	"connector_id" text NOT NULL,
	"provider_account_id" text NOT NULL,
	"account_email" text,
	"credentials" text,
	"scopes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_plugins" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"plugin_slug" text NOT NULL,
	"source" text DEFAULT 'catalog' NOT NULL,
	"custom_manifest" jsonb,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"added_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "user_plugins_source_check" CHECK ("source" in ('catalog', 'custom'))
);
--> statement-breakpoint
ALTER TABLE "user_plugin_connections" ADD CONSTRAINT "user_plugin_connections_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_plugin_connections" ADD CONSTRAINT "user_plugin_connections_user_plugin_id_user_plugins_id_fk" FOREIGN KEY ("user_plugin_id") REFERENCES "public"."user_plugins"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_plugins" ADD CONSTRAINT "user_plugins_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "user_plugin_connections_user_id_idx" ON "user_plugin_connections" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "user_plugin_connections_user_plugin_id_idx" ON "user_plugin_connections" USING btree ("user_plugin_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uniq_user_plugin_connections_account" ON "user_plugin_connections" USING btree ("user_id","connector_id","provider_account_id");--> statement-breakpoint
CREATE INDEX "user_plugins_user_id_idx" ON "user_plugins" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uniq_user_plugins_user_slug" ON "user_plugins" USING btree ("user_id","plugin_slug");