import { parseGazetteerQuery } from 'ts-maps/gazetteer'
import { searchPlacesConfigured } from '../../Support/placeSearch'

/**
 * GET /api/geo/search?q=San Diego — places by name, for planning a trip
 * somewhere you are not.
 *
 * Answered from the GeoNames gazetteer on this server (ts-maps/gazetteer):
 * towns and cities, with no quota to run out of while someone types. With
 * `GEO_SEARCH_SOURCE=mapshq` and a MapsHQ key (config/geo.ts), MapsHQ answers
 * first, street addresses included, and the gazetteer still answers whenever
 * MapsHQ is slow, down or finds nothing (app/Support/placeSearch.ts). `lat`,
 * `lng`, `countries` and `bbox` bias either. Same `{ results }` shape as the
 * ts-maps GazetteerGeocoder expects, so a map's search box can point straight
 * at this route.
 *
 * With nothing to search (no `buddy geo:import` yet, and no MapsHQ answer)
 * this answers `available: false` with no results rather than an error, and
 * the page says place search is not ready instead of "no matches".
 */
export default new Action({
  name: 'Geo Search',
  description: 'Search places by name',
  method: 'GET',
  async handle(request) {
    const { query, options } = parseGazetteerQuery(key => request.get(key))
    const answer = await searchPlacesConfigured(query, options)
    if (!answer.available)
      return response.json({ success: true, available: false, results: [] })
    return response.json({ success: true, available: true, results: answer.results, attribution: answer.attribution })
  },
})
