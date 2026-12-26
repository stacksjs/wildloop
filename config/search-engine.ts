import type { SearchEngineConfig } from '@stacksjs/types'

const envVars = typeof Bun !== 'undefined' ? Bun.env : process.env

const searchhqUrl = envVars.ZIG_SEARCH_URL
  || envVars.SEARCHHQ_POOL_URL
  || ((envVars.SEARCHHQ_KEY || envVars.SEARCHHQ_READ_KEY) && !envVars.ZIG_SEARCH_HOST ? 'https://pool.searchhq.org' : '')

const searchhqPort = envVars.ZIG_SEARCH_PORT ? Number(envVars.ZIG_SEARCH_PORT) : 8108

/**
 * **Search Engine Options**
 *
 * Wildloop's search (trails, places, athletes, clubs, events) is powered by
 * SearchHQ (`zig-search`). Connect an environment with `buddy hq:connect searchhq`
 * (which writes `SEARCHHQ_KEY` and `SEARCHHQ_READ_KEY`), or point `ZIG_SEARCH_URL`
 * / `ZIG_SEARCH_HOST` at a local or dedicated `zig-search` cluster.
 *
 * When no SearchHQ key or node is configured (e.g. offline local dev or unit
 * tests), search actions transparently fall back to SQLite / FTS5 so the app
 * remains usable without an external service.
 */
export default {
  driver: (envVars.SEARCH_ENGINE_DRIVER || 'zig-search') as SearchEngineConfig['driver'],

  zigSearch: {
    mode: (envVars.ZIG_SEARCH_MODE === 'embedded' ? 'embedded' : 'server') as 'server' | 'embedded',
    ...(searchhqUrl ? { url: searchhqUrl } : {}),
    host: envVars.ZIG_SEARCH_HOST || '127.0.0.1',
    port: Number.isFinite(searchhqPort) ? searchhqPort : 8108,
    protocol: (envVars.ZIG_SEARCH_PROTOCOL === 'https' ? 'https' : 'http') as 'http' | 'https',
    apiKey: envVars.ZIG_SEARCH_API_KEY || envVars.SEARCHHQ_KEY || envVars.SEARCHHQ_READ_KEY || '',
    namespace: envVars.ZIG_SEARCH_NAMESPACE || '',
    dataDir: envVars.ZIG_SEARCH_DATA_DIR || '',
  },

  perPage: 20,
} satisfies SearchEngineConfig
