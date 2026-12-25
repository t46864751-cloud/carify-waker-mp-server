'use strict';
// Carify Waker multiplayer server: room relay + car-car collision arbiter.
//
// Design (see game plan): each client owns and simulates ONLY its own soft-body
// car. Clients send 20 Hz snapshots (centre, velocity, heading, input, wheel
// spins, hull/body points relative to the centre, damage state). This server
// relays snapshots to the other players in the room and arbitrates car-vs-car
// contact: when two hull rings touch, it sends both owners the SAME impact
// event (contact point, push normal, closing speed), and each owner applies it
// to its own solver with its existing damage thresholds. Walls, driving and
// deformation stay 100% client-side. Nothing is persisted: rooms live in RAM,
// a redeploy simply drops the sessions (clients reconnect).
//
// Rooms: a player may CREATE a room (free name, any map - the creator's client
// sends that map's spawn point and bounds, everyone spawns around the one
// spawn), JOIN one from the lobby list, or use the legacy bare `hello`, which
// lands in the shared public ROAD room (back-compat with shipped clients).
// When the host leaves, hosting transfers to the longest-present member.
// An empty room is deleted immediately.

const http = require('http');
const { WebSocketServer } = require('ws');
const crypto = require('crypto');

const PORT = Number(process.env.SERVER_PORT || process.env.PORT || 3000);
const HOST = '0.0.0.0';
const MAX_ROOMS = 32;             // free tier: cap rooms, not just players
const MAX_PLAYERS_HARD = 6;
const SNAP_DT = 0.05;
const HULL_MARGIN = 12;         // px: rings closer than this count as contact
const MIN_IMPACT = 140;         // px/s closing speed below this is just a touch
const PAIR_COOLDOWN_MS = 250;   // min gap between hit events for the same pair
const MAX_SNAP_SEQ_GAP = 100000;
const STALE_MS = 30000;         // drop players silent for this long

// Legacy public ROAD room spawn slots: distinct spots along the road.
const SPAWN_SLOTS = [
  { x: 900,   y: 3200, a: 0 },
  { x: 21380, y: 3200, a: Math.PI },
  { x: 7400,  y: 3200, a: 0 },
  { x: 3000,  y: 3050, a: 0 },
  { x: 12000, y: 3350, a: Math.PI },
  { x: 17000, y: 3200, a: 0 },
];
const ROAD_BOUNDS = { x0: -200, y0: -200, x1: 22200, y1: 6600 };

// Created rooms: everyone spawns around the map's single spawn point, in a
// small cluster (forward, right) offsets so cars do not stack inside each other.
const SPAWN_OFFSETS = [
  [0, 0], [0, -190], [0, 190], [-300, -95], [-300, 95], [-600, 0],
];

const rooms = new Map();        // roomId -> room

function newRoomId() {
  let id;
  do { id = crypto.randomBytes(4).toString('hex'); } while (rooms.has(id));
  return id;
}

function newPlayerId() {
  return crypto.randomBytes(4).toString('hex');
}

function send(ws, obj) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function makeRoom(fields) {
  const room = {
    id: fields.id || newRoomId(),
    name: fields.name || 'Room',
    map: fields.map || { kind: 'builtin', index: 1 },
    max: Math.max(2, Math.min(MAX_PLAYERS_HARD, parseInt(fields.max, 10) || 6)),
    spawnMode: fields.spawnMode || 'single',
    spawn: fields.spawn || { x: 900, y: 3200, a: 0 },
    bounds: fields.bounds || ROAD_BOUNDS,
    hostId: null,
    players: new Map(),
    pairCooldown: new Map(),
    createdAt: Date.now(),
  };
  rooms.set(room.id, room);
  return room;
}

function defaultRoom() {
  let room = rooms.get('road');
  if (!room) {
    room = makeRoom({
      id: 'road', name: 'ROAD', map: { kind: 'builtin', index: 1 },
      max: 6, spawnMode: 'slots', spawn: SPAWN_SLOTS[0], bounds: ROAD_BOUNDS,
    });
  }
  return room;
}

function totalPlayers() {
  let n = 0;
  for (const r of rooms.values()) n += r.players.size;
  return n;
}

function roomSpawnFor(room, slot) {
  if (room.spawnMode === 'slots') {
    const s = SPAWN_SLOTS[Math.min(slot, SPAWN_SLOTS.length - 1)];
    return { x: s.x, y: s.y, a: s.a };
  }
  const off = SPAWN_OFFSETS[Math.min(slot, SPAWN_OFFSETS.length - 1)] || [0, 0];
  const a = room.spawn.a || 0;
  const c = Math.cos(a), s = Math.sin(a);
  return {
    x: room.spawn.x + off[0] * c - off[1] * s,
    y: room.spawn.y + off[0] * s + off[1] * c,
    a,
  };
}

