/**
 * Insert into a Map used as a FIFO-bounded cache: when the map is full, the
 * oldest entry (first in insertion order) is evicted first. Re-setting an
 * existing key updates it in place without evicting anything.
 */
export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
    if (!map.has(key)) {
        while (map.size >= max && map.size > 0) {
            const oldest = map.keys().next().value as K;
            map.delete(oldest);
        }
    }
    map.set(key, value);
}
