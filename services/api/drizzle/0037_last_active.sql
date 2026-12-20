ALTER TABLE "users" ADD COLUMN "last_active_at" timestamp with time zone DEFAULT now();--> statement-breakpoint
CREATE INDEX "users_last_active_at_idx" ON "users" USING btree ("last_active_at");--> statement-breakpoint
-- Backfill: each member's own last activity, from what was already recorded:
-- the account's creation (so a new member starts active), sessions, their
-- yes/no/report decisions, messages they wrote, their external agents' MCP
-- calls, and email clicks more than two minutes after delivery (sooner is a
-- link scanner). Email opens never count. Unverified accounts are never quiet,
-- whatever this holds.
UPDATE "users" u SET "last_active_at" = a.at
FROM (
  SELECT id, greatest("users".created_at::timestamptz, s.at, e.at, m.at, c.at, k.at) AS at
  FROM "users"
  LEFT JOIN (SELECT user_id, max(greatest(created_at, updated_at))::timestamptz AS at FROM "sessions" GROUP BY 1) s ON s.user_id = "users".id
  LEFT JOIN (SELECT actor_user_id AS user_id, max("at")::timestamptz AS at FROM "opportunity_events"
             WHERE type IN ('committed', 'declined', 'report') AND actor_user_id IS NOT NULL GROUP BY 1) e ON e.user_id = "users".id
  LEFT JOIN (SELECT sender_id AS user_id, max(created_at)::timestamptz AS at FROM "messages" WHERE role = 'user' GROUP BY 1) m ON m.user_id = "users".id
  LEFT JOIN (SELECT user_id, max(created_at)::timestamptz AS at FROM "mcp_tool_calls" GROUP BY 1) c ON c.user_id = "users".id
  LEFT JOIN (
    SELECT clicked.user_id, max(clicked.occurred_at)::timestamptz AS at
    FROM "email_events" clicked
    JOIN (SELECT email_id, min(occurred_at) AS at FROM "email_events" WHERE type = 'delivered' GROUP BY 1) delivered
      ON delivered.email_id = clicked.email_id
    WHERE clicked.type = 'clicked' AND clicked.user_id IS NOT NULL
      AND clicked.occurred_at > delivered.at + interval '2 minutes'
    GROUP BY 1
  ) k ON k.user_id = "users".id
) a
WHERE a.id = u.id;
