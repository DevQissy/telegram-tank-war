import { DurableObject } from 'cloudflare:workers';
import { recordPvpMatch } from './db';

export interface ArenaSeat {
  user_id: string;
  tg_id: number | null;
  name: string;
  avatar: string;
  seat_idx: number;
  body_color: string;
  tur_color: string;
  connected: boolean;
  x: number;
  z: number;
  yaw: number;
  tyaw: number;
  speed: number;
  hp: number;
  alive: boolean;
  dead_at: number;
  kills: number;
  deaths: number;
  score: number;
  last_shot_at: number;
}

export interface PersistedTankRoom {
  code: string;
  host_id: string;
  max_players: number;
  kill_limit: number;
  duration_sec: number;
  status: 'waiting' | 'playing' | 'finished';
  started_at: number;
  ends_at: number;
  players: ArenaSeat[];
  match_recorded: boolean;
  created_at: number;
}

interface SocketAttachment {
  userId: string;
  tgId: number | null;
  name: string;
  avatar: string;
}

const SEAT_PALETTE: Array<{ body: string; tur: string; x: number; z: number; yaw: number }> = [
  { body: '#3f7f70', tur: '#57a08f', x: -72, z: -72, yaw: Math.PI * 0.25 },
  { body: '#b8452f', tur: '#cf5a3f', x: 72, z: 72, yaw: -Math.PI * 0.75 },
  { body: '#c4852c', tur: '#e0a243', x: -72, z: 72, yaw: Math.PI * 0.75 },
  { body: '#3b6ea5', tur: '#588cc4', x: 72, z: -72, yaw: -Math.PI * 0.25 },
];

const ARENA_HALF = 146;
const MAP_HALF = 150;

interface MapObstacle {
  k: 'b' | 'c';
  x: number;
  z: number;
  hw?: number;
  hd?: number;
  r?: number;
  rad: number;
}

