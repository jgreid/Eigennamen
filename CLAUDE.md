# CLAUDE.md — working guide for Eigennamen

Eigennamen is a browser word game for remote groups, inspired by the classic two-team
spymaster word-guessing game (GPL v3.0). This file is what an AI assistant needs to work
in the repo safely. It deliberately avoids counts and long inventories that drift; the
code is the source of truth, and this file tells you where to look.

## What it is

- **Multiplayer** (default): Node 22+ / TypeScript, Express 5, Socket.io, Redis (Lua
  scripts for every atomic game op). Rooms, reconnection, spectators, history/replays,
  admin dashboard, PWA. Served from Cloudflare at https://eigennamen.tearsinrain.ai (R97
  cutover); the Fly.io app is a manual-only rollback until it is removed.
- **Cloudflare hosting**: Cloudflare Workers + Durable Objects (`cloudflare/`,
  [docs/CLOUDFLARE_MIGRATION.md](docs/CLOUDFLARE_MIGRATION.md), backlog §5a R91–R98).
  Production moved off Fly at cutover (R97); removing Fly code and docs is still open. Stage A runs
  the unchanged server in one Durable Object on a Redis emulator
  (`server/src/redisEmulator/`: keyspace, node-redis facade, a TypeScript twin per Lua
  script), so fixes land in `server/` as usual.
- **Standalone**: offline single-page mode; game state lives in the URL. Serve
  `server/public/` statically (`cd server/public && python -m http.server`) because the
  page loads `/js/...` and `/css/...` by absolute path; `file://` does not work.
- **Modes**: `classic` (labelled "Vintage"), `duet` (2-player co-op), `match`
  (labelled "Eigennamen": multi-round scoring). Rules in `shared/gameRules.ts`.
- **Roles** (five, kept in sync across `types/`, `setRole.lua`, `validators/playerSchemas.ts`
  and `player/schemas.ts`): spymaster, clicker, advisor, observer, spectator.
- **Clue numbers**: 1–9; `0` is the anti-clue ("avoid this"); `-1` (shown "U") is
  unlimited. Both 0 and U give `guessesAllowed = 0` (unlimited) on the engine side.
- **Languages**: en, de, es, fr (UI strings and word lists in `server/public/locales/`).
- **AI bots** (`server/src/bots/`): host-added players in spymaster/clicker/advisor seats
  who play through the same game ops as humans. Five difficulty rungs plus six personas;
  semantics fall back from embeddings (auto-detected vectors file) to a baked association
  table; optional Claude advice (`BOT_LLM_MODEL` + `ANTHROPIC_API_KEY`) where the model
  proposes and deterministic code verifies. Read `docs/INTELLIGENT_BOTS_SPEC.md` §11 before
  changing bot behaviour; tuning history is in `docs/BOT_CLUE_LESSONS.md`.

## Working rules

