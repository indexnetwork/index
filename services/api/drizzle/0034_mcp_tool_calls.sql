CREATE TABLE "mcp_tool_calls" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"auth_kind" text NOT NULL,
	"credential_id" text,
	"tool" text NOT NULL,
	"ok" boolean NOT NULL,
	"error_code" text,
	"duration_ms" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "mcp_tool_calls_created_at_idx" ON "mcp_tool_calls" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "mcp_tool_calls_tool_created_at_idx" ON "mcp_tool_calls" USING btree ("tool","created_at");--> statement-breakpoint
CREATE INDEX "mcp_tool_calls_user_created_at_idx" ON "mcp_tool_calls" USING btree ("user_id","created_at");