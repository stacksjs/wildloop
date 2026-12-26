import type { QueryBuilderOptions } from 'bun-query-builder'

// How queries behave, not which database they reach: the connection comes
// from config/database.ts (DB_DATABASE_PATH). A `database` named here once
// sent every model query in a QA run to database/stacks.sqlite.
const envVars = typeof Bun !== 'undefined' ? Bun.env : process.env

const config: QueryBuilderOptions = {
  verbose: envVars.DB_VERBOSE === 'true',
  timestamps: {
    createdAt: 'created_at',
    updatedAt: 'updated_at',
    defaultOrderColumn: 'created_at',
  },
  pagination: {
    defaultPerPage: 25,
    cursorColumn: 'id',
  },
  softDeletes: {
    enabled: false,
    column: 'deleted_at',
    defaultFilter: true,
  },
  sqlite: {
    // Custom pragmas replace bun-query-builder's defaults, so keep WAL, FKs,
    // and busy_timeout alongside a 32 MB page cache (SQLite defaults to 2 MB),
    // WAL-safe synchronous = NORMAL, and in-memory temp B-trees.
    pragmas: [
      'PRAGMA journal_mode = WAL',
      'PRAGMA foreign_keys = ON',
      'PRAGMA busy_timeout = 10000',
      'PRAGMA synchronous = NORMAL',
      'PRAGMA cache_size = -32768',
      'PRAGMA temp_store = MEMORY',
    ],
  },
}

export default config
