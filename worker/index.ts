import { constantTimeEqual, resolveRequestUser, WorkerEnv } from './auth';
import { getLeaderboard, getUser, getUserHistory, recordSoloMatch } from './db';
import { TankRoom } from './tankRoom';
import { handleTelegramWebhook } from './telegramBot';

export { TankRoom };

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function secureRandomInt(min: number, max: number): number {
  const range = max - min + 1;
  const maxUnbiased = Math.floor(256 / range) * range;
  const buf = new Uint8Array(1);
  let val = 0;
  do {
    crypto.getRandomValues(buf);
    val = buf[0];
  } while (val >= maxUnbiased);
  return min + (val % range);
}

function generateRoomCode(length = 6): string {
  let code = '';
  for (let i = 0; i < length; i++) {
    code += ROOM_ALPHABET[secureRandomInt(0, ROOM_ALPHABET.length - 1)];
  }
  return code;
}

function jsonError(message: string, status = 400): Response {
  return Response.json({ detail: message }, { status });
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    // 1. Health
    if (pathname === '/api/health' && request.method === 'GET') {
      return Response.json({
        ok: true,
        game: 'tank-war-3d',
        runtime: 'cloudflare-workers',
        bot_name: env.BOT_NAME || env.BOT_USERNAME || 'Tank War',
        bot_username: env.BOT_USERNAME || '',
        miniapp_short_name: env.MINIAPP_SHORT_NAME || '',
      });
    }

    // 2. Telegram Webhook
    if (pathname === '/telegram/webhook' && request.method === 'POST') {
      if (env.WEBHOOK_SECRET) {
        const headerToken = request.headers.get('X-Telegram-Bot-Api-Secret-Token') ?? '';
        if (!constantTimeEqual(headerToken, env.WEBHOOK_SECRET)) {
          return jsonError('Invalid webhook secret', 401);
        }
      }
      return handleTelegramWebhook(request, env);
    }

    if (pathname === '/telegram/setup-webhook' && request.method === 'POST') {
      if (!env.BOT_TOKEN) return jsonError('BOT_TOKEN is not configured.', 500);
      if (env.WEBHOOK_SECRET) {
        const provided = request.headers.get('X-Setup-Secret') ?? '';
        if (!constantTimeEqual(provided, env.WEBHOOK_SECRET)) {
          return jsonError('Unauthorized', 401);
        }
      }
      const webhookUrl = `${url.origin}/telegram/webhook`;
      const tgRes = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/setWebhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: webhookUrl,
          secret_token: env.WEBHOOK_SECRET || undefined,
          allowed_updates: ['message', 'inline_query'],
        }),
      });
      const result = await tgRes.json();
      return Response.json({ webhook_url: webhookUrl, telegram: result });
    }

    // 3. Public Leaderboard
    if (pathname === '/api/leaderboard' && request.method === 'GET') {
      const limit = Number.parseInt(url.searchParams.get('limit') ?? '30', 10) || 30;
      const leaderboard = await getLeaderboard(env.DB, limit);
      return Response.json({ leaderboard });
    }

    // 4. Get room state
    const getRoomMatch = pathname.match(/^\/api\/rooms\/([A-Za-z0-9]{4,12})$/);
    if (getRoomMatch && request.method === 'GET') {
      const code = getRoomMatch[1].toUpperCase();
      const stub = env.TANK_ROOM.getByName(code);
      const room = await stub.getRoomState();
      if (!room) return jsonError('Room not found.', 404);
      return Response.json({ room });
    }

    // 5. Authenticated REST endpoints
    if (pathname.startsWith('/api/')) {
      let user;
      try {
        user = await resolveRequestUser(request, env, false);
      } catch (err) {
        return jsonError(err instanceof Error ? err.message : 'Authentication failed.', 401);
      }

      if (pathname === '/api/me' && request.method === 'GET') {
        const profile = await getUser(env.DB, user.tg_id);
        return Response.json({
          user: profile,
          config: {
            bot_name: env.BOT_NAME || env.BOT_USERNAME || 'Tank War',
            bot_username: env.BOT_USERNAME || 'tank_war_bot',
            miniapp_short_name: env.MINIAPP_SHORT_NAME || '',
          },
        });
      }

      if (pathname === '/api/history' && request.method === 'GET') {
        const limit = Number.parseInt(url.searchParams.get('limit') ?? '20', 10) || 20;
        const history = await getUserHistory(env.DB, user.tg_id, limit);
        return Response.json({ history });
      }

      if (pathname === '/api/matches/solo' && request.method === 'POST') {
        const body = (await request.json().catch(() => null)) as {
          score?: number;
          wave?: number;
          kills?: number;
        } | null;
        if (!body) return jsonError('Invalid payload.', 400);

        const rec = await recordSoloMatch(env.DB, {
          tg_id: user.tg_id,
          display_name: user.display_name,
          score: Number(body.score ?? 0),
          wave: Number(body.wave ?? 0),
          kills: Number(body.kills ?? 0),
        });
        const updated = await getUser(env.DB, user.tg_id);
        return Response.json({ ...rec, user: updated });
      }

      if (pathname === '/api/rooms' && request.method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as { max_players?: number };
        const maxPlayers = Number(body.max_players ?? 4);
        for (let attempt = 0; attempt < 5; attempt++) {
          const code = generateRoomCode(6);
          const stub = env.TANK_ROOM.getByName(code);
          const created = await stub.createRoom(code, maxPlayers, {
            userId: user.user_id,
            tgId: user.tg_id,
            name: user.display_name,
            avatar: user.photo_url,
          });
          if (created.ok && created.room) {
            return Response.json({ room: created.room });
          }
        }
        return jsonError('Failed to create room, please try again.', 500);
      }

      const joinMatch = pathname.match(/^\/api\/rooms\/([A-Za-z0-9]{4,12})\/join$/);
      if (joinMatch && request.method === 'POST') {
        const code = joinMatch[1].toUpperCase();
        const stub = env.TANK_ROOM.getByName(code);
        const joined = await stub.joinRoom({
          userId: user.user_id,
          tgId: user.tg_id,
          name: user.display_name,
          avatar: user.photo_url,
        });
        if (!joined.ok || !joined.room) {
          return jsonError(joined.error ?? 'Failed to join room.', 400);
        }
        return Response.json({ room: joined.room });
      }

      return jsonError('API route not found.', 404);
    }

    // 6. WebSocket PvP arena -> Durable Object
    const wsMatch = pathname.match(/^\/ws\/room\/([A-Za-z0-9]{4,12})$/);
    if (wsMatch) {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return jsonError('Expected WebSocket upgrade', 426);
      }

      let user;
      try {
        user = await resolveRequestUser(request, env, true);
      } catch (err) {
        return jsonError(err instanceof Error ? err.message : 'Authentication failed.', 401);
      }

      const code = wsMatch[1].toUpperCase();
      const stub = env.TANK_ROOM.getByName(code);
      const headers = new Headers(request.headers);
      headers.set('X-Room-User-Id', user.user_id);
      headers.set('X-Room-Tg-Id', String(user.tg_id));
      headers.set('X-Room-User-Name', encodeURIComponent(user.display_name));
      headers.set('X-Room-User-Avatar', encodeURIComponent(user.photo_url));

      return stub.fetch(new Request(request.url, { headers }));
    }

    // 7. Static Assets (Tank War 3D frontend)
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<WorkerEnv>;
