/**
 * Bot decisions made by another process (Cloudflare migration R96).
 *
 * The strongest semantic tier, word embeddings, needs a few hundred MB of
 * vectors: more than a Cloudflare Durable Object holds. There the game server
 * hands each bot decision to a container that runs this same bot code with the
 * vectors loaded (`deciderServer.ts`), through a function installed with
 * `setRemoteBotDecider`. Everything the decision depends on travels in the
 * request (the game, the seat, the bot's config and the per-decision seed, the
 * LLM advice the controller already fetched), and the container answers with
 * the action `playOneAction` would return there.
 *
 * Remote decisions only ever ADD strength: with no decider installed, or when
 * it fails, times out or answers nonsense, `decideRemotely` returns null and the
 * controller decides locally exactly as before (map/table backend).
 */
import type { GameMode } from '../shared/gameRules';
import type { GameState, Player } from '../types';
import type {
    BotAction,
    BotClickerView,
    BotContext,
    BotLLMAdvice,
    BotSeatMemory,
    LLMClueProposal,
} from './strategies/types';
import type { AdvisorContext, GuessSuggestion } from './strategies/advisor';

import logger from '../utils/logger';
import { getSemanticBackend } from './semantics/selectBackend';
import { resolveClicker, resolveSpymaster } from './strategies/registry';
import { suggestGuesses } from './strategies/advisor';
import { resolveSkill } from './presets';
import { makeRng } from './rng';
import { playOneAction, prewarmSpymasterClues } from './playOneAction';

/** BotLLMAdvice with its Maps as entry lists, so it survives JSON. */
export interface WireLLMAdvice {
    clueProposals?: readonly LLMClueProposal[];
    proposalReads?: Array<[string, Array<[string, number]>]>;
    guessScores?: Array<[string, number]>;
}

/** A spymaster or clicker move. */
export interface ActionRequest {
    kind: 'action';
    game: GameState;
    seat: Player;
    strategyId: string;
    skillPreset: string;
    /** The per-decision seed (skill jitter and the strategy's rng). */
    seed: number;
    gameMode: GameMode;
    memory?: BotSeatMemory;
    guesserTemperature?: number;
    llm?: WireLLMAdvice;
}

/** An advisor's guess suggestions for its team. */
export interface SuggestRequest {
    kind: 'suggest';
    view: BotClickerView;
    /** Absent when the advisor's config was lost: suggestGuesses' defaults. */
    skillPreset?: string;
    seed: number;
    max: number;
    ownRemaining?: number;
    guessScores?: Array<[string, number]>;
}

export type DecisionRequest = ActionRequest | SuggestRequest;

export type RemoteBotDecider = (request: DecisionRequest) => Promise<unknown>;

/** Starts the remote decider if it sleeps; resolves true when it is ready now. */
export type RemoteDeciderWaker = () => Promise<boolean>;

let decider: RemoteBotDecider | null = null;
let waker: RemoteDeciderWaker | null = null;
/**
 * Whether the last remote attempt (or wake check) found the decider asleep or
 * unreachable: bots are playing on the local fallback until it answers. Drives
 * the players' "smart bots are waking up" notice (botController).
 */
let waking = false;

/** Install (or with null, remove) the remote decider, and optionally its waker. */
export function setRemoteBotDecider(fn: RemoteBotDecider | null, wake: RemoteDeciderWaker | null = null): void {
    decider = fn;
    waker = fn ? wake : null;
    waking = false;
}

/** True while bots are deciding locally because the remote decider is asleep or down. */
export function isRemoteDeciderWaking(): boolean {
    return decider !== null && waking;
}

/**
 * Start the remote decider ahead of the first bot move (a bot was just added).
 * Resolves true when it is ready, false while it wakes, null when there is no
 * remote decider (Fly) or no waker. Never throws.
 */
export async function wakeRemoteDecider(): Promise<boolean | null> {
    if (!decider || !waker) return null;
    try {
        const ready = await waker();
        waking = !ready;
        return ready;
    } catch (err) {
        logger.warn('Waking the remote bot decider failed', {
            error: err instanceof Error ? err.message : String(err),
        });
        waking = true;
        return false;
    }
}

export function hasRemoteBotDecider(): boolean {
    return decider !== null;
}

const DEFAULT_TIMEOUT_MS = 5000;

function timeoutMs(): number {
    const raw = Number(process.env.BOT_REMOTE_TIMEOUT_MS);
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TIMEOUT_MS;
}

