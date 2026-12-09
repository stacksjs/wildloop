/**
 * Runs an ORM or query-builder call that returns synchronously on SQLite and as
 * a Promise on async drivers (Postgres/MySQL), returning `fallback` on failure
 * or nullish result.
 */
export function safeQuery<T>(run: () => T | null | undefined | Promise<T | null | undefined>, fallback: T): Promise<T> {
  return Promise.resolve()
    .then(run)
    .then(value => (value ?? fallback) as T)
    .catch(() => fallback)
}
