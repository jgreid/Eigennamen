---
name: verify
description: Run Eigennamen's quality gates (tests, lint, format, typecheck, build) the way CI does, scoped to what changed. Use before committing, before opening a PR, or when asked to check that the repo is green.
---

# Verify a change

All commands run from `server/`. CI runs the same gates, so a green run here means a
green PR in almost every case (the exceptions are E2E, Docker and `npm audit`).

## 1. While iterating: only what you touched

- One test file: `npx jest --config jest.config.ts.js src/__tests__/<path>.test.ts`
- Tests related to changed files: `npx jest --config jest.config.ts.js --findRelatedTests <files>`
- Lint and format run automatically on every edit (the PostToolUse hook). If the hook
  reports ESLint errors, fix them before moving on.

## 2. Before committing: the four required gates

```bash
npm run typecheck && npm run lint && npm run format:check && npm test -- --silent
```

`npm test` takes about 90 seconds. If something fails, re-run only the failing suites
while fixing, then run the full suite once at the end.

## 3. Conditional gates

| You changed | Also run |
| ----------- | -------- |
| `src/frontend/**`, `public/index.html`, `esbuild.config.js` | `npm run build`, then commit the regenerated `public/js/**`, `public/index.html` and `public/service-worker.js` (the bundle is committed) |
| `src/scripts/*.lua`, `services/game/luaGameOps.ts` | the real-Redis Lua suite first, for a fast signal: `npx jest --config jest.config.ts.js src/__tests__/integration/luaScripts.test.ts` (part of `npm test`; needs `redis-server` on PATH) |
| `bots/engine.ts`, game rules | `npm run bots:parity` |
| `bots/strategies/**`, `bots/semantics/**` | `npm run bots:analyze -- --games 40` and compare with `main` |
| `package.json` / lockfile | `npm audit --omit=dev` must show no critical and no high advisories |
| Socket flows, setup screen, multiplayer UI | `npm run test:e2e:chromium` (Playwright; in Claude cloud sessions the browser is preinstalled, so skip `test:e2e:install`) |
| `tsconfig.test.json` or test typing | `npm run typecheck:test` and compare the error count with `main` (it must not go up) |

## 4. Report

Say which gates ran and their results, with the failing output if any. Never claim a gate
passed that you did not run, and never skip or weaken a test to get green.
