# Cloudflare migration

Eigennamen is moving from Fly.io + Upstash Redis to Cloudflare Workers + Durable Objects,
the stack Trystero uses, so all of the owner's projects run on one platform. The Fly app
keeps serving players until cutover (backlog R97). Open phases are tracked in
[BACKLOG.md §5a](BACKLOG.md) (R91–R97).

## Target architecture

- **Worker** (`cloudflare/src/index.ts`): serves `server/public/` as static assets with
  the same security headers the Express app sets, answers `/health` with the build
  identity, serves the REST routes, and hands each WebSocket to its room's Durable Object.
- **Room Durable Object** (phase 2): one per room code, SQLite storage. It owns the room,
  players, game, chat and bots. A Durable Object handles one event at a time, so every game
  op is atomic in plain TypeScript: the Lua scripts, `withLock` and lock budgets go away.
- **Alarms** (phase 3): turn timers and room expiry. They persist across deploys, which
  retires the R84 re-arm path.
- **Transport** (phase 4): native WebSocket with the Hibernation API. Events keep their
  `domain:action` names inside a small JSON envelope with acks; the client keeps the
  Socket.io client's interface so the frontend handlers don't change.
- **Bots** (phase 5): strategies, personas and the association table run in the room
  object. Claude advice calls the Anthropic API with `fetch` (`ANTHROPIC_API_KEY` is a
  Worker secret). Word embeddings (about 2 GB of vectors, far over a Worker's 128 MB) run
  in a Cloudflare Container; bots fall back to the association table when it is cold or down.
- **History, replays, admin** (phase 6): a D1 database, plus a small registry object that
  lists live rooms for the admin dashboard.

## Deploys

| Trigger | Target |
| ------- | ------ |
| Green CI on `main` | `eigennamen-staging` Worker (`deploy-cloudflare.yml`) |
| Manual dispatch from `main` | staging or production |
| `v*` tag (from cutover on) | production |

`/health` returns `version` (from `server/package.json`) and `sha` (the deployed commit's
first 7 characters). `dev` / `unknown` means the Worker was deployed by hand without
`--var APP_VERSION:… --var GIT_SHA:…`.

CI's `Cloudflare Worker` job typechecks, runs the Worker tests (`node --test`) and bundles
both environments with `wrangler deploy --dry-run`, so a bundling break fails the PR.

## First deploy

One-time setup, in order:

1. A Cloudflare account on Workers Paid ($5 a month; Containers need it in phase 5).
2. An API token (dashboard → My Profile → API Tokens → Custom) with *Workers Scripts: Edit*
   and *Account Settings: Read* for that account. Store it as the repository secret
   `CLOUDFLARE_API_TOKEN`, and the account id as `CLOUDFLARE_ACCOUNT_ID`.
3. GitHub environments `staging` and `production`, each with the variable `WORKER_URL`:
   `https://eigennamen-staging.<account>.workers.dev` and
   `https://eigennamen.<account>.workers.dev` (`<account>` is the account's workers.dev
   subdomain).
4. The repository variable `DEPLOY_ENABLED` = `true`. Until it is set, every run of
   `deploy-cloudflare.yml` skips instead of failing.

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
npm test             # Worker unit tests
npm run typecheck
npm run dry-run      # bundle both environments without credentials
npx wrangler tail --env staging   # live logs from staging
```

Rebuild the UI bundle first (`cd server && npm run build`) when frontend source changed,
because the Worker serves the committed `server/public/` as is.