function broadcast(room, obj, exceptId) {
  for (const p of room.players.values()) {
    if (p.id !== exceptId) send(p.ws, obj);
  }
}

function freeSlot(room) {
  const used = new Set();
  for (const p of room.players.values()) used.add(p.slot);
  for (let i = 0; i < room.max; i++) {
    if (!used.has(i)) return i;
  }
  return -1;
}

function roomList() {
  const out = [];
  for (const r of rooms.values()) {
    if (r.players.size === 0) continue;
    const host = r.players.get(r.hostId);
    out.push({
      id: r.id, name: r.name, map: r.map, max: r.max,
      count: r.players.size, host: host ? host.name : '',
    });
  }
  return out;
}

// Removes a player from its room: transfers hosting to the longest-present
// remaining member, deletes the room when it empties.
function removePlayer(player) {
  const room = player.room;
  if (!room || !room.players.has(player.id)) return;
  room.players.delete(player.id);
  broadcast(room, { type: 'leave', id: player.id }, null);
  if (room.players.size === 0) {
    rooms.delete(room.id);
    return;
  }
  if (room.hostId === player.id) {
    const next = room.players.values().next().value; // insertion order = join order
    room.hostId = next.id;
    broadcast(room, { type: 'host', id: next.id }, null);
  }
}

function addPlayer(ws, msg, room) {
  if (room.players.size >= room.max) {
    send(ws, { type: 'error', error: 'room_full' });
    ws.close();
    return null;
  }
  const slot = freeSlot(room);
  if (slot < 0) {
    send(ws, { type: 'error', error: 'room_full' });
    ws.close();
    return null;
  }
  const player = {
    id: newPlayerId(),
    ws,
    room,
    name: String(msg.name || 'Player').slice(0, 24),
    chassis: Number.isInteger(msg.chassis) ? msg.chassis : 0,
    slot,
    lastSnap: null,
    prevSnap: null,
    lastSeq: null,
    lastSeen: Date.now(),
    snapTimes: [],
  };
  room.players.set(player.id, player);
  if (!room.hostId) room.hostId = player.id;
  send(ws, {
    type: 'welcome',
    id: player.id,
    slot,
    room: room.id,
    roomName: room.name,
    max: room.max,
    host: room.hostId === player.id,
    hostId: room.hostId,
    map: room.map,
    spawn: roomSpawnFor(room, slot),
    players: [...room.players.values()]
      .filter(p => p.id !== player.id)
      .map(p => ({ id: p.id, name: p.name, chassis: p.chassis, slot: p.slot, snap: p.lastSnap })),
  });
  broadcast(room, { type: 'join', id: player.id, name: player.name,
                    chassis: player.chassis, slot }, player.id);
  return player;
}

// ---- geometry helpers (hull rings only, 16 points) -------------------------

function segClosest(px, py, ax, ay, bx, by) {
  const abx = bx - ax, aby = by - ay;
  const l2 = abx * abx + aby * aby;
  let t = 0;
  if (l2 > 0.001) {
    t = ((px - ax) * abx + (py - ay) * aby) / l2;
    t = t < 0 ? 0 : (t > 1 ? 1 : t);
  }
  const cx = ax + abx * t, cy = ay + aby * t;
  const dx = px - cx, dy = py - cy;
  return { x: cx, y: cy, d2: dx * dx + dy * dy };
}

// World-space hull ring of a snapshot, swept halfway between the previous and
// current centre so fast closing cars are caught between snapshots.
function hullWorld(snap, prevSnap) {
  if (!snap || !Array.isArray(snap.pts) || snap.pts.length < 32) return null;
  const n = Math.min(16, Math.floor(snap.pts.length / 2));
  let cx = snap.c[0], cy = snap.c[1];
  if (prevSnap && Array.isArray(prevSnap.c)) {
    cx = (cx + prevSnap.c[0]) * 0.5;
    cy = (cy + prevSnap.c[1]) * 0.5;
  }
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push([cx + snap.pts[i * 2], cy + snap.pts[i * 2 + 1]]);
  }
  return out;
}

