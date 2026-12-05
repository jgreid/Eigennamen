import type { Request, Response, NextFunction, Router as ExpressRouter } from 'express';
import type { Room, Player } from '../types';

import express from 'express';
import rateLimit from 'express-rate-limit';
import * as roomService from '../services/roomService';
import * as playerService from '../services/playerService';
import { getRoomStatus } from '../services/room/status';
import { validateParams } from '../middleware/validation';
import { API_RATE_LIMITS } from '../config/constants';
import { roomCodeSchema } from '../validators/roomSchemas';
import { isRateLimitRelaxed } from '../config/env';

const router: ExpressRouter = express.Router();

// Rate limiter for room existence checks to prevent room code enumeration
const roomExistsLimiter = rateLimit({
    windowMs: API_RATE_LIMITS.ROOM_EXISTS.window,
    max: API_RATE_LIMITS.ROOM_EXISTS.max,
    standardHeaders: true,
    legacyHeaders: false,
    // Skip in tests, and under the load-test relax flag (fail-closed in prod). D5.
    skip: () => process.env.NODE_ENV === 'test' || isRateLimitRelaxed(),
    handler: (_req: Request, res: Response) => {
        res.status(429).json({
            error: {
                code: 'RATE_LIMITED',
                message: 'Too many requests. Please try again later.',
            },
        });
    },
});

/**
 * Request with validated params
 */
interface RoomRequest extends Request {
    params: {
        code: string;
    };
}

/**
 * Check if room exists
 * GET /api/rooms/:code/exists
 */
router.get(
    '/:code/exists',
    roomExistsLimiter,
    validateParams(roomCodeSchema),
    async (req: RoomRequest, res: Response, next: NextFunction) => {
        try {
            const exists: boolean = await roomService.roomExists(req.params.code);
            res.json({ exists });
        } catch (error) {
            next(error);
        }
    }
);

/**
 * Get room info (public info only)
 * GET /api/rooms/:code
 */
router.get(
    '/:code',
    // Share the SAME per-IP bucket as /:code/exists (I1). This endpoint returns
    // richer 200-with-details, so leaving it on only the general 100/min limiter
    // let an attacker enumerate room codes here at ~10x the throttled /exists rate.
    roomExistsLimiter,
    validateParams(roomCodeSchema),
    async (req: RoomRequest, res: Response, next: NextFunction): Promise<void> => {
        try {
            const room: Room | null = await roomService.getRoom(req.params.code);

            if (!room) {
                res.status(404).json({
                    error: {
                        code: 'ROOM_NOT_FOUND',
                        message: 'Room not found',
                    },
                });
                return;
            }

            // Return public room info
            const players: Player[] = await playerService.getPlayersInRoom(req.params.code);
            // Derived from the game, not the stored field, which never left 'playing' (R8).
            const status = await getRoomStatus(req.params.code);
            res.json({
                room: {
                    code: room.code,
                    status,
                    settings: {
                        teamNames: room.settings.teamNames,
                        allowSpectators: room.settings.allowSpectators,
                    },
                },
                playerCount: players.length,
            });
        } catch (error) {
            next(error);
        }
    }
);

export default router;

// CommonJS compat
module.exports = router;
module.exports.default = router;
