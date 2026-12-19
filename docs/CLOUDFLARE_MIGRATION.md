# Cloudflare migration

Eigennamen is moving from Fly.io + Upstash Redis to Cloudflare Workers + Durable Objects,
the stack Trystero uses, so all of the owner's projects run on one platform. Players move
to https://eigennamen.tearsinrain.ai at cutover (backlog R97). Open phases are tracked in
[BACKLOG.md §5a](BACKLOG.md) (R91–R97).

## Approach: lift and shift, then split

**Stage A (phases 2–7): run the existing server unchanged in one Durable Object.** A
`GameServer` Durable Object hosts today's handlers and services through three adapters,
so game rules are not rewritten and every existing test keeps guarding them:

1. **Redis emulator** (`server/src/redisEmulator/`): an in-memory keyspace
   (`store.ts`) behind the node-redis surface the services use (`client.ts`,
   `types/redis.ts`). `eval` runs a TypeScript twin of each Lua script
   (`twins/`, looked up by script text in `twins/registry.ts`). Writes go through to
   Durable Object storage after each event (`persistence.ts`); the output gate holds
   replies until they are durable. Parity is tested against real Redis:
   `integration/redisEmulatorStore.test.ts` (commands), `integration/luaTwins*.test.ts`
   (every script, every branch) and `integration/emulatedServices.test.ts` (a whole room
   lifecycle through the real services on both backends, compared step by step).
2. **Socket.io endpoint** (phase 4): the engine.io v4 / Socket.io wire protocol over a
   Durable Object WebSocket, with rooms, acks and broadcasts, so the browser client
   doesn't change.
3. **Process shims**: timers on alarms, the logger shim, Lua files inlined at build
   (`cloudflare/bundleHelpers.mjs`), Node built-ins via `nodejs_compat`.

**Stage B (phase 8, after cutover): one Durable Object per room.** Once production runs
on Cloudflare, rooms move into their own objects and the emulator layer is retired
piece by piece.

## Target architecture

- **Worker** (`cloudflare/src/index.ts`): serves `server/public/` as static assets with
  the same security headers the Express app sets, answers `/health` with the build
  identity, and sends everything else the Fly server answers (`/socket.io/`, `/api/`,
  `/admin`, `/health/metrics`, `/metrics`, `/api-docs`) to the GameServer object.
- **GameServer Durable Object** (phase 5): the existing socket handlers, services and
  Express app on the emulator. REST requests reach Express through `node:http`
  (`handleAsNodeRequest`); the admin page document comes from the static assets. The
  server modules load inside the object's constructor, because they start rate
  limiters and timers that the runtime forbids at global scope. A Durable Object handles one event at a time, but async handlers
  interleave at their awaits, so `withLock` and WATCH/MULTI keep working as on Redis.
- **Timers** (phase 5): turn timers keep their in-process timeouts while the object is
  awake. Its alarm is always set for the next turn-timer deadline (or key expiry), so
  an evicted object wakes in time: the constructor's re-arm (the R84 path) fires the
  past-due timer.
