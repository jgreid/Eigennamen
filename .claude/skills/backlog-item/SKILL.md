---
name: backlog-item
description: Pick up and close an item from Eigennamen's docs/BACKLOG.md end to end (investigate, fix, regression test, ledger update, PR). Use when asked to work on the backlog, a review finding id (R17, P2-1, N27…), or "the next most important fix".
---

# Work a backlog item

1. **Choose.** Read `docs/BACKLOG.md`. Unless the person named an item, take the
   highest-severity `open` row in section 1, then 2, then 3. Prefer items that touch
   different files to any open PR.
2. **Understand.** Look the id up in its frozen ledger (the prefix table at the top of
   BACKLOG.md) for the root cause, file:line evidence and suggested test. Check the code
   is still as described; the ledgers can be stale. If the item is already fixed, mark
   it done with the evidence and stop.
3. **Test first.** Write a regression test that fails on the current code, next to the
   existing tests for that module (`src/__tests__/` mirrors `src/`). For Lua, use
   `__tests__/integration/luaScripts.test.ts` (real Redis) where possible.
4. **Fix** in the smallest change that keeps the CLAUDE.md invariants true. If you
   change an invariant, convention, command or env var, update CLAUDE.md as well.
5. **Verify** with the `verify` skill.
6. **Record.** In the same commit, set the row's status to `done (#PR)`, or move it to
   the Done log. New problems you find go in as new rows with the next free `R` id.
7. **PR.** One item, or one tight group of related items, per PR. The title names the
   ids (e.g. `fix(R17): size lock budgets above their inner ops`). The body follows
   `.github/pull_request_template.md` and says what the test proves.
