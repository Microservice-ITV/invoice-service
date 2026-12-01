import { createRequire } from 'node:module';
import { PrismaClient } from '@prisma/client';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import logger from '@/utils/logger';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  throw new Error('DATABASE_URL is required');
}

type AdapterPoolInput = Exclude<ConstructorParameters<typeof PrismaMariaDb>[0], string>;
type InstrumentableAdapterPool = AdapterPoolInput & {
  execute: (...args: never[]) => Promise<unknown>;
  on: (event: 'acquire', listener: () => void) => unknown;
};

const adapterRequire = createRequire(require.resolve('@prisma/adapter-mariadb'));
const { createPool } = adapterRequire('mariadb') as {
  createPool: (connectionString: string) => InstrumentableAdapterPool;
};

const normalizedDatabaseUrl = (() => {
  try {
    const url = new URL(databaseUrl);
    if (!url.searchParams.has('prepareCacheLength')) {
      url.searchParams.set('prepareCacheLength', '0');
    }
    if (url.protocol === 'mysql:') url.protocol = 'mariadb:';
    if (url.hostname.startsWith('[') && url.hostname.endsWith(']')) {
      url.hostname = encodeURIComponent(url.hostname.slice(1, -1));
    }
    return url.toString();
  } catch {
    return databaseUrl;
  }
})();
const databasePool = createPool(normalizedDatabaseUrl);
const adapter = new PrismaMariaDb(databasePool, { disposeExternalPool: true });

const prisma = new PrismaClient({
  adapter,
  log: [
    { level: 'query', emit: 'event' },
    { level: 'error', emit: 'stdout' },
    { level: 'warn', emit: 'stdout' },
  ],
});

if (process.env.NODE_ENV === 'development') {
  prisma.$on('query', (event: { query: string; params: string; duration: number }) => {
    logger.debug('Query: ' + event.query);
    logger.debug('Params: ' + event.params);
    logger.debug('Duration: ' + event.duration + 'ms');
  });
}

process.once('beforeExit', async () => {
  await prisma.$disconnect();
  logger.info('Database connection closed');
});

export default prisma;
