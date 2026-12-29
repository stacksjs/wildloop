/**
 * Is the planet basemap healthy? The hourly `check` asks this of the bucket,
 * not of EC2: a build that fails reports FAILED and terminates itself a
 * minute later, so by the next check there is no machine left to look at, and
 * a check that only looked at machines printed "no build in flight" and
 * passed. The bucket keeps the record: `_builds/latest.json` names the newest
 * build the launcher started, `_builds/<version>/status.json` is that build's
 * last report, and `tiles.json` names the archive being served.
 *
 * Unhealthy, so the check fails and alerts:
 *   - the newest build reported FAILED;
 *   - the newest build says RUNNING but has not reported for `silenceMinutes`
 *     (its machine died without a word, or never got as far as reporting);
 *   - the published tiles.json is older than `staleDays`, whether or not a
 *     build ran, or cannot be read at all;
 *   - this check had to terminate a build machine for any reason but having
 *     finished (over age, silent, failed).
 */

export interface BuildStatus {
  state: 'RUNNING' | 'DONE' | 'FAILED'
  version: string
  /** The ts-maps that checked the archive. */
  tsMaps?: string | null
  /** The step the build was on (or failed in). */
  step?: string | null
  line: string
  tail?: string[]
  machine?: { disk?: string, memory?: string, load?: string }
  updatedAt: string
}

export interface TilesSnapshot {
  /** The newest build the launcher started, from `_builds/latest.json`, if any. */
  latest: { version: string, status: BuildStatus | null } | null
  /** The served tiles.json, or null when it could not be read. */
  published: { version?: string } | null
  now: number
  /** Build machines this check terminated, and why. */
  reaped?: Array<{ version: string, reason: string }>
  /** Secondary host probe (`https://tiles.mapshq.org/tiles.json`), when checked (#1019). */
  mapshqHost?: { ok: boolean, detail?: string } | null
}

export interface TilesProblem {
  kind: 'failed' | 'silent' | 'stale' | 'unpublished' | 'machine' | 'host'
  version?: string
  message: string
}

export interface TilesHealth {
  ok: boolean
  problems: TilesProblem[]
  /** What to send when not ok: a title, a Markdown body, and a key that stays the same while the problem does. */
  alert?: { title: string, body: string, fingerprint: string }
}

export const SILENCE_MINUTES = 60
export const STALE_DAYS = 8

/** A build version (`YYYYMMDD`) as a UTC timestamp, or NaN. */
export function versionTime(version: string | undefined): number {
  const m = version?.match(/^(\d{4})(\d{2})(\d{2})$/)
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : Number.NaN
}

export function assessTiles(snapshot: TilesSnapshot, opts: { silenceMinutes?: number, staleDays?: number } = {}): TilesHealth {
  const silenceMinutes = opts.silenceMinutes ?? SILENCE_MINUTES
  const staleDays = opts.staleDays ?? STALE_DAYS
  const problems: TilesProblem[] = []
  const latest = snapshot.latest
  const status = latest?.status ?? null

  if (latest && status?.state === 'FAILED') {
    problems.push({ kind: 'failed', version: latest.version, message: `build ${latest.version} failed${status.step ? ` at "${status.step}"` : ''}: ${status.line || 'no last line'}` })
  }
  else if (latest && (!status || status.state === 'RUNNING')) {
    const silent = status ? (snapshot.now - Date.parse(status.updatedAt)) / 60_000 : Number.POSITIVE_INFINITY
    if (!(silent <= silenceMinutes)) {
      const since = Number.isFinite(silent) ? `${Math.round(silent)} min` : 'ever'
      problems.push({ kind: 'silent', version: latest.version, message: `build ${latest.version} has not reported for ${since}${status?.step ? `, last at "${status.step}"` : ''}` })
    }
  }

  for (const machine of snapshot.reaped ?? []) {
    if (machine.reason === 'finished' || (machine.reason === 'failed' && problems.some(p => p.kind === 'failed' && p.version === machine.version)))
      continue
    problems.push({ kind: 'machine', version: machine.version, message: `the build machine for ${machine.version} was terminated: ${machine.reason}` })
  }

  if (!snapshot.published) {
    problems.push({ kind: 'unpublished', message: 'tiles.json could not be read' })
  }
  else {
    const age = (snapshot.now - versionTime(snapshot.published.version)) / 86_400_000
    if (!(age <= staleDays))
      problems.push({ kind: 'stale', version: snapshot.published.version, message: `the published tiles.json is ${Number.isFinite(age) ? `${Math.floor(age)} days old` : `of unknown age (version ${JSON.stringify(snapshot.published.version)})`}, over the ${staleDays}-day limit` })
  }

  if (snapshot.mapshqHost && !snapshot.mapshqHost.ok) {
    problems.push({
      kind: 'host',
      message: `tiles.mapshq.org probe failed${snapshot.mapshqHost.detail ? `: ${snapshot.mapshqHost.detail}` : ''}`,
    })
  }

  if (!problems.length)
    return { ok: true, problems }
  return { ok: false, problems, alert: alertFor(snapshot, problems) }
}

function alertFor(snapshot: TilesSnapshot, problems: TilesProblem[]): { title: string, body: string, fingerprint: string } {
  const status = snapshot.latest?.status
  const lead = problems[0]!
  const title = {
    failed: `Tiles: build ${lead.version} failed`,
    silent: `Tiles: build ${lead.version} stopped reporting`,
    stale: 'Tiles: the published basemap is stale',
    unpublished: 'Tiles: tiles.json cannot be read',
    machine: `Tiles: build machine for ${lead.version} terminated`,
    host: 'Tiles: tiles.mapshq.org is unhealthy',
  }[lead.kind]
  const lines = [
    ...problems.map(p => `- ${p.message}`),
    '',
    `- Newest build: ${snapshot.latest?.version ?? 'none recorded'}${status ? ` (${status.state}, last report ${status.updatedAt})` : ''}`,
    `- Failing step: ${status?.state === 'FAILED' || problems.some(p => p.kind === 'silent') ? (status?.step ?? 'unknown') : 'none'}`,
    `- ts-maps: ${status?.tsMaps ?? 'unknown'}`,
    `- Published tiles.json version: ${snapshot.published?.version ?? 'unreadable'}`,
  ]
  if (status?.tail?.length)
    lines.push('', 'Log tail:', '', '```', ...status.tail.slice(-40), '```')
  const fingerprint = problems.map(p => `${p.kind}:${p.version ?? ''}`).join(',')
  return { title, body: lines.join('\n'), fingerprint }
}

/**
 * What is wrong with the TileJSON `host` answered to `?key=<key>`, or null.
 * Its tile links have to be on that host and carry the key: a map library
 * follows them as they are, so a link without it is a 401 for every tile.
 */
export function keyedTileJsonProblem(doc: { tiles?: unknown } | null, host: string, key: string): string | null {
  const tiles = Array.isArray(doc?.tiles) ? doc.tiles.map(String) : []
  if (!tiles.length || !tiles.every(url => url.startsWith(`${host}/`)))
    return `TileJSON tiles URLs do not reference ${new URL(host).host}`
  if (!tiles.every(url => new URL(url).searchParams.get('key') === key))
    return 'TileJSON tiles URLs do not carry the key they were asked for with'
  return null
}
