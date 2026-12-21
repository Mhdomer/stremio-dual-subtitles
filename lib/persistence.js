/**
 * Upstash Redis REST API persistence layer.
 *
 * Provides fire-and-forget writes and cached reads for analytics counters.
 * When UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN env vars are missing,
 * every method gracefully returns null / 0 so the rest of the app keeps
 * working with the existing in-memory analytics.
 */

const pako = require('pako');
const { debugServer } = require('./debug');

// ── Configuration ──────────────────────────────────────────────────────────
const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '';
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '';
const ENABLED = !!(UPSTASH_URL && UPSTASH_TOKEN);

const memoryRooms = new Map();
const MAX_MEMORY_ROOMS = 200;

// Simple in-memory read cache so we don't hit Redis on every page render.
// TTL = 15 s — fresh enough for a "live" badge, cheap on command quota.
const READ_CACHE_TTL = 15_000;
const readCache = new Map();

// ── Low-level helpers ──────────────────────────────────────────────────────

/**
 * Execute a Redis command via the Upstash REST API.
 * @param {string[]} command  e.g. ['INCR', 'stats:totalPageViews']
 * @returns {Promise<any>}    The `result` field from Upstash response.
 */
async function redis(command) {
  if (!ENABLED) return null;

  try {
    const res = await fetch(UPSTASH_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${UPSTASH_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(command)
    });

    if (!res.ok) {
      debugServer.warn(`Upstash HTTP ${res.status}: ${await res.text()}`);
      return null;
    }

    const data = await res.json();
    return data.result;
  } catch (err) {
    debugServer.warn(`Upstash error: ${err.message}`);
    return null;
  }
}

/**
 * Pipeline multiple commands in a single HTTP request.
 * @param {string[][]} commands  Array of Redis command arrays.
 * @returns {Promise<any[]>}     Array of results (same order).
 */
