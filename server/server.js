// server/server.js
import express from 'express';
import http from 'http';
import { Server as SocketIOServer } from 'socket.io';
import cors from 'cors';
import { nanoid } from 'nanoid';
import crypto from 'crypto';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { createStore } from './store.js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.json());

const allowOrigin = (process.env.CORS_ORIGIN === '*' || !process.env.CORS_ORIGIN)
  ? true
  : process.env.CORS_ORIGIN.split(',').map(s => s.trim());
app.use(cors({ origin: allowOrigin }));

const server = http.createServer(app);
const io = new SocketIOServer(server, {
  cors: { origin: allowOrigin }
});

const PORT = process.env.PORT || 4000;
// Grace period (ms) to allow clients to reconnect before removing them from the room
const RECONNECT_GRACE_MS = Number(process.env.RECONNECT_GRACE_MS || 60000);
// Rooms with nobody connected are deleted after this much inactivity (default 2h)
const ROOM_TTL_MS = Number(process.env.ROOM_TTL_MS || 2 * 60 * 60 * 1000);
const ROOM_SWEEP_MS = Number(process.env.ROOM_SWEEP_MS || 5 * 60 * 1000);

// --- In-memory room store (single-instance) ---
// For multi-instance use Redis + adapter (not shown here)
const DEFAULT_DECK = ['0','1','2','3','5','8','13','21','34','55','?','☕'];
const rooms = new Map();

// Optional Redis mirror of `rooms` (REDIS_URL). Falls back to memory-only if unavailable.
let store;
try {
  store = await createStore({ redisUrl: process.env.REDIS_URL, ttlMs: ROOM_TTL_MS });
} catch (err) {
  console.error('Redis unavailable, continuing without persistence:', err.message);
  store = await createStore({});
}
const persistTimers = new Map();
// Debounced so bursts of events (e.g. everyone voting) cause one write.
function persistRoom(room) {
  if (!store.persistent || persistTimers.has(room.id)) return;
  persistTimers.set(room.id, setTimeout(() => {
    persistTimers.delete(room.id);
    if (!rooms.has(room.id)) return;
    store.save(room).catch(err => console.error('persist failed', room.id, err.message));
  }, 250));
}
// Emit the public state to the room and mirror it to the store.
function broadcastState(room) {
  io.to(room.id).emit('room_state', roomStatePublic(room));
  persistRoom(room);
}
// Max story/ticket text (enough for a pasted Rally description)
const STORY_MAX = 5000;
//room logger
function logRoom(roomId, message, extra = {}) {
  const timestamp = new Date().toISOString();
  const meta = Object.keys(extra).length ? ` | ${JSON.stringify(extra)}` : '';
  console.log(`[${timestamp}] [ROOM ${roomId}] ${message}${meta}`);
}

// helper to create room
function createRoom({ deck = DEFAULT_DECK } = {}) {
  const id = nanoid(8);
  const room = {
    id,
    deck: [...deck],
    story: '',
    revealed: false,
    // users keyed by clientId:
    // clientId -> { clientId, name, vote, host, spectator, sockets: Set(socketId) }
    users: {},
    // Secret handed only to the creator. Presenting it on join is the only way to
    // become host; it is invalidated when the host role is transferred.
    hostToken: nanoid(24),
    createdAt: Date.now(),
    lastActivity: Date.now()
  };
  rooms.set(id, room);
  persistRoom(room);
  logRoom(id, 'Room created', { deckSize: deck.length });
  return room;
}
// Every socket event looks the room up here, so this doubles as an activity touch.
function getRoom(roomId) {
  const room = rooms.get(roomId);
  if (room) room.lastActivity = Date.now();
  return room;
}

