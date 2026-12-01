import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AccessContextCache,
  createAccessContextCacheKey,
} from '@/services/access-context-cache.service';

test('access-context cache coalesces concurrent requests and reuses the result briefly', async () => {
  const cache = new AccessContextCache<string>(1_000);
  let loads = 0;
  let completeLoad!: (value: string) => void;
  const load = () => {
    loads += 1;
    return new Promise<string>((resolve) => {
      completeLoad = resolve;
    });
  };

  const first = cache.getOrLoad('token-a', load);
  const second = cache.getOrLoad('token-a', load);
  await Promise.resolve();
  completeLoad('verified-context');

  assert.deepEqual(await Promise.all([first, second]), ['verified-context', 'verified-context']);
  assert.equal(await cache.getOrLoad('token-a', load), 'verified-context');
  assert.equal(loads, 1);
});

test('access-context cache expires entries and never serves stale context after expiry', async () => {
  let now = 100;
  const cache = new AccessContextCache<string>(100, 10, () => now);
  let loads = 0;
  const load = async () => `context-${++loads}`;

  assert.equal(await cache.getOrLoad('token-a', load), 'context-1');
  now = 199;
  assert.equal(await cache.getOrLoad('token-a', load), 'context-1');
  now = 200;
  assert.equal(await cache.getOrLoad('token-a', load), 'context-2');
  assert.equal(loads, 2);
});

test('access-context cache does not extend an authorization context beyond token expiry', async () => {
  let now = 1_000;
  const cache = new AccessContextCache<string>(1_000, 10, () => now);
  let loads = 0;
  const load = async () => `context-${++loads}`;

  assert.equal(await cache.getOrLoad('token-a', load, 25), 'context-1');
  now += 26;
  assert.equal(await cache.getOrLoad('token-a', load, 25), 'context-2');
  assert.equal(loads, 2);
});

test('access-context entries are isolated by user and token without storing bearer tokens as keys', async () => {
  const token = 'sensitive-bearer-token';
  const userAKey = createAccessContextCacheKey('user-a', token);
  const userBKey = createAccessContextCacheKey('user-b', token);
  const otherTokenKey = createAccessContextCacheKey('user-a', 'another-token');
  const cache = new AccessContextCache<string>();

  assert.notEqual(userAKey, token);
  assert.notEqual(userAKey, userBKey);
  assert.notEqual(userAKey, otherTokenKey);
  assert.equal(
    await cache.getOrLoad(userAKey, async () => 'user-a-shops'),
    'user-a-shops',
  );
  assert.equal(
    await cache.getOrLoad(userBKey, async () => 'user-b-shops'),
    'user-b-shops',
  );
  assert.equal(
    await cache.getOrLoad(userAKey, async () => 'unexpected'),
    'user-a-shops',
  );
});

test('failed authorization-context loads are not cached and can be retried', async () => {
  const cache = new AccessContextCache<string>();
  let loads = 0;

  await assert.rejects(
    cache.getOrLoad('token-a', async () => {
      loads += 1;
      throw new Error('Auth Service unavailable');
    }),
    /Auth Service unavailable/,
  );
  assert.equal(await cache.getOrLoad('token-a', async () => `context-${++loads}`), 'context-2');
  assert.equal(loads, 2);
});
