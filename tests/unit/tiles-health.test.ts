import type { Gh } from '../../scripts/tiles/alert'
import type { BuildStatus, TilesSnapshot } from '../../scripts/tiles/health'
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ALERT_LABEL, openAlert, readAlert, resolveAlert } from '../../scripts/tiles/alert'
import { assessTiles, keyedTileJsonProblem, versionTime } from '../../scripts/tiles/health'

const NOW = Date.UTC(2026, 10, 29, 12, 0) // Sunday 29 November 2026, 12:00 UTC: the weekly build's day
const minutesAgo = (m: number): string => new Date(NOW - m * 60_000).toISOString()

function status(state: BuildStatus['state'], extra: Partial<BuildStatus> = {}): BuildStatus {
  return { state, version: '20261129', tsMaps: '0.5.12', step: 'planetiler planet build', line: 'last line', tail: ['step one', 'last line'], updatedAt: minutesAgo(5), ...extra }
}

function snapshot(latest: BuildStatus | null, published: string | null, extra: Partial<TilesSnapshot> = {}): TilesSnapshot {
  return {
    latest: latest ? { version: latest.version, status: latest } : null,
    published: published === null ? null : { version: published },
    now: NOW,
    ...extra,
  }
}

describe('assessTiles: the five states', () => {
  it('FAILED with no instance left fails, naming the version, step and tail', () => {
    const health = assessTiles(snapshot(status('FAILED', { step: 'verify and publish', line: 'tile 14/2859/6614 has no "water" layer' }), '20261122'))
    expect(health.ok).toBe(false)
    expect(health.problems.map(p => p.kind)).toEqual(['failed'])
    expect(health.alert!.title).toBe('Tiles: build 20261129 failed')
    expect(health.alert!.body).toContain('verify and publish')
    expect(health.alert!.body).toContain('tile 14/2859/6614 has no "water" layer')
    expect(health.alert!.body).toContain('- Newest build: 20261129')
    expect(health.alert!.body).toContain('```\nstep one\nlast line\n```')
  })

  it('a RUNNING build whose heartbeat stopped fails', () => {
    const health = assessTiles(snapshot(status('RUNNING', { updatedAt: minutesAgo(95) }), '20261122'))
    expect(health.ok).toBe(false)
    expect(health.problems.map(p => p.kind)).toEqual(['silent'])
    expect(health.problems[0]!.message).toContain('95 min')
    expect(health.alert!.body).toContain('Failing step: planetiler planet build')
  })

  it('a healthy RUNNING build passes', () => {
    expect(assessTiles(snapshot(status('RUNNING', { updatedAt: minutesAgo(4) }), '20261122'))).toEqual({ ok: true, problems: [] })
  })

  it('a DONE build with a fresh tiles.json passes', () => {
    expect(assessTiles(snapshot(status('DONE'), '20261129'))).toEqual({ ok: true, problems: [] })
  })

  it('a DONE build with a stale tiles.json fails', () => {
    const health = assessTiles(snapshot(status('DONE', { version: '20261115' }), '20261115'))
    expect(health.ok).toBe(false)
    expect(health.problems.map(p => p.kind)).toEqual(['stale'])
    expect(health.problems[0]!.message).toContain('14 days old')
  })
})

