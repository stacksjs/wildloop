import type { EnvConfig } from '@stacksjs/env'
import { schema } from '@stacksjs/validation'

/**
 * **Env Configuration & Validations**
 *
 * This configuration defines all of your Env validations. Because Stacks is fully-typed, you
 * may hover any of the options below and the definitions will be provided. In case you
 * have any questions, feel free to reach out via Discord or GitHub Discussions.
 */
export default {
  APP_NAME: {
    validation: schema.string(),
    default: 'Stacks',
  },

  APP_ENV: {
    validation: schema.enum(['local', 'dev', 'stage', 'prod']),
    default: 'local',
  },

  APP_KEY: {
    validation: schema.string(),
    default: 'base64:1234567890',
  },

  PORT: {
    validation: schema.number(),
    default: 3000,
  },

  PORT_BACKEND: {
    validation: schema.number(),
    default: 3000,
  },

  PORT_ADMIN: {
    validation: schema.number(),
    default: 3000,
  },

  PORT_LIBRARY: {
    validation: schema.number(),
    default: 3000,
  },

  PORT_DESKTOP: {
    validation: schema.number(),
    default: 3000,
  },

  PORT_EMAIL: {
    validation: schema.number(),
    default: 3000,
  },
  PORT_DOCS: {
    validation: schema.number(),
    default: 3000,
  },

  PORT_INSPECT: {
    validation: schema.number(),
    default: 3000,
  },

  PORT_API: {
    validation: schema.number(),
    default: 3000,
  },

  PORT_SYSTEM_TRAY: {
    validation: schema.number(),
    default: 3000,
  },

  APP_MAINTENANCE: {
    validation: schema.boolean(),
    default: false,
  },

  DEBUG: {
    validation: schema.boolean(),
    default: false,
  },

  API_PREFIX: {
    validation: schema.string(),
    default: '/api',
  },

  DOCS_PREFIX: {
    validation: schema.string(),
    default: '/docs',
  },

  DB_CONNECTION: {
    validation: schema.enum(['mysql', 'sqlite', 'postgres']),
    // SQLite, matching config/database.ts, which explains why: this app ships
    // a file database that the API and the ingest worker both open. Declaring
    // mysql here said the opposite of what the app does, which is enough to
    // send somebody looking for a MySQL server that was never there.
    default: 'sqlite',
  },

  DB_HOST: {
    validation: schema.string(),
    default: 'localhost',
  },

  DB_PORT: {
    validation: schema.number(),
    default: 3306,
  },

  AWS_ACCOUNT_ID: {
    validation: schema.string(),
    default: '',
  },

  AWS_ACCESS_KEY_ID: {
    validation: schema.string(),
    default: '',
  },

  AWS_SECRET_ACCESS_KEY: {
    validation: schema.string(),
    default: '',
  },

  AWS_DEFAULT_REGION: {
    validation: schema.string(),
    default: '',
  },

  AWS_DEFAULT_PASSWORD: {
    validation: schema.string(),
    default: '',
  },

  MAIL_MAILER: {
    validation: schema.enum(['ses', 'sendmail', 'log', 'smtp']),
    default: 'ses',
  },

  MAIL_HOST: {
    validation: schema.string(),
    default: '',
  },

  MAIL_PORT: {
    validation: schema.number(),
    default: 465,
  },

  MAIL_USERNAME: {
    validation: schema.string(),
    default: '',
  },

  MAIL_PASSWORD: {
    validation: schema.string(),
    default: '',
  },

  MAIL_FROM_ADDRESS: {
    validation: schema.string(),
    default: '',
  },

  SEARCH_ENGINE_DRIVER: {
    validation: schema.enum(['meilisearch', 'algolia', 'typesense', 'opensearch', 'zig-search', 'database', 'collection', 'null']),
    default: 'zig-search',
  },

  // SearchHQ (`buddy hq:connect searchhq`) and self-hosted zig-search.
  SEARCHHQ_URL: {
    validation: schema.string(),
    default: 'https://searchhq.org',
  },

  SEARCHHQ_POOL_URL: {
    validation: schema.string(),
    default: 'https://pool.searchhq.org',
  },

  SEARCHHQ_KEY: {
    validation: schema.string(),
    default: '',
  },

  SEARCHHQ_READ_KEY: {
    validation: schema.string(),
    default: '',
  },

  SEARCHHQ_PROJECT_ID: {
    validation: schema.string(),
    default: '',
  },

  SEARCHHQ_INDEX_PREFIX: {
    validation: schema.string(),
    default: '',
  },

  SEARCHHQ_TIMEOUT_MS: {
    validation: schema.number(),
    default: 800,
  },

  ZIG_SEARCH_MODE: {
    validation: schema.enum(['server', 'embedded']),
    default: 'server',
  },

  ZIG_SEARCH_URL: {
    validation: schema.string(),
    default: '',
  },

  ZIG_SEARCH_HOST: {
    validation: schema.string(),
    default: '127.0.0.1',
  },

  ZIG_SEARCH_PORT: {
    validation: schema.number(),
    default: 8108,
  },

  ZIG_SEARCH_PROTOCOL: {
    validation: schema.enum(['http', 'https']),
    default: 'http',
  },

  ZIG_SEARCH_API_KEY: {
    validation: schema.string(),
    default: '',
  },

  ZIG_SEARCH_NAMESPACE: {
    validation: schema.string(),
    default: '',
  },

  ZIG_SEARCH_DATA_DIR: {
    validation: schema.string(),
    default: '',
  },

  STRIPE_SECRET_KEY: {
    validation: schema.string(),
    default: '',
  },

  STRIPE_PUBLISHABLE_KEY: {
    validation: schema.string(),
    default: '',
  },

  // Trail photos. See app/Support/photoStorage.ts.
  PHOTOS_DISK: {
    validation: schema.enum(['local', 's3']),
    default: 'local',
  },

  PHOTOS_LOCAL_ROOT: {
    validation: schema.string(),
    default: '',
  },

  PHOTOS_S3_BUCKET: {
    validation: schema.string(),
    default: '',
  },

  PHOTOS_S3_REGION: {
    validation: schema.string(),
    default: 'us-east-1',
  },

  PHOTOS_S3_PREFIX: {
    validation: schema.string(),
    default: '',
  },

  PHOTOS_S3_ACCESS_KEY_ID: {
    validation: schema.string(),
    default: '',
  },

  PHOTOS_S3_SECRET_ACCESS_KEY: {
    validation: schema.string(),
    default: '',
  },

  MEILISEARCH_HOST: {
    validation: schema.string(),
    default: '',
  },

  MEILISEARCH_KEY: {
    validation: schema.string(),
    default: '',
  },

  FRONTEND_APP_ENV: {
    validation: schema.enum(['development', 'staging', 'production']),
    default: 'development',
  },

  FRONTEND_APP_URL: {
    validation: schema.string(),
    default: '',
  },

  ANALYTICSHQ_APP_ID: {
    validation: schema.string(),
    default: '',
  },
} satisfies EnvConfig
