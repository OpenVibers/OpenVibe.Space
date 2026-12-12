-- phase: expand
-- Deploys sent in pieces (12-12: PowerChat's 125 MiB preview never reached Space, because Cloudflare in front of
-- openvibe.space refuses a request body over 100 MB on our plan and does not let us raise it). A deploy may begin from
-- its file list ({ path, sha256, size } each): Space answers with the files it does not store yet, they arrive a piece
-- at a time (small ones together, a large one in numbered parts, every request at most 64 MiB), and finishing publishes
-- the deploy exactly as a single upload would (server/domain/uploads.js). The pieces wait on Space's disk, not here.
--
-- Expand only: an older release never reads the table.

CREATE TABLE space_uploads (
    id text COLLATE "C" PRIMARY KEY,
    project_id text COLLATE "C" NOT NULL,
    site_id text COLLATE "C" NOT NULL,
    created_by text COLLATE "C" NOT NULL,
    state text COLLATE "C" NOT NULL DEFAULT 'open',       -- open | finishing | done | cancelled
    files text NOT NULL,                                  -- the validated manifest's files (JSON)
    required text NOT NULL,                               -- [{ sha256, size }] the project did not store when it began
    options text NOT NULL DEFAULT '{}',                   -- { source, activate, preview, notes }
    part_bytes integer NOT NULL,
    deploy_id text COLLATE "C",
    failure text,                                         -- the last finish's refusal (JSON), while it may be retried
    created_at bigint NOT NULL,
    expires_at bigint NOT NULL
);
CREATE INDEX space_uploads_project ON space_uploads (project_id, state);
CREATE INDEX space_uploads_expiry ON space_uploads (expires_at);
