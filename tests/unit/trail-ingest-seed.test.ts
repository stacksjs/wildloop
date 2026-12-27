import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { seedShards } from '../../app/Ingest/ingest'
import { sources } from '../../app/Ingest/sources'

describe('seeding the ingest queue', () => {
  const spies: Array<{ mockRestore: () => void }> = []

  afterEach(() => {
    for (const spy of spies.splice(0))
      spy.mockRestore()
  })

  /** The first source refuses; the others answer with no shards, so nothing is written. */
  function refuseFirst(): string[] {
    const asked: string[] = []
    sources.forEach((source, index) => {
      spies.push(spyOn(source, 'shards').mockImplementation(async () => {
        asked.push(source.source)
        if (index === 0)
          throw new Error('HTTP 403: Forbidden')
        return []
      }))
    })
    return asked
  }

  it('reports a source that refuses and still asks the others', async () => {
    const asked = refuseFirst()
    const refused: string[] = []

    expect(await seedShards(undefined, source => refused.push(source))).toBe(0)
    expect(refused).toEqual([sources[0].source])
    expect(asked).toEqual(sources.map(source => source.source))
  })

  it('throws when nobody is listening for the error', async () => {
    refuseFirst()
    await expect(seedShards()).rejects.toThrow('HTTP 403')
  })
})
