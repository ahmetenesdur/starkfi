export interface TtlCache<V> {
	get(key: string): V | undefined;
	/** Stores a value that was current at `readAt`; it expires `ttlMs` after that. */
	set(key: string, value: V, readAt?: number): void;
	delete(key: string): void;
}

/** In-memory cache of at most `maxEntries` values. The oldest entry makes room for a new one. */
export function createTtlCache<V>(options: { ttlMs: number; maxEntries: number }): TtlCache<V> {
	const entries = new Map<string, { value: V; expiresAt: number }>();

	return {
		get(key) {
			const entry = entries.get(key);
			if (entry === undefined) return undefined;
			if (Date.now() < entry.expiresAt) return entry.value;
			entries.delete(key);
			return undefined;
		},
		set(key, value, readAt = Date.now()) {
			// A Map keeps insertion order, so a renewed entry has to be re-inserted to count as new.
			entries.delete(key);
			entries.set(key, { value, expiresAt: readAt + options.ttlMs });
			if (entries.size > options.maxEntries) {
				const oldest = entries.keys().next();
				if (!oldest.done) entries.delete(oldest.value);
			}
		},
		delete(key) {
			entries.delete(key);
		},
	};
}
