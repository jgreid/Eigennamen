/**
 * Script text → twin. The emulated client's `eval` looks scripts up by their
 * exact text, the same strings the services pass to node-redis. (In the Worker
 * build, cloudflare/bundleHelpers.mjs rewrites scripts/index.ts to inline the .lua files,
 * since a Worker has no filesystem; the texts are identical.)
 */
import * as scripts from '../../scripts';
import { DEQUEUE_CLEANUPS_SCRIPT, TRIM_CLEANUPS_SCRIPT } from '../../scripts/inline';
import type { LuaTwin } from './types';

import { endTurnTwin, revealCardTwin, submitClueTwin } from './gameTwins';
import { dequeueCleanupsTwin, trimCleanupsTwin } from './inlineTwins';
import { atomicCleanupDisconnectedPlayerTwin, safeTeamSwitchTwin, setRoleTwin, updatePlayerTwin } from './playerTwins';
import {
    atomicCreateRoomTwin,
    atomicJoinTwin,
    atomicUpdateSettingsTwin,
    hostTransferTwin,
    safeCleanupOrphansTwin,
} from './roomTwins';
import * as small from './smallTwins';
import * as timer from './timerTwins';

/** Every script export in scripts/index.ts, by export name, with its twin. */
export const TWINS_BY_EXPORT: Record<keyof typeof scripts, LuaTwin> = {
    REVEAL_CARD_SCRIPT: revealCardTwin,
    END_TURN_SCRIPT: endTurnTwin,
    SUBMIT_CLUE_SCRIPT: submitClueTwin,
    UPDATE_PLAYER_SCRIPT: updatePlayerTwin,
    SAFE_TEAM_SWITCH_SCRIPT: safeTeamSwitchTwin,
    SET_ROLE_SCRIPT: setRoleTwin,
    HOST_TRANSFER_SCRIPT: hostTransferTwin,
    ATOMIC_CREATE_ROOM_SCRIPT: atomicCreateRoomTwin,
    ATOMIC_JOIN_SCRIPT: atomicJoinTwin,
    ATOMIC_REFRESH_TTL_SCRIPT: timer.atomicRefreshTtlTwin,
    COMPARE_AND_SET_GAME_SCRIPT: small.compareAndSetGameTwin,
    ATOMIC_SET_ROOM_STATUS_SCRIPT: small.atomicSetRoomStatusTwin,
    ATOMIC_REMOVE_PLAYER_SCRIPT: small.atomicRemovePlayerTwin,
    ATOMIC_CLEANUP_DISCONNECTED_PLAYER_SCRIPT: atomicCleanupDisconnectedPlayerTwin,
    ATOMIC_SET_SOCKET_MAPPING_SCRIPT: small.atomicSetSocketMappingTwin,
    ATOMIC_UPDATE_SETTINGS_SCRIPT: atomicUpdateSettingsTwin,
    ATOMIC_ADD_TIME_SCRIPT: timer.atomicAddTimeTwin,
    ATOMIC_TIMER_STATUS_SCRIPT: timer.atomicTimerStatusTwin,
    ATOMIC_PAUSE_TIMER_SCRIPT: timer.atomicPauseTimerTwin,
    ATOMIC_RESUME_TIMER_SCRIPT: timer.atomicResumeTimerTwin,
    ATOMIC_EXPIRE_TIMER_SCRIPT: timer.atomicExpireTimerTwin,
    INVALIDATE_TOKEN_SCRIPT: small.invalidateTokenTwin,
    CLEANUP_ORPHANED_TOKEN_SCRIPT: small.cleanupOrphanedTokenTwin,
    ATOMIC_SAVE_GAME_HISTORY_SCRIPT: small.atomicSaveGameHistoryTwin,
    ATOMIC_PERSIST_GAME_STATE_SCRIPT: small.atomicPersistGameStateTwin,
    ATOMIC_VALIDATE_RECONNECT_TOKEN_SCRIPT: small.atomicValidateReconnectTokenTwin,
    ATOMIC_GENERATE_RECONNECT_TOKEN_SCRIPT: small.atomicGenerateReconnectTokenTwin,
    ATOMIC_RATE_LIMIT_SCRIPT: small.atomicRateLimitTwin,
    SAFE_CLEANUP_ORPHANS_SCRIPT: safeCleanupOrphansTwin,
    RELEASE_LOCK_SCRIPT: small.releaseLockTwin,
    EXTEND_LOCK_SCRIPT: small.extendLockTwin,
};

let byText: Map<string, LuaTwin> | null = null;

/** The twin for a script's exact text, or undefined for an unknown script. */
export function twinForScript(script: string): LuaTwin | undefined {
    if (!byText) {
        byText = new Map<string, LuaTwin>();
        for (const [name, twin] of Object.entries(TWINS_BY_EXPORT)) {
            byText.set(scripts[name as keyof typeof scripts], twin);
        }
        byText.set(DEQUEUE_CLEANUPS_SCRIPT, dequeueCleanupsTwin);
        byText.set(TRIM_CLEANUPS_SCRIPT, trimCleanupsTwin);
    }
    return byText.get(script);
}