- **Bots and embeddings** (phases 5–6): strategies, personas, the association table and
  the committed default-list semantic map (bundled into the Worker, `useSemanticMaps`)
  run in the object. Claude advice calls the Anthropic API with `fetch`
  (`ANTHROPIC_API_KEY` is a Worker secret). Word embeddings (the wide numberbatch tier,
  ~140k vectors and ~550 MB resident, far over a Durable Object's 128 MB) run in a
  Cloudflare Container, `BotDecider` (`cloudflare/src/botDecider.ts`): the server's own
  Docker image, built with the same embedding args as `fly.toml`, running the decision
  service `server/src/bots/deciderServer.ts` (POST `/decide`, GET `/health`). The game
  server's bot controller asks it first for every bot move and advisor hint
  (`server/src/bots/remoteDecision.ts`, timeout `BOT_REMOTE_TIMEOUT_MS`, default 5 s) and
  decides locally with the bundled map and table when it is cold, slow or down. It uses
  the `durable_object` scheduling policy (the `default` policy is deprecated): the object
  starts the image wrangler built, as `standard-1` (4 GiB, ½ vCPU), and Cloudflare stops
  it 15 minutes after the last decision. A cold start answers 503 at once and warms the
  container in the background (loading the vectors takes tens of seconds), so the first
  turns after a quiet spell use the fallback. `GET /health/bots` on the Worker shows the container's state (running, ready, warm-up time, decisions served, cold answers, the last error); it never starts the container. Adding a bot wakes the container at once (`POST /wake` on the decider), and while bots play on the fallback the room sees a "smart bots are still waking up" notice (`room:warning` `SMART_BOTS_WAKING`), replaced by `SMART_BOTS_READY` once a container decision lands. Cost: memory beyond the 25 GiB-hours a
  month that Workers Paid includes is billed per second, so roughly 4 GiB × the hours
  bots actually play. Local `wrangler dev` skips the container (`[dev] enable_containers
  = false`).
- **History, replays, admin** (phase 6): stay on the emulator keyspace first; D1 later.

## Deploys

| Trigger | Target |
| ------- | ------ |
| Green CI on `main` | `eigennamen-staging` Worker (`deploy-cloudflare.yml`) |
| A release (`release.yml`: bumps the version, tags `v*`, calls the deploy) | production, https://eigennamen.tearsinrain.ai |
| A `v*` tag pushed by hand | production |
| Manual dispatch from `main` | staging or production |

Production's address is a Workers Custom Domain (`routes` in `wrangler.toml`) on the
`tearsinrain.ai` zone: the first production deploy creates its DNS record and
certificate. That needs the deploy token to also have *Zone → Workers Routes → Edit* on
that zone, no existing DNS record for `eigennamen.tearsinrain.ai`, and the `production`
environment's `WORKER_URL` set to `https://eigennamen.tearsinrain.ai` (it is the game
server's `CORS_ORIGIN`). Staging sets `routes = []` so it never claims that hostname.

### Cutover (R97)

1. Merge the cutover PR: production `MULTIPLAYER = "true"` and the custom domain; Fly's
   `deploy.yml` becomes manual-only.
2. Run the Release workflow. It tags `v*` and deploys production; check
   `https://eigennamen.tearsinrain.ai/health` and play a game there.
3. Scale Fly to zero (`fly scale count 0`). That keeps the app for a rollback. Games and
   replays stored in Upstash do not move over.
4. Later, with a go-ahead: delete the Fly app and Upstash, then remove `fly.toml`,
   `deploy.yml` and the Fly-only docs and code.

`/health` returns `version` (from `server/package.json`) and `sha` (the deployed commit's
first 7 characters). `dev` / `unknown` means the Worker was deployed by hand without
`--var APP_VERSION:… --var GIT_SHA:…`.

CI's `Cloudflare Worker` job typechecks, runs the Worker tests (`node --test`) and bundles
both environments with `wrangler deploy --dry-run`, so a bundling break fails the PR.

## First deploy

One-time setup, in order:

1. A Cloudflare account on Workers Paid ($5 a month; Containers need it in phase 5).
2. An API token (dashboard → My Profile → API Tokens → Custom) with *Workers Scripts: Edit*,
   *Containers: Edit* (the bot decision container's image is pushed to Cloudflare's
   registry on every deploy) and *Account Settings: Read* for that account. Store it as the repository secret
   `CLOUDFLARE_API_TOKEN`, and the account id as `CLOUDFLARE_ACCOUNT_ID`.
3. GitHub environments `staging` and `production`, each with the variable `WORKER_URL`:
   `https://eigennamen-staging.<account>.workers.dev` and
   `https://eigennamen.<account>.workers.dev` (`<account>` is the account's workers.dev
   subdomain).
4. The repository variable `DEPLOY_ENABLED` = `true`. Until it is set, every run of
   `deploy-cloudflare.yml` skips instead of failing.
5. Optional, for `/admin` and the metrics routes: the Worker secret `ADMIN_PASSWORD`
   per environment (`npx wrangler secret put ADMIN_PASSWORD --env staging`).

Each deploy builds the decision container's image with Docker on the GitHub runner
(the runner has Docker; the build downloads the numberbatch model, so a deploy takes a
few minutes longer than the Worker alone). `npm run dry-run` passes
`--containers-rollout=none` and needs no Docker.

The deployed game server runs with `NODE_ENV=production` (wrangler.toml) and refuses to
start without `CORS_ORIGIN`, which the workflow passes from `WORKER_URL`.

The next green CI run on `main` deploys staging. Check it:

```sh
curl -s https://eigennamen-staging.<account>.workers.dev/health
# {"status":"ok","version":"5.11.0","sha":"<7 chars>","environment":"staging","runtime":"cloudflare",…}
```

## Local development

```sh
cd cloudflare
npm install
npm run dev          # wrangler dev on http://127.0.0.1:8787 (standalone mode works)
npm run dev:multiplayer   # same, with /socket.io/ routed to the GameServer object
npm test             # Worker unit tests
npm run typecheck
npm run dry-run      # bundle both environments without credentials
npx wrangler tail --env staging   # live logs from staging
```

Rebuild the UI bundle first (`cd server && npm run build`) when frontend source changed,
because the Worker serves the committed `server/public/` as is.

To run the browser suite against the Worker, start `wrangler dev` on port 3000 with
multiplayer on and the E2E per-IP limits raised (wrangler `--var`s reach
`process.env`), then run Playwright with its own server disabled:

```sh
npx wrangler dev --port 3000 --var MULTIPLAYER:true --var NODE_ENV:development \
  --var ADMIN_PASSWORD:<any> --var SOCKET_IP_RATE_LIMIT_MULTIPLIER:50 \
  --var GLOBAL_IP_RATE_LIMIT_MAX:5000 --var MAX_CONNECTIONS_PER_IP:500
ADMIN_PASSWORD=<same> npx playwright test --config <a copy of playwright.config.js without webServer>
```

Restart `wrangler dev` after rebuilding the UI bundle or changing `build.mjs`; it keeps
serving the old asset list and bundle. `/api-docs` is the one route that doesn't work on
the Worker: swagger-ui-express serves its files from disk.
