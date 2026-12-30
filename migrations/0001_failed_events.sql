-- Events Umami refused ('rejected') or that never got through ('retries_exhausted'), kept to be
-- replayed by hand. Each row holds the visitor's IP and user agent (personal data): delete it once
-- replayed. The replay CLI is not built yet.
CREATE TABLE failed_events (
  -- The queue message id: delivery is at-least-once, so a second copy is ignored on insert.
  id TEXT PRIMARY KEY,
  website_id TEXT NOT NULL,
  -- JSON {type, payload}, ready to POST again to /api/send or inside an /api/batch array.
  event TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('rejected', 'retries_exhausted')),
  -- For 'rejected': Umami's response for that item, as JSON.
  detail TEXT,
  attempts INTEGER NOT NULL,
  -- Unix seconds: payload.timestamp, when the relay received the event.
  received_at INTEGER NOT NULL,
  failed_at INTEGER NOT NULL,
  replayed_at INTEGER
);

CREATE INDEX failed_events_pending ON failed_events (replayed_at, website_id);
