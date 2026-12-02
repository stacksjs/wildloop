import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { repoTsMapsVersion, tsMapsVersion } from '../../scripts/tiles/versions'

const root = resolve(import.meta.dir, '../..')
const read = (path: string): string => readFileSync(resolve(root, path), 'utf8')

describe('tile build: credentials named in the workflow', () => {
  const workflow = read('.github/workflows/tiles.yml')

  it('names the credentials the build uses, by name only', () => {
    for (const key of ['TILES_AWS_ACCESS_KEY_ID', 'TILES_AWS_SECRET_ACCESS_KEY', 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'])
      expect(workflow).toContain(key)
  })

  it('does not name a credential the build never reads', () => {
    expect(workflow).not.toContain('HCLOUD_TOKEN')
    expect(read('scripts/tiles/build-planet.ts')).not.toContain('HCLOUD')
  })
})

describe('tile build: pinned ts-maps', () => {
  it('reads an exact version from package.json', () => {
    expect(tsMapsVersion({ dependencies: { 'ts-maps': '0.5.12' } })).toBe('0.5.12')
    expect(tsMapsVersion({ dependencies: { 'ts-maps': '1.0.0-beta.2' } })).toBe('1.0.0-beta.2')
  })

  it('refuses a range or a missing dependency', () => {
    expect(() => tsMapsVersion({ dependencies: { 'ts-maps': '^0.5.5' } })).toThrow(/exact version/)
    expect(() => tsMapsVersion({ dependencies: { 'ts-maps': 'latest' } })).toThrow(/exact version/)
    expect(() => tsMapsVersion({})).toThrow(/no ts-maps/)
  })

  it('the repository pins ts-maps exactly, and the lockfile agrees', () => {
    const version = repoTsMapsVersion()
    expect(read('bun.lock')).toContain(`"ts-maps": ["ts-maps@${version}"`)
  })

  it('the build machine installs the pinned version, never @latest', () => {
    const script = read('scripts/tiles/remote-build.sh')
    expect(script).not.toContain('ts-maps@latest')
    expect(script).toContain('"$BUN" add "ts-maps@${TS_MAPS_VERSION}"')
    expect(script).toContain(': "${TS_MAPS_VERSION:?')
  })

  it('the launcher hands the version over and the status record carries it', () => {
    expect(read('scripts/tiles/build-planet.ts')).toContain('`TS_MAPS_VERSION=${tsMaps}`')
    expect(read('scripts/tiles/report.ts')).toContain('tsMaps: process.env.TS_MAPS_VERSION')
  })
})
