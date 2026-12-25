-- Freeze each open opportunity's existing expiry at migration time. Never
-- restart a clock, replace an explicit deadline, or invent one for paused rounds.
-- The migration runner wraps this in a transaction; block concurrent opportunity
-- writes until the backfill has finished.
LOCK TABLE opportunities IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
WITH deadlines AS (
  SELECT o.id,
    CASE WHEN o.status = 'negotiating' THEN (
      SELECT min(greatest(n.created_at, n.updated_at,
        (SELECT max(t.created_at) FROM negotiation_turns t WHERE t.negotiation_id = n.id)) + interval '96 hours')
      FROM negotiations n
      WHERE n.opportunity_id = o.id AND n.settled_at IS NULL AND n.awaiting_user_id IS NOT NULL
    ) WHEN o.status = 'pending' THEN (
      SELECT min(e.at) + interval '3 days' FROM opportunity_events e
      WHERE e.opportunity_id = o.id AND e.type = 'agreed'
    ) END AS deadline
  FROM opportunities o
  WHERE o.expires_at IS NULL AND o.status IN ('negotiating', 'pending')
)
UPDATE opportunities o
SET expires_at = d.deadline
FROM deadlines d
WHERE o.id = d.id AND o.expires_at IS NULL AND d.deadline IS NOT NULL;
