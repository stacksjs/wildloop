/**
 * A trail's reviews, and so its condition reports, kept for 15 minutes.
 *
 * Every trail page asks for them on every view, and they change only when
 * someone reviews that trail. Held in this API process, keyed by trail and
 * page, and dropped the moment a review for that trail is written or an
 * account and its reviews are deleted, so the 15 minutes only ever applies
 * to reads, never to a change somebody just made.
 *
 * Bounded: past MAX_ENTRIES the oldest entry goes, so a crawl of the whole
 * catalog cannot grow it without limit.
 */

import type { ReviewerSummary } from './trailReviewers'

export const REVIEW_CACHE_TTL_MS = 15 * 60 * 1000
export const RECENT_REVIEWERS_CACHE_TTL_MS = 5 * 60 * 1000
const MAX_ENTRIES = 5000
const MAX_REVIEWER_ENTRIES = 10_000

interface Entry {
  trailId: number
  expires: number
  body: unknown
}

interface ReviewerCacheEntry {
  expires: number
  summary: ReviewerSummary | null
}

const entries = new Map<string, Entry>()
const reviewerEntries = new Map<number, ReviewerCacheEntry>()

function keyOf(trailId: number, page: string): string {
  return `${trailId}:${page}`
}

/** The cached body for this trail and page, if still fresh. */
export function cachedReviews(trailId: number, page: string, now: number = Date.now()): unknown | undefined {
  const key = keyOf(trailId, page)
  const entry = entries.get(key)
  if (!entry)
    return undefined
  if (entry.expires <= now) {
    entries.delete(key)
    return undefined
  }
  // Refresh LRU recency so hot trail pages stay warm under crawler sweeps.
  entries.delete(key)
  entries.set(key, entry)
  return entry.body
}

export function cacheReviews(trailId: number, page: string, body: unknown, now: number = Date.now()): void {
  const key = keyOf(trailId, page)
  entries.delete(key) // re-inserting moves it to the newest end
  entries.set(key, { trailId, expires: now + REVIEW_CACHE_TTL_MS, body })
  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next().value
    if (oldest === undefined)
      break
    entries.delete(oldest)
  }
}

/** Partition requested trail IDs into fresh cached reviewer summaries and misses. */
export function cachedRecentReviewers(
  trailIds: number[],
  now: number = Date.now(),
): { hits: Record<number, ReviewerSummary>, misses: number[] } {
  const hits: Record<number, ReviewerSummary> = {}
  const misses: number[] = []

  for (const trailId of trailIds) {
    const entry = reviewerEntries.get(trailId)
    if (!entry || entry.expires <= now) {
      if (entry)
        reviewerEntries.delete(trailId)
      misses.push(trailId)
      continue
    }
    // Refresh LRU recency so hot catalog pages stay warm.
    reviewerEntries.delete(trailId)
    reviewerEntries.set(trailId, entry)
    if (entry.summary)
      hits[trailId] = entry.summary
  }

  return { hits, misses }
}

/** Cache per-trail recent reviewer summaries (including empty misses as null). */
export function cacheRecentReviewers(
  queriedTrailIds: number[],
  summaries: Record<number, ReviewerSummary>,
  now: number = Date.now(),
): void {
  const expires = now + RECENT_REVIEWERS_CACHE_TTL_MS
  for (const trailId of queriedTrailIds) {
    reviewerEntries.delete(trailId)
    reviewerEntries.set(trailId, { expires, summary: summaries[trailId] ?? null })
  }
  while (reviewerEntries.size > MAX_REVIEWER_ENTRIES) {
    const oldest = reviewerEntries.keys().next().value
    if (oldest === undefined)
      break
    reviewerEntries.delete(oldest)
  }
}

/** Forget every cached page and reviewer summary for these trails. */
export function invalidateTrailReviews(...trailIds: number[]): void {
  const ids = new Set(trailIds.map(Number).filter(id => Number.isInteger(id) && id > 0))
  if (!ids.size)
    return
  for (const [key, entry] of entries) {
    if (ids.has(entry.trailId))
      entries.delete(key)
  }
  for (const id of ids)
    reviewerEntries.delete(id)
}

/** For tests. */
export function clearReviewCache(): void {
  entries.clear()
  reviewerEntries.clear()
}