// Closest approach between two rings. Returns {ax, ay, bx, by, dist} or null.
function ringContact(ha, hb) {
  let best = null;
  for (let i = 0; i < ha.length; i++) {
    const a0 = ha[i], a1 = ha[(i + 1) % ha.length];
    for (let j = 0; j < hb.length; j++) {
      const b0 = hb[j], b1 = hb[(j + 1) % hb.length];
      // point-to-segment both ways covers vertex-edge closest pairs
      const c1 = segClosest(b0[0], b0[1], a0[0], a0[1], a1[0], a1[1]);
      if (!best || c1.d2 < best.d2) best = { ax: c1.x, ay: c1.y, bx: b0[0], by: b0[1], d2: c1.d2 };
      const c2 = segClosest(a0[0], a0[1], b0[0], b0[1], b1[0], b1[1]);
      if (!best || c2.d2 < best.d2) best = { ax: a0[0], ay: a0[1], bx: c2.x, by: c2.y, d2: c2.d2 };
    }
  }
  return best;
}

let hitEventCounter = 0;

function arbitrateRoom(room) {
  const now = Date.now();
  const list = [...room.players.values()].filter(p => p.lastSnap);
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const A = list[i], B = list[j];
      const key = A.id < B.id ? A.id + '|' + B.id : B.id + '|' + A.id;
      if (now - (room.pairCooldown.get(key) || 0) < PAIR_COOLDOWN_MS) continue;

      const ha = hullWorld(A.lastSnap, A.prevSnap);
      const hb = hullWorld(B.lastSnap, B.prevSnap);
      if (!ha || !hb) continue;
      // cheap reject: centres far apart can never touch
      const dcx = A.lastSnap.c[0] - B.lastSnap.c[0];
      const dcy = A.lastSnap.c[1] - B.lastSnap.c[1];
      if (dcx * dcx + dcy * dcy > 700 * 700) continue;

      const hit = ringContact(ha, hb);
      const dist = Math.sqrt(hit.d2);
      if (dist > HULL_MARGIN) continue;

      // normal pointing from B toward A
      let nx = hit.ax - hit.bx, ny = hit.ay - hit.by;
      const nl = Math.hypot(nx, ny);
      if (nl < 0.001) { nx = 1; ny = 0; } else { nx /= nl; ny /= nl; }

      const rvx = A.lastSnap.v[0] - B.lastSnap.v[0];
      const rvy = A.lastSnap.v[1] - B.lastSnap.v[1];
      const closing = -(rvx * nx + rvy * ny); // >0 = approaching along normal
      if (closing < MIN_IMPACT) continue;

      room.pairCooldown.set(key, now);
      const ev = ++hitEventCounter;
      const px = (hit.ax + hit.bx) * 0.5, py = (hit.ay + hit.by) * 0.5;
      send(A.ws, { type: 'hit', id: ev, p: [px, py], n: [nx, ny], spd: closing,
                   ov: [B.lastSnap.v[0], B.lastSnap.v[1]], other: B.id });
      send(B.ws, { type: 'hit', id: ev, p: [px, py], n: [-nx, -ny], spd: closing,
                   ov: [A.lastSnap.v[0], A.lastSnap.v[1]], other: A.id });
    }
  }
}
setInterval(() => {
  for (const room of rooms.values()) arbitrateRoom(room);
}, 50);

// Drop silent players (crashed client, lost network).
setInterval(() => {
  const now = Date.now();
  for (const room of [...rooms.values()]) {
    for (const p of [...room.players.values()]) {
      if (now - p.lastSeen > STALE_MS) {
        removePlayer(p);
        try { p.ws.close(); } catch (e) { /* already gone */ }
      }
    }
  }
}, 5000);

// ---- snapshot validation ----------------------------------------------------
// Lightweight sanity only: this is a friends-in-a-sandbox server, not an
// anti-cheat authority. Owners are trusted for their own damage numbers.

function snapSane(msg, player) {
  if (!Array.isArray(msg.c) || msg.c.length !== 2) return false;
  if (!Array.isArray(msg.v) || msg.v.length !== 2) return false;
  if (!Array.isArray(msg.pts) || msg.pts.length < 32 || msg.pts.length > 512) return false;
  const b = player.room.bounds;
  const [x, y] = msg.c;
  if (x < b.x0 - 400 || x > b.x1 + 400 || y < b.y0 - 400 || y > b.y1 + 400) return false;
  const spd = Math.max(1, Math.min(2, Number(msg.spd) || 1));
  const speed = Math.hypot(msg.v[0], msg.v[1]);
  if (speed > 6500 * spd) return false; // far above any plausible top speed
  if (typeof msg.seq !== 'number') return false;
  if (player.lastSeq !== null && msg.seq <= player.lastSeq) return false;
  if (player.lastSeq !== null && msg.seq - player.lastSeq > MAX_SNAP_SEQ_GAP) return false;
  return true;
}

