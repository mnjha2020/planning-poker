import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, createRoom, join, sleep, useTestEnv } from './helpers.js';

useTestEnv(); // TTL 400ms, sweep every 100ms

let app;
beforeAll(async () => { app = await boot(); });
afterAll(async () => { await new Promise(r => app.io.close(r)); });

it('deletes idle rooms nobody is connected to', async () => {
  const { roomId } = await createRoom(app.url);
  expect(app.rooms.has(roomId)).toBe(true);
  await sleep(900);
  expect(app.rooms.has(roomId)).toBe(false);
});

it('keeps rooms that still have a connected user', async () => {
  const { roomId } = await createRoom(app.url);
  const { socket } = await join(app.url, roomId, 'Ann');
  await sleep(900); // well past the TTL
  expect(app.rooms.has(roomId)).toBe(true);
  socket.close();
});
