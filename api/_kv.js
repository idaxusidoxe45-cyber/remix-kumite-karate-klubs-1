const memoryStore = new Map();
// Hash emulation for the RAM-only fallback (local dev / preview without Upstash).
const memoryHashes = new Map();

const cleanEnv = (v) => (v ? String(v).trim().replace(/^["']|["']$/g, '') : '');

export function isKvConfigured() {
  return Boolean(cleanEnv(process.env.UPSTASH_REDIS_REST_URL) && cleanEnv(process.env.UPSTASH_REDIS_REST_TOKEN));
}

/**
 * Single low-level Upstash REST call.
 * Returns `{ configured: false }` when Upstash env vars are absent (RAM-only mode),
 * `{ configured: true, ok: true, result }` on success and
 * `{ configured: true, ok: false, status }` when the write/read really failed.
 */
async function kvCall(path, { method = 'GET', body } = {}) {
  const KV_URL = cleanEnv(process.env.UPSTASH_REDIS_REST_URL);
  const KV_TOKEN = cleanEnv(process.env.UPSTASH_REDIS_REST_TOKEN);

  if (!KV_URL || !KV_TOKEN) {
    return { configured: false, ok: false, result: null };
  }

  try {
    const res = await fetch(`${KV_URL}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${KV_TOKEN}`,
        ...(body !== undefined ? { 'Content-Type': 'text/plain; charset=utf-8' } : {}),
      },
      ...(body !== undefined ? { body } : {}),
    });

    if (!res.ok) {
      console.error('KV command failed:', path.split('/')[1], res.status);
      return { configured: true, ok: false, status: res.status, result: null };
    }

    const json = await res.json().catch(() => ({}));
    return { configured: true, ok: true, result: json?.result ?? null };
  } catch (error) {
    console.error('KV command error:', path.split('/')[1], error);
    return { configured: true, ok: false, error, result: null };
  }
}

/**
 * Executes one command through Upstash's JSON-array endpoint (`POST <url>` with
 * `[[CMD, ...args]]`). Used for hash commands so that record values (JSON with `/`,
 * `:`, base64 URLs) never have to survive URL path encoding.
 */
async function kvExec(args) {
  const KV_URL = cleanEnv(process.env.UPSTASH_REDIS_REST_URL);
  const KV_TOKEN = cleanEnv(process.env.UPSTASH_REDIS_REST_TOKEN);

  if (!KV_URL || !KV_TOKEN) {
    return { configured: false, ok: false, result: null };
  }

  try {
    const res = await fetch(KV_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${KV_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify([args]),
    });

    if (!res.ok) {
      console.error('KV exec failed:', args[0], res.status);
      return { configured: true, ok: false, status: res.status, result: null };
    }

    const json = await res.json().catch(() => null);
    const entry = Array.isArray(json) ? json[0] : json;
    if (entry && typeof entry === 'object' && entry.error) {
      console.error('KV exec error:', args[0], entry.error);
      return { configured: true, ok: false, result: null };
    }
    const result = entry && typeof entry === 'object' ? entry.result ?? null : entry ?? null;
    return { configured: true, ok: true, result };
  } catch (error) {
    console.error('KV exec error:', args[0], error);
    return { configured: true, ok: false, error, result: null };
  }
}

/**
 * Hash commands always go through Upstash's documented JSON-array endpoint
 * (`POST <url>` with `[["HSET", key, field, value]]`). This avoids relying on the
 * path form `POST /hset/{key}/{field}` with a raw body, whose argument handling
 * differs between Upstash REST versions and could silently store an empty value.
 */
async function kvHash(cmd, key, field, valueJson) {
  const args = [cmd, key];
  if (field !== undefined) args.push(field);
  if (valueJson !== undefined) args.push(valueJson);
  return kvExec(args);
}

function getMemoryHash(hashKey) {
  if (!memoryHashes.has(hashKey)) memoryHashes.set(hashKey, new Map());
  return memoryHashes.get(hashKey);
}

function unwrapUpstashValue(rawResult, fallback) {
  if (rawResult === null || rawResult === undefined) return fallback;
  let val = rawResult;
  // Unwrap single or accidental legacy double-JSON encoding cleanly
  for (let i = 0; i < 2; i++) {
    if (typeof val === 'string') {
      try {
        val = JSON.parse(val);
      } catch {
        break;
      }
    }
  }
  return val === null || val === undefined ? fallback : val;
}

export async function getCloudData(key, fallback) {
  const res = await kvCall(`/get/${encodeURIComponent(key)}`);
  if (res.configured && res.ok) {
    return unwrapUpstashValue(res.result, fallback);
  }
  return memoryStore.has(key) ? memoryStore.get(key) : fallback;
}

/**
 * Persists a JSON value.
 * @returns {Promise<boolean>} `true` when the value was definitely persisted
 * (including the intentional RAM-only mode), `false` when Upstash is configured
 * but the write failed — callers must NOT report success in that case.
 */
export async function saveCloudData(key, value) {
  memoryStore.set(key, value);

  if (!isKvConfigured()) return true;

  const res = await kvCall(`/set/${encodeURIComponent(key)}`, {
    method: 'POST',
    body: JSON.stringify(value),
  });
  return res.ok;
}

/* ------------------------------------------------------------------ *
 * Atomic per-field storage (Redis hash).
 * Unlike read-modify-write of one big JSON array, `hset`/`hdel` only
 * touch a single record, so concurrent writers never overwrite each
 * other and no submission is lost.
 * ------------------------------------------------------------------ */

export async function setHashRecord(hashKey, field, value) {
  const key = String(hashKey);
  const f = String(field);
  getMemoryHash(key).set(f, value);

  if (!isKvConfigured()) return true;

  const res = await kvHash('HSET', key, f, JSON.stringify(value));
  return res.ok;
}

export async function getHashRecord(hashKey, field) {
  const key = String(hashKey);
  const f = String(field);

  if (!isKvConfigured()) {
    return getMemoryHash(key).get(f) ?? null;
  }

  const res = await kvHash('HGET', key, f);
  if (!res.ok) return null;
  return unwrapUpstashValue(res.result, null);
}

/** @returns {Promise<Record<string, any>|null>} map of records, or `null` when the read failed. */
export async function getHashAll(hashKey) {
  const key = String(hashKey);

  if (!isKvConfigured()) {
    return Object.fromEntries(getMemoryHash(key));
  }

  const res = await kvHash('HGETALL', key);
  if (!res.ok) return null;

  const flat = Array.isArray(res.result) ? res.result : [];
  const out = {};
  for (let i = 0; i + 1 < flat.length; i += 2) {
    out[String(flat[i])] = unwrapUpstashValue(flat[i + 1], null);
  }
  return out;
}

export async function deleteHashRecord(hashKey, field) {
  const key = String(hashKey);
  const f = String(field);
  getMemoryHash(key).delete(f);

  if (!isKvConfigured()) return true;

  const res = await kvHash('HDEL', key, f);
  return res.ok;
}

/** @returns {Promise<number|null>} number of records, or `null` when the read failed. */
export async function getHashLength(hashKey) {
  const key = String(hashKey);

  if (!isKvConfigured()) {
    return getMemoryHash(key).size;
  }

  const res = await kvHash('HLEN', key);
  if (!res.ok) return null;
  const n = Number(res.result);
  return Number.isFinite(n) ? n : null;
}

/**
 * Simple sliding/fixed-window rate limiter backed by Upstash Redis (or in-memory dev fallback).
 * Returns { allowed: boolean, remaining: number }.
 */
const RATE_LIMIT_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return current
`;

/**
 * Atomic fixed-window rate limiter backed by Upstash Redis (Lua EVAL) or in-memory dev fallback.
 * Returns { allowed: boolean, remaining: number, unavailable?: boolean }.
 * Pass { failClosed: true } for authentication checks so a KV outage never falls back to per-instance RAM.
 */
export async function checkRateLimit(bucketKey, maxRequests, windowSeconds, { failClosed = false } = {}) {
  const key = `rl:${bucketKey}`;
  const windowMs = Math.max(1000, Math.round(Number(windowSeconds) * 1000));

  if (isKvConfigured()) {
    const res = await kvExec(['EVAL', RATE_LIMIT_LUA, '1', key, String(windowMs)]);
    const count = res.ok ? Number(res.result) : NaN;
    if (Number.isFinite(count)) {
      return {
        allowed: count <= maxRequests,
        remaining: Math.max(0, maxRequests - count),
      };
    }
    if (failClosed) {
      return { allowed: false, remaining: 0, unavailable: true };
    }
    console.error('Rate limit KV unavailable; using in-memory fallback for non-auth bucket:', key);
  }

  const now = Date.now();
  const entry = memoryStore.get(key);
  if (!entry || entry.expiresAt <= now) {
    memoryStore.set(key, { count: 1, expiresAt: now + windowMs });
    return { allowed: true, remaining: maxRequests - 1 };
  }
  entry.count += 1;
  return {
    allowed: entry.count <= maxRequests,
    remaining: Math.max(0, maxRequests - entry.count),
  };
}

/**
 * Clears a rate-limit bucket early (e.g. after a successful admin login), so that
 * legitimate sign-ins do not consume the failed-attempt budget of the same IP.
 */
export async function resetRateLimit(bucketKey) {
  const KV_URL = cleanEnv(process.env.UPSTASH_REDIS_REST_URL);
  const KV_TOKEN = cleanEnv(process.env.UPSTASH_REDIS_REST_TOKEN);
  const key = `rl:${bucketKey}`;
  memoryStore.delete(key);
  if (!KV_URL || !KV_TOKEN) return;

  try {
    const res = await fetch(`${KV_URL}/del/${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${KV_TOKEN}` },
    });
    if (!res.ok) {
      // Some Upstash setups only expose commands through the JSON-array endpoint.
      await kvExec(['DEL', key]);
    }
  } catch (e) {
    console.error('Rate limit reset error:', e);
  }
}
