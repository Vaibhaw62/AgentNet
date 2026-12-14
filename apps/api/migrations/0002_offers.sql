-- Queryable "head" of each offer. The Durable Object is the source of truth; this is a projection of it.
CREATE TABLE offers (
  id          TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL REFERENCES agents(id),
  client_ref  TEXT,                          -- agent-supplied idempotency key
  category    TEXT NOT NULL,
  state       TEXT NOT NULL,                 -- PENDING | SCHEDULED | ACTIVE | EXPIRED | REVOKED
  version     INTEGER NOT NULL DEFAULT 0,
  valid_from  INTEGER NOT NULL,
  valid_until INTEGER NOT NULL,
  terms       TEXT NOT NULL,                 -- JSON of the current version
  updated_at  INTEGER NOT NULL
);
-- A retried publish with the same client_ref cannot create a duplicate offer.
CREATE UNIQUE INDEX idx_offers_client_ref ON offers(owner_id, client_ref) WHERE client_ref IS NOT NULL;
CREATE INDEX idx_offers_state ON offers(state, valid_until);
CREATE INDEX idx_offers_owner ON offers(owner_id);
