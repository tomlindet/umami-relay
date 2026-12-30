// The counting SQL runs against a real SQLite (node:sqlite, the engine D1 is built on) with the
// migration applied, through a stand-in for the few D1 calls the module makes: the cap and the
// upsert are SQL, which a hand-made fake could not check.
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'

import MIGRATION from '../migrations/0002_pixel_user_agents.sql?raw'

import {
  countPixelUserAgents,
  PIXEL_USER_AGENT_CHARACTERS_MAX,
  PIXEL_USER_AGENTS_ROWS_MAX
} from '../src/pixel-user-agents'
import type { RelayMessage } from '../src/types'
import { OTHER_WEBSITE, WEBSITE } from './fakes'

function sqliteD1() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(MIGRATION)
  const db = {
    prepare: (query: string) => ({
      bind: (...values: string[]) => ({ query, values })
    }),
    batch: async (statements: { query: string; values: string[] }[]) => {
      sqlite.exec('BEGIN')
      for (const { query, values } of statements) sqlite.prepare(query).run(...values)
      sqlite.exec('COMMIT')
      return []
    }
  } as unknown as D1Database
  const rows = () =>
    sqlite
      .prepare('SELECT pixel_id, path, user_agent, hits FROM pixel_user_agents ORDER BY 1, 2, 3')
      .all()
      .map((row) => ({ ...row }))
  return { db, rows, sqlite }
}

const pixelHit = (userAgent: string, url = 'https://example.test/contact-acknowledgement') => ({
  type: 'event' as const,
  payload: { pixel: WEBSITE, url, userAgent, timestamp: 1_700_000_000 }
})

describe('countPixelUserAgents', () => {
  it('counts hits per pixel, path and user agent, and nothing else', async () => {
    const { db, rows } = sqliteD1()
    const messages: RelayMessage[] = [
      pixelHit('Mozilla/5.0 (compatible; Gmail)'),
      pixelHit('Mozilla/5.0 (compatible; Gmail)'),
      pixelHit('Mozilla/5.0 (compatible; Gmail)', '/account-magic-link'),
      pixelHit('YahooMailProxy'),
      // A website event, and a pixel hit without a user agent: not counted.
      { type: 'event', payload: { website: OTHER_WEBSITE, userAgent: 'x', timestamp: 1 } },
      { type: 'event', payload: { pixel: WEBSITE, url: '/contact', timestamp: 1 } }
    ]
    await countPixelUserAgents(db, messages)
    await countPixelUserAgents(db, [pixelHit('YahooMailProxy')])

    expect(rows()).toEqual([
      {
        pixel_id: WEBSITE,
        path: '/account-magic-link',
        user_agent: 'Mozilla/5.0 (compatible; Gmail)',
        hits: 1
      },
      {
        pixel_id: WEBSITE,
        path: '/contact-acknowledgement',
        user_agent: 'Mozilla/5.0 (compatible; Gmail)',
        hits: 2
      },
      { pixel_id: WEBSITE, path: '/contact-acknowledgement', user_agent: 'YahooMailProxy', hits: 2 }
    ])
  })

  it('cuts user agents and paths to the length cap', async () => {
    const { db, rows } = sqliteD1()
    const long = 'x'.repeat(PIXEL_USER_AGENT_CHARACTERS_MAX + 50)
    await countPixelUserAgents(db, [pixelHit(long, `/${long}`)])
    const [row] = rows()
    expect(String(row?.user_agent)).toHaveLength(PIXEL_USER_AGENT_CHARACTERS_MAX)
    expect(String(row?.path)).toHaveLength(PIXEL_USER_AGENT_CHARACTERS_MAX)
  })

  it('adds no row past the cap, but still counts the rows it has', async () => {
    const { db, rows, sqlite } = sqliteD1()
    const insert = sqlite.prepare('INSERT INTO pixel_user_agents VALUES (?, ?, ?, 1)')
    sqlite.exec('BEGIN')
    for (let index = 0; index < PIXEL_USER_AGENTS_ROWS_MAX; index++) {
      insert.run(WEBSITE, '/contact-acknowledgement', `agent-${String(index)}`)
    }
    sqlite.exec('COMMIT')

    await countPixelUserAgents(db, [pixelHit('a newcomer'), pixelHit('agent-7')])

    const all = rows()
    expect(all).toHaveLength(PIXEL_USER_AGENTS_ROWS_MAX)
    expect(all.find((row) => row.user_agent === 'a newcomer')).toBeUndefined()
    expect(all.find((row) => row.user_agent === 'agent-7')?.hits).toBe(2)
  })
})
