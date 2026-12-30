// The pixel_user_agents table (migrations/0002_pixel_user_agents.sql): a count of the user agents
// that loaded each pixel path, kept to spot mail services' image proxies, which Umami may take for
// bots. Only what Umami was handed is counted, so a calling site's own rewrites show as such.
// Best effort: delivery never waits on it.
import type { RelayMessage } from './types'

// Anyone can load a pixel with any user agent, so the table and its strings are bounded.
export const PIXEL_USER_AGENTS_ROWS_MAX = 1000
export const PIXEL_USER_AGENT_CHARACTERS_MAX = 256

// A new row only while the table is under its cap; a known row always counts its hit.
const UPSERT = `INSERT INTO pixel_user_agents (pixel_id, path, user_agent, hits)
  SELECT ?1, ?2, ?3, 1
  WHERE (SELECT COUNT(*) FROM pixel_user_agents) < ${String(PIXEL_USER_AGENTS_ROWS_MAX)}
    OR EXISTS (SELECT 1 FROM pixel_user_agents
      WHERE pixel_id = ?1 AND path = ?2 AND user_agent = ?3)
  ON CONFLICT (pixel_id, path, user_agent) DO UPDATE SET hits = hits + 1`

export async function countPixelUserAgents(
  db: D1Database,
  messages: readonly RelayMessage[]
): Promise<void> {
  const rows = messages.flatMap(({ payload }) => {
    const { pixel, url, userAgent } = payload
    if (typeof pixel !== 'string' || typeof userAgent !== 'string') return []
    return [
      [
        pixel,
        pathOf(url).slice(0, PIXEL_USER_AGENT_CHARACTERS_MAX),
        userAgent.slice(0, PIXEL_USER_AGENT_CHARACTERS_MAX)
      ]
    ]
  })
  if (rows.length === 0) return
  const statement = db.prepare(UPSERT)
  await db.batch(rows.map((row) => statement.bind(...row)))
}

// Umami takes a full URL or a bare path; anything unreadable still gets a row of its own.
function pathOf(url: unknown): string {
  if (typeof url !== 'string') return ''
  try {
    return new URL(url, 'http://relative.invalid').pathname
  } catch {
    return url
  }
}
