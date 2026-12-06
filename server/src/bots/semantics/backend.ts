/**
 * Pluggable semantic backend (§20 of the bots spec).
 *
 * A SemanticBackend scores how related two words are in [0, 1]. The default
 * `lexicalBackend` needs NO external assets — it uses character-bigram overlap
 * (Dice coefficient) as a floor heuristic. Embedding-backed implementations
 * (ConceptNet Numberbatch, fastText subword — see vectorBackend.ts) sit behind
 * this same interface; greedyClicker and embeddingSpymaster consume any backend
 * unchanged.
 */
import { normalizeClueWord } from '../../shared/gameRules';

/**
 * How a clue retrieves a word — the concreteness gradient (ledger lesson 16):
 * contents > members/parts > compounds > function/attribute. A 'content' edge
 * is a thing vividly INSIDE the clue's frame (Cinderella → SLIPPER); 'member'
 * and 'part' are taxonomic (ANIMAL → BEAR, tree → BARK); 'compound' is phrase
 * formation (whip + lash); 'function' and 'attribute' are what a thing does or
 * is like — the weakest, most misfire-prone retrieval path.
 */
export type EdgeKind = 'content' | 'member' | 'part' | 'compound' | 'function' | 'attribute';

/**
 * Per-edge channel data (Phase 2 of docs/BOT_NUANCE_PLAN.md — the keystone
 * widening). `strength` mirrors relatedness for the direct edge; `kind` is the
 * concreteness class above; `penetration` is fame-of-fact (ledger lesson 14):
 * the fraction of guessers who retrieve THIS edge at table speed — distinct
 * from word commonness (Hooke is a word many know; Hooke→SPRING is an edge few
 * retrieve). All channels optional: absent data must read as "no adjustment".
 */
export interface EdgeInfo {
    strength: number;
    kind?: EdgeKind;
    penetration?: number;
}

export interface SemanticBackend {
    readonly id: string;
    /** Relatedness of two words in [0, 1]. */
    relatedness(a: string, b: string): number;
    /**
     * Channel data for the DIRECT edge between a clue and a word, or null when
     * the backend has no per-edge record for the pair. Optional: only backends
     * with weighted edge data (v2 semantic maps) provide it; consumers must
     * treat a missing method, a null edge, and missing channel fields all as
     * "no signal, no adjustment".
     */
    edgeInfo?(clue: string, word: string): EdgeInfo | null;
    /**
     * Phrase/compound completion frequency of the pair in [0, 1] (either order:
     * "manta ray", "engine box"). This is the completion-entropy source (ledger
     * lesson 13): a compound reading is AUTOMATIC for a human guesser — it
     * competes with associative fit directly, whatever the model's relatedness
     * says. Optional; 0 or a missing method means "no phrase signal".
     */
    collocation?(a: string, b: string): number;
    /**
     * Whether relatedness(a, b) is backed by SEMANTIC knowledge (a table edge,
     * concept co-membership, a proper reading, a vector pair) rather than the
     * lexical (character-bigram) floor. The guesser side uses this to tell a
     * real read from a spelling coincidence: a lexical-floor score like
     * SUNDIAL→INDIA (0.60 raw) must never impersonate an informed pick.
     * Optional: a missing method means "provenance unknown, assume informed"
     * so a bare backend behaves exactly as before.
     */
    hasSignal?(a: string, b: string): boolean;
    /** Candidate clue words this backend knows about (spymaster vocabulary).
     *  Optional — backends without a fixed vocabulary (e.g. lexical) omit it. */
    vocabulary?(): string[];
    /**
     * Candidate clue words nearest the centroid of `words`, best first. This is
     * what lets a spymaster GENERATE board-specific clues (words near its own
     * cards) rather than only scoring a fixed vocabulary — the key to strong,
     * creative clues. Optional: backends without a vector space (table, lexical)
     * omit it, and the spymaster falls back to scanning vocabulary().
     */
    nearest?(words: string[], k: number): Array<{ word: string; score: number }>;
    /**
     * Asynchronously warm the nearest() cache for a batch of queries, yielding
     * the event loop between chunks so the up-to-16 full-vocabulary scans a first
     * clue decision triggers don't block every other room (E4). After it resolves,
     * the matching sync nearest() calls are cache hits. Optional: only a
     * scan-backed backend (vectors) implements it; without it callers skip the
     * warm-up and pay the sync scans as before. Idempotent — safe to call with
     * queries already cached.
     */
    prewarm?(queries: ReadonlyArray<{ words: readonly string[]; k: number }>): Promise<void>;
    /**
     * Prior in [0, 1] for how common/recognizable a word is (1 = everyday word,
     * → 0 = deep cut). The spymaster uses it to prefer clues anchored in SHARED
     * knowledge over idiosyncratic sub-associations — a rare clue word that the
     * model relates strongly may light up something entirely different in a
     * human guesser's head. Optional: backends without a frequency signal omit
     * it and the rarity penalty is skipped (treated as commonness 1).
     */
    commonness?(word: string): number;
    /**
     * The house-rule DISPLAY case for a clue word: a curated proper-reference key
     * in its canonical case ("CINDERELLA" → "Cinderella", "NASA" → "NASA"), else
     * the word unchanged. The clue-capitalization house rule makes case a signal
     * (mixed case = a specific reference), but a generated clue arrives normalized
     * (uppercase) from nearest(); this restores the reference's case at emit time
     * so it reads as the reference, not a legacy all-caps token (G2). Optional:
     * backends without a proper table (lexical) omit it and callers keep the word
     * as-is. Only ever changes CASE, so it never affects legality/board-safety.
     */
    displayCase?(word: string): string;
}

