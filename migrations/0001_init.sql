-- Stores only public post references and AniList user display info (no IPs, emails, or tokens)
CREATE TABLE IF NOT EXISTS dislikes (
  target_id INTEGER NOT NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('activity', 'reply', 'review')),
  user_id INTEGER NOT NULL,
  username TEXT NOT NULL,
  avatar_url TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (target_id, target_type, user_id)
);

-- Index for batched target lookups
CREATE INDEX IF NOT EXISTS idx_dislikes_target ON dislikes (target_type, target_id);

-- Index for DELETE /api/me user data removal
CREATE INDEX IF NOT EXISTS idx_dislikes_user ON dislikes (user_id);
