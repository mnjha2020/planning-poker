// server/store.js
// Optional persistence for rooms. The server keeps rooms in an in-memory Map for
// speed; this module mirrors them to Redis (when REDIS_URL is set) so a restart
// or spin-down doesn't lose sessions. Without Redis everything is a no-op.

const KEY_PREFIX = 'pp:room:';

// Sockets are transient, so only durable fields are stored. Votes are kept so a
// restart mid-round doesn't discard them.
export function serializeRoom(room) {
  return JSON.stringify({
    id: room.id,
    deck: room.deck,
    story: room.story,
    revealed: room.revealed,
    hostToken: room.hostToken,
    createdAt: room.createdAt,
    lastActivity: room.lastActivity,
    users: Object.fromEntries(
      Object.entries(room.users).map(([cid, u]) => [cid, {
        clientId: cid,
        name: u.name,
        vote: u.vote,
        host: !!u.host,
        spectator: !!u.spectator
      }])
    )
  });
}

export function deserializeRoom(json) {
  const data = JSON.parse(json);
  const users = {};
  for (const [cid, u] of Object.entries(data.users || {})) {
    users[cid] = { ...u, sockets: new Set() };
  }
  return { ...data, users };
}

export const memoryStore = {
  persistent: false,
  async loadAll() { return []; },
  async save() {},
  async remove() {},
  async close() {}
};

// `client` is a connected node-redis v4 client (injectable for tests).
export function createRedisStore(client, { ttlMs }) {
  return {
    persistent: true,
    async loadAll() {
      const rooms = [];
      for await (const key of client.scanIterator({ MATCH: `${KEY_PREFIX}*`, COUNT: 100 })) {
        // node-redis v4 yields strings, v5 yields arrays of strings
        for (const k of [].concat(key)) {
          const raw = await client.get(k);
          if (!raw) continue;
          try { rooms.push(deserializeRoom(raw)); } catch { /* skip corrupt entry */ }
        }
      }
      return rooms;
    },
    // Redis TTL is a safety net; the in-process sweep is the primary expiry.
    async save(room) {
      await client.set(KEY_PREFIX + room.id, serializeRoom(room), { PX: Math.max(ttlMs * 2, 1000) });
    },
    async remove(roomId) { await client.del(KEY_PREFIX + roomId); },
    async close() { await client.quit(); }
  };
}

export async function createStore({ redisUrl, ttlMs, log = console }) {
  if (!redisUrl) return memoryStore;
  const { createClient } = await import('redis');
  const client = createClient({ url: redisUrl });
  client.on('error', (err) => log.error('[redis]', err.message));
  await client.connect();
  log.log('[redis] connected, room persistence enabled');
  return createRedisStore(client, { ttlMs });
}
