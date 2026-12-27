import { sitemapPages } from '../Support/sitemap'

export default new Action({
  name: 'Sitemap Pages Xml',
  description: 'Serve the static pages sitemap XML',
  method: 'GET',

  async handle() {
    return sitemapPages()
  },
})