1. All commands run from `server/`. Before any PR, these must pass: `npm test`,
   `npm run lint`, `npm run lint:promises`, `npm run format:check`, `npm run typecheck`,
   `npm run typecheck:test`.
   Also run `npm run build` when you touch `src/frontend/` (the compiled bundle in
   `public/js/` is committed and must match the source). When you touch `cloudflare/`,
   run `npm run typecheck && npm test && npm run dry-run` there (CI's `Cloudflare Worker` job).
2. Open work lives in **[docs/BACKLOG.md](docs/BACKLOG.md)**. Pick items from there, and
   update the item's status in the same PR that closes it. The older ledgers
   (HARDENING / IMPROVEMENT / CODEBASE_REVIEW / REVIEW_2026-09) are frozen history; code
   comments cite their ids (`P0-3`, `B14`, `N1`, `R17`…), so look ids up there.
3. Every behaviour change ships with a regression test next to the existing ones
   (`src/__tests__/` mirrors `src/`). Never skip or weaken a test to get green.
4. Keep this file accurate. If you change a convention, invariant, command or env var
   described here, update it in the same PR.
5. `.claude/` holds the team setup: a hook that formats and lints every file you edit (fix
   what it reports), a session-start hook that installs dependencies, and skills
   `verify`, `backlog-item` and `dependency-upkeep`. Use them.
6. Merging to `main` auto-deploys Cloudflare **staging**; production deploys on a release
   (`release.yml` bumps the version, tags `v*` and deploys). Treat a merge as shipping:
   the next release takes everything on `main` to players.

## Commands (from `server/`)

```bash
npm install                 # deps (Node >= 22)
REDIS_URL=memory npm run dev  # dev server on :3000 with embedded Redis, no Docker
npm run dev                 # dev server against REDIS_URL (default redis://localhost:6379)
npm run redis:up / :down    # reuse a local Redis or manage a Docker one
npm run dev:bots            # dev server with embedding-backed bots (fetches model once)

npm test                    # backend + frontend Jest projects
npm run test:backend        # or test:frontend; add a path to run one file
npm run lint                # ESLint, --max-warnings 0
npm run lint:promises       # type-aware no-floating-promises (an unhandled rejection shuts prod down)
npm run format              # Prettier write (format:check to verify)
npm run typecheck           # backend + frontend tsc
npm run typecheck:test      # tsc over the backend and frontend test suites (CI-blocking)
npm run build               # tsc + esbuild + Lua copy (prebuild runs clean + typecheck)
npm run test:e2e            # Playwright (16 specs in e2e/); test:e2e:install first

npm run bots:analyze        # clue-giving diagnostics per persona
npm run bots:eval           # grade semantic backends against association norms
npm run bots:parity         # bot engine vs Lua game-op parity
npm run bots:train          # headless self-play
```

`package.json` has the rest (`loadtest`, `health`, `redis:inspect`, `bots:map`,
`bots:embeddings*`, `bots:associations -- --write`, `predeploy`, `setup`).

## Where things live (`server/src/`)

| Path | What |
| ---- | ---- |
| `index.ts`, `app.ts` | HTTP + Socket.io bootstrap; Express middleware, routes, Swagger |
| `config/` | env, constants barrel, `socketConfig.ts` (all event names), `gameConfig.ts`, `roomConfig.ts`, `securityConfig.ts`, `rateLimits.ts`, `errorCodes.ts`, Redis/memory mode |
| `socket/` | `connectionHandler.ts` registers handler groups; `contextHandler.ts` builds the pipeline; `safeEmit.ts`; `gameMutationNotifier.ts`; `handlers/` per domain |
| `services/` | all state mutations: `gameService` (+ `game/`), `roomService` (+ `room/`), `playerService` (+ `player/`), `timerService`, `gameHistoryService` (+ `gameHistory/`), `botService`, `auditService` |
| `scripts/*.lua` | atomic Redis ops, exported from `scripts/index.ts`, each with a KEYS/ARGV/Returns header |
| `validators/` | Zod schemas per domain (sanitize with `removeControlChars()`) |
| `errors/GameError.ts` | error hierarchy (see Conventions) |
| `bots/` | `botController.ts` (live driver), `engine.ts` (pure model), `strategies/`, `semantics/`, `llm/`, `harness/` |
| `redisEmulator/` | Cloudflare stage A: in-memory keyspace (`store.ts`), node-redis facade (`client.ts`), Lua twins (`twins/`), DO write-through (`persistence.ts`) |
| `frontend/` | vanilla TS UI compiled by esbuild into `public/js/`; store in `frontend/store/` |
| `shared/` | rules and validation used by both frontend and backend |
| `types/` | shared types; `socket-events.ts` is stale (backlog R31), so trust the Zod schemas and emit sites |
| `__tests__/` | Jest; `helpers/mocks.ts` and `helpers/mockRedisSetup.ts` hold the shared mocks |

`cloudflare/` (repo root): the Worker (`src/index.ts`, `headers.ts`, `health.ts`) and
the `GameServer` Durable Object (`src/gameServer.ts`: Socket.io and the Express app on the
emulator), the `BotDecider` embeddings container (`src/botDecider.ts`, running
`server/src/bots/deciderServer.ts` from the server image), `wrangler.toml` (production + `staging`), esbuild bundle (`build.mjs`: logger
shim, Lua inlined and `__dirname` defined by `bundleHelpers.mjs`), vitest tests in `test/`.
Server code must not start timers or rate limiters only at module load expecting
`public/` on disk: on Cloudflare there is no filesystem (the Worker serves `public/`).

Repo root: `docs/`, `scripts/` (dev, Fly, embeddings, maps), `fly.toml`,
`docker-compose.yml` (run compose and `fly` from the repo root, not `server/`),
`.github/workflows/` (`ci.yml`, `codeql.yml`, `deploy.yml`, `deploy-cloudflare.yml`, `release.yml`).

## Architecture in one screen

```
client event → Socket.io → rate limiter → Zod validation → player context → handler
             → service → Redis (Lua) → broadcast via safeEmit
```

- Handler factories in `contextHandler.ts`: `createPreRoomHandler` (no room yet),
  `createRoomHandler`, `createHostHandler`, `createGameHandler`, `createContextHandler`.
  Each wraps the handler in a timeout and re-syncs Socket.io room membership afterwards.
- `safeEmitTo{Room,Player,Players,Group}` never throw; they log and count failures.
- Game writes call `notifyGameMutation`, which the bot controller subscribes to.
- Locks: `utils/distributedLock.ts` `withLock(key, fn, { lockTimeout })` (Redis NX+EX).
  Lock keys include `game-create:`, `reveal:` (reveals, end turn, forfeit, abandon),
  `timer:`, `timer-expire:`, `timer-restart:`, `player-mutation:<sessionId>`,
  `host-transfer:`, `bot-manage:`. TTLs are set at each call site or in
  `securityConfig.ts`; grep `withLock(` before adding one, and see the invariant below.
- Redis: external (`redis://`/`rediss://`, production uses Upstash via Fly) or
  `REDIS_URL=memory` (spawns an embedded redis-server; single instance, data lost on restart).
- Frontend: no framework. Reactive `Proxy` store, an event bus, typed actions and
  selectors. Direct DOM; never `innerHTML` for user content.

### Scaling

Production runs exactly one Fly machine. Several pieces of coordination state (socket
rate limiting, the bot controller's in-flight guard, turn-timer timeouts, connection
counters) are in-process `Map`s. Do not scale past one instance until the multi-instance
items in the backlog (P2-x) are closed.

## Adding things

**Socket event**: name in `config/socketConfig.ts` → Zod schema in `validators/` →
handler in `socket/handlers/` using the right factory → register in the domain's handler
group (wired up in `socket/connectionHandler.ts`) → client handling in
`frontend/handlers/` → rate limit in `config/rateLimits.ts` → tests. Error events are
derived per domain (`<domain>:error`) in `rateLimitHandler.ts`. Worked example:
`docs/ADDING_A_FEATURE.md`.

**REST endpoint**: route in `routes/` (register in `routes/index.ts`), Zod validation,
logic in `services/`, Swagger in `config/swagger.ts`.

**Lua script**: `scripts/<name>.lua` with KEYS/ARGV/Returns header, export from
`scripts/index.ts`, typed wrapper in the service, test in
`__tests__/integration/luaScripts.test.ts` (real Redis) or with mocked `evalsha`. Then
its TypeScript twin in `redisEmulator/twins/` (registered in `twins/registry.ts`, which
won't typecheck without it) with cases in the matching `integration/luaTwins*.test.ts`.
Changing a script's behaviour means changing its twin in the same PR; the twin tests
compare both against real Redis. Inline Lua goes in `scripts/inline.ts`, not in a service.

**Game rule**: `shared/gameRules.ts` or `config/gameConfig.ts`, then `services/game/`,
then `frontend/game/`, then the bot engine (`bots/engine.ts`) and `npm run bots:parity`.

## Conventions

- Files camelCase, classes PascalCase, events `domain:action` (client→server) and
  `domain:pastTense` (server→client), error codes SCREAMING_SNAKE_CASE, CSS kebab-case.
- Prettier: 4 spaces, single quotes, semicolons, ES5 trailing commas, 120 columns.
- TypeScript: two compilers in `server/`. `@typescript/native` (7) does every type-check and
  build through `npm run tsc -- <args>`; the `typescript` alias (`@typescript/typescript6`) only
  feeds ESLint, ts-jest and ts-node, which need the old compiler API. Don't use `npx tsc`: both
  packages claim that name, so it can run either. Syntax new in 7 fails lint and tests until those
  tools support it; then drop the alias.
- ESLint: `no-explicit-any` is an error outside tests; unused vars warn (`_` prefix ignored).
- Errors: services throw `GameError` subclasses (`RoomError`, `PlayerError`,
  `GameStateError`, `ValidationError`, `RateLimitError`, `ServerError`, via their static
  factories such as `RoomError.notFound(code)`), never plain `Error`. Return `null` only for
  an expected "not found". Background work (audit, metrics, TTL refresh) logs and continues.
  The context handler turns thrown errors into client events; `errorHandler.ts` only
  passes the detail fields `roomCode, team, index, max, recoverable, suggestion, retryable`,
  and production Zod errors have field paths stripped. New error codes clients may see
  go in `SAFE_ERROR_CODES` plus a message in `frontend/handlers/errorMessages.ts`.
- Security: Zod at every entry point with NFKC normalisation; strict CSP (no
  `unsafe-inline`); logs truncate sessionIds to 8 chars and mask tokens and secrets;
  GitHub Actions pinned to commit SHAs.
- Tests: Jest projects `backend` (node) and `frontend` (jsdom) in `jest.config.ts.js`.
  Coverage thresholds are ratchets at the config root (Jest ignores them inside a
  project): raise them when coverage grows, never lower them. CI enforces them via
  `--coverage`. Mocks reset between tests (`clearMocks`, `restoreMocks`).

## Invariants — keep these true

These are contracts earlier fixes established. Breaking one usually reintroduces a bug
that has a regression test; the ids point into the frozen ledgers.

**Locks & concurrency**

- `withLock()` enforces an operation timeout 500ms shorter than the lock TTL, and cannot cancel the callback; size every `lockTimeout` to the sum of its inner Redis budgets, and every outer timeout to lock acquisition + that budget. Game paths derive both from `utils/lockBudgets.ts` (pinned by `lockBudgets.test.ts`); use it for new lock sites (HARDENING P0-3, R17)
- Disconnect and reconnect serialize through the `player-mutation:<sessionId>` lock, and `handleDisconnect` no-ops when a newer socket already owns the session — a zombie socket's late disconnect can't mark a reconnected player disconnected or transfer host away from them
- `addBot` and `removeBot` run under a per-room `bot-manage:` lock so simultaneous `bot:add` calls can't double-seat the same team+role and a remove can't interleave with an add's seat check
- The deferred room-sync path (`playerRoomSync` / `playerContext.updateSocketRooms`) guards `socket.join()`/`socket.leave()` on `socket.connected`, so a socket that disconnected mid-handler is not re-added to rooms
- `notifyGameMutation` runs each listener in its own try/catch — it fires synchronously inside game write paths, so a throwing listener must not abort the others or poison the committed mutation
- Once a game action's Lua op commits, its follow-up steps in `socket/handlers/gameActions.ts` (timer stop/restart, match-round finalization, history, TTL refresh) run through `afterCommit`, which logs and continues: a side-effect failure must not skip `game:over` or report a landed move as failed (R85)

**Redis / Lua contracts**

- Nullable fields in a Lua script's JSON _result_ are OMITTED, never encoded as JSON null: Upstash's Lua emulation (Fly.io managed Redis) drops null-valued object fields where real Redis's cjson emits null, which once made `revealResultSchema` reject every committed mid-game reveal. The TS schema maps absence back to null (`luaGameOps.ts`). Follow this contract for any new nullable Lua result field
- Every `tonumber(ARGV[])` call carries a fallback default or an explicit nil guard (R21; `luaScriptValidation.test.ts` checks every script); timestamps fall back to Redis `TIME`; `hostTransfer.lua` falls back to 24h TTL when a room key has no expiry
- `revealCard.lua`, `endTurn.lua`, and `submitClue.lua` reject mutations on a paused game atomically (`GAME_PAUSED`), independent of the handler's cached-state check; `pauseGame`/`resumeGame` emit `notifyGameMutation` so bots and clients react
- Game-state array mismatches (types vs revealed) throw `GameStateError.corrupted()` — never silently propagate truncated data
- The Redis-read `playerSchema` role enum MUST stay in sync with `setRole.lua`, `validators/playerSchemas.ts`, and the `Role` type (all five roles) — a missing role makes `getPlayer()` delete those records as corrupted; `safeTeamSwitch.lua` demotes all team-bound roles on a team switch
- `buildGameState` stamps `gameMode` for every mode (including `'classic'`) and `getGameStateForPlayer` always emits it, so the client never infers the mode
- Match mode: the resolved word pool persists on the game as `wordPool` and `startNextRound` draws each round's board from it (no 25-word reshuffle); the alternated starting team is forced into `generateBoardLayout` (`forceFirstTeam`) so the 9/8 counts stay consistent with `firstTeam`

**Timers**

- The expiry callback passes the observed `currentTurn` as the expected-team guard to `endTurn`, so a stale expiry that races a reveal/endTurn no-ops instead of double-flipping
- Expiry is compare-and-delete (Redis-authoritative): each armed timeout is stamped with its `endTime`, and `atomicExpireTimer.lua` signals `EXPIRED` only when the stored timer still matches and isn't paused — a stale timeout that fires after `addTime`/pause/restart can't delete a freshly-extended timer (A11)
- Timers survive a restart (R84): socket init calls `timerService.rearmTimersAfterRestart`, which scans `timer:*` and re-arms each running timer's local timeout (a past-due one fires at once, through the same compare-and-delete). Any new timer field the re-arm needs must be written by `startTimer`

**Identity & roles**

- Peer identity is opaque (N1): peers see only the derived 16-hex `playerId` (`player/publicId.ts`); `toPublicPlayer` strips `sessionId`/`lastIP`/`userId` from every peer-facing payload and `toPublicRoom` replaces the room's `hostSessionId` with `hostPlayerId` (R1) — never emit a raw `Room`; adopting a session at the socket handshake additionally requires the per-session `sessionToken` secret (`player/sessionAuth.ts`) delivered only to that client; peer-targeting payloads (`player:kick`, `bot:remove`, `spectator:approveJoin`) carry `playerId`, resolved via `findPlayerByPublicId`
- Anyone who has seen the unmasked board is locked out of role changes while a game is live: spymasters out of every change (P0-1), observers out of every change including stepping down to spectator (that reopened an observer → spectator → clicker laundering path). Free again at game over (`canChangeTeamOrRole`)
- Observers can talk only on the spectator channel while a game is live (R83): `chatHandlers` rejects their room/team chat with `OBSERVER_CHAT_LOCKED` and delivers spectator-channel messages to observers too; the client (`usesSpectatorChannel`) routes them there and refreshes on game start/end
- `game:reveal` requires an active clue — enforced in both `revealCard.lua` and the handler, distinct from the `guessesAllowed=0`-means-unlimited sentinel (P0-2)
- One holder per team seat survives reconnects (R4): `setRole.lua` lets a disconnected holder's seat be taken, so a returning human whose seat a connected human now holds is moved off it (`resolveReconnectSeatConflict`; a live game's ex-spymaster becomes an observer so the key they saw can't reach a clicker seat); a stand-in bot is evicted instead (P1-7)
- Host transfer prefers humans; a bot may hold host only as a placeholder so the room survives the last human's reconnect window, and `ensureRoomHasHost` (run on reconnect, resync, and join) displaces it as soon as any human is connected again — clearing the stale `isHost` flag and broadcasting `room:hostChanged` (reason `hostRepaired`)

**Bot driver** (gameplay contracts live in [docs/INTELLIGENT_BOTS_SPEC.md](docs/INTELLIGENT_BOTS_SPEC.md) §11.2)

- `botController` coalesces mutations that arrive mid-tick (`pending` → re-tick) so a notification landing between a tick's final state read and its exit isn't dropped (a dropped one stalls the bot); it re-verifies the seat (and the game identity) immediately before every apply — pace or no pace — so a removed/kicked bot can't land one last move, and `removeBot` takes the same `bot-manage:` lock as `addBot` (R19)
- A lost/corrupt bot config degrades to a default `intermediate` config with a warning instead of freezing the game behind a never-advancing turn indicator (B4); unknown presets and strategies resolve to working fallbacks
- `leaveRoom` tears the room down when no humans remain — bots never disconnect, so a bots-only room would otherwise linger until TTL
- `joinRoom` for a session that is still a member of another room leaves that room first (R5); `getPlayersInRoom` drops any member whose player hash points at a different room, so a stale member-set entry can never count as a live human or win host succession

**Frontend & I/O hygiene**

- Connection counts decrement on ALL disconnect paths (auth failure, registration failure, shutdown rejection) to prevent IP counter leaks
- Chat DOM is capped at 500 messages; keyboard shortcuts are suppressed in `contenteditable` (plus INPUT/TEXTAREA/SELECT); listener setup functions use guard flags so repeated calls don't accumulate listeners; a `renderBoard()` call during an in-progress render queues a forced full rebuild instead of silently skipping
- Rate-limit errors carry `recoverable`/`retryable` like every other error path; all user input is NFKC-normalized via `removeControlChars()`; logs truncate sessionIds to 8 chars and fully mask tokens, JWTs, secrets, and passwords

**Word lists**

- Multiplayer custom lists: `buildStartGameOptions()` forwards the host's active Settings-menu list on every `game:start` whenever `state.wordSource !== 'default'`; the client parser cap and the `game:start` Zod max both read `MAX_CUSTOM_WORD_LIST_SIZE` so the bounds can't drift apart
- Word-list library (A1): a client-side localStorage library (`frontend/wordListLibrary.ts`) — the app has no accounts and standalone mode is first-class, so it lives in the browser. A saved list's `wordListId`/`wordListName` travel as PROVENANCE (recorded on game/history, shown in the recap) — NOT a server-side selector; the words still travel in `wordList`. Per-list semantic-map selection by id is a documented future enhancement (`npm run bots:map --list-id`)


## Environment variables

`server/.env.example` documents the runtime set; the important ones:

| Variable | Notes |
| -------- | ----- |
| `REDIS_URL` | `redis://…`, `rediss://…` or `memory`. Default `redis://localhost:6379`; production requires it (Fly secret). |
| `JWT_SECRET` | Optional. Unset only warns; if set in production it must be ≥ 32 chars. There are no user accounts. |
| `ADMIN_PASSWORD` | Enables `/admin` and Basic auth on `/health/metrics*` in production. |
| `CORS_ORIGIN`, `TRUST_PROXY`, `ALLOW_IP_MISMATCH` | Wildcard CORS is rejected in production; trust proxy is auto on Fly. |
| `PORT`, `NODE_ENV`, `LOG_LEVEL`, `LOG_FORMAT` | Defaults 3000 / development / info. |
| `RECONNECT_TOKEN_TTL_SECONDS`, `MAX_CONNECTIONS_PER_IP`, `GLOBAL_IP_RATE_LIMIT_*`, `SOCKET_IP_RATE_LIMIT_MULTIPLIER`, `RATE_LIMIT_*` | Abuse limits. The E2E harness raises the per-IP ones because every browser shares one IP. |
| `BOT_EMBEDDINGS_PATH` | Vectors file; auto-detected, `off` forces the association table. |
| `BOT_SEMANTIC_MAPS_DIR` | Prepared maps for custom word lists (`docs/BOT_SEMANTIC_MAPS.md`). |
| `BOT_LLM_MODEL`, `BOT_LLM_MODEL_SPYMASTER`, `BOT_LLM_MODEL_CLICKER`, `BOT_LLM_TIMEOUT_MS`, `BOT_LLM_EFFORT`, `ANTHROPIC_API_KEY` | Opt-in LLM advice; any model var enables it (`docs/BOT_LLM.md`). `fly.toml` names `claude-haiku-5-5`, so production goes live once the `ANTHROPIC_API_KEY` secret is set. |
| `AUDIT_MAX_LOGS_PER_CATEGORY` | Audit entries kept per list (default and max 10000). Cloudflare sets 500: each list is one Durable Object storage value rewritten on every event. |
| `PUBLIC_ORIGINS` | Cloudflare only (`wrangler.toml`): the custom domains players use, accepted on top of the deploy's `CORS_ORIGIN` (WORKER_URL). Keep it in step with `routes` (`test/wranglerConfig.test.ts`). |
| `BOT_REMOTE_TIMEOUT_MS` | Cloudflare only: how long a bot waits for the embeddings decision container (`bots/remoteDecision.ts`, default 5000) before deciding locally. |

`BOT_EMBEDDINGS_WIDE` / `BOT_EMBEDDINGS_MODEL` are Docker build args (see `fly.toml`),
not runtime vars.

## Deploy, CI and health

- CI (`ci.yml`) on every push/PR: install → lint (+ promise lint, Prettier, script syntax) →
  typecheck → build (bundle-size budget) → tests on Node 22 and 24 with coverage →
  E2E (blocking smoke slice + full suite) → Docker build + Trivy → `npm audit` gate
  (fails on any critical or unknown high advisory in production deps) → `CI Passed`.
- `deploy-cloudflare.yml` deploys the Worker to `eigennamen-staging` after green CI on
  `main` (skips until the `DEPLOY_ENABLED` variable is set). Production
  (https://eigennamen.tearsinrain.ai, a Workers Custom Domain) deploys from a release:
  `release.yml` (manual dispatch: patch/minor/major) bumps `server/package.json`, tags
  `v*` and calls the deploy; a manual dispatch with `production` also works.
  `/health` on the Worker reports `version` and `sha`.
- `deploy.yml` (Fly.io `eigennamen`) is manual-only since cutover: a rollback path until
  the Fly app, Upstash and Fly-only code are removed (R97).
- Dependabot opens weekly grouped PRs for npm (`server/`, `cloudflare/`), Actions and Docker.
- Health: `/health`, `/health/ready`, `/health/live`, `/health/metrics`,
  `/health/metrics/prometheus` (metrics need Basic auth in production), plus `/api-docs`.

## Docs map

| Doc | Read when |
| --- | --------- |
| [docs/BACKLOG.md](docs/BACKLOG.md) | Choosing what to work on next |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Deeper data-flow and design rationale |
| [docs/SERVER_SPEC.md](docs/SERVER_SPEC.md) | Event and REST reference (partly stale, backlog R58–R60; trust the schemas) |
| [docs/TESTING_GUIDE.md](docs/TESTING_GUIDE.md) | Mocking Redis, E2E, coverage |
| [docs/ADDING_A_FEATURE.md](docs/ADDING_A_FEATURE.md) | End-to-end socket-event example |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md), [docs/BACKUP_AND_DR.md](docs/BACKUP_AND_DR.md) | Ops |
| [docs/CLOUDFLARE_MIGRATION.md](docs/CLOUDFLARE_MIGRATION.md) | The move to Workers + Durable Objects: architecture, deploys, first-deploy setup |
| [docs/INTELLIGENT_BOTS_SPEC.md](docs/INTELLIGENT_BOTS_SPEC.md) | Bot design and gameplay contracts |
| [docs/BOT_EMBEDDINGS.md](docs/BOT_EMBEDDINGS.md), [docs/BOT_SEMANTIC_MAPS.md](docs/BOT_SEMANTIC_MAPS.md), [docs/BOT_LLM.md](docs/BOT_LLM.md) | Bot semantic tiers |
| [docs/BOT_CLUE_LESSONS.md](docs/BOT_CLUE_LESSONS.md), [docs/BOT_NUANCE_PLAN.md](docs/BOT_NUANCE_PLAN.md) | Bot tuning history and plan |
| [docs/FEATURE_ROADMAP.md](docs/FEATURE_ROADMAP.md) | Product ideas |
| HARDENING_PLAN, IMPROVEMENT_PLAN, CODEBASE_REVIEW_PLAN, REVIEW_2026-09 (all in `docs/`) | Frozen review ledgers; look up ids cited in code |
| README, QUICKSTART, CONTRIBUTING(_QUICK), SECURITY, docs/SETUP_SCREEN_GUIDE, docs/WINDOWS_SETUP | Human-facing guides |
