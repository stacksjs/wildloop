import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { intro, log, outro } from '@stacksjs/cli'
import { db } from '@stacksjs/orm'
import { ExitCode } from '@stacksjs/types'
import { listSearchhqCollections, reportSearchhqIndexSync, resolveSearchhqConfig, searchhqHealth } from '../Support/searchhq'
import { parseCollectionSelection, syncSearchhqIndexes } from '../Support/searchSync'

/**
 * `buddy search:sync` — provision SearchHQ (`zig-search`) collections, push
 * outdoor/trail synonyms, and stream Wildloop's trails, places, athletes,
 * clubs and events into SearchHQ in bounded keyset batches.
 *
 * Examples:
 *   ./buddy search:sync --status
 *   ./buddy search:sync --only=places,clubs,events
 *   ./buddy search:sync --swap --batch=1000
 */
export default function (cli: CLI) {
  cli
    .command('search:sync', 'Sync Wildloop trails, places, athletes, clubs and events into SearchHQ')
    .option('--only <collections>', 'Comma-separated list: places,trails,athletes,clubs,events')
    .option('--batch <size>', 'Documents per NDJSON batch (50..2000)', { default: 500 })
    .option('--limit <count>', 'Maximum documents per collection (for smoke runs)')
    .option('--swap', 'Build fresh timestamped collections and swap aliases atomically', { default: false })
    .option('--no-synonyms', 'Skip pushing outdoor/trail synonym sets')
    .option('--status', 'Show SearchHQ health and collection document counts without syncing', { default: false })
    .option('--dry-run', 'Count rows without writing to SearchHQ', { default: false })
    .action(async (options: {
      only?: string
      batch?: number | string
      limit?: number | string
      swap?: boolean
      synonyms?: boolean
      status?: boolean
      dryRun?: boolean
    }) => {
      const perf = await intro('buddy search:sync')
      const cfg = resolveSearchhqConfig()

      if (options.status) {
        const health = await searchhqHealth({ config: cfg })
        if (!health.configured) {
          log.info('SearchHQ is not configured (set SEARCHHQ_KEY via `./buddy hq:connect searchhq`, or set ZIG_SEARCH_URL).')
          await outro('SearchHQ not configured', { startTime: perf, useSeconds: true })
          process.exit(ExitCode.Success)
        }
        const cols = health.ok ? await listSearchhqCollections({ config: cfg }) : []
        log.info(`Endpoint: ${health.baseUrl} (${health.ok ? 'ok' : health.detail}, ${health.latencyMs ?? 0}ms)`)
        if (cols.length === 0)
          log.info('Collections: none yet (run `./buddy search:sync` to populate)')
        else
          for (const col of cols) log.info(`  - ${col.name}: ${col.documents.toLocaleString('en-US')} documents`)
        await outro(health.ok ? 'SearchHQ healthy' : 'SearchHQ unhealthy', { startTime: perf, useSeconds: true })
        process.exit(health.ok ? ExitCode.Success : ExitCode.FatalError)
      }

      if (!cfg.enabled && !options.dryRun) {
        log.info('SearchHQ is not configured; skipping sync. Run `./buddy hq:connect searchhq` or set ZIG_SEARCH_URL to enable.')
        await outro('Skipped (SearchHQ not configured)', { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }

      const collections = parseCollectionSelection(options.only)
      const batchSize = Number(options.batch) || 500
      const limit = options.limit ? Number(options.limit) : undefined

      const run = async (sql: string, params: unknown[] = []) => (await db.sql`${db.unsafe(sql, params)}`.execute() as any[]) ?? []

      try {
        const report = await syncSearchhqIndexes(run, {
          collections,
          batchSize,
          limit,
          swap: Boolean(options.swap),
          synonyms: options.synonyms !== false,
          dryRun: Boolean(options.dryRun),
        }, { config: cfg, log: line => log.info(line) })

        const totalIndexed = report.collections.reduce((sum, item) => sum + item.indexed, 0)
        const totalScanned = report.collections.reduce((sum, item) => sum + item.scanned, 0)
        const totalFailed = report.collections.reduce((sum, item) => sum + item.failed, 0)

        if (!options.dryRun && totalFailed === 0 && totalIndexed > 0) {
          const commitSha = process.env.GIT_COMMIT || process.env.GITHUB_SHA || undefined
          const deploymentId = process.env.DEPLOYMENT_ID || undefined
          await reportSearchhqIndexSync({ commitSha, deploymentId }, { config: cfg })
        }

        await outro(
          options.dryRun
            ? `Dry run scanned ${totalScanned.toLocaleString('en-US')} documents across ${report.collections.length} collection(s).`
            : `Synced ${totalIndexed.toLocaleString('en-US')} / ${totalScanned.toLocaleString('en-US')} documents (${totalFailed} failed).`,
          { startTime: perf, useSeconds: true },
        )
        process.exit(totalFailed > 0 ? ExitCode.FatalError : ExitCode.Success)
      }
      catch (error) {
        await outro('SearchHQ sync failed', { startTime: perf, useSeconds: true }, error as Error)
        process.exit(ExitCode.FatalError)
      }
    })
}
