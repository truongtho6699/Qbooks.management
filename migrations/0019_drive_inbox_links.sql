-- Drive video inbox: a video uploaded with the Google Drive app is attached to one order (packing)
-- or one Media lesson field. The primary key guarantees one Drive file is attached only once.
CREATE TABLE IF NOT EXISTS drive_links (
 file_id TEXT PRIMARY KEY,
 module TEXT NOT NULL CHECK(module IN ('pack','media')),
 ref_id TEXT NOT NULL,
 field TEXT NOT NULL DEFAULT '',
 actor_id TEXT REFERENCES users(id),
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_drive_links_ref ON drive_links(module,ref_id,field);
