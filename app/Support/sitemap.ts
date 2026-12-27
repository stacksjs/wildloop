import { db } from '@stacksjs/orm'
import { safeQuery } from './safeQuery'

/**
 * Sitemaps.
 *
 * The catalog is the reason to index this site at all: hundreds of thousands
 * of trail pages that nothing links to from the homepage, and which a crawler
 * would therefore never find on its own. A sitemap is the only way to say they
 * exist.
 *
 * That size is also why this is an INDEX rather than one file. The protocol
 * caps a single sitemap at 50,000 URLs; a dump of every trail would be
 * rejected whole, so nothing at all would get indexed. `/sitemap.xml`
 * therefore lists children — one for the static pages, one per chunk of
 * trails — and each is fetched separately.
 *
 * Registered in `routes/api.ts`, so the handlers live under that file's `/api`
 * prefix, and served at the ROOT — `config/server.ts#rewrites` maps the root
 * paths onto them. The root is not a preference: Google probes `/sitemap.xml`
 * directly and Search Console will not accept a submission it cannot fetch
 * there, so an index reachable only under `/api/` is one most crawlers never
 * see. Both paths answer; the root is the canonical one and the only one
 * robots.txt and the index itself name.
 *
 * The framework already answers a bare `/sitemap.xml` with a list derived from
 * the route table — useful, but it cannot know about trails, which are rows
 * rather than routes.
 *
 * Routes (public path → handler):
 *   /sitemap.xml               → /api/sitemap.xml               the index
 *   /sitemap-pages.xml         → /api/sitemap-pages.xml         everything that is not a database row
 *   /sitemap-trails-{page}.xml → /api/sitemap-trails-{page}.xml one chunk of trail pages, 1-based
 */

import { NOT_FOLDED_SQL } from './trailFragments'

const SITE_URL = 'https://wildloop.org'

/** Comfortably under the protocol's 50,000, with room for the file to grow. */
const TRAILS_PER_CHUNK = 25_000

interface StaticPage {
  path: string
  changefreq: 'hourly' | 'daily' | 'weekly' | 'monthly' | 'yearly'
  priority: string
}

/**
 * The pages that exist regardless of what is in the database.
 *
 * `changefreq` and `priority` are hints a crawler is free to ignore, and most
 * do. They are here because getting them wrong — marking the terms page
 * `hourly` — actively wastes crawl budget on a site with this many URLs.
 */
const STATIC_PAGES: StaticPage[] = [
  { path: '/', changefreq: 'daily', priority: '1.0' },
  { path: '/trails', changefreq: 'daily', priority: '0.9' },
  { path: '/territories', changefreq: 'daily', priority: '0.8' },
  { path: '/feed', changefreq: 'hourly', priority: '0.7' },
  { path: '/events', changefreq: 'daily', priority: '0.7' },
  { path: '/clubs', changefreq: 'daily', priority: '0.7' },
  { path: '/records', changefreq: 'weekly', priority: '0.7' },
  { path: '/leaderboard', changefreq: 'daily', priority: '0.6' },
  { path: '/athletes', changefreq: 'weekly', priority: '0.6' },
  { path: '/challenges', changefreq: 'weekly', priority: '0.5' },
  { path: '/routes', changefreq: 'weekly', priority: '0.5' },
  { path: '/app', changefreq: 'monthly', priority: '0.6' },
  { path: '/support', changefreq: 'monthly', priority: '0.4' },
  { path: '/register', changefreq: 'yearly', priority: '0.4' },
  { path: '/login', changefreq: 'yearly', priority: '0.3' },
  { path: '/privacy', changefreq: 'yearly', priority: '0.2' },
  { path: '/terms', changefreq: 'yearly', priority: '0.2' },
]

const ISO_DATE_PREFIX = /^\d{4}-\d{2}-\d{2}/

/** `YYYY-MM-DD`, which is all `<lastmod>` needs and all we can honestly give. */
function isoDate(value?: unknown): string {
  if (typeof value === 'string' && ISO_DATE_PREFIX.test(value))
    return value.slice(0, 10)
  const date = value ? new Date(value as string) : new Date()
  return (Number.isNaN(date.getTime()) ? new Date() : date).toISOString().slice(0, 10)
}

function xmlResponse(body: string): Response {
  return new Response(body, {
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      // Crawlers re-fetch a sitemap often, and the catalog changes on an
      // ingest rather than on a request.
      'Cache-Control': 'public, max-age=3600',
    },
  })
}

const TRAIL_COUNT_TTL_MS = 300_000
let cachedTrailCount: { at: number, count: number } | null = null

