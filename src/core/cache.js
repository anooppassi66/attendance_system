const Redis = require('ioredis');
const config = require('../config');

// With REDIS_URL set, all API instances share one cache. Without it an
// in-process map is used, which is only correct for a single instance.
const redis = config.redisUrl
  ? new Redis(config.redisUrl, { maxRetriesPerRequest: 1, enableOfflineQueue: false, commandTimeout: 500 })
  : null;
// Settles once the first connection attempt has succeeded or failed.
const connected = redis && new Promise((resolve) => { redis.once('ready', resolve).once('error', resolve); });
redis?.on('error', (err) => console.error('Redis error:', err.message));

const memory = new Map();
const MEMORY_LIMIT = 10_000;

/** Caches JSON-serialisable results. A Redis outage falls through to the loader. */
async function cached(key, ttlSeconds, load) {
  if (redis) {
    try {
      const hit = await redis.get(key);
      if (hit) return JSON.parse(hit);
    } catch { /* fall through to the database */ }
  } else {
    const hit = memory.get(key);
    if (hit && hit.expires > Date.now()) return JSON.parse(hit.value);
  }
  const value = await load();
  if (value === undefined) return value;
  const json = JSON.stringify(value);
  if (redis) {
    await redis.set(key, json, 'EX', ttlSeconds).catch(() => {});
  } else {
    if (memory.size >= MEMORY_LIMIT) memory.clear();
    memory.set(key, { value: json, expires: Date.now() + ttlSeconds * 1000 });
  }
  return JSON.parse(json);
}

async function forget(...keys) {
  keys.forEach((key) => memory.delete(key));
  if (redis) await redis.del(...keys).catch((err) => console.error('Cache invalidation failed:', err.message));
}

module.exports = { redis, connected, cached, forget, close: () => redis?.quit().catch(() => {}) };
