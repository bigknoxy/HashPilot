/**
 * Escape special regex characters in a string.
 * Used across multiple modules that build regex patterns from user input.
 */
export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Default in-flight cap for bulk file operations. */
export const DEFAULT_CONCURRENCY = 8;

/**
 * Map items asynchronously with at most `limit` in flight, preserving input
 * order. If a mapper throws, no new items are started; already-started workers
 * are allowed to settle before the first error is rethrown, so callers holding
 * locks or other resources can release them only after all workers stop.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const n = items.length;
  if (n === 0) return [];
  const width = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_CONCURRENCY;
  const results = new Array<R>(n);
  let next = 0;
  let stopped = false;
  let firstError: unknown;

  const workerCount = Math.min(n, Math.max(1, width));
  const workers: Promise<void>[] = [];
  for (let w = 0; w < workerCount; w++) {
    workers.push((async () => {
      while (!stopped) {
        const index = next++;
        if (index >= n) return;
        try {
          results[index] = await mapper(items[index]!, index);
        } catch (err) {
          if (!stopped) {
            stopped = true;
            firstError = err;
          }
          return;
        }
      }
    })());
  }
  await Promise.all(workers);
  if (stopped) throw firstError;
  return results;
}