/**
 * Trail pages worth a crawler's time: not the pieces of other trails, whose
 * pages are permanent redirects to the trail they are part of (#1002). A
 * sitemap that lists a redirect is one a search console reports as broken.
 */
async function trailCount(): Promise<number> {
  if (cachedTrailCount && Date.now() - cachedTrailCount.at < TRAIL_COUNT_TTL_MS)
    return cachedTrailCount.count
  // Covering counts on trails and trail_parts instead of 600k rowid probes.
  const [rows, pieces] = await Promise.all([
    safeQuery(() => Trail.query().count(), 0),
    safeQuery(() => db.sql`SELECT COUNT(*) AS n FROM trail_parts`.execute(), []) as Promise<Array<{ n: number }>>,
  ])
  const count = Math.max(0, (Number(rows) || 0) - (Number(pieces?.[0]?.n ?? 0) || 0))
  if (count > 0)
    cachedTrailCount = { at: Date.now(), count }
  return count
}

/** How many trail chunks there are. Always at least one, even when empty. */
async function trailChunks(): Promise<number> {
  return Math.max(1, Math.ceil((await trailCount()) / TRAILS_PER_CHUNK))
}

/** `/sitemap.xml` */
export async function sitemapIndex(): Promise<Response> {
  const today = isoDate()
  const chunks = await trailChunks()

  // A sitemap index holds only <sitemap> entries — mixing <url> in makes the
  // document invalid, which is why the static pages get a child of their own
  // rather than being inlined here.
  const children = [
    `${SITE_URL}/sitemap-pages.xml`,
    ...Array.from({ length: chunks }, (_, i) => `${SITE_URL}/sitemap-trails-${i + 1}.xml`),
  ]

  const body = children
    .map(loc => `  <sitemap>\n    <loc>${loc}</loc>\n    <lastmod>${today}</lastmod>\n  </sitemap>`)
    .join('\n')

  return xmlResponse(
    `<?xml version="1.0" encoding="UTF-8"?>\n`
    + `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</sitemapindex>\n`,
  )
}

/** `/sitemap-pages.xml` */
export async function sitemapPages(): Promise<Response> {
  const today = isoDate()

  const body = STATIC_PAGES.map(page =>
    `  <url>\n`
    + `    <loc>${SITE_URL}${page.path}</loc>\n`
    + `    <lastmod>${today}</lastmod>\n`
    + `    <changefreq>${page.changefreq}</changefreq>\n`
    + `    <priority>${page.priority}</priority>\n`
    + `  </url>`).join('\n')

  return xmlResponse(
    `<?xml version="1.0" encoding="UTF-8"?>\n`
    + `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>\n`,
  )
}

/**
 * The chunk number in a trail sitemap path, or null for any other path.
 *
 * The router cannot hold a parameter inside a segment, so
 * `/sitemap-trails-{page}.xml` matched every single-segment path under /api
 * that no other route claimed: `/api/anything` answered 200 with a sitemap
 * instead of a JSON 404.
 */
export function trailSitemapPage(pathname: string): number | null {
  const match = /\/sitemap-trails-(\d+)\.xml$/.exec(pathname)
  return match ? Number(match[1]) : null
}

/**
 * `/sitemap-trails-{page}.xml`
 *
 * A page beyond the last chunk answers with an empty but valid urlset rather
 * than a 404: a crawler that requested it read the number off our own index,
 * and an error there costs it trust in the whole set.
 */
export async function sitemapTrails(page: unknown): Promise<Response> {
  const requested = Number(page)
  const index = Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : 1

  // Only the columns written below: the rows carry their stored lines, and a
  // chunk is 25,000 of them.
  const rows = await safeQuery(() => Trail.query()
    .select('id', 'updated_at', 'created_at', 'national_trail')
    .whereRaw(NOT_FOLDED_SQL)
    .orderBy('id', 'asc')
    .limit(TRAILS_PER_CHUNK)
    .offset((index - 1) * TRAILS_PER_CHUNK)
    .get(), [])

  const body = (rows as any[]).map((trail) => {
    return `  <url>\n`
      + `    <loc>${SITE_URL}/trail/${trail.id}</loc>\n`
      + `    <lastmod>${isoDate(trail.updated_at ?? trail.created_at)}</lastmod>\n`
      + `    <changefreq>monthly</changefreq>\n`
      // A National Scenic Trail is a destination somebody searches for by
      // name; a forest-service connector spur is not. Both belong here, but
      // not at the same weight.
      + `    <priority>${trail.national_trail ? '0.8' : '0.5'}</priority>\n`
      + `  </url>`
  }).join('\n')

  return xmlResponse(
    `<?xml version="1.0" encoding="UTF-8"?>\n`
    + `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}${body ? '\n' : ''}</urlset>\n`,
  )
}
