import { statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { Gazetteer } from 'ts-maps/gazetteer'

/**
 * Where the place-search database lives: `GAZETTEER_PATH`, or beside the app
 * database. In production that is the shared directory outside the release,
 * so the file is built once and every release and both processes read it.
 */
export function gazetteerPath(): string {
  if (process.env.GAZETTEER_PATH)
    return resolve(process.env.GAZETTEER_PATH)
  const database = process.env.DB_DATABASE_PATH || 'database/stacks.sqlite'
  return join(dirname(resolve(database)), 'gazetteer.sqlite')
}

const STAT_INTERVAL_MS = 5_000
let open: { path: string, mtimeMs: number, checkedAt: number, gazetteer: Gazetteer } | null = null

/**
 * The gazetteer, or null when it has not been built yet (`buddy geo:import`).
 *
 * A rebuild renames a new file over the old one, and a handle already open
 * keeps reading the old inode — so the modification time is re-checked every
 * few seconds and a newer file is reopened, without hitting `statSync` on
 * every hot search/reverse call.
 */
export function openGazetteer(): Gazetteer | null {
  const path = gazetteerPath()
  const now = Date.now()
  if (open && open.path === path && now - open.checkedAt < STAT_INTERVAL_MS)
    return open.gazetteer

  let mtimeMs: number
  try {
    mtimeMs = statSync(path).mtimeMs
  }
  catch {
    open?.gazetteer.close()
    open = null
    return null
  }
  if (open && open.path === path && open.mtimeMs === mtimeMs) {
    open.checkedAt = now
    return open.gazetteer
  }
  open?.gazetteer.close()
  try {
    open = { path, mtimeMs, checkedAt: now, gazetteer: new Gazetteer(path) }
    return open.gazetteer
  }
  catch {
    open = null
    return null
  }
}

/**
 * The nearest town to a point, by name, or null when the gazetteer is not
 * built or nothing lies within `maxKm`. Never throws: naming is a nicety.
 */
export function nearestTownName(point: { lat: number, lng: number }, maxKm = 25): string | null {
  try {
    const [hit] = openGazetteer()?.reverseSync(point, { limit: 1 }) ?? []
    const name = hit?.properties?.name
    const km = Number(hit?.properties?.distanceKm)
    return typeof name === 'string' && name.trim() && (!Number.isFinite(km) || km <= maxKm) ? name.trim() : null
  }
  catch {
    return null
  }
}
