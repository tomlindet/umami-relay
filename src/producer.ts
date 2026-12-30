// Producer: checks a tracker request forwarded by a calling Worker, stamps it with the visitor's
// IP, user agent and arrival time, and queues it. Umami itself is never contacted here, so the
// visitor's request succeeds whether or not the homelab is up.
import { json } from './http'
import {
  EVENT_TYPES,
  type Env,
  type EventType,
  type RelayMessage,
  type RelayPayload
} from './types'

// A page view is under 1 KB. The cap bounds how fast one IP can grow Umami's database; an event
// over it is answered 413 and lost (the tracker does not retry). Raise it if custom events or
// identify calls start carrying large data: README "Limits".
export const MAX_BODY_BYTES = 4 * 1024

// Set by the calling Worker (headers.set, so a browser cannot smuggle its own): the website and
// pixel ids this caller may send events for.
export const WEBSITE_HEADER = 'x-umami-relay-website'

export async function handleSend(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url)
  if (!url.pathname.endsWith('/api/send')) return json({ error: 'not found' }, 404)
  if (request.method !== 'POST') {
    return json({ error: 'method not allowed' }, 405, { allow: 'POST' })
  }

  const allowed = parseWebsites(request.headers.get(WEBSITE_HEADER))
  if (allowed.length === 0) {
    // The caller's misconfiguration, not the visitor's: loud in the logs.
    console.error(JSON.stringify({ msg: 'missing-website-header' }))
    return json({ error: `relay misconfigured: ${WEBSITE_HEADER} is missing` }, 500)
  }

  // Absent in local development; behind Cloudflare it is always set.
  const ip = request.headers.get('cf-connecting-ip')
  if (ip !== null) {
    const { success } = await env.RATE_LIMITER.limit({ key: ip })
    if (!success) return json({ error: 'too many requests' }, 429)
  }

  const declared = request.headers.get('content-length')
  if (declared !== null && Number(declared) > MAX_BODY_BYTES) {
    return tooLarge(allowed, Number(declared))
  }
  // Content-Length can be absent (chunked) or wrong, so the bytes are counted as they arrive.
  const text = await readCapped(request, MAX_BODY_BYTES)
  if (text === null) return tooLarge(allowed, null)

  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return json({ error: 'invalid json' }, 400)
  }

  const event = parseEvent(body, allowed)
  if (typeof event === 'string') return json({ error: event }, 400)

  const message = stamp(event, ip, request.headers.get('user-agent'))
  try {
    await env.EVENTS.send(message, { contentType: 'json' })
  } catch (error) {
    console.error(JSON.stringify({ msg: 'queue-send-failed', error: String(error) }))
    return json({ error: 'temporarily unavailable' }, 503)
  }

  // The tracker calls res.json(). No cache token on purpose: Umami would otherwise sign session
  // data the relay never sees again.
  return json({})
}

// The event is lost, so it is logged: a run of these means MAX_BODY_BYTES is too low for what a
// site now sends (README "Limits"). websites is the caller's list, the body was never read.
function tooLarge(websites: readonly string[], declaredBytes: number | null): Response {
  console.warn(
    JSON.stringify({ msg: 'payload-too-large', websites, declaredBytes, limit: MAX_BODY_BYTES })
  )
  return json({ error: 'payload too large' }, 413)
}

function parseWebsites(header: string | null): string[] {
  if (header === null) return []
  return header
    .split(',')
    .map((id) => id.trim().toLowerCase())
    .filter((id) => id !== '')
}

async function readCapped(request: Request, limit: number): Promise<string | null> {
  if (request.body === null) return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(bytes)
}

interface ParsedEvent {
  type: EventType
  payload: Record<string, unknown>
}

// Umami 3.4.1 files an event under exactly one of a website or a pixel (a hit on an image, such
// as one in an email). Links are left out: their redirect needs Umami's slug lookup.
const TARGET_KEYS = ['website', 'pixel'] as const

// Returns the event, or the reason it is refused. Umami validates the rest; the relay only checks
// what it needs to route and to keep other sites' ids out.
function parseEvent(body: unknown, allowed: readonly string[]): ParsedEvent | string {
  if (!isPlainObject(body)) return 'body must be an object'
  const { type, payload } = body
  if (!EVENT_TYPES.includes(type as EventType)) return 'unsupported type'
  if (!isPlainObject(payload)) return 'payload must be an object'
  const keys = TARGET_KEYS.filter((key) => payload[key] !== undefined)
  const [key] = keys
  if (key === undefined || keys.length > 1) {
    return 'payload must have exactly one of website or pixel'
  }
  const target = payload[key]
  if (typeof target !== 'string') return `payload.${key} must be a string`
  const id = target.trim().toLowerCase()
  if (!allowed.includes(id)) return `${key} not allowed`
  return { type: type as EventType, payload: { ...payload, [key]: id } }
}

// Umami 3.4.1 takes ip, userAgent and timestamp (unix seconds) from the payload over the request's
// own headers, which by the time the consumer posts are the Worker's. Whatever the client sent
// for them is discarded.
function stamp(event: ParsedEvent, ip: string | null, userAgent: string | null): RelayMessage {
  const payload: RelayPayload = { ...event.payload, timestamp: Math.floor(Date.now() / 1000) }
  if (ip === null) delete payload.ip
  else payload.ip = ip
  if (userAgent === null) delete payload.userAgent
  else payload.userAgent = userAgent
  return { type: event.type, payload }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
