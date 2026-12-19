// Process-local, bounded caches. Values expire even when a different server
// handles the mutation; local writes additionally invalidate immediately.
const values = new Map<string, { expiresAt: number; value: unknown }>();
const pending = new Map<string, Promise<unknown>>();
const generations = new Map<string, number>();
export function peekCachedValue<T>(key: string): T | undefined {
  return values.get(key)?.value as T | undefined;
}

export function invalidatePerformanceCache(prefix: string) {
  for (const key of values.keys()) if (key.startsWith(prefix)) values.delete(key);
  for (const key of pending.keys()) if (key.startsWith(prefix)) {
    generations.set(key, (generations.get(key) ?? 0) + 1);
    pending.delete(key);
  }
}

export function invalidateTenantActivityCaches(userId: string) {
  invalidatePerformanceCache(`dashboard:${userId}`);
  invalidatePerformanceCache(`message-stats:${userId}`);
  invalidatePerformanceCache(`contacts-total:${userId}`);
  invalidatePerformanceCache(`contacts-countries:${userId}`);
}

export async function cachedValue<T>(key: string, ttl: number, load: () => Promise<T>): Promise<T> {
  const hit = values.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.value as T;
  const running = pending.get(key);
  if (running) return running as Promise<T>;
  const generation = generations.get(key) ?? 0;
  const promise = load().then(value => {
    if (values.size >= 10000) {
      for (const [name, entry] of values) if (entry.expiresAt <= Date.now()) values.delete(name);
      if (values.size >= 10000) values.delete(values.keys().next().value!);
    }
    if ((generations.get(key) ?? 0) === generation) values.set(key, { expiresAt: Date.now() + ttl, value });
    return value;
  }).finally(() => {
    if (pending.get(key) === promise) pending.delete(key);
  });
  pending.set(key, promise);
  return promise;
}
