// The failed_events table (migrations/0001_failed_events.sql): what could not be delivered, kept
// for a replay by hand.
import type { RelayMessage } from './types'

export type FailureReason = 'rejected' | 'retries_exhausted'

const INSERT = `INSERT OR IGNORE INTO failed_events
  (id, website_id, event, reason, detail, attempts, received_at, failed_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`

export interface Failure {
  message: Message<RelayMessage>
  reason: FailureReason
  detail: string | null
}

// One db.batch(): a single round trip, and all rows or none. OR IGNORE because a message can be
// delivered twice.
export async function recordFailures(db: D1Database, failures: readonly Failure[]): Promise<void> {
  if (failures.length === 0) return
  const statement = db.prepare(INSERT)
  const failedAt = Math.floor(Date.now() / 1000)
  await db.batch(
    failures.map(({ message, reason, detail }) => {
      const { payload } = message.body
      // The producer always sets a website or a pixel, and the timestamp; the fallbacks only keep
      // a malformed message storable. A pixel id goes in website_id: both are Umami entity ids.
      const target = payload.website ?? payload.pixel
      const website = typeof target === 'string' ? target : 'unknown'
      const receivedAt =
        typeof payload.timestamp === 'number'
          ? payload.timestamp
          : Math.floor(message.timestamp.getTime() / 1000)
      return statement.bind(
        message.id,
        website,
        JSON.stringify(message.body),
        reason,
        detail,
        message.attempts,
        receivedAt,
        failedAt
      )
    })
  )
}