describe('assessTiles: the rest', () => {
  it('a stale tiles.json fails even when no build was ever recorded', () => {
    const health = assessTiles(snapshot(null, '20261101'))
    expect(health.problems.map(p => p.kind)).toEqual(['stale'])
  })

  it('a build that never reported at all is silent', () => {
    const health = assessTiles({ latest: { version: '20261129', status: null }, published: { version: '20261122' }, now: NOW })
    expect(health.problems.map(p => p.kind)).toEqual(['silent'])
  })

  it('an unreadable tiles.json fails', () => {
    expect(assessTiles(snapshot(status('DONE'), null)).problems.map(p => p.kind)).toEqual(['unpublished'])
  })

  it('a machine this check had to terminate fails, unless it finished or its failure is already reported', () => {
    const reaped = [{ version: '20261129', reason: 'failed' }, { version: 'smoke-1', reason: 'older than 8 h' }, { version: 'x', reason: 'finished' }]
    const health = assessTiles(snapshot(status('FAILED'), '20261122', { reaped }))
    expect(health.problems.map(p => `${p.kind}:${p.version}`)).toEqual(['failed:20261129', 'machine:smoke-1'])
  })

  it('the eight-day limit counts from the build date', () => {
    expect(assessTiles(snapshot(null, '20261122')).ok).toBe(true) // 7.5 days
    expect(assessTiles(snapshot(null, '20261121')).ok).toBe(false) // 8.5 days
    expect(Number.isNaN(versionTime('smoke-1'))).toBe(true)
  })

  it('the fingerprint stays the same while the problem does', () => {
    const a = assessTiles(snapshot(status('FAILED'), '20261122'))
    const b = assessTiles({ ...snapshot(status('FAILED', { updatedAt: minutesAgo(65) }), '20261122'), now: NOW + 3_600_000 })
    expect(a.alert!.fingerprint).toBe(b.alert!.fingerprint)
    expect(a.alert!.fingerprint).toBe('failed:20261129')
  })
})

/** A fake `gh` over one repository's issues. */
function fakeGh(issues: Array<{ number: number, title: string, body: string, labels: string[], state: 'open' | 'closed', comments: string[] }> = []) {
  const calls: string[][] = []
  const gh: Gh = (args) => {
    calls.push(args)
    const [noun, verb] = args
    const open = issues.filter(i => i.state === 'open' && i.labels.includes(ALERT_LABEL))
    if (noun === 'issue' && verb === 'list')
      return JSON.stringify(open.slice(0, 1).map(i => ({ number: i.number, body: i.body })))
    if (noun === 'issue' && verb === 'view')
      return JSON.stringify({ comments: issues.find(i => i.number === Number(args[2]))!.comments.map(body => ({ body })) })
    if (noun === 'issue' && verb === 'comment') {
      issues.find(i => i.number === Number(args[2]))!.comments.push(args[args.indexOf('--body') + 1]!)
      return ''
    }
    if (noun === 'issue' && verb === 'create') {
      issues.push({ number: issues.length + 1, title: args[args.indexOf('--title') + 1]!, body: args[args.indexOf('--body') + 1]!, labels: [args[args.indexOf('--label') + 1]!], state: 'open', comments: [] })
      return ''
    }
    if (noun === 'issue' && verb === 'close') {
      issues.find(i => i.number === Number(args[2]))!.state = 'closed'
      return ''
    }
    if (noun === 'label')
      return ''
    throw new Error(`unexpected gh ${args.join(' ')}`)
  }
  return { gh, issues, calls }
}

describe('alert', () => {
  const failed = assessTiles(snapshot(status('FAILED'), '20261122')).alert!
  const stale = assessTiles(snapshot(null, '20261101')).alert!

  it('opens an issue with the alert, the run link and its fingerprint', () => {
    const { gh, issues } = fakeGh()
    expect(openAlert(gh, failed, 'https://github.com/x/y/actions/runs/1')).toBe('created')
    expect(issues).toHaveLength(1)
    expect(issues[0]!.title).toBe('Tiles: build 20261129 failed')
    expect(issues[0]!.labels).toEqual([ALERT_LABEL])
    expect(issues[0]!.body).toContain('Run: https://github.com/x/y/actions/runs/1')
    expect(issues[0]!.body).toContain('<!-- tiles-alert: failed:20261129 -->')
  })

  it('reports the same problem once, and a new one as a comment', () => {
    const { gh, issues } = fakeGh()
    openAlert(gh, failed)
    expect(openAlert(gh, failed)).toBe('already-reported')
    expect(openAlert(gh, stale)).toBe('commented')
    expect(openAlert(gh, stale)).toBe('already-reported')
    expect(issues).toHaveLength(1)
    expect(issues[0]!.comments).toHaveLength(1)
  })

  it('closes the open alert after a passing check, and does nothing without one', () => {
    const { gh, issues } = fakeGh()
    expect(resolveAlert(gh)).toBe(false)
    openAlert(gh, failed)
    expect(resolveAlert(gh)).toBe(true)
    expect(issues[0]!.state).toBe('closed')
    // After it is closed, the same problem coming back opens a new issue.
    expect(openAlert(gh, failed)).toBe('created')
  })

  it('reads the alert check wrote, or alerts once a day for a run that failed before it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tiles-alert-'))
    const file = join(dir, 'alert.json')
    writeFileSync(file, JSON.stringify(failed))
    expect(readAlert(file)).toEqual(failed)
    const fallback = readAlert(join(dir, 'missing.json'), new Date(NOW))
    expect(fallback.fingerprint).toBe('run-failed:2026-11-29')
  })
})

