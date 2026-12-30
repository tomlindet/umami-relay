import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { storeDeadLetters } from '../src/dead-letters'
import { DEAD_LETTER_QUEUE } from '../src/types'
import { fakeBatch, fakeD1, fakeEnv } from './fakes'

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

describe('storeDeadLetters', () => {
  it('stores every message as retries_exhausted and acks them', async () => {
    const batch = fakeBatch(DEAD_LETTER_QUEUE, 2)
    const d1 = fakeD1()
    await storeDeadLetters(batch, fakeEnv({ DB: d1.db }))
    expect(d1.rows.map((row) => [row[0], row[3], row[4]])).toEqual([
      ['message-0', 'retries_exhausted', null],
      ['message-1', 'retries_exhausted', null]
    ])
    expect(batch.ackAll).toHaveBeenCalledOnce()
    expect(batch.retryAll).not.toHaveBeenCalled()
  })

  it('retries the batch after 60 s when D1 fails', async () => {
    const batch = fakeBatch(DEAD_LETTER_QUEUE, 2)
    const d1 = fakeD1()
    d1.fail = true
    await storeDeadLetters(batch, fakeEnv({ DB: d1.db }))
    expect(batch.retryAll).toHaveBeenCalledWith({ delaySeconds: 60 })
    expect(batch.ackAll).not.toHaveBeenCalled()
  })
})
