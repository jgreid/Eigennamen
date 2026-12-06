# LLM-Backed Bots (opt-in)

The strongest bot tier available: with a model configured, bots consult Claude
before each decision — the LLM **proposes**, and the existing deterministic
machinery **verifies**. This raises the ceiling that embeddings and tables
cannot reach (compositional, board-aware judgment), while every safety
guarantee stays enforced by code, not by the model.

## Enabling

```bash
# .env / deployment environment
ANTHROPIC_API_KEY=sk-ant-...        # standard Anthropic SDK credential chain
BOT_LLM_MODEL=claude-haiku-5-5      # naming a model turns the layer on
# BOT_LLM_TIMEOUT_MS=8000           # per-call budget (default 8000, min 1000)
# BOT_LLM_EFFORT=low                # thinking effort: low (default) | medium | high | off

# Per-seat overrides (fall back to BOT_LLM_MODEL; the value 'off' disables a
# seat). Clue proposals are quality-sensitive; guess scoring runs on every bot
# guess and is latency-sensitive — the classic split is sonnet clues + haiku
# guesses:
# BOT_LLM_MODEL_SPYMASTER=claude-sonnet-5-5
# BOT_LLM_MODEL_CLICKER=claude-haiku-5-5
```

Current models think before answering by default, so every call sends
`output_config.effort` (`low` unless `BOT_LLM_EFFORT` says otherwise; never
sent to the 4.5 generation and older, which reject it) and allows 4,000 output
tokens so a long think can't crowd out the JSON reply.

Unset `BOT_LLM_MODEL` (or remove the key) to turn it off. Nothing else changes:
strategies receive no advice and behave exactly as before, so tests and the
self-play harness stay deterministic.

### Production (Fly.io)

`fly.toml` ships `BOT_LLM_MODEL = "claude-haiku-5-5"` in `[env]`, so the layer is
one secret away from live:

```bash
fly secrets set ANTHROPIC_API_KEY=sk-ant-...   # restarts the machine; tier is live
```

Until the secret exists the layer stays dormant: the SDK client fails to
initialise, logs one warning (`Bot LLM advice disabled: Anthropic SDK/client
unavailable`), and bots play the embeddings tier as before. To disable, run
`fly secrets unset ANTHROPIC_API_KEY` (dormant again) or remove the
`BOT_LLM_MODEL` line from `fly.toml`.

### Choosing a model

Any current Claude model ID works (use the exact alias — no date suffixes).
Rules of thumb, priced per million tokens (Dec 2026):

| Model             | ID                  | $ in / out    | Fit                                                               |
| ----------------- | ------------------- | ------------- | ----------------------------------------------------------------- |
| Claude Haiku 5.5  | `claude-haiku-5-5`  | $0.10 / $0.50 | Shipped default — fast, cheap, broad pop culture knowledge        |
| Claude Sonnet 5.5 | `claude-sonnet-5-5` | $2 / $10      | Stronger clue composition at ~20× the cost                        |
| Claude Opus 5.5   | `claude-opus-5-5`   | $4 / $20      | Highest ceiling; brushes the 8 s timeout more often on big boards |

A call sends ~400–600 input tokens and returns a few hundred (thinking
included at low effort). A bot guess makes one call; a bot clue makes three
(proposals, the proposal read, the dry-run), four on a veto re-pick. A busy
game makes 30–50 calls: roughly **$0.01–0.03 per game on Haiku 5.5**, about
20× that on Sonnet 5.5.

If clue quality matters more than cost, give the spymaster seat Sonnet and
keep guesses on Haiku:

```bash
BOT_LLM_MODEL_SPYMASTER=claude-sonnet-5-5
BOT_LLM_MODEL_CLICKER=claude-haiku-5-5
```

## How it works

The live controller (`bots/botController.ts`) computes advice **asynchronously
before** each bot decision and passes it to the pure, synchronous strategy as
data (`BotContext.llm` — see `bots/llm/llmAdvice.ts`):

- **Spymaster**: the LLM proposes up to 6 clue candidates (word, number,
  intended targets). Proposals enter the standard candidate pool at the same
  choke point as generated candidates and face the SAME legality check,
  board-safety filter, assassin berth, and guesser-safety margins — a proposal
  the gates can't certify is simply never emitted. (Corollary: the layer works
  best with embeddings enabled, since the verifier scores generated
  candidates with the semantic backend.)
