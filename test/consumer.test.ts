import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { deliverBatch, retryDelaySeconds } from '../src/consumer'
import { EVENTS_QUEUE } from '../src/types'
import { fakeBatch, fakeD1, fakeEnv, fakeUmami, OTHER_WEBSITE, WEBSITE } from './fakes'

const ok = (body: unknown) => Response.json(body)

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

describe('retryDelaySeconds', () => {
  it.each([
    [1, 30],
    [2, 60],
    [10, 15_360],
    [11, 30_720],
    [12, 43_200],
    [20, 43_200]
  ])('waits after attempt %i: %i s', (attempts, delay) => {
    expect(retryDelaySeconds(attempts)).toBe(delay)
  })
})

describe('deliverBatch', () => {
  it('posts the bodies to /api/batch through the VPC binding, and acks everything', async () => {
    const batch = fakeBatch(EVENTS_QUEUE, 3)
    const d1 = fakeD1()
    const umami = fakeUmami(ok({ size: 3, processed: 3, errors: 0, details: [], cache: 'x' }))
    await deliverBatch(batch, fakeEnv({ DB: d1.db, UMAMI: umami }))

    expect(umami.fetch).toHaveBeenCalledOnce()
    const [url, init] = umami.fetch.mock.calls[0] ?? []
    expect(String(url)).toBe('http://umami/api/batch')
    expect(init?.method).toBe('POST')
    expect(init?.redirect).toBe('manual')
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    expect([...new Headers(init?.headers).keys()]).toEqual(['content-type'])
    expect(new Headers(init?.headers).get('content-type')).toBe('application/json')
    expect(JSON.parse(String(init?.body))).toEqual(batch.messages.map((message) => message.body))

    expect(batch.ackAll).toHaveBeenCalledOnce()
    expect(batch.retryAll).not.toHaveBeenCalled()
    expect(d1.rows).toHaveLength(0)
    expect(console.log).toHaveBeenCalledWith(
      JSON.stringify({ msg: 'batch-delivered', size: 3, processed: 3, rejected: 0 })
    )
  })

  it('stores the items Umami refused and acks the whole batch', async () => {
    const batch = fakeBatch(EVENTS_QUEUE, 3, 4)
    const d1 = fakeD1()
    const details = [{ index: 1, response: { error: 'Bad request' } }]
    const umami = fakeUmami(ok({ size: 3, processed: 2, errors: 1, details, cache: 'x' }))
    await deliverBatch(batch, fakeEnv({ DB: d1.db, UMAMI: umami }))

    expect(d1.rows).toHaveLength(1)
    const [id, website, event, reason, detail, attempts, receivedAt, failedAt] = d1.rows[0] ?? []
    expect(id).toBe('message-1')
    expect(website).toBe(WEBSITE)
    expect(JSON.parse(String(event))).toEqual(batch.messages[1]?.body)
    expect(reason).toBe('rejected')
    expect(JSON.parse(String(detail))).toEqual({ error: 'Bad request' })
    expect(attempts).toBe(4)
    expect(receivedAt).toBe(1_700_000_001)
    expect(typeof failedAt).toBe('number')
    expect(batch.ackAll).toHaveBeenCalledOnce()
    expect(batch.retryAll).not.toHaveBeenCalled()
  })

  it('stores a refused pixel event under its pixel id', async () => {
    const batch = fakeBatch(EVENTS_QUEUE, 1)
    const [message] = batch.messages
    if (message === undefined) throw new Error('fakeBatch made no message')
    message.body.payload = { pixel: OTHER_WEBSITE, url: '/contact', timestamp: 1_700_000_000 }
    const d1 = fakeD1()
    const details = [{ index: 0, response: { error: 'Bad request' } }]
    const umami = fakeUmami(ok({ size: 1, processed: 0, errors: 1, details, cache: 'x' }))
    await deliverBatch(batch, fakeEnv({ DB: d1.db, UMAMI: umami }))

    expect(d1.rows[0]?.[1]).toBe(OTHER_WEBSITE)
  })

  it('counts the user agents of delivered pixel hits only, after the ack', async () => {
    const batch = fakeBatch(EVENTS_QUEUE, 2)
    batch.messages.forEach((message, index) => {
      message.body.payload = {
        pixel: OTHER_WEBSITE,
        url: '/contact',
        userAgent: `agent-${String(index)}`,
        timestamp: 1_700_000_000
      }
    })
    const d1 = fakeD1()
    const details = [{ index: 1, response: { error: 'Bad request' } }]
    const umami = fakeUmami(ok({ size: 2, processed: 1, errors: 1, details, cache: 'x' }))
    await deliverBatch(batch, fakeEnv({ DB: d1.db, UMAMI: umami }))

    // The failure row for the refused hit, then the count for the delivered one alone.
    expect(d1.rows).toHaveLength(2)
    expect(d1.rows[1]).toEqual([OTHER_WEBSITE, '/contact', 'agent-0'])
    expect(batch.ackAll).toHaveBeenCalledOnce()
  })

  it('still acks the batch when counting user agents fails', async () => {
    const batch = fakeBatch(EVENTS_QUEUE, 1)
    const [message] = batch.messages
    if (message === undefined) throw new Error('fakeBatch made no message')
    message.body.payload = { pixel: OTHER_WEBSITE, userAgent: 'x', timestamp: 1_700_000_000 }
    const d1 = fakeD1()
    d1.fail = true
    const umami = fakeUmami(ok({ size: 1, processed: 1, errors: 0, details: [], cache: 'x' }))
    await deliverBatch(batch, fakeEnv({ DB: d1.db, UMAMI: umami }))

    expect(batch.ackAll).toHaveBeenCalledOnce()
    expect(batch.retryAll).not.toHaveBeenCalled()
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('pixel-user-agents-failed'))
  })

  it('acks the delivered items and retries only the refused ones when D1 fails', async () => {
    const batch = fakeBatch(EVENTS_QUEUE, 3, 2)
    const d1 = fakeD1()
    d1.fail = true
    const details = [
      { index: 0, response: { error: 'a' } },
      { index: 2, response: { error: 'b' } }
    ]
    const umami = fakeUmami(ok({ size: 3, processed: 1, errors: 2, details, cache: 'x' }))
    await deliverBatch(batch, fakeEnv({ DB: d1.db, UMAMI: umami }))

    const [first, second, third] = batch.messages
    expect(first?.retry).toHaveBeenCalledWith({ delaySeconds: 60 })
    expect(second?.ack).toHaveBeenCalledOnce()
    expect(second?.retry).not.toHaveBeenCalled()
    expect(third?.retry).toHaveBeenCalledWith({ delaySeconds: 60 })
    expect(batch.ackAll).not.toHaveBeenCalled()
    expect(batch.retryAll).not.toHaveBeenCalled()
  })

  it.each([
    ['a 5xx', () => new Response('oops', { status: 502 }), 'status', 502],
    ['a 530', () => new Response('', { status: 530 }), 'status', 530],
    [
      'a redirect',
      () => new Response(null, { status: 302, headers: { location: 'http://umami/login' } }),
      'status',
      302
    ],
    ['a 403', () => new Response('forbidden', { status: 403 }), 'status', 403],
    ['a non-JSON 200', () => new Response('<html></html>'), 'invalid-json', 200],
    ['a non-object body', () => ok([1, 2]), 'unexpected-body', 200],
    [
      'a size mismatch',
      () => ok({ size: 1, processed: 1, errors: 0, details: [] }),
      'size-mismatch',
      200
    ]
  ])('retries the whole batch on %s', async (_, response, reason, status) => {
    const batch = fakeBatch(EVENTS_QUEUE, 2)
    const d1 = fakeD1()
    await deliverBatch(batch, fakeEnv({ DB: d1.db, UMAMI: fakeUmami(async () => response()) }))
    expect(batch.retryAll).toHaveBeenCalledWith({ delaySeconds: 30 })
    expect(batch.ackAll).not.toHaveBeenCalled()
    expect(d1.rows).toHaveLength(0)
    const logged = JSON.parse(String(vi.mocked(console.warn).mock.calls[0]?.[0]))
    expect(logged).toMatchObject({ msg: 'batch-retry', reason, status, attempts: 1 })
  })

  it.each([
    [1, 30],
    [2, 60],
    [20, 43_200]
  ])('retries a connection failure at attempt %i after %i s', async (attempts, delaySeconds) => {
    const batch = fakeBatch(EVENTS_QUEUE, 2, attempts)
    const umami = fakeUmami(() => Promise.reject(new TypeError('fetch failed')))
    await deliverBatch(batch, fakeEnv({ UMAMI: umami }))
    expect(batch.retryAll).toHaveBeenCalledWith({ delaySeconds })
    const logged = JSON.parse(String(vi.mocked(console.warn).mock.calls[0]?.[0]))
    expect(logged).toMatchObject({ msg: 'batch-retry', reason: 'network', attempts, delaySeconds })
    expect(logged).not.toHaveProperty('status')
  })

  it('does nothing with an empty batch', async () => {
    const batch = fakeBatch(EVENTS_QUEUE, 0)
    const umami = fakeUmami(ok({}))
    await deliverBatch(batch, fakeEnv({ UMAMI: umami }))
    expect(umami.fetch).not.toHaveBeenCalled()
  })
})
