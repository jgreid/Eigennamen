/**
 * @jest-environment jsdom
 */
import {
    generateRoomCode,
    createRoomWithCode,
    ROOM_CODE_ALPHABET,
    GENERATED_CODE_ATTEMPTS,
} from '../../frontend/roomCode';
import { validateRoomCode } from '../../frontend/constants';
import type { JoinCreateResult } from '../../frontend/multiplayerTypes';

const ok = { room: { code: 'x' }, players: [] } as unknown as JoinCreateResult;
const taken = Object.assign(new Error('taken'), { code: 'ROOM_ALREADY_EXISTS' });

describe('generateRoomCode (R89)', () => {
    test('produces xxx-xxx from the unambiguous alphabet, valid as a room code', () => {
        for (let i = 0; i < 200; i++) {
            const code = generateRoomCode();
            expect(code).toMatch(/^[a-z2-9]{3}-[a-z2-9]{3}$/);
            for (const ch of code.replace('-', '')) expect(ROOM_CODE_ALPHABET).toContain(ch);
            expect(validateRoomCode(code).valid).toBe(true);
        }
    });

    test('never uses look-alike characters', () => {
        for (const ch of ['0', 'o', '1', 'l', 'i']) expect(ROOM_CODE_ALPHABET).not.toContain(ch);
    });

    test('codes vary', () => {
        const codes = new Set(Array.from({ length: 50 }, generateRoomCode));
        expect(codes.size).toBeGreaterThan(45);
    });
});

describe('createRoomWithCode', () => {
    test('a typed name is used (lower-cased) and not retried when taken', async () => {
        const create = jest.fn().mockRejectedValue(taken);
        await expect(createRoomWithCode('  Game-Night ', create)).rejects.toBe(taken);
        expect(create).toHaveBeenCalledTimes(1);
        expect(create).toHaveBeenCalledWith('game-night');
    });

    test('a blank name gets a generated code', async () => {
        const create = jest.fn().mockResolvedValue(ok);
        const out = await createRoomWithCode('', create, () => 'abc-def');
        expect(create).toHaveBeenCalledWith('abc-def');
        expect(out).toEqual({ result: ok, roomId: 'abc-def' });
    });

    test('a taken generated code is replaced and retried', async () => {
        const create = jest.fn().mockRejectedValueOnce(taken).mockResolvedValueOnce(ok);
        const codes = ['aaa-aaa', 'bbb-bbb'];
        const out = await createRoomWithCode('   ', create, () => codes.shift()!);
        expect(create.mock.calls.map((c) => c[0])).toEqual(['aaa-aaa', 'bbb-bbb']);
        expect(out.roomId).toBe('bbb-bbb');
    });

    test('gives up after a bounded number of collisions', async () => {
        const create = jest.fn().mockRejectedValue(taken);
        await expect(createRoomWithCode('', create)).rejects.toBe(taken);
        expect(create).toHaveBeenCalledTimes(GENERATED_CODE_ATTEMPTS);
    });

    test('other errors are not retried', async () => {
        const boom = Object.assign(new Error('nope'), { code: 'RATE_LIMITED' });
        const create = jest.fn().mockRejectedValue(boom);
        await expect(createRoomWithCode('', create)).rejects.toBe(boom);
        expect(create).toHaveBeenCalledTimes(1);
    });
});
