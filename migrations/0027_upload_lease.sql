-- phase: expand
-- Who publishes an upload sent in pieces, and until when (server/domain/uploads.js). A finish claims the row with a
-- lease (its process's owner id and an expiry it renews while it publishes); "finishing" with a lapsed lease is a publish
-- a restart cut short, which any process may read as interrupted and take over. The decision lives here, not in one
-- process's memory, so a second process never mistakes another's live publish for an interrupted one.
--
-- Expand only: an older release ignores both columns. A row it claimed carries no lease, so a newer release reads it as
-- interrupted: that can only happen while both run, at a release's cutover.

ALTER TABLE space_uploads ADD COLUMN lease_owner text COLLATE "C";
ALTER TABLE space_uploads ADD COLUMN lease_until bigint;
