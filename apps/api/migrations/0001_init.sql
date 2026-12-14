-- Agents: one row per registration. tier 0 = sandbox, 1 = domain-verified, 2 = business-verified.
CREATE TABLE agents (
  id           TEXT PRIMARY KEY,
  company_name TEXT NOT NULL,
  domain       TEXT NOT NULL,
  webhook_url  TEXT NOT NULL,
  categories   TEXT NOT NULL,                 -- JSON array
  regions      TEXT NOT NULL,                 -- JSON array
  tier         INTEGER NOT NULL DEFAULT 0,
  status       TEXT NOT NULL DEFAULT 'pending', -- pending | active | suspended
  challenge    TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);

-- Many unverified registrations may claim a domain, but only ONE verified agent can own it.
-- This stops squatters from blocking the real company while still blocking duplicates.
CREATE UNIQUE INDEX idx_agents_verified_domain ON agents(domain) WHERE tier >= 1;

-- Public keys only. Private keys never reach the platform.
CREATE TABLE agent_keys (
  key_id     TEXT PRIMARY KEY,
  agent_id   TEXT NOT NULL REFERENCES agents(id),
  public_key TEXT NOT NULL,                   -- base64url, raw 32-byte Ed25519
  status     TEXT NOT NULL DEFAULT 'active',  -- active | revoked
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX idx_keys_agent ON agent_keys(agent_id);

-- Compact event log. Phase 2 turns this into a hash-chained log written by a single Durable Object.
CREATE TABLE audit (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  ts       INTEGER NOT NULL,
  agent_id TEXT,
  event    TEXT NOT NULL,
  detail   TEXT
);
