import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RequestCache, SingleFlight } from '../src/cache/request-cache.js';

function fakeClock() {
  let current = 0;
  return {
    now: () => current,
    advance(milliseconds: number) {
      current += milliseconds;
    },
  };
}

test('request cache：命中刷新 LRU 顺序，容量只淘汰最旧项', () => {
  const clock = fakeClock();
  const cache = new RequestCache<string>({ maxEntries: 2, ttlMs: 1_000, now: clock.now });

  cache.put('a', 'A');
  clock.advance(1);
  cache.put('b', 'B');
  assert.equal(cache.get('a'), 'A');
  clock.advance(1);
  cache.put('c', 'C');

  assert.equal(cache.get('a'), 'A');
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('c'), 'C');
  assert.equal(cache.size, 2);
});

test('request cache：miss、TTL 到期、显式删除、clear 和 dispose', () => {
  const clock = fakeClock();
  const cache = new RequestCache<number>({ maxEntries: 3, ttlMs: 10, now: clock.now });

  assert.equal(cache.get('missing'), undefined);
  cache.put('key', 1);
  assert.equal(cache.get('key'), 1);
  clock.advance(10);
  assert.equal(cache.get('key'), undefined);
  assert.equal(cache.size, 0);

  cache.put('key', 2);
  assert.equal(cache.delete('key'), true);
  assert.equal(cache.delete('key'), false);
  cache.put('a', 1);
  cache.put('b', 2);
  cache.clear();
  assert.equal(cache.size, 0);
  cache.put('after-clear', 3);
  cache.dispose();
  assert.equal(cache.size, 0);
  assert.equal(cache.get('after-clear'), undefined);
  cache.put('after-dispose', 4);
  assert.equal(cache.get('after-dispose'), undefined);
});

test('request cache：clone 隔离写入对象和读取对象', () => {
  const cache = new RequestCache<{ values: string[] }>({
    maxEntries: 2,
    ttlMs: 100,
    clone: value => ({ values: [...value.values] }),
  });
  const original = { values: ['before'] };
  cache.put('object', original);
  original.values.push('after-put');

  const first = cache.get('object');
  assert.deepEqual(first, { values: ['before'] });
  first?.values.push('after-get');
  assert.deepEqual(cache.get('object'), { values: ['before'] });
});

test('single-flight：同键并发请求只执行一次，leader 成功后清理', async () => {
  const flights = new SingleFlight<string>();
  let calls = 0;
  let resolveLeader!: (value: string) => void;
  const pending = new Promise<string>(resolve => { resolveLeader = resolve; });

  const leader = flights.run('same', () => {
    calls++;
    return pending;
  });
  const waiter = flights.run('same', () => {
    calls++;
    return Promise.resolve('wrong');
  });

  assert.equal(leader.status, 'leader');
  assert.equal(waiter.status, 'coalesced');
  assert.equal(waiter.promise, leader.promise);
  assert.equal(calls, 1);
  resolveLeader('done');
  assert.deepEqual(await Promise.all([leader.promise, waiter.promise]), ['done', 'done']);
  await Promise.resolve();
  assert.equal(flights.size, 0);
});
test('single-flight：leader 失败后清理，下一次请求可以重试', async () => {
  const flights = new SingleFlight<number>();
  let calls = 0;
  const first = flights.run('retry', () => {
    calls++;
    return Promise.reject(new Error('first failure'));
  });
  const waiter = flights.run('retry', () => Promise.resolve(99));
  await assert.rejects(first.promise, /first failure/);
  await assert.rejects(waiter.promise, /first failure/);
  await Promise.resolve();
  assert.equal(flights.size, 0);

  const second = flights.run('retry', () => {
    calls++;
    return Promise.resolve(2);
  });
  assert.equal(second.status, 'leader');
  assert.equal(await second.promise, 2);
  assert.equal(calls, 2);
});

test('single-flight：旧 promise 的清理不会删除后来登记的新 promise', async () => {
  const flights = new SingleFlight<string>();
  let resolveOld!: (value: string) => void;
  let resolveNew!: (value: string) => void;
  const oldPromise = new Promise<string>(resolve => { resolveOld = resolve; });
  const newPromise = new Promise<string>(resolve => { resolveNew = resolve; });
  const old = flights.run('same', oldPromise);
  assert.equal(flights.delete('same', old.promise), true);
  const current = flights.run('same', newPromise);
  assert.equal(current.status, 'leader');

  resolveOld('old');
  await old.promise;
  await Promise.resolve();
  assert.equal(flights.get('same'), current.promise);
  resolveNew('new');
  assert.equal(await current.promise, 'new');
  await Promise.resolve();
  assert.equal(flights.size, 0);
});