- **Proposal read** (`readProposals`, `withLLMProposalReads`): right after the
  proposals arrive, ONE more call asks a blind guesser (board words only, no
  key) how strongly each proposal points at every unrevealed card. The
  spymaster overlays that read on the backend for the proposal words only,
  taking the HOTTER of the two readers for every (proposal, card) pair. A link
  the backend can't see, typically pop culture (HOGWARTS → WIZARD + SCHOOL),
  can now clear the own-card margins, while every danger card is at least as
  hot as either reader says, so the halos and the assassin berth only get
  stricter. A read row that skips any card is dropped (an omission could hide
  the assassin), and a failed read leaves proposals on backend scoring alone.
  Generated candidates are never overlaid.
- **Clicker / advisor**: the LLM scores how strongly the current clue points at
  each unrevealed card (0–1). That read replaces backend retrieval as the
  primary ranking; the discipline layer (confidence floors, plausible-set
  noise, bonus-guess gates, persona knobs) still shapes the actual guess, so
  the difficulty ladder keeps meaning. LLM scores run hot relative to the
  backend scale the discipline floors were tuned on, so the `+1` bonus-guess
  floor is raised (`LLM_BONUS_FLOOR_BUMP`) whenever the ranking is LLM-scored —
  "tighter than the core, not merely plausible" holds on both scales.
- **Guesser dry-run** (`bots/llm/clueDryRun.ts`): after the spymaster picks its
  clue — from proposals or its own generation — ONE extra LLM call simulates
  the clicker's exact scoring call on that clue, and the resulting ranking is
  read with the key in hand. This closes the verifier/guesser asymmetry (the
  margins are certified against the semantic backend, but the guesser acting
  on the clue reads richer): if the assassin sits inside the engine's `number+1`
  guess grant the clue is **vetoed** (the word is burned via the no-repeat
  memory and the spymaster re-picks once); a wrong card sitting at the TOP of
  the ranking with real confidence (`DRYRUN_MISREAD_VETO_MIN_SCORE`) is vetoed
  too — the first guess lands on it whatever the number says and the bounce
  ends the turn, so no trim can save a clue that communicates the wrong card
  (live: CURVE for TRIANGLE+FORK, and the clicker took the opponent's
  SHOULDER first); a non-own card intruding inside the
  promise **trims** the number to the clean own-card prefix; a clean own-card
  prefix longer than the promise, each card read with real confidence,
  **raises** the number — the fix for the 1-clue treadmill. Any failure leaves
  the clue exactly as chosen; duet is exempt (dual keys don't fit the
  single-key walk). The call bills to the spymaster seat's model, falling back
  to the clicker's so clicker-only setups still get verified clues.
- **Desperation proposals**: when the opponent sits at match point (classic /
  match modes), a safe partial clue loses anyway, so the proposal prompt says
  so outright — the guesser must find ALL remaining own words this turn — and
  asks for clues bridging the full set. The proposals still face every
  deterministic gate; desperation never relaxes the assassin machinery.

Every failure mode — no key, timeout, refusal, malformed output — degrades to
`null` and the bot decides exactly as it does without the layer. The client
makes exactly **one attempt per decision** (SDK retries are disabled — the
default retry policy silently tripled a slow decision's worst case), so LLM
advice can slow a decision by at most the timeout; it can never stall or break
one.

## Cost and latency

One API call per bot guess ranking; three per bot clue (proposals, the
proposal read, the dry-run; four on a veto re-pick), with bounded output
(`max_tokens` 4k, low effort). Game pace naturally limits volume: a busy room makes a few calls per
minute. Bots already pause "to think", so a couple of seconds of latency reads
naturally; the timeout caps the worst case.

## Security notes

Board words and human clues are player-controlled text and are embedded in the
prompts (marked as game data to ignore instructions in). The blast radius is
bounded by construction: a spymaster proposal only ever ADDS a candidate that
must pass the deterministic gates, and guess scores only reorder a fixed set of
board indices — the LLM cannot name a card to reveal, exceed the board, or
bypass the assassin machinery. Advice for clickers/advisors derives from the
MASKED view only, as does the proposal read (no key information leaves the
server for those calls; the proposal and dry-run calls necessarily include
the key, as the spymaster legitimately sees it). A proposal read can only
raise relatedness, so a malicious read can at worst make a proposal look MORE
dangerous; it can lift a proposal's own-card pull, which the dry-run then
re-checks with the key.

## Measuring it

- `npm run bots:eval -- --norms <file>` — the human-association eval
  (docs/BOT_CLUE_LESSONS.md 2.7) grades the non-LLM semantic backends.
- Live play with `BOT_LLM_MODEL` set is the LLM layer's own proof; watch the
  server log for `Bot LLM advice call failed` warnings (one per failure kind)
  if bots seem to be ignoring it.
