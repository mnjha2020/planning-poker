import { io as ioc } from 'socket.io-client';

// Fast timings so grace-period and expiry behaviour can be tested quickly.
export function useTestEnv(extra = {}) {
  Object.assign(process.env, {
    RECONNECT_GRACE_MS: '200',
    ROOM_TTL_MS: '400',
    ROOM_SWEEP_MS: '100',
    REDIS_URL: '',
    ...extra
  });
}

export async function boot() {
  const mod = await import('../server.js');
  const server = await mod.start(0);
  const port = server.address().port;
  return { ...mod, port, url: `http://127.0.0.1:${port}` };
}

export async function createRoom(url) {
  const res = await fetch(`${url}/api/rooms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}'
  });
  return res.json();
}

export function connect(url) {
  return new Promise((resolve, reject) => {
    const s = ioc(url, { transports: ['websocket'], reconnection: false });
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
  });
}

export const emitAck = (socket, event, payload) =>
  new Promise(resolve => socket.emit(event, payload, resolve));

export function once(socket, event) {
  return new Promise(resolve => socket.once(event, resolve));
}

export const sleep = ms => new Promise(r => setTimeout(r, ms));

// Join as a named user; returns { socket, clientId, ack }.
export async function join(url, roomId, name, extra = {}) {
  const socket = await connect(url);
  const clientId = extra.clientId || `c-${name}`;
  const ack = await emitAck(socket, 'join_room', { roomId, name, clientId, ...extra });
  return { socket, clientId, ack };
}
