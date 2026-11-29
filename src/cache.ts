/**
 * Tiny LRU cache with a per-entry time-to-live. Used to avoid paying RPC credits twice for the same
 * mint (mint authority, holder concentration, filter decisions).
 */
export class TtlLru<K, V> {
  private m = new Map<K, { v: V; exp: number }>();
  public hits = 0;
  public misses = 0;

  constructor(private max = 500, private defaultTtlMs = 60_000, private now: () => number = Date.now) {}

  get(k: K): V | undefined {
    const e = this.m.get(k);
    if (!e) { this.misses++; return undefined; }
    if (e.exp <= this.now()) { this.m.delete(k); this.misses++; return undefined; }
    // refresh recency
    this.m.delete(k);
    this.m.set(k, e);
    this.hits++;
    return e.v;
  }

  has(k: K): boolean {
    const e = this.m.get(k);
    if (!e) return false;
    if (e.exp <= this.now()) { this.m.delete(k); return false; }
    return true;
  }

  set(k: K, v: V, ttlMs = this.defaultTtlMs): void {
    if (ttlMs <= 0) return; // caching disabled
    this.m.delete(k);
    this.m.set(k, { v, exp: this.now() + ttlMs });
    while (this.m.size > this.max) {
      const oldest = this.m.keys().next().value as K;
      this.m.delete(oldest);
    }
  }

  delete(k: K): void { this.m.delete(k); }
  get size(): number { return this.m.size; }
  clear(): void { this.m.clear(); }
}
