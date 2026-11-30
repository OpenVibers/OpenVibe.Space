-- phase: expand
-- An unlisted site (the owner, 2026-11-30: a private preview showed up on the home feed, "so it doesn't show on the
-- feed"). It is served like any other site to anyone with its address; its deploys are never news (the feed, the
-- profile, search: space.deploy.activated stays internal) and its pages are not sent to IndexNow.
--
-- Expand only: an older release ignores the column, and every existing site stays listed (false).

ALTER TABLE space_sites ADD COLUMN unlisted boolean NOT NULL DEFAULT false;