describe('the pipeline wiring', () => {
  const read = (path: string): Promise<string> => Bun.file(join(import.meta.dir, '../..', path)).text()

  it('the workflow alerts on failure and closes the alert after a passing check', async () => {
    const workflow = await read('.github/workflows/tiles.yml')
    expect(workflow).toContain('issues: write')
    expect(workflow).toMatch(/if: failure\(\)[\s\S]*bun scripts\/tiles\/alert\.ts open/)
    expect(workflow).toContain('bun scripts/tiles/alert.ts resolve')
    expect(workflow).toContain('TILES_ALERT_FILE')
  })

  it('the build reports its final state, step and tail before shutting down, by absolute path', async () => {
    const script = await read('scripts/tiles/remote-build.sh')
    const finish = script.slice(script.indexOf('finish() {'), script.indexOf('trap '))
    expect(finish.indexOf('/root/tiles/report.ts')).toBeGreaterThan(-1)
    expect(finish.indexOf('/root/tiles/report.ts')).toBeLessThan(finish.indexOf('shutdown'))
    expect(script).toContain('echo "$1" > /root/tiles/STEP')
    expect(await read('scripts/tiles/report.ts')).toContain('step: (await read(`${DIR}/STEP`))')
  })

  it('the launcher records the build before starting it, and check judges from the bucket', async () => {
    const launcher = await read('scripts/tiles/build-planet.ts')
    expect(launcher.indexOf('await record(\'RUNNING\'')).toBeLessThan(launcher.indexOf('setsid nohup ./remote-build.sh'))
    expect(launcher).toContain('_builds/latest.json')
    expect(launcher).toContain('assessTiles(')
    expect(launcher).toContain('https://tiles.mapshq.org')
    expect(launcher).toContain('probeMapsHqTilesHost()')
  })

  it('alerts when the tiles.mapshq.org host probe fails and stays green when it passes (#1019)', () => {
    const base = {
      latest: { version: '20261207', status: { state: 'DONE' as const, version: '20261207', line: 'ok', updatedAt: '2026-12-07T10:00:00Z' } },
      published: { version: '20261207' },
      now: Date.parse('2026-12-09T10:00:00Z'),
    }
    expect(assessTiles({ ...base, mapshqHost: { ok: true } }).ok).toBe(true)

    const failed = assessTiles({ ...base, mapshqHost: { ok: false, detail: 'HTTP 502' } })
    expect(failed.ok).toBe(false)
    expect(failed.problems.map(p => p.kind)).toContain('host')
    expect(failed.alert?.title).toBe('Tiles: tiles.mapshq.org is unhealthy')
    expect(failed.alert?.body).toContain('HTTP 502')
  })

  it('fails the host probe when its tile links lose the key', () => {
    const host = 'https://tiles.mapshq.org'
    const link = `${host}/planet/20261223/{z}/{x}/{y}.pbf`
    expect(keyedTileJsonProblem({ tiles: [`${link}?key=mapshq_pk_a`] }, host, 'mapshq_pk_a')).toBeNull()
    expect(keyedTileJsonProblem({ tiles: [link] }, host, 'mapshq_pk_a')).toContain('do not carry the key')
    expect(keyedTileJsonProblem({ tiles: [`${link}?key=mapshq_pk_b`] }, host, 'mapshq_pk_a')).toContain('do not carry the key')
    expect(keyedTileJsonProblem({ tiles: ['https://tiles.wildloop.org/a/{z}/{x}/{y}.pbf'] }, host, 'mapshq_pk_a')).toContain('do not reference tiles.mapshq.org')
    expect(keyedTileJsonProblem({}, host, 'mapshq_pk_a')).toContain('do not reference')
  })
})
