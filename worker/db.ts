export interface TankDbUser {
  tg_id: number;
  username: string;
  first_name: string;
  last_name: string;
  photo_url: string;
  coins: number;
  rating: number;
  best_score: number;
  best_wave: number;
  total_kills: number;
  games_played: number;
  games_won: number;
  created_at?: number;
  updated_at?: number;
}

export interface TankMatchPlayerSummary {
  tg_id: number | null;
  display_name: string;
  rank: number;
  score: number;
  wave: number;
  kills: number;
  deaths: number;
}

export async function upsertUser(
  db: D1Database,
  params: {
    tg_id: number;
    first_name: string;
    last_name?: string;
    username?: string;
    photo_url?: string;
  }
): Promise<TankDbUser | null> {
  const now = Math.floor(Date.now() / 1000);
  await db
    .prepare(
      `INSERT INTO users (tg_id, username, first_name, last_name, photo_url, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(tg_id) DO UPDATE SET
         username = excluded.username,
         first_name = excluded.first_name,
         last_name = excluded.last_name,
         photo_url = CASE WHEN excluded.photo_url != '' THEN excluded.photo_url ELSE users.photo_url END,
         updated_at = excluded.updated_at`
    )
    .bind(
      params.tg_id,
      params.username ?? '',
      params.first_name,
      params.last_name ?? '',
      params.photo_url ?? '',
      now,
      now
    )
    .run();

  return getUser(db, params.tg_id);
}

export async function getUser(db: D1Database, tgId: number): Promise<TankDbUser | null> {
  const row = await db
    .prepare('SELECT * FROM users WHERE tg_id = ?')
    .bind(tgId)
    .first<TankDbUser>();
  return row ?? null;
}

export async function recordSoloMatch(
  db: D1Database,
  params: {
    tg_id: number;
    display_name: string;
    score: number;
    wave: number;
    kills: number;
  }
): Promise<{ matchId: number; coinsDelta: number; ratingDelta: number }> {
  const now = Math.floor(Date.now() / 1000);
  const score = Math.max(0, Math.min(Math.round(params.score), 999999));
  const wave = Math.max(0, Math.min(Math.round(params.wave), 500));
  const kills = Math.max(0, Math.min(Math.round(params.kills), 5000));

  const coinsDelta = Math.min(400, 15 + kills * 8 + wave * 12);
  const ratingDelta = Math.min(45, Math.floor(score / 180) + wave * 2);

  const ins = await db
    .prepare(
      `INSERT INTO matches (room_code, mode, winner_tg_id, winner_name, player_count, finished_at)
       VALUES ('SOLO', 'solo', ?, ?, 1, ?)`
    )
    .bind(params.tg_id, params.display_name, now)
    .run();

  const matchId = Number(ins.meta.last_row_id ?? 0);
  await db.batch([
    db
      .prepare(
        `INSERT INTO match_players (match_id, tg_id, display_name, rank, score, wave, kills, deaths, coins_delta, rating_delta)
         VALUES (?, ?, ?, 1, ?, ?, ?, 1, ?, ?)`
      )
      .bind(matchId, params.tg_id, params.display_name, score, wave, kills, coinsDelta, ratingDelta),
    db
      .prepare(
        `UPDATE users
         SET coins = MAX(0, coins + ?),
             rating = MAX(100, rating + ?),
             best_score = MAX(best_score, ?),
             best_wave = MAX(best_wave, ?),
             total_kills = total_kills + ?,
             games_played = games_played + 1,
             games_won = games_won + ?,
             updated_at = ?
         WHERE tg_id = ?`
      )
      .bind(coinsDelta, ratingDelta, score, wave, kills, wave >= 3 ? 1 : 0, now, params.tg_id),
  ]);

  return { matchId, coinsDelta, ratingDelta };
}

export async function recordPvpMatch(
  db: D1Database,
  roomCode: string,
  players: TankMatchPlayerSummary[]
): Promise<number> {
  if (players.length === 0) return 0;
  const now = Math.floor(Date.now() / 1000);
  const winner = players.reduce((best, cur) => (cur.rank < best.rank ? cur : best), players[0]);

  const ins = await db
    .prepare(
      `INSERT INTO matches (room_code, mode, winner_tg_id, winner_name, player_count, finished_at)
       VALUES (?, 'pvp', ?, ?, ?, ?)`
    )
    .bind(roomCode, winner.tg_id, winner.display_name, players.length, now)
    .run();

  const matchId = Number(ins.meta.last_row_id ?? 0);
  const stmts: D1PreparedStatement[] = [];

  for (const p of players) {
    const coinBase: Record<number, number> = { 1: 150, 2: 75, 3: 35, 4: 20 };
    const ratingBase: Record<number, number> = { 1: 35, 2: 12, 3: -6, 4: -14 };
    const coinsDelta = (coinBase[p.rank] ?? 20) + p.kills * 12;
    const ratingDelta = (ratingBase[p.rank] ?? 0) + p.kills * 2;

    stmts.push(
      db
        .prepare(
          `INSERT INTO match_players (match_id, tg_id, display_name, rank, score, wave, kills, deaths, coins_delta, rating_delta)
           VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`
        )
        .bind(matchId, p.tg_id, p.display_name, p.rank, p.score, p.kills, p.deaths, coinsDelta, ratingDelta)
    );

    if (p.tg_id !== null) {
      stmts.push(
        db
          .prepare(
            `UPDATE users
             SET coins = MAX(0, coins + ?),
                 rating = MAX(100, rating + ?),
                 best_score = MAX(best_score, ?),
                 total_kills = total_kills + ?,
                 games_played = games_played + 1,
                 games_won = games_won + ?,
                 updated_at = ?
             WHERE tg_id = ?`
          )
          .bind(coinsDelta, ratingDelta, p.score, p.kills, p.rank === 1 ? 1 : 0, now, p.tg_id)
      );
    }
  }

  if (stmts.length > 0) {
    await db.batch(stmts);
  }
  return matchId;
}

export async function getLeaderboard(db: D1Database, limit = 30): Promise<TankDbUser[]> {
  const safeLimit = Math.max(1, Math.min(limit, 100));
  const res = await db
    .prepare(
      `SELECT tg_id, username, first_name, last_name, photo_url,
              coins, rating, best_score, best_wave, total_kills, games_played, games_won
       FROM users
       ORDER BY rating DESC, best_score DESC, total_kills DESC
       LIMIT ?`
    )
    .bind(safeLimit)
    .all<TankDbUser>();
  return res.results ?? [];
}

export async function getUserHistory(
  db: D1Database,
  tgId: number,
  limit = 20
): Promise<Record<string, unknown>[]> {
  const safeLimit = Math.max(1, Math.min(limit, 50));
  const res = await db
    .prepare(
      `SELECT m.id, m.room_code, m.mode, m.winner_name, m.player_count, m.finished_at,
              mp.rank, mp.score, mp.wave, mp.kills, mp.deaths, mp.coins_delta, mp.rating_delta
       FROM match_players mp
       JOIN matches m ON m.id = mp.match_id
       WHERE mp.tg_id = ?
       ORDER BY m.finished_at DESC
       LIMIT ?`
    )
    .bind(tgId, safeLimit)
    .all<Record<string, unknown>>();
  return res.results ?? [];
}
