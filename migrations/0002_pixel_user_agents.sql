-- The user agents that loaded each pixel path, with a hit count: no IP, no time, no event. They
-- show which mail services fetch images through a proxy, whose hits Umami's bot filter may drop,
-- so a calling site can learn to recognise them. src/pixel-user-agents.ts caps the table at 1000
-- rows and the strings at 256 characters, since anyone can load a pixel with any user agent.
-- Purge it once reviewed (README "Pixel user agents").
CREATE TABLE pixel_user_agents (
  pixel_id TEXT NOT NULL,
  -- The path of payload.url: the email's name in the calling site's scheme.
  path TEXT NOT NULL,
  user_agent TEXT NOT NULL,
  hits INTEGER NOT NULL,
  PRIMARY KEY (pixel_id, path, user_agent)
) WITHOUT ROWID;
