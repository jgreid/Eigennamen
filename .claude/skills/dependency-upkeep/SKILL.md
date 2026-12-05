---
name: dependency-upkeep
description: Triage and land Eigennamen's Dependabot PRs and npm audit findings. Use for the weekly upkeep run, when the CI Security Audit job fails, or when asked to update dependencies.
---

# Dependency upkeep

Goal: `main` has no critical or high production advisories, and Dependabot PRs never
pile up. The CI `Security Audit` job fails a PR on any critical or unknown high advisory
in production deps, which means one vulnerable package on `main` makes every other
dependency PR fail too. That is how 15 PRs piled up in late 2026.

## 1. Survey

```bash
gh api 'repos/jgreid/eigennamen/pulls?state=open&per_page=100' \
  --jq '.[] | select(.user.login=="dependabot[bot]") | "\(.number) \(.title)"'
cd server && npm audit --omit=dev && npm outdated
```

For each open Dependabot PR, read its check runs
(`gh api repos/jgreid/eigennamen/commits/<head_sha>/check-runs`).

## 2. Decide

- **All checks green, patch/minor bump**: merge it if the person has allowed merges.
  Otherwise list it as ready.
- **Only `Security Audit` / `CI Passed` red**: the failure is probably another package's
  advisory on `main`. Do not merge one at a time. Make one combined PR (step 3).
- **Lint, typecheck or tests red**: the bump broke something. Fix it in a combined PR,
  or leave a comment explaining why it can't land yet.
- **Major version** (`redis`, `typescript`, `dotenv`, `@anthropic-ai/sdk` 1.x, …): never
  bundle it. Give it its own PR after reading the changelog for breaking changes, and
  add a BACKLOG.md row if it can't land now.

## 3. Combined PR

```bash
cd server
npm update                                   # within the existing ranges
# raise package.json floors to the installed versions, so Dependabot stops
# re-proposing the same bumps:
node -e 'const fs=require("fs");const p=require("./package.json");for(const k of ["dependencies","devDependencies"])for(const[n,r]of Object.entries(p[k]||{})){const m=r.match(/^([\^~]?)\d/);if(m)p[k][n]=m[1]+require("./node_modules/"+n+"/package.json").version}fs.writeFileSync("package.json",JSON.stringify(p,null,2)+"\n")'
npm install
npm audit --omit=dev                         # must be clean of critical/high
```

Check `package.json` `overrides` too: an override must not conflict with a direct
dependency's range, or CI's `npm ci` fails with `EOVERRIDE`. Use `"$pkg"` to make an
override follow the direct dependency. Prove the lockfile installs the way CI does:

```bash
rm -rf /tmp/citest && mkdir /tmp/citest && cp package.json package-lock.json /tmp/citest/
(cd /tmp/citest && npx -y npm@10 ci --ignore-scripts)
```

For an Actions-only Dependabot PR, take its workflow changes directly with
`git checkout <dependabot-branch> -- .github/workflows`. These are SHA pin bumps, so
check that every `uses:` stays pinned to a full SHA with a version comment.

Then run the `verify` skill, including `npm run build`: a new esbuild changes the
committed bundle hash. Open the PR, list the Dependabot PRs it supersedes in the body,
and close them after it merges, with a comment that links the combined PR.

## 4. Record

Update `docs/BACKLOG.md` (P3-4 row and the Done log) in the same PR.
