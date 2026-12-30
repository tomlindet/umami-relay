// Consumer of umami-relay-events: posts each batch to Umami's /api/batch through the Workers VPC
// Service bound as UMAMI (Cloudflare Tunnel to the homelab, no public hostname). Any
// doubt about delivery retries the whole batch later; items Umami answered but refused go to D1,
// since sending them again would only be refused again.
import { recordFailures, type Failure } from './failures'
import { countPixelUserAgents } from './pixel-user-agents'
import { isPlainObject } from './producer'
import type { Env, RelayMessage } from './types'

// Through a VPC Service binding the hostname only sets the Host header and the port is ignored:
// the service's configured HTTP port is used. http because Umami behind it is plain HTTP.
export const UMAMI_BATCH_URL = 'http://umami/api/batch'

// The longest delay Queues accepts.
const MAX_DELAY_SECONDS = 43_200

// 30 s, 60 s, 2 min, … capped at 12 h: with max_retries 30 a message keeps trying for about ten
// days, inside the queue's 14-day retention (wrangler.jsonc).
export function retryDelaySeconds(attempts: number): number {
  return Math.min(30 * 2 ** (Math.max(attempts, 1) - 1), MAX_DELAY_SECONDS)
}

type RetryReason =
  'network' | 'status' | 'invalid-json' | 'unexpected-body' | 'size-mismatch' | 'failure-store'

export async function deliverBatch(batch: MessageBatch<RelayMessage>, env: Env): Promise<void> {
  const messages = batch.messages
  if (messages.length === 0) return
  // A batch is retried as a whole, so its first message speaks for all of them.
  const attempts = messages[0]?.attempts ?? 1
  const delaySeconds = retryDelaySeconds(attempts)
  const retryAll = (reason: RetryReason, status?: number, error?: unknown): void => {
    logRetry(reason, attempts, delaySeconds, messages.length, status, error)
    batch.retryAll({ delaySeconds })
  }

  let response: Response
  try {
    response = await env.UMAMI.fetch(UMAMI_BATCH_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(messages.map((message) => message.body)),
      // Umami never redirects /api/batch: a 3xx is not a delivery, so it must not be followed.
      redirect: 'manual',
      signal: AbortSignal.timeout(60_000)
    })
  } catch (error) {
    // The VPC binding throws when it cannot connect (tunnel or cloudflared down, Umami not
    // listening), as well as on the timeout.
    return retryAll('network', undefined, error)
  }

  // Any 3xx, 4xx or 5xx: nothing is known to be stored.
  if (response.status < 200 || response.status >= 300) {
    await response.body?.cancel()
    return retryAll('status', response.status)
  }

  let result: unknown
  try {
    result = await response.json()
  } catch {
    return retryAll('invalid-json', response.status)
  }
  if (!isPlainObject(result)) return retryAll('unexpected-body', response.status)
  // A different size means Umami did not read the array we sent: nothing is known to be stored.
  if (result.size !== messages.length) return retryAll('size-mismatch', response.status)

  // Umami 3.4.1 lists only the failed items in details; bots come back as successes.
  const rejected = new Map<number, unknown>()
  for (const item of Array.isArray(result.details) ? result.details : []) {
    if (!isPlainObject(item)) continue
    const { index } = item
    if (
      typeof index === 'number' &&
      Number.isInteger(index) &&
      index >= 0 &&
      index < messages.length
    ) {
      rejected.set(index, item.response)
    }
  }

  const failures: Failure[] = []
  for (const [index, detail] of rejected) {
    const message = messages[index]
    if (message === undefined) continue
    failures.push({ message, reason: 'rejected', detail: JSON.stringify(detail ?? null) })
  }

  try {
    await recordFailures(env.DB, failures)
  } catch (error) {
    // Umami has the others; only the refused ones must come back, to be stored next time.
    messages.forEach((message, index) => {
      if (rejected.has(index)) message.retry({ delaySeconds })
      else message.ack()
    })
    logRetry('failure-store', attempts, delaySeconds, failures.length, undefined, error)
    return
  }

  batch.ackAll()
  // After the ack, so a retried batch is never counted twice and a D1 failure loses only counts.
  try {
    await countPixelUserAgents(
      env.DB,
      messages.filter((_, index) => !rejected.has(index)).map((message) => message.body)
    )
  } catch (error) {
    console.warn(JSON.stringify({ msg: 'pixel-user-agents-failed', error: String(error) }))
  }
  console.log(
    JSON.stringify({
      msg: 'batch-delivered',
      size: messages.length,
      processed: typeof result.processed === 'number' ? result.processed : null,
      rejected: failures.length
    })
  )
}

function logRetry(
  reason: RetryReason,
  attempts: number,
  delaySeconds: number,
  size: number,
  status?: number,
  error?: unknown
): void {
  const entry: Record<string, unknown> = { msg: 'batch-retry', reason }
  if (status !== undefined) entry.status = status
  Object.assign(entry, { attempts, delaySeconds, size })
  // Error messages here come from fetch or D1, never from event content.
  if (error !== undefined) entry.error = String(error)
  console.warn(JSON.stringify(entry))
}
