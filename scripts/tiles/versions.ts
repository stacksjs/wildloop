/**
 * The ts-maps the planet build checks its archive with.
 *
 * The build machine installs ts-maps to read the archive back before it is
 * published (publish.ts). It installs the version this repository depends on,
 * read from package.json, so a build is checked by code the repository has
 * tested and two builds of the same commit use the same reader. Bumping it is
 * the one-line change to `dependencies["ts-maps"]` (and `bun install`).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const EXACT = /^\d+\.\d+\.\d+(?:-[\w.]+)?$/

/** The exact `ts-maps` version in a package.json's dependencies. Throws on a range. */
export function tsMapsVersion(pkg: { dependencies?: Record<string, string> }): string {
  const spec = pkg.dependencies?.['ts-maps']
  if (!spec)
    throw new Error('package.json has no ts-maps dependency')
  if (!EXACT.test(spec))
    throw new Error(`package.json pins ts-maps as "${spec}"; the tile build needs an exact version such as "0.5.12"`)
  return spec
}

/** The repository's own pinned ts-maps. */
export function repoTsMapsVersion(root: string = join(import.meta.dir, '../..')): string {
  return tsMapsVersion(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')))
}
