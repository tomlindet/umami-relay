// Shapes shared by the producer and both consumers. Env is written by hand: the Worker has few
// bindings and no generated file to keep in sync.

export const EVENTS_QUEUE = 'umami-relay-events'
export const DEAD_LETTER_QUEUE = 'umami-relay-dlq'

export interface Env {
  EVENTS: Queue<RelayMessage>
  DB: D1Database
  RATE_LIMITER: RateLimit
  // Workers VPC Service in front of Umami (plain HTTP on the homelab, through the Cloudflare
  // Tunnel). wrangler types gives VPC Service bindings this same type.
  UMAMI: Fetcher
}

export const EVENT_TYPES = ['event', 'identify', 'performance'] as const
export type EventType = (typeof EVENT_TYPES)[number]

// Umami's own /api/send body, with ip, userAgent and timestamp filled in by the producer. Exactly
// one of website and pixel is set.
export interface RelayPayload {
  website?: string
  pixel?: string
  timestamp: number
  ip?: string
  userAgent?: string
  [key: string]: unknown
}

export interface RelayMessage {
  type: EventType
  payload: RelayPayload
}
