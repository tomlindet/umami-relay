// Hand-made stand-ins for the bindings and queue batches, enough for the code under test.
import { vi, type Mock } from 'vitest'

import type { Env, RelayMessage } from '../src/types'

export const WEBSITE = '6f0f2b1e-4a7c-4d5e-9b3a-1c2d3e4f5a6b'
export const OTHER_WEBSITE = '0a1b2c3d-4e5f-4061-8798-a9bacbdcedfe'

export interface FakeD1 {
  db: D1Database
  rows: unknown[][]
  fail: boolean
}

export function fakeD1(): FakeD1 {
  const state: FakeD1 = { db: undefined as unknown as D1Database, rows: [], fail: false }
  const db = {
    prepare: (query: string) => ({
      query,
      bind: (...values: unknown[]) => ({ query, values })
    }),
    batch: vi.fn(async (statements: { values: unknown[] }[]) => {
      if (state.fail) throw new Error('D1_ERROR: database unavailable')
      for (const statement of statements) state.rows.push(statement.values)
      return []
    })
  }
  state.db = db as unknown as D1Database
  return state
}

export function fakeEnv(overrides: Partial<Env> = {}): Env & { sent: RelayMessage[] } {
  const sent: RelayMessage[] = []
  return {
    sent,
    EVENTS: {
      send: vi.fn(async (message: RelayMessage) => {
        sent.push(message)
      })
    } as unknown as Queue<RelayMessage>,
    DB: fakeD1().db,
    RATE_LIMITER: { limit: vi.fn(async () => ({ success: true })) },
    UMAMI: fakeUmami(Response.json({ size: 0, processed: 0, errors: 0, details: [] })),
    ...overrides
  }
}

export type FakeUmami = Fetcher & {
  fetch: Mock<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>
}

// The VPC Service binding: only fetch is used.
export function fakeUmami(response: Response | (() => Promise<Response>)): FakeUmami {
  return {
    fetch: vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      typeof response === 'function' ? response() : response
    ),
    connect: vi.fn(() => {
      throw new Error('not used')
    })
  } as unknown as FakeUmami
}

export type FakeMessage = Message<RelayMessage> & {
  ack: Mock<() => void>
  retry: Mock<(options?: QueueRetryOptions) => void>
}

export function fakeMessage(index: number, attempts = 1): FakeMessage {
  return {
    id: `message-${index}`,
    timestamp: new Date(1_700_000_000_000),
    attempts,
    body: {
      type: 'event',
      payload: { website: WEBSITE, url: `/page-${index}`, timestamp: 1_700_000_000 + index }
    },
    ack: vi.fn<() => void>(),
    retry: vi.fn<(options?: QueueRetryOptions) => void>()
  }
}

export type FakeBatch = MessageBatch<RelayMessage> & {
  messages: FakeMessage[]
  ackAll: Mock<() => void>
  retryAll: Mock<(options?: QueueRetryOptions) => void>
}

export function fakeBatch(queue: string, size: number, attempts = 1): FakeBatch {
  const messages = Array.from({ length: size }, (_, index) => fakeMessage(index, attempts))
  return {
    queue,
    messages,
    metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
    ackAll: vi.fn<() => void>(),
    retryAll: vi.fn<(options?: QueueRetryOptions) => void>()
  }
}
