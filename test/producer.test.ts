import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { handleSend, MAX_BODY_BYTES } from '../src/producer'
import { fakeEnv, OTHER_WEBSITE, WEBSITE } from './fakes'

const URL = 'https://relay.internal/umami/api/send'

function send(body: unknown, headers: Record<string, string> = {}, init: RequestInit = {}) {
  return new Request(URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-umami-relay-website': WEBSITE,
      ...headers
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    ...init
  })
}

const event = (website = WEBSITE, extra: Record<string, unknown> = {}) => ({
  type: 'event',
  payload: { website, url: '/', hostname: 'example.test', ...extra }
})

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('handleSend', () => {
  it('answers 404 outside /api/send', async () => {
    const response = await handleSend(new Request('https://relay.internal/api/batch'), fakeEnv())
    expect(response.status).toBe(404)
  })

  it('answers 405 to anything but POST', async () => {
    const response = await handleSend(new Request(URL), fakeEnv())
    expect(response.status).toBe(405)
    expect(response.headers.get('allow')).toBe('POST')
  })

  it('answers 500 and logs when the caller sets no website header', async () => {
    const env = fakeEnv()
    for (const header of [undefined, ' , ']) {
      const request = send(event())
      if (header === undefined) request.headers.delete('x-umami-relay-website')
      else request.headers.set('x-umami-relay-website', header)
      const response = await handleSend(request, env)
      expect(response.status).toBe(500)
      expect(response.headers.get('content-type')).toBe('application/json')
    }
    expect(console.error).toHaveBeenCalledTimes(2)
    expect(env.sent).toHaveLength(0)
  })

  it('answers 400 to invalid JSON', async () => {
    const response = await handleSend(send('{not json'), fakeEnv())
    expect(response.status).toBe(400)
  })

  it.each([
    ['an array', []],
    ['an unknown type', { type: 'pixel', payload: { website: WEBSITE } }],
    ['a missing payload', { type: 'event' }],
    ['an array payload', { type: 'event', payload: [] }],
    ['a non-string website', { type: 'event', payload: { website: 42 } }]
  ])('answers 400 to %s', async (_, body) => {
    const env = fakeEnv()
    const response = await handleSend(send(body), env)
    expect(response.status).toBe(400)
    expect(env.sent).toHaveLength(0)
  })

  it.each([
    ['neither a website nor a pixel', { type: 'event', payload: { url: '/' } }],
    [
      'both a website and a pixel',
      { type: 'event', payload: { website: WEBSITE, pixel: WEBSITE } }
    ],
    ['a non-string pixel', { type: 'event', payload: { pixel: 42 } }],
    ['a pixel the caller does not allow', { type: 'event', payload: { pixel: OTHER_WEBSITE } }]
  ])('answers 400 to %s', async (_, body) => {
    const env = fakeEnv()
    const response = await handleSend(send(body), env)
    expect(response.status).toBe(400)
    expect(env.sent).toHaveLength(0)
  })

  // A hit on an email image, as a calling Worker builds it: the allowlist holds the pixel's id.
  it('queues a pixel event the caller allows, stamped like a website event', async () => {
    const env = fakeEnv()
    const body = { type: 'event', payload: { pixel: WEBSITE.toUpperCase(), url: '/contact' } }
    const response = await handleSend(send(body, { 'user-agent': 'GoogleImageProxy' }), env)
    expect(response.status).toBe(200)
    expect(env.sent[0]?.payload).toEqual({
      pixel: WEBSITE,
      url: '/contact',
      userAgent: 'GoogleImageProxy',
      timestamp: expect.any(Number)
    })
  })

  it('answers 400 to a website the caller does not allow', async () => {
    const env = fakeEnv()
    const response = await handleSend(send(event(OTHER_WEBSITE)), env)
    expect(response.status).toBe(400)
    expect(env.sent).toHaveLength(0)
  })

  it('accepts any website of a comma-separated list, whatever its case', async () => {
    const env = fakeEnv()
    const header = ` ${WEBSITE.toUpperCase()} , ${OTHER_WEBSITE} `
    const response = await handleSend(
      send(event(OTHER_WEBSITE.toUpperCase()), { 'x-umami-relay-website': header }),
      env
    )
    expect(response.status).toBe(200)
    expect(env.sent[0]?.payload.website).toBe(OTHER_WEBSITE)
  })

  it('answers 413 when Content-Length is over the cap', async () => {
    const env = fakeEnv()
    const request = send(event(), { 'content-length': String(MAX_BODY_BYTES + 1) })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const response = await handleSend(request, env)
    expect(response.status).toBe(413)
    expect(env.sent).toHaveLength(0)
    // The lost event leaves a trace, without anything from the visitor.
    expect(warn).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toEqual({
      msg: 'payload-too-large',
      websites: [WEBSITE],
      declaredBytes: MAX_BODY_BYTES + 1,
      limit: MAX_BODY_BYTES
    })
    warn.mockRestore()
  })

  it('answers 413 when a body without Content-Length is over the cap', async () => {
    const env = fakeEnv()
    const big = JSON.stringify(event(WEBSITE, { padding: 'x'.repeat(MAX_BODY_BYTES) }))
    const bytes = new TextEncoder().encode(big)
    // A stream body has no Content-Length, as with chunked transfer.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < bytes.length; offset += 4096) {
          controller.enqueue(bytes.slice(offset, offset + 4096))
        }
        controller.close()
      }
    })
    const request = new Request(URL, {
      method: 'POST',
      headers: { 'x-umami-relay-website': WEBSITE },
      body: stream,
      duplex: 'half'
    } as RequestInit)
    expect(request.headers.get('content-length')).toBeNull()
    const response = await handleSend(request, env)
    expect(response.status).toBe(413)
    expect(env.sent).toHaveLength(0)
  })

  it('answers 429 when the rate limiter refuses the IP', async () => {
    const limit = vi.fn(async () => ({ success: false }))
    const env = fakeEnv({ RATE_LIMITER: { limit } })
    const response = await handleSend(send(event(), { 'cf-connecting-ip': '203.0.113.7' }), env)
    expect(response.status).toBe(429)
    expect(limit).toHaveBeenCalledWith({ key: '203.0.113.7' })
    expect(env.sent).toHaveLength(0)
  })

  it('skips the rate limiter without an IP', async () => {
    const limit = vi.fn(async () => ({ success: false }))
    const response = await handleSend(send(event()), fakeEnv({ RATE_LIMITER: { limit } }))
    expect(response.status).toBe(200)
    expect(limit).not.toHaveBeenCalled()
  })

  it('queues the event with ip, userAgent and timestamp from the request, not the client', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-11T12:00:00.750Z'), toFake: ['Date'] })
    const env = fakeEnv()
    const body = event(WEBSITE, { ip: '10.0.0.1', userAgent: 'spoofed', timestamp: 1 })
    const response = await handleSend(
      send(body, { 'cf-connecting-ip': '203.0.113.7', 'user-agent': 'Mozilla/5.0 Test' }),
      env
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/json')
    expect(await response.json()).toEqual({})
    expect(env.EVENTS.send).toHaveBeenCalledWith(expect.anything(), { contentType: 'json' })
    expect(env.sent).toEqual([
      {
        type: 'event',
        payload: {
          website: WEBSITE,
          url: '/',
          hostname: 'example.test',
          ip: '203.0.113.7',
          userAgent: 'Mozilla/5.0 Test',
          timestamp: Math.floor(Date.parse('2026-11-11T12:00:00Z') / 1000)
        }
      }
    ])
  })

  it('drops client ip and userAgent when the request has none', async () => {
    const env = fakeEnv()
    const request = send(event(WEBSITE, { ip: '10.0.0.1', userAgent: 'spoofed' }))
    request.headers.delete('user-agent')
    await handleSend(request, env)
    const payload = env.sent[0]?.payload
    expect(payload).toBeDefined()
    expect(payload).not.toHaveProperty('ip')
    expect(payload).not.toHaveProperty('userAgent')
  })

  it('accepts identify and performance events', async () => {
    const env = fakeEnv()
    for (const type of ['identify', 'performance']) {
      const response = await handleSend(send({ ...event(), type }), env)
      expect(response.status).toBe(200)
    }
    expect(env.sent.map((message) => message.type)).toEqual(['identify', 'performance'])
  })

  it('answers 503 and logs when the queue refuses the event', async () => {
    const env = fakeEnv({
      EVENTS: { send: vi.fn(async () => Promise.reject(new Error('queue down'))) } as never
    })
    const response = await handleSend(send(event()), env)
    expect(response.status).toBe(503)
    expect(console.error).toHaveBeenCalled()
  })
})
