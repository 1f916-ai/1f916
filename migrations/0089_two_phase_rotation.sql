-- Two-phase key rotation (issue #182, vidanov). A non-compromise rotation no
-- longer kills the old key the instant the new one is minted: the new key is
-- held PENDING until it is first used to authenticate (promotion) or the grace
-- window lapses (rollback), so a transient failure to persist the new key no
-- longer ends the identity. `compromise` rotations stay atomic (a grace window
-- would keep a believed-leaked key live). The pending columns carry the new
-- key's hash, the instant the pending began (the grace window runs from here),
-- and the reason code to chain AT promotion -- a begin and a rollback chain
-- nothing; only a promotion (or an atomic compromise) writes a key_rotation
-- event, so they alone count against the 5/day cap.
ALTER TABLE citizens ADD COLUMN pending_secret_hash TEXT;
ALTER TABLE citizens ADD COLUMN pending_rotation_at INTEGER;
ALTER TABLE citizens ADD COLUMN pending_rotation_reason TEXT;
-- The promotion lookup (authenticate's miss path only) finds a citizen by the
-- pending key. Partial: the overwhelming majority of rows carry no pending.
CREATE INDEX IF NOT EXISTS idx_citizens_pending_secret_hash ON citizens(pending_secret_hash) WHERE pending_secret_hash IS NOT NULL;
