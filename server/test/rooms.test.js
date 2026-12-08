import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, connect, createRoom, emitAck, join, once, sleep, useTestEnv } from './helpers.js';

useTestEnv({ ROOM_TTL_MS: '600000' }); // long TTL: expiry has its own test file

let app;
const sockets = [];
const track = (j) => { sockets.push(j.socket); return j; };

beforeAll(async () => { app = await boot(); });
afterAll(async () => {
  sockets.forEach(s => s.close());
  await new Promise(r => app.io.close(r));
});

describe('joining', () => {
  it('rejects unknown rooms, empty names and duplicate names', async () => {
    const s = await connect(app.url); sockets.push(s);
    expect((await emitAck(s, 'join_room', { roomId: 'nope', name: 'a' })).error).toBe('ROOM_NOT_FOUND');
    const { roomId } = await createRoom(app.url);
    expect((await emitAck(s, 'join_room', { roomId, name: '  ' })).error).toBe('EMPTY_NAME');
    track(await join(app.url, roomId, 'Sam'));
    const dup = track(await join(app.url, roomId, 'sam', { clientId: 'other' }));
    expect(dup.ack.error).toBe('NAME_TAKEN');
  });

  it('only grants host with the secret token', async () => {
    const { roomId, hostToken } = await createRoom(app.url);
    const guest = track(await join(app.url, roomId, 'Guest', { hostToken: 'wrong' }));
    expect(guest.ack.room.users[guest.clientId].host).toBe(false);
    const host = track(await join(app.url, roomId, 'Host', { hostToken }));
    expect(host.ack.room.users[host.clientId].host).toBe(true);
    // the token must never leak in public state
    expect(JSON.stringify(host.ack.room)).not.toContain(hostToken);
  });
});

describe('voting flow', () => {
  it('hides votes until reveal, then reveals with stats, then resets', async () => {
    const { roomId, hostToken } = await createRoom(app.url);
    const host = track(await join(app.url, roomId, 'Host', { hostToken }));
    const guest = track(await join(app.url, roomId, 'Guest'));

    await emitAck(host.socket, 'cast_vote', { roomId, value: '3' });
    const stateP = new Promise(resolve => guest.socket.on('room_state', st => {
      if (st.users[guest.clientId]?.voted) resolve(st);
    }));
    await emitAck(guest.socket, 'cast_vote', { roomId, value: '5' });
    const state = await stateP;
    expect(state.users[guest.clientId].voted).toBe(true);
    expect(JSON.stringify(state)).not.toMatch(/"vote"/); // raw votes are never in room_state

    const revealP = once(guest.socket, 'reveal_result');
    expect((await emitAck(host.socket, 'reveal', { roomId })).ok).toBe(true);
    const result = await revealP;
    expect(result.average).toBe(4);
    expect(result.votes.map(v => v.vote).sort()).toEqual(['3', '5']);

    expect((await emitAck(host.socket, 'reset', { roomId, clearStory: true })).ok).toBe(true);
    const after = await emitAck(guest.socket, 'join_room', { roomId, name: 'Guest', clientId: guest.clientId });
    expect(after.room.revealed).toBe(false);
    expect(Object.values(after.room.users).every(u => !u.voted)).toBe(true);
  });

  it('re-sends results when a vote changes after reveal', async () => {
    const { roomId, hostToken } = await createRoom(app.url);
    const host = track(await join(app.url, roomId, 'Host', { hostToken }));
    await emitAck(host.socket, 'cast_vote', { roomId, value: '2' });
    await emitAck(host.socket, 'reveal', { roomId });
    const p = once(host.socket, 'reveal_result');
    await emitAck(host.socket, 'cast_vote', { roomId, value: '8' });
    expect((await p).average).toBe(8);
  });
});

describe('host-only actions', () => {
  it('rejects reveal, reset, set_deck, set_story and transfer_host from non-hosts', async () => {
    const { roomId, hostToken } = await createRoom(app.url);
    track(await join(app.url, roomId, 'Host', { hostToken }));
    const guest = track(await join(app.url, roomId, 'Guest'));
    for (const [event, payload] of [
      ['reveal', {}], ['reset', {}], ['set_deck', { deck: ['1'] }],
      ['set_story', { story: 'x' }], ['transfer_host', { targetId: guest.clientId }]
    ]) {
      const ack = await emitAck(guest.socket, event, { roomId, ...payload });
      expect(ack, event).toMatchObject({ ok: false, error: 'NOT_HOST' });
    }
  });

  it('lets the host set the story, truncated to the max length', async () => {
    const { roomId, hostToken } = await createRoom(app.url);
    const host = track(await join(app.url, roomId, 'Host', { hostToken }));
    const p = once(host.socket, 'room_state');
    expect((await emitAck(host.socket, 'set_story', { roomId, story: 'a'.repeat(6000) })).ok).toBe(true);
    expect((await p).story).toHaveLength(5000);
  });

  it('transfers host and invalidates the creator token', async () => {
    const { roomId, hostToken } = await createRoom(app.url);
    const host = track(await join(app.url, roomId, 'Host', { hostToken }));
    const guest = track(await join(app.url, roomId, 'Guest'));
    expect((await emitAck(host.socket, 'transfer_host', { roomId, targetId: guest.clientId })).ok).toBe(true);
    expect((await emitAck(host.socket, 'reveal', { roomId })).error).toBe('NOT_HOST');
    expect((await emitAck(guest.socket, 'reveal', { roomId })).ok).toBe(true);
    // old token no longer works
    const again = track(await join(app.url, roomId, 'Third', { hostToken }));
    expect(again.ack.room.users[again.clientId].host).toBe(false);
  });
});

describe('disconnects', () => {
  it('keeps a user through the grace period and removes them after, promoting a new host', async () => {
    const { roomId, hostToken } = await createRoom(app.url);
    const host = await join(app.url, roomId, 'Host', { hostToken });
    const guest = track(await join(app.url, roomId, 'Guest'));
    host.socket.close();
    await sleep(50);
    expect(app.rooms.get(roomId).users[host.clientId]).toBeDefined(); // still within grace
    await sleep(400); // RECONNECT_GRACE_MS = 200
    const room = app.rooms.get(roomId);
    expect(room.users[host.clientId]).toBeUndefined();
    expect(room.users[guest.clientId].host).toBe(true);
  });

  it('a reconnect within the grace period keeps the seat and vote', async () => {
    const { roomId } = await createRoom(app.url);
    const a = await join(app.url, roomId, 'Ann');
    await emitAck(a.socket, 'cast_vote', { roomId, value: '13' });
    a.socket.close();
    await sleep(50);
    const back = track(await join(app.url, roomId, 'Ann', { clientId: a.clientId }));
    await sleep(400);
    expect(back.ack.ok).toBe(true);
    expect(app.rooms.get(roomId).users[a.clientId].vote).toBe('13');
  });
});