async function pipeline(commands) {
  if (!ENABLED) return commands.map(() => null);

  try {
    const res = await fetch(`${UPSTASH_URL}/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${UPSTASH_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(commands)
    });

    if (!res.ok) {
      debugServer.warn(`Upstash pipeline HTTP ${res.status}`);
      return commands.map(() => null);
    }

    const data = await res.json();
    // Upstash returns [{result: ...}, {result: ...}, ...]
    return data.map(d => (d && d.result != null ? d.result : null));
  } catch (err) {
    debugServer.warn(`Upstash pipeline error: ${err.message}`);
    return commands.map(() => null);
  }
}

// ── Cached reader ──────────────────────────────────────────────────────────

function getCached(key) {
  const entry = readCache.get(key);
  if (entry && Date.now() - entry.ts < READ_CACHE_TTL) return entry.value;
  return undefined; // miss
}

function setCache(key, value) {
  readCache.set(key, { value, ts: Date.now() });
}

// ── Public API ─────────────────────────────────────────────────────────────

/** Fire-and-forget increment. Never blocks the caller. */
function incrementCounter(key) {
  if (!ENABLED) return;
  redis(['INCR', key]).catch(() => {});
}

/** Fire-and-forget: add member to a Set (unique visitors). */
function addToSet(key, member) {
  if (!ENABLED) return;
  redis(['SADD', key, member]).catch(() => {});
}

/** Fire-and-forget: increment member score in a Sorted Set (language popularity). */
function incrementSortedSet(key, member) {
  if (!ENABLED) return;
  redis(['ZINCRBY', key, 1, member]).catch(() => {});
}

/**
 * Read all public stats in one pipeline call, with caching.
 * Returns an object shaped for the landing page.
 */
async function getPublicCounters() {
  const cacheKey = '__publicCounters__';
  const cached = getCached(cacheKey);
  if (cached !== undefined) return cached;

  if (!ENABLED) {
    return {
      totalPageViews: 0,
      totalInstalls: 0,
      totalSubtitleRequests: 0,
      totalSubtitlesServed: 0,
      uniqueVisitors: 0,
      topLanguages: [],
      topPairs: []
    };
  }

  const results = await pipeline([
    ['GET', 'stats:totalPageViews'],
    ['GET', 'stats:totalInstalls'],
    ['GET', 'stats:totalSubtitleRequests'],
    ['GET', 'stats:totalSubtitlesServed'],
    ['SCARD', 'stats:uniqueVisitors'],
    ['ZREVRANGE', 'stats:languages', '0', '9', 'WITHSCORES'],
    ['ZREVRANGE', 'stats:languagePairs', '0', '9', 'WITHSCORES']
  ]);

  // Parse sorted set results: [member, score, member, score, ...]
  function parseSortedSet(arr) {
    if (!Array.isArray(arr)) return [];
    const pairs = [];
    for (let i = 0; i < arr.length; i += 2) {
      pairs.push([arr[i], parseInt(arr[i + 1], 10) || 0]);
    }
    return pairs;
  }

  const counters = {
    totalPageViews: parseInt(results[0], 10) || 0,
    totalInstalls: parseInt(results[1], 10) || 0,
    totalSubtitleRequests: parseInt(results[2], 10) || 0,
    totalSubtitlesServed: parseInt(results[3], 10) || 0,
    uniqueVisitors: parseInt(results[4], 10) || 0,
    topLanguages: parseSortedSet(results[5]),
    topPairs: parseSortedSet(results[6])
  };

  setCache(cacheKey, counters);
  return counters;
}

/** Read compressed dual SRT from shared Redis cache. */
async function getSharedSubtitle(cacheKey) {
  if (!ENABLED || !cacheKey) return null;
  try {
    const b64 = await redis(['GET', `subcache:${cacheKey}`]);
    if (!b64 || typeof b64 !== 'string') return null;
    const raw = Buffer.from(b64, 'base64');
    return pako.inflate(raw, { to: 'string' });
  } catch (err) {
    debugServer.warn(`Shared subtitle cache read error: ${err.message}`);
    return null;
  }
}

/** Store compressed dual SRT in shared Redis cache (default 6h TTL). */
async function setSharedSubtitle(cacheKey, srtContent, ttlSec = 21600) {
  if (!ENABLED || !cacheKey || !srtContent) return false;
  try {
    const compressed = Buffer.from(pako.deflate(srtContent)).toString('base64');
    // Guard against huge payloads exceeding Upstash free-tier item comfort zone
    if (compressed.length > 900_000) return false;
    await redis(['SET', `subcache:${cacheKey}`, compressed, 'EX', String(ttlSec)]);
    return true;
  } catch (err) {
    debugServer.warn(`Shared subtitle cache write error: ${err.message}`);
    return false;
  }
}

function pruneMemoryRooms() {
  const now = Date.now();
  for (const [k, v] of memoryRooms.entries()) {
    if (v.expiresAt <= now) memoryRooms.delete(k);
  }
  while (memoryRooms.size > MAX_MEMORY_ROOMS) {
    const oldestKey = memoryRooms.keys().next().value;
    memoryRooms.delete(oldestKey);
  }
}

/** Read Watch-Together room state from Redis (or in-memory fallback). */
async function getRoomState(roomCode) {
  const code = String(roomCode || '').toUpperCase();
  if (!code) return null;

  if (ENABLED) {
    try {
      const raw = await redis(['GET', `room:${code}`]);
      if (raw && typeof raw === 'string') {
        return JSON.parse(raw);
      }
      return null;
    } catch (err) {
      debugServer.warn(`Room read error: ${err.message}`);
    }
  }

  pruneMemoryRooms();
  const entry = memoryRooms.get(code);
  return entry ? entry.state : null;
}

/** Persist Watch-Together room state to Redis (or in-memory fallback). */
async function setRoomState(roomCode, stateObj, ttlSec = 14400) {
  const code = String(roomCode || '').toUpperCase();
  if (!code || !stateObj) return false;

  pruneMemoryRooms();
  memoryRooms.set(code, { state: stateObj, expiresAt: Date.now() + ttlSec * 1000 });

  if (ENABLED) {
    try {
      await redis(['SET', `room:${code}`, JSON.stringify(stateObj), 'EX', String(ttlSec)]);
    } catch (err) {
      debugServer.warn(`Room write error: ${err.message}`);
    }
  }
  return true;
}

/** Check if persistence is enabled. */
function isEnabled() {
  return ENABLED;
}

module.exports = {
  incrementCounter,
  addToSet,
  incrementSortedSet,
  getPublicCounters,
  getSharedSubtitle,
  setSharedSubtitle,
  getRoomState,
  setRoomState,
  isEnabled
};