/** Character bigrams of an uppercased word (e.g. "FRUIT" -> FR,RU,UI,IT). */
function bigrams(word: string): string[] {
    const w = normalizeClueWord(word).replace(/\s+/g, '');
    if (w.length < 2) return w.length === 1 ? [w] : [];
    const out: string[] = [];
    for (let i = 0; i < w.length - 1; i++) {
        out.push(w.slice(i, i + 2));
    }
    return out;
}

/**
 * Lexical (orthographic) relatedness via the Sørensen–Dice coefficient over
 * character bigrams. Deterministic, asset-free, language-agnostic. This is a
 * weak proxy for true semantic association — it is the §20 "floor" fallback,
 * not a substitute for embeddings — but it makes greedyClicker deterministic
 * and runnable with no downloads.
 */
export const lexicalBackend: SemanticBackend = {
    id: 'lexical',
    relatedness(a: string, b: string): number {
        const ba = bigrams(a);
        const bb = bigrams(b);
        if (ba.length === 0 || bb.length === 0) return 0;
        // Multiset intersection size
        const counts = new Map<string, number>();
        for (const g of ba) counts.set(g, (counts.get(g) ?? 0) + 1);
        let overlap = 0;
        for (const g of bb) {
            const c = counts.get(g) ?? 0;
            if (c > 0) {
                overlap++;
                counts.set(g, c - 1);
            }
        }
        return (2 * overlap) / (ba.length + bb.length);
    },
};

/**
 * How strongly a clue actually RETRIEVES a board word for a human guesser: the
 * best of associative relatedness and phrase completion. A guesser completes
 * "engine ___" before they reason about categories (misfire class D in the
 * ledger — member-beats-compound), so every consumer that predicts or models
 * guessing behaviour must rank by this, not by relatedness alone. Exact no-op
 * for backends without a collocation channel.
 */
export function clueRetrieval(backend: SemanticBackend, clue: string, word: string): number {
    const rel = backend.relatedness(clue, word);
    if (!backend.collocation) return rel;
    return Math.max(rel, backend.collocation(clue, word));
}

/**
 * Damp applied to a retrieval score with NO semantic provenance (hasSignal
 * false) when ranking GUESSES. Raw bigram overlap peaks around 0.6 for
 * accidental lookalikes (SUNDIAL→INDIA), which outranks genuine table signal
 * (co-membership starts at 0.5); damped, spelling noise tops out well below
 * every real semantic read while still ordering the field when the backend
 * knows nothing at all (the least-bad forced first guess on an unknown clue).
 */
export const LEXICAL_GUESS_DAMP = 0.35;

/**
 * clueRetrieval for the GUESSER side (clicker ranking, advisor suggestions):
 * identical to clueRetrieval when the pair has semantic provenance, damped by
 * LEXICAL_GUESS_DAMP when the score is only the lexical floor. The damp is
 * deliberately NOT applied in the spymaster's danger modeling: there an
 * orthographic lookalike of the clue is a real hazard for a HUMAN guesser, so
 * the halo must keep its full width (relatedness/clueRetrieval stay raw).
 * Backends without hasSignal are never damped (provenance unknown).
 */
export function guessRetrieval(backend: SemanticBackend, clue: string, word: string): number {
    const score = clueRetrieval(backend, clue, word);
    if (score > 0 && backend.hasSignal && !backend.hasSignal(clue, word)) return score * LEXICAL_GUESS_DAMP;
    return score;
}

/**
 * Overlay a blind guesser's LLM read of specific clue words onto a backend
 * (BotLLMAdvice.proposalReads). For a (clue, board word) pair the read
 * covers, relatedness is max(backend, read): the union of what either reader
 * sees. That lets an LLM proposal the backend can't see the link for (a pop
 * culture reference such as HOGWARTS → WIZARD) clear the own-card margins,
 * while a danger card stays exactly as hot as the hotter reader says, so the
 * overlay can only tighten the halos and the assassin berth, never thin them.
 * Overlay pairs carry semantic provenance (hasSignal) and a read clue counts
 * as common (the proposer is told to use words a casual player knows, and
 * the read itself is the "will the guesser get it" test). Every other pair
 * and method falls through to the base backend unchanged.
 */
export function withLLMProposalReads(
    base: SemanticBackend,
    reads: ReadonlyMap<string, ReadonlyMap<string, number>>
): SemanticBackend {
    if (reads.size === 0) return base;
    const readOf = (a: string, b: string): number | undefined => {
        const ka = normalizeClueWord(a);
        const kb = normalizeClueWord(b);
        return reads.get(ka)?.get(kb) ?? reads.get(kb)?.get(ka);
    };
    const overlay: SemanticBackend = Object.create(base) as SemanticBackend;
    return Object.assign(overlay, {
        id: `${base.id}+llm-reads`,
        relatedness(a: string, b: string): number {
            const r = base.relatedness(a, b);
            const read = readOf(a, b);
            return read === undefined ? r : Math.max(r, read);
        },
        hasSignal(a: string, b: string): boolean {
            const read = readOf(a, b);
            if (read !== undefined && read > 0) return true;
            return base.hasSignal ? base.hasSignal(a, b) : true;
        },
        commonness(word: string): number {
            const own = base.commonness?.(word) ?? 1;
            return reads.has(normalizeClueWord(word)) ? Math.max(own, LLM_READ_COMMONNESS) : own;
        },
    });
}

/** Commonness floor for a clue word the LLM read covers (see above). */
export const LLM_READ_COMMONNESS = 0.8;

/** The backend used when no semantic asset is configured. */
export const defaultSemanticBackend: SemanticBackend = lexicalBackend;
