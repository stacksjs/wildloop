import { describe, expect, it } from 'bun:test'
import { tsCloud } from '../../config/cloud'

const tiles = (tsCloud as any).infrastructure.workers.tiles

describe('the tiles Worker hostnames', () => {
  it('serves tiles.wildloop.org and tiles.mapshq.org from the one Worker', () => {
    expect(tiles.name).toBe('wildloop-tiles')
    expect(tiles.customDomains).toEqual(['tiles.wildloop.org', 'tiles.mapshq.org'])
  })

  it('reads the same bucket for both: nothing is copied or rebound', () => {
    expect(tiles.bindings.r2Buckets).toEqual({ TILES: 'wildloop-tiles' })
  })

  it('declares each hostname once, on the Worker only', () => {
    expect(new Set(tiles.customDomains).size).toBe(tiles.customDomains.length)
    const buckets = Object.values<any>((tsCloud as any).infrastructure.r2?.buckets ?? (tsCloud as any).infrastructure.storage ?? {})
    for (const bucket of buckets)
      expect(bucket?.customDomains ?? []).not.toContain('tiles.mapshq.org')
  })
})
