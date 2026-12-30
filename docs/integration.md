# Integrating a project with `umami-relay`

This is the contract a Cloudflare Worker in this account follows to send Umami analytics through `umami-relay`. Read it once before you add analytics to a new project.

## How it works

```
browser ── tracker /_e/s.js (static asset, first-party)
   │
   └─ POST https://<site>/_e/api/send
         │
         ▼
   project Worker ── sets x-umami-relay-website ──► env.ANALYTICS.fetch(request)
                                                       │
                                                       ▼
                                   umami-relay: validate, enrich, enqueue, answer 200 {}
                                                       │  (queue consumer, later)
                                                       ▼
          Workers VPC Service (Cloudflare Tunnel, no public hostname) ──► Umami 3.4.1 /api/batch (homelab)
```

- `umami-relay` has **no routes and no public hostname**. It can only be reached through a **service binding** from another Worker in the account.
- It is both the queue producer (`fetch` handler) and the consumer (`queue` handler). The consumer sends batches to Umami one consumer at a time. If the homelab is down, it retries with exponential backoff for up to about 10 days. Batches that still fail go to D1 for manual replay.
- Dashboard: your self-hosted Umami URL (e.g. `https://umami.example.com`, behind Cloudflare Access).

## 1. Service binding

Add the binding to the caller's `wrangler.jsonc` in **every** environment. Named environments don't inherit bindings.

```jsonc
"services": [{ "binding": "ANALYTICS", "service": "umami-relay" }]
```

Type it as `ANALYTICS: Fetcher`. `wrangler types` generates that type once the binding is declared.

**Deploy order:** `umami-relay` must be deployed before the caller. Otherwise the caller's deploy fails on the missing service.

## 2. Path

- Choose a neutral prefix. The recommended one is `/_e`. Avoid `umami`, `analytics`, `track`, `stats` and similar words, because ad-blocker lists match them.
- The relay accepts `POST` on **any path ending in `/api/send`**. Any other path returns `404`, and a non-`POST` on that path returns `405`.
- So the caller only forwards `POST <prefix>/api/send` (e.g. `POST /_e/api/send`). It sends the URL unchanged.

## 3. The website header (trust boundary)

Before forwarding, the caller **must** set:

```
x-umami-relay-website: <uuid>[,<uuid>...]
```

- Set it with `headers.set` on a copy of the request. That always overwrites any value the browser sent.
- The ids are Umami websites or pixels (section 11). A comma-separated list is allowed when one Worker serves several.
- The relay answers `400` to any event whose `payload.website` or `payload.pixel` isn't in the list.
- A missing header means the caller is misconfigured, and the relay answers `500`.

Only Workers in this account can call the relay, so this header is the trust boundary. A browser can't choose which website it writes to.

## 4. Forward the original request

Copy the request and set the header. **Don't rebuild the request.** The relay reads `CF-Connecting-IP` and `User-Agent` from it, and a rebuilt request loses them.

```ts
const forwarded = new Request(request)          // same URL, method, headers, body
forwarded.headers.set('x-umami-relay-website', env.UMAMI_WEBSITE_ID)
return env.ANALYTICS.fetch(forwarded)
```

Return the relay's response as is. Forward the request before anything else reads its body.

## 5. What the relay does

In order:

