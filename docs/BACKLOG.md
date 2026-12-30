# Backlog — the single list of open work

This is the only place open work is tracked. It consolidates everything still open from
the four review ledgers (all now frozen history):

| Prefix | Frozen ledger | Look up details there |
| ------ | ------------- | --------------------- |
| `P*` | [HARDENING_PLAN.md](HARDENING_PLAN.md) | root cause, fix sketch, tests |
| `B* C* D* E* H*` | [IMPROVEMENT_PLAN.md](IMPROVEMENT_PLAN.md) | |
| `N*` | [CODEBASE_REVIEW_PLAN.md](CODEBASE_REVIEW_PLAN.md) | |
| `R*`, `I*` | [REVIEW_2026-09.md](REVIEW_2026-09.md) | file:line evidence for each finding |

**How to use it.** Pick an item, do it with a regression test, and in the same PR change
its status here (`open` → `done (#PR)`), or delete the row and add it to the Done log at
the bottom. New findings go in as new rows with the next free `R` id. Code comments cite
ledger ids, so never renumber. Severity: H / M / L.

## 1. Security and correctness

| Id | Sev | Item | Status |
| -- | --- | ---- | ------ |
| R17 | M | Lock budgets shorter than the inner operation (P0-3 invariant) | done: every `withLock` site is derived from or checked against `utils/lockBudgets.ts`. R17c sized the turn-timer locks (`timer:`, `timer-expire:` now covers endTurn's whole outer budget, `timer-restart:` was a flat 5s for work that waits on the `timer:` lock) and the disconnect `host-transfer:` lock (5 ops, not 3); the reconnect, cleanup and role-reset sites already covered their single/double ops (`lockBudgets.test.ts`, `disconnectHandler.test.ts`) |
| R18 | M | WATCH/MULTI transactions share one Redis connection, so isolation is not guaranteed; move the five WATCH paths into Lua | done for the game transactions (forfeit/abandon/pause/resume/finalize): `executeGameTransaction` commits via `compareAndSetGame.lua` (`luaScripts.test.ts` isolation test). Remaining: `updatePlayer`'s WATCH fallback, used only when its Lua call fails |
| R80 | M | `/api/health/metrics` and `/api/health/metrics/prometheus` (healthRoutes is also mounted under `/api`) skipped R2's strict limiter, so the scrypt-verified admin password could be brute-forced at the 100/min API rate | done: `strictLimiter` sits on the metrics routes themselves (`app.test.ts`) |
| R81 | M | Graceful shutdown armed its force-exit timer only after `cleanupSocketModule()` resolved; a throw or hang there left the process up (no Redis disconnect) until Fly's SIGKILL. Production also calls shutdown on every unhandled rejection | done: extracted to `src/shutdown.ts`, timer armed first, each step isolated (`shutdown.test.ts`) |
| R82 | L | No type-aware lint: a floating promise becomes an unhandled rejection, which shuts production down (`index.ts`). An ad-hoc `@typescript-eslint/no-floating-promises` + `no-misused-promises` run found ~40 hits, mostly `socket.join/leave` (sync with the in-memory adapter) and handled async timer/interval callbacks; none confirmed harmful | done: `npm run lint:promises` (`eslint.typed.config.js`) gates CI; intentional sites marked `void`. It found one real bug: `disconnectRedis`'s force-disconnect fallback called async `client.disconnect()` in a sync try/catch (`redisShutdown.test.ts`) |
| R84 | M | Turn timers stalled after every deploy: the timer lives in Redis but fires from an in-process `setTimeout`, and nothing re-armed it on the new machine (the stale sweep only walks the empty local map), so a live game's countdown hit zero and the turn never ended | done: `rearmTimersAfterRestart` scans `timer:*` at socket init and arms each running timer through the usual compare-and-delete expiry; paused timers stay for resume (`timerRearm.test.ts`, `socketIndex.test.ts`) |
| R85 | M | After a reveal/clue/endTurn committed, its follow-up steps (timer stop/restart, match-round finalization, history, TTL refresh) ran unguarded: a Redis blip in `stopTurnTimer` or `finalizeMatchRound` skipped the `game:over` broadcast (clients stuck on a finished game) and sent the actor an error for a move that landed | done: `gameActions.ts` runs each post-commit step through `afterCommit` (log and continue), so every broadcast still goes out (`handlers/gameActions.test.ts`) |
| R14 | L | `playerSchema.team` nullable but not optional; Upstash null-drop can make `getPlayer` fail | done (absent team reads as null; `playerService.test.ts`) |
| R4 | L | Two humans can end up holding one team's spymaster seat after a reconnect | done: a returning human whose seat a connected human took is moved off it (ex-spymaster of a live game → observer, else spectator) on both `room:reconnect` and same-room `room:join`; room gets `player:updated` + `SEAT_TAKEN_ON_RECONNECT` (`reconnectSeatConflict.test.ts`, `roomHandlersUnit`, `roomServiceExtended`) |
| R8 | M | Room `status` never leaves `'playing'`; REST and admin show idle rooms as playing | done: derived from the game key (`services/room/status.ts`; `routes.test.ts`, `adminRoutes.test.ts`). The stored field and the unused `ATOMIC_SET_ROOM_STATUS_SCRIPT` remain (R32) |
| R13 | L | Offline queue can replay `game:endTurn` into a later turn after reconnect | done: `game:endTurn` is no longer queued offline (`socket-client-connection.test.ts`) |
| R10 | L | Stale match scoreboard after leaving a match room | done: scoreboard shows only in multiplayer and is refreshed on leave (`scoringExtended.test.ts`, `multiplayerSync.test.ts`); `state.gameMode` still defaults to `'match'` in standalone |
| R3 | L | Static `public/admin.html` served unauthenticated (UI shell only; API is guarded) | done: `/admin.html` redirects to the guarded `/admin` (`app.test.ts`) |
| R21 | L | `tonumber(ARGV[])` without fallbacks in 14 Lua scripts | done: TTLs/limits default to the config values, timestamps fall back to Redis `TIME`; `luaScriptValidation.test.ts` statically checks every script |
| R20 | L | Unbounded `phraseVecCache` in `semantics/vectorBackend.ts` | done: FIFO-bounded at 4096 via `utils/boundedMap.ts` (`boundedMap.test.ts`) |
| R23 | L | `pubSubHealth.ts` removes the Redis error loggers | done: re-attach removes only its own listeners (`pubSubHealth.test.ts`) |
| R15 | L | `app-fallback.js` 3 s watchdog wipes caches on a slow first load | done: waits 10 s, then keeps waiting while the document is loading (max 30 s) (`appFallback.test.ts`) |
| P3-2 | L | Field allowlist in `updatePlayer.lua` | open |
| B8 | M | Embedded redis-server child orphaned on startup-failure and forced-shutdown paths | done: a process `exit` hook SIGKILLs the child (`redisShutdown.test.ts`) |

## 2. Maintainability and test signal

| Id | Sev | Item | Status |
| -- | --- | ---- | ------ |
| R78 | M | Jest `coverageThreshold` sits inside each project config, where Jest ignores it ("not supported in an individual project configuration"), so the documented 80/75/85/80 and 70 thresholds are not enforced | done: moved to the root as ratchets (backend 87/77/84/88, frontend 87/72/78/89) |
| R79 | M | Full E2E suite flaked intermittently ("mp-indicator never goes active" in multiplayer specs). Root cause: every browser context comes from 127.0.0.1, so `room:create`'s per-IP cap (5/min x 3 = 15) tripped; `NODE_ENV=test` logs errors only, which hid the rate-limit warnings | done: `SOCKET_IP_RATE_LIMIT_MULTIPLIER` knob (default 3, min 1; `rateLimit.test.ts`), raised in the E2E job and Playwright `webServer`, E2E server logs at warn and uploads on failure. Residual `bot-lifecycle.spec.js` flake: its own waits sum to ~75s but it ran under the 30s default test timeout; now `test.setTimeout(90000)` |
| N27b | L | Frontend test suites (`src/__tests__/frontend/**`) are still not type-checked; add a config extending `tsconfig.frontend.json` | done: `tsconfig.frontend-test.json`, run by `typecheck:test` (CI-blocking). 98 errors fixed; the real drift it found: the client's role types (`EigennamenPlayer`, `ServerPlayerData`, socket-client `Player`) lacked `advisor`/`observer`, and tests used the stale `guesser`/`player` roles, string clues and a zero-arg `forfeitGame()` |
| R76 | L | `GameState.history` entries don't satisfy `gameHistory`'s `HistoryEntry` (forfeit `winner` is `null` vs `undefined`); tests cast around it in `luaScripts.test.ts` | open |
| R77 | L | Duet `'green'` cards are outside the `CardType` union (see `luaGameOps.ts:135`); tests cast | open |
| P3-1 / H3 | L | Decompose `gameService.ts` (match rounds → `services/game/matchRounds.ts`) and `bots/strategies/spymasters.ts` | open |
| R30 | M | Server handlers with no client emitter and vice versa (timer controls, ready check, reconnection token); wire or delete | open |
| R31 | L | `types/socket-events.ts` is stale; regenerate from schemas or delete | open |
| R32 | L | Exported but never called helpers; delete | open |
| R33 | L | Dead CSS selectors | open |
| R34 | L | Release workflow pushes with `GITHUB_TOKEN` (suppresses CI); other build/CI hygiene | open |
| R35 | L | Compiled frontend is committed; decide keep (and check in CI) or build-only | open |
| R36 | L | Minor convention breaks (plain `Error` in `sessionAuth.ts`, per-request admin login audit, …) | open |
| R22 / P2-4 | L | Lua keys built outside `KEYS[]`; only matters for Redis Cluster (deferred) | deferred |
| E1 | L | Full word pool persisted in the game blob and re-serialised on every op | open |
| E2 | L | `getPlayerContext` parses full game state for every event (lazy getter half open) | partial |
| D5 | L | Load tests never exercise the reveal/clue hot path (k6 rework) | partial |
| D7 | L | `dev-bots.mjs` download has no stall timeout | open |
| B15 | L | Dependabot does not cover the root `docker-compose.yml` | open |
| P3-3 | L | Drop unused `pull-requests: write` from `release.yml` | open |
| P3-4 | L | Dependency upkeep: majors still pending are `redis` 6 (minor/patch done in #627; `dotenv` 18 and `@anthropic-ai/sdk` 1.x done; TypeScript 7 compiles and type-checks the server, with a TypeScript 6 alias kept for ESLint, ts-jest and ts-node until they support 7) | open |

## 3. Frontend quality (a11y, i18n, PWA)

| Id | Sev | Item | Status |
| -- | --- | ---- | ------ |
| R24 | H | Modal overlays lack `role="dialog"`, `aria-modal`, `aria-labelledby` | done (`ensureDialogSemantics` in `ui.ts openModal`; `ui.test.ts`) |
| R25 | M | Board ARIA grid has no rows; 25 Tab stops | open |
| R26 | M | Shortcuts overlay never takes focus; shortcuts fire underneath | open |
| R27 | M | Server-error toasts and nickname validation are English in every locale | partial: the home/setup screen (labels, hints, buttons) was English in every locale and is now translated (`setup.*` keys). Server-error toasts and nickname validation are still open |
| C7 | M | `t()` English fallback dead for non-English users | open |
| C9 | L | Bot persona names untranslatable in the add-bot picker | open |
| R28 | L | PWA manifest/theme mismatch, no maskable icon, locale word lists not precached | open |
| R29 | L | Event-bus "max 50" is a warning, hardcoded 9/8 card counts | open |
| R86 | H | A shared `/?room=<code>` link started a throwaway local game whose URL rewrite (`url-state.ts`) erased the room code before `checkURLForRoomJoin()` read it, so invitees never saw the Join dialog; the copy button copied only the bare code | done: invite links keep the setup screen as backdrop and open the Join dialog (`isRoomJoinURL`), every join reveals the game via `sessionStart.ts`, the copy button copies a full invite link (`setupScreen.test.ts`, `multiplayer.test.ts`, `multiplayerUIExtended.test.ts`, E2E `multiplayer.spec.js` "Invite links") |
| R87 | M | Phone home screen: Host/Join/Local cards overflowed their grid cells and overlapped neighbours; desktop sidebar clipped the Observe role button to "Obs" | done: setup cards get `min-width/min-height: 0` (taller cards under 480px); the role row sizes buttons to their labels and wraps |
| R88 | M | On a phone the board starts below the fold (controls, room bar and chat stack above it), and creating a room started a game under three stacked toasts | partial: the host now gets a "room ready" panel (invite link with copy/share, one-click "fill empty seats with bots" that seats the host as a Clicker, How to play) and the routine setup toasts are hushed (`roomReady.ts`; `roomReady.test.ts`, E2E `first-run.spec.js`); the home screen links How to play. Open: a board-first phone layout |
| R89 | M | Room names were host-typed (3+ chars), with no lock; easy names (`game-night`) collide or let strangers in | partial: a blank Room ID now gets a generated `xxx-xxx` code from an unambiguous alphabet (~887M codes), retried on collision; typed names still work (`roomCode.ts`; `roomCode.test.ts`). Open: a host "lock room" toggle on top of spectator approval |
| R90 | M | Bots are English-only semantically (one map, `default-en`); de/es/fr boards fall back to weak associations. The LLM layer is the cheapest route to multilingual bots | open |

## 4. Documentation drift

CLAUDE.md was rewritten on 2026-12-05 and its share of R40, R41, R44, R45, R49, R52–R57
is done. The remaining items are in the other docs.

| Id | Item | Status |
| -- | ---- | ------ |
| R40–R51 | Cross-document contradictions (lock TTLs, clue 0/U semantics, working dir, "horizontal scaling", JWT, counts, roles, SECURITY.md limitations) outside CLAUDE.md | open |
| R58–R60 | SERVER_SPEC.md payloads and REST list wrong; regenerate from `validators/` and emit sites | open |
| R61–R70 | ARCHITECTURE, ADDING_A_FEATURE (teaches a `sessionId` leak), TESTING_GUIDE, DEPLOYMENT, BACKUP_AND_DR, WINDOWS_SETUP, SETUP_SCREEN_GUIDE/QUICKSTART, CONTRIBUTING, server/README, .env.example | open |
| R71–R75 | Bot docs and FEATURE_ROADMAP drift | open |

## 5. Multi-instance readiness (only before running more than one machine)

| Id | Item | Status |
| -- | ---- | ------ |
| P2-1 | Redis-backed socket rate limiting | open |
| P2-2 | Turn-timer liveness across instances (safety half shipped as A11) | partial |
| P2-3 | Redis-back the bot controller guard, `botRoomCache`, advisor de-dup and connection tracker | open |
| P2-5 | Enforce the one-machine rule in `fly.toml` or `deploy.yml` | open |

## 5a. Cloudflare migration (Jeff's decision, 2026-12-17)

Move hosting from Fly.io + Upstash Redis to Cloudflare Workers + Durable Objects, the
stack Trystero uses. Plan and rationale: [CLOUDFLARE_MIGRATION.md](CLOUDFLARE_MIGRATION.md).
The Fly app serves players until R97 (cutover). Stage A runs the existing server in one
Durable Object through adapters (Redis emulator, Socket.io endpoint); stage B (R98)
splits rooms into their own objects, which also makes the section 5 items moot.

| Id | Phase | Item | Status |
| -- | ----- | ---- | ------ |
| R91 | 1 | `cloudflare/` Worker: static UI with the Express security headers, `/health` version + commit, CI dry-run job, gated `deploy-cloudflare.yml` (main → staging) | done (#660) |
| R92 | 2 | TypeScript twin of every Lua script (`redisEmulator/twins/`), each matched against real Redis branch by branch; Worker bundles shared server code | done (#664) |
| R93 | 3 | Redis emulator for the Durable Object: keyspace, node-redis facade (`eval` via twins, WATCH/MULTI, SCAN), write-through to DO storage, Lua inlined in the Worker build; services differential test vs real Redis | done (#664) |
| R94 | 4 | Socket.io (engine.io v4) wire protocol on a Durable Object WebSocket, so the browser client is unchanged; Playwright suite against `wrangler dev` | done (#664): `edgeSocket/engine.ts`; with R95's REST routes all 177 specs pass on `wrangler dev` |
| R95 | 5 | `GameServer` Durable Object running the socket handlers, services, timers (alarm re-arm) and bots; REST routes in the Worker | done: the object runs the handlers, services, bots (association table) and the Express app (REST, admin, CSP reports, metrics) with write-through storage (#664, this PR); its alarm wakes it for the next turn-timer deadline; server modules load in the constructor (no global-scope timers). `/api-docs` doesn't work there (swagger-ui reads from disk) |
| R96 | 6 | Embeddings in a Cloudflare Container with table fallback; LLM advice via `fetch`; history/replays/admin on the emulator | done in code: history, replays and admin run on the emulator (R95); the default-list semantic map is bundled into the object; the Anthropic SDK is bundled and `BOT_LLM_MODEL` is set, so advice goes live with the `ANTHROPIC_API_KEY` Worker secret; bot decisions go to the `BotDecider` embeddings container (`durable_object` scheduling policy) with local fallback; adding a bot wakes it early and players see a notice while it warms. Needs a first deploy to verify on Cloudflare (token with Containers: Edit). D1 for history stays later |
| R97 | 7 | Staging soak, production on a `v*` tag, domain switch, then remove Fly, Upstash and Fly-only code and docs (needs Jeff's go-ahead) | in progress: Jeff's go-ahead 2026-12-19; production turned on at https://eigennamen.tearsinrain.ai (custom domain), deployed by a release; Fly's deploy is manual-only. Left: first production release, Fly scaled to zero, then removing Fly, Upstash and Fly-only code and docs |
| R98 | 8 | Split into one Durable Object per room; retire the emulator layer piece by piece | open |

Adversarial review of the Cloudflare port (2026-12-19, after the v5.12.0 cutover):

| Id | Sev | Item | Status |
| -- | --- | ---- | ------ |
| R99 | H | Production refused every socket from eigennamen.tearsinrain.ai: the game server's only allowed origin was the deploy's `WORKER_URL`, which still named workers.dev | done (#671): `PUBLIC_ORIGINS` in `wrangler.toml` (kept in step with `routes` by `test/wranglerConfig.test.ts`) is added to `CORS_ORIGIN` in the GameServer constructor, so the custom domain is accepted whatever `WORKER_URL` says |
| R100 | M | The post-deploy check only read `/health`, which the Worker answers itself: a game server that fails to start or refuses the page's origin deployed green | done (#671): `cloudflare/scripts/smoke.mjs` also checks a REST answer from the object and a Socket.io CONNECT with `Origin` set, for `WORKER_URL` and every `PUBLIC_ORIGINS` entry |
| R101 | M | Audit lists are single storage values rewritten on every push/trim/expire; at the 10,000-entry cap each refused socket (unauthenticated, repeatable) serialized and wrote ~20 MB on the one object hosting every room | done (#671): `AUDIT_MAX_LOGS_PER_CATEGORY` (can only lower the cap), 500 on Cloudflare (`auditService.test.ts`) |
| R102 | L | A turn-timer key that outlived its deadline (failed expiry callback) made the alarm re-fire immediately in a loop until the stale sweep or TTL removed it | done (#671): a past-due deadline is re-checked `PAST_DUE_RECHECK_MS` later (`gameServer.test.ts`) |
| R103 | L | When the GameServer or BotDecider object threw (restart, reset, overload) the Worker returned the runtime's HTML error page | done (#671): JSON 503 `GAME_SERVER_UNAVAILABLE` / `BOT_DECIDER_UNAVAILABLE`, `retryable: true` (`worker.test.ts`) |
| R104 | M | Write-through flushes after every Redis command, so a game action writes the same keys several times and each list/zset push rewrites the whole value; `info()` (health, admin) serializes the entire keyspace. Coalesce to one flush per event (keeping the output-gate guarantee) and size `info()` incrementally | open |
| R105 | M | `/health/ready` is the Worker's own answer and stays green when the GameServer object cannot start; uptime monitors can't see an outage. Forward it to the object (with a short timeout) when MULTIPLAYER is on | open |
| R106 | L | A missing static file with an extension (`/js/missing.js`) gets the SPA page with HTTP 200 (`not_found_handling`), which a stale cached page then fails to run under `nosniff`; answer 404 for asset-like paths | open |
| R107 | L | Per-IP limits (connections, auth failures, REST) key on the full address; on IPv6 one client controls a whole /64. Key IPv6 by its /64 prefix | open |
| R108 | L | The emulator's WATCH set is shared by every concurrent operation in the object (like R18's remaining `updatePlayer` fallback on Redis); retire that fallback or scope WATCH per call | open |
| R109 | L | `/api-docs` loads its HTML but swagger-ui reads its assets from disk, which the object doesn't have; bundle them, serve from the Worker's assets, or drop the route on Cloudflare | open |
| R110 | M | The R100 smoke check could not reach the custom domain from GitHub's runners: the tearsinrain.ai zone's Bot Fight Mode answers them 403, and wrangler had turned production's workers.dev address off once a route existed | done (this PR): `workers_dev = true` for production; the deploy smoke-checks the workers.dev address wrangler prints, sending each player origin (`WORKER_URL`, `PUBLIC_ORIGINS`) as `Origin` |

## 6. Product ideas

Prioritised in [REVIEW_2026-09.md §4.2](REVIEW_2026-09.md) and
[FEATURE_ROADMAP.md](FEATURE_ROADMAP.md). Suggested first: I1 daily seeded puzzle + I2
shareable result card, then I3 "why this clue" coaching and I4 adaptive teammate
modelling, then I8 room deep links and I7 PWA install polish.

| Id | Sev | Item | Status |
| -- | --- | ---- | ------ |
| R83 | L | Product question: observers see the unmasked board but can post to room-wide chat (and spymasters can chat with their team), so the key can leak by chat. Real-table rules forbid it; the app relies on etiquette. Options: block observer room chat while a game is live, or leave as is | done: observers are limited to spectator chat while a game is live (`OBSERVER_CHAT_LOCKED`), spectator-channel messages reach observers; spymaster team chat left to etiquette |

## Done log

| Date | Items | PR |
| ---- | ----- | -- |
| 2026-12-05 | Combined dependency/security bump (P3-4 minor/patch; 15 Dependabot PRs) | #627 |
| 2026-12-05 | CLAUDE.md rewrite, this backlog, ledgers frozen | #628 |
| 2026-12-05 | N27: backend test type errors 3,471 → 0, `typecheck:test` gates CI; fixed a stale `guesser` role fixture, a drift-guard fixture missing `wordListName`/`endReason`, and a semantic test that would crash on weighted edges | (step 5 PR) |
