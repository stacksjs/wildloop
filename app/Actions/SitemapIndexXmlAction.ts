import { sitemapIndex } from '../Support/sitemap'

export default new Action({
  name: 'Sitemap Index Xml',
  description: 'Serve the top-level sitemap XML index',
  method: 'GET',

  async handle() {
    return sitemapIndex()
  },
})
