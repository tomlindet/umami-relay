// Consumer of umami-relay-dlq: messages that used up their retries on the main queue. They are
// stored in D1 for a replay by hand, not posted again.
import { recordFailures } from './failures'
import type { Env, RelayMessage } from './types'

const RETRY_DELAY_SECONDS = 60

export async function storeDeadLetters(batch: MessageBatch<RelayMessage>, env: Env): Promise<void> {
  try {
    await recordFailures(
      env.DB,
      batch.messages.map((message) => ({ message, reason: 'retries_exhausted', detail: null }))
    )
  } catch (error) {
    console.error(
      JSON.stringify({
        msg: 'dead-letters-retry',
        size: batch.messages.length,
        delaySeconds: RETRY_DELAY_SECONDS,
        error: String(error)
      })
    )
    batch.retryAll({ delaySeconds: RETRY_DELAY_SECONDS })
    return
  }
  batch.ackAll()
  console.warn(JSON.stringify({ msg: 'dead-letters-stored', size: batch.messages.length }))
}
