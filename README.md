# umami-relay

A Cloudflare Worker that relays Umami tracker events from the edge to a self-hosted Umami 3.4.1
instance (e.g. in a homelab). Browsers never reach Umami: they post to a site's own Worker, which
forwards the request to this one through a service binding; events wait in a queue until Umami
takes them.

> [!NOTE]
> This is a personal project shared as-is under the MIT license. No promises or guarantees are made
> regarding maintenance, backwards compatibility, issues, or pull requests — feel free to fork and
> adapt it to your needs.

```
browser ──POST <prefix>/api/send──▶ site Worker ──env.ANALYTICS.fetch()──▶ umami-relay (fetch)
                                                                               │ checks, stamps ip/UA/time
                                                                               ▼
                                                                  queue umami-relay-events
                                                                               │ batches of ≤100
                                                                               ▼
umami-relay (queue) ──env.UMAMI.fetch(POST /api/batch)──▶ Workers VPC Service ──▶ Cloudflare Tunnel
        │ refused items           │ retries exhausted                  (cloudflared, homelab)
        │                         │ (≈10 days)                                  │ http
        ▼                         ▼                                             ▼
   D1 umami-relay-failures ◀── queue umami-relay-dlq                   Umami 127.0.0.1:3000
```

The Worker has no route, no workers.dev and no preview URL. How a calling Worker binds to it and
what it must send (the `x-umami-relay-website` header, the tracker setup) is in
[docs/integration.md](docs/integration.md).

## Commands

```sh
pnpm install
pnpm dev                # local Worker, queues and D1; UMAMI is the real (remote) VPC Service
pnpm verify             # typecheck + tests + wrangler deploy --dry-run
pnpm db:migrate:local
pnpm deploy
```

## One-time setup

Queues with a 14-day retention need the Workers Paid plan (the free plan keeps messages one day).

```sh
cp wrangler.example.jsonc wrangler.jsonc
pnpm exec wrangler queues create umami-relay-events --message-retention-period-secs 1209600
pnpm exec wrangler queues create umami-relay-dlq --message-retention-period-secs 1209600
pnpm exec wrangler d1 create umami-relay-failures   # paste the id into wrangler.jsonc
pnpm db:migrate:remote
# create the VPC Service (below) and paste its id + your account_id into wrangler.jsonc
pnpm deploy
```

The Worker has no secrets and no vars.

## Reaching Umami: Workers VPC

The consumer reaches Umami through a **Workers VPC Service** bound as `UMAMI`, which rides the
existing Cloudflare Tunnel of the homelab. Umami gets no public hostname, no tunnel ingress rule and
no Access application: only Workers bound to the VPC Service can reach it. Workers VPC is in beta
(free on all plans).

Requirements: cloudflared ≥ 2025.7.0 running with the QUIC protocol (outbound UDP 7844 open).
Creating a VPC Service needs the _Connectivity Directory Admin_ role, binding one to a Worker
_Connectivity Directory Bind_.

1. Dashboard → **Workers VPC** → create a **VPC Service**:
   - type **HTTP**;
   - tunnel: your homelab's existing tunnel;
   - host **127.0.0.1**, HTTP port **3000** (no HTTPS port: Umami speaks plain HTTP, so the TLS
     verification settings, which apply only to `https`, do not matter).
2. Copy its id into `vpc_services[0].service_id` in `wrangler.jsonc`.

The consumer calls `env.UMAMI.fetch('http://umami/api/batch', …)`. Through a VPC Service binding
the URL's hostname only sets the `Host` header, and the port in the URL is ignored: the service's
port for that scheme is used. The scheme must stay `http`. When the tunnel, cloudflared or Umami
cannot be reached, `fetch()` throws, which the consumer retries as `network`.

`remote: true` makes `pnpm dev` use the real VPC Service, so local development needs a Cloudflare
login and the tunnel up to deliver batches.

**Unverified: a loopback target.** The docs don't say whether `127.0.0.1` as the VPC Service host
means the loopback of the cloudflared host. If deliveries fail with `network` while Umami is up,
set the VPC Service host to the homelab's LAN IP (e.g. `192.168.1.x`) instead, and publish Umami's
container port on that address: in your `compose.yaml` change the port mapping from
`127.0.0.1:${UMAMI_PORT}:3000` to `<lan-ip>:${UMAMI_PORT}:3000` (then nothing outside the LAN
reaches it, and the host firewall can narrow it further). If cloudflared itself runs in a container,
127.0.0.1 is that container's loopback, not the host's, and the LAN IP is needed either way.

The dashboard can stay on a private/Access-protected hostname (e.g. `umami.example.com`) behind a
reverse proxy that blocks `/api/send` and `/api/batch` publicly, making the relay the only way in
for events.

### Fallback: public hostname + Access service token

