import assert from 'node:assert/strict';
import test from 'node:test';
import { InvoiceCacheService } from '@/services/invoice-cache.service';

class MemoryCacheStore {
  private readonly values = new Map<string, string>();
  delayValueReads = false;
  multiReads = 0;

  async get(key: string) {
    return this.values.get(key) ?? null;
  }

  async mGet(keys: string[]) {
    this.multiReads += 1;
    if (this.delayValueReads) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return keys.map((key) => this.values.get(key) ?? null);
  }

  async set(key: string, value: string) {
    this.values.set(key, value);
    return 'OK';
  }

  async incr(key: string) {
    const value = Number(this.values.get(key) ?? '0') + 1;
    this.values.set(key, String(value));
    return value;
  }
}

test('invoice cache reuses scoped values and invalidation switches generations', async () => {
  const store = new MemoryCacheStore();
  const cache = new InvoiceCacheService(async () => store);
  let loads = 0;
  const load = async () => ({ status: `value-${++loads}` });

  assert.deepEqual(await cache.getOrLoad('customer:one:list:page=1', 30, load), { status: 'value-1' });
  assert.deepEqual(await cache.getOrLoad('customer:one:list:page=1', 30, load), { status: 'value-1' });
  assert.deepEqual(await cache.getOrLoad('customer:two:list:page=1', 30, load), { status: 'value-2' });
  assert.equal(store.multiReads, 3);

  await cache.invalidate();

  assert.deepEqual(await cache.getOrLoad('customer:one:list:page=1', 30, load), { status: 'value-3' });
  assert.equal(loads, 3);
});

test('concurrent cache misses share one database load', async () => {
  const store = new MemoryCacheStore();
  const cache = new InvoiceCacheService(async () => store);
  let loads = 0;
  const load = async () => {
    loads += 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return ['invoice'];
  };

  const [first, second] = await Promise.all([
    cache.getOrLoad('shop:one:list:page=1', 30, load),
    cache.getOrLoad('shop:one:list:page=1', 30, load),
  ]);

  assert.deepEqual(first, ['invoice']);
  assert.deepEqual(second, ['invoice']);
  assert.equal(loads, 1);
});

test('a Redis multi-read timeout uses the current-generation local value and avoids a database reload', async () => {
  const store = new MemoryCacheStore();
  const cache = new InvoiceCacheService(async () => store);
  let loads = 0;
  const key = 'customer:timeout:list:page=1';
  const load = async () => ({ value: `database-${++loads}` });

  assert.deepEqual(await cache.getOrLoad(key, 30, load), { value: 'database-1' });
  await new Promise((resolve) => setImmediate(resolve));
  store.delayValueReads = true;

  assert.deepEqual(await cache.getOrLoad(key, 30, load), { value: 'database-1' });
  assert.equal(loads, 1);

  await cache.invalidate();
  assert.deepEqual(await cache.getOrLoad(key, 30, load), { value: 'database-2' });
  assert.equal(loads, 2);
});

test('a timed-out Redis read does not use an expired local value', async () => {
  const store = new MemoryCacheStore();
  const cache = new InvoiceCacheService(async () => store);
  let loads = 0;
  const load = async () => ({ value: `database-${++loads}` });

  assert.deepEqual(await cache.getOrLoad('customer:expiry:list:page=1', 2, load), { value: 'database-1' });
  await new Promise((resolve) => setTimeout(resolve, 1_050));
  store.delayValueReads = true;

  assert.deepEqual(await cache.getOrLoad('customer:expiry:list:page=1', 2, load), { value: 'database-2' });
  assert.equal(loads, 2);
});

test('Redis provider failures use the database loader', async () => {
  const cache = new InvoiceCacheService(async () => {
    throw new Error('Redis offline');
  });
  let loads = 0;

  const result = await cache.getOrLoad('shop:one:detail:invoice', 60, async () => {
    loads += 1;
    return { id: 'invoice' };
  });

  assert.deepEqual(result, { id: 'invoice' });
  assert.equal(loads, 1);
});

test('Redis multi-read failures use the database loader', async () => {
  const store = new MemoryCacheStore();
  store.mGet = async () => {
    throw new Error('Redis read failed');
  };
  const cache = new InvoiceCacheService(async () => store);
  let loads = 0;

  const result = await cache.getOrLoad('customer:read-failure:list', 60, async () => {
    loads += 1;
    return { items: ['invoice'] };
  });

  assert.deepEqual(result, { items: ['invoice'] });
  assert.equal(loads, 1);
});

test('generation invalidation failures bypass cached invoice values and reload from the database', async () => {
  const store = new MemoryCacheStore();
  const cache = new InvoiceCacheService(async () => store);
  let loads = 0;

  await cache.getOrLoad('customer:one:detail:invoice-1', 60, async () => ({
    value: `database-${++loads}`,
  }));
  store.incr = async () => {
    throw new Error('Redis generation update failed');
  };

  await cache.invalidate();
  const result = await cache.getOrLoad('customer:one:detail:invoice-1', 60, async () => ({
    value: `database-${++loads}`,
  }));

  assert.deepEqual(result, { value: 'database-2' });
  assert.equal(loads, 2);
});

test('slow cache writes do not delay the database response', async () => {
  const store = new MemoryCacheStore();
  store.set = async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
    return 'OK';
  };
  const cache = new InvoiceCacheService(async () => store);

  const result = await Promise.race([
    cache.getOrLoad('customer:one:list:page=1', 30, async () => ({ items: ['invoice'] })),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('cache write blocked response')), 75)),
  ]);

  assert.deepEqual(result, { items: ['invoice'] });
});