1. Bodies over 4 KB get `413`, and that event is lost: the tracker does not retry. A page view is under 1 KB, so only large custom event or `identify` data can reach the cap (see "Limits" in the relay's README before sending such events).
2. Each IP is limited to 20 requests per 10 s, with `429` above that. This is a circuit breaker; a human visitor never reaches it.
3. The body must be `{ "type": "event" | "identify" | "performance", "payload": { "website" | "pixel": "<uuid>", ... } }`, with exactly one of `website` and `pixel`. Anything else gets `400`. Link payloads aren't supported: a link's redirect needs Umami's slug lookup, which the relay doesn't have.
4. That id must be in `x-umami-relay-website`, or the answer is `400`.
5. The relay **overwrites** three fields, so client-sent values are ignored:
   - `payload.ip`, from `CF-Connecting-IP`
   - `payload.userAgent`, from `User-Agent`
   - `payload.timestamp`, the receive time in unix seconds
6. It enqueues the event and answers `200` with the JSON body `{}`. Umami's tracker calls `res.json()`, so the body must be JSON. If the enqueue fails, it answers `503`.

There is no bot filtering at the edge. Umami filters bots server-side.

## 6. Tracker script

Host Umami's tracker yourself, as a static asset of the project, under the prefix (e.g. `public/_e/s.js` → `/_e/s.js`). Copy it from the running instance:

```sh
# on the homelab
curl -s http://127.0.0.1:3000/script.js > public/_e/s.js
# or download https://umami.example.com/script.js from a browser logged in through Access
```

Make sure the copy contains `/api/send` (`grep -c api/send public/_e/s.js`). Umami's `COLLECT_API_ENDPOINT` / `COLLECT_API_HOST` build variables would change it. Copy the file again only when you upgrade Umami; the tracker protocol is stable.

Snippet:

```html
<script defer src="/_e/s.js"
        data-website-id="<uuid>"
        data-host-url="https://<site-origin>/_e"></script>
```

The tracker posts to `${data-host-url}/api/send`, which is the same origin and first-party.

Useful optional attributes:

| Attribute | Use |
|---|---|
| `data-domains="example.fr,www.example.fr"` | Only track on these hostnames (production). |
| `data-auto-track="false"` | No automatic page views; call `umami.track()` yourself. |
| `data-do-not-track="true"` | Respect the browser's Do Not Track setting. |
| `data-tag="v2"` | Tag every event (A/B tests, variants). |

Custom events work unchanged: `umami.track('signup', { plan: 'pro' })`.

If the project uses Workers static assets with the default `run_worker_first: false`, `/_e/s.js` is served before the Worker runs. That's fine: it's a public file. With `run_worker_first`, serve it before any auth middleware.

## 7. Website ID

1. Create the website in the Umami UI first and copy its UUID.
2. Keep the UUID as a var in the caller's `wrangler.jsonc`, set per environment (e.g. `UMAMI_WEBSITE_ID`).
3. Use that one var both to render `data-website-id` and to set `x-umami-relay-website`. It is the single source of truth.
4. For preprod and development, there are two options:
   - Leave the var empty. Then don't render the tracker, and answer `404` on the forward route. Don't forward a request with an empty header, because the relay answers `500`.
   - Create a separate Umami website for preprod.

## 8. Data semantics

Anyone reading the dashboard should know:

- **Unique visitors (sessions) are exact.** Umami derives them from a deterministic hash of website + IP + user agent + a monthly salt.
- **Visits are bucketed per clock hour.** There is no cache token, and Umami turns off its 30-minute visit expiry when timestamps are supplied. So **visit counts, bounce rate and visit duration are approximate.**
- **Event times are the relay's receive time.** Stats stay correct even when delivery to Umami is delayed.
- **The dashboard can lag.** While the homelab or tunnel is down, events wait in the queue for up to about 10 days, then show up with their original times.
- **No cookies, no localStorage writes.** Tracking is cookieless, so no consent banner is needed for it.
- **Privacy policy:** visitor IP and user agent pass through the Cloudflare Queue and are stored in Umami's database only as a hash. On delivery failure, they are kept in the relay's D1 `failed_events` table until they are replayed and purged.

## 9. Checklist for a new project

1. Create the website in Umami and copy its UUID.
2. Add the `UMAMI_WEBSITE_ID` var and the `ANALYTICS` service binding in every environment of `wrangler.jsonc`, then regenerate types.
3. Add the forward route for `POST /_e/api/send`. Put it **before any auth, Access or rendering middleware**.
4. Copy the tracker to `public/_e/s.js`.
5. Add the snippet to the HTML layout, rendered only when the website ID is set.
6. CSP: `script-src 'self'` and `connect-src 'self'` are enough. Nothing third-party is involved.
7. Deploy (after `umami-relay`).
8. Open the site and check the Umami **Realtime** view. In DevTools, `POST /_e/api/send` should return `200 {}`.

## 10. Troubleshooting

| Status | Meaning | Fix |
|---|---|---|
| `400` | Invalid body, or `payload.website` isn't in `x-umami-relay-website` | Check that `data-website-id` and `UMAMI_WEBSITE_ID` are the same UUID. Check that the tracker is Umami's own `s.js`. |
| `404` | The path doesn't end in `/api/send`, or the caller's own route returned it (empty website ID) | Check `data-host-url` (it must be `<origin>/_e`) and the var for this environment. |
| `405` | Non-`POST` on `/api/send` | Forward only `POST`. |
| `413` | Body over 4 KB | Shrink the custom event data, or raise the relay's cap (README "Limits"). |
| `429` | More than 20 requests per 10 s from one IP | A script or a loop is calling `umami.track` too often. |
| `500` | `x-umami-relay-website` missing | Caller misconfiguration: set the header, and never forward with an empty var. |
| `503` | The relay couldn't enqueue | Cloudflare Queues problem. Check the relay's logs and retry later. |
| HTML or `401` instead of JSON | Auth or rendering middleware caught the request before the forward | Move the forward route before that middleware. |
| Error "service not found" or binding undefined | Binding missing in this environment, or relay not deployed | Add `services` to the environment; deploy the relay first. |

**Events are accepted (`200 {}`) but don't show up in Umami:** the homelab or the tunnel is probably down, and events are waiting in the queue.

- In the Cloudflare dashboard, open Queues → the relay's queue and check its backlog.
- Check D1's `failed_events` table for batches that gave up, then replay them once Umami is back.

## 11. Email pixels

Umami's own pixel URL (`/p/<slug>`) lives on the dashboard host, behind Access, so mail clients can't load it. A project counts email opens through its own Worker instead:

1. Create **one** pixel in Umami for the project's emails and keep its id as a var (e.g. `UMAMI_PIXEL_ID`, empty outside production).
2. Serve `GET /_e/p/<name>.gif` before any auth middleware. It answers a 1 × 1 GIF with `cache-control: no-store` at once. In `ctx.waitUntil`, it posts `{ "type": "event", "payload": { "pixel": "<pixel id>", "url": "https://<site>/<name>" } }` to the relay, on a `POST` whose headers are a copy of the image request's (the relay reads `CF-Connecting-IP` and `User-Agent` from them), with `x-umami-relay-website` set to the pixel id.
3. Each email uses its own `<name>` (bound it, e.g. `^[a-z0-9-]{1,40}$`). Umami shows it as the hit's path, so one pixel serves every email.

`D1 failed_events.website_id` then holds the pixel id. Counts are rough: Gmail loads images through its proxy (Google's IP and user agent), Apple Mail preloads them on delivery, Outlook often blocks them.

## Examples

### Hono

If your Hono app registers global middleware (security headers, JSX renderer, auth/Access guard) with `app.use(...)`, remember that Hono runs matching handlers and middleware **in registration order**, and a handler that returns without calling `next()` ends the chain. Register the forward route **above** `app.use(...)` so neither the auth guard nor the renderer touches analytics beacons, and nothing reads the body before it is forwarded.

`wrangler.jsonc`: add the var and the binding at the top level and in each named environment (e.g. `env.preprod`, `env.production`):

```jsonc
"vars": {
  // ...existing vars
  "UMAMI_WEBSITE_ID": ""                          // top level (development) and preprod: off
  // production: "UMAMI_WEBSITE_ID": "<example.com website uuid>"
},
"services": [{ "binding": "ANALYTICS", "service": "umami-relay" }]
```

Then `pnpm wrangler types` gives `ANALYTICS: Fetcher` and `UMAMI_WEBSITE_ID: string` in your generated Worker types.

`src/worker.tsx`:

```tsx
const site = new Hono<{ Bindings: Env }>()

// Analytics beacons go to the umami-relay Worker (service binding). Registered before the
// middleware below, so neither auth guards nor the renderer touch them: this handler answers
// and the chain stops here.
site.post('/_e/api/send', (c) => {
  if (!c.env.UMAMI_WEBSITE_ID) return c.body(null, 404)
  const forwarded = new Request(c.req.raw)
  forwarded.headers.set('x-umami-relay-website', c.env.UMAMI_WEBSITE_ID)
  return c.env.ANALYTICS.fetch(forwarded)
})

site.use(
  secureHeaders({ /* ... */ }),
  renderer
)
// ...routes
```

`src/renderer.tsx`: render the snippet in `<head>` only when the ID is set:

```tsx
import { useRequestContext } from 'hono/jsx-renderer'

function AnalyticsScript() {
  const c = useRequestContext<{ Bindings: Env }>()
  if (!c.env.UMAMI_WEBSITE_ID) return null
  return (
    <script
      data-domains="example.com"
      data-host-url={`${new URL(c.req.url).origin}/_e`}
      data-website-id={c.env.UMAMI_WEBSITE_ID}
      defer
      src="/_e/s.js"
    />
  )
}
```

Put the tracker in `public/_e/s.js` so static assets serve it before the Worker.

### Plain Worker

```ts
interface Env {
  ANALYTICS: Fetcher
  UMAMI_WEBSITE_ID: string
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url)

    // First, before auth or routing.
    if (request.method === 'POST' && url.pathname === '/_e/api/send') {
      if (!env.UMAMI_WEBSITE_ID) return new Response(null, { status: 404 })
      const forwarded = new Request(request)
      forwarded.headers.set('x-umami-relay-website', env.UMAMI_WEBSITE_ID)
      return env.ANALYTICS.fetch(forwarded)
    }

    // ...the rest of the Worker
    return new Response('Not found', { status: 404 })
  }
} satisfies ExportedHandler<Env>
```
