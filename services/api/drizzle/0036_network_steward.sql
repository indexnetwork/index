ALTER TABLE "network_join_requests" ADD COLUMN "source" text DEFAULT 'request' NOT NULL;--> statement-breakpoint
ALTER TABLE "network_join_requests" ADD COLUMN "decided_by" text;--> statement-breakpoint
ALTER TABLE "network_join_requests" ADD COLUMN "reason" text;--> statement-breakpoint
ALTER TABLE "network_join_requests" ADD COLUMN "decided_at" timestamp;