function createSeededRng(seed: number): () => number {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MAP_OBSTACLES: MapObstacle[] = (() => {
  const list: MapObstacle[] = [];
  const R = createSeededRng(20261015);
  let tries = 0;
  while (list.length < 36 && tries < 800) {
    tries++;
    const kind = R();
    const x = (R() * 2 - 1) * (MAP_HALF - 14);
    const z = (R() * 2 - 1) * (MAP_HALF - 14);
    if (Math.hypot(x, z) < 24) continue;
    if (Math.hypot(Math.abs(x) - 72, Math.abs(z) - 72) < 18) continue;
    let o: MapObstacle & { rock?: number };
    if (kind < 0.5) {
      const w = 6 + R() * 7;
      const d = 6 + R() * 7;
      R(); // height
      o = { k: 'b', x, z, hw: w / 2, hd: d / 2, rad: Math.hypot(w, d) / 2 };
    } else if (kind < 0.78) {
      const r = 2.8 + R() * 1.8;
      R(); // height
      o = { k: 'c', x, z, r, rad: r };
    } else {
      const r = 3.2 + R() * 1.8;
      o = { k: 'c', x, z, r: r * 0.9, rock: r, rad: r };
    }
    let ok = true;
    for (const p of list) {
      if (Math.hypot(p.x - o.x, p.z - o.z) < p.rad + o.rad + 9) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    list.push(o);
    if (o.k === 'b') {
      R(); // tone
    } else if (o.rock) {
      R(); // color
      R(); // rotation
    }
  }
  return list;
})();

function overlapsMapObstacle(x: number, z: number, r: number): boolean {
  for (const o of MAP_OBSTACLES) {
    if (o.k === 'c') {
      if (Math.hypot(x - o.x, z - o.z) < r + (o.r ?? 0)) return true;
    } else {
      const hw = o.hw ?? 0;
      const hd = o.hd ?? 0;
      const cx = clamp(x, o.x - hw, o.x + hw);
      const cz = clamp(z, o.z - hd, o.z + hd);
      if ((x - cx) * (x - cx) + (z - cz) * (z - cz) < r * r) return true;
    }
  }
  return false;
}

const PRESET_SPAWNS: Array<[number, number]> = [
  [-72, -72], [72, 72], [-72, 72], [72, -72],
  [-118, -118], [118, 118], [-118, 118], [118, -118],
  [0, -118], [0, 118], [-118, 0], [118, 0],
  [-110, -45], [110, 45], [-45, 110], [45, -110],
  [0, 0],
];

function clamp(v: number, a: number, b: number): number {
  return Math.max(a, Math.min(b, v));
}

export class TankRoom extends DurableObject<Env> {
  private memRoom: PersistedTankRoom | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS room_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          data TEXT NOT NULL
        )
      `);
    });
  }

  private loadRoom(): PersistedTankRoom | null {
    if (this.memRoom) return this.memRoom;
    const rows = this.ctx.storage.sql
      .exec<{ data: string }>('SELECT data FROM room_state WHERE id = 1')
      .toArray();
    if (rows.length === 0) return null;
    this.memRoom = JSON.parse(rows[0].data) as PersistedTankRoom;
    return this.memRoom;
  }

  private saveRoom(room: PersistedTankRoom): void {
    this.memRoom = room;
    this.ctx.storage.sql.exec(
      `INSERT INTO room_state (id, data) VALUES (1, ?)
       ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
      JSON.stringify(room)
    );
  }

  private toPublic(room: PersistedTankRoom) {
    return {
      code: room.code,
      host_id: room.host_id,
      max_players: room.max_players,
      kill_limit: room.kill_limit,
      duration_sec: room.duration_sec,
      status: room.status,
      started_at: room.started_at,
      ends_at: room.ends_at,
      server_now: Date.now(),
      players: room.players,
    };
  }

  private broadcast(payload: Record<string, unknown>, excludeWs?: WebSocket): void {
    const serialized = JSON.stringify(payload);
    for (const ws of this.ctx.getWebSockets()) {
      if (excludeWs && ws === excludeWs) continue;
      try {
        ws.send(serialized);
      } catch {
        // Closed socket will be cleaned up
      }
    }
  }

  private async closeRoom(reason: string): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    this.broadcast({ type: 'room_closed', reason });
    this.memRoom = null;
    this.ctx.storage.sql.exec('DELETE FROM room_state WHERE id = 1');
    for (const sock of this.ctx.getWebSockets()) {
      try {
        sock.close(1000, 'Room closed');
      } catch {
        // Ignore already-closed sockets
      }
    }
  }

  private pickSafeSpawn(room: PersistedTankRoom, excludeUserId: string): { x: number; z: number; yaw: number } {
    const othersAlive = room.players.filter((p) => p.user_id !== excludeUserId && p.connected && p.alive);
    const others = othersAlive.length > 0
      ? othersAlive
      : room.players.filter((p) => p.user_id !== excludeUserId && p.connected);

    const candidates: Array<{ x: number; z: number; minDist: number }> = [];
    const evalPoint = (x: number, z: number) => {
      if (Math.abs(x) > ARENA_HALF - 12 || Math.abs(z) > ARENA_HALF - 12) return;
      if (overlapsMapObstacle(x, z, 6.0)) return;
      let minDist = Infinity;
      for (const p of others) {
        const d = Math.hypot(x - p.x, z - p.z);
        if (d < minDist) minDist = d;
      }
      candidates.push({ x, z, minDist });
    };

    for (const [px, pz] of PRESET_SPAWNS) evalPoint(px, pz);
    for (let i = 0; i < 40; i++) {
      const rx = (Math.random() * 2 - 1) * (ARENA_HALF - 16);
      const rz = (Math.random() * 2 - 1) * (ARENA_HALF - 16);
      evalPoint(rx, rz);
    }

    if (candidates.length === 0) {
      const fallback = SEAT_PALETTE[Math.floor(Math.random() * SEAT_PALETTE.length)];
      return { x: fallback.x, z: fallback.z, yaw: fallback.yaw };
    }

    candidates.sort((a, b) => b.minDist - a.minDist);
    const bestDist = candidates[0].minDist;
    const topPool = candidates.filter((c) => c.minDist >= bestDist - 12).slice(0, 4);
    const chosen = topPool[Math.floor(Math.random() * topPool.length)] ?? candidates[0];
    const yaw = Math.atan2(-chosen.x, -chosen.z);
    return { x: +chosen.x.toFixed(2), z: +chosen.z.toFixed(2), yaw: +yaw.toFixed(3) };
  }

  private respawnSeat(room: PersistedTankRoom, seat: ArenaSeat): void {
    const sp = this.pickSafeSpawn(room, seat.user_id);
    seat.x = sp.x;
    seat.z = sp.z;
    seat.yaw = sp.yaw;
    seat.tyaw = sp.yaw;
    seat.speed = 0;
    seat.hp = 100;
    seat.alive = true;
    seat.dead_at = 0;
    this.saveRoom(room);
    this.broadcast({
      type: 'player_respawn',
      user_id: seat.user_id,
      x: seat.x,
      z: seat.z,
      yaw: seat.yaw,
      hp: 100,
    });
  }

  private async finishMatch(room: PersistedTankRoom, reason: string): Promise<void> {
    if (room.status === 'finished') return;
    room.status = 'finished';
    await this.ctx.storage.deleteAlarm();

    const ranked = [...room.players].sort((a, b) => {
      if (b.kills !== a.kills) return b.kills - a.kills;
      if (a.deaths !== b.deaths) return a.deaths - b.deaths;
      return b.score - a.score;
    });

    if (!room.match_recorded) {
      room.match_recorded = true;
      this.saveRoom(room);
      const summary = ranked.map((p, idx) => ({
        tg_id: p.tg_id,
        display_name: p.name,
        rank: idx + 1,
        score: p.score,
        wave: 0,
        kills: p.kills,
        deaths: p.deaths,
      }));
      try {
        await recordPvpMatch(this.env.DB, room.code, summary);
      } catch (err) {
        console.error(
          JSON.stringify({
            event: 'tank_record_pvp_failed',
            room_code: room.code,
            error: err instanceof Error ? err.message : String(err),
          })
        );
      }
    } else {
      this.saveRoom(room);
    }

    this.broadcast({
      type: 'match_over',
      reason,
      winner_id: ranked[0]?.user_id ?? null,
      winner_name: ranked[0]?.name ?? '',
      room: this.toPublic(room),
    });
  }

  // RPC: create room
  async createRoom(
    code: string,
    maxPlayers: number,
    host: { userId: string; tgId: number; name: string; avatar: string }
  ): Promise<{ ok: boolean; room?: ReturnType<TankRoom['toPublic']>; error?: string }> {
    if (this.loadRoom()) {
      return { ok: false, error: 'Room code already exists, please try again.' };
    }
    const clamped = Math.max(2, Math.min(4, maxPlayers));
    const spawn = SEAT_PALETTE[0];
    const room: PersistedTankRoom = {
      code,
      host_id: host.userId,
      max_players: clamped,
      kill_limit: 8,
      duration_sec: 180,
      status: 'waiting',
      started_at: 0,
      ends_at: 0,
      players: [
        {
          user_id: host.userId,
          tg_id: host.tgId,
          name: host.name,
          avatar: host.avatar,
          seat_idx: 0,
          body_color: spawn.body,
          tur_color: spawn.tur,
          connected: true,
          x: spawn.x,
          z: spawn.z,
          yaw: spawn.yaw,
          tyaw: spawn.yaw,
          speed: 0,
          hp: 100,
          alive: true,
          dead_at: 0,
          kills: 0,
          deaths: 0,
          score: 0,
          last_shot_at: 0,
        },
      ],
      match_recorded: false,
      created_at: Date.now(),
    };
    this.saveRoom(room);
    return { ok: true, room: this.toPublic(room) };
  }

  // RPC: read state
  async getRoomState(): Promise<ReturnType<TankRoom['toPublic']> | null> {
    const room = this.loadRoom();
    return room ? this.toPublic(room) : null;
  }

  // RPC: join room
  async joinRoom(player: {
    userId: string;
    tgId: number;
    name: string;
    avatar: string;
  }): Promise<{ ok: boolean; room?: ReturnType<TankRoom['toPublic']>; error?: string }> {
    const room = this.loadRoom();
    if (!room) {
      return { ok: false, error: 'Battle room not found.' };
    }

    const existing = room.players.find((p) => p.user_id === player.userId);
    if (existing) {
      existing.connected = true;
      existing.name = player.name;
      if (player.avatar) existing.avatar = player.avatar;
      this.saveRoom(room);
      this.broadcast({ type: 'room_state', room: this.toPublic(room) });
      return { ok: true, room: this.toPublic(room) };
    }

    if (room.status === 'finished') {
      return { ok: false, error: 'This battle has already ended.' };
    }
    if (room.players.length >= room.max_players) {
      return { ok: false, error: 'Battle room is full.' };
    }

    const usedSeats = new Set(room.players.map((p) => p.seat_idx));
    let seatIdx = 0;
    while (usedSeats.has(seatIdx) && seatIdx < 4) seatIdx++;
    const spawn = SEAT_PALETTE[seatIdx % SEAT_PALETTE.length];

    room.players.push({
      user_id: player.userId,
      tg_id: player.tgId,
      name: player.name,
      avatar: player.avatar,
      seat_idx: seatIdx,
      body_color: spawn.body,
      tur_color: spawn.tur,
      connected: true,
      x: spawn.x,
      z: spawn.z,
      yaw: spawn.yaw,
      tyaw: spawn.yaw,
      speed: 0,
      hp: 100,
      alive: true,
      dead_at: 0,
      kills: 0,
      deaths: 0,
      score: 0,
      last_shot_at: 0,
    });

    this.saveRoom(room);
    this.broadcast({ type: 'room_state', room: this.toPublic(room) });
    return { ok: true, room: this.toPublic(room) };
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }

    const userId = request.headers.get('X-Room-User-Id') ?? '';
    const tgIdRaw = request.headers.get('X-Room-Tg-Id') ?? '';
    const tgId = Number.isFinite(Number(tgIdRaw)) && tgIdRaw !== '' ? Number(tgIdRaw) : null;
    const name = decodeURIComponent(request.headers.get('X-Room-User-Name') ?? 'Commander');
    const avatar = decodeURIComponent(request.headers.get('X-Room-User-Avatar') ?? '');

    const joined = await this.joinRoom({ userId, tgId: tgId ?? 0, name, avatar });
    if (!joined.ok) {
      return new Response(joined.error ?? 'Unable to join room.', { status: 403 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const attachment: SocketAttachment = { userId, tgId, name, avatar };
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(attachment);

    const fresh = this.loadRoom();
    if (fresh) {
      this.broadcast({ type: 'room_state', room: this.toPublic(fresh) });
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string') return;
    const att = ws.deserializeAttachment() as SocketAttachment | null;
    if (!att) return;

    let data: Record<string, unknown>;
    try {
      data = JSON.parse(message) as Record<string, unknown>;
    } catch {
      return;
    }

    const action = String(data.action ?? '');
    if (action === 'ping') {
      const roomPing = this.loadRoom();
      if (roomPing && roomPing.status === 'playing') {
        const seatPing = roomPing.players.find((p) => p.user_id === att.userId);
        if (seatPing && !seatPing.alive && seatPing.dead_at > 0 && Date.now() - seatPing.dead_at >= 2900) {
          this.respawnSeat(roomPing, seatPing);
        }
      }
      ws.send(JSON.stringify({ type: 'pong' }));
      return;
    }

    const room = this.loadRoom();
    if (!room) {
      ws.send(JSON.stringify({ type: 'room_closed', reason: 'Battle room has been closed.' }));
      try {
        ws.close(1000, 'Room closed');
      } catch {}
      return;
    }

    const me = room.players.find((p) => p.user_id === att.userId);
    if (!me) return;

    if (action === 'state') {
      if (room.status !== 'playing' || !me.alive) return;
      me.x = clamp(Number(data.x ?? me.x), -ARENA_HALF, ARENA_HALF);
      me.z = clamp(Number(data.z ?? me.z), -ARENA_HALF, ARENA_HALF);
      me.yaw = Number(data.yaw ?? me.yaw) || 0;
      me.tyaw = Number(data.tyaw ?? me.tyaw) || 0;
      me.speed = clamp(Number(data.speed ?? 0) || 0, -15, 18);
      this.broadcast(
        {
          type: 'player_state',
          user_id: me.user_id,
          x: me.x,
          z: me.z,
          yaw: me.yaw,
          tyaw: me.tyaw,
          speed: me.speed,
        },
        ws
      );
      return;
    }

    if (action === 'shoot') {
      if (room.status !== 'playing' || !me.alive) return;
      const now = Date.now();
      if (now - me.last_shot_at < 650) return;
      me.last_shot_at = now;
      const sx = clamp(Number(data.x ?? me.x), -ARENA_HALF, ARENA_HALF);
      const sz = clamp(Number(data.z ?? me.z), -ARENA_HALF, ARENA_HALF);
      const dir = Number(data.dir ?? me.tyaw) || 0;
      this.broadcast(
        {
          type: 'player_shot',
          user_id: me.user_id,
          x: sx,
          z: sz,
          dir,
        },
        ws
      );
      return;
    }

    if (action === 'hit') {
      if (room.status !== 'playing' || !me.alive) return;
      const targetId = String(data.target_id ?? '');
      if (!targetId || targetId === me.user_id) return;
      const target = room.players.find((p) => p.user_id === targetId);
      if (!target || !target.alive) return;

      const dmg = clamp(Number(data.dmg ?? 25) || 25, 5, 30);
      target.hp = Math.max(0, target.hp - dmg);
      me.score += 20;

      if (target.hp <= 0) {
        target.alive = false;
        target.dead_at = Date.now();
        target.deaths += 1;
        me.kills += 1;
        me.score += 150;
        this.saveRoom(room);
        this.broadcast({
          type: 'player_killed',
          killer_id: me.user_id,
          killer_name: me.name,
          victim_id: target.user_id,
          victim_name: target.name,
          room: this.toPublic(room),
        });
        if (me.kills >= room.kill_limit) {
          await this.finishMatch(room, 'kill_limit');
        }
      } else {
        this.saveRoom(room);
        this.broadcast({
          type: 'player_hit',
          attacker_id: me.user_id,
          target_id: target.user_id,
          hp: target.hp,
          dmg,
        });
      }
      return;
    }

    if (action === 'respawn') {
      if (room.status !== 'playing') {
        ws.send(JSON.stringify({ type: 'room_state', room: this.toPublic(room) }));
        return;
      }
      if (me.alive) {
        ws.send(
          JSON.stringify({
            type: 'player_respawn',
            user_id: me.user_id,
            x: me.x,
            z: me.z,
            yaw: me.yaw,
            hp: me.hp,
          })
        );
        return;
      }
      if (me.dead_at > 0 && Date.now() - me.dead_at < 2000) {
        return;
      }
      this.respawnSeat(room, me);
      return;
    }

    if (action === 'start_game') {
      if (room.host_id !== att.userId) {
        ws.send(JSON.stringify({ type: 'error', message: 'Only the room host can start the battle.' }));
        return;
      }
      if (room.players.length < 2) {
        ws.send(JSON.stringify({ type: 'error', message: 'At least 2 players are required to start.' }));
        return;
      }
      const now = Date.now();
      room.status = 'playing';
      room.started_at = now;
      room.ends_at = now + room.duration_sec * 1000;
      room.match_recorded = false;
      room.players.forEach((p, idx) => {
        const sp = SEAT_PALETTE[idx % SEAT_PALETTE.length];
        p.seat_idx = idx;
        p.body_color = sp.body;
        p.tur_color = sp.tur;
        p.x = sp.x;
        p.z = sp.z;
        p.yaw = sp.yaw;
        p.tyaw = sp.yaw;
        p.hp = 100;
        p.alive = true;
        p.kills = 0;
        p.deaths = 0;
        p.score = 0;
        p.dead_at = 0;
      });
      this.saveRoom(room);
      await this.ctx.storage.setAlarm(room.ends_at);
      this.broadcast({ type: 'match_started', room: this.toPublic(room) });
      return;
    }

    if (action === 'restart_room') {
      if (room.host_id !== att.userId) return;
      room.status = 'waiting';
      room.started_at = 0;
      room.ends_at = 0;
      room.match_recorded = false;
      this.saveRoom(room);
      await this.ctx.storage.deleteAlarm();
      this.broadcast({ type: 'room_state', room: this.toPublic(room) });
      return;
    }

    if (action === 'reaction') {
      const text = String(data.text ?? '').trim().slice(0, 40);
      if (text) {
        this.broadcast({ type: 'reaction', user_id: me.user_id, name: me.name, text });
      }
      return;
    }

    if (action === 'leave') {
      if (room.host_id === att.userId) {
        await this.closeRoom('The host closed the battle room.');
        return;
      }
      if (room.status === 'waiting') {
        room.players = room.players.filter((p) => p.user_id !== att.userId);
      } else {
        me.connected = false;
        me.alive = false;
      }
      const connectedCount = room.players.filter((p) => p.connected).length;
      if (room.status === 'playing' && connectedCount < 2) {
        await this.closeRoom('Not enough players remaining to continue.');
        return;
      }
      this.saveRoom(room);
      this.broadcast({ type: 'room_state', room: this.toPublic(room) });
      try {
        ws.close(1000, 'Left room');
      } catch {}
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const att = ws.deserializeAttachment() as SocketAttachment | null;
    if (!att) return;
    const room = this.loadRoom();
    if (!room) return;

    const stillOpen = this.ctx.getWebSockets().some((other) => {
      if (other === ws) return false;
      const otherAtt = other.deserializeAttachment() as SocketAttachment | null;
      return otherAtt?.userId === att.userId;
    });

    if (!stillOpen) {
      if (room.host_id === att.userId) {
        await this.closeRoom('The host left and the battle ended.');
        return;
      }
      const p = room.players.find((pl) => pl.user_id === att.userId);
      if (p) {
        if (room.status === 'waiting') {
          room.players = room.players.filter((pl) => pl.user_id !== att.userId);
        } else {
          p.connected = false;
          p.alive = false;
        }
        const connectedCount = room.players.filter((pl) => pl.connected).length;
        if (room.status === 'playing' && connectedCount < 2) {
          await this.closeRoom('Not enough players remaining to continue.');
          return;
        }
        this.saveRoom(room);
        this.broadcast({ type: 'room_state', room: this.toPublic(room) });
      }
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }

  async alarm(): Promise<void> {
    const room = this.loadRoom();
    if (!room || room.status !== 'playing') return;
    await this.finishMatch(room, 'time_up');
  }
}
