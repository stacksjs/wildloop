import { beforeEach, describe, expect, it } from 'bun:test'
import {
  cachedRecentReviewers,
  cachedReviews,
  cacheRecentReviewers,
  cacheReviews,
  clearReviewCache,
  invalidateTrailReviews,
  RECENT_REVIEWERS_CACHE_TTL_MS,
  REVIEW_CACHE_TTL_MS,
} from '../../app/Support/reviewCache'

describe('review cache', () => {
  beforeEach(() => clearReviewCache())

  it('keeps a trail page of reviews for 15 minutes', () => {
    expect(REVIEW_CACHE_TTL_MS).toBe(15 * 60 * 1000)
    cacheReviews(7, ':', { reviews: [1] }, 0)
    expect(cachedReviews(7, ':', REVIEW_CACHE_TTL_MS - 1)).toEqual({ reviews: [1] })
    expect(cachedReviews(7, ':', REVIEW_CACHE_TTL_MS)).toBeUndefined()
  })

  it('keys by page, so a paginated read does not answer the full one', () => {
    cacheReviews(7, '10:0', { reviews: ['page'] })
    expect(cachedReviews(7, ':')).toBeUndefined()
  })

  it('forgets a trail at once when it is invalidated, and only that trail', () => {
    cacheReviews(7, ':', { reviews: [1] })
    cacheReviews(7, '10:0', { reviews: [1] })
    cacheReviews(8, ':', { reviews: [2] })
    invalidateTrailReviews(7)
    expect(cachedReviews(7, ':')).toBeUndefined()
    expect(cachedReviews(7, '10:0')).toBeUndefined()
    expect(cachedReviews(8, ':')).toEqual({ reviews: [2] })
  })

  it('caches per-trail recent reviewers (including empty misses) and invalidates on write', () => {
    const alice = { recentCount: 2, reviewers: [{ id: 1, name: 'Alice', avatar: null }] }
    cacheRecentReviewers([10, 11], { 10: alice }, 1000)

    const warm = cachedRecentReviewers([10, 11, 12], 1000 + RECENT_REVIEWERS_CACHE_TTL_MS - 1)
    expect(warm.hits).toEqual({ 10: alice })
    expect(warm.misses).toEqual([12])

    invalidateTrailReviews(10)
    const afterWrite = cachedRecentReviewers([10, 11], 2000)
    expect(afterWrite.hits).toEqual({})
    expect(afterWrite.misses).toEqual([10])

    const expired = cachedRecentReviewers([11], 1000 + RECENT_REVIEWERS_CACHE_TTL_MS)
    expect(expired.misses).toEqual([11])
  })
})
