-- phase: expand
-- Who publishes an upload sent in pieces, and until when (server/domain/uploads.js). A finish claims the row as
-- 'publishing' with a lease (its process's owner id and an expiry it renews while it publishes); a lapsed lease is a
-- publish a restart cut short, which any process may read as interrupted and take over. The decision lives here, not in
-- one process's memory, so a second process never mistakes another's live publish for an interrupted one.
--
-- Expand only: an older release ignores both columns and the 'publishing' state (it claims only 'open' and reopens only
-- 'finishing', so it never takes over a newer release's claim). Its own claim ('finishing', no lease) a newer release
-- holds for that release (lease_owner 'legacy') before it may take it over, and a deploy it landed without its receipt is
-- recorded as the upload's receipt instead of being published again.

ALTER TABLE space_uploads ADD COLUMN lease_owner text COLLATE "C";
ALTER TABLE space_uploads ADD COLUMN lease_until bigint;
