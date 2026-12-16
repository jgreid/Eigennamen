/**
 * Generated room codes (R89).
 *
 * Hosts used to type a room name, and easy names ("game-night") collided between
 * groups or let a stranger guess their way in. Leaving the Room ID blank now
 * gets a random code like `k7m-q2x`: 6 characters from an alphabet without
 * look-alikes (no 0/o, 1/l/i), about 887 million combinations, so guessing one
 * through the rate-limited join and REST endpoints is impractical. A typed name
 * still works for groups that want a memorable one.
 */
import type { JoinCreateResult } from './multiplayerTypes.js';

/** Lowercase letters and digits minus 0, 1, i, l and o. */
export const ROOM_CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const CODE_CHARS = 6;
/** Fresh codes to try when a generated one is already taken (vanishingly rare). */
export const GENERATED_CODE_ATTEMPTS = 3;

/** A random code in the form `xxx-xxx`. Uses crypto randomness with rejection sampling (no modulo bias). */
export function generateRoomCode(): string {
    const n = ROOM_CODE_ALPHABET.length;
    const limit = 256 - (256 % n);
    const chars: string[] = [];
    const buf = new Uint8Array(16);
    while (chars.length < CODE_CHARS) {
        crypto.getRandomValues(buf);
        for (const byte of buf) {
            if (byte < limit && chars.length < CODE_CHARS) chars.push(ROOM_CODE_ALPHABET.charAt(byte % n));
        }
    }
    return `${chars.slice(0, 3).join('')}-${chars.slice(3).join('')}`;
}

/**
 * Create a room under the host's typed name, or under a generated code when the
 * name was left blank. A generated code that happens to be taken is replaced and
 * retried; a typed name that is taken is reported to the caller as before.
 */
export async function createRoomWithCode(
    typedRoomId: string,
    create: (roomId: string) => Promise<JoinCreateResult>,
    generate: () => string = generateRoomCode
): Promise<{ result: JoinCreateResult; roomId: string }> {
    const typed = typedRoomId.trim();
    if (typed) {
        // Match the server's normalization (toEnglishLowerCase); plain
        // toLowerCase() can differ for non-ASCII characters by browser locale.
        const roomId = typed.toLocaleLowerCase('en-US');
        return { result: await create(roomId), roomId };
    }
    let lastError: unknown;
    for (let attempt = 0; attempt < GENERATED_CODE_ATTEMPTS; attempt++) {
        const roomId = generate();
        try {
            // Sequential on purpose: each retry happens only if the previous code was taken.
            // eslint-disable-next-line no-await-in-loop
            return { result: await create(roomId), roomId };
        } catch (error) {
            lastError = error;
            if ((error as { code?: string } | null)?.code !== 'ROOM_ALREADY_EXISTS') throw error;
        }
    }
    throw lastError;
}
