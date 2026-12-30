import { describe, expect, it, vi } from 'vitest'

import worker from '../src/index'
import { fakeBatch, fakeD1, fakeEnv, fakeUmami } from './fakes'

describe('queue dispatch', () => {
  it('delivers umami-relay-events to Umami through the UMAMI binding', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const batch = fakeBatch('umami-relay-events', 2)
    const umami = fakeUmami(Response.json({ size: 2, processed: 2, errors: 0, details: [] }))
    await worker.queue(batch, fakeEnv({ UMAMI: umami }))
    expect(umami.fetch).toHaveBeenCalledOnce()
    expect(batch.ackAll).toHaveBeenCalledOnce()
  })

  it('stores dead letters from umami-relay-dlq', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const batch = fakeBatch('umami-relay-dlq', 1)
    const d1 = fakeD1()
    await worker.queue(batch, fakeEnv({ DB: d1.db }))
    expect(d1.rows).toHaveLength(1)
    expect(batch.ackAll).toHaveBeenCalledOnce()
  })

  it('throws on an unknown queue', async () => {
    const batch = fakeBatch('somewhere-else', 1)
    await expect(worker.queue(batch, fakeEnv())).rejects.toThrow('unknown queue')
    expect(batch.ackAll).not.toHaveBeenCalled()
  })
})
