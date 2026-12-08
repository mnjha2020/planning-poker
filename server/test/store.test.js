import { describe, expect, it } from 'vitest';
import { createRedisStore, deserializeRoom, serializeRoom } from '../store.js';

const sampleRoom = () => ({
  id: 'r1', deck: ['1', '2'], story: 'As a user…', revealed: true, hostToken: 'tok',
  createdAt: 1, lastActivity: 2,
  users: { a: { clientId: 'a', name: 'Ann', vote: '2', host: true, spectator: false, sockets: new Set(['s1']) } }
});

describe('room serialization', () => {
  it('round-trips durable fields and resets sockets', () => {
    const back = deserializeRoom(serializeRoom(sampleRoom()));
    expect(back).toMatchObject({ id: 'r1', story: 'As a user…', revealed: true, hostToken: 'tok' });
    expect(back.users.a).toMatchObject({ name: 'Ann', vote: '2', host: true });
    expect(back.users.a.sockets.size).toBe(0);
  });
});

describe('redis store', () => {
  // minimal in-memory stand-in for the node-redis calls the store uses
  const fakeClient = () => {
    const data = new Map();
    return {
      data,
      async set(k, v) { data.set(k, v); },
      async get(k) { return data.get(k) ?? null; },
      async del(k) { data.delete(k); },
      async *scanIterator() { for (const k of data.keys()) yield k; },
      async quit() {}
    };
  };

  it('saves, loads and removes rooms', async () => {
    const client = fakeClient();
    const store = createRedisStore(client, { ttlMs: 1000 });
    await store.save(sampleRoom());
    const [loaded] = await store.loadAll();
    expect(loaded.id).toBe('r1');
    expect(loaded.users.a.vote).toBe('2');
    await store.remove('r1');
    expect(await store.loadAll()).toEqual([]);
  });

  it('skips corrupt entries instead of failing startup', async () => {
    const client = fakeClient();
    client.data.set('pp:room:bad', '{not json');
    expect(await createRedisStore(client, { ttlMs: 1000 }).loadAll()).toEqual([]);
  });
});
