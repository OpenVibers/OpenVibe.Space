-- phase: expand
CREATE INDEX IF NOT EXISTS idx_space_apps_public_owner_feed
    ON space_apps (owner_subject, published_at DESC, id DESC)
    WHERE status = 'active' AND site_id IS NOT NULL AND visibility = 'public';