function tokenMatches(given, expected) {
  if (typeof given !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// True only if this socket belongs to the room's current host.
function isHostSocket(room, socket) {
  const cid = socketToClient.get(socket.id);
  const u = cid && room.users[cid];
  return !!(u && u.host && u.sockets.has(socket.id));
}

function setHost(room, cid) {
  Object.values(room.users).forEach(u => { u.host = false; });
  if (room.users[cid]) room.users[cid].host = true;
}

// socketId -> clientId
const socketToClient = new Map();
// timers for deferred removals: key is `${roomId}:${clientId}` -> Timeout
const removalTimers = new Map();

// Helper: public state (hide raw votes until reveal)
function roomStatePublic(room) {
  const users = Object.fromEntries(
    Object.entries(room.users).map(([cid, u]) => [
      cid,
      {
        clientId: cid,
        name: u.name,
        voted: u.vote !== null,
        spectator: !!u.spectator,
        host: !!u.host
      }
    ])
  );
  return {
    id: room.id,
    deck: room.deck,
    story: room.story,
    revealed: room.revealed,
    users
  };
}

function computeRevealPayload(room) {
  const entries = Object.entries(room.users).map(([cid, u]) => ({
    id: cid,
    name: u.name,
    vote: u.vote
  }));
  const numericVotes = entries
    .map(e => parseFloat(e.vote))
    .filter(v => Number.isFinite(v));
  const average = numericVotes.length
    ? numericVotes.reduce((a,b) => a + b, 0) / numericVotes.length
    : null;
  return { votes: entries, average };
}

// --- REST endpoints ---
app.post('/api/rooms', (req, res) => {
  const { deck } = req.body || {};
  const room = createRoom({ deck });
  res.json({ roomId: room.id, hostToken: room.hostToken });
});

app.get('/health', (_, res) => res.json({ ok: true }));

// Remove a user after the reconnect grace period unless they come back.
function scheduleRemoval(roomId, cid) {
  const timerKey = `${roomId}:${cid}`;
  // avoid scheduling multiple timers
  if (removalTimers.has(timerKey)) return;
  logRoom(roomId, `No sockets left for ${cid}, scheduling removal in ${RECONNECT_GRACE_MS}ms`);
  const t = setTimeout(() => {
    removalTimers.delete(timerKey);
    // ensure user still exists and has no sockets
    const r = getRoom(roomId);
    if (!r || !r.users[cid] || r.users[cid].sockets.size !== 0) return;
    const wasHost = !!r.users[cid].host;
    delete r.users[cid];
    logRoom(roomId, `Removed user ${cid} after grace period`);
    if (wasHost) {
      const remaining = Object.entries(r.users);
      const next = remaining.find(([, u]) => !u.spectator) || remaining[0];
      if (next) {
        setHost(r, next[0]);
        logRoom(roomId, `Host left; promoted ${next[0]}`);
      }
    }
    broadcastState(r);
  }, RECONNECT_GRACE_MS);
  removalTimers.set(timerKey, t);
}

// --- Socket handlers ---
io.on('connection', (socket) => {
  // current room id for this socket (optional convenience)

  socket.on('join_room', ({ roomId, name, asSpectator, clientId, hostToken } = {}, ack) => {
    const room = getRoom(roomId);
    if (!room) return ack?.({ ok: false, error: 'ROOM_NOT_FOUND' });

    const raw = String(name || '').trim();
    if (!raw) return ack?.({ ok: false, error: 'EMPTY_NAME' });

    // choose stable client id or create one
    const cid = clientId || nanoid(8);

    // ensure unique display name among other clientIds
    const taken = Object.entries(room.users).some(([existingCid, u]) =>
      existingCid !== cid && (u.name || '').trim().toLowerCase() === raw.toLowerCase()
    );
    if (taken) return ack?.({ ok: false, error: 'NAME_TAKEN' });

    // host is granted only by presenting the room's secret token (never by a client flag)
    const claimsHost = tokenMatches(hostToken, room.hostToken);

    // map socket -> client
    socketToClient.set(socket.id, cid);
    // if there was a pending removal timer for this client in this room, clear it
    const timerKey = `${roomId}:${cid}`;
    if (removalTimers.has(timerKey)) {
      clearTimeout(removalTimers.get(timerKey));
      removalTimers.delete(timerKey);
      logRoom(roomId, `Cleared pending removal for ${cid}`);
    }

    // join the socket to the room
    socket.join(roomId);

    // create or update stable user entry
    let createdNew = false;
    if (!room.users[cid]) {
      createdNew = true;
      room.users[cid] = { clientId: cid, name: raw, vote: null, host: false, spectator: !!asSpectator, sockets: new Set([socket.id]) };
    } else {
      // re-associate a reconnect: add socket to sockets set
      room.users[cid].sockets.add(socket.id);
      // update display name and flags in case they changed
      room.users[cid].name = raw;
      room.users[cid].spectator = !!asSpectator;
    }
    if (claimsHost && !room.users[cid].host) {
      setHost(room, cid);
      logRoom(roomId, `Host claimed by ${cid}`);
    }

    // Only hide votes automatically when a brand-new user joins the room.
    // For reconnects we want to preserve revealed state so transient network
    // blips don't accidentally hide results.
    if (createdNew) {
      room.revealed = false;
    }
    broadcastState(room);
    ack?.({ ok: true, room: roomStatePublic(room), clientId: cid });
  });

  socket.on('set_story', ({ roomId, story } = {}, ack) => {
    const room = getRoom(roomId);
    if (!room) return ack?.({ ok: false });
    if (!isHostSocket(room, socket)) return ack?.({ ok: false, error: 'NOT_HOST' });
    room.story = String(story || '').slice(0, STORY_MAX);
    broadcastState(room);
    ack?.({ ok: true });
  });

  socket.on('set_deck', ({ roomId, deck } = {}, ack) => {
    const room = getRoom(roomId);
    if (!room || !Array.isArray(deck) || !deck.length) return ack?.({ ok: false });
    if (!isHostSocket(room, socket)) return ack?.({ ok: false, error: 'NOT_HOST' });
    room.deck = deck.map(String);
    broadcastState(room);
    ack?.({ ok: true });
  });

  socket.on('cast_vote', ({ roomId, value } = {}, ack) => {
    const room = getRoom(roomId);
    if (!room) return ack?.({ ok: false });
    const cid = socketToClient.get(socket.id);
    if (!cid || !room.users[cid]) return ack?.({ ok: false });

    // optionally disallow voting after reveal - currently allowed and will update results
    room.users[cid].vote = String(value);
    broadcastState(room);

    // if results are already revealed, recompute and re-send them
    if (room.revealed) {
      io.to(roomId).emit('reveal_result', computeRevealPayload(room));
    }

    ack?.({ ok: true });
  });

  socket.on('reveal', ({ roomId } = {}, ack) => {
    const room = getRoom(roomId);
    if (!room) return ack?.({ ok: false });
    if (!isHostSocket(room, socket)) return ack?.({ ok: false, error: 'NOT_HOST' });
    room.revealed = true;
    io.to(roomId).emit('reveal_result', computeRevealPayload(room));
    broadcastState(room);
    ack?.({ ok: true });
  });

  socket.on('reset', ({ roomId, clearStory } = {}, ack) => {
    const room = getRoom(roomId);
    if (!room) return ack?.({ ok: false });
    if (!isHostSocket(room, socket)) return ack?.({ ok: false, error: 'NOT_HOST' });
    room.revealed = false;
    if (clearStory) room.story = '';
    Object.values(room.users).forEach(u => u.vote = null);
    broadcastState(room);
    ack?.({ ok: true });
  });

  // Host hands the role to another participant. Final: the creator's token stops working.
  socket.on('transfer_host', ({ roomId, targetId } = {}, ack) => {
    const room = getRoom(roomId);
    if (!room) return ack?.({ ok: false });
    if (!isHostSocket(room, socket)) return ack?.({ ok: false, error: 'NOT_HOST' });
    const cid = socketToClient.get(socket.id);
    if (!room.users[targetId] || targetId === cid) return ack?.({ ok: false, error: 'BAD_TARGET' });
    setHost(room, targetId);
    room.hostToken = null;
    logRoom(roomId, `Host transferred ${cid} -> ${targetId}`);
    broadcastState(room);
    ack?.({ ok: true });
  });

  // Throw handler (pass-through, server doesn't compute layout)
  socket.on('throw', ({ roomId, item, img, side, targetId } = {}, ack) => {
    if (!roomId) return ack?.({ ok: false });
    const payload = {
      id: nanoid(6),
      item: item ? String(item) : null,
      img: img || null,
      side: side === 'right' ? 'right' : 'left',
      targetId: targetId || null,
      s1: Math.random(),
      s2: Math.random()
    };
    io.to(roomId).emit('throw', payload);
    ack?.({ ok: true });
  });

  socket.on('disconnect', () => {
    const cid = socketToClient.get(socket.id);
    socketToClient.delete(socket.id);

    if (!cid) return;
    // remove socket from any room user mapping(s)
    // find every room this client is in (cheap at this scale)
    for (const [roomId, room] of rooms.entries()) {
      if (room.users[cid]) {
        room.users[cid].sockets.delete(socket.id);
        // if no sockets left, schedule removal after grace period instead of immediate deletion
        if (room.users[cid].sockets.size === 0) {
          scheduleRemoval(roomId, cid);
        } else {
          // still has sockets; update immediately
          broadcastState(room);
        }
      }
    }
  });
});

// --- Room expiry: drop abandoned rooms so the Map doesn't grow forever ---
setInterval(() => {
  const now = Date.now();
  for (const [roomId, room] of rooms.entries()) {
    const connected = Object.values(room.users).some(u => u.sockets.size > 0);
    if (connected || now - room.lastActivity < ROOM_TTL_MS) continue;
    for (const cid of Object.keys(room.users)) {
      const key = `${roomId}:${cid}`;
      clearTimeout(removalTimers.get(key));
      removalTimers.delete(key);
    }
    rooms.delete(roomId);
    clearTimeout(persistTimers.get(roomId));
    persistTimers.delete(roomId);
    store.remove(roomId).catch(err => console.error('store remove failed', roomId, err.message));
    logRoom(roomId, 'Room expired (idle, nobody connected)');
  }
}, ROOM_SWEEP_MS).unref();

// --- Serve built client (single-port prod) ---
const CLIENT_DIST = path.join(__dirname, '..', 'client', 'dist');
app.use(express.static(CLIENT_DIST));
app.get('*', (_, res) => res.sendFile(path.join(CLIENT_DIST, 'index.html')));

// Restore persisted rooms. Their users have no sockets yet, so give each the normal
// reconnect grace period; anyone who comes back (same clientId) keeps their seat and vote.
for (const room of await store.loadAll()) {
  rooms.set(room.id, room);
  for (const cid of Object.keys(room.users)) scheduleRemoval(room.id, cid);
  logRoom(room.id, 'Room restored from store', { users: Object.keys(room.users).length });
}

export function start(port = PORT) {
  return new Promise(resolve => server.listen(port, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${server.address().port}`);
    resolve(server);
  }));
}
export { server, io, rooms };

// Only listen when run directly (tests import this module and call start(0)).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await start();
}