export function adviceToWire(llm: BotLLMAdvice | undefined): WireLLMAdvice | undefined {
    if (!llm) return undefined;
    return {
        ...(llm.clueProposals && { clueProposals: llm.clueProposals }),
        ...(llm.proposalReads && {
            proposalReads: [...llm.proposalReads].map(([clue, reads]) => [clue, [...reads]]),
        }),
        ...(llm.guessScores && { guessScores: [...llm.guessScores] }),
    };
}

export function adviceFromWire(wire: WireLLMAdvice | undefined): BotLLMAdvice | undefined {
    if (!wire) return undefined;
    return {
        ...(wire.clueProposals && { clueProposals: wire.clueProposals }),
        ...(wire.proposalReads && {
            proposalReads: new Map(wire.proposalReads.map(([clue, reads]) => [clue, new Map(reads)])),
        }),
        ...(wire.guessScores && { guessScores: new Map(wire.guessScores) }),
    };
}

/**
 * Make the decision here, with this process's semantic backend: what the
 * container runs for each request. Matches the controller's local path (same
 * skill, strategy, seed and rng), with the spymaster's nearest() cache warmed
 * off the event loop first (E4).
 */
export async function decideLocally(req: DecisionRequest): Promise<BotAction | GuessSuggestion[]> {
    if (req.kind === 'suggest') {
        const skill = req.skillPreset ? resolveSkill(req.skillPreset, req.seed) : undefined;
        const advisorCtx: AdvisorContext = {
            ownRemaining: req.ownRemaining,
            ...(req.guessScores && { guessScores: new Map(req.guessScores) }),
        };
        return suggestGuesses(req.view, getSemanticBackend(), req.max, skill, makeRng(req.seed), advisorCtx);
    }
    const team = req.seat.team;
    if (!team) return { kind: 'noop' };
    const skill = resolveSkill(req.skillPreset, req.seed);
    const strategy =
        req.seat.role === 'spymaster' ? resolveSpymaster(req.strategyId, skill) : resolveClicker(req.strategyId, skill);
    if (req.seat.role === 'spymaster') {
        await prewarmSpymasterClues(req.game, team, getSemanticBackend());
    }
    const ctx: BotContext = {
        gameMode: req.gameMode,
        skill,
        rng: makeRng(req.seed),
        memory: req.memory,
        guesserTemperature: req.guesserTemperature,
        llm: adviceFromWire(req.llm),
    };
    return playOneAction(req.game, req.seat, strategy, ctx);
}

function isBotAction(value: unknown): value is BotAction {
    if (value === null || typeof value !== 'object') return false;
    const v = value as Record<string, unknown>;
    switch (v.kind) {
        case 'clue':
            return typeof v.word === 'string' && v.word.length > 0 && Number.isInteger(v.number);
        case 'reveal':
            return Number.isInteger(v.index) && (v.index as number) >= 0;
        case 'endTurn':
        case 'noop':
            return true;
        default:
            return false;
    }
}

function isSuggestionList(value: unknown): value is GuessSuggestion[] {
    return (
        Array.isArray(value) &&
        value.every(
            (s) =>
                typeof s === 'object' &&
                s !== null &&
                Number.isInteger((s as GuessSuggestion).index) &&
                typeof (s as GuessSuggestion).confidence === 'number' &&
                typeof (s as GuessSuggestion).reason === 'string'
        )
    );
}

async function askRemote(req: DecisionRequest): Promise<unknown> {
    const fn = decider;
    if (!fn) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            fn(req),
            new Promise<null>((resolve) => {
                timer = setTimeout(() => {
                    logger.warn(`Remote bot decision timed out after ${timeoutMs()}ms; deciding locally`);
                    waking = true;
                    resolve(null);
                }, timeoutMs());
            }),
        ]);
    } catch (err) {
        waking = true;
        logger.warn('Remote bot decision failed; deciding locally', {
            error: err instanceof Error ? err.message : String(err),
        });
        return null;
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}

/** The remote decider's move, or null to decide locally. */
export async function decideRemotely(req: ActionRequest): Promise<BotAction | null> {
    const out = await askRemote(req);
    if (out === null || out === undefined) return null;
    if (!isBotAction(out)) {
        logger.warn('Remote bot decision returned an invalid action; deciding locally');
        return null;
    }
    waking = false;
    return out;
}

/** The remote advisor's suggestions, or null to suggest locally. */
export async function suggestRemotely(req: SuggestRequest): Promise<GuessSuggestion[] | null> {
    const out = await askRemote(req);
    if (out === null || out === undefined) return null;
    if (!isSuggestionList(out)) {
        logger.warn('Remote bot suggestions were invalid; suggesting locally');
        return null;
    }
    waking = false;
    return out;
}
