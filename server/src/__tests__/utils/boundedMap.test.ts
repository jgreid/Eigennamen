/**
 * R20: bot semantic caches keyed by host-supplied words must stay bounded.
 */
import { setBounded } from '../../utils/boundedMap';

describe('setBounded', () => {
    test('evicts the oldest entry once the map is full', () => {
        const map = new Map<string, number>();
        for (let i = 0; i < 10; i++) setBounded(map, `k${i}`, i, 3);
        expect(map.size).toBe(3);
        expect([...map.keys()]).toEqual(['k7', 'k8', 'k9']);
    });

    test('updating an existing key evicts nothing', () => {
        const map = new Map<string, number>([
            ['a', 1],
            ['b', 2],
        ]);
        setBounded(map, 'a', 10, 2);
        expect([...map.entries()]).toEqual([
            ['a', 10],
            ['b', 2],
        ]);
    });

    test('stores null values (negative cache entries)', () => {
        const map = new Map<string, number | null>();
        setBounded(map, 'miss', null, 2);
        expect(map.has('miss')).toBe(true);
    });
});

export {};