function saneMap(m) {
  if (!m || typeof m !== 'object') return { kind: 'builtin', index: 1 };
  if (m.kind === 'custom') {
    return { kind: 'custom', id: String(m.id || '').slice(0, 64),
             label: String(m.label || '').slice(0, 32) };
  }
  const idx = Number.isInteger(m.index) ? Math.max(0, Math.min(7, m.index)) : 1;
  return { kind: 'builtin', index: idx };
}

function saneSpawn(s) {
  const x = num(s && s.x, 900), y = num(s && s.y, 3200), a = num(s && s.a, 0);
  return { x, y, a };
}

function saneBounds(b, spawn) {
  const x0 = num(b && b.x0, NaN), y0 = num(b && b.y0, NaN);
  const x1 = num(b && b.x1, NaN), y1 = num(b && b.y1, NaN);
  if (Number.isFinite(x0) && Number.isFinite(y0) && Number.isFinite(x1) && Number.isFinite(y1)
      && x1 > x0 && y1 > y0 && x1 - x0 <= 60000 && y1 - y0 <= 60000) {
    return { x0, y0, x1, y1 };
  }
  return { x0: spawn.x - 8000, y0: spawn.y - 8000, x1: spawn.x + 8000, y1: spawn.y + 8000 };
}

// ---- HTTP + WS --------------------------------------------------------------

const server = http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, app: 'carify-mp-server',
                             players: totalPlayers(), rooms: rooms.size }));
  } else {
    res.writeHead(404);
    res.end('not found');
  }
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
server.on('upgrade', (req, socket, head) => {
  if (req.url !== '/ws' && req.url !== '/') { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', (ws) => {
  let player = null;
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  const pingTimer = setInterval(() => {
    if (!ws.isAlive) { ws.terminate(); return; }
    ws.isAlive = false;
    try { ws.ping(); } catch (e) { /* gone */ }
  }, 20000);

  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch (e) { return; }
    if (!msg || typeof msg.type !== 'string') return;

    // the lobby list is available before joining anything
    if (msg.type === 'list') {
      send(ws, { type: 'rooms', rooms: roomList() });
      return;
    }

    if (!player) {
      if (msg.type === 'hello') {
        // legacy: shared public ROAD room (shipped clients + probe bots)
        player = addPlayer(ws, msg, defaultRoom());
        return;
      }
      if (msg.type === 'create') {
        if (rooms.size >= MAX_ROOMS) {
          send(ws, { type: 'error', error: 'server_full' });
          ws.close();
          return;
        }
        const spawn = saneSpawn(msg.spawn);
        const room = makeRoom({
          name: String(msg.room || 'Room').slice(0, 24) || 'Room',
          map: saneMap(msg.map),
          max: msg.max,
          spawnMode: 'single',
          spawn,
          bounds: saneBounds(msg.bounds, spawn),
        });
        player = addPlayer(ws, msg, room);
        if (!player) rooms.delete(room.id);
        return;
      }
      if (msg.type === 'join') {
        const room = rooms.get(String(msg.room || ''));
        if (!room) {
          send(ws, { type: 'error', error: 'room_gone' });
          ws.close();
          return;
        }
        player = addPlayer(ws, msg, room);
        return;
      }
      return; // must create/join/hello first
    }

    const room = player.room;
    player.lastSeen = Date.now();

    if (msg.type === 'snap') {
      // crude rate limit: drop bursts above ~40/s
      const now = Date.now();
      player.snapTimes = player.snapTimes.filter(t => now - t < 1000);
      if (player.snapTimes.length >= 40) return;
      player.snapTimes.push(now);
      if (!snapSane(msg, player)) return;
      player.lastSeq = msg.seq;
      player.prevSnap = player.lastSnap;
      player.lastSnap = msg;
      broadcast(room, { type: 'snap', id: player.id, snap: msg }, player.id);
    } else if (msg.type === 'respawn' || msg.type === 'repair' || msg.type === 'chat') {
      broadcast(room, { type: msg.type, id: player.id, data: msg.data || null }, player.id);
    } else if (msg.type === 'ping') {
      send(ws, { type: 'pong', t: msg.t || 0 });
    }
  });

  ws.on('close', () => {
    clearInterval(pingTimer);
    if (player) removePlayer(player);
  });
  ws.on('error', () => { /* close handler cleans up */ });
});

server.listen(PORT, HOST, () => {
  console.log(`carify-mp-server listening on ${HOST}:${PORT} (ws at /ws)`);
});
