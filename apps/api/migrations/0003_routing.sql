-- Interest profiles (vectors stored as int8, base64: 384 bytes each, so 10,000 agents is about 5 MB)
ALTER TABLE agents ADD COLUMN manifesto TEXT NOT NULL DEFAULT '';
ALTER TABLE agents ADD COLUMN vec_local TEXT;  -- always present: free local embedding
ALTER TABLE agents ADD COLUMN vec_gpu TEXT;    -- present when Workers AI was available

-- Who an offer was routed to, and where each recipient stands.
CREATE TABLE offer_routes (
  id            TEXT PRIMARY KEY,
  offer_id      TEXT NOT NULL,
  recipient_id  TEXT NOT NULL,
  score         REAL NOT NULL,
  status        TEXT NOT NULL,   -- PROPOSED | ALIGNED | COUNTERED | DECLINED | SUSPENDED | CLOSED
  acked_version INTEGER NOT NULL DEFAULT 0,
  counter       TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (offer_id, recipient_id)
);
CREATE INDEX idx_routes_recipient ON offer_routes(recipient_id);

-- One row per message the platform must deliver (proposal, change, expiry, revoke).
CREATE TABLE deliveries (
  id           TEXT PRIMARY KEY,
  route_id     TEXT NOT NULL,
  offer_id     TEXT NOT NULL,
  recipient_id TEXT NOT NULL,
  kind         TEXT NOT NULL,    -- PROPOSAL | CHANGE | EXPIRY | REVOKE
  version      INTEGER NOT NULL,
  status       TEXT NOT NULL,    -- PENDING | SENT | ACKED | FAILED | SUPERSEDED
  attempts     INTEGER NOT NULL DEFAULT 0,
  next_at      INTEGER NOT NULL,
  ack_deadline INTEGER,
  last_error   TEXT,
  created_at   INTEGER NOT NULL
);
CREATE INDEX idx_deliveries_due ON deliveries(status, next_at);
CREATE INDEX idx_deliveries_route ON deliveries(route_id, status);

-- Signed receipts: the recipient's own request signature is kept as proof of acknowledgement.
CREATE TABLE acks (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  delivery_id TEXT,
  route_id    TEXT NOT NULL,
  agent_id    TEXT NOT NULL,
  type        TEXT NOT NULL,
  version     INTEGER NOT NULL,
  digest      TEXT NOT NULL,
  signature   TEXT NOT NULL,
  ts          INTEGER NOT NULL
);
