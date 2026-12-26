import { sitemapTrails, trailSitemapPage } from '../Support/sitemap'

export default new Action({
  name: 'Sitemap Trails Page Xml',
  description: 'Serve one paginated trail sitemap XML file',
  method: 'GET',

  async handle(request) {
    // This pattern also catches every other unmatched single-segment /api path.
    const page = trailSitemapPage(new URL(request?.url ?? '/', 'http://localhost').pathname)
    return page === null
      ? Response.json({ success: false, error: 'Not found' }, { status: 404 })
      : sitemapTrails(page)
  },
})
