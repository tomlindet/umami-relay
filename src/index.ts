// Worker entry for umami-relay. No route reaches it: other Workers of the account call fetch
// through a service binding, and Queues calls queue for both of its queues.
import { deliverBatch } from './consumer'
import { storeDeadLetters } from './dead-letters'
import { handleSend } from './producer'
import { DEAD_LETTER_QUEUE, EVENTS_QUEUE, type Env, type RelayMessage } from './types'

export default {
  fetch: (request, env) => handleSend(request, env),
  async queue(batch, env) {
    switch (batch.queue) {
      case EVENTS_QUEUE:
        return deliverBatch(batch, env)
      case DEAD_LETTER_QUEUE:
        return storeDeadLetters(batch, env)
      default:
        // A queue bound by mistake: failing keeps its messages instead of acking them unread.
        throw new Error(`unknown queue: ${batch.queue}`)
    }
  }
} satisfies ExportedHandler<Env, RelayMessage>
