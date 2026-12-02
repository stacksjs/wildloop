#!/usr/bin/env bun
/**
 * Tells someone when the planet basemap is unhealthy, through a GitHub issue
 * labelled `tiles-alert`, which notifies everyone watching the repository and
 * stays open until the tiles are healthy again. The Tiles workflow runs it:
 *
 *   open     after a failed run. Reads the alert `check` wrote to
 *            $TILES_ALERT_FILE (title, body with the build version, failing
 *            step and log tail, and a fingerprint) and opens the issue, or
 *            comments on the open one. The same fingerprint is posted once,
 *            so a problem that lasts for hours notifies once, not hourly. A
 *            run that failed before `check` could write anything (an install
 *            that broke, a crash) still alerts, once a day.
 *   resolve  after a passing check. Closes the open issue, saying so.
 *
 * Needs GH_TOKEN with issues: write; RUN_URL links the run.
 */
import { existsSync, readFileSync } from 'node:fs'
import process from 'node:process'

export const ALERT_LABEL = 'tiles-alert'

export interface Alert {
  title: string
  body: string
  fingerprint: string
}

/** Runs `gh` with arguments, answering stdout; throws when it fails. */
export type Gh = (args: string[]) => string

const marker = (fingerprint: string): string => `<!-- tiles-alert: ${fingerprint} -->`

/** The alert `check` wrote, or one for a run that failed before it could. */
export function readAlert(file: string | undefined, now: Date = new Date()): Alert {
  if (file && existsSync(file)) {
    const alert = JSON.parse(readFileSync(file, 'utf8')) as Alert
    if (alert?.title && alert.fingerprint)
      return alert
  }
  return {
    title: 'Tiles: the tiles workflow failed before its check finished',
    body: 'The run failed before `check` could assess the build (an install, a credential or the script itself). See the run log.',
    fingerprint: `run-failed:${now.toISOString().slice(0, 10)}`,
  }
}

function openIssue(gh: Gh): { number: number, body: string } | null {
  const found = JSON.parse(gh(['issue', 'list', '--label', ALERT_LABEL, '--state', 'open', '--limit', '1', '--json', 'number,body']) || '[]') as Array<{ number: number, body: string }>
  return found[0] ?? null
}

/** Open or update the alert issue. Answers what it did. */
export function openAlert(gh: Gh, alert: Alert, runUrl?: string): 'created' | 'commented' | 'already-reported' {
  const text = `${alert.body}${runUrl ? `\n\nRun: ${runUrl}` : ''}\n\n${marker(alert.fingerprint)}`
  const issue = openIssue(gh)
  if (issue) {
    const comments = JSON.parse(gh(['issue', 'view', String(issue.number), '--json', 'comments']) || '{}') as { comments?: Array<{ body: string }> }
    const seen = [issue.body, ...(comments.comments ?? []).map(c => c.body)].some(body => body?.includes(marker(alert.fingerprint)))
    if (seen)
      return 'already-reported'
    gh(['issue', 'comment', String(issue.number), '--body', `**${alert.title}**\n\n${text}`])
    return 'commented'
  }
  // The label may not exist yet in a fresh repository; creating it is idempotent with --force.
  gh(['label', 'create', ALERT_LABEL, '--force', '--color', 'B60205', '--description', 'The planet basemap build or its freshness needs attention'])
  gh(['issue', 'create', '--title', alert.title, '--label', ALERT_LABEL, '--body', text])
  return 'created'
}

/** Close the alert issue after a passing check. Answers whether there was one. */
export function resolveAlert(gh: Gh, runUrl?: string): boolean {
  const issue = openIssue(gh)
  if (!issue)
    return false
  gh(['issue', 'close', String(issue.number), '--comment', `The hourly check passes again: the newest build is healthy and tiles.json is fresh.${runUrl ? `\n\nRun: ${runUrl}` : ''}`])
  return true
}

const realGh: Gh = (args) => {
  const result = Bun.spawnSync(['gh', ...args], { stderr: 'pipe' })
  if (result.exitCode !== 0)
    throw new Error(`gh ${args.slice(0, 2).join(' ')} failed: ${result.stderr.toString().trim()}`)
  return result.stdout.toString()
}

if (import.meta.main) {
  const mode = process.argv[2] ?? 'open'
  const runUrl = process.env.RUN_URL
  if (mode === 'open') {
    const alert = readAlert(process.env.TILES_ALERT_FILE)
    console.log(`${alert.title}: ${openAlert(realGh, alert, runUrl)}`)
  }
  else if (mode === 'resolve') {
    console.log(resolveAlert(realGh, runUrl) ? 'tiles alert resolved' : 'no open tiles alert')
  }
  else {
    console.error('usage: bun scripts/tiles/alert.ts open|resolve')
    process.exit(1)
  }
}