An alternative design if Workers VPC does not work for your setup (beta, loopback question above):
give the tunnel a published application route `umami-ingest.example.com` with path `^/api/batch$` →
`http://localhost:3000`, so nothing else of Umami is exposed. A Cloudflare Access application on that hostname has a single
Service Auth policy allowing one service token. Its client id and secret become the Worker secrets
`CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` (`wrangler secret put`, `.dev.vars` locally),
sent as the `cf-access-client-id` and `cf-access-client-secret` headers. The consumer then uses the
global `fetch` to `https://umami-ingest.example.com/api/batch` instead of the `UMAMI` binding, and
the `vpc_services` entry goes away. In that setup a bad token shows up as a redirect to the Access
login page (hence `redirect: 'manual'`) and a down tunnel as a 530.

## Inspecting failures

Events Umami refused (`rejected`, with its answer in `detail`) and events whose retries ran out
(`retries_exhausted`) land in D1:

```sh
pnpm exec wrangler d1 execute umami-relay-failures --remote --command \
  "SELECT reason, website_id, COUNT(*) FROM failed_events WHERE replayed_at IS NULL GROUP BY 1, 2"
pnpm exec wrangler d1 execute umami-relay-failures --remote --command \
  "SELECT id, reason, detail, attempts, datetime(received_at, 'unixepoch') FROM failed_events
   WHERE replayed_at IS NULL ORDER BY failed_at DESC LIMIT 20"
```

Rows hold visitors' IP addresses and user agents: delete them once replayed. There is no replay
command yet; `event` holds the `{type, payload}` ready to post again.

Logs (Workers observability) carry one line per batch: `batch-delivered` (size, processed,
rejected) or `batch-retry` (reason, status, attempts, delaySeconds), plus `payload-too-large` for
each event refused over the body cap ("Limits"), and `pixel-user-agents-failed` when the count
below could not be written. They never contain an IP or a user agent.

## Pixel user agents

Umami's bot filter drops hits whose user agent looks like a crawler, and still answers success.
Mail services that fetch images through a proxy (Gmail's `GoogleImageProxy`, for one) fall into
it, so their email opens vanish. To spot such proxies, the consumer counts the user agent of
every delivered pixel hit in D1 `pixel_user_agents`: pixel id, path, user agent and a hit count,
with no IP, no time and no link to an event. Anyone can load a pixel with any user agent, so the
table stops taking new rows at 1000 and cuts strings to 256 characters
(`src/pixel-user-agents.ts`). Writing it is best effort, after the batch is acked.

Review it once real traffic has come in, teach your calling site to recognize and rewrite those
proxies, then purge it:

```sh
pnpm exec wrangler d1 execute umami-relay-failures --remote --command \
  "SELECT path, user_agent, hits FROM pixel_user_agents ORDER BY hits DESC LIMIT 100"
pnpm exec wrangler d1 execute umami-relay-failures --remote --command \
  "DELETE FROM pixel_user_agents"
```

A calling site's own user-agent rewrites show here as rewritten. A proxy whose hits Umami drops
appears with its real user agent, while its opens stay missing from Umami.

## Limits

Two limits bound how fast a single IP can grow Umami's database on the homelab (website ids are
public in each site's HTML, so anyone can post events):

| Limit | Value | Where | Over it |
|---|---|---|---|
| Body size | 4 KB | `MAX_BODY_BYTES` in `src/producer.ts` | `413`, the event is lost |
| Rate per visitor IP | 20 requests per 10 s | `ratelimits` in `wrangler.jsonc` | `429`, the event is lost |

Together they cap one IP at about 8 KB/s. Both were lowered from 16 KB and 100 per 10 s on
2026-11-11, when no project sent anything but page views (under 1 KB each).

**Revisit when large events become a thing.** The tracker does not retry, and a refused event is
never queued, so nothing lands in D1 to replay. Raise the body cap (8 KB or 16 KB) before a
project starts sending:

- custom events with sizeable data: `umami.track('checkout', { cart: [...] })`, free-text fields;
- `identify` calls with a large profile object;
- pages whose URL or referrer carries a very long query string.

Raise the rate limit if a page legitimately fires bursts of events (more than 20 in 10 s from one
visitor). A sign that the body cap is too low: `payload-too-large` lines in the relay's logs, one per
refused event, with the calling site's website ids and the declared size (`declaredBytes` is null
when the request had no `Content-Length`). A `429` is not logged by the relay: look for it on
`POST /_e/api/send` in a site's DevTools or in the calling Worker's logs.

## Retries and retention

A failed batch (connection failure through the VPC Service or timeout, non-2xx including any
redirect, unexpected body) is retried whole after `min(30 s · 2^(attempts−1), 12 h)`: 30 s, 1 min, 2 min, …,
reaching the 12 h cap (the longest Queues delay) at attempt 12. With `max_retries` 30 a message
keeps trying for about ten days, then goes to the dead-letter queue and D1. This stays under the
14-day retention on purpose: a message that expires is deleted, not dead-lettered. So the homelab
can be down for about ten days without losing data.

## Data semantics

- Visits are bucketed per clock hour: the relay returns no cache token and sends explicit
  timestamps, which turns off Umami's 30-minute visit expiry.
- Delivery is at-least-once: a batch retried after Umami stored part of it can, rarely, count an
  event twice.
- Times are when the relay received the event, not when Umami stored it, so a backlog lands at the
  right time.
- Bots are filtered by Umami (they come back as successes), not at the edge